import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionAuthError,
  assertProjectIdEnvConsistent,
  assertServerFirestoreProject,
  hasProjectIdEnvDivergence,
  isCrossProjectEnvironment,
  requireAllowedSession,
} from '../api/_lib/sessionAuth';
import sendReminders from '../api/send-reminders';
import snooze from '../api/snooze';

/**
 * Isolamento preview/produção (resíduo do PR #34): sessão/env de
 * outro projeto nunca toca o Firestore da service account —
 * inclusive send-reminders/snooze, que não têm sessão. Cron em
 * produção (sem env divergente) mantém o comportamento.
 */

const PROD = 'prod-project';
const PREVIEW = 'vidi-preview';

describe('divergência VITE_FIREBASE_PROJECT_ID x FIREBASE_PROJECT_ID', () => {
  it('só diverge com as duas definidas e diferentes', () => {
    expect(hasProjectIdEnvDivergence({})).toBe(false);
    expect(hasProjectIdEnvDivergence({ VITE_FIREBASE_PROJECT_ID: PREVIEW })).toBe(false);
    expect(hasProjectIdEnvDivergence({ FIREBASE_PROJECT_ID: PROD })).toBe(false);
    expect(
      hasProjectIdEnvDivergence({
        VITE_FIREBASE_PROJECT_ID: PREVIEW,
        FIREBASE_PROJECT_ID: PREVIEW,
      })
    ).toBe(false);
    expect(
      hasProjectIdEnvDivergence({
        VITE_FIREBASE_PROJECT_ID: ` ${PREVIEW} `,
        FIREBASE_PROJECT_ID: PREVIEW,
      })
    ).toBe(false);
    expect(
      hasProjectIdEnvDivergence({
        VITE_FIREBASE_PROJECT_ID: PREVIEW,
        FIREBASE_PROJECT_ID: PROD,
      })
    ).toBe(true);
    expect(
      hasProjectIdEnvDivergence({ VITE_FIREBASE_PROJECT_ID: '', FIREBASE_PROJECT_ID: PROD })
    ).toBe(false);
  });

  it('assert falha fechado com mensagem clara nomeando as variáveis', () => {
    expect(() =>
      assertProjectIdEnvConsistent({
        VITE_FIREBASE_PROJECT_ID: PREVIEW,
        FIREBASE_PROJECT_ID: PROD,
      })
    ).toThrowError(SessionAuthError);
    try {
      assertProjectIdEnvConsistent({
        VITE_FIREBASE_PROJECT_ID: PREVIEW,
        FIREBASE_PROJECT_ID: PROD,
      });
      expect.unreachable();
    } catch (error) {
      const err = error as SessionAuthError;
      expect(err.status).toBe(500);
      expect(err.code).toBe('server-misconfigured');
      expect(err.message).toContain('VITE_FIREBASE_PROJECT_ID');
      expect(err.message).toContain('FIREBASE_PROJECT_ID');
    }
    expect(() =>
      assertProjectIdEnvConsistent({ VITE_FIREBASE_PROJECT_ID: PREVIEW })
    ).not.toThrow();
    expect(() => assertProjectIdEnvConsistent({})).not.toThrow();
  });
});

describe('isCrossProjectEnvironment / assertServerFirestoreProject', () => {
  it('produção sem env de projeto: não é cross (cron segue normal)', () => {
    expect(isCrossProjectEnvironment({}, PROD)).toBe(false);
    expect(() => assertServerFirestoreProject({}, PROD)).not.toThrow();
  });

  it('preview leve (cliente preview, service account produção): cross', () => {
    const env = { VITE_FIREBASE_PROJECT_ID: PREVIEW };
    expect(isCrossProjectEnvironment(env, PROD)).toBe(true);
    try {
      assertServerFirestoreProject(env, PROD);
      expect.unreachable();
    } catch (error) {
      const err = error as SessionAuthError;
      expect(err.status).toBe(503);
      expect(err.code).toBe('cross-project-blocked');
    }
  });

  it('FIREBASE_PROJECT_ID de outro projeto também é cross', () => {
    expect(isCrossProjectEnvironment({ FIREBASE_PROJECT_ID: PREVIEW }, PROD)).toBe(true);
    expect(
      isCrossProjectEnvironment(
        { FIREBASE_PROJECT_ID: PREVIEW, VITE_FIREBASE_PROJECT_ID: PREVIEW },
        PROD
      )
    ).toBe(true);
  });

  it('divergência entre envs é cross mesmo se FIREBASE = service account', () => {
    // Era o buraco: precedência do FIREBASE_PROJECT_ID destravava o
    // Firestore de produção a partir do deploy de preview.
    const env = { VITE_FIREBASE_PROJECT_ID: PREVIEW, FIREBASE_PROJECT_ID: PROD };
    expect(isCrossProjectEnvironment(env, PROD)).toBe(true);
    try {
      assertServerFirestoreProject(env, PROD);
      expect.unreachable();
    } catch (error) {
      const err = error as SessionAuthError;
      expect(err.status).toBe(500);
      expect(err.code).toBe('server-misconfigured');
    }
  });

  it('isolamento completo (service account do preview): não é cross', () => {
    const env = { VITE_FIREBASE_PROJECT_ID: PREVIEW };
    expect(isCrossProjectEnvironment(env, PREVIEW)).toBe(false);
    expect(() => assertServerFirestoreProject(env, PREVIEW)).not.toThrow();
    expect(
      isCrossProjectEnvironment(
        { VITE_FIREBASE_PROJECT_ID: PREVIEW, FIREBASE_PROJECT_ID: PREVIEW },
        PREVIEW
      )
    ).toBe(false);
  });

  it('cliente explicitamente no projeto da service account: não é cross', () => {
    expect(isCrossProjectEnvironment({ VITE_FIREBASE_PROJECT_ID: PROD }, PROD)).toBe(false);
  });

  it('service account sem project_id falha fechado', () => {
    try {
      assertServerFirestoreProject({}, '');
      expect.unreachable();
    } catch (error) {
      const err = error as SessionAuthError;
      expect(err.status).toBe(500);
      expect(err.code).toBe('server-misconfigured');
    }
  });
});

