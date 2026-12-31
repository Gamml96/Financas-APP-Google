/**
 * API pública v1 do Vidi.
 *
 * Uma única função serverless (catch-all) para não esbarrar no limite de
 * funções do plano e para manter helpers compartilhados no mesmo bundle.
 *
 * Autenticação:
 *  - Chave de API: `Authorization: Bearer vidi_<keyId>_<secret>`
 *    (ou `X-API-Key`). A chave é criada em Ajustes → API para bots.
 *  - Sessão do app: `Authorization: Bearer <Firebase ID token>`.
 *
 * Segurança:
 *  - Chaves são guardadas como scrypt(secret, salt) — nunca em texto puro.
 *  - Escopos por chave e rate limit local por minuto (memória da
 *    instância, sem leitura/escrita no Firestore por requisição).
 *    A ficha da chave fica em cache por 30 s: revogar vale na hora na
 *    instância que revogou e em até 30 s nas demais — tradeoff
 *    documentado em docs/api-quota.md.
 *  - Idempotência por header (TTL 24 h, lease anti-travamento) e
 *    deduplicação por `externalId`.
 *  - Nenhuma resposta inclui hash, salt ou o token.
 *
 * Variáveis de ambiente:
 *  - FIREBASE_SERVICE_ACCOUNT (JSON da service account)
 *  - FIRESTORE_DATABASE_ID (opcional)
 *  - Se VITE_FIREBASE_PROJECT_ID/FIREBASE_PROJECT_ID declarar outro
 *    projeto que não o da service account (preview sem service account
 *    própria), a v1 responde 503 cross-project-blocked em vez de tocar
 *    o Firestore do outro projeto (ver getDb).
 *
 * `updatedAt` é sempre FieldValue.serverTimestamp() (relógio do
 * Firestore, igual ao app): o watermark de sincronização (investimentos
 * e transações) depende de updatedAt monotônico do servidor, não do
 * relógio da lambda. Respostas montadas localmente usam um Timestamp
 * estimado só para exibição; o gravado é o do servidor.
 *
 * Transações: toda escrita (criar/editar/excluir, grupo/futuras,
 * vínculo de fatura, pago/aberta, renomear categoria) passa por
 * `commitServerTransactionWrites` — carimbo, tombstone na exclusão e
 * delta do documento resumo no mesmo batch, igual ao cliente.
 * Tombstone não existe para a API: fora de lista/resumo/lembrete,
 * 404 no detalhe/edição/exclusão e ignorado na dedup por externalId.
 */

import process from 'node:process';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue, Filter, Timestamp } from 'firebase-admin/firestore';
import type {
  DocumentData,
  DocumentReference,
  Firestore,
  Query,
  QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import {
  getFundQuote,
  isValidCnpj,
  normalizeCnpjDigits,
} from './_lib/cvmFunds.js';
import {
  INVESTMENT_TYPES,
  INVESTMENT_TYPE_LABELS,
  INVESTMENT_TYPE_ORDER,
  computeAssetMetrics,
  computePosition,
  evaluateInvestments,
  fixedIncomeDescription,
  isTickerInvestment,
  isValidFixedIncomeConfig,
  isValidTesouroBondRef,
  INCOME_KINDS,
  CORPORATE_KINDS,
  OPERATION_SOURCES,
  operationSource,
  normalizeFixedIncomeConfig,
  normalizeTicker,
  round2,
  round8,
  sortOperations,
  summarizePortfolio,
  toIsoDateSP,
  todayIsoSP,
  type AssetMarketDetails,
  type AssetMetrics,
  type FixedIncomeConfig,
  type Investment,
  type InvestmentAdjustMode,
  type InvestmentOperation,
  type IncomeKind,
  type CorporateKind,
  type OperationSource,
  type InvestmentOperationType,
  type InvestmentType,
  type PortfolioSummary,
  type TesouroBondRef,
} from './_lib/investments.js';
import {
  hasDuplicateName,
  parseMonthInput,
  summarizeMonth,
  validateAccountInput,
  validateCategory,
  validateCategoryInput,
  validateContractedRateInput,
  validateNicknameInput,
  validateTesouroInput,
  type KnownCategory,
} from './_lib/apiV11.js';
import { deriveTesouroQuantity, loadTesouroSeries, tesouroBondKey } from './_lib/tesouro.js';
import {
  inferOptionExpiry,
  isIsoDay,
  parseOptionCode,
  type DerivativeSide,
  type OptionType,
} from './_lib/derivatives.js';
import {
  isValidBrokerFeeConfig,
  isValidBrokerId,
  isValidTaxOpeningLoss,
  normalizeBrokerFees,
  normalizeTaxOpeningLoss,
  resolveBrokersForInstitutions,
  validateBrokerFees,
  type BrokerFeeConfig,
} from './_lib/brokerFees.js';
import {
  ADMIN_EMAIL,
  SessionAuthError,
  getServerAdmin,
  isCrossProjectEnvironment,
  requireAllowedSession,
} from './_lib/sessionAuth.js';
import {
  API_QUOTA_BUDGETS,
  AUTH_CACHE_TTL_MS,
  AUTH_NEGATIVE_CACHE_TTL_MS,
  LocalRateLimiter,
  PREAUTH_IP_LIMIT_PER_MINUTE,
  PREAUTH_MISS_GLOBAL_LIMIT_PER_MINUTE,
  PREAUTH_MISS_IP_LIMIT_PER_MINUTE,
  SESSION_RATE_LIMIT_PER_MINUTE,
  TtlCache,
} from './_lib/apiQuota.js';
import { isTombstonedTx } from './_lib/paidStatus.js';
import { summaryAccountInfo } from './_lib/userSummary.js';
import {
  addSummaryAccountToBatch,
  commitServerTransactionWrites,
  hasValidUserSummary,
  removeSummaryAccountInBatch,
  summaryTxFromData,
  type ServerTxWrite,
} from './_lib/transactionWrites.js';

export { API_QUOTA_BUDGETS };

export const config = { maxDuration: 45 };

const TZ = 'America/Sao_Paulo';
const API_VERSION = '1';
const KEY_REGEX = /^vidi_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/;
const MAX_KEYS_PER_USER = 10;
const DEFAULT_RATE_LIMIT = 60;
const MAX_BODY_BYTES = 32 * 1024;
/** Corpo maior só no lote de operações (até 400 itens); demais rotas seguem 32 KB. */
export const MAX_BATCH_BODY_BYTES = 256 * 1024;
export const MAX_BATCH_OPERATIONS = 400;
/** Limite de valores de um `in` do Firestore. */
export const FIRESTORE_IN_CHUNK = 30;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** Lease de uma reserva em andamento: maior que maxDuration (45 s). */
export const IDEMPOTENCY_LEASE_MS = 2 * 60 * 1000;

const ALL_SCOPES = [
  'transactions:write',
  'transactions:update',
  'transactions:delete',
  'transactions:read',
  'investments:read',
  'investments:write',
  'investments:update',
  'investments:delete',
  'accounts:read',
  'accounts:write',
  'accounts:update',
  'accounts:delete',
  'categories:read',
  'categories:write',
  'categories:update',
  'categories:delete',
] as const;

type Scope = (typeof ALL_SCOPES)[number];

const DEFAULT_SCOPES: Scope[] = [
  'transactions:write',
  'investments:read',
  'accounts:read',
  'categories:read',
];

/** Origens liberadas para chamadas feitas pelo navegador (o bot não precisa de CORS). */
const STATIC_ORIGINS = [
  'https://financas-app-google.vercel.app',
  'https://vidi-preview-gamml.vercel.app',
];
// Localhost só fora de produção (dev/preview local); em produção a API
// não reflete origem local nenhuma.
const LOCAL_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
];
export function isAllowedCorsOrigin(
  origin: string,
  vercelEnv: string | undefined = process.env.VERCEL_ENV
): boolean {
  if (STATIC_ORIGINS.includes(origin)) return true;
  return vercelEnv !== 'production' && LOCAL_ORIGINS.includes(origin);
}

const DEFAULT_CATEGORIES: Array<{ name: string; type: 'income' | 'expense' | 'both' }> = [
  { name: 'Salário', type: 'income' },
  { name: 'Alimentação', type: 'expense' },
  { name: 'Aluguel', type: 'expense' },
  { name: 'Transporte', type: 'expense' },
  { name: 'Entretenimento', type: 'expense' },
  { name: 'Saúde', type: 'expense' },
  { name: 'Compras', type: 'expense' },
  { name: 'Outros', type: 'both' },
  { name: 'Transferência', type: 'both' },
];

// ---------------------------------------------------------------------------
// Tipos e erros
// ---------------------------------------------------------------------------

interface AuthInfo {
  uid: string;
  email?: string;
  kind: 'key' | 'session';
  keyId?: string;
  label?: string;
  scopes: Scope[];
  rate?: { limit: number; remaining: number; resetAt: number };
  /** Metadados da chave vindos do cache de auth (GET /me sem reler). */
  keyMeta?: {
    hint: string;
    createdAt: string | null;
    lastUsedAt: string | null;
  };
}

class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function firstHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

function applyBaseHeaders(res: VercelResponse): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-API-Version', API_VERSION);
  res.setHeader('Vary', 'Origin');
}

function applyCors(res: VercelResponse, origin: string): void {
  if (!origin) return;
  if (isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-API-Key');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function ok(res: VercelResponse, status: number, body: Record<string, unknown>): void {
  res.status(status).json({ ok: true, ...body });
}

function fail(res: VercelResponse, error: ApiError): void {
  res.status(error.status).json({
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  });
}

function applyRateHeaders(
  res: VercelResponse,
  rate: { limit: number; remaining: number; resetAt: number } | undefined
): void {
  if (!rate) return;
  res.setHeader('X-RateLimit-Limit', String(rate.limit));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, rate.remaining)));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(rate.resetAt / 1000)));
}

/** 413 padronizado quando uma rota passaria do orçamento de cota. */
function quotaBudgetError(
  what: string,
  budget: number,
  hint: string,
  scanned?: number
): ApiError {
  return new ApiError(
    413,
    'quota-budget-exceeded',
    `${what} passaria do orçamento de cota desta requisição (${budget}). ${hint}`,
    { budget, ...(scanned !== undefined ? { scanned } : {}), hint }
  );
}

// ---------------------------------------------------------------------------
// Firestore
// ---------------------------------------------------------------------------

function getDb(): Firestore {
  try {
    const { db, projectId } = getServerAdmin();
    // Isolamento preview/produção (fail-closed): se o ambiente declara
    // outro projeto de sessão (ex.: cliente no vidi-preview) mas a
    // service account é a de produção, a v1 inteira fica indisponível
    // neste deploy — sessão do preview (e também chave de API de
    // produção usada contra a URL de preview) não lê nem escreve no
    // Firestore de produção. Para a v1 funcionar no preview, a service
    // account escopada em Preview tem de ser a do próprio projeto de
    // preview (ver docs/firestore-cache.md, "Preview isolado").
    if (!projectId || isCrossProjectEnvironment(process.env, projectId)) {
      throw new ApiError(
        503,
        'cross-project-blocked',
        'API indisponível neste ambiente: projeto da sessão difere do projeto do servidor.'
      );
    }
    return db;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof SessionAuthError) throw new ApiError(error.status, error.code, error.message);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Datas (calendário no fuso de São Paulo, sem depender do TZ do servidor)
// ---------------------------------------------------------------------------

function toCalendar(date: Date): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const part of parts) map[part.type] = part.value;
  return new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)));
}

/** Converte um dia de calendário em 12:00 de São Paulo (evita virada de dia em UTC). */
function calendarToInstant(day: Date): Date {
  return new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 15, 0, 0, 0)
  );
}

/** 00:00 de São Paulo para o dia informado. */
function startOfDaySP(date: Date): Date {
  return new Date(calendarToInstant(toCalendar(date)).getTime() - 12 * 60 * 60 * 1000);
}

/** 23:59:59.999 de São Paulo para o dia informado. */
function endOfDaySP(date: Date): Date {
  return new Date(startOfDaySP(date).getTime() + 24 * 60 * 60 * 1000 - 1);
}

function addCalendarMonths(day: Date, months: number): Date {
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  const date = day.getUTCDate();
  const first = new Date(Date.UTC(year, month + months, 1));
  const daysInMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(date, daysInMonth)));
}

function parseDateInput(value: unknown, field: string, fallback?: Date): Date {
  if (value === undefined || value === null || value === '') {
    if (fallback) return fallback;
    throw new ApiError(400, 'invalid-request', `O campo "${field}" é obrigatório.`);
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" deve ser uma data em texto.`);
  }
  const raw = value.trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [year, month, day] = raw.split('-').map(Number);
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (
      calendar.getUTCFullYear() !== year ||
      calendar.getUTCMonth() !== month - 1 ||
      calendar.getUTCDate() !== day
    ) {
      throw new ApiError(400, 'invalid-request', `Data inválida em "${field}": ${raw}.`);
    }
    return calendarToInstant(calendar);
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, 'invalid-request', `Data inválida em "${field}": ${raw}.`);
  }
  return parsed;
}

/**
 * Vínculo de pagamento de fatura (invoiceAccountId + invoiceDueDate).
 * Os dois campos andam juntos; invoiceDueDate é YYYY-MM-DD válido.
 * Retorna null quando nenhum dos dois foi enviado.
 */
function readInvoiceLink(
  body: Record<string, unknown>
): { invoiceAccountId: string; invoiceDueDate: string } | null {
  const hasAccount = body.invoiceAccountId !== undefined && body.invoiceAccountId !== null && body.invoiceAccountId !== '';
  const hasDue = body.invoiceDueDate !== undefined && body.invoiceDueDate !== null && body.invoiceDueDate !== '';
  if (!hasAccount && !hasDue) return null;
  if (!hasAccount || !hasDue) {
    throw new ApiError(
      400,
      'invalid-request',
      '"invoiceAccountId" e "invoiceDueDate" devem ser enviados juntos.'
    );
  }
  const invoiceAccountId = String(body.invoiceAccountId).trim();
  if (!invoiceAccountId || invoiceAccountId.length > 200) {
    throw new ApiError(400, 'invalid-request', '"invoiceAccountId" inválido.');
  }
  const invoiceDueDate = String(body.invoiceDueDate).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDueDate)) {
    throw new ApiError(400, 'invalid-request', '"invoiceDueDate" deve ser YYYY-MM-DD.');
  }
  parseDateInput(invoiceDueDate, 'invoiceDueDate');
  return { invoiceAccountId, invoiceDueDate };
}

/**
 * Marcação pago/aberta de débito (isPaid/paidAt).
 * Devolve o que foi enviado explicitamente; o padrão inteligente
 * (data/vencimento futuro nasce aberto) é aplicado no handler.
 */
function readPaidInput(body: Record<string, unknown>): {
  isPaid?: boolean;
  paidAt?: Date | null;
} {
  const result: { isPaid?: boolean; paidAt?: Date | null } = {};
  if (body.isPaid !== undefined) {
    if (typeof body.isPaid !== 'boolean') {
      throw new ApiError(400, 'invalid-request', '"isPaid" deve ser booleano.');
    }
    result.isPaid = body.isPaid;
  }
  if (body.paidAt !== undefined) {
    result.paidAt =
      body.paidAt === null || body.paidAt === ''
        ? null
        : parseDateInput(body.paidAt, 'paidAt');
  }
  return result;
}

/** Mesma regra usada pelo app (App.tsx: calculateDueDate). */
function calculateDueDate(purchase: Date, closingDay: number, dueDay: number): Date {
  const buy = toCalendar(purchase);
  let candidate = new Date(Date.UTC(buy.getUTCFullYear(), buy.getUTCMonth(), dueDay));

  const closingFor = (dueDate: Date): Date => {
    let closing = new Date(
      Date.UTC(dueDate.getUTCFullYear(), dueDate.getUTCMonth(), closingDay)
    );
    if (closingDay > dueDate.getUTCDate()) closing = addCalendarMonths(closing, -1);
    const weekday = closing.getUTCDay();
    if (weekday === 6) return new Date(closing.getTime() - 24 * 60 * 60 * 1000);
    if (weekday === 0) return new Date(closing.getTime() - 2 * 24 * 60 * 60 * 1000);
    return closing;
  };

  for (let i = 0; i < 3; i += 1) {
    if (buy.getTime() < closingFor(candidate).getTime()) return calendarToInstant(candidate);
    candidate = addCalendarMonths(candidate, 1);
  }
  return calendarToInstant(candidate);
}

// ---------------------------------------------------------------------------
// Autenticação
// ---------------------------------------------------------------------------

function extractToken(req: VercelRequest): string {
  const header = firstHeader(req.headers.authorization);
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return firstHeader(req.headers['x-api-key']).trim();
}

/**
 * Ficha da chave em cache de memória (TTL curto). Guardamos salt/hash
 * para continuar conferindo o segredo por scrypt a cada requisição —
 * o cache economiza a leitura no Firestore, não a verificação.
 * Nunca guardamos o segredo nem o token.
 */
interface CachedApiKey {
  uid: string;
  ownerEmail: string;
  label?: string;
  hint: string;
  scopes: Scope[];
  limitPerMinute: number;
  salt: string;
  hash: string;
  createdAt: string | null;
  /** Valor legado gravado; o uso atual é rastreado em memória. */
  storedLastUsedAt: string | null;
}

const apiKeyCache = new TtlCache<CachedApiKey>(1_000);
/** keyId -> mensagem de recusa (inexistente/revogada), TTL ainda menor. */
const apiKeyNegativeCache = new TtlCache<string>(1_000);
const localRateLimiter = new LocalRateLimiter();

/** Revogar/criar nesta instância invalida o cache local na hora. */
function forgetCachedApiKey(keyId: string): void {
  apiKeyCache.delete(keyId);
  apiKeyNegativeCache.delete(keyId);
}

/**
 * Dono da chave ainda está na whitelist? Positivo cacheado 5 min por
 * processo; negativo nunca (reentrar na lista vale na hora). Admin
 * dispensa. Sem isto, sair da whitelist não revogava a chave de API:
 * ela seguia lendo/escrevendo fora do app.
 */
const ownerWhitelistCache = new TtlCache<boolean>(1_000);
async function isKeyOwnerAllowed(db: Firestore, ownerEmail: string): Promise<boolean> {
  const email = ownerEmail.trim().toLowerCase();
  if (!email) return false;
  if (email === ADMIN_EMAIL) return true;
  if (ownerWhitelistCache.get(email)) return true;
  const snap = await db.collection('allowed_users').doc(email).get();
  if (snap.exists) ownerWhitelistCache.set(email, true, 5 * 60 * 1000);
  return snap.exists;
}

/** Último uso conhecido: memória desta instância ou valor legado. */
function knownLastUsedAt(keyId: string, stored: string | null): string | null {
  const local = localRateLimiter.lastSeenAt(`key:${keyId}`);
  if (!local) return stored;
  const localIso = new Date(local).toISOString();
  return !stored || localIso > stored ? localIso : stored;
}

function rateLimitedError(decision: {
  limit: number;
  remaining: number;
  resetAt: number;
  retryAfterSeconds: number;
}): ApiError {
  return new ApiError(429, 'rate-limited', 'Muitas requisições. Tente novamente em instantes.', {
    retryAfterSeconds: decision.retryAfterSeconds,
    rateLimit: {
      limit: decision.limit,
      remaining: decision.remaining,
      resetAt: decision.resetAt,
    },
  });
}

async function authenticate(req: VercelRequest, db: Firestore): Promise<AuthInfo> {
  const token = extractToken(req);
  if (!token) {
    throw new ApiError(
      401,
      'missing-credentials',
      'Envie uma chave de API em "Authorization: Bearer <chave>".'
    );
  }

  if (token.startsWith('vidi_')) {
    const match = KEY_REGEX.exec(token);
    if (!match) throw new ApiError(401, 'invalid-key', 'Chave de API inválida.');

    const [, keyId, secret] = match;

    // Pré-auth: sem isto, variar keyId/segredo queimava 1 leitura do
    // Firestore (cache miss) + 1 scrypt por requisição, sem teto.
    const clientIp =
      firstHeader(req.headers['x-forwarded-for']).split(',')[0].trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    const preAuth = localRateLimiter.consume(
      `preauth-ip:${clientIp}`,
      PREAUTH_IP_LIMIT_PER_MINUTE
    );
    if (!preAuth.allowed) throw rateLimitedError(preAuth);

    // Sem leitura nem escrita no Firestore no caminho quente: cache
    // positivo (30 s) + contador local. Só o cache miss lê 1 documento.
    // Tradeoff de revogação entre instâncias: docs/api-quota.md.
    let cached = apiKeyCache.get(keyId);
    if (!cached) {
      const refused = apiKeyNegativeCache.get(keyId);
      if (refused) throw new ApiError(401, 'invalid-key', refused);

      // Cache miss é quem lê o Firestore: teto próprio por IP e global
      // nesta instância, antes da leitura.
      const missIp = localRateLimiter.consume(
        `preauth-miss-ip:${clientIp}`,
        PREAUTH_MISS_IP_LIMIT_PER_MINUTE
      );
      if (!missIp.allowed) throw rateLimitedError(missIp);
      const missGlobal = localRateLimiter.consume(
        'preauth-miss-global',
        PREAUTH_MISS_GLOBAL_LIMIT_PER_MINUTE
      );
      if (!missGlobal.allowed) throw rateLimitedError(missGlobal);

      const snap = await db.collection('apiKeys').doc(keyId).get();
      if (!snap.exists) {
        apiKeyNegativeCache.set(
          keyId,
          'Chave de API inválida.',
          AUTH_NEGATIVE_CACHE_TTL_MS
        );
        throw new ApiError(401, 'invalid-key', 'Chave de API inválida.');
      }
      const data = snap.data() || {};
      if (data.revoked === true) {
        apiKeyNegativeCache.set(
          keyId,
          'Chave de API revogada.',
          AUTH_NEGATIVE_CACHE_TTL_MS
        );
        throw new ApiError(401, 'invalid-key', 'Chave de API revogada.');
      }
      let ownerEmail =
        typeof data.ownerEmail === 'string' ? data.ownerEmail.toLowerCase() : '';
      if (!ownerEmail && data.uid) {
        // Chave legada sem ownerEmail: resolve pelo perfil (1 leitura
        // só no cache miss; depois fica na ficha cacheada).
        const profile = await db.collection('users').doc(String(data.uid)).get();
        const profileEmail = profile.data()?.email;
        ownerEmail = typeof profileEmail === 'string' ? profileEmail.toLowerCase() : '';
      }
      cached = {
        uid: String(data.uid || ''),
        ownerEmail,
        label: typeof data.label === 'string' ? data.label : undefined,
        hint: typeof data.hint === 'string' ? data.hint : '',
        scopes: Array.isArray(data.scopes)
          ? (data.scopes.filter((scope: unknown) =>
              ALL_SCOPES.includes(scope as Scope)
            ) as Scope[])
          : [],
        limitPerMinute: Number(data.limitPerMinute) || DEFAULT_RATE_LIMIT,
        salt: String(data.salt || ''),
        hash: String(data.hash || ''),
        createdAt: tsToIso(data.createdAt),
        storedLastUsedAt: tsToIso(data.lastUsedAt),
      };
      // Só cacheia ficha utilizável; hash/salt quebrados recusam sempre
      // relendo (conserto manual no banco vale na hora).
      if (cached.salt && cached.hash && cached.uid) {
        apiKeyCache.set(keyId, cached, AUTH_CACHE_TTL_MS);
      }
    }

    const salt = Buffer.from(cached.salt, 'base64');
    const expected = Buffer.from(cached.hash, 'base64');
    if (!cached.uid || salt.length === 0 || expected.length === 0) {
      throw new ApiError(401, 'invalid-key', 'Chave de API inválida.');
    }
    const received = scryptSync(secret, salt, expected.length);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      // Segredo errado não envenena o cache: a chave legítima segue
      // autenticando sem reler o Firestore.
      throw new ApiError(401, 'invalid-key', 'Chave de API inválida.');
    }

    if (!(await isKeyOwnerAllowed(db, cached.ownerEmail))) {
      // Saiu da whitelist: revoga a chave de verdade, não só recusa.
      await db
        .collection('apiKeys')
        .doc(keyId)
        .set({ revoked: true, revokedAt: Timestamp.now() }, { merge: true })
        .catch(() => undefined);
      forgetCachedApiKey(keyId);
      apiKeyNegativeCache.set(keyId, 'Chave de API revogada.', AUTH_NEGATIVE_CACHE_TTL_MS);
      throw new ApiError(403, 'not-allowed', 'Esta conta não está autorizada a usar o Vidi.');
    }

    const decision = localRateLimiter.consume(`key:${keyId}`, cached.limitPerMinute);
    if (!decision.allowed) throw rateLimitedError(decision);

    return {
      uid: cached.uid,
      kind: 'key',
      keyId,
      label: cached.label,
      scopes: [...cached.scopes],
      rate: {
        limit: decision.limit,
        remaining: decision.remaining,
        resetAt: decision.resetAt,
      },
      keyMeta: {
        hint: cached.hint,
        createdAt: cached.createdAt,
        lastUsedAt: knownLastUsedAt(keyId, cached.storedLastUsedAt),
      },
    };
  }

  try {
    const session = await requireAllowedSession(`Bearer ${token}`);
    // Sessão também tem teto local (generoso): varredura abusiva com
    // token do app não fica sem freio só por não ser chave de API.
    const decision = localRateLimiter.consume(
      `session:${session.uid}`,
      SESSION_RATE_LIMIT_PER_MINUTE
    );
    if (!decision.allowed) throw rateLimitedError(decision);
    return {
      uid: session.uid,
      email: session.email,
      kind: 'session',
      scopes: [...ALL_SCOPES],
      rate: {
        limit: decision.limit,
        remaining: decision.remaining,
        resetAt: decision.resetAt,
      },
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof SessionAuthError) throw new ApiError(error.status, error.code, error.message);
    throw new ApiError(401, 'invalid-token', 'Sessão inválida ou expirada.');
  }
}

function requireScope(auth: AuthInfo, scope: Scope): void {
  if (!auth.scopes.includes(scope)) {
    throw new ApiError(403, 'insufficient-scope', `Esta chave não tem o escopo "${scope}".`);
  }
}

// ---------------------------------------------------------------------------
// Validação de entrada
// ---------------------------------------------------------------------------

export function readBody(
  req: VercelRequest,
  maxBodyBytes: number = MAX_BODY_BYTES
): Record<string, unknown> {
  const maxKb = Math.round(maxBodyBytes / 1024);
  const length = Number(firstHeader(req.headers['content-length'])) || 0;
  if (length > maxBodyBytes) {
    throw new ApiError(
      413,
      'payload-too-large',
      `Corpo da requisição muito grande (máx. ${maxKb} KB).`
    );
  }

  // O SDK do Vercel pode entregar `req.body` de formas diferentes dependendo do
  // runtime e do conteúdo enviado. Normalizamos antes de validar.
  let raw: unknown = req.body;

  if (raw === undefined || raw === null) return {};

  // String
  if (typeof raw === 'string') {
    if (raw.length === 0) return {};
    if (Buffer.byteLength(raw) > maxBodyBytes) {
      throw new ApiError(
        413,
        'payload-too-large',
        `Corpo da requisição muito grande (máx. ${maxKb} KB).`
      );
    }
    try {
      raw = JSON.parse(raw);
    } catch (_e) {
      throw new ApiError(400, 'invalid-json', 'Corpo da requisição não é um JSON válido.');
    }
  }
  // Buffer → converte para string e faz parse
  else if (Buffer.isBuffer(raw)) {
    if (raw.byteLength > maxBodyBytes) {
      throw new ApiError(
        413,
        'payload-too-large',
        `Corpo da requisição muito grande (máx. ${maxKb} KB).`
      );
    }
    const text = raw.toString('utf8');
    if (text.length === 0) return {};
    try {
      raw = JSON.parse(text);
    } catch (_e) {
      throw new ApiError(400, 'invalid-json', 'Corpo da requisição não é um JSON válido.');
    }
  }

  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'invalid-request', 'O corpo deve ser um objeto JSON.');
  }
  // Corpo já parseado pelo runtime (sem content-length confiável): mede o
  // JSON serializado para o limite valer também nesse caminho.
  if (Buffer.byteLength(JSON.stringify(raw)) > maxBodyBytes) {
    throw new ApiError(
      413,
      'payload-too-large',
      `Corpo da requisição muito grande (máx. ${maxKb} KB).`
    );
  }
  return raw as Record<string, unknown>;
}

function readString(
  body: Record<string, unknown>,
  field: string,
  options: { min?: number; max: number; required?: boolean; fallback?: string }
): string {
  const value = body[field];
  if (value === undefined || value === null || value === '') {
    if (options.fallback !== undefined) return options.fallback;
    if (options.required) {
      throw new ApiError(400, 'invalid-request', `O campo "${field}" é obrigatório.`);
    }
    return '';
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" deve ser texto.`);
  }
  const trimmed = value.trim();
  if (options.min !== undefined && trimmed.length < options.min) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" é muito curto.`);
  }
  if (trimmed.length > options.max) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" excede ${options.max} caracteres.`);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Serialização
// ---------------------------------------------------------------------------

function tsToIso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  return null;
}

