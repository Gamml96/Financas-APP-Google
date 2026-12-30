/**
 * Documento resumo por usuário (`userSummaries/{uid}`).
 *
 * Um documento só, atualizado nas escritas do cliente E da API v1 no
 * MESMO writeBatch da transação (delta com `increment()`), e
 * reconciliado (reconstruído do conjunto completo) na sincronização
 * completa, na primeira abertura sem resumo e quando uma escrita não
 * pôde aplicar delta (resumo ainda inexistente/inválido).
 *
 * Motor puro COMPARTILHADO cliente/servidor (o app reexporta daqui em
 * `src/services/userSummary.ts`): delta, dia de efeito e centavos são
 * calculados pelo mesmo código dos dois lados, sem cópia divergente.
 * O dia civil é sempre America/Sao_Paulo (`summaryDayKey`), nunca o
 * TZ do processo — a lambda roda em UTC e o aparelho pode viajar.
 *
 * Para que serve, se a tela já tem todas as transações em cache?
 * - saldo exato sem reler a coleção: `balanceDays` guarda o líquido
 *   em centavos por conta/dia de efeito no saldo (mesma regra de
 *   `effectiveBalanceDate`: crédito no vencimento, débito aberto
 *   fora, pago no `paidAt`), e `accounts` o saldo inicial/data de
 *   cada conta. Saldo de hoje = inicial + soma dos dias entre a data
 *   inicial e hoje — idêntico à soma sobre as transações, em
 *   centavos inteiros (sem deriva de ponto flutuante);
 * - contagens/totais por conta para conferir divergência sem scan;
 * - base para um dia a tela não precisar carregar o histórico
 *   inteiro (janela) sem quebrar o saldo.
 *
 * Limites honestos: escrita fora do cliente/API (console, cliente
 * antigo) não aplica delta — o resumo fica defasado até a próxima
 * reconciliação (≤7 dias ou manual "Sincronizar tudo"). Sem resumo
 * válido gravado, cliente e API pulam o delta (nunca criam resumo
 * parcial por increment) e a reconciliação constrói do conjunto
 * completo. A tela NÃO
 * usa o resumo como fonte do saldo exibido enquanto tiver o conjunto
 * completo em cache; ele é conferência/reconstrução, não substitui a
 * soma exata sobre as transações. `balanceDays` cresce com dias
 * distintos com lançamento (não com lançamentos): anos de uso são
 * milhares de chaves pequenas num documento só (teto de 1 MiB do
 * Firestore é o limite prático; ver docs/firestore-cache.md).
 */

import { effectiveBalanceDate, isOpen, isTombstonedTx, toDateValue } from './paidStatus.js';

export const USER_SUMMARY_VERSION = 1;
export const USER_SUMMARY_COLLECTION = 'userSummaries';

export interface SummaryAccountTotals {
  count: number;
  incomeCents: number;
  expenseCents: number;
  /** income - expense de TODOS os lançamentos vivos (inclui futuros). */
  netCents: number;
  openCount: number;
  openNetCents: number;
}

export interface SummaryAccountInfo {
  initialBalanceCents: number;
  /** YYYY-MM-DD em America/Sao_Paulo, ou null sem data inicial. */
  initialBalanceDate: string | null;
}

export interface UserSummary {
  userId: string;
  version: number;
  /** Incrementa a cada delta/reconstrução (cliente ou API). */
  revision: number;
  totals: SummaryAccountTotals;
  byAccount: Record<string, SummaryAccountTotals>;
  accounts: Record<string, SummaryAccountInfo>;
  /** accountId -> dia (YYYY-MM-DD) -> líquido em centavos naquele dia. */
  balanceDays: Record<string, Record<string, number>>;
  updatedAt?: unknown;
  reconciledAt?: unknown;
}

/**
 * Forma estrutural mínima de um lançamento para o resumo — vale para a
 * `Transaction` do cliente e para o `DocumentData` cru da API (datas
 * como Timestamp/Date/string; `toDateValue` normaliza).
 */
export interface SummaryTx {
  accountId: string;
  amount: unknown;
  type: string;
  paymentType: string;
  category: string;
  date: unknown;
  dueDate?: unknown;
  isPaid?: boolean;
  paidAt?: unknown;
  invoiceAccountId?: string | null;
  deletedAt?: unknown;
}

/** Forma estrutural mínima de conta (cliente e API). */
export interface SummaryAccountInput {
  id: string;
  initialBalance?: unknown;
  initialBalanceDate?: unknown;
}

function emptyTotals(): SummaryAccountTotals {
  return {
    count: 0,
    incomeCents: 0,
    expenseCents: 0,
    netCents: 0,
    openCount: 0,
    openNetCents: 0,
  };
}

/** Reais -> centavos inteiros (arredondamento de moeda, sem -0). */
export function toCents(amount: unknown): number {
  const value = Number(amount) || 0;
  const cents = Math.round(value * 100);
  return cents === 0 ? 0 : cents;
}

const summaryDayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Dia civil YYYY-MM-DD em America/Sao_Paulo — canônico cliente e
 * servidor. Usar o TZ do processo divergia: a lambda (UTC) gravava
 * lançamento das 22h de SP no dia seguinte, e o delta da API nunca
 * batia com a reconstrução do cliente.
 */
export function summaryDayKey(date: Date): string {
  const parts = summaryDayFormatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) map[part.type] = part.value;
  return `${map.year}-${map.month}-${map.day}`;
}

interface Contribution {
  accountId: string;
  count: number;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  openCount: number;
  openNetCents: number;
  /** Dia de efeito no saldo; null = aberto (ainda não mexe). */
  balanceDay: string | null;
  balanceCents: number;
}

function contributionOf(tx: SummaryTx): Contribution | null {
  if (isTombstonedTx(tx)) return null;
  if (!tx.accountId) return null;
  const cents = Math.abs(toCents(tx.amount));
  const signed = tx.type === 'income' ? cents : -cents;
  const open = isOpen(tx);
  const effective = open ? null : effectiveBalanceDate(tx);
  return {
    accountId: tx.accountId,
    count: 1,
    incomeCents: tx.type === 'income' ? cents : 0,
    expenseCents: tx.type === 'income' ? 0 : cents,
    netCents: signed,
    openCount: open ? 1 : 0,
    openNetCents: open ? signed : 0,
    balanceDay: effective ? summaryDayKey(effective) : null,
    balanceCents: effective ? signed : 0,
  };
}

function addContribution(
  totals: SummaryAccountTotals,
  contribution: Contribution,
  sign: 1 | -1
): void {
  totals.count += sign * contribution.count;
  totals.incomeCents += sign * contribution.incomeCents;
  totals.expenseCents += sign * contribution.expenseCents;
  totals.netCents += sign * contribution.netCents;
  totals.openCount += sign * contribution.openCount;
  totals.openNetCents += sign * contribution.openNetCents;
}

/** Saldo inicial/data da conta no formato do resumo (cliente e API). */
export function summaryAccountInfo(
  account: Pick<SummaryAccountInput, 'initialBalance' | 'initialBalanceDate'>
): SummaryAccountInfo {
  const initialDate = toDateValue(account.initialBalanceDate);
  return {
    initialBalanceCents: toCents(account.initialBalance),
    initialBalanceDate: initialDate ? summaryDayKey(initialDate) : null,
  };
}

