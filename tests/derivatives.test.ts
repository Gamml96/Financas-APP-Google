import { describe, expect, it } from 'vitest';
import {
  analyzeDerivatives,
  inferOptionExpiry,
  isB3Holiday,
  optionExpiryForYear,
  parseOptionCode,
  underlyingTicker,
} from '../src/services/derivatives';
import {
  computePosition,
  type Investment,
  type InvestmentOperation,
} from '../src/services/investments';
import { computeTaxMonths } from '../src/services/taxDarf';
import { buildB3Proposals, parseB3Product } from '../src/services/b3Import';
import { aggregatePerformance, buildAssetPerformance } from '../api/_lib/performance';
import { buildOperationUpdates, parseOperationDraft } from '../api/v1';
import { buildOperationDocData } from '../src/services/operationSave';

let seq = 0;
function op(partial: Partial<InvestmentOperation>): InvestmentOperation {
  return {
    id: `op${seq++}`,
    userId: 'u',
    investmentId: 'a',
    type: 'buy',
    date: new Date(2025, 0, 6, 12),
    quantity: 100,
    unitPrice: 10,
    amount: 1000,
    ...partial,
  };
}
const d = (iso: string) => {
  const [y, m, day] = iso.split('-').map(Number);
  return new Date(y, m - 1, day, 12);
};
function optionOp(
  code: string,
  side: 'buy' | 'sell',
  date: string,
  quantity: number,
  premium: number,
  expiry?: string
): InvestmentOperation {
  const parsed = parseOptionCode(code)!;
  return op({
    type: 'derivative',
    derivativeKind: 'option',
    derivativeCode: code,
    derivativeSide: side,
    optionType: parsed.optionType,
    derivativeUnderlying: parsed.underlying,
    derivativeExpiry: expiry ?? inferOptionExpiry(code, date) ?? undefined,
    date: d(date),
    quantity,
    unitPrice: premium / quantity,
    amount: premium,
  });
}
const asset = (id: string, ticker: string, type: Investment['type'] = 'stock'): Investment =>
  ({ id, userId: 'u', name: ticker, ticker, type });

describe('parseOptionCode', () => {
  it('call/put pela letra do mês', () => {
    expect(parseOptionCode('BBASK219')).toMatchObject({
      underlying: 'BBAS',
      optionType: 'call',
      month: 11,
      weekly: null,
    });
    expect(parseOptionCode('RADLQ202')).toMatchObject({ optionType: 'put', month: 5 });
  });

  it('W na posição 5 é put de novembro, não sufixo semanal', () => {
    expect(parseOptionCode('BBASW219')).toMatchObject({
      optionType: 'put',
      month: 11,
      weekly: null,
    });
    expect(parseOptionCode('ITUBW999')).toMatchObject({ optionType: 'put', weekly: null });
  });

  it('semanal W1/W2/W4/W5 e sufixo E', () => {
    expect(parseOptionCode('PETRJ337W2')).toMatchObject({ weekly: 2, optionType: 'call' });
    expect(parseOptionCode('BPACX530W4')).toMatchObject({ weekly: 4, optionType: 'put' });
    expect(parseOptionCode('FLRYA157E')).toMatchObject({ european: true, weekly: null });
  });

  it('rejeita código inválido e W3', () => {
    expect(parseOptionCode('BBASZ219')).toBeNull();
    expect(parseOptionCode('BBASK219W3')).toBeNull();
    expect(parseOptionCode('BBAS219')).toBeNull();
    expect(parseOptionCode('PETR4')).toBeNull();
    expect(parseOptionCode(null)).toBeNull();
  });
});

