import { describe, expect, it } from 'vitest';
import { buildCashFlowSeries, type CashFlowTx } from '../src/services/cashFlow';

const accounts = [
  { id: 'mp', initialBalance: 1000, initialBalanceDate: '2026-01-01' },
  { id: 'c6', initialBalance: 0, initialBalanceDate: '2026-01-01' },
];
const today = new Date(2026, 11, 25); // 25/12/2026
const dec = new Date(2026, 11, 1);

function tx(partial: Partial<CashFlowTx>): CashFlowTx {
  return {
    accountId: 'mp',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Outros',
    date: '2026-12-20',
    ...partial,
  };
}

function at(points: ReturnType<typeof buildCashFlowSeries>, date: string) {
  const point = points.find((p) => p.date === date);
  if (!point) throw new Error(`sem ponto ${date}`);
  return point;
}

describe('buildCashFlowSeries', () => {
  it('aberto futuro cai no previsto, não no realizado', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [tx({ amount: 200, isPaid: false, date: '2026-12-20', dueDate: '2026-12-28' })],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    expect(at(points, '25/12').realized).toBe(1000);
    expect(at(points, '25/12').forecast).toBe(1000);
    expect(at(points, '27/12').forecast).toBe(1000);
    expect(at(points, '28/12').forecast).toBe(800);
    expect(at(points, '28/12').realized).toBeNull();
  });

  it('pago antecipado já está no realizado e não cai de novo', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [
        tx({ amount: 200, isPaid: true, paidAt: '2026-12-24', date: '2026-12-20', dueDate: '2026-12-28' }),
      ],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    expect(at(points, '24/12').realized).toBe(800);
    expect(at(points, '31/12').forecast).toBe(800);
  });

  it('fatura parcial entra pelo restante (efeito líquido)', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [
        // compra no crédito, fatura vence 28/12, total 1700
        tx({ accountId: 'c6', amount: 1700, paymentType: 'credit', date: '2026-12-10', dueDate: '2026-12-28' }),
        // antecipação de 500 em 24/12: sai do MP, entra no C6
        tx({ accountId: 'mp', amount: 500, category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
        tx({ accountId: 'c6', amount: 500, type: 'income', category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
      ],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    // realizado hoje: 1000 - 500 (MP) + 500 (C6) = 1000
    expect(at(points, '25/12').realized).toBe(1000);
    // previsto no vencimento: 1000 - 1700 = -700, ou seja, caiu o restante (1200)
    // além dos 500 já pagos: total eventual -1700 sobre o saldo inicial.
    expect(at(points, '28/12').forecast).toBe(-700);
  });

  it('fatura paga não entra no previsto', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [
        tx({ accountId: 'c6', amount: 500, paymentType: 'credit', date: '2026-12-10', dueDate: '2026-12-28' }),
        tx({ accountId: 'mp', amount: 500, category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
        tx({ accountId: 'c6', amount: 500, type: 'income', category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
      ],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    expect(at(points, '25/12').realized).toBe(1000);
    // no vencimento o efeito líquido é zero além do já pago: 1000 - 500 = 500
    expect(at(points, '28/12').forecast).toBe(500);
    expect(at(points, '31/12').forecast).toBe(500);
  });

  it('legado futuro sem isPaid entra no previsto', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [tx({ amount: 300, date: '2026-12-29', dueDate: '2026-12-29' })],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    expect(at(points, '25/12').realized).toBe(1000);
    expect(at(points, '29/12').forecast).toBe(700);
  });

  it('aberto vencido entra no previsto logo após hoje', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [tx({ amount: 150, isPaid: false, date: '2026-12-20', dueDate: '2026-12-22' })],
      filterMonth: dec,
      selectedAccountId: 'all',
      today,
    });
    expect(at(points, '25/12').forecast).toBe(1000);
    expect(at(points, '26/12').forecast).toBe(850);
  });

  it('mês passado: só realizado, sem previsto', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [tx({ amount: 100, isPaid: true, paidAt: '2026-11-10', date: '2026-11-10' })],
      filterMonth: new Date(2026, 10, 1),
      selectedAccountId: 'all',
      today,
    });
    expect(points.every((p) => p.forecast === null)).toBe(true);
    expect(at(points, '30/11').realized).toBe(900);
  });

  it('mês futuro: só previsto, partindo do realizado de hoje projetado', () => {
    const points = buildCashFlowSeries({
      accounts,
      transactions: [
        tx({ amount: 200, isPaid: false, date: '2026-12-20', dueDate: '2026-12-28' }),
        tx({ amount: 300, date: '2027-01-10', dueDate: '2027-01-10' }),
      ],
      filterMonth: new Date(2027, 0, 1),
      selectedAccountId: 'all',
      today,
    });
    expect(points.every((p) => p.realized === null)).toBe(true);
    // dia 1 já considera o aberto de 28/12: 1000 - 200 = 800
    expect(at(points, '01/01').forecast).toBe(800);
    expect(at(points, '10/01').forecast).toBe(500);
  });

  it('filtro por conta respeitado nas duas séries', () => {
    const transactions = [
      tx({ accountId: 'c6', amount: 1700, paymentType: 'credit', date: '2026-12-10', dueDate: '2026-12-28' }),
      tx({ accountId: 'mp', amount: 500, category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
      tx({ accountId: 'c6', amount: 500, type: 'income', category: 'Transferência', date: '2026-12-24', invoiceAccountId: 'c6' }),
      tx({ accountId: 'mp', amount: 200, isPaid: false, date: '2026-12-20', dueDate: '2026-12-29' }),
    ];
    const card = buildCashFlowSeries({ accounts, transactions, filterMonth: dec, selectedAccountId: 'c6', today });
    // cartão: realizado hoje = +500 (pagamento recebido); previsto = -1200 (restante)
    expect(at(card, '25/12').realized).toBe(500);
    expect(at(card, '28/12').forecast).toBe(-1200);
    expect(at(card, '31/12').forecast).toBe(-1200);

    const mp = buildCashFlowSeries({ accounts, transactions, filterMonth: dec, selectedAccountId: 'mp', today });
    // MP: realizado = 500; previsto cai só o aberto de 200 (fatura não é dele)
    expect(at(mp, '25/12').realized).toBe(500);
    expect(at(mp, '31/12').forecast).toBe(300);
  });

  it('conta zerada fica em 0 exato, sem resíduo de ponto flutuante', () => {
    // Caso Porto Seguro dez/2026: faturas pagas zeram a conta, mas a soma
    // bruta em float dava ~1e-13 e o gráfico abria um gap em volta do zero.
    const points = buildCashFlowSeries({
      accounts: [{ id: 'porto', initialBalance: 0, initialBalanceDate: '2026-01-01' }],
      transactions: [
        tx({ accountId: 'porto', amount: 151.57, type: 'income', category: 'Transferência', date: '2026-12-10' }),
        tx({ accountId: 'porto', amount: 4127.73, type: 'income', category: 'Transferência', date: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 62.42, paymentType: 'credit', date: '2026-08-28', dueDate: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 331.03, paymentType: 'credit', date: '2026-09-07', dueDate: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 971.43, paymentType: 'credit', date: '2026-09-23', dueDate: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 381.23, paymentType: 'credit', date: '2026-09-25', dueDate: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 2381.62, paymentType: 'credit', date: '2026-09-25', dueDate: '2026-10-10' }),
        tx({ accountId: 'porto', amount: 151.57, paymentType: 'credit', date: '2026-08-28', dueDate: '2026-12-10' }),
      ],
      filterMonth: dec,
      selectedAccountId: 'porto',
      today,
    });
    for (const point of points) {
      if (point.realized !== null) expect(point.realized).toBe(0);
      if (point.forecast !== null) expect(point.forecast).toBe(0);
    }
  });
});
