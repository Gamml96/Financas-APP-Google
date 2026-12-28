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
 * O CSV oficial tem ~15 MB e o servidor do Tesouro Transparente é lento
 * (medido em 28/12/2026: 42s o arquivo inteiro, 4-17s só o primeiro
 * byte; a CKAN do portal não tem datastore_search). Baixar inteiro na
 * lambda estoura o timeout — foi a falha vista no preview do PR #27.
 * Estratégia serverless:
 * - Fonte primária leve: dadosb3.com/tesouro/taxas, que republica o
 *   mesmo arquivo oficial sem recálculo (ODbL 1.0, fonte citada na
 *   resposta): catálogo ~15 KB e série por título ~52 KB/ano, ~1s.
 * - Fallback oficial: o CSV é ordenado por data-base decrescente, então
 *   catálogo sai de Range dos primeiros 512 KB e a série de streaming
 *   com parada ao passar da janela pedida — nunca o arquivo inteiro.
 * - Cache em memória por 6h com stale-while-revalidate (cache vencido é
 *   servido na hora e renova em segundo plano) e backoff exponencial
 *   em falha (5-30 min), para fonte fora não virar martelada nem erro
 *   repetido a cada abertura de tela.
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
  series: Pick<TesouroBondSeries, 'points'> | undefined,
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
// Fontes leves + cache stale-while-revalidate com backoff
// ---------------------------------------------------------------------------

const CSV_URL =
  'https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/PrecoTaxaTesouroDireto.csv';
const DADOSB3_URL = 'https://dadosb3.com/tesouro/taxas';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const LIGHT_TIMEOUT_MS = 8000;
const CSV_TIMEOUT_MS = 25000;
/** Catálogo oficial via Range: o CSV começa pela data-base mais recente. */
const CSV_CATALOG_RANGE_BYTES = 512 * 1024;
const MAX_SERIES_BYTES = 8 * 1024 * 1024;

interface DadosB3Row {
  codigo?: unknown;
  vencimento?: unknown;
  data?: unknown;
  taxa_compra_pct?: unknown;
  taxa_venda_pct?: unknown;
  pu_compra_rs?: unknown;
  pu_venda_rs?: unknown;
}

function dadosB3Rows(payload: unknown): DadosB3Row[] {
  if (!payload || typeof payload !== 'object') return [];
  const rows = (payload as { taxas?: unknown }).taxas;
  return Array.isArray(rows) ? (rows as DadosB3Row[]) : [];
}

function rowFamily(codigo: unknown): TesouroFamily | null {
  // Códigos com juros semestrais/Renda+/Educa+/IGPM ficam fora da fase 1.
  return codigo === 'selic' || codigo === 'prefixado' || codigo === 'ipca'
    ? codigo
    : null;
}

function rowQuote(row: DadosB3Row): TesouroBondQuote | null {
  const family = rowFamily(row.codigo);
  const maturity = String(row.vencimento || '');
  const date = String(row.data || '');
  const puSell = Number(row.pu_venda_rs);
  if (!family || !isValidIsoDate(maturity) || !isValidIsoDate(date) || !(puSell > 0)) {
    return null;
  }
  const ref = { family, maturity };
  return {
    family,
    maturity,
    name: tesouroBondName(ref),
    date,
    rateBuy: Number(row.taxa_compra_pct),
    rateSell: Number(row.taxa_venda_pct),
    puBuy: Number(row.pu_compra_rs),
    puSell,
  };
}

/** Catálogo da fonte leve: uma linha por título na data-base mais recente. */
export function parseDadosB3Catalog(payload: unknown): Map<string, TesouroBondSeries> {
  const out = new Map<string, TesouroBondSeries>();
  for (const row of dadosB3Rows(payload)) {
    const quote = rowQuote(row);
    if (!quote) continue;
    const ref = { family: quote.family, maturity: quote.maturity };
    const key = tesouroBondKey(ref);
    const existing = out.get(key);
    if (existing && existing.latest.date >= quote.date) continue;
    out.set(key, {
      ref,
      name: quote.name,
      points: [[quote.date, quote.puSell]],
      latest: quote,
    });
  }
  return out;
}

/** Série de PU de venda de um título na fonte leve, crescente. */
export function parseDadosB3Series(
  payload: unknown,
  ref: TesouroBondRef
): Array<[string, number]> {
  const byDate = new Map<string, number>();
  for (const row of dadosB3Rows(payload)) {
    const quote = rowQuote(row);
    if (!quote || quote.family !== ref.family || quote.maturity !== ref.maturity) continue;
    byDate.set(quote.date, quote.puSell);
  }
  return Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)', Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`tesouro-http-${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fallback oficial do catálogo: Range do início do CSV (data-base mais
 * recente primeiro). A última linha pode vir cortada; o parse ignora.
 */
