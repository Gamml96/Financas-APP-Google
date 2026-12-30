/**
 * Sessão do app no servidor: Firebase ID token + whitelist `allowed_users`.
 *
 * Extraído de api/v1.ts para endpoints internos autenticados (ex.:
 * api/history.ts) reaproveitarem a mesma verificação, sem duplicar nem
 * inventar mecanismo novo. O cliente envia
 * `Authorization: Bearer <Firebase ID token>` (user.getIdToken()).
 *
 * `firebase-admin/auth` depende de `jwks-rsa`, que faz require() de um
 * pacote ESM e quebra no runtime da Vercel (ERR_REQUIRE_ESM). Verificamos o
 * RS256 diretamente com os certificados públicos do Google, sem essa
 * dependência.
 */

import { X509Certificate, verify as verifySignature, type KeyObject } from 'node:crypto';
import { createMemoizedAsync } from './singleFlight.js';
import { LocalRateLimiter, MARKET_RATE_LIMIT_PER_MINUTE } from './apiQuota.js';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

const DEFAULT_DB_ID = 'ai-studio-8f364394-09b6-4d90-aa4f-30e9ff874962';
// Mesmo admin hardcoded do app (App.tsx) e das firestore.rules.
export const ADMIN_EMAIL = 'gamml1996@gmail.com';

export class SessionAuthError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ServerAdmin {
  db: Firestore;
  projectId: string;
}

let cachedAdmin: ServerAdmin | null = null;

export function getServerAdmin(): ServerAdmin {
  // Divergência cliente/servidor é erro de configuração: falha fechado
  // mesmo com admin já cacheado neste processo (ver
  // assertProjectIdEnvConsistent).
  assertProjectIdEnvConsistent(process.env);
  if (cachedAdmin) return cachedAdmin;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new SessionAuthError(500, 'server-misconfigured', 'Servidor sem credencial do Firebase.');
  }

  let serviceAccount: Record<string, unknown>;
  try {
    serviceAccount = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new SessionAuthError(500, 'server-misconfigured', 'Credencial do Firebase inválida.');
  }

  const projectId = String(serviceAccount.project_id || '');
  if (!getApps().length) {
    initializeApp({ credential: cert(serviceAccount as Parameters<typeof cert>[0]), projectId });
  }

  cachedAdmin = {
    db: getFirestore(getApps()[0], process.env.FIRESTORE_DATABASE_ID || DEFAULT_DB_ID),
    projectId,
  };
  return cachedAdmin;
}

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 60;

interface GoogleCerts {
  certs: Record<string, string>;
  ttlMs: number;
}

/**
 * Certificados do Google com single-flight (N validações concorrentes com o
 * cache vencido = 1 download, não N) e stale-if-error: se a renovação
 * falhar, serve o certificado vencido em vez de derrubar toda sessão com
 * 503 — a assinatura continua sendo verificada criptograficamente; o risco
 * residual é um kid rotacionado/revogado seguir aceito até a próxima
 * renovação bem-sucedida (auditoria de cota, itens 12/16).
 */
const loadGoogleCerts = createMemoizedAsync<GoogleCerts>(
  async () => {
    const response = await fetch(GOOGLE_CERTS_URL, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new SessionAuthError(503, 'auth-unavailable', 'Não foi possível validar a sessão agora.');
    }
    const certs = (await response.json()) as Record<string, string>;
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') || '')?.[1] || 0);
    return { certs, ttlMs: maxAge > 0 ? maxAge * 1000 : 30 * 60 * 1000 };
  },
  { ttlMs: (value) => value.ttlMs, maxEntries: 1, staleIfError: true }
);

async function getGoogleCerts(): Promise<Record<string, string>> {
  return (await loadGoogleCerts('google-certs')).certs;
}

// Chave pública parseada por kid: sem isto, cada requisição re-parseava o
// certificado X.509. Rotação de kid troca a entrada naturalmente.
const publicKeyCache = new Map<string, KeyObject>();

