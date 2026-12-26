/**
 * Agregações da aba Análises (lógica pura, sem Firebase/React).
 *
 * Regras:
 * - Transferências entre contas NUNCA contam como entrada/saída: categoria
 *   'Transferência', type 'transfer' ou perna de pagamento de fatura
 *   (invoiceAccountId) ficam fora de todos os totais.
 * - Base 'due' (vencimento): crédito e débito com dueDate entram pelo
 *   vencimento; sem dueDate, pela data do lançamento.
 * - Base 'purchase' (compra): tudo pela data do lançamento.
 * - Mês a mês de verdade: cada lançamento cai no mês da sua data-base;
 *   meses sem movimento aparecem zerados (não somem do eixo).
 * - Despesas respeitam splits e o nível escolhido: 'category' sobe para a
 *   categoria pai (parentId), 'subcategory' mantém a categoria lançada.
 * - Filtro de categoria (clique num gráfico) restringe o lado das DESPESAS;
 *   entradas continuam inteiras, para o contexto não sumir.
 */
import { summarizeInvoices } from './invoicePayments';
import { toDateValue } from './paidStatus';

export type AnalysisBase = 'due' | 'purchase';
export type AnalysisLevel = 'category' | 'subcategory';

export interface AnalyticsTx {
  accountId: string;
  amount: number;
  type: string;
  paymentType: string;
  category: string;
  date: unknown;
  dueDate?: unknown;
  isPaid?: boolean;
  invoiceAccountId?: string | null;
  invoiceDueDate?: string | null;
  splits?: Array<{ category: string; amount: number }> | null;
}

export interface AnalyticsCategory {
  id: string;
  name: string;
  color: string;
  parentId?: string | null;
}

export interface AnalyticsOptions {
  transactions: AnalyticsTx[];
  categories: AnalyticsCategory[];
  /** Início do período (inclusivo, dia civil). */
  start: Date;
  /** Fim do período (inclusivo, dia civil). */
  end: Date;
  /** 'all' ou id da conta. */
  accountId?: string;
  base: AnalysisBase;
  level: AnalysisLevel;
  /** Nome (já resolvido no nível) da categoria de despesa filtrada. */
  categoryFilter?: string | null;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function endOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(23, 59, 59, 999);
  return copy;
}

const MONTH_LABELS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

export function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthLabel(date: Date): string {
  return `${MONTH_LABELS[date.getMonth()]}/${String(date.getFullYear()).slice(2)}`;
}

/** Transferência entre contas (inclui pernas de pagamento de fatura). */
export function isTransferTx(tx: AnalyticsTx): boolean {
  return tx.type === 'transfer' || tx.category === 'Transferência' || Boolean(tx.invoiceAccountId);
}

/** Data que posiciona o lançamento na análise, conforme a base. */
export function analysisDate(tx: AnalyticsTx, base: AnalysisBase): Date | null {
  if (base === 'due') {
    return toDateValue(tx.dueDate) ?? toDateValue(tx.date);
  }
  return toDateValue(tx.date);
}

interface ResolvedCategory {
  name: string;
  color: string;
}

/** Nome/cor da categoria no nível escolhido (pai quando level='category'). */
export function resolveCategory(
  name: string,
  categories: AnalyticsCategory[],
  level: AnalysisLevel
): ResolvedCategory {
  const cat = categories.find((c) => c.name === name);
  if (!cat) return { name, color: '#64748b' };
  if (level === 'category' && cat.parentId) {
    const parent = categories.find((c) => c.id === cat.parentId);
    if (parent) return { name: parent.name, color: parent.color };
  }
  return { name: cat.name, color: cat.color };
}

/** Partes de despesa de um lançamento (splits ou categoria única). */
function expenseParts(
  tx: AnalyticsTx,
  categories: AnalyticsCategory[],
  level: AnalysisLevel
): Array<{ name: string; color: string; amount: number }> {
  if (tx.splits && tx.splits.length > 0) {
    return tx.splits.map((split) => ({
      ...resolveCategory(split.category, categories, level),
      amount: Number(split.amount) || 0,
    }));
  }
  return [{ ...resolveCategory(tx.category, categories, level), amount: Number(tx.amount) || 0 }];
}

interface PreparedTx {
  tx: AnalyticsTx;
  date: Date;
}

