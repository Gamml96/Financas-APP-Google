/**
 * Núcleo server-side do módulo de investimentos para a API pública v1.
 *
 * Mantém as mesmas regras de cálculo do app (preço médio ponderado, cotas de
 * fundos, renda fixa pré/pós com índices do BCB e cotas virtuais) e busca os
 * dados de mercado atuais:
 * - ações/FIIs/ETFs: Yahoo Finance (fallback brapi.dev)
 * - fundos: cota oficial da CVM (cache no Firestore via cvmFunds)
 * - renda fixa: CDI/Selic/IPCA do Banco Central (SGS)
 */

import process from 'node:process';
import {
  brazilTodayIso,
  getLatestFundQuotes,
  isValidCnpj,
  normalizeCnpjDigits,
  type FundQuoteResult,
} from './cvmFunds.js';
import {
  analyzeDerivatives,
  type DerivativeKind,
  type DerivativeSide,
  type DerivativeSummary,
  type OptionType,
} from './derivatives.js';
import {
  fetchTesouroQuotes,
  isValidContractedRate,
  isValidTesouroBondRef,
  tesouroBondKey,
  type TesouroBondQuote,
  type TesouroBondRef,
} from './tesouro.js';

export type { TesouroBondQuote, TesouroBondRef };
export { isValidTesouroBondRef };

// ---------------------------------------------------------------------------
// Tipos e utilitários
// ---------------------------------------------------------------------------

export const INVESTMENT_TYPES = ['stock', 'fii', 'etf', 'fund', 'fixed_income'] as const;
export type InvestmentType = (typeof INVESTMENT_TYPES)[number];

export type InvestmentOperationType =
  | 'buy'
  | 'sell'
  | 'adjust'
  | 'income'
  | 'corporate'
  | 'derivative';
export type { DerivativeKind, DerivativeSide, DerivativeSummary, OptionType };
/** Origem do lançamento: importado do extrato da B3 ou lançado manualmente. */
export type OperationSource = 'b3' | 'manual';
export const OPERATION_SOURCES: OperationSource[] = ['b3', 'manual'];

/**
 * Origem efetiva da operação, sem migração: campo `source` explícito manda;
 * operação antiga da reconstrução (externalId `recon2026-*`) ou da
 * importação B3 (id determinístico `b3-*`) conta como B3; o resto, manual.
 */
export function operationSource(operation: {
  id?: string | null;
  source?: OperationSource | null;
  externalId?: string | null;
}): OperationSource {
  if (operation.source === 'b3' || operation.source === 'manual') return operation.source;
  if (operation.externalId?.startsWith('recon2026-')) return 'b3';
  if (operation.id?.startsWith('b3-')) return 'b3';
  return 'manual';
}


/** Evento corporativo (`corporate`): split/grupamento preservam custo; bonificação pode somar custo de ata. */
export type CorporateKind = 'bonus' | 'split' | 'reverse_split';
export const CORPORATE_KINDS: CorporateKind[] = ['bonus', 'split', 'reverse_split'];
export const CORPORATE_KIND_LABEL: Record<CorporateKind, string> = {
  bonus: 'Bonificação em ativos',
  split: 'Desdobramento (split)',
  reverse_split: 'Grupamento (inplit)',
};

/** Tipo do provento recebido (operação `income`): não é aporte nem venda. */
export type IncomeKind =
  | 'dividend'
  | 'jcp'
  | 'fund_income'
  | 'interest'
  | 'lending'
  | 'reimbursement'
  | 'other';
export const INCOME_KINDS: IncomeKind[] = [
  'dividend',
  'jcp',
  'fund_income',
  'interest',
  'lending',
  'reimbursement',
  'other',
];

/**
 * Modo do ajuste de posição:
 * - `reconcile`: conferência (mantém o preço médio e corrige a quantidade).
 * - `initial`: posição inicial (reancora custo e recalcula o preço médio).
 */
export type InvestmentAdjustMode = 'reconcile' | 'initial';

export const INVESTMENT_TYPE_ORDER: InvestmentType[] = [
  'stock',
  'fii',
  'etf',
  'fund',
  'fixed_income',
];

export const INVESTMENT_TYPE_LABELS: Record<InvestmentType, string> = {
  stock: 'Ação',
  fii: 'FII',
  etf: 'ETF',
  fund: 'Fundo',
  fixed_income: 'Renda Fixa',
};

