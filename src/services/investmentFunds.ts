/**
 * Fundos de investimento: CNPJ, busca de classes na CVM e cotas oficiais.
 *
 * As cotas vêm do nosso backend interno autenticado (`/api/fund-quote`),
 * que consulta o Informe
 * Diário da CVM e mantém cache persistente no Firestore (um documento por
 * CNPJ + mês). Assim o ZIP mensal não é baixado a cada consulta.
 */

import { sessionHeaders } from './sessionHeaders';

export interface FundQuote {
  cnpj: string;
  quota: number;
  /** Data-base da cota (YYYY-MM-DD) */
  date: string;
  subclassId?: string | null;
  subclasses?: Array<{ id: string | null; quota: number }>;
  requestedDate?: string;
  exactDate?: boolean;
  stale?: boolean;
}

export interface FundSearchResult {
  cnpj: string;
  name: string;
  type: string;
}

export interface FundQuoteTarget {
  cnpj: string;
  subclass?: string | null;
}

const STORAGE_KEY = 'vidi_fund_quotes_v1';
const CACHE_MAX_AGE_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;
const HISTORICAL_TIMEOUT_MS = 35000;
const SEARCH_TIMEOUT_MS = 30000;
const MAX_BATCH = 20;

type CachedFundQuote = FundQuote & { fetchedAt: number };

export function normalizeCnpj(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '').slice(0, 14);
}

/** Formata CNPJ (inclusive parcialmente digitado): 00.000.000/0000-00 */
export function formatCnpj(value: unknown): string {
  const d = normalizeCnpj(value);
  let out = d.slice(0, 2);
  if (d.length > 2) out += `.${d.slice(2, 5)}`;
  if (d.length > 5) out += `.${d.slice(5, 8)}`;
  if (d.length > 8) out += `/${d.slice(8, 12)}`;
  if (d.length > 12) out += `-${d.slice(12, 14)}`;
  return out;
}

