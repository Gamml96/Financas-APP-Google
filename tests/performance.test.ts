import { describe, expect, it } from 'vitest';
import {
  aggregatePerformance,
  assetSparkline,
  buildAssetPerformance,
  cdiIndexSeries,
  periodStart,
  pointsIndexSeries,
  slicePeriod,
} from '../api/_lib/performance';
import type { PerformanceAssetInput } from '../api/_lib/performance';

function stock(overrides: Partial<PerformanceAssetInput> = {}): PerformanceAssetInput {
  return { id: 'a1', type: 'stock', operations: [], prices: [], ...overrides };
}

describe('TWR por ativo', () => {
  it('aporte no meio do período não vira lucro', () => {
    // Compra 100 a R$10 (dia 1), preço sobe p/ R$11 (dia 2: +10%),
    // aporta mais 100 a R$11 (dia 3, preço parado), sobe p/ R$12,10 (dia 4: +10%).
    // TWR = 1,10 x 1,10 = +21%, mesmo o patrimônio indo de 1.000 p/ 2.420.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'buy', date: '2026-01-03', quantity: 100, amount: 1100 },
        ],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 11 },
          { date: '2026-01-03', price: 11 },
          { date: '2026-01-04', price: 12.1 },
        ],
      }),
      '2026-01-01',
      '2026-01-04'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 110, 110, 121]);
    expect(asset.daily[3].value).toBe(2420);
    expect(asset.daily[3].netContributed).toBe(2100);
    // Patrimônio - aportado = ganho em R$
    expect(asset.daily[3].value - asset.daily[3].netContributed).toBe(320);
  });

  it('resgate não vira prejuízo', () => {
    // 100 a R$10, sobe p/ R$12 (+20%), vende metade a R$12, preço parado.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'sell', date: '2026-01-03', quantity: 50, amount: 600 },
        ],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 12 },
          { date: '2026-01-03', price: 12 },
        ],
      }),
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 120, 120]);
    expect(asset.daily[2].value).toBe(600);
    expect(asset.daily[2].netContributed).toBe(400);
  });

  it('forward-fill em fim de semana repete o fechamento', () => {
    // 2026-01-02 é sexta; sábado e domingo sem preço.
    const asset = buildAssetPerformance(
      stock({
        operations: [{ type: 'buy', date: '2026-01-02', quantity: 10, amount: 100 }],
        prices: [
          { date: '2026-01-02', price: 10 },
          { date: '2026-01-05', price: 11 },
        ],
      }),
      '2026-01-02',
      '2026-01-05'
    );
    expect(asset.daily.map((d) => d.value)).toEqual([100, 100, 100, 110]);
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100, 100, 110]);
  });

  it('ajuste initial não inventa retorno e reancora o aportado', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          {
            type: 'adjust',
            date: '2026-01-03',
            quantity: 100,
            amount: 1500,
            adjustMode: 'initial',
          },
        ],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 10 },
          { date: '2026-01-03', price: 15 },
          { date: '2026-01-04', price: 16.5 },
        ],
      }),
      '2026-01-01',
      '2026-01-04'
    );
    // Dia do ajuste: índice parado (quebra sinalizada); depois +10% normal.
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100, 100, 110]);
    expect(asset.daily[2].adjusted).toBe(true);
    expect(asset.daily[3].netContributed).toBe(1500);
    expect(asset.reliableFrom).toBe('2026-01-03');
  });

  it('ajuste reconcile corrige quantidade sem virar retorno', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          {
            type: 'adjust',
            date: '2026-01-02',
            quantity: 110,
            amount: 1100,
            adjustMode: 'reconcile',
          },
        ],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 10 },
          { date: '2026-01-03', price: 11 },
        ],
      }),
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100, 110]);
    expect(asset.daily[2].value).toBe(1210);
    expect(asset.daily[2].netContributed).toBe(1000);
  });

  it('ativo sem histórico fica fora da curva, sinalizado', () => {
    const asset = buildAssetPerformance(
      stock({
        id: 'manual',
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 1, amount: 5000 }],
        prices: null,
      }),
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.excluded).toBe(true);
    expect(asset.daily).toEqual([]);
  });

  it('renda fixa por série de valores (estimativa do chamador)', () => {
    const asset = buildAssetPerformance(
      {
        id: 'rf1',
        type: 'fixed_income',
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 }],
        values: [
          { date: '2026-01-01', value: 10000 },
          { date: '2026-01-02', value: 10050 },
          { date: '2026-01-03', value: 10100.25 },
        ],
      },
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100.5, 101.0025]);
  });
});

