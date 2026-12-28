import { describe, expect, it, vi } from 'vitest';

// Série de PU controlada para testar a derivação de quantidade na API
// sem rede: PU de 4000 em 2026-01-02 (sexta) e 4100 em 2026-01-05 (segunda).
vi.mock('../api/_lib/tesouro', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/_lib/tesouro')>();
  return {
    ...original,
    loadTesouroSeries: async () => ({
      'ipca|2032-08-15': [
        ['2026-01-02', 4000],
        ['2026-01-05', 4100],
      ] as Array<[string, number]>,
    }),
  };
});
import {
  parseDadosB3Catalog,
  parseDadosB3Series,
  parseTesouroCsv,
  tesouroCatalog,
  tesouroSeriesPoints,
} from '../api/_lib/tesouro';
import { validateContractedRateInput, validateTesouroInput } from '../api/_lib/apiV11';
import { assetDisplayName, automaticAssetName } from '../src/services/assetDisplayName';
import {
  computeAssetMetrics,
  computePosition,
  type Investment,
  type InvestmentOperation,
} from '../src/services/investments';
import { buildPerformanceInputs, type HistoryPayload } from '../src/services/performanceData';
import {
  computeTesouroCurve,
  deriveTesouroQuantity,
  pickTesouroPuOnOrBefore,
  tesouroBondName,
  tesouroRateLabel,
} from '../src/services/tesouro';
import { computeTesouroCurve as computeTesouroCurveServer } from '../api/_lib/investments';
import { parseOperationDraft } from '../api/v1';

const HEADER =
  'Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha';

const CSV = [
  HEADER,
  'Tesouro Selic;01/03/2029;22/12/2026;0,06;0,07;20569,72;20544,17;20544,17',
  'Tesouro Selic;01/03/2029;23/12/2026;0,06;0,07;20580,00;20555,00;20555,00',
  'Tesouro Prefixado;01/01/2031;23/12/2026;13,69;13,81;599,78;596,65;596,65',
  'Tesouro IPCA+;15/05/2029;23/12/2026;6,92;7,04;4104,60;4086,43;4086,43',
  // Fora da fase 1: nunca entram
  'Tesouro Prefixado com Juros Semestrais;01/01/2031;23/12/2026;13,50;13,62;700,00;698,00;698,00',
  'Tesouro IPCA+ com Juros Semestrais;15/08/2030;23/12/2026;7,08;7,20;4759,08;4733,40;4733,40',
  'Tesouro Renda+ Aposentadoria Extra;15/12/2049;23/12/2026;7,00;7,12;1000,00;990,00;990,00',
  'Tesouro Educa+;15/12/2030;23/12/2026;7,00;7,12;1000,00;990,00;990,00',
  'Tesouro IGPM+ com Juros Semestrais;01/01/2031;23/12/2026;8,35;8,45;2622,38;2598,00;2597,08',
  // Vencido: latest existe, fora do catálogo
  'Tesouro Selic;01/03/2026;27/02/2026;0,05;0,06;19000,00;18990,00;18990,00',
  // Ponto antigo fora da janela de memória: latest preservado, série cortada
  'Tesouro Prefixado;01/01/2020;02/01/2015;12,00;12,10;500,00;498,00;498,00',
].join('\n');

describe('parse do CSV oficial do Tesouro Transparente', () => {
  const bonds = parseTesouroCsv(CSV, '2016-01-01');

  it('mantém só Selic, Prefixado e IPCA+ sem juros semestrais', () => {
    expect(Array.from(bonds.keys()).sort()).toEqual([
      'ipca|2029-05-15',
      'prefixado|2020-01-01',
      'prefixado|2031-01-01',
      'selic|2026-03-01',
      'selic|2029-03-01',
    ]);
  });

  it('PU de venda, taxas e latest do ponto mais recente', () => {
    const selic = bonds.get('selic|2029-03-01');
    expect(selic?.name).toBe('Tesouro Selic 2029');
    expect(selic?.latest).toMatchObject({
      date: '2026-12-23',
      rateBuy: 0.06,
      rateSell: 0.07,
      puBuy: 20580,
      puSell: 20555,
    });
    expect(selic?.points).toEqual([
      ['2026-12-22', 20544.17],
      ['2026-12-23', 20555],
    ]);
  });

  it('catálogo só com título não vencido e PU recente', () => {
    const catalog = tesouroCatalog(bonds, '2026-12-28');
    expect(catalog.map((q) => q.name)).toEqual([
      'Tesouro Selic 2029',
      'Tesouro Prefixado 2031',
      'Tesouro IPCA+ 2029',
    ]);
  });

  it('série no range inclui último ponto antes de from (forward-fill)', () => {
    const points = tesouroSeriesPoints(bonds.get('selic|2029-03-01'), '2026-12-23', '2026-12-28');
    expect(points).toEqual([
      ['2026-12-22', 20544.17],
      ['2026-12-23', 20555],
    ]);
    expect(tesouroSeriesPoints(undefined, '2026-01-01', '2026-12-28')).toEqual([]);
  });

  it('cabeçalho inesperado não inventa título', () => {
    expect(parseTesouroCsv('a;b;c\n1;2;3', '2016-01-01').size).toBe(0);
  });
});

