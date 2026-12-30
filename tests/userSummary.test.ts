import { describe, expect, it } from 'vitest';
import {
  applySummaryDelta,
  balanceDaysRollupCutoffDay,
  balanceFromSummary,
  buildUserSummary,
  parseUserSummary,
  summaryDelta,
  userSummaryMatches,
} from '../src/services/userSummary';
import type { Account, Transaction } from '../src/types';

function account(partial: Partial<Account> = {}): Account {
  return {
    id: 'acc1',
    userId: 'u1',
    name: 'Conta',
    type: 'checking',
    balance: 0,
    initialBalance: 1000,
    initialBalanceDate: new Date(2026, 0, 1),
    color: '#000',
    createdAt: new Date(2026, 0, 1),
    ...partial,
  };
}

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

const TODAY = new Date(2026, 11, 30);

describe('documento resumo por usuário', () => {
  it('saldo exato: inicial + dias de efeito até hoje, aberto e futuro fora', () => {
    const accounts = [
      account(),
      account({ id: 'acc2', initialBalance: 500, initialBalanceDate: new Date(2026, 11, 15) }),
    ];
    const transactions = [
      tx({ id: 'a', amount: 200, type: 'income', date: new Date(2026, 11, 10) }),
      tx({ id: 'b', amount: 50.25, date: new Date(2026, 11, 20) }),
      // Crédito só mexe no vencimento (futuro): fora do saldo de hoje.
      tx({
        id: 'c',
        amount: 300,
        paymentType: 'credit',
        date: new Date(2026, 11, 5),
        dueDate: new Date(2027, 0, 10),
      }),
      // Débito aberto: fora até pagar.
      tx({ id: 'd', amount: 80, isPaid: false, paidAt: null, date: new Date(2026, 11, 28) }),
      // Antes da data inicial da acc2: fora daquela conta.
      tx({ id: 'e', accountId: 'acc2', amount: 999, date: new Date(2026, 11, 1) }),
      tx({ id: 'f', accountId: 'acc2', amount: 100, type: 'income', date: new Date(2026, 11, 20) }),
      // Tombstone não conta.
      tx({ id: 'g', amount: 777, deletedAt: new Date(2026, 11, 29) }),
    ];
    const summary = buildUserSummary('u1', accounts, transactions, 0, { today: TODAY });
    // acc1: 1000 + 200 - 50,25 = 1149,75; acc2: 500 + 100 = 600.
    expect(balanceFromSummary(summary, { today: TODAY })).toBe(1749.75);
    expect(balanceFromSummary(summary, { today: TODAY, selectedAccountId: 'acc1' })).toBe(1149.75);
    expect(summary.totals.count).toBe(6);
    expect(summary.totals.openCount).toBe(1);
    expect(summary.byAccount.acc1.netCents).toBe(20000 - 5025 - 30000 - 8000);
  });

  it('delta de criar/editar/excluir aplicado == reconstrução', () => {
    const accounts = [account()];
    const before = [tx({ id: 'a', amount: 100 }), tx({ id: 'b', amount: 40, type: 'income' })];
    const summary = buildUserSummary('u1', accounts, before, 0, { today: TODAY });

    const edited = tx({ id: 'a', amount: 130, date: new Date(2026, 11, 2) });
    const created = tx({ id: 'c', amount: 10, type: 'income', date: new Date(2026, 11, 3) });
    const after = [edited, created]; // b excluído (tombstone)
    const delta = summaryDelta(before, after);
    const applied = applySummaryDelta(summary, delta);
    const rebuilt = buildUserSummary('u1', accounts, after, 0, { today: TODAY });
    expect(userSummaryMatches(applied, rebuilt)).toBe(true);
    expect(balanceFromSummary(applied, { today: TODAY })).toBe(
      balanceFromSummary(rebuilt, { today: TODAY })
    );
  });

  it('delta vazio quando nada muda; matches ignora zeros de delta', () => {
    const accounts = [account()];
    const txs = [tx()];
    expect(summaryDelta(txs, txs)).toEqual([]);
    const summary = buildUserSummary('u1', accounts, txs, 0, { today: TODAY });
    const emptied = applySummaryDelta(summary, summaryDelta(txs, []));
    expect(
      userSummaryMatches(emptied, buildUserSummary('u1', accounts, [], 0, { today: TODAY }))
    ).toBe(true);
    expect(userSummaryMatches(null, summary)).toBe(false);
  });

  it('rollup 400d: antigo vira carry, órfão e pré-inicial são podados, saldo exato', () => {
    const today = new Date('2026-12-30T15:00:00Z');
    expect(balanceDaysRollupCutoffDay(today)).toBe('2025-11-25');
    const accounts = [
      account({ initialBalanceDate: new Date('2025-01-01T15:00:00Z') }),
      account({
        id: 'acc2',
        initialBalance: 500,
        initialBalanceDate: new Date('2026-12-15T15:00:00Z'),
      }),
    ];
    const old1 = tx({ id: 'old1', amount: 100, type: 'income', date: new Date('2025-06-01T15:00:00Z') });
    const transactions = [
      old1,
      // Dia do corte entra no carry; o seguinte fica detalhado.
      tx({ id: 'old2', amount: 30, date: new Date('2025-11-25T15:00:00Z') }),
      tx({ id: 'recent', amount: 10, date: new Date('2025-11-26T15:00:00Z') }),
      // Pré-inicial da acc1: fora do saldo e podado (não entra no carry).
      tx({ id: 'pre', amount: 999, date: new Date('2024-12-31T15:00:00Z') }),
      // Conta órfã (apagada): balanceDays podado; totais seguem contando.
      tx({ id: 'orphan', accountId: 'gone', amount: 500, type: 'income', date: new Date('2025-06-01T15:00:00Z') }),
      // Pré-inicial da acc2 podado; pós-inicial detalhado.
      tx({ id: 'pre2', accountId: 'acc2', amount: 777, date: new Date('2026-12-01T15:00:00Z') }),
      tx({ id: 'post2', accountId: 'acc2', amount: 50, type: 'income', date: new Date('2026-12-20T15:00:00Z') }),
    ];
    const summary = buildUserSummary('u1', accounts, transactions, 0, { today });
    expect(summary.balanceDays).toEqual({
      acc1: { carry: 7000, '2025-11-26': -1000 },
      acc2: { '2026-12-20': 5000 },
    });
    // acc1: 1000 + 70 (carry) - 10 = 1060; acc2: 500 + 50 = 550.
    expect(balanceFromSummary(summary, { today })).toBe(1610);
    expect(summary.totals.count).toBe(7);

    // Editar lançamento antigo via delta: o dia detalhado volta pelo
    // increment, o saldo segue exato antes da reconciliação, e o
    // matches contra a reconstrução compactada força o re-rollup.
    const editedOld = { ...old1, amount: 130 };
    const applied = applySummaryDelta(summary, summaryDelta([old1], [editedOld]));
    expect(balanceFromSummary(applied, { today })).toBe(1640);
    const rebuilt = buildUserSummary(
      'u1',
      accounts,
      transactions.map((t) => (t.id === 'old1' ? editedOld : t)),
      0,
      { today }
    );
    expect(rebuilt.balanceDays.acc1).toEqual({ carry: 10000, '2025-11-26': -1000 });
    expect(userSummaryMatches(applied, rebuilt)).toBe(false);
    expect(userSummaryMatches(rebuilt, rebuilt)).toBe(true);
    expect(balanceFromSummary(rebuilt, { today })).toBe(1640);
  });

  it('parse rejeita dono/versão errados e aceita o formato gravado', () => {
    const summary = buildUserSummary('u1', [account()], [tx()], 3, { today: TODAY });
    expect(parseUserSummary(summary, 'u1')?.revision).toBe(3);
    expect(parseUserSummary(summary, 'outro')).toBeNull();
    expect(parseUserSummary({ ...summary, version: 99 }, 'u1')).toBeNull();
    expect(parseUserSummary(null, 'u1')).toBeNull();
  });
});