describe('calendário B3 de vencimento', () => {
  it('mensal na 3ª sexta; ano inferido do primeiro vencimento >= negociação', () => {
    expect(inferOptionExpiry('BBASK219', '2025-11-03')).toBe('2025-11-21');
    expect(inferOptionExpiry('BBASK219', '2025-11-21')).toBe('2025-11-21');
    expect(inferOptionExpiry('BBASK219', '2025-11-24')).toBe('2026-11-19'); // 20/11/2026 feriado
  });

  it('semanal na n-ésima sexta (W1/W2/W4/W5)', () => {
    expect(inferOptionExpiry('PETRJ337W1', '2026-09-28')).toBe('2026-10-02');
    expect(inferOptionExpiry('PETRJ337W2', '2026-10-01')).toBe('2026-10-09');
    expect(inferOptionExpiry('BPACX530W4', '2025-12-22')).toBe('2025-12-26');
    expect(inferOptionExpiry('MGLUC210W5', '2024-03-19')).toBe('2024-03-28'); // 29/03 Sexta Santa
  });

  it('semanal só desde 29/01/2024', () => {
    expect(optionExpiryForYear(parseOptionCode('PETRJ337W2')!, 2023)).toBeNull();
    expect(optionExpiryForYear(parseOptionCode('PETRJ337W2')!, 2024)).toBe('2024-10-11');
  });

  it('feriado antecipa para a sessão anterior', () => {
    // 18/04/2025 Sexta Santa -> quinta 17/04; 21/04/2023 Tiradentes -> quinta 20/04
    expect(inferOptionExpiry('PETRD300', '2025-04-01')).toBe('2025-04-17');
    expect(inferOptionExpiry('PETRD300', '2023-04-03')).toBe('2023-04-20');
  });

  it('pré-mai/2021 mensal na 3ª segunda', () => {
    expect(inferOptionExpiry('PETRJ300', '2020-10-01')).toBe('2020-10-19');
    expect(inferOptionExpiry('PETRK300', '2020-11-02')).toBe('2020-11-16');
    expect(inferOptionExpiry('PETRE300', '2021-05-03')).toBe('2021-05-21');
  });

  it('feriados fixos e móveis', () => {
    expect(isB3Holiday('2025-03-04')).toBe(true); // Carnaval (terça)
    expect(isB3Holiday('2025-04-18')).toBe(true); // Sexta Santa
    expect(isB3Holiday('2025-06-19')).toBe(true); // Corpus Christi
    expect(isB3Holiday('2025-11-20')).toBe(true); // Consciência Negra
    expect(isB3Holiday('2025-12-24')).toBe(true);
    expect(isB3Holiday('2025-12-31')).toBe(true);
    expect(isB3Holiday('2025-12-29')).toBe(false);
  });
});

