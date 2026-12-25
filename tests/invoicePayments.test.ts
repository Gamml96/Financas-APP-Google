import { describe, expect, it } from 'vitest';
import {
  isInvoicePaymentLeg,
  summarizeInvoice,
  summarizeInvoices,
  type InvoiceTxLike,
} from '../src/services/invoicePayments';

const compra = (over: Partial<InvoiceTxLike> = {}): InvoiceTxLike => ({
  accountId: 'c6',
  amount: 100,
  type: 'expense',
  paymentType: 'credit',
  category: 'Mercado',
  date: '2026-12-20T12:00:00',
  dueDate: '2027-01-05T12:00:00',
  ...over,
});

/** As duas pernas de um pagamento de fatura (origem = conta que pagou). */
const pagamento = (amount: number, over: Partial<InvoiceTxLike> = {}): InvoiceTxLike[] => [
  {
    accountId: 'mercado-pago',
    amount,
    type: 'expense',
    paymentType: 'debit',
    category: 'Transferência',
    date: '2026-12-25T12:00:00',
    dueDate: '2026-12-25T12:00:00',
    groupId: 'g1',
    invoiceAccountId: 'c6',
    invoiceDueDate: '2027-01-05',
    ...over,
  },
  {
    accountId: 'c6',
    amount,
    type: 'income',
    paymentType: 'debit',
    category: 'Transferência',
    date: '2026-12-25T12:00:00',
    dueDate: '2026-12-25T12:00:00',
    groupId: 'g1',
    invoiceAccountId: 'c6',
    invoiceDueDate: '2027-01-05',
    ...over,
  },
];

describe('summarizeInvoices', () => {
  it('sem pagamento: aberta, restante = total', () => {
    const s = summarizeInvoice([compra(), compra({ amount: 50 })], 'c6', '2027-01-05');
    expect(s).toMatchObject({ total: 150, paid: 0, remaining: 150, credit: 0, status: 'aberta' });
  });

  it('pagamento parcial (antecipação): conta só a perna de despesa', () => {
    const s = summarizeInvoice([compra(), ...pagamento(40)], 'c6', '2027-01-05');
    expect(s).toMatchObject({ total: 100, paid: 40, remaining: 60, status: 'parcial' });
    expect(s.payments).toHaveLength(1);
  });

  it('pagamento total: paga, restante zero', () => {
    const s = summarizeInvoice([compra(), ...pagamento(100)], 'c6', '2027-01-05');
    expect(s).toMatchObject({ paid: 100, remaining: 0, credit: 0, status: 'paga' });
  });

  it('excesso vira crédito e continua paga', () => {
    const s = summarizeInvoice([compra(), ...pagamento(130)], 'c6', '2027-01-05');
    expect(s).toMatchObject({ remaining: -30, credit: 30, status: 'paga' });
  });

  it('pagamento de outra fatura/cartão não mistura', () => {
    const txs = [
      compra(),
      compra({ accountId: 'xp', amount: 200 }),
      ...pagamento(40),
      ...pagamento(200, { invoiceAccountId: 'xp', groupId: 'g2' }),
      ...pagamento(10, { invoiceDueDate: '2027-02-05', groupId: 'g3' }),
    ];
    const map = summarizeInvoices(txs);
    expect(map.get('c6|2027-01-05')).toMatchObject({ total: 100, paid: 40, status: 'parcial' });
    expect(map.get('xp|2027-01-05')).toMatchObject({ total: 200, paid: 200, status: 'paga' });
    expect(map.get('c6|2027-02-05')).toMatchObject({ total: 0, paid: 10, credit: 10, status: 'paga' });
  });

  it('compra nova depois do pagamento parcial aumenta o restante', () => {
    const antes = summarizeInvoice([compra(), ...pagamento(100)], 'c6', '2027-01-05');
    expect(antes.status).toBe('paga');
    const depois = summarizeInvoice(
      [compra(), compra({ amount: 25, date: '2026-12-28T12:00:00' }), ...pagamento(100)],
      'c6',
      '2027-01-05'
    );
    expect(depois).toMatchObject({ total: 125, paid: 100, remaining: 25, status: 'parcial' });
  });

  it('estorno (receita no crédito) subtrai do total', () => {
    const s = summarizeInvoice(
      [compra(), compra({ type: 'income', amount: 30, category: 'Estorno' })],
      'c6',
      '2027-01-05'
    );
    expect(s.total).toBe(70);
  });

  it('transferência comum sem vínculo não conta como pagamento', () => {
    const comum: InvoiceTxLike = {
      accountId: 'mercado-pago',
      amount: 40,
      type: 'expense',
      paymentType: 'debit',
      category: 'Transferência',
      date: '2026-12-25T12:00:00',
    };
    expect(isInvoicePaymentLeg(comum)).toBe(false);
    const s = summarizeInvoice([compra(), comum], 'c6', '2027-01-05');
    expect(s).toMatchObject({ paid: 0, status: 'aberta' });
  });
});
