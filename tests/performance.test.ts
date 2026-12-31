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
    // Aportado anda com a correção pelo custo médio (110 x R$10), igual ao
    // applyAdjust: ganho é só a alta de preço, sem salto da correção.
    expect(asset.daily[2].netContributed).toBe(1100);
    expect(asset.daily[2].value - asset.daily[2].netContributed).toBe(110);
  });

  it('ativo sem histórico e sem caixa utilizável fica fora da curva, sinalizado', () => {
    const asset = buildAssetPerformance(
      stock({
        id: 'manual',
        operations: [{ type: 'income', date: '2026-01-01', quantity: 0, amount: 50 }],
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

describe('correções da revisão (mustFix)', () => {
  it('compra no sábado sem preço vale pelo custo e não zera o agregado', () => {
    // 2026-01-03 é sábado. Ativo parado já existia; o novo compra no
    // sábado (sem pregão/preço) e só tem preço na segunda, +10%.
    const parado = buildAssetPerformance(
      stock({
        id: 'parado',
        operations: [{ type: 'buy', date: '2026-01-02', quantity: 100, amount: 1000 }],
        prices: [
          { date: '2026-01-02', price: 10 },
          { date: '2026-01-05', price: 10 },
        ],
      }),
      '2026-01-02',
      '2026-01-05'
    );
    const novo = buildAssetPerformance(
      stock({
        id: 'novo',
        operations: [{ type: 'buy', date: '2026-01-03', quantity: 100, amount: 1000 }],
        prices: [{ date: '2026-01-05', price: 11 }],
      }),
      '2026-01-02',
      '2026-01-05'
    );
    // Sábado/domingo: posição nova vale o custo (1.000), nunca R$ 0.
    expect(novo.daily.map((d) => d.value)).toEqual([0, 1000, 1000, 1100]);
    const portfolio = aggregatePerformance([parado, novo]);
    expect(portfolio.daily.map((d) => d.value)).toEqual([1000, 2000, 2000, 2100]);
    // Segunda: novo +10% com peso 50% -> carteira +5%, índice não zera.
    expect(portfolio.daily.map((d) => d.index)).toEqual([100, 100, 100, 105]);
  });

  it('série só com pontos inválidos cai no estimado pelo caixa', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 10, amount: 100 }],
        prices: [
          { date: '2026-01-01', price: 0 },
          { date: '2026-01-02', price: Number.NaN },
          { date: 'lixo', price: 10 },
        ],
      }),
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.excluded).toBe(false);
    expect(asset.estimated).toBe(true);
    expect(asset.daily[2].value).toBe(100);
  });

  it('dividendo: patrimônio pelo close, retorno pelo adjclose', () => {
    // Fecha a R$20, fica ex-dividendo de R$1: close cai p/ R$19, adjclose
    // fica parado (retorno total ~0). Patrimônio tem que mostrar 1.900
    // (close), não 2.000 (adjclose); índice não cai.
    const asset = buildAssetPerformance(
      stock({
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 100, amount: 2000 }],
        prices: [
          { date: '2026-01-01', price: 20 },
          { date: '2026-01-02', price: 19 },
          { date: '2026-01-03', price: 20.9 },
        ],
        returnPrices: [
          { date: '2026-01-01', price: 19 },
          { date: '2026-01-02', price: 19 },
          { date: '2026-01-03', price: 20.9 },
        ],
      }),
      '2026-01-01',
      '2026-01-03'
    );
    expect(asset.daily.map((d) => d.value)).toEqual([2000, 1900, 2090]);
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100, 110]);
    // Ganho em R$ é variação de preço (provento não registrado): -100 no ex.
    expect(asset.daily[1].value - asset.daily[1].netContributed).toBe(-100);
  });

  it('reconcile para baixo ajusta aportado pelo custo médio, ganho sem salto', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          {
            type: 'adjust',
            date: '2026-01-02',
            quantity: 90,
            amount: 900,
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
    expect(asset.daily[1].value).toBe(900);
    expect(asset.daily[1].netContributed).toBe(900);
    expect(asset.daily[1].value - asset.daily[1].netContributed).toBe(0);
  });

  it('renda fixa: salto de reconcile (só valor) não vira retorno nem ganho', () => {
    // Índice parado em +0,5%/dia; conferência corrige o saldo de
    // 10.050 para 11.055 no dia 3. Índice segue +0,5%/dia, sem salto, e o
    // ganho continua sendo só o rendimento (50 -> 105,55... sem o salto).
    const asset = buildAssetPerformance(
      {
        id: 'rf2',
        type: 'fixed_income',
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 },
          {
            type: 'adjust',
            date: '2026-01-03',
            quantity: 0,
            amount: 11055,
            adjustMode: 'reconcile',
          },
        ],
        values: [
          { date: '2026-01-01', value: 10000 },
          { date: '2026-01-02', value: 10050 },
          { date: '2026-01-03', value: 11055 },
          { date: '2026-01-04', value: 11110.275 },
        ],
      },
      '2026-01-01',
      '2026-01-04'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100.5, 100.5, 101.0025]);
    expect(asset.daily[2].netContributed).toBe(11005);
    expect(asset.daily[2].value - asset.daily[2].netContributed).toBe(50);
  });

  it('fundo com aporte só em R$ (quantity 0) vale pelo investido, nunca R$ 0', () => {
    // Modelo atual (computePosition): fundo sem cotas nas operações é
    // amount-only — investido é a soma dos amounts e o valor é o investido
    // (manual ?? invested), sem conversão por cota. Mesmo com série de
    // cotas disponível, o motor espelha isso: patrimônio = aportado,
    // retorno 0, sinalizado amountOnly — nunca R$ 0 silencioso.
    const fundo = buildAssetPerformance(
      {
        id: 'fundo-rs',
        type: 'fund',
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 },
          { type: 'sell', date: '2026-01-03', quantity: 0, amount: 2000 },
        ],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 11 },
          { date: '2026-01-03', price: 11 },
        ],
      },
      '2026-01-01',
      '2026-01-03'
    );
    expect(fundo.excluded).toBe(false);
    expect(fundo.amountOnly).toBe(true);
    expect(fundo.daily.map((d) => d.value)).toEqual([10000, 10000, 8000]);
    expect(fundo.daily.map((d) => d.netContributed)).toEqual([10000, 10000, 8000]);
    expect(fundo.daily.map((d) => d.index)).toEqual([100, 100, 100]);

    // Sem série de cotas também entra pelo investido, não some da curva.
    const semCota = buildAssetPerformance(
      {
        id: 'fundo-sem-cota',
        type: 'fund',
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 0, amount: 5000 }],
        prices: null,
      },
      '2026-01-01',
      '2026-01-03'
    );
    expect(semCota.excluded).toBe(false);
    expect(semCota.daily.map((d) => d.value)).toEqual([5000, 5000, 5000]);

    // Agregado: fundo parado em R$ 10.000 + ação 1.000 -> 1.200 (+20%).
    // Peso do fundo entra no patrimônio e dilui o retorno: +200/11.000.
    const acao = buildAssetPerformance(
      stock({
        id: 'acao2',
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 }],
        prices: [
          { date: '2026-01-01', price: 10 },
          { date: '2026-01-02', price: 12 },
          { date: '2026-01-03', price: 12 },
        ],
      }),
      '2026-01-01',
      '2026-01-03'
    );
    const fundoParado = buildAssetPerformance(
      {
        id: 'fundo-parado',
        type: 'fund',
        operations: [{ type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 }],
        prices: null,
      },
      '2026-01-01',
      '2026-01-03'
    );
    const portfolio = aggregatePerformance([acao, fundoParado]);
    expect(portfolio.daily.map((d) => d.value)).toEqual([11000, 11200, 11200]);
    expect(portfolio.daily.map((d) => d.netContributed)).toEqual([11000, 11000, 11000]);
    expect(portfolio.returnPct).toBeCloseTo(1.8182, 3);
    expect(portfolio.gain).toBe(200);
    expect(portfolio.excludedAssetIds).toEqual([]);
  });

  it('renda fixa: reconcile com quantidade de âncora não vira retorno nem dobra o aportado', () => {
    // Aporte só em R$ (quantity 0, como a renda fixa nasce) e conferência
    // informando quantidade de âncora + valor corrigido. Antes: delta=0
    // (prevQuantity=0) fazia o salto virar retorno e applyOp somava
    // qtyDiff x unit ao aportado, dobrando a conta.
    const asset = buildAssetPerformance(
      {
        id: 'rf3',
        type: 'fixed_income',
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 },
          {
            type: 'adjust',
            date: '2026-01-03',
            quantity: 10000,
            amount: 11055,
            adjustMode: 'reconcile',
          },
        ],
        values: [
          { date: '2026-01-01', value: 10000 },
          { date: '2026-01-02', value: 10050 },
          { date: '2026-01-03', value: 11055 },
          { date: '2026-01-04', value: 11110.275 },
        ],
      },
      '2026-01-01',
      '2026-01-04'
    );
    expect(asset.daily.map((d) => d.index)).toEqual([100, 100.5, 100.5, 101.0025]);
    expect(asset.daily[2].adjusted).toBe(true);
    // Aportado acompanha só o salto neutralizado (10.000 + 1.005), igual ao
    // reconcile só de valor — não dobra para ~21.055.
    expect(asset.daily[2].netContributed).toBe(11005);
    expect(asset.daily[2].value - asset.daily[2].netContributed).toBe(50);
    expect(asset.daily[3].netContributed).toBe(11005);

    // Âncora antes da janela: aportado já nasce com o salto neutralizado.
    const depois = buildAssetPerformance(
      {
        id: 'rf3',
        type: 'fixed_income',
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 0, amount: 10000 },
          {
            type: 'adjust',
            date: '2026-01-03',
            quantity: 10000,
            amount: 11055,
            adjustMode: 'reconcile',
          },
        ],
        values: [
          { date: '2026-01-01', value: 10000 },
          { date: '2026-01-02', value: 10050 },
          { date: '2026-01-03', value: 11055 },
          { date: '2026-01-04', value: 11110.275 },
          { date: '2026-01-05', value: 11165.83 },
        ],
      },
      '2026-01-04',
      '2026-01-05'
    );
    expect(depois.daily.map((d) => d.netContributed)).toEqual([11005, 11005]);
    expect(depois.daily[0].value - depois.daily[0].netContributed).toBeCloseTo(105.28, 2);
    expect(depois.daily.map((d) => d.index)).toEqual([100, 100.5]);
  });
});