/** Lançamentos do período/conta, sem transferências, com a data-base. */
function prepare(options: AnalyticsOptions): PreparedTx[] {
  const start = startOfDay(options.start);
  const end = endOfDay(options.end);
  const result: PreparedTx[] = [];
  for (const tx of options.transactions) {
    if (isTransferTx(tx)) continue;
    if (tx.type !== 'income' && tx.type !== 'expense') continue;
    if (options.accountId && options.accountId !== 'all' && tx.accountId !== options.accountId) continue;
    const date = analysisDate(tx, options.base);
    if (!date || date < start || date > end) continue;
    result.push({ tx, date });
  }
  return result;
}

/** Valor de despesa que conta (respeita filtro de categoria e splits). */
function expenseAmount(prepared: PreparedTx, options: AnalyticsOptions): number {
  if (prepared.tx.type !== 'expense') return 0;
  const parts = expenseParts(prepared.tx, options.categories, options.level);
  if (!options.categoryFilter) {
    return parts.reduce((sum, part) => sum + part.amount, 0);
  }
  return parts
    .filter((part) => part.name === options.categoryFilter)
    .reduce((sum, part) => sum + part.amount, 0);
}

export interface MonthBucket {
  key: string;
  label: string;
  start: Date;
  end: Date;
}

/** Meses civis cobertos pelo período, em ordem, sem buracos. */
export function monthBuckets(start: Date, end: Date): MonthBucket[] {
  const buckets: MonthBucket[] = [];
  let cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  const last = new Date(end.getFullYear(), end.getMonth(), 1);
  while (cursor <= last) {
    const bucketStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const bucketEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);
    buckets.push({ key: monthKey(bucketStart), label: monthLabel(bucketStart), start: bucketStart, end: bucketEnd });
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }
  return buckets;
}

export interface IncomeExpensePoint {
  key: string;
  label: string;
  income: number;
  expense: number;
  net: number;
}

/** Entradas × saídas por mês (saldo líquido = entradas − saídas). */
export function incomeExpenseByMonth(options: AnalyticsOptions): IncomeExpensePoint[] {
  const points = new Map<string, IncomeExpensePoint>(
    monthBuckets(options.start, options.end).map((bucket) => [
      bucket.key,
      { key: bucket.key, label: bucket.label, income: 0, expense: 0, net: 0 },
    ])
  );
  for (const prepared of prepare(options)) {
    const point = points.get(monthKey(prepared.date));
    if (!point) continue;
    if (prepared.tx.type === 'income') point.income += Number(prepared.tx.amount) || 0;
    else point.expense += expenseAmount(prepared, options);
  }
  for (const point of points.values()) {
    point.income = round2(point.income);
    point.expense = round2(point.expense);
    point.net = round2(point.income - point.expense);
  }
  return [...points.values()];
}

/**
 * Entradas × saídas por semana do mês (1–7, 8–14, 15–21, 22–fim).
 * Pensado para o período de 1 mês, onde mês a mês seria uma barra só.
 */
export function incomeExpenseByWeek(options: AnalyticsOptions): IncomeExpensePoint[] {
  const monthStart = new Date(options.start.getFullYear(), options.start.getMonth(), 1);
  const lastDay = new Date(options.start.getFullYear(), options.start.getMonth() + 1, 0).getDate();
  const ranges: Array<[number, number]> = [
    [1, 7],
    [8, 14],
    [15, 21],
    [22, lastDay],
  ];
  const points: IncomeExpensePoint[] = ranges.map(([from, to], index) => ({
    key: `${monthKey(monthStart)}-w${index + 1}`,
    label: `${from}–${to}`,
    income: 0,
    expense: 0,
    net: 0,
  }));
  for (const prepared of prepare(options)) {
    const day = prepared.date.getDate();
    const index = ranges.findIndex(([from, to]) => day >= from && day <= to);
    if (index < 0) continue;
    const point = points[index];
    if (prepared.tx.type === 'income') point.income += Number(prepared.tx.amount) || 0;
    else point.expense += expenseAmount(prepared, options);
  }
  for (const point of points) {
    point.income = round2(point.income);
    point.expense = round2(point.expense);
    point.net = round2(point.income - point.expense);
  }
  return points;
}

export interface CategorySeries {
  name: string;
  color: string;
  total: number;
}

export interface CategoryByMonth {
  /** Top categorias do período (+ 'Outras' quando sobra), por total desc. */
  categories: CategorySeries[];
  /** Um ponto por mês: { key, label, total, [categoria]: valor }. */
  months: Array<{ key: string; label: string; total: number } & Record<string, string | number>>;
}

/**
 * Despesas por categoria, mês a mês: as `topN` maiores categorias do
 * período viram série própria; o resto soma em 'Outras'.
 */
