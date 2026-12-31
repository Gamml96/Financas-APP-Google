/**
 * Integração com dados abertos da CVM para fundos de investimento.
 *
 * Fontes oficiais:
 * - Informe Diário: https://dados.cvm.gov.br/dados/FI/DOC/INF_DIARIO/DADOS/inf_diario_fi_AAAAAM.zip
 *   (CSV com CNPJ da classe, data de competência e valor da cota)
 * - Registro de fundos/classes: https://dados.cvm.gov.br/dados/FI/CAD/DADOS/registro_fundo_classe.zip
 *
 * Estratégia de cache (para não baixar o ZIP mensal a cada consulta):
 * 1. Memória do processo (lambda aquecida) por CNPJ + mês.
 * 2. Firestore (coleção server-only `fundQuotaCache`), um doc por CNPJ + mês com
 *    a série diária de cotas. Meses passados ficam imutáveis; o mês corrente é
 *    renovado a cada 6 horas. Só quando o projeto da service account é o
 *    projeto do ambiente: preview (vidi-preview) com service account de
 *    produção não lê nem grava esse cache (ver getCacheDb).
 * 3. Cache do CSV mensal em memória (curto) para quando vários CNPJs precisam
 *    do mesmo mês no mesmo processo.
 */

import process from 'node:process';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { unzipSync } from 'fflate';
import { isCrossProjectEnvironment } from './sessionAuth.js';
import { mapWithConcurrency } from './concurrency.js';
import { createKeyedQueue, createMemoizedAsync } from './singleFlight.js';

export interface FundQuotaEntry {
  date: string; // YYYY-MM-DD
  quota: number;
  subclassId: string | null;
}

export interface FundQuoteResult {
  cnpj: string;
  quota: number;
  date: string;
  subclassId: string | null;
  subclasses?: Array<{ id: string | null; quota: number }>;
  requestedDate?: string;
  exactDate?: boolean;
  stale?: boolean;
}

export interface FundSearchItem {
  cnpj: string;
  name: string;
  type: string;
}

const DEFAULT_DB_ID = 'ai-studio-8f364394-09b6-4d90-aa4f-30e9ff874962';
const CVM_BASE = 'https://dados.cvm.gov.br/dados/FI';
const DOWNLOAD_TIMEOUT_MS = 25000;
const CSV_CURRENT_TTL_MS = 5 * 60 * 1000;
const CSV_PAST_TTL_MS = 60 * 60 * 1000;
const CURRENT_MONTH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Série vazia do mês corrente fica só em memória por este TTL: a CVM
// ainda pode publicar cotas. Mês passado vazio ganha cache negativo no
// Firestore por 30 dias — sem ele, toda lambda fria rebaixava o ZIP
// mensal (ou repetia o 404 dos meses pré-formato atual) para descobrir
// de novo que não há cota, e o histórico estourava o tempo da função.
const EMPTY_SERIES_TTL_MS = 60 * 60 * 1000;
export const NEGATIVE_MONTH_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Alinhada ao teto de 3 CSVs mensais em memória (loadMonthCsv): mais
// downloads em voo que isso estoura memória da lambda sem ganhar tempo,
// porque o parse do CSV é CPU síncrono e serializa de qualquer forma.
const FUND_MONTH_CONCURRENCY = 3;

/**
 * Cache negativo de 30 dias só para mês encerrado há pelo menos 2 meses:
 * o mês imediatamente anterior pode ainda não ter sido publicado pela
 * CVM (ou ter cota atrasada/reapresentada) — negativar ele por 30 dias
 * esconderia o último mês do histórico. Mês anterior vazio fica só no
 * TTL curto de memória.
 */
export function isNegativeCacheableMonth(month: string, currentMonth: string): boolean {
  return month <= shiftMonth(currentMonth, -2);
}

export function isFreshNegativeMonthCache(
  month: string,
  currentMonth: string,
  fetchedAt: number,
  now: number
): boolean {
  const age = now - fetchedAt;
  return (
    isNegativeCacheableMonth(month, currentMonth) &&
    fetchedAt > 0 &&
    age >= 0 &&
    age < NEGATIVE_MONTH_CACHE_TTL_MS
  );
}
const REGISTRY_TTL_MS = 3 * 60 * 60 * 1000;
const HISTORICAL_MONTHS_BACK = 2;
const LATEST_MONTHS_BACK = 4;

