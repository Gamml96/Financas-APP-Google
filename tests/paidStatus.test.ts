import { describe, expect, it } from 'vitest';
import {
  appliesToPaidStatus,
  defaultPaidForNewTx,
  effectiveBalanceDate,
  isOpen,
  paidStatusLabel,
} from '../src/services/paidStatus';

const TODAY = new Date(2026, 11, 25, 12, 0, 0); // 25/12/2026

function debit(over: Record<string, unknown> = {}) {
  return {
    type: 'expense',
    paymentType: 'debit',
    category: 'Apartamento',
    date: new Date(2026, 11, 20),
    dueDate: new Date(2026, 11, 20),
    ...over,
  };
}

describe('isOpen / compatibilidade', () => {
  it('lançamento antigo sem isPaid é tratado como pago (não aberto)', () => {
    expect(isOpen(debit())).toBe(false);
    expect(effectiveBalanceDate(debit())?.getDate()).toBe(20);
  });

  it('isPaid false é aberto e não mexe no saldo', () => {
    const tx = debit({ isPaid: false, dueDate: new Date(2027, 0, 10) });
    expect(isOpen(tx)).toBe(true);
    expect(effectiveBalanceDate(tx)).toBeNull();
  });

  it('pago entra no saldo na data paidAt, não na data do lançamento', () => {
    const tx = debit({ isPaid: true, paidAt: new Date(2027, 0, 9) });
    const effective = effectiveBalanceDate(tx);
    expect(effective?.getFullYear()).toBe(2027);
    expect(effective?.getDate()).toBe(9);
  });

  it('receita aberta não entra no saldo; recebida entra no paidAt', () => {
    const open = debit({ type: 'income', category: 'Salário', isPaid: false });
    expect(isOpen(open)).toBe(true);
    expect(effectiveBalanceDate(open)).toBeNull();
    const received = debit({
      type: 'income',
      category: 'Salário',
      isPaid: true,
      paidAt: new Date(2026, 11, 22),
    });
    expect(effectiveBalanceDate(received)?.getDate()).toBe(22);
    expect(paidStatusLabel(received)).toBe('Recebida');
    expect(paidStatusLabel(open)).toBe('Aberta');
  });

  it('crédito ignora a marcação e usa o vencimento da fatura', () => {
    const tx = debit({
      paymentType: 'credit',
      isPaid: false,
      dueDate: new Date(2027, 0, 5),
    });
    expect(appliesToPaidStatus(tx)).toBe(false);
    expect(isOpen(tx)).toBe(false);
    expect(effectiveBalanceDate(tx)?.getDate()).toBe(5);
  });

  it('perna de transferência/pagamento de fatura nunca fica aberta', () => {
    const leg = debit({ category: 'Transferência', isPaid: false });
    expect(isOpen(leg)).toBe(false);
    expect(effectiveBalanceDate(leg)?.getDate()).toBe(20);
    const invoiceLeg = debit({ isPaid: false, invoiceAccountId: 'c6' });
    expect(isOpen(invoiceLeg)).toBe(false);
  });
});

describe('defaultPaidForNewTx (nascimento inteligente)', () => {
  const base = { type: 'expense', paymentType: 'debit', category: 'Apartamento', today: TODAY };

  it('data passada nasce pago com paidAt na data', () => {
    const result = defaultPaidForNewTx({ ...base, date: new Date(2026, 11, 20) });
    expect(result.isPaid).toBe(true);
    expect(result.paidAt?.getDate()).toBe(20);
  });

  it('data de hoje sem vencimento futuro nasce pago', () => {
    const result = defaultPaidForNewTx({
      ...base,
      date: TODAY,
      dueDate: new Date(2026, 11, 25),
    });
    expect(result.isPaid).toBe(true);
  });

  it('data futura nasce aberto', () => {
    const result = defaultPaidForNewTx({ ...base, date: new Date(2027, 0, 10) });
    expect(result).toEqual({ isPaid: false, paidAt: null });
  });

  it('boleto lançado hoje com vencimento futuro nasce aberto', () => {
    const result = defaultPaidForNewTx({
      ...base,
      date: TODAY,
      dueDate: new Date(2027, 0, 10),
    });
    expect(result).toEqual({ isPaid: false, paidAt: null });
  });

  it('receita futura nasce aberta; crédito nasce pago na data', () => {
    expect(
      defaultPaidForNewTx({
        type: 'income',
        paymentType: 'debit',
        category: 'Salário',
        date: new Date(2027, 0, 5),
        today: TODAY,
      }).isPaid
    ).toBe(false);
    expect(
      defaultPaidForNewTx({
        ...base,
        paymentType: 'credit',
        date: TODAY,
        dueDate: new Date(2027, 0, 5),
      }).isPaid
    ).toBe(true);
  });
});