describe('analyzeDerivatives', () => {
  it('pó do lançador: ganha o prêmio no vencimento', () => {
    const result = analyzeDerivatives(
      [optionOp('BBASK219', 'sell', '2025-10-20', 300, 93)],
      '2025-12-01'
    );
    expect(result.series[0]).toMatchObject({ status: 'expired', realizedResult: 93 });
    expect(result.events).toEqual([
      expect.objectContaining({ date: '2025-11-21', result: 93, kind: 'expiry' }),
    ]);
    expect(result.totalRealized).toBe(93);
  });

  it('pó do comprador: perde o prêmio', () => {
    const result = analyzeDerivatives(
      [optionOp('BBASK219', 'buy', '2025-10-20', 100, 50)],
      '2025-12-01'
    );
    expect(result.series[0].realizedResult).toBe(-50);
    expect(result.events[0]).toMatchObject({ result: -50, kind: 'expiry' });
  });

  it('série não vencida fica aberta, sem evento', () => {
    const result = analyzeDerivatives(
      [optionOp('BBASK219', 'sell', '2025-10-20', 300, 93)],
      '2025-11-01'
    );
    expect(result.series[0]).toMatchObject({ status: 'open', openQuantity: -300 });
    expect(result.events).toHaveLength(0);
  });

  it('zeragem parcial realiza proporcional; resto vira pó', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 100, 200),
        optionOp('BBASK219', 'buy', '2025-11-03', 40, 40),
      ],
      '2025-12-01'
    );
    expect(result.events).toEqual([
      expect.objectContaining({ date: '2025-11-03', result: 40, kind: 'close' }),
      expect.objectContaining({ date: '2025-11-21', result: 120, kind: 'expiry' }),
    ]);
    expect(result.totalRealized).toBe(160);
  });

  it('virada de mão abre posição contrária', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 100, 200),
        optionOp('BBASK219', 'buy', '2025-11-03', 150, 150),
      ],
      '2025-12-01'
    );
    expect(result.totalRealized).toBe(50); // +100 zeragem, -50 pó comprado
  });

  it('day trade de opção casa compra/venda do dia', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'buy', '2025-11-03', 100, 50),
        optionOp('BBASK219', 'sell', '2025-11-03', 100, 80),
      ],
      '2025-12-01'
    );
    expect(result.events).toEqual([
      expect.objectContaining({ result: 30, dayTrade: true, kind: 'close' }),
    ]);
    expect(result.series[0].dayTradeResult).toBe(30);
  });

  it('exercício detectado: put lançada vira compra da ação com prêmio abatido', () => {
    const stockBuy = op({
      type: 'buy',
      date: d('2025-05-20'),
      quantity: 400,
      unitPrice: 20.16,
      amount: 8064,
    });
    const result = analyzeDerivatives(
      [optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552), stockBuy],
      '2025-06-01'
    );
    expect(result.series[0].status).toBe('exercised');
    expect(result.events).toHaveLength(0); // exercício não é pó
    expect(result.stockAdjustments.get(stockBuy.id)).toBe(-552);
    const position = computePosition(asset('a', 'RADL3'), [
      optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552),
      stockBuy,
    ]);
    expect(position.quantity).toBe(400);
    expect(position.averagePrice).toBeCloseTo(18.78, 2);
  });

  it('exercício detectado: call lançada vira venda da ação com prêmio somado', () => {
    const stockBuy = op({ type: 'buy', date: d('2025-01-06'), quantity: 1000, unitPrice: 20, amount: 20000 });
    const stockSell = op({ type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 21.92, amount: 6576 });
    const ops = [stockBuy, optionOp('BBASK219', 'sell', '2025-10-20', 300, 93), stockSell];
    const result = analyzeDerivatives(ops, '2025-12-01');
    expect(result.series[0].status).toBe('exercised');
    expect(result.stockAdjustments.get(stockSell.id)).toBe(93);
    expect(computePosition(asset('a', 'BBAS3'), ops).realizedGain).toBeCloseTo(669, 2);
  });

  it('flag manual de exercício dispensa janela/preço', () => {
    const stockBuy = op({
      type: 'buy',
      date: d('2025-06-30'),
      quantity: 400,
      unitPrice: 20.16,
      amount: 8064,
      derivativeExerciseCode: 'RADLQ202',
    });
    const result = analyzeDerivatives(
      [optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552), stockBuy],
      '2025-07-15'
    );
    expect(result.series[0]).toMatchObject({ status: 'exercised' });
    expect(result.series[0].exercise?.flagged).toBe(true);
    expect(result.stockAdjustments.get(stockBuy.id)).toBe(-552);
  });

  it('exercício parcial: restante vira pó com aviso de limitação', () => {
    const stockBuy = op({ type: 'buy', date: d('2025-05-20'), quantity: 100, unitPrice: 20.16, amount: 2016 });
    const result = analyzeDerivatives(
      [optionOp('RADLQ202', 'sell', '2025-04-15', 400, 400), stockBuy],
      '2025-06-01'
    );
    expect(result.series[0].status).toBe('partial_exercise');
    expect(result.stockAdjustments.get(stockBuy.id)).toBe(-100);
    expect(result.events).toEqual([
      expect.objectContaining({ date: '2025-05-16', result: 300, kind: 'expiry' }),
    ]);
    expect(result.series[0].warnings.join(' ')).toMatch(/parcial/i);
  });

  it('operação de opção não mexe em quantidade/preço médio da ação', () => {
    const position = computePosition(asset('a', 'BBAS3'), [
      op({ type: 'buy', date: d('2025-01-06'), quantity: 1000, unitPrice: 20, amount: 20000 }),
      optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
    ]);
    expect(position.quantity).toBe(1000);
    expect(position.averagePrice).toBe(20);
  });
});