/** Campos projetados nas leituras de transação (+ deletedAt p/ filtrar). */
const TRANSACTION_READ_FIELDS = [
  'accountId',
  'amount',
  'type',
  'paymentType',
  'category',
  'description',
  'date',
  'dueDate',
  'installment',
  'totalInstallments',
  'groupId',
  'invoiceAccountId',
  'invoiceDueDate',
  'isPaid',
  'paidAt',
  'externalId',
  'source',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const;

function serializeTransaction(id: string, data: DocumentData) {
  return {
    id,
    accountId: data.accountId || null,
    amount: Number(data.amount) || 0,
    type: data.type || 'expense',
    paymentType: data.paymentType || 'debit',
    category: data.category || '',
    description: data.description || '',
    date: tsToIso(data.date),
    dueDate: tsToIso(data.dueDate),
    installment: data.installment ?? null,
    totalInstallments: data.totalInstallments ?? null,
    groupId: data.groupId ?? null,
    invoiceAccountId: data.invoiceAccountId ?? null,
    invoiceDueDate: data.invoiceDueDate ?? null,
    isPaid: typeof data.isPaid === 'boolean' ? data.isPaid : null,
    paidAt: tsToIso(data.paidAt),
    externalId: data.externalId ?? null,
    source: data.source ?? null,
    createdAt: tsToIso(data.createdAt),
    // Carimbo de escrita (watermark); null em legado nunca reescrito.
    updatedAt: tsToIso(data.updatedAt),
  };
}

function serializeAccount(id: string, data: DocumentData) {
  return {
    id,
    name: data.name || '',
    type: data.type || '',
    color: data.color || null,
    closingDay: data.closingDay ?? null,
    dueDay: data.dueDay ?? null,
    isCredit: data.type === 'credit' || data.type === 'hybrid',
    balance: Number(data.balance) || 0,
    initialBalance: Number(data.initialBalance) || 0,
    isFavorite: data.isFavorite === true,
    favoritePaymentType: data.favoritePaymentType ?? null,
  };
}

function serializeCategory(id: string | null, data: DocumentData) {
  return {
    id,
    name: String(data.name || ''),
    type: data.type || 'expense',
    color: data.color || null,
    icon: data.icon || null,
    parentId: data.parentId ?? null,
    source: id ? ('custom' as const) : ('default' as const),
  };
}

// ---------------------------------------------------------------------------
// Rotas: metadados
// ---------------------------------------------------------------------------

function handleIndex(res: VercelResponse): void {
  ok(res, 200, {
    api: 'Vidi API',
    version: API_VERSION,
    docs: {
      auth: 'Authorization: Bearer vidi_<keyId>_<secret>',
      routes: [
        'GET  /api/v1/health',
        'GET  /api/v1/me',
        'GET  /api/v1/accounts',
        'POST /api/v1/accounts',
        'GET  /api/v1/accounts/:id',
        'PATCH /api/v1/accounts/:id',
        'DELETE /api/v1/accounts/:id',
        'GET  /api/v1/categories',
        'POST /api/v1/categories',
        'GET  /api/v1/categories/:id',
        'PATCH /api/v1/categories/:id',
        'DELETE /api/v1/categories/:id',
        'GET  /api/v1/summary?month=YYYY-MM',
        'GET  /api/v1/transactions?limit=50&cursor=...&from=YYYY-MM-DD&to=YYYY-MM-DD&dueFrom=YYYY-MM-DD&dueTo=YYYY-MM-DD&accountId=...&type=expense',
        'POST /api/v1/transactions',
        'GET  /api/v1/transactions/:id',
        'PATCH /api/v1/transactions/:id?scope=single|future',
        'DELETE /api/v1/transactions/:id?scope=single|future',
        'GET  /api/v1/brokers',
        'PUT  /api/v1/brokers',
        'POST /api/v1/brokers/resolve',
        'GET  /api/v1/tax/opening-loss',
        'PUT  /api/v1/tax/opening-loss',
        'GET  /api/v1/investments?type=&ticker=&summary=1&limit=&cursor=&includeOperations=0',
        'POST /api/v1/investments',
        'GET  /api/v1/investments/:id',
        'PATCH /api/v1/investments/:id?detail=0',
        'DELETE /api/v1/investments/:id',
        'GET  /api/v1/investments/:id/operations?limit=200&cursor=...',
        'POST /api/v1/investments/operations:batch',
        'POST /api/v1/investments/operations:batch-update',
        'POST /api/v1/investments/:id/operations?detail=1',
        'GET  /api/v1/investments/:id/operations/:operationId',
        'PATCH /api/v1/investments/:id/operations/:operationId?detail=0',
        'DELETE /api/v1/investments/:id/operations/:operationId?detail=0',
        'GET  /api/v1/keys?limit=100&cursor=...',
        'POST /api/v1/keys',
        'DELETE /api/v1/keys/:id',
      ],
      scopes: ALL_SCOPES,
    },
  });
}

// ---------------------------------------------------------------------------
// Rotas: conta e catálogos
// ---------------------------------------------------------------------------

async function handleMe(_db: Firestore, auth: AuthInfo, res: VercelResponse): Promise<void> {
  // Sem leitura no Firestore: os metadados da chave vêm do cache de
  // autenticação (antes, /me relia apiKeys mesmo com a ficha em mãos).
  const body: Record<string, unknown> = {
    uid: auth.uid,
    kind: auth.kind,
    scopes: auth.scopes,
  };

  if (auth.kind === 'key' && auth.keyId) {
    body.key = {
      id: auth.keyId,
      label: auth.label || '',
      hint: auth.keyMeta?.hint || '',
      scopes: auth.scopes,
      createdAt: auth.keyMeta?.createdAt ?? null,
      lastUsedAt: auth.keyMeta?.lastUsedAt ?? null,
    };
  }

  if (auth.rate) {
    body.rateLimit = {
      limit: auth.rate.limit,
      remaining: auth.rate.remaining,
      resetAt: new Date(auth.rate.resetAt).toISOString(),
    };
  }

  ok(res, 200, body);
}

/**
 * Contas do usuário com teto de varredura: acima do orçamento a rota
 * falha com 413 em vez de devolver lista parcial como se fosse tudo.
 * `fields` projeta só o necessário (menos banda; a leitura conta igual).
 */
async function loadAccounts(db: Firestore, uid: string, fields?: string[]) {
  let query: Query = db.collection('accounts').where('userId', '==', uid);
  if (fields?.length) query = query.select(...fields);
  const snap = await query.limit(API_QUOTA_BUDGETS.referenceList + 1).get();
  if (snap.size > API_QUOTA_BUDGETS.referenceList) {
    throw quotaBudgetError(
      'Listar contas',
      API_QUOTA_BUDGETS.referenceList,
      'Há contas demais para uma listagem única; fale com o suporte do app.'
    );
  }
  return snap.docs.map((doc) => ({ id: doc.id, ref: doc.ref, data: doc.data() }));
}

async function loadCustomCategories(db: Firestore, uid: string, fields?: string[]) {
  let query: Query = db.collection('categories').where('userId', '==', uid);
  if (fields?.length) query = query.select(...fields);
  const snap = await query.limit(API_QUOTA_BUDGETS.referenceList + 1).get();
  if (snap.size > API_QUOTA_BUDGETS.referenceList) {
    throw quotaBudgetError(
      'Listar categorias',
      API_QUOTA_BUDGETS.referenceList,
      'Há categorias demais para uma listagem única; fale com o suporte do app.'
    );
  }
  return snap.docs.map((doc) => ({ id: doc.id, ref: doc.ref, data: doc.data() }));
}

/** Categorias conhecidas: customizadas + padrões não sobrescritos. */
async function loadKnownCategories(
  db: Firestore,
  uid: string
): Promise<{ custom: Awaited<ReturnType<typeof loadCustomCategories>>; known: KnownCategory[] }> {
  const custom = await loadCustomCategories(db, uid, ['name', 'type']);
  const seen = new Set(custom.map((c) => String(c.data.name || '')));
  const known: KnownCategory[] = [
    ...DEFAULT_CATEGORIES.filter((c) => !seen.has(c.name)),
    ...custom.map((c) => ({
      name: String(c.data.name || ''),
      type: (c.data.type || 'expense') as KnownCategory['type'],
    })),
  ];
  return { custom, known };
}

async function handleAccounts(db: Firestore, auth: AuthInfo, res: VercelResponse): Promise<void> {
  requireScope(auth, 'accounts:read');
  const accounts = (await loadAccounts(db, auth.uid))
    .map((acc) => serializeAccount(acc.id, acc.data))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  ok(res, 200, { accounts });
}

async function loadOwnedAccount(db: Firestore, auth: AuthInfo, id: string) {
  const snap = await db.collection('accounts').doc(id).get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Conta não encontrada.');
  const data = snap.data() || {};
  if (data.userId !== auth.uid) throw new ApiError(404, 'not-found', 'Conta não encontrada.');
  return { ref: snap.ref, data };
}

/**
 * Desfavorita as outras contas no batch do chamador (conta + resumo +
 * favorita gravam juntos). Reaproveita a lista já lida: favoritar não
 * varre `accounts` de novo só para achar a favorita anterior.
 */
function addUnsetOtherFavoritesToBatch(
  batch: ReturnType<Firestore['batch']>,
  accounts: Awaited<ReturnType<typeof loadAccounts>>,
  exceptId: string | null
): void {
  for (const acc of accounts) {
    if (acc.id !== exceptId && acc.data.isFavorite === true) {
      batch.update(acc.ref, {
        isFavorite: false,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  }
}

/**
 * Conta lançamentos VIVOS (tombstone não bloqueia excluir conta/
 * categoria nem trocar tipo). A agregação `count()` conta tombstone
 * junto, então ela só decide o caminho: zero = zero; até o orçamento,
 * varredura projetada conta exato; acima, varre o orçamento — achou
 * vivo, devolve contagem mínima truncada (a guarda já bloqueia); só
 * tombstone no orçamento inteiro, 413 em vez de liberar no escuro
 * (expurgue tombstones antigos, docs/api-quota.md).
 */
async function countLiveTransactionsWhere(
  db: Firestore,
  uid: string,
  field: 'accountId' | 'category',
  value: string
): Promise<{ count: number; truncated: boolean }> {
  const baseQuery = db
    .collection('transactions')
    .where('userId', '==', uid)
    .where(field, '==', value);
  const total = (await baseQuery.count().get()).data().count;
  if (total === 0) return { count: 0, truncated: false };

  const budget = API_QUOTA_BUDGETS.liveTransactionScan;
  let live = 0;
  let scanned = 0;
  let cursor: QueryDocumentSnapshot | null = null;
  while (scanned <= budget) {
    const pageLimit = Math.min(500, budget + 1 - scanned);
    let pageQuery = baseQuery.orderBy('__name__').select('deletedAt').limit(pageLimit);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;
    scanned += page.size;
    for (const doc of page.docs) {
      if (!isTombstonedTx(doc.data())) live += 1;
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < pageLimit) break;
  }
  if (scanned <= budget) return { count: live, truncated: false };
  if (live > 0) return { count: live, truncated: true };
  throw quotaBudgetError(
    'Conferir lançamentos vivos',
    budget,
    'Há tombstones demais para provar que não resta lançamento vivo; expurgue os antigos antes.',
    scanned
  );
}

async function handleCreateAccount(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'accounts:write');
  const parsed = validateAccountInput(readBody(req), false);
  if (parsed.ok === false) throw new ApiError(400, 'invalid-request', parsed.message);
  const input = parsed.value;

  const existing = await loadAccounts(db, auth.uid, ['name', 'isFavorite']);
  if (hasDuplicateName(input.name as string, existing.map((a) => String(a.data.name || '')))) {
    throw new ApiError(409, 'duplicate-account', `Já existe uma conta chamada "${input.name}".`);
  }

  const isCredit = input.type === 'credit' || input.type === 'hybrid';
  const initialBalance = input.initialBalance ?? 0;
  const payload: DocumentData = {
    userId: auth.uid,
    name: input.name,
    type: input.type,
    color: input.color || '#6366f1',
    balance: initialBalance,
    initialBalance,
    initialBalanceDate: Timestamp.now(),
    isFavorite: input.isFavorite === true,
    createdAt: Timestamp.now(),
    updatedAt: FieldValue.serverTimestamp(),
    source: 'api',
  };
  if (isCredit) {
    // Mesmos padrões do formulário do app.
    payload.closingDay = input.closingDay ?? 5;
    payload.dueDay = input.dueDay ?? 15;
  } else {
    if (input.closingDay !== undefined) payload.closingDay = input.closingDay;
    if (input.dueDay !== undefined) payload.dueDay = input.dueDay;
  }
  if (input.favoritePaymentType) payload.favoritePaymentType = input.favoritePaymentType;

  // Conta + favorita anterior + entrada no documento resumo no mesmo
  // batch: sem a entrada, o saldo derivável do resumo ignorava a
  // conta nova até a reconciliação do cliente.
  const ref = db.collection('accounts').doc();
  const batch = db.batch();
  if (payload.isFavorite) addUnsetOtherFavoritesToBatch(batch, existing, null);
  batch.set(ref, payload);
  if (await hasValidUserSummary(db, auth.uid)) {
    addSummaryAccountToBatch(db, batch, auth.uid, ref.id, summaryAccountInfo(payload));
  }
  await batch.commit();
  ok(res, 201, { account: serializeAccount(ref.id, payload) });
}

async function handleGetAccount(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'accounts:read');
  const { data } = await loadOwnedAccount(db, auth, id);
  ok(res, 200, { account: serializeAccount(id, data) });
}

async function handleUpdateAccount(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'accounts:update');
  const { ref, data: current } = await loadOwnedAccount(db, auth, id);
  const parsed = validateAccountInput(readBody(req), true);
  if (parsed.ok === false) throw new ApiError(400, 'invalid-request', parsed.message);
  const input = parsed.value;

  let existingAccounts: Awaited<ReturnType<typeof loadAccounts>> | undefined;
  if (input.name !== undefined || input.isFavorite === true) {
    existingAccounts = await loadAccounts(db, auth.uid, ['name', 'isFavorite']);
  }
  if (input.name !== undefined) {
    const others = (existingAccounts ?? [])
      .filter((a) => a.id !== id)
      .map((a) => String(a.data.name || ''));
    if (hasDuplicateName(input.name, others)) {
      throw new ApiError(409, 'duplicate-account', `Já existe uma conta chamada "${input.name}".`);
    }
  }

  // Trocar o tipo de uma conta com histórico quebra a regra de vencimento
  // dos lançamentos de crédito; exige conta sem lançamentos vivos.
  if (input.type !== undefined && input.type !== current.type) {
    const { count, truncated } = await countLiveTransactionsWhere(
      db,
      auth.uid,
      'accountId',
      id
    );
    if (count > 0) {
      throw new ApiError(
        409,
        'account-in-use',
        'Não é possível trocar o tipo de uma conta com lançamentos.',
        { transactions: count, ...(truncated ? { transactionsTruncated: true } : {}) }
      );
    }
  }

  const changes: DocumentData = { ...input, updatedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  if (input.isFavorite === true && existingAccounts) {
    addUnsetOtherFavoritesToBatch(batch, existingAccounts, id);
  }
  batch.update(ref, changes);
  // Saldo inicial mudou: entrada do resumo acompanha no mesmo batch.
  if (
    input.initialBalance !== undefined &&
    Number(input.initialBalance) !== Number(current.initialBalance ?? 0) &&
    (await hasValidUserSummary(db, auth.uid))
  ) {
    addSummaryAccountToBatch(
      db,
      batch,
      auth.uid,
      id,
      summaryAccountInfo({ ...current, initialBalance: input.initialBalance })
    );
  }
  await batch.commit();
  ok(res, 200, { account: serializeAccount(id, { ...current, ...changes }) });
}

async function handleDeleteAccount(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'accounts:delete');
  const { ref } = await loadOwnedAccount(db, auth, id);
  // Nunca apagar em cascata: conta com lançamentos vivos não é
  // excluída (só tombstone não bloqueia).
  const { count, truncated } = await countLiveTransactionsWhere(
    db,
    auth.uid,
    'accountId',
    id
  );
  if (count > 0) {
    throw new ApiError(
      409,
      'account-in-use',
      'Esta conta tem lançamentos e não pode ser excluída. Mova ou exclua os lançamentos antes.',
      { transactions: count, ...(truncated ? { transactionsTruncated: true } : {}) }
    );
  }
  const batch = db.batch();
  batch.delete(ref);
  if (await hasValidUserSummary(db, auth.uid)) {
    removeSummaryAccountInBatch(db, batch, auth.uid, id);
  }
  await batch.commit();
  ok(res, 200, { deleted: 1, ids: [id] });
}

async function handleCategories(db: Firestore, auth: AuthInfo, res: VercelResponse): Promise<void> {
  requireScope(auth, 'categories:read');
  const custom = await loadCustomCategories(db, auth.uid, [
    'name',
    'type',
    'color',
    'icon',
    'parentId',
  ]);
  const seen = new Set(custom.map((c) => String(c.data.name || '')));
  const defaults = DEFAULT_CATEGORIES.filter((c) => !seen.has(c.name)).map((c) =>
    serializeCategory(null, c)
  );
  const categories = [
    ...defaults,
    ...custom.map((c) => serializeCategory(c.id, c.data)),
  ];
  ok(res, 200, { categories });
}

async function loadOwnedCategory(db: Firestore, auth: AuthInfo, id: string) {
  const snap = await db.collection('categories').doc(id).get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Categoria não encontrada.');
  const data = snap.data() || {};
  if (data.userId !== auth.uid) throw new ApiError(404, 'not-found', 'Categoria não encontrada.');
  return { ref: snap.ref, data };
}

async function assertValidParent(
  db: Firestore,
  auth: AuthInfo,
  parentId: string,
  selfId: string | null
): Promise<void> {
  if (selfId && parentId === selfId) {
    throw new ApiError(400, 'invalid-request', 'Uma categoria não pode ser pai de si mesma.');
  }
  const { data } = await loadOwnedCategory(db, auth, parentId);
  if (data.parentId) {
    throw new ApiError(
      400,
      'invalid-request',
      'A categoria pai já é uma subcategoria; só há um nível de subcategorias.'
    );
  }
}

async function handleCreateCategory(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'categories:write');
  const parsed = validateCategoryInput(readBody(req), false);
  if (parsed.ok === false) throw new ApiError(400, 'invalid-request', parsed.message);
  const input = parsed.value;

  const { known } = await loadKnownCategories(db, auth.uid);
  if (hasDuplicateName(input.name as string, known.map((c) => c.name))) {
    throw new ApiError(
      409,
      'duplicate-category',
      `Já existe uma categoria chamada "${input.name}".`
    );
  }
  if (input.parentId) await assertValidParent(db, auth, input.parentId, null);

  const payload: DocumentData = {
    userId: auth.uid,
    name: input.name,
    type: input.type,
    color: input.color || '#6366f1',
    icon: input.icon || 'Tag',
    parentId: input.parentId ?? null,
    createdAt: Timestamp.now(),
    updatedAt: FieldValue.serverTimestamp(),
    source: 'api',
  };
  const ref = await db.collection('categories').add(payload);
  ok(res, 201, { category: serializeCategory(ref.id, payload) });
}

async function handleGetCategory(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'categories:read');
  const { data } = await loadOwnedCategory(db, auth, id);
  ok(res, 200, { category: serializeCategory(id, data) });
}

async function handleUpdateCategory(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'categories:update');
  const { ref, data: current } = await loadOwnedCategory(db, auth, id);
  const parsed = validateCategoryInput(readBody(req), true);
  if (parsed.ok === false) throw new ApiError(400, 'invalid-request', parsed.message);
  const input = parsed.value;

  const oldName = String(current.name || '');
  const renaming = input.name !== undefined && input.name !== oldName;
  if (renaming) {
    const { known } = await loadKnownCategories(db, auth.uid);
    const others = known.map((c) => c.name).filter((name) => name !== oldName);
    if (hasDuplicateName(input.name as string, others)) {
      throw new ApiError(
        409,
        'duplicate-category',
        `Já existe uma categoria chamada "${input.name}".`
      );
    }
  }
  if (input.parentId) await assertValidParent(db, auth, input.parentId, id);

  // Lançamentos guardam a categoria pelo nome: renomear propaga para o
  // histórico, senão os lançamentos ficariam com um nome órfão.
  // Conta ANTES de escrever qualquer coisa: acima do orçamento, 413
  // sem tocar nem na categoria nem nos lançamentos (nada de metade
  // renomeada, metade órfã). A contagem inclui tombstones porque o
  // orçamento limita a VARREDURA; só vivos são reescritos/contados.
  const renameQuery = renaming
    ? db
        .collection('transactions')
        .where('userId', '==', auth.uid)
        .where('category', '==', oldName)
    : null;
  if (renameQuery) {
    const total = (await renameQuery.count().get()).data().count;
    if (total > API_QUOTA_BUDGETS.categoryRenameWrites) {
      throw quotaBudgetError(
        'Renomear a categoria',
        API_QUOTA_BUDGETS.categoryRenameWrites,
        `São ${total} lançamentos com esse nome; renomeie pelo app ou recategorize em lotes antes.`,
        total
      );
    }
  }

  const changes: DocumentData = { ...input, updatedAt: FieldValue.serverTimestamp() };
  await ref.update(changes);

  let renamedTransactions = 0;
  if (renameQuery) {
    // Varredura paginada por cursor (memória limitada a 400 docs).
    // Tombstone fica fora (não ressuscita nem conta como renomeado) e
    // cada lançamento vivo é reescrito pelo caminho único: carimbo
    // `updatedAt` (watermark) + delta do resumo no mesmo batch —
    // renomear de/para "Transferência" muda o estado aberto/pago e
    // portanto a contribuição; nos demais casos o delta é vazio.
    let cursor: QueryDocumentSnapshot | null = null;
    for (;;) {
      let pageQuery = renameQuery.orderBy('__name__').limit(400);
      if (cursor) pageQuery = pageQuery.startAfter(cursor);
      const page = await pageQuery
        .select(
          'accountId',
          'amount',
          'type',
          'paymentType',
          'category',
          'date',
          'dueDate',
          'isPaid',
          'paidAt',
          'invoiceAccountId',
          'deletedAt'
        )
        .get();
      if (page.empty) break;
      const writes: ServerTxWrite[] = page.docs
        .filter((doc) => !isTombstonedTx(doc.data()))
        .map((doc) => ({
          ref: doc.ref,
          kind: 'update' as const,
          data: { category: input.name },
          before: summaryTxFromData(doc.data()),
          after: summaryTxFromData({ ...doc.data(), category: input.name }),
        }));
      await commitServerTransactionWrites(db, auth.uid, writes);
      renamedTransactions += writes.length;
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }

  ok(res, 200, {
    category: serializeCategory(id, { ...current, ...changes }),
    renamedTransactions,
  });
}

async function handleDeleteCategory(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'categories:delete');
  const { ref, data } = await loadOwnedCategory(db, auth, id);
  // Nunca apagar em cascata: categoria em uso (lançamento vivo) não é
  // excluída; só tombstone não bloqueia.
  const { count, truncated } = await countLiveTransactionsWhere(
    db,
    auth.uid,
    'category',
    String(data.name || '')
  );
  if (count > 0) {
    throw new ApiError(
      409,
      'category-in-use',
      'Esta categoria tem lançamentos e não pode ser excluída. Recategorize os lançamentos antes.',
      { transactions: count, ...(truncated ? { transactionsTruncated: true } : {}) }
    );
  }

  // Subcategorias perdem o pai (mesma regra do app). Query alvo por
  // parentId (índice userId+parentId), sem varrer todas as categorias.
  const subs = await db
    .collection('categories')
    .where('userId', '==', auth.uid)
    .where('parentId', '==', id)
    .limit(API_QUOTA_BUDGETS.referenceList + 1)
    .get();
  if (subs.size > API_QUOTA_BUDGETS.referenceList) {
    throw quotaBudgetError(
      'Excluir a categoria',
      API_QUOTA_BUDGETS.referenceList,
      'Há subcategorias demais para desvincular de uma vez.'
    );
  }
  const batch = db.batch();
  for (const sub of subs.docs) {
    batch.update(sub.ref, {
      parentId: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
  batch.delete(ref);
  await batch.commit();
  ok(res, 200, { deleted: 1, ids: [id] });
}

/** Campos projetados no resumo (tombstone entra e sai do total). */
export const SUMMARY_TX_FIELDS = [
  'type',
  'amount',
  'category',
  'accountId',
  'paymentType',
  'invoiceAccountId',
  'invoiceDueDate',
  'isPaid',
  'date',
  'dueDate',
  'deletedAt',
] as const;

/**
 * Query única do resumo mensal: `Filter.or` com as três condições do
 * mês. Antes eram três consultas separadas unidas por id no cliente:
 * lançamento com `date` E `dueDate` no mês (o caso comum) era lido
 * duas vezes — e pagamento de fatura, até três — debitando o
 * orçamento em duplicidade. Com o OR o Firestore devolve cada
 * documento uma única vez. Índices compostos já existentes cobrem
 * cada ramo: (userId,date), (userId,dueDate) e
 * (userId,category,invoiceDueDate) em firestore.indexes.json.
 * Sem orderBy: a ordem não importa para somar, e ordenar por um dos
 * campos de desigualdade excluiria documentos sem esse campo.
 */
export function summaryMonthQuery(
  db: Firestore,
  uid: string,
  start: Date,
  end: Date,
  firstDay: string,
  lastDay: string
): Query {
  const startTs = Timestamp.fromDate(start);
  const endTs = Timestamp.fromDate(end);
  return db
    .collection('transactions')
    .where('userId', '==', uid)
    .where(
      Filter.or(
        Filter.and(
          Filter.where('date', '>=', startTs),
          Filter.where('date', '<=', endTs)
        ),
        Filter.and(
          Filter.where('dueDate', '>=', startTs),
          Filter.where('dueDate', '<=', endTs)
        ),
        Filter.and(
          Filter.where('category', '==', 'Transferência'),
          Filter.where('invoiceDueDate', '>=', firstDay),
          Filter.where('invoiceDueDate', '<=', lastDay)
        )
      )
    )
    .select(...SUMMARY_TX_FIELDS);
}

/**
 * Lê o conjunto do resumo uma única vez, com `limit(orçamento + 1)`:
 * o documento extra é só o sinal de estouro (413, sem devolver
 * parcial como se fosse completo) e teto real de leituras da rota.
 * Sem paginação por cursor: cursor sobre OR com três campos de
 * desigualdade exigiria os três no snapshot (documento casado por
 * `date` pode não ter `dueDate`/`invoiceDueDate`) e o conjunto já
 * ficava inteiro em memória para somar. Consulta vazia conta 1
 * leitura, como o Firestore cobra.
 */
export async function loadSummaryMonthTransactions(
  db: Firestore,
  uid: string,
  start: Date,
  end: Date,
  firstDay: string,
  lastDay: string,
  budgetLimit: number = API_QUOTA_BUDGETS.summaryReads
): Promise<{ byId: Map<string, DocumentData>; reads: number }> {
  const page = await summaryMonthQuery(db, uid, start, end, firstDay, lastDay)
    .limit(budgetLimit + 1)
    .get();
  const reads = Math.max(1, page.size);
  if (page.size > budgetLimit) {
    throw quotaBudgetError(
      'O resumo do mês',
      budgetLimit,
      'Use GET /transactions paginando o período, ou peça um mês com menos lançamentos.',
      reads
    );
  }
  const byId = new Map<string, DocumentData>();
  for (const doc of page.docs) byId.set(doc.id, doc.data());
  return { byId, reads };
}

/**
 * Resumo mensal: totais por data do lançamento + vencimentos do mês.
 *
 * Uma consulta OR direcionada (ver summaryMonthQuery) — antes era
 * uma varredura de 4 meses de lançamentos (para alcançar fatura
 * lançada antes e vencendo no mês), com teto de 5.000 e
 * `truncated: true` silencioso no meio dos totais:
 *  1. `date` dentro do mês (totais/categoria/conta);
 *  2. `dueDate` dentro do mês (vencimentos e faturas de crédito);
 *  3. pagamentos de fatura vinculados ao mês (`category=Transferência`
 *     + `invoiceDueDate` no mês), qualquer que seja a data do
 *     pagamento — pagar em fevereiro a fatura de janeiro conta como
 *     paga no resumo de janeiro.
 * Orçamento total de leituras: passou, 413 quota-budget-exceeded em
 * vez de total parcial. `truncated` segue na resposta (sempre false)
 * por compatibilidade.
 */
async function handleSummary(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:read');

  const monthRaw = typeof req.query.month === 'string' ? req.query.month : '';
  const fallback = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .slice(0, 7);
  const range = parseMonthInput(monthRaw || fallback);
  if (!range) {
    throw new ApiError(400, 'invalid-request', '"month" deve ser YYYY-MM.');
  }

  const start = startOfDaySP(parseDateInput(range.firstDay, 'month'));
  const end = endOfDaySP(parseDateInput(range.lastDay, 'month'));
  const startMs = start.getTime();
  const endMs = end.getTime();

  const budgetLimit = API_QUOTA_BUDGETS.summaryReads;
  const { byId, reads } = await loadSummaryMonthTransactions(
    db,
    auth.uid,
    start,
    end,
    range.firstDay,
    range.lastDay,
    budgetLimit
  );

  const accounts = await loadAccounts(db, auth.uid, ['name']);
  const accountNames = new Map(accounts.map((a) => [a.id, String(a.data.name || '')]));

  const liveById = [...byId.values()].filter((data) => !isTombstonedTx(data));
  const summary = summarizeMonth(
    liveById.map((data) => {
      const date = timestampToDate(data.date);
      const dueDate = timestampToDate(data.dueDate);
      return {
        type: String(data.type || 'expense'),
        amount: Number(data.amount) || 0,
        category: String(data.category || ''),
        accountId: String(data.accountId || ''),
        paymentType: String(data.paymentType || 'debit'),
        invoiceAccountId: typeof data.invoiceAccountId === 'string' ? data.invoiceAccountId : null,
        invoiceDueDate: typeof data.invoiceDueDate === 'string' ? data.invoiceDueDate : null,
        isPaid: typeof data.isPaid === 'boolean' ? data.isPaid : null,
        dateMs: date ? date.getTime() : null,
        dueDateMs: dueDate ? dueDate.getTime() : null,
      };
    }),
    accountNames,
    startMs,
    endMs
  );

  const estimatedReads = reads + Math.max(1, accounts.length);
  logApiUsage(
    'GET /summary',
    { estimatedReads, estimatedWrites: 0 },
    { transactions: liveById.length, scanned: byId.size }
  );
  ok(res, 200, {
    month: range.month,
    truncated: false,
    usage: { estimatedReads, estimatedWrites: 0, readBudget: budgetLimit },
    ...summary,
  });
}

// ---------------------------------------------------------------------------
// Rotas: transações
// ---------------------------------------------------------------------------

/**
 * Valida a categoria contra as conhecidas (customizadas + padrões).
 * Devolve o nome canônico cadastrado. `allowNewCategory: true` no corpo
 * pula a validação para o fluxo legítimo de categoria ainda não criada.
 */
async function assertKnownCategory(
  db: Firestore,
  auth: AuthInfo,
  body: Record<string, unknown>,
  category: string,
  type: 'expense' | 'income'
): Promise<string> {
  if (body.allowNewCategory === true) return category;
  const { known } = await loadKnownCategories(db, auth.uid);
  const result = validateCategory(category, type, known);
  if (result.ok === false) {
    throw new ApiError(
      400,
      'invalid-category',
      result.reason === 'unknown'
        ? `Categoria "${category}" não existe. Crie a categoria antes ou envie "allowNewCategory": true.`
        : `Categoria "${category}" não é do tipo "${type}".`,
      { category, type, knownCategories: result.known }
    );
  }
  return result.canonical;
}

async function handleCreateTransaction(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:write');
  const body = readBody(req);
  // Reserva antes das leituras de conta/categoria/dedup: replay de
  // retry custa 1 leitura (a do registro), não a validação inteira.
  const reservation = await reserveIdempotency(db, auth, req, 'POST /transactions', body);
  if (reservation.replay) {
    sendIdempotentReplay(res, reservation.replay);
    return;
  }
  try {
    await createTransaction(db, auth, body, res, reservation);
  } catch (error) {
    await releaseIdempotency(reservation);
    throw error;
  }
}

async function createTransaction(
  db: Firestore,
  auth: AuthInfo,
  body: Record<string, unknown>,
  res: VercelResponse,
  reservation: IdempotencyReservation
): Promise<void> {

  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
    throw new ApiError(400, 'invalid-request', '"amount" deve ser um número maior que zero.');
  }

  const type = readString(body, 'type', { max: 20, fallback: 'expense' });
  if (type !== 'expense' && type !== 'income') {
    throw new ApiError(400, 'invalid-request', '"type" deve ser "expense" ou "income".');
  }

  const accountId = readString(body, 'accountId', { max: 200, required: true });
  const accountSnap = await db.collection('accounts').doc(accountId).get();
  if (!accountSnap.exists) {
    throw new ApiError(400, 'invalid-account', 'Conta não encontrada.');
  }
  const account = accountSnap.data() || {};
  if (account.userId !== auth.uid) {
    throw new ApiError(403, 'forbidden', 'Esta conta não pertence ao usuário da chave.');
  }

  let category = readString(body, 'category', { max: 60, fallback: 'Outros' });
  const description = readString(body, 'description', { max: 200, fallback: category });
  const externalId = readString(body, 'externalId', { max: 100, fallback: '' });
  // groupId opcional do cliente: liga pernas de transferência/pagamento de fatura criadas via API.
  const clientGroupId = readString(body, 'groupId', { max: 100, fallback: '' });

  const accountType = String(account.type || '');
  const isCreditAccount = accountType === 'credit' || accountType === 'hybrid';
  let paymentType = readString(body, 'paymentType', { max: 10, fallback: '' });
  if (!paymentType) paymentType = accountType === 'credit' ? 'credit' : 'debit';
  if (paymentType !== 'credit' && paymentType !== 'debit') {
    throw new ApiError(400, 'invalid-request', '"paymentType" deve ser "credit" ou "debit".');
  }
  if (paymentType === 'credit' && !isCreditAccount) {
    throw new ApiError(400, 'invalid-request', 'A conta informada não é de crédito.');
  }

  const now = new Date();
  const date = parseDateInput(body.date, 'date', now);
  let dueDate = parseDateInput(body.dueDate, 'dueDate', date);
  if (paymentType === 'credit' && !body.dueDate) {
    const closingDay = Number(account.closingDay);
    const dueDay = Number(account.dueDay);
    dueDate =
      Number.isInteger(closingDay) && Number.isInteger(dueDay) && closingDay >= 1 && dueDay >= 1
        ? calculateDueDate(date, closingDay, dueDay)
        : date;
  }

  const invoiceLink = readInvoiceLink(body);
  const paidInput = readPaidInput(body);

  const installments = body.installments === undefined ? 1 : Number(body.installments);
  if (!Number.isInteger(installments) || installments < 1 || installments > 48) {
    throw new ApiError(400, 'invalid-request', '"installments" deve ser um inteiro entre 1 e 48.');
  }

  // Deduplicação por externalId (o bot deve enviar o id da
  // notificação/pedido). Tombstone NÃO é duplicata: lançamento
  // excluído pode ser recriado com o mesmo externalId (igual à dedup
  // de fatura do cliente). Caminho comum custa 1 leitura (primeiro
  // documento vivo); só com tombstone na frente varre em blocos, até
  // o orçamento — acima dele, 413 em vez de duplicar no escuro.
  if (externalId) {
    const dedupQuery = db
      .collection('transactions')
      .where('userId', '==', auth.uid)
      .where('externalId', '==', externalId)
      .orderBy('__name__')
      .select(...TRANSACTION_READ_FIELDS);
    let duplicate: QueryDocumentSnapshot | null = null;
    let scanned = 0;
    let cursor: QueryDocumentSnapshot | null = null;
    for (;;) {
      const pageLimit = scanned === 0 ? 1 : 50;
      let pageQuery = dedupQuery.limit(pageLimit);
      if (cursor) pageQuery = pageQuery.startAfter(cursor);
      const page = await pageQuery.get();
      if (page.empty) break;
      scanned += page.size;
      duplicate = page.docs.find((doc) => !isTombstonedTx(doc.data())) ?? null;
      if (duplicate) break;
      if (page.size < pageLimit) break;
      if (scanned > API_QUOTA_BUDGETS.externalIdScan) {
        throw quotaBudgetError(
          'Conferir duplicidade por externalId',
          API_QUOTA_BUDGETS.externalIdScan,
          'Há tombstones demais com esse externalId; expurgue os antigos ou use outro externalId.',
          scanned
        );
      }
      cursor = page.docs[page.docs.length - 1];
    }
    if (duplicate) {
      const responseBody = {
        ok: true,
        duplicate: true,
        transactions: [serializeTransaction(duplicate.id, duplicate.data())],
      };
      await completeIdempotency(reservation, 200, responseBody);
      res.status(200).json(responseBody);
      return;
    }
  }

  category = await assertKnownCategory(db, auth, body, category, type);

  const groupId = installments > 1 ? randomBytes(12).toString('hex') : clientGroupId || null;
  const collection = db.collection('transactions');
  const writes: ServerTxWrite[] = [];
  const refs: Array<{ id: string; payload: DocumentData }> = [];

  for (let index = 0; index < installments; index += 1) {
    const docRef = collection.doc();
    const payload: DocumentData = {
      userId: auth.uid,
      accountId,
      amount,
      type,
      paymentType,
      category,
      description,
      date: Timestamp.fromDate(calendarToInstant(addCalendarMonths(toCalendar(date), index))),
      dueDate: Timestamp.fromDate(calendarToInstant(addCalendarMonths(toCalendar(dueDate), index))),
      createdAt: Timestamp.now(),
      source: 'api',
      apiKeyId: auth.keyId || null,
    };
    // Pago/aberta: só débito marcável (transferência/pagamento de fatura
    // já é o pagamento; crédito segue a fatura). Explícito vale para a
    // primeira parcela; as demais nascem pelo padrão da própria data.
    if (paymentType === 'debit' && category !== 'Transferência' && !invoiceLink) {
      const txCalendar = addCalendarMonths(toCalendar(date), index);
      const dueCalendar = addCalendarMonths(toCalendar(dueDate), index);
      const todayCalendar = toCalendar(now);
      const bornOpen = txCalendar > todayCalendar || dueCalendar > todayCalendar;
      const explicit = index === 0 ? paidInput.isPaid : undefined;
      const isPaid = explicit ?? !bornOpen;
      payload.isPaid = isPaid;
      payload.paidAt = isPaid
        ? Timestamp.fromDate(
            explicit && paidInput.paidAt
              ? calendarToInstant(toCalendar(paidInput.paidAt))
              : calendarToInstant(txCalendar)
          )
        : null;
    }
    if (externalId) payload.externalId = externalId;
    if (invoiceLink) {
      payload.invoiceAccountId = invoiceLink.invoiceAccountId;
      payload.invoiceDueDate = invoiceLink.invoiceDueDate;
    }
    if (groupId) payload.groupId = groupId;
    if (installments > 1) {
      payload.installment = index + 1;
      payload.totalInstallments = installments;
    }
    writes.push({
      ref: docRef,
      kind: 'set',
      data: payload,
      after: summaryTxFromData(payload),
    });
    // updatedAt estimado só para a resposta; o gravado é serverTimestamp.
    refs.push({ id: docRef.id, payload: { ...payload, updatedAt: Timestamp.now() } });
  }

  await commitServerTransactionWrites(db, auth.uid, writes);

  const responseBody = {
    ok: true,
    installments,
    totalAmount: Number((amount * installments).toFixed(2)),
    transactions: refs.map((ref) => serializeTransaction(ref.id, ref.payload)),
  };

  await completeIdempotency(reservation, 201, responseBody);

  res.status(201).json(responseBody);
}

/**
 * Listagem paginada de lançamentos.
 *
 * Filtro de igualdade empurrado para o Firestore (accountId ou type);
 * vencimento e o filtro restante são aplicados em memória sobre a
 * varredura orçada. A varredura tem
 * orçamento por página (transactionsScanPerPage) e o cursor guarda a
 * posição da VARREDURA (último documento lido), não só a do último
 * item entregue: antes, um vão de >2.000 documentos sem casamento
 * fazia a página seguinte reler o mesmo vão para sempre (cursor
 * preso no último item entregue, hasMore sem nextCursor quando a
 * página vinha vazia). Agora página vazia com hasMore/nextCursor é
 * possível e significa "continue varrendo".
 */
async function handleListTransactions(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:read');

  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;

  const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : '';
  const type = typeof req.query.type === 'string' ? req.query.type : '';
  if (type && type !== 'expense' && type !== 'income') {
    throw new ApiError(400, 'invalid-request', '"type" deve ser "expense" ou "income".');
  }

  const dueFromRaw = typeof req.query.dueFrom === 'string' ? req.query.dueFrom : '';
  const dueToRaw = typeof req.query.dueTo === 'string' ? req.query.dueTo : '';
  const dueFromMs = dueFromRaw
    ? startOfDaySP(parseDateInput(dueFromRaw, 'dueFrom')).getTime()
    : null;
  const dueToMs = dueToRaw ? endOfDaySP(parseDateInput(dueToRaw, 'dueTo')).getTime() : null;
  if (dueFromMs !== null && dueToMs !== null && dueFromMs > dueToMs) {
    throw new ApiError(400, 'invalid-request', '"dueFrom" deve ser anterior a "dueTo".');
  }
  const hasDueFilter = dueFromMs !== null || dueToMs !== null;

  let baseQuery: Query = db.collection('transactions').where('userId', '==', auth.uid);

  const fromRaw = typeof req.query.from === 'string' ? req.query.from : '';
  const toRaw = typeof req.query.to === 'string' ? req.query.to : '';
  if (fromRaw) {
    baseQuery = baseQuery.where('date', '>=', Timestamp.fromDate(startOfDaySP(parseDateInput(fromRaw, 'from'))));
  }
  if (toRaw) {
    baseQuery = baseQuery.where('date', '<=', Timestamp.fromDate(endOfDaySP(parseDateInput(toRaw, 'to'))));
  }

  // Um filtro de igualdade empurrado por vez (índices compostos em
  // firestore.indexes.json); o resto é filtro residual dentro do
  // orçamento de varredura. Faixa de vencimento fica residual de
  // propósito: faixa em dueDate com ordenação por date é combinação
  // que o Firestore recusa (range e orderBy em campos diferentes).
  let residualType = false;
  if (accountId) {
    baseQuery = baseQuery.where('accountId', '==', accountId);
    residualType = Boolean(type);
  } else if (type) {
    baseQuery = baseQuery.where('type', '==', type);
  }
  const residualDue = hasDueFilter;
  const hasResidual = residualType || residualDue;

  baseQuery = baseQuery
    .orderBy('date', 'desc')
    .orderBy('__name__', 'desc')
    .select(...TRANSACTION_READ_FIELDS);

  // Cursor do cliente: (data, id) da posição de varredura já entregue.
  let startAfterValues: [Timestamp, string] | null = null;
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : '';
  if (cursorRaw) {
    try {
      const decoded = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8'));
      const ms = Number(decoded.ms);
      const id = String(decoded.id || '');
      if (!Number.isFinite(ms) || !id) throw new Error('cursor inválido');
      startAfterValues = [Timestamp.fromMillis(ms), id];
    } catch {
      throw new ApiError(400, 'invalid-request', '"cursor" inválido.');
    }
  }

  const scanBudget = API_QUOTA_BUDGETS.transactionsScanPerPage;
  const items: Array<{ id: string; data: DocumentData }> = [];
  let cursorDoc: QueryDocumentSnapshot | null = null;
  let scanPosition: { ms: number; id: string } | null = null;
  let hasMore = false;
  let scanned = 0;
  let skippedTombstones = 0;

  while (items.length < limit && scanned < scanBudget) {
    // Sem filtro residual, limit+1 prova se há próxima página sem
    // varredura extra; com residual, blocos maiores amortizam queries.
    // Tombstone é filtro residual sempre, mas sem pagar bloco de 300
    // à toa: o bloco cresce só conforme tombstones são pulados.
    const wanted = hasResidual
      ? 300
      : Math.min(300, limit + 1 - items.length + skippedTombstones);
    const pageSize = Math.min(wanted, scanBudget - scanned);
    let chunkQuery = baseQuery;
    if (cursorDoc) chunkQuery = chunkQuery.startAfter(cursorDoc);
    else if (startAfterValues) chunkQuery = chunkQuery.startAfter(startAfterValues[0], startAfterValues[1]);

    const chunk = await chunkQuery.limit(pageSize).get();
    if (chunk.empty) break;
    scanned += chunk.size;

    let stopped: QueryDocumentSnapshot | null = null;
    for (const doc of chunk.docs) {
      const data = doc.data();
      const date = data.date;
      scanPosition = {
        ms: date instanceof Timestamp ? date.toMillis() : 0,
        id: doc.id,
      };
      if (isTombstonedTx(data)) {
        skippedTombstones += 1;
        continue;
      }
      if (residualType && data.type !== type) continue;
      if (residualDue) {
        const due = timestampToDate(data.dueDate);
        if (!due) continue;
        const dueMs = due.getTime();
        if (dueFromMs !== null && dueMs < dueFromMs) continue;
        if (dueToMs !== null && dueMs > dueToMs) continue;
      }
      if (items.length === limit) {
        // Item extra só prova hasMore; ele NÃO é entregue nem pulado:
        // o cursor volta para o último item entregue.
        hasMore = true;
        stopped = null;
        scanPosition = (() => {
          const last = items[items.length - 1];
          const lastDate = last.data.date;
          return {
            ms: lastDate instanceof Timestamp ? lastDate.toMillis() : 0,
            id: last.id,
          };
        })();
        break;
      }
      items.push({ id: doc.id, data });
      if (items.length === limit && hasResidual) {
        stopped = doc;
        break;
      }
    }

    if (hasMore) break;
    if (stopped) {
      // Parou no meio do bloco por encher a página: há resto do bloco
      // (ou bloco cheio) por entregar.
      hasMore =
        chunk.docs.indexOf(stopped) < chunk.docs.length - 1 || chunk.size === pageSize;
      break;
    }
    cursorDoc = chunk.docs[chunk.docs.length - 1];
    if (chunk.size < pageSize) break;
    if (scanned >= scanBudget) {
      // Orçamento de varredura da página acabou: continua na próxima
      // a partir da posição varrida, mesmo com página vazia/curta.
      hasMore = true;
      break;
    }
  }

  const transactions = items.map((item) => serializeTransaction(item.id, item.data));
  const nextCursor =
    hasMore && scanPosition
      ? Buffer.from(JSON.stringify(scanPosition), 'utf8').toString('base64url')
      : null;

  logApiUsage(
    'GET /transactions',
    { estimatedReads: Math.max(1, scanned), estimatedWrites: 0 },
    { items: items.length, scanned }
  );
  ok(res, 200, {
    transactions,
    nextCursor,
    hasMore,
    scanned,
    usage: {
      estimatedReads: Math.max(1, scanned),
      estimatedWrites: 0,
      readBudget: scanBudget,
    },
  });
}

async function handleGetTransaction(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:read');
  const snap = await db.collection('transactions').doc(id).get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  const data = snap.data() || {};
  // Tombstone não existe para a API (igual a investimento excluído).
  if (data.userId !== auth.uid || isTombstonedTx(data)) {
    throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  }
  ok(res, 200, { transaction: serializeTransaction(snap.id, data) });
}

// ---------------------------------------------------------------------------
// Rotas: edição de transações
// ---------------------------------------------------------------------------

function timestampToDate(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value === 'number') return new Date(value);
  return null;
}