function publicKeyFor(kid: string, certificate: string): KeyObject {
  const cached = publicKeyCache.get(kid);
  if (cached) return cached;
  const key = new X509Certificate(certificate).publicKey;
  if (publicKeyCache.size >= 8) publicKeyCache.clear();
  publicKeyCache.set(kid, key);
  return key;
}

function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export interface SessionInfo {
  uid: string;
  email: string;
  emailVerified: boolean;
  /** Projeto Firebase que emitiu o token (aud/iss verificados). */
  projectId: string;
  /**
   * true quando o token é de outro projeto que não o da service account
   * do servidor (ex.: sessão do vidi-preview num deploy cuja service
   * account ainda é a de produção). Sessão assim só pode ser usada por
   * endpoints read-only de dados de mercado (history/tesouro): quem
   * lê/grava o Firestore da service account (api/v1, send-reminders,
   * snooze, cache CVM) tem de
   * bloquear ou isolar — ver isCrossProjectEnvironment.
   */
  crossProject: boolean;
}

export async function verifyFirebaseIdToken(
  token: string,
  projectId: string
): Promise<SessionInfo> {
  const invalid = () => new SessionAuthError(401, 'invalid-token', 'Sessão inválida ou expirada.');

  const parts = token.split('.');
  if (parts.length !== 3) throw invalid();
  const [headerPart, payloadPart, signaturePart] = parts;

  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: unknown;
    iss?: unknown;
    exp?: unknown;
    iat?: unknown;
    sub?: unknown;
    email?: unknown;
    email_verified?: unknown;
  };
  try {
    header = JSON.parse(base64UrlToBuffer(headerPart).toString('utf8')) as typeof header;
    payload = JSON.parse(base64UrlToBuffer(payloadPart).toString('utf8')) as typeof payload;
  } catch {
    throw invalid();
  }

  if (header.alg !== 'RS256' || !header.kid) throw invalid();
  if (!projectId) {
    throw new SessionAuthError(500, 'server-misconfigured', 'Servidor sem project id do Firebase.');
  }

  const certs = await getGoogleCerts();
  const certificate = certs[header.kid];
  if (!certificate) throw invalid();

  let valid = false;
  try {
    valid = verifySignature(
      'RSA-SHA256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      publicKeyFor(header.kid, certificate),
      base64UrlToBuffer(signaturePart)
    );
  } catch {
    throw invalid();
  }
  if (!valid) throw invalid();

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw invalid();
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw invalid();
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) throw invalid();
  if (typeof payload.iat !== 'number' || payload.iat > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw invalid();
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw invalid();

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : '',
    emailVerified: payload.email_verified === true,
    projectId,
    // requireAllowedSession recalcula contra a service account.
    crossProject: false,
  };
}

/**
 * Projeto Firebase cujos tokens este ambiente aceita. Preview usa
 * projeto próprio (vidi-preview) via VITE_FIREBASE_PROJECT_ID — a
 * mesma variável que configura o cliente. Sem a variável (produção),
 * vale o projeto da service account. A variável vem do deploy, nunca
 * do cliente: token de outro projeto segue rejeitado por aud/iss.
 *
 * Aceitar o token NÃO autoriza usar o Firestore da service account:
 * se os projetos diferem (service account ainda é a de produção),
 * sessão do preview só serve aos endpoints read-only de mercado
 * (history/tesouro). api/v1, send-reminders e snooze bloqueiam nesse
 * estado e o cache CVM não toca o Firestore (só memória) — sessão de
 * outro projeto nunca lê nem escreve no banco de produção.
 * Isolamento completo do preview (v1 + cache no projeto de teste)
 * exige service account do próprio vidi-preview escopada em Preview
 * na Vercel; ver docs/firestore-cache.md ("Preview isolado").
 *
 * `FIREBASE_PROJECT_ID` (servidor) e `VITE_FIREBASE_PROJECT_ID`
 * (cliente) declarando projetos DIFERENTES é erro de configuração,
 * não precedência: quem chama valida com
 * `assertProjectIdEnvConsistent` e falha fechado. Sem isso, por
 * exemplo, cliente no preview + `FIREBASE_PROJECT_ID` de produção
 * destravava a v1/reminders contra o Firestore de produção a partir
 * da URL de preview.
 */
