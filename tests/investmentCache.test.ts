import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  advanceWatermark,
  applyInvestmentDocChanges,
  cacheValuesEqual,
  classifyInvestmentSyncError,
  clearInvestmentCache,
  decodeCacheValue,
  deriveInvestmentIndexNotice,
  encodeCacheValue,
  FULL_RECONCILIATION_INTERVAL_MS,
  initialInvestmentSyncState,
  investmentCacheCorruptionMessage,
  investmentCacheKey,
  investmentSyncErrorMessage,
  isFirestoreQuotaError,
  LEGACY_EPOCH_CURSOR,
  isInvestmentCachePersistSuppressed,
  isValidCachedAsset,
  isValidCachedOperation,
  loadInvestmentCache,
  planInvestmentSync,
  reconcileInvestmentSnapshot,
  resetWatermarkForReconciliation,
  resumeInvestmentCachePersist,
  saveInvestmentCacheCollection,
  simulateInvestmentListenerReads,
  transitionInvestmentSync,
  watermarkFromValue,
  type InvestmentCacheStorage,
  type InvestmentCollectionCacheMeta,
} from '../src/services/investmentCache';
import { toDate, type Investment, type InvestmentOperation } from '../src/services/investments';

class FakeStorage implements InvestmentCacheStorage {
  private map = new Map<string, string>();
  failOnSet = false;

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failOnSet) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }
}

/** Timestamp fake com a mesma cara do SDK (toDate + seconds/nanoseconds). */
function fakeTimestamp(seconds: number, nanoseconds: number) {
  return {
    seconds,
    nanoseconds,
    toDate: () => new Date(seconds * 1000 + Math.floor(nanoseconds / 1_000_000)),
  };
}

const asset = (id: string, extra: Record<string, unknown> = {}): Investment =>
  ({
    id,
    userId: 'user-1',
    name: `Ativo ${id}`,
    type: 'stock',
    ticker: id.toUpperCase(),
    updatedAt: fakeTimestamp(1_700_000_200, 0),
    ...extra,
  }) as Investment;

const operation = (id: string, extra: Record<string, unknown> = {}): InvestmentOperation =>
  ({
    id,
    userId: 'user-1',
    investmentId: 'a1',
    type: 'buy',
    date: fakeTimestamp(1_700_000_000, 123_000_000),
    quantity: 10,
    unitPrice: 25.5,
    amount: 255,
    createdAt: fakeTimestamp(1_700_000_100, 456_000_000),
    updatedAt: fakeTimestamp(1_700_000_200, 789_000_000),
    ...extra,
  }) as InvestmentOperation;

const NOW = 1_700_000_300_000;
const META = {
  cursor: { seconds: 1_700_000_200, nanoseconds: 0, docId: 'a1' },
  lastFullSyncAt: NOW,
};
/** Documento confirmado candidato ao cursor composto. */
const wmDoc = (id: string, updatedAt: unknown) => ({ id, updatedAt });

describe('serialização do cache (Timestamp)', () => {
  it('round-trip preserva seconds/nanoseconds aninhados', () => {
    const original = {
      date: fakeTimestamp(1_700_000_000, 123_456_789),
      nested: { manualValueAt: fakeTimestamp(1_700_000_100, 1) },
      list: [fakeTimestamp(1_700_000_200, 999_999_999)],
      plain: 'texto',
      nothing: null,
    };
    const revived = decodeCacheValue(
      JSON.parse(JSON.stringify(encodeCacheValue(original)))
    ) as typeof original & { date: { seconds: number; nanoseconds: number } };
    expect(revived.date).toEqual({ seconds: 1_700_000_000, nanoseconds: 123_456_789 });
    expect(revived.nested.manualValueAt).toEqual({ seconds: 1_700_000_100, nanoseconds: 1 });
    expect(revived.list[0]).toEqual({ seconds: 1_700_000_200, nanoseconds: 999_999_999 });
    expect(revived.plain).toBe('texto');
    expect(revived.nothing).toBeNull();
    expect(toDate(revived.date).getTime()).toBe(1_700_000_000_123);
  });

  it('forma revivida regrava igual (round-trip estável) e Date vira Timestamp', () => {
    const once = encodeCacheValue({ at: { seconds: 10, nanoseconds: 20 } });
    const twice = encodeCacheValue(decodeCacheValue(JSON.parse(JSON.stringify(once))));
    expect(twice).toEqual(once);
    expect(encodeCacheValue({ at: new Date(1_700_000_000_500) })).toEqual({
      at: { __vidiTimestamp: [1_700_000_000, 500_000_000] },
    });
  });

  it('cacheValuesEqual ignora ordem de chaves e forma do Timestamp', () => {
    expect(
      cacheValuesEqual(
        { id: 'a1', date: fakeTimestamp(10, 20), name: 'X' },
        { name: 'X', date: { seconds: 10, nanoseconds: 20 }, id: 'a1' }
      )
    ).toBe(true);
    expect(cacheValuesEqual({ id: 'a1', qty: 1 }, { id: 'a1', qty: 2 })).toBe(false);
  });
});

