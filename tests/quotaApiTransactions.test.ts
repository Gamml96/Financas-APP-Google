import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import {
  addSummaryAccountToBatch,
  commitServerTransactionWrites,
  removeSummaryAccountInBatch,
  summaryTxFromData,
  type ServerTxWrite,
} from '../api/_lib/transactionWrites';
import {
  buildUserSummary,
  summaryDayKey,
  userSummaryMatches,
  type SummaryTx,
  type UserSummary,
} from '../api/_lib/userSummary';
import { isTombstonedTx, toDateValue } from '../api/_lib/paidStatus';
import { buildBillsByUser } from '../api/_lib/reminders';

// Ciclo API de transações: carimbo serverTimestamp, tombstone na
// exclusão, delta do resumo no mesmo batch (motor compartilhado com o
// cliente) e leituras filtrando excluído. Firestore falso em memória:
// captura os batches que o helper montaria.

interface FakeOp {
  kind: 'set' | 'update';
  path: string;
  data: Record<string, unknown>;
  merge?: boolean;
}

function fakeDb(summaryData: Record<string, unknown> | null) {
  const batches: FakeOp[][] = [];
  let summaryReads = 0;
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
        get: async () => {
          summaryReads += 1;
          return {
            exists: summaryData !== null,
            data: () => summaryData ?? undefined,
          };
        },
      }),
    }),
    batch: () => {
      const ops: FakeOp[] = [];
      batches.push(ops);
      return {
        set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) =>
          ops.push({ kind: 'set', path: ref.path, data, merge: opts?.merge }),
        update: (ref: { path: string }, data: Record<string, unknown>) =>
          ops.push({ kind: 'update', path: ref.path, data }),
        commit: async () => undefined,
      };
    },
  };
  return {
    db: db as unknown as Firestore,
    batches,
    summaryReads: () => summaryReads,
  };
}

function ref(id: string) {
  return { id, path: `transactions/${id}` } as ServerTxWrite['ref'];
}

function isServerTimestamp(value: unknown): boolean {
  return (value as { constructor?: { name?: string } })?.constructor?.name ===
    'ServerTimestampTransform';
}

function incrementOperand(value: unknown): number | null {
  const record = value as { constructor?: { name?: string }; operand?: unknown };
  return record?.constructor?.name === 'NumericIncrementTransform' &&
    typeof record.operand === 'number'
    ? record.operand
    : null;
}

/** Aplica os increment() de um payload de resumo numa cópia em memória. */
function applySummaryPayload(summary: UserSummary, payload: Record<string, unknown>): UserSummary {
  const next = JSON.parse(JSON.stringify(summary)) as unknown as Record<string, unknown>;
  const walk = (node: Record<string, unknown>, patch: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(patch)) {
      const operand = incrementOperand(value);
      if (operand !== null) {
        node[key] = (Number(node[key]) || 0) + operand;
      } else if (value && typeof value === 'object' && !isServerTimestamp(value)) {
        if (!node[key] || typeof node[key] !== 'object') node[key] = {};
        walk(node[key] as Record<string, unknown>, value as Record<string, unknown>);
      } else if (!isServerTimestamp(value)) {
        node[key] = value;
      }
    }
  };
  walk(next, payload);
  return next as unknown as UserSummary;
}

const ACCOUNTS = [
  { id: 'acc1', initialBalance: 1000, initialBalanceDate: '2026-01-01' },
  { id: 'c6', initialBalance: 0, initialBalanceDate: '2026-01-01' },
];

function txData(partial: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    userId: 'u1',
    accountId: 'acc1',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Mercado',
    description: 'Compra',
    date: Timestamp.fromDate(new Date('2026-12-01T15:00:00Z')),
    dueDate: Timestamp.fromDate(new Date('2026-12-01T15:00:00Z')),
    isPaid: true,
    paidAt: Timestamp.fromDate(new Date('2026-12-01T15:00:00Z')),
    ...partial,
  };
}

function summaryOf(txs: SummaryTx[]): UserSummary {
  // Hoje fixo: o rollup de 400 dias do balanceDays não pode depender
  // da data da máquina que roda o teste.
  return buildUserSummary('u1', ACCOUNTS, txs, 7, { today: new Date('2026-12-30T15:00:00Z') });
}