describe('agregação carteira/classe', () => {
  const from = '2026-01-01';
  const to = '2026-01-03';
  const acao = buildAssetPerformance(
    stock({
      id: 'acao',
      operations: [{ type: 'buy', date: from, quantity: 100, amount: 1000 }],
      prices: [
        { date: from, price: 10 },
        { date: '2026-01-02', price: 12 },
        { date: to, price: 12 },
      ],
    }),
    from,
    to
  );
  const fii = buildAssetPerformance(
    stock({
      id: 'fii',
      type: 'fii',
      // Entra depois, no dia 2.
      operations: [{ type: 'buy', date: '2026-01-02', quantity: 100, amount: 1000 }],
      prices: [
        { date: from, price: 10 },
        { date: '2026-01-02', price: 10 },
        { date: to, price: 9 },
      ],
    }),
    from,
    to
  );

  it('carteira combina classes com peso pelo valor', () => {
    const portfolio = aggregatePerformance([acao, fii]);
    // Dia 2: ação +20% sobre 1.000, FII entra com 1.000 sem render.
    // Dia 3: FII -10% sobre 1.000 de 2.200 -> carteira -4,5454...%
    // Índice: 120 x (2100/2200) = 114,5455
    expect(portfolio.daily.map((d) => d.value)).toEqual([1000, 2200, 2100]);
    expect(portfolio.daily.map((d) => d.netContributed)).toEqual([1000, 2000, 2000]);
    expect(portfolio.returnPct).toBeCloseTo(14.5455, 3);
    expect(portfolio.gain).toBe(100);
  });

  it('filtro de classe recalcula só aquela classe', () => {
    const onlyFii = aggregatePerformance([acao, fii], 'fii');
    expect(onlyFii.daily.map((d) => d.value)).toEqual([0, 1000, 900]);
    expect(onlyFii.returnPct).toBe(-10);
    const onlyStock = aggregatePerformance([acao, fii], 'stock');
    expect(onlyStock.returnPct).toBe(20);
  });
});

describe('benchmarks base 100', () => {
  it('CDI compõe a taxa diária e repete no fim de semana', () => {
    const series = cdiIndexSeries(
      [
        ['2026-01-02', 0.05],
        ['2026-01-05', 0.05],
      ],
      '2026-01-02',
      '2026-01-05'
    );
    expect(series.map((p) => p.index)).toEqual([100, 100, 100, 100.05]);
  });

  it('Ibovespa normaliza no primeiro ponto e faz forward-fill', () => {
    const series = pointsIndexSeries(
      [
        { date: '2025-12-31', price: 160000 },
        { date: '2026-01-02', price: 161600 },
        { date: '2026-01-05', price: 158400 },
      ],
      '2026-01-01',
      '2026-01-05'
    );
    // Base = fechamento de 31/12; 02/01 +1%, fim de semana repete, 05/01 -1%.
    expect(series.map((p) => p.index)).toEqual([100, 101, 101, 101, 99]);
  });
});

describe('períodos e sparkline', () => {
  it('periodStart cobre 1M/3M/6M/1A/YTD/tudo com trava de fim de mês', () => {
    expect(periodStart('1M', '2026-03-31')).toBe('2026-02-28');
    expect(periodStart('3M', '2026-12-28')).toBe('2026-09-28');
    expect(periodStart('6M', '2026-12-28')).toBe('2026-06-28');
    expect(periodStart('1A', '2026-12-28')).toBe('2025-12-28');
    expect(periodStart('YTD', '2026-12-28')).toBe('2026-01-01');
    expect(periodStart('ALL', '2026-12-28')).toBeNull();
  });

  it('slicePeriod rebaseia o índice e mantém patrimônio real', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 }],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-02-01', price: 11 },
          { date: '2026-03-01', price: 12.1 },
        ],
      }),
      '2026-01-01',
      '2026-03-01'
    );
    const sliced = slicePeriod(asset.daily, '1M');
    expect(sliced[0].date).toBe('2026-02-01');
    expect(sliced[0].index).toBe(100);
    expect(sliced[sliced.length - 1].index).toBe(110);
    expect(sliced[sliced.length - 1].value).toBe(1210);
  });

  it('sparkline amostra pontos e devolve % do período', () => {
    const prices = Array.from({ length: 90 }, (_, i) => ({
      date: `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      price: 10 + i * 0.1,
    }));
    const asset = buildAssetPerformance(
      stock({
        operations: [{ type: 'buy', date: prices[0].date, quantity: 100, amount: 1000 }],
        prices,
      }),
      prices[0].date,
      prices[prices.length - 1].date
    );
    const spark = assetSparkline(asset, 'ALL', 10);
    expect(spark.points.length).toBeLessThanOrEqual(11);
    expect(spark.points[0].index).toBe(100);
    expect(spark.returnPct).toBeGreaterThan(0);
  });
});