export function resolveSessionProjectId(
  env: Record<string, string | undefined>,
  serviceAccountProjectId: string
): string {
  return (
    env.FIREBASE_PROJECT_ID?.trim() ||
    env.VITE_FIREBASE_PROJECT_ID?.trim() ||
    serviceAccountProjectId
  );
}

/** Cliente e servidor declaram projetos diferentes nas envs. */
export function hasProjectIdEnvDivergence(
  env: Record<string, string | undefined>
): boolean {
  const clientProjectId = env.VITE_FIREBASE_PROJECT_ID?.trim() || '';
  const serverProjectId = env.FIREBASE_PROJECT_ID?.trim() || '';
  return Boolean(clientProjectId && serverProjectId && clientProjectId !== serverProjectId);
}

/**
 * Falha fechado (500 server-misconfigured, mensagem clara sem valores)
 * se `VITE_FIREBASE_PROJECT_ID` e `FIREBASE_PROJECT_ID` divergirem.
 * Só uma das duas definida é o estado normal (preview leve usa só a
 * VITE_*; produção, nenhuma ou as duas iguais).
 */
export function assertProjectIdEnvConsistent(
  env: Record<string, string | undefined>
): void {
  if (hasProjectIdEnvDivergence(env)) {
    throw new SessionAuthError(
      500,
      'server-misconfigured',
      'Configuração Firebase divergente: VITE_FIREBASE_PROJECT_ID e ' +
        'FIREBASE_PROJECT_ID apontam para projetos diferentes. Defina o ' +
        'mesmo projeto nas duas ou remova FIREBASE_PROJECT_ID.'
    );
  }
}

/**
 * true quando o ambiente declara um projeto de sessão diferente do
 * projeto da service account — o estado em que tocar o Firestore do
 * servidor vazaria para o outro projeto (preview -> produção) — ou
 * quando as envs de cliente/servidor divergem entre si (nesse caso
 * nenhum dos dois projetos declarados é confiável). Quem lê/grava
 * nesse Firestore (api/v1, send-reminders, snooze, cache CVM)
 * bloqueia/isola aqui.
 */
export function isCrossProjectEnvironment(
  env: Record<string, string | undefined>,
  serviceAccountProjectId: string
): boolean {
  if (hasProjectIdEnvDivergence(env)) return true;
  const sessionProjectId = resolveSessionProjectId(env, serviceAccountProjectId);
  return Boolean(
    sessionProjectId && serviceAccountProjectId && sessionProjectId !== serviceAccountProjectId
  );
}

/**
 * Guarda para endpoints sem sessão que usam o Firestore da service
 * account (send-reminders, snooze): o cron em produção (sem env de
 * projeto divergente) segue normal; num deploy cujo env declara outro
 * projeto (preview leve), bloqueia com 503 cross-project-blocked
 * ANTES de inicializar/tocar o Firestore — chamar o cron ou o snooze
 * pela URL de preview não lê nem grava no banco de produção, nem
 * envia push para as inscrições de produção. Divergência entre as
 * envs é 500 server-misconfigured; service account sem project_id
 * também falha fechado (sem provar isolamento, não toca).
 */
