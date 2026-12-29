import { describe, expect, it } from 'vitest';
import { computeTaxMonths, darfDueDate } from '../src/services/taxDarf';
import type { Investment, InvestmentOperation } from '../src/services/investments';

const asset = (id: string, ticker: string, type: Investment['type'] = 'stock'): Investment =>
  ({ id, userId: 'u', name: ticker, ticker, type });
let seq = 0;
const op = (investmentId: string, type: InvestmentOperation['type'], date: string, quantity: number, amount: number): InvestmentOperation =>
  ({ id: `op${seq++}`, userId: 'u', investmentId, type, date: new Date(`${date}T12:00:00Z`), quantity, unitPrice: quantity ? amount / quantity : 0, amount });

describe('computeTaxMonths', () => {
  it('isenção ações vendas ≤20k', () => {
    const months = computeTaxMonths([asset('a', 'PETR4')], [
      op('a', 'buy', '2026-01-05', 100, 1000),
      op('a', 'sell', '2026-02-10', 100, 1500),
    ]);
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.status).toBe('exempt');
    expect(feb.taxDue).toBe(0);
    expect(feb.categories[0].exempt).toBe(true);
  });

  it('ações acima de 20k tributa 15% sobre lucro', () => {
    const months = computeTaxMonths([asset('a', 'PETR4')], [
      op('a', 'buy', '2026-01-05', 1000, 20000),
      op('a', 'sell', '2026-02-10', 1000, 25390),
    ]);
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.taxDue).toBeCloseTo(807.23, 2); // 808,50 - IRRF estimado 1,27
    expect(feb.status).toBe('due');
    expect(feb.darfAmount).toBeCloseTo(807.23, 2);
  });

  it('prejuízo compensa lucro futuro da mesma categoria, inclusive virada de ano', () => {
    const months = computeTaxMonths([asset('a', 'PETR4')], [
      op('a', 'buy', '2025-11-05', 1000, 30000),
      op('a', 'sell', '2025-12-10', 1000, 25000), // prejuízo 5000, vendas >20k
      op('a', 'buy', '2026-01-05', 1000, 25000),
      op('a', 'sell', '2026-02-10', 1000, 31000), // lucro 6000, base 1000
    ]);
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.categories[0].lossCarryIn).toBe(5000);
    expect(feb.taxDue).toBeCloseTo(147.2, 2); // - IRRF estimado
  });

  it('prejuízo de FII não compensa ações; FII 20% sem isenção', () => {
    const months = computeTaxMonths([asset('a', 'PETR4'), asset('f', 'MXRF11', 'fii')], [
      op('f', 'buy', '2026-01-05', 100, 1000),
      op('f', 'sell', '2026-01-20', 100, 500), // prejuízo FII 500
      op('a', 'buy', '2026-01-05', 1000, 20000),
      op('a', 'sell', '2026-02-10', 1000, 26000), // lucro 6000
      op('f', 'buy', '2026-03-05', 100, 1000),
      op('f', 'sell', '2026-03-20', 100, 1100), // lucro FII 100 isento de compensação? base 0
    ]);
    expect(months.find((m) => m.month === '2026-02')!.taxDue).toBeCloseTo(898.7, 2);
    expect(months.find((m) => m.month === '2026-03')!.taxDue).toBe(0);
  });

  it('day trade 20% quantidade casada, resto swing', () => {
    const months = computeTaxMonths([asset('a', 'PETR4')], [
      op('a', 'buy', '2026-01-05', 100, 1000),
      op('a', 'buy', '2026-02-10', 100, 1200),
      op('a', 'sell', '2026-02-10', 150, 2100), // day 100: 1400-1200=200; swing 50: 700-500=200 isento
    ]);
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.categories.find((c) => c.category === 'day_trade')!.result).toBe(200);
    expect(feb.taxDue).toBeCloseTo(38, 2); // - IRRF day 1%
  });

  it('DARF abaixo de R$10 acumula pro mês seguinte', () => {
    const months = computeTaxMonths([asset('f', 'MXRF11', 'fii')], [
      op('f', 'buy', '2026-01-05', 100, 1000),
      op('f', 'sell', '2026-01-20', 100, 1030), // IR 6
      op('f', 'buy', '2026-02-05', 100, 1000),
      op('f', 'sell', '2026-02-20', 100, 1100), // IR 20 + 6
    ]);
    const jan = months.find((m) => m.month === '2026-01')!;
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(jan.status).toBe('below_minimum');
    expect(jan.darfAmount).toBe(0);
    expect(feb.darfAmount).toBeCloseTo(26, 2); // IRRF dispensado (≤R$1/mês)
  });

  it('day trade de FII casa pelo custo do dia, caixa FII', () => {
    const months = computeTaxMonths([asset('f', 'MXRF11', 'fii')], [
      op('f', 'buy', '2026-01-05', 100, 1000),
      op('f', 'buy', '2026-02-10', 100, 2000),
      op('f', 'sell', '2026-02-10', 100, 3000),
    ]);
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.sales[0].result).toBe(1000);
    expect(feb.taxDue).toBeCloseTo(190, 2); // 20% - IRRF day 1%
  });

  it('vencimento último dia útil do mês seguinte', () => {
    expect(darfDueDate('2026-06')).toBe('2026-07-31');
    expect(darfDueDate('2026-01')).toBe('2026-02-27'); // 28/02/2026 sábado
    expect(darfDueDate('2026-11')).toBe('2026-12-30'); // 31/12 sem expediente
  });
});
