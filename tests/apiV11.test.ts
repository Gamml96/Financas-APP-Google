import { describe, expect, it } from 'vitest';
import {
  hasDuplicateName,
  normalizeName,
  parseMonthInput,
  summarizeMonth,
  validateAccountInput,
  validateCategory,
  validateCategoryInput,
  validateNicknameInput,
  type KnownCategory,
  type SummaryTransaction,
} from '../api/_lib/apiV11';

// Dados sintéticos — nenhuma conta/categoria/lançamento real.

const KNOWN: KnownCategory[] = [
  { name: 'Salário', type: 'income' },
  { name: 'Alimentação', type: 'expense' },
  { name: 'Outros', type: 'both' },
  { name: 'Abastecimento', type: 'expense' },
];

describe('validateCategory', () => {
  it('aceita categoria conhecida e devolve o nome canônico', () => {
    expect(validateCategory('Alimentação', 'expense', KNOWN)).toEqual({
      ok: true,
      canonical: 'Alimentação',
    });
  });

  it('ignora acento e caixa, canonicalizando o nome', () => {
    expect(validateCategory('alimentacao', 'expense', KNOWN)).toEqual({
      ok: true,
      canonical: 'Alimentação',
    });
    expect(validateCategory('  ABASTECIMENTO ', 'expense', KNOWN)).toEqual({
      ok: true,
      canonical: 'Abastecimento',
    });
  });

  it('rejeita categoria desconhecida listando as conhecidas', () => {
    const result = validateCategory('Inexistente', 'expense', KNOWN);
    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.reason).toBe('unknown');
      expect(result.known).toContain('Alimentação');
    }
  });

  it('rejeita categoria de receita em despesa e vice-versa', () => {
    const a = validateCategory('Salário', 'expense', KNOWN);
    expect(a.ok).toBe(false);
    if (a.ok === false) expect(a.reason).toBe('type-mismatch');
    const b = validateCategory('Alimentação', 'income', KNOWN);
    expect(b.ok).toBe(false);
  });

  it('categoria both aceita receita e despesa', () => {
    expect(validateCategory('Outros', 'income', KNOWN).ok).toBe(true);
    expect(validateCategory('Outros', 'expense', KNOWN).ok).toBe(true);
  });
});

describe('normalizeName / hasDuplicateName', () => {
  it('normaliza acento, caixa e espaços', () => {
    expect(normalizeName('  Cartão   C6 ')).toBe('cartao c6');
  });

  it('detecta duplicidade ignorando acento/caixa', () => {
    expect(hasDuplicateName('alimentacao', ['Alimentação'])).toBe(true);
    expect(hasDuplicateName('Mercado', ['Alimentação'])).toBe(false);
  });
});

describe('parseMonthInput', () => {
  it('aceita YYYY-MM e calcula primeiro/último dia e janela', () => {
    expect(parseMonthInput('2026-02')).toEqual({
      month: '2026-02',
      firstDay: '2026-02-01',
      lastDay: '2026-02-28',
      windowFirstDay: '2025-11-01',
    });
    expect(parseMonthInput('2024-02')?.lastDay).toBe('2024-02-29');
  });

  it('rejeita formatos inválidos', () => {
    expect(parseMonthInput('2026-13')).toBeNull();
    expect(parseMonthInput('2026/02')).toBeNull();
    expect(parseMonthInput('fevereiro')).toBeNull();
    expect(parseMonthInput('')).toBeNull();
  });
});

