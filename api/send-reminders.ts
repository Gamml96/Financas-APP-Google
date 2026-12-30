/**
 * Envio de lembretes por Web Push (funciona com o app fechado).
 *
 * Executado por um job agendado (GitHub Actions, de hora em hora) e protegido
 * por segredo. Lê os usuários no Firestore com Firebase Admin e envia a
 * notificação para todos os dispositivos inscritos.
 *
 * Leituras econômicas (cota gratuita): primeiro decide quem pode receber
 * agora só com `users`; se ninguém pode, para aí. Havendo alguém, consulta
 * só os lançamentos com vencimento na janela do lembrete e os pagamentos
 * das faturas dessa janela — nunca a coleção inteira (era ~17 mil
 * leituras/dia e ajudou a estourar a cota em 26/12/2026).
 *
 * Variáveis de ambiente necessárias:
 *  - FIREBASE_SERVICE_ACCOUNT (JSON da service account)
 *  - VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
 *  - REMINDER_CRON_SECRET
 *  - FIRESTORE_DATABASE_ID (opcional)
 *
 * Isolamento preview/produção: se o env declara outro projeto que não
 * o da service account (preview leve, VITE_FIREBASE_PROJECT_ID do
 * projeto de teste com service account de produção), responde 503
 * cross-project-blocked sem tocar o Firestore nem enviar push — o
 * cron chamando a URL de preview não lê/grava dado de produção. O
 * cron em produção (sem env divergente) mantém o comportamento. Com
 * service account do próprio projeto de preview (isolamento
 * completo), opera só no banco de preview. Divergência entre
 * VITE_FIREBASE_PROJECT_ID e FIREBASE_PROJECT_ID é 500
 * server-misconfigured (ver api/_lib/sessionAuth.ts).
 */

import process from 'node:process';
import { createHmac } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import * as webpush from 'web-push';
import {
  REMINDER_TZ,
  billsInWindow,
  buildBillsByUser,
  eligibleUsers,
  getZonedParts,
  normalizeSubscriptions,
  reminderWindow,
} from './_lib/reminders.js';
import type { ReminderDoc, StoredSubscription } from './_lib/reminders.js';
import {
  ADMIN_EMAIL,
  SessionAuthError,
  assertServerFirestoreProject,
} from './_lib/sessionAuth.js';

export const config = { maxDuration: 60 };

const TZ = REMINDER_TZ;
const DEFAULT_DB_ID = 'ai-studio-8f364394-09b6-4d90-aa4f-30e9ff874962';
// Ícone local (public/icon-512.png); push precisa de URL absoluta,
// então o uso monta `${origin}${APP_ICON_PATH}`.
const APP_ICON_PATH = '/icon-512.png';
const BADGE_ICON = '/badge-96.png';
const SNOOZE_MINUTES = 60;
const SNOOZE_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;

function getDb(): Firestore {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('missing-service-account');
  const serviceAccount = JSON.parse(raw);
  // Antes de inicializar/tocar o Firestore: env de outro projeto
  // (preview) com service account de produção bloqueia aqui.
  assertServerFirestoreProject(
    process.env,
    String(serviceAccount.project_id || '')
  );
  if (!getApps().length) {
    initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id,
    });
  }
  return getFirestore(getApps()[0], process.env.FIRESTORE_DATABASE_ID || DEFAULT_DB_ID);
}

/** Assinatura do link de "lembrar mais tarde" (evita reagendar conta alheia). */
function signSnooze(uid: string, exp: number): string {
  return createHmac('sha256', process.env.REMINDER_CRON_SECRET || '')
    .update(`${uid}.${exp}`)
    .digest('base64url');
}

function buildSnoozeUrl(origin: string, uid: string, minutes: number = SNOOZE_MINUTES): string {
  const exp = Date.now() + SNOOZE_TOKEN_TTL_MS;
  const params = new URLSearchParams({
    uid,
    exp: String(exp),
    minutes: String(minutes),
    sig: signSnooze(uid, exp),
  });
  return `${origin}/api/snooze?${params.toString()}`;
}