describe('IR/DARF com opções', () => {
  it('pó entra na caixa comum sem isenção de 20k, no mês do vencimento', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ investmentId: 'a', type: 'buy', date: d('2025-01-06'), quantity: 100, unitPrice: 20, amount: 2000 }),
        op({ investmentId: 'a', type: 'sell', date: d('2025-11-10'), quantity: 100, unitPrice: 21, amount: 2100 }),
        { ...optionOp('BBASK219', 'sell', '2025-10-20', 1000, 1000), investmentId: 'a' },
      ]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    const option = nov.categories.find((c) => c.category === 'option')!;
    expect(option.result).toBe(1000);
    expect(option.taxableBase).toBe(1000);
    expect(nov.taxDue).toBe(150); // IRRF do prêmio (R$ 1.000) dispensado (≤ R$ 1); ação isenta fora
    expect(nov.categories.find((c) => c.category === 'stock_swing')!.exempt).toBe(true);
  });

  it('prejuízo de opção compensa lucro de ação da caixa comum', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        { ...optionOp('BBASK219', 'buy', '2025-10-20', 1000, 500), investmentId: 'a' },
        op({ investmentId: 'a', type: 'buy', date: d('2025-12-01'), quantity: 1000, unitPrice: 20, amount: 20000 }),
        op({ investmentId: 'a', type: 'sell', date: d('2026-01-12'), quantity: 1000, unitPrice: 30, amount: 30000 }),
      ]
    );
    const jan = months.find((m) => m.month === '2026-01')!;
    const stock = jan.categories.find((c) => c.category === 'stock_swing')!;
    expect(stock.lossCarryIn).toBe(500);
    expect(stock.taxableBase).toBe(9500);
  });

  it('day trade de opção vai para a caixa day trade (20%)', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        { ...optionOp('BBASK219', 'buy', '2025-11-03', 100, 50), investmentId: 'a' },
        { ...optionOp('BBASK219', 'sell', '2025-11-03', 100, 250), investmentId: 'a' },
      ]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.categories.find((c) => c.category === 'day_trade')!.result).toBe(200);
    expect(nov.taxDue).toBe(38); // 20% - IRRF day trade de opção (1% do resultado do dia)
  });

  it('exercício ajusta o custo da ação na apuração', () => {
    const months = computeTaxMonths(
      [asset('a', 'RADL3')],
      [
        { ...optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552), investmentId: 'a' },
        op({ investmentId: 'a', type: 'buy', date: d('2025-05-20'), quantity: 400, unitPrice: 20.16, amount: 8064 }),
        op({ investmentId: 'a', type: 'sell', date: d('2025-08-11'), quantity: 400, unitPrice: 55, amount: 22000 }),
      ]
    );
    const aug = months.find((m) => m.month === '2025-08')!;
    const stock = aug.categories.find((c) => c.category === 'stock_swing')!;
    expect(stock.result).toBe(22000 - (8064 - 552));
    // nenhum resultado de opção no mês do vencimento (exercício não é pó);
    // o mês aparece só com o aviso do exercício provável
    const may = months.find((m) => m.month === '2025-05')!;
    expect(may.sales).toHaveLength(0);
    expect(may.warnings.join(' ')).toMatch(/Exercício provável/);
  });
});

describe('importação B3 de opções', () => {
  const row = (partial: Record<string, unknown>) => ({
    'Entrada/Saída': 'Débito',
    Data: '20/10/2025',
    Movimentação: 'Venda',
    Produto: 'Opção de Compra - BBASK219 - BBAS',
    Instituição: 'XP',
    Quantidade: 300,
    'Preço unitário': 0.31,
    'Valor da Operação': 93,
    ...partial,
  });

  it('parseB3Product reconhece a série', () => {
    expect(parseB3Product('Opção de Compra - BBASK219 - BBAS').derivative).toEqual({
      code: 'BBASK219',
      underlying: 'BBAS',
      optionType: 'call',
    });
    expect(parseB3Product('Opção de Venda - BPACX530W4 - BPAC').derivative).toMatchObject({
      code: 'BPACX530W4',
      optionType: 'put',
    });
    expect(parseB3Product('Futuro - WINM23').unsupported).toMatch(/futuros/i);
  });

  it('proposta ligada ao ativo-base com vencimento calculado', () => {
    const proposals = buildB3Proposals([row({})], [asset('a', 'BBAS3')], []);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      kind: 'derivative',
      status: 'new',
      assetId: 'a',
      derivativeCode: 'BBASK219',
      derivativeSide: 'sell',
      optionType: 'call',
      derivativeExpiry: '2025-11-21',
    });
  });

  it('série sem base cria card próprio ao aprovar', () => {
    const proposals = buildB3Proposals(
      [row({ Produto: 'Opção de Compra - CXSEL150 - CXSE' })],
      [asset('a', 'BBAS3')],
      []
    );
    expect(proposals[0].status).toBe('new');
    expect(proposals[0].newAsset).toMatchObject({ name: 'CXSE3', ticker: 'CXSE3', type: 'stock' });
    expect(proposals[0].assetLabel).toBe('CXSE3');
  });

  it('PETR3+PETR4: casa exato PETR4 do mapa, sem ambiguidade', () => {
    const proposals = buildB3Proposals(
      [row({ Produto: 'Opção de Compra - PETRK300 - PETR' })],
      [asset('a', 'PETR3'), asset('b', 'PETR4')],
      []
    );
    expect(proposals[0].status).toBe('new');
    expect(proposals[0].assetId).toBe('b');
  });

  it('futuro continua ignorado com motivo (limitação)', () => {
    const proposals = buildB3Proposals(
      [row({ Produto: 'Futuro - WINM23', Quantidade: 0, 'Valor da Operação': '-' })],
      [],
      []
    );
    expect(proposals[0].status).toBe('ignored');
    expect(proposals[0].reason).toMatch(/futuros não são suportados/i);
  });

  it('dedupe por série+lado', () => {
    const existing = {
      ...optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
      investmentId: 'a',
    };
    const dup = buildB3Proposals([row({})], [asset('a', 'BBAS3')], [existing]);
    expect(dup[0].status).toBe('duplicate');
    const opposite = buildB3Proposals(
      [row({ Movimentação: 'Compra', 'Entrada/Saída': 'Crédito' })],
      [asset('a', 'BBAS3')],
      [existing]
    );
    expect(opposite[0].status).toBe('new');
    expect(opposite[0].derivativeSide).toBe('buy');
  });
});

