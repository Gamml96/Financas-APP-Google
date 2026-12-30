/**
 * Guardas contra escrita no-op (cota do Firestore).
 *
 * Vários caminhos regravavam o mesmo valor toda vez que rodavam:
 * sincronizar a assinatura push a cada abertura do app, "aprender" uma
 * categoria já aprendida e lembrar a última corretora já lembrada.
 * Cada um custava 1 escrita (e acordava listeners) sem mudar nada.
 * Estas funções puras decidem, com o estado já carregado em memória,
 * se a escrita é necessária — zero leituras novas.
 */

/** Teto de antecedência do lembrete (dias), igual ao da tela e do cron. */
export const MAX_REMINDER_DAYS = 30;

/** Antecedência válida: inteiro entre 0 e 30; inválido vira o padrão. */
export function clampReminderDays(value: unknown, fallback = 3): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_REMINDER_DAYS, Math.max(0, Math.floor(parsed)));
}

export interface SavedPushSubscription {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | null;
}

export interface PushSubscriptionCandidate {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A assinatura salva já é exatamente esta (endpoint + chaves)? */
export function isSamePushSubscription(
  saved: SavedPushSubscription | null | undefined,
  candidate: PushSubscriptionCandidate
): boolean {
  return Boolean(
    saved &&
      saved.endpoint === candidate.endpoint &&
      saved.keys &&
      saved.keys.p256dh === candidate.keys.p256dh &&
      saved.keys.auth === candidate.keys.auth
  );
}

/**
 * Precisa gravar a assinatura?
 * - `saved === undefined`: perfil ainda não carregado, não dá para saber
 *   pelo servidor — quem chama pode usar uma impressão local; aqui,
 *   na dúvida, grava (comportamento antigo).
 * - `saved === null`: perfil carregado e sem assinatura deste aparelho
 *   — grava mesmo que uma impressão local diga o contrário (o documento
 *   pode ter sido apagado/resetado).
 * - assinatura igual e push já habilitado: no-op, não grava.
 */
export function shouldSavePushSubscription(
  saved: SavedPushSubscription | null | undefined,
  candidate: PushSubscriptionCandidate,
  pushEnabled?: boolean
): boolean {
  if (saved === undefined || saved === null) return true;
  if (!isSamePushSubscription(saved, candidate)) return true;
  return pushEnabled === false;
}

// ---------------------------------------------------------------------------
// Push desativado neste aparelho (auto-cura cliente/cron)
// ---------------------------------------------------------------------------

export interface PushOptOutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PUSH_OPT_OUT_PREFIX = 'vidi_push_disabled:';

export function pushOptOutKey(userId: string, deviceId: string): string {
  return `${PUSH_OPT_OUT_PREFIX}${userId}:${deviceId}`;
}

/**
 * "Desativar neste dispositivo" precisa sobreviver à reabertura do
 * app: a permissão do navegador continua concedida, então sem este
 * registro local o syncPush reassinava e regravava a assinatura na
 * abertura seguinte — desativar não desativava nada (e custava uma
 * escrita + leituras do cron). Só o "Ativar" explícito limpa.
 */
export function isPushOptedOut(
  storage: PushOptOutStorage | null,
  userId: string,
  deviceId: string
): boolean {
  if (!storage || !userId) return false;
  try {
    return storage.getItem(pushOptOutKey(userId, deviceId)) === '1';
  } catch {
    return false;
  }
}

export function setPushOptedOut(
  storage: PushOptOutStorage | null,
  userId: string,
  deviceId: string,
  optedOut: boolean
): void {
  if (!storage || !userId) return;
  try {
    if (optedOut) storage.setItem(pushOptOutKey(userId, deviceId), '1');
    else storage.removeItem(pushOptOutKey(userId, deviceId));
  } catch {
    // Storage indisponível: vale a guarda pelo perfil (pushEnabled).
  }
}

export interface KnownPushStateLike {
  subscription: SavedPushSubscription | null;
  pushEnabled?: boolean;
  /** Outro aparelho do usuário tem assinatura válida no perfil. */
  hasOtherSubscriptions?: boolean;
}

/**
 * O sync automático (abertura do app / assinatura renovada) pode
 * (re)assinar neste aparelho?
 * - Opt-out local deste aparelho: nunca — só o "Ativar" explícito.
 * - `pushEnabled === false` e nenhuma assinatura deste aparelho no
 *   perfil: foi desativado (neste ou no último aparelho); não
 *   ressuscita sozinho. Quem chama registra o opt-out local para o
 *   aparelho continuar desativado mesmo se outro reativar o global.
 * - Assinatura deste aparelho presente com `pushEnabled === false`:
 *   flag global dessincronizada — sincroniza e cura a flag.
 * - Perfil desconhecido (`known` ausente): comportamento antigo,
 *   sincroniza (a impressão local evita a escrita no-op).
 */
export function shouldAutoSyncPush(
  known: KnownPushStateLike | undefined,
  optedOut: boolean
): boolean {
  if (optedOut) return false;
  if (known && known.pushEnabled === false && !known.subscription) return false;
  return true;
}

export interface DisablePushPlan {
  /** Precisa gravar no perfil? (no-op quando já está desativado) */
  write: boolean;
  /**
   * Valor da flag global a gravar; undefined = não mexer (perfil
   * desconhecido: não dá para saber se há outro aparelho ativo).
   * Com outro aparelho assinado a flag fica/volta a true; sem
   * nenhum, false — é o que faz o cron parar de ler/enviar e limpar
   * o resíduo uma única vez.
   */
  pushEnabled?: boolean;
}

export function planDisablePush(
  known: KnownPushStateLike | undefined
): DisablePushPlan {
  if (!known) return { write: true };
  const pushEnabled = known.hasOtherSubscriptions === true;
  return {
    write: Boolean(known.subscription) || known.pushEnabled !== pushEnabled,
    pushEnabled,
  };
}

/** Só aprende categoria se o mapeamento ainda não é esse. */
export function shouldLearnCategory(
  mappings: Record<string, string>,
  key: string,
  category: string
): boolean {
  return Boolean(key && category) && mappings[key] !== category;
}

/** Só lembra a última corretora se ela mudou. */
export function shouldRememberBroker(
  current: string | null | undefined,
  next: string | null | undefined
): boolean {
  return Boolean(next) && current !== next;
}

/**
 * A seção IR/DARF não usa cotações nem performance: abrir o DARF não
 * pode disparar busca de cotação/fundo/Tesouro/índices nem o histórico
 * de rentabilidade (rede + leituras à toa).
 */
export function shouldLoadMarketData(section: 'investments' | 'darf'): boolean {
  return section !== 'darf';
}