describe('commitServerTransactionWrites (API)', () => {
  it('criar grupo/parcelas + pagamento de fatura + aberto: carimbo e delta == reconstrução', async () => {
    const before: SummaryTx[] = [];
    const summary = summaryOf(before);
    const fake = fakeDb({ ...summary });

    const payloads = [
      // Parcelas de crédito (grupo): efeito no vencimento.
      ...[0, 1, 2].map((index) =>
        txData({
          accountId: 'c6',
          amount: 50,
          paymentType: 'credit',
          category: 'Compras',
          groupId: 'g1',
          installment: index + 1,
          totalInstallments: 3,
          date: Timestamp.fromDate(new Date(Date.UTC(2026, 11, 5, 15))),
          dueDate: Timestamp.fromDate(new Date(Date.UTC(2027, index, 10, 15))),
          isPaid: undefined,
          paidAt: undefined,
        })
      ),
      // Pagamento de fatura (perna de transferência vinculada).
      txData({
        amount: 150,
        category: 'Transferência',
        groupId: 'pay1',
        invoiceAccountId: 'c6',
        invoiceDueDate: '2027-01-10',
        isPaid: undefined,
        paidAt: undefined,
      }),
      // Débito aberto: fora do saldo até pagar.
      txData({ amount: 80, isPaid: false, paidAt: null }),
    ];
    const writes: ServerTxWrite[] = payloads.map((payload, index) => ({
      ref: ref(`tx${index}`),
      kind: 'set',
      data: payload,
      after: summaryTxFromData(payload),
    }));

    const result = await commitServerTransactionWrites(fake.db, 'u1', writes);
    expect(result.summaryApplied).toBe(true);
    expect(fake.batches).toHaveLength(1);
    const ops = fake.batches[0];
    expect(ops).toHaveLength(payloads.length + 1);
    for (const op of ops.slice(0, payloads.length)) {
      expect(op.kind).toBe('set');
      expect(op.data.deletedAt).toBeNull();
      expect(isServerTimestamp(op.data.updatedAt)).toBe(true);
    }
    const summaryOp = ops[ops.length - 1];
    expect(summaryOp.path).toBe('userSummaries/u1');
    expect(summaryOp.merge).toBe(true);
    expect(incrementOperand(summaryOp.data.revision)).toBe(1);
    expect(isServerTimestamp(summaryOp.data.updatedAt)).toBe(true);

    const applied = applySummaryPayload(summary, summaryOp.data);
    const rebuilt = summaryOf(payloads.map((payload) => summaryTxFromData(payload)));
    expect(userSummaryMatches(applied, rebuilt)).toBe(true);
    expect(applied.revision).toBe(8);
  });

  it('editar pago/aberta e vínculo de fatura: delta antes/depois no mesmo batch', async () => {
    const current = txData({ amount: 80, isPaid: false, paidAt: null });
    const summary = summaryOf([summaryTxFromData(current)]);
    const fake = fakeDb({ ...summary });
    const payload = {
      isPaid: true,
      paidAt: Timestamp.fromDate(new Date('2026-12-20T15:00:00Z')),
      invoiceAccountId: 'c6',
      invoiceDueDate: '2027-01-10',
      category: 'Transferência',
    };
    const result = await commitServerTransactionWrites(fake.db, 'u1', [
      {
        ref: ref('tx1'),
        kind: 'update',
        data: payload,
        before: summaryTxFromData(current),
        after: summaryTxFromData({ ...current, ...payload }),
      },
    ]);
    expect(result.summaryApplied).toBe(true);
    const [txOp, summaryOp] = fake.batches[0];
    expect(txOp.kind).toBe('update');
    expect(txOp.data.deletedAt).toBeNull();
    expect(isServerTimestamp(txOp.data.updatedAt)).toBe(true);
    const applied = applySummaryPayload(summary, summaryOp.data);
    const rebuilt = summaryOf([summaryTxFromData({ ...current, ...payload })]);
    expect(userSummaryMatches(applied, rebuilt)).toBe(true);
  });

  it('excluir futuras do grupo: tombstone (nunca delete) e delta removendo', async () => {
    const currents = [0, 1].map((index) =>
      txData({ amount: 40 + index, groupId: 'g1' })
    );
    const summary = summaryOf(currents.map((data) => summaryTxFromData(data)));
    const fake = fakeDb({ ...summary });
    const result = await commitServerTransactionWrites(
      fake.db,
      'u1',
      currents.map((data, index) => ({
        ref: ref(`tx${index}`),
        kind: 'tombstone' as const,
        before: summaryTxFromData(data),
        after: null,
      }))
    );
    expect(result.summaryApplied).toBe(true);
    const ops = fake.batches[0];
    expect(ops).toHaveLength(3);
    for (const op of ops.slice(0, 2)) {
      expect(op.kind).toBe('update');
      expect(isServerTimestamp(op.data.deletedAt)).toBe(true);
      expect(isServerTimestamp(op.data.updatedAt)).toBe(true);
    }
    const applied = applySummaryPayload(summary, ops[2].data);
    expect(userSummaryMatches(applied, summaryOf([]))).toBe(true);
  });

  it('sem resumo válido: grava carimbado sem criar resumo parcial', async () => {
    for (const summaryData of [null, { userId: 'u1', version: 99 }]) {
      const fake = fakeDb(summaryData);
      const payload = txData();
      const result = await commitServerTransactionWrites(fake.db, 'u1', [
        { ref: ref('tx1'), kind: 'set', data: payload, after: summaryTxFromData(payload) },
      ]);
      expect(result.summaryApplied).toBe(false);
      expect(fake.batches[0]).toHaveLength(1);
      expect(isServerTimestamp(fake.batches[0][0].data.updatedAt)).toBe(true);
    }
  });

  it('delta vazio (só descrição) não lê nem escreve o resumo', async () => {
    const current = txData();
    const fake = fakeDb({ ...summaryOf([summaryTxFromData(current)]) });
    const payload = { description: 'Compra editada' };
    const result = await commitServerTransactionWrites(fake.db, 'u1', [
      {
        ref: ref('tx1'),
        kind: 'update',
        data: payload,
        before: summaryTxFromData(current),
        after: summaryTxFromData({ ...current, ...payload }),
      },
    ]);
    expect(result.summaryApplied).toBe(false);
    expect(fake.summaryReads()).toBe(0);
    expect(fake.batches[0]).toHaveLength(1);
  });

  it('grupo grande: lotes de 399 + resumo por lote', async () => {
    const fake = fakeDb({ ...summaryOf([]) });
    const writes: ServerTxWrite[] = Array.from({ length: 450 }, (_, index) => {
      const payload = txData({ amount: 1 });
      return {
        ref: ref(`tx${index}`),
        kind: 'set' as const,
        data: payload,
        after: summaryTxFromData(payload),
      };
    });
    await commitServerTransactionWrites(fake.db, 'u1', writes);
    expect(fake.batches.map((batch) => batch.length)).toEqual([400, 52]);
    expect(fake.batches[0][399].path).toBe('userSummaries/u1');
    expect(fake.batches[1][51].path).toBe('userSummaries/u1');
  });

  it('conta no resumo: entrada e remoção com revision e carimbo', () => {
    const fake = fakeDb(null);
    const batch = fake.db.batch();
    addSummaryAccountToBatch(fake.db, batch, 'u1', 'acc9', {
      initialBalanceCents: 12345,
      initialBalanceDate: '2026-12-30',
    });
    removeSummaryAccountInBatch(fake.db, batch, 'u1', 'acc9');
    const [add, remove] = fake.batches[0];
    expect(add.path).toBe('userSummaries/u1');
    expect(add.merge).toBe(true);
    expect((add.data.accounts as Record<string, unknown>).acc9).toEqual({
      initialBalanceCents: 12345,
      initialBalanceDate: '2026-12-30',
    });
    expect(incrementOperand(add.data.revision)).toBe(1);
    const removed = (remove.data.accounts as Record<string, unknown>).acc9;
    expect((removed as { constructor?: { name?: string } }).constructor?.name).toBe(
      'DeleteTransform'
    );
  });

  it('summaryTxFromData normaliza legado e tombstone é detectado', () => {
    const legacy = summaryTxFromData({ accountId: 'acc1', amount: '10' });
    expect(legacy.type).toBe('expense');
    expect(legacy.paymentType).toBe('debit');
    expect(isTombstonedTx({ deletedAt: new Date() })).toBe(true);
    expect(isTombstonedTx({ deletedAt: null })).toBe(false);
    expect(isTombstonedTx({})).toBe(false);
  });
});