function isAuthorized(req: VercelRequest): boolean {
  const secret = process.env.REMINDER_CRON_SECRET;
  if (!secret) return false;
  // Só header: segredo em query string vaza em log de proxy/histórico.
  // O workflow do GitHub Actions já chama com Authorization: Bearer.
  const header = req.headers.authorization || '';
  return header === `Bearer ${secret}`;
}

async function sendToUser(
  subscriptions: Array<[string, StoredSubscription]>,
  payload: string,
  userRef: DocumentReference
): Promise<{ sent: number; removed: number; errors: number }> {
  let sent = 0;
  let removed = 0;
  let errors = 0;

  const results = await Promise.allSettled(
    subscriptions.map(async ([key, subscription]) => {
      try {
        await webpush.sendNotification(
          { endpoint: subscription.endpoint, keys: subscription.keys },
          payload,
          { TTL: 60 * 60 * 24, urgency: 'high' }
        );
        return { key, ok: true as const };
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await userRef.update({ [`pushSubscriptions.${key}`]: null });
          return { key, ok: false as const, removed: true };
        }
        throw error;
      }
    })
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      if (result.value.ok) sent += 1;
      else if (result.value.removed) removed += 1;
    } else {
      errors += 1;
      console.error('Erro ao enviar push:', result.reason);
    }
  }

  return { sent, removed, errors };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  // Banco (e a guarda cross-project) antes do VAPID: deploy de preview
  // bloqueia sem tocar Firestore nem preparar envio de push.
  let db: Firestore;
  try {
    db = getDb();
  } catch (error) {
    if (error instanceof SessionAuthError) {
      return res
        .status(error.status)
        .json({ error: error.code, message: error.message });
    }
    console.error('Falha ao inicializar Firebase Admin:', error);
    return res.status(500).json({ error: 'firebase-admin-init-failed' });
  }

  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) {
    return res.status(500).json({ error: 'missing-vapid-keys' });
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:contato@vidi.app',
    publicKey,
    privateKey
  );

  const testUid = typeof req.query.uid === 'string' ? req.query.uid : '';
  const isTest = req.query.test === '1';
  const isDry = req.query.dry === '1';

  // Origem usada nos links da notificação (preview ou produção, sem hardcode).
  const forwardedProto = req.headers['x-forwarded-proto'];
  const forwardedHost = req.headers['x-forwarded-host'];
  const protocol = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto) || 'https';
  const host =
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ||
    req.headers.host ||
    'financas-app-google.vercel.app';
  const origin = `${protocol}://${host}`;

  // Modo de teste: envia um push imediato para um usuário específico.
  if (isTest && testUid) {
    const userRef = db.collection('users').doc(testUid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) return res.status(404).json({ error: 'user-not-found' });

    const subscriptions = normalizeSubscriptions(userSnap.data()?.pushSubscriptions);
    if (userSnap.data()?.pushEnabled === false) {
      // Desativado não recebe nem no teste — e o resíduo é limpo
      // para o cron parar de ler este usuário de hora em hora.
      if (userSnap.data()?.pushSubscriptions != null) {
        await userRef.update({ pushSubscriptions: null, pushEnabled: false }, { lastUpdateTime: userSnap.updateTime }).catch(() => undefined);
      }
      return res.status(200).json({ ok: true, sent: 0, reason: 'push-disabled' });
    }
    if (!subscriptions.length) {
      if (userSnap.data()?.pushSubscriptions != null) {
        await userRef.update({ pushSubscriptions: null, pushEnabled: false }, { lastUpdateTime: userSnap.updateTime }).catch(() => undefined);
      }
      return res.status(200).json({ ok: true, sent: 0, reason: 'no-subscriptions' });
    }

    const payload = JSON.stringify({
      title: 'Teste de notificação — Vidi',
      body: 'Se você recebeu isso, as notificações com o app fechado estão funcionando!',
      url: '/',
      tag: 'vidi-test',
      icon: `${origin}${APP_ICON_PATH}`,
      badge: BADGE_ICON,
      actions: [
        { action: 'snooze', title: 'Lembrar em 1h' },
        { action: 'open', title: 'Abrir o Vidi' },
      ],
      data: { url: '/', snoozeUrl: buildSnoozeUrl(origin, testUid) },
    });

    const result = await sendToUser(subscriptions, payload, userRef);
    return res.status(200).json({ ok: true, test: true, ...result });
  }

  const now = new Date();
  const { hour, minute } = getZonedParts(now, TZ);

  // 1) Só `users` COM assinatura de push: quem pode receber nesta
  // execução? Antes era scan integral da coleção de hora em hora (24U
  // leituras/dia; U=1.000 usuários => 24 mil/dia, metade da cota) mesmo
  // para quem nunca ativou push. `!= null` usa o índice de campo único
  // (por isso pushSubscriptions NÃO ganha isenção em firestore.indexes)
  // e exclui quem não tem o campo — sem migração/backfill. select()
  // projeta só os campos da elegibilidade (não muda a contagem de
  // leituras, corta o payload de perfis com mapa de assinaturas).
  // Na maioria das horas (antes do horário configurado, ou depois do
  // push do dia) ninguém pode, e a execução termina aqui sem ler
  // lançamento nenhum.
  const usersSnap = await db
    .collection('users')
    .where('pushSubscriptions', '!=', null)
    .select(
      'email',
      'pushSubscriptions',
      'pushEnabled',
      'reminderTime',
      'reminderDaysBefore',
      'snoozeUntil',
      'lastPushDate',
      'lastReminderCheckDate'
    )
    .get();
  const userDocs: ReminderDoc[] = usersSnap.docs.map((doc) => ({
    id: doc.id,
    data: doc.data(),
  }));
  const {
    eligible: eligibleBeforeWhitelist,
    users,
    skipped,
    today,
    expiredSnoozeIds,
    pushCleanupIds,
  } = eligibleUsers(userDocs, now);
  const userRefs = new Map(usersSnap.docs.map((doc) => [doc.id, doc.ref]));
  const userUpdateTimes = new Map(usersSnap.docs.map((doc) => [doc.id, doc.updateTime]));
  // Limpeza condicional: se o perfil mudou desde a leitura (ex.: push
  // reativado), a precondition falha e nada é apagado; tenta na próxima hora.
  const cleanPush = (uid: string) =>
    userRefs.get(uid)?.update(
      { pushSubscriptions: null, pushEnabled: false },
      { lastUpdateTime: userUpdateTimes.get(uid) }
    );
  // Fora da whitelist não recebe push — e a assinatura é limpa para
  // não voltar a ser lida toda hora. Admin dispensa a lista.
  const emailByUid = new Map(
    userDocs.map((doc) => [doc.id, String(doc.data?.email || '').toLowerCase()])
  );
  const toCheck = eligibleBeforeWhitelist.filter(
    (user) => emailByUid.get(user.id) && emailByUid.get(user.id) !== ADMIN_EMAIL
  );
  const allowedSnaps = toCheck.length
    ? await db.getAll(
        ...toCheck.map((user) =>
          db.collection('allowed_users').doc(emailByUid.get(user.id) as string)
        )
      )
    : [];
  const allowedUids = new Set(
    toCheck.filter((_, index) => allowedSnaps[index]?.exists).map((user) => user.id)
  );
  const eligible = eligibleBeforeWhitelist.filter((user) => {
    const email = emailByUid.get(user.id);
    return !email || email === ADMIN_EMAIL || allowedUids.has(user.id);
  });
  const removedFromWhitelist = eligibleBeforeWhitelist.filter(
    (user) => !eligible.includes(user)
  );
  if (!isDry && removedFromWhitelist.length) {
    await Promise.allSettled(
      removedFromWhitelist.map((user) =>
        cleanPush(user.id)
      )
    );
  }

  const summary = {
    date: today,
    localTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    users,
    checkedNoBills: 0,
    notified: 0,
    sent: 0,
    removed: 0,
    errors: 0,
    skipped,
    // Assinaturas limpas nesta execução (desativado/resíduo/whitelist).
    cleaned: pushCleanupIds.length + removedFromWhitelist.length,
  };
  const dryRun: Array<{
    uid: string;
    title: string;
    body: string;
    devices: number;
    items: Array<{ kind: string; description: string; amount: number; due: string; transactions: number }>;
  }> = [];

  // Auto-cura do push desativado/resíduo: 1 escrita por usuário e o
  // cron deixa de lê-lo de hora em hora (query é pushSubscriptions
  // != null). Dry-run não escreve nada.
  if (!isDry && pushCleanupIds.length) {
    await Promise.allSettled(
      pushCleanupIds.map((uid) =>
        cleanPush(uid)
      )
    );
  }

  // Snooze vencido em dia anterior expirou: limpa uma vez (1 escrita)
  // para não ficar liberando elegibilidade nem sujando o perfil.
  // Dry-run não escreve nada.
  if (!isDry && expiredSnoozeIds.length) {
    await Promise.allSettled(
      expiredSnoozeIds.map((uid) =>
        userRefs.get(uid)?.update({ snoozeUntil: null })
      )
    );
  }

  if (!eligible.length) {
    return res.status(200).json({ ok: true, ...summary, ...(isDry ? { dryRun } : {}) });
  }

  // 2) Só a janela do lembrete E só dos usuários elegíveis: lançamentos
  // com vencimento entre hoje e a maior antecedência configurada, mais
  // os pagamentos das faturas dessa janela (pelo invoiceDueDate — o
  // pagamento pode ter sido feito antes). Sem o filtro por userId, a
  // janela lia os lançamentos de TODOS os usuários (inclusive quem não
  // recebe push) a cada execução com alguém elegível. `in` aceita até
  // 30 valores: fatia os elegíveis. Índices compostos
  // transactions(userId,dueDate) e (userId,invoiceDueDate) no repo.
  const queryWindow = reminderWindow(today, eligible);
  const txRef = db.collection('transactions');
  const eligibleIds = eligible.map((user) => user.id);
  const idChunks: string[][] = [];
  for (let i = 0; i < eligibleIds.length; i += 30) {
    idChunks.push(eligibleIds.slice(i, i + 30));
  }
  const txSnaps = await Promise.all(
    idChunks.flatMap((ids) => [
      txRef
        .where('userId', 'in', ids)
        .where('dueDate', '>=', Timestamp.fromDate(queryWindow.start))
        .where('dueDate', '<', Timestamp.fromDate(queryWindow.end))
        .get(),
      txRef
        .where('userId', 'in', ids)
        .where('invoiceDueDate', '>=', today)
        .where('invoiceDueDate', '<', queryWindow.endDay)
        .get(),
    ])
  );
  const txById = new Map<string, ReminderDoc>();
  for (const snap of txSnaps) {
    for (const doc of snap.docs) {
      if (!txById.has(doc.id)) txById.set(doc.id, { id: doc.id, data: doc.data() });
    }
  }
  const txDocs = [...txById.values()];

  // 3) Nome só dos cartões que têm fatura na janela ("Fatura C6" etc.).
  const cardIds = new Set<string>();
  for (const doc of txDocs) {
    const accountId = typeof doc.data.accountId === 'string' ? doc.data.accountId : '';
    if (doc.data.type === 'expense' && doc.data.paymentType === 'credit' && accountId) {
      cardIds.add(accountId);
    }
  }
  const accountNames = new Map<string, string>();
  if (cardIds.size) {
    const accountSnaps = await db.getAll(
      ...[...cardIds].map((id) => db.collection('accounts').doc(id))
    );
    for (const doc of accountSnaps) {
      const name = typeof doc.data()?.name === 'string' ? (doc.data()?.name as string).trim() : '';
      if (name) accountNames.set(doc.id, name);
    }
  }

  const billsByUser = buildBillsByUser(txDocs, accountNames);

  const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  const shortDate = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: TZ,
  });

  for (const user of eligible) {
    const { subscriptions, reminderDays } = user;
    const bills = billsInWindow(billsByUser, user.id, today, reminderDays);

    if (!bills.length) {
      summary.skipped += 1;
      summary.checkedNoBills += 1;
      // Marca verificado hoje (1 escrita): sem isso, o cron de hora em
      // hora reconsultava a janela de lançamentos o dia inteiro para
      // quem não tinha conta nenhuma a vencer. Um snooze novo ainda
      // libera nova verificação/envio no mesmo dia. Dry-run não grava.
      if (!isDry) {
        try {
          await userRefs.get(user.id)!.update({
            lastReminderCheckDate: today,
            ...(user.snoozeDue ? { snoozeUntil: null } : {}),
          });
        } catch (error) {
          // Falhar a marcação não pode derrubar o cron para os demais;
          // na próxima hora ele tenta de novo.
          console.error('Falha ao marcar lembrete verificado:', error);
        }
      }
      continue;
    }

    const total = bills.reduce((sum, bill) => sum + bill.amount, 0);
    const invoiceCount = bills.filter((bill) => bill.kind === 'invoice').length;
    const billCount = bills.length - invoiceCount;

    let title: string;
    let body: string;

    if (bills.length === 1) {
      const item = bills[0];
      title = item.kind === 'invoice' ? 'Fatura do cartão a vencer' : 'Conta a vencer';
      body = `${item.description} — ${currency.format(item.amount)} vence em ${shortDate.format(
        item.due
      )}.`;
    } else {
      title = `${bills.length} contas a vencer`;
      const breakdown: string[] = [];
      if (invoiceCount > 0) {
        breakdown.push(`${invoiceCount} fatura${invoiceCount > 1 ? 's' : ''} de cartão`);
      }
      if (billCount > 0) {
        breakdown.push(`${billCount} conta${billCount > 1 ? 's' : ''}`);
      }
      const window =
        reminderDays <= 0
          ? 'que vencem hoje'
          : `nos próximos ${reminderDays} dia${reminderDays === 1 ? '' : 's'}`;
      body = `Total de ${currency.format(total)} ${window} (${breakdown.join(' + ')}).`;
    }

    const payload = JSON.stringify({
      title,
      body,
      url: '/',
      tag: `vidi-bills-${today}`,
      icon: `${origin}${APP_ICON_PATH}`,
      badge: BADGE_ICON,
      actions: [
        { action: 'snooze', title: 'Lembrar em 1h' },
        { action: 'open', title: 'Abrir o Vidi' },
      ],
      data: { type: 'bills', date: today, url: '/', snoozeUrl: buildSnoozeUrl(origin, user.id) },
    });

    if (isDry) {
      dryRun.push({
        uid: user.id,
        title,
        body,
        devices: subscriptions.length,
        items: bills.map((bill) => ({
          kind: bill.kind,
          description: bill.description,
          amount: bill.amount,
          due: getZonedParts(bill.due, TZ).date,
          transactions: bill.transactions,
        })),
      });
      summary.notified += 1;
      continue;
    }

    const result = await sendToUser(subscriptions, payload, userRefs.get(user.id)!);
    summary.sent += result.sent;
    summary.removed += result.removed;
    summary.errors += result.errors;

    if (result.sent > 0) {
      summary.notified += 1;
      await userRefs.get(user.id)!.update({
        lastPushDate: today,
        lastPushAt: Timestamp.now(),
        lastReminderCheckDate: today,
        snoozeUntil: null,
      });
    } else if (result.removed > 0 && result.removed >= subscriptions.length) {
      // Todas as assinaturas morreram (404/410): zera o mapa em vez
      // de deixar `{aparelho: null}` para o cron reler toda hora.
      summary.cleaned += 1;
      await cleanPush(user.id)!
        .catch((error) => console.error('Falha ao limpar push morto:', error));
    }
  }

  return res.status(200).json({ ok: true, ...summary, ...(isDry ? { dryRun } : {}) });
}
