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

import { X509Certificate, verify as verifySignature } from 'node:crypto';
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

let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

async function getGoogleCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (certCache && certCache.expiresAt > now) return certCache.certs;

  const response = await fetch(GOOGLE_CERTS_URL, { headers: { accept: 'application/json' } });
  if (!response.ok) {
    throw new SessionAuthError(503, 'auth-unavailable', 'Não foi possível validar a sessão agora.');
  }

  const certs = (await response.json()) as Record<string, string>;
  const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') || '')?.[1] || 0);
  certCache = { certs, expiresAt: now + (maxAge > 0 ? maxAge * 1000 : 30 * 60 * 1000) };
  return certs;
}

function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export interface SessionInfo {
  uid: string;
  email: string;
  emailVerified: boolean;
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
      new X509Certificate(certificate).publicKey,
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
  };
}

/**
 * Exige sessão válida do app na whitelist. Lança SessionAuthError
 * 401 (sem token/token inválido) ou 403 (fora de allowed_users) antes de
 * qualquer trabalho caro de quem chama. Token ausente ou malformado é
 * rejeitado sem tocar rede/Firestore.
 */
/**
 * Projeto Firebase cujos tokens este ambiente aceita. Preview usa
 * projeto próprio (vidi-preview) via VITE_FIREBASE_PROJECT_ID — a
 * mesma variável que configura o cliente — enquanto a service
 * account do servidor continua sendo a de produção. Sem a variável
 * (produção), vale o projeto da service account. A variável vem do
 * deploy, nunca do cliente: token de outro projeto segue rejeitado
 * por aud/iss.
 */
export function resolveSessionProjectId(
  env: Record<string, string | undefined>,
  serviceAccountProjectId: string
): string {
  return env.FIREBASE_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID || serviceAccountProjectId;
}

export function resolveSessionDatabaseId(
  env: Record<string, string | undefined>,
  usingEnvProject: boolean
): string {
  if (usingEnvProject) return env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || '(default)';
  return env.FIRESTORE_DATABASE_ID || DEFAULT_DB_ID;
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

  const { db, projectId: serviceAccountProjectId } = getServerAdmin();
  const projectId = resolveSessionProjectId(process.env, serviceAccountProjectId);
  const session = await verifyFirebaseIdToken(token, projectId);
  // Whitelist também no servidor: sessão de conta Google fora de
  // allowed_users não entra. Sem exigir email_verified: produção não
  // exige nas regras e usuários atuais podem ter e-mail não verificado.
  if (session.email !== ADMIN_EMAIL) {
    const usingEnvProject = projectId !== serviceAccountProjectId;
    const allowed =
      session.email.length > 0 &&
      (usingEnvProject
        ? await isAllowedViaRest(
            token,
            projectId,
            resolveSessionDatabaseId(process.env, true),
            session.email
          )
        : (await db.collection('allowed_users').doc(session.email).get()).exists);
    if (!allowed) {
      throw new SessionAuthError(403, 'not-allowed', 'Esta conta não está autorizada a usar o Vidi.');
    }
  }
  return session;
}
