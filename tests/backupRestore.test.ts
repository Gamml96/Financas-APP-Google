import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-ignore - módulo JS compartilhado com os scripts de CLI
import {
  deserializeValue,
  normalizeLegacyApiExport,
  rewriteUid,
  serializeValue,
  summarizeBackup,
  validateBackup,
} from '../scripts/backup-lib.mjs';

// Backup sintético — nenhum dado real.
const SYNTHETIC_BACKUP = {
  format: 'vidi-backup',
  version: 1,
  exportedAt: '2026-12-25T12:00:00.000Z',
  uid: 'user-teste',
  source: 'firestore',
  collections: {
    accounts: [
      { id: 'acc-1', data: { userId: 'user-teste', name: 'Conta Exemplo', type: 'checking', balance: 100 } },
    ],
    categories: [
      { id: 'cat-1', data: { userId: 'user-teste', name: 'Mercado', type: 'expense', color: '#000', icon: 'Tag' } },
    ],
    transactions: [
      {
        id: 'tx-1',
        data: {
          userId: 'user-teste',
          accountId: 'acc-1',
          amount: 50,
          type: 'expense',
          category: 'Mercado',
          description: 'Compra exemplo',
          date: { __vidiType: 'timestamp', value: '2026-12-01T12:00:00.000Z' },
        },
      },
      {
        id: 'tx-2',
        data: {
          userId: 'user-teste',
          accountId: 'acc-1',
          amount: 1000,
          type: 'income',
          category: 'Salário',
          description: 'Salário exemplo',
          date: { __vidiType: 'timestamp', value: '2026-12-05T12:00:00.000Z' },
        },
      },
    ],
    budgets: [],
    investments: [
      { id: 'inv-1', data: { userId: 'user-teste', name: 'ACAO EXEMPLO', ticker: 'EXEM3', type: 'stock' } },
    ],
    investmentOperations: [
      {
        id: 'op-1',
        data: { userId: 'user-teste', investmentId: 'inv-1', type: 'buy', quantity: 10, unitPrice: 10, amount: 100 },
      },
    ],
    users: [{ id: 'user-teste', data: { email: 'exemplo@example.com' } }],
    userSettings: [{ id: 'user-teste', data: { userId: 'user-teste', theme: 'dark' } }],
  },
};

describe('serializeValue / deserializeValue', () => {
  it('Timestamp-like e Date viram marcador e voltam como Date', () => {
    const serialized = serializeValue({
      quando: { toDate: () => new Date('2026-12-01T12:00:00.000Z') },
      outra: new Date('2026-12-02T12:00:00.000Z'),
      lista: [1, 'a', null],
      aninhado: { valor: 42 },
    });
    expect(serialized.quando).toEqual({ __vidiType: 'timestamp', value: '2026-12-01T12:00:00.000Z' });
    const restored = deserializeValue(serialized);
    expect(restored.quando).toBeInstanceOf(Date);
    expect(restored.quando.toISOString()).toBe('2026-12-01T12:00:00.000Z');
    expect(restored.outra.toISOString()).toBe('2026-12-02T12:00:00.000Z');
    expect(restored.lista).toEqual([1, 'a', null]);
    expect(restored.aninhado).toEqual({ valor: 42 });
  });
});

describe('validateBackup / summarizeBackup', () => {
  it('aceita o backup sintético e resume contagens e somas', () => {
    expect(validateBackup(SYNTHETIC_BACKUP)).toEqual([]);
    const summary = summarizeBackup(SYNTHETIC_BACKUP);
    expect(summary.counts).toMatchObject({
      accounts: 1,
      categories: 1,
      transactions: 2,
      investments: 1,
      investmentOperations: 1,
    });
    expect(summary.totalDocs).toBe(8);
    expect(summary.transactionsExpense).toBe(50);
    expect(summary.transactionsIncome).toBe(1000);
  });

  it('rejeita formato errado, coleção desconhecida e id duplicado', () => {
    expect(validateBackup({ format: 'outro', version: 1, uid: 'x', collections: {} }).length).toBeGreaterThan(0);
    const desconhecida = structuredClone(SYNTHETIC_BACKUP) as typeof SYNTHETIC_BACKUP & { collections: Record<string, unknown[]> };
    desconhecida.collections.apiKeys = [];
    expect(validateBackup(desconhecida).some((e: string) => e.includes('apiKeys'))).toBe(true);
    const duplicado = structuredClone(SYNTHETIC_BACKUP);
    duplicado.collections.transactions.push(duplicado.collections.transactions[0]);
    expect(validateBackup(duplicado).some((e: string) => e.includes('duplicado'))).toBe(true);
  });

  it('rewriteUid troca userId e os documentos users/userSettings', () => {
    const rewritten = rewriteUid(SYNTHETIC_BACKUP, 'outro-user');
    expect(rewritten.uid).toBe('outro-user');
    expect(rewritten.collections.transactions[0].data.userId).toBe('outro-user');
    expect(rewritten.collections.users[0].id).toBe('outro-user');
    expect(rewritten.collections.userSettings[0].id).toBe('outro-user');
    // ids comuns são preservados
    expect(rewritten.collections.transactions[0].id).toBe('tx-1');
  });
});