function tesouroAsset(partial: Partial<Investment> = {}): Investment {
  return {
    id: 't1',
    userId: 'u1',
    name: 'Tesouro Selic 2029',
    type: 'fixed_income',
    tesouro: { family: 'selic', maturity: '2029-03-01' },
    ...partial,
  };
}

function op(partial: Partial<InvestmentOperation>): InvestmentOperation {
  return {
    id: Math.random().toString(36).slice(2),
    userId: 'u1',
    investmentId: 't1',
    type: 'buy',
    date: new Date(2026, 0, 5, 12),
    quantity: 0,
    unitPrice: 0,
    amount: 0,
    ...partial,
  };
}

describe('posição e valuation do Tesouro', () => {
  const ops = [
    op({ quantity: 0.35, unitPrice: 20000, amount: 7000 }),
    op({ type: 'sell', date: new Date(2026, 5, 5, 12), quantity: 0.1, unitPrice: 21000, amount: 2100 }),
  ];

  it('quantidade fracionária, preço médio e realizado', () => {
    const position = computePosition(tesouroAsset(), ops);
    expect(position.tesouroMode).toBe(true);
    expect(position.quantity).toBeCloseTo(0.25, 8);
    expect(position.averagePrice).toBe(20000);
    expect(position.invested).toBeCloseTo(5000, 2);
    expect(position.realizedGain).toBe(100);
  });

  it('valor de mercado = títulos x PU de venda', () => {
    const metrics = computeAssetMetrics(tesouroAsset(), ops, null, {
      tesouroQuote: { puSell: 20555, date: '2026-12-23' },
    });
    expect(metrics.currentValue).toBeCloseTo(0.25 * 20555, 2);
    expect(metrics.valueSource).toBe('tesouro_market');
    expect(metrics.hasMarketPrice).toBe(true);
    expect(metrics.referenceDate).toBe('2026-12-23');
    expect(metrics.pnl).toBeCloseTo(0.25 * 20555 - 5000, 2);
  });

  it('sem PU: fallback investido sinalizado, nunca zero silencioso', () => {
    const metrics = computeAssetMetrics(tesouroAsset(), ops, null, { tesouroQuote: null });
    expect(metrics.currentValue).toBeCloseTo(5000, 2);
    expect(metrics.valueSource).toBe('invested');
    expect(metrics.hasMarketPrice).toBe(false);
  });

  it('manual sobrescreve o PU, como nas outras rendas fixas', () => {
    const metrics = computeAssetMetrics(tesouroAsset({ manualValue: 6000 }), ops, null, {
      tesouroQuote: { puSell: 20555, date: '2026-12-23' },
    });
    expect(metrics.currentValue).toBe(6000);
    expect(metrics.valueSource).toBe('manual');
    expect(metrics.estimatedValue).toBeCloseTo(0.25 * 20555, 2);
  });

  it('zerar e reabrir: índice de posição recomeça pelo novo custo', () => {
    const reopened = [
      ...ops,
      op({ type: 'sell', date: new Date(2026, 6, 1, 12), quantity: 0.25, unitPrice: 22000, amount: 5500 }),
      op({ date: new Date(2026, 7, 1, 12), quantity: 0.5, unitPrice: 23000, amount: 11500 }),
    ];
    const position = computePosition(tesouroAsset(), reopened);
    expect(position.quantity).toBeCloseTo(0.5, 8);
    expect(position.averagePrice).toBe(23000);
    expect(position.invested).toBe(11500);
  });
});