/** Mesma normalização do app (src/services/faturaParser.ts). */
function normalizeDescription(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function optionalString(
  body: Record<string, unknown>,
  field: string,
  options: { max: number; min?: number }
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" deve ser texto.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" não pode ser vazio.`);
  }
  if (options.min !== undefined && trimmed.length < options.min) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" é muito curto.`);
  }
  if (trimmed.length > options.max) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" excede ${options.max} caracteres.`);
  }
  return trimmed;
}

/** Guarda a correção de categoria do mesmo jeito que o app (userSettings.categoryMappings). */
async function learnCategory(
  db: Firestore,
  uid: string,
  description: string,
  category: string
): Promise<void> {
  const key = normalizeDescription(description);
  if (!key) return;
  await db
    .collection('userSettings')
    .doc(uid)
    .set({ categoryMappings: { [key]: category } }, { merge: true });
}

function normalizeInstant(date: Date): Timestamp {
  return Timestamp.fromDate(calendarToInstant(toCalendar(date)));
}

async function handleUpdateTransaction(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:update');

  const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope.trim().toLowerCase() : '';
  const scope = scopeRaw || 'single';
  if (scope !== 'single' && scope !== 'future') {
    throw new ApiError(400, 'invalid-request', '"scope" deve ser "single" ou "future".');
  }

  const ref = db.collection('transactions').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  const current = snap.data() || {};
  if (current.userId !== auth.uid || isTombstonedTx(current)) {
    throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  }

  const body = readBody(req);
  const has = (field: string) => body[field] !== undefined;

  const changes: DocumentData = {};

  if (has('amount')) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
      throw new ApiError(400, 'invalid-request', '"amount" deve ser um número maior que zero.');
    }
    changes.amount = amount;
  }

  if (has('type')) {
    const type = String(body.type).trim();
    if (type !== 'expense' && type !== 'income') {
      throw new ApiError(400, 'invalid-request', '"type" deve ser "expense" ou "income".');
    }
    changes.type = type;
  }

  if (has('paymentType')) {
    const paymentType = String(body.paymentType).trim();
    if (paymentType !== 'credit' && paymentType !== 'debit') {
      throw new ApiError(400, 'invalid-request', '"paymentType" deve ser "credit" ou "debit".');
    }
    changes.paymentType = paymentType;
  }

  const category = optionalString(body, 'category', { max: 60 });
  if (category !== undefined) changes.category = category;

  const description = optionalString(body, 'description', { max: 200 });
  if (description !== undefined) changes.description = description;

  if (has('invoiceAccountId') || has('invoiceDueDate')) {
    if (body.invoiceAccountId === null && body.invoiceDueDate === null) {
      changes.invoiceAccountId = null;
      changes.invoiceDueDate = null;
    } else {
      const invoiceLink = readInvoiceLink(body);
      if (invoiceLink) {
        changes.invoiceAccountId = invoiceLink.invoiceAccountId;
        changes.invoiceDueDate = invoiceLink.invoiceDueDate;
      }
    }
  }

  const paidInput = readPaidInput(body);
  const paidChanges: DocumentData = {};
  if (paidInput.isPaid === false || (paidInput.isPaid === undefined && paidInput.paidAt === null && has('paidAt'))) {
    paidChanges.isPaid = false;
    paidChanges.paidAt = null;
  } else if (paidInput.isPaid === true || paidInput.paidAt) {
    paidChanges.isPaid = true;
    paidChanges.paidAt = Timestamp.fromDate(
      paidInput.paidAt
        ? calendarToInstant(toCalendar(paidInput.paidAt))
        : calendarToInstant(toCalendar(new Date()))
    );
  }

  if (has('isRecurring')) {
    if (typeof body.isRecurring !== 'boolean') {
      throw new ApiError(400, 'invalid-request', '"isRecurring" deve ser booleano.');
    }
    changes.isRecurring = body.isRecurring;
  }

  if (has('frequency')) {
    const frequency = String(body.frequency).trim();
    if (frequency !== 'weekly' && frequency !== 'monthly' && frequency !== 'yearly') {
      throw new ApiError(400, 'invalid-request', '"frequency" deve ser "weekly", "monthly" ou "yearly".');
    }
    changes.frequency = frequency;
  }

  // Conta: se mudou, precisa existir e pertencer ao dono da chave.
  let accountId = String(current.accountId || '');
  let account: DocumentData | null = null;
  if (has('accountId')) {
    accountId = optionalString(body, 'accountId', { max: 200, min: 1 }) as string;
    const accountSnap = await db.collection('accounts').doc(accountId).get();
    if (!accountSnap.exists) throw new ApiError(400, 'invalid-account', 'Conta não encontrada.');
    account = accountSnap.data() || {};
    if (account.userId !== auth.uid) {
      throw new ApiError(403, 'forbidden', 'Esta conta não pertence ao usuário da chave.');
    }
    changes.accountId = accountId;
  } else if (has('paymentType') || has('date') || has('dueDate')) {
    const accountSnap = await db.collection('accounts').doc(accountId).get();
    account = accountSnap.exists ? accountSnap.data() || {} : null;
  }

  const accountChanged = has('accountId') && accountId !== String(current.accountId || '');
  const effectivePaymentType = String(changes.paymentType ?? current.paymentType ?? 'debit');
  const accountType = String(account?.type || '');
  const isCreditAccount = accountType === 'credit' || accountType === 'hybrid';
  if (effectivePaymentType === 'credit' && account && !isCreditAccount) {
    throw new ApiError(400, 'invalid-request', 'A conta informada não é de crédito.');
  }

  const closingDay = Number(account?.closingDay);
  const dueDay = Number(account?.dueDay);
  const hasBillingCycle =
    Number.isInteger(closingDay) && Number.isInteger(dueDay) && closingDay >= 1 && dueDay >= 1;

  const currentDate = timestampToDate(current.date) || new Date();
  const newDate =
    has('date') && body.date !== null && body.date !== ''
      ? parseDateInput(body.date, 'date')
      : null;
  const explicitDueDate =
    has('dueDate') && body.dueDate !== null && body.dueDate !== ''
      ? parseDateInput(body.dueDate, 'dueDate')
      : null;

  if (Object.keys(changes).length === 0 && Object.keys(paidChanges).length === 0 && !newDate && !explicitDueDate) {
    throw new ApiError(400, 'invalid-request', 'Informe ao menos um campo para atualizar.');
  }

  if (category !== undefined) {
    const effectiveType = (changes.type ?? current.type ?? 'expense') as 'expense' | 'income';
    changes.category = await assertKnownCategory(db, auth, body, category, effectiveType);
  }

  // updatedAt/deletedAt são carimbados pelo caminho único de escrita.
  const audit: DocumentData = {
    updatedVia: auth.keyId ? 'api' : 'session',
  };

  let updated: Array<{ id: string; data: DocumentData }> = [];

  if (scope === 'single') {
    const payload: DocumentData = { ...changes, ...paidChanges, ...audit };
    if (newDate) payload.date = normalizeInstant(newDate);
    if (explicitDueDate) {
      payload.dueDate = normalizeInstant(explicitDueDate);
    } else if (newDate) {
      const dueDate =
        effectivePaymentType === 'credit' && hasBillingCycle
          ? calculateDueDate(newDate, closingDay, dueDay)
          : newDate;
      payload.dueDate = normalizeInstant(dueDate);
    }

    await commitServerTransactionWrites(db, auth.uid, [
      {
        ref,
        kind: 'update',
        data: payload,
        before: summaryTxFromData(current),
        after: summaryTxFromData({ ...current, ...payload }),
      },
    ]);
    updated = [
      { id, data: { ...current, ...payload, updatedAt: Timestamp.now() } },
    ];
  } else {
    const groupId = String(current.groupId || '');
    if (!groupId) {
      throw new ApiError(
        400,
        'invalid-request',
        'Este lançamento não faz parte de um grupo de parcelas; use "scope=single".'
      );
    }

    const groupSnap = await db
      .collection('transactions')
      .where('userId', '==', auth.uid)
      .where('groupId', '==', groupId)
      .limit(API_QUOTA_BUDGETS.transactionGroupWrites + 1)
      .get();
    if (groupSnap.size > API_QUOTA_BUDGETS.transactionGroupWrites) {
      throw quotaBudgetError(
        'Editar o grupo inteiro',
        API_QUOTA_BUDGETS.transactionGroupWrites,
        'Edite em scope=single ou divida o grupo antes.',
        groupSnap.size
      );
    }

    const currentDayStart = startOfDaySP(currentDate).getTime();
    const targets = groupSnap.docs.filter((doc) => {
      if (isTombstonedTx(doc.data())) return false;
      const txDate = timestampToDate(doc.data().date);
      return txDate !== null && startOfDaySP(txDate).getTime() >= currentDayStart;
    });
    if (!targets.some((doc) => doc.id === id)) targets.push(snap as QueryDocumentSnapshot);

    const offset = newDate
      ? startOfDaySP(newDate).getTime() - startOfDaySP(currentDate).getTime()
      : 0;
    const dateChanged = offset !== 0;

    const writes: ServerTxWrite[] = [];

    for (const doc of targets) {
      const tx = doc.data() || {};
      const isCurrent = doc.id === id;
      const originalDate = timestampToDate(tx.date) || currentDate;
      const payload: DocumentData = { ...changes, ...(isCurrent ? paidChanges : {}), ...audit };

      let txNewDate = originalDate;
      if (isCurrent) {
        if (newDate) {
          txNewDate = calendarToInstant(toCalendar(newDate));
          payload.date = Timestamp.fromDate(txNewDate);
        }
      } else if (dateChanged) {
        txNewDate = new Date(originalDate.getTime() + offset);
        payload.date = Timestamp.fromDate(txNewDate);
      }

      if (isCurrent) {
        if (explicitDueDate) {
          payload.dueDate = normalizeInstant(explicitDueDate);
        } else if (newDate) {
          payload.dueDate = normalizeInstant(
            effectivePaymentType === 'credit' && hasBillingCycle
              ? calculateDueDate(newDate, closingDay, dueDay)
              : newDate
          );
        }
      } else if (effectivePaymentType === 'credit') {
        if (dateChanged || accountChanged) {
          if (hasBillingCycle) {
            payload.dueDate = normalizeInstant(calculateDueDate(txNewDate, closingDay, dueDay));
          } else if (dateChanged) {
            const originalDueDate = timestampToDate(tx.dueDate);
            if (originalDueDate) {
              payload.dueDate = Timestamp.fromDate(
                new Date(originalDueDate.getTime() + offset)
              );
            }
          }
        }
      } else if (dateChanged) {
        payload.dueDate = normalizeInstant(txNewDate);
      }

      writes.push({
        ref: doc.ref,
        kind: 'update',
        data: payload,
        before: summaryTxFromData(tx),
        after: summaryTxFromData({ ...tx, ...payload }),
      });
    }

    await commitServerTransactionWrites(db, auth.uid, writes);

    updated = writes.map((write) => {
      const original = targets.find((doc) => doc.id === write.ref.id)?.data() || {};
      return {
        id: write.ref.id,
        data: { ...original, ...(write.data ?? {}), updatedAt: Timestamp.now() },
      };
    });
  }

  if (category !== undefined && changes.category !== String(current.category || '')) {
    const source = description ?? String(current.description || '');
    await learnCategory(db, auth.uid, source, changes.category).catch(() => undefined);
  }

  ok(res, 200, {
    scope,
    updated: updated.length,
    transactions: updated.map((item) => serializeTransaction(item.id, item.data)),
  });
}

// ---------------------------------------------------------------------------
// Rotas: exclusão de transações
// ---------------------------------------------------------------------------

async function handleDeleteTransaction(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'transactions:delete');

  const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope.trim().toLowerCase() : '';
  const scope = scopeRaw || 'single';
  if (scope !== 'single' && scope !== 'future') {
    throw new ApiError(400, 'invalid-request', '"scope" deve ser "single" ou "future".');
  }

  const ref = db.collection('transactions').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  const current = snap.data() || {};
  if (current.userId !== auth.uid || isTombstonedTx(current)) {
    throw new ApiError(404, 'not-found', 'Lançamento não encontrado.');
  }

  if (scope === 'single') {
    // Tombstone (deletedAt + updatedAt) + delta do resumo, nunca
    // delete físico: o app sincroniza a exclusão pelo watermark.
    await commitServerTransactionWrites(db, auth.uid, [
      {
        ref,
        kind: 'tombstone',
        data: { updatedVia: auth.keyId ? 'api' : 'session' },
        before: summaryTxFromData(current),
        after: null,
      },
    ]);
    ok(res, 200, { deleted: 1, ids: [id] });
    return;
  }

  const groupId = String(current.groupId || '');
  if (!groupId) {
    throw new ApiError(
      400,
      'invalid-request',
      'Este lançamento não faz parte de um grupo de parcelas; use "scope=single".'
    );
  }

  // Mesma regra do app: exclui o lançamento e as parcelas seguintes do mesmo
  // grupo e tipo com data >= a atual.
  const groupSnap = await db
    .collection('transactions')
    .where('userId', '==', auth.uid)
    .where('groupId', '==', groupId)
    .limit(API_QUOTA_BUDGETS.transactionGroupWrites + 1)
    .get();
  if (groupSnap.size > API_QUOTA_BUDGETS.transactionGroupWrites) {
    throw quotaBudgetError(
      'Excluir o grupo inteiro',
      API_QUOTA_BUDGETS.transactionGroupWrites,
      'Exclua em scope=single ou divida o grupo antes.',
      groupSnap.size
    );
  }

  const currentDate = timestampToDate(current.date) || new Date();
  const currentDayStart = startOfDaySP(currentDate).getTime();
  const type = String(current.type || '');

  const targets = groupSnap.docs.filter((doc) => {
    const data = doc.data() || {};
    if (isTombstonedTx(data)) return false;
    if (String(data.type || '') !== type) return false;
    const txDate = timestampToDate(data.date);
    return txDate !== null && startOfDaySP(txDate).getTime() >= currentDayStart;
  });
  if (!targets.some((doc) => doc.id === id)) targets.push(snap as QueryDocumentSnapshot);

  const ids = targets.map((doc) => doc.id);
  await commitServerTransactionWrites(
    db,
    auth.uid,
    targets.map((doc) => ({
      ref: doc.ref,
      kind: 'tombstone' as const,
      data: { updatedVia: auth.keyId ? 'api' : 'session' },
      before: summaryTxFromData(doc.data()),
      after: null,
    }))
  );

  ok(res, 200, { deleted: ids.length, ids });
}

// ---------------------------------------------------------------------------
// Rotas: investimentos
// ---------------------------------------------------------------------------

type InvestmentRecord = Investment & { externalId?: string | null };
type OperationRecord = InvestmentOperation & { externalId?: string | null };

interface OperationDraft {
  type: InvestmentOperationType;
  date: Date;
  dateProvided: boolean;
  quantity: number;
  unitPrice: number;
  amount: number;
  quotaDate: string | null;
  contractedRate?: number | null;
  adjustMode?: InvestmentAdjustMode | null;
  correctionValue?: number | null;
  correctionQuantity?: number | null;
  incomeKind?: IncomeKind | null;
  corporateKind?: CorporateKind | null;
  derivativeCode?: string | null;
  derivativeSide?: DerivativeSide | null;
  optionType?: OptionType | null;
  derivativeExpiry?: string | null;
  derivativeUnderlying?: string | null;
  derivativeExerciseCode?: string | null;
  /** Corretora da operação (id de Ajustes); null = sem corretora. */
  brokerId?: string | null;
  /** Quando type === 'adjust', o valor manual do investimento é desativado */
  clearManualValue?: boolean;
}

interface IdempotencyReservation {
  ref: DocumentReference | null;
  /** updateTime da reserva: complete/release só mexem na própria reserva. */
  updateTime?: Timestamp;
  replay?: { status: number; body: Record<string, unknown> };
}

const MAX_OPERATION_VALUE = 1_000_000_000_000;

function hasOwnField(body: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, field);
}

function readFiniteNumber(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new ApiError(400, 'invalid-request', `O campo "${field}" deve ser um número válido.`);
}

function readPositiveNumber(value: unknown, field: string, max = MAX_OPERATION_VALUE): number {
  const parsed = readFiniteNumber(value, field);
  if (parsed <= 0) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" deve ser maior que zero.`);
  }
  if (parsed > max) {
    throw new ApiError(400, 'invalid-request', `O campo "${field}" excede o limite permitido.`);
  }
  return parsed;
}

function parseInvestmentTypeField(raw: unknown): InvestmentType {
  if (typeof raw !== 'string' || !(INVESTMENT_TYPES as readonly string[]).includes(raw)) {
    throw new ApiError(
      400,
      'invalid-request',
      `"type" deve ser um de: ${INVESTMENT_TYPES.join(', ')}.`
    );
  }
  return raw as InvestmentType;
}

function parseOperationTypeField(raw: unknown): InvestmentOperationType {
  if (
    raw === 'buy' ||
    raw === 'sell' ||
    raw === 'adjust' ||
    raw === 'income' ||
    raw === 'corporate' ||
    raw === 'derivative'
  ) {
    return raw;
  }
  throw new ApiError(
    400,
    'invalid-request',
    '"type" deve ser "buy", "sell", "adjust", "income" (provento), "corporate" (evento corporativo) ou "derivative" (opção).'
  );
}

/**
 * Campos da operação de derivativo (opção): código da série e lado são
 * obrigatórios; call/put e ativo-base derivam do código; o vencimento é
 * calculado pelo calendário B3 a partir da data, salvo se informado.
 */
/** Prefixo do card que a série precisa respeitar (ticker ou card só de opções). */
function assetUnderlyingPrefix(asset: InvestmentRecord): string {
  const ticker = normalizeTicker(asset.ticker || '');
  if (ticker) return ticker.slice(0, 4);
  // Card próprio só de opções: nome = prefixo (ex.: CXSE, B3SA).
  return String(asset.name || '').trim().toUpperCase().slice(0, 4);
}

function assertUnderlyingMatchesAsset(
  asset: InvestmentRecord,
  underlying: string,
  field: string
): void {
  const prefix = assetUnderlyingPrefix(asset);
  if (prefix && underlying !== prefix) {
    throw new ApiError(
      400,
      'invalid-request',
      `"${field}" é série de ${underlying}, mas este card é ${prefix}: lance no card do ativo-base.`
    );
  }
}

function parseDerivativeFields(
  asset: InvestmentRecord,
  body: Record<string, unknown>,
  editing: OperationRecord | null,
  date: Date
): {
  derivativeCode: string;
  derivativeSide: DerivativeSide;
  optionType: OptionType;
  derivativeExpiry: string;
  derivativeUnderlying: string;
} {
  if (
    hasOwnField(body, 'derivativeKind') &&
    body.derivativeKind !== undefined &&
    body.derivativeKind !== null &&
    body.derivativeKind !== 'option'
  ) {
    throw new ApiError(
      400,
      'invalid-request',
      '"derivativeKind" só aceita "option" (futuros não são suportados).'
    );
  }
  const codeRaw =
    hasOwnField(body, 'derivativeCode') && body.derivativeCode !== undefined
      ? body.derivativeCode
      : editing?.derivativeCode;
  const parsed = parseOptionCode(codeRaw);
  if (!parsed) {
    throw new ApiError(
      400,
      'invalid-request',
      '"derivativeCode" deve ser o código da série da opção (ex.: "BBASK219", "PETRJ337W2").'
    );
  }
  assertUnderlyingMatchesAsset(asset, parsed.underlying, 'derivativeCode');
  const sideRaw =
    hasOwnField(body, 'derivativeSide') && body.derivativeSide !== undefined
      ? body.derivativeSide
      : editing?.derivativeSide;
  if (sideRaw !== 'buy' && sideRaw !== 'sell') {
    throw new ApiError(
      400,
      'invalid-request',
      '"derivativeSide" deve ser "buy" (compra da opção) ou "sell" (lançamento/venda).'
    );
  }
  if (
    hasOwnField(body, 'optionType') &&
    body.optionType !== undefined &&
    body.optionType !== null &&
    body.optionType !== parsed.optionType
  ) {
    throw new ApiError(
      400,
      'invalid-request',
      `"optionType" não bate com a letra do código ${parsed.code} (${parsed.optionType}).`
    );
  }
  if (
    hasOwnField(body, 'derivativeUnderlying') &&
    body.derivativeUnderlying !== undefined &&
    body.derivativeUnderlying !== null &&
    String(body.derivativeUnderlying).trim().toUpperCase() !== parsed.underlying
  ) {
    throw new ApiError(
      400,
      'invalid-request',
      `"derivativeUnderlying" não bate com o prefixo do código ${parsed.code} (${parsed.underlying}).`
    );
  }
  const expiryRaw =
    hasOwnField(body, 'derivativeExpiry') && body.derivativeExpiry !== undefined
      ? body.derivativeExpiry
      : editing?.derivativeCode?.toUpperCase() === parsed.code
        ? editing?.derivativeExpiry
        : null;
  let derivativeExpiry: string | null = null;
  if (expiryRaw !== null && expiryRaw !== undefined && expiryRaw !== '') {
    if (!isIsoDay(expiryRaw)) {
      throw new ApiError(
        400,
        'invalid-request',
        '"derivativeExpiry" deve ser uma data YYYY-MM-DD válida.'
      );
    }
    // Limites razoáveis: mês da letra do código (tolerância de 1 mês
    // para antecipação por feriado em semanal W1) e janela em torno da
    // negociação — vencimento séculos fora é erro de digitação.
    const expiryMonth = Number(expiryRaw.slice(5, 7));
    const monthDiff = Math.min(
      Math.abs(expiryMonth - parsed.month),
      12 - Math.abs(expiryMonth - parsed.month)
    );
    const tradeIso = toIsoDateSP(date);
    const expiryYear = Number(expiryRaw.slice(0, 4));
    const tradeYear = Number(tradeIso.slice(0, 4));
    if (monthDiff > 1 || expiryYear < tradeYear - 1 || expiryYear > tradeYear + 5) {
      throw new ApiError(
        400,
        'invalid-request',
        `"derivativeExpiry" (${expiryRaw}) não é um vencimento razoável para ${parsed.code} negociada em ${tradeIso}: confira o mês da letra e o ano.`
      );
    }
    derivativeExpiry = expiryRaw;
  } else {
    derivativeExpiry = inferOptionExpiry(parsed.code, toIsoDateSP(date));
  }
  if (!derivativeExpiry) {
    throw new ApiError(
      400,
      'invalid-request',
      `Não consegui calcular o vencimento de ${parsed.code}; informe "derivativeExpiry".`
    );
  }
  return {
    derivativeCode: parsed.code,
    derivativeSide: sideRaw,
    optionType: parsed.optionType,
    derivativeExpiry,
    derivativeUnderlying: parsed.underlying,
  };
}

