import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createUserSettingsStore,
  selectBrokerSettings,
  selectCategoryMappings,
  selectTaxDarfPaid,
  type UserSettingsSnapshot,
} from '../src/services/userSettingsStore';
import {
  isPushOptedOut,
  planDisablePush,
  pushOptOutKey,
  setPushOptedOut,
  shouldAutoSyncPush,
} from '../src/services/quotaGuards';
import { loadSummaryMonthTransactions, summaryMonthQuery } from '../api/v1';

// ---------------------------------------------------------------------------
// userSettings: store singleton com dedup por seletor
// ---------------------------------------------------------------------------

function fakeDocSource() {
  const starts: string[] = [];
  const unsubs: string[] = [];
  const callbacks = new Map<
    string,
    {
      onNext: (snap: UserSettingsSnapshot) => void;
      onError: (error: Error) => void;
    }
  >();
  const subscribeDoc = (
    uid: string,
    onNext: (snap: UserSettingsSnapshot) => void,
    onError: (error: Error) => void
  ) => {
    starts.push(uid);
    callbacks.set(uid, { onNext, onError });
    return () => unsubs.push(uid);
  };
  const emit = (uid: string, data: Record<string, unknown> | null, fromCache = false) =>
    callbacks.get(uid)?.onNext({ exists: data !== null, data, fromCache });
  const fail = (uid: string, message = 'boom') =>
    callbacks.get(uid)?.onError(new Error(message));
  return { starts, unsubs, subscribeDoc, emit, fail };
}