// ---------------------------------------------------------------------------
// Datas (fuso de Brasília)
// ---------------------------------------------------------------------------

export function brazilTodayIso(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function brazilCurrentMonth(now: Date = new Date()): string {
  return brazilTodayIso(now).slice(0, 7);
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + delta;
  const year = Math.floor(total / 12);
  const monthIndex = ((total % 12) + 12) % 12;
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}

export function normalizeCnpjDigits(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '').slice(0, 14);
}

export function isValidCnpj(value: unknown): boolean {
  const digits = normalizeCnpjDigits(value);
  if (digits.length !== 14 || /^(\d)\1{13}$/.test(digits)) return false;
  const calc = (len: number) => {
    let weight = len - 7;
    let sum = 0;
    for (let i = 0; i < len; i++) {
      sum += Number(digits[i]) * weight;
      weight -= 1;
      if (weight === 1) weight = 9;
    }
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  return calc(12) === Number(digits[12]) && calc(13) === Number(digits[13]);
}

// ---------------------------------------------------------------------------
// Firestore (opcional: se não houver credencial, segue só com memória)
// ---------------------------------------------------------------------------

function getCacheDb() {
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) return null;
    const serviceAccount = JSON.parse(raw);
    const serviceAccountProjectId = String(serviceAccount.project_id || '').trim();
    // Isolamento preview/produção: se o ambiente declara outro projeto
    // de sessão (vidi-preview) mas a service account é a de produção,
    // o cache NÃO lê nem grava no Firestore de produção — segue só com
    // memória + download da CVM. Com service account do próprio
    // projeto de preview (escopada em Preview), os projetos batem e o
    // cache grava no banco de preview. Sem project_id na credencial
    // também não dá para provar isolamento: memória apenas.
    if (
      !serviceAccountProjectId ||
      isCrossProjectEnvironment(process.env, serviceAccountProjectId)
    ) {
      return null;
    }
    if (!getApps().length) {
      initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccountProjectId,
      });
    }
    return getFirestore(
      getApps()[0],
      process.env.FIRESTORE_DATABASE_ID?.trim() || DEFAULT_DB_ID
    );
  } catch (error) {
    console.warn('[cvm] cache Firestore indisponível:', (error instanceof Error ? error.message : undefined) || error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cache em memória
// ---------------------------------------------------------------------------

const monthMemoryCache = new Map<string, { series: FundQuotaEntry[]; fetchedAt: number }>();

function trimMemoryCacheIfNeeded() {
  if (monthMemoryCache.size <= 300) return;
  const keys = Array.from(monthMemoryCache.keys()).slice(0, 60);
  for (const key of keys) monthMemoryCache.delete(key);
}

// ---------------------------------------------------------------------------
// Download e descompressão
// ---------------------------------------------------------------------------

async function downloadZipEntries(url: string): Promise<Record<string, Uint8Array>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VidiFinance/1.0 (investimentos)',
        Accept: 'application/zip, */*',
      },
    });
    if (!response.ok) {
      throw new Error(`cvm-http-${response.status}`);
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    return unzipSync(buffer);
  } finally {
    clearTimeout(timer);
  }
}

function getCsvEntry(files: Record<string, Uint8Array>): Uint8Array | null {
  const names = Object.keys(files);
  const csvName =
    names.find((name) => name.toLowerCase().endsWith('.csv')) ||
    names.find((name) => !name.endsWith('/'));
  return csvName ? files[csvName] : null;
}

function decodeCvmText(bytes: Uint8Array): string {
  // Arquivos da CVM usam Windows-1252
  return new TextDecoder('windows-1252').decode(bytes);
}

async function downloadZipCsv(url: string): Promise<string> {
  const files = await downloadZipEntries(url);
  const entry = getCsvEntry(files);
  if (!entry) throw new Error('cvm-empty-zip');
  return decodeCvmText(entry);
}

// ---------------------------------------------------------------------------
// Informe diário (cotas)
// ---------------------------------------------------------------------------

/**
 * CSV mensal com single-flight: sem ele, N chamadas concorrentes com o
 * cache vencido baixavam o ZIP mensal da CVM N vezes (stampede). Teto de
 * 3 meses em memória (CSV é grande); TTL curto no mês corrente, 1h no
 * passado. Erro não é cacheado — mês ainda não publicado (404) segue
 * tratado por quem chama a cada tentativa.
 */
