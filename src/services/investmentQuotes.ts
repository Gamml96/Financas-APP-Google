/**
 * Busca e cache local de cotações de renda variável (ações, FIIs, ETFs).
 *
 * As cotações vêm do nosso próprio endpoint interno autenticado
 * `/api/quotes` (proxy no Vercel, que consulta Yahoo Finance e usa a brapi
 * como fallback). O cache fica no
 * localStorage por 5 minutos para evitar chamadas repetidas e permitir exibir
 * a última cotação conhecida quando estiver offline.
 */

import { sessionHeaders } from './sessionHeaders';

export interface Quote {
  ticker: string;
  price: number;
  currency: string;
  /** Data/hora da cotação no mercado (ISO) */
  updatedAt?: string | null;
  name?: string;
  source?: string;
}

type CachedQuote = Quote & { fetchedAt: number };

const STORAGE_KEY = 'vidi_investment_quotes_v1';
const CACHE_MAX_AGE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

function readCache(): Record<string, CachedQuote> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeCache(cache: Record<string, CachedQuote>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // Sem espaço ou armazenamento indisponível: apenas ignora o cache
  }
}

export function normalizeTicker(value: string | null | undefined): string {
  return String(value ?? '')
    .toUpperCase()
    .replace(/\.SA$/i, '')
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

/** Retorna as últimas cotações salvas (mesmo que já estejam vencidas). */
export function loadCachedQuotes(tickers: string[]): Record<string, Quote> {
  const cache = readCache();
  const result: Record<string, Quote> = {};
  for (const raw of tickers) {
    const ticker = normalizeTicker(raw);
    const cached = ticker ? cache[ticker] : null;
    if (cached && Number.isFinite(Number(cached.price)) && Number(cached.price) > 0) {
      result[ticker] = {
        ticker,
        price: Number(cached.price),
        currency: cached.currency || 'BRL',
        updatedAt: cached.updatedAt || null,
        name: cached.name || '',
        source: cached.source || '',
      };
    }
  }
  return result;
}

/**
 * Busca cotações atualizadas. Usa o cache se ainda estiver válido, a menos que
 * `force` seja true. Em caso de falha de rede lança erro (quem chama decide se
 * mantém as cotações antigas já exibidas).
 */
export async function fetchQuotes(
  tickers: string[],
  options: { force?: boolean } = {}
): Promise<Record<string, Quote>> {
  const unique = Array.from(new Set(tickers.map(normalizeTicker).filter(Boolean)));
  if (unique.length === 0) return {};

  const cache = readCache();
  const now = Date.now();
  const result: Record<string, Quote> = {};
  const toFetch: string[] = [];

  for (const ticker of unique) {
    const cached = cache[ticker];
    if (
      !options.force &&
      cached &&
      now - (cached.fetchedAt || 0) < CACHE_MAX_AGE_MS &&
      Number.isFinite(Number(cached.price)) &&
      Number(cached.price) > 0
    ) {
      result[ticker] = {
        ticker,
        price: Number(cached.price),
        currency: cached.currency || 'BRL',
        updatedAt: cached.updatedAt || null,
        name: cached.name || '',
        source: cached.source || '',
      };
    } else {
      toFetch.push(ticker);
    }
  }

  if (toFetch.length === 0) return result;

  // Lotes abaixo do teto do servidor (30): carteira com mais papéis tinha
  // o excedente cortado em silêncio e ficava sem cotação.
  const headers = await sessionHeaders();
  const data: { quotes: Record<string, Record<string, unknown>> } = { quotes: {} };
  const chunks: string[][] = [];
  for (let i = 0; i < toFetch.length; i += 25) chunks.push(toFetch.slice(i, i + 25));
  await Promise.all(
    chunks.map(async (chunk) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(
          `/api/quotes?tickers=${encodeURIComponent(chunk.join(','))}`,
          { headers, signal: controller.signal }
        );
        if (!response.ok) {
          throw new Error(`Falha ao buscar cotações (${response.status})`);
        }
        const payload = (await response.json()) as {
          quotes?: Record<string, Record<string, unknown>>;
        };
        Object.assign(data.quotes, payload.quotes || {});
      } finally {
        clearTimeout(timer);
      }
    })
  );

  const fetchedAt = Date.now();
  let cacheChanged = false;
  for (const ticker of toFetch) {
    const raw = data?.quotes?.[ticker];
    const price = Number(raw?.price);
    if (raw && Number.isFinite(price) && price > 0) {
      const quote: Quote = {
        ticker,
        price,
        currency: raw.currency ? String(raw.currency) : 'BRL',
        updatedAt: raw.updatedAt ? String(raw.updatedAt) : null,
        name: raw.name ? String(raw.name) : '',
        source: raw.source ? String(raw.source) : '',
      };
      result[ticker] = quote;
      cache[ticker] = { ...quote, fetchedAt };
      cacheChanged = true;
    } else if (cache[ticker] && Number.isFinite(Number(cache[ticker].price))) {
      // Mantém a última cotação salva caso o ativo específico tenha falhado
      result[ticker] = {
        ticker,
        price: Number(cache[ticker].price),
        currency: cache[ticker].currency || 'BRL',
        updatedAt: cache[ticker].updatedAt || null,
        name: cache[ticker].name || '',
        source: cache[ticker].source || '',
      };
    }
  }
  if (cacheChanged) writeCache(cache);
  return result;
}