describe('userSettings store singleton', () => {
  it('um listener por uid alimenta todos os seletores', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const mappings: unknown[] = [];
    const brokers: unknown[] = [];
    const darf: unknown[] = [];
    store.subscribe('u1', selectCategoryMappings, (s) => mappings.push(s));
    store.subscribe('u1', selectBrokerSettings, (s) => brokers.push(s));
    store.subscribe('u1', selectTaxDarfPaid, (s) => darf.push(s));
    expect(source.starts).toEqual(['u1']);

    source.emit('u1', {
      categoryMappings: { mercado: 'Alimentação' },
      brokerFees: [{ id: 'btg' }],
      lastBrokerId: 'btg',
      taxDarfPaid: { '2026-11': true },
    });
    expect(mappings).toHaveLength(1);
    expect(brokers).toHaveLength(1);
    expect(darf).toHaveLength(1);
    expect(mappings[0]).toMatchObject({
      loaded: true,
      categoryMappings: { mercado: 'Alimentação' },
    });
  });

  it('seletor só acorda quando a fatia dele muda (dedup profundo)', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const mappings: unknown[] = [];
    const brokers: unknown[] = [];
    const darf: unknown[] = [];
    store.subscribe('u1', selectCategoryMappings, (s) => mappings.push(s));
    store.subscribe('u1', selectBrokerSettings, (s) => brokers.push(s));
    store.subscribe('u1', selectTaxDarfPaid, (s) => darf.push(s));

    source.emit('u1', {
      categoryMappings: { a: 'X' },
      brokerFees: [{ id: 'btg', equityFee: 1.5 }],
      taxDarfPaid: {},
    });
    // Eco de metadata + escrita em outro campo: objetos novos, mesmo
    // conteúdo nas fatias — ninguém acorda, exceto DARF e corretoras,
    // cujos seletores incluem fromCache de propósito.
    source.emit(
      'u1',
      {
        categoryMappings: { a: 'X' },
        brokerFees: [{ id: 'btg', equityFee: 1.5 }],
        taxDarfPaid: {},
      },
      true
    );
    expect(mappings).toHaveLength(1);
    expect(brokers).toHaveLength(2);
    expect(darf).toHaveLength(2);

    // Mudou só categoryMappings: só o App acorda.
    source.emit(
      'u1',
      {
        categoryMappings: { a: 'Y' },
        brokerFees: [{ id: 'btg', equityFee: 1.5 }],
        taxDarfPaid: {},
      },
      true
    );
    expect(mappings).toHaveLength(2);
    expect(brokers).toHaveLength(2);
    expect(darf).toHaveLength(2);
  });

  it('assinante tardio recebe o estado já carregado sem novo listener', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    store.subscribe('u1', selectCategoryMappings, () => {});
    source.emit('u1', { brokerFees: [{ id: 'xp' }], lastBrokerId: 'xp' });

    const late: unknown[] = [];
    store.subscribe('u1', selectBrokerSettings, (s) => late.push(s));
    expect(source.starts).toEqual(['u1']);
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ loaded: true, lastBrokerId: 'xp' });
  });

  it('último unsubscribe fecha o listener e descarta o cache do uid', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const off1 = store.subscribe('u1', selectCategoryMappings, () => {});
    const off2 = store.subscribe('u1', selectBrokerSettings, () => {});
    source.emit('u1', { categoryMappings: {} });
    off1();
    expect(source.unsubs).toEqual([]);
    off2();
    off2(); // idempotente
    expect(source.unsubs).toEqual(['u1']);
    expect(store.getState('u1')).toBeNull();

    // Novo assinante reabre o listener (sem dado velho de outro login).
    store.subscribe('u1', selectCategoryMappings, () => {});
    expect(source.starts).toEqual(['u1', 'u1']);
  });

  it('uids diferentes têm listeners separados', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const seen: string[] = [];
    store.subscribe('u1', selectCategoryMappings, (s) =>
      seen.push(`u1:${JSON.stringify(s.categoryMappings)}`)
    );
    store.subscribe('u2', selectCategoryMappings, (s) =>
      seen.push(`u2:${JSON.stringify(s.categoryMappings)}`)
    );
    source.emit('u2', { categoryMappings: { b: 'Z' } });
    expect(source.starts).toEqual(['u1', 'u2']);
    expect(seen).toEqual(['u2:{"b":"Z"}']);
  });

  it('erro avisa os seletores e o próximo assinante tenta de novo', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const seen: unknown[] = [];
    store.subscribe('u1', selectBrokerSettings, (s) => seen.push(s));
    source.fail('u1', 'permission-denied');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ loaded: false, error: 'permission-denied' });

    // Listener morto: novo assinante reabre em vez de ficar no erro.
    const late: unknown[] = [];
    store.subscribe('u1', selectCategoryMappings, (s) => late.push(s));
    expect(source.starts).toEqual(['u1', 'u1']);
    source.emit('u1', { categoryMappings: { a: 'X' } });
    expect(late[late.length - 1]).toMatchObject({
      loaded: true,
      error: null,
      categoryMappings: { a: 'X' },
    });
    // Quem já estava também recebe a recuperação.
    expect(seen[seen.length - 1]).toMatchObject({ loaded: true, error: null });
  });

  it('corretoras: cache vazio stale, servidor com as 6 confirma (regressão)', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const seen: Array<{ fromCache: boolean; brokerFees: unknown }> = [];
    store.subscribe('u1', selectBrokerSettings, (s) => seen.push(s));
    // Cópia velha do aparelho, anterior ao cadastro: vazia e fromCache.
    source.emit('u1', { brokerFees: [] }, true);
    expect(seen[seen.length - 1]).toMatchObject({ loaded: true, fromCache: true, brokerFees: [] });
    // Servidor confirma as 6 cadastradas.
    const six = ['btg', 'clear', 'genial', 'xp', 'c6', 'itau'].map((id) => ({ id }));
    source.emit('u1', { brokerFees: six }, false);
    expect(seen[seen.length - 1]).toMatchObject({ fromCache: false, brokerFees: six });
    // Ajustes trava salvar no cache vazio; DARF avisa stale.
    const manager = readFileSync(new URL('../src/components/BrokerFeesManager.tsx', import.meta.url), 'utf8');
    expect(manager).toContain('brokersFromCache');
    expect(manager).toContain('Sincronizando corretoras com o servidor');
    const darf = readFileSync(new URL('../src/components/IrDarfCard.tsx', import.meta.url), 'utf8');
    expect(darf).toContain('brokersStale');
    expect(darf).toContain('Corretoras ainda sincronizando');
  });

  it('documento inexistente carrega vazio (sem erro)', () => {
    const source = fakeDocSource();
    const store = createUserSettingsStore(source.subscribeDoc);
    const seen: unknown[] = [];
    store.subscribe('u1', selectCategoryMappings, (s) => seen.push(s));
    source.emit('u1', null);
    expect(seen).toEqual([{ loaded: true, error: null, categoryMappings: {} }]);
  });
});

// ---------------------------------------------------------------------------
// Push desativado: opt-out local + plano de desativação
// ---------------------------------------------------------------------------

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    map,
  };
}

const SUB = { endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } };

describe('push desativado (cliente)', () => {
  it('opt-out é por usuário+aparelho e só o ativar explícito limpa', () => {
    const storage = fakeStorage();
    expect(isPushOptedOut(storage, 'u1', 'dev1')).toBe(false);
    setPushOptedOut(storage, 'u1', 'dev1', true);
    expect(isPushOptedOut(storage, 'u1', 'dev1')).toBe(true);
    expect(isPushOptedOut(storage, 'u1', 'dev2')).toBe(false);
    expect(isPushOptedOut(storage, 'u2', 'dev1')).toBe(false);
    expect(storage.map.get(pushOptOutKey('u1', 'dev1'))).toBe('1');
    setPushOptedOut(storage, 'u1', 'dev1', false);
    expect(isPushOptedOut(storage, 'u1', 'dev1')).toBe(false);
    expect(isPushOptedOut(null, 'u1', 'dev1')).toBe(false);
  });

  it('sync automático não ressuscita desativado', () => {
    // Opt-out local vence qualquer estado do perfil.
    expect(shouldAutoSyncPush({ subscription: SUB, pushEnabled: true }, true)).toBe(false);
    expect(shouldAutoSyncPush(undefined, true)).toBe(false);
    // Desativado no perfil sem assinatura deste aparelho: não volta.
    expect(shouldAutoSyncPush({ subscription: null, pushEnabled: false }, false)).toBe(false);
    // Assinatura presente com flag false: sincroniza e cura a flag.
    expect(shouldAutoSyncPush({ subscription: SUB, pushEnabled: false }, false)).toBe(true);
    // Habilitado/legado/desconhecido: sincroniza (auto-cura da assinatura).
    expect(shouldAutoSyncPush({ subscription: null, pushEnabled: true }, false)).toBe(true);
    expect(shouldAutoSyncPush({ subscription: null }, false)).toBe(true);
    expect(shouldAutoSyncPush(undefined, false)).toBe(true);
  });

  it('plano de desativação: flag global só cai sem outro aparelho', () => {
    // Último aparelho: grava pushEnabled=false.
    expect(
      planDisablePush({ subscription: SUB, pushEnabled: true, hasOtherSubscriptions: false })
    ).toEqual({ write: true, pushEnabled: false });
    // Outro aparelho assinado: flag fica/volta a true.
    expect(
      planDisablePush({ subscription: SUB, pushEnabled: true, hasOtherSubscriptions: true })
    ).toEqual({ write: true, pushEnabled: true });
    expect(
      planDisablePush({ subscription: SUB, pushEnabled: false, hasOtherSubscriptions: true })
    ).toEqual({ write: true, pushEnabled: true });
    // Já desativado e sem assinatura: no-op, não regrava.
    expect(
      planDisablePush({ subscription: null, pushEnabled: false, hasOtherSubscriptions: false })
    ).toEqual({ write: false, pushEnabled: false });
    // Sem assinatura mas flag true velha: cura a flag.
    expect(
      planDisablePush({ subscription: null, pushEnabled: true, hasOtherSubscriptions: false })
    ).toEqual({ write: true, pushEnabled: false });
    // Perfil desconhecido: grava a remoção sem mexer na flag.
    expect(planDisablePush(undefined)).toEqual({ write: true });
  });
});

// ---------------------------------------------------------------------------
// GET /summary: uma query Filter.or, sem ler duplicado
// ---------------------------------------------------------------------------

interface FakeQueryCall {
  collection: string;
  wheres: unknown[][];
  select: string[];
  limit: number | null;
  gets: number;
}

function fakeSummaryDb(docs: Array<{ id: string; data: Record<string, unknown> }>) {
  const call: FakeQueryCall = { collection: '', wheres: [], select: [], limit: null, gets: 0 };
  const query = {
    where: (...args: unknown[]) => {
      call.wheres.push(args);
      return query;
    },
    select: (...fields: string[]) => {
      call.select = fields;
      return query;
    },
    limit: (n: number) => {
      call.limit = n;
      return query;
    },
    get: async () => {
      call.gets += 1;
      const limited = call.limit === null ? docs : docs.slice(0, call.limit);
      return {
        size: limited.length,
        docs: limited.map((doc) => ({ id: doc.id, data: () => doc.data })),
      };
    },
  };
  const db = {
    collection: (name: string) => {
      call.collection = name;
      return query;
    },
  };
  return { db: db as never, call };
}