const loadMonthCsv = createMemoizedAsync<string>(
  (month) =>
    downloadZipCsv(
      `${CVM_BASE}/DOC/INF_DIARIO/DADOS/inf_diario_fi_${month.replace('-', '')}.zip`
    ),
  {
    ttlMs: (_csv, month) =>
      month < brazilCurrentMonth() ? CSV_PAST_TTL_MS : CSV_CURRENT_TTL_MS,
    maxEntries: 3,
  }
);

interface ParsedInforme {
  byCnpj: Map<string, FundQuotaEntry[]>;
  /** Linhas válidas no arquivo inteiro (qualquer CNPJ): sanity check
   *  antes de gravar cache negativo — CSV com formato mudado extrai
   *  vazio para todos e não pode envenenar 30 dias. */
  validRows: number;
}

function parseInformeForCnpjs(csv: string, cnpjs: Set<string>): ParsedInforme {
  const result = new Map<string, FundQuotaEntry[]>();
  for (const cnpj of cnpjs) result.set(cnpj, []);

  let idxCnpj = 1;
  let idxSub = 2;
  let idxDate = 3;
  let idxQuota = 5;

  let pos = 0;
  const len = csv.length;
  let firstLine = true;
  let validRows = 0;

  while (pos < len) {
    let end = csv.indexOf('\n', pos);
    if (end === -1) end = len;
    let line = csv.slice(pos, end);
    pos = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;

    if (firstLine) {
      firstLine = false;
      if (line.startsWith('TP_FUNDO')) {
        const cols = line.split(';').map((c) => c.trim());
        const cnpjIdx = cols.indexOf('CNPJ_FUNDO_CLASSE');
        const subIdx = cols.indexOf('ID_SUBCLASSE');
        const dateIdx = cols.indexOf('DT_COMPTC');
        const quotaIdx = cols.indexOf('VL_QUOTA');
        if (cnpjIdx >= 0 && dateIdx >= 0 && quotaIdx >= 0) {
          idxCnpj = cnpjIdx;
          idxSub = subIdx;
          idxDate = dateIdx;
          idxQuota = quotaIdx;
        }
        continue;
      }
    }

    // Checagem rápida pelo segundo campo (CNPJ) antes de dividir a linha toda
    const firstSep = line.indexOf(';');
    if (firstSep < 0) continue;
    const secondSep = line.indexOf(';', firstSep + 1);
    const cnpjField = line.slice(firstSep + 1, secondSep === -1 ? line.length : secondSep);
    const cnpj = cnpjField.replace(/\D/g, '');
    // Sanity: conta linhas com data/cota válidas de qualquer fundo.
    if (validRows === 0) {
      const cols0 = line.split(';');
      if (
        cols0.length > Math.max(idxDate, idxQuota) &&
        isValidIsoDate((cols0[idxDate] || '').trim()) &&
        Number(cols0[idxQuota]) > 0
      ) {
        validRows = 1;
      }
    }
    const target = result.get(cnpj);
    if (!target) continue;

    const cols = line.split(';');
    if (cols.length <= Math.max(idxDate, idxQuota)) continue;
    const date = (cols[idxDate] || '').trim();
    const quota = Number(cols[idxQuota]);
    if (!isValidIsoDate(date) || !Number.isFinite(quota) || quota <= 0) continue;
    const sub = idxSub >= 0 ? (cols[idxSub] || '').trim() : '';
    target.push({ date, quota, subclassId: sub || null });
  }

  for (const list of result.values()) {
    list.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.subclassId || '').localeCompare(b.subclassId || '')
    );
  }
  return { byCnpj: result, validRows };
}

function normalizeStoredSeries(raw: unknown): FundQuotaEntry[] {
  const out: FundQuotaEntry[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (Array.isArray(item)) {
      const [date, quota, sub] = item as [unknown, unknown, unknown];
      const q = Number(quota);
      if (typeof date === 'string' && isValidIsoDate(date) && Number.isFinite(q) && q > 0) {
        const subId = sub === null || sub === undefined ? '' : String(sub).trim();
        out.push({ date, quota: q, subclassId: subId || null });
      }
    } else if (item && typeof item === 'object') {
      const entry = item as Record<string, unknown>;
      const date = String(entry.date ?? entry.d ?? '');
      const q = Number(entry.quota ?? entry.q);
      if (isValidIsoDate(date) && Number.isFinite(q) && q > 0) {
        const rawSub = entry.subclassId ?? entry.s;
        const subId = rawSub === null || rawSub === undefined ? '' : String(rawSub).trim();
        out.push({ date, quota: q, subclassId: subId || null });
      }
    }
  }
  return out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.subclassId || '').localeCompare(b.subclassId || '')
  );
}