export function isValidCnpj(value: unknown): boolean {
  const digits = normalizeCnpj(value);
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

export function fundQuoteKey(cnpj: string, subclass?: string | null): string {
  return `${normalizeCnpj(cnpj)}|${String(subclass || '').trim()}`;
}

function readCache(): Record<string, CachedFundQuote> {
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

function writeCache(cache: Record<string, CachedFundQuote>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // Armazenamento cheio/indisponível: ignora o cache
  }
}

function normalizeQuote(rawInput: unknown, fallbackCnpj: string): FundQuote | null {
  if (!rawInput || typeof rawInput !== 'object') return null;
  const raw = rawInput as Record<string, unknown>;
  const quota = Number(raw.quota);
  const date = String(raw.date || '');
  const cnpj = normalizeCnpj(raw.cnpj || fallbackCnpj);
  if (!cnpj || !Number.isFinite(quota) || quota <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return {
    cnpj,
    quota,
    date,
    subclassId: raw.subclassId === null || raw.subclassId === undefined ? null : String(raw.subclassId),
    ...(Array.isArray(raw.subclasses)
      ? {
          subclasses: raw.subclasses
            .map((item) => {
              const sub = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
              return {
                id: sub.id === null || sub.id === undefined ? null : String(sub.id),
                quota: Number(sub.quota),
              };
            })
            .filter((item) => Number.isFinite(item.quota) && item.quota > 0),
        }
      : {}),
    ...(raw.requestedDate ? { requestedDate: String(raw.requestedDate) } : {}),
    ...(typeof raw.exactDate === 'boolean' ? { exactDate: raw.exactDate } : {}),
    ...(raw.stale ? { stale: true } : {}),
  };
}

/** Últimas cotas salvas localmente (mesmo vencidas), por chave CNPJ|subclasse. */
export function loadCachedFundQuotes(targets: FundQuoteTarget[]): Record<string, FundQuote> {
  const cache = readCache();
  const out: Record<string, FundQuote> = {};
  for (const target of targets) {
    const cnpj = normalizeCnpj(target.cnpj);
    if (!cnpj) continue;
    const key = fundQuoteKey(cnpj, target.subclass);
    const cached = cache[key];
    if (cached && Number.isFinite(Number(cached.quota)) && Number(cached.quota) > 0) {
      out[key] = {
        cnpj,
        quota: Number(cached.quota),
        date: cached.date,
        subclassId: cached.subclassId ?? null,
        ...(cached.subclasses ? { subclasses: cached.subclasses } : {}),
        ...(cached.stale ? { stale: true } : {}),
      };
    }
  }
  return out;
}

async function requestJson(url: string, timeoutMs: number): Promise<{ status: number; data: { quotes?: Record<string, unknown>; results?: unknown[] } | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: await sessionHeaders(),
      signal: controller.signal,
    });
    let data: { quotes?: Record<string, unknown>; results?: unknown[] } | null = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchQuoteBatch(
  targets: FundQuoteTarget[],
  subclass: string | null
): Promise<{ found: Record<string, FundQuote>; failed: boolean }> {
  const cnpjs = targets.map((target) => target.cnpj).join(',');
  const params = new URLSearchParams({ cnpjs });
  if (subclass) params.set('subclass', subclass);
  try {
    const { status, data } = await requestJson(`/api/fund-quote?${params.toString()}`, REQUEST_TIMEOUT_MS);
    if (status !== 200) return { found: {}, failed: true };
    const found: Record<string, FundQuote> = {};
    for (const target of targets) {
      const quote = normalizeQuote(data?.quotes?.[target.cnpj], target.cnpj);
      if (quote) found[target.cnpj] = quote;
    }
    return { found, failed: false };
  } catch {
    return { found: {}, failed: true };
  }
}

/**
 * Busca as cotas mais recentes dos fundos. Usa o cache local por 1 hora
 * (salvo `force`). Agrupa fundos sem subclasse em uma única chamada em lote.
 */
export async function fetchLatestFundQuotes(
  targets: FundQuoteTarget[],
  options: { force?: boolean } = {}
): Promise<Record<string, FundQuote>> {
  const unique = new Map<string, FundQuoteTarget>();
  for (const target of targets) {
    const cnpj = normalizeCnpj(target.cnpj);
    if (!isValidCnpj(cnpj)) continue;
    const subclass = String(target.subclass || '').trim() || null;
    unique.set(fundQuoteKey(cnpj, subclass), { cnpj, subclass });
  }
  if (unique.size === 0) return {};

  const cache = readCache();
  const now = Date.now();
  const result: Record<string, FundQuote> = {};
  const toFetch: Array<{ key: string; cnpj: string; subclass: string | null }> = [];

  for (const [key, target] of unique) {
    const cached = cache[key];
    if (
      !options.force &&
      cached &&
      now - (cached.fetchedAt || 0) < CACHE_MAX_AGE_MS &&
      Number.isFinite(Number(cached.quota)) &&
      Number(cached.quota) > 0
    ) {
      result[key] = {
        cnpj: target.cnpj,
        quota: Number(cached.quota),
        date: cached.date,
        subclassId: cached.subclassId ?? null,
        ...(cached.subclasses ? { subclasses: cached.subclasses } : {}),
        ...(cached.stale ? { stale: true } : {}),
      };
    } else {
      toFetch.push({ key, cnpj: target.cnpj, subclass: target.subclass || null });
    }
  }
  if (toFetch.length === 0) return result;

  // Agrupa por subclasse (normalmente null = sem subclasse) em lotes de até 20
  const groups = new Map<string, Array<{ key: string; cnpj: string; subclass: string | null }>>();
  for (const item of toFetch) {
    const groupKey = item.subclass || '';
    const list = groups.get(groupKey) || [];
    list.push(item);
    groups.set(groupKey, list);
  }

  const requests: Array<Promise<void>> = [];
  let anySuccess = false;
  for (const [groupKey, items] of groups) {
    const subclass = groupKey || null;
    for (let i = 0; i < items.length; i += MAX_BATCH) {
      const chunk = items.slice(i, i + MAX_BATCH);
      requests.push(
        fetchQuoteBatch(chunk, subclass).then(({ found, failed }) => {
          if (!failed) anySuccess = true;
          for (const item of chunk) {
            const quote = found[item.cnpj];
            if (!quote) continue;
            result[item.key] = quote;
            cache[item.key] = { ...quote, fetchedAt: Date.now() };
          }
        })
      );
    }
  }
  await Promise.all(requests);

  if (anySuccess) {
    // Mantém apenas as entradas atualizadas/consultadas recentemente para não crescer sem limite
    const keys = Object.keys(cache);
    if (keys.length > 200) {
      const sorted = keys
        .map((key) => ({ key, at: cache[key]?.fetchedAt || 0 }))
        .sort((a, b) => b.at - a.at)
        .slice(0, 200);
      const trimmed: Record<string, CachedFundQuote> = {};
      for (const item of sorted) trimmed[item.key] = cache[item.key];
      writeCache(trimmed);
    } else {
      writeCache(cache);
    }
  } else {
    // Falha total de rede/servidor: mantém último valor salvo, se houver
    let hasFallback = false;
    for (const item of toFetch) {
      const cached = cache[item.key];
      if (cached && Number.isFinite(Number(cached.quota)) && Number(cached.quota) > 0) {
        result[item.key] = {
          cnpj: item.cnpj,
          quota: Number(cached.quota),
          date: cached.date,
          subclassId: cached.subclassId ?? null,
          ...(cached.subclasses ? { subclasses: cached.subclasses } : {}),
          stale: true,
        };
        hasFallback = true;
      }
    }
    if (!hasFallback) {
      throw new Error('Não foi possível consultar as cotas dos fundos agora.');
    }
  }

  return result;
}

/** Consulta a cota mais recente de um único fundo (usado no cadastro/validação). */
export async function fetchLatestFundQuote(
  cnpjRaw: string,
  subclass?: string | null
): Promise<FundQuote | null> {
  const cnpj = normalizeCnpj(cnpjRaw);
  if (!isValidCnpj(cnpj)) return null;
  const params = new URLSearchParams({ cnpj });
  if (subclass) params.set('subclass', subclass);
  const { status, data } = await requestJson(`/api/fund-quote?${params.toString()}`, REQUEST_TIMEOUT_MS);
  if (status === 404) return null;
  if (status !== 200) throw new Error(`Falha ao consultar cota (${status})`);
  return normalizeQuote(data?.quotes?.[cnpj], cnpj);
}

/**
 * Consulta a cota de uma data (ou a última cota até a data, se for fim de
 * semana/feriado). Usada para converter aportes/resgates em cotas.
 */
export async function fetchFundQuoteForDate(
  cnpjRaw: string,
  dateIso: string,
  subclass?: string | null
): Promise<FundQuote | null> {
  const cnpj = normalizeCnpj(cnpjRaw);
  if (!isValidCnpj(cnpj)) return null;
  const params = new URLSearchParams({ cnpj, date: dateIso });
  if (subclass) params.set('subclass', subclass);
  const { status, data } = await requestJson(
    `/api/fund-quote?${params.toString()}`,
    HISTORICAL_TIMEOUT_MS
  );
  if (status === 404) return null;
  if (status !== 200) throw new Error(`Falha ao consultar cota da data (${status})`);
  return normalizeQuote(data?.quotes?.[cnpj], cnpj);
}

/** Busca classes de fundos ativas no registro oficial da CVM. */
export async function searchFundsByName(query: string): Promise<FundSearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const { status, data } = await requestJson(
    `/api/fund-search?q=${encodeURIComponent(trimmed)}`,
    SEARCH_TIMEOUT_MS
  );
  if (status !== 200) throw new Error(`Falha na busca de fundos (${status})`);
  if (!Array.isArray(data?.results)) return [];
  return data.results
    .map((item) => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        cnpj: normalizeCnpj(row.cnpj as string),
        name: String(row.name || '').trim(),
        type: String(row.type || '').trim(),
      };
    })
    .filter((item: FundSearchResult) => item.cnpj.length === 14 && item.name.length > 0);
}