describe('rentabilidade com derivativo', () => {
  it('ganho realizado entra como retorno sem inflar posição; card só de opções entra no agregado', () => {
    const stock = buildAssetPerformance(
      {
        id: 'a',
        type: 'stock',
        operations: [
          { type: 'buy', date: '2025-11-03', quantity: 100, amount: 1000, unitPrice: 10 },
        ],
        prices: [
          { date: '2025-11-03', price: 10 },
          { date: '2025-11-21', price: 10 },
          { date: '2025-11-24', price: 10 },
        ],
      },
      '2025-11-03',
      '2025-11-24'
    );
    const optionsCard = buildAssetPerformance(
      {
        id: 'cxse',
        type: 'stock',
        operations: [
          { type: 'derivative', date: '2025-11-21', quantity: 100, amount: 93 },
        ],
      },
      '2025-11-03',
      '2025-11-24'
    );
    expect(optionsCard.excluded).toBe(false);
    expect(optionsCard.cashOnly).toBe(true);
    const portfolio = aggregatePerformance([stock, optionsCard]);
    // 93 sobre patrimônio anterior de 1000 = +9,3%
    expect(portfolio.returnPct).toBeCloseTo(9.3, 1);
    expect(portfolio.daily[portfolio.daily.length - 1].value).toBe(1000);
  });
});

describe('API e gravação de derivativo', () => {
  const bbas = { ...asset('a', 'BBAS3'), nickname: null };

  it('draft deriva call/put, base e vencimento do código', async () => {
    const draft = await parseOperationDraft(bbas as never, null, {
      type: 'derivative',
      date: '2025-10-20',
      quantity: 300,
      unitPrice: 0.31,
      derivativeCode: 'BBASK219',
      derivativeSide: 'sell',
    });
    expect(draft).toMatchObject({
      type: 'derivative',
      amount: 93,
      derivativeCode: 'BBASK219',
      derivativeSide: 'sell',
      optionType: 'call',
      derivativeUnderlying: 'BBAS',
      derivativeExpiry: '2025-11-21',
    });
    const updates = buildOperationUpdates(draft);
    expect(updates.derivativeKind).toBe('option');
    expect(updates.derivativeCode).toBe('BBASK219');
  });

  it('rejeita código inválido, lado ausente e futuros', async () => {
    await expect(
      parseOperationDraft(bbas as never, null, {
        type: 'derivative', quantity: 100, amount: 50,
        derivativeCode: 'WINM23', derivativeSide: 'sell',
      })
    ).rejects.toThrow(/derivativeCode/);
    await expect(
      parseOperationDraft(bbas as never, null, {
        type: 'derivative', quantity: 100, amount: 50, derivativeCode: 'BBASK219',
      })
    ).rejects.toThrow(/derivativeSide/);
    await expect(
      parseOperationDraft(bbas as never, null, {
        type: 'derivative', quantity: 100, amount: 50,
        derivativeCode: 'BBASK219', derivativeSide: 'sell', derivativeKind: 'future',
      })
    ).rejects.toThrow(/futuros/);
  });

  it('converter para compra limpa os campos de derivativo no PATCH', async () => {
    const editing = optionOp('BBASK219', 'sell', '2025-10-20', 300, 93);
    const draft = await parseOperationDraft(bbas as never, editing as never, {
      type: 'buy', quantity: 100, amount: 2000,
    });
    const updates = buildOperationUpdates(draft);
    expect(updates.derivativeCode).toBeNull();
    expect(updates.derivativeSide).toBeNull();
    expect(updates.derivativeExpiry).toBeNull();
  });

  it('operationSave grava e limpa campos conforme o tipo', () => {
    const created = buildOperationDocData({
      type: 'derivative', quantity: 300, unitPrice: 0.31, amount: 93, quotaDate: null,
      derivativeKind: 'option', derivativeCode: 'BBASK219', derivativeSide: 'sell',
      optionType: 'call', derivativeExpiry: '2025-11-21', derivativeUnderlying: 'BBAS',
      editing: false,
    });
    expect(created).toMatchObject({
      derivativeKind: 'option', derivativeCode: 'BBASK219', derivativeSide: 'sell',
      optionType: 'call', derivativeExpiry: '2025-11-21', derivativeUnderlying: 'BBAS',
    });
    const converted = buildOperationDocData({
      type: 'buy', quantity: 100, unitPrice: 20, amount: 2000, quotaDate: null, editing: true,
    });
    expect(converted.derivativeCode).toBeNull();
    expect(converted.derivativeSide).toBeNull();
  });
});