describe('dia civil canônico America/Sao_Paulo (cliente == lambda UTC)', () => {
  it('summaryDayKey não usa o TZ do processo', () => {
    // 01:00 UTC = 22:00 do dia anterior em São Paulo.
    expect(summaryDayKey(new Date('2026-12-30T01:00:00Z'))).toBe('2026-12-29');
    expect(summaryDayKey(new Date('2026-12-30T15:00:00Z'))).toBe('2026-12-30');
  });

  it('data civil string vira meio-dia de SP nos dois lados', () => {
    const date = toDateValue('2026-12-28');
    expect(date?.toISOString()).toBe('2026-12-28T15:00:00.000Z');
    expect(date && summaryDayKey(date)).toBe('2026-12-28');
  });
});

describe('lembretes ignoram tombstone', () => {
  it('conta excluída não cobra e pagamento excluído não abate fatura', () => {
    const docs = [
      {
        id: 'bill-deleted',
        data: {
          userId: 'u1',
          type: 'expense',
          amount: 100,
          accountId: 'acc1',
          paymentType: 'debit',
          category: 'Apartamento',
          description: 'Aluguel',
          dueDate: new Date('2026-12-30T15:00:00Z'),
          deletedAt: new Date('2026-12-29T15:00:00Z'),
        },
      },
      {
        id: 'invoice',
        data: {
          userId: 'u1',
          type: 'expense',
          amount: 300,
          accountId: 'c6',
          paymentType: 'credit',
          category: 'Compras',
          dueDate: new Date('2027-01-05T15:00:00Z'),
        },
      },
      {
        id: 'pay-deleted',
        data: {
          userId: 'u1',
          type: 'expense',
          amount: 300,
          accountId: 'acc1',
          paymentType: 'debit',
          category: 'Transferência',
          invoiceAccountId: 'c6',
          invoiceDueDate: '2027-01-05',
          dueDate: new Date('2026-12-20T15:00:00Z'),
          deletedAt: new Date('2026-12-29T15:00:00Z'),
        },
      },
    ];
    const bills = buildBillsByUser(docs, new Map([['c6', 'C6']])).get('u1');
    expect(bills?.size).toBe(1);
    expect([...(bills?.values() ?? [])][0].amount).toBe(300);
  });
});

