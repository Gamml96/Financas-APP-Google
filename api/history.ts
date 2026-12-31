/**
 * Séries históricas públicas para rentabilidade/patrimônio (Fase 1).
 *
 * GET /api/history?tickers=PETR4,HGLG11,IBOV&funds=<cnpj>,<cnpj>&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * - Tickers: Yahoo Finance chart entregando as DUAS séries: `points` é o
 *   fechamento (close, para patrimônio/pesos/ganho) e `returnPoints` é o
 *   adjclose (só para retorno, aproxima retorno total com proventos
 *   reinvestidos; sem adjclose, repete o close e sinaliza
 *   `adjusted: false`). `IBOV` é o Ibovespa (^BVSP). Cada série inclui o
 *   último ponto anterior a `from`, para forward-fill no início da janela.
 * - Fundos: cota oficial CVM via cache mensal existente (cvmFunds).
 * - Tesouro Direto (fase 1): `tesouro=selic|2029-03-01,...` devolve a
 *   série de PU de venda (Tesouro Transparente, ver _lib/tesouro.ts).
 * - CDI não vem daqui: o cliente já busca em /api/indices (BCB SGS 12).
 *
 * Autenticação (obrigatória): o cliente da fase 2, já logado, envia
 * `Authorization: Bearer <Firebase ID token>` (user.getIdToken()). Sem
 * token válido e conta na whitelist allowed_users: 401/403 antes de tocar
 * Yahoo, CVM ou Firestore. As séries são públicas, mas cada fundo/mês
 * pode baixar o informe da CVM e gravar no cache Firestore — sem auth,
 * qualquer um amplificaria cota e downloads. O cálculo de rentabilidade
 * roda no cliente, que já tem investimentos/operações via Firestore
 * autenticado; nenhum dado de carteira passa por aqui. Endpoint interno:
 * não faz parte da API pública v1, por isso não entra em
 * public/vidi-skill.md.
 *
 * Cache: memória do processo (6h para range encerrado, 15min incluindo
 * hoje) + Cache-Control privado no navegador (nunca edge compartilhado,
 * por causa do auth), com single-flight: chamadas concorrentes idênticas
 * (mesma chave canônica — ordem de tickers/fundos não importa) compartilham
 * UMA computação em vez de repetir Yahoo/CVM/Firestore em paralelo.
 * Resposta com erro fica só num cache negativo curto em memória (60s):
 * falha transitória não esconde a série por 1h, mas também não vira vetor
 * de martelada repetindo Yahoo/CVM a cada chamada.
 * Limites de tickers/fundos/range e teto combinado fundos x meses como
 * segunda barreira. `to` futuro é preso a hoje.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  brazilTodayIso,
  getFundQuotaSeries,
  isValidCnpj,
  isValidIsoDate,
  normalizeCnpjDigits,
} from './_lib/cvmFunds.js';
import { authorizeMarketRequest } from './_lib/sessionAuth.js';
import { createMemoizedAsync } from './_lib/singleFlight.js';
import {
  loadTesouroSeries,
  parseTesouroBondKey,
  tesouroBondKey,
  type TesouroBondRef,
} from './_lib/tesouro.js';

export const config = { maxDuration: 60 };

const TICKER_RE = /^[A-Z0-9]{2,12}$/;
const MAX_TICKERS = 30;
const MAX_FUNDS = 20;
const MAX_TESOURO_BONDS = 20;
// Teto combinado fundos x meses por requisição, contando o mês extra de
// forward-fill que getFundQuotaSeries busca antes de `from`: 10 anos são
// 121 meses inclusivos + 1 = 122 por fundo, então 3 fundos x 10 anos
// (366) passa; 20 fundos só em range curto. Quem precisar de mais divide
// em requisições por fundo.
export const MAX_FUND_MONTHS = 366;

/** Custo em fundo-meses de uma requisição, incluindo o mês de forward-fill. */
export function fundMonthsCost(fundCount: number, from: string, to: string): number {
  const months =
    (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
    (Number(to.slice(5, 7)) - Number(from.slice(5, 7))) +
    1;
  return fundCount * (months + 1);
}

export function exceedsFundMonthsLimit(fundCount: number, from: string, to: string): boolean {
  return fundMonthsCost(fundCount, from, to) > MAX_FUND_MONTHS;
}
const MAX_RANGE_DAYS = 3653; // ~10 anos
const DAY_MS = 24 * 60 * 60 * 1000;
const SP_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

interface HistorySeries {
  /** [YYYY-MM-DD, fechamento] ordenado; inclui último ponto antes de from */
  points: Array<[string, number]>;
  /** [YYYY-MM-DD, adjclose] só para retorno; = points sem adjclose */
  returnPoints: Array<[string, number]>;
  /** true quando returnPoints veio de adjclose (retorno total aproximado) */
  adjusted: boolean;
}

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
  const hasAdj = Boolean(adjclose && adjclose.some((v) => typeof v === 'number' && v > 0));
  if (!close || timestamps.length === 0) return null;

  const collect = (prices: Array<number | null> | undefined) => {
    const byDay = new Map<string, number>();
    let lastBefore: [string, number] | null = null;
    timestamps.forEach((ts, i) => {
      const price = prices?.[i];
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return;
      const day = SP_FORMATTER.format(new Date(ts * 1000));
      if (day < from) lastBefore = [day, price];
      else if (day <= to) byDay.set(day, price);
    });
    const points = [...byDay.entries()].sort() as Array<[string, number]>;
    // Último fechamento antes da janela entra para o forward-fill inicial
    // não valorizar posição existente a R$ 0 no primeiro dia.
    if (lastBefore) points.unshift(lastBefore);
    return points;
  };

  const points = collect(close);
  if (points.length === 0) return null;
  return {
    points,
    returnPoints: hasAdj ? collect(adjclose) : points,
    adjusted: hasAdj,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  // Auth antes de qualquer Yahoo/CVM/Firestore: sem sessão na whitelist,
  // 401/403 e nada de amplificação de cota.
  const auth = await authorizeMarketRequest(req.headers.authorization);
  if (!auth.ok) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(auth.status).json({ error: auth.error });
  }

  const today = brazilTodayIso();
  const from = firstString(req.query.from).trim();
  // to futuro é preso a hoje: não existe série futura e range aberto
  // amplificaria downloads da CVM mês a mês sem teto.
  const rawTo = firstString(req.query.to).trim() || today;
  const to = isValidIsoDate(rawTo) && rawTo > today ? today : rawTo;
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

  if (funds.length > 0 && exceedsFundMonthsLimit(funds.length, from, to)) {
    return res
      .status(400)
      .json({ error: 'fund-range-too-large', maxFundMonths: MAX_FUND_MONTHS });
  }

  const tesouroRefs: TesouroBondRef[] = [];
  {
    const seen = new Set<string>();
    for (const part of firstString(req.query.tesouro).split(',')) {
      const ref = parseTesouroBondKey(part);
      if (!ref) continue;
      const key = tesouroBondKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      tesouroRefs.push(ref);
      if (tesouroRefs.length >= MAX_TESOURO_BONDS) break;
    }
  }

  if (tickers.length === 0 && funds.length === 0 && tesouroRefs.length === 0) {
    return res.status(400).json({ error: 'invalid-tickers-or-funds' });
  }

  // Chave canônica: mesma carteira em outra ordem é a mesma resposta —
  // sem ordenar, permutar tickers furava o cache e repetia tudo.
  const sortedTickers = [...tickers].sort();
  const sortedFunds = [...funds].sort();
  const sortedTesouro = [...tesouroRefs].sort((a, b) =>
    tesouroBondKey(a).localeCompare(tesouroBondKey(b))
  );
  // Separador \u0001: a chave Tesouro contém '|' (family|maturity).
  const cacheKey = [from, to, sortedTickers.join(','), sortedFunds.join(','), sortedTesouro
    .map(tesouroBondKey)
    .join(',')].join('\u0001');

  const { body, hasErrors } = await loadHistory(cacheKey);
  res.setHeader('Cache-Control', hasErrors ? 'no-store' : 'private, max-age=3600');
  return res.status(200).json(body);
}

