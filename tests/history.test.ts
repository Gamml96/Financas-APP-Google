import { describe, expect, it } from 'vitest';
import {
  MAX_FUND_MONTHS,
  createNegativeCache,
  exceedsFundMonthsLimit,
  fundMonthsCost,
} from '../api/history';
import { SessionAuthError, requireAllowedSession } from '../api/_lib/sessionAuth';

describe('teto fundos x meses do /api/history', () => {
  it('conta o mês extra de forward-fill', () => {
    // jan/2026 a dez/2026: 12 meses inclusivos + 1 de forward-fill.
    expect(fundMonthsCost(1, '2026-01-15', '2026-12-15')).toBe(13);
    expect(fundMonthsCost(2, '2026-01-15', '2026-12-15')).toBe(26);
  });

  it('3 fundos x 10 anos passa no teto pretendido', () => {
    // 121 meses inclusivos + 1 = 122 por fundo; 3 x 122 = 366 = teto.
    expect(fundMonthsCost(3, '2016-12-28', '2026-12-28')).toBe(366);
    expect(MAX_FUND_MONTHS).toBeGreaterThanOrEqual(366);
    expect(exceedsFundMonthsLimit(3, '2016-12-28', '2026-12-28')).toBe(false);
  });

  it('20 fundos em range longo é rejeitado; em range curto passa', () => {
    expect(exceedsFundMonthsLimit(20, '2016-12-28', '2026-12-28')).toBe(true);
    expect(exceedsFundMonthsLimit(20, '2026-01-01', '2026-12-28')).toBe(false);
    expect(exceedsFundMonthsLimit(4, '2016-12-28', '2026-12-28')).toBe(true);
  });
});

describe('cache negativo curto de erro', () => {
  it('repete a falha dentro do TTL e expira depois', () => {
    const cache = createNegativeCache(60_000);
    const body = { errors: ['PETR4'] };
    cache.set('k', body, 1_000);
    expect(cache.get('k', 1_000)).toBe(body);
    expect(cache.get('k', 60_999)).toBe(body);
    expect(cache.get('k', 61_000)).toBeNull();
    expect(cache.get('outra', 1_000)).toBeNull();
  });

  it('não cresce sem teto', () => {
    const cache = createNegativeCache(60_000, 2);
    cache.set('a', 1, 0);
    cache.set('b', 2, 0);
    cache.set('c', 3, 0);
    expect(cache.get('a', 0)).toBeNull();
    expect(cache.get('c', 0)).toBe(3);
  });
});

describe('auth do /api/history', () => {
  it('sem token: 401 sem tocar rede/Firestore', async () => {
    await expect(requireAllowedSession(undefined)).rejects.toMatchObject({
      status: 401,
      code: 'missing-credentials',
    });
    await expect(requireAllowedSession('')).rejects.toBeInstanceOf(SessionAuthError);
  });

  it('token malformado ou chave de API: 401', async () => {
    await expect(requireAllowedSession('Bearer abc')).rejects.toMatchObject({ status: 401 });
    await expect(
      requireAllowedSession('Bearer vidi_0123456789abcdef_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    ).rejects.toMatchObject({ status: 401 });
  });
});

import { resolveSessionDatabaseId, resolveSessionProjectId } from '../api/_lib/sessionAuth';

describe('projeto Firebase da sessão por ambiente', () => {
  it('preview: token do vidi-preview é o aceito', () => {
    expect(
      resolveSessionProjectId({ VITE_FIREBASE_PROJECT_ID: 'vidi-preview' }, 'prod-project')
    ).toBe('vidi-preview');
    expect(resolveSessionDatabaseId({ VITE_FIREBASE_FIRESTORE_DATABASE_ID: '(default)' }, true)).toBe('(default)');
  });
  it('produção sem variável: vale o projeto da service account', () => {
    expect(resolveSessionProjectId({}, 'prod-project')).toBe('prod-project');
  });
  it('FIREBASE_PROJECT_ID consistente com o cliente é o projeto da sessão', () => {
    expect(
      resolveSessionProjectId(
        { FIREBASE_PROJECT_ID: 'vidi-preview', VITE_FIREBASE_PROJECT_ID: 'vidi-preview' },
        'prod-project'
      )
    ).toBe('vidi-preview');
    // Divergentes não é precedência: assertProjectIdEnvConsistent
    // falha fechado (ver tests/crossProject.test.ts).
  });
});
