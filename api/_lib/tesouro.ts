/**
 * Tesouro Direto (fase 1): Tesouro Selic, Prefixado e IPCA+ SEM juros
 * semestrais, com PU oficial de mercado.
 *
 * Fonte oficial escolhida: Tesouro Transparente (dados abertos do Tesouro
 * Nacional), arquivo `PrecoTaxaTesouroDireto.csv` — PU de compra/venda e
 * taxas diários por tipo + vencimento, histórico desde 2004, sem chave.
 * O JSON do site do Tesouro Direto (treasurybondsinfo) foi testado em
 * 28/12/2026 e responde 410 Gone, por isso não é usado.
 *
 * O CSV tem ~15 MB e cresce; baixar inteiro a cada request seria
 * amplificação. Estratégia serverless:
 * - Download único com teto de tamanho (32 MB) e timeout, parse em
 *   memória mantendo SÓ as 3 famílias da fase 1 e pontos dos últimos
 *   ~11 anos (janela máxima do histórico é ~10 anos) + o ponto mais
 *   recente de cada título (para vencido/fora da janela sinalizar).
 * - Cache do resultado parseado em memória do processo por 6h (o arquivo
 *   é atualizado 1x/dia útil); em falha de download, serve o cache
 *   vencido (stale) em vez de erro, quando existe.
 * - Quem chama é endpoint interno autenticado (/api/tesouro, /api/history):
 *   sem sessão na whitelist ninguém dispara o download.
 *
 * PU de venda = preço de resgate antecipado (valor de mercado da posição).
 * PU de compra/taxa de compra servem para o cadastro mostrar o título.
 * Defasagem: data-base do último dia útil publicado (manhã), não intraday.
 */

import { brazilTodayIso, isValidIsoDate } from './cvmFunds.js';

export type TesouroFamily = 'selic' | 'prefixado' | 'ipca';

export interface TesouroBondRef {
  family: TesouroFamily;
  /** Vencimento YYYY-MM-DD */
  maturity: string;
}

export interface TesouroBondQuote {
  family: TesouroFamily;
  maturity: string;
  /** Nome automático, ex.: "Tesouro Selic 2029" */
  name: string;
  /** Data-base do PU (YYYY-MM-DD) */
  date: string;
  rateBuy: number;
  rateSell: number;
  puBuy: number;
  puSell: number;
}

export interface TesouroBondSeries {
  ref: TesouroBondRef;
  name: string;
  /** [YYYY-MM-DD, PU de venda] ordenado crescente */
  points: Array<[string, number]>;
  latest: TesouroBondQuote;
}

export const TESOURO_FAMILY_LABEL: Record<TesouroFamily, string> = {
  selic: 'Tesouro Selic',
  prefixado: 'Tesouro Prefixado',
  ipca: 'Tesouro IPCA+',
};

/** Nome exato no CSV -> família. Juros semestrais/Renda+/Educa+/IGPM ficam fora. */
const CSV_FAMILY: Record<string, TesouroFamily> = {
  'Tesouro Selic': 'selic',
  'Tesouro Prefixado': 'prefixado',
  'Tesouro IPCA+': 'ipca',
};

export function tesouroBondName(ref: TesouroBondRef): string {
  return `${TESOURO_FAMILY_LABEL[ref.family]} ${ref.maturity.slice(0, 4)}`;
}

export function tesouroBondKey(ref: TesouroBondRef): string {
  return `${ref.family}|${ref.maturity}`;
}

export function parseTesouroBondKey(raw: unknown): TesouroBondRef | null {
  const match = /^(selic|prefixado|ipca)\|(\d{4}-\d{2}-\d{2})$/.exec(String(raw ?? '').trim());
  if (!match || !isValidIsoDate(match[2])) return null;
  return { family: match[1] as TesouroFamily, maturity: match[2] };
}

export function isValidTesouroBondRef(value: unknown): value is TesouroBondRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (
    (ref.family === 'selic' || ref.family === 'prefixado' || ref.family === 'ipca') &&
    typeof ref.maturity === 'string' &&
    isValidIsoDate(ref.maturity)
  );
}

