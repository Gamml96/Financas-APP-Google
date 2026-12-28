import { describe, expect, it } from 'vitest';
import {
  buildPerformanceInputs,
  chunkFunds,
  downsample,
  fundMonthsCost,
  performanceRange,
  sliceBenchmark,
  summarizePerformance,
  type HistoryPayload,
  type PerformanceData,
} from '../src/services/performanceData';
import { buildAssetPerformance } from '../api/_lib/performance';
import type { Investment, InvestmentOperation } from '../src/services/investments';

function op(partial: Partial<InvestmentOperation>): InvestmentOperation {
  return {
    id: Math.random().toString(36).slice(2),
    userId: 'u1',
    investmentId: 'a1',
    type: 'buy',
    date: new Date(2026, 0, 5, 12),
    quantity: 10,
    unitPrice: 100,
    amount: 1000,
    ...partial,
  };
}

describe('chunkFunds e teto fundo-meses', () => {
  it('3 fundos em 10 anos cabem numa chamada; 4 dividem', () => {
    expect(fundMonthsCost(3, '2016-12-01', '2026-12-28')).toBe(366);
    expect(chunkFunds(['a', 'b', 'c'], '2016-12-01', '2026-12-28')).toHaveLength(1);
    expect(chunkFunds(['a', 'b', 'c', 'd'], '2016-12-01', '2026-12-28')).toHaveLength(2);
  });

  it('range curto aceita muitos fundos numa chamada', () => {
    const many = Array.from({ length: 20 }, (_, i) => `f${i}`);
    expect(chunkFunds(many, '2026-07-01', '2026-12-28')).toHaveLength(1);
  });
});

describe('performanceRange', () => {
  it('começa na operação mais antiga e ignora futuras', () => {
    const range = performanceRange(
      [
        op({ date: new Date(2025, 5, 10, 12) }),
        op({ date: new Date(2024, 0, 15, 12) }),
        op({ date: new Date(2027, 0, 1, 12) }),
      ],
      '2026-12-28'
    );
    expect(range).toEqual({ from: '2024-01-15', to: '2026-12-28' });
  });

  it('sem operação válida devolve null e prende a ~10 anos', () => {
    expect(performanceRange([], '2026-12-28')).toBeNull();
    const range = performanceRange([op({ date: new Date(2000, 0, 1, 12) })], '2026-12-28');
    expect(range && range.from > '2016-01-01').toBe(true);
  });
});

describe('buildPerformanceInputs', () => {
  const history: HistoryPayload = {
    series: {
      PETR4: {
        points: [
          ['2026-01-05', 100],
          ['2026-01-06', 110],
        ],
        returnPoints: [
          ['2026-01-05', 90],
          ['2026-01-06', 99],
        ],
        adjusted: true,
      },
      IBOV: { points: [['2026-01-05', 100000]], returnPoints: [], adjusted: false },
    },
    funds: {},
    errors: [],
  };

  it('ticker usa close em prices e adjclose em returnPrices', () => {
    const asset: Investment = {
      id: 'a1',
      userId: 'u1',
      name: 'Petrobras',
      ticker: 'PETR4',
      type: 'stock',
    };
    const built = buildPerformanceInputs(
      [asset],
      new Map([['a1', [op({})]]]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.inputs[0].prices).toEqual([
      { date: '2026-01-05', price: 100 },
      { date: '2026-01-06', price: 110 },
    ]);
    expect(built.inputs[0].returnPrices?.[0].price).toBe(90);
    expect(built.hasUnadjusted).toBe(false);
  });

  it('ticker sem histórico e FI sem config ganham motivo de exclusão', () => {
    const assets: Investment[] = [
      { id: 'a1', userId: 'u1', name: 'Sem ticker', type: 'stock' },
      { id: 'a2', userId: 'u1', name: 'CDB', type: 'fixed_income' },
    ];
    const built = buildPerformanceInputs(
      assets,
      new Map([
        ['a1', [op({ investmentId: 'a1' })]],
        ['a2', [op({ investmentId: 'a2' })]],
      ]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.excludedReasons.a1).toContain('ticker');
    expect(built.excludedReasons.a2).toContain('rentabilidade');
  });

  it('fundo só em R$ sem CNPJ não é excluído (amountOnly no motor)', () => {
    const asset: Investment = { id: 'a1', userId: 'u1', name: 'Fundo', type: 'fund' };
    const built = buildPerformanceInputs(
      [asset],
      new Map([['a1', [op({ quantity: 0, unitPrice: 0, amount: 5000 })]]]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.excludedReasons.a1).toBeUndefined();
    const series = buildAssetPerformance(built.inputs[0], '2026-01-05', '2026-01-06');
    expect(series.amountOnly).toBe(true);
    expect(series.daily[1].value).toBe(5000);
  });
});

describe('summarizePerformance', () => {
  it('resumo do período: retorno, CDI, diferença, fluxos e ganho', () => {
    const asset = buildAssetPerformance(
      {
        id: 'a1',
        type: 'stock',
        operations: [
          { type: 'buy', date: '2026-01-05', quantity: 10, amount: 1000, unitPrice: 100 },
        ],
        prices: [
          { date: '2026-01-05', price: 100 },
          { date: '2026-01-06', price: 110 },
        ],
      },
      '2026-01-05',
      '2026-01-06'
    );
    const data: PerformanceData = {
      from: '2026-01-05',
      to: '2026-01-06',
      assets: [asset],
      excludedReasons: {},
      hasUnadjusted: false,
      cdi: [
        { date: '2026-01-05', index: 100 },
        { date: '2026-01-06', index: 100.05 },
      ],
      ibov: [
        { date: '2026-01-05', index: 100 },
        { date: '2026-01-06', index: 102 },
      ],
      fetchedAt: '2026-01-06T12:00:00Z',
    };
    const summary = summarizePerformance(data, 'ALL', 'all');
    expect(summary.returnPct).toBeCloseTo(10, 4);
    expect(summary.cdiPct).toBeCloseTo(0.05, 4);
    expect(summary.diffVsCdiPp).toBeCloseTo(9.95, 4);
    expect(summary.netFlows).toBe(1000);
    expect(summary.gainInPeriod).toBe(100);
    // Filtro de classe sem ativos: série vazia, sem quebrar
    expect(summarizePerformance(data, 'ALL', 'fii').sliced).toHaveLength(0);
  });

  it('sliceBenchmark rebaseia para 100 no início do período', () => {
    const points = [
      { date: '2026-01-01', index: 100 },
      { date: '2026-06-01', index: 110 },
      { date: '2026-12-01', index: 121 },
    ];
    const sliced = sliceBenchmark(points, '6M');
    expect(sliced[0].index).toBe(100);
    expect(sliced[sliced.length - 1].index).toBeCloseTo(110, 4);
  });

  it('downsample mantém primeiro e último', () => {
    const points = Array.from({ length: 1000 }, (_, i) => i);
    const sampled = downsample(points, 100);
    expect(sampled.length).toBeLessThanOrEqual(101);
    expect(sampled[0]).toBe(0);
    expect(sampled[sampled.length - 1]).toBe(999);
  });
});
