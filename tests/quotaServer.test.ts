import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  API_QUOTA_BUDGETS,
  AUTH_CACHE_TTL_MS,
  LocalRateLimiter,
  TtlCache,
} from '../api/_lib/apiQuota';
import {
  IDEMPOTENCY_LEASE_MS,
  IDEMPOTENCY_TTL_MS,
  canonicalJson,
  classifyIdempotencyRecord,
  idempotencyFingerprint,
} from '../api/v1';
// @ts-ignore - módulo JS compartilhado com o script de CLI
import {
  isPurgeableTombstone,
  parsePurgeArgs,
  purgeExpiredIdempotency,
  purgeTombstoneCollection,
} from '../scripts/purge-tombstones-lib.mjs';

// Servidor sem escrita por requisição: cache de auth com TTL curto,
// rate limit local, idempotência com lease/TTL e expurgo seguro de
// tombstones. Lógica pura + Firestore falso em memória.

describe('LocalRateLimiter (sem Firestore)', () => {
  it('conta na janela fixa, recusa acima do limite e vira a janela', () => {
    const limiter = new LocalRateLimiter();
    const t0 = 1_000_000;
    expect(limiter.consume('key:a', 2, t0)).toMatchObject({
      allowed: true,
      remaining: 1,
      resetAt: t0 + 60_000,
    });
    expect(limiter.consume('key:a', 2, t0 + 1_000)).toMatchObject({
      allowed: true,
      remaining: 0,
    });
    const refused = limiter.consume('key:a', 2, t0 + 2_000);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(58);
    // Outra chave não é afetada; janela nova libera de novo.
    expect(limiter.consume('key:b', 2, t0 + 2_000).allowed).toBe(true);
    expect(limiter.consume('key:a', 2, t0 + 60_000)).toMatchObject({
      allowed: true,
      remaining: 1,
    });
  });

  it('lastSeenAt só avança em uso aceito (lastUsedAt aproximado)', () => {
    const limiter = new LocalRateLimiter();
    limiter.consume('key:a', 1, 5_000);
    limiter.consume('key:a', 1, 9_000); // recusado
    expect(limiter.lastSeenAt('key:a')).toBe(5_000);
    expect(limiter.lastSeenAt('key:nunca')).toBeNull();
  });
});

describe('TtlCache (ficha da chave / whitelist)', () => {
  it('expira no TTL: revogação vale em até AUTH_CACHE_TTL_MS', () => {
    const cache = new TtlCache<string>(10);
    cache.set('k1', 'ficha', AUTH_CACHE_TTL_MS, 0);
    expect(cache.get('k1', AUTH_CACHE_TTL_MS - 1)).toBe('ficha');
    expect(cache.get('k1', AUTH_CACHE_TTL_MS)).toBeUndefined();
  });

  it('delete invalida na hora (revogação nesta instância) e há teto FIFO', () => {
    const cache = new TtlCache<number>(2);
    cache.set('a', 1, 60_000, 0);
    cache.set('b', 2, 60_000, 0);
    cache.delete('a');
    expect(cache.get('a', 1)).toBeUndefined();
    cache.set('c', 3, 60_000, 0);
    cache.set('d', 4, 60_000, 0);
    expect(cache.size).toBe(2);
    expect(cache.get('b', 1)).toBeUndefined();
    expect(cache.get('d', 1)).toBe(4);
  });
});

