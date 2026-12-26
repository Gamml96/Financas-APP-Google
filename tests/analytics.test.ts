import { describe, expect, it } from 'vitest';
import {
  categoryRanking,
  expensesByCategoryByMonth,
  incomeExpenseByMonth,
  incomeExpenseByWeek,
  summarizePeriod,
  upcomingDueItems,
  type AnalyticsCategory,
  type AnalyticsOptions,
  type AnalyticsTx,
} from '../src/services/analytics';

const categories: AnalyticsCategory[] = [
  { id: 'pai-alim', name: 'Alimentação', color: '#f59e0b' },
  { id: 'mercado', name: 'Mercado', color: '#fbbf24', parentId: 'pai-alim' },
  { id: 'restaurante', name: 'Restaurante', color: '#f97316', parentId: 'pai-alim' },
  { id: 'moradia', name: 'Moradia', color: '#3b82f6' },
  { id: 'salario', name: 'Salário', color: '#10b981' },
  { id: 'transporte', name: 'Transporte', color: '#6366f1' },
];

function tx(partial: Partial<AnalyticsTx>): AnalyticsTx {
  return {
    accountId: 'mp',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Moradia',
    date: '2026-12-10',
    ...partial,
  };
}

function options(partial: Partial<AnalyticsOptions>): AnalyticsOptions {
  return {
    transactions: [],
    categories,
    start: new Date(2026, 9, 1), // out/2026
    end: new Date(2026, 11, 31), // dez/2026
    accountId: 'all',
    base: 'due',
    level: 'category',
    ...partial,
  };
}

