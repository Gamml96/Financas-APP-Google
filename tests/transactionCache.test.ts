import { describe, expect, it } from 'vitest';
import {
  applyTransactionDocChanges,
  isTransactionTombstone,
  isValidCachedTransaction,
  loadTransactionCache,
  memoryTransactionCacheStore,
  planTransactionSync,
  reconcileTransactionSnapshot,
  saveTransactionCache,
  sortTransactions,
} from '../src/services/transactionCache';
import type { Transaction } from '../src/types';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function tx(partial: Partial<Transaction> = {}): Transaction {
  return {
    id: 'tx1',
    userId: 'u1',
    accountId: 'acc1',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Mercado',
    description: 'Compra',
    date: new Date(2026, 11, 1),
    createdAt: new Date(2026, 11, 1),
    ...partial,
  };
}

describe('cache IndexedDB de transações (store em memória)', () => {
  it('round-trip preserva itens, cursor e reconciliação', async () => {
    const store = memoryTransactionCacheStore();
    const cursor = { seconds: Math.floor(NOW / 1000) - 60, nanoseconds: 0, docId: 'tx1' };
    const ok = await saveTransactionCache(
      store,
      'u1',
      [tx(), tx({ id: 'tx2', date: new Date(2026, 11, 5) })],
      { cursor, lastFullSyncAt: NOW - 1000 },
      NOW
    );
    expect(ok).toBe(true);
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.transactions.map((t) => t.id)).toEqual(['tx2', 'tx1']); // date desc
    expect(loaded.transactions[0].date).toBeInstanceOf(Date);
    expect(loaded.meta).toMatchObject({
      cursor,
      lastFullSyncAt: NOW - 1000,
      hasCache: true,
      corruption: null,
    });
    expect(planTransactionSync(loaded.meta, { now: NOW })).toMatchObject({
      mode: 'watermark',
      cursor,
    });
  });

  it('sem cache ou reconciliação vencida (7 dias) sincroniza completo', async () => {
    const store = memoryTransactionCacheStore();
    const empty = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(planTransactionSync(empty.meta, { now: NOW }).mode).toBe('full');

    const cursor = { seconds: Math.floor(NOW / 1000) - 60, nanoseconds: 0, docId: 'tx1' };
    await saveTransactionCache(
      store,
      'u1',
      [tx()],
      { cursor, lastFullSyncAt: NOW - 8 * 24 * 60 * 60 * 1000 },
      NOW
    );
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(planTransactionSync(loaded.meta, { now: NOW })).toMatchObject({
      mode: 'full',
      reason: 'periodic',
    });
    expect(planTransactionSync(loaded.meta, { now: NOW, forceFull: true }).reason).toBe(
      'manual'
    );
  });

  it('legado sem updatedAt: cursorlessReconciled vai de watermark-epoch', async () => {
    const store = memoryTransactionCacheStore();
    await saveTransactionCache(
      store,
      'u1',
      [tx()],
      { cursor: null, lastFullSyncAt: NOW - 1000, cursorlessReconciled: true },
      NOW
    );
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.meta.cursorlessReconciled).toBe(true);
    expect(planTransactionSync(loaded.meta, { now: NOW })).toMatchObject({
      mode: 'watermark',
      reason: 'legacy-no-updated-at',
      cursor: { seconds: 0, nanoseconds: 0, docId: '' },
    });
  });

  it('cursor legado sem docId migra para o piso do instante', async () => {
    const store = memoryTransactionCacheStore();
    await store.set('v1:u1', {
      version: 1,
      userId: 'u1',
      savedAt: NOW,
      cursor: { seconds: Math.floor(NOW / 1000) - 60, nanoseconds: 0 },
      lastFullSyncAt: NOW - 1000,
      items: [],
    });
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.meta.corruption).toBeNull();
    expect(loaded.meta.cursor).toEqual({
      seconds: Math.floor(NOW / 1000) - 60,
      nanoseconds: 0,
      docId: '',
    });
    expect(planTransactionSync(loaded.meta, { now: NOW }).mode).toBe('watermark');
  });

  it('item inválido ou de outro usuário descarta a coleção inteira', async () => {
    const store = memoryTransactionCacheStore();
    await saveTransactionCache(
      store,
      'u1',
      [tx(), tx({ id: 'tx2', userId: 'outro' })],
      { cursor: null, lastFullSyncAt: NOW },
      NOW
    );
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.transactions).toEqual([]);
    expect(loaded.meta.corruption).toBe('invalid-items');
    expect(planTransactionSync(loaded.meta, { now: NOW }).mode).toBe('full');
  });

  it('cursor futuro é corrupção/recuperação, itens hidratam', async () => {
    const store = memoryTransactionCacheStore();
    await store.set('v1:u1', {
      version: 1,
      userId: 'u1',
      savedAt: NOW,
      cursor: { seconds: Math.floor(NOW / 1000) + 3600, nanoseconds: 0 },
      lastFullSyncAt: NOW,
      items: [
        {
          ...tx(),
          date: { __vidiTimestamp: [Math.floor(NOW / 1000), 0] },
          createdAt: { __vidiTimestamp: [Math.floor(NOW / 1000), 0] },
        },
      ],
    });
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.transactions).toHaveLength(1);
    expect(loaded.meta.corruption).toBe('future-cursor');
    expect(loaded.meta.cursor).toBeNull();
  });

  it('falha ao persistir remove o cache velho (cursor não mente)', async () => {
    const store = memoryTransactionCacheStore();
    await saveTransactionCache(store, 'u1', [tx()], { cursor: null, lastFullSyncAt: NOW }, NOW);
    const ok = await saveTransactionCache(
      store,
      'u1',
      [tx()],
      { cursor: null, lastFullSyncAt: NOW, maxChars: 10 },
      NOW
    );
    expect(ok).toBe(false);
    const loaded = await loadTransactionCache(store, 'u1', { now: NOW });
    expect(loaded.meta.hasCache).toBe(false);
  });
});

