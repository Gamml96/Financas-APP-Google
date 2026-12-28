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
