/**
 * Notificações push reais (Web Push / VAPID).
 *
 * Diferente das notificações locais (que só aparecem com o app aberto), esta
 * assinatura é enviada para o servidor e permite receber alertas mesmo com o
 * aplicativo fechado — no Android e no iPhone (iOS 16.4+, com o PWA instalado).
 */

import { db, doc, updateDoc, Timestamp } from '../firebase';
import {
  isPushOptedOut,
  planDisablePush,
  setPushOptedOut,
  shouldAutoSyncPush,
  shouldSavePushSubscription,
  type PushOptOutStorage,
  type SavedPushSubscription,
} from './quotaGuards';

export type { SavedPushSubscription };

const VAPID_PUBLIC_KEY = (import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
const DEVICE_ID_KEY = 'vidi_device_id';

export type PushSupport = 'supported' | 'unsupported' | 'ios-needs-install' | 'insecure';

export type PushStatus =
  | 'loading'
  | 'enabled'
  | 'disabled'
  | 'denied'
  | 'unsupported'
  | 'ios-needs-install'
  | 'error';

export interface PushActionResult {
  status: PushStatus;
  message: string;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

/** Identifica este dispositivo para guardar várias assinaturas por usuário. */
export function getDeviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id =
        (typeof crypto !== 'undefined' && 'randomUUID' in crypto && crypto.randomUUID()) ||
        `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return 'default-device';
  }
}

export function getPushSupport(): PushSupport {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unsupported';
  if (!window.isSecureContext) return 'insecure';

  const ua = navigator.userAgent;
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;

  // No iOS o Web Push só funciona com o app adicionado à Tela de Início.
  if (isIOS && !isStandalone) return 'ios-needs-install';

  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'unsupported';
  }
  return 'supported';
}

async function getRegistration(): Promise<ServiceWorkerRegistration> {
  if (!('serviceWorker' in navigator)) throw new Error('service-worker-unsupported');
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (!existing) {
    await navigator.serviceWorker.register('/sw.js');
  }
  return navigator.serviceWorker.ready;
}

const PUSH_SAVED_KEY_PREFIX = 'vidi_push_saved:';

/**
 * Impressão local da última assinatura gravada neste aparelho. Evita a
 * escrita no-op a cada abertura do app quando o perfil ainda não
 * carregou; quando o perfil é conhecido, ele manda (ver
 * shouldSavePushSubscription) e a impressão é só reserva.
 */
function pushFingerprint(endpoint: string, p256dh: string, auth: string): string {
  // Hash simples: a impressão não guarda endpoint nem chaves em claro.
  const text = `${endpoint}|${p256dh}|${auth}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}

function readSavedFingerprint(userId: string, deviceId: string): string | null {
  try {
    return localStorage.getItem(`${PUSH_SAVED_KEY_PREFIX}${userId}:${deviceId}`);
  } catch {
    return null;
  }
}

function writeSavedFingerprint(userId: string, deviceId: string, value: string | null): void {
  try {
    if (value) localStorage.setItem(`${PUSH_SAVED_KEY_PREFIX}${userId}:${deviceId}`, value);
    else localStorage.removeItem(`${PUSH_SAVED_KEY_PREFIX}${userId}:${deviceId}`);
  } catch {
    // Storage indisponível: a guarda pelo perfil continua valendo.
  }
}

export interface KnownPushState {
  /** Assinatura deste aparelho já no perfil; null = perfil sem ela. */
  subscription: SavedPushSubscription | null;
  pushEnabled?: boolean;
  /** Outro aparelho do usuário tem assinatura válida no perfil. */
  hasOtherSubscriptions?: boolean;
}

function optOutStorage(): PushOptOutStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

async function saveSubscription(
  userId: string,
  subscription: PushSubscription,
  known?: KnownPushState
): Promise<void> {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error('invalid-subscription');
  }
  const deviceId = getDeviceId();
  const candidate = {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  };
  const fingerprint = pushFingerprint(json.endpoint, json.keys.p256dh, json.keys.auth);
  if (known) {
    // Perfil conhecido manda: igual = no-op; ausente = grava mesmo se a
    // impressão local disser que já gravou (doc pode ter sido resetado).
    if (!shouldSavePushSubscription(known.subscription, candidate, known.pushEnabled)) {
      writeSavedFingerprint(userId, deviceId, fingerprint);
      return;
    }
  } else if (readSavedFingerprint(userId, deviceId) === fingerprint) {
    return;
  }
  await updateDoc(doc(db, 'users', userId), {
    [`pushSubscriptions.${deviceId}`]: {
      endpoint: json.endpoint,
      keys: {
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      },
      userAgent: navigator.userAgent,
      // A assinatura é vinculada à origem (domínio) que a criou. Guardamos para
      // conseguir limpar assinaturas antigas de outro domínio (ex.: preview).
      origin: typeof window !== 'undefined' ? window.location.origin : '',
      updatedAt: Timestamp.now(),
    },
    pushEnabled: true,
    updatedAt: Timestamp.now(),
  });
  writeSavedFingerprint(userId, deviceId, fingerprint);
}