export function assertServerFirestoreProject(
  env: Record<string, string | undefined>,
  serviceAccountProjectId: string
): void {
  assertProjectIdEnvConsistent(env);
  if (!serviceAccountProjectId.trim()) {
    throw new SessionAuthError(
      500,
      'server-misconfigured',
      'Credencial do Firebase sem project_id; Firestore do servidor não foi acessado.'
    );
  }
  if (isCrossProjectEnvironment(env, serviceAccountProjectId)) {
    throw new SessionAuthError(
      503,
      'cross-project-blocked',
      'Indisponível neste ambiente: o projeto Firebase declarado difere ' +
        'do projeto da service account; o Firestore do servidor não foi acessado.'
    );
  }
}

export function resolveSessionDatabaseId(
  env: Record<string, string | undefined>,
  usingEnvProject: boolean
): string {
  if (usingEnvProject) return env.VITE_FIREBASE_FIRESTORE_DATABASE_ID?.trim() || '(default)';
  return env.FIRESTORE_DATABASE_ID?.trim() || DEFAULT_DB_ID;
}

/**
 * Whitelist no projeto do ambiente quando ele difere do da service
 * account (preview): lê allowed_users/<email> via REST do Firestore
 * com o próprio ID token do usuário — as regras permitem get do
 * próprio e-mail. Sem afrouxar: 404/403 = fora da whitelist.
 */