/** Reconstrói o resumo do conjunto completo (reconciliação). */
export function buildUserSummary(
  userId: string,
  accounts: readonly SummaryAccountInput[],
  transactions: readonly SummaryTx[],
  revision: number = 0
): UserSummary {
  const summary: UserSummary = {
    userId,
    version: USER_SUMMARY_VERSION,
    revision,
    totals: emptyTotals(),
    byAccount: {},
    accounts: {},
    balanceDays: {},
  };
  for (const account of accounts) {
    summary.accounts[account.id] = summaryAccountInfo(account);
  }
  for (const tx of transactions) {
    const contribution = contributionOf(tx);
    if (!contribution) continue;
    addContribution(summary.totals, contribution, 1);
    const byAccount =
      summary.byAccount[contribution.accountId] ??
      (summary.byAccount[contribution.accountId] = emptyTotals());
    addContribution(byAccount, contribution, 1);
    if (contribution.balanceDay && contribution.balanceCents !== 0) {
      const days =
        summary.balanceDays[contribution.accountId] ??
        (summary.balanceDays[contribution.accountId] = {});
      days[contribution.balanceDay] =
        (days[contribution.balanceDay] ?? 0) + contribution.balanceCents;
      if (days[contribution.balanceDay] === 0) delete days[contribution.balanceDay];
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Delta para o writeBatch (increment por caminho)
// ---------------------------------------------------------------------------

export interface SummaryDeltaEntry {
  /** Caminho do campo, ex.: ['byAccount', accountId, 'netCents']. */
  path: string[];
  delta: number;
}

const TOTAL_FIELDS = [
  'count',
  'incomeCents',
  'expenseCents',
  'netCents',
  'openCount',
  'openNetCents',
] as const;

/**
 * Delta entre antes/depois de uma escrita do cliente. Criar =
 * before vazio; excluir (tombstone) = after vazio; editar = os dois.
 * Entradas zeradas são omitidas (não gastar escrita à toa).
 */
export function summaryDelta(
  before: readonly SummaryTx[],
  after: readonly SummaryTx[]
): SummaryDeltaEntry[] {
  const deltas = new Map<string, SummaryDeltaEntry>();
  const bump = (path: string[], delta: number) => {
    if (delta === 0) return;
    const key = path.join('\u0000');
    const existing = deltas.get(key);
    if (existing) existing.delta += delta;
    else deltas.set(key, { path, delta });
  };
  const apply = (tx: SummaryTx, sign: 1 | -1) => {
    const contribution = contributionOf(tx);
    if (!contribution) return;
    for (const field of TOTAL_FIELDS) {
      bump(['totals', field], sign * contribution[field]);
      bump(['byAccount', contribution.accountId, field], sign * contribution[field]);
    }
    if (contribution.balanceDay && contribution.balanceCents !== 0) {
      bump(
        ['balanceDays', contribution.accountId, contribution.balanceDay],
        sign * contribution.balanceCents
      );
    }
  };
  before.forEach((tx) => apply(tx, -1));
  after.forEach((tx) => apply(tx, 1));
  return [...deltas.values()].filter((entry) => entry.delta !== 0);
}

/** Aplica um delta em memória (teste/conferência; o app usa increment). */
export function applySummaryDelta(
  summary: UserSummary,
  delta: readonly SummaryDeltaEntry[]
): UserSummary {
  const next: UserSummary = JSON.parse(JSON.stringify(summary)) as UserSummary;
  for (const entry of delta) {
    let node: Record<string, unknown> = next as unknown as Record<string, unknown>;
    for (const segment of entry.path.slice(0, -1)) {
      if (!node[segment] || typeof node[segment] !== 'object') node[segment] = {};
      node = node[segment] as Record<string, unknown>;
    }
    const leaf = entry.path[entry.path.length - 1];
    node[leaf] = (Number(node[leaf]) || 0) + entry.delta;
  }
  return next;
}

/**
 * Monta o objeto aninhado de `increment()` para `batch.set(ref, ...,
 * { merge: true })` no mesmo lote da transação.
 */
export function summaryDeltaPayload<T>(
  delta: readonly SummaryDeltaEntry[],
  increment: (value: number) => T
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const entry of delta) {
    let node = root;
    for (const segment of entry.path.slice(0, -1)) {
      if (!node[segment] || typeof node[segment] !== 'object') node[segment] = {};
      node = node[segment] as Record<string, unknown>;
    }
    node[entry.path[entry.path.length - 1]] = increment(entry.delta);
  }
  return root;
}

// ---------------------------------------------------------------------------
// Saldo exato a partir do resumo e conferência
// ---------------------------------------------------------------------------

/**
 * Saldo atual exato (reais) a partir do resumo: mesma regra da tela
 * (inicial só a partir da data inicial; lançamento só entre a data
 * inicial e hoje, no dia de efeito). Conta sem registro em
 * `accounts` (apagada) fica fora, como na soma sobre a lista de contas.
 */
export function balanceFromSummary(
  summary: UserSummary,
  options: { selectedAccountId?: string; today?: Date } = {}
): number {
  const todayKey = summaryDayKey(options.today ?? new Date());
  let totalCents = 0;
  for (const [accountId, info] of Object.entries(summary.accounts)) {
    if (options.selectedAccountId && options.selectedAccountId !== 'all') {
      if (accountId !== options.selectedAccountId) continue;
    }
    const initialDay = info.initialBalanceDate;
    if (initialDay && todayKey < initialDay) continue;
    totalCents += info.initialBalanceCents;
    const days = summary.balanceDays[accountId] ?? {};
    for (const [day, cents] of Object.entries(days)) {
      if (day > todayKey) continue;
      if (initialDay && day < initialDay) continue;
      totalCents += cents;
    }
  }
  return totalCents / 100;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = canonical((value as Record<string, unknown>)[key]);
      // Zero de delta (bucket esvaziado por increment) equivale a ausente.
      if (entry === 0) continue;
      if (entry && typeof entry === 'object' && Object.keys(entry).length === 0) continue;
      out[key] = entry;
    }
    return out;
  }
  return value;
}

/**
 * O resumo gravado bate com o reconstruído? Ignora revision/carimbos
 * e zeros deixados por delta. É o gatilho da reconstrução na
 * reconciliação: divergiu (escrita externa, delta perdido), regrava.
 */
export function userSummaryMatches(
  stored: UserSummary | null | undefined,
  expected: UserSummary
): boolean {
  if (!stored) return false;
  const strip = (summary: UserSummary) =>
    canonical({
      userId: summary.userId,
      version: summary.version,
      totals: summary.totals,
      byAccount: summary.byAccount,
      accounts: summary.accounts,
      balanceDays: summary.balanceDays,
    });
  return JSON.stringify(strip(stored)) === JSON.stringify(strip(expected));
}

/** Forma mínima aceitável vinda do Firestore; null = tratar como ausente. */
export function parseUserSummary(data: unknown, userId: string): UserSummary | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  if (raw.userId !== userId || raw.version !== USER_SUMMARY_VERSION) return null;
  const isMap = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isMap(raw.totals) || !isMap(raw.byAccount) || !isMap(raw.accounts) || !isMap(raw.balanceDays)) {
    return null;
  }
  return {
    userId,
    version: USER_SUMMARY_VERSION,
    revision: typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : 0,
    totals: { ...emptyTotals(), ...(raw.totals as Partial<SummaryAccountTotals>) },
    byAccount: raw.byAccount as Record<string, SummaryAccountTotals>,
    accounts: raw.accounts as Record<string, SummaryAccountInfo>,
    balanceDays: raw.balanceDays as Record<string, Record<string, number>>,
    updatedAt: raw.updatedAt,
    reconciledAt: raw.reconciledAt,
  };
}