describe('estimado pelo fluxo de caixa (sem cotação)', () => {
  it('posição fechada com ganho: retorno exato pelo caixa', () => {
    // Compra 100 a R$10, vende 100 a R$12: +20%, sem série de preço.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'sell', date: '2026-01-10', quantity: 100, amount: 1200 },
        ],
        prices: null,
      }),
      '2026-01-01',
      '2026-01-12'
    );
    expect(asset.excluded).toBe(false);
    expect(asset.estimated).toBe(true);
    expect(asset.daily[asset.daily.length - 1].index).toBe(120);
    expect(asset.daily[asset.daily.length - 1].value).toBe(0);
    expect(asset.daily[asset.daily.length - 1].netContributed).toBe(-200);
  });

  it('posição fechada com perda e provento no meio', () => {
    // Compra 1000, provento 50 (+5%), vende 900: 1,05 x 0,90 = -5,5%.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'income', date: '2026-01-05', quantity: 0, amount: 50 },
          { type: 'sell', date: '2026-01-10', quantity: 100, amount: 900 },
        ],
        prices: [],
      }),
      '2026-01-01',
      '2026-01-12'
    );
    expect(asset.daily[asset.daily.length - 1].index).toBeCloseTo(94.5, 4);
    expect(asset.daily[asset.daily.length - 1].netContributed).toBe(-(-50));
  });

  it('reabertura encadeia as rodadas sem inventar retorno no aporte', () => {
    // Rodada 1: 1000 -> 1200 (+20%). Rodada 2: compra 600, vende 660 (+10%).
    // Índice final = 100 x 1,20 x 1,10 = 132.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'sell', date: '2026-01-10', quantity: 100, amount: 1200 },
          { type: 'buy', date: '2026-02-01', quantity: 50, amount: 600 },
          { type: 'sell', date: '2026-02-10', quantity: 50, amount: 660 },
        ],
        prices: null,
      }),
      '2026-01-01',
      '2026-02-12'
    );
    expect(asset.daily[asset.daily.length - 1].index).toBeCloseTo(132, 4);
  });

  it('bonificação não inventa ganho no modo estimado', () => {
    // Compra 100 a R$10, bonificação +10, vende 110 a R$10 = 1100: +10% total.
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'corporate', corporateKind: 'bonus', date: '2026-01-05', quantity: 10, amount: 0 },
          { type: 'sell', date: '2026-01-10', quantity: 110, amount: 1100 },
        ],
        prices: null,
      }),
      '2026-01-01',
      '2026-01-12'
    );
    const bonusDay = asset.daily.find((d) => d.date === '2026-01-05');
    expect(bonusDay?.dailyReturn).toBe(0);
    expect(asset.daily[asset.daily.length - 1].index).toBeCloseTo(110, 4);
  });

  it('bonificação com custo de ata não vira fluxo nem ganho inventado', () => {
    const asset = buildAssetPerformance(
      stock({
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'corporate', corporateKind: 'bonus', date: '2026-01-05', quantity: 10, unitPrice: 6.52, amount: 65.2 },
          { type: 'sell', date: '2026-01-10', quantity: 110, amount: 1100 },
        ],
        prices: null,
      }),
      '2026-01-01',
      '2026-01-12'
    );
    const bonusDay = asset.daily.find((d) => d.date === '2026-01-05');
    expect(bonusDay?.flow).toBe(0);
    expect(bonusDay?.dailyReturn).toBe(0);
    expect(bonusDay?.netContributed).toBe(1000);
  });

  it('agregação inclui estimado e lista estimatedAssetIds', () => {
    const estimated = buildAssetPerformance(
      stock({
        id: 'fechada',
        operations: [
          { type: 'buy', date: '2026-01-01', quantity: 100, amount: 1000 },
          { type: 'sell', date: '2026-01-03', quantity: 100, amount: 1200 },
        ],
        prices: null,
      }),
      '2026-01-01',
      '2026-01-03'
    );
    const portfolio = aggregatePerformance([estimated]);
    expect(portfolio.excludedAssetIds).toEqual([]);
    expect(portfolio.estimatedAssetIds).toEqual(['fechada']);
    expect(portfolio.returnPct).toBeCloseTo(20, 4);
    expect(portfolio.gain).toBe(200);
  });
});
