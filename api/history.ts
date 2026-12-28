/**
 * Séries históricas públicas para rentabilidade/patrimônio (Fase 1).
 *
 * GET /api/history?tickers=PETR4,HGLG11,IBOV&funds=<cnpj>,<cnpj>&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * - Tickers: Yahoo Finance chart com preço ajustado (adjclose, aproxima
 *   retorno total com proventos reinvestidos; sem adjclose, usa close e
 *   sinaliza `adjusted: false`). `IBOV` é o Ibovespa (^BVSP).
 * - Fundos: cota oficial CVM via cache mensal existente (cvmFunds).
 * - CDI não vem daqui: o cliente já busca em /api/indices (BCB SGS 12).
 *
 * Segurança: mesmo padrão dos proxies internos sem auth (api/quotes.ts,
 * api/indices.ts, api/fund-quote.ts) porque só trafegam séries públicas e
 * códigos de ativos — nenhum dado de carteira do usuário. O cálculo de
 * rentabilidade roda no cliente, que já tem investimentos/operações via
 * Firestore autenticado. Endpoint interno: não faz parte da API pública v1,
 * por isso não entra em public/vidi-skill.md.
 *
 * Cache: memória do processo (6h para range encerrado, 15min incluindo
 * hoje) + Cache-Control no edge. Limites de tickers/fundos/range evitam
 * abuso e martelada no Yahoo/CVM.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  brazilTodayIso,
  getFundQuotaSeries,
  isValidCnpj,
  isValidIsoDate,
  normalizeCnpjDigits,
} from './_lib/cvmFunds.js';

export const config = { maxDuration: 60 };

const TICKER_RE = /^[A-Z0-9]{2,12}$/;
const MAX_TICKERS = 30;
const MAX_FUNDS = 20;
const MAX_RANGE_DAYS = 3653; // ~10 anos
const DAY_MS = 24 * 60 * 60 * 1000;
const SP_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

interface HistorySeries {
  /** [YYYY-MM-DD, preço] ordenado por data */
  points: Array<[string, number]>;
  /** true quando veio de adjclose (retorno total aproximado) */
  adjusted: boolean;
}

interface CacheEntry {
  body: unknown;
  expiresAt: number;
}

const responseCache = new Map<string, CacheEntry>();

function firstString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

function isoToMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

async function fetchJson<T>(url: string, timeoutMs = 10000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)',
        Accept: 'application/json',
      },
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface YahooHistoryResponse {
  chart?: {
    result?: Array<{
      timestamp?: number[];
      indicators?: {
        quote?: Array<{ close?: Array<number | null> }>;
        adjclose?: Array<{ adjclose?: Array<number | null> }>;
      };
    }>;
  };
}

async function fetchYahooHistory(
  ticker: string,
  from: string,
  to: string
): Promise<HistorySeries | null> {
  const symbol = ticker === 'IBOV' ? '^BVSP' : `${ticker}.SA`;
  const period1 = Math.floor(isoToMs(from) / 1000) - 7 * 24 * 60 * 60;
  const period2 = Math.floor(isoToMs(to) / 1000) + 2 * 24 * 60 * 60;
  const data = await fetchJson<YahooHistoryResponse>(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
      `?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplit`
  );
  const result = data?.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const adjclose = result?.indicators?.adjclose?.[0]?.adjclose;
  const close = result?.indicators?.quote?.[0]?.close;
  const prices = adjclose && adjclose.some((v) => typeof v === 'number' && v > 0) ? adjclose : close;
  if (!prices || timestamps.length === 0) return null;

  const byDay = new Map<string, number>();
  timestamps.forEach((ts, i) => {
    const price = prices[i];
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return;
    const day = SP_FORMATTER.format(new Date(ts * 1000));
    if (day >= from && day <= to) byDay.set(day, price);
  });
  if (byDay.size === 0) return null;
  return {
    points: [...byDay.entries()].sort(),
    adjusted: prices === adjclose,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const today = brazilTodayIso();
  const from = firstString(req.query.from).trim();
  const to = firstString(req.query.to).trim() || today;
  if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
    return res.status(400).json({ error: 'invalid-range' });
  }
  if ((isoToMs(to) - isoToMs(from)) / DAY_MS > MAX_RANGE_DAYS) {
    return res.status(400).json({ error: 'range-too-large', maxDays: MAX_RANGE_DAYS });
  }

  const tickers = Array.from(
    new Set(
      firstString(req.query.tickers)
        .split(',')
        .map((t) => t.trim().toUpperCase().replace(/\.SA$/, ''))
        .filter((t) => TICKER_RE.test(t))
    )
  ).slice(0, MAX_TICKERS);
  const funds = Array.from(
    new Set(
      firstString(req.query.funds)
        .split(',')
        .map((c) => normalizeCnpjDigits(c))
        .filter((c) => c.length === 14 && isValidCnpj(c))
    )
  ).slice(0, MAX_FUNDS);

  if (tickers.length === 0 && funds.length === 0) {
    return res.status(400).json({ error: 'invalid-tickers-or-funds' });
  }

  const cacheKey = `${from}|${to}|${tickers.join(',')}|${funds.join(',')}`;
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    return res.status(200).json(cached.body);
  }

  const errors: string[] = [];
  const series: Record<string, HistorySeries> = {};
  await Promise.all(
    tickers.map(async (ticker) => {
      const history = await fetchYahooHistory(ticker, from, to);
      if (history) series[ticker] = history;
      else errors.push(ticker);
    })
  );

  const fundSeries: Record<string, Array<[string, number, string | null]>> = {};
  if (funds.length > 0) {
    try {
      const byCnpj = await getFundQuotaSeries(funds, from, to);
      for (const cnpj of funds) {
        const entries = byCnpj[cnpj] || [];
        if (entries.length === 0) errors.push(cnpj);
        fundSeries[cnpj] = entries.map((entry) => [entry.date, entry.quota, entry.subclassId]);
      }
    } catch (error) {
      console.error(
        '[history] falha ao consultar CVM:',
        error instanceof Error ? error.message : error
      );
      for (const cnpj of funds) {
        fundSeries[cnpj] = [];
        errors.push(cnpj);
      }
    }
  }

  const body = { series, funds: fundSeries, errors, from, to, fetchedAt: new Date().toISOString() };
  const ttlMs = to < today ? 6 * 60 * 60 * 1000 : 15 * 60 * 1000;
  responseCache.set(cacheKey, { body, expiresAt: Date.now() + ttlMs });
  if (responseCache.size > 64) {
    const oldest = responseCache.keys().next().value;
    if (oldest) responseCache.delete(oldest);
  }

  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  return res.status(200).json(body);
}