describe('cache local por usuário com cursor', () => {
  it('salva e hidrata ativos, operações, cursor e reconciliação', () => {
    const storage = new FakeStorage();
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW)).toBe(true);
    expect(
      saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, NOW + 1000)
    ).toBe(true);

    const loaded = loadInvestmentCache(storage, 'user-1');
    expect(loaded.assets).toHaveLength(1);
    expect(loaded.assets[0].ticker).toBe('A1');
    expect(loaded.operations).toHaveLength(1);
    expect(toDate(loaded.operations[0].date).getTime()).toBe(1_700_000_000_123);
    expect(loaded.assetsSavedAt).toBe(NOW);
    expect(loaded.operationsSavedAt).toBe(NOW + 1000);
    expect(loaded.assetsMeta.cursor).toEqual(META.cursor);
    expect(loaded.assetsMeta.lastFullSyncAt).toBe(META.lastFullSyncAt);
    expect(loaded.assetsMeta.hasCache).toBe(true);
  });

  it('não vaza cache entre usuários', () => {
    const storage = new FakeStorage();
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW);
    const other = loadInvestmentCache(storage, 'user-2');
    expect(other.assets).toEqual([]);
    expect(other.assetsMeta.hasCache).toBe(false);
  });

  it('payload v1 (legado, sem cursor) hidrata mas força sync completa', () => {
    const storage = new FakeStorage();
    storage.setItem(
      investmentCacheKey('user-1', 'assets'),
      JSON.stringify({
        version: 1,
        userId: 'user-1',
        savedAt: 111,
        items: [{ id: 'a1', userId: 'user-1', name: 'Meu', type: 'stock' }],
      })
    );
    const loaded = loadInvestmentCache(storage, 'user-1');
    expect(loaded.assets.map((a) => a.id)).toEqual(['a1']);
    expect(loaded.assetsMeta.cursor).toBeNull();
    expect(planInvestmentSync(loaded.assetsMeta).mode).toBe('full');
    expect(planInvestmentSync(loaded.assetsMeta).reason).toBe('legacy-no-cursor');
  });

  it('reconciliada sem updatedAt persiste a marca; próxima abertura é watermark-epoch', () => {
    const storage = new FakeStorage();
    const legacyAsset = asset('a1', { updatedAt: undefined });
    expect(
      saveInvestmentCacheCollection(
        storage,
        'user-1',
        'assets',
        [legacyAsset],
        { cursor: null, lastFullSyncAt: NOW, cursorlessReconciled: true },
        NOW
      )
    ).toBe(true);
    const loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assets.map((a) => a.id)).toEqual(['a1']);
    expect(loaded.assetsMeta.cursor).toBeNull();
    expect(loaded.assetsMeta.cursorlessReconciled).toBe(true);
    const plan = planInvestmentSync(loaded.assetsMeta, { now: NOW + 1000 });
    expect(plan.mode).toBe('watermark');
    expect(plan.reason).toBe('legacy-no-updated-at');
    expect(plan.cursor).toEqual(LEGACY_EPOCH_CURSOR);
  });

  it('marca não persiste sem reconciliação válida nem com cursor real', () => {
    const storage = new FakeStorage();
    // Sem lastFullSyncAt válido: marca ignorada, abertura completa.
    saveInvestmentCacheCollection(
      storage,
      'user-1',
      'assets',
      [asset('a1', { updatedAt: undefined })],
      { cursor: null, lastFullSyncAt: null, cursorlessReconciled: true },
      NOW
    );
    let loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assetsMeta.cursorlessReconciled).toBe(false);
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).mode).toBe('full');
    // Com cursor real, quem manda é o cursor.
    saveInvestmentCacheCollection(
      storage,
      'user-1',
      'assets',
      [asset('a1')],
      { ...META, cursorlessReconciled: true },
      NOW
    );
    loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assetsMeta.cursor).toEqual(META.cursor);
    expect(loaded.assetsMeta.cursorlessReconciled).toBe(false);
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).reason).toBe('watermark');
  });

  it('forma inválida descarta a coleção inteira (nunca cache parcial com watermark)', () => {
    const storage = new FakeStorage();
    const put = (items: unknown[]) =>
      storage.setItem(
        investmentCacheKey('user-1', 'assets'),
        JSON.stringify({ version: 2, userId: 'user-1', savedAt: 111, ...META, items })
      );
    // Item de outro dono no meio de itens válidos
    put([
      { id: 'ok', userId: 'user-1', name: 'Meu', type: 'stock' },
      { id: 'alheio', userId: 'user-2', name: 'Alheio', type: 'stock' },
    ]);
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
    expect(loadInvestmentCache(storage, 'user-1').assetsMeta.hasCache).toBe(false);
    // Tipo desconhecido, nome vazio, id duplicado, tombstone persistido
    put([{ id: 'x', userId: 'user-1', name: 'X', type: 'banana' }]);
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
    put([
      { id: 'x', userId: 'user-1', name: 'X', type: 'stock' },
      { id: 'x', userId: 'user-1', name: 'Y', type: 'stock' },
    ]);
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
    put([{ id: 'x', userId: 'user-1', name: 'X', type: 'stock', deletedAt: { seconds: 1, nanoseconds: 0 } }]);
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
  });

  it('operação com forma inválida descarta a coleção', () => {
    const storage = new FakeStorage();
    storage.setItem(
      investmentCacheKey('user-1', 'operations'),
      JSON.stringify({
        version: 2,
        userId: 'user-1',
        savedAt: 111,
        ...META,
        items: [
          {
            id: 'op1',
            userId: 'user-1',
            investmentId: 'a1',
            type: 'buy',
            date: { __vidiTimestamp: [1_700_000_000, 0] },
            quantity: 'dez',
            unitPrice: 1,
            amount: 10,
          },
        ],
      })
    );
    expect(loadInvestmentCache(storage, 'user-1').operations).toEqual([]);
  });

  it('cache corrompido ou versão errada não quebra', () => {
    const storage = new FakeStorage();
    storage.setItem(investmentCacheKey('user-1', 'assets'), '{não é json');
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
    storage.setItem(
      investmentCacheKey('user-1', 'assets'),
      JSON.stringify({ version: 99, userId: 'user-1', savedAt: 1, items: [asset('a1')] })
    );
    expect(loadInvestmentCache(storage, 'user-1').assets).toEqual([]);
    expect(loadInvestmentCache(null, 'user-1').assets).toEqual([]);
    expect(saveInvestmentCacheCollection(null, 'user-1', 'assets', [asset('a1')], META)).toBe(false);
  });

  it('falha ao persistir remove o cache velho da coleção', () => {
    const storage = new FakeStorage();
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW)).toBe(true);
    storage.failOnSet = true;
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a2')], META, NOW + 1000)).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    expect(loadInvestmentCache(storage, 'user-1').assetsMeta.hasCache).toBe(false);
  });

  it('teto por coleção e teto total removem o cache velho', () => {
    const storage = new FakeStorage();
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW);
    saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, NOW);
    const assetsLen = storage.getItem(investmentCacheKey('user-1', 'assets'))!.length;
    const opsLen = storage.getItem(investmentCacheKey('user-1', 'operations'))!.length;
    // Teto total menor que a soma: salvar operações de novo falha e apaga o velho
    expect(
      saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], {
        ...META,
        maxTotalChars: assetsLen + opsLen - 1,
      })
    ).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'operations'))).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(true);
    // Teto por coleção
    expect(
      saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], {
        ...META,
        maxCollectionChars: 10,
      })
    ).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
  });
});