// ---------------------------------------------------------------------------
// Handlers send-reminders / snooze com env simulado. A service account
// é falsa (só project_id): quando a guarda deixa passar, a
// inicialização do Admin falha (500 genérico) — o que prova que o
// bloqueio cross-project NÃO disparou, sem tocar Firestore de verdade.
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_PROJECT_ID',
  'REMINDER_CRON_SECRET',
  'VAPID_PUBLIC_KEY',
  'VAPID_PRIVATE_KEY',
  'FIRESTORE_DATABASE_ID',
] as const;

let savedEnv: Record<string, string | undefined>;

function fakeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name] = value;
      return res;
    },
  };
  return res;
}

function setServiceAccountProject(projectId: string) {
  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: projectId });
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.REMINDER_CRON_SECRET = 'segredo-do-cron';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe('api/send-reminders bloqueado cross-project', () => {
  const call = async (query: Record<string, string> = {}) => {
    const res = fakeRes();
    await sendReminders(
      {
        method: 'POST',
        headers: { authorization: 'Bearer segredo-do-cron', host: 'preview.example' },
        query,
      } as never,
      res as never
    );
    return res;
  };

  it('preview leve: 503 cross-project-blocked sem tocar Firestore/push', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'cross-project-blocked' });
  });

  it('modo teste também bloqueia (não lê usuário de produção)', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = await call({ test: '1', uid: 'alguem' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'cross-project-blocked' });
  });

  it('divergência cliente/servidor: 500 server-misconfigured claro', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    process.env.FIREBASE_PROJECT_ID = PROD;
    const res = await call();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'server-misconfigured' });
    expect((res.body as { message: string }).message).toContain(
      'VITE_FIREBASE_PROJECT_ID'
    );
  });

  it('cron em produção sem env divergente: guarda deixa passar', async () => {
    setServiceAccountProject(PROD);
    const res = await call();
    // Passou da guarda; falha só na inicialização com a credencial
    // falsa do teste (nunca cross-project-blocked).
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'firebase-admin-init-failed' });
  });

  it('isolamento completo (SA do preview): guarda deixa passar', async () => {
    setServiceAccountProject(PREVIEW);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = await call();
    expect(res.body).toMatchObject({ error: 'firebase-admin-init-failed' });
  });

  it('sem segredo do cron segue 401, mesmo em preview', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = fakeRes();
    await sendReminders(
      { method: 'POST', headers: {}, query: {} } as never,
      res as never
    );
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'unauthorized' });
  });
});

describe('api/snooze bloqueado cross-project', () => {
  const call = async () => {
    const uid = 'user-1';
    const exp = Date.now() + 60_000;
    const sig = createHmac('sha256', 'segredo-do-cron')
      .update(`${uid}.${exp}`)
      .digest('base64url');
    const res = fakeRes();
    await snooze(
      {
        method: 'POST',
        headers: {},
        query: { uid, exp: String(exp), sig, minutes: '60' },
      } as never,
      res as never
    );
    return res;
  };

  it('preview leve: 503 cross-project-blocked sem gravar snoozeUntil', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'cross-project-blocked' });
  });

  it('divergência cliente/servidor: 500 server-misconfigured', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    process.env.FIREBASE_PROJECT_ID = PROD;
    const res = await call();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'server-misconfigured' });
  });

  it('produção sem env divergente: guarda deixa passar', async () => {
    setServiceAccountProject(PROD);
    const res = await call();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'snooze-failed' });
  });

  it('assinatura inválida segue 403 antes de qualquer bloqueio', async () => {
    setServiceAccountProject(PROD);
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    const res = fakeRes();
    await snooze(
      {
        method: 'POST',
        headers: {},
        query: { uid: 'user-1', exp: String(Date.now() + 60_000), sig: 'errada' },
      } as never,
      res as never
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'invalid-signature' });
  });
});

describe('requireAllowedSession com env divergente', () => {
  it('falha fechado 500 antes de validar token/rede', async () => {
    process.env.VITE_FIREBASE_PROJECT_ID = PREVIEW;
    process.env.FIREBASE_PROJECT_ID = PROD;
    await expect(requireAllowedSession('Bearer aaa.bbb.ccc')).rejects.toMatchObject({
      status: 500,
      code: 'server-misconfigured',
    });
  });
});