/** Ativa as notificações neste dispositivo e salva a assinatura no Firestore. */
export async function enablePush(userId: string, known?: KnownPushState): Promise<PushActionResult> {
  const support = getPushSupport();
  if (support === 'ios-needs-install') {
    return {
      status: 'ios-needs-install',
      message:
        'No iPhone, adicione o Vidi à Tela de Início (Compartilhar → Adicionar à Tela de Início) e ative as notificações por lá.',
    };
  }
  if (support === 'insecure') {
    return { status: 'unsupported', message: 'As notificações exigem uma conexão segura (HTTPS).' };
  }
  if (support === 'unsupported') {
    return { status: 'unsupported', message: 'Seu navegador não suporta notificações push.' };
  }
  if (!VAPID_PUBLIC_KEY) {
    return { status: 'error', message: 'Chave pública de push não configurada no app.' };
  }

  // "Ativar" explícito desfaz o opt-out deste aparelho (o sync
  // automático nunca faz isso sozinho).
  setPushOptedOut(optOutStorage(), userId, getDeviceId(), false);

  if (Notification.permission === 'denied') {
    return {
      status: 'denied',
      message:
        'As notificações estão bloqueadas. Libere a permissão nas configurações do navegador/app.',
    };
  }

  let permission: NotificationPermission = Notification.permission;
  if (permission !== 'granted') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = await new Promise<NotificationPermission>((resolve) => {
        Notification.requestPermission((result) => resolve(result));
      });
    }
  }

  if (permission !== 'granted') {
    return { status: 'denied', message: 'Permissão de notificação não concedida.' };
  }

  try {
    const registration = await getRegistration();
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    await saveSubscription(userId, subscription, known);
    return {
      status: 'enabled',
      message: 'Notificações ativadas! Você será avisado mesmo com o app fechado.',
    };
  } catch (error) {
    console.error('Falha ao ativar push:', error);
    return {
      status: 'error',
      message: 'Não foi possível ativar as notificações. Tente novamente.',
    };
  }
}

/**
 * Remove a assinatura deste dispositivo e registra o opt-out local:
 * sem ele, a permissão já concedida fazia o syncPush reassinar na
 * abertura seguinte. Se era o último aparelho, a flag global vai a
 * false (o cron para de enviar e limpa o resíduo uma vez); com outro
 * aparelho assinado, a flag fica/volta a true.
 */
export async function disablePush(userId: string, known?: KnownPushState): Promise<PushActionResult> {
  const deviceId = getDeviceId();
  // Opt-out primeiro: mesmo se a escrita no perfil falhar, este
  // aparelho não ressuscita a assinatura; a entrada velha no perfil
  // morre no cron (404/410) ou na limpeza de desativado.
  setPushOptedOut(optOutStorage(), userId, deviceId, true);
  try {
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.ready.catch(() => null);
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) await subscription.unsubscribe();
    }
    const plan = planDisablePush(known);
    // Guarda no-op: perfil já desativado/sem assinatura não regrava.
    if (plan.write) {
      await updateDoc(doc(db, 'users', userId), {
        [`pushSubscriptions.${deviceId}`]: null,
        ...(plan.pushEnabled !== undefined
          ? { pushEnabled: plan.pushEnabled }
          : {}),
        updatedAt: Timestamp.now(),
      });
    }
    writeSavedFingerprint(userId, deviceId, null);
    return { status: 'disabled', message: 'Notificações desativadas neste dispositivo.' };
  } catch (error) {
    console.error('Falha ao desativar push:', error);
    return { status: 'error', message: 'Não foi possível desativar as notificações.' };
  }
}

/**
 * Garante que, se a permissão já foi concedida, a assinatura existe e está
 * salva no Firestore. Roda ao abrir o app (sem pedir permissão de novo).
 * Desativado neste aparelho (opt-out local) ou no perfil
 * (`pushEnabled: false` sem assinatura deste aparelho) NÃO ressuscita:
 * só o "Ativar" explícito volta a assinar. Assinatura perdida/renovada
 * com push habilitado continua se curando sozinha aqui.
 */
export async function syncPush(userId: string, known?: KnownPushState): Promise<PushStatus> {
  const support = getPushSupport();
  if (support === 'ios-needs-install') return 'ios-needs-install';
  if (support === 'insecure' || support === 'unsupported') return 'unsupported';
  if (!VAPID_PUBLIC_KEY) return 'error';

  const deviceId = getDeviceId();
  const optedOut = isPushOptedOut(optOutStorage(), userId, deviceId);
  if (!shouldAutoSyncPush(known, optedOut)) {
    // Desativado no perfil: propaga para este aparelho, para ele
    // seguir desativado mesmo se outro aparelho reativar o global.
    if (!optedOut) setPushOptedOut(optOutStorage(), userId, deviceId, true);
    return 'disabled';
  }

  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'disabled';

  try {
    const registration = await getRegistration();
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    await saveSubscription(userId, subscription, known);
    return 'enabled';
  } catch (error) {
    console.error('Falha ao sincronizar push:', error);
    return 'error';
  }
}