describe('logout limpa cache e vence o flush de desmontagem', () => {
  it('clear apaga as duas coleções e save posterior não ressuscita', () => {
    const storage = new FakeStorage();
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW);
    saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, NOW);
    clearInvestmentCache(storage, 'user-1', 999);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'operations'))).toBe(false);
    expect(isInvestmentCachePersistSuppressed(storage, 'user-1')).toBe(true);
    // Flush tardio da desmontagem (mesma aba ou outra): não grava.
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW)).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    // Outro usuário não é afetado pela flag.
    expect(saveInvestmentCacheCollection(storage, 'user-2', 'assets', [{ ...asset('a1'), userId: 'user-2' }], META, NOW)).toBe(true);
    // Próximo login monta a tela e libera a persistência.
    resumeInvestmentCachePersist(storage, 'user-1');
    expect(isInvestmentCachePersistSuppressed(storage, 'user-1')).toBe(false);
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, NOW)).toBe(true);
  });
});

describe('watermark: plano e avanço do cursor', () => {
  const meta = (extra: Partial<InvestmentCollectionCacheMeta>): InvestmentCollectionCacheMeta => ({
    savedAt: 1000,
    cursor: { seconds: 1_700_000_200, nanoseconds: 0, docId: 'a1' },
    lastFullSyncAt: 1_700_000_300_000,
    cursorlessReconciled: false,
    hasCache: true,
    corruption: null,
    ...extra,
  });

  it('sem cache => completa; com cursor em dia => watermark', () => {
    expect(planInvestmentSync(meta({ hasCache: false, cursor: null })).reason).toBe('no-cache');
    const plan = planInvestmentSync(meta({}), { now: 1_700_000_300_000 + 1000 });
    expect(plan.mode).toBe('watermark');
    expect(plan.cursor).toEqual({ seconds: 1_700_000_200, nanoseconds: 0, docId: 'a1' });
  });

  it('reconciliação vencida (7 dias) ou manual => completa', () => {
    const now = 1_700_000_300_000 + FULL_RECONCILIATION_INTERVAL_MS;
    expect(planInvestmentSync(meta({}), { now }).reason).toBe('periodic');
    expect(planInvestmentSync(meta({}), { now: now - 1 }).mode).toBe('watermark');
    expect(planInvestmentSync(meta({}), { forceFull: true }).reason).toBe('manual');
    expect(planInvestmentSync(meta({ lastFullSyncAt: null })).reason).toBe('periodic');
  });

  it('legado reconciliado sem updatedAt não repete sync completa (loop)', () => {
    const legacy = meta({ cursor: null, cursorlessReconciled: true });
    const plan = planInvestmentSync(legacy, { now: 1_700_000_300_000 + 1000 });
    expect(plan.mode).toBe('watermark');
    expect(plan.reason).toBe('legacy-no-updated-at');
    expect(plan.cursor).toEqual(LEGACY_EPOCH_CURSOR);
    // Reconciliação vencida continua forçando a completa periódica.
    const due = planInvestmentSync(legacy, {
      now: 1_700_000_300_000 + FULL_RECONCILIATION_INTERVAL_MS,
    });
    expect(due).toEqual({ mode: 'full', reason: 'periodic', cursor: null });
    // Manual também.
    expect(planInvestmentSync(legacy, { forceFull: true }).reason).toBe('manual');
  });

  it('sem a marca, cursor null continua forçando completa (v1/perdido)', () => {
    expect(
      planInvestmentSync(meta({ cursor: null }), { now: 1_700_000_300_000 }).reason
    ).toBe('legacy-no-cursor');
    // Marca sem reconciliação válida não sustenta watermark.
    expect(
      planInvestmentSync(meta({ cursor: null, cursorlessReconciled: true, lastFullSyncAt: null }), {
        now: 1_700_000_300_000,
      }).reason
    ).toBe('legacy-no-cursor');
  });

  it('avanço a partir do epoch: sem candidato mantém, com updatedAt vira cursor real', () => {
    expect(advanceWatermark(LEGACY_EPOCH_CURSOR, [])).toEqual(LEGACY_EPOCH_CURSOR);
    expect(
      advanceWatermark(LEGACY_EPOCH_CURSOR, [wmDoc('x', null), wmDoc('y', undefined)])
    ).toEqual(LEGACY_EPOCH_CURSOR);
    expect(
      advanceWatermark(LEGACY_EPOCH_CURSOR, [
        wmDoc('doc1', fakeTimestamp(1_700_000_200, 500_000_000)),
      ])
    ).toEqual({ seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: 'doc1' });
    // updatedAt futuro envenenado não avança nem derruba o epoch.
    expect(
      advanceWatermark(LEGACY_EPOCH_CURSOR, [wmDoc('futuro', fakeTimestamp(1_800_000_000, 0))], {
        now: 1_700_000_300_000,
      })
    ).toEqual(LEGACY_EPOCH_CURSOR);
  });

  it('avanço composto sem folga: mesmo instante desempata por docId e é estável', () => {
    const cursor = advanceWatermark(null, [
      wmDoc('b', fakeTimestamp(1_700_000_200, 500_000_000)),
      wmDoc('a', fakeTimestamp(1_700_000_200, 500_000_000)),
      wmDoc('z', fakeTimestamp(1_700_000_100, 0)),
      wmDoc('sem-data', null),
      wmDoc('lixo', 'lixo'),
    ]);
    // Sem overlap: o cursor é exatamente o par mais adiante; o
    // startAfter da próxima abertura não relê nem 'a' nem 'b'.
    expect(cursor).toEqual({
      seconds: 1_700_000_200,
      nanoseconds: 500_000_000,
      docId: 'b',
    });
    expect(
      advanceWatermark(cursor, [wmDoc('b', fakeTimestamp(1_700_000_200, 500_000_000))])
    ).toEqual(cursor);
    // Documento gravado depois no MESMO instante com docId maior entra
    // (era o caso que a folga de 100 ms cobria relendo); com docId
    // menor, o startAfter já o exclui e o cursor não regride.
    expect(
      advanceWatermark(cursor, [wmDoc('c', fakeTimestamp(1_700_000_200, 500_000_000))])
    ).toEqual({ seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: 'c' });
    expect(
      advanceWatermark(cursor, [wmDoc('a', fakeTimestamp(1_700_000_200, 500_000_000))])
    ).toEqual(cursor);
    // Sem candidato, mantém; candidato velho não regride.
    expect(advanceWatermark(cursor, [])).toEqual(cursor);
    expect(advanceWatermark(cursor, [wmDoc('velho', fakeTimestamp(1_600_000_000, 0))])).toEqual(
      cursor
    );
    // Cursor legado sem docId migra para o piso '' do mesmo instante.
    expect(
      advanceWatermark({ seconds: 1_700_000_200, nanoseconds: 500_000_000 }, [])
    ).toEqual({ seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: '' });
  });

  it('watermarkFromValue aceita Timestamp, forma do cache, Date e ISO', () => {
    expect(watermarkFromValue(fakeTimestamp(10, 20))).toEqual({
      seconds: 10,
      nanoseconds: 20,
      docId: '',
    });
    expect(watermarkFromValue({ seconds: 10, nanoseconds: 20 })).toEqual({
      seconds: 10,
      nanoseconds: 20,
      docId: '',
    });
    expect(watermarkFromValue(new Date(10_500))).toEqual({
      seconds: 10,
      nanoseconds: 500_000_000,
      docId: '',
    });
    expect(watermarkFromValue('1970-01-01T00:00:10.500Z')).toEqual({
      seconds: 10,
      nanoseconds: 500_000_000,
      docId: '',
    });
    expect(watermarkFromValue(null)).toBeNull();
    expect(watermarkFromValue({ seconds: 'x', nanoseconds: 0 })).toBeNull();
  });
});