describe('nome automático e taxa do Tesouro', () => {
  it('nome automático família + ano, apelido continua valendo', () => {
    expect(automaticAssetName(tesouroAsset())).toBe('Tesouro Selic 2029');
    expect(tesouroBondName({ family: 'ipca', maturity: '2029-05-15' })).toBe('Tesouro IPCA+ 2029');
    const display = assetDisplayName(tesouroAsset({ nickname: 'Reserva' }));
    expect(display.title).toBe('Reserva');
    expect(display.subtitle).toBe('Tesouro Selic 2029');
    expect(assetDisplayName(tesouroAsset()).subtitle).toContain('01/03/2029');
  });

  it('rótulo da taxa por família', () => {
    expect(tesouroRateLabel({ family: 'selic', rateBuy: 0.06 })).toBe('Selic + 0,06% a.a.');
    expect(tesouroRateLabel({ family: 'prefixado', rateBuy: 13.69 })).toBe('13,69% a.a.');
    expect(tesouroRateLabel({ family: 'ipca', rateBuy: 6.92 })).toBe('IPCA + 6,92% a.a.');
  });
});

describe('rentabilidade histórica do Tesouro', () => {
  const history: HistoryPayload = {
    series: {},
    funds: {},
    tesouro: {
      'selic|2029-03-01': [
        ['2026-01-05', 20000],
        ['2026-01-06', 20100],
      ],
    },
    errors: [],
  };

  it('input do motor usa série de PU como preço', () => {
    const built = buildPerformanceInputs(
      [tesouroAsset()],
      new Map([['t1', [op({ quantity: 0.35, unitPrice: 20000, amount: 7000 })]]]),
      history,
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.excludedReasons).toEqual({});
    expect(built.inputs[0].prices).toEqual([
      { date: '2026-01-05', price: 20000 },
      { date: '2026-01-06', price: 20100 },
    ]);
  });

  it('sem PU histórico: exclui com motivo, sem zerar a curva', () => {
    const built = buildPerformanceInputs(
      [tesouroAsset()],
      new Map([['t1', [op({ quantity: 0.35, unitPrice: 20000, amount: 7000 })]]]),
      { ...history, tesouro: {} },
      null,
      '2026-01-05',
      '2026-01-06'
    );
    expect(built.excludedReasons.t1).toContain('sem PU histórico');
  });
});

describe('validação do campo tesouro na API v1', () => {
  it('ausente preserva, null limpa, objeto válido normaliza', () => {
    expect(validateTesouroInput({})).toEqual({
      ok: true,
      value: { provided: false, value: null },
    });
    expect(validateTesouroInput({ tesouro: null })).toEqual({
      ok: true,
      value: { provided: true, value: null },
    });
    expect(
      validateTesouroInput({ tesouro: { family: 'ipca', maturity: '2029-05-15' } })
    ).toEqual({
      ok: true,
      value: { provided: true, value: { family: 'ipca', maturity: '2029-05-15' } },
    });
  });

  it('família fora da fase 1 e vencimento inválido são erro', () => {
    expect(validateTesouroInput({ tesouro: { family: 'renda+', maturity: '2049-12-15' } }).ok).toBe(false);
    expect(validateTesouroInput({ tesouro: { family: 'selic', maturity: '2029-02-30' } }).ok).toBe(false);
    expect(validateTesouroInput({ tesouro: 'selic' }).ok).toBe(false);
  });
});


