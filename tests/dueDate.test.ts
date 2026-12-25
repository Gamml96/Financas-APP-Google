import { describe, expect, it } from 'vitest';
import { calculateDueDate } from '../src/services/dueDate';
import { buildFaturaSchedule } from '../src/services/faturaSchedule';

function key(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

describe('calculateDueDate (ciclo do cartão)', () => {
  // Cartão que fecha dia 28 e vence dia 5: o fechamento é no mês anterior
  // ao vencimento (compra de 10/jan cai na fatura que vence 05/fev).
  it('fechamento maior que vencimento: fechamento no mês anterior', () => {
    expect(key(calculateDueDate(new Date(2026, 0, 10), 28, 5))).toBe('2026-02-05');
    expect(key(calculateDueDate(new Date(2026, 0, 27), 28, 5))).toBe('2026-02-05');
  });

  it('compra no dia do fechamento ou depois entra na fatura seguinte', () => {
    expect(key(calculateDueDate(new Date(2026, 0, 28), 28, 5))).toBe('2026-03-05');
    expect(key(calculateDueDate(new Date(2026, 0, 29), 28, 5))).toBe('2026-03-05');
  });

  // Cartão que fecha dia 1 e vence dia 10 (mesmo mês).
  // 01/08/2026 é sábado: o fechamento volta para sexta 31/07.
  it('fechamento no fim de semana volta para a sexta-feira', () => {
    expect(key(calculateDueDate(new Date(2026, 6, 30), 1, 10))).toBe('2026-08-10');
    expect(key(calculateDueDate(new Date(2026, 6, 31), 1, 10))).toBe('2026-09-10');
  });

  it('atravessa a virada do ano', () => {
    expect(key(calculateDueDate(new Date(2026, 11, 20), 28, 5))).toBe('2027-01-05');
    expect(key(calculateDueDate(new Date(2026, 11, 30), 28, 5))).toBe('2027-02-05');
  });
});

describe('buildFaturaSchedule (parcelas na fatura importada)', () => {
  it('parcela atual entra no vencimento da fatura e as futuras avançam mês a mês', () => {
    const schedule = buildFaturaSchedule(
      { date: '2026-05-12', installmentNumber: 5, installmentTotal: 6 },
      { invoiceDueDate: '2026-10-10' }
    );
    expect(schedule.hasInstallment).toBe(true);
    expect(key(schedule.current.dueDate)).toBe('2026-10-10');
    expect(schedule.current.installment).toBe(5);
    expect(schedule.future).toHaveLength(1);
    expect(schedule.future[0].installment).toBe(6);
    expect(key(schedule.future[0].dueDate)).toBe('2026-11-10');
    // A data da compra é mantida nas parcelas futuras
    expect(key(schedule.future[0].date)).toBe('2026-05-12');
  });

  it('estorno não gera parcelas futuras', () => {
    const schedule = buildFaturaSchedule(
      { date: '2026-05-12', installmentNumber: 2, installmentTotal: 6, type: 'refund' },
      { invoiceDueDate: '2026-10-10' }
    );
    expect(schedule.future).toEqual([]);
  });

  it('respeita createFutureInstallments=false', () => {
    const schedule = buildFaturaSchedule(
      { date: '2026-05-12', installmentNumber: 1, installmentTotal: 3 },
      { invoiceDueDate: '2026-06-10', createFutureInstallments: false }
    );
    expect(schedule.future).toEqual([]);
  });

  it('sem vencimento da fatura, estima pelo ciclo do cartão deslocando a parcela', () => {
    const estimateDueDate = (purchase: Date) => calculateDueDate(purchase, 28, 5);
    const schedule = buildFaturaSchedule(
      { date: '2026-01-10', installmentNumber: 1, installmentTotal: 3 },
      { estimateDueDate }
    );
    expect(key(schedule.current.dueDate)).toBe('2026-02-05');
    expect(schedule.future.map((f) => key(f.dueDate))).toEqual(['2026-03-05', '2026-04-05']);
  });

  it('compra avulsa não tem parcelas', () => {
    const schedule = buildFaturaSchedule({ date: '2026-01-10' }, { invoiceDueDate: '2026-02-05' });
    expect(schedule.hasInstallment).toBe(false);
    expect(schedule.future).toEqual([]);
    expect(key(schedule.current.dueDate)).toBe('2026-02-05');
  });
});