export function expensesByCategoryByMonth(options: AnalyticsOptions, topN = 7): CategoryByMonth {
  const buckets = monthBuckets(options.start, options.end);
  const totals = new Map<string, CategorySeries>();
  const perMonth = new Map<string, Map<string, number>>(buckets.map((b) => [b.key, new Map()]));

  for (const prepared of prepare(options)) {
    if (prepared.tx.type !== 'expense') continue;
    const month = perMonth.get(monthKey(prepared.date));
    if (!month) continue;
    for (const part of expenseParts(prepared.tx, options.categories, options.level)) {
      if (options.categoryFilter && part.name !== options.categoryFilter) continue;
      const series = totals.get(part.name) ?? { name: part.name, color: part.color, total: 0 };
      series.total += part.amount;
      totals.set(part.name, series);
      month.set(part.name, (month.get(part.name) ?? 0) + part.amount);
    }
  }

  const ranked = [...totals.values()].sort((a, b) => b.total - a.total);
  const top = ranked.slice(0, topN);
  const rest = ranked.slice(topN);
  const categories: CategorySeries[] = top.map((c) => ({ ...c, total: round2(c.total) }));
  if (rest.length > 0) {
    categories.push({
      name: 'Outras',
      color: '#94a3b8',
      total: round2(rest.reduce((sum, c) => sum + c.total, 0)),
    });
  }
  const topNames = new Set(top.map((c) => c.name));

  const months = buckets.map((bucket) => {
    const values = perMonth.get(bucket.key) ?? new Map<string, number>();
    const point: { key: string; label: string; total: number } & Record<string, string | number> = {
      key: bucket.key,
      label: bucket.label,
      total: 0,
    };
    for (const category of categories) point[category.name] = 0;
    for (const [name, value] of values) {
      const seriesName = topNames.has(name) ? name : 'Outras';
      point[seriesName] = round2((point[seriesName] as number) + value);
      point.total += value;
    }
    point.total = round2(point.total);
    return point;
  });

  return { categories, months };
}

export interface CategoryRankingItem extends CategorySeries {
  /** Participação no total de despesas do período, 0–100. */
  percent: number;
}

/** Ranking de despesas por categoria no período inteiro, com %. */
export function categoryRanking(options: AnalyticsOptions): CategoryRankingItem[] {
  const totals = new Map<string, CategorySeries>();
  for (const prepared of prepare(options)) {
    if (prepared.tx.type !== 'expense') continue;
    for (const part of expenseParts(prepared.tx, options.categories, options.level)) {
      if (options.categoryFilter && part.name !== options.categoryFilter) continue;
      const series = totals.get(part.name) ?? { name: part.name, color: part.color, total: 0 };
      series.total += part.amount;
      totals.set(part.name, series);
    }
  }
  const grandTotal = [...totals.values()].reduce((sum, c) => sum + c.total, 0);
  return [...totals.values()]
    .sort((a, b) => b.total - a.total)
    .map((c) => ({
      ...c,
      total: round2(c.total),
      percent: grandTotal > 0 ? round2((c.total / grandTotal) * 100) : 0,
    }));
}

export interface PeriodSummary {
  income: number;
  expense: number;
  net: number;
  /** net / income (0–1, pode passar de 1 ou ficar negativo); null sem entradas. */
  savingsRate: number | null;
  avgExpensePerDay: number;
  days: number;
  previous: { income: number; expense: number; net: number };
  /** Variação % vs. período anterior; null quando o anterior é zero. */
  variation: { incomePct: number | null; expensePct: number | null; netDiff: number };
}

function totalsOf(options: AnalyticsOptions): { income: number; expense: number } {
  let income = 0;
  let expense = 0;
  for (const prepared of prepare(options)) {
    if (prepared.tx.type === 'income') income += Number(prepared.tx.amount) || 0;
    else expense += expenseAmount(prepared, options);
  }
  return { income: round2(income), expense: round2(expense) };
}

/**
 * Período anterior equivalente: se o período é de meses civis inteiros
 * (ex.: últimos 3 meses), compara com os mesmos N meses anteriores;
 * senão, com a janela de mesma duração imediatamente anterior.
 */
function previousPeriod(start: Date, end: Date): { start: Date; end: Date } {
  const isWholeMonths =
    start.getDate() === 1 &&
    end.getDate() === new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
  if (isWholeMonths) {
    const months =
      (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth()) + 1;
    const prevEnd = new Date(start.getFullYear(), start.getMonth(), 0);
    const prevStart = new Date(start.getFullYear(), start.getMonth() - months, 1);
    return { start: prevStart, end: prevEnd };
  }
  const durationMs = endOfDay(end).getTime() - startOfDay(start).getTime();
  const prevEnd = new Date(startOfDay(start).getTime() - 1);
  const prevStart = new Date(prevEnd.getTime() - durationMs);
  return { start: prevStart, end: prevEnd };
}