/** Flag manual de exercício na liquidação da ação (compra/venda). */
function parseDerivativeExerciseCodeField(
  asset: InvestmentRecord,
  body: Record<string, unknown>,
  editing: OperationRecord | null
): string | null {
  if (!hasOwnField(body, 'derivativeExerciseCode') || body.derivativeExerciseCode === undefined) {
    return editing?.derivativeExerciseCode ?? null;
  }
  if (body.derivativeExerciseCode === null || body.derivativeExerciseCode === '') return null;
  const parsed = parseOptionCode(body.derivativeExerciseCode);
  if (!parsed) {
    throw new ApiError(
      400,
      'invalid-request',
      '"derivativeExerciseCode" deve ser o código da série exercida (ex.: "BBASK219") ou null.'
    );
  }
  assertUnderlyingMatchesAsset(asset, parsed.underlying, 'derivativeExerciseCode');
  return parsed.code;
}

function parseIncomeKindField(
  body: Record<string, unknown>,
  editing: OperationRecord | null
): IncomeKind {
  if (!hasOwnField(body, 'incomeKind') || body.incomeKind === undefined) {
    return editing?.incomeKind ?? 'other';
  }
  if (body.incomeKind === null) return 'other';
  if (
    typeof body.incomeKind === 'string' &&
    (INCOME_KINDS as readonly string[]).includes(body.incomeKind)
  ) {
    return body.incomeKind as IncomeKind;
  }
  throw new ApiError(
    400,
    'invalid-request',
    `"incomeKind" deve ser um de: ${INCOME_KINDS.join(', ')}.`
  );
}

function parseCorporateKindField(body: Record<string, unknown>, editing: OperationRecord | null): CorporateKind {
  if (!hasOwnField(body, 'corporateKind') || body.corporateKind === undefined) {
    if (editing?.corporateKind) return editing.corporateKind;
    throw new ApiError(400, 'invalid-request', '"corporateKind" é obrigatório em evento corporativo: "bonus", "split" ou "reverse_split".');
  }
  if (typeof body.corporateKind === 'string' && (CORPORATE_KINDS as readonly string[]).includes(body.corporateKind)) {
    return body.corporateKind as CorporateKind;
  }
  throw new ApiError(400, 'invalid-request', `"corporateKind" deve ser um de: ${CORPORATE_KINDS.join(', ')}.`);
}

function parseSourceField(
  body: Record<string, unknown>,
  fallback: OperationSource
): OperationSource {
  if (!hasOwnField(body, 'source') || body.source === undefined || body.source === null) {
    return fallback;
  }
  if (typeof body.source === 'string' && (OPERATION_SOURCES as readonly string[]).includes(body.source)) {
    return body.source as OperationSource;
  }
  throw new ApiError(400, 'invalid-request', '"source" deve ser "b3" ou "manual".');
}

/**
 * Corretora da operação: id configurado em Ajustes
 * (`userSettings.brokerFees`), só compra/venda/opção. Ausente preserva
 * a gravada editando; null limpa (taxa estimada zero no DARF, com aviso).
 */
function parseBrokerIdField(
  body: Record<string, unknown>,
  editing: OperationRecord | null,
  type: InvestmentOperationType
): string | null {
  const relevant = type === 'buy' || type === 'sell' || type === 'derivative';
  if (!hasOwnField(body, 'brokerId') || body.brokerId === undefined) {
    return relevant ? editing?.brokerId ?? null : null;
  }
  if (body.brokerId === null || body.brokerId === '') return null;
  if (!relevant) {
    throw new ApiError(
      400,
      'invalid-request',
      '"brokerId" só vale para compra, venda ou opção ("buy"/"sell"/"derivative").'
    );
  }
  if (!isValidBrokerId(body.brokerId)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"brokerId" deve ser o id de uma corretora configurada em Ajustes (ou null).'
    );
  }
  return body.brokerId;
}

/** Corretoras configuradas em Ajustes (1 leitura de userSettings). */
async function loadConfiguredBrokers(db: Firestore, uid: string) {
  const snap = await db.collection('userSettings').doc(uid).get();
  return normalizeBrokerFees(snap.exists ? snap.data()?.brokerFees : undefined);
}

/** GET /brokers: corretoras/taxas configuradas (Ajustes). */
async function handleListBrokers(db: Firestore, auth: AuthInfo, res: VercelResponse): Promise<void> {
  requireScope(auth, 'investments:read');
  ok(res, 200, { brokers: await loadConfiguredBrokers(db, auth.uid) });
}

/**
 * PUT /brokers: substitui a lista inteira de corretoras/taxas
 * (`{ brokers: [...] }`, mesmo formato de Ajustes). Item inválido ou
 * duplicado é 400 sem gravar — nada é descartado em silêncio.
 */
async function handleReplaceBrokers(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  const body = readBody(req);
  const raw = body.brokers ?? body.brokerFees;
  if (!Array.isArray(raw) || !raw.every((item) => isValidBrokerFeeConfig(item))) {
    throw new ApiError(
      400,
      'invalid-request',
      '"brokers" deve ser uma lista de { id, name, equityFee, optionFee, exerciseFee, exerciseFeeMode ("fixed"|"bovespa_classic"), dayTradeFee }.'
    );
  }
  const brokers = normalizeBrokerFees(raw as BrokerFeeConfig[]);
  const invalid = validateBrokerFees(brokers);
  if (invalid || brokers.length !== raw.length) {
    throw new ApiError(400, 'invalid-request', invalid || 'Corretora duplicada na lista.');
  }
  await db.collection('userSettings').doc(auth.uid).set({ brokerFees: brokers }, { merge: true });
  ok(res, 200, { brokers });
}

/**
 * POST /brokers/resolve: instituição do extrato B3 -> brokerId,
 * criando a base que faltar (mesma regra da importação no app:
 * conhecida com a base combinada, desconhecida zerada/tabela
 * clássica, existente reutilizada sem sobrescrever taxas).
 * Corpo: `{ institutions: ["BANCO BTG PACTUAL S/A", ...] }`.
 */
async function handleResolveBrokers(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  const body = readBody(req);
  if (
    !Array.isArray(body.institutions) ||
    body.institutions.length > 50 ||
    !body.institutions.every((item) => typeof item === 'string' && item.length <= 120)
  ) {
    throw new ApiError(
      400,
      'invalid-request',
      '"institutions" deve ser uma lista de até 50 nomes de instituição do extrato.'
    );
  }
  const resolved = resolveBrokersForInstitutions(
    await loadConfiguredBrokers(db, auth.uid),
    body.institutions as string[]
  );
  if (resolved.created.length > 0) {
    await db
      .collection('userSettings')
      .doc(auth.uid)
      .set({ brokerFees: resolved.brokers }, { merge: true });
  }
  ok(res, 200, {
    brokers: resolved.brokers,
    created: resolved.created,
    brokerIdByInstitution: resolved.brokerIdByInstitution,
  });
}

/** GET /tax/opening-loss: saldo inicial de prejuízo do DARF. */
async function handleGetTaxOpeningLoss(db: Firestore, auth: AuthInfo, res: VercelResponse): Promise<void> {
  requireScope(auth, 'investments:read');
  const snap = await db.collection('userSettings').doc(auth.uid).get();
  ok(res, 200, {
    openingLoss: normalizeTaxOpeningLoss(snap.exists ? snap.data()?.taxOpeningLoss : undefined),
  });
}

/**
 * PUT /tax/opening-loss: grava/limpa o saldo inicial de prejuízo por
 * caixa (`{ openingLoss: { referenceMonth, common, day, fii } }` ou
 * `{ openingLoss: null }`). A partir do mês seguinte ao de referência
 * ele substitui o saldo reconstruído pelo extrato no IR/DARF do app.
 */
async function handleReplaceTaxOpeningLoss(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  const body = readBody(req);
  const raw = body.openingLoss ?? body.taxOpeningLoss;
  if (raw !== null && !isValidTaxOpeningLoss(raw)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"openingLoss" deve ser null ou { referenceMonth: "YYYY-MM", common, day, fii } com saldos maiores ou iguais a zero.'
    );
  }
  const openingLoss = normalizeTaxOpeningLoss(raw);
  await db.collection('userSettings').doc(auth.uid).set({ taxOpeningLoss: openingLoss }, { merge: true });
  ok(res, 200, { openingLoss });
}

function assertBrokerIdsConfigured(
  brokers: ReturnType<typeof normalizeBrokerFees>,
  brokerIds: Iterable<string>
): void {
  for (const brokerId of brokerIds) {
    if (!brokers.some((broker) => broker.id === brokerId)) {
      throw new ApiError(
        400,
        'invalid-request',
        brokers.length > 0
          ? `"brokerId" "${brokerId}" não é uma corretora configurada. Configuradas: ${brokers.map((broker) => `${broker.id} (${broker.name})`).join(', ')}.`
          : `"brokerId" "${brokerId}" não é uma corretora configurada. Cadastre as corretoras/taxas em Ajustes do app ou envie null.`
      );
    }
  }
}

/** brokerId explícito precisa existir na configuração do usuário. */
async function assertBrokerConfigured(
  db: Firestore,
  uid: string,
  body: Record<string, unknown>,
  brokerId: string | null | undefined
): Promise<void> {
  if (!brokerId || !hasOwnField(body, 'brokerId') || body.brokerId !== brokerId) return;
  const brokers = await loadConfiguredBrokers(db, uid);
  assertBrokerIdsConfigured(brokers, [brokerId]);
}

function parseAdjustModeField(raw: unknown): InvestmentAdjustMode {
  if (raw === undefined || raw === null) return 'reconcile';
  if (raw === 'reconcile' || raw === 'initial') return raw;
  throw new ApiError(400, 'invalid-request', '"adjustMode" deve ser "reconcile" ou "initial".');
}

function parseTickerField(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    if (required) {
      throw new ApiError(
        400,
        'invalid-request',
        'O campo "ticker" é obrigatório para ações, FIIs e ETFs.'
      );
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid-request', 'O campo "ticker" deve ser texto.');
  }
  const ticker = normalizeTicker(raw);
  if (!/^[A-Z0-9]{2,12}$/.test(ticker)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"ticker" inválido. Use apenas letras e números (ex.: PETR4, HGLG11, BOVA11).'
    );
  }
  return ticker;
}

function parseFundCnpjField(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    if (required) {
      throw new ApiError(
        400,
        'invalid-request',
        'O campo "fundCnpj" é obrigatório para fundos (CNPJ da classe, 14 dígitos).'
      );
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid-request', 'O campo "fundCnpj" deve ser texto.');
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length !== 14 || !isValidCnpj(digits)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"fundCnpj" deve ser um CNPJ de classe de fundo válido (14 dígitos).'
    );
  }
  return digits;
}

function parseFundSubclassField(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid-request', 'O campo "fundSubclass" deve ser texto.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 64) {
    throw new ApiError(400, 'invalid-request', 'O campo "fundSubclass" excede 64 caracteres.');
  }
  return trimmed;
}

function parseFixedIncomeField(raw: unknown): FixedIncomeConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"fixedIncome" deve ser um objeto com a configuração de rentabilidade.'
    );
  }
  const source = raw as Record<string, unknown>;
  const candidate: Record<string, unknown> = {};
  for (const key of ['rateType', 'indexer', 'postMode', 'rate', 'indexPercent', 'base']) {
    if (hasOwnField(source, key) && source[key] !== undefined) candidate[key] = source[key];
  }
  for (const key of ['rate', 'indexPercent', 'base']) {
    if (typeof candidate[key] === 'string') candidate[key] = Number(candidate[key]);
  }
  if (!isValidFixedIncomeConfig(candidate)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"fixedIncome" inválido. Exemplos: { "rateType": "pre", "rate": 12.5, "base": 252 } ou ' +
        '{ "rateType": "post", "indexer": "cdi", "postMode": "percent", "indexPercent": 110 } ou ' +
        '{ "rateType": "post", "indexer": "cdi", "postMode": "spread", "rate": 1.5 } ou ' +
        '{ "rateType": "post", "indexer": "ipca", "rate": 6, "base": 252 }.',
      { field: 'fixedIncome' }
    );
  }
  return normalizeFixedIncomeConfig(candidate);
}

function readManualValueField(body: Record<string, unknown>): {
  provided: boolean;
  value: number | null;
} {
  if (!hasOwnField(body, 'manualValue')) return { provided: false, value: null };
  const raw = body.manualValue;
  if (raw === null) return { provided: true, value: null };
  const parsed = readFiniteNumber(raw, 'manualValue');
  if (parsed < 0 || parsed > MAX_OPERATION_VALUE) {
    throw new ApiError(
      400,
      'invalid-request',
      '"manualValue" deve ser um número maior ou igual a zero.'
    );
  }
  return { provided: true, value: round2(parsed) };
}

function readNotesField(body: Record<string, unknown>): {
  provided: boolean;
  value: string | null;
} {
  if (!hasOwnField(body, 'notes')) return { provided: false, value: null };
  const raw = body.notes;
  if (raw === null) return { provided: true, value: null };
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid-request', 'O campo "notes" deve ser texto.');
  }
  const trimmed = raw.trim();
  if (trimmed.length > 500) {
    throw new ApiError(400, 'invalid-request', 'O campo "notes" excede 500 caracteres.');
  }
  return { provided: true, value: trimmed || null };
}

function hydrateInvestment(id: string, data: DocumentData): InvestmentRecord {
  const rawType = data.type;
  const type: InvestmentType = (INVESTMENT_TYPES as readonly string[]).includes(rawType)
    ? (rawType as InvestmentType)
    : 'stock';
  return {
    id,
    userId: String(data.userId || ''),
    name: String(data.name || ''),
    nickname: typeof data.nickname === 'string' && data.nickname.trim() ? data.nickname : null,
    type,
    ticker: typeof data.ticker === 'string' ? data.ticker : null,
    manualValue: typeof data.manualValue === 'number' ? data.manualValue : null,
    manualValueAt: data.manualValueAt ?? null,
    fundCnpj: typeof data.fundCnpj === 'string' ? data.fundCnpj : null,
    fundSubclass: typeof data.fundSubclass === 'string' ? data.fundSubclass : null,
    fixedIncome: data.fixedIncome ?? null,
    tesouro: isValidTesouroBondRef(data.tesouro) ? data.tesouro : null,
    notes: typeof data.notes === 'string' ? data.notes : null,
    externalId: typeof data.externalId === 'string' ? data.externalId : null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
  };
}

function hydrateOperation(id: string, data: DocumentData): OperationRecord {
  const rawType = data.type;
  const type =
    rawType === 'sell'
      ? 'sell'
      : rawType === 'adjust'
        ? 'adjust'
        : rawType === 'income'
          ? 'income'
          : rawType === 'corporate'
            ? 'corporate'
            : rawType === 'derivative'
              ? 'derivative'
              : 'buy';
  return {
    id,
    userId: String(data.userId || ''),
    investmentId: String(data.investmentId || ''),
    type,
    date: data.date ?? null,
    quantity: Number(data.quantity) || 0,
    unitPrice: Number(data.unitPrice) || 0,
    amount: Number(data.amount) || 0,
    quotaDate: typeof data.quotaDate === 'string' ? data.quotaDate : null,
    contractedRate:
      typeof data.contractedRate === 'number' && Number.isFinite(data.contractedRate)
        ? data.contractedRate
        : null,
    adjustMode: data.adjustMode === 'initial' ? 'initial' : data.adjustMode === 'reconcile' ? 'reconcile' : null,
    correctionValue: Number.isFinite(data.correctionValue) ? Number(data.correctionValue) : null,
    correctionQuantity: Number.isFinite(data.correctionQuantity) ? Number(data.correctionQuantity) : null,
    incomeKind:
      typeof data.incomeKind === 'string' &&
      (INCOME_KINDS as readonly string[]).includes(data.incomeKind)
        ? (data.incomeKind as IncomeKind)
        : null,
    corporateKind:
      typeof data.corporateKind === 'string' &&
      (CORPORATE_KINDS as readonly string[]).includes(data.corporateKind)
        ? (data.corporateKind as CorporateKind)
        : null,
    derivativeKind: data.derivativeKind === 'option' ? 'option' : null,
    derivativeCode:
      typeof data.derivativeCode === 'string' && parseOptionCode(data.derivativeCode)
        ? String(data.derivativeCode).toUpperCase()
        : null,
    derivativeSide:
      data.derivativeSide === 'buy' || data.derivativeSide === 'sell'
        ? data.derivativeSide
        : null,
    optionType:
      data.optionType === 'call' || data.optionType === 'put' ? data.optionType : null,
    derivativeExpiry: isIsoDay(data.derivativeExpiry) ? data.derivativeExpiry : null,
    derivativeUnderlying:
      typeof data.derivativeUnderlying === 'string' ? data.derivativeUnderlying : null,
    derivativeExerciseCode:
      typeof data.derivativeExerciseCode === 'string' &&
      parseOptionCode(data.derivativeExerciseCode)
        ? String(data.derivativeExerciseCode).toUpperCase()
        : null,
    brokerId:
      isValidBrokerId(data.brokerId) &&
      (type === 'buy' || type === 'sell' || type === 'derivative')
        ? data.brokerId
        : null,
    source:
      typeof data.source === 'string' && (OPERATION_SOURCES as readonly string[]).includes(data.source)
        ? (data.source as OperationSource)
        : null,
    externalId: typeof data.externalId === 'string' ? data.externalId : null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
  };
}

function serializeOperation(op: OperationRecord) {
  return {
    id: op.id,
    investmentId: op.investmentId,
    type: op.type,
    date: tsToIso(op.date),
    dateOnly: toIsoDateSP(op.date) || null,
    quantity: op.quantity,
    unitPrice: op.unitPrice,
    amount: round2(op.amount),
    quotaDate: op.quotaDate ?? null,
    contractedRate: op.contractedRate ?? null,
    adjustMode: op.adjustMode ?? null,
    correctionValue: op.correctionValue ?? null,
    correctionQuantity: op.correctionQuantity ?? null,
    incomeKind: op.incomeKind ?? null,
    corporateKind: op.corporateKind ?? null,
    derivativeKind: op.derivativeKind ?? null,
    derivativeCode: op.derivativeCode ?? null,
    derivativeSide: op.derivativeSide ?? null,
    optionType: op.optionType ?? null,
    derivativeExpiry: op.derivativeExpiry ?? null,
    derivativeUnderlying: op.derivativeUnderlying ?? null,
    derivativeExerciseCode: op.derivativeExerciseCode ?? null,
    brokerId: op.brokerId ?? null,
    // Origem resolvida: operação antiga sem o campo é inferida
    // (reconstrução/importação B3 = 'b3', resto = 'manual').
    source: operationSource(op),
    externalId: op.externalId ?? null,
    createdAt: tsToIso(op.createdAt),
    updatedAt: tsToIso(op.updatedAt),
  };
}

function serializeInvestment(
  asset: InvestmentRecord,
  operations: OperationRecord[],
  metrics: AssetMetrics,
  market: AssetMarketDetails | undefined,
  includeOperations = true
) {
  const sortedOps = sortOperations(operations) as OperationRecord[];
  const fixedIncome = isValidFixedIncomeConfig(asset.fixedIncome)
    ? normalizeFixedIncomeConfig(asset.fixedIncome)
    : null;
  const payload: Record<string, unknown> = {
    id: asset.id,
    name: asset.name,
    nickname: asset.nickname ?? null,
    type: asset.type,
    typeLabel: INVESTMENT_TYPE_LABELS[asset.type] || asset.type,
    ticker: asset.ticker || null,
    fundCnpj: asset.fundCnpj || null,
    fundSubclass: asset.fundSubclass || null,
    fixedIncome,
    fixedIncomeDescription: fixedIncomeDescription(fixedIncome) || null,
    tesouro: isValidTesouroBondRef(asset.tesouro) ? asset.tesouro : null,
    notes: asset.notes ?? null,
    manualValue: typeof asset.manualValue === 'number' ? asset.manualValue : null,
    manualValueAt: tsToIso(asset.manualValueAt),
    externalId: asset.externalId ?? null,
    createdAt: tsToIso(asset.createdAt),
    updatedAt: tsToIso(asset.updatedAt),
    position: {
      quantity: metrics.quantity,
      averagePrice: metrics.averagePrice,
      invested: round2(metrics.invested),
      realizedGain: round2(metrics.realizedGain),
      incomeYear: round2(metrics.incomeYear),
      incomeTotal: round2(metrics.incomeTotal),
      yieldOnCostPct:
        metrics.yieldOnCostPct !== null ? round2(metrics.yieldOnCostPct) : null,
      fundQuotaMode: Boolean(metrics.position.fundQuotaMode),
      tesouroMode: Boolean(metrics.position.tesouroMode),
      // Curva × mercado do Tesouro (null sem taxa contratada em toda a posição)
      contractedRate: metrics.tesouroCurve ? round8(metrics.tesouroCurve.contractedRate) : null,
      currentRate: metrics.tesouroCurve?.currentRate ?? null,
      curveValue: metrics.tesouroCurve ? round2(metrics.tesouroCurve.curveValue) : null,
      marketValue:
        metrics.tesouroCurve?.marketValue != null
          ? round2(metrics.tesouroCurve.marketValue)
          : null,
      markToMarketDiff:
        metrics.tesouroCurve?.markToMarketDiff != null
          ? round2(metrics.tesouroCurve.markToMarketDiff)
          : null,
      markToMarketDiffPct:
        metrics.tesouroCurve?.markToMarketDiffPct != null
          ? round2(metrics.tesouroCurve.markToMarketDiffPct)
          : null,
      // Opções ligadas ao papel: séries, prêmio lançado/comprado,
      // vencimento/encerramento e ganho/perda realizado (total do papel).
      derivatives: metrics.derivatives
        ? {
            totalRealized: round2(metrics.derivatives.totalRealized),
            series: metrics.derivatives.series.map((series) => ({
              code: series.code,
              underlying: series.underlying,
              optionType: series.optionType,
              expiry: series.expiry,
              weekly: series.weekly,
              premiumBought: round2(series.premiumBought),
              premiumSold: round2(series.premiumSold),
              openQuantity: series.openQuantity,
              realizedResult: round2(series.realizedResult),
              dayTradeResult: round2(series.dayTradeResult),
              status: series.status,
              closedAt: series.closedAt,
              exercise: series.exercise
                ? {
                    date: series.exercise.date,
                    exerciseDate: series.exercise.exerciseDate,
                    quantity: series.exercise.quantity,
                    premiumAdjustment: round2(series.exercise.premiumAdjustment),
                    flagged: series.exercise.flagged,
                  }
                : null,
              exercises: series.exercises.map((exercise) => ({
                date: exercise.date,
                exerciseDate: exercise.exerciseDate,
                quantity: exercise.quantity,
                premiumAdjustment: round2(exercise.premiumAdjustment),
                flagged: exercise.flagged,
              })),
              warnings: series.warnings,
            })),
            warnings: metrics.derivatives.warnings,
          }
        : null,
    },
    quantity: metrics.quantity,
    averagePrice: metrics.averagePrice,
    currentPrice: metrics.currentPrice,
    hasMarketPrice: metrics.hasMarketPrice,
    invested: round2(metrics.invested),
    currentValue: round2(metrics.currentValue),
    pnl: round2(metrics.pnl),
    pnlPct: round2(metrics.pnlPct),
    realizedGain: round2(metrics.realizedGain),
    incomeYear: round2(metrics.incomeYear),
    incomeTotal: round2(metrics.incomeTotal),
    yieldOnCostPct: metrics.yieldOnCostPct !== null ? round2(metrics.yieldOnCostPct) : null,
    valueSource: metrics.valueSource,
    estimatedValue: metrics.estimatedValue !== null ? round2(metrics.estimatedValue) : null,
    referenceDate: metrics.referenceDate ?? null,
    fixedIncomeQuotas: metrics.fixedIncomeQuotas
      ? {
          quantity: metrics.fixedIncomeQuotas.quantity,
          currentQuota: metrics.fixedIncomeQuotas.currentQuota,
          baseDate: metrics.fixedIncomeQuotas.baseDate,
        }
      : null,
    lastAdjust: metrics.lastAdjust
      ? {
          date: metrics.lastAdjust.date,
          value: round2(metrics.lastAdjust.value),
          quantity: metrics.lastAdjust.quantity,
          mode: metrics.lastAdjust.mode,
          correctionValue: round2(metrics.lastAdjust.correctionValue),
          correctionQuantity: metrics.lastAdjust.correctionQuantity,
        }
      : null,
    adjustCorrections: {
      value: round2(metrics.adjustCorrections.value),
      quantity: round8(metrics.adjustCorrections.quantity),
      count: metrics.adjustCorrections.count,
    },
    quoteSource: market?.quoteSource ?? null,
    quoteAt: market?.quoteAt ?? null,
  };
  if (includeOperations) payload.operations = sortedOps.map((op) => serializeOperation(op));
  return payload;
}

function serializePortfolioSummary(
  summary: PortfolioSummary,
  assets: InvestmentRecord[]
) {
  const counts = new Map<InvestmentType, number>();
  for (const asset of assets) {
    counts.set(asset.type, (counts.get(asset.type) || 0) + 1);
  }
  return {
    invested: round2(summary.invested),
    currentValue: round2(summary.currentValue),
    pnl: round2(summary.pnl),
    pnlPct: round2(summary.pnlPct),
    byType: summary.byType.map((entry) => ({
      type: entry.type,
      label: INVESTMENT_TYPE_LABELS[entry.type] || entry.type,
      count: counts.get(entry.type) || 0,
      invested: round2(entry.invested),
      currentValue: round2(entry.currentValue),
      pnl: round2(entry.pnl),
      pnlPct: round2(entry.pnlPct),
      share: round2(entry.share),
    })),
  };
}

async function safeEvaluateInvestments(
  assets: InvestmentRecord[],
  operations: OperationRecord[]
): Promise<{
  metricsByAsset: Map<string, AssetMetrics>;
  marketByAsset: Map<string, AssetMarketDetails>;
  warnings: string[];
}> {
  try {
    const evaluation = await evaluateInvestments(assets, operations);
    return {
      metricsByAsset: evaluation.metricsByAsset,
      marketByAsset: evaluation.marketByAsset,
      warnings: evaluation.warnings,
    };
  } catch (error) {
    console.warn('[api/v1 investments] falha ao avaliar carteira:', error);
    const opsByAsset = new Map<string, OperationRecord[]>();
    for (const op of operations) {
      const list = opsByAsset.get(op.investmentId) || [];
      list.push(op);
      opsByAsset.set(op.investmentId, list);
    }
    const metricsByAsset = new Map<string, AssetMetrics>();
    const marketByAsset = new Map<string, AssetMarketDetails>();
    for (const asset of assets) {
      metricsByAsset.set(
        asset.id,
        computeAssetMetrics(asset, opsByAsset.get(asset.id) || [], null, {})
      );
      marketByAsset.set(asset.id, { quoteSource: null, quoteAt: null });
    }
    return {
      metricsByAsset,
      marketByAsset,
      warnings: [
        'Não foi possível atualizar os valores de mercado agora; usando valor manual ou investido.',
      ],
    };
  }
}

/**
 * Exclusão de investimento/operação é tombstone (deletedAt + updatedAt),
 * não delete físico: o app sincroniza por watermark (updatedAt > cursor)
 * e só enxerga a exclusão se ela carimbar updatedAt. Para a API, documento
 * com deletedAt não existe (404 / fora das listas), como antes.
 */
function isTombstoned(data: DocumentData): boolean {
  return data.deletedAt !== undefined && data.deletedAt !== null;
}

async function loadOwnedInvestment(
  db: Firestore,
  uid: string,
  id: string
): Promise<InvestmentRecord> {
  const snap = await db.collection('investments').doc(id).get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Investimento não encontrado.');
  const data = snap.data() || {};
  if (data.userId !== uid || isTombstoned(data)) {
    throw new ApiError(404, 'not-found', 'Investimento não encontrado.');
  }
  return hydrateInvestment(snap.id, data);
}

async function loadAssetOperations(
  db: Firestore,
  uid: string,
  assetId: string
): Promise<OperationRecord[]> {
  // Mesmo orçamento das demais cargas de operações: detalhe/validação
  // de um ativo gigante responde 413 em vez de varrer sem teto.
  const loaded = await loadOperationsForAssets(db, uid, [assetId]);
  return loaded.operations;
}

// ---------------------------------------------------------------------------
// Cota do Firestore: leituras enxutas de investimentos
//
// A cota gratuita estourava importando opções: criar UMA operação lia todas
// as operações do ativo (dedup + detalhe da resposta) e listar a carteira
// lia ativos + todas as operações (~1,5 mil leituras). As rotas abaixo
// evitam varredura quando o resultado não precisa dela:
//  - dedup por externalId em query pontual (índice composto);
//  - id determinístico por externalId: create() sem sobrescrever duplicado,
//    inclusive em corrida entre duas requisições iguais;
//  - lote (operations:batch) com dedup em chunks `in` e um writeBatch;
//  - listagem com summary/limit/cursor carregando operações só do recorte.
// Estimativas de uso contam documentos retornados (mínimo 1 por query) e
// escritas pedidas; autenticação/rate-limit da chave ficam fora (custo fixo
// por requisição, amortizado no lote).
// ---------------------------------------------------------------------------

export interface ApiUsageEstimate {
  estimatedReads: number;
  estimatedWrites: number;
}

/** Telemetria estruturada de uso estimado, sem nenhum dado pessoal. */
function logApiUsage(
  route: string,
  usage: ApiUsageEstimate,
  extra: Record<string, number> = {}
): void {
  console.info(
    JSON.stringify({
      event: 'vidi_api_usage',
      route,
      estimatedReads: usage.estimatedReads,
      estimatedWrites: usage.estimatedWrites,
      ...extra,
    })
  );
}

/**
 * Id determinístico da operação com externalId:
 * `ext-` + sha256(uid|investmentId|externalId). Repetir a criação mira o
 * mesmo documento e o create() falha em vez de duplicar/sobrescrever.
 * Operações legadas (id aleatório + campo externalId) seguem detectadas
 * pela query de dedup.
 */
export function deterministicOperationId(
  uid: string,
  investmentId: string,
  externalId: string
): string {
  const hash = createHash('sha256')
    .update(`${uid}|${investmentId}|${externalId}`)
    .digest('hex');
  return `ext-${hash}`;
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/** Chave de dedup de operação: externalId só é único dentro do ativo. */
export function operationDedupKey(investmentId: string, externalId: string): string {
  return `${investmentId}|${externalId}`;
}

/** create()/writeBatch.create() sobre documento existente (corrida de dedup). */
export function isPreconditionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 9 || code === 'failed-precondition' || code === 'FAILED_PRECONDITION';
}

export function isAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS') return true;
  const message = String((error as { message?: unknown }).message || '');
  return /already.?exists/i.test(message);
}

/** Query booleana estrita: 1/true liga, 0/false desliga, ausente = padrão. */
export function parseBooleanQueryParam(
  raw: unknown,
  field: string,
  fallback: boolean
): boolean {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid-request', `"${field}" deve ser 0 ou 1.`);
  }
  const value = raw.trim().toLowerCase();
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw new ApiError(400, 'invalid-request', `"${field}" deve ser 0 ou 1.`);
}

/** limit da listagem de investimentos: inteiro 1–200 (acima de 200, corta). */
export function parseInvestmentsLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.trunc(parsed) < 1) {
    throw new ApiError(
      400,
      'invalid-request',
      '"limit" deve ser um inteiro entre 1 e 200.'
    );
  }
  return Math.min(Math.trunc(parsed), 200);
}

/** Ordem de hoje da carteira: tipo (ordem fixa), nome pt-BR e id de desempate. */
export function compareInvestmentOrder(
  a: Pick<InvestmentRecord, 'id' | 'name' | 'type'>,
  b: Pick<InvestmentRecord, 'id' | 'name' | 'type'>
): number {
  const typeDiff =
    INVESTMENT_TYPE_ORDER.indexOf(a.type) - INVESTMENT_TYPE_ORDER.indexOf(b.type);
  if (typeDiff !== 0) return typeDiff;
  const nameDiff = a.name.localeCompare(b.name, 'pt-BR');
  if (nameDiff !== 0) return nameDiff;
  return a.id.localeCompare(b.id);
}

export interface InvestmentsCursor {
  typeOrder: number;
  name: string;
  id: string;
}