describe('idempotência: fingerprint, lease e TTL', () => {
  const body = { amount: 10, nested: { b: 2, a: 1 } };

  it('canonicalJson ignora ordem de chaves; fingerprint separa rota/corpo', () => {
    expect(canonicalJson(body)).toBe(
      canonicalJson({ nested: { a: 1, b: 2 }, amount: 10 })
    );
    const fp = idempotencyFingerprint('POST /transactions', body);
    expect(idempotencyFingerprint('POST /transactions', { ...body })).toBe(fp);
    expect(idempotencyFingerprint('POST /investments', body)).not.toBe(fp);
    expect(
      idempotencyFingerprint('POST /transactions', { ...body, amount: 11 })
    ).not.toBe(fp);
  });

  it('concluído dentro do TTL repete; expirado pode ser tomado', () => {
    const fp = idempotencyFingerprint('POST /transactions', body);
    const now = 10_000_000_000;
    const record = {
      status: 201,
      body: { ok: true },
      fingerprint: fp,
      createdAt: Timestamp.fromMillis(now - 1_000),
      expiresAt: Timestamp.fromMillis(now - 1_000 + IDEMPOTENCY_TTL_MS),
    };
    expect(classifyIdempotencyRecord(record, fp, now)).toMatchObject({
      kind: 'replay',
      status: 201,
    });
    expect(
      classifyIdempotencyRecord(record, fp, now + IDEMPOTENCY_TTL_MS)
    ).toEqual({ kind: 'claimable' });
    // Mesmo chave, corpo diferente, ainda válido: reuso, não replay.
    expect(classifyIdempotencyRecord(record, 'outro-fp', now)).toEqual({
      kind: 'reuse',
    });
  });

  it('reserva em andamento tem lease: não trava a chave para sempre', () => {
    const fp = idempotencyFingerprint('POST /transactions', body);
    const now = 10_000_000_000;
    const inProgress = {
      status: 0,
      body: null,
      fingerprint: fp,
      createdAt: Timestamp.fromMillis(now),
      leaseExpiresAt: Timestamp.fromMillis(now + IDEMPOTENCY_LEASE_MS),
      expiresAt: Timestamp.fromMillis(now + IDEMPOTENCY_LEASE_MS),
    };
    expect(classifyIdempotencyRecord(inProgress, fp, now + 1_000)).toMatchObject({
      kind: 'in-progress',
    });
    // Requisição caiu e o lease venceu: outra pode tomar a chave.
    expect(
      classifyIdempotencyRecord(inProgress, fp, now + IDEMPOTENCY_LEASE_MS)
    ).toEqual({ kind: 'claimable' });
    // Legado sem lease/expiresAt: createdAt manda.
    const legacy = {
      status: 0,
      body: null,
      createdAt: Timestamp.fromMillis(now),
    };
    expect(classifyIdempotencyRecord(legacy, fp, now + 1_000).kind).toBe(
      'in-progress'
    );
    expect(
      classifyIdempotencyRecord(legacy, fp, now + IDEMPOTENCY_LEASE_MS).kind
    ).toBe('claimable');
  });
});

describe('orçamentos de cota da API', () => {
  it('tetos por requisição são finitos e positivos', () => {
    for (const value of Object.values(API_QUOTA_BUDGETS)) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThanOrEqual(5_000);
    }
  });
});

// --- Firestore falso mínimo para o expurgo -------------------------------

interface FakeDoc {
  id: string;
  data: Record<string, unknown>;
}

function fakeDb(collections: Record<string, FakeDoc[]>) {
  const store = new Map(
    Object.entries(collections).map(([name, docs]) => [
      name,
      new Map(docs.map((doc) => [doc.id, doc.data])),
    ])
  );
  const ms = (value: unknown): number => {
    if (value instanceof Date) return value.getTime();
    const ts = value as { toMillis?: () => number } | null;
    return ts?.toMillis ? ts.toMillis() : 0;
  };
  const makeQuery = (
    name: string,
    filters: Array<[string, string, unknown]>,
    afterId: string | null,
    limitN: number
  ) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(name, [...filters, [field, op, value]], afterId, limitN);
    },
    orderBy() {
      return this;
    },
    limit(n: number) {
      return makeQuery(name, filters, afterId, n);
    },
    startAfter(doc: { id: string }) {
      return makeQuery(name, filters, doc.id, limitN);
    },
    async get() {
      const all = [...(store.get(name)?.entries() ?? [])]
        .map(([id, data]) => ({ id, data }))
        .filter((doc) =>
          filters.every(([field, op, value]) => {
            if (field === 'userId') return doc.data.userId === value;
            // Ordem de tipos do Firestore: null vem antes de Timestamp,
            // então `deletedAt < cutoff` sozinho inclui documento vivo
            // com deletedAt: null; o piso `> epoch` é quem o exclui.
            if (doc.data[field] === undefined) return false;
            if (doc.data[field] === null) return op === '<';
            return op === '>' ? ms(doc.data[field]) > ms(value) : ms(doc.data[field]) < ms(value);
          })
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      const start = afterId ? all.findIndex((doc) => doc.id === afterId) + 1 : 0;
      const page = all.slice(start, start + limitN);
      return {
        empty: page.length === 0,
        size: page.length,
        docs: page.map((doc) => ({
          id: doc.id,
          data: () => doc.data,
          updateTime: Timestamp.fromMillis(1),
          ref: {
            delete: async () => {
              store.get(name)?.delete(doc.id);
            },
          },
        })),
      };
    },
  });
  return {
    store,
    collection(name: string) {
      return {
        where(field: string, op: string, value: unknown) {
          return makeQuery(name, [], null, Number.MAX_SAFE_INTEGER).where(field, op, value);
        },
      };
    },
    batch() {
      const deletes: Array<() => Promise<void>> = [];
      return {
        delete(ref: { delete: () => Promise<void> }) {
          deletes.push(() => ref.delete());
        },
        async commit() {
          for (const run of deletes) await run();
        },
      };
    },
  };
}

