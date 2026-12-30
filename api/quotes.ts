/**
 * Proxy de cotações para o módulo de investimentos.
 *
 * GET /api/quotes?tickers=PETR4,HGLG11,BOVA11
 *
 * Consulta o Yahoo Finance (chart API pública) e, se falhar, tenta a brapi.dev
 * como fallback. Nenhum dado do usuário é enviado — apenas os códigos dos
 * ativos.
 *
 * Autenticação obrigatória (sessão na whitelist, como /api/history): sem
 * ela era proxy público amplificável — 30 tickers = até 60 HTTP externos
 * por chamada anônima, variando tickers para furar o cache de edge
 * (auditoria de cota, item 5). Cache agora é memória do processo por
 * ticker (120s; ticker sem preço 60s — cache negativo, antes refazia
 * Yahoo+brapi a cada chamada) com single-flight: rajada concorrente do
 * mesmo ticker = 1 busca externa. Cache-Control privado (nunca edge
 * compartilhado, por causa do auth).
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authorizeMarketRequest } from './_lib/sessionAuth.js';
import { createMemoizedAsync } from './_lib/singleFlight.js';

export const config = { maxDuration: 20 };

interface QuoteResult {
  ticker: string;
  price: number;
  currency: string;
  updatedAt: string | null;
  name: string;
  source: 'yahoo' | 'brapi';
}

const TICKER_RE = /^[A-Z0-9]{2,12}$/;
const MAX_TICKERS = 30;

interface YahooChartResponse {
  chart?: { result?: Array<{ meta?: Record<string, unknown> }> };
}

interface BrapiQuoteResponse {
  results?: Array<Record<string, unknown>>;
}

async function fetchJson<T>(url: string, timeoutMs = 7000, bearerToken?: string): Promise<T | null> {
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
    return (await response.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahoo(ticker: string): Promise<QuoteResult | null> {
  const symbol = `${ticker}.SA`;
  const data = await fetchJson<YahooChartResponse>(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`
  );
  const meta = data?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!meta || !Number.isFinite(price) || price <= 0) return null;
  const marketTime = Number(meta.regularMarketTime);
  return {
    ticker,
    price,
    currency: String(meta.currency || 'BRL'),
    updatedAt: Number.isFinite(marketTime) && marketTime > 0 ? new Date(marketTime * 1000).toISOString() : null,
    name: String(meta.longName || meta.shortName || '').replace(/\s+/g, ' ').trim(),
    source: 'yahoo',
  };
}

async function fetchBrapi(ticker: string): Promise<QuoteResult | null> {
  const token = process.env.BRAPI_TOKEN;
  const data = await fetchJson<BrapiQuoteResponse>(
    `https://brapi.dev/api/quote/${encodeURIComponent(ticker)}?fundamental=false&dividends=false`,
    7000,
    token
  );
  const item = data?.results?.[0];
  const price = Number(item?.regularMarketPrice);
  if (!item || !Number.isFinite(price) || price <= 0) return null;
  let updatedAt: string | null = null;
  if (item.regularMarketTime) {
    const parsed = new Date(String(item.regularMarketTime));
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

const loadQuote = createMemoizedAsync<QuoteResult | null>(
  async (ticker) => (await fetchYahoo(ticker)) ?? (await fetchBrapi(ticker)),
  { ttlMs: (quote) => (quote ? 120_000 : 60_000), maxEntries: 256 }
);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const auth = await authorizeMarketRequest(req.headers.authorization);
  if (!auth.ok) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(auth.status).json({ error: auth.error });
  }

  const raw = Array.isArray(req.query.tickers) ? req.query.tickers.join(',') : String(req.query.tickers || '');
  const tickers = Array.from(
    new Set(
      raw
        .split(',')
        .map((t) => t.trim().toUpperCase().replace(/\.SA$/, ''))
        .filter((t) => TICKER_RE.test(t))
    )
  ).slice(0, MAX_TICKERS);

  if (tickers.length === 0) {
    return res.status(400).json({ error: 'invalid-tickers' });
  }

  const results = await Promise.all(tickers.map((ticker) => loadQuote(ticker)));

  const quotes: Record<string, QuoteResult> = {};
  const errors: string[] = [];
  results.forEach((quote, index) => {
    if (quote) quotes[quote.ticker] = quote;
    else errors.push(tickers[index]);
  });

  res.setHeader('Cache-Control', 'private, max-age=60');
  return res.status(200).json({
    quotes,
    errors,
    fetchedAt: new Date().toISOString(),
  });
}