async function fetchCatalogFromCsvRange(): Promise<Map<string, TesouroBondSeries>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CSV_TIMEOUT_MS);
  try {
    const response = await fetch(CSV_URL, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)',
        Accept: 'text/csv',
        Range: `bytes=0-${CSV_CATALOG_RANGE_BYTES - 1}`,
      },
    });
    if (!response.ok) throw new Error(`tesouro-csv-http-${response.status}`);
    const text = await response.text();
    const bonds = parseTesouroCsv(text, '9999-12-31');
    // Pontos da janela parcial não são série confiável; só o latest vale.
    for (const series of bonds.values()) {
      series.points = [[series.latest.date, series.latest.puSell]];
    }
    if (bonds.size === 0) throw new Error('tesouro-csv-empty');
    return bonds;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCatalog(): Promise<Map<string, TesouroBondSeries>> {
  try {
    const bonds = parseDadosB3Catalog(await fetchJson(DADOSB3_URL, LIGHT_TIMEOUT_MS));
    if (bonds.size === 0) throw new Error('tesouro-light-empty');
    return bonds;
  } catch (error) {
    console.warn(
      '[tesouro] fonte leve falhou, tentando CSV oficial (Range):',
      error instanceof Error ? error.message : error
    );
    return fetchCatalogFromCsvRange();
  }
}

interface CatalogCache {
  bonds: Map<string, TesouroBondSeries>;
  fetchedAt: number;
}

let catalogCache: CatalogCache | null = null;
let catalogInflight: Promise<CatalogCache> | null = null;
let catalogFailures = 0;
let catalogRetryAfter = 0;

function refreshCatalog(): Promise<CatalogCache> {
  if (!catalogInflight) {
    catalogInflight = fetchCatalog()
      .then((bonds) => {
        catalogCache = { bonds, fetchedAt: Date.now() };
        catalogFailures = 0;
        catalogRetryAfter = 0;
        return catalogCache;
      })
      .catch((error) => {
        catalogFailures += 1;
        const backoff = Math.min(
          BACKOFF_MAX_MS,
          BACKOFF_BASE_MS * 2 ** (catalogFailures - 1)
        );
        catalogRetryAfter = Date.now() + backoff;
        throw error;
      })
      .finally(() => {
        catalogInflight = null;
      });
  }
  return catalogInflight;
}

export async function loadTesouroBonds(): Promise<{
  bonds: Map<string, TesouroBondSeries>;
  fetchedAt: number;
  stale: boolean;
}> {
  const now = Date.now();
  if (catalogCache) {
    const fresh = now - catalogCache.fetchedAt < CACHE_TTL_MS;
    if (!fresh && now >= catalogRetryAfter) {
      // Stale-while-revalidate: serve o vencido já e renova atrás.
      void refreshCatalog().catch(() => undefined);
    }
    return { bonds: catalogCache.bonds, fetchedAt: catalogCache.fetchedAt, stale: !fresh };
  }
  if (now < catalogRetryAfter && !catalogInflight) {
    throw new Error('tesouro-source-backoff');
  }
  const fresh = await refreshCatalog();
  return { bonds: fresh.bonds, fetchedAt: fresh.fetchedAt, stale: false };
}

/** Último PU de cada título pedido; chave ausente = sem PU na fonte. */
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

// ---------------------------------------------------------------------------
// Série histórica por título (consulta leve separada do catálogo)
// ---------------------------------------------------------------------------

interface SeriesCacheEntry {
  points: Array<[string, number]>;
  from: string;
  to: string;
  fetchedAt: number;
}

const seriesCache = new Map<string, SeriesCacheEntry>();
const seriesInflight = new Map<string, Promise<Array<[string, number]>>>();
let seriesFailures = 0;
let seriesRetryAfter = 0;

function isoMinusDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) - days * 86400000)
    .toISOString()
    .slice(0, 10);
}

/**
 * Fallback oficial da série: streaming do CSV (data-base decrescente)
 * parando ao passar da janela — nunca o arquivo inteiro.
 */