describe('aplicação incremental de docChanges() e tombstone', () => {
  it('added/modified/removed sobre o estado, preservando ordem e referências', () => {
    const a1 = asset('a1');
    const a2 = asset('a2');
    const a3 = asset('a3');
    const next = applyInvestmentDocChanges([a1, a2, a3], [
      { type: 'modified', id: 'a2', data: { userId: 'user-1', name: 'Novo nome', type: 'fii' } },
      { type: 'removed', id: 'a1' },
      { type: 'added', id: 'a4', data: { userId: 'user-1', name: 'Ativo a4', type: 'etf' } },
    ]);
    expect(next.map((a) => a.id)).toEqual(['a2', 'a3', 'a4']);
    expect(next[0].name).toBe('Novo nome');
    expect(next[1]).toBe(a3);
  });

  it('tombstone (deletedAt) remove do estado, venha como added ou modified', () => {
    const a1 = asset('a1');
    const a2 = asset('a2');
    const tombstone = {
      userId: 'user-1',
      name: 'Ativo a1',
      type: 'stock',
      deletedAt: fakeTimestamp(1_700_000_300, 0),
      updatedAt: fakeTimestamp(1_700_000_300, 0),
    };
    expect(applyInvestmentDocChanges([a1, a2], [{ type: 'modified', id: 'a1', data: tombstone }]).map((a) => a.id)).toEqual(['a2']);
    expect(applyInvestmentDocChanges([a1, a2], [{ type: 'added', id: 'a1', data: tombstone }]).map((a) => a.id)).toEqual(['a2']);
    // Tombstone de item que nem está no cache: nada muda, mesma referência.
    const current = [a2];
    expect(applyInvestmentDocChanges(current, [{ type: 'added', id: 'a1', data: tombstone }])).toBe(current);
  });

  it('sem mudança de fato devolve a mesma lista (snapshot metadata-only não re-renderiza)', () => {
    const current = [asset('a1')];
    expect(applyInvestmentDocChanges(current, [])).toBe(current);
  });

  it('reconciliação completa remove apagado de verdade e tombstone', () => {
    const a1 = asset('a1');
    const apagado = asset('apagado');
    const excluido = asset('excluido');
    const next = reconcileInvestmentSnapshot([a1, apagado, excluido], [
      { id: 'a1', data: { userId: 'user-1', name: 'Ativo a1', type: 'stock', ticker: 'A1', updatedAt: fakeTimestamp(1_700_000_200, 0) } },
      { id: 'excluido', data: { userId: 'user-1', name: 'Ativo excluido', type: 'stock', deletedAt: fakeTimestamp(1_700_000_300, 0) } },
    ]);
    expect(next.map((a) => a.id)).toEqual(['a1']);
    expect(next[0]).toBe(a1);
  });
});

describe('máquina de estados da sincronização', () => {
  const quotaError = Object.assign(new Error('Quota exceeded.'), {
    code: 'firestore/resource-exhausted',
  });

  it('cache-snapshot não confirma nem avança savedAt; servidor confirma', () => {
    let state = initialInvestmentSyncState('watermark', 111);
    state = transitionInvestmentSync(state, { type: 'cache-snapshot' });
    expect(state.status).toBe('syncing');
    expect(state.savedAt).toBe(111);
    state = transitionInvestmentSync(state, { type: 'server-confirmed', savedAt: 222 });
    expect(state.status).toBe('synced');
    expect(state.savedAt).toBe(222);
    expect(state.errorKind).toBeNull();
  });

  it('erro de cota vira estado error/quota mantendo savedAt; reconfirma limpa', () => {
    let state = initialInvestmentSyncState('watermark', 111);
    state = transitionInvestmentSync(state, { type: 'error', error: quotaError });
    expect(state.status).toBe('error');
    expect(state.errorKind).toBe('quota');
    expect(state.savedAt).toBe(111);
    state = transitionInvestmentSync(state, { type: 'start', mode: 'full' });
    expect(state.status).toBe('syncing');
    expect(state.mode).toBe('full');
    state = transitionInvestmentSync(state, { type: 'server-confirmed', savedAt: 333 });
    expect(state.status).toBe('synced');
    expect(state.errorKind).toBeNull();
  });

  it('classifica cota, offline, índice ausente e outro', () => {
    expect(isFirestoreQuotaError(quotaError)).toBe(true);
    expect(classifyInvestmentSyncError(Object.assign(new Error('x'), { code: 'firestore/unavailable' }))).toBe('offline');
    expect(
      classifyInvestmentSyncError(
        Object.assign(new Error('The query requires an index. You can create it here: ...'), {
          code: 'firestore/failed-precondition',
        })
      )
    ).toBe('index');
    expect(classifyInvestmentSyncError(new Error('unavailable'))).toBe('other');
  });

  it('mensagens: com cache avisa desatualização; sem cache explica', () => {
    const withCache = investmentSyncErrorMessage(quotaError, {
      hasCachedData: true,
      cachedAt: 1_700_000_000_000,
    });
    expect(withCache).toContain('Cota de leituras do Firestore atingida');
    expect(withCache).toContain('salvos neste aparelho');
    expect(withCache).toContain('desatualizados');
    expect(investmentSyncErrorMessage(quotaError, { hasCachedData: false })).toContain('ainda não há cópia');
  });
});

