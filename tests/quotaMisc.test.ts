/**
 * Cota (misc): single-flight dos caches de mercado, endpoints de cotação/
 * fundo/índices sem escrita pública e índices compostos no repo.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeyedQueue, createMemoizedAsync } from '../api/_lib/singleFlight';
import { authorizeMarketRequest } from '../api/_lib/sessionAuth';
import quotesHandler from '../api/quotes';
import indicesHandler from '../api/indices';
import fundQuoteHandler from '../api/fund-quote';
import fundSearchHandler from '../api/fund-search';

describe('createMemoizedAsync (single-flight + TTL)', () => {
  it('rajada concorrente na mesma chave executa o loader uma vez só', async () => {
    let calls = 0;
    const load = createMemoizedAsync(
      async (key: string) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return `${key}-${calls}`;
      },
      { ttlMs: 60_000 }
    );
    const results = await Promise.all(Array.from({ length: 20 }, () => load('PETR4')));
    expect(calls).toBe(1);
    expect(new Set(results).size).toBe(1);
    // Dentro do TTL: nem loader de novo.
    await load('PETR4');
    expect(calls).toBe(1);
    // Chave diferente carrega separado.
    await load('VALE3');
    expect(calls).toBe(2);
  });

  it('TTL por valor: negativo (null) expira antes do sucesso', async () => {
    let now = 0;
    let calls = 0;
    const load = createMemoizedAsync<string | null>(
      async (key) => {
        calls += 1;
        return key === 'ok' ? 'preço' : null;
      },
      { ttlMs: (value) => (value ? 120_000 : 60_000), now: () => now }
    );
    await load('ok');
    await load('sem-preço');
    expect(calls).toBe(2);
    now = 61_000;
    await load('ok'); // sucesso ainda válido
    await load('sem-preço'); // negativo venceu: tenta de novo
    expect(calls).toBe(3);
    now = 121_000;
    await load('ok');
    expect(calls).toBe(4);
  });

  it('erro do loader não é cacheado', async () => {
    let calls = 0;
    const load = createMemoizedAsync(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('fonte fora');
        return 'ok';
      },
      { ttlMs: 60_000 }
    );
    await expect(load('k')).rejects.toThrow('fonte fora');
    await expect(load('k')).resolves.toBe('ok');
    expect(calls).toBe(2);
  });

  it('stale-if-error serve o valor vencido quando a renovação falha', async () => {
    let now = 0;
    let fail = false;
    const load = createMemoizedAsync(
      async () => {
        if (fail) throw new Error('cvm fora');
        return 'registro';
      },
      { ttlMs: 1000, staleIfError: true, now: () => now }
    );
    await expect(load('registry')).resolves.toBe('registro');
    now = 2000;
    fail = true;
    await expect(load('registry')).resolves.toBe('registro');
  });

  it('teto de entradas despeja a mais antiga', async () => {
    const load = createMemoizedAsync(async (key: string) => key, {
      ttlMs: 60_000,
      maxEntries: 2,
    });
    await load('a');
    await load('b');
    await load('c');
    expect(load.size()).toBe(2);
  });
});

describe('createKeyedQueue (fila por mês da CVM)', () => {
  it('mesma chave serializa; segunda enxerga o efeito da primeira', async () => {
    const queue = createKeyedQueue();
    const order: string[] = [];
    const task = (name: string, ms: number) => async () => {
      order.push(`início-${name}`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`fim-${name}`);
      return name;
    };
    const results = await Promise.all([
      queue('2026-12', task('a', 20)),
      queue('2026-12', task('b', 0)),
    ]);
    expect(results).toEqual(['a', 'b']);
    expect(order).toEqual(['início-a', 'fim-a', 'início-b', 'fim-b']);
  });

  it('chaves diferentes rodam em paralelo e erro não trava a fila', async () => {
    const queue = createKeyedQueue();
    const order: string[] = [];
    await Promise.allSettled([
      queue('2026-11', async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('lento');
        throw new Error('falha');
      }),
      queue('2026-12', async () => {
        order.push('rápido');
      }),
    ]);
    expect(order).toEqual(['rápido', 'lento']);
    // Depois do erro, a mesma chave continua utilizável.
    await expect(queue('2026-11', async () => 'ok')).resolves.toBe('ok');
  });
});

function mockRes() {
  const res = {
    statusCode: 0,
    body: null as unknown,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      res.headers[name] = value;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return res;
}

describe('endpoints de mercado sem sessão: 401 antes de qualquer fonte', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['quotes', quotesHandler, { tickers: 'PETR4,VALE3' }],
    ['indices', indicesHandler, { from: '2020-01-01' }],
    ['fund-quote lote', fundQuoteHandler, { cnpjs: '00829282000134' }],
    ['fund-quote individual', fundQuoteHandler, { cnpj: '00829282000134' }],
    ['fund-search', fundSearchHandler, { q: 'ITAU RENDA FIXA' }],
  ])('%s sem token não chama fetch externo nem Firestore', async (_name, handler, query) => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('fetch não deveria ser chamado sem auth');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const res = mockRes();
    await handler(
      { method: 'GET', query, headers: {} } as never,
      res as never
    );
    expect(res.statusCode).toBe(401);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('authorizeMarketRequest sem token é 401 missing-credentials', async () => {
    await expect(authorizeMarketRequest(undefined)).resolves.toEqual({
      ok: false,
      status: 401,
      error: 'missing-credentials',
    });
  });
});

describe('firestore.indexes.json', () => {
  const parsed = JSON.parse(
    readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8')
  ) as {
    indexes: Array<{
      collectionGroup: string;
      fields: Array<{ fieldPath: string; order: string }>;
    }>;
    fieldOverrides: Array<{ collectionGroup: string; fieldPath: string; indexes: unknown[] }>;
  };

  const hasIndex = (collection: string, fields: Array<[string, string]>) =>
    parsed.indexes.some(
      (index) =>
        index.collectionGroup === collection &&
        index.fields.length === fields.length &&
        index.fields.every(
          (field, i) => field.fieldPath === fields[i][0] && field.order === fields[i][1]
        )
    );

  it('tem os compostos das consultas reais (listener, contas e cron)', () => {
    expect(
      hasIndex('transactions', [
        ['userId', 'ASCENDING'],
        ['date', 'DESCENDING'],
      ])
    ).toBe(true);
    expect(
      hasIndex('accounts', [
        ['userId', 'ASCENDING'],
        ['createdAt', 'DESCENDING'],
      ])
    ).toBe(true);
    expect(
      hasIndex('transactions', [
        ['userId', 'ASCENDING'],
        ['dueDate', 'ASCENDING'],
      ])
    ).toBe(true);
    expect(
      hasIndex('transactions', [
        ['userId', 'ASCENDING'],
        ['invoiceDueDate', 'ASCENDING'],
      ])
    ).toBe(true);
  });

  it('isenta fundQuotaCache.series, mas não users.pushSubscriptions (cron filtra por ele)', () => {
    expect(parsed.fieldOverrides).toContainEqual({
      collectionGroup: 'fundQuotaCache',
      fieldPath: 'series',
      indexes: [],
    });
    expect(
      parsed.fieldOverrides.some(
        (override) =>
          override.collectionGroup === 'users' && override.fieldPath === 'pushSubscriptions'
      )
    ).toBe(false);
  });
});
