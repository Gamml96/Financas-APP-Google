/**
 * Tesouro Direto (fase 1) no cliente: Selic, Prefixado e IPCA+ sem juros
 * semestrais. Catálogo oficial e PU atual vêm do endpoint interno
 * autenticado `/api/tesouro` (Tesouro Transparente no servidor, com
 * cache); a série histórica de PU vem de `/api/history`.
 *
 * Valor de mercado = quantidade de títulos × PU de venda (resgate).
 */

import { auth } from '../firebase';

export type TesouroFamily = 'selic' | 'prefixado' | 'ipca';

export interface TesouroBondRef {
  family: TesouroFamily;
  /** Vencimento YYYY-MM-DD */
  maturity: string;
}

export interface TesouroBondQuote {
  family: TesouroFamily;
  maturity: string;
  name: string;
  /** Data-base do PU (YYYY-MM-DD) */
  date: string;
  rateBuy: number;
  rateSell: number;
  puBuy: number;
  puSell: number;
}

export const TESOURO_FAMILY_LABEL: Record<TesouroFamily, string> = {
  selic: 'Tesouro Selic',
  prefixado: 'Tesouro Prefixado',
  ipca: 'Tesouro IPCA+',
};

export function isValidTesouroBondRef(value: unknown): value is TesouroBondRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  if (ref.family !== 'selic' && ref.family !== 'prefixado' && ref.family !== 'ipca') return false;
  if (typeof ref.maturity !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ref.maturity)) return false;
  const [y, m, d] = ref.maturity.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeTesouroBondRef(ref: TesouroBondRef): TesouroBondRef {
  return { family: ref.family, maturity: ref.maturity };
}

export function tesouroBondName(ref: TesouroBondRef): string {
  return `${TESOURO_FAMILY_LABEL[ref.family]} ${ref.maturity.slice(0, 4)}`;
}

export function tesouroBondKey(ref: TesouroBondRef): string {
  return `${ref.family}|${ref.maturity}`;
}

export function parseTesouroBondKey(raw: unknown): TesouroBondRef | null {
  const match = /^(selic|prefixado|ipca)\|(\d{4}-\d{2}-\d{2})$/.exec(String(raw ?? '').trim());
  if (!match) return null;
  const ref = { family: match[1] as TesouroFamily, maturity: match[2] };
  return isValidTesouroBondRef(ref) ? ref : null;
}

function formatRate(value: number): string {
  return Number(value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Taxa do título em texto: Selic é ágio/deságio sobre a Selic, Prefixado é
 * taxa total, IPCA+ é juro real acima da inflação.
 */
export function tesouroRateLabel(quote: Pick<TesouroBondQuote, 'family' | 'rateBuy'>): string {
  if (!Number.isFinite(quote.rateBuy)) return '';
  if (quote.family === 'selic') {
    return quote.rateBuy === 0
      ? 'Selic'
      : `Selic ${quote.rateBuy > 0 ? '+' : '−'} ${formatRate(Math.abs(quote.rateBuy))}% a.a.`;
  }
  if (quote.family === 'ipca') return `IPCA + ${formatRate(quote.rateBuy)}% a.a.`;
  return `${formatRate(quote.rateBuy)}% a.a.`;
}

// ---------------------------------------------------------------------------
// Busca no endpoint interno autenticado, com cache local
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'vidi_tesouro_quotes_v1';
const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 55000;

interface CachedQuotes {
  quotes: Record<string, TesouroBondQuote>;
  fetchedAt: number;
}

function readCache(): CachedQuotes | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.fetchedAt !== 'number') return null;
    return { quotes: parsed.quotes || {}, fetchedAt: parsed.fetchedAt };
  } catch {
    return null;
  }
}

function writeCache(quotes: Record<string, TesouroBondQuote>): void {
  if (typeof window === 'undefined') return;
  try {
    const previous = readCache();
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ quotes: { ...(previous?.quotes || {}), ...quotes }, fetchedAt: Date.now() })
    );
  } catch {
    // Armazenamento cheio/indisponível: ignora o cache local
  }
}