/**
 * Nome provisório gravado quando o fundo foi cadastrado só pelo CNPJ, sem
 * passar pela busca por nome: "Fundo 00.000.000/0000-00" (ou sem CNPJ).
 * Serve para detectar o legado e buscar o nome oficial na CVM ao editar.
 */
export function isPlaceholderFundName(name: unknown, cnpjRaw?: unknown): boolean {
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  const match = /^fundo(?:\s+([\d./-]+))?$/i.exec(clean);
  if (!match) return false;
  if (!match[1]) return true;
  const nameDigits = normalizeCnpj(match[1]);
  const cnpjDigits = normalizeCnpj(cnpjRaw);
  // Sem CNPJ de referência, qualquer "Fundo <número>" é provisório; com
  // referência, só é provisório se for o mesmo CNPJ.
  return !cnpjDigits || nameDigits === cnpjDigits;
}

/** Escolhe o resultado da busca CVM com o CNPJ exato (nunca um parecido). */
export function pickExactFundResult(
  results: FundSearchResult[],
  cnpjRaw: unknown
): FundSearchResult | null {
  const digits = normalizeCnpj(cnpjRaw);
  if (digits.length !== 14) return null;
  return results.find((r) => normalizeCnpj(r.cnpj) === digits && r.name.trim()) || null;
}

/**
 * Nome oficial (Denominacao_Social) da classe na CVM a partir do CNPJ.
 * Retorna null se a CVM não tiver a classe; lança em falha de rede/servidor
 * para quem chama decidir o aviso. Não grava nada.
 */
export async function fetchFundOfficialName(cnpjRaw: unknown): Promise<string | null> {
  const digits = normalizeCnpj(cnpjRaw);
  if (!isValidCnpj(digits)) return null;
  const results = await searchFundsByName(formatCnpj(digits));
  return pickExactFundResult(results, digits)?.name.trim() || null;
}