export function encodeInvestmentsCursor(
  asset: Pick<InvestmentRecord, 'id' | 'name' | 'type'>
): string {
  const cursor: InvestmentsCursor = {
    typeOrder: INVESTMENT_TYPE_ORDER.indexOf(asset.type),
    name: asset.name,
    id: asset.id,
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeInvestmentsCursor(raw: string): InvestmentsCursor {
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const typeOrder = Number(decoded?.typeOrder);
    const name = decoded?.name;
    const id = decoded?.id;
    if (
      !Number.isInteger(typeOrder) ||
      typeOrder < 0 ||
      typeOrder >= INVESTMENT_TYPE_ORDER.length ||
      typeof name !== 'string' ||
      typeof id !== 'string' ||
      !id
    ) {
      throw new Error('cursor inválido');
    }
    return { typeOrder, name, id };
  } catch {
    throw new ApiError(400, 'invalid-request', '"cursor" inválido.');
  }
}

/**
 * Página de ativos já ordenados (compareInvestmentOrder). O cursor guarda a
 * chave de ordenação do último item entregue, então inserções antes dele não
 * deslocam as páginas seguintes (diferente de offset).
 */
export function paginateInvestments<T extends Pick<InvestmentRecord, 'id' | 'name' | 'type'>>(
  sortedAssets: readonly T[],
  limit: number,
  cursor: InvestmentsCursor | null
): { page: T[]; hasMore: boolean; nextCursor: string | null } {
  let start = 0;
  if (cursor) {
    const cursorAsset = {
      id: cursor.id,
      name: cursor.name,
      type: INVESTMENT_TYPE_ORDER[cursor.typeOrder],
    };
    start = sortedAssets.findIndex(
      (asset) => compareInvestmentOrder(asset, cursorAsset) > 0
    );
    if (start === -1) start = sortedAssets.length;
  }
  const page = sortedAssets.slice(start, start + limit);
  const hasMore = start + page.length < sortedAssets.length;
  return {
    page,
    hasMore,
    nextCursor: hasMore && page.length > 0 ? encodeInvestmentsCursor(page[page.length - 1]) : null,
  };
}

/** Campos básicos do ativo para `?summary=1` (sem posição nem operações). */
export function serializeBasicInvestment(asset: InvestmentRecord) {
  return {
    id: asset.id,
    name: asset.name,
    nickname: asset.nickname ?? null,
    type: asset.type,
    typeLabel: INVESTMENT_TYPE_LABELS[asset.type] || asset.type,
    ticker: asset.ticker || null,
    fundCnpj: asset.fundCnpj || null,
    fundSubclass: asset.fundSubclass || null,
    tesouro: isValidTesouroBondRef(asset.tesouro) ? asset.tesouro : null,
    manualValue: typeof asset.manualValue === 'number' ? asset.manualValue : null,
    externalId: asset.externalId ?? null,
    createdAt: tsToIso(asset.createdAt),
    updatedAt: tsToIso(asset.updatedAt),
  };
}

/** Só ativos do usuário (sem operações): base do summary/filtro/paginação. */
async function loadUserAssets(
  db: Firestore,
  uid: string,
  options: { typeFilter?: InvestmentType | null; summaryOnly?: boolean } = {}
): Promise<{ assets: InvestmentRecord[]; docsRead: number }> {
  let query: Query = db.collection('investments').where('userId', '==', uid);
  // Filtro de tipo empurrado (índice userId+type): não lê os outros tipos.
  if (options.typeFilter) query = query.where('type', '==', options.typeFilter);
  if (options.summaryOnly) {
    query = query.select(
      'userId',
      'name',
      'nickname',
      'type',
      'ticker',
      'fundCnpj',
      'fundSubclass',
      'tesouro',
      'manualValue',
      'externalId',
      'createdAt',
      'updatedAt',
      'deletedAt'
    );
  }
  const snap = await query.limit(API_QUOTA_BUDGETS.investmentsAssets + 1).get();
  if (snap.size > API_QUOTA_BUDGETS.investmentsAssets) {
    throw quotaBudgetError(
      'Listar investimentos',
      API_QUOTA_BUDGETS.investmentsAssets,
      'Filtre por ?type= ou expurgue tombstones antigos (docs/api-quota.md).',
      snap.size
    );
  }
  return {
    assets: snap.docs
      .filter((doc) => !isTombstoned(doc.data()))
      .map((doc) => hydrateInvestment(doc.id, doc.data())),
    docsRead: Math.max(1, snap.size),
  };
}

/**
 * Operações só dos ativos pedidos, em chunks `in` de 30 investmentIds.
 * docsRead inclui tombstones retornados (contam na cota do mesmo jeito).
 */
async function loadOperationsForAssets(
  db: Firestore,
  uid: string,
  assetIds: readonly string[],
  readBudget: number = API_QUOTA_BUDGETS.operationsLoad
): Promise<{ operations: OperationRecord[]; docsRead: number }> {
  const distinctIds = [...new Set(assetIds)];
  if (distinctIds.length === 0) return { operations: [], docsRead: 0 };
  const operations: OperationRecord[] = [];
  let docsRead = 0;
  for (const chunk of chunkArray(distinctIds, FIRESTORE_IN_CHUNK)) {
    // limit(remaining+1): a query para de ler ao provar o estouro,
    // em vez de varrer o histórico inteiro para só então reclamar.
    const snap = await db
      .collection('investmentOperations')
      .where('userId', '==', uid)
      .where('investmentId', 'in', chunk)
      .limit(readBudget - docsRead + 1)
      .get();
    docsRead += Math.max(1, snap.size);
    if (docsRead > readBudget) {
      throw quotaBudgetError(
        'Carregar operações',
        readBudget,
        'Pagine os ativos (?limit=&cursor=), filtre (?type=/?ticker=) ou liste as operações paginadas do ativo.',
        docsRead
      );
    }
    for (const doc of snap.docs) {
      if (!isTombstoned(doc.data())) operations.push(hydrateOperation(doc.id, doc.data()));
    }
  }
  return { operations, docsRead };
}

interface ExternalIdLookup {
  /** Operação viva existente por chave (investmentId|externalId). */
  liveByKey: Map<string, OperationRecord>;
  /**
   * Ids determinísticos que existem só como tombstone: recriar por cima
   * (set) ressuscita a operação em vez de o create() colidir com o túmulo.
   */
  tombstonedDeterministicIds: Map<string, Timestamp>;
  docsRead: number;
}

/**
 * Dedup pontual de UM externalId dentro do ativo (query com índice
 * userId+investmentId+externalId). Limit = orçamento+1: tombstones
 * legados não escondem a operação viva dentro do orçamento, e acima
 * dele a rota recusa (413) em vez de varrer sem teto. Pega legado (id
 * aleatório) e determinístico, pois os dois gravam o campo externalId.
 */
async function findOperationByExternalId(
  db: Firestore,
  uid: string,
  investmentId: string,
  externalId: string
): Promise<ExternalIdLookup> {
  const snap = await db
    .collection('investmentOperations')
    .where('userId', '==', uid)
    .where('investmentId', '==', investmentId)
    .where('externalId', '==', externalId)
    .limit(API_QUOTA_BUDGETS.operationsDedupReads + 1)
    .get();
  if (snap.size > API_QUOTA_BUDGETS.operationsDedupReads) {
    throw new ApiError(
      413,
      'quota-budget-exceeded',
      'Deduplicação excedeu o orçamento de leituras; limpe tombstones antigos e tente de novo.'
    );
  }
  const lookup: ExternalIdLookup = {
    liveByKey: new Map(),
    tombstonedDeterministicIds: new Map(),
    docsRead: Math.max(1, snap.size),
  };
  const deterministicId = deterministicOperationId(uid, investmentId, externalId);
  for (const doc of snap.docs) {
    if (isTombstoned(doc.data())) {
      if (doc.id === deterministicId) lookup.tombstonedDeterministicIds.set(doc.id, doc.updateTime);
      continue;
    }
    const key = operationDedupKey(investmentId, externalId);
    if (!lookup.liveByKey.has(key)) {
      lookup.liveByKey.set(key, hydrateOperation(doc.id, doc.data()));
    }
  }
  return lookup;
}

/**
 * Dedup de vários externalIds em chunks `in` de 30 (userId+externalId).
 * O casamento final é por (investmentId, externalId): o mesmo externalId em
 * outro ativo não é duplicado deste.
 */
async function findOperationsByExternalIds(
  db: Firestore,
  uid: string,
  pairs: ReadonlyArray<{ investmentId: string; externalId: string }>,
  readBudget: number = API_QUOTA_BUDGETS.operationsDedupReads
): Promise<ExternalIdLookup> {
  const lookup: ExternalIdLookup = {
    liveByKey: new Map(),
    tombstonedDeterministicIds: new Map(),
    docsRead: 0,
  };
  const wanted = new Set(pairs.map((pair) => operationDedupKey(pair.investmentId, pair.externalId)));
  // Agrupa por ativo: query userId+investmentId+externalId in não lê
  // o mesmo externalId em outros ativos, e o limit cumulativo impõe o
  // orçamento de dedup do lote inteiro (antes: sem limit, tombstones/
  // duplicados legados faziam a leitura crescer sem teto).
  const externalIdsByAsset = new Map<string, Set<string>>();
  for (const pair of pairs) {
    let set = externalIdsByAsset.get(pair.investmentId);
    if (!set) externalIdsByAsset.set(pair.investmentId, (set = new Set()));
    set.add(pair.externalId);
  }
  for (const [investmentId, externalIds] of externalIdsByAsset) {
   for (const chunk of chunkArray([...externalIds], FIRESTORE_IN_CHUNK)) {
    const remaining = Math.min(API_QUOTA_BUDGETS.operationsDedupReads, readBudget) - lookup.docsRead;
    if (remaining <= 0) {
      throw new ApiError(
        413,
        'quota-budget-exceeded',
        'Deduplicação do lote excedeu o orçamento de leituras; divida o lote ou limpe tombstones antigos.'
      );
    }
    const snap = await db
      .collection('investmentOperations')
      .where('userId', '==', uid)
      .where('investmentId', '==', investmentId)
      .where('externalId', 'in', chunk)
      .limit(remaining + 1)
      .get();
    if (snap.size > remaining) {
      throw new ApiError(
        413,
        'quota-budget-exceeded',
        'Deduplicação do lote excedeu o orçamento de leituras; divida o lote ou limpe tombstones antigos.'
      );
    }
    lookup.docsRead += Math.max(1, snap.size);
    for (const doc of snap.docs) {
      const data = doc.data();
      const docInvestmentId = String(data.investmentId || '');
      const externalId = typeof data.externalId === 'string' ? data.externalId : '';
      const key = operationDedupKey(docInvestmentId, externalId);
      if (!wanted.has(key)) continue;
      if (isTombstoned(data)) {
        if (doc.id === deterministicOperationId(uid, docInvestmentId, externalId)) {
          lookup.tombstonedDeterministicIds.set(doc.id, doc.updateTime);
        }
        continue;
      }
      if (!lookup.liveByKey.has(key)) {
        lookup.liveByKey.set(key, hydrateOperation(doc.id, data));
      }
    }
   }
  }
  return lookup;
}

/** Documento gravado ao criar operação (mesmo formato do POST individual). */
function buildOperationCreateData(
  uid: string,
  investmentId: string,
  draft: OperationDraft,
  body: Record<string, unknown>,
  externalId: string,
  now: Timestamp
): DocumentData {
  const opData: DocumentData = {
    userId: uid,
    investmentId,
    type: draft.type,
    date: Timestamp.fromDate(draft.date),
    quantity: draft.quantity,
    unitPrice: draft.unitPrice,
    amount: draft.amount,
    createdAt: now,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (draft.quotaDate) opData.quotaDate = draft.quotaDate;
  if (draft.contractedRate != null) opData.contractedRate = draft.contractedRate;
  if (externalId) opData.externalId = externalId;
  if (draft.adjustMode) opData.adjustMode = draft.adjustMode;
  if (draft.type === 'income') opData.incomeKind = draft.incomeKind ?? 'other';
  if (draft.type === 'corporate') opData.corporateKind = draft.corporateKind ?? 'bonus';
  if (draft.type === 'derivative') {
    opData.derivativeKind = 'option';
    opData.derivativeCode = draft.derivativeCode;
    opData.derivativeSide = draft.derivativeSide;
    opData.optionType = draft.optionType;
    opData.derivativeExpiry = draft.derivativeExpiry;
    opData.derivativeUnderlying = draft.derivativeUnderlying;
  }
  if (draft.derivativeExerciseCode) {
    opData.derivativeExerciseCode = draft.derivativeExerciseCode;
  }
  if (draft.brokerId) opData.brokerId = draft.brokerId;
  opData.source = parseSourceField(
    body,
    externalId.startsWith('recon2026-') ? 'b3' : 'manual'
  );
  if (draft.correctionValue !== null && draft.correctionValue !== undefined) {
    opData.correctionValue = draft.correctionValue;
  }
  if (draft.correctionQuantity !== null && draft.correctionQuantity !== undefined) {
    opData.correctionQuantity = draft.correctionQuantity;
  }
  return opData;
}

export interface BatchOperationInput {
  index: number;
  investmentId: string;
  externalId: string;
  body: Record<string, unknown>;
}

/**
 * Valida o envelope do lote: { operations: [{ investmentId, ...campos }] }
 * com 1–400 itens. Acima de 400 é 413 orientando fatiar (não 429: não é
 * rate limit, é tamanho do lote).
 */
export function parseBatchOperations(body: Record<string, unknown>): BatchOperationInput[] {
  const raw = body.operations;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(
      400,
      'invalid-request',
      '"operations" deve ser uma lista com 1 a 400 operações.'
    );
  }
  if (raw.length > MAX_BATCH_OPERATIONS) {
    throw new ApiError(
      413,
      'batch-too-large',
      `Lote com ${raw.length} operações excede o máximo de ${MAX_BATCH_OPERATIONS} por requisição. Fatie em lotes de até ${MAX_BATCH_OPERATIONS} operações (externalId/Idempotency-Key tornam a repetição segura).`,
      { max: MAX_BATCH_OPERATIONS, received: raw.length }
    );
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ApiError(
        400,
        'invalid-request',
        `operations[${index}] deve ser um objeto com "investmentId" e os campos da operação.`
      );
    }
    const itemBody = item as Record<string, unknown>;
    const investmentId = readString(itemBody, 'investmentId', { max: 200, required: true });
    if (investmentId.includes('/') || investmentId === '.' || investmentId === '..') {
      throw new ApiError(
        400,
        'invalid-request',
        `operations[${index}].investmentId inválido.`
      );
    }
    const externalId = readString(itemBody, 'externalId', { max: 100, fallback: '' });
    return { index, investmentId, externalId, body: itemBody };
  });
}

export interface BatchUpdateOperationInput {
  index: number;
  investmentId: string;
  operationId: string;
  body: Record<string, unknown>;
}

/**
 * Envelope do lote de atualização: mesmos 1–400 itens, cada um com
 * investmentId + operationId + campos do PATCH individual. operationId
 * repetido é recusado: duas edições na mesma operação no mesmo lote
 * seriam ambíguas (a segunda sobrescreveria a primeira em silêncio).
 */
export function parseBatchUpdateOperations(
  body: Record<string, unknown>
): BatchUpdateOperationInput[] {
  const items = parseBatchOperations(body);
  const seen = new Set<string>();
  return items.map((item) => {
    const operationId = readString(item.body, 'operationId', { max: 200, required: true });
    if (operationId.includes('/') || operationId === '.' || operationId === '..') {
      throw new ApiError(
        400,
        'invalid-request',
        `operations[${item.index}].operationId inválido.`
      );
    }
    if (seen.has(operationId)) {
      throw new ApiError(
        400,
        'invalid-request',
        `operations[${item.index}].operationId repetido no lote; junte as alterações num item só.`
      );
    }
    seen.add(operationId);
    // API nova e de manutenção em massa: campo desconhecido (typo tipo
    // brokerID, ou externalId que não é editável) é erro, não unchanged
    // silencioso.
    const allowedFields = new Set([
      'investmentId', 'operationId', 'type', 'date', 'quantity', 'unitPrice',
      'amount', 'brokerId', 'source', 'incomeKind', 'corporateKind',
      'derivativeKind', 'derivativeCode', 'derivativeSide', 'optionType',
      'derivativeExpiry', 'derivativeUnderlying', 'derivativeExerciseCode',
      'contractedRate', 'adjustMode',
    ]);
    for (const key of Object.keys(item.body)) {
      if (!allowedFields.has(key)) {
        throw new ApiError(
          400,
          'invalid-request',
          `operations[${item.index}].${key} desconhecido ou não editável no lote de atualização.`
        );
      }
    }
    return { index: item.index, investmentId: item.investmentId, operationId, body: item.body };
  });
}

export interface QuotaBudget {
  maxEstimatedReads: number;
  maxEstimatedWrites: number;
}

/**
 * Orçamento de cota da tarefa, informado pelo cliente em
 * `quotaBudget: { maxEstimatedReads, maxEstimatedWrites }`. Ausente usa
 * o teto da rota; acima do teto é recusado (orçamento não é bypass).
 * A rota estima antes de ler/gravar e aborta 413 sem gravar nada quando
 * a estimativa passa do orçamento — é o que impede uma manutenção em
 * massa de queimar a cota diária do Firestore sem perceber.
 */
export function parseQuotaBudget(
  body: Record<string, unknown>,
  defaults: QuotaBudget
): QuotaBudget {
  const raw = body.quotaBudget;
  if (raw === undefined || raw === null) return { ...defaults };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(
      400,
      'invalid-request',
      '"quotaBudget" deve ser um objeto { maxEstimatedReads, maxEstimatedWrites }.'
    );
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'maxEstimatedReads' && key !== 'maxEstimatedWrites') {
      throw new ApiError(
        400,
        'invalid-request',
        `"quotaBudget.${key}" desconhecido; use maxEstimatedReads/maxEstimatedWrites.`
      );
    }
  }
  const parseField = (field: keyof QuotaBudget): number => {
    const value = record[field];
    if (value === undefined || value === null) return defaults[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new ApiError(
        400,
        'invalid-request',
        `"quotaBudget.${field}" deve ser um inteiro positivo.`
      );
    }
    if (value > defaults[field]) {
      throw new ApiError(
        400,
        'invalid-request',
        `"quotaBudget.${field}" acima do teto da rota (${defaults[field]}); fatie o lote.`
      );
    }
    return value;
  };
  return {
    maxEstimatedReads: parseField('maxEstimatedReads'),
    maxEstimatedWrites: parseField('maxEstimatedWrites'),
  };
}

/** Aborta 413 quando a estimativa passa do orçamento, antes de gravar. */
export function assertWithinQuotaBudget(
  usage: ApiUsageEstimate,
  budget: QuotaBudget,
  what: string
): void {
  if (
    usage.estimatedReads > budget.maxEstimatedReads ||
    usage.estimatedWrites > budget.maxEstimatedWrites
  ) {
    throw new ApiError(
      413,
      'quota-budget-exceeded',
      `${what} passaria do orçamento de cota informado ` +
        `(leituras estimadas ${usage.estimatedReads}/${budget.maxEstimatedReads}, ` +
        `escritas estimadas ${usage.estimatedWrites}/${budget.maxEstimatedWrites}). ` +
        'Nenhuma operação foi gravada; fatie o lote ou aumente o orçamento dentro do teto da rota.',
      {
        estimatedReads: usage.estimatedReads,
        estimatedWrites: usage.estimatedWrites,
        maxEstimatedReads: budget.maxEstimatedReads,
        maxEstimatedWrites: budget.maxEstimatedWrites,
      }
    );
  }
}

/**
 * Estimativa prévia (antes de qualquer leitura) do lote de atualização:
 * ativos distintos + operações via getAll, 1 leitura de configurações se
 * algum item traz brokerId explícito, reserva de idempotência quando há
 * header. Histórico de venda/ajuste não entra aqui (tamanho desconhecido
 * antes de ler) — ele é limitado pelo orçamento restante na hora de
 * carregar, ainda antes de gravar. Escritas são teto: itens + ativos
 * (manualValue) + idempotência; no-op só reduz.
 */
export function estimateBatchUpdateUsage(
  items: BatchUpdateOperationInput[],
  hasIdempotencyKey: boolean
): ApiUsageEstimate {
  const distinctAssets = new Set(items.map((item) => item.investmentId)).size;
  const readsBrokerSettings = items.some(
    (item) => hasOwnField(item.body, 'brokerId') && item.body.brokerId !== null && item.body.brokerId !== undefined
  )
    ? 1
    : 0;
  return {
    estimatedReads:
      (hasIdempotencyKey ? 1 : 0) + distinctAssets + items.length + readsBrokerSettings,
    estimatedWrites: hasIdempotencyKey ? 2 : 0,
  };
}

/**
 * Update é no-op quando todo campo gravável já está igual no documento
 * (updatedAt fora da comparação). Repetir o lote sem Idempotency-Key
 * então não escreve nada — idempotência pelo estado, não só pela chave.
 */
export function isOperationUpdateNoop(
  rawOp: DocumentData,
  updates: DocumentData
): boolean {
  for (const [field, value] of Object.entries(updates)) {
    if (field === 'updatedAt') continue;
    const current = rawOp[field] === undefined ? null : rawOp[field];
    if (value instanceof Timestamp) {
      if (!(current instanceof Timestamp) || current.toMillis() !== value.toMillis()) {
        return false;
      }
      continue;
    }
    if (current !== value) return false;
  }
  return true;
}

async function buildInvestmentDetail(
  asset: InvestmentRecord,
  operations: OperationRecord[]
): Promise<{ investment: Record<string, unknown>; warnings: string[] }> {
  const evaluation = await safeEvaluateInvestments([asset], operations);
  const metrics =
    evaluation.metricsByAsset.get(asset.id) ||
    computeAssetMetrics(asset, operations, null, {});
  return {
    investment: serializeInvestment(
      asset,
      operations,
      metrics,
      evaluation.marketByAsset.get(asset.id)
    ),
    warnings: evaluation.warnings,
  };
}

async function convertFundAmountToQuotas(
  asset: InvestmentRecord,
  date: Date,
  amount: number
): Promise<{ quantity: number; unitPrice: number; quotaDate: string }> {
  const cnpj = normalizeCnpjDigits(asset.fundCnpj);
  if (!isValidCnpj(cnpj)) {
    throw new ApiError(
      422,
      'fund-cnpj-invalid',
      'O fundo não tem um CNPJ de classe válido configurado. Edite o investimento e informe o CNPJ.'
    );
  }
  const dateIso = toIsoDateSP(date);
  if (!dateIso) {
    throw new ApiError(400, 'invalid-request', 'Data da operação inválida.');
  }
  if (dateIso > todayIsoSP()) {
    throw new ApiError(400, 'invalid-request', 'A data da operação não pode ser futura para fundos.');
  }
  const subclass = String(asset.fundSubclass || '').trim() || null;
  let quote;
  try {
    quote = await getFundQuote({ cnpj, date: dateIso, subclass });
  } catch (error) {
    console.warn('[api/v1 investments] falha ao consultar cota da CVM:', error);
    throw new ApiError(
      502,
      'fund-quote-unavailable',
      'Não foi possível consultar a cota do fundo na CVM agora. Tente novamente em instantes.'
    );
  }
  if (!quote || !(Number(quote.quota) > 0)) {
    throw new ApiError(
      422,
      'fund-quote-unavailable',
      `Não encontrei cota na CVM para este fundo em ${dateIso} (nem nos dias anteriores). Confira o CNPJ do fundo e a data.`
    );
  }
  if (!subclass && quote.subclasses && quote.subclasses.length > 1) {
    throw new ApiError(
      422,
      'fund-subclass-required',
      'Este fundo tem mais de uma subclasse de cotas. Edite o investimento, selecione a subclasse correta e tente novamente.'
    );
  }
  return {
    quantity: round8(amount / quote.quota),
    unitPrice: quote.quota,
    quotaDate: quote.date,
  };
}

/**
 * Mede o desvio que um ajuste corrige: compara o valor da posição segundo o
 * modelo (operações anteriores à data do ajuste) com o valor informado.
 */
async function computeAdjustCorrection(
  asset: InvestmentRecord,
  operations: OperationRecord[],
  editing: OperationRecord | null,
  date: Date,
  quantity: number,
  amount: number
): Promise<{ correctionValue: number | null; correctionQuantity: number | null }> {
  try {
    const anchorIso = toIsoDateSP(date) || todayIsoSP();
    const baseOps = editing
      ? operations.filter((op) => op.id !== editing.id)
      : operations;
    const opsBefore = baseOps.filter((op) => {
      const iso = toIsoDateSP(op.date);
      return !!iso && iso <= anchorIso;
    });
    const prePosition = computePosition(asset, opsBefore);
    const hasQuantity =
      isTickerInvestment(asset.type) ||
      Boolean(prePosition.fundQuotaMode) ||
      Boolean(prePosition.tesouroMode);
    const correctionQuantity =
      hasQuantity && Math.abs(quantity - prePosition.quantity) > 1e-6
        ? round8(quantity - prePosition.quantity)
        : null;

    let estimated: number | null = null;
    if (asset.type === 'fund') {
      if (prePosition.fundQuotaMode) {
        const cnpj = normalizeCnpjDigits(asset.fundCnpj);
        const subclass = String(asset.fundSubclass || '').trim() || null;
        if (isValidCnpj(cnpj)) {
          const quote = await getFundQuote({ cnpj, date: anchorIso, subclass }).catch(() => null);
          if (quote && quote.quota > 0) estimated = prePosition.quantity * quote.quota;
        }
      } else {
        estimated = Math.max(0, prePosition.invested);
      }
    } else if (asset.type === 'fixed_income') {
      estimated = Math.max(0, prePosition.invested);
    }
    const correctionValue =
      estimated !== null && estimated > 0 && Math.abs(amount - estimated) >= 0.005
        ? round2(amount - estimated)
        : null;

    return { correctionValue, correctionQuantity };
  } catch (error) {
    console.warn('[api/v1 investments] falha ao medir a correção do ajuste:', error);
    return { correctionValue: null, correctionQuantity: null };
  }
}

/**
 * Compra/resgate do Tesouro só com valor: quantidade derivada pelo PU de
 * venda oficial do dia da operação (ou anterior mais próximo, sinalizado
 * em quotaDate). Sem PU até a data, erro pedindo quantity manual — nunca
 * inventa quantidade.
 */
async function convertTesouroAmountToQuantity(
  asset: InvestmentRecord,
  date: Date,
  amount: number
): Promise<{ quantity: number; unitPrice: number; quotaDate: string }> {
  if (!isValidTesouroBondRef(asset.tesouro)) {
    throw new ApiError(400, 'invalid-request', 'Investimento sem título do Tesouro configurado.');
  }
  const dateIso = toIsoDateSP(date);
  if (!dateIso) throw new ApiError(400, 'invalid-request', 'Data da operação inválida.');
  if (dateIso > todayIsoSP()) {
    throw new ApiError(
      400,
      'invalid-request',
      'Data futura não tem PU para derivar a quantidade; informe "quantity" manualmente.'
    );
  }
  let points: Array<[string, number]> = [];
  try {
    const byKey = await loadTesouroSeries([asset.tesouro], dateIso, dateIso);
    points = byKey[tesouroBondKey(asset.tesouro)] || [];
  } catch (error) {
    console.warn('[api/v1 investments] falha ao consultar PU do Tesouro na data:', error);
    throw new ApiError(
      502,
      'tesouro-pu-unavailable',
      'Não foi possível consultar o PU do Tesouro agora. Tente novamente ou informe "quantity" manualmente.'
    );
  }
  const derived = deriveTesouroQuantity(amount, points, dateIso);
  if (!derived) {
    throw new ApiError(
      422,
      'tesouro-pu-unavailable',
      `Não encontrei PU oficial deste título até ${dateIso} para derivar a quantidade. Informe "quantity" manualmente.`
    );
  }
  return { quantity: derived.quantity, unitPrice: derived.puSell, quotaDate: derived.puDate };
}

export async function parseOperationDraft(
  asset: InvestmentRecord,
  editing: OperationRecord | null,
  body: Record<string, unknown>,
  options: { defaultType?: InvestmentOperationType; operations?: OperationRecord[] } = {}
): Promise<OperationDraft> {
  const draft = await parseOperationDraftInner(asset, editing, body, options);
  return { ...draft, brokerId: parseBrokerIdField(body, editing, draft.type) };
}

