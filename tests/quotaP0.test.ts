import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addExistingForDedup,
  buildFaturaDedupQueryPlan,
  filterDuplicates,
} from '../src/services/faturaDedup';
import type { FaturaTransaction } from '../src/services/faturaService';
import {
  clampReminderDays,
  isSamePushSubscription,
  shouldLearnCategory,
  shouldLoadMarketData,
  shouldRememberBroker,
  shouldSavePushSubscription,
} from '../src/services/quotaGuards';
import {
  MAX_SPREADSHEET_IMPORT_ROWS,
  chunkSpreadsheetWrites,
  estimateSpreadsheetImport,
  planSpreadsheetImport,
  spreadsheetImportDocId,
  type SpreadsheetImportRow,
} from '../src/services/spreadsheetImport';

function row(partial: Partial<SpreadsheetImportRow> = {}): SpreadsheetImportRow {
  return {
    accountId: 'acc1',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Alimentação',
    description: 'Mercado',
    date: '2026-12-01',
    ...partial,
  };
}

describe('1. planilha: estimativa, teto, dedup, id determinístico, lotes de 400', () => {
  it('estimativa conta lotes de 400 e exige confirmação acima de 400', () => {
    expect(estimateSpreadsheetImport(10)).toMatchObject({
      rows: 10,
      maxWrites: 10,
      batches: 1,
      requiresConfirmation: false,
      exceedsCap: false,
    });
    expect(estimateSpreadsheetImport(401)).toMatchObject({
      batches: 2,
      requiresConfirmation: true,
      exceedsCap: false,
    });
    expect(estimateSpreadsheetImport(MAX_SPREADSHEET_IMPORT_ROWS + 1).exceedsCap).toBe(true);
  });

  it('acima do teto o plano lança e nada é gravado', () => {
    const rows = Array.from({ length: MAX_SPREADSHEET_IMPORT_ROWS + 1 }, (_, i) =>
      row({ description: `Linha ${i}` })
    );
    expect(() => planSpreadsheetImport('u1', rows, [])).toThrow(/limite por importação/);
  });

  it('deduplica contra o existente contando multiplicidade', () => {
    const existing = [row()];
    const plan = planSpreadsheetImport('u1', [row(), row(), row({ amount: 50 })], existing);
    // Já existe 1 igual e a planilha traz 2: só 1 novo + o de R$ 50.
    expect(plan.skippedDuplicates).toBe(1);
    expect(plan.writes).toHaveLength(2);
  });

  it('reimportar o mesmo arquivo não grava nada de novo', () => {
    const rows = [row(), row(), row({ description: 'Padaria', amount: 20 })];
    const first = planSpreadsheetImport('u1', rows, []);
    expect(first.writes).toHaveLength(3);
    const second = planSpreadsheetImport('u1', rows, rows);
    expect(second.writes).toHaveLength(0);
    expect(second.skippedDuplicates).toBe(3);
  });

  it('id determinístico: mesmo conteúdo+ocorrência, mesmo id; ocorrência muda o id', () => {
    expect(spreadsheetImportDocId('u1', row(), 0)).toBe(spreadsheetImportDocId('u1', row(), 0));
    expect(spreadsheetImportDocId('u1', row(), 0)).not.toBe(spreadsheetImportDocId('u1', row(), 1));
    expect(spreadsheetImportDocId('u1', row(), 0)).not.toBe(spreadsheetImportDocId('u2', row(), 0));
    // Acentos/caixa na descrição não criam lançamento novo.
    expect(
      planSpreadsheetImport('u1', [row({ description: '  MERCADO ' })], [row()]).writes
    ).toHaveLength(0);
  });

  it('lotes de no máximo 400 escritas', () => {
    const writes = Array.from({ length: 850 }, (_, i) => i);
    expect(chunkSpreadsheetWrites(writes).map((c) => c.length)).toEqual([400, 400, 50]);
  });
});

function faturaTx(partial: Partial<FaturaTransaction>): FaturaTransaction {
  return {
    date: '2026-10-05',
    description: 'LOJA EXEMPLO',
    amount: 100,
    category: 'Compras',
    type: 'purchase',
    ...partial,
  };
}