export interface Investment {
  id: string;
  userId: string;
  name: string;
  nickname?: string | null;
  ticker?: string | null;
  type: InvestmentType;
  manualValue?: number | null;
  manualValueAt?: unknown;
  fundCnpj?: string | null;
  fundSubclass?: string | null;
  fixedIncome?: FixedIncomeConfig | null;
  tesouro?: TesouroBondRef | null;
  notes?: string | null;
  externalId?: string | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface InvestmentOperation {
  id: string;
  userId: string;
  investmentId: string;
  type: InvestmentOperationType;
  date: unknown;
  quantity: number;
  unitPrice: number;
  amount: number;
  quotaDate?: string | null;
  /** Tesouro: taxa contratada da compra em % a.a. (Selic: ágio/deságio) */
  contractedRate?: number | null;
  externalId?: string | null;
  /** Ajuste: 'reconcile' (conferência) ou 'initial' (posição inicial). Só em type='adjust' */
  adjustMode?: InvestmentAdjustMode | null;
  /** Ajuste: quanto a posição em R$ foi corrigida em relação à estimativa do app */
  correctionValue?: number | null;
  /** Ajuste: quantas unidades/cotas foram corrigidas */
  correctionQuantity?: number | null;
  /** Provento: tipo do rendimento recebido. Só em type='income' */
  incomeKind?: IncomeKind | null;
  /** Evento corporativo: tipo. Só em type='corporate'; quantity é o delta (bônus/split somam, grupamento subtrai). Em bonus, amount/unitPrice são o custo fiscal de ata (opcional). */
  corporateKind?: CorporateKind | null;
  /** Derivativo: só 'option' por enquanto (futuros fora). Só em type='derivative' */
  derivativeKind?: DerivativeKind | null;
  derivativeCode?: string | null;
  derivativeSide?: DerivativeSide | null;
  optionType?: OptionType | null;
  derivativeExpiry?: string | null;
  derivativeUnderlying?: string | null;
  /** Liquidação da ação: flag manual do código da série exercida nela */
  derivativeExerciseCode?: string | null;
  /**
   * Corretora da operação (id de `userSettings.brokerFees`), para estimar
   * a taxa no IR/DARF. Só compra/venda de ação/ETF/FII e opção; ausente/
   * null = sem corretora (taxa estimada zero, com aviso no DARF).
   */
  brokerId?: string | null;
  /** Origem do lançamento; ausente em operação antiga (ver operationSource) */
  source?: OperationSource | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export function isTickerInvestment(type: string): boolean {
  return type === 'stock' || type === 'fii' || type === 'etf';
}

export function normalizeTicker(value: unknown): string {
  return String(value ?? '')
    .toUpperCase()
    .replace(/\.SA$/i, '')
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

/** Converte Timestamp do Firestore / Date / string em Date (sem quebrar). */
export function toDate(value: unknown): Date {
  if (!value) return new Date(0);
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    const ts = value as { toDate?: unknown; seconds?: unknown };
    if (typeof ts.toDate === 'function') return (ts.toDate as () => Date)();
    if (typeof ts.seconds === 'number') return new Date(ts.seconds * 1000);
  }
  const parsed = new Date(value as string | number);
  return isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

const SP_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Data no calendário de São Paulo (YYYY-MM-DD), sem depender do TZ do servidor. */
export function toIsoDateSP(value: unknown): string {
  const date = toDate(value);
  if (!date.getTime()) return '';
  const parts = SP_DATE_FORMATTER.formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function todayIsoSP(): string {
  return brazilTodayIso();
}

export function fundQuoteKey(cnpj: string, subclass?: string | null): string {
  return `${normalizeCnpjDigits(cnpj)}|${String(subclass || '').trim()}`;
}

// ---------------------------------------------------------------------------
// Renda fixa (mesmas regras de src/services/fixedIncome.ts)
// ---------------------------------------------------------------------------

export type FixedIncomeRateType = 'pre' | 'post';
export type FixedIncomeIndexer = 'cdi' | 'selic' | 'ipca';
export type FixedIncomePostMode = 'percent' | 'spread';

export interface FixedIncomeConfig {
  rateType: FixedIncomeRateType;
  indexer?: FixedIncomeIndexer;
  postMode?: FixedIncomePostMode;
  rate?: number;
  indexPercent?: number;
  base?: 252 | 365;
}

export interface IndicesData {
  cdi: Array<[string, number]>;
  selic: Array<[string, number]>;
  ipca: Array<[string, number]>;
  fetchedAt?: string;
}

export interface FixedIncomeEstimate {
  value: number;
  invested: number;
  pnl: number;
  pnlPct: number;
  warnings: string[];
}

export interface FixedIncomeQuotaEstimate {
  quantity: number;
  currentQuota: number;
  baseDate: string;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isValidFixedIncomeConfig(config: unknown): config is FixedIncomeConfig {
  if (!config || typeof config !== 'object') return false;
  const cfg = config as Record<string, unknown>;
  if (cfg.rateType !== 'pre' && cfg.rateType !== 'post') return false;
  if (cfg.base !== undefined && cfg.base !== 252 && cfg.base !== 365) return false;

  const validRate = isFiniteNumber(cfg.rate) && cfg.rate >= 0 && cfg.rate <= 1000;
  if (cfg.rateType === 'pre') return validRate;

  if (cfg.indexer === 'ipca') return validRate;
  if (cfg.indexer !== 'cdi' && cfg.indexer !== 'selic') return false;

  if (cfg.postMode === 'spread') return validRate;
  if (cfg.postMode === 'percent' || cfg.postMode === undefined) {
    return isFiniteNumber(cfg.indexPercent) && cfg.indexPercent > 0 && cfg.indexPercent <= 1000;
  }
  return false;
}

export function normalizeFixedIncomeConfig(config: FixedIncomeConfig): FixedIncomeConfig {
  const base: 252 | 365 = config.base === 365 ? 365 : 252;
  if (config.rateType === 'pre') {
    return { rateType: 'pre', rate: Number(config.rate), base };
  }
  const indexer: FixedIncomeIndexer =
    config.indexer === 'selic' ? 'selic' : config.indexer === 'ipca' ? 'ipca' : 'cdi';
  if (indexer === 'ipca') {
    return { rateType: 'post', indexer, rate: Number(config.rate), base };
  }
  if (config.postMode === 'spread') {
    return { rateType: 'post', indexer, postMode: 'spread', rate: Number(config.rate), base };
  }
  return {
    rateType: 'post',
    indexer,
    postMode: 'percent',
    indexPercent: Number(config.indexPercent),
    base,
  };
}

function formatRate(value: number): string {
  return Number(value || 0).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
}

export function fixedIncomeDescription(config?: FixedIncomeConfig | null): string {
  if (!isValidFixedIncomeConfig(config)) return '';
  if (config.rateType === 'pre') {
    return `Pré ${formatRate(config.rate ?? 0)}% a.a.`;
  }
  if (config.indexer === 'ipca') {
    return `IPCA + ${formatRate(config.rate ?? 0)}% a.a.`;
  }
  const label = config.indexer === 'selic' ? 'Selic' : 'CDI';
  if (config.postMode === 'spread') {
    return `${label} + ${formatRate(config.rate ?? 0)}% a.a.`;
  }
  return `${formatRate(config.indexPercent ?? 100)}% do ${label}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function utcMsToIso(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

function addDaysIso(iso: string, days: number): string {
  return utcMsToIso(isoToUtcMs(iso) + days * DAY_MS);
}

function calendarDaysBetween(startIso: string, endIso: string): number {
  return Math.max(0, Math.round((isoToUtcMs(endIso) - isoToUtcMs(startIso)) / DAY_MS));
}

/** Dias úteis (segunda a sexta) em (startIso, endIso], sem considerar feriados. */
function weekdaysExclusive(startIso: string, endIso: string): number {
  const totalDays = calendarDaysBetween(startIso, endIso);
  if (totalDays <= 0) return 0;
  const fullWeeks = Math.floor(totalDays / 7);
  let count = fullWeeks * 5;
  const remainder = totalDays % 7;
  const startDow = new Date(isoToUtcMs(startIso)).getUTCDay();
  for (let i = 1; i <= remainder; i++) {
    const dow = (startDow + i) % 7;
    if (dow >= 1 && dow <= 5) count++;
  }
  return count;
}

function businessDaysBetween(
  startIso: string,
  endIso: string,
  calendar: Array<[string, number]>
): number {
  if (endIso <= startIso) return 0;
  let count = 0;
  let lastDateInRange = '';
  let hasPointAfterEnd = false;
  for (const [date] of calendar) {
    if (date > endIso) {
      hasPointAfterEnd = true;
      break;
    }
    if (date > startIso) {
      count++;
      lastDateInRange = date;
    }
  }
  if (!hasPointAfterEnd) {
    const tailStart = lastDateInRange || startIso;
    count += weekdaysExclusive(tailStart, endIso);
  }
  return count;
}

function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function ipcaFactorBetween(
  ipca: Array<[string, number]>,
  startIso: string,
  endIso: string,
  onMissing?: (month: string) => void
): number {
  if (endIso <= startIso) return 1;
  const byMonth = new Map<string, number>();
  for (const [month, rate] of ipca) byMonth.set(month, rate);

  let factor = 1;
  let month = startIso.slice(0, 7);
  const endMonth = endIso.slice(0, 7);
  let guard = 0;
  while (month <= endMonth && guard < 1200) {
    guard++;
    const dim = daysInMonth(month);
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(dim).padStart(2, '0')}`;
    const firstDay = addDaysIso(startIso, 1) > monthStart ? addDaysIso(startIso, 1) : monthStart;
    const lastDay = endIso < monthEnd ? endIso : monthEnd;
    if (lastDay >= firstDay) {
      const rate = byMonth.get(month);
      if (rate === undefined) {
        onMissing?.(month);
      } else {
        const overlapDays = calendarDaysBetween(firstDay, lastDay) + 1;
        const weight = overlapDays / dim;
        factor *= Math.pow(1 + rate / 100, weight);
      }
    }
    if (month === endMonth) break;
    month = nextMonth(month);
  }
  return factor;
}

function dailyIndexFactor(
  series: Array<[string, number]>,
  startIso: string,
  endIso: string,
  percentOfIndex: number
): number {
  if (endIso <= startIso || series.length === 0) return 1;
  const pct = percentOfIndex / 100;
  let factor = 1;
  let lastRate: number | null = null;
  let lastDate = '';
  let sawFuture = false;

  for (const [date, rate] of series) {
    if (date <= startIso) {
      lastRate = rate;
      lastDate = date;
      continue;
    }
    if (date > endIso) {
      sawFuture = true;
      break;
    }
    factor *= 1 + (rate / 100) * pct;
    lastRate = rate;
    lastDate = date;
  }

  if (!sawFuture && lastRate !== null) {
    const tailStart = lastDate > startIso ? lastDate : startIso;
    const extraDays = weekdaysExclusive(tailStart, endIso);
    for (let i = 0; i < extraDays; i++) {
      factor *= 1 + (lastRate / 100) * pct;
    }
  }
  return factor;
}

function annualFactor(
  annualPct: number,
  startIso: string,
  endIso: string,
  base: 252 | 365,
  calendar: Array<[string, number]>
): number {
  if (endIso <= startIso) return 1;
  const exponent =
    base === 365
      ? calendarDaysBetween(startIso, endIso) / 365
      : businessDaysBetween(startIso, endIso, calendar) / 252;
  return Math.pow(1 + annualPct / 100, exponent);
}

function growthFactor(
  config: FixedIncomeConfig,
  startIso: string,
  endIso: string,
  indices: IndicesData,
  onMissingIpca?: (month: string) => void
): number | null {
  const base: 252 | 365 = config.base === 365 ? 365 : 252;
  const calendar = indices.cdi.length > 0 ? indices.cdi : indices.selic;

  if (config.rateType === 'pre') {
    return annualFactor(Number(config.rate) || 0, startIso, endIso, base, calendar);
  }

  if (config.indexer === 'ipca') {
    if (indices.ipca.length === 0) return null;
    const inflation = ipcaFactorBetween(indices.ipca, startIso, endIso, onMissingIpca);
    const spread = annualFactor(Number(config.rate) || 0, startIso, endIso, base, calendar);
    return inflation * spread;
  }

  const series = config.indexer === 'selic' ? indices.selic : indices.cdi;
  if (series.length === 0) return null;

  if (config.postMode === 'spread') {
    const indexFactor = dailyIndexFactor(series, startIso, endIso, 100);
    const spread = annualFactor(Number(config.rate) || 0, startIso, endIso, base, calendar);
    return indexFactor * spread;
  }

  const percent = Number(config.indexPercent) || 100;
  return dailyIndexFactor(series, startIso, endIso, percent);
}

export function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-');
  return m ? `${m}/${y}` : month;
}

export function estimateFixedIncome(
  asset: Investment,
  operations: InvestmentOperation[],
  indices: IndicesData | null | undefined,
  todayIso: string
): FixedIncomeEstimate | null {
  if (asset.type !== 'fixed_income' || !isValidFixedIncomeConfig(asset.fixedIncome)) return null;
  if (!indices) return null;
  const config = asset.fixedIncome;
  if (!isValidFixedIncomeConfig(config)) return null;

  const currentMonth = todayIso.slice(0, 7);
  const missingIpca = new Set<string>();
  const sorted = sortOperations(operations);
  const anchorInfo = findLatestAnchor(sorted, todayIso);
  const flows = anchorInfo ? sorted.slice(anchorInfo.index + 1) : sorted;

  let invested = 0;
  let total = 0;

  // Ajuste de posição: o saldo conferido vira a base e é corrigido do dia do
  // ajuste para frente. Aportes/resgates anteriores passam a valer pelo ajuste.
  if (anchorInfo && anchorInfo.anchor.value > 0) {
    const anchor = anchorInfo.anchor;
    const anchorFactor = growthFactor(config, anchor.date, todayIso, indices, (month) => {
      if (month < currentMonth) missingIpca.add(month);
    });
    if (anchorFactor === null || !Number.isFinite(anchorFactor)) return null;
    invested += anchor.value;
    total += anchor.value * anchorFactor;
  }

  for (const op of flows) {
    if (op.type === 'adjust' || op.type === 'income' || op.type === 'derivative' || op.type === 'corporate') continue;
    const amount = Math.abs(Number(op.amount) || 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const rawStart = toIsoDateSP(op.date);
    if (!rawStart) continue;
    const startIso = rawStart > todayIso ? todayIso : rawStart;
    const factor = growthFactor(config, startIso, todayIso, indices, (month) => {
      if (month < currentMonth) missingIpca.add(month);
    });
    if (factor === null || !Number.isFinite(factor)) return null;
    const signed = op.type === 'sell' ? -amount : amount;
    invested += signed;
    total += signed * factor;
  }

  const value = Math.max(0, total);
  const pnl = value - invested;
  const pnlPct = invested > 0 ? (pnl / invested) * 100 : 0;
  const warnings: string[] = [];
  if (missingIpca.size > 0) {
    const months = Array.from(missingIpca).sort();
    warnings.push(
      `IPCA sem dado publicado para ${months.map(formatMonthLabel).join(', ')}; o período não foi corrigido.`
    );
  }
  return { value, invested, pnl, pnlPct, warnings };
}

export function estimateFixedIncomeQuotas(
  asset: Investment,
  operations: InvestmentOperation[],
  indices: IndicesData | null | undefined,
  todayIso: string
): FixedIncomeQuotaEstimate | null {
  if (asset.type !== 'fixed_income' || !isValidFixedIncomeConfig(asset.fixedIncome)) return null;
  if (!indices) return null;
  const config = asset.fixedIncome;

  const sorted = sortOperations(operations);
  const anchorInfo = findLatestAnchor(sorted, todayIso);

  const entries: Array<{ type: 'buy' | 'sell'; amount: number; effectiveDate: string }> = [];
  for (const op of anchorInfo ? sorted.slice(anchorInfo.index + 1) : sorted) {
    if (op.type === 'adjust' || op.type === 'income' || op.type === 'derivative' || op.type === 'corporate') continue;
    const amount = Math.abs(Number(op.amount) || 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const rawDate = toIsoDateSP(op.date);
    if (!rawDate) continue;
    entries.push({
      type: op.type === 'sell' ? 'sell' : 'buy',
      amount,
      effectiveDate: rawDate > todayIso ? todayIso : rawDate,
    });
  }

  // O ajuste mais recente vira a data-base da cota virtual: a cota daquele dia
  // vale `valor / quantidade informada` (R$ 1,00 quando só o valor foi informado).
  let baseDate = anchorInfo ? anchorInfo.anchor.date : '';
  let baseQuota = 1;
  if (anchorInfo && anchorInfo.anchor.value > 0) {
    baseQuota =
      anchorInfo.anchor.quantity > 0
        ? anchorInfo.anchor.value / anchorInfo.anchor.quantity
        : 1;
  }
  if (!baseDate) {
    for (const entry of entries) {
      if (!baseDate || entry.effectiveDate < baseDate) baseDate = entry.effectiveDate;
    }
  }
  if (!baseDate) return null;

  let totalQuotas = anchorInfo ? anchorInfo.anchor.value / baseQuota : 0;
  for (const entry of entries) {
    const factor = growthFactor(config, baseDate, entry.effectiveDate, indices);
    if (factor === null) return null;
    const quotaAtDate = baseQuota * factor;
    if (!Number.isFinite(quotaAtDate) || quotaAtDate <= 0) return null;
    const quotas = entry.amount / quotaAtDate;
    totalQuotas += entry.type === 'sell' ? -quotas : quotas;
  }

  const currentFactor = growthFactor(config, baseDate, todayIso, indices);
  if (currentFactor === null) return null;
  const currentQuota = baseQuota * currentFactor;
  if (!Number.isFinite(currentQuota) || currentQuota <= 0) return null;

  return {
    quantity: Math.max(0, totalQuotas),
    currentQuota,
    baseDate,
  };
}

// ---------------------------------------------------------------------------
// Posição e métricas (mesmas regras de src/services/investments.ts)
// ---------------------------------------------------------------------------

export interface PositionAnchor {
  /** Data do ajuste (YYYY-MM-DD) */
  date: string;
  /** Valor da posição informado na conferência (R$) */
  value: number;
  /** Quantidade/cotas informadas ou derivadas (0 quando o ajuste só corrigiu valor) */
  quantity: number;
  /** Modo do ajuste que originou esta âncora */
  mode: InvestmentAdjustMode;
}

/** Lote de compra do Tesouro com taxa contratada (restante após resgates). */
export interface TesouroLot {
  date: string;
  quantity: number;
  amount: number;
  contractedRate: number;
}

export interface TesouroCurve {
  /** Taxa contratada média ponderada pela quantidade restante (% a.a.) */
  contractedRate: number;
  /** Taxa de compra atual do título (% a.a.), quando há catálogo */
  currentRate: number | null;
  /** Valor na curva: cada lote corrigido pela sua taxa contratada */
  curveValue: number;
  marketValue: number | null;
  /** Marcação a mercado: mercado − curva (R$) */
  markToMarketDiff: number | null;
  markToMarketDiffPct: number | null;
}

export interface InvestmentPosition {
  quantity: number;
  averagePrice: number;
  invested: number;
  realizedGain: number;
  operations: InvestmentOperation[];
  fundQuotaMode?: boolean;
  tesouroMode?: boolean;
  tesouroLots?: TesouroLot[];
  /** Ajuste de posição mais recente que ainda vale (ignora ajustes de data futura) */
  anchor?: PositionAnchor | null;
}

export function adjustModeOf(operation: InvestmentOperation): InvestmentAdjustMode {
  return operation.adjustMode === 'initial' ? 'initial' : 'reconcile';
}

/** Delta de quantidade de um evento corporativo (grupamento subtrai). */
export function corporateQuantityDelta(operation: InvestmentOperation): number {
  const qty = Math.abs(Number(operation.quantity) || 0);
  return operation.corporateKind === 'reverse_split' ? -qty : qty;
}

/** Custo fiscal de ata da bonificação (amount manda; unitPrice deriva). */
export function corporateBonusCost(operation: InvestmentOperation): number {
  if (operation.type !== 'corporate' || operation.corporateKind !== 'bonus') return 0;
  const amount = Math.max(0, Number(operation.amount) || 0);
  if (amount > 0) return amount;
  return Math.max(0, Number(operation.quantity) || 0) * Math.max(0, Number(operation.unitPrice) || 0);
}

/** Aplica evento corporativo; bonificação soma custo de ata, split/grupamento preservam custo. */
function applyCorporate(state: { quantity: number; totalCost: number; averagePrice: number }, operation: InvestmentOperation): void {
  state.totalCost += corporateBonusCost(operation);
  state.quantity = Math.max(0, state.quantity + corporateQuantityDelta(operation));
  if (state.quantity <= 1e-9) { state.quantity = 0; state.totalCost = 0; state.averagePrice = 0; return; }
  state.averagePrice = state.totalCost / state.quantity;
}

export function findLatestAnchor(
  sortedOperations: InvestmentOperation[],
  throughIso?: string | null
): { operation: InvestmentOperation; index: number; anchor: PositionAnchor } | null {
  let found: { operation: InvestmentOperation; index: number; anchor: PositionAnchor } | null = null;
  sortedOperations.forEach((operation, index) => {
    if (operation.type !== 'adjust') return;
    const date = toIsoDateSP(operation.date);
    if (!date) return;
    if (throughIso && date > throughIso) return;
    found = {
      operation,
      index,
      anchor: {
        date,
        value: Math.max(0, Number(operation.amount) || 0),
        quantity: Math.max(0, Number(operation.quantity) || 0),
        mode: adjustModeOf(operation),
      },
    };
  });
  return found;
}

/** Aplica um ajuste de posição ao estado (quantidade/custo/preço médio). */
function applyAdjust(state: {
  quantity: number;
  totalCost: number;
  averagePrice: number;
}, operation: InvestmentOperation): void {
  const mode = adjustModeOf(operation);
  const opQuantity = Math.max(0, Number(operation.quantity) || 0);
  const opAmount = Math.max(0, Number(operation.amount) || 0);
  const opUnitPrice = Math.max(0, Number(operation.unitPrice) || 0);

  if (mode === 'initial') {
    state.quantity = opQuantity;
    state.totalCost = opAmount;
    state.averagePrice = opQuantity > 0 ? opAmount / opQuantity : 0;
    return;
  }

  // Conferência: mantém o preço médio e ajusta a quantidade para o que a
  // corretora mostra. Sem preço médio ainda, usa o preço unitário do ajuste.
  if (state.averagePrice <= 0 && opUnitPrice > 0) state.averagePrice = opUnitPrice;
  if (opQuantity > 0) state.quantity = opQuantity;
  state.totalCost = state.quantity * state.averagePrice;
}

/** Ajustes acumulam quanto o app precisou corrigir a posição do usuário. */
export function sumAdjustCorrections(operations: InvestmentOperation[]): {
  value: number;
  quantity: number;
  count: number;
} {
  let value = 0;
  let quantity = 0;
  let count = 0;
  for (const op of operations) {
    if (op.type !== 'adjust') continue;
    count++;
    value += Number(op.correctionValue) || 0;
    quantity += Number(op.correctionQuantity) || 0;
  }
  return { value, quantity, count };
}

export function sortOperations(operations: InvestmentOperation[]): InvestmentOperation[] {
  return [...operations].sort((a, b) => {
    const dateDiff = toDate(a.date).getTime() - toDate(b.date).getTime();
    if (dateDiff !== 0) return dateDiff;
    return toDate(a.createdAt).getTime() - toDate(b.createdAt).getTime();
  });
}

export function computePosition(
  asset: Investment,
  operations: InvestmentOperation[]
): InvestmentPosition {
  const sorted = sortOperations(operations);

  const nonAdjust = sorted.filter((op) => op.type === 'buy' || op.type === 'sell');
  const allOpsHaveQuotas =
    nonAdjust.length > 0 &&
    nonAdjust.every((op) => Number(op.quantity) > 0 && Number(op.unitPrice) > 0);

  const tesouroMode = asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro);
  if (tesouroMode || (asset.type === 'fund' && allOpsHaveQuotas)) {
    let quantity = 0;
    let totalCost = 0;
    let averageCost = 0;
    let realizedGain = 0;
    // Lotes do Tesouro com taxa contratada: resgate baixa proporcionalmente
    // de todos os lotes (sem FIFO), mantendo a curva coerente com a posição.
    let tesouroLots: TesouroLot[] = [];
    const scaleLots = (factor: number) => {
      tesouroLots = tesouroLots
        .map((lot) => ({ ...lot, quantity: lot.quantity * factor, amount: lot.amount * factor }))
        .filter((lot) => lot.quantity > 1e-9);
    };

    for (const op of sorted) {
      const opQuantity = Math.max(0, Number(op.quantity) || 0);
      const amount = Math.abs(Number(op.amount) || 0);
      const opUnitPrice = Math.max(0, Number(op.unitPrice) || 0);

      if (op.type === 'adjust') {
        const quantityBefore = quantity;
        const state = { quantity, totalCost, averagePrice: averageCost };
        applyAdjust(state, op);
        quantity = state.quantity;
        totalCost = state.totalCost;
        averageCost = state.averagePrice;
        if (tesouroMode) {
          if (adjustModeOf(op) === 'initial') {
            tesouroLots =
              isValidContractedRate(op.contractedRate) && quantity > 0 && totalCost > 0
                ? [
                    {
                      date: toIsoDateSP(op.date),
                      quantity,
                      amount: totalCost,
                      contractedRate: op.contractedRate,
                    },
                  ]
                : [];
          } else if (quantityBefore > 0) {
            scaleLots(quantity / quantityBefore);
          } else if (
            isValidContractedRate(op.contractedRate) &&
            quantity > 0 &&
            totalCost > 0
          ) {
            tesouroLots = [
              {
                date: toIsoDateSP(op.date),
                quantity,
                amount: totalCost,
                contractedRate: op.contractedRate,
              },
            ];
          }
        }
        continue;
      }

      if (op.type === 'income' || op.type === 'derivative') continue; // provento/derivativo não mexe na posição
      if (op.type === 'corporate') {
        const state = { quantity, totalCost, averagePrice: averageCost };
        applyCorporate(state, op);
        quantity = state.quantity; totalCost = state.totalCost; averageCost = state.averagePrice;
        continue;
      }

      if (op.type === 'sell') {
        const quantityBefore = quantity;
        const soldQuantity = Math.min(opQuantity, quantity);
        const proceeds = opQuantity > 0 ? amount * (soldQuantity / opQuantity) : 0;
        realizedGain += proceeds - soldQuantity * averageCost;
        quantity -= soldQuantity;
        if (quantity <= 1e-9) {
          quantity = 0;
          totalCost = 0;
          averageCost = 0;
          tesouroLots = [];
        } else {
          totalCost = quantity * averageCost;
          if (tesouroMode && quantityBefore > 0) scaleLots(quantity / quantityBefore);
        }
      } else {
        const cost = amount > 0 ? amount : opQuantity * opUnitPrice;
        totalCost += cost;
        quantity += opQuantity;
        averageCost = quantity > 0 ? totalCost / quantity : 0;
        if (tesouroMode && isValidContractedRate(op.contractedRate) && opQuantity > 0 && cost > 0) {
          tesouroLots.push({
            date: toIsoDateSP(op.date),
            quantity: opQuantity,
            amount: cost,
            contractedRate: op.contractedRate,
          });
        }
      }
    }

    return {
      quantity,
      averagePrice: averageCost,
      invested: totalCost,
      realizedGain,
      operations: sorted,
      fundQuotaMode: !tesouroMode,
      tesouroMode,
      tesouroLots: tesouroMode ? tesouroLots : undefined,
      anchor: findLatestAnchor(sorted)?.anchor ?? null,
    };
  }

  if (!isTickerInvestment(asset.type)) {
    let invested = 0;
    for (const op of sorted) {
      if (op.type === 'adjust') {
        invested = Math.max(0, Number(op.amount) || 0);
        continue;
      }
      if (op.type === 'income' || op.type === 'corporate' || op.type === 'derivative') continue; // provento/evento/derivativo não é aporte
      const amount = Math.abs(Number(op.amount) || 0);
      invested += op.type === 'sell' ? -amount : amount;
    }
    return {
      quantity: 0,
      averagePrice: 0,
      invested,
      realizedGain: 0,
      operations: sorted,
      fundQuotaMode: false,
      anchor: findLatestAnchor(sorted)?.anchor ?? null,
    };
  }

  let quantity = 0;
  let totalCost = 0;
  let averagePrice = 0;
  let realizedGain = 0;
  // Exercício de opção: o prêmio ajusta o custo da compra ou o valor da
  // venda da ação liquidada (a operação de derivativo em si não mexe na
  // quantidade nem no preço médio).
  const exerciseAdjustments = analyzeDerivatives(sorted).stockAdjustments;

  for (const op of sorted) {
    const opQuantity = Math.max(0, Number(op.quantity) || 0);
    const opPrice = Math.max(0, Number(op.unitPrice) || 0);

    if (op.type === 'adjust') {
      const state = { quantity, totalCost, averagePrice };
      applyAdjust(state, op);
      quantity = state.quantity;
      totalCost = state.totalCost;
      averagePrice = state.averagePrice;
      continue;
    }

    if (op.type === 'income' || op.type === 'derivative') continue; // provento/derivativo não mexe na posição
    if (op.type === 'corporate') {
      const state = { quantity, totalCost, averagePrice };
      applyCorporate(state, op);
      quantity = state.quantity; totalCost = state.totalCost; averagePrice = state.averagePrice;
      continue;
    }
    const opAmount = opQuantity * opPrice;

    if (op.type === 'sell') {
      const soldQuantity = Math.min(opQuantity, quantity);
      const exerciseAdjustment =
        opQuantity > 0 ? (exerciseAdjustments.get(op.id) || 0) * (soldQuantity / opQuantity) : 0;
      realizedGain += (opPrice - averagePrice) * soldQuantity + exerciseAdjustment;
      quantity -= soldQuantity;
      if (quantity <= 1e-9) {
        quantity = 0;
        totalCost = 0;
        averagePrice = 0;
      } else {
        totalCost = quantity * averagePrice;
      }
    } else {
      totalCost += opAmount + (exerciseAdjustments.get(op.id) || 0);
      quantity += opQuantity;
      averagePrice = quantity > 0 ? totalCost / quantity : 0;
    }
  }

  return {
    quantity,
    averagePrice,
    invested: totalCost,
    realizedGain,
    operations: sorted,
    anchor: findLatestAnchor(sorted)?.anchor ?? null,
  };
}

/** Descrição do último ajuste de posição que vale hoje. */
export interface AdjustInfo extends PositionAnchor {
  correctionValue: number;
  correctionQuantity: number;
}

export function buildAdjustInfo(position: InvestmentPosition): AdjustInfo | null {
  if (!position.anchor) return null;
  const adjustOps = position.operations.filter((op) => op.type === 'adjust');
  const lastOp = adjustOps[adjustOps.length - 1];
  return {
    ...position.anchor,
    correctionValue: Number(lastOp?.correctionValue) || 0,
    correctionQuantity: Number(lastOp?.correctionQuantity) || 0,
  };
}

export type AssetValueSource =
  | 'market'
  | 'fund_quota'
  | 'tesouro_market'
  | 'fixed_estimate'
  | 'manual'
  | 'invested';

export interface AssetMetrics {
  position: InvestmentPosition;
  quantity: number;
  averagePrice: number;
  currentPrice: number;
  hasMarketPrice: boolean;
  invested: number;
  currentValue: number;
  pnl: number;
  pnlPct: number;
  realizedGain: number;
  incomeYear: number;
  incomeTotal: number;
  yieldOnCostPct: number | null;
  /** Derivativos (opções) ligados ao papel; null sem nenhuma série */
  derivatives: DerivativeSummary | null;
  manualValue: number | null;
  valueSource: AssetValueSource;
  estimatedValue: number | null;
  referenceDate: string | null;
  fixedIncomeQuotas?: FixedIncomeQuotaEstimate | null;
  /** Curva × mercado do Tesouro (null sem taxa contratada em toda a posição) */
  tesouroCurve?: TesouroCurve | null;
  lastAdjust: AdjustInfo | null;
  adjustCorrections: { value: number; quantity: number; count: number };
}

export interface AssetMetricsOptions {
  fundQuota?: { quota: number; date?: string | null } | null;
  fixedIncomeEstimate?: number | null;
  fixedIncomeQuotas?: FixedIncomeQuotaEstimate | null;
  tesouroQuote?: { puSell: number; date?: string | null; rateBuy?: number | null } | null;
  /** Índices BCB para o valor na curva do Tesouro (IPCA/Selic) */
  tesouroIndices?: IndicesData | null;
  todayIso?: string;
}

/**
 * Curva × mercado do Tesouro, lote a lote pela taxa contratada de cada
 * compra. Convenções (mesmas da renda fixa comum, base 252):
 * Prefixado (1+taxa)^(du/252); IPCA+ = IPCA do período (BCB, pró-rata no
 * mês) × (1+taxa real)^(du/252); Selic = fator Selic diária ×
 * (1+ágio)^(du/252). Aproximação do PU teórico oficial (VNA/convenções do
 * título) — compara curva × mercado, não precifica resgate. Só existe
 * quando toda a quantidade restante tem taxa contratada; sem taxa ou com
 * cobertura parcial, retorna null em vez de inventar curva.
 */
export function computeTesouroCurve(input: {
  family: TesouroBondRef['family'];
  lots: TesouroLot[];
  quantity: number;
  marketValue: number | null;
  currentRate: number | null;
  indices: IndicesData | null | undefined;
  todayIso: string;
}): TesouroCurve | null {
  const lots = input.lots.filter((lot) => lot.quantity > 1e-9 && lot.amount > 0);
  const ratedQuantity = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (input.quantity <= 1e-9 || lots.length === 0) return null;
  if (Math.abs(ratedQuantity - input.quantity) > Math.max(1e-6, input.quantity * 1e-6)) {
    return null;
  }
  const indices: IndicesData = input.indices || { cdi: [], selic: [], ipca: [] };
  let curveValue = 0;
  let weightedRate = 0;
  for (const lot of lots) {
    const config: FixedIncomeConfig =
      input.family === 'prefixado'
        ? { rateType: 'pre', rate: lot.contractedRate, base: 252 }
        : input.family === 'ipca'
          ? { rateType: 'post', indexer: 'ipca', rate: lot.contractedRate, base: 252 }
          : {
              rateType: 'post',
              indexer: 'selic',
              postMode: 'spread',
              rate: lot.contractedRate,
              base: 252,
            };
    const factor =
      !lot.date || input.todayIso <= lot.date
        ? 1
        : growthFactor(config, lot.date, input.todayIso, indices);
    if (factor === null || !Number.isFinite(factor)) return null;
    curveValue += lot.amount * factor;
    weightedRate += lot.contractedRate * lot.quantity;
  }
  const marketValue =
    input.marketValue !== null && Number.isFinite(input.marketValue) ? input.marketValue : null;
  const diff = marketValue !== null ? marketValue - curveValue : null;
  return {
    contractedRate: weightedRate / ratedQuantity,
    currentRate:
      input.currentRate !== null && Number.isFinite(input.currentRate) ? input.currentRate : null,
    curveValue,
    marketValue,
    markToMarketDiff: diff,
    markToMarketDiffPct: diff !== null && curveValue > 0 ? (diff / curveValue) * 100 : null,
  };
}

function readManualValue(asset: Investment): number | null {
  return typeof asset.manualValue === 'number' && isFinite(asset.manualValue) && asset.manualValue >= 0
    ? asset.manualValue
    : null;
}

/** Soma proventos recebidos (total e ano de `todayIso`, fuso SP). */
export function summarizeIncome(
  operations: InvestmentOperation[],
  todayIso?: string
): { incomeYear: number; incomeTotal: number } {
  const year = (todayIso || toIsoDateSP(new Date())).slice(0, 4);
  let incomeYear = 0;
  let incomeTotal = 0;
  for (const op of operations) {
    if (op.type !== 'income') continue;
    const amount = Math.abs(Number(op.amount) || 0);
    incomeTotal += amount;
    if (toIsoDateSP(op.date).startsWith(year)) incomeYear += amount;
  }
  return { incomeYear, incomeTotal };
}

export function computeAssetMetrics(
  asset: Investment,
  operations: InvestmentOperation[],
  marketPrice?: number | null,
  options: AssetMetricsOptions = {}
): AssetMetrics {
  const position = computePosition(asset, operations);
  const income = summarizeIncome(operations, options.todayIso);
  const incomeFields = {
    incomeYear: income.incomeYear,
    incomeTotal: income.incomeTotal,
    yieldOnCostPct:
      position.invested > 0 ? (income.incomeYear / position.invested) * 100 : null,
  };
  const derivativeSummary = analyzeDerivatives(operations, options.todayIso);
  const derivativeFields = {
    derivatives: derivativeSummary.series.length > 0 ? derivativeSummary : null,
  };
  const lastAdjust = buildAdjustInfo(position);
  const adjustCorrections = sumAdjustCorrections(position.operations);

  if (isTickerInvestment(asset.type)) {
    const validMarket =
      typeof marketPrice === 'number' && isFinite(marketPrice) && marketPrice > 0 ? marketPrice : null;
    const currentPrice = validMarket ?? position.averagePrice;
    const currentValue = position.quantity * currentPrice;
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    return {
      position,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice,
      hasMarketPrice: validMarket !== null,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
      manualValue: null,
      valueSource: 'market',
      estimatedValue: null,
      referenceDate: null,
      fixedIncomeQuotas: null,
      lastAdjust,
      adjustCorrections,
    };
  }

  if (asset.type === 'fund') {
    const manual = readManualValue(asset);
    const quotaCandidate = options.fundQuota;
    const validQuota =
      quotaCandidate &&
      typeof quotaCandidate.quota === 'number' &&
      isFinite(quotaCandidate.quota) &&
      quotaCandidate.quota > 0
        ? quotaCandidate
        : null;

    if (position.fundQuotaMode) {
      if (validQuota) {
        const currentValue = position.quantity * validQuota.quota;
        const pnl = currentValue - position.invested;
        const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
        return {
          position,
          quantity: position.quantity,
          averagePrice: position.averagePrice,
          currentPrice: validQuota.quota,
          hasMarketPrice: true,
          invested: position.invested,
          currentValue,
          pnl,
          pnlPct,
          realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
          manualValue: null,
          valueSource: 'fund_quota',
          estimatedValue: null,
          referenceDate: validQuota.date || null,
          fixedIncomeQuotas: null,
          lastAdjust,
          adjustCorrections,
        };
      }
      const currentValue = manual ?? Math.max(0, position.invested);
      const pnl = currentValue - position.invested;
      const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
      return {
        position,
        quantity: position.quantity,
        averagePrice: position.averagePrice,
        currentPrice: 0,
        hasMarketPrice: false,
        invested: position.invested,
        currentValue,
        pnl,
        pnlPct,
        realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
        manualValue: manual,
        valueSource: manual !== null ? 'manual' : 'invested',
        estimatedValue: null,
        referenceDate: null,
        fixedIncomeQuotas: null,
        lastAdjust,
        adjustCorrections,
      };
    }

    const currentValue = manual ?? Math.max(0, position.invested);
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    return {
      position,
      quantity: 0,
      averagePrice: 0,
      currentPrice: 0,
      hasMarketPrice: false,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: 0,
    ...incomeFields,
      ...derivativeFields,
      ...incomeFields,
      ...derivativeFields,
      manualValue: manual,
      valueSource: manual !== null ? 'manual' : 'invested',
      estimatedValue: null,
      referenceDate: null,
      fixedIncomeQuotas: null,
      lastAdjust,
      adjustCorrections,
    };
  }

  // Tesouro Direto: títulos x PU de venda; sem PU, manual/investido sinalizado.
  if (position.tesouroMode) {
    const manual = readManualValue(asset);
    const quoteCandidate = options.tesouroQuote;
    const validQuote =
      quoteCandidate &&
      typeof quoteCandidate.puSell === 'number' &&
      isFinite(quoteCandidate.puSell) &&
      quoteCandidate.puSell > 0
        ? quoteCandidate
        : null;
    // Conversão de renda fixa genérica: operação legada só com amount
    // deixa quantity=0 com invested>0. Valor de mercado seria 0 e
    // apagaria a posição; cai para investido sinalizado até o ajuste
    // inicial informar a quantidade de títulos.
    const marketValue =
      validQuote && position.quantity > 0
        ? position.quantity * validQuote.puSell
        : null;
    const currentValue = manual ?? marketValue ?? Math.max(0, position.invested);
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    const tesouroCurve = isValidTesouroBondRef(asset.tesouro)
      ? computeTesouroCurve({
          family: asset.tesouro.family,
          lots: position.tesouroLots || [],
          quantity: position.quantity,
          marketValue,
          currentRate:
            validQuote && typeof validQuote.rateBuy === 'number' && isFinite(validQuote.rateBuy)
              ? validQuote.rateBuy
              : null,
          indices: options.tesouroIndices,
          todayIso: options.todayIso || todayIsoSP(),
        })
      : null;
    return {
      position,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice: validQuote ? validQuote.puSell : 0,
      hasMarketPrice: validQuote !== null,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
      manualValue: manual,
      valueSource: manual !== null ? 'manual' : marketValue !== null ? 'tesouro_market' : 'invested',
      estimatedValue: marketValue,
      referenceDate: validQuote?.date || null,
      fixedIncomeQuotas: null,
      tesouroCurve,
      lastAdjust,
      adjustCorrections,
    };
  }

  const manual = readManualValue(asset);
  const estimateRaw = options.fixedIncomeEstimate;
  const estimate =
    typeof estimateRaw === 'number' && isFinite(estimateRaw) && estimateRaw >= 0 ? estimateRaw : null;
  const quotaRaw = options.fixedIncomeQuotas;
  const fixedIncomeQuotas =
    quotaRaw &&
    Number.isFinite(quotaRaw.quantity) &&
    quotaRaw.quantity >= 0 &&
    Number.isFinite(quotaRaw.currentQuota) &&
    quotaRaw.currentQuota > 0
      ? quotaRaw
      : null;
  const currentValue = manual ?? estimate ?? Math.max(0, position.invested);
  const pnl = currentValue - position.invested;
  const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
  return {
    position,
    quantity: fixedIncomeQuotas ? fixedIncomeQuotas.quantity : 0,
    averagePrice:
      fixedIncomeQuotas && fixedIncomeQuotas.quantity > 0
        ? position.invested / fixedIncomeQuotas.quantity
        : 0,
    currentPrice: fixedIncomeQuotas ? fixedIncomeQuotas.currentQuota : 0,
    hasMarketPrice: false,
    invested: position.invested,
    currentValue,
    pnl,
    pnlPct,
    realizedGain: 0,
    ...incomeFields,
      ...derivativeFields,
    manualValue: manual,
    valueSource: manual !== null ? 'manual' : estimate !== null ? 'fixed_estimate' : 'invested',
    estimatedValue: estimate,
    referenceDate: null,
    fixedIncomeQuotas,
    lastAdjust,
    adjustCorrections,
  };
}

export interface PortfolioSummary {
  invested: number;
  currentValue: number;
  pnl: number;
  pnlPct: number;
  byType: Array<{
    type: InvestmentType;
    invested: number;
    currentValue: number;
    pnl: number;
    pnlPct: number;
    share: number;
  }>;
}

export function summarizePortfolio(
  assets: Investment[],
  metricsByAsset: Map<string, AssetMetrics>
): PortfolioSummary {
  let invested = 0;
  let currentValue = 0;
  const byTypeTotals = new Map<InvestmentType, { invested: number; currentValue: number }>();

  for (const asset of assets) {
    const metrics = metricsByAsset.get(asset.id);
    if (!metrics) continue;
    invested += metrics.invested;
    currentValue += metrics.currentValue;
    const entry = byTypeTotals.get(asset.type) || { invested: 0, currentValue: 0 };
    entry.invested += metrics.invested;
    entry.currentValue += metrics.currentValue;
    byTypeTotals.set(asset.type, entry);
  }

  const pnl = currentValue - invested;
  const pnlPct = invested > 0 ? (pnl / invested) * 100 : 0;
  const byType = INVESTMENT_TYPE_ORDER.map((type) => {
    const entry = byTypeTotals.get(type);
    if (!entry) return null;
    const typePnl = entry.currentValue - entry.invested;
    return {
      type,
      invested: entry.invested,
      currentValue: entry.currentValue,
      pnl: typePnl,
      pnlPct: entry.invested > 0 ? (typePnl / entry.invested) * 100 : 0,
      share: currentValue > 0 ? (entry.currentValue / currentValue) * 100 : 0,
    };
  }).filter(Boolean) as PortfolioSummary['byType'];

  return { invested, currentValue, pnl, pnlPct, byType };
}

// ---------------------------------------------------------------------------
// Cotações de renda variável (Yahoo Finance + fallback brapi.dev)
// ---------------------------------------------------------------------------

export interface TickerQuote {
  ticker: string;
  price: number;
  currency: string;
  updatedAt: string | null;
  name: string;
  source: 'yahoo' | 'brapi';
}

const TICKER_RE = /^[A-Z0-9]{2,12}$/;
const QUOTE_TIMEOUT_MS = 7000;

async function fetchJson(url: string, timeoutMs = QUOTE_TIMEOUT_MS, bearerToken?: string): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)',
      Accept: 'application/json',
    };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const response = await fetch(url, { signal: controller.signal, headers });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahooQuote(ticker: string): Promise<TickerQuote | null> {
  const symbol = `${ticker}.SA`;
  const data = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`
  );
  const chart = data?.chart as { result?: Array<{ meta?: Record<string, unknown> }> } | undefined;
  const meta = chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!meta || !Number.isFinite(price) || price <= 0) return null;
  const marketTime = Number(meta.regularMarketTime);
  return {
    ticker,
    price,
    currency: String(meta.currency || 'BRL'),
    updatedAt:
      Number.isFinite(marketTime) && marketTime > 0 ? new Date(marketTime * 1000).toISOString() : null,
    name: String(meta.longName || meta.shortName || '').replace(/\s+/g, ' ').trim(),
    source: 'yahoo',
  };
}

async function fetchBrapiQuote(ticker: string): Promise<TickerQuote | null> {
  const token = process.env.BRAPI_TOKEN;
  const data = await fetchJson(
    `https://brapi.dev/api/quote/${encodeURIComponent(ticker)}?fundamental=false&dividends=false`,
    QUOTE_TIMEOUT_MS,
    token
  );
  const item = (data?.results as Array<Record<string, unknown>> | undefined)?.[0];
  const price = Number(item?.regularMarketPrice);
  if (!item || !Number.isFinite(price) || price <= 0) return null;
  let updatedAt: string | null = null;
  if (item.regularMarketTime) {
    const parsed = new Date(item.regularMarketTime as string | number);
    updatedAt = isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return {
    ticker,
    price,
    currency: String(item.currency || 'BRL'),
    updatedAt,
    name: String(item.longName || item.shortName || '').replace(/\s+/g, ' ').trim(),
    source: 'brapi',
  };
}

export async function fetchTickerQuotes(
  rawTickers: string[]
): Promise<{ quotes: Record<string, TickerQuote>; errors: string[] }> {
  const tickers = Array.from(
    new Set(rawTickers.map(normalizeTicker).filter((ticker) => TICKER_RE.test(ticker)))
  ).slice(0, 100);

  const results = await Promise.all(
    tickers.map(async (ticker) => {
      const yahoo = await fetchYahooQuote(ticker);
      if (yahoo) return yahoo;
      return await fetchBrapiQuote(ticker);
    })
  );

  const quotes: Record<string, TickerQuote> = {};
  const errors: string[] = [];
  results.forEach((quote, index) => {
    if (quote) quotes[quote.ticker] = quote;
    else errors.push(tickers[index]);
  });
  return { quotes, errors };
}

// ---------------------------------------------------------------------------
// Índices do Banco Central (SGS) — mesma lógica de api/indices.ts
// ---------------------------------------------------------------------------

const BCB_BASE = 'https://api.bcb.gov.br/dados/serie/bcdata.sgs';
const BCB_TIMEOUT_MS = 15000;
const MIN_FROM_YEAR = 2000;
const DAILY_WINDOW_YEARS = 10;

interface BcbPoint {
  data: string;
  valor: string;
}

interface DateRange {
  from: string;
  to: string;
}

function parseIsoDateStrict(value: unknown): string | null {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return raw;
}

function isoToBcbDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function bcbDateToIso(date: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(date || '').trim());
  if (!match) return null;
  return `${match[3]}-${match[2]}-${match[1]}`;
}

function buildDailyRanges(fromIso: string, todayIso: string): DateRange[] {
  const ranges: DateRange[] = [];
  let start = fromIso;
  let guard = 0;
  while (start <= todayIso && guard < 50) {
    guard++;
    const [y, m, d] = start.split('-').map(Number);
    const endMs = Date.UTC(y + DAILY_WINDOW_YEARS, m - 1, d) - DAY_MS;
    let end = utcMsToIso(endMs);
    if (end > todayIso) end = todayIso;
    ranges.push({ from: start, to: end });
    if (end >= todayIso) break;
    start = utcMsToIso(isoToUtcMs(end) + DAY_MS);
  }
  return ranges;
}

async function fetchBcbSeries(code: number, dataInicial: string, dataFinal?: string): Promise<BcbPoint[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BCB_TIMEOUT_MS);
  try {
    const finalParam = dataFinal ? `&dataFinal=${encodeURIComponent(dataFinal)}` : '';
    const url = `${BCB_BASE}.${code}/dados?formato=json&dataInicial=${encodeURIComponent(dataInicial)}${finalParam}`;
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VidiFinance/1.0 (investimentos)',
        Accept: 'application/json',
      },
    });
    if (!response.ok) throw new Error(`bcb-http-${response.status}`);
    const data = await response.json();
    return Array.isArray(data) ? (data as BcbPoint[]) : [];
  } finally {
    clearTimeout(timer);
  }
}