async function parseOperationDraftInner(
  asset: InvestmentRecord,
  editing: OperationRecord | null,
  body: Record<string, unknown>,
  options: { defaultType?: InvestmentOperationType; operations?: OperationRecord[] } = {}
): Promise<OperationDraft> {
  const fallbackType: InvestmentOperationType = editing
    ? editing.type
    : options.defaultType || 'buy';
  const type =
    hasOwnField(body, 'type') && body.type !== undefined && body.type !== null
      ? parseOperationTypeField(body.type)
      : fallbackType;

  const dateProvided =
    hasOwnField(body, 'date') &&
    body.date !== undefined &&
    body.date !== null &&
    body.date !== '';
  const date = dateProvided
    ? parseDateInput(body.date, 'date')
    : editing
      ? timestampToDate(editing.date) || new Date()
      : new Date();

  const hasValue = (value: unknown) =>
    value !== undefined && value !== null && value !== '';

  const isTesouroAsset = isValidTesouroBondRef(asset.tesouro);
  const contractedRateParsed = validateContractedRateInput(body);
  if (contractedRateParsed.ok === false) {
    throw new ApiError(400, 'invalid-request', contractedRateParsed.message);
  }
  if (contractedRateParsed.value.value !== null && !isTesouroAsset) {
    throw new ApiError(
      400,
      'invalid-request',
      '"contractedRate" só vale para operações de Tesouro Direto.'
    );
  }
  if (contractedRateParsed.value.value !== null && type === 'sell') {
    throw new ApiError(
      400,
      'invalid-request',
      '"contractedRate" é a taxa da compra; resgate não leva taxa contratada.'
    );
  }
  // Ausente preserva a taxa gravada editando; null limpa (sem curva).
  const contractedRate: number | null = contractedRateParsed.value.provided
    ? contractedRateParsed.value.value
    : editing?.contractedRate ?? null;

  if (type === 'derivative') {
    // Opção ligada ao ativo-base: prêmio por quantidade, sem mexer na
    // posição/preço médio da ação. Futuros fora (derivativeKind 'option').
    if (!isTickerInvestment(asset.type)) {
      throw new ApiError(
        400,
        'invalid-request',
        'Operação de derivativo (opção) só vale em ação, FII ou ETF (o ativo-base).'
      );
    }
    if (contractedRateParsed.value.value !== null) {
      throw new ApiError(
        400,
        'invalid-request',
        '"contractedRate" não vale para derivativo ("derivative").'
      );
    }
    const fields = parseDerivativeFields(asset, body, editing, date);
    const qtyRaw =
      hasOwnField(body, 'quantity') && hasValue(body.quantity)
        ? body.quantity
        : editing
          ? editing.quantity
          : undefined;
    if (qtyRaw === undefined) {
      throw new ApiError(400, 'invalid-request', 'O campo "quantity" é obrigatório.');
    }
    const quantity = readPositiveNumber(qtyRaw, 'quantity');
    const amountExplicit = hasOwnField(body, 'amount') && hasValue(body.amount);
    const priceExplicit = hasOwnField(body, 'unitPrice') && hasValue(body.unitPrice);
    let unitPrice: number;
    let amount: number;
    if (amountExplicit && priceExplicit) {
      amount = round2(readPositiveNumber(body.amount, 'amount'));
      unitPrice = readPositiveNumber(body.unitPrice, 'unitPrice');
      if (Math.abs(round2(quantity * unitPrice) - amount) > 0.01) {
        throw new ApiError(
          400,
          'invalid-request',
          'Informe só "amount" ou só "unitPrice" para a opção, ou valores consistentes (quantity × unitPrice = amount).'
        );
      }
    } else if (amountExplicit) {
      amount = round2(readPositiveNumber(body.amount, 'amount'));
      unitPrice = round8(amount / quantity);
    } else {
      const priceRaw = priceExplicit
        ? body.unitPrice
        : editing
          ? editing.unitPrice
          : undefined;
      if (priceRaw === undefined) {
        throw new ApiError(
          400,
          'invalid-request',
          'Informe "unitPrice" (prêmio por opção) ou "amount" (prêmio total).'
        );
      }
      unitPrice = readPositiveNumber(priceRaw, 'unitPrice');
      amount = round2(quantity * unitPrice);
    }
    return {
      type,
      date,
      dateProvided,
      quantity,
      unitPrice,
      amount,
      quotaDate: null,
      contractedRate: null,
      ...fields,
    };
  }

  if (type === 'corporate') {
    // Evento corporativo: quantity é o delta. Split/grupamento têm custo
    // zero; bonificação aceita custo fiscal de ata em amount e/ou
    // unitPrice (um deriva o outro). Editar sem informar preserva o
    // custo gravado; null/0 limpa explicitamente.
    const qtyRaw = hasOwnField(body, 'quantity') && hasValue(body.quantity) ? body.quantity : editing ? editing.quantity : undefined;
    if (qtyRaw === undefined) throw new ApiError(400, 'invalid-request', 'O campo "quantity" (delta de quantidade do evento) é obrigatório.');
    const quantity = readPositiveNumber(qtyRaw, 'quantity');
    const corporateKind = parseCorporateKindField(body, editing);
    const amountProvided = hasOwnField(body, 'amount') && body.amount !== undefined;
    const priceProvided = hasOwnField(body, 'unitPrice') && body.unitPrice !== undefined;
    let amount = 0;
    let unitPrice = 0;
    if (corporateKind === 'bonus') {
      const readCost = (value: unknown, field: string) => {
        if (value === null || value === '') return 0;
        const parsed = readFiniteNumber(value, field);
        if (parsed < 0) {
          throw new ApiError(400, 'invalid-request', `O campo "${field}" não pode ser negativo.`);
        }
        return parsed;
      };
      const amountValue = amountProvided ? readCost(body.amount, 'amount') : null;
      const priceValue = priceProvided ? readCost(body.unitPrice, 'unitPrice') : null;
      if (amountValue !== null && priceValue !== null && amountValue > 0 && priceValue > 0) {
        amount = round2(amountValue);
        unitPrice = priceValue;
        if (amount > MAX_OPERATION_VALUE || unitPrice > MAX_OPERATION_VALUE) {
          throw new ApiError(400, 'invalid-request', 'Custo da bonificação excede o limite permitido.');
        }
        if (Math.abs(round2(quantity * unitPrice) - amount) > 0.01) {
          throw new ApiError(
            400,
            'invalid-request',
            'Informe só "amount" ou só "unitPrice" para a bonificação, ou valores consistentes (quantity × unitPrice = amount).'
          );
        }
      } else if (amountValue !== null && amountValue > 0) {
        amount = round2(amountValue);
        if (amount > MAX_OPERATION_VALUE) throw new ApiError(400, 'invalid-request', 'Custo da bonificação excede o limite permitido.');
        unitPrice = quantity > 0 ? round8(amount / quantity) : 0;
      } else if (priceValue !== null && priceValue > 0) {
        unitPrice = priceValue;
        amount = round2(quantity * unitPrice);
        if (unitPrice > MAX_OPERATION_VALUE || amount > MAX_OPERATION_VALUE) {
          throw new ApiError(400, 'invalid-request', 'Custo da bonificação excede o limite permitido.');
        }
      } else if (amountProvided || priceProvided) {
        // null/0 explícito limpa (inclusive um lado null com o outro 0).
        amount = 0;
        unitPrice = 0;
      } else if (editing?.type === 'corporate' && editing.corporateKind === 'bonus') {
        // Editar só quantidade preserva o custo total de ata e deriva o
        // unitário, mantendo quantity × unitPrice = amount.
        amount = round2(Math.max(0, Number(editing.amount) || 0));
        if (amount <= 0 && Number(editing.unitPrice) > 0) {
          amount = round2(Math.max(0, Number(editing.quantity) || 0) * Number(editing.unitPrice));
        }
        unitPrice = quantity > 0 ? round8(amount / quantity) : 0;
      }
    } else if (
      (amountProvided && body.amount !== null && body.amount !== '' && readFiniteNumber(body.amount, 'amount') !== 0) ||
      (priceProvided && body.unitPrice !== null && body.unitPrice !== '' && readFiniteNumber(body.unitPrice, 'unitPrice') !== 0)
    ) {
      throw new ApiError(
        400,
        'invalid-request',
        '"amount"/"unitPrice" (custo de ata) só valem para bonificação ("corporateKind": "bonus"); split/grupamento têm custo zero.'
      );
    }
    return {
      type, date, dateProvided,
      quantity,
      unitPrice, amount, quotaDate: null, contractedRate: null,
      corporateKind,
    };
  }

  if (type === 'income') {
    // Provento recebido: só valor (+ tipo). Não mexe em posição/custo,
    // não leva taxa contratada nem quantidade obrigatória.
    if (contractedRateParsed.value.value !== null) {
      throw new ApiError(
        400,
        'invalid-request',
        '"contractedRate" não vale para provento ("income").'
      );
    }
    const amountCandidate =
      hasOwnField(body, 'amount') && hasValue(body.amount)
        ? body.amount
        : editing
          ? editing.amount
          : undefined;
    if (amountCandidate === undefined) {
      throw new ApiError(
        400,
        'invalid-request',
        'O campo "amount" (valor do provento recebido) é obrigatório.'
      );
    }
    const amount = round2(readPositiveNumber(amountCandidate, 'amount'));
    const quantity =
      hasOwnField(body, 'quantity') && hasValue(body.quantity)
        ? Math.max(0, readFiniteNumber(body.quantity, 'quantity'))
        : editing
          ? Math.max(0, Number(editing.quantity) || 0)
          : 0;
    return {
      type,
      date,
      dateProvided,
      quantity,
      unitPrice: quantity > 0 ? round8(amount / quantity) : 0,
      amount,
      quotaDate: null,
      contractedRate: null,
      incomeKind: parseIncomeKindField(body, editing),
    };
  }

  if (type === 'adjust') {
    const adjustMode = parseAdjustModeField(body.adjustMode);
    if (isTickerInvestment(asset.type) || isValidTesouroBondRef(asset.tesouro)) {
      const qtyRaw = hasOwnField(body, 'quantity') && hasValue(body.quantity)
        ? body.quantity
        : editing
          ? editing.quantity
          : undefined;
      if (qtyRaw === undefined) {
        throw new ApiError(
          400,
          'invalid-request',
          'O campo "quantity" é obrigatório em ajustes de ações, FIIs, ETFs e Tesouro Direto.'
        );
      }
      const quantity = readPositiveNumber(qtyRaw, 'quantity');
      let amount = 0;
      if (hasOwnField(body, 'amount') && hasValue(body.amount)) {
        amount = round2(readPositiveNumber(body.amount, 'amount'));
      }
      if (adjustMode === 'initial' && !(amount > 0)) {
        throw new ApiError(
          400,
          'invalid-request',
          'No modo de posição inicial ("adjustMode": "initial"), informe também o "amount" (valor na corretora).'
        );
      }
      const correction = await computeAdjustCorrection(
        asset,
        options.operations || [],
        editing,
        date,
        quantity,
        amount
      );
      return {
        type,
        date,
        dateProvided,
        quantity,
        unitPrice: amount > 0 ? round8(amount / quantity) : 0,
        amount,
        quotaDate: null,
        contractedRate: isTesouroAsset ? contractedRate : null,
        adjustMode,
        correctionValue: correction.correctionValue,
        correctionQuantity: correction.correctionQuantity,
        clearManualValue: true,
      };
    }

    // Fundos e renda fixa: o valor conferido é obrigatório; a quantidade é opcional.
    const amountCandidate =
      hasOwnField(body, 'amount') && hasValue(body.amount)
        ? body.amount
        : editing
          ? editing.amount
          : undefined;
    if (amountCandidate === undefined) {
      throw new ApiError(
        400,
        'invalid-request',
        'O campo "amount" (valor na corretora) é obrigatório em ajustes de posição.'
      );
    }
    const amount = round2(readPositiveNumber(amountCandidate, 'amount'));
    let quantity = 0;
    let unitPrice = 0;
    let quotaDate: string | null = null;
    const qtyRaw = hasOwnField(body, 'quantity') && hasValue(body.quantity) ? body.quantity : null;
    if (qtyRaw !== null) {
      quantity = Math.max(0, readFiniteNumber(qtyRaw, 'quantity'));
      if (quantity > 0) unitPrice = round8(amount / quantity);
    } else if (asset.type === 'fund') {
      const cnpj = normalizeCnpjDigits(asset.fundCnpj);
      if (isValidCnpj(cnpj)) {
        const conversion = await convertFundAmountToQuotas(asset, date, amount);
        quantity = conversion.quantity;
        unitPrice = conversion.unitPrice;
        quotaDate = conversion.quotaDate || null;
      }
    }
    const correction = await computeAdjustCorrection(
      asset,
      options.operations || [],
      editing,
      date,
      quantity,
      amount
    );
    return {
      type,
      date,
      dateProvided,
      quantity,
      unitPrice,
      amount,
      quotaDate,
      contractedRate: null,
      adjustMode,
      correctionValue: correction.correctionValue,
      correctionQuantity: correction.correctionQuantity,
      clearManualValue: true,
    };
  }

  if (isTickerInvestment(asset.type) || isValidTesouroBondRef(asset.tesouro)) {
    // Tesouro, operação nova só com valor (e taxa contratada na compra):
    // quantidade derivada pelo PU oficial do dia. Editando, amount sem
    // quantity mantém a quantidade gravada e recalcula o PU (abaixo).
    if (
      isTesouroAsset &&
      !editing &&
      !(hasOwnField(body, 'quantity') && hasValue(body.quantity)) &&
      hasOwnField(body, 'amount') &&
      hasValue(body.amount)
    ) {
      const amount = round2(readPositiveNumber(body.amount, 'amount'));
      const conversion = await convertTesouroAmountToQuantity(asset, date, amount);
      return {
        type,
        date,
        dateProvided,
        quantity: conversion.quantity,
        unitPrice: conversion.unitPrice,
        amount,
        quotaDate: conversion.quotaDate,
        contractedRate: type === 'buy' ? contractedRate : null,
      };
    }
    const qtyRaw = hasOwnField(body, 'quantity') && hasValue(body.quantity)
      ? body.quantity
      : editing
        ? editing.quantity
        : undefined;
    const priceRaw = hasOwnField(body, 'unitPrice') && hasValue(body.unitPrice)
      ? body.unitPrice
      : editing
        ? editing.unitPrice
        : undefined;
    if (qtyRaw === undefined) {
      throw new ApiError(400, 'invalid-request', 'O campo "quantity" é obrigatório.');
    }
    const quantity = readPositiveNumber(qtyRaw, 'quantity');
    // Tesouro aceita quantity + amount (valor pago/resgatado) sem unitPrice:
    // o PU da operação é derivado. Amount explícito sem unitPrice explícito
    // usa esse ramo também editando (não o PU gravado). Amount e unitPrice
    // explícitos inconsistentes são rejeitados, sem precedência silenciosa.
    // Ações/FIIs/ETFs seguem exigindo unitPrice.
    const amountExplicit =
      hasOwnField(body, 'amount') && hasValue(body.amount);
    const priceExplicit =
      hasOwnField(body, 'unitPrice') && hasValue(body.unitPrice);
    let unitPrice: number;
    let amount: number;
    if (
      isValidTesouroBondRef(asset.tesouro) &&
      amountExplicit &&
      priceExplicit
    ) {
      amount = round2(readPositiveNumber(body.amount, 'amount'));
      unitPrice = readPositiveNumber(body.unitPrice, 'unitPrice');
      if (Math.abs(round2(quantity * unitPrice) - amount) > 0.01) {
        throw new ApiError(
          400,
          'invalid-request',
          'Informe só "amount" ou só "unitPrice" para o Tesouro Direto, ou valores consistentes (quantity × unitPrice = amount).'
        );
      }
    } else if (
      isValidTesouroBondRef(asset.tesouro) &&
      (priceRaw === undefined || (amountExplicit && !priceExplicit))
    ) {
      const amountRaw =
        hasOwnField(body, 'amount') && hasValue(body.amount)
          ? body.amount
          : editing
            ? editing.amount
            : undefined;
      if (amountRaw === undefined) {
        throw new ApiError(
          400,
          'invalid-request',
          'Informe "unitPrice" (PU da operação) ou "amount" (valor total) para o Tesouro Direto.'
        );
      }
      amount = round2(readPositiveNumber(amountRaw, 'amount'));
      unitPrice = round8(amount / quantity);
    } else if (amountExplicit && !priceExplicit) {
      // Amount explícito sem unitPrice: preço derivado (vale também ao
      // converter provento, cujo unitPrice gravado é 0, para compra).
      amount = round2(readPositiveNumber(body.amount, 'amount'));
      unitPrice = round8(amount / quantity);
    } else {
      if (priceRaw === undefined) {
        throw new ApiError(400, 'invalid-request', 'O campo "unitPrice" é obrigatório.');
      }
      unitPrice = readPositiveNumber(priceRaw, 'unitPrice');
      amount = round2(quantity * unitPrice);
    }
    if (!(amount > 0)) {
      throw new ApiError(400, 'invalid-request', 'O valor total da operação deve ser maior que zero.');
    }
    return {
      type,
      date,
      dateProvided,
      quantity,
      unitPrice,
      amount,
      quotaDate: editing?.quotaDate ?? null,
      contractedRate: isTesouroAsset && type === 'buy' ? contractedRate : null,
      derivativeExerciseCode:
        type === 'buy' || type === 'sell'
          ? parseDerivativeExerciseCodeField(asset, body, editing)
          : null,
    };
  }

  const amountCandidate =
    hasOwnField(body, 'amount') && hasValue(body.amount)
      ? body.amount
      : editing
        ? editing.amount
        : undefined;
  if (amountCandidate === undefined) {
    throw new ApiError(
      400,
      'invalid-request',
      `O campo "amount" é obrigatório para ${asset.type === 'fund' ? 'fundos' : 'renda fixa'}.`
    );
  }
  const amount = round2(readPositiveNumber(amountCandidate, 'amount'));
  if (!(amount > 0)) {
    throw new ApiError(400, 'invalid-request', 'O valor da operação deve ser maior que zero.');
  }

  if (asset.type === 'fund') {
    const editingLegacyFundOp = Boolean(
      editing && !(Number(editing.quantity) > 0 && Number(editing.unitPrice) > 0)
    );
    if (editingLegacyFundOp && editing) {
      return {
        type,
        date,
        dateProvided,
        quantity: Math.max(0, Number(editing.quantity) || 0),
        unitPrice: Math.max(0, Number(editing.unitPrice) || 0),
        amount,
        quotaDate: editing.quotaDate ? String(editing.quotaDate) : null,
        contractedRate: null,
      };
    }
    const conversion = await convertFundAmountToQuotas(asset, date, amount);
    return {
      type,
      date,
      dateProvided,
      quantity: conversion.quantity,
      unitPrice: conversion.unitPrice,
      amount,
      quotaDate: conversion.quotaDate || null,
      contractedRate: null,
    };
  }

  // Renda fixa: acompanha apenas o valor aportado/resgatado (sem cotas próprias).
  return { type, date, dateProvided, quantity: 0, unitPrice: 0, amount, quotaDate: null, contractedRate: null };
}

async function assertSellAllowed(
  asset: InvestmentRecord,
  existingOps: OperationRecord[],
  editing: OperationRecord | null,
  draft: OperationDraft
): Promise<void> {
  if (draft.type !== 'sell') return;

  if (isTickerInvestment(asset.type) || isValidTesouroBondRef(asset.tesouro)) {
    const baseOps = editing ? existingOps.filter((op) => op.id !== editing.id) : existingOps;
    const basePosition = computePosition(asset, baseOps);
    if (draft.quantity > basePosition.quantity + 1e-9) {
      throw new ApiError(
        422,
        'insufficient-position',
        editing
          ? `Você possui apenas ${basePosition.quantity} unidades disponíveis fora este lançamento.`
          : `Você possui apenas ${basePosition.quantity} unidades deste ativo.`,
        { available: basePosition.quantity, requested: draft.quantity }
      );
    }
    return;
  }

  const evaluation = await safeEvaluateInvestments([asset], existingOps);
  const metrics = evaluation.metricsByAsset.get(asset.id);
  const currentValue = metrics ? metrics.currentValue : 0;
  const originalSellAmount =
    editing && editing.type === 'sell' ? Math.max(0, Number(editing.amount) || 0) : 0;
  const limit = Math.max(0, currentValue) + originalSellAmount;
  if (draft.amount > limit + 0.01) {
    throw new ApiError(
      422,
      'insufficient-value',
      editing
        ? `O valor do resgate não pode ser maior que o limite disponível (${round2(limit)}).`
        : `O valor do resgate não pode ser maior que o valor atual do investimento (${round2(limit)}).`,
      { available: round2(limit), requested: draft.amount }
    );
  }
}

/** JSON canônico (chaves ordenadas) para a impressão do corpo. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(',')}}`;
}

/** Impressão de escopo+corpo: mesma chave com corpo diferente é reuso. */
export function idempotencyFingerprint(scope: string, body: unknown): string {
  return createHash('sha256').update(`${scope}|${canonicalJson(body)}`).digest('hex');
}

export type IdempotencyRecordState =
  | { kind: 'replay'; status: number; body: Record<string, unknown> }
  | { kind: 'in-progress'; retryAfterSeconds: number }
  | { kind: 'reuse' }
  | { kind: 'claimable' };

function timestampMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return 0;
}

/**
 * Classifica um registro de idempotência existente:
 *  - concluído dentro do TTL (24 h) e mesmo corpo: replay;
 *  - em andamento com lease válido (2 min): 409 com retry;
 *  - mesma chave, corpo/escopo diferente, ainda válido: reuso (409);
 *  - expirado (concluído velho ou lease vencido de requisição que
 *    caiu): pode ser tomado atomicamente — antes, reserva de uma
 *    requisição que morria travava a chave para sempre, e registro
 *    concluído expirado era reutilizado sem trava (corrida duplicava).
 * Registros legados (sem fingerprint/expiresAt/lease) usam createdAt.
 */
export function classifyIdempotencyRecord(
  data: DocumentData,
  fingerprint: string,
  now: number = Date.now()
): IdempotencyRecordState {
  const createdAt = timestampMs(data.createdAt);
  const completed = Boolean(data.status) && Boolean(data.body);
  const expiresAt = timestampMs(data.expiresAt) || (createdAt ? createdAt + IDEMPOTENCY_TTL_MS : 0);
  const leaseExpiresAt =
    timestampMs(data.leaseExpiresAt) || (createdAt ? createdAt + IDEMPOTENCY_LEASE_MS : 0);
  const sameFingerprint =
    typeof data.fingerprint !== 'string' || data.fingerprint === fingerprint;

  if (completed) {
    if (now >= expiresAt) return { kind: 'claimable' };
    if (!sameFingerprint) return { kind: 'reuse' };
    return {
      kind: 'replay',
      status: Number(data.status),
      body: data.body as Record<string, unknown>,
    };
  }
  if (now >= leaseExpiresAt) return { kind: 'claimable' };
  if (!sameFingerprint) return { kind: 'reuse' };
  return {
    kind: 'in-progress',
    retryAfterSeconds: Math.max(1, Math.ceil((leaseExpiresAt - now) / 1000)),
  };
}

/**
 * Reserva a Idempotency-Key para (usuário, escopo da rota, chave).
 * O escopo entra no hash: a mesma chave em rotas diferentes não
 * devolve o replay da rota errada. `expiresAt` é o campo para a
 * política TTL do Firestore expurgar registros vencidos sem varredura
 * (docs/api-quota.md); sem a política, registro expirado é tomado e
 * sobrescrito na próxima reutilização da mesma chave.
 */
async function reserveIdempotency(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  scope: string,
  body: Record<string, unknown>
): Promise<IdempotencyReservation> {
  const idempotencyKey = firstHeader(req.headers['idempotency-key']).trim();
  if (!idempotencyKey) return { ref: null };
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
    throw new ApiError(
      400,
      'invalid-request',
      '"Idempotency-Key" deve ter entre 8 e 200 caracteres.'
    );
  }
  const fingerprint = idempotencyFingerprint(scope, body);
  const hash = createHash('sha256')
    .update(`${auth.uid}|${scope}|${idempotencyKey}`)
    .digest('hex');
  const ref = db.collection('apiIdempotency').doc(hash);
  const now = Date.now();
  const reservationData = (): DocumentData => ({
    uid: auth.uid,
    keyId: auth.keyId || null,
    scope,
    fingerprint,
    status: 0,
    body: null,
    createdAt: Timestamp.fromMillis(now),
    leaseExpiresAt: Timestamp.fromMillis(now + IDEMPOTENCY_LEASE_MS),
    // Se a requisição cair e ninguém reutilizar a chave, o TTL do
    // Firestore expurga a reserva abandonada pelo lease.
    expiresAt: Timestamp.fromMillis(now + IDEMPOTENCY_LEASE_MS),
  });

  const stored = await ref.get();
  if (!stored.exists) {
    try {
      const write = await ref.create(reservationData());
      return { ref, updateTime: write.writeTime };
    } catch {
      throw new ApiError(
        409,
        'idempotency-in-progress',
        'Já existe uma requisição com esta Idempotency-Key em andamento.',
        { retryAfterSeconds: Math.ceil(IDEMPOTENCY_LEASE_MS / 1000) }
      );
    }
  }

  const state = classifyIdempotencyRecord(stored.data() || {}, fingerprint, now);
  if (state.kind === 'replay') {
    return { ref, replay: { status: state.status, body: state.body } };
  }
  if (state.kind === 'reuse') {
    throw new ApiError(
      409,
      'idempotency-key-reuse',
      'Esta Idempotency-Key já foi usada com outro corpo/rota. Use uma chave nova para uma requisição diferente.'
    );
  }
  if (state.kind === 'in-progress') {
    throw new ApiError(
      409,
      'idempotency-in-progress',
      'Já existe uma requisição com esta Idempotency-Key em andamento.',
      { retryAfterSeconds: state.retryAfterSeconds }
    );
  }

  // Expirado: toma a reserva com precondition no updateTime lido.
  // Duas requisições disputando o mesmo registro vencido: uma ganha,
  // a outra recebe 409 — sem janela para duplicar a criação.
  try {
    const write = await ref.update(reservationData(), {
      lastUpdateTime: stored.updateTime,
    });
    return { ref, updateTime: write.writeTime };
  } catch {
    throw new ApiError(
      409,
      'idempotency-in-progress',
      'Já existe uma requisição com esta Idempotency-Key em andamento.',
      { retryAfterSeconds: Math.ceil(IDEMPOTENCY_LEASE_MS / 1000) }
    );
  }
}

function sendIdempotentReplay(
  res: VercelResponse,
  replay: { status: number; body: Record<string, unknown> }
): void {
  res.setHeader('Idempotent-Replay', 'true');
  res.status(replay.status).json(replay.body);
}

async function completeIdempotency(
  reservation: IdempotencyReservation,
  status: number,
  body: Record<string, unknown>
): Promise<void> {
  if (!reservation.ref || !reservation.updateTime) return;
  const now = Date.now();
  // Precondition: se o lease venceu e outra requisição tomou a chave,
  // esta conclusão tardia não sobrescreve a reserva dela.
  await reservation.ref
    .update(
      {
        status,
        body,
        completedAt: Timestamp.fromMillis(now),
        leaseExpiresAt: FieldValue.delete(),
        expiresAt: Timestamp.fromMillis(now + IDEMPOTENCY_TTL_MS),
      },
      { lastUpdateTime: reservation.updateTime }
    )
    .catch(() => undefined);
}

async function releaseIdempotency(reservation: IdempotencyReservation): Promise<void> {
  if (!reservation.ref || !reservation.updateTime) return;
  await reservation.ref
    .delete({ lastUpdateTime: reservation.updateTime })
    .catch(() => undefined);
}

async function handleListInvestments(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:read');

  const typeRaw = typeof req.query.type === 'string' ? req.query.type.trim() : '';
  let typeFilter: InvestmentType | null = null;
  if (typeRaw) {
    if (!(INVESTMENT_TYPES as readonly string[]).includes(typeRaw)) {
      throw new ApiError(
        400,
        'invalid-request',
        `"type" deve ser um de: ${INVESTMENT_TYPES.join(', ')}.`
      );
    }
    typeFilter = typeRaw as InvestmentType;
  }

  const tickerRaw = typeof req.query.ticker === 'string' ? req.query.ticker.trim() : '';
  const tickerFilter = tickerRaw ? normalizeTicker(tickerRaw) : '';
  if (tickerRaw && !tickerFilter) {
    throw new ApiError(400, 'invalid-request', '"ticker" inválido.');
  }

  // Recortes baratos (cota do Firestore):
  //  - ?summary=1: só ativos, sem operações nem posição (summary: null);
  //  - ?limit=&cursor=: página de ativos na ordem de hoje, operações só da
  //    página (summary passa a ser só da página: summaryScope "page");
  //  - ?type=/?ticker=: operações só dos ativos filtrados;
  //  - ?includeOperations=0: omite o array (posição continua calculada);
  //  - sem parâmetros: carteira completa, como antes.
  const summaryOnly = parseBooleanQueryParam(req.query.summary, 'summary', false);
  const includeOperations = parseBooleanQueryParam(
    req.query.includeOperations,
    'includeOperations',
    true
  );
  const limit = parseInvestmentsLimit(req.query.limit);
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : '';
  const cursor = cursorRaw ? decodeInvestmentsCursor(cursorRaw) : null;
  const paginated = limit !== null || cursor !== null;
  const pageLimit = limit ?? 50;

  // Ativos são poucos (~dezenas); quem estoura a cota são as operações.
  // Por isso os ativos vêm todos (ordenação/filtro em memória, como hoje) e
  // as operações só do recorte final.
  const { assets: allAssets, docsRead: assetDocsRead } = await loadUserAssets(db, auth.uid, {
    typeFilter,
    summaryOnly,
  });
  let filteredAssets = allAssets;
  if (typeFilter) filteredAssets = filteredAssets.filter((asset) => asset.type === typeFilter);
  if (tickerFilter) {
    filteredAssets = filteredAssets.filter(
      (asset) => normalizeTicker(asset.ticker || '') === tickerFilter
    );
  }
  const sortedAssets = [...filteredAssets].sort(compareInvestmentOrder);
  const totalCount = sortedAssets.length;

  const { page: pageAssets, hasMore, nextCursor } = paginated
    ? paginateInvestments(sortedAssets, pageLimit, cursor)
    : { page: sortedAssets, hasMore: false, nextCursor: null };

  if (summaryOnly) {
    const countsByType = INVESTMENT_TYPE_ORDER.map((type) => ({
      type,
      label: INVESTMENT_TYPE_LABELS[type] || type,
      count: sortedAssets.filter((asset) => asset.type === type).length,
    })).filter((entry) => entry.count > 0);
    logApiUsage(
      'GET /investments?summary=1',
      { estimatedReads: assetDocsRead, estimatedWrites: 0 },
      { assets: pageAssets.length }
    );
    ok(res, 200, {
      valuationDate: todayIsoSP(),
      count: pageAssets.length,
      totalCount,
      hasMore,
      nextCursor,
      usage: { estimatedReads: assetDocsRead, estimatedWrites: 0 },
      // Sem operações não há posição para somar: summary financeiro é null
      // e countsByType cobre o recorte filtrado inteiro (não só a página).
      summary: null,
      countsByType,
      investments: pageAssets.map((asset) => serializeBasicInvestment(asset)),
      warnings: [],
    });
    return;
  }

  const { operations, docsRead: operationDocsRead } = await loadOperationsForAssets(
    db,
    auth.uid,
    pageAssets.map((asset) => asset.id)
  );
  const evaluation = await safeEvaluateInvestments(pageAssets, operations);

  const opsByAsset = new Map<string, OperationRecord[]>();
  for (const op of operations) {
    const list = opsByAsset.get(op.investmentId) || [];
    list.push(op);
    opsByAsset.set(op.investmentId, list);
  }

  const investments = pageAssets.map((asset) => {
    const ops = opsByAsset.get(asset.id) || [];
    const metrics =
      evaluation.metricsByAsset.get(asset.id) ||
      computeAssetMetrics(asset, ops, null, {});
    return serializeInvestment(
      asset,
      ops,
      metrics,
      evaluation.marketByAsset.get(asset.id),
      includeOperations
    );
  });

  const summary = serializePortfolioSummary(
    summarizePortfolio(pageAssets, evaluation.metricsByAsset),
    pageAssets
  );

  logApiUsage(
    'GET /investments',
    { estimatedReads: assetDocsRead + operationDocsRead, estimatedWrites: 0 },
    { assets: pageAssets.length, operations: operations.length, paginated: paginated ? 1 : 0 }
  );
  ok(res, 200, {
    valuationDate: todayIsoSP(),
    count: investments.length,
    totalCount,
    hasMore,
    nextCursor,
    usage: {
      estimatedReads: assetDocsRead + operationDocsRead,
      estimatedWrites: 0,
      readBudget: API_QUOTA_BUDGETS.operationsLoad,
    },
    // Paginando, o resumo financeiro cobre só a página entregue; sem
    // paginação cobre o recorte filtrado inteiro (comportamento de hoje).
    summaryScope: paginated ? 'page' : 'all',
    summary,
    investments,
    warnings: evaluation.warnings,
  });
}

async function handleGetInvestment(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:read');
  const asset = await loadOwnedInvestment(db, auth.uid, id);
  const operations = await loadAssetOperations(db, auth.uid, id);
  const detail = await buildInvestmentDetail(asset, operations);
  ok(res, 200, {
    valuationDate: todayIsoSP(),
    investment: detail.investment,
    warnings: detail.warnings,
  });
}