async function readMonthCacheFromFirestore(
  cnpjs: string[],
  month: string
): Promise<Map<string, { series: FundQuotaEntry[]; fetchedAt: number; empty?: boolean }>> {
  const out = new Map<string, { series: FundQuotaEntry[]; fetchedAt: number; empty?: boolean }>();
  const db = getCacheDb();
  if (!db) return out;

  try {
    const refs = cnpjs.map((cnpj) => db.collection('fundQuotaCache').doc(`${cnpj}_${month}`));
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const data = snap.data() as Record<string, unknown> | undefined;
      if (!data || data.month !== month) continue;
      const cnpj = normalizeCnpjDigits(String(data.cnpj ?? ''));
      if (!cnpj) continue;
      const fetchedAtRaw = data.fetchedAt as { toMillis?: unknown; seconds?: unknown } | undefined;
      const fetchedAt = typeof fetchedAtRaw?.toMillis === 'function'
        ? Number((fetchedAtRaw.toMillis as () => number)())
        : Number(fetchedAtRaw?.seconds || 0) * 1000 || Number(data.fetchedAtMs || 0);
      out.set(cnpj, { series: normalizeStoredSeries(data.series), fetchedAt, empty: data.empty === true });
    }
  } catch (error) {
    console.warn('[cvm] leitura do cache Firestore falhou:', (error instanceof Error ? error.message : undefined) || error);
  }
  return out;
}

async function writeMonthCacheToFirestore(
  month: string,
  entries: Map<string, { series: FundQuotaEntry[]; fetchedAt: number }>
): Promise<void> {
  const db = getCacheDb();
  if (!db || entries.size === 0) return;

  const docData = (cnpj: string, entry: { series: FundQuotaEntry[]; fetchedAt: number }) => ({
    cnpj,
    month,
    // Firestore não aceita arrays aninhados: grava cada ponto como mapa compacto
    series: entry.series.map((item) => ({
      d: item.date,
      q: item.quota,
      s: item.subclassId || '',
    })),
    fetchedAt: Timestamp.fromMillis(entry.fetchedAt),
    ...(entry.series.length === 0 ? { empty: true } : {}),
    source: 'cvm',
  });
  try {
    const batch = db.batch();
    const negativeWrites: Array<Promise<unknown>> = [];
    for (const [cnpj, entry] of entries) {
      const ref = db.collection('fundQuotaCache').doc(`${cnpj}_${month}`);
      if (entry.series.length === 0) {
        // Negativo nunca sobrescreve série não-vazia gravada por outra
        // lambda entre a leitura e a escrita: transação confere antes.
        negativeWrites.push(
          db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) {
              const existing = snap.data() as Record<string, unknown> | undefined;
              if (existing && existing.empty !== true && normalizeStoredSeries(existing.series).length > 0) {
                return;
              }
            }
            tx.set(ref, docData(cnpj, entry));
          })
        );
      } else {
        batch.set(ref, docData(cnpj, entry));
      }
    }
    await Promise.all([batch.commit(), ...negativeWrites]);
  } catch (error) {
    console.warn('[cvm] gravação do cache Firestore falhou:', (error instanceof Error ? error.message : undefined) || error);
  }
}

interface MonthSeriesResult {
  series: FundQuotaEntry[];
  fetchedAt: number;
  stale?: boolean;
}