const START = new Date('2026-12-01T03:00:00.000Z');
const END = new Date('2027-01-01T02:59:59.999Z');

describe('GET /summary com Filter.or', () => {
  it('monta uma query só: userId + OR(date, dueDate, pagamento de fatura)', () => {
    const { db, call } = fakeSummaryDb([]);
    summaryMonthQuery(db, 'u1', START, END, '2026-12-01', '2026-12-31');
    expect(call.collection).toBe('transactions');
    expect(call.wheres).toHaveLength(2);
    expect(call.wheres[0]).toEqual(['userId', '==', 'u1']);

    const orFilter = call.wheres[1][0] as {
      operator: string;
      filters: Array<{
        operator: string;
        filters: Array<{ field: string; operator: string; value: unknown }>;
      }>;
    };
    expect(orFilter.operator).toBe('OR');
    expect(orFilter.filters.map((branch) => branch.operator)).toEqual(['AND', 'AND', 'AND']);
    const branchFields = orFilter.filters.map((branch) =>
      branch.filters.map((leaf) => `${leaf.field}:${leaf.operator}`)
    );
    expect(branchFields).toEqual([
      ['date:>=', 'date:<='],
      ['dueDate:>=', 'dueDate:<='],
      ['category:==', 'invoiceDueDate:>=', 'invoiceDueDate:<='],
    ]);
    const categoryLeaf = orFilter.filters[2].filters[0];
    expect(categoryLeaf.value).toBe('Transferência');
    expect(call.select).toContain('deletedAt');
    expect(call.select).toContain('invoiceDueDate');
  });

  it('lê uma vez só, com limit orçamento+1, e conta cada documento 1x', async () => {
    const docs = Array.from({ length: 10 }, (_, i) => ({
      id: `tx${i}`,
      data: { type: 'expense', amount: i },
    }));
    const { db, call } = fakeSummaryDb(docs);
    const { byId, reads } = await loadSummaryMonthTransactions(
      db,
      'u1',
      START,
      END,
      '2026-12-01',
      '2026-12-31',
      5000
    );
    expect(call.gets).toBe(1);
    expect(call.limit).toBe(5001);
    expect(reads).toBe(10);
    expect(byId.size).toBe(10);
  });

  it('mês vazio conta 1 leitura (como o Firestore cobra query vazia)', async () => {
    const { db } = fakeSummaryDb([]);
    const { byId, reads } = await loadSummaryMonthTransactions(
      db,
      'u1',
      START,
      END,
      '2026-12-01',
      '2026-12-31',
      5000
    );
    expect(reads).toBe(1);
    expect(byId.size).toBe(0);
  });

  it('acima do orçamento é 413 sem devolver parcial', async () => {
    const docs = Array.from({ length: 6 }, (_, i) => ({ id: `tx${i}`, data: {} }));
    const { db, call } = fakeSummaryDb(docs);
    await expect(
      loadSummaryMonthTransactions(db, 'u1', START, END, '2026-12-01', '2026-12-31', 5)
    ).rejects.toMatchObject({ status: 413, code: 'quota-budget-exceeded' });
    expect(call.limit).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Regressões estáticas de fiação
// ---------------------------------------------------------------------------

describe('fiação (budgets/userSettings/push)', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  it('budgets ouve só o mês exibido (month ==), sem janela', () => {
    const app = read('../src/App.tsx');
    expect(app).toContain("where('month', '==', budgetMonth)");
    expect(app).not.toContain('budgetWindowForMonth');
    expect(app).toContain('loading={!budgetsLoaded}');
  });

  it('nenhuma tela abre listener próprio de userSettings', () => {
    for (const path of [
      '../src/App.tsx',
      '../src/components/BrokerFeesManager.tsx',
      '../src/components/IrDarfCard.tsx',
      '../src/components/InvestmentsView.tsx',
    ]) {
      const source = read(path);
      expect(source, path).toContain('subscribeUserSettings');
      expect(source, path).not.toContain("'userSettings'");
    }
  });

  it('cron limpa push desativado e cliente registra opt-out', () => {
    const cron = read('../api/send-reminders.ts');
    expect(cron).toContain('pushCleanupIds');
    expect(cron).toContain("'pushEnabled'");
    const push = read('../src/services/pushNotifications.ts');
    expect(push).toContain('setPushOptedOut');
    expect(push).toContain('shouldAutoSyncPush');
    expect(push).toContain('planDisablePush');
  });
});