describe('simulação honesta de leituras (regra dos 30 min + watermark)', () => {
  it('47 ativos + 1.140 operações, 30 aberturas espaçadas, 3 alterados/abertura', () => {
    const sim = simulateInvestmentListenerReads({
      assetCount: 47,
      operationCount: 1140,
      opens: 30,
      changedPerOpen: 3,
    });
    expect(sim.docsPerOpen).toBe(1187);
    // Query inteira a cada abertura: 30 × 1.187.
    expect(sim.readsFullQueryEveryOpen).toBe(35_610);
    // Só cache persistente, desconexão >30 min: cobra como query nova,
    // ou seja, NÃO economiza entre aberturas espaçadas.
    expect(sim.readsPersistentCacheOnly).toBe(35_610);
    // Watermark: 1ª completa + 29 × (3 alterados + 1 da query vazia).
    expect(sim.readsWithWatermark).toBe(1187 + 29 * 4);
    expect(sim.savedPctVsFull).toBeGreaterThan(96);
    expect(sim.savedPctVsFull).toBeLessThan(97);
  });

  it('cache persistente só economiza em reconexão dentro de 30 min', () => {
    const sim = simulateInvestmentListenerReads({
      assetCount: 47,
      operationCount: 1140,
      opens: 30,
      changedPerOpen: 3,
      disconnectOver30Min: false,
    });
    expect(sim.readsPersistentCacheOnly).toBe(1187 + 29 * 3);
  });

  it('sem alterações, watermark cobra o mínimo de 1 por query (2/abertura)', () => {
    const sim = simulateInvestmentListenerReads({
      assetCount: 47,
      operationCount: 1140,
      opens: 10,
      changedPerOpen: 0,
    });
    expect(sim.readsWithWatermark).toBe(1187 + 9 * 2);
  });

  it('reconciliações completas do período entram na conta', () => {
    const sim = simulateInvestmentListenerReads({
      assetCount: 47,
      operationCount: 1140,
      opens: 30,
      changedPerOpen: 3,
      fullReconciliations: 4, // ~1 por semana em 30 aberturas diárias
    });
    expect(sim.readsWithWatermark).toBe(1187 + 4 * 1187 + 25 * 4);
  });

  it('aplicar 3 mudanças em 1.187 documentos só cria 3 objetos novos', () => {
    const current = Array.from({ length: 1187 }, (_, i) => asset(`a${i}`));
    const next = applyInvestmentDocChanges(current, [
      { type: 'modified', id: 'a10', data: { userId: 'user-1', name: 'Mudou', type: 'stock' } },
      { type: 'modified', id: 'a500', data: { userId: 'user-1', name: 'Mudou 2', type: 'stock' } },
      { type: 'added', id: 'novo', data: { userId: 'user-1', name: 'Novo', type: 'stock' } },
    ]);
    const reused = next.filter((item, index) => item === current[index]).length;
    expect(next).toHaveLength(1188);
    expect(reused).toBe(1185);
  });
});

describe('teto anti-futuro do cursor e reset na reconciliação', () => {
  const legit = fakeTimestamp(1_700_000_200, 500_000_000);
  const future = fakeTimestamp(1_700_000_200 + 86_400, 0); // +1 dia vs NOW
  const poisonedCursor = { seconds: 1_700_000_200 + 86_400, nanoseconds: 0, docId: 'veneno' };

  it('updatedAt futuro não avança o cursor além do teto (nem clampar)', () => {
    // Só o futuro: cursor não nasce.
    expect(advanceWatermark(null, [wmDoc('futuro', future)], { now: NOW })).toBeNull();
    // Futuro + legítimo: vale o legítimo exato, sem folga.
    expect(
      advanceWatermark(null, [wmDoc('futuro', future), wmDoc('ok', legit)], { now: NOW })
    ).toEqual({ seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: 'ok' });
    // Cursor são + só futuro: fica onde estava (doc futuro relê depois).
    const cursor = { seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: 'ok' };
    expect(advanceWatermark(cursor, [wmDoc('futuro', future)], { now: NOW })).toEqual(cursor);
  });

  it('skew pequeno (relógio do servidor adiantado) ainda avança', () => {
    const slightlyAhead = fakeTimestamp(NOW / 1000 + 60, 0);
    expect(advanceWatermark(null, [wmDoc('ok', slightlyAhead)], { now: NOW })).toEqual({
      seconds: NOW / 1000 + 60,
      nanoseconds: 0,
      docId: 'ok',
    });
  });

  it('cursor já envenenado perde o piso: sem candidato são vira null', () => {
    expect(advanceWatermark(poisonedCursor, [], { now: NOW })).toBeNull();
    expect(advanceWatermark(poisonedCursor, [wmDoc('futuro', future)], { now: NOW })).toBeNull();
    // Com candidato são, reseta para ele em vez de manter o veneno.
    expect(advanceWatermark(poisonedCursor, [wmDoc('ok', legit)], { now: NOW })).toEqual({
      seconds: 1_700_000_200,
      nanoseconds: 500_000_000,
      docId: 'ok',
    });
  });

  it('reconciliação completa reseta: regride, esvazia e ignora futuro', () => {
    const highCursor = { seconds: 1_700_000_250, nanoseconds: 0, docId: 'alto' };
    // Avanço normal nunca regride...
    expect(advanceWatermark(highCursor, [wmDoc('ok', legit)], { now: NOW })).toEqual(highCursor);
    // ...mas o reset a partir do conjunto autoritativo regride.
    expect(resetWatermarkForReconciliation([wmDoc('ok', legit)], { now: NOW })).toEqual({
      seconds: 1_700_000_200,
      nanoseconds: 500_000_000,
      docId: 'ok',
    });
    expect(
      advanceWatermark(highCursor, [wmDoc('ok', legit)], { now: NOW, reset: true })
    ).toEqual({ seconds: 1_700_000_200, nanoseconds: 500_000_000, docId: 'ok' });
    // Coleção vazia / só futuro / só legado sem updatedAt: sem cursor.
    expect(resetWatermarkForReconciliation([], { now: NOW })).toBeNull();
    expect(resetWatermarkForReconciliation([wmDoc('futuro', future)], { now: NOW })).toBeNull();
    expect(
      resetWatermarkForReconciliation([wmDoc('x', null), wmDoc('y', undefined)], { now: NOW })
    ).toBeNull();
  });

  it('gravar nunca persiste cursor futuro/malformado', () => {
    const storage = new FakeStorage();
    expect(
      saveInvestmentCacheCollection(
        storage,
        'user-1',
        'assets',
        [asset('a1')],
        { cursor: poisonedCursor, lastFullSyncAt: NOW },
        NOW
      )
    ).toBe(true);
    const loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assets).toHaveLength(1); // itens hidratam
    expect(loaded.assetsMeta.cursor).toBeNull(); // veneno não persiste
    expect(loaded.assetsMeta.corruption).toBeNull(); // já saneado na gravação
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).mode).toBe('full');
  });
});