describe('fonte leve (dadosb3 republica o arquivo oficial)', () => {
  const payload = {
    dia_base: '2026-12-23',
    taxas: [
      { codigo: 'selic', titulo: 'Tesouro Selic', vencimento: '2029-03-01', data: '2026-12-23', taxa_compra_pct: 0.06, taxa_venda_pct: 0.07, pu_compra_rs: 20569.72, pu_venda_rs: 20544.17 },
      { codigo: 'prefixado', titulo: 'Tesouro Prefixado', vencimento: '2031-01-01', data: '2026-12-23', taxa_compra_pct: 13.69, taxa_venda_pct: 13.81, pu_compra_rs: 599.78, pu_venda_rs: 596.65 },
      { codigo: 'ipca-juros', titulo: 'Tesouro IPCA+ com Juros Semestrais', vencimento: '2030-08-15', data: '2026-12-23', taxa_compra_pct: 7.08, taxa_venda_pct: 7.2, pu_compra_rs: 4759.08, pu_venda_rs: 4733.4 },
      { codigo: 'renda-mais', titulo: 'Tesouro Renda+', vencimento: '2049-12-15', data: '2026-12-23', taxa_compra_pct: 7, taxa_venda_pct: 7.12, pu_compra_rs: 1000, pu_venda_rs: 990 },
    ],
  };

  it('catálogo só com as 3 famílias da fase 1 e PU de venda', () => {
    const bonds = parseDadosB3Catalog(payload);
    expect(Array.from(bonds.keys()).sort()).toEqual(['prefixado|2031-01-01', 'selic|2029-03-01']);
    expect(bonds.get('selic|2029-03-01')?.latest).toMatchObject({
      name: 'Tesouro Selic 2029', date: '2026-12-23', puSell: 20544.17, rateBuy: 0.06,
    });
  });

  it('série filtra título exato e ordena crescente', () => {
    const seriesPayload = { taxas: [
      { codigo: 'selic', vencimento: '2029-03-01', data: '2026-12-23', pu_venda_rs: 20544.17 },
      { codigo: 'selic', vencimento: '2029-03-01', data: '2026-12-22', pu_venda_rs: 20530 },
      { codigo: 'selic', vencimento: '2027-03-01', data: '2026-12-23', pu_venda_rs: 20570.9 },
    ]};
    expect(parseDadosB3Series(seriesPayload, { family: 'selic', maturity: '2029-03-01' }))
      .toEqual([['2026-12-22', 20530], ['2026-12-23', 20544.17]]);
  });

  it('payload inesperado não inventa título', () => {
    expect(parseDadosB3Catalog(null).size).toBe(0);
    expect(parseDadosB3Catalog({ taxas: 'x' }).size).toBe(0);
  });
});

describe('conversão de renda fixa genérica para Tesouro sem quantidade', () => {
  it('operação legada só com amount não zera o valor: fallback investido', () => {
    const asset = {
      id: 'a1', name: 'Tesouro Selic 2029', type: 'fixed_income',
      tesouro: { family: 'selic', maturity: '2029-03-01' },
    } as Investment;
    const ops = [{
      id: 'o1', type: 'buy', date: new Date('2026-01-10'), quantity: 0, unitPrice: 0, amount: 10000,
    }] as InvestmentOperation[];
    const metrics = computeAssetMetrics(asset, ops, 0, {
      tesouroQuote: { puSell: 20544.17, date: '2026-12-23' },
    });
    expect(metrics.position.quantity).toBe(0);
    expect(metrics.invested).toBe(10000);
    expect(metrics.currentValue).toBe(10000);
    expect(metrics.valueSource).toBe('invested');
    expect(metrics.estimatedValue).toBeNull();
  });
});

describe('PATCH de operação Tesouro só com amount', () => {
  const asset = {
    id: 'a1', name: 'Tesouro Selic 2029', type: 'fixed_income',
    tesouro: { family: 'selic', maturity: '2029-03-01' },
  } as never;
  const editing = {
    id: 'o1', type: 'buy', date: new Date('2026-01-10'),
    quantity: 0.5, unitPrice: 20000, amount: 10000, createdAt: new Date('2026-01-10'),
  } as never;

  it('amount explícito sem unitPrice recalcula o PU editando', async () => {
    const draft = await parseOperationDraft(asset, editing, { amount: 11000 });
    expect(draft.amount).toBe(11000);
    expect(draft.quantity).toBe(0.5);
    expect(draft.unitPrice).toBe(22000);
  });

  it('amount e unitPrice explícitos inconsistentes são rejeitados', async () => {
    await expect(
      parseOperationDraft(asset, editing, { amount: 11000, unitPrice: 20000 })
    ).rejects.toThrow(/consistentes/);
  });

  it('sem amount novo, edição mantém PU gravado', async () => {
    const draft = await parseOperationDraft(asset, editing, { quantity: 0.6 });
    expect(draft.unitPrice).toBe(20000);
    expect(draft.amount).toBe(12000);
  });
});