describe('2. dedup da fatura sem scan total: plano de consultas alvo', () => {
  it('parceladas viram groupIds em lotes de 30; avulsas viram janela de datas', () => {
    const txs: FaturaTransaction[] = [
      faturaTx({ date: '2026-10-03' }),
      faturaTx({ date: '2026-10-20', description: 'OUTRA' }),
      faturaTx({ description: 'PARCELADA', installmentNumber: 2, installmentTotal: 6 }),
    ];
    for (let i = 0; i < 35; i++) {
      txs.push(
        faturaTx({ description: `LOJA ${i}`, installmentNumber: 1, installmentTotal: 3 })
      );
    }
    const plan = buildFaturaDedupQueryPlan(txs);
    expect(plan.dateWindow).toEqual({ start: '2026-10-03', end: '2026-10-20' });
    expect(plan.groupIdChunks.map((c) => c.length)).toEqual([30, 6]);
    expect(plan.groupIdChunks.flat()).toContain('fatura-parcelada-6');
  });

  it('janela de datas absurda (>366 dias) não vira consulta gigante', () => {
    const plan = buildFaturaDedupQueryPlan([
      faturaTx({ date: '2020-01-01' }),
      faturaTx({ date: '2026-10-05', description: 'OUTRA' }),
    ]);
    expect(plan.dateWindow).toBeNull();
  });

  it('sem parceladas e sem datas válidas, nenhuma consulta é necessária', () => {
    const plan = buildFaturaDedupQueryPlan([faturaTx({ date: 'não é data' })]);
    expect(plan.groupIdChunks).toEqual([]);
    expect(plan.dateWindow).toBeNull();
  });

  it('addExistingForDedup alimenta os mesmos conjuntos do filterDuplicates', () => {
    const groups = new Map<string, number[]>();
    const byDate = new Map<string, boolean>();
    addExistingForDedup(groups, byDate, {
      date: '2026-09-05',
      description: 'PARCELADA',
      amount: 100,
      installment: 1,
      totalInstallments: 6,
    });
    addExistingForDedup(groups, byDate, faturaTx({}));
    const { newTransactions, skipped } = filterDuplicates(
      [
        faturaTx({ description: 'PARCELADA', installmentNumber: 2, installmentTotal: 6 }),
        faturaTx({}),
        faturaTx({ description: 'NOVA', amount: 10 }),
      ],
      groups,
      byDate
    );
    expect(skipped).toHaveLength(2);
    expect(newTransactions.map((t) => t.description)).toEqual(['NOVA']);
  });

  it('App não lê a coleção inteira para deduplicar a fatura', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    expect(app).toContain('buildFaturaDedupQueryPlan(extractedTransactions)');
    expect(app).toContain("where('groupId', 'in', chunk)");
    expect(app).not.toContain(
      "getDocs(query(collection(db, 'transactions'), where('userId', '==', user.uid)))"
    );
  });
});