interface HistoryResult {
  body: Record<string, unknown>;
  hasErrors: boolean;
}

async function computeHistory(cacheKey: string): Promise<HistoryResult> {
  const [from, to, tickersPart, fundsPart, tesouroPart] = cacheKey.split('\u0001');
  const tickers = tickersPart ? tickersPart.split(',') : [];
  const funds = fundsPart ? fundsPart.split(',') : [];
  const tesouroRefs = (tesouroPart ? tesouroPart.split(',') : [])
    .map((part) => parseTesouroBondKey(part))
    .filter((ref): ref is TesouroBondRef => ref !== null);

  // Fases em paralelo: tickers (Yahoo), fundos (CVM) e Tesouro são
  // independentes; em sequência os tempos somavam e a função estourava
  // o maxDuration em lambda fria. Erros coletados por fase para a ordem
  // da resposta continuar determinística.
  const tickerPhase = async (): Promise<{ series: Record<string, HistorySeries>; errors: string[] }> => {
    const phaseSeries: Record<string, HistorySeries> = {};
    const found = await Promise.all(
      tickers.map(async (ticker) => ({ ticker, history: await fetchYahooHistory(ticker, from, to) }))
    );
    const phaseErrors: string[] = [];
    for (const { ticker, history } of found) {
      if (history) phaseSeries[ticker] = history;
      else phaseErrors.push(ticker);
    }
    return { series: phaseSeries, errors: phaseErrors };
  };

  const fundPhase = async (): Promise<{
    fundSeries: Record<string, Array<[string, number, string | null]>>;
    errors: string[];
  }> => {
    const phaseSeries: Record<string, Array<[string, number, string | null]>> = {};
    const phaseErrors: string[] = [];
    if (funds.length === 0) return { fundSeries: phaseSeries, errors: phaseErrors };
    try {
      const byCnpj = await getFundQuotaSeries(funds, from, to);
      for (const cnpj of funds) {
        const entries = byCnpj[cnpj] || [];
        if (entries.length === 0) phaseErrors.push(cnpj);
        phaseSeries[cnpj] = entries.map((entry) => [entry.date, entry.quota, entry.subclassId]);
      }
    } catch (error) {
      console.error(
        '[history] falha ao consultar CVM:',
        error instanceof Error ? error.message : error
      );
      for (const cnpj of funds) {
        phaseSeries[cnpj] = [];
        phaseErrors.push(cnpj);
      }
    }
    return { fundSeries: phaseSeries, errors: phaseErrors };
  };

  const tesouroPhase = async (): Promise<{
    tesouroSeries: Record<string, Array<[string, number]>>;
    errors: string[];
  }> => {
    const phaseSeries: Record<string, Array<[string, number]>> = {};
    const phaseErrors: string[] = [];
    if (tesouroRefs.length === 0) return { tesouroSeries: phaseSeries, errors: phaseErrors };
    try {
      const byKey = await loadTesouroSeries(tesouroRefs, from, to);
      for (const ref of tesouroRefs) {
        const key = tesouroBondKey(ref);
        const points = byKey[key] || [];
        if (points.length === 0) phaseErrors.push(key);
        phaseSeries[key] = points;
      }
    } catch (error) {
      console.error(
        '[history] falha ao consultar Tesouro Transparente:',
        error instanceof Error ? error.message : error
      );
      for (const ref of tesouroRefs) {
        const key = tesouroBondKey(ref);
        phaseSeries[key] = [];
        phaseErrors.push(key);
      }
    }
    return { tesouroSeries: phaseSeries, errors: phaseErrors };
  };

  const [tickerResult, fundResult, tesouroResult] = await Promise.all([
    tickerPhase(),
    fundPhase(),
    tesouroPhase(),
  ]);
  const series = tickerResult.series;
  const fundSeries = fundResult.fundSeries;
  const tesouroSeries = tesouroResult.tesouroSeries;
  const errors = [...tickerResult.errors, ...fundResult.errors, ...tesouroResult.errors];

  return {
    body: {
      series,
      funds: fundSeries,
      tesouro: tesouroSeries,
      errors,
      from,
      to,
      fetchedAt: new Date().toISOString(),
    },
    hasErrors: errors.length > 0,
  };
}

/**
 * Single-flight + cache da resposta inteira. Erro: TTL negativo de 60s.
 * Sucesso: 6h para range encerrado, 15min incluindo hoje.
 */
const loadHistory = createMemoizedAsync<HistoryResult>(computeHistory, {
  ttlMs: (result, cacheKey) => {
    if (result.hasErrors) return 60_000;
    const to = cacheKey.split('\u0001')[1];
    return to < brazilTodayIso() ? 6 * 60 * 60 * 1000 : 15 * 60 * 1000;
  },
  maxEntries: 64,
});