describe('cursor corrompido vira erro/recuperação, não silêncio', () => {
  const putAssets = (storage: FakeStorage, payload: Record<string, unknown>) =>
    storage.setItem(
      investmentCacheKey('user-1', 'assets'),
      JSON.stringify({
        version: 2,
        userId: 'user-1',
        savedAt: NOW,
        cursor: META.cursor,
        lastFullSyncAt: NOW,
        items: [{ id: 'a1', userId: 'user-1', name: 'Meu', type: 'stock' }],
        ...payload,
      })
    );

  it('cursor futuro no disco: itens hidratam, cursor cai, plano é recuperação', () => {
    const storage = new FakeStorage();
    putAssets(storage, { cursor: { seconds: NOW / 1000 + 86_400, nanoseconds: 0 } });
    const loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assets.map((a) => a.id)).toEqual(['a1']);
    expect(loaded.assetsMeta.cursor).toBeNull();
    expect(loaded.assetsMeta.corruption).toBe('future-cursor');
    const plan = planInvestmentSync(loaded.assetsMeta, { now: NOW });
    expect(plan.mode).toBe('full');
    expect(plan.reason).toBe('corrupt-cursor');
    expect(plan.cursor).toBeNull();
  });

  it('cursor malformado ou sem reconciliação válida: invalid-cursor', () => {
    const storage = new FakeStorage();
    for (const payload of [
      { cursor: { seconds: 'amanhã', nanoseconds: 0 } },
      { cursor: { seconds: 1_700_000_200.5, nanoseconds: 0 } },
      { cursor: { seconds: 1_700_000_200, nanoseconds: 1_000_000_000 } },
      { cursor: { seconds: -5, nanoseconds: 0 } },
      { cursor: { seconds: 1_700_000_200, nanoseconds: 0, docId: 42 } },
      { cursor: { seconds: 1_700_000_200, nanoseconds: 0, docId: 'a/b' } },
      { lastFullSyncAt: null },
      { lastFullSyncAt: NOW + 86_400_000 },
    ]) {
      putAssets(storage, payload);
      const loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
      expect(loaded.assets).toHaveLength(1);
      expect(loaded.assetsMeta.cursor).toBeNull();
      expect(loaded.assetsMeta.corruption).toBe('invalid-cursor');
      expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).reason).toBe('corrupt-cursor');
    }
  });

  it('cursor legado sem docId migra para o piso do instante, sem corrupção', () => {
    const storage = new FakeStorage();
    putAssets(storage, { cursor: { seconds: 1_700_000_200, nanoseconds: 0 } });
    const loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assetsMeta.corruption).toBeNull();
    expect(loaded.assetsMeta.cursor).toEqual({
      seconds: 1_700_000_200,
      nanoseconds: 0,
      docId: '',
    });
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).mode).toBe('watermark');
  });

  it('payload/itens corrompidos: corrupt-cache, sem fingir que não havia cache', () => {
    const storage = new FakeStorage();
    storage.setItem(investmentCacheKey('user-1', 'assets'), '{não é json');
    let loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assets).toEqual([]);
    expect(loaded.assetsMeta.hasCache).toBe(false);
    expect(loaded.assetsMeta.corruption).toBe('invalid-payload');
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).reason).toBe('corrupt-cache');

    putAssets(storage, {
      items: [{ id: 'x', userId: 'user-1', name: 'X', type: 'banana' }],
    });
    loaded = loadInvestmentCache(storage, 'user-1', { now: NOW });
    expect(loaded.assetsMeta.corruption).toBe('invalid-items');
    expect(planInvestmentSync(loaded.assetsMeta, { now: NOW }).reason).toBe('corrupt-cache');
  });

  it('estado nasce em erro/recuperação e a confirmação do servidor limpa', () => {
    let state = initialInvestmentSyncState('full', NOW, 'future-cursor');
    expect(state.status).toBe('error');
    expect(state.errorKind).toBe('corrupt-cache');
    expect(investmentCacheCorruptionMessage('future-cursor')).toContain('inválido');
    state = transitionInvestmentSync(state, { type: 'start', mode: 'full' });
    expect(state.status).toBe('syncing');
    state = transitionInvestmentSync(state, { type: 'server-confirmed', savedAt: NOW + 1 });
    expect(state.status).toBe('synced');
    expect(state.errorKind).toBeNull();
    // Evento explícito também marca recuperação.
    state = transitionInvestmentSync(state, { type: 'corrupt-cache' });
    expect(state.status).toBe('error');
    expect(state.errorKind).toBe('corrupt-cache');
  });

  it('meta em memória com cursor futuro também cai em recuperação no plano', () => {
    const plan = planInvestmentSync(
      {
        savedAt: NOW,
        cursor: { seconds: NOW / 1000 + 86_400, nanoseconds: 0 },
        lastFullSyncAt: NOW,
        cursorlessReconciled: false,
        hasCache: true,
        corruption: null,
      },
      { now: NOW }
    );
    expect(plan).toEqual({ mode: 'full', reason: 'corrupt-cursor', cursor: null });
  });
});