const DAY = 24 * 60 * 60 * 1000;

describe('expurgo de tombstones', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const cutoff = new Date(now.getTime() - 180 * DAY);
  const tomb = (daysAgo: number, updatedDaysAgo = daysAgo) => ({
    userId: 'u1',
    deletedAt: Timestamp.fromMillis(now.getTime() - daysAgo * DAY),
    updatedAt: Timestamp.fromMillis(now.getTime() - updatedDaysAgo * DAY),
  });

  it('parsePurgeArgs trava retenção mínima e teto de exclusões', () => {
    expect(parsePurgeArgs([])).toMatchObject({ apply: false, retentionDays: 180 });
    expect(() => parsePurgeArgs(['--retention-days', '30'])).toThrow(/90/);
    expect(() => parsePurgeArgs(['--max-deletes', '99999'])).toThrow();
    expect(parsePurgeArgs(['--apply', '--retention-days', '90'])).toMatchObject({
      apply: true,
      retentionDays: 90,
    });
  });

  it('só é expurgável tombstone antigo sem escrita recente', () => {
    expect(isPurgeableTombstone(tomb(200), cutoff.getTime())).toBe(true);
    expect(isPurgeableTombstone(tomb(200, 10), cutoff.getTime())).toBe(false);
    expect(isPurgeableTombstone(tomb(30), cutoff.getTime())).toBe(false);
    expect(isPurgeableTombstone({ userId: 'u1' }, cutoff.getTime())).toBe(false);
  });

  it('dry-run conta sem apagar; --apply apaga só os expurgáveis', async () => {
    const docs = [
      { id: 'a', data: tomb(200) },
      { id: 'b', data: tomb(300) },
      { id: 'c', data: tomb(200, 5) },
      { id: 'd', data: { userId: 'u1' } },
      // Vivo com deletedAt: null: fora do range (piso > epoch), nem
      // sequer varrido — sem o piso ele seria lido a cada expurgo.
      { id: 'e', data: { userId: 'u1', deletedAt: null } },
    ];
    const dry = fakeDb({ investmentOperations: docs });
    const dryResult = await purgeTombstoneCollection(dry, 'investmentOperations', {
      cutoff,
      maxDeletes: 100,
      apply: false,
    });
    expect(dryResult).toMatchObject({ scanned: 3, candidates: 2, deleted: 0, skippedRecent: 1 });
    expect(dry.store.get('investmentOperations')?.size).toBe(5);

    const real = fakeDb({ investmentOperations: docs });
    const result = await purgeTombstoneCollection(real, 'investmentOperations', {
      cutoff,
      maxDeletes: 100,
      apply: true,
    });
    expect(result).toMatchObject({ candidates: 2, deleted: 2 });
    expect([...(real.store.get('investmentOperations')?.keys() ?? [])].sort()).toEqual([
      'c',
      'd',
      'e',
    ]);
  });

  it('teto por execução marca truncated e para', async () => {
    const docs = Array.from({ length: 5 }, (_, i) => ({
      id: `t${i}`,
      data: tomb(200 + i),
    }));
    const db = fakeDb({ investments: docs });
    const result = await purgeTombstoneCollection(db, 'investments', {
      cutoff,
      maxDeletes: 2,
      apply: true,
    });
    expect(result).toMatchObject({ candidates: 2, deleted: 2, truncated: true });
    expect(db.store.get('investments')?.size).toBe(3);
  });

  it('idempotência vencida: expiresAt e legado velho, sem contar 2x', async () => {
    const docs = [
      {
        id: 'exp',
        data: {
          expiresAt: Timestamp.fromMillis(now.getTime() - DAY),
          createdAt: Timestamp.fromMillis(now.getTime() - 2 * DAY),
        },
      },
      {
        id: 'legacy',
        data: { createdAt: Timestamp.fromMillis(now.getTime() - 30 * DAY) },
      },
      {
        id: 'fresh',
        data: {
          expiresAt: Timestamp.fromMillis(now.getTime() + DAY),
          createdAt: Timestamp.fromMillis(now.getTime() - 1_000),
        },
      },
    ];
    const db = fakeDb({ apiIdempotency: docs });
    const result = await purgeExpiredIdempotency(db, {
      now,
      maxDeletes: 100,
      apply: true,
    });
    expect(result).toMatchObject({ candidates: 2, deleted: 2 });
    expect([...(db.store.get('apiIdempotency')?.keys() ?? [])]).toEqual(['fresh']);
  });
});
