/**
 * Renda fixa: configuração de rentabilidade e estimativa de valor atual.
 *
 * A estimativa corrige cada aporte (e cada resgate, subtraindo) da data da
 * movimentação até hoje usando os índices oficiais do Banco Central (CDI,
 * Selic e IPCA), obtidos via `/api/indices`.
 *
 * É uma aproximação: não considera IR, IOF, taxas de administração/custódia,
 * carência, vencimento nem eventos de crédito.
 */

import {
  findLatestAnchor,
  sortOperations,
  toIsoDate,
  type Investment,
  type InvestmentOperation,
} from './investments';
import { sessionHeaders } from './sessionHeaders';

export type FixedIncomeRateType = 'pre' | 'post';
export type FixedIncomeIndexer = 'cdi' | 'selic' | 'ipca';
export type FixedIncomePostMode = 'percent' | 'spread';

export interface FixedIncomeConfig {
  rateType: FixedIncomeRateType;
  /** Pós-fixado: indexador (CDI, Selic ou IPCA) */
  indexer?: FixedIncomeIndexer;
  /** Pós-fixado CDI/Selic: '% do indexador' ou 'indexador + spread' */
  postMode?: FixedIncomePostMode;
  /** Pré-fixado: taxa % a.a. | Pós com spread: spread % a.a. */
  rate?: number;
  /** Pós '% do indexador': percentual do indexador (ex.: 110 = 110% do CDI) */
  indexPercent?: number;
  /** Base de dias da taxa anual: 252 (dias úteis) ou 365 (dias corridos) */
  base?: 252 | 365;
}

export interface IndicesData {
  /** Pontos [YYYY-MM-DD, taxa % ao dia] */
  cdi: Array<[string, number]>;
  /** Pontos [YYYY-MM-DD, taxa % ao dia] */
  selic: Array<[string, number]>;
  /** Pontos [YYYY-MM, variação % no mês] */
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

/** Remove campos que não se aplicam ao tipo escolhido (para salvar no Firestore). */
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

/** Texto curto da rentabilidade, ex.: "110% do CDI", "IPCA + 6% a.a.". */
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

export function fixedIncomeBaseLabel(config?: FixedIncomeConfig | null): string {
  return config?.base === 365 ? 'dias corridos (base 365)' : 'dias úteis (base 252)';
}

// ---------------------------------------------------------------------------
// Datas e dias úteis
// ---------------------------------------------------------------------------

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

/**
 * Conta dias úteis em (startIso, endIso] usando as datas da série do BCB
 * (que só traz dias úteis) quando disponíveis. Depois do último ponto
 * publicado, aproxima pelos dias de semana restantes.
 */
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

/**
 * Estima o valor atual de um investimento de renda fixa.
 * Retorna null quando não há configuração válida, dados de índices ou quando
 * falta a série necessária para o indexador escolhido.
 */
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
    const rawStart = toIsoDate(op.date);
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

export interface FixedIncomeQuotaEstimate {
  /** Quantidade de cotas calculadas (cota base R$ 1,00 na data-base) */
  quantity: number;
  /** Valor estimado da cota hoje (R$ por cota) */
  currentQuota: number;
  /** Data-base em que a cota valia R$ 1,00 (primeira movimentação) */
  baseDate: string;
}

/**
 * Calcula uma quantidade de cotas para renda fixa, usando uma cota virtual
 * que vale R$ 1,00 na data da primeira movimentação e é corrigida pela mesma
 * rentabilidade do investimento. Cada aporte compra cotas pela cota do dia e
 * cada resgate vende cotas pela cota do dia.
 *
 * É apenas uma forma de exibir "quantas cotas" a posição representa; o valor
 * atual continua sendo o da estimativa (`estimateFixedIncome`).
 */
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
    const rawDate = toIsoDate(op.date);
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

export function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-');
  return m ? `${m}/${y}` : month;
}

// ---------------------------------------------------------------------------
// Busca de índices (proxy /api/indices) com cache local
// ---------------------------------------------------------------------------

const INDEX_CACHE_KEY = 'vidi_investment_indices_v1';
const INDEX_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const INDEX_REQUEST_TIMEOUT_MS = 25000;

interface CachedIndices {
  from: string;
  data: IndicesData;
  fetchedAt: number;
}

function parseSeries(raw: unknown): Array<[string, number]> {
  if (!Array.isArray(raw)) return [];
  const out: Array<[string, number]> = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const key = String(item[0] ?? '');
    const value = Number(item[1]);
    if (key && Number.isFinite(value)) out.push([key, value]);
  }
  return out;
}

function parseIndicesPayload(raw: unknown): IndicesData {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    cdi: parseSeries(obj.cdi),
    selic: parseSeries(obj.selic),
    ipca: parseSeries(obj.ipca),
    fetchedAt: typeof obj.fetchedAt === 'string' ? obj.fetchedAt : undefined,
  };
}

function readIndicesCache(): CachedIndices | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(INDEX_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.from !== 'string' || typeof parsed.fetchedAt !== 'number') return null;
    return {
      from: parsed.from,
      fetchedAt: parsed.fetchedAt,
      data: parseIndicesPayload(parsed.data),
    };
  } catch {
    return null;
  }
}

function writeIndicesCache(entry: CachedIndices): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(INDEX_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // Armazenamento cheio/indisponível: ignora o cache local
  }
}

/**
 * Retorna índices do cache local se cobrirem a data inicial pedida.
 * Com `allowStale`, devolve mesmo vencido (desde que cubra `fromIso`) para
 * exibição imediata enquanto a atualização acontece.
 */
export function loadCachedIndices(fromIso: string, options: { allowStale?: boolean } = {}): IndicesData | null {
  const cached = readIndicesCache();
  if (!cached) return null;
  if (cached.from > fromIso) return null;
  if (!options.allowStale && Date.now() - cached.fetchedAt >= INDEX_CACHE_MAX_AGE_MS) return null;
  return cached.data;
}

export async function fetchIndices(fromIso: string, options: { force?: boolean } = {}): Promise<IndicesData> {
  if (!options.force) {
    const cached = loadCachedIndices(fromIso);
    if (cached) return cached;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INDEX_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`/api/indices?from=${encodeURIComponent(fromIso)}`, {
      headers: await sessionHeaders(),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Falha ao buscar índices (${response.status})`);
    }
    const raw = await response.json();
    const data = parseIndicesPayload(raw);
    writeIndicesCache({ from: fromIso, data, fetchedAt: Date.now() });
    return data;
  } finally {
    clearTimeout(timer);
  }
}