export function loadCachedTesouroQuotes(
  refs: TesouroBondRef[],
  options: { allowStale?: boolean } = {}
): Record<string, TesouroBondQuote> {
  const cached = readCache();
  if (!cached) return {};
  if (!options.allowStale && Date.now() - cached.fetchedAt >= CACHE_MAX_AGE_MS) return {};
  const out: Record<string, TesouroBondQuote> = {};
  for (const ref of refs) {
    const quote = cached.quotes[tesouroBondKey(ref)];
    if (quote && quote.puSell > 0) out[tesouroBondKey(ref)] = quote;
  }
  return out;
}

async function fetchTesouroJson(path: string): Promise<Record<string, unknown>> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão expirada. Entre novamente.');
  const token = await user.getIdToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(path, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Não foi possível consultar o Tesouro Direto agora (${response.status}).`);
    }
    return (await response.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeQuote(raw: unknown): TesouroBondQuote | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const ref = { family: obj.family, maturity: obj.maturity };
  if (!isValidTesouroBondRef(ref)) return null;
  const puSell = Number(obj.puSell);
  if (!Number.isFinite(puSell) || puSell <= 0) return null;
  return {
    family: ref.family,
    maturity: ref.maturity,
    name: typeof obj.name === 'string' && obj.name ? obj.name : tesouroBondName(ref),
    date: typeof obj.date === 'string' ? obj.date : '',
    rateBuy: Number(obj.rateBuy),
    rateSell: Number(obj.rateSell),
    puBuy: Number(obj.puBuy),
    puSell,
  };
}

/** Catálogo oficial de títulos à venda (fase 1), com taxa e PU do dia. */
export async function fetchTesouroCatalog(): Promise<TesouroBondQuote[]> {
  const data = await fetchTesouroJson('/api/tesouro');
  const bonds = Array.isArray(data.bonds) ? data.bonds : [];
  const quotes = bonds
    .map(normalizeQuote)
    .filter((quote): quote is TesouroBondQuote => Boolean(quote));
  writeCache(Object.fromEntries(quotes.map((quote) => [tesouroBondKey(quote), quote])));
  return quotes;
}

/** PU atual dos títulos pedidos (chave ausente = sem PU no arquivo). */
export async function fetchTesouroQuotes(
  refs: TesouroBondRef[],
  options: { force?: boolean } = {}
): Promise<Record<string, TesouroBondQuote>> {
  const unique = Array.from(new Map(refs.map((ref) => [tesouroBondKey(ref), ref])).values());
  if (unique.length === 0) return {};
  if (!options.force) {
    const cached = loadCachedTesouroQuotes(unique);
    if (Object.keys(cached).length === unique.length) return cached;
  }
  const params = new URLSearchParams({ bonds: unique.map(tesouroBondKey).join(',') });
  const data = await fetchTesouroJson(`/api/tesouro?${params.toString()}`);
  const rawQuotes =
    data.quotes && typeof data.quotes === 'object'
      ? (data.quotes as Record<string, unknown>)
      : {};
  const quotes: Record<string, TesouroBondQuote> = {};
  for (const [key, raw] of Object.entries(rawQuotes)) {
    const quote = normalizeQuote(raw);
    if (quote) quotes[key] = quote;
  }
  writeCache(quotes);
  return quotes;
}

// ---------------------------------------------------------------------------
// Taxa contratada, PU na data da operação e valor na curva
// ---------------------------------------------------------------------------

/**
 * Taxa contratada da compra em % a.a.: Prefixado = taxa total, IPCA+ = juro
 * real, Selic = ágio/deságio sobre a Selic (pode ser negativo).
 */
export function isValidContractedRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > -100 && value <= 1000;
}

/** Rótulo da taxa contratada/atual por família (mesma leitura do catálogo). */
export function tesouroContractedRateLabel(family: TesouroFamily, rate: number): string {
  return tesouroRateLabel({ family, rateBuy: rate });
}

export interface TesouroPuOnDate {
  puSell: number;
  /** Data-base do PU (YYYY-MM-DD); pode ser anterior à operação */
  puDate: string;
  exact: boolean;
}

/** Último PU publicado até a data; sem ponto até a data, null (não inventa). */
export function pickTesouroPuOnOrBefore(
  points: Array<[string, number]>,
  dateIso: string
): TesouroPuOnDate | null {
  let best: [string, number] | null = null;
  for (const point of points) {
    if (point[0] > dateIso) break;
    if (point[1] > 0) best = point;
  }
  if (!best) return null;
  return { puSell: best[1], puDate: best[0], exact: best[0] === dateIso };
}

/**
 * Quantidade derivada do valor e do PU do dia da operação (PU de venda da
 * série oficial; o extrato pode diferir pelo spread compra/venda).
 */
export function deriveTesouroQuantity(
  amount: number,
  points: Array<[string, number]>,
  dateIso: string
): { quantity: number; puSell: number; puDate: string; exact: boolean } | null {
  if (!(amount > 0)) return null;
  const picked = pickTesouroPuOnOrBefore(points, dateIso);
  if (!picked) return null;
  return {
    quantity: Math.round((amount / picked.puSell) * 1e8) / 1e8,
    puSell: picked.puSell,
    puDate: picked.puDate,
    exact: picked.exact,
  };
}

/**
 * PU de venda na data da operação (ou anterior mais próximo) pelo endpoint
 * interno. Null quando a série não tem PU até a data — aí a quantidade
 * precisa ser informada manualmente.
 */
export async function fetchTesouroPuForDate(
  ref: TesouroBondRef,
  dateIso: string
): Promise<TesouroPuOnDate | null> {
  const params = new URLSearchParams({ bond: tesouroBondKey(ref), date: dateIso });
  const data = await fetchTesouroJson(`/api/tesouro?${params.toString()}`);
  const puSell = Number(data.puSell);
  const puDate = typeof data.puDate === 'string' ? data.puDate : '';
  if (!Number.isFinite(puSell) || puSell <= 0 || !puDate) return null;
  return { puSell, puDate, exact: data.exact === true };
}

/** Lote de compra do Tesouro com taxa contratada (restante após resgates). */
export interface TesouroLot {
  /** Data da compra (YYYY-MM-DD) */
  date: string;
  /** Títulos restantes do lote */
  quantity: number;
  /** Custo restante do lote (R$) */
  amount: number;
  /** Taxa contratada % a.a. (Selic: ágio/deságio) */
  contractedRate: number;
}

export interface TesouroCurve {
  /** Taxa contratada média ponderada pela quantidade restante (% a.a.) */
  contractedRate: number;
  /** Taxa de compra atual do título (% a.a.), quando há catálogo */
  currentRate: number | null;
  /** Valor na curva: cada lote corrigido pela sua taxa contratada */
  curveValue: number;
  /** Valor a mercado (títulos × PU de venda), quando há PU */
  marketValue: number | null;
  /** Marcação a mercado: mercado − curva (R$) */
  markToMarketDiff: number | null;
  /** Marcação a mercado em % sobre a curva */
  markToMarketDiffPct: number | null;
}

export interface TesouroCurveIndices {
  cdi: Array<[string, number]>;
  selic: Array<[string, number]>;
  ipca: Array<[string, number]>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isoToUtcMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function calendarDaysBetween(startIso: string, endIso: string): number {
  return Math.max(0, Math.round((isoToUtcMs(endIso) - isoToUtcMs(startIso)) / DAY_MS));
}

function weekdaysExclusive(startIso: string, endIso: string): number {
  const totalDays = calendarDaysBetween(startIso, endIso);
  if (totalDays <= 0) return 0;
  const fullWeeks = Math.floor(totalDays / 7);
  let count = fullWeeks * 5;
  const startDow = new Date(isoToUtcMs(startIso)).getUTCDay();
  for (let i = 1; i <= totalDays % 7; i++) {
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
    count += weekdaysExclusive(lastDateInRange || startIso, endIso);
  }
  return count;
}

function annualFactor252(
  annualPct: number,
  startIso: string,
  endIso: string,
  calendar: Array<[string, number]>
): number {
  if (endIso <= startIso) return 1;
  return Math.pow(1 + annualPct / 100, businessDaysBetween(startIso, endIso, calendar) / 252);
}

function dailyIndexFactor(
  series: Array<[string, number]>,
  startIso: string,
  endIso: string
): number {
  if (endIso <= startIso || series.length === 0) return 1;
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
    factor *= 1 + rate / 100;
    lastRate = rate;
    lastDate = date;
  }
  if (!sawFuture && lastRate !== null) {
    const extraDays = weekdaysExclusive(lastDate > startIso ? lastDate : startIso, endIso);
    for (let i = 0; i < extraDays; i++) factor *= 1 + lastRate / 100;
  }
  return factor;
}

function ipcaFactorBetween(
  ipca: Array<[string, number]>,
  startIso: string,
  endIso: string
): number {
  if (endIso <= startIso) return 1;
  const byMonth = new Map(ipca);
  let factor = 1;
  let month = startIso.slice(0, 7);
  const endMonth = endIso.slice(0, 7);
  let guard = 0;
  while (month <= endMonth && guard < 1200) {
    guard++;
    const [y, m] = month.split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(dim).padStart(2, '0')}`;
    const dayAfterStart = new Date(isoToUtcMs(startIso) + DAY_MS).toISOString().slice(0, 10);
    const firstDay = dayAfterStart > monthStart ? dayAfterStart : monthStart;
    const lastDay = endIso < monthEnd ? endIso : monthEnd;
    if (lastDay >= firstDay) {
      const rate = byMonth.get(month);
      if (rate !== undefined) {
        const overlapDays = calendarDaysBetween(firstDay, lastDay) + 1;
        factor *= Math.pow(1 + rate / 100, overlapDays / dim);
      }
    }
    if (month === endMonth) break;
    month = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  return factor;
}