describe('summarizeMonth', () => {
  const start = Date.UTC(2026, 0, 1, 3); // 2026-01-01 00:00 SP
  const end = Date.UTC(2026, 1, 1, 2, 59, 59);
  const day = (d: number) => Date.UTC(2026, 0, d, 15);

  const txs: SummaryTransaction[] = [
    { type: 'income', amount: 1000, category: 'Salário', accountId: 'a1', dateMs: day(5), dueDateMs: day(5) },
    { type: 'expense', amount: 200.5, category: 'Alimentação', accountId: 'a1', dateMs: day(10), dueDateMs: day(10) },
    { type: 'expense', amount: 99.5, category: 'Alimentação', accountId: 'a2', dateMs: day(20), dueDateMs: day(20) },
    // Compra de crédito de dezembro vencendo em janeiro: entra em due, não em totals.
    {
      type: 'expense',
      amount: 300,
      category: 'Compras',
      accountId: 'a2',
      dateMs: Date.UTC(2025, 11, 20, 15),
      dueDateMs: day(15),
    },
    // Fora do mês nos dois critérios.
    {
      type: 'expense',
      amount: 50,
      category: 'Compras',
      accountId: 'a1',
      dateMs: Date.UTC(2026, 1, 2, 15),
      dueDateMs: Date.UTC(2026, 1, 2, 15),
    },
  ];

  it('totaliza por data e separa vencimentos do mês', () => {
    const summary = summarizeMonth(txs, new Map([['a1', 'Conta A'], ['a2', 'Cartão B']]), start, end);
    expect(summary.totals).toEqual({ income: 1000, expense: 300, balance: 700, count: 3 });
    expect(summary.due.income).toBe(1000);
    expect(summary.due.expense).toBe(600);
    expect(summary.due.count).toBe(4);
  });

  it('total em aberto soma só débito aberto vencendo no mês', () => {
    const withOpen: SummaryTransaction[] = [
      ...txs,
      { type: 'expense', amount: 1435.69, category: 'Apartamento', accountId: 'a1', paymentType: 'debit', isPaid: false, dateMs: day(2), dueDateMs: day(10) },
      { type: 'expense', amount: 80, category: 'Apartamento', accountId: 'a1', paymentType: 'debit', isPaid: true, dateMs: day(2), dueDateMs: day(10) },
      { type: 'income', amount: 500, category: 'Salário', accountId: 'a1', paymentType: 'debit', isPaid: false, dateMs: day(2), dueDateMs: day(5) },
    ];
    const summary = summarizeMonth(withOpen, new Map([['a1', 'Conta A']]), start, end);
    expect(summary.due.open).toEqual({ income: 500, expense: 1435.69, balance: -935.69, count: 2 });
  });

  it('agrupa por categoria e por conta com nome', () => {
    const summary = summarizeMonth(txs, new Map([['a1', 'Conta A']]), start, end);
    const alimentacao = summary.byCategory.find((c) => c.category === 'Alimentação');
    expect(alimentacao).toMatchObject({ expense: 300, count: 2 });
    const a2 = summary.byAccount.find((a) => a.accountId === 'a2');
    expect(a2).toMatchObject({ accountName: null, expense: 99.5 });
    const dueA2 = summary.due.byAccount.find((a) => a.accountId === 'a2');
    expect(dueA2?.expense).toBe(399.5);
  });

  it('fatura do mês traz total, pago e restante', () => {
    const withPayment: SummaryTransaction[] = [
      ...txs.map((t) => (t.accountId === 'a2' && t.amount === 300 ? { ...t, paymentType: 'credit' } : t)),
      {
        type: 'expense',
        amount: 120,
        category: 'Transferência',
        accountId: 'a1',
        paymentType: 'debit',
        invoiceAccountId: 'a2',
        invoiceDueDate: '2026-01-15',
        dateMs: day(10),
        dueDateMs: day(10),
      },
      {
        type: 'income',
        amount: 120,
        category: 'Transferência',
        accountId: 'a2',
        paymentType: 'debit',
        invoiceAccountId: 'a2',
        invoiceDueDate: '2026-01-15',
        dateMs: day(10),
        dueDateMs: day(10),
      },
    ];
    const summary = summarizeMonth(withPayment, new Map([['a2', 'Cartão B']]), start, end);
    expect(summary.due.invoices).toEqual([
      {
        accountId: 'a2',
        accountName: 'Cartão B',
        dueDate: '2026-01-15',
        total: 300,
        paid: 120,
        remaining: 180,
        status: 'parcial',
      },
    ]);
  });

  it('mês vazio devolve zeros', () => {
    const summary = summarizeMonth([], new Map(), start, end);
    expect(summary.totals).toEqual({ income: 0, expense: 0, balance: 0, count: 0 });
    expect(summary.byCategory).toEqual([]);
  });
});