export function normalizeTesouroBondRef(ref: TesouroBondRef): TesouroBondRef {
  return { family: ref.family, maturity: ref.maturity };
}

// ---------------------------------------------------------------------------
// Parse do CSV oficial
// ---------------------------------------------------------------------------

function brDateToIso(raw: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2]}-${match[1]}`;
  return isValidIsoDate(iso) ? iso : null;
}

function parseBrNumber(raw: string): number {
  const value = Number(String(raw ?? '').trim().replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(value) ? value : NaN;
}

/**
 * Parseia o CSV mantendo só as famílias da fase 1. `fromIso` corta pontos
 * antigos da série (memória), mas o `latest` de cada título é sempre o
 * ponto mais recente do arquivo, mesmo fora da janela.
 */
export function parseTesouroCsv(
  text: string,
  fromIso: string
): Map<string, TesouroBondSeries> {
  const out = new Map<string, TesouroBondSeries>();
  const lines = String(text || '').split(/\r?\n/);
  if (lines.length === 0) return out;

  // Cabeçalho oficial: Tipo Titulo;Data Vencimento;Data Base;Taxa Compra
  // Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha.
  // Mapeia por nome para não quebrar se a ordem mudar.
  const header = lines[0].split(';').map((h) => h.trim().toLowerCase());
  const idx = (names: string[]) => header.findIndex((h) => names.includes(h));
  const iType = idx(['tipo titulo', 'tipo título']);
  const iMaturity = idx(['data vencimento']);
  const iBase = idx(['data base']);
  const iRateBuy = idx(['taxa compra manha', 'taxa compra manhã']);
  const iRateSell = idx(['taxa venda manha', 'taxa venda manhã']);
  const iPuBuy = idx(['pu compra manha', 'pu compra manhã']);
  const iPuSell = idx(['pu venda manha', 'pu venda manhã']);
  if ([iType, iMaturity, iBase, iPuSell].some((i) => i < 0)) return out;

  const pointsByKey = new Map<string, Map<string, number>>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(';');
    const family = CSV_FAMILY[(cols[iType] || '').trim()];
    if (!family) continue;
    const maturity = brDateToIso(cols[iMaturity] || '');
    const date = brDateToIso(cols[iBase] || '');
    const puSell = parseBrNumber(cols[iPuSell] || '');
    if (!maturity || !date || !(puSell > 0)) continue;

    const ref: TesouroBondRef = { family, maturity };
    const key = tesouroBondKey(ref);
    let series = out.get(key);
    if (!series) {
      series = {
        ref,
        name: tesouroBondName(ref),
        points: [],
        latest: {
          family,
          maturity,
          name: tesouroBondName(ref),
          date,
          rateBuy: parseBrNumber(cols[iRateBuy] || ''),
          rateSell: parseBrNumber(cols[iRateSell] || ''),
          puBuy: parseBrNumber(cols[iPuBuy] || ''),
          puSell,
        },
      };
      out.set(key, series);
      pointsByKey.set(key, new Map());
    }
    if (date >= series.latest.date) {
      series.latest = {
        family,
        maturity,
        name: series.name,
        date,
        rateBuy: parseBrNumber(cols[iRateBuy] || ''),
        rateSell: parseBrNumber(cols[iRateSell] || ''),
        puBuy: parseBrNumber(cols[iPuBuy] || ''),
        puSell,
      };
    }
    if (date >= fromIso) {
      pointsByKey.get(key)?.set(date, puSell);
    }
  }

  for (const [key, series] of out) {
    series.points = Array.from(pointsByKey.get(key)?.entries() || []).sort((a, b) =>
      a[0].localeCompare(b[0])
    );
  }
  return out;
}

/**
 * Catálogo para cadastro: títulos ainda não vencidos com PU recente
 * (publicado nos últimos 45 dias — título fora de oferta some do arquivo
 * diário, mas continua existindo para quem já tem; esse não entra no
 * catálogo de compra nova, só na consulta por chave).
 */
export function tesouroCatalog(
  all: Map<string, TesouroBondSeries>,
  todayIso: string
): TesouroBondQuote[] {
  const floorMs = Date.parse(`${todayIso}T00:00:00Z`) - 45 * 24 * 60 * 60 * 1000;
  const floor = new Date(floorMs).toISOString().slice(0, 10);
  const order: TesouroFamily[] = ['selic', 'prefixado', 'ipca'];
  return Array.from(all.values())
    .map((series) => series.latest)
    .filter((quote) => quote.maturity > todayIso && quote.date >= floor && quote.puSell > 0)
    .sort(
      (a, b) =>
        order.indexOf(a.family) - order.indexOf(b.family) ||
        a.maturity.localeCompare(b.maturity)
    );
}

/** Série de PU de venda no range, incluindo último ponto antes de `from`. */
export function tesouroSeriesPoints(
  series: TesouroBondSeries | undefined,
  from: string,
  to: string
): Array<[string, number]> {
  if (!series) return [];
  const out: Array<[string, number]> = [];
  let lastBefore: [string, number] | null = null;
  for (const point of series.points) {
    if (point[0] < from) lastBefore = point;
    else if (point[0] <= to) out.push(point);
    else break;
  }
  if (lastBefore) out.unshift(lastBefore);
  return out;
}

// ---------------------------------------------------------------------------
// Download + cache em memória
// ---------------------------------------------------------------------------

const CSV_URL =
  'https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/PrecoTaxaTesouroDireto.csv';
const MAX_CSV_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 45000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Janela de pontos guardada em memória (~11 anos > range máximo de 10). */
const HISTORY_YEARS = 11;

interface TesouroCache {
  bonds: Map<string, TesouroBondSeries>;
  fetchedAt: number;
}

let cache: TesouroCache | null = null;
let inflight: Promise<TesouroCache> | null = null;

async function downloadCsvText(): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(CSV_URL, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)',
        Accept: 'text/csv',
      },
    });
    if (!response.ok || !response.body) {
      throw new Error(`tesouro-http-${response.status}`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_CSV_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('tesouro-csv-too-large');
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8').decode(merged);
  } finally {
    clearTimeout(timer);
  }
}

export async function loadTesouroBonds(): Promise<{
  bonds: Map<string, TesouroBondSeries>;
  fetchedAt: number;
  stale: boolean;
}> {
  const now = Date.now();
  if (cache && now - cache.fetchedAt < CACHE_TTL_MS) {
    return { bonds: cache.bonds, fetchedAt: cache.fetchedAt, stale: false };
  }
  if (!inflight) {
    inflight = (async () => {
      const today = brazilTodayIso();
      const fromIso = `${Number(today.slice(0, 4)) - HISTORY_YEARS}${today.slice(4)}`;
      const text = await downloadCsvText();
      const bonds = parseTesouroCsv(text, fromIso);
      if (bonds.size === 0) throw new Error('tesouro-csv-empty');
      cache = { bonds, fetchedAt: Date.now() };
      return cache;
    })().finally(() => {
      inflight = null;
    });
  }
  try {
    const fresh = await inflight;
    return { bonds: fresh.bonds, fetchedAt: fresh.fetchedAt, stale: false };
  } catch (error) {
    if (cache) {
      console.warn(
        '[tesouro] download falhou, servindo cache vencido:',
        error instanceof Error ? error.message : error
      );
      return { bonds: cache.bonds, fetchedAt: cache.fetchedAt, stale: true };
    }
    throw error;
  }
}

/** Último PU de cada título pedido; chave ausente = sem PU no arquivo. */
export async function fetchTesouroQuotes(
  refs: TesouroBondRef[]
): Promise<{ quotes: Record<string, TesouroBondQuote>; stale: boolean }> {
  if (refs.length === 0) return { quotes: {}, stale: false };
  const { bonds, stale } = await loadTesouroBonds();
  const quotes: Record<string, TesouroBondQuote> = {};
  for (const ref of refs) {
    const series = bonds.get(tesouroBondKey(ref));
    if (series && series.latest.puSell > 0) {
      quotes[tesouroBondKey(ref)] = series.latest;
    }
  }
  return { quotes, stale };
}