/**
 * Fator de correção na curva de um lote, da compra até `todayIso`:
 * - Prefixado: (1 + taxa)^(dias úteis/252);
 * - IPCA+: IPCA do período (BCB, pró-rata por dias corridos no mês, mês
 *   sem dado publicado não corrige) × (1 + taxa real)^(dias úteis/252);
 * - Selic: fator Selic diária do período (BCB) × (1 + ágio)^(dias úteis/252).
 * Dias úteis pelo calendário da série CDI/Selic quando disponível, senão
 * segunda a sexta sem feriados. É aproximação do PU teórico oficial (que
 * usa VNA e convenções próprias do título); serve para comparar curva ×
 * mercado, não para precificar resgate. Null sem índice necessário.
 */
export function tesouroCurveFactor(
  family: TesouroFamily,
  contractedRate: number,
  startIso: string,
  todayIso: string,
  indices: TesouroCurveIndices | null | undefined
): number | null {
  if (!startIso || todayIso <= startIso) return 1;
  const calendar = indices && indices.cdi.length > 0 ? indices.cdi : indices?.selic || [];
  if (family === 'prefixado') {
    return annualFactor252(contractedRate, startIso, todayIso, calendar);
  }
  if (!indices) return null;
  if (family === 'ipca') {
    if (indices.ipca.length === 0) return null;
    return (
      ipcaFactorBetween(indices.ipca, startIso, todayIso) *
      annualFactor252(contractedRate, startIso, todayIso, calendar)
    );
  }
  if (indices.selic.length === 0) return null;
  return (
    dailyIndexFactor(indices.selic, startIso, todayIso) *
    annualFactor252(contractedRate, startIso, todayIso, calendar)
  );
}

/**
 * Curva × mercado da posição. Só existe quando TODA a quantidade restante
 * está em lotes com taxa contratada — sem taxa (ou cobertura parcial), não
 * inventa curva e retorna null.
 */
export function computeTesouroCurve(input: {
  family: TesouroFamily;
  lots: TesouroLot[];
  quantity: number;
  marketValue: number | null;
  currentRate: number | null;
  indices: TesouroCurveIndices | null | undefined;
  todayIso: string;
}): TesouroCurve | null {
  const lots = input.lots.filter((lot) => lot.quantity > 1e-9 && lot.amount > 0);
  const ratedQuantity = lots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (input.quantity <= 1e-9 || lots.length === 0) return null;
  if (Math.abs(ratedQuantity - input.quantity) > Math.max(1e-6, input.quantity * 1e-6)) {
    return null;
  }
  let curveValue = 0;
  let weightedRate = 0;
  for (const lot of lots) {
    const factor = tesouroCurveFactor(
      input.family,
      lot.contractedRate,
      lot.date,
      input.todayIso,
      input.indices
    );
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