describe('validateAccountInput', () => {
  it('criação aplica padrão checking e aceita crédito com ciclo', () => {
    expect(validateAccountInput({ name: 'Banco X' }, false)).toEqual({
      ok: true,
      value: { name: 'Banco X', type: 'checking' },
    });
    const credit = validateAccountInput(
      { name: 'Cartão Y', type: 'credit', closingDay: 5, dueDay: 15 },
      false
    );
    expect(credit.ok).toBe(true);
  });

  it('rejeita nome ausente, tipo inválido e dia fora de 1-31', () => {
    expect(validateAccountInput({}, false).ok).toBe(false);
    expect(validateAccountInput({ name: 'X', type: 'poupanca' }, false).ok).toBe(false);
    expect(validateAccountInput({ name: 'X', closingDay: 32 }, false).ok).toBe(false);
    expect(validateAccountInput({ name: 'X', isFavorite: 'sim' }, false).ok).toBe(false);
  });

  it('edição parcial exige ao menos um campo', () => {
    expect(validateAccountInput({}, true).ok).toBe(false);
    expect(validateAccountInput({ color: '#000' }, true).ok).toBe(true);
  });
});

describe('validateCategoryInput', () => {
  it('criação aplica padrão expense e aceita parentId', () => {
    expect(validateCategoryInput({ name: 'Mercado' }, false)).toEqual({
      ok: true,
      value: { name: 'Mercado', type: 'expense' },
    });
    const sub = validateCategoryInput({ name: 'Feira', parentId: 'abc' }, false);
    expect(sub.ok && sub.value.parentId).toBe('abc');
  });

  it('parentId null limpa o pai; tipo inválido é rejeitado', () => {
    const cleared = validateCategoryInput({ parentId: null }, true);
    expect(cleared.ok && cleared.value.parentId).toBeNull();
    expect(validateCategoryInput({ name: 'X', type: 'ambos' }, false).ok).toBe(false);
    expect(validateCategoryInput({}, true).ok).toBe(false);
  });
});

describe('validateNicknameInput (contrato nickname da API v1)', () => {
  it('POST: texto é gravado com trim; ausente/null/vazio não grava apelido', () => {
    expect(validateNicknameInput({ nickname: '  Petro da reserva  ' }, false)).toEqual({
      ok: true,
      value: { provided: true, value: 'Petro da reserva' },
    });
    expect(validateNicknameInput({}, false)).toEqual({
      ok: true,
      value: { provided: false, value: null },
    });
    for (const empty of [null, '', '   ']) {
      expect(validateNicknameInput({ nickname: empty }, false)).toEqual({
        ok: true,
        value: { provided: true, value: null },
      });
    }
  });

  it('PATCH: ausente preserva (provided=false); null/vazio limpa', () => {
    expect(validateNicknameInput({ name: 'PETR4' }, true)).toEqual({
      ok: true,
      value: { provided: false, value: null },
    });
    for (const empty of [null, '', '   ']) {
      expect(validateNicknameInput({ nickname: empty }, true)).toEqual({
        ok: true,
        value: { provided: true, value: null },
      });
    }
    expect(validateNicknameInput({ nickname: ' Shoppings ' }, true)).toEqual({
      ok: true,
      value: { provided: true, value: 'Shoppings' },
    });
  });

  it('limite de 60 caracteres vale após o trim, nos dois métodos', () => {
    const exactly60 = 'a'.repeat(60);
    expect(validateNicknameInput({ nickname: ` ${exactly60} ` }, false)).toEqual({
      ok: true,
      value: { provided: true, value: exactly60 },
    });
    for (const partial of [false, true]) {
      const tooLong = validateNicknameInput({ nickname: 'a'.repeat(61) }, partial);
      expect(tooLong.ok).toBe(false);
      if (tooLong.ok === false) {
        expect(tooLong.message).toBe('O campo "nickname" excede 60 caracteres.');
      }
    }
  });

  it('não-texto é erro (400 no handler), nos dois métodos', () => {
    for (const partial of [false, true]) {
      for (const invalid of [42, true, ['Petro'], { apelido: 'Petro' }]) {
        const result = validateNicknameInput({ nickname: invalid }, partial);
        expect(result.ok).toBe(false);
        if (result.ok === false) {
          expect(result.message).toBe('O campo "nickname" deve ser texto.');
        }
      }
    }
  });
});
