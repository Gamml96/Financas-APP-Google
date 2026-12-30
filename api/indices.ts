/**
 * Proxy de índices do Banco Central (SGS) para o módulo de investimentos.
 *
 * GET /api/indices?from=YYYY-MM-DD
 *
 * Retorna as séries necessárias para estimar renda fixa:
 * - CDI diário (SGS 12), em % ao dia
 * - Selic diária (SGS 11), em % ao dia
 * - IPCA mensal (SGS 433), em % ao mês, indexado por YYYY-MM
 *
 * Resposta: { cdi: [[iso, taxa], ...], selic: [[iso, taxa], ...], ipca: [["YYYY-MM", taxa], ...] }
 *
 * O SGS limita séries diárias a janelas de 10 anos, então o histórico diário
 * é buscado em blocos de até 10 anos (normalmente um único bloco).
 *
 * Autenticação obrigatória (sessão na whitelist, como /api/history): sem
 * ela era proxy público do BCB amplificável variando `from` (auditoria de
 * cota, item 5). Cache de processo com single-flight por mês inicial
 * (a busca sempre começa no dia 1 do mês de `from` e a resposta filtra
 * >= from, então `from` diferentes no mesmo mês compartilham uma busca):
 * sucesso 1h, parcial/BCB fora 60s (negativo curto). Cache-Control
 * privado, nunca edge compartilhado.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authorizeMarketRequest } from './_lib/sessionAuth.js';
import { createMemoizedAsync } from './_lib/singleFlight.js';

export const config = { maxDuration: 45 };

const BCB_BASE = 'https://api.bcb.gov.br/dados/serie/bcdata.sgs';
const REQUEST_TIMEOUT_MS = 20000;
const MIN_FROM_YEAR = 2000;
const DAILY_WINDOW_YEARS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

interface BcbPoint {
  data: string;
  valor: string;
}

interface DateRange {
  from: string;
  to: string;
}

function parseIsoDate(value: unknown): string | null {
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

/** Divide [fromIso, todayIso] em blocos de até 10 anos (limite do SGS para séries diárias). */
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

async function fetchSeries(code: number, dataInicial: string, dataFinal?: string): Promise<BcbPoint[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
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

function parseDaily(points: BcbPoint[]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const point of points) {
    const iso = bcbDateToIso(point?.data);
    const value = Number(point?.valor);
    if (iso && Number.isFinite(value)) out.push([iso, value]);
  }
  return out;
}

function parseMonthly(points: BcbPoint[]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const point of points) {
    const iso = bcbDateToIso(point?.data);
    const value = Number(point?.valor);
    if (iso && Number.isFinite(value)) out.push([iso.slice(0, 7), value]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0]));
  return out;
}

async function fetchDailySeries(code: number, ranges: DateRange[]): Promise<Array<[string, number]> | null> {
  const results = await Promise.allSettled(
    ranges.map((range) => fetchSeries(code, isoToBcbDate(range.from), isoToBcbDate(range.to)))
  );
  const merged = new Map<string, number>();
  let anySuccess = false;
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    anySuccess = true;
    for (const [date, value] of parseDaily(result.value)) merged.set(date, value);
  }
  if (!anySuccess) return null;
  return Array.from(merged.entries()).sort((a, b) => a[0].localeCompare(b[0]));
}

interface IndicesPayload {
  cdi: Array<[string, number]>;
  selic: Array<[string, number]>;
  ipca: Array<[string, number]>;
  /** Alguma série falhou: cache curto para não esconder a série boa. */
  partial: boolean;
}

/** Busca no BCB a partir do dia 1 do mês (`monthStartIso` = YYYY-MM-01). */
async function fetchIndicesFromMonthStart(
  monthStartIso: string
): Promise<IndicesPayload | null> {
  const todayIso = new Date().toISOString().slice(0, 10);
  const dataInicial = isoToBcbDate(monthStartIso);
  const dailyRanges = buildDailyRanges(monthStartIso, todayIso);

  const [cdi, selic, ipcaResult] = await Promise.all([
    fetchDailySeries(12, dailyRanges),
    fetchDailySeries(11, dailyRanges),
    fetchSeries(433, dataInicial).then(
      (points) => parseMonthly(points),
      () => null
    ),
  ]);

  if (cdi === null && selic === null && ipcaResult === null) return null;
  return {
    cdi: cdi || [],
    selic: selic || [],
    ipca: ipcaResult || [],
    partial: cdi === null || selic === null || ipcaResult === null,
  };
}

const loadIndices = createMemoizedAsync<IndicesPayload | null>(
  (monthStartIso) => fetchIndicesFromMonthStart(monthStartIso),
  {
    ttlMs: (payload) => (payload && !payload.partial ? 60 * 60 * 1000 : 60_000),
    maxEntries: 32,
    staleIfError: true,
  }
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

  const rawFrom = Array.isArray(req.query.from) ? req.query.from[0] : req.query.from;
  const todayIso = new Date().toISOString().slice(0, 10);
  let fromIso = parseIsoDate(rawFrom) || `${todayIso.slice(0, 4)}-01-01`;
  if (Number(fromIso.slice(0, 4)) < MIN_FROM_YEAR) fromIso = `${MIN_FROM_YEAR}-01-01`;
  if (fromIso > todayIso) fromIso = todayIso;

  const payload = await loadIndices(`${fromIso.slice(0, 7)}-01`);
  if (!payload) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'bcb-unavailable' });
  }

  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.status(200).json({
    // Diárias filtradas ao `from` pedido (o cache guarda desde o dia 1);
    // IPCA já é mensal e o cliente espera o mês de `from` incluído.
    cdi: payload.cdi.filter(([date]) => date >= fromIso),
    selic: payload.selic.filter(([date]) => date >= fromIso),
    ipca: payload.ipca,
    fetchedAt: new Date().toISOString(),
  });
}