async function handleCreateInvestment(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:write');
  const body = readBody(req);
  const reservation = await reserveIdempotency(db, auth, req, 'POST /investments', body);
  if (reservation.replay) {
    sendIdempotentReplay(res, reservation.replay);
    return;
  }

  try {
    const name = readString(body, 'name', { min: 1, max: 120, required: true });
    const nicknameParsed = validateNicknameInput(body, false);
    if (nicknameParsed.ok === false) {
      throw new ApiError(400, 'invalid-request', nicknameParsed.message);
    }
    const nickname = nicknameParsed.value.value;
    if (!hasOwnField(body, 'type')) {
      throw new ApiError(400, 'invalid-request', 'O campo "type" é obrigatório.');
    }
    const type = parseInvestmentTypeField(body.type);
    const isTicker = isTickerInvestment(type);
    const isFund = type === 'fund';
    const isFixedIncome = type === 'fixed_income';

    let ticker: string | null = null;
    let fundCnpj: string | null = null;
    let fundSubclass: string | null = null;
    let fixedIncome: FixedIncomeConfig | null = null;
    let tesouro: TesouroBondRef | null = null;

    if (isTicker) ticker = parseTickerField(body.ticker, true);
    if (isFund) {
      fundCnpj = parseFundCnpjField(body.fundCnpj, true);
      fundSubclass = parseFundSubclassField(body.fundSubclass);
    }
    if (isFixedIncome) {
      const tesouroParsed = validateTesouroInput(body);
      if (tesouroParsed.ok === false) {
        throw new ApiError(400, 'invalid-request', tesouroParsed.message);
      }
      tesouro = tesouroParsed.value.value;
      if (tesouro) {
        // Tesouro: valor de mercado pelo PU oficial; fixedIncome opcional
        // (guardado se vier, mas a avaliação usa o PU).
        if (hasOwnField(body, 'fixedIncome') && body.fixedIncome !== null && body.fixedIncome !== undefined) {
          fixedIncome = parseFixedIncomeField(body.fixedIncome);
        }
      } else {
        if (!hasOwnField(body, 'fixedIncome') || body.fixedIncome === null || body.fixedIncome === undefined) {
          throw new ApiError(400, 'invalid-request', 'O campo "fixedIncome" é obrigatório para renda fixa.');
        }
        fixedIncome = parseFixedIncomeField(body.fixedIncome);
      }
    } else if (hasOwnField(body, 'tesouro') && body.tesouro !== null && body.tesouro !== undefined) {
      throw new ApiError(
        400,
        'invalid-request',
        'O campo "tesouro" só vale para investimentos do tipo "fixed_income".'
      );
    }

    const manualField = readManualValueField(body);
    const manualValue = isTicker ? null : manualField.provided ? manualField.value : null;
    const notesField = readNotesField(body);
    const externalId = readString(body, 'externalId', { max: 100, fallback: '' });

    if (externalId) {
      const dupSnap = await db
        .collection('investments')
        .where('userId', '==', auth.uid)
        .where('externalId', '==', externalId)
        .limit(5)
        .get();
      const dupDoc = dupSnap.docs.find((doc) => !isTombstoned(doc.data()));
      if (dupDoc) {
        const dupAsset = hydrateInvestment(dupDoc.id, dupDoc.data());
        const dupOps = await loadAssetOperations(db, auth.uid, dupDoc.id);
        const detail = await buildInvestmentDetail(dupAsset, dupOps);
        const responseBody = {
          ok: true,
          duplicate: true,
          investment: detail.investment,
          warnings: detail.warnings,
        };
        await completeIdempotency(reservation, 200, responseBody);
        res.status(200).json(responseBody);
        return;
      }
    }

    let initialDraft: OperationDraft | null = null;
    if (
      hasOwnField(body, 'initialOperation') &&
      body.initialOperation !== undefined &&
      body.initialOperation !== null
    ) {
      if (typeof body.initialOperation !== 'object' || Array.isArray(body.initialOperation)) {
        throw new ApiError(400, 'invalid-request', '"initialOperation" deve ser um objeto.');
      }
      const initialBody = body.initialOperation as Record<string, unknown>;
      const assetDraft = hydrateInvestment('__new__', {
        userId: auth.uid,
        name,
        type,
        ticker,
        fundCnpj,
        fundSubclass,
        fixedIncome,
        tesouro,
        manualValue,
      });
      initialDraft = await parseOperationDraft(assetDraft, null, initialBody, {
        defaultType: 'buy',
      });
      if (initialDraft.type !== 'buy') {
        throw new ApiError(400, 'invalid-request', 'A operação inicial deve ser do tipo "buy".');
      }
      await assertBrokerConfigured(db, auth.uid, initialBody, initialDraft.brokerId);
    }

    // `now` é só estimativa para a resposta local; updatedAt gravado é
    // o relógio do Firestore (watermark não depende da lambda).
    const now = Timestamp.now();
    const assetRef = db.collection('investments').doc();
    const assetData: DocumentData = {
      userId: auth.uid,
      name,
      type,
      createdAt: now,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (ticker) assetData.ticker = ticker;
    if (fundCnpj) assetData.fundCnpj = fundCnpj;
    if (fundSubclass) assetData.fundSubclass = fundSubclass;
    if (fixedIncome) assetData.fixedIncome = fixedIncome;
    if (tesouro) assetData.tesouro = tesouro;
    if (manualValue !== null) {
      assetData.manualValue = manualValue;
      assetData.manualValueAt = now;
    }
    if (nickname) assetData.nickname = nickname;
    if (notesField.value) assetData.notes = notesField.value;
    if (externalId) assetData.externalId = externalId;

    const asset = hydrateInvestment(assetRef.id, { ...assetData, updatedAt: now });
    const batch = db.batch();
    batch.set(assetRef, assetData);

    let initialOpRecord: OperationRecord | null = null;
    if (initialDraft) {
      const opRef = db.collection('investmentOperations').doc();
      const opData: DocumentData = {
        userId: auth.uid,
        investmentId: assetRef.id,
        type: initialDraft.type,
        date: Timestamp.fromDate(initialDraft.date),
        quantity: initialDraft.quantity,
        unitPrice: initialDraft.unitPrice,
        amount: initialDraft.amount,
        createdAt: now,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (initialDraft.quotaDate) opData.quotaDate = initialDraft.quotaDate;
      if (initialDraft.contractedRate != null) opData.contractedRate = initialDraft.contractedRate;
      if (initialDraft.brokerId) opData.brokerId = initialDraft.brokerId;
      batch.set(opRef, opData);
      initialOpRecord = hydrateOperation(opRef.id, { ...opData, updatedAt: now });
    }

    await batch.commit();

    const ops = initialOpRecord ? [initialOpRecord] : [];
    const detail = await buildInvestmentDetail(asset, ops);
    const responseBody: Record<string, unknown> = {
      ok: true,
      investment: detail.investment,
      warnings: detail.warnings,
    };
    if (initialOpRecord) responseBody.operation = serializeOperation(initialOpRecord);
    await completeIdempotency(reservation, 201, responseBody);
    res.status(201).json(responseBody);
  } catch (error) {
    await releaseIdempotency(reservation);
    throw error;
  }
}

/** Existe operação viva no ativo? Query com limit(1)+select, sem histórico. */
async function countLiveOperations(
  db: Firestore,
  uid: string,
  assetId: string
): Promise<number> {
  // Tombstones podem ocupar as primeiras posições: varre em blocos
  // curtos até achar uma viva ou acabar (orçamento de varredura).
  let cursor: QueryDocumentSnapshot | null = null;
  let scanned = 0;
  while (scanned < API_QUOTA_BUDGETS.operationsScanPerPage) {
    let pageQuery = db
      .collection('investmentOperations')
      .where('userId', '==', uid)
      .where('investmentId', '==', assetId)
      .orderBy('__name__')
      .select('deletedAt')
      .limit(100);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) return 0;
    scanned += page.size;
    if (page.docs.some((doc) => !isTombstoned(doc.data()))) return 1;
    cursor = page.docs[page.docs.length - 1];
    if (page.size < 100) return 0;
  }
  // Só tombstones no orçamento inteiro: trata como "tem operação"
  // (conservador para troca de tipo) em vez de varrer sem teto.
  return 1;
}

async function handleUpdateInvestment(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  const detail = parseBooleanQueryParam(req.query.detail, 'detail', true);
  const current = await loadOwnedInvestment(db, auth.uid, id);
  const body = readBody(req);
  const updates: DocumentData = {};
  const now = Timestamp.now();

  if (hasOwnField(body, 'name')) {
    updates.name = readString(body, 'name', { min: 1, max: 120, required: true });
  }
  const nicknameParsed = validateNicknameInput(body, true);
  if (nicknameParsed.ok === false) {
    throw new ApiError(400, 'invalid-request', nicknameParsed.message);
  }
  if (nicknameParsed.value.provided) {
    updates.nickname = nicknameParsed.value.value;
  }

  let nextType = current.type;
  if (hasOwnField(body, 'type')) {
    const requestedType = parseInvestmentTypeField(body.type);
    if (
      requestedType !== current.type &&
      (await countLiveOperations(db, auth.uid, id)) > 0
    ) {
      throw new ApiError(
        400,
        'invalid-request',
        'Não é possível alterar o tipo de um investimento que já possui operações.'
      );
    }
    nextType = requestedType;
  }
  const typeChanged = nextType !== current.type;

  if (isTickerInvestment(nextType)) {
    if (hasOwnField(body, 'ticker')) {
      updates.ticker = parseTickerField(body.ticker, true);
    } else if (typeChanged || !current.ticker) {
      if (!current.ticker) {
        throw new ApiError(
          400,
          'invalid-request',
          'O campo "ticker" é obrigatório para ações, FIIs e ETFs.'
        );
      }
      updates.ticker = parseTickerField(current.ticker, true);
    }
    updates.fundCnpj = null;
    updates.fundSubclass = null;
    updates.fixedIncome = null;
    updates.tesouro = null;
    updates.manualValue = null;
    updates.manualValueAt = null;
  } else if (nextType === 'fund') {
    const nextCnpj = hasOwnField(body, 'fundCnpj')
      ? parseFundCnpjField(body.fundCnpj, true)
      : parseFundCnpjField(current.fundCnpj, true);
    updates.ticker = null;
    updates.fixedIncome = null;
    updates.tesouro = null;
    updates.fundCnpj = nextCnpj;
    if (hasOwnField(body, 'fundSubclass')) {
      updates.fundSubclass = parseFundSubclassField(body.fundSubclass);
    } else if (typeChanged || normalizeCnpjDigits(current.fundCnpj) !== nextCnpj) {
      updates.fundSubclass = null;
    }
    if (hasOwnField(body, 'manualValue')) {
      const manual = readManualValueField(body);
      updates.manualValue = manual.value;
      updates.manualValueAt = manual.value === null ? null : now;
    }
  } else if (nextType === 'fixed_income') {
    const tesouroParsed = validateTesouroInput(body);
    if (tesouroParsed.ok === false) {
      throw new ApiError(400, 'invalid-request', tesouroParsed.message);
    }
    const nextTesouro: TesouroBondRef | null = tesouroParsed.value.provided
      ? tesouroParsed.value.value
      : isValidTesouroBondRef(current.tesouro)
        ? current.tesouro
        : null;
    let nextConfig: FixedIncomeConfig | null = null;
    if (hasOwnField(body, 'fixedIncome') && body.fixedIncome !== null && body.fixedIncome !== undefined) {
      nextConfig = parseFixedIncomeField(body.fixedIncome);
    } else if (isValidFixedIncomeConfig(current.fixedIncome)) {
      nextConfig = normalizeFixedIncomeConfig(current.fixedIncome);
    } else if (!nextTesouro) {
      throw new ApiError(400, 'invalid-request', 'O campo "fixedIncome" é obrigatório para renda fixa.');
    }
    updates.ticker = null;
    updates.fundCnpj = null;
    updates.fundSubclass = null;
    updates.fixedIncome = nextConfig;
    updates.tesouro = nextTesouro;
    if (hasOwnField(body, 'manualValue')) {
      const manual = readManualValueField(body);
      updates.manualValue = manual.value;
      updates.manualValueAt = manual.value === null ? null : now;
    }
  }

  if (hasOwnField(body, 'notes')) {
    updates.notes = readNotesField(body).value;
  }

  updates.updatedAt = FieldValue.serverTimestamp();
  const ref = db.collection('investments').doc(id);
  await ref.update(updates);
  const snap = await ref.get();
  const updatedAsset = hydrateInvestment(id, snap.data() || {});
  if (!detail) {
    // Sem detalhe: não lê o histórico só para montar a resposta.
    ok(res, 200, { investment: serializeBasicInvestment(updatedAsset), warnings: [] });
    return;
  }
  const operations = await loadAssetOperations(db, auth.uid, id);
  const detailResult = await buildInvestmentDetail(updatedAsset, operations);
  ok(res, 200, {
    investment: detailResult.investment,
    warnings: detailResult.warnings,
  });
}

async function handleDeleteInvestment(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:delete');
  const ref = db.collection('investments').doc(id);
  const snap = await ref.get();
  if (!snap.exists || (snap.data() || {}).userId !== auth.uid || isTombstoned(snap.data() || {})) {
    throw new ApiError(404, 'not-found', 'Investimento não encontrado.');
  }

  // Pré-contagem ANTES de escrever qualquer coisa: a varredura tem
  // teto (vivos + tombstones, que é o que ela leria). Acima do teto,
  // 413 sem tombstonar metade do histórico — exclua operações em
  // lotes ou expurgue tombstones antigos antes (mesma regra do
  // rename de categoria). Antes paginava sem teto total.
  const operationsQuery = db
    .collection('investmentOperations')
    .where('userId', '==', auth.uid)
    .where('investmentId', '==', id);
  const budget = API_QUOTA_BUDGETS.investmentDeleteOperations;
  const total = (await operationsQuery.count().get()).data().count;
  if (total > budget) {
    throw quotaBudgetError(
      'Excluir o investimento',
      budget,
      `São ${total} operações neste investimento (incluindo já excluídas); ` +
        'exclua operações em lotes ou expurgue tombstones antigos antes.',
      total
    );
  }

  // Coleta paginada por cursor dentro do teto (só ids vivos, memória
  // limitada ao orçamento) e só depois grava: se crescer entre a
  // pré-contagem e a varredura e passar do teto, aborta sem escrever.
  // Falha no meio da gravação deixa o ativo vivo e repetir a exclusão
  // retoma de onde parou (operação já tombstone é pulada).
  const liveRefs: Array<QueryDocumentSnapshot['ref']> = [];
  let scanned = 0;
  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    const pageSize = Math.min(400, budget - scanned);
    if (pageSize <= 0) {
      if (scanned < total) {
        throw quotaBudgetError(
          'Excluir o investimento',
          budget,
          'O histórico cresceu durante a exclusão; tente de novo ou exclua operações em lotes antes.',
          scanned
        );
      }
      break;
    }
    let pageQuery = operationsQuery
      .orderBy('__name__')
      .select('deletedAt')
      .limit(pageSize);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;
    scanned += page.size;
    for (const doc of page.docs) {
      if (!isTombstoned(doc.data())) liveRefs.push(doc.ref);
    }
    if (page.size < pageSize) break;
    if (scanned >= budget && scanned < total) {
      throw quotaBudgetError(
        'Excluir o investimento',
        budget,
        'O histórico cresceu durante a exclusão; tente de novo ou exclua operações em lotes antes.',
        scanned
      );
    }
    cursor = page.docs[page.docs.length - 1];
  }

  let deletedOperations = 0;
  for (let i = 0; i < liveRefs.length; i += 400) {
    const batch = db.batch();
    for (const operationRef of liveRefs.slice(i, i + 400)) {
      batch.update(operationRef, {
        deletedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
    deletedOperations += Math.min(400, liveRefs.length - i);
  }
  await ref.update({
    deletedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  logApiUsage(
    'DELETE /investments/:id',
    // ativo + pré-contagem agregada + varredura paginada
    { estimatedReads: scanned + 2, estimatedWrites: deletedOperations + 1 },
    { deletedOperations }
  );
  ok(res, 200, { deleted: true, id, deletedOperations });
}

/**
 * Operações de um ativo, paginadas por (date, id) crescente.
 * Padrão 200/página (máx. 500): antes devolvia o histórico inteiro
 * numa leitura sem teto. Tombstones são pulados dentro do orçamento
 * de varredura da página, com o cursor avançando pela varredura.
 */
async function handleListInvestmentOperations(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:read');
  await loadOwnedInvestment(db, auth.uid, id);

  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.trunc(limitRaw), 1), 500)
    : 200;
  let startAfterValues: [Timestamp, string] | null = null;
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : '';
  if (cursorRaw) {
    try {
      const decoded = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8'));
      const ms = Number(decoded.ms);
      const cursorId = String(decoded.id || '');
      if (!Number.isFinite(ms) || !cursorId) throw new Error('cursor inválido');
      startAfterValues = [Timestamp.fromMillis(ms), cursorId];
    } catch {
      throw new ApiError(400, 'invalid-request', '"cursor" inválido.');
    }
  }

  const scanBudget = API_QUOTA_BUDGETS.operationsScanPerPage;
  const operations: OperationRecord[] = [];
  let cursorDoc: QueryDocumentSnapshot | null = null;
  let scanPosition: { ms: number; id: string } | null = null;
  let hasMore = false;
  let scanned = 0;

  while (operations.length < limit && scanned < scanBudget) {
    const pageSize = Math.min(300, scanBudget - scanned);
    let pageQuery = db
      .collection('investmentOperations')
      .where('userId', '==', auth.uid)
      .where('investmentId', '==', id)
      .orderBy('date')
      .orderBy('__name__');
    if (cursorDoc) pageQuery = pageQuery.startAfter(cursorDoc);
    else if (startAfterValues) {
      pageQuery = pageQuery.startAfter(startAfterValues[0], startAfterValues[1]);
    }
    const page = await pageQuery.limit(pageSize).get();
    if (page.empty) break;
    scanned += page.size;

    let stopped = false;
    for (const doc of page.docs) {
      const data = doc.data();
      const date = timestampToDate(data.date);
      scanPosition = { ms: date ? date.getTime() : 0, id: doc.id };
      if (isTombstoned(data)) continue;
      operations.push(hydrateOperation(doc.id, data));
      if (operations.length === limit) {
        hasMore =
          page.docs.indexOf(doc) < page.docs.length - 1 || page.size === pageSize;
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    cursorDoc = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
    if (scanned >= scanBudget) {
      hasMore = true;
      break;
    }
  }

  const nextCursor =
    hasMore && scanPosition
      ? Buffer.from(JSON.stringify(scanPosition), 'utf8').toString('base64url')
      : null;
  logApiUsage(
    'GET /investments/:id/operations',
    { estimatedReads: scanned + 1, estimatedWrites: 0 },
    { operations: operations.length, scanned }
  );
  ok(res, 200, {
    investmentId: id,
    count: operations.length,
    hasMore,
    nextCursor,
    scanned,
    usage: {
      estimatedReads: scanned + 1,
      estimatedWrites: 0,
      readBudget: scanBudget,
    },
    operations: operations.map((op) => serializeOperation(op)),
  });
}

/** Ativo + operação em um getAll (2 leituras, 1 round-trip). */
async function loadOwnedInvestmentAndOperation(
  db: Firestore,
  uid: string,
  id: string,
  operationId: string
): Promise<{ asset: InvestmentRecord; opRef: DocumentReference; rawOp: DocumentData }> {
  const assetRef = db.collection('investments').doc(id);
  const opRef = db.collection('investmentOperations').doc(operationId);
  const [assetSnap, opSnap] = await db.getAll(assetRef, opRef);
  const assetData = assetSnap.exists ? assetSnap.data() || {} : {};
  if (!assetSnap.exists || assetData.userId !== uid || isTombstoned(assetData)) {
    throw new ApiError(404, 'not-found', 'Investimento não encontrado.');
  }
  const rawOp = opSnap.exists ? opSnap.data() || {} : {};
  if (!opSnap.exists || rawOp.userId !== uid || rawOp.investmentId !== id || isTombstoned(rawOp)) {
    throw new ApiError(404, 'not-found', 'Operação não encontrada.');
  }
  return { asset: hydrateInvestment(assetSnap.id, assetData), opRef, rawOp };
}

async function handleGetInvestmentOperation(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  operationId: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:read');
  const { rawOp } = await loadOwnedInvestmentAndOperation(db, auth.uid, id, operationId);
  ok(res, 200, { operation: serializeOperation(hydrateOperation(operationId, rawOp)) });
}

async function handleCreateInvestmentOperation(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:write');
  // Resposta enxuta por padrão (operation + warnings, sem investment):
  // montar o detalhe exigia ler todas as operações do ativo. ?detail=1
  // mantém a resposta completa de antes.
  const detail = parseBooleanQueryParam(req.query.detail, 'detail', false);
  const body = readBody(req);
  const reservation = await reserveIdempotency(db, auth, req, `POST /investments/${id}/operations`, body);
  if (reservation.replay) {
    sendIdempotentReplay(res, reservation.replay);
    return;
  }

  const usage: ApiUsageEstimate = {
    estimatedReads: reservation.ref ? 1 : 0,
    estimatedWrites: reservation.ref ? 2 : 0,
  };

  try {
    const asset = await loadOwnedInvestment(db, auth.uid, id);
    usage.estimatedReads += 1;
    const externalId = readString(body, 'externalId', { max: 100, fallback: '' });

    // Operações do ativo só quando necessárias: validação de venda/ajuste
    // ou detalhe completo pedido. Compra/provento/opção/evento corporativo
    // não leem o histórico.
    let existingOps: OperationRecord[] | null = null;
    const loadOps = async (): Promise<OperationRecord[]> => {
      if (!existingOps) {
        const loaded = await loadOperationsForAssets(db, auth.uid, [id]);
        existingOps = loaded.operations;
        usage.estimatedReads += loaded.docsRead;
      }
      return existingOps;
    };

    const respondDuplicate = async (duplicate: OperationRecord): Promise<void> => {
      const responseBody: Record<string, unknown> = {
        ok: true,
        duplicate: true,
        operation: serializeOperation(duplicate),
        warnings: [],
      };
      if (detail) {
        const detailResult = await buildInvestmentDetail(asset, await loadOps());
        responseBody.investment = detailResult.investment;
        responseBody.warnings = detailResult.warnings;
      }
      logApiUsage('POST /investments/:id/operations', usage, { duplicate: 1, detail: detail ? 1 : 0 });
      await completeIdempotency(reservation, 200, responseBody);
      res.status(200).json(responseBody);
    };

    let tombstonedDeterministicIds = new Map<string, Timestamp>();
    if (externalId) {
      // Dedup pontual (userId+investmentId+externalId), sem varrer o ativo.
      const lookup = await findOperationByExternalId(db, auth.uid, id, externalId);
      usage.estimatedReads += lookup.docsRead;
      tombstonedDeterministicIds = lookup.tombstonedDeterministicIds;
      const duplicate = lookup.liveByKey.get(operationDedupKey(id, externalId));
      if (duplicate) {
        await respondDuplicate(duplicate);
        return;
      }
    }

    const rawType = typeof body.type === 'string' ? body.type : 'buy';
    const needsOps = detail || rawType === 'sell' || rawType === 'adjust';
    const opsForDraft = needsOps ? await loadOps() : [];

    const draft = await parseOperationDraft(asset, null, body, {
      defaultType: 'buy',
      operations: opsForDraft,
    });
    if (draft.brokerId && hasOwnField(body, 'brokerId') && body.brokerId === draft.brokerId) {
      usage.estimatedReads += 1;
    }
    await assertBrokerConfigured(db, auth.uid, body, draft.brokerId);
    await assertSellAllowed(asset, opsForDraft, null, draft);

    const now = Timestamp.now();
    const opRef = externalId
      ? db
          .collection('investmentOperations')
          .doc(deterministicOperationId(auth.uid, id, externalId))
      : db.collection('investmentOperations').doc();
    const opData = buildOperationCreateData(auth.uid, id, draft, body, externalId, now);

    const writeOperation = async (
      resurrectAt: Timestamp | null
    ): Promise<void> => {
      const batch = db.batch();
      // create() não sobrescreve: corrida com o mesmo externalId cai no
      // already-exists e vira duplicate abaixo. Ressurreição de tombstone
      // usa update com precondition lastUpdateTime: se outra requisição
      // ressuscitou antes, falha FAILED_PRECONDITION em vez de sobrescrever.
      if (resurrectAt) {
        batch.update(
          opRef,
          { ...opData, deletedAt: FieldValue.delete() },
          { lastUpdateTime: resurrectAt }
        );
      } else batch.create(opRef, opData);
      // Ajuste de posição substitui o valor manual do investimento.
      if (draft.clearManualValue) {
        batch.update(db.collection('investments').doc(id), {
          manualValue: null,
          manualValueAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      await batch.commit();
      usage.estimatedWrites += draft.clearManualValue ? 2 : 1;
    };

    try {
      await writeOperation(tombstonedDeterministicIds.get(opRef.id) ?? null);
    } catch (error) {
      if (!externalId || !(isAlreadyExistsError(error) || isPreconditionError(error))) throw error;
      // Outra requisição gravou o mesmo externalId entre o dedup e o
      // create: devolve a operação dela como duplicate, sem duplicar.
      const snap = await opRef.get();
      usage.estimatedReads += 1;
      const data = snap.exists ? snap.data() || {} : {};
      if (
        snap.exists &&
        data.userId === auth.uid &&
        data.investmentId === id &&
        data.externalId === externalId &&
        !isTombstoned(data)
      ) {
        await respondDuplicate(hydrateOperation(snap.id, data));
        return;
      }
      if (snap.exists && snap.updateTime && isTombstoned(data) && data.userId === auth.uid) {
        await writeOperation(snap.updateTime);
      } else {
        throw new ApiError(
          409,
          'duplicate-operation',
          'Já existe uma operação com este externalId neste investimento.'
        );
      }
    }

    const opRecord = hydrateOperation(opRef.id, { ...opData, updatedAt: now });
    const responseBody: Record<string, unknown> = {
      ok: true,
      operation: serializeOperation(opRecord),
      warnings: [],
    };
    if (detail) {
      const detailResult = await buildInvestmentDetail(asset, [...opsForDraft, opRecord]);
      responseBody.investment = detailResult.investment;
      responseBody.warnings = detailResult.warnings;
    }
    logApiUsage('POST /investments/:id/operations', usage, { created: 1, detail: detail ? 1 : 0 });
    await completeIdempotency(reservation, 201, responseBody);
    res.status(201).json(responseBody);
  } catch (error) {
    await releaseIdempotency(reservation);
    throw error;
  }
}

interface BatchOperationResult {
  index: number;
  investmentId: string;
  externalId: string | null;
  status: 'created' | 'duplicate';
  operationId: string;
}

/**
 * POST /investments/operations:batch — até 400 operações numa requisição.
 *
 * Pensado para importação (ex.: opções da B3) sem estourar a cota nem o
 * rate limit: ativos distintos via getAll, dedup por externalId em queries
 * `in` de 30, userSettings lido 1x para brokerId, operações existentes só
 * dos ativos com venda/ajuste (validação sequencial em memória, na ordem
 * do lote) e um writeBatch (fatiado só se passar de 450 escritas com os
 * updates de ajuste). Validação é tudo-ou-nada: item inválido aborta o
 * lote inteiro sem gravar nada; duplicados (já gravados ou repetidos no
 * lote) são pulados e contados, não são erro.
 */
async function handleCreateInvestmentOperationsBatch(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:write');
  const body = readBody(req, MAX_BATCH_BODY_BYTES);
  const items = parseBatchOperations(body);
  const budget = parseQuotaBudget(body, {
    maxEstimatedReads: API_QUOTA_BUDGETS.operationsBatchCreateReads,
    maxEstimatedWrites: API_QUOTA_BUDGETS.operationsBatchCreateWrites,
  });
  const hasIdempotencyKey = Boolean(
    req.headers['idempotency-key'] || req.headers['Idempotency-Key']
  );
  // Pré-voo do orçamento da tarefa: estimativa mínima (ativos distintos
  // + dedup dos externalIds + escritas do lote) já acima do teto aborta
  // sem ler nada. Dedup/histórico reais são conferidos antes do commit.
  assertWithinQuotaBudget(
    {
      estimatedReads:
        (hasIdempotencyKey ? 1 : 0) +
        new Set(items.map((item) => item.investmentId)).size +
        items.filter((item) => item.externalId).length,
      // Escritas: limite inferior (duplicados não escrevem); a
      // conferência autoritativa é a final, antes do commit.
      estimatedWrites: hasIdempotencyKey ? 2 : 0,
    },
    budget,
    'Criar operações em lote'
  );
  const reservation = await reserveIdempotency(db, auth, req, 'POST /investments/operations:batch', body);
  if (reservation.replay) {
    sendIdempotentReplay(res, reservation.replay);
    return;
  }

  const usage: ApiUsageEstimate = {
    estimatedReads: reservation.ref ? 1 : 0,
    estimatedWrites: reservation.ref ? 2 : 0,
  };
  // Ids já commitados numa tentativa anterior (retry por corrida de
  // create): na revalidação eles contam como created, não duplicate.
  const committedOperationIds = new Set<string>();
  // Id atribuído a cada item (inclusive sem externalId): no retry por
  // corrida, item já commitado num chunk anterior é reconhecido pelo id
  // em vez de ser recriado com id novo.
  const assignedOperationIds = new Map<number, string>();

  try {
    const distinctAssetIds = [...new Set(items.map((item) => item.investmentId))];
    const assetSnaps = await db.getAll(
      ...distinctAssetIds.map((assetId) => db.collection('investments').doc(assetId))
    );
    usage.estimatedReads += distinctAssetIds.length;
    const assetsById = new Map<string, InvestmentRecord>();
    for (const snap of assetSnaps) {
      const data = snap.exists ? snap.data() || {} : {};
      if (!snap.exists || data.userId !== auth.uid || isTombstoned(data)) {
        const firstIndex = items.find((item) => item.investmentId === snap.id)?.index ?? 0;
        throw new ApiError(
          404,
          'not-found',
          `operations[${firstIndex}].investmentId não encontrado.`
        );
      }
      assetsById.set(snap.id, hydrateInvestment(snap.id, data));
    }

    const wrapItemError = (index: number, error: unknown): unknown => {
      if (error instanceof ApiError) {
        return new ApiError(
          error.status,
          error.code,
          `operations[${index}]: ${error.message}`,
          error.details
        );
      }
      return error;
    };

    const attemptBatch = async (): Promise<BatchOperationResult[]> => {
      const pairs = items
        .filter((item) => item.externalId)
        .map((item) => ({ investmentId: item.investmentId, externalId: item.externalId }));
      // Dedup e histórico limitados pelo orçamento restante da tarefa:
      // estourar aborta 413 antes de queimar leitura além do pedido.
      const brokerReadReserve = items.some(
        (item) =>
          hasOwnField(item.body, 'brokerId') &&
          item.body.brokerId !== null &&
          item.body.brokerId !== undefined
      )
        ? 1
        : 0;
      const remainingReads = () =>
        budget.maxEstimatedReads - usage.estimatedReads - brokerReadReserve;
      const lookup =
        pairs.length > 0
          ? await findOperationsByExternalIds(
              db,
              auth.uid,
              pairs,
              Math.max(0, remainingReads())
            )
          : {
              liveByKey: new Map<string, OperationRecord>(),
              tombstonedDeterministicIds: new Map<string, Timestamp>(),
              docsRead: 0,
            };
      usage.estimatedReads += lookup.docsRead;

      const results: Array<BatchOperationResult | null> = items.map(() => null);
      const firstIndexByKey = new Map<string, number>();
      const pending: BatchOperationInput[] = [];
      for (const item of items) {
        const assignedId = assignedOperationIds.get(item.index);
        if (assignedId && committedOperationIds.has(assignedId)) {
          results[item.index] = {
            index: item.index,
            investmentId: item.investmentId,
            externalId: item.externalId || null,
            status: 'created',
            operationId: assignedId,
          };
          continue;
        }
        if (item.externalId) {
          const key = operationDedupKey(item.investmentId, item.externalId);
          const existing = lookup.liveByKey.get(key);
          if (existing) {
            results[item.index] = {
              index: item.index,
              investmentId: item.investmentId,
              externalId: item.externalId,
              status: committedOperationIds.has(existing.id) ? 'created' : 'duplicate',
              operationId: existing.id,
            };
            continue;
          }
          if (firstIndexByKey.has(key)) {
            results[item.index] = {
              index: item.index,
              investmentId: item.investmentId,
              externalId: item.externalId,
              status: 'duplicate',
              operationId: deterministicOperationId(auth.uid, item.investmentId, item.externalId),
            };
            continue;
          }
          firstIndexByKey.set(key, item.index);
        }
        pending.push(item);
      }

      // Histórico só dos ativos com venda/ajuste pendente; compra, provento,
      // opção e evento corporativo não leem operações existentes.
      const needOpsAssetIds = [
        ...new Set(
          pending
            .filter((item) => item.body.type === 'sell' || item.body.type === 'adjust')
            .map((item) => item.investmentId)
        ),
      ];
      const opsByAsset = new Map<string, OperationRecord[]>();
      for (const assetId of needOpsAssetIds) opsByAsset.set(assetId, []);
      if (needOpsAssetIds.length > 0) {
        if (remainingReads() < 1) {
          throw quotaBudgetError(
            'Carregar histórico para validar o lote',
            budget.maxEstimatedReads,
            'Fatie o lote ou aumente quotaBudget.maxEstimatedReads dentro do teto da rota.',
            usage.estimatedReads
          );
        }
        const loaded = await loadOperationsForAssets(
          db,
          auth.uid,
          needOpsAssetIds,
          remainingReads()
        );
        usage.estimatedReads += loaded.docsRead;
        for (const op of loaded.operations) {
          opsByAsset.get(op.investmentId)?.push(op);
        }
      }

      const now = Timestamp.now();
      const prepared: Array<{
        item: BatchOperationInput;
        draft: OperationDraft;
        opId: string;
        opData: DocumentData;
      }> = [];

      // Sequencial na ordem do lote: cada operação preparada entra na lista
      // em memória do ativo, então compra→venda e ajustes enxergam o que
      // veio antes no mesmo lote.
      for (const item of pending) {
        const asset = assetsById.get(item.investmentId) as InvestmentRecord;
        if (!opsByAsset.has(item.investmentId)) opsByAsset.set(item.investmentId, []);
        const ops = opsByAsset.get(item.investmentId) as OperationRecord[];
        let draft: OperationDraft;
        try {
          draft = await parseOperationDraft(asset, null, item.body, {
            defaultType: 'buy',
            operations: ops,
          });
          await assertSellAllowed(asset, ops, null, draft);
        } catch (error) {
          throw wrapItemError(item.index, error);
        }
        const opId =
          assignedOperationIds.get(item.index) ??
          (item.externalId
            ? deterministicOperationId(auth.uid, item.investmentId, item.externalId)
            : db.collection('investmentOperations').doc().id);
        assignedOperationIds.set(item.index, opId);
        const opData = buildOperationCreateData(
          auth.uid,
          item.investmentId,
          draft,
          item.body,
          item.externalId,
          now
        );
        prepared.push({ item, draft, opId, opData });
        ops.push(hydrateOperation(opId, { ...opData, updatedAt: now }));
        results[item.index] = {
          index: item.index,
          investmentId: item.investmentId,
          externalId: item.externalId || null,
          status: 'created',
          operationId: opId,
        };
      }

      // brokerId configurado: userSettings lido uma única vez para o lote.
      const explicitBrokerIds = new Set<string>();
      for (const entry of prepared) {
        if (
          entry.draft.brokerId &&
          hasOwnField(entry.item.body, 'brokerId') &&
          entry.item.body.brokerId === entry.draft.brokerId
        ) {
          explicitBrokerIds.add(entry.draft.brokerId);
        }
      }
      if (explicitBrokerIds.size > 0) {
        const brokers = await loadConfiguredBrokers(db, auth.uid);
        usage.estimatedReads += 1;
        assertBrokerIdsConfigured(brokers, explicitBrokerIds);
      }

      const writeOps: Array<{
        kind: 'create' | 'resurrect' | 'update';
        ref: DocumentReference;
        data: DocumentData;
        operationId?: string;
        lastUpdateTime?: Timestamp;
      }> = prepared.map((entry) => {
        const resurrectAt = lookup.tombstonedDeterministicIds.get(entry.opId);
        return {
          kind: resurrectAt ? ('resurrect' as const) : ('create' as const),
          ref: db.collection('investmentOperations').doc(entry.opId),
          data: entry.opData,
          operationId: entry.opId,
          lastUpdateTime: resurrectAt,
        };
      });
      const clearManualAssetIds = [
        ...new Set(
          prepared
            .filter((entry) => entry.draft.clearManualValue)
            .map((entry) => entry.item.investmentId)
        ),
      ];
      for (const assetId of clearManualAssetIds) {
        writeOps.push({
          kind: 'update',
          ref: db.collection('investments').doc(assetId),
          data: {
            manualValue: null,
            manualValueAt: null,
            updatedAt: FieldValue.serverTimestamp(),
          },
        });
      }

      // Orçamento da tarefa conferido com a estimativa real (dedup +
      // histórico já lidos) antes de qualquer escrita do lote. No retry
      // após chunk já commitado, terminar o lote vale mais que abortar
      // no meio com gravação parcial.
      if (committedOperationIds.size === 0) assertWithinQuotaBudget(
        {
          estimatedReads: usage.estimatedReads,
          estimatedWrites: usage.estimatedWrites + writeOps.length,
        },
        budget,
        'Criar operações em lote'
      );

      // writeBatch único no caso normal (≤400 operações); fatia em 450 só
      // quando updates de ajuste empurram o total para perto do limite de
      // 500 escritas por batch do Firestore.
      for (const chunk of chunkArray(writeOps, 450)) {
        const batch = db.batch();
        for (const writeOp of chunk) {
          if (writeOp.kind === 'create') batch.create(writeOp.ref, writeOp.data);
          else if (writeOp.kind === 'resurrect') {
            // Precondition: corrida de ressurreição falha e revalida como
            // duplicate, sem sobrescrever a operação vencedora.
            batch.update(
              writeOp.ref,
              { ...writeOp.data, deletedAt: FieldValue.delete() },
              { lastUpdateTime: writeOp.lastUpdateTime }
            );
          } else batch.update(writeOp.ref, writeOp.data);
        }
        await batch.commit();
        usage.estimatedWrites += chunk.length;
        for (const writeOp of chunk) {
          if (writeOp.operationId) committedOperationIds.add(writeOp.operationId);
        }
      }

      return results as BatchOperationResult[];
    };

    let results: BatchOperationResult[];
    try {
      results = await attemptBatch();
    } catch (error) {
      // Corrida: outra requisição gravou um externalId do lote entre o
      // dedup e o create. Revalida uma vez — o conflitante vira duplicate
      // e o resto grava, em vez de o lote inteiro falhar para o cliente.
      if (!(isAlreadyExistsError(error) || isPreconditionError(error))) throw error;
      results = await attemptBatch();
    }

    const createdIds = results
      .filter((result) => result.status === 'created')
      .map((result) => result.operationId);
    const duplicateIds = results
      .filter((result) => result.status === 'duplicate')
      .map((result) => result.operationId);
    const responseBody: Record<string, unknown> = {
      ok: true,
      total: results.length,
      created: createdIds.length,
      duplicates: duplicateIds.length,
      createdIds,
      duplicateIds,
      results,
      usage: { ...usage },
      quotaBudget: {
        ...budget,
        remainingEstimatedReads: budget.maxEstimatedReads - usage.estimatedReads,
        remainingEstimatedWrites: budget.maxEstimatedWrites - usage.estimatedWrites,
      },
      warnings: [],
    };
    const status = createdIds.length > 0 ? 201 : 200;
    logApiUsage('POST /investments/operations:batch', usage, {
      total: results.length,
      created: createdIds.length,
      duplicates: duplicateIds.length,
    });
    await completeIdempotency(reservation, status, responseBody);
    res.status(status).json(responseBody);
  } catch (error) {
    await releaseIdempotency(reservation);
    throw error;
  }
}

/** Campos gravados no PATCH de operação (exportado para teste do handler). */
export function buildOperationUpdates(draft: OperationDraft): DocumentData {
  const updates: DocumentData = {
    type: draft.type,
    quantity: draft.quantity,
    unitPrice: draft.unitPrice,
    amount: draft.amount,
    quotaDate: draft.quotaDate,
    contractedRate: draft.contractedRate ?? null,
    adjustMode: draft.adjustMode ?? null,
    // Converter de/para provento limpa/preenche o tipo; sem isto o PATCH
    // mantinha o incomeKind antigo (ou nenhum) no documento.
    incomeKind: draft.type === 'income' ? draft.incomeKind ?? 'other' : null,
    corporateKind: draft.type === 'corporate' ? draft.corporateKind ?? 'bonus' : null,
    derivativeKind: draft.type === 'derivative' ? 'option' : null,
    derivativeCode: draft.type === 'derivative' ? draft.derivativeCode ?? null : null,
    derivativeSide: draft.type === 'derivative' ? draft.derivativeSide ?? null : null,
    optionType: draft.type === 'derivative' ? draft.optionType ?? null : null,
    derivativeExpiry: draft.type === 'derivative' ? draft.derivativeExpiry ?? null : null,
    derivativeUnderlying:
      draft.type === 'derivative' ? draft.derivativeUnderlying ?? null : null,
    derivativeExerciseCode: draft.derivativeExerciseCode ?? null,
    brokerId: draft.brokerId ?? null,
    correctionValue: draft.correctionValue ?? null,
    correctionQuantity: draft.correctionQuantity ?? null,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (draft.dateProvided) updates.date = Timestamp.fromDate(draft.date);
  return updates;
}

interface BatchUpdateResult {
  index: number;
  investmentId: string;
  operationId: string;
  status: 'updated' | 'unchanged';
}

/**
 * POST /investments/operations:batch-update — até 400 edições numa
 * requisição, tudo-ou-nada, num único writeBatch atômico.
 *
 * Nasceu do vínculo de corretoras em massa: 723 PATCHes individuais
 * liam ativo+operação+configurações por chamada e queimaram a cota
 * diária. Aqui: ativos e operações via getAll (1 leitura por documento,
 * sem varredura), configurações 1x se houver brokerId, histórico só dos
 * ativos com venda/ajuste (validação sequencial em memória, na ordem do
 * lote) e precondition lastUpdateTime por operação — corrida com outra
 * edição falha o lote inteiro sem sobrescrever nada.
 *
 * Orçamento de cota: `quotaBudget` opcional no corpo. A estimativa
 * prévia aborta 413 antes de qualquer leitura; o histórico é carregado
 * com o orçamento restante como teto; e a estimativa final é conferida
 * antes do commit. Item já no estado desejado é `unchanged` e não
 * escreve — repetir o lote é seguro mesmo sem Idempotency-Key.
 */
async function handleUpdateInvestmentOperationsBatch(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  const body = readBody(req, MAX_BATCH_BODY_BYTES);
  const items = parseBatchUpdateOperations(body);
  const budget = parseQuotaBudget(body, {
    maxEstimatedReads: API_QUOTA_BUDGETS.operationsBatchUpdateReads,
    maxEstimatedWrites: API_QUOTA_BUDGETS.operationsBatchUpdateWrites,
  });
  const hasIdempotencyKey = Boolean(
    req.headers['idempotency-key'] || req.headers['Idempotency-Key']
  );
  // Pré-voo: estimativa mínima já acima do orçamento aborta sem ler nada.
  assertWithinQuotaBudget(
    estimateBatchUpdateUsage(items, hasIdempotencyKey),
    budget,
    'Atualizar operações em lote'
  );

  const reservation = await reserveIdempotency(
    db,
    auth,
    req,
    'POST /investments/operations:batch-update',
    body
  );
  if (reservation.replay) {
    sendIdempotentReplay(res, reservation.replay);
    return;
  }

  const usage: ApiUsageEstimate = {
    estimatedReads: reservation.ref ? 1 : 0,
    estimatedWrites: reservation.ref ? 2 : 0,
  };

  try {
    const distinctAssetIds = [...new Set(items.map((item) => item.investmentId))];
    const assetSnaps = await db.getAll(
      ...distinctAssetIds.map((assetId) => db.collection('investments').doc(assetId))
    );
    usage.estimatedReads += distinctAssetIds.length;
    const assetsById = new Map<string, InvestmentRecord>();
    for (const snap of assetSnaps) {
      const data = snap.exists ? snap.data() || {} : {};
      if (!snap.exists || data.userId !== auth.uid || isTombstoned(data)) {
        const firstIndex = items.find((item) => item.investmentId === snap.id)?.index ?? 0;
        throw new ApiError(
          404,
          'not-found',
          `operations[${firstIndex}].investmentId não encontrado.`
        );
      }
      assetsById.set(snap.id, hydrateInvestment(snap.id, data));
    }

    const opSnaps = await db.getAll(
      ...items.map((item) => db.collection('investmentOperations').doc(item.operationId))
    );
    usage.estimatedReads += items.length;
    const editingByIndex = new Map<number, OperationRecord>();
    const rawByIndex = new Map<number, DocumentData>();
    const updateTimeByIndex = new Map<number, Timestamp>();
    items.forEach((item, position) => {
      const snap = opSnaps[position];
      const data = snap.exists ? snap.data() || {} : {};
      if (
        !snap.exists ||
        data.userId !== auth.uid ||
        data.investmentId !== item.investmentId ||
        isTombstoned(data)
      ) {
        throw new ApiError(
          404,
          'not-found',
          `operations[${item.index}].operationId não encontrado neste ativo.`
        );
      }
      editingByIndex.set(item.index, hydrateOperation(snap.id, data));
      rawByIndex.set(item.index, data);
      updateTimeByIndex.set(item.index, snap.updateTime as Timestamp);
    });

    // Histórico só onde a validação precisa: venda/ajuste entrando ou
    // saindo. O teto da carga é o orçamento restante — estourar aborta
    // 413 antes de gravar, em vez de varrer o ativo inteiro.
    const needOpsAssetIds = [
      ...new Set(
        items
          .filter((item) => {
            const editing = editingByIndex.get(item.index) as OperationRecord;
            const effectiveType =
              typeof item.body.type === 'string' ? item.body.type : editing.type;
            return (
              effectiveType === 'sell' ||
              effectiveType === 'adjust' ||
              editing.type === 'sell' ||
              editing.type === 'adjust'
            );
          })
          .map((item) => item.investmentId)
      ),
    ];
    const opsByAsset = new Map<string, OperationRecord[]>();
    for (const assetId of distinctAssetIds) opsByAsset.set(assetId, []);
    if (needOpsAssetIds.length > 0) {
      const brokerReadReserve = items.some(
        (item) =>
          hasOwnField(item.body, 'brokerId') &&
          item.body.brokerId !== null &&
          item.body.brokerId !== undefined
      )
        ? 1
        : 0;
      const remainingReads =
        budget.maxEstimatedReads - usage.estimatedReads - brokerReadReserve;
      if (remainingReads < 1) {
        throw quotaBudgetError(
          'Carregar histórico para validar o lote',
          budget.maxEstimatedReads,
          'Fatie o lote ou aumente quotaBudget.maxEstimatedReads dentro do teto da rota.',
          usage.estimatedReads
        );
      }
      const loaded = await loadOperationsForAssets(
        db,
        auth.uid,
        needOpsAssetIds,
        remainingReads
      );
      usage.estimatedReads += loaded.docsRead;
      for (const op of loaded.operations) {
        opsByAsset.get(op.investmentId)?.push(op);
      }
    }

    const wrapItemError = (index: number, error: unknown): unknown => {
      if (error instanceof ApiError) {
        return new ApiError(
          error.status,
          error.code,
          `operations[${index}]: ${error.message}`,
          error.details
        );
      }
      return error;
    };

    const prepared: Array<{
      item: BatchUpdateOperationInput;
      draft: OperationDraft;
      updates: DocumentData;
      unchanged: boolean;
    }> = [];
    // Sequencial na ordem do lote: cada edição preparada substitui a
    // operação na lista em memória do ativo antes da próxima validação.
    for (const item of items) {
      const asset = assetsById.get(item.investmentId) as InvestmentRecord;
      const editing = editingByIndex.get(item.index) as OperationRecord;
      const ops = opsByAsset.get(item.investmentId) as OperationRecord[];
      let draft: OperationDraft;
      try {
        draft = await parseOperationDraft(asset, editing, item.body, { operations: ops });
        await assertSellAllowed(asset, ops, editing, draft);
      } catch (error) {
        throw wrapItemError(item.index, error);
      }
      const updates = buildOperationUpdates(draft);
      if (
        hasOwnField(item.body, 'source') &&
        item.body.source !== undefined &&
        item.body.source !== null
      ) {
        try {
          updates.source = parseSourceField(item.body, operationSource(editing));
        } catch (error) {
          throw wrapItemError(item.index, error);
        }
      }
      const unchanged = isOperationUpdateNoop(
        rawByIndex.get(item.index) as DocumentData,
        updates
      );
      prepared.push({ item, draft, updates, unchanged });
      const position = ops.findIndex((op) => op.id === editing.id);
      const updatedRecord = hydrateOperation(editing.id, {
        ...(rawByIndex.get(item.index) as DocumentData),
        ...updates,
        updatedAt: Timestamp.now(),
      });
      if (position >= 0) ops[position] = updatedRecord;
      else ops.push(updatedRecord);
    }

    // Estado final: venda editada no lote revalida contra o histórico já
    // com todas as edições (ex.: reduzir a compra depois da venda no
    // mesmo lote não deixa venda maior que a posição).
    for (const entry of prepared) {
      if (entry.draft.type !== 'sell') continue;
      const asset = assetsById.get(entry.item.investmentId) as InvestmentRecord;
      const ops = opsByAsset.get(entry.item.investmentId) as OperationRecord[];
      const editing = editingByIndex.get(entry.item.index) as OperationRecord;
      try {
        await assertSellAllowed(asset, ops, editing, entry.draft);
      } catch (error) {
        throw wrapItemError(entry.item.index, error);
      }
    }

    // brokerId explícito: configurações lidas uma única vez para o lote.
    const explicitBrokerIds = new Set<string>();
    for (const entry of prepared) {
      if (
        entry.draft.brokerId &&
        hasOwnField(entry.item.body, 'brokerId') &&
        entry.item.body.brokerId === entry.draft.brokerId
      ) {
        explicitBrokerIds.add(entry.draft.brokerId);
      }
    }
    if (explicitBrokerIds.size > 0) {
      const brokers = await loadConfiguredBrokers(db, auth.uid);
      usage.estimatedReads += 1;
      assertBrokerIdsConfigured(brokers, explicitBrokerIds);
    }

    const changed = prepared.filter((entry) => !entry.unchanged);
    const clearManualAssetIds = [
      ...new Set(
        changed
          .filter((entry) => entry.draft.clearManualValue)
          .map((entry) => entry.item.investmentId)
      ),
    ];
    usage.estimatedWrites += changed.length + clearManualAssetIds.length;
    // Conferência final antes do commit: nada gravado se passar do teto.
    assertWithinQuotaBudget(usage, budget, 'Atualizar operações em lote');

    if (changed.length > 0 || clearManualAssetIds.length > 0) {
      const batch = db.batch();
      for (const entry of changed) {
        batch.update(
          db.collection('investmentOperations').doc(entry.item.operationId),
          entry.updates,
          { lastUpdateTime: updateTimeByIndex.get(entry.item.index) as Timestamp }
        );
      }
      for (const assetId of clearManualAssetIds) {
        batch.update(db.collection('investments').doc(assetId), {
          manualValue: null,
          manualValueAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      try {
        await batch.commit();
      } catch (error) {
        // Precondition lastUpdateTime: outra edição venceu a corrida.
        // Lote atômico não gravou nada; 409 orienta reler e reenviar.
        if (isPreconditionError(error)) {
          throw new ApiError(
            409,
            'concurrent-update',
            'Uma operação do lote foi alterada ao mesmo tempo. Nada foi gravado; releia e reenvie o lote.'
          );
        }
        throw error;
      }
    }

    const results: BatchUpdateResult[] = prepared.map((entry) => ({
      index: entry.item.index,
      investmentId: entry.item.investmentId,
      operationId: entry.item.operationId,
      status: entry.unchanged ? 'unchanged' : 'updated',
    }));
    const updatedCount = results.filter((result) => result.status === 'updated').length;
    const responseBody: Record<string, unknown> = {
      ok: true,
      total: results.length,
      updated: updatedCount,
      unchanged: results.length - updatedCount,
      results,
      usage: { ...usage },
      quotaBudget: {
        ...budget,
        remainingEstimatedReads: budget.maxEstimatedReads - usage.estimatedReads,
        remainingEstimatedWrites: budget.maxEstimatedWrites - usage.estimatedWrites,
      },
      warnings: [],
    };
    logApiUsage('POST /investments/operations:batch-update', usage, {
      total: results.length,
      updated: updatedCount,
      unchanged: results.length - updatedCount,
    });
    await completeIdempotency(reservation, 200, responseBody);
    res.status(200).json(responseBody);
  } catch (error) {
    await releaseIdempotency(reservation);
    throw error;
  }
}

async function handleUpdateInvestmentOperation(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  operationId: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:update');
  // ?detail=0: resposta enxuta sem reler o histórico do ativo quando a
  // validação não precisa dele (mesma regra do POST de operação).
  const detail = parseBooleanQueryParam(req.query.detail, 'detail', true);
  const { asset, opRef, rawOp } = await loadOwnedInvestmentAndOperation(
    db,
    auth.uid,
    id,
    operationId
  );
  const editing = hydrateOperation(operationId, rawOp);
  const body = readBody(req);
  const effectiveType = typeof body.type === 'string' ? body.type : editing.type;
  const existingOps =
    detail || effectiveType === 'sell' || effectiveType === 'adjust'
      ? await loadAssetOperations(db, auth.uid, id)
      : [];
  const draft = await parseOperationDraft(asset, editing, body, { operations: existingOps });
  await assertBrokerConfigured(db, auth.uid, body, draft.brokerId);
  await assertSellAllowed(asset, existingOps, editing, draft);

  // Estimativa só para a resposta local; updatedAt gravado é do servidor.
  const now = Timestamp.now();
  const updates = buildOperationUpdates(draft);
  // Origem só muda se o PATCH pedir explicitamente.
  if (hasOwnField(body, 'source') && body.source !== undefined && body.source !== null) {
    updates.source = parseSourceField(body, operationSource(editing));
  }
  await opRef.update(updates);

  // Ajuste de posição substitui o valor manual do investimento.
  if (draft.clearManualValue) {
    await db
      .collection('investments')
      .doc(id)
      .update({
        manualValue: null,
        manualValueAt: null,
        updatedAt: FieldValue.serverTimestamp(),
      })
      .catch(() => undefined);
  }

  const updatedRecord = hydrateOperation(editing.id, {
    ...rawOp,
    ...updates,
    updatedAt: now,
  });
  if (!detail) {
    ok(res, 200, { operation: serializeOperation(updatedRecord), warnings: [] });
    return;
  }
  const updatedOps = existingOps.map((op) => (op.id === editing.id ? updatedRecord : op));
  const detailResult = await buildInvestmentDetail(asset, updatedOps);
  ok(res, 200, {
    operation: serializeOperation(updatedRecord),
    investment: detailResult.investment,
    warnings: detailResult.warnings,
  });
}

async function handleDeleteInvestmentOperation(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  id: string,
  operationId: string,
  res: VercelResponse
): Promise<void> {
  requireScope(auth, 'investments:delete');
  const detail = parseBooleanQueryParam(req.query.detail, 'detail', true);
  const { asset, opRef } = await loadOwnedInvestmentAndOperation(
    db,
    auth.uid,
    id,
    operationId
  );

  // Histórico só para montar o detalhe da resposta; ?detail=0 exclui
  // com 2 leituras (ativo+operação) em vez de varrer o ativo.
  const existingOps = detail ? await loadAssetOperations(db, auth.uid, id) : [];
  await opRef.update({
    deletedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  if (!detail) {
    ok(res, 200, { deleted: true, id: operationId, investmentId: id, warnings: [] });
    return;
  }
  const remainingOps = existingOps.filter((op) => op.id !== operationId);
  const detailResult = await buildInvestmentDetail(asset, remainingOps);
  ok(res, 200, {
    deleted: true,
    id: operationId,
    investmentId: id,
    investment: detailResult.investment,
    warnings: detailResult.warnings,
  });
}

// ---------------------------------------------------------------------------
// Rotas: chaves de API (somente sessão)
// ---------------------------------------------------------------------------

function requireSession(auth: AuthInfo): void {
  if (auth.kind !== 'session') {
    throw new ApiError(403, 'session-required', 'Esta rota exige a sessão do app (não uma chave de API).');
  }
}

/**
 * Chaves do usuário, mais recentes primeiro, paginadas por
 * (createdAt, id). Revogadas acumulam para sempre; a listagem antiga
 * varria todas (inclusive salt/hash, que nem são exibidos).
 */
async function handleListKeys(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireSession(auth);
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.trunc(limitRaw), 1), 100)
    : 100;
  let startAfterValues: [Timestamp, string] | null = null;
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : '';
  if (cursorRaw) {
    try {
      const decoded = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8'));
      const ms = Number(decoded.ms);
      const cursorId = String(decoded.id || '');
      if (!Number.isFinite(ms) || !cursorId) throw new Error('cursor inválido');
      startAfterValues = [Timestamp.fromMillis(ms), cursorId];
    } catch {
      throw new ApiError(400, 'invalid-request', '"cursor" inválido.');
    }
  }

  let query = db
    .collection('apiKeys')
    .where('uid', '==', auth.uid)
    .orderBy('createdAt', 'desc')
    .orderBy('__name__', 'desc')
    .select('label', 'hint', 'scopes', 'revoked', 'createdAt', 'lastUsedAt');
  if (startAfterValues) query = query.startAfter(startAfterValues[0], startAfterValues[1]);
  const snap = await query.limit(limit + 1).get();
  const hasMore = snap.size > limit;
  const page = snap.docs.slice(0, limit);
  const keys = page.map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      label: data.label || '',
      hint: data.hint || '',
      scopes: Array.isArray(data.scopes) ? data.scopes : [],
      revoked: data.revoked === true,
      createdAt: tsToIso(data.createdAt),
      // Aproximado: último uso visto por esta instância ou o legado.
      lastUsedAt: knownLastUsedAt(doc.id, tsToIso(data.lastUsedAt)),
    };
  });
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? Buffer.from(
          JSON.stringify({
            ms: timestampMs(last.data().createdAt),
            id: last.id,
          }),
          'utf8'
        ).toString('base64url')
      : null;
  ok(res, 200, { keys, hasMore, nextCursor });
}

async function handleCreateKey(
  db: Firestore,
  auth: AuthInfo,
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  requireSession(auth);
  const body = readBody(req);

  const label = readString(body, 'label', { max: 60, min: 1, fallback: 'Bot' });

  let scopes: Scope[] = DEFAULT_SCOPES;
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes)) {
      throw new ApiError(400, 'invalid-request', '"scopes" deve ser uma lista.');
    }
    const requested = body.scopes.filter((s): s is Scope => ALL_SCOPES.includes(s as Scope));
    if (requested.length !== body.scopes.length) {
      throw new ApiError(400, 'invalid-request', 'Escopo inválido.', { allowed: ALL_SCOPES });
    }
    if (requested.length === 0) {
      throw new ApiError(400, 'invalid-request', 'Escolha pelo menos um escopo.');
    }
    scopes = Array.from(new Set(requested));
  }

  // Contagem agregada em vez de listar todas as chaves (revogadas
  // incluídas) só para contar as ativas.
  const activeCount = (
    await db
      .collection('apiKeys')
      .where('uid', '==', auth.uid)
      .where('revoked', '==', false)
      .count()
      .get()
  ).data().count;
  if (activeCount >= MAX_KEYS_PER_USER) {
    throw new ApiError(
      409,
      'key-limit-reached',
      `Limite de ${MAX_KEYS_PER_USER} chaves ativas. Revogue uma antes de criar outra.`
    );
  }

  const keyId = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const salt = randomBytes(16).toString('base64');
  const hash = scryptSync(secret, Buffer.from(salt, 'base64'), 64).toString('base64');
  const token = `vidi_${keyId}_${secret}`;
  forgetCachedApiKey(keyId);

  await db.collection('apiKeys').doc(keyId).set({
    uid: auth.uid,
    ownerEmail: (auth.email || '').toLowerCase(),
    label,
    hint: `vidi_${keyId}_…${secret.slice(-4)}`,
    salt,
    hash,
    scopes,
    revoked: false,
    limitPerMinute: DEFAULT_RATE_LIMIT,
    createdAt: Timestamp.now(),
    lastUsedAt: null,
  });

  res.status(201).json({
    ok: true,
    key: {
      id: keyId,
      label,
      hint: `vidi_${keyId}_…${secret.slice(-4)}`,
      scopes,
      createdAt: new Date().toISOString(),
    },
    token,
    warning: 'Guarde este token agora. Ele não será exibido novamente.',
  });
}

async function handleRevokeKey(
  db: Firestore,
  auth: AuthInfo,
  id: string,
  res: VercelResponse
): Promise<void> {
  requireSession(auth);
  const ref = db.collection('apiKeys').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'not-found', 'Chave não encontrada.');
  const data = snap.data() || {};
  if (data.uid !== auth.uid) throw new ApiError(404, 'not-found', 'Chave não encontrada.');

  await ref.set({ revoked: true, revokedAt: Timestamp.now() }, { merge: true });
  // Nesta instância a revogação vale já; nas demais, em até
  // AUTH_CACHE_TTL_MS (tradeoff em docs/api-quota.md).
  forgetCachedApiKey(id);
  ok(res, 200, { revoked: true, id });
}

/**
 * DELETE /admin/allowed-users/:email (só admin, sessão): sair da
 * whitelist revoga tudo — apaga allowed_users, revoga as chaves de API
 * do usuário e limpa as assinaturas de push. Antes era só deleteDoc no
 * cliente: chave e push seguiam vivos fora da whitelist.
 */
async function handleRemoveAllowedUser(
  db: Firestore,
  auth: AuthInfo,
  rawEmail: string,
  res: VercelResponse
): Promise<void> {
  requireSession(auth);
  if ((auth.email || '').toLowerCase() !== ADMIN_EMAIL) {
    throw new ApiError(403, 'not-allowed', 'Só o administrador gerencia a whitelist.');
  }
  const email = decodeURIComponent(rawEmail).trim().toLowerCase();
  if (!email.includes('@')) throw new ApiError(400, 'invalid-request', 'E-mail inválido.');
  if (email === ADMIN_EMAIL) {
    throw new ApiError(400, 'invalid-request', 'O administrador não sai da whitelist.');
  }
  const usersSnap = await db
    .collection('users')
    .where('email', '==', email)
    .limit(10)
    .get();
  const batch = db.batch();
  batch.delete(db.collection('allowed_users').doc(email));
  let revokedKeys = 0;
  let clearedPush = 0;
  for (const userDoc of usersSnap.docs) {
    if (userDoc.data()?.pushSubscriptions) {
      batch.update(userDoc.ref, { pushSubscriptions: null });
      clearedPush += 1;
    }
    const keysSnap = await db
      .collection('apiKeys')
      .where('uid', '==', userDoc.id)
      .where('revoked', '==', false)
      .limit(100)
      .get();
    for (const keyDoc of keysSnap.docs) {
      batch.update(keyDoc.ref, { revoked: true, revokedAt: Timestamp.now() });
      forgetCachedApiKey(keyDoc.id);
      revokedKeys += 1;
    }
  }
  ownerWhitelistCache.delete(email);
  await batch.commit();
  ok(res, 200, { removed: email, revokedKeys, clearedPush });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

function normalizePath(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string' && value.trim()) {
    return value.split('/').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Resolve o caminho depois de /api/v1.
 *
 * O rewrite do vercel.json pode entregar o restante em `__path`, e alguns
 * runtimes mantêm a URL original em `req.url`. Aceitamos os dois formatos.
 */
function resolvePath(req: VercelRequest): string[] {
  // `req.url` mantém o caminho original mesmo depois do rewrite.
  const pathname = String(req.url || '').split('?')[0] || '';
  const withoutBase = pathname.replace(/^\/api\/v1(?=\/|$)/, '');
  const fromUrl = normalizePath(withoutBase);
  if (fromUrl.length > 0) return fromUrl;

  // Fallback: rewrite pode entregar o restante em `__path`.
  for (const candidate of [req.query.__path, req.query.path]) {
    const parsed = normalizePath(candidate);
    if (parsed.length > 0) return parsed;
  }
  return [];
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyBaseHeaders(res);
  applyCors(res, firstHeader(req.headers.origin));

  if ((req.method || '').toUpperCase() === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const path = resolvePath(req);
    const method = (req.method || 'GET').toUpperCase();

    if (path.length === 0) {
      handleIndex(res);
      return;
    }

    if (path[0] === 'health') {
      ok(res, 200, { status: 'healthy', time: new Date().toISOString() });
      return;
    }

    const db = getDb();
    const auth = await authenticate(req, db);
    applyRateHeaders(res, auth.rate);

    const [resource, id] = path;

    if (resource === 'me' && method === 'GET') {
      await handleMe(db, auth, res);
      return;
    }

    if (resource === 'accounts') {
      if (method === 'GET' && !id) {
        await handleAccounts(db, auth, res);
        return;
      }
      if (method === 'POST' && !id) {
        await handleCreateAccount(db, auth, req, res);
        return;
      }
      if (method === 'GET' && id) {
        await handleGetAccount(db, auth, id, res);
        return;
      }
      if (method === 'PATCH' && id) {
        await handleUpdateAccount(db, auth, req, id, res);
        return;
      }
      if (method === 'DELETE' && id) {
        await handleDeleteAccount(db, auth, id, res);
        return;
      }
    }

    if (resource === 'categories') {
      if (method === 'GET' && !id) {
        await handleCategories(db, auth, res);
        return;
      }
      if (method === 'POST' && !id) {
        await handleCreateCategory(db, auth, req, res);
        return;
      }
      if (method === 'GET' && id) {
        await handleGetCategory(db, auth, id, res);
        return;
      }
      if (method === 'PATCH' && id) {
        await handleUpdateCategory(db, auth, req, id, res);
        return;
      }
      if (method === 'DELETE' && id) {
        await handleDeleteCategory(db, auth, id, res);
        return;
      }
    }

    if (resource === 'summary' && method === 'GET' && !id) {
      await handleSummary(db, auth, req, res);
      return;
    }

    if (resource === 'transactions') {
      if (method === 'POST' && !id) {
        await handleCreateTransaction(db, auth, req, res);
        return;
      }
      if (method === 'GET' && !id) {
        await handleListTransactions(db, auth, req, res);
        return;
      }
      if (method === 'GET' && id) {
        await handleGetTransaction(db, auth, id, res);
        return;
      }
      if (method === 'PATCH' && id) {
        await handleUpdateTransaction(db, auth, req, id, res);
        return;
      }
      if (method === 'DELETE' && id) {
        await handleDeleteTransaction(db, auth, req, id, res);
        return;
      }
    }

    if (resource === 'brokers') {
      if (method === 'GET' && !id) {
        await handleListBrokers(db, auth, res);
        return;
      }
      if (method === 'PUT' && !id) {
        await handleReplaceBrokers(db, auth, req, res);
        return;
      }
      if (method === 'POST' && id === 'resolve' && path.length === 2) {
        await handleResolveBrokers(db, auth, req, res);
        return;
      }
    }

    if (resource === 'tax' && id === 'opening-loss' && path.length === 2) {
      if (method === 'GET') {
        await handleGetTaxOpeningLoss(db, auth, res);
        return;
      }
      if (method === 'PUT') {
        await handleReplaceTaxOpeningLoss(db, auth, req, res);
        return;
      }
    }

    if (resource === 'investments') {
      if (method === 'POST' && id === 'operations:batch' && path.length === 2) {
        await handleCreateInvestmentOperationsBatch(db, auth, req, res);
        return;
      }
      if (method === 'POST' && id === 'operations:batch-update' && path.length === 2) {
        await handleUpdateInvestmentOperationsBatch(db, auth, req, res);
        return;
      }
      if (method === 'GET' && !id) {
        await handleListInvestments(db, auth, req, res);
        return;
      }
      if (method === 'POST' && !id) {
        await handleCreateInvestment(db, auth, req, res);
        return;
      }
      if (id && path.length === 2) {
        if (method === 'GET') {
          await handleGetInvestment(db, auth, id, res);
          return;
        }
        if (method === 'PATCH') {
          await handleUpdateInvestment(db, auth, req, id, res);
          return;
        }
        if (method === 'DELETE') {
          await handleDeleteInvestment(db, auth, id, res);
          return;
        }
      }
      if (id && path[2] === 'operations') {
        const operationId = path[3];
        if (path.length === 3) {
          if (method === 'GET') {
            await handleListInvestmentOperations(db, auth, req, id, res);
            return;
          }
          if (method === 'POST') {
            await handleCreateInvestmentOperation(db, auth, req, id, res);
            return;
          }
        }
        if (operationId && path.length === 4) {
          if (method === 'GET') {
            await handleGetInvestmentOperation(db, auth, id, operationId, res);
            return;
          }
          if (method === 'PATCH') {
            await handleUpdateInvestmentOperation(db, auth, req, id, operationId, res);
            return;
          }
          if (method === 'DELETE') {
            await handleDeleteInvestmentOperation(db, auth, req, id, operationId, res);
            return;
          }
        }
      }
    }

    if (resource === 'admin' && id === 'allowed-users' && path[2] && method === 'DELETE') {
      await handleRemoveAllowedUser(db, auth, path[2], res);
      return;
    }

    if (resource === 'keys') {
      if (method === 'GET' && !id) {
        await handleListKeys(db, auth, req, res);
        return;
      }
      if (method === 'POST' && !id) {
        await handleCreateKey(db, auth, req, res);
        return;
      }
      if (method === 'DELETE' && id) {
        await handleRevokeKey(db, auth, id, res);
        return;
      }
    }

    throw new ApiError(404, 'not-found', 'Rota não encontrada.');
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 429) {
        const details = error.details as
          | {
              retryAfterSeconds?: number;
              rateLimit?: { limit: number; remaining: number; resetAt: number };
            }
          | undefined;
        if (details?.retryAfterSeconds) {
          res.setHeader('Retry-After', String(details.retryAfterSeconds));
        }
        applyRateHeaders(res, details?.rateLimit);
      }
      fail(res, error);
      return;
    }

    console.error('[api/v1] erro inesperado:', error);
    fail(res, new ApiError(500, 'internal-error', 'Erro interno. Tente novamente mais tarde.'));
  }
}