describe('derivação de quantidade pelo PU do dia da compra', () => {
  const points: Array<[string, number]> = [
    ['2026-01-02', 4000],
    ['2026-01-05', 4100],
  ];

  it('PU exato da data e PU anterior em fim de semana, sinalizado', () => {
    expect(pickTesouroPuOnOrBefore(points, '2026-01-05')).toEqual({
      puSell: 4100,
      puDate: '2026-01-05',
      exact: true,
    });
    // Domingo 2026-01-04 usa o PU de sexta, sem inventar
    expect(pickTesouroPuOnOrBefore(points, '2026-01-04')).toEqual({
      puSell: 4000,
      puDate: '2026-01-02',
      exact: false,
    });
    expect(deriveTesouroQuantity(8200, points, '2026-01-05')?.quantity).toBe(2);
    expect(deriveTesouroQuantity(8200, points, '2026-01-04')?.quantity).toBe(2.05);
  });

  it('sem PU até a data: null, quantidade manual é o fallback', () => {
    expect(pickTesouroPuOnOrBefore(points, '2025-12-31')).toBeNull();
    expect(deriveTesouroQuantity(8200, points, '2025-12-31')).toBeNull();
    expect(deriveTesouroQuantity(0, points, '2026-01-05')).toBeNull();
  });
});

describe('valor na curva por família (taxa contratada)', () => {
  const emptyIndices = { cdi: [], selic: [], ipca: [] };

  it('Prefixado: (1+taxa)^(dias úteis/252)', () => {
    // 2026-01-05 (seg) -> 2026-01-12 (seg): 5 dias úteis
    const curve = computeTesouroCurve({
      family: 'prefixado',
      lots: [{ date: '2026-01-05', quantity: 2, amount: 10000, contractedRate: 10 }],
      quantity: 2,
      marketValue: 10100,
      currentRate: 9,
      indices: emptyIndices,
      todayIso: '2026-01-12',
    });
    expect(curve?.curveValue).toBeCloseTo(10000 * Math.pow(1.1, 5 / 252), 6);
    expect(curve?.contractedRate).toBe(10);
    expect(curve?.currentRate).toBe(9);
    expect(curve?.markToMarketDiff).toBeCloseTo(10100 - (curve?.curveValue || 0), 6);
  });

  it('IPCA+: IPCA do período x (1+taxa real)^(du/252)', () => {
    const curve = computeTesouroCurve({
      family: 'ipca',
      lots: [{ date: '2026-01-01', quantity: 2, amount: 10000, contractedRate: 8.25 }],
      quantity: 2,
      marketValue: null,
      currentRate: 7.39,
      indices: { cdi: [], selic: [], ipca: [['2026-01', 1]] },
      todayIso: '2026-01-31',
    });
    // IPCA de janeiro pró-rata 30/31 dias; 21 dias úteis em (01/01, 31/01]
    const expected =
      10000 * Math.pow(1.01, 30 / 31) * Math.pow(1.0825, 21 / 252);
    expect(curve?.curveValue).toBeCloseTo(expected, 4);
    expect(curve?.marketValue).toBeNull();
    expect(curve?.markToMarketDiff).toBeNull();
  });

  it('Selic: fator Selic diária x (1+ágio)^(du/252)', () => {
    const selic: Array<[string, number]> = [
      ['2026-01-06', 0.05],
      ['2026-01-07', 0.05],
      ['2026-01-08', 0.05],
      ['2026-01-09', 0.05],
      ['2026-01-12', 0.05],
    ];
    const curve = computeTesouroCurve({
      family: 'selic',
      lots: [{ date: '2026-01-05', quantity: 0.5, amount: 10000, contractedRate: 0.06 }],
      quantity: 0.5,
      marketValue: 10030,
      currentRate: 0.1,
      indices: { cdi: [], selic, ipca: [] },
      todayIso: '2026-01-12',
    });
    const expected = 10000 * Math.pow(1.0005, 5) * Math.pow(1.0006, 5 / 252);
    expect(curve?.curveValue).toBeCloseTo(expected, 4);
  });

  it('servidor e cliente calculam a mesma curva', () => {
    const input = {
      family: 'ipca' as const,
      lots: [{ date: '2026-01-01', quantity: 2, amount: 10000, contractedRate: 8.25 }],
      quantity: 2,
      marketValue: 10500,
      currentRate: 7.39,
      indices: { cdi: [], selic: [], ipca: [['2026-01', 1]] as Array<[string, number]> },
      todayIso: '2026-01-31',
    };
    expect(computeTesouroCurveServer(input)?.curveValue).toBeCloseTo(
      computeTesouroCurve(input)?.curveValue || 0,
      6
    );
  });

  it('sem taxa ou cobertura parcial: não inventa curva', () => {
    const base = {
      family: 'prefixado' as const,
      quantity: 2,
      marketValue: 10100,
      currentRate: 9,
      indices: emptyIndices,
      todayIso: '2026-01-12',
    };
    expect(computeTesouroCurve({ ...base, lots: [] })).toBeNull();
    expect(
      computeTesouroCurve({
        ...base,
        lots: [{ date: '2026-01-05', quantity: 1, amount: 5000, contractedRate: 10 }],
      })
    ).toBeNull();
  });

  it('média ponderada pela quantidade restante', () => {
    const curve = computeTesouroCurve({
      family: 'ipca',
      lots: [
        { date: '2026-01-12', quantity: 3, amount: 12000, contractedRate: 8 },
        { date: '2026-01-12', quantity: 1, amount: 4000, contractedRate: 6 },
      ],
      quantity: 4,
      marketValue: 16000,
      currentRate: 7.39,
      indices: { cdi: [], selic: [], ipca: [['2026-01', 0.5]] },
      todayIso: '2026-01-12',
    });
    expect(curve?.contractedRate).toBeCloseTo(7.5, 8);
    expect(curve?.curveValue).toBeCloseTo(16000, 6);
    expect(curve?.markToMarketDiff).toBeCloseTo(0, 6);
  });
});