describe('normalizeLegacyApiExport (exportação via API)', () => {
  const legacy = {
    me: { uid: 'user-teste' },
    accounts: { accounts: [{ id: 'acc-1', name: 'Conta Exemplo', type: 'credit', isCredit: true, closingDay: 28, dueDay: 5 }] },
    categories: { categories: [{ name: 'Alimentação', type: 'expense', color: '#111', source: 'custom' }] },
    transactions: {
      transactions: [
        {
          id: 'tx-1',
          accountId: 'acc-1',
          amount: 50,
          type: 'expense',
          paymentType: 'credit',
          category: 'Alimentação',
          description: 'Compra exemplo',
          date: '2026-12-01T12:00:00.000Z',
          dueDate: '2027-01-05T12:00:00.000Z',
          createdAt: '2026-12-01T12:00:00.000Z',
          source: 'api',
        },
      ],
    },
    investments: {
      investments: [
        {
          id: 'inv-1',
          name: 'ACAO EXEMPLO',
          ticker: 'EXEM3',
          type: 'stock',
          currentValue: 999,
          pnl: 123,
          position: { quantity: 10 },
          operations: [
            { id: 'op-1', investmentId: 'inv-1', type: 'buy', quantity: 10, unitPrice: 10, amount: 100, date: '2026-11-01T12:00:00.000Z' },
          ],
        },
      ],
    },
  };

  it('converte para o formato v1 descartando campos calculados', () => {
    const backup = normalizeLegacyApiExport(legacy);
    expect(validateBackup(backup)).toEqual([]);
    expect(backup.uid).toBe('user-teste');
    expect(backup.collections.accounts[0].data).not.toHaveProperty('isCredit');
    expect(backup.collections.accounts[0].data.balance).toBe(0);
    expect(backup.collections.categories[0].id).toBe('legacy-alimentacao-expense');
    expect(backup.collections.transactions[0].data.date).toEqual({
      __vidiType: 'timestamp',
      value: '2026-12-01T12:00:00.000Z',
    });
    expect(backup.collections.investments[0].data).not.toHaveProperty('currentValue');
    expect(backup.collections.investments[0].data).not.toHaveProperty('pnl');
    expect(backup.collections.investmentOperations).toHaveLength(1);
    expect(backup.warnings.length).toBeGreaterThan(0);
  });
});

describe('scripts/restore.mjs --local (destino descartável)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vidi-restore-test-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('dry-run não escreve e --local restaura com contagens conferidas', () => {
    const backupPath = join(dir, 'backup.json');
    writeFileSync(backupPath, JSON.stringify(SYNTHETIC_BACKUP));

    const dryRun = execFileSync('node', ['scripts/restore.mjs', backupPath], { encoding: 'utf8' });
    expect(dryRun).toContain('DRY-RUN');

    const target = join(dir, 'restaurado');
    const output = execFileSync('node', ['scripts/restore.mjs', backupPath, '--local', target], {
      encoding: 'utf8',
    });
    expect(output).toContain('Restore local gravado');

    const transactions = JSON.parse(readFileSync(join(target, 'transactions.json'), 'utf8'));
    expect(transactions).toHaveLength(2);
    expect(transactions[0].data.amount).toBe(50);
    const summary = JSON.parse(readFileSync(join(target, '_restore-summary.json'), 'utf8'));
    expect(summary.totalDocs).toBe(8);
    expect(summary.counts.investments).toBe(1);
  });

  it('--apply sem confirmação é recusado antes de qualquer escrita', () => {
    const backupPath = join(dir, 'backup.json');
    expect(() =>
      execFileSync('node', ['scripts/restore.mjs', backupPath, '--apply', '--uid', 'user-teste'], {
        encoding: 'utf8',
        env: { ...process.env, VIDI_RESTORE_CONFIRM: '' },
      })
    ).toThrow();
  });
});
