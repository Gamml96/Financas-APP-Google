/**
 * Lógica pura dos lembretes push (api/send-reminders.ts).
 *
 * Separada do handler para ser testável sem Firestore e para deixar claro o
 * desenho econômico de leituras: primeiro decide QUEM pode receber agora
 * (só lendo `users`); se ninguém pode, nenhuma outra coleção é lida. Havendo
 * alguém, o handler consulta só os lançamentos com vencimento na janela do
 * lembrete (e os pagamentos das faturas dessa janela, pelo invoiceDueDate),
 * em vez de ler a coleção inteira de hora em hora — era isso que consumia
 * ~17 mil leituras/dia e ajudou a estourar a cota gratuita do Firestore.
 */

import { isTombstonedTx } from './paidStatus.js';

export const REMINDER_TZ = 'America/Sao_Paulo';

export interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface Bill {
  /**
   * `invoice` = fatura de cartão (vários lançamentos com o mesmo vencimento
   * contam como UMA cobrança); `bill` = conta avulsa (boleto, PIX, débito).
   */
  kind: 'invoice' | 'bill';
  description: string;
  amount: number;
  due: Date;
  /** Quantos lançamentos compõem este item (só informativo). */
  transactions: number;
}

export interface ReminderDoc {
  id: string;
  data: Record<string, unknown>;
}

export interface EligibleUser {
  id: string;
  data: Record<string, unknown>;
  subscriptions: Array<[string, StoredSubscription]>;
  reminderDays: number;
  /** Snooze vencido hoje: libera um novo envio mesmo já tendo havido push/check hoje. */
  snoozeDue: boolean;
}