async function getMonthSeriesInner(
  cnpjs: string[],
  month: string
): Promise<Map<string, MonthSeriesResult>> {
  const currentMonth = brazilCurrentMonth();
  const now = Date.now();
  const isPast = month < currentMonth;
  const result = new Map<string, MonthSeriesResult>();
  const staleFallback = new Map<string, MonthSeriesResult>();

  for (const cnpj of cnpjs) {
    const mem = monthMemoryCache.get(`${cnpj}|${month}`);
    if (!mem) continue;
    const memFresh =
      mem.series.length > 0
        ? isPast || now - mem.fetchedAt < CURRENT_MONTH_CACHE_TTL_MS
        : isFreshNegativeMonthCache(month, currentMonth, mem.fetchedAt, now) ||
          now - mem.fetchedAt < EMPTY_SERIES_TTL_MS;
    if (memFresh) {
      result.set(cnpj, { series: mem.series, fetchedAt: mem.fetchedAt });
    } else {
      staleFallback.set(cnpj, { series: mem.series, fetchedAt: mem.fetchedAt, stale: true });
    }
  }

  let missing = cnpjs.filter((cnpj) => !result.has(cnpj));
  if (missing.length === 0) return result;

  const fsCache = await readMonthCacheFromFirestore(missing, month);
  const stillMissing: string[] = [];
  for (const cnpj of missing) {
    const cached = fsCache.get(cnpj);
    if (cached && cached.series.length > 0) {
      if (isPast || now - cached.fetchedAt < CURRENT_MONTH_CACHE_TTL_MS) {
        result.set(cnpj, cached);
        monthMemoryCache.set(`${cnpj}|${month}`, cached);
        continue;
      }
      staleFallback.set(cnpj, { series: cached.series, fetchedAt: cached.fetchedAt, stale: true });
    } else if (
      cached &&
      cached.series.length === 0 &&
      cached.empty === true &&
      isFreshNegativeMonthCache(month, currentMonth, cached.fetchedAt, now)
    ) {
      result.set(cnpj, cached);
      monthMemoryCache.set(`${cnpj}|${month}`, cached);
      continue;
    }
    stillMissing.push(cnpj);
  }
  if (stillMissing.length === 0) return result;

  let csv: string;
  try {
    csv = await loadMonthCsv(month);
  } catch (error) {
    // Mês ainda não publicado pela CVM (ex.: virada de mês): trata como série
    // vazia para que a busca continue nos meses anteriores.
    if (String((error instanceof Error ? error.message : undefined) || '').includes('cvm-http-404')) {
      const negativeToStore = new Map<string, { series: FundQuotaEntry[]; fetchedAt: number }>();
      for (const cnpj of stillMissing) {
        const stale = staleFallback.get(cnpj);
        if (stale?.series.length) {
          // Série stale não-vazia vence o 404: serve o stale, não vazio.
          result.set(cnpj, stale);
          continue;
        }
        result.set(cnpj, { series: [], fetchedAt: now, stale: true });
        // Cache negativo em memória + Firestore (mês encerrado há 2+
        // meses, TTL 30d): sem isto, repetir a consulta do mês 404
        // relia o Firestore e rebaixava o 404 da CVM em toda lambda fria.
        monthMemoryCache.set(`${cnpj}|${month}`, { series: [], fetchedAt: now });
        if (isNegativeCacheableMonth(month, currentMonth)) {
          negativeToStore.set(cnpj, { series: [], fetchedAt: now });
        }
      }
      trimMemoryCacheIfNeeded();
      await writeMonthCacheToFirestore(month, negativeToStore);
      return result;
    }
    for (const cnpj of stillMissing) {
      const stale = staleFallback.get(cnpj);
      if (stale) result.set(cnpj, stale);
    }
    if (result.size > 0) return result;
    throw error;
  }

  const extracted = parseInformeForCnpjs(csv, new Set(stillMissing));
  const fetchedAt = Date.now();
  const toStore = new Map<string, { series: FundQuotaEntry[]; fetchedAt: number }>();

  for (const cnpj of stillMissing) {
    const series = extracted.byCnpj.get(cnpj) || [];
    const stale = staleFallback.get(cnpj);
    if (series.length === 0 && stale?.series.length) {
      // Vazio transitório não apaga série stale: serve e mantém o stale.
      result.set(cnpj, stale);
      continue;
    }
    const entry: MonthSeriesResult = { series, fetchedAt };
    result.set(cnpj, entry);
    monthMemoryCache.set(`${cnpj}|${month}`, entry);
    // Vazia de mês encerrado há 2+ meses grava cache negativo com TTL
    // de 30 dias (não imutável: vencido o TTL, busca de novo), só com
    // sanity do CSV (alguma linha válida no arquivo — formato mudado
    // extrai vazio para todos e não pode envenenar). Mês corrente ou
    // anterior vazio não grava — a CVM ainda pode publicar.
    if (
      series.length > 0 ||
      (extracted.validRows > 0 && isNegativeCacheableMonth(month, currentMonth))
    ) {
      toStore.set(cnpj, entry);
    }
  }
  trimMemoryCacheIfNeeded();

  // Aguarda a gravação para garantir que o cache sobreviva ao fim da lambda
  await writeMonthCacheToFirestore(month, toStore);
  return result;
}