describe('lotes com taxa contratada na posição', () => {
  const asset = tesouroAsset({ tesouro: { family: 'ipca', maturity: '2032-08-15' } });
  const buys = [
    op({ quantity: 2, unitPrice: 4000, amount: 8000, contractedRate: 8.25 }),
    op({
      date: new Date(2026, 1, 5, 12),
      quantity: 1,
      unitPrice: 4200,
      amount: 4200,
      contractedRate: 7.5,
    }),
  ];

  it('compra com taxa vira lote; venda parcial baixa proporcional', () => {
    const position = computePosition(asset, [
      ...buys,
      op({ type: 'sell', date: new Date(2026, 2, 5, 12), quantity: 1.5, unitPrice: 4500, amount: 6750 }),
    ]);
    expect(position.quantity).toBeCloseTo(1.5, 8);
    expect(position.tesouroLots).toHaveLength(2);
    expect(position.tesouroLots?.[0]).toMatchObject({ quantity: 1, amount: 4000, contractedRate: 8.25 });
    expect(position.tesouroLots?.[1].quantity).toBeCloseTo(0.5, 8);
    expect(position.tesouroLots?.[1].amount).toBeCloseTo(2100, 6);
    // Média ponderada preservada após a venda proporcional
    const curve = computeTesouroCurve({
      family: 'ipca',
      lots: position.tesouroLots || [],
      quantity: position.quantity,
      marketValue: 7000,
      currentRate: 7.39,
      indices: { cdi: [], selic: [], ipca: [['2026-01', 0.5], ['2026-02', 0.4], ['2026-03', 0.3]] },
      todayIso: '2026-03-05',
    });
    expect(curve?.contractedRate).toBeCloseTo((8.25 * 1 + 7.5 * 0.5) / 1.5, 8);
  });

  it('compra sem taxa não gera lote nem curva nas métricas', () => {
    const metrics = computeAssetMetrics(asset, [op({ quantity: 2, unitPrice: 4000, amount: 8000 })], null, {
      tesouroQuote: { puSell: 4100, date: '2026-01-05', rateBuy: 7.39 },
      tesouroIndices: { cdi: [], selic: [], ipca: [['2026-01', 0.5]] },
      todayIso: '2026-01-12',
    });
    expect(metrics.currentValue).toBeCloseTo(8200, 2);
    expect(metrics.tesouroCurve).toBeNull();
  });

  it('métricas trazem curva x mercado e valor atual segue o PU', () => {
    const metrics = computeAssetMetrics(asset, buys, null, {
      tesouroQuote: { puSell: 4500, date: '2026-03-05', rateBuy: 7.39 },
      tesouroIndices: { cdi: [], selic: [], ipca: [['2026-01', 0.5], ['2026-02', 0.4], ['2026-03', 0.3]] },
      todayIso: '2026-03-05',
    });
    expect(metrics.currentValue).toBeCloseTo(3 * 4500, 2);
    expect(metrics.valueSource).toBe('tesouro_market');
    expect(metrics.tesouroCurve?.marketValue).toBeCloseTo(13500, 2);
    expect(metrics.tesouroCurve?.currentRate).toBe(7.39);
    expect(metrics.tesouroCurve?.contractedRate).toBeCloseTo((8.25 * 2 + 7.5) / 3, 8);
    expect(metrics.tesouroCurve?.curveValue).toBeGreaterThan(12200);
  });
});

