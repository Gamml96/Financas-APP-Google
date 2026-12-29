import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  advanceWatermark,
  applyInvestmentDocChanges,
  cacheValuesEqual,
  classifyInvestmentSyncError,
  clearInvestmentCache,
  decodeCacheValue,
  encodeCacheValue,
  FULL_RECONCILIATION_INTERVAL_MS,
  initialInvestmentSyncState,
  investmentCacheKey,
  investmentSyncErrorMessage,
  isFirestoreQuotaError,
  isInvestmentCachePersistSuppressed,
  loadInvestmentCache,
  planInvestmentSync,
  reconcileInvestmentSnapshot,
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

const META = { cursor: { seconds: 1_700_000_200, nanoseconds: 0 }, lastFullSyncAt: 1_700_000_300_000 };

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
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 111)).toBe(true);
    expect(
      saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, 222)
    ).toBe(true);

    const loaded = loadInvestmentCache(storage, 'user-1');
    expect(loaded.assets).toHaveLength(1);
    expect(loaded.assets[0].ticker).toBe('A1');
    expect(loaded.operations).toHaveLength(1);
    expect(toDate(loaded.operations[0].date).getTime()).toBe(1_700_000_000_123);
    expect(loaded.assetsSavedAt).toBe(111);
    expect(loaded.operationsSavedAt).toBe(222);
    expect(loaded.assetsMeta.cursor).toEqual(META.cursor);
    expect(loaded.assetsMeta.lastFullSyncAt).toBe(META.lastFullSyncAt);
    expect(loaded.assetsMeta.hasCache).toBe(true);
  });

  it('não vaza cache entre usuários', () => {
    const storage = new FakeStorage();
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 111);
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
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 111)).toBe(true);
    storage.failOnSet = true;
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a2')], META, 222)).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    expect(loadInvestmentCache(storage, 'user-1').assetsMeta.hasCache).toBe(false);
  });

  it('teto por coleção e teto total removem o cache velho', () => {
    const storage = new FakeStorage();
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 111);
    saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, 111);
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
    saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 111);
    saveInvestmentCacheCollection(storage, 'user-1', 'operations', [operation('op1')], META, 111);
    clearInvestmentCache(storage, 'user-1', 999);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'operations'))).toBe(false);
    expect(isInvestmentCachePersistSuppressed(storage, 'user-1')).toBe(true);
    // Flush tardio da desmontagem (mesma aba ou outra): não grava.
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 1000)).toBe(false);
    expect(storage.has(investmentCacheKey('user-1', 'assets'))).toBe(false);
    // Outro usuário não é afetado pela flag.
    expect(saveInvestmentCacheCollection(storage, 'user-2', 'assets', [{ ...asset('a1'), userId: 'user-2' }], META, 1000)).toBe(true);
    // Próximo login monta a tela e libera a persistência.
    resumeInvestmentCachePersist(storage, 'user-1');
    expect(isInvestmentCachePersistSuppressed(storage, 'user-1')).toBe(false);
    expect(saveInvestmentCacheCollection(storage, 'user-1', 'assets', [asset('a1')], META, 1001)).toBe(true);
  });
});