describe('contrato estático do ciclo API', () => {
  const v1 = readFileSync(new URL('../api/v1.ts', import.meta.url), 'utf8');
  const sessionAuth = readFileSync(
    new URL('../api/_lib/sessionAuth.ts', import.meta.url),
    'utf8'
  );
  const purge = readFileSync(
    new URL('../scripts/purge-tombstones.mjs', import.meta.url),
    'utf8'
  );

  it('toda escrita de transação da API passa pelo helper único', () => {
    // criar, editar single, editar future, excluir single, excluir
    // future e renomear categoria.
    const calls = [...v1.matchAll(/commitServerTransactionWrites\(\s*db,\s*auth\.uid/g)];
    expect(calls.length).toBeGreaterThanOrEqual(6);
    // Nenhum delete físico de transação sobrou no handler.
    const deleteHandler = v1.slice(
      v1.indexOf('async function handleDeleteTransaction'),
      v1.indexOf('// Rotas: investimentos')
    );
    expect(deleteHandler).not.toContain('.delete()');
    expect(deleteHandler).toContain("kind: 'tombstone'");
  });

  it('leituras filtram tombstone (lista, detalhe, resumo, dedup, grupo)', () => {
    const filters = [...v1.matchAll(/isTombstonedTx\(/g)];
    expect(filters.length).toBeGreaterThanOrEqual(8);
  });

  it('cliente e servidor compartilham o mesmo motor (sem cópia)', () => {
    const shim = readFileSync(
      new URL('../src/services/userSummary.ts', import.meta.url),
      'utf8'
    );
    expect(shim).toContain("export * from '../../api/_lib/userSummary'");
    const paidShim = readFileSync(
      new URL('../src/services/paidStatus.ts', import.meta.url),
      'utf8'
    );
    expect(paidShim).toContain("export * from '../../api/_lib/paidStatus'");
  });

  it('cache de sessão duplicado removido; expurgo cobre transactions', () => {
    expect(sessionAuth).not.toContain('allowedSessionCache');
    expect(purge).toContain("'transactions'");
  });
});