describe('API v1: compra Tesouro por valor + taxa contratada', () => {
  const asset = {
    id: 'a1',
    name: 'Tesouro IPCA+ 2032',
    type: 'fixed_income',
    tesouro: { family: 'ipca', maturity: '2032-08-15' },
  } as never;

  it('amount + contractedRate deriva quantidade pelo PU do dia', async () => {
    const draft = await parseOperationDraft(asset, null, {
      type: 'buy',
      date: '2026-01-05',
      amount: 8200,
      contractedRate: 8.25,
    });
    expect(draft.quantity).toBe(2);
    expect(draft.unitPrice).toBe(4100);
    expect(draft.amount).toBe(8200);
    expect(draft.contractedRate).toBe(8.25);
    expect(draft.quotaDate).toBe('2026-01-05');
  });

  it('compra em fim de semana usa PU anterior e sinaliza em quotaDate', async () => {
    const draft = await parseOperationDraft(asset, null, {
      type: 'buy',
      date: '2026-01-04',
      amount: 8000,
      contractedRate: 8.25,
    });
    expect(draft.quantity).toBe(2);
    expect(draft.unitPrice).toBe(4000);
    expect(draft.quotaDate).toBe('2026-01-02');
  });

  it('resgate só com amount deriva quantidade; taxa no resgate é erro', async () => {
    const draft = await parseOperationDraft(asset, null, {
      type: 'sell',
      date: '2026-01-05',
      amount: 4100,
    });
    expect(draft.quantity).toBe(1);
    expect(draft.contractedRate).toBeNull();
    await expect(
      parseOperationDraft(asset, null, {
        type: 'sell',
        date: '2026-01-05',
        amount: 4100,
        contractedRate: 8.25,
      })
    ).rejects.toThrow(/taxa da compra/);
  });

  it('sem PU até a data: 422 pedindo quantity manual', async () => {
    await expect(
      parseOperationDraft(asset, null, {
        type: 'buy',
        date: '2020-01-02',
        amount: 5000,
        contractedRate: 8.25,
      })
    ).rejects.toThrow(/quantity/);
  });

  it('quantity manual continua aceita com taxa', async () => {
    const draft = await parseOperationDraft(asset, null, {
      type: 'buy',
      date: '2026-01-05',
      quantity: 0.35,
      amount: 1400,
      contractedRate: 8.25,
    });
    expect(draft.quantity).toBe(0.35);
    expect(draft.unitPrice).toBe(4000);
    expect(draft.contractedRate).toBe(8.25);
  });

  it('validação da taxa: ágio negativo ok, fora da faixa é erro', () => {
    expect(validateContractedRateInput({})).toEqual({
      ok: true,
      value: { provided: false, value: null },
    });
    expect(validateContractedRateInput({ contractedRate: -0.05 })).toEqual({
      ok: true,
      value: { provided: true, value: -0.05 },
    });
    expect(validateContractedRateInput({ contractedRate: null })).toEqual({
      ok: true,
      value: { provided: true, value: null },
    });
    expect(validateContractedRateInput({ contractedRate: 'abc' }).ok).toBe(false);
    expect(validateContractedRateInput({ contractedRate: -100 }).ok).toBe(false);
  });
});