async function isAllowedViaRest(
  token: string,
  projectId: string,
  databaseId: string,
  email: string
): Promise<boolean> {
  const url =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/${encodeURIComponent(databaseId)}/documents/allowed_users/${encodeURIComponent(email)}`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (response.status === 200) return true;
  if (response.status === 403 || response.status === 404) return false;
  throw new SessionAuthError(503, 'auth-unavailable', 'Não foi possível validar a sessão agora.');
}

/**
 * Cache positivo da whitelist por processo: sem ele, TODA chamada de
 * endpoint de mercado (history/tesouro/quotes/indices/fund-*) de usuário
 * não-admin custava 1 leitura de `allowed_users` (auditoria, item 16) —
 * com quotes/fund/indices autenticados, seriam várias por abertura de
 * tela. Só positivo é cacheado (usuário recém-liberado entra na hora) e
 * por 5 min: revogar alguém leva até 5 min para valer neste processo.
 * Single-flight junto: rajada concorrente do mesmo e-mail = 1 leitura.
 */
const WHITELIST_CACHE_TTL_MS = 5 * 60 * 1000;
const whitelistCache = new Map<string, number>();
const whitelistInflight = new Map<string, Promise<boolean>>();

async function isWhitelisted(
  cacheKey: string,
  check: () => Promise<boolean>
): Promise<boolean> {
  const expiresAt = whitelistCache.get(cacheKey);
  if (expiresAt && expiresAt > Date.now()) return true;
  const pending = whitelistInflight.get(cacheKey);
  if (pending) return pending;
  const promise = (async () => {
    try {
      const allowed = await check();
      if (allowed) {
        if (whitelistCache.size >= 256) whitelistCache.clear();
        whitelistCache.set(cacheKey, Date.now() + WHITELIST_CACHE_TTL_MS);
      }
      return allowed;
    } finally {
      whitelistInflight.delete(cacheKey);
    }
  })();
  whitelistInflight.set(cacheKey, promise);
  return promise;
}

/**
 * Exige sessão válida do app na whitelist. Lança SessionAuthError
 * 401 (sem token/token inválido) ou 403 (fora de allowed_users) antes de
 * qualquer trabalho caro de quem chama. Token ausente ou malformado é
 * rejeitado sem tocar rede/Firestore.
 */
export async function requireAllowedSession(
  authorizationHeader: string | string[] | undefined
): Promise<SessionInfo> {
  const header = Array.isArray(authorizationHeader)
    ? authorizationHeader[0] || ''
    : authorizationHeader || '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token || token.split('.').length !== 3) {
    throw new SessionAuthError(401, 'missing-credentials', 'Envie a sessão em "Authorization: Bearer <ID token>".');
  }

  // Envs de cliente/servidor divergentes: nem tenta validar sessão
  // contra um dos projetos — erro de configuração claro, fail-closed.
  assertProjectIdEnvConsistent(process.env);

  const { db, projectId: serviceAccountProjectId } = getServerAdmin();
  const projectId = resolveSessionProjectId(process.env, serviceAccountProjectId);
  const verified = await verifyFirebaseIdToken(token, projectId);
  const crossProject = projectId !== serviceAccountProjectId;
  const session: SessionInfo = { ...verified, projectId, crossProject };

  // Identidade por e-mail só vale com email_verified quando ela concede
  // privilégio ou vem de outro projeto: sem isso, registrar uma conta
  // e-mail/senha com o e-mail do admin (ou de alguém da whitelist) no
  // projeto de preview passaria como essa pessoa. Login Google — o
  // único do app — já vem verificado. Usuário comum da whitelist no
  // projeto de produção segue como antes (regras não exigem e contas
  // atuais podem não ter o e-mail verificado).
  if ((session.email === ADMIN_EMAIL || crossProject) && !session.emailVerified) {
    throw new SessionAuthError(403, 'not-allowed', 'Esta conta não está autorizada a usar o Vidi.');
  }

  // Whitelist também no servidor: sessão de conta Google fora de
  // allowed_users não entra. Admin (verificado, acima) dispensa a lista.
  // Positivo fica no cache de whitelist acima (5 min, single-flight):
  // autenticar não lê o Firestore a cada requisição. Tradeoff: tirar
  // alguém da whitelist pode demorar até 5 min para valer neste
  // processo (ver docs/api-quota.md). Negativo nunca é cacheado —
  // quem acabou de entrar na lista não espera o TTL.
  if (session.email !== ADMIN_EMAIL) {
    const allowed =
      session.email.length > 0 &&
      (await isWhitelisted(`${projectId}|${session.email}`, () =>
        crossProject
          ? isAllowedViaRest(
              token,
              projectId,
              resolveSessionDatabaseId(process.env, true),
              session.email
            )
          : db
              .collection('allowed_users')
              .doc(session.email)
              .get()
              .then((snap) => snap.exists)
      ));
    if (!allowed) {
      throw new SessionAuthError(403, 'not-allowed', 'Esta conta não está autorizada a usar o Vidi.');
    }
  }
  return session;
}

export type MarketAuthResult =
  | { ok: true; session: SessionInfo }
  | { ok: false; status: number; error: string };

/**
 * Autorização dos endpoints internos de mercado (quotes/indices/fund-quote/
 * fund-search/history/tesouro): sessão na whitelist ANTES de qualquer
 * download externo ou leitura/escrita no Firestore. Sem isto, fund-quote
 * era escrita pública no cache CVM (até ~80R+20W por chamada variando
 * CNPJs) e quotes/indices/fund-search eram proxy aberto amplificável
 * (auditoria, item 5). Custo para quem já está logado: admin 0R; demais
 * 1R de whitelist por processo a cada 5 min (cache acima).
 */
const marketRateLimiter = new LocalRateLimiter();

export async function authorizeMarketRequest(
  authorizationHeader: string | string[] | undefined
): Promise<MarketAuthResult> {
  try {
    const session = await requireAllowedSession(authorizationHeader);
    // Sessão válida variando parâmetros (CNPJ/data/ticker) forçava
    // download externo + leitura/escrita no cache a cada chamada, sem
    // teto. Limite local por usuário, como na API v1.
    const decision = marketRateLimiter.consume(
      `market:${session.uid}`,
      MARKET_RATE_LIMIT_PER_MINUTE
    );
    if (!decision.allowed) return { ok: false, status: 429, error: 'rate-limited' };
    return { ok: true, session };
  } catch (error) {
    if (error instanceof SessionAuthError) {
      return { ok: false, status: error.status, error: error.code };
    }
    console.error('[market-auth] falha de auth:', error instanceof Error ? error.message : error);
    return { ok: false, status: 503, error: 'auth-unavailable' };
  }
}