describe('hidratação valida derivativo, corporateKind e type', () => {
  const derivativeOp = (extra: Record<string, unknown> = {}) => ({
    id: 'op-deriv',
    userId: 'user-1',
    investmentId: 'a1',
    type: 'derivative',
    date: { seconds: 1_700_000_000, nanoseconds: 0 },
    quantity: 100,
    unitPrice: 1.5,
    amount: 150,
    derivativeKind: 'option',
    derivativeCode: 'BBASK219', // K = call de novembro
    derivativeSide: 'buy',
    optionType: 'call',
    derivativeExpiry: '2026-11-20',
    derivativeUnderlying: 'BBAS',
    ...extra,
  });
  const plainOp = (extra: Record<string, unknown> = {}) => ({
    id: 'op1',
    userId: 'user-1',
    investmentId: 'a1',
    type: 'buy',
    date: { seconds: 1_700_000_000, nanoseconds: 0 },
    quantity: 10,
    unitPrice: 25.5,
    amount: 255,
    ...extra,
  });

  it('derivativo consistente hidrata; inconsistências descartam', () => {
    expect(isValidCachedOperation(derivativeOp(), 'user-1')).toBe(true);
    for (const extra of [
      { optionType: 'put' }, // letra K é call
      { derivativeCode: 'BBASW219' }, // W fora de A-X
      { derivativeCode: 'banana' },
      { derivativeUnderlying: 'PETR' }, // base != raiz do código
      { derivativeSide: 'hold' },
      { derivativeKind: 'future' },
      { derivativeExpiry: '2026-02-30' },
      { derivativeExpiry: '20/11/2026' },
      { amount: 999 }, // amount != quantidade x prêmio
      { quantity: 0 },
      { derivativeExerciseCode: 'BBASK219' }, // flag não vale em derivativo
    ]) {
      expect(isValidCachedOperation(derivativeOp(extra), 'user-1')).toBe(false);
    }
    // Put consistente (letra M-X) hidrata.
    expect(
      isValidCachedOperation(
        derivativeOp({ derivativeCode: 'BBASW219'.replace('W', 'X'), optionType: 'put' }),
        'user-1'
      )
    ).toBe(true);
  });

  it('campo de derivativo fora de derivative e flag de exercício inválida descartam', () => {
    expect(isValidCachedOperation(plainOp({ derivativeCode: 'BBASK219' }), 'user-1')).toBe(false);
    expect(isValidCachedOperation(plainOp({ derivativeKind: 'option' }), 'user-1')).toBe(false);
    expect(
      isValidCachedOperation(plainOp({ derivativeExerciseCode: 'BBASK219' }), 'user-1')
    ).toBe(true);
    expect(
      isValidCachedOperation(plainOp({ derivativeExerciseCode: 'lixo' }), 'user-1')
    ).toBe(false);
    expect(
      isValidCachedOperation(
        plainOp({ type: 'income', incomeKind: 'dividend', derivativeExerciseCode: 'BBASK219' }),
        'user-1'
      )
    ).toBe(false);
  });

  it('corporateKind/incomeKind/adjustMode/source inválidos descartam; legado ausente ok', () => {
    expect(
      isValidCachedOperation(plainOp({ type: 'corporate', corporateKind: 'bonus' }), 'user-1')
    ).toBe(true);
    expect(isValidCachedOperation(plainOp({ type: 'corporate' }), 'user-1')).toBe(true);
    expect(
      isValidCachedOperation(plainOp({ type: 'corporate', corporateKind: 'desdobro' }), 'user-1')
    ).toBe(false);
    expect(
      isValidCachedOperation(plainOp({ type: 'income', incomeKind: 'banana' }), 'user-1')
    ).toBe(false);
    expect(
      isValidCachedOperation(plainOp({ type: 'adjust', adjustMode: 'banana' }), 'user-1')
    ).toBe(false);
    expect(isValidCachedOperation(plainOp({ source: 'planilha' }), 'user-1')).toBe(false);
    expect(isValidCachedOperation(plainOp({ quantity: -1 }), 'user-1')).toBe(false);
    expect(isValidCachedOperation(plainOp({ type: 'banana' }), 'user-1')).toBe(false);
  });

  it('type de ativo fora do modelo (crypto/other) descarta a coleção', () => {
    const base = { id: 'a1', userId: 'user-1', name: 'Meu' };
    for (const type of ['stock', 'fii', 'etf', 'fund', 'fixed_income']) {
      expect(isValidCachedAsset({ ...base, type }, 'user-1')).toBe(true);
    }
    for (const type of ['crypto', 'other', 'banana']) {
      expect(isValidCachedAsset({ ...base, type }, 'user-1')).toBe(false);
    }
  });
});

describe('indexNotice limpa quando o índice volta a funcionar', () => {
  const indexError = Object.assign(new Error('The query requires an index.'), {
    code: 'firestore/failed-precondition',
  });

  it('fallback arma no erro de índice e só limpa com watermark confirmado', () => {
    let state = initialInvestmentSyncState('watermark', NOW);
    expect(deriveInvestmentIndexNotice(state)).toBeNull();
    state = transitionInvestmentSync(state, { type: 'error', error: indexError });
    expect(state.indexFallback).toBe(true);
    expect(deriveInvestmentIndexNotice(state)).toContain('Índice de sincronização');
    // Cai para completa: confirmar a completa NÃO prova o índice.
    state = transitionInvestmentSync(state, { type: 'start', mode: 'full' });
    expect(deriveInvestmentIndexNotice(state)).not.toBeNull();
    state = transitionInvestmentSync(state, { type: 'server-confirmed', savedAt: NOW + 1 });
    expect(state.status).toBe('synced');
    expect(deriveInvestmentIndexNotice(state)).not.toBeNull();
    // Nova tentativa de watermark (ex.: Sincronizar tudo): aviso fica
    // até o servidor confirmar a query com índice.
    state = transitionInvestmentSync(state, { type: 'start', mode: 'watermark' });
    expect(deriveInvestmentIndexNotice(state)).not.toBeNull();
    state = transitionInvestmentSync(state, { type: 'server-confirmed', savedAt: NOW + 2 });
    expect(state.indexFallback).toBe(false);
    expect(deriveInvestmentIndexNotice(state)).toBeNull();
  });

  it('erro que não é de índice não arma o aviso', () => {
    let state = initialInvestmentSyncState('watermark', NOW);
    state = transitionInvestmentSync(state, {
      type: 'error',
      error: Object.assign(new Error('Quota exceeded.'), { code: 'firestore/resource-exhausted' }),
    });
    expect(state.indexFallback).toBe(false);
    expect(deriveInvestmentIndexNotice(state)).toBeNull();
  });
});