describe('underlyingTicker: raiz da série -> ativo-base real', () => {
  it('mapa dos cards sem base do Gabriel', () => {
    expect(underlyingTicker('BBDC')).toBe('BBDC4');
    expect(underlyingTicker('BRAV')).toBe('BRAV3');
    expect(underlyingTicker('COGN')).toBe('COGN3');
    expect(underlyingTicker('CXSE')).toBe('CXSE3');
    expect(underlyingTicker('CYRE')).toBe('CYRE3');
    expect(underlyingTicker('JBSS')).toBe('JBSS3');
    expect(underlyingTicker('LREN')).toBe('LREN3');
  });
  it('raiz fora do mapa retorna null (sem ticker inventado)', () => {
    expect(underlyingTicker('ABCD')).toBeNull();
    expect(underlyingTicker('brav')).toBe('BRAV3');
    expect(underlyingTicker('')).toBeNull();
  });
  it('importação B3 sem base cria card do ativo-base, não da raiz', () => {
    const rows = [{
      Data: '15/02/2026', 'Entrada/Saída': 'Credito',
      Movimentação: 'Compra', Produto: 'Opção de Compra - BRAVB123 - BRAVA',
      Instituição: 'CORRETORA X', Quantidade: 100,
      'Preço unitário': 1, 'Valor da Operação': 100,
    }];
    const [proposal] = buildB3Proposals(rows, [], []);
    expect(proposal.newAsset).toMatchObject({ name: 'BRAV3', ticker: 'BRAV3', type: 'stock' });
    expect(proposal.assetLabel).toBe('BRAV3');
  });
  const optRow = (code: string, root: string) => ({
    Data: '15/02/2026', 'Entrada/Saída': 'Credito',
    Movimentação: 'Compra', Produto: `Opção de Compra - ${code} - ${root}`,
    Instituição: 'CORRETORA X', Quantidade: 100,
    'Preço unitário': 1, 'Valor da Operação': 100,
  });
  it('classe errada com mesmo prefixo não recebe a opção: revisão com base certa', () => {
    const [proposal] = buildB3Proposals(
      [optRow('PETRB123', 'PETR')],
      [asset('on', 'PETR3')],
      []
    );
    expect(proposal.status).toBe('review');
    expect(proposal.assetId).toBeUndefined();
    expect(proposal.newAsset).toMatchObject({ ticker: 'PETR4' });
    expect(proposal.reason).toMatch(/outra classe/);
  });
  it('ticker exato do mapa casa mesmo havendo outra classe', () => {
    const [proposal] = buildB3Proposals(
      [optRow('PETRB123', 'PETR')],
      [asset('on', 'PETR3'), asset('pn', 'PETR4')],
      []
    );
    expect(proposal.status).toBe('new');
    expect(proposal.assetId).toBe('pn');
  });
  it('raiz fora do mapa sem candidato: revisão sem ticker pré-selecionado', () => {
    const [proposal] = buildB3Proposals([optRow('ABCDB123', 'ABCD')], [], []);
    expect(proposal.status).toBe('review');
    expect(proposal.newAsset).toBeUndefined();
    expect(proposal.assetId).toBeUndefined();
    expect(proposal.reason).toMatch(/fora do mapa/);
  });
  it('raiz fora do mapa com card de prefixo: revisão, não anexa por prefixo', () => {
    const [proposal] = buildB3Proposals(
      [optRow('ABCDB123', 'ABCD')],
      [asset('x', 'ABCD3')],
      []
    );
    expect(proposal.status).toBe('review');
    expect(proposal.assetId).toBeUndefined();
    expect(proposal.newAsset).toBeUndefined();
  });
});