function normalizeCategory(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const TRANSFER_CATEGORIES = new Set([
  'transferencia',
  'transferencias',
  'transferencia entre contas',
  'transf',
  'transfer',
]);

/**
 * Transferências entre contas do próprio usuário (inclui pagamento de fatura)
 * não são contas a pagar: o dinheiro não sai do patrimônio. No app elas são
 * gravadas como um par despesa+receita com o mesmo `groupId`.
 */
function isTransfer(data: Record<string, unknown>, transferGroups: Set<string>): boolean {
  if (data.type === 'transfer') return true;
  if (typeof data.toAccountId === 'string' && data.toAccountId.trim()) return true;
  if (TRANSFER_CATEGORIES.has(normalizeCategory(data.category))) return true;
  const groupId = typeof data.groupId === 'string' ? data.groupId : '';
  return Boolean(groupId && transferGroups.has(groupId));
}

export function getZonedParts(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - date.getTime();
}

export function startOfZonedDay(dateStr: string, timeZone: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  const guess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  return new Date(guess.getTime() - timeZoneOffsetMs(guess, timeZone));
}

export function addDays(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function timeReached(nowHour: number, nowMinute: number, hhmm: string): boolean {
  const [hour, minute] = hhmm.split(':').map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return true;
  return nowHour > hour || (nowHour === hour && nowMinute >= minute);
}

export function normalizeSubscriptions(
  value: unknown
): Array<[string, StoredSubscription]> {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).filter(([, sub]) => {
    const candidate = sub as StoredSubscription | null;
    return Boolean(
      candidate &&
        typeof candidate.endpoint === 'string' &&
        candidate.keys &&
        typeof candidate.keys.p256dh === 'string' &&
        typeof candidate.keys.auth === 'string'
    );
  }) as Array<[string, StoredSubscription]>;
}

export function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const maybeTimestamp = value as { toDate?: () => Date };
  if (typeof maybeTimestamp.toDate === 'function') return maybeTimestamp.toDate();
  const parsed = new Date(value as string | number);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Teto de antecedência do lembrete (dias), igual ao da tela e das rules. */
export const MAX_REMINDER_DAYS = 30;

/**
 * Dias de antecedência do lembrete; padrão 3 quando não configurado.
 * Limitado a 0–30: sem teto, um valor absurdo gravado no perfil
 * (ex.: 3650) fazia o cron consultar anos de lançamentos a cada
 * execução, estourando a cota de leituras.
 */
export function reminderDaysOf(data: Record<string, unknown>): number {
  const parsed = Number(data.reminderDaysBefore);
  if (!Number.isFinite(parsed)) return 3;
  return Math.min(MAX_REMINDER_DAYS, Math.max(0, Math.floor(parsed)));
}

/**
 * Quem pode receber push NESTA execução: tem inscrição, já passou do horário
 * configurado, não está em "lembrar mais tarde" e ainda não recebeu hoje
 * (salvo snooze vencido, que libera um novo envio). `users` conta os
 * inscritos e `skipped` os inscritos pulados — mesmos contadores de antes.
 *
 * Auto-cura do desativado: quem está com `pushEnabled: false` ou com
 * `pushSubscriptions` não-nulo mas sem nenhuma assinatura válida
 * (ex.: `{aparelho: null}` depois de desativar, ou só entradas
 * mortas) entra em `pushCleanupIds` — o handler grava
 * `pushSubscriptions: null` uma única vez e o cron deixa de ler esse
 * usuário de hora em hora para sempre (a query é `!= null`).
 * Desativado também não recebe, mesmo com assinatura válida sobrando.
 */
export function eligibleUsers(
  users: ReminderDoc[],
  now: Date
): {
  eligible: EligibleUser[];
  users: number;
  skipped: number;
  today: string;
  /** Snooze vencido em dia anterior: o handler limpa (1 escrita, uma vez). */
  expiredSnoozeIds: string[];
  /** Push desativado/resíduo: o handler limpa as assinaturas (1 escrita). */
  pushCleanupIds: string[];
} {
  const { date: today, hour, minute } = getZonedParts(now, REMINDER_TZ);
  const eligible: EligibleUser[] = [];
  const expiredSnoozeIds: string[] = [];
  const pushCleanupIds: string[] = [];
  let counted = 0;
  let skipped = 0;

  for (const userDoc of users) {
    const data = userDoc.data;
    const subscriptions = normalizeSubscriptions(data.pushSubscriptions);
    if (!subscriptions.length) {
      // A query do cron só traz pushSubscriptions != null: sem
      // assinatura válida é resíduo de desativação/expiração.
      if (data.pushSubscriptions != null) pushCleanupIds.push(userDoc.id);
      continue;
    }
    counted += 1;
    if (data.pushEnabled === false) {
      skipped += 1;
      pushCleanupIds.push(userDoc.id);
      continue;
    }

    const reminderTime = typeof data.reminderTime === 'string' ? data.reminderTime : '09:00';
    if (!timeReached(hour, minute, reminderTime)) {
      skipped += 1;
      continue;
    }

    // "Lembrar mais tarde": enquanto o horário escolhido não chega, não envia.
    // Quando chega (hoje), o envio é liberado mesmo que já tenha havido
    // push ou verificação hoje. Snooze vencido em dia ANTERIOR expirou:
    // não libera nada (antes liberava para sempre — se nenhum push o
    // limpasse, o usuário ficava elegível de hora em hora, consultando
    // a janela o dia todo) e o handler limpa o campo uma única vez.
    const snoozeUntil = toDate(data.snoozeUntil);
    const snoozeActive = Boolean(snoozeUntil && snoozeUntil.getTime() > now.getTime());
    if (snoozeActive) {
      skipped += 1;
      continue;
    }
    const snoozeDue = Boolean(
      snoozeUntil && getZonedParts(snoozeUntil, REMINDER_TZ).date === today
    );
    if (snoozeUntil && !snoozeDue) expiredSnoozeIds.push(userDoc.id);
    // Já recebeu push hoje OU já foi verificado hoje sem contas a vencer
    // (o handler marca lastReminderCheckDate): não reconsulta a janela
    // de hora em hora pelo resto do dia.
    if (
      (data.lastPushDate === today || data.lastReminderCheckDate === today) &&
      !snoozeDue
    ) {
      skipped += 1;
      continue;
    }

    eligible.push({
      id: userDoc.id,
      data,
      subscriptions,
      reminderDays: reminderDaysOf(data),
      snoozeDue,
    });
  }

  return { eligible, users: counted, skipped, today, expiredSnoozeIds, pushCleanupIds };
}

/**
 * Janela de consulta dos lançamentos: de hoje (início do dia em São Paulo)
 * até o maior `reminderDays` entre os elegíveis, exclusivo. `endDay` é o
 * mesmo limite em `YYYY-MM-DD`, para consultar `invoiceDueDate` (string).
 */
export function reminderWindow(
  today: string,
  eligible: EligibleUser[]
): { start: Date; end: Date; endDay: string } {
  const maxDays = eligible.reduce((max, user) => Math.max(max, user.reminderDays), 0);
  const endDay = addDays(today, maxDays + 1);
  return {
    start: startOfZonedDay(today, REMINDER_TZ),
    end: startOfZonedDay(endDay, REMINDER_TZ),
    endDay,
  };
}

/**
 * Agrupa as cobranças por usuário a partir dos lançamentos JÁ filtrados pela
 * janela (vencimento na janela + pagamentos de fatura da janela).
 *
 * Importante: ao importar uma fatura, cada compra vira um lançamento com o
 * MESMO vencimento. Somar lançamento por lançamento faria "19 contas" para
 * uma única fatura. Por isso, despesas no crédito são agrupadas por
 * (cartão + data de vencimento) e contam como uma fatura, pelo restante
 * (pagamentos/antecipações vinculados abatem; paga não gera lembrete).
 */
export function buildBillsByUser(
  allDocs: ReminderDoc[],
  accountNames: Map<string, string>
): Map<string, Map<string, Bill>> {
  // Tombstone (exclusão lógica) não cobra nem abate fatura paga.
  const docs = allDocs.filter((doc) => !isTombstonedTx(doc.data));
  // Grupos que contêm despesa e receita são transferências (par de
  // lançamentos com o mesmo vencimento, então as duas pernas vêm juntas
  // na consulta por janela).
  const groupTypes = new Map<string, { expense: boolean; income: boolean }>();
  for (const doc of docs) {
    const groupId = typeof doc.data.groupId === 'string' ? doc.data.groupId : '';
    if (!groupId) continue;
    const entry = groupTypes.get(groupId) || { expense: false, income: false };
    if (doc.data.type === 'expense') entry.expense = true;
    if (doc.data.type === 'income') entry.income = true;
    groupTypes.set(groupId, entry);
  }
  const transferGroups = new Set<string>();
  for (const [groupId, entry] of groupTypes) {
    if (entry.expense && entry.income) transferGroups.add(groupId);
  }

  // Pagamentos de fatura já registrados (perna de despesa da transferência
  // com vínculo invoiceAccountId/invoiceDueDate): abatem do valor da fatura.
  const paidByInvoice = new Map<string, number>();
  for (const doc of docs) {
    const data = doc.data;
    if (data.type !== 'expense' || data.category !== 'Transferência') continue;
    const invoiceAccountId = typeof data.invoiceAccountId === 'string' ? data.invoiceAccountId : '';
    const invoiceDueDate = typeof data.invoiceDueDate === 'string' ? data.invoiceDueDate : '';
    const userId = typeof data.userId === 'string' ? data.userId : '';
    if (!invoiceAccountId || !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDueDate) || !userId) continue;
    const key = `${userId}|${invoiceAccountId}|${invoiceDueDate}`;
    paidByInvoice.set(key, (paidByInvoice.get(key) || 0) + (Number(data.amount) || 0));
  }

  const billsByUser = new Map<string, Map<string, Bill>>();
  for (const doc of docs) {
    const data = doc.data;
    if (data.type !== 'expense') continue;
    if (isTransfer(data, transferGroups)) continue;
    const due = toDate(data.dueDate);
    if (!due) continue;
    const userId = typeof data.userId === 'string' ? data.userId : '';
    if (!userId) continue;

    const amount = Number(data.amount) || 0;
    const accountId = typeof data.accountId === 'string' ? data.accountId : '';
    const isCredit = data.paymentType === 'credit' && Boolean(accountId);
    // Débito já pago (marcado) não avisa; aberto e legado sem campo avisam.
    if (!isCredit && data.isPaid === true) continue;

    let byKey = billsByUser.get(userId);
    if (!byKey) {
      byKey = new Map<string, Bill>();
      billsByUser.set(userId, byKey);
    }

    if (isCredit) {
      // Fatura: 1 item por cartão + vencimento.
      const dueDay = getZonedParts(due, REMINDER_TZ).date;
      const key = `invoice:${accountId}:${dueDay}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.amount += amount;
        existing.transactions += 1;
      } else {
        byKey.set(key, {
          kind: 'invoice',
          description: `Fatura ${accountNames.get(accountId) || 'do cartão'}`,
          amount,
          due,
          transactions: 1,
        });
      }
    } else {
      byKey.set(`bill:${doc.id}`, {
        kind: 'bill',
        description: String(data.description || data.category || 'Conta'),
        amount,
        due,
        transactions: 1,
      });
    }
  }

  // Fatura entra pelo restante; paga (restante <= 0) não gera lembrete.
  for (const [userId, byKey] of billsByUser) {
    for (const [key, bill] of byKey) {
      if (bill.kind !== 'invoice') continue;
      const [, accountId, dueDay] = key.split(':');
      const paid = paidByInvoice.get(`${userId}|${accountId}|${dueDay}`) || 0;
      if (paid > 0) bill.amount = Math.round((bill.amount - paid) * 100) / 100;
      if (bill.amount <= 0.005) byKey.delete(key);
    }
  }

  return billsByUser;
}

/** Cobranças do usuário dentro da janela dele (hoje + reminderDays). */
export function billsInWindow(
  billsByUser: Map<string, Map<string, Bill>>,
  userId: string,
  today: string,
  reminderDays: number
): Bill[] {
  const start = startOfZonedDay(today, REMINDER_TZ).getTime();
  const end = startOfZonedDay(addDays(today, reminderDays + 1), REMINDER_TZ).getTime();
  return [...(billsByUser.get(userId)?.values() || [])]
    .filter((bill) => {
      const time = bill.due.getTime();
      return time >= start && time < end;
    })
    .sort((a, b) => a.due.getTime() - b.due.getTime());
}
