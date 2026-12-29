import { describe, expect, it } from 'vitest';
import {
  buildPerformanceInputs,
  chunkFunds,
  chunkTickers,
  MAX_TICKERS_PER_REQUEST,
  downsample,
  fixedIncomeDailyValues,
  fundMonthsCost,
  performanceRange,
  performanceSignature,
  sliceBenchmark,
  summarizePerformance,
  type HistoryPayload,
  type PerformanceData,
} from '../src/services/performanceData';
import type { IndicesData } from '../src/services/fixedIncome';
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

describe('chunkTickers e teto do /api/history', () => {
  it('carteira com mais de 30 papéis busca em lotes, nenhum cortado', () => {
    const tickers = Array.from({ length: 45 }, (_, i) => `T${i}`);
    const chunks = chunkTickers(tickers);
    expect(chunks.flat()).toEqual(tickers);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_TICKERS_PER_REQUEST);
      expect(chunk.length).toBeLessThan(30);
    }
    expect(chunkTickers([])).toEqual([[]]);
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
    tesouro: {},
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

  it('ganho do período não distorce com reâncora initial dentro do recorte', () => {
    // Compra 10 x R$ 100 = R$ 1.000; sobe a R$ 150 (+R$ 500); reâncora
    // initial em R$ 1.500 (zera o ganho acumulado na conta de aportado);
    // sobe a R$ 160 (+R$ 100). Ganho gerado no recorte: R$ 600, TWR +60%.
    const operations = [
      { type: 'buy' as const, date: '2026-01-05', quantity: 10, amount: 1000, unitPrice: 100 },
      {
        type: 'adjust' as const,
        adjustMode: 'initial' as const,
        date: '2026-01-07',
        quantity: 10,
        amount: 1500,
        unitPrice: 150,
      },
    ];
    const prices = [
      { date: '2026-01-05', price: 100 },
      { date: '2026-01-06', price: 150 },
      { date: '2026-01-07', price: 150 },
      { date: '2026-01-08', price: 160 },
    ];
    const makeData = (from: string): PerformanceData => ({
      from,
      to: '2026-01-08',
      assets: [
        buildAssetPerformance({ id: 'a1', type: 'stock', operations, prices }, from, '2026-01-08'),
      ],
      excludedReasons: {},
      hasUnadjusted: false,
      cdi: [],
      ibov: [],
      fetchedAt: '2026-01-08T12:00:00Z',
    });

    const full = summarizePerformance(makeData('2026-01-05'), 'ALL', 'all');
    expect(full.returnPct).toBeCloseTo(60, 3);
    expect(full.gainInPeriod).toBeCloseTo(600, 2);
    expect(full.netFlows).toBe(1000);

    // Recorte começando já com +R$ 500 de ganho: só os +R$ 100 posteriores
    // à reâncora contam (antes da correção o resumo dava -400).
    const sliced = summarizePerformance(makeData('2026-01-06'), 'ALL', 'all');
    expect(sliced.returnPct).toBeCloseTo(6.6667, 3);
    expect(sliced.gainInPeriod).toBeCloseTo(100, 2);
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

describe('fixedIncomeDailyValues sem operação futura', () => {
  const asset: Investment = {
    id: 'fi1',
    userId: 'u1',
    name: 'CDB 100% CDI',
    type: 'fixed_income',
    fixedIncome: { rateType: 'post', indexer: 'cdi', postMode: 'percent', indexPercent: 100 },
  };
  // CDI de 1% ao dia nos dias úteis da janela, para conta conferível.
  const indices: IndicesData = {
    cdi: [
      ['2026-01-06', 1],
      ['2026-01-07', 1],
      ['2026-01-08', 1],
      ['2026-01-09', 1],
    ],
    selic: [],
    ipca: [],
  };
  const at = (day: number) => new Date(2026, 0, day, 12);

  it('compra posterior ao início da janela não vale antes da data', () => {
    const values = fixedIncomeDailyValues(
      asset,
      [op({ investmentId: 'fi1', date: at(7), quantity: 0, unitPrice: 0, amount: 1000 })],
      indices,
      '2026-01-05',
      '2026-01-09'
    );
    const byDay = new Map(values.map((v) => [v.date, v.value]));
    expect(byDay.get('2026-01-05')).toBe(0);
    expect(byDay.get('2026-01-06')).toBe(0);
    expect(byDay.get('2026-01-07')).toBeCloseTo(1000, 6);
    expect(byDay.get('2026-01-09')).toBeCloseTo(1000 * 1.01 * 1.01, 6);
  });

  it('segundo aporte só entra na data dele e resgate só sai na data dele', () => {
    const values = fixedIncomeDailyValues(
      asset,
      [
        op({ investmentId: 'fi1', date: at(5), quantity: 0, unitPrice: 0, amount: 1000 }),
        op({ investmentId: 'fi1', date: at(7), quantity: 0, unitPrice: 0, amount: 500 }),
        op({ investmentId: 'fi1', type: 'sell', date: at(8), quantity: 0, unitPrice: 0, amount: 300 }),
      ],
      indices,
      '2026-01-05',
      '2026-01-09'
    );
    const byDay = new Map(values.map((v) => [v.date, v.value]));
    // 05: só o primeiro aporte; 06: rende 1%; 07: +500 sem render ainda;
    // 08: tudo rende 1% e o resgate sai; 09: rende 1% sobre o restante.
    expect(byDay.get('2026-01-05')).toBeCloseTo(1000, 6);
    expect(byDay.get('2026-01-06')).toBeCloseTo(1010, 6);
    expect(byDay.get('2026-01-07')).toBeCloseTo(1000 * 1.01 * 1.01 + 500, 6);
    const day8 = 1000 * 1.01 ** 3 + 500 * 1.01 - 300;
    expect(byDay.get('2026-01-08')).toBeCloseTo(day8, 6);
    expect(byDay.get('2026-01-09')).toBeCloseTo(day8 * 1.01, 6);
  });

  it('âncora futura não vale antes da data dela', () => {
    const values = fixedIncomeDailyValues(
      asset,
      [
        op({ investmentId: 'fi1', date: at(5), quantity: 0, unitPrice: 0, amount: 1000 }),
        op({
          investmentId: 'fi1',
          type: 'adjust',
          adjustMode: 'initial',
          date: at(8),
          quantity: 0,
          unitPrice: 0,
          amount: 2000,
        }),
      ],
      indices,
      '2026-01-05',
      '2026-01-09'
    );
    const byDay = new Map(values.map((v) => [v.date, v.value]));
    expect(byDay.get('2026-01-07')).toBeCloseTo(1000 * 1.01 * 1.01, 6);
    expect(byDay.get('2026-01-08')).toBeCloseTo(2000, 6);
    expect(byDay.get('2026-01-09')).toBeCloseTo(2020, 6);
  });
});

describe('performanceSignature cobre edição', () => {
  const asset: Investment = {
    id: 'a1',
    userId: 'u1',
    name: 'CDB',
    type: 'fixed_income',
    fundSubclass: 'sub-a',
    fixedIncome: { rateType: 'post', indexer: 'cdi', postMode: 'percent', indexPercent: 100 },
  };
  const base = performanceSignature([asset], [op({})], '2026-12-28');

  it('muda ao editar quantidade, preço, data, tipo e modo de ajuste', () => {
    expect(performanceSignature([asset], [op({ quantity: 11 })], '2026-12-28')).not.toBe(base);
    expect(performanceSignature([asset], [op({ unitPrice: 101 })], '2026-12-28')).not.toBe(base);
    expect(
      performanceSignature([asset], [op({ date: new Date(2026, 0, 6, 12) })], '2026-12-28')
    ).not.toBe(base);
    expect(performanceSignature([asset], [op({ type: 'sell' })], '2026-12-28')).not.toBe(base);
    const adjust = op({ type: 'adjust', adjustMode: 'reconcile' });
    const adjustInitial = op({ type: 'adjust', adjustMode: 'initial' });
    expect(performanceSignature([asset], [adjust], '2026-12-28')).not.toBe(
      performanceSignature([asset], [adjustInitial], '2026-12-28')
    );
  });

  it('muda ao editar subclasse e config de renda fixa; igual sem edição', () => {
    expect(
      performanceSignature([{ ...asset, fundSubclass: 'sub-b' }], [op({})], '2026-12-28')
    ).not.toBe(base);
    expect(
      performanceSignature(
        [{ ...asset, fixedIncome: { ...asset.fixedIncome!, indexPercent: 110 } }],
        [op({})],
        '2026-12-28'
      )
    ).not.toBe(base);
    expect(performanceSignature([asset], [op({})], '2026-12-28')).toBe(base);
  });
});

describe('benchmark alinhado ao primeiro dia com posição', () => {
  it('classe comprada há 1 mês em 6M compara CDI/Ibov só desde a compra', () => {
    // Ação comprada em 2026-11-28; janela de 6M começa em 2026-06-28.
    const asset = buildAssetPerformance(
      {
        id: 'a1',
        type: 'stock',
        operations: [
          { type: 'buy', date: '2026-11-28', quantity: 10, amount: 1000, unitPrice: 100 },
        ],
        prices: [
          { date: '2026-06-28', price: 50 },
          { date: '2026-11-28', price: 100 },
          { date: '2026-12-28', price: 110 },
        ],
      },
      '2026-06-28',
      '2026-12-28'
    );
    const daily = (from: string, to: string, start: number, end: number) => {
      const points: Array<{ date: string; index: number }> = [];
      const startMs = Date.UTC(2026, 5, 28);
      const totalDays = Math.round((Date.UTC(2026, 11, 28) - startMs) / 86400000);
      for (let i = 0; i <= totalDays; i++) {
        const dt = new Date(startMs + i * 86400000);
        const iso = dt.toISOString().slice(0, 10);
        if (iso < from || iso > to) continue;
        points.push({ date: iso, index: start + ((end - start) * i) / totalDays });
      }
      return points;
    };
    const data: PerformanceData = {
      from: '2026-06-28',
      to: '2026-12-28',
      assets: [asset],
      excludedReasons: {},
      hasUnadjusted: false,
      // CDI sobe 12% em 6M (100 -> 112 linear); desde a compra, ~2%.
      cdi: daily('2026-06-28', '2026-12-28', 100, 112),
      ibov: daily('2026-06-28', '2026-12-28', 100, 130),
      fetchedAt: '2026-12-28T12:00:00Z',
    };
    const summary = summarizePerformance(data, '6M', 'stock');
    expect(summary.returnPct).toBeCloseTo(10, 4);
    expect(summary.cdi[0].date).toBe('2026-11-28');
    expect(summary.cdiPct).not.toBeNull();
    expect(summary.cdiPct!).toBeLessThan(3);
    expect(summary.ibov[0].date).toBe('2026-11-28');
    expect(summary.ibovPct!).toBeLessThan(8);
  });
});

describe('fundo com subclasses', () => {
  const cnpj = '11222333000181';
  const history: HistoryPayload = {
    series: {},
    funds: {
      [cnpj]: [
        ['2026-01-05', 10, 'sub-a'],
        ['2026-01-06', 11, 'sub-a'],
        ['2026-01-05', 20, 'sub-b'],
        ['2026-01-06', 18, 'sub-b'],
      ],
    },
    tesouro: {},
    errors: [],
  };

  it('sem subclasse escolhida e duas na série: exclui com aviso, sem misturar', () => {
    const asset: Investment = { id: 'a1', userId: 'u1', name: 'Fundo', type: 'fund', fundCnpj: cnpj };
    const built = buildPerformanceInputs(
      [asset],
      new Map([['a1', [op({ quantity: 100, unitPrice: 10, amount: 1000 })]]]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.inputs[0].prices).toBeUndefined();
    expect(built.excludedReasons.a1).toContain('subclasse');
    const series = buildAssetPerformance(built.inputs[0], '2026-01-05', '2026-01-06');
    expect(series.excluded).toBe(true);
  });

  it('com subclasse escolhida usa só os pontos dela', () => {
    const asset: Investment = {
      id: 'a1',
      userId: 'u1',
      name: 'Fundo',
      type: 'fund',
      fundCnpj: cnpj,
      fundSubclass: 'sub-b',
    };
    const built = buildPerformanceInputs(
      [asset],
      new Map([['a1', [op({ quantity: 50, unitPrice: 20, amount: 1000 })]]]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.excludedReasons.a1).toBeUndefined();
    expect(built.inputs[0].prices).toEqual([
      { date: '2026-01-05', price: 20 },
      { date: '2026-01-06', price: 18 },
    ]);
  });

  it('fundo só em R$ com subclasses entra pelo investido, sem exclusão', () => {
    const asset: Investment = { id: 'a1', userId: 'u1', name: 'Fundo', type: 'fund', fundCnpj: cnpj };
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