/**
 * Fila por mês: subconjuntos sobrepostos ([A,B] e [A]) não têm a mesma
 * chave de cache, então sem serializar os dois faziam getAll + download +
 * batch de escrita duplicados no mesmo mês (stampede no Firestore, não só
 * na CVM). Serializado por mês, o segundo enxerga o cache de memória que
 * o primeiro aqueceu: rajada de K chamadas no mesmo mês custa 1 getAll
 * (<= nº de CNPJs distintos R) + 1 batch (<= idem W), não K vezes isso.
 * Meses diferentes seguem em paralelo; não há reentrância no mesmo mês.
 */
const queueMonthSeries = createKeyedQueue();

function getMonthSeries(
  cnpjs: string[],
  month: string
): Promise<Map<string, MonthSeriesResult>> {
  return queueMonthSeries(month, () => getMonthSeriesInner(cnpjs, month));
}

function selectEntry(
  series: FundQuotaEntry[],
  cutoffDate: string | null,
  subclass?: string | null
): { entry: FundQuotaEntry | null; subclasses?: Array<{ id: string | null; quota: number }> } {
  let candidates = series;
  if (cutoffDate) candidates = candidates.filter((item) => item.date <= cutoffDate);
  if (candidates.length === 0) return { entry: null };

  let latestDate = candidates[0].date;
  for (const item of candidates) {
    if (item.date > latestDate) latestDate = item.date;
  }
  const dayEntries = candidates.filter((item) => item.date === latestDate);

  // Lista de subclasses disponíveis no dia mais recente (para escolha no cadastro)
  const bySubclass = new Map<string | null, FundQuotaEntry>();
  for (const item of dayEntries) {
    if (!bySubclass.has(item.subclassId)) bySubclass.set(item.subclassId, item);
  }
  const options = Array.from(bySubclass.values());
  const subclasses =
    options.length > 1
      ? options.map((item) => ({ id: item.subclassId, quota: item.quota }))
      : undefined;

  const wantedSub = (subclass || '').trim();
  if (wantedSub) {
    const match = dayEntries.find((item) => (item.subclassId || '') === wantedSub);
    if (!match) return { entry: null };
    return { entry: match, subclasses };
  }

  let chosen = options[0];
  if (options.length > 1) {
    chosen =
      options.find((item) => !item.subclassId) ||
      [...options].sort((a, b) => (a.subclassId || '').localeCompare(b.subclassId || ''))[0];
  }

  return { entry: chosen, subclasses };
}

async function loadSingleQuote(
  cnpj: string,
  date: string | null,
  subclass?: string | null
): Promise<FundQuoteResult | null> {
  const targetMonth = date ? date.slice(0, 7) : brazilCurrentMonth();
  const maxBack = date ? HISTORICAL_MONTHS_BACK : LATEST_MONTHS_BACK;

  for (let i = 0; i < maxBack; i++) {
    const month = shiftMonth(targetMonth, -i);
    const seriesMap = await getMonthSeries([cnpj], month);
    const seriesEntry = seriesMap.get(cnpj);
    const series = seriesEntry?.series || [];
    if (series.length === 0) continue;

    const cutoff = date && i === 0 ? date : null;
    const { entry, subclasses } = selectEntry(series, cutoff, subclass);
    if (!entry) continue;

    return {
      cnpj,
      quota: entry.quota,
      date: entry.date,
      subclassId: entry.subclassId,
      ...(subclasses ? { subclasses } : {}),
      ...(date ? { requestedDate: date, exactDate: entry.date === date } : {}),
      ...(seriesEntry?.stale ? { stale: true } : {}),
    };
  }
  return null;
}

/**
 * Série histórica de cotas de vários fundos entre `from` e `to` (inclusive),
 * reaproveitando o cache mensal existente (memória + Firestore server-only).
 * Retorna todas as subclasses encontradas; quem chama filtra a sua.
 * Meses são buscados em paralelo com concorrência limitada: em
 * sequência, um range desde 2019 (~97 meses) estourava o tempo da
 * função em lambda fria e o cliente recebia "Failed to fetch".
 */