async function fetchSeriesFromCsv(
  ref: TesouroBondRef,
  from: string,
  to: string
): Promise<Array<[string, number]>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CSV_TIMEOUT_MS);
  try {
    const response = await fetch(CSV_URL, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VidiFinance/1.0)', Accept: 'text/csv' },
    });
    if (!response.ok || !response.body) throw new Error(`tesouro-csv-http-${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let text = '';
    let total = 0;
    const cutoff = isoMinusDays(from, 45);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_SERIES_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lastBreak = buffer.lastIndexOf('\n');
      if (lastBreak < 0) continue;
      const chunk = buffer.slice(0, lastBreak + 1);
      buffer = buffer.slice(lastBreak + 1);
      text += chunk;
      // Ordenado decrescente: se a maior data-base do bloco já é anterior
      // à janela, o resto do arquivo é mais antigo ainda.
      let maxDate = '';
      for (const match of chunk.matchAll(/;(\d{2})\/(\d{2})\/(\d{4});/g)) {
        const iso = `${match[3]}-${match[2]}-${match[1]}`;
        if (iso > maxDate) maxDate = iso;
      }
      if (maxDate && maxDate < cutoff) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const bonds = parseTesouroCsv(text, cutoff);
    return tesouroSeriesPoints(bonds.get(tesouroBondKey(ref)), from, to);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSeries(
  ref: TesouroBondRef,
  from: string,
  to: string
): Promise<Array<[string, number]>> {
  const de = isoMinusDays(from, 45);
  const url =
    `${DADOSB3_URL}?titulo=${encodeURIComponent(ref.family)}` +
    `&vencimento=${encodeURIComponent(ref.maturity)}&de=${de}&ate=${to}`;
  try {
    const points = parseDadosB3Series(await fetchJson(url, LIGHT_TIMEOUT_MS), ref);
    if (points.length === 0) throw new Error('tesouro-light-series-empty');
    return tesouroSeriesPoints(
      { points },
      from,
      to
    );
  } catch (error) {
    console.warn(
      '[tesouro] série leve falhou, tentando CSV oficial (streaming):',
      error instanceof Error ? error.message : error
    );
    return fetchSeriesFromCsv(ref, from, to);
  }
}

/**
 * Série de PU de venda por título no range, com cache stale-while-
 * revalidate e backoff compartilhado. Título sem série volta [] (quem
 * chama sinaliza), sem derrubar os demais.
 */
export async function loadTesouroSeries(
  refs: TesouroBondRef[],
  from: string,
  to: string
): Promise<Record<string, Array<[string, number]>>> {
  const out: Record<string, Array<[string, number]>> = {};
  await Promise.all(
    refs.map(async (ref) => {
      const key = tesouroBondKey(ref);
      const cached = seriesCache.get(key);
      const covers = cached && cached.from <= from && cached.to >= to;
      if (covers) {
        out[key] = tesouroSeriesPoints(
          { points: cached.points },
          from,
          to
        );
        const fresh = Date.now() - cached.fetchedAt < CACHE_TTL_MS;
        if (!fresh && Date.now() >= seriesRetryAfter && !seriesInflight.has(key)) {
          void refreshSeries(ref, from, to).catch(() => undefined);
        }
        return;
      }
      if (Date.now() < seriesRetryAfter && !seriesInflight.has(key)) {
        out[key] = cached
          ? tesouroSeriesPoints(
              { points: cached.points },
              from,
              to
            )
          : [];
        return;
      }
      try {
        out[key] = await refreshSeries(ref, from, to);
      } catch {
        out[key] = cached
          ? tesouroSeriesPoints(
              { points: cached.points },
              from,
              to
            )
          : [];
      }
    })
  );
  return out;
}

function refreshSeries(
  ref: TesouroBondRef,
  from: string,
  to: string
): Promise<Array<[string, number]>> {
  const key = tesouroBondKey(ref);
  const existing = seriesInflight.get(key);
  if (existing) return existing;
  const promise = fetchSeries(ref, from, to)
    .then((points) => {
      if (points.length > 0) {
        seriesCache.set(key, { points, from, to, fetchedAt: Date.now() });
        seriesFailures = 0;
        seriesRetryAfter = 0;
      }
      return points;
    })
    .catch((error) => {
      seriesFailures += 1;
      seriesRetryAfter =
        Date.now() +
        Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (seriesFailures - 1));
      throw error;
    })
    .finally(() => {
      seriesInflight.delete(key);
    });
  seriesInflight.set(key, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// PU na data da operação (derivação de quantidade) e taxa contratada
// ---------------------------------------------------------------------------

/**
 * Taxa contratada da compra em % a.a.: Prefixado = taxa total, IPCA+ = juro
 * real, Selic = ágio/deságio sobre a Selic (pode ser negativo). Faixa larga
 * só para barrar erro de digitação; o fator (1 + taxa) exige taxa > -100.
 */
export function isValidContractedRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > -100 && value <= 1000;
}

export interface TesouroPuOnDate {
  /** PU de venda usado (R$ por título) */
  puSell: number;
  /** Data-base do PU (YYYY-MM-DD); pode ser anterior à operação */
  puDate: string;
  /** true quando o PU é exatamente da data pedida */
  exact: boolean;
}

/**
 * Último PU publicado até a data (fim de semana/feriado usa o anterior).
 * Sem ponto até a data, retorna null — quem chama pede quantidade manual,
 * nunca inventa PU.
 */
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
 * Quantidade de títulos derivada do valor e do PU do dia da operação.
 * Usa o PU de venda da série oficial (a série histórica guardada é a de
 * venda); o extrato pode diferir pelo spread compra/venda do dia.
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

/** PU de venda na data (ou anterior mais próximo) via série oficial. */
export async function loadTesouroPuForDate(
  ref: TesouroBondRef,
  dateIso: string
): Promise<TesouroPuOnDate | null> {
  const byKey = await loadTesouroSeries([ref], dateIso, dateIso);
  return pickTesouroPuOnOrBefore(byKey[tesouroBondKey(ref)] || [], dateIso);
}