describe('watermark: plano e avanço do cursor', () => {
  const meta = (extra: Partial<InvestmentCollectionCacheMeta>): InvestmentCollectionCacheMeta => ({
    savedAt: 1000,
    cursor: { seconds: 1_700_000_200, nanoseconds: 0 },
    lastFullSyncAt: 1_700_000_300_000,
    hasCache: true,
    ...extra,
  });

  it('sem cache => completa; com cursor em dia => watermark', () => {
    expect(planInvestmentSync(meta({ hasCache: false, cursor: null })).reason).toBe('no-cache');
    const plan = planInvestmentSync(meta({}), { now: 1_700_000_300_000 + 1000 });
    expect(plan.mode).toBe('watermark');
    expect(plan.cursor).toEqual({ seconds: 1_700_000_200, nanoseconds: 0 });
  });

  it('reconciliação vencida (7 dias) ou manual => completa', () => {
    const now = 1_700_000_300_000 + FULL_RECONCILIATION_INTERVAL_MS;
    expect(planInvestmentSync(meta({}), { now }).reason).toBe('periodic');
    expect(planInvestmentSync(meta({}), { now: now - 1 }).mode).toBe('watermark');
    expect(planInvestmentSync(meta({}), { forceFull: true }).reason).toBe('manual');
    expect(planInvestmentSync(meta({ lastFullSyncAt: null })).reason).toBe('periodic');
  });

  it('avanço usa o maior updatedAt menos a folga de 100 ms e é estável', () => {
    const cursor = advanceWatermark(null, [
      fakeTimestamp(1_700_000_200, 500_000_000),
      fakeTimestamp(1_700_000_100, 0),
      null,
      undefined,
      'lixo',
    ]);
    expect(cursor).toEqual({ seconds: 1_700_000_200, nanoseconds: 400_000_000 });
    // Reabertura sem mudança relê o doc da folga e o cursor não anda.
    expect(advanceWatermark(cursor, [fakeTimestamp(1_700_000_200, 500_000_000)])).toEqual(cursor);
    // Sem candidato, mantém; candidato velho não regride.
    expect(advanceWatermark(cursor, [])).toEqual(cursor);
    expect(advanceWatermark(cursor, [fakeTimestamp(1_600_000_000, 0)])).toEqual(cursor);
    // Folga atravessando a fronteira do segundo.
    expect(advanceWatermark(null, [fakeTimestamp(100, 50_000_000)])).toEqual({
      seconds: 99,
      nanoseconds: 950_000_000,
    });
  });

  it('watermarkFromValue aceita Timestamp, forma do cache, Date e ISO', () => {
    expect(watermarkFromValue(fakeTimestamp(10, 20))).toEqual({ seconds: 10, nanoseconds: 20 });
    expect(watermarkFromValue({ seconds: 10, nanoseconds: 20 })).toEqual({ seconds: 10, nanoseconds: 20 });
    expect(watermarkFromValue(new Date(10_500))).toEqual({ seconds: 10, nanoseconds: 500_000_000 });
    expect(watermarkFromValue('1970-01-01T00:00:10.500Z')).toEqual({
      seconds: 10,
      nanoseconds: 500_000_000,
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

describe('fiação no app (fonte)', () => {
  const view = readFileSync(new URL('../src/components/InvestmentsView.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const firebase = readFileSync(new URL('../src/firebase.ts', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/v1.ts', import.meta.url), 'utf8');

  it('listener de watermark com includeMetadataChanges e flush no pagehide', () => {
    expect(view).toContain("where(\n                'updatedAt',\n                '>',");
    expect(view).toContain("orderBy('updatedAt')");
    expect(view).toContain('{ includeMetadataChanges: true }');
    expect(view).toContain("window.addEventListener('pagehide', onPageHide)");
    expect(view).toContain('planInvestmentSync');
  });

  it('key={user.uid} remonta a tela por usuário', () => {
    expect(app).toContain('key={user.uid}');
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

  it('destrutiva/importação passam pela guarda de sincronização e há indicador', () => {
    expect(view).toContain("confirmIfNotSynced('Importar o extrato da B3')");
    expect(view).toContain("confirmIfNotSynced('Excluir esta operação')");
    expect(view).toContain("confirmIfNotSynced('Excluir este investimento')");
    expect(view).toContain('Sincronizando com o servidor…');
    expect(view).toContain('Sincronizar tudo');
  });

  it('logout limpa cache local e IndexedDB', () => {
    expect(firebase).toContain('clearInvestmentCache(storage, uid)');
    expect(firebase).toContain('clearIndexedDbPersistence(db)');
    expect(firebase).toContain('terminate(db)');
  });

  it('API exclui via tombstone e filtra excluídos das leituras', () => {
    expect(api).toContain('batch.update(opRef, { deletedAt: now, updatedAt: now })');
    expect(api).toContain('await ref.update({ deletedAt: now, updatedAt: now })');
    expect(api).toContain('await opRef.update({ deletedAt: now, updatedAt: now })');
    expect(api).toContain('isTombstoned');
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