export async function getFundQuotaSeries(
  rawCnpjs: string[],
  from: string,
  to: string
): Promise<Record<string, FundQuotaEntry[]>> {
  const cnpjs = Array.from(
    new Set(rawCnpjs.map(normalizeCnpjDigits).filter((cnpj) => cnpj.length === 14 && isValidCnpj(cnpj)))
  );
  const result: Record<string, FundQuotaEntry[]> = {};
  for (const cnpj of cnpjs) result[cnpj] = [];
  // to futuro preso a hoje, mesmo se quem chama esquecer o clamp.
  const today = brazilTodayIso();
  const clampedTo = to > today ? today : to;
  if (cnpjs.length === 0 || from > clampedTo) return result;

  // Começa um mês antes para incluir a última cota anterior a `from`
  // (forward-fill inicial; posição existente não vale R$ 0 no 1º dia).
  const months: string[] = [];
  let month = shiftMonth(from.slice(0, 7), -1);
  const lastMonth = clampedTo.slice(0, 7);
  while (month <= lastMonth && months.length < 122) {
    months.push(month);
    month = shiftMonth(month, 1);
  }
  const monthResults = await mapWithConcurrency(months, FUND_MONTH_CONCURRENCY, (m) =>
    getMonthSeries(cnpjs, m)
  );
  for (const seriesMap of monthResults) {
    for (const cnpj of cnpjs) {
      const series = seriesMap.get(cnpj)?.series || [];
      for (const entry of series) {
        if (entry.date <= clampedTo) result[cnpj].push(entry);
      }
    }
  }
  for (const cnpj of cnpjs) {
    const sorted = result[cnpj].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0
    );
    // Mantém tudo de `from` em diante + só a última cota de cada subclasse
    // antes de `from`.
    const lastBefore = new Map<string, FundQuotaEntry>();
    const kept: FundQuotaEntry[] = [];
    for (const entry of sorted) {
      if (entry.date < from) lastBefore.set(entry.subclassId || '', entry);
      else kept.push(entry);
    }
    result[cnpj] = [...lastBefore.values(), ...kept].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0
    );
  }
  return result;
}

export async function getFundQuote(options: {
  cnpj: string;
  date?: string | null;
  subclass?: string | null;
}): Promise<FundQuoteResult | null> {
  const cnpj = normalizeCnpjDigits(options.cnpj);
  if (!isValidCnpj(cnpj)) return null;
  return loadSingleQuote(cnpj, options.date || null, options.subclass);
}

export async function getLatestFundQuotes(
  rawCnpjs: string[],
  subclass?: string | null
): Promise<Record<string, FundQuoteResult | null>> {
  const unique = Array.from(
    new Set(
      rawCnpjs
        .map(normalizeCnpjDigits)
        .filter((cnpj) => cnpj.length === 14 && isValidCnpj(cnpj))
    )
  );
  const results: Record<string, FundQuoteResult | null> = {};
  for (const cnpj of unique) results[cnpj] = null;

  let remaining = unique.slice();
  const currentMonth = brazilCurrentMonth();

  for (let i = 0; i < LATEST_MONTHS_BACK && remaining.length > 0; i++) {
    const month = shiftMonth(currentMonth, -i);
    let seriesMap: Map<string, MonthSeriesResult>;
    try {
      seriesMap = await getMonthSeries(remaining, month);
    } catch (error) {
      if (Object.values(results).some(Boolean)) break;
      throw error;
    }

    const nextRemaining: string[] = [];
    for (const cnpj of remaining) {
      const seriesEntry = seriesMap.get(cnpj);
      const series = seriesEntry?.series || [];
      if (series.length === 0) {
        nextRemaining.push(cnpj);
        continue;
      }
      const { entry, subclasses } = selectEntry(series, null, subclass);
      if (!entry) {
        nextRemaining.push(cnpj);
        continue;
      }
      results[cnpj] = {
        cnpj,
        quota: entry.quota,
        date: entry.date,
        subclassId: entry.subclassId,
        ...(subclasses ? { subclasses } : {}),
        ...(seriesEntry?.stale ? { stale: true } : {}),
      };
    }
    remaining = nextRemaining;
  }

  return results;
}

// ---------------------------------------------------------------------------
// Registro oficial de classes (busca por nome ou CNPJ)
// ---------------------------------------------------------------------------

interface FundRegistryRow {
  cnpj: string;
  name: string;
  type: string;
  normName: string;
}