describe('aplicação incremental e tombstone', () => {
  it('added/modified/removed/tombstone mantêm ordem date desc', () => {
    const current = [tx({ id: 'a', date: new Date(2026, 11, 10) }), tx({ id: 'b', date: new Date(2026, 11, 1) })];
    const next = applyTransactionDocChanges(current, [
      {
        type: 'added',
        id: 'c',
        data: { ...tx({ id: 'c', date: new Date(2026, 11, 20) }) } as unknown as Record<string, unknown>,
      },
      {
        type: 'modified',
        id: 'a',
        data: { ...tx({ id: 'a', amount: 55, date: new Date(2026, 11, 10) }) } as unknown as Record<string, unknown>,
      },
      {
        type: 'modified',
        id: 'b',
        data: { ...tx({ id: 'b' }), deletedAt: new Date() } as unknown as Record<string, unknown>,
      },
    ]);
    expect(next.map((t) => t.id)).toEqual(['c', 'a']);
    expect(next.find((t) => t.id === 'a')?.amount).toBe(55);
    expect(isTransactionTombstone({ deletedAt: new Date() })).toBe(true);
    expect(isTransactionTombstone({ deletedAt: null })).toBe(false);
  });

  it('reconciliação completa remove apagado de verdade e tombstone', () => {
    const current = [tx({ id: 'a' }), tx({ id: 'b' }), tx({ id: 'c' })];
    const next = reconcileTransactionSnapshot(current, [
      { id: 'a', data: { ...tx({ id: 'a' }) } as unknown as Record<string, unknown> },
      {
        id: 'b',
        data: { ...tx({ id: 'b' }), deletedAt: new Date() } as unknown as Record<string, unknown>,
      },
    ]);
    expect(next.map((t) => t.id)).toEqual(['a']);
  });

  it('validação rejeita tombstone e tipo estranho; sort é estável', () => {
    expect(isValidCachedTransaction(tx(), 'u1')).toBe(true);
    expect(isValidCachedTransaction({ ...tx(), deletedAt: new Date() }, 'u1')).toBe(false);
    expect(isValidCachedTransaction({ ...tx(), type: 'outro' }, 'u1')).toBe(false);
    const sorted = sortTransactions([
      tx({ id: 'b', date: new Date(2026, 11, 1) }),
      tx({ id: 'a', date: new Date(2026, 11, 1) }),
    ]);
    expect(sorted.map((t) => t.id)).toEqual(['a', 'b']);
  });
});