describe('incomeExpenseByMonth', () => {
  it('agrega mês a mês sem agrupar, com mês vazio zerado e saldo líquido', () => {
    const points = incomeExpenseByMonth(
      options({
        transactions: [
          tx({ type: 'income', category: 'Salário', amount: 5000, date: '2026-10-05' }),
          tx({ amount: 1500, date: '2026-10-10' }),
          tx({ type: 'income', category: 'Salário', amount: 5000, date: '2026-12-05' }),
          tx({ amount: 2000, date: '2026-12-10' }),
        ],
      })
    );
    expect(points.map((p) => p.key)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(points[0]).toMatchObject({ income: 5000, expense: 1500, net: 3500 });
    expect(points[1]).toMatchObject({ income: 0, expense: 0, net: 0 });
    expect(points[2]).toMatchObject({ income: 5000, expense: 2000, net: 3000 });
  });

  it('ignora transferências e pernas de pagamento de fatura', () => {
    const points = incomeExpenseByMonth(
      options({
        transactions: [
          tx({ category: 'Transferência', amount: 900, date: '2026-12-03' }),
          tx({ type: 'income', category: 'Transferência', amount: 900, date: '2026-12-03', accountId: 'c6' }),
          tx({
            category: 'Transferência',
            amount: 700,
            date: '2026-12-04',
            invoiceAccountId: 'c6',
            invoiceDueDate: '2027-01-05',
          }),
          tx({ type: 'transfer', category: 'Outros', amount: 300, date: '2026-12-04' }),
          tx({ amount: 100, date: '2026-12-10' }),
        ],
      })
    );
    expect(points[2]).toMatchObject({ income: 0, expense: 100, net: -100 });
  });

  it('base vencimento usa dueDate do crédito e do boleto; compra usa a data', () => {
    const transactions = [
      // Compra no cartão em dez, fatura vence em jan (fora do período out–dez)
      tx({ paymentType: 'credit', accountId: 'c6', amount: 800, date: '2026-12-20', dueDate: '2027-01-05' }),
      // Boleto lançado em out, vencendo em nov
      tx({ amount: 400, date: '2026-10-25', dueDate: '2026-11-10' }),
    ];
    const due = incomeExpenseByMonth(options({ transactions, base: 'due' }));
    expect(due.map((p) => p.expense)).toEqual([0, 400, 0]);
    const purchase = incomeExpenseByMonth(options({ transactions, base: 'purchase' }));
    expect(purchase.map((p) => p.expense)).toEqual([400, 0, 800]);
  });

  it('respeita filtro de conta', () => {
    const points = incomeExpenseByMonth(
      options({
        accountId: 'c6',
        transactions: [
          tx({ amount: 100, date: '2026-12-10' }),
          tx({ amount: 250, date: '2026-12-10', accountId: 'c6' }),
        ],
      })
    );
    expect(points[2].expense).toBe(250);
  });
});

describe('incomeExpenseByWeek', () => {
  it('período de 1 mês quebra por semana', () => {
    const points = incomeExpenseByWeek(
      options({
        start: new Date(2026, 11, 1),
        end: new Date(2026, 11, 31),
        transactions: [
          tx({ type: 'income', category: 'Salário', amount: 5000, date: '2026-12-05' }),
          tx({ amount: 100, date: '2026-12-07' }),
          tx({ amount: 200, date: '2026-12-08' }),
          tx({ amount: 300, date: '2026-12-31' }),
        ],
      })
    );
    expect(points.map((p) => p.label)).toEqual(['1–7', '8–14', '15–21', '22–31']);
    expect(points[0]).toMatchObject({ income: 5000, expense: 100, net: 4900 });
    expect(points[1].expense).toBe(200);
    expect(points[3].expense).toBe(300);
  });
});

describe('expensesByCategoryByMonth', () => {
  it('nível pai soma subcategorias; subcategoria separa', () => {
    const transactions = [
      tx({ category: 'Mercado', amount: 600, date: '2026-11-10' }),
      tx({ category: 'Restaurante', amount: 400, date: '2026-11-12' }),
      tx({ category: 'Mercado', amount: 500, date: '2026-12-10' }),
    ];
    const pai = expensesByCategoryByMonth(options({ transactions, level: 'category' }));
    expect(pai.categories).toEqual([{ name: 'Alimentação', color: '#f59e0b', total: 1500 }]);
    expect(pai.months[1]['Alimentação']).toBe(1000);
    expect(pai.months[2]['Alimentação']).toBe(500);

    const sub = expensesByCategoryByMonth(options({ transactions, level: 'subcategory' }));
    expect(sub.categories.map((c) => c.name)).toEqual(['Mercado', 'Restaurante']);
    expect(sub.months[1]['Mercado']).toBe(600);
    expect(sub.months[1]['Restaurante']).toBe(400);
  });

  it('top N + Outras, com splits contando nas categorias certas', () => {
    const transactions = [
      tx({ category: 'Moradia', amount: 1000, date: '2026-12-10' }),
      tx({ category: 'Transporte', amount: 500, date: '2026-12-10' }),
      tx({
        category: 'Outros',
        amount: 300,
        date: '2026-12-11',
        splits: [
          { category: 'Mercado', amount: 200 },
          { category: 'Transporte', amount: 100 },
        ],
      }),
    ];
    const result = expensesByCategoryByMonth(options({ transactions }), 2);
    expect(result.categories.map((c) => c.name)).toEqual(['Moradia', 'Transporte', 'Outras']);
    expect(result.categories[2].total).toBe(200);
    expect(result.months[2]).toMatchObject({ Moradia: 1000, Transporte: 600, Outras: 200, total: 1800 });
  });

  it('filtro de categoria restringe as despesas', () => {
    const result = expensesByCategoryByMonth(
      options({
        categoryFilter: 'Alimentação',
        transactions: [
          tx({ category: 'Mercado', amount: 600, date: '2026-12-10' }),
          tx({ category: 'Moradia', amount: 1500, date: '2026-12-10' }),
        ],
      })
    );
    expect(result.categories.map((c) => c.name)).toEqual(['Alimentação']);
    expect(result.months[2].total).toBe(600);
  });
});

describe('categoryRanking', () => {
  it('ordena por valor com percentual do total', () => {
    const ranking = categoryRanking(
      options({
        transactions: [
          tx({ category: 'Moradia', amount: 1500, date: '2026-12-10' }),
          tx({ category: 'Mercado', amount: 500, date: '2026-11-10' }),
        ],
      })
    );
    expect(ranking[0]).toMatchObject({ name: 'Moradia', total: 1500, percent: 75 });
    expect(ranking[1]).toMatchObject({ name: 'Alimentação', total: 500, percent: 25 });
  });
});

describe('summarizePeriod', () => {
  it('totais, taxa de poupança, média/dia e comparação com meses anteriores', () => {
    const summary = summarizePeriod(
      options({
        transactions: [
          // Período atual out–dez
          tx({ type: 'income', category: 'Salário', amount: 9000, date: '2026-11-05' }),
          tx({ amount: 6000, date: '2026-11-10' }),
          // Período anterior jul–set
          tx({ type: 'income', category: 'Salário', amount: 6000, date: '2026-08-05' }),
          tx({ amount: 5000, date: '2026-08-10' }),
        ],
      })
    );
    expect(summary.income).toBe(9000);
    expect(summary.expense).toBe(6000);
    expect(summary.net).toBe(3000);
    expect(summary.savingsRate).toBeCloseTo(1 / 3, 3);
    expect(summary.days).toBe(92);
    expect(summary.avgExpensePerDay).toBeCloseTo(6000 / 92, 2);
    expect(summary.previous).toEqual({ income: 6000, expense: 5000, net: 1000 });
    expect(summary.variation.incomePct).toBe(50);
    expect(summary.variation.expensePct).toBe(20);
    expect(summary.variation.netDiff).toBe(2000);
  });

  it('sem entradas, taxa de poupança é null', () => {
    const summary = summarizePeriod(
      options({ transactions: [tx({ amount: 100, date: '2026-12-10' })] })
    );
    expect(summary.savingsRate).toBeNull();
    expect(summary.variation.expensePct).toBeNull();
  });
});

describe('upcomingDueItems', () => {
  const today = new Date(2026, 11, 26); // 26/12/2026
  const accounts = [
    { id: 'c6', name: 'C6' },
    { id: 'mp', name: 'Mercado Pago' },
  ];

  it('itens individuais ordenados: fatura parcial pelo restante + débito aberto + legado', () => {
    const { items, totals } = upcomingDueItems({
      today,
      accounts,
      transactions: [
        // Fatura C6 vence 05/01: total 1700, antecipou 500 → restante 1200
        tx({ paymentType: 'credit', accountId: 'c6', amount: 1700, date: '2026-12-20', dueDate: '2027-01-05' }),
        tx({
          category: 'Transferência',
          amount: 500,
          date: '2026-12-24',
          invoiceAccountId: 'c6',
          invoiceDueDate: '2027-01-05',
        }),
        tx({
          type: 'income',
          category: 'Transferência',
          accountId: 'c6',
          amount: 500,
          date: '2026-12-24',
          invoiceAccountId: 'c6',
          invoiceDueDate: '2027-01-05',
        }),
        // Débito em aberto vencendo 10/01
        tx({ description: 'Mensal AP', amount: 1435.69, date: '2026-12-26', dueDate: '2027-01-10', isPaid: false }),
        // Legado sem isPaid com vencimento futuro conta
        tx({ description: 'Seguro', amount: 200, date: '2027-02-01', dueDate: '2027-02-10' }),
        // Débito já pago não conta
        tx({ amount: 999, date: '2027-01-15', dueDate: '2027-01-15', isPaid: true }),
        // Legado vencido sem marcação é histórico, não conta
        tx({ amount: 888, date: '2026-11-10', dueDate: '2026-11-10' }),
        // Fora da janela de 90 dias
        tx({ amount: 777, date: '2027-05-01', dueDate: '2027-05-10', isPaid: false }),
      ],
    });
    expect(items.map((i) => i.label)).toEqual(['Fatura C6', 'Mensal AP', 'Seguro']);
    expect(items[0]).toMatchObject({
      kind: 'invoice',
      accountName: 'C6',
      amount: 1200,
      total: 1700,
      paid: 500,
      status: 'parcial',
      daysUntil: 10,
    });
    expect(items[1]).toMatchObject({ kind: 'debit', amount: 1435.69, status: 'aberta', daysUntil: 15 });
    expect(items[2]).toMatchObject({ kind: 'debit', amount: 200, daysUntil: 46 });
    // 30d: fatura + Mensal AP; 60/90d somam o Seguro também
    expect(totals).toEqual({ next30: 2635.69, next60: 2835.69, next90: 2835.69 });
  });

  it('fatura paga não aparece; vencido em aberto vem no topo marcado vencida', () => {
    const { items, totals } = upcomingDueItems({
      today,
      accounts,
      transactions: [
        tx({ paymentType: 'credit', accountId: 'c6', amount: 500, date: '2026-12-01', dueDate: '2027-01-05' }),
        tx({
          category: 'Transferência',
          amount: 500,
          date: '2026-12-20',
          invoiceAccountId: 'c6',
          invoiceDueDate: '2027-01-05',
        }),
        tx({ description: 'Boleto atrasado', amount: 300, date: '2026-12-01', dueDate: '2026-12-20', isPaid: false }),
        tx({ description: 'Internet', amount: 100, date: '2026-12-26', dueDate: '2026-12-26', isPaid: false }),
      ],
    });
    expect(items.map((i) => i.label)).toEqual(['Boleto atrasado', 'Internet']);
    expect(items[0]).toMatchObject({ status: 'vencida', daysUntil: -6, amount: 300 });
    expect(items[1]).toMatchObject({ status: 'aberta', daysUntil: 0 });
    // Vencido conta em todos os totais acumulados
    expect(totals).toEqual({ next30: 400, next60: 400, next90: 400 });
  });

  it('filtro de conta mantém o já pago da fatura (perna de outra conta)', () => {
    const { items } = upcomingDueItems({
      today,
      accounts,
      accountId: 'c6',
      transactions: [
        tx({ paymentType: 'credit', accountId: 'c6', amount: 1000, date: '2026-12-20', dueDate: '2027-01-05' }),
        tx({
          category: 'Transferência',
          accountId: 'mp',
          amount: 400,
          date: '2026-12-24',
          invoiceAccountId: 'c6',
          invoiceDueDate: '2027-01-05',
        }),
        tx({ description: 'Mensal AP', amount: 250, date: '2027-01-10', dueDate: '2027-01-10', isPaid: false }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ label: 'Fatura C6', amount: 600, paid: 400, status: 'parcial' });
  });

  it('totais 30/60/90 acumulam por janela', () => {
    const { totals } = upcomingDueItems({
      today,
      transactions: [
        tx({ description: 'A', amount: 100, date: '2026-12-26', dueDate: '2027-01-10', isPaid: false }),
        tx({ description: 'B', amount: 200, date: '2026-12-26', dueDate: '2027-02-10', isPaid: false }),
        tx({ description: 'C', amount: 400, date: '2026-12-26', dueDate: '2027-03-10', isPaid: false }),
      ],
    });
    expect(totals).toEqual({ next30: 100, next60: 300, next90: 700 });
  });
});