function normalizeSearchText(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function parseRegistry(csv: string): FundRegistryRow[] {
  const rows: FundRegistryRow[] = [];
  let pos = 0;
  const len = csv.length;
  let header: string[] | null = null;
  let idxCnpj = -1;
  let idxName = -1;
  let idxType = -1;
  let idxSituation = -1;

  while (pos < len) {
    let end = csv.indexOf('\n', pos);
    if (end === -1) end = len;
    let line = csv.slice(pos, end);
    pos = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;

    if (!header) {
      header = line.split(';').map((c) => c.trim());
      idxCnpj = header.indexOf('CNPJ_Classe');
      idxName = header.indexOf('Denominacao_Social');
      idxType = header.indexOf('Tipo_Classe');
      idxSituation = header.indexOf('Situacao');
      if (idxCnpj < 0 || idxName < 0 || idxSituation < 0) {
        throw new Error('cvm-registry-unexpected-header');
      }
      continue;
    }

    const cols = line.split(';');
    if (cols.length <= Math.max(idxCnpj, idxName, idxSituation)) continue;
    const situation = (cols[idxSituation] || '').trim().toLowerCase();
    if (situation !== 'em funcionamento normal') continue;
    const cnpj = normalizeCnpjDigits(cols[idxCnpj]);
    if (cnpj.length !== 14) continue;
    const name = (cols[idxName] || '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const typeRaw = idxType >= 0 ? (cols[idxType] || '').trim() : '';
    const type = typeRaw.replace(/^Classes de Cotas de Fundos\s*/i, '').trim() || typeRaw;
    rows.push({ cnpj, name, type, normName: normalizeSearchText(name) });
  }
  return rows;
}

/**
 * Registro de classes com single-flight + stale-if-error: busca concorrente
 * com cache vencido baixa o ZIP do registro uma vez só; se a CVM cair na
 * renovação, serve o registro vencido em vez de erro (nome/CNPJ mudam
 * devagar — melhor que 502 na busca).
 */
const loadRegistryRowsMemo = createMemoizedAsync<FundRegistryRow[]>(
  async () => {
    const files = await downloadZipEntries(`${CVM_BASE}/CAD/DADOS/registro_fundo_classe.zip`);
    const entry = files['registro_classe.csv'] || getCsvEntry(files);
    if (!entry) throw new Error('cvm-registry-empty');
    return parseRegistry(decodeCvmText(entry));
  },
  { ttlMs: REGISTRY_TTL_MS, maxEntries: 1, staleIfError: true }
);

function loadRegistryRows(): Promise<FundRegistryRow[]> {
  return loadRegistryRowsMemo('registry');
}

export async function searchFunds(query: string, limit = 20): Promise<FundSearchItem[]> {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];
  const rows = await loadRegistryRows();

  const digits = normalizeCnpjDigits(trimmed);
  const digitsOnlyQuery = /^[\d.\-/\s]+$/.test(trimmed) && digits.length >= 6;
  if (digitsOnlyQuery) {
    const exact = rows.filter((row) => row.cnpj === digits);
    const partial =
      digits.length < 14 ? rows.filter((row) => row.cnpj.includes(digits) && row.cnpj !== digits) : [];
    const ordered = [...exact, ...partial];
    return ordered.slice(0, limit).map(({ cnpj, name, type }) => ({ cnpj, name, type }));
  }

  const normQuery = normalizeSearchText(trimmed);
  const tokens = normQuery.split(' ').filter((token) => token.length >= 2);
  if (tokens.length === 0) return [];

  const scored: Array<{ row: FundRegistryRow; score: number }> = [];
  for (const row of rows) {
    if (!tokens.every((token) => row.normName.includes(token))) continue;
    let score = 0;
    if (row.normName === normQuery) score += 100;
    else if (row.normName.startsWith(normQuery)) score += 60;
    else if (row.normName.includes(normQuery)) score += 35;
    for (const token of tokens) {
      if (row.normName.startsWith(token)) score += 4;
    }
    score -= Math.min(20, row.normName.length / 25);
    scored.push({ row, score });
  }

  scored.sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name, 'pt-BR'));

  const out: FundSearchItem[] = [];
  const seen = new Set<string>();
  for (const { row } of scored) {
    if (seen.has(row.cnpj)) continue;
    seen.add(row.cnpj);
    out.push({ cnpj: row.cnpj, name: row.name, type: row.type });
    if (out.length >= limit) break;
  }
  return out;
}