describe('5. guardas no-op: push, categoria aprendida, última corretora', () => {
  const candidate = {
    endpoint: 'https://push.example/1',
    keys: { p256dh: 'a', auth: 'b' },
  };

  it('push igual ao salvo não regrava; diferente ou ausente grava', () => {
    expect(isSamePushSubscription(candidate, candidate)).toBe(true);
    expect(shouldSavePushSubscription(candidate, candidate, true)).toBe(false);
    // Push desabilitado no perfil: precisa gravar para reabilitar.
    expect(shouldSavePushSubscription(candidate, candidate, false)).toBe(true);
    expect(shouldSavePushSubscription(null, candidate, true)).toBe(true);
    expect(shouldSavePushSubscription(undefined, candidate, true)).toBe(true);
    expect(
      shouldSavePushSubscription(
        { endpoint: 'https://push.example/2', keys: candidate.keys },
        candidate,
        true
      )
    ).toBe(true);
  });

  it('categoria já aprendida não regrava', () => {
    const mappings = { mercado: 'Alimentação' };
    expect(shouldLearnCategory(mappings, 'mercado', 'Alimentação')).toBe(false);
    expect(shouldLearnCategory(mappings, 'mercado', 'Compras')).toBe(true);
    expect(shouldLearnCategory(mappings, 'padaria', 'Alimentação')).toBe(true);
    expect(shouldLearnCategory(mappings, '', 'Alimentação')).toBe(false);
  });

  it('última corretora igual não regrava', () => {
    expect(shouldRememberBroker('btg', 'btg')).toBe(false);
    expect(shouldRememberBroker('btg', 'xp')).toBe(true);
    expect(shouldRememberBroker(null, 'xp')).toBe(true);
    expect(shouldRememberBroker('btg', null)).toBe(false);
    expect(shouldRememberBroker('btg', undefined)).toBe(false);
  });

  it('clampReminderDays limita a 0–30', () => {
    expect(clampReminderDays(3650)).toBe(30);
    expect(clampReminderDays(-5)).toBe(0);
    expect(clampReminderDays(7)).toBe(7);
    expect(clampReminderDays(2.9)).toBe(2);
    expect(clampReminderDays(undefined)).toBe(3);
    expect(clampReminderDays('não é número')).toBe(3);
  });
});

describe('6. DARF sem cotações/performance', () => {
  it('shouldLoadMarketData só na seção de investimentos', () => {
    expect(shouldLoadMarketData('investments')).toBe(true);
    expect(shouldLoadMarketData('darf')).toBe(false);
  });

  it('InvestmentsView fecha cotações, fundos, Tesouro, índices e performance no DARF', () => {
    const view = readFileSync(
      new URL('../src/components/InvestmentsView.tsx', import.meta.url),
      'utf8'
    );
    expect(view).toContain('const loadMarketData = shouldLoadMarketData(section);');
    // tickers/fundos/tesouro/índices nascem vazios no DARF (efeitos não disparam)
    expect(view).toContain('if (!loadMarketData) return [];');
    expect(view).toContain("if (!loadMarketData) return '';");
    expect(view).toContain('loadMarketData && !loadingAssets && !loadingOperations');
    expect(view).toContain('shouldRememberBroker(storedLastBrokerIdRef.current, brokerId)');
  });
});

describe('4. firestore.rules: users com isAuthorized e validação de campos', () => {
  const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');

  it('create/update de users exigem isAuthorized (como a leitura)', () => {
    expect(rules).toContain('allow create: if isOwner(userId) && isAuthorized() &&');
    expect(rules).toContain('allow update: if isOwner(userId) && isAuthorized() &&');
    expect(rules).toContain('isValidUserCreate(request.resource.data)');
    expect(rules).toContain('isValidUserUpdate()');
  });

  it('valida reminderDaysBefore 0–30, reminderTime e pushSubscriptions', () => {
    expect(rules).toContain('data.reminderDaysBefore >= 0 && data.reminderDaysBefore <= 30');
    expect(rules).toContain("data.get('reminderDaysBefore', null) <= 30");
    expect(rules).toContain("matches('^([01][0-9]|2[0-3]):[0-5][0-9]$')");
    expect(rules).toContain('data.pushSubscriptions.size() <= 20');
  });

  it('update não deixa o cliente gravar campos do servidor do cron', () => {
    const updateFn = rules.slice(
      rules.indexOf('function isValidUserUpdate()'),
      rules.indexOf('function isValidAccount')
    );
    expect(updateFn).toContain('changed.hasOnly([');
    expect(updateFn).not.toContain("'snoozeUntil'");
    expect(updateFn).not.toContain("'lastPushDate'");
    expect(updateFn).not.toContain("'lastReminderCheckDate'");
  });

  it('índices da dedup alvo da fatura estão declarados', () => {
    const indexes = readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(indexes) as {
      indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string }> }>;
    };
    const txIndexes = parsed.indexes
      .filter((i) => i.collectionGroup === 'transactions')
      .map((i) => i.fields.map((f) => f.fieldPath).join('+'));
    expect(txIndexes).toContain('userId+groupId');
    expect(txIndexes).toContain('userId+accountId+date');
  });
});