describe('fiação no app (fonte)', () => {
  const view = readFileSync(new URL('../src/components/InvestmentsView.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const firebase = readFileSync(new URL('../src/firebase.ts', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/v1.ts', import.meta.url), 'utf8');

  it('listener de watermark composto com includeMetadataChanges e flush no pagehide', () => {
    // Query composta sem overlap: orderBy(updatedAt) +
    // orderBy(documentId()) + startAfter(updatedAt, docId), sem o
    // where('updatedAt', '>', cursor) antigo (que relia a folga).
    const helper = readFileSync(new URL('../src/services/watermarkQuery.ts', import.meta.url), 'utf8');
    expect(helper).toContain("orderBy('updatedAt')");
    expect(helper).toContain('orderBy(documentId())');
    expect(helper).toContain('startAfter(updatedAt, doc(db, collectionName, cursor.docId))');
    expect(view).toContain('watermarkQueryConstraints(db, firestoreCollection, runtime.cursor)');
    expect(view).not.toContain("'updatedAt',\n                '>',");

    expect(app).toContain("watermarkQueryConstraints(db, 'transactions', runtime.cursor)");
    expect(firebase).toContain('documentId');
    expect(firebase).toContain('startAfter');
    expect(view).toContain('{ includeMetadataChanges: true }');
    expect(view).toContain("window.addEventListener('pagehide', onPageHide)");
    expect(view).toContain('planInvestmentSync');
  });

  it('sync completa reseta o cursor e corrupção/índice derivam do estado', () => {
    // Reset só na reconciliação completa ainda não registrada.
    expect(view).toContain(
      "runtime.mode === 'full' && runtime.fullReconciled && !runtime.fullSyncRecorded"
    );
    // meta.corruption entra no estado inicial e na mensagem da tela.
    expect(view).toContain('initialCache.assetsMeta.corruption');
    expect(view).toContain('metas.operations.corruption');
    expect(view).toContain('investmentCacheCorruptionMessage');
    expect(view).toContain("type: 'corrupt-cache'");
    // Banner de índice derivado dos estados, sem setState próprio.
    expect(view).toContain(
      'deriveInvestmentIndexNotice(syncStates.assets, syncStates.operations)'
    );
    expect(view).not.toContain('setIndexNotice');
  });

  it('key por usuário+seção remonta a tela por usuário', () => {
    expect(app).toContain('key={`${user.uid}-${activeView}`}');
  });

  it('IR/DARF fica na seção do menu Mais, fora da página de Investimentos', () => {
    const layout = readFileSync('src/components/layout.tsx', 'utf8');
    const view = readFileSync('src/components/InvestmentsView.tsx', 'utf8');
    expect(layout).toContain("{ label: 'IR/DARF', icon: Receipt, onClick: onDarf }");
    expect(app).toContain("onDarf={() => setActiveView('darf')}");
    expect(app).toContain("section={activeView === 'darf' ? 'darf' : 'investments'}");
    // O card só renderiza na seção darf (um único uso no arquivo).
    expect(view.match(/<IrDarfCard/g)).toHaveLength(1);
    expect(view).toContain("if (section === 'darf')");
  });

  it('toda escrita de investimentos do app carimba updatedAt com serverTimestamp', () => {
    expect(view).not.toContain('updatedAt: Timestamp.now()');
    const writes = [...view.matchAll(/updatedAt: serverTimestamp\(\),/g)];
    // criações (7) + edições (3) + tombstones (operação, lote, ativo)
    expect(writes.length).toBeGreaterThanOrEqual(13);
    expect(view).not.toContain('deleteDoc(doc(db, \'investment');
    expect(view).not.toContain('batch.delete(doc(db, \'investment');
    expect(view).toContain('deletedAt: serverTimestamp(),');
  });

  it('criar/editar/excluir/importar passam pela guarda de sincronização e há indicador', () => {
    // Criação também: ativo novo pode duplicar o que já existe no
    // servidor e operação nova pode duplicar lançamento de outro aparelho.
    expect(view).toContain("'Criar este investimento'");
    expect(view).toContain("'Criar esta operação'");
    expect(view).toContain("'Editar este investimento'");
    expect(view).toContain("'Editar esta operação'");
    expect(view).toContain("confirmIfNotSynced('Importar o extrato da B3')");
    expect(view).toContain("confirmIfNotSynced('Excluir esta operação')");
    expect(view).toContain("confirmIfNotSynced('Excluir este investimento')");
    expect(view).toContain('Sincronizando com o servidor…');
    expect(view).toContain('Sincronizar tudo');
  });

  it('logout limpa cache local e IndexedDB sem ficar morto', () => {
    // Orquestração única no App + logoutFlow; firebase.ts não duplica
    // (a cópia antiga impedia o signOut se a espera de escritas falhasse).
    expect(app).toContain('runLogoutFlow');
    expect(app).toContain('clearIndexedDbPersistence(db)');
    expect(app).toContain('terminate(db)');
    expect(app).toContain('Não foi possível sair agora');
    expect(firebase).not.toContain('export async function logout');
  });

  it('legado sem updatedAt persiste a marca e ouve watermark-epoch', () => {
    expect(view).toContain('cursorlessReconciled');
    expect(view).toContain('LEGACY_EPOCH_CURSOR');
  });

  it('API exclui via tombstone e filtra excluídos das leituras', () => {
    // Tombstone com serverTimestamp (lote do ativo, ativo e operação):
    // deletedAt + updatedAt juntos, senão o watermark não enxerga.
    const tombstones = [
      ...api.matchAll(
        /deletedAt: FieldValue\.serverTimestamp\(\),\s*\n\s*updatedAt: FieldValue\.serverTimestamp\(\),/g
      ),
    ];
    expect(tombstones.length).toBeGreaterThanOrEqual(3);
    expect(api).toContain('isTombstoned');
  });

  it('rules limitam updatedAt/deletedAt a request.time + 5 min sem quebrar legado', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    // Teto anti-futuro nas coleções do watermark/resumo.
    expect(rules).toContain("data[field] <= request.time + duration.value(5, 'm')");
    const writeTsUses = [...rules.matchAll(/optWriteTs\(data, '(updatedAt|deletedAt)'\)/g)];
    expect(writeTsUses).toHaveLength(9); // investments/operations/transactions/budgets (2 cada) + userSummaries (updatedAt)
    // Ausente/null continua válido (legado sem updatedAt não quebra).
    expect(rules).toContain("return !(field in data) || data[field] == null ||");
  });

  it('índice composto userId+updatedAt declarado para as duas coleções', () => {
    const indexes = JSON.parse(
      readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8')
    ) as { indexes: { collectionGroup: string; fields: { fieldPath: string }[] }[] };
    for (const collectionGroup of ['investments', 'investmentOperations']) {
      const index = indexes.indexes.find((i) => i.collectionGroup === collectionGroup);
      expect(index?.fields.map((f) => f.fieldPath)).toEqual(['userId', 'updatedAt']);
    }
  });
});