export function summarizePeriod(options: AnalyticsOptions): PeriodSummary {
  const { income, expense } = totalsOf(options);
  const net = round2(income - expense);
  const days = Math.max(
    1,
    Math.round((startOfDay(options.end).getTime() - startOfDay(options.start).getTime()) / 86400000) + 1
  );
  const prev = previousPeriod(options.start, options.end);
  const prevTotals = totalsOf({ ...options, start: prev.start, end: prev.end });
  const prevNet = round2(prevTotals.income - prevTotals.expense);
  const pct = (current: number, previous: number) =>
    previous !== 0 ? round2(((current - previous) / Math.abs(previous)) * 100) : null;
  return {
    income,
    expense,
    net,
    savingsRate: income > 0 ? round2((net / income) * 1000) / 1000 : null,
    avgExpensePerDay: round2(expense / days),
    days,
    previous: { income: prevTotals.income, expense: prevTotals.expense, net: prevNet },
    variation: {
      incomePct: pct(income, prevTotals.income),
      expensePct: pct(expense, prevTotals.expense),
      netDiff: round2(net - prevNet),
    },
  };
}

export interface UpcomingDuePoint {
  key: string;
  label: string;
  /** Restante das faturas de crédito que vencem no mês. */
  invoice: number;
  /** Débitos em aberto que vencem no mês. */
  openDebit: number;
  total: number;
}

/**
 * Próximos vencimentos (janela de `days` dias a partir de hoje), por mês:
 * fatura de crédito pelo RESTANTE (pagamento já registrado não conta de
 * novo) + débitos em aberto. Vencidos ainda não pagos entram no mês atual.
 * Legado sem isPaid com vencimento futuro conta como aberto, igual aos
 * avisos de vencimento; legado vencido sem marcação é histórico pago.
 */
export function upcomingDueByMonth(input: {
  transactions: AnalyticsTx[];
  accountId?: string;
  today?: Date;
  days?: number;
}): UpcomingDuePoint[] {
  const today = startOfDay(input.today ?? new Date());
  const horizon = new Date(today);
  horizon.setDate(horizon.getDate() + (input.days ?? 90));
  const buckets = monthBuckets(today, horizon);
  const points = new Map<string, UpcomingDuePoint>(
    buckets.map((bucket) => [
      bucket.key,
      { key: bucket.key, label: bucket.label, invoice: 0, openDebit: 0, total: 0 },
    ])
  );
  const bucketFor = (date: Date): UpcomingDuePoint | undefined => {
    if (date > endOfDay(horizon)) return undefined;
    // Vencido (antes de hoje) cai no mês atual: continua devendo agora.
    const key = date < today ? monthKey(today) : monthKey(date);
    return points.get(key);
  };
  const accountMatches = (accountId: string) =>
    !input.accountId || input.accountId === 'all' || accountId === input.accountId;

  // Faturas: summarizeInvoices precisa de TODOS os lançamentos para somar
  // o já pago (a perna pode sair de outra conta); filtra depois.
  for (const summary of summarizeInvoices(input.transactions).values()) {
    if (summary.remaining <= 0.005) continue;
    if (!accountMatches(summary.accountId)) continue;
    const due = toDateValue(summary.dueDate);
    if (!due) continue;
    const point = bucketFor(startOfDay(due));
    if (point) point.invoice += summary.remaining;
  }

  for (const tx of input.transactions) {
    if (tx.type !== 'expense' || tx.paymentType !== 'debit') continue;
    if (isTransferTx(tx)) continue;
    if (!accountMatches(tx.accountId)) continue;
    const due = toDateValue(tx.dueDate) ?? toDateValue(tx.date);
    if (!due) continue;
    const dueDay = startOfDay(due);
    const isOpenDebit =
      tx.isPaid === false || (tx.isPaid === undefined && dueDay >= today);
    if (!isOpenDebit) continue;
    const point = bucketFor(dueDay);
    if (point) point.openDebit += Number(tx.amount) || 0;
  }

  for (const point of points.values()) {
    point.invoice = round2(point.invoice);
    point.openDebit = round2(point.openDebit);
    point.total = round2(point.invoice + point.openDebit);
  }
  return [...points.values()];
}