function parseDailyPoints(points: BcbPoint[]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const point of points) {
    const iso = bcbDateToIso(point?.data);
    const value = Number(point?.valor);
    if (iso && Number.isFinite(value)) out.push([iso, value]);
  }
  return out;
}

function parseMonthlyPoints(points: BcbPoint[]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const point of points) {
    const iso = bcbDateToIso(point?.data);
    const value = Number(point?.valor);
    if (iso && Number.isFinite(value)) out.push([iso.slice(0, 7), value]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0]));
  return out;
}

async function fetchBcbDailySeries(
  code: number,
  ranges: DateRange[]
): Promise<Array<[string, number]> | null> {
  const results = await Promise.allSettled(
    ranges.map((range) => fetchBcbSeries(code, isoToBcbDate(range.from), isoToBcbDate(range.to)))
  );
  const merged = new Map<string, number>();
  let anySuccess = false;
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    anySuccess = true;
    for (const [date, value] of parseDailyPoints(result.value)) merged.set(date, value);
  }
  if (!anySuccess) return null;
  return Array.from(merged.entries()).sort((a, b) => a[0].localeCompare(b[0]));
}

export async function fetchIndicesFrom(fromIsoRaw: string): Promise<IndicesData | null> {
  const todayIso = todayIsoSP();
  let fromIso = parseIsoDateStrict(fromIsoRaw) || `${todayIso.slice(0, 4)}-01-01`;
  if (Number(fromIso.slice(0, 4)) < MIN_FROM_YEAR) fromIso = `${MIN_FROM_YEAR}-01-01`;
  if (fromIso > todayIso) fromIso = todayIso;

  const dataInicial = isoToBcbDate(`${fromIso.slice(0, 7)}-01`);
  const dailyRanges = buildDailyRanges(fromIso, todayIso);

  const [cdi, selic, ipcaResult] = await Promise.all([
    fetchBcbDailySeries(12, dailyRanges),
    fetchBcbDailySeries(11, dailyRanges),
    fetchBcbSeries(433, dataInicial).then(
      (points) => parseMonthlyPoints(points),
      () => null
    ),
  ]);

  if (cdi === null && selic === null && ipcaResult === null) return null;
  return {
    cdi: cdi || [],
    selic: selic || [],
    ipca: ipcaResult || [],
    fetchedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Cotas atuais de fundos (CVM)
// ---------------------------------------------------------------------------

export async function fetchFundQuotesForAssets(
  assets: Investment[]
): Promise<{ quotesByKey: Map<string, FundQuoteResult>; warnings: string[] }> {
  const groups = new Map<string, { subclass: string | null; cnpjs: Set<string> }>();
  const targets: Array<{ cnpj: string; subclass: string | null }> = [];

  for (const asset of assets) {
    if (asset.type !== 'fund') continue;
    const cnpj = normalizeCnpjDigits(asset.fundCnpj);
    if (!isValidCnpj(cnpj)) continue;
    const subclass = String(asset.fundSubclass || '').trim() || null;
    targets.push({ cnpj, subclass });
    const groupKey = subclass || '';
    let group = groups.get(groupKey);
    if (!group) {
      group = { subclass, cnpjs: new Set() };
      groups.set(groupKey, group);
    }
    group.cnpjs.add(cnpj);
  }

  const quotesByKey = new Map<string, FundQuoteResult>();
  const warnings: string[] = [];

  await Promise.all(
    Array.from(groups.values()).map(async (group) => {
      try {
        const results = await getLatestFundQuotes(Array.from(group.cnpjs), group.subclass);
        for (const [cnpj, quote] of Object.entries(results)) {
          if (quote) quotesByKey.set(fundQuoteKey(cnpj, group.subclass), quote);
        }
      } catch (error) {
        console.warn('[api/v1 investments] falha ao consultar cotas da CVM:', error);
        warnings.push('Não foi possível atualizar todas as cotas de fundos na CVM.');
      }
    })
  );

  void targets;
  return { quotesByKey, warnings };
}

// ---------------------------------------------------------------------------
// Avaliação da carteira com dados de mercado atuais
// ---------------------------------------------------------------------------

export interface AssetMarketDetails {
  quoteSource: 'yahoo' | 'brapi' | 'cvm' | 'bcb' | 'tesouro' | null;
  quoteAt: string | null;
}

export interface PortfolioEvaluation {
  metricsByAsset: Map<string, AssetMetrics>;
  marketByAsset: Map<string, AssetMarketDetails>;
  warnings: string[];
}

export async function evaluateInvestments(
  assets: Investment[],
  operations: InvestmentOperation[]
): Promise<PortfolioEvaluation> {
  const opsByAsset = new Map<string, InvestmentOperation[]>();
  for (const operation of operations) {
    const list = opsByAsset.get(operation.investmentId) || [];
    list.push(operation);
    opsByAsset.set(operation.investmentId, list);
  }

  const tickers = Array.from(
    new Set(
      assets
        .filter((asset) => isTickerInvestment(asset.type))
        .map((asset) => normalizeTicker(asset.ticker || ''))
        .filter((ticker) => TICKER_RE.test(ticker))
    )
  );

  const fundAssets = assets.filter(
    (asset) => asset.type === 'fund' && isValidCnpj(normalizeCnpjDigits(asset.fundCnpj))
  );
  const fixedAssets = assets.filter(
    (asset) =>
      asset.type === 'fixed_income' &&
      !isValidTesouroBondRef(asset.tesouro) &&
      isValidFixedIncomeConfig(asset.fixedIncome)
  );
  const tesouroRefs = Array.from(
    new Map(
      assets
        .filter((asset) => asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro))
        .map((asset) => {
          const ref = asset.tesouro as TesouroBondRef;
          return [tesouroBondKey(ref), ref] as const;
        })
    ).values()
  );

  let indicesFrom = '';
  const indicesAssets = [
    ...fixedAssets,
    // Curva do Tesouro IPCA+/Selic precisa das séries do BCB desde a compra
    ...assets.filter(
      (asset) =>
        asset.type === 'fixed_income' &&
        isValidTesouroBondRef(asset.tesouro) &&
        asset.tesouro.family !== 'prefixado' &&
        (opsByAsset.get(asset.id) || []).some((op) => isValidContractedRate(op.contractedRate))
    ),
  ];
  for (const asset of indicesAssets) {
    for (const op of opsByAsset.get(asset.id) || []) {
      const iso = toIsoDateSP(op.date);
      if (!iso) continue;
      if (!indicesFrom || iso < indicesFrom) indicesFrom = iso;
    }
  }

  const todayIso = todayIsoSP();
  const [tickerResult, fundResult, indices, tesouroResult] = await Promise.all([
    tickers.length > 0
      ? fetchTickerQuotes(tickers).catch(() => ({ quotes: {} as Record<string, TickerQuote>, errors: tickers }))
      : Promise.resolve({ quotes: {} as Record<string, TickerQuote>, errors: [] as string[] }),
    fundAssets.length > 0
      ? fetchFundQuotesForAssets(fundAssets).catch(() => ({
          quotesByKey: new Map<string, FundQuoteResult>(),
          warnings: ['Não foi possível atualizar as cotas de fundos na CVM.'],
        }))
      : Promise.resolve({ quotesByKey: new Map<string, FundQuoteResult>(), warnings: [] as string[] }),
    indicesFrom
      ? fetchIndicesFrom(indicesFrom).catch(() => null)
      : Promise.resolve(null as IndicesData | null),
    tesouroRefs.length > 0
      ? fetchTesouroQuotes(tesouroRefs).catch(() => ({
          quotes: {} as Record<string, TesouroBondQuote>,
          stale: false,
        }))
      : Promise.resolve({ quotes: {} as Record<string, TesouroBondQuote>, stale: false }),
  ]);

  const warnings: string[] = [];
  if (tickerResult.errors.length > 0) {
    warnings.push(`Sem cotação atual para: ${tickerResult.errors.join(', ')}.`);
  }
  warnings.push(...fundResult.warnings);
  if (indicesFrom && !indices) {
    warnings.push(
      'Não foi possível carregar os índices do Banco Central; a renda fixa usará o valor manual ou o valor investido.'
    );
  }

  const metricsByAsset = new Map<string, AssetMetrics>();
  const marketByAsset = new Map<string, AssetMarketDetails>();

  for (const asset of assets) {
    const operationsForAsset = opsByAsset.get(asset.id) || [];
    let marketPrice: number | null = null;
    let fundQuota: { quota: number; date?: string | null } | null = null;
    let fixedIncomeEstimate: number | null = null;
    let fixedIncomeQuotas: FixedIncomeQuotaEstimate | null = null;
    let tesouroQuote: { puSell: number; date?: string | null; rateBuy?: number | null } | null = null;
    let marketDetails: AssetMarketDetails = { quoteSource: null, quoteAt: null };

    if (isTickerInvestment(asset.type)) {
      const ticker = normalizeTicker(asset.ticker || '');
      const quote = ticker ? tickerResult.quotes[ticker] : null;
      if (quote) {
        marketPrice = quote.price;
        marketDetails = { quoteSource: quote.source, quoteAt: quote.updatedAt };
      }
    } else if (asset.type === 'fund') {
      const cnpj = normalizeCnpjDigits(asset.fundCnpj);
      const subclass = String(asset.fundSubclass || '').trim() || null;
      if (isValidCnpj(cnpj)) {
        const quote = fundResult.quotesByKey.get(fundQuoteKey(cnpj, subclass));
        if (quote && quote.quota > 0) {
          fundQuota = { quota: quote.quota, date: quote.date };
          marketDetails = { quoteSource: 'cvm', quoteAt: quote.date || null };
        } else {
          const allOpsHaveQuotas =
            operationsForAsset.length > 0 &&
            operationsForAsset.every(
              (op) => Number(op.quantity) > 0 && Number(op.unitPrice) > 0
            );
          if (allOpsHaveQuotas) warnings.push(`Sem cota atual da CVM para ${asset.name}.`);
        }
      } else {
        warnings.push(`${asset.name} está sem CNPJ de fundo válido; usando valor manual ou aportes.`);
      }
    } else if (asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro)) {
      const quote = tesouroResult.quotes[tesouroBondKey(asset.tesouro)];
      if (quote && quote.puSell > 0) {
        tesouroQuote = { puSell: quote.puSell, date: quote.date, rateBuy: quote.rateBuy };
        marketDetails = { quoteSource: 'tesouro', quoteAt: quote.date || null };
      } else {
        warnings.push(
          `Sem PU atual do Tesouro para ${asset.name} (título vencido ou fora do arquivo oficial); usando valor manual ou investido.`
        );
      }
    } else if (asset.type === 'fixed_income') {
      if (indices && isValidFixedIncomeConfig(asset.fixedIncome)) {
        const estimate = estimateFixedIncome(asset, operationsForAsset, indices, todayIso);
        fixedIncomeEstimate = estimate ? estimate.value : null;
        fixedIncomeQuotas = estimateFixedIncomeQuotas(asset, operationsForAsset, indices, todayIso);
        if (estimate?.warnings?.length) {
          for (const warning of estimate.warnings) warnings.push(`${asset.name}: ${warning}`);
        }
        if (estimate) {
          marketDetails = { quoteSource: 'bcb', quoteAt: todayIso };
        }
      }
    }

    if (
      asset.type === 'fixed_income' &&
      isValidTesouroBondRef(asset.tesouro) &&
      tesouroQuote
    ) {
      const pos = computePosition(asset, operationsForAsset);
      if (pos.quantity <= 0 && pos.invested > 0) {
        warnings.push(
          `${asset.name} foi convertido para Tesouro sem quantidade de títulos nas operações antigas; usando o valor investido. Faça um ajuste de posição inicial com a quantidade para ativar o valor de mercado.`
        );
      }
    }
    const metrics = computeAssetMetrics(asset, operationsForAsset, marketPrice, {
      fundQuota,
      fixedIncomeEstimate,
      fixedIncomeQuotas,
      tesouroQuote,
      tesouroIndices: indices,
      todayIso,
    });
    metricsByAsset.set(asset.id, metrics);
    marketByAsset.set(asset.id, marketDetails);
  }

  return { metricsByAsset, marketByAsset, warnings };
}
