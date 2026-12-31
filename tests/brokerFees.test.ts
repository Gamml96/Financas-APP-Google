import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  brokerIdForInstitution,
  brokerIdFromName,
  classicBovespaExerciseFee,
  MAX_BROKERS,
  resolveBrokersForInstitutions,
  exerciseFeeAllocationsForSettlement,
  formatBrokerFeeInput,
  lastUsedBrokerId,
  normalizeBrokerFees,
  normalizeTaxOpeningLoss,
  parseBrokerFeeInput,
  suggestedBtgNectonBroker,
  validateBrokerFees,
  type BrokerFeeConfig,
} from '../src/services/brokerFees';
import { computeTaxMonths } from '../src/services/taxDarf';
import type { Investment, InvestmentOperation } from '../src/services/investments';
import { buildOperationDocData } from '../src/services/operationSave';
import { isValidCachedOperation } from '../src/services/investmentCache';
import { buildOperationUpdates, parseOperationDraft } from '../api/v1';

const broker: BrokerFeeConfig = {
  id: 'btg-necton',
  name: 'BTG/Necton',
  equityFee: 10,
  optionFee: 4,
  exerciseFee: 6,
  exerciseFeeMode: 'fixed',
  dayTradeFee: 3,
};
const classicBroker: BrokerFeeConfig = {
  ...broker,
  id: 'classica',
  name: 'Clássica',
  exerciseFeeMode: 'bovespa_classic',
};

const asset = (id: string, ticker: string, type: Investment['type'] = 'stock'): Investment => ({
  id,
  userId: 'u',
  name: ticker,
  ticker,
  type,
});
let seq = 0;
const op = (
  investmentId: string,
  type: InvestmentOperation['type'],
  date: string,
  quantity: number,
  amount: number,
  extra: Partial<InvestmentOperation> = {}
): InvestmentOperation => ({
  id: `op${seq++}`,
  userId: 'u',
  investmentId,
  type,
  date: new Date(`${date}T12:00:00Z`),
  quantity,
  unitPrice: quantity ? amount / quantity : 0,
  amount,
  brokerId: broker.id,
  ...extra,
});
const optionOp = (
  investmentId: string,
  code: string,
  side: 'buy' | 'sell',
  date: string,
  quantity: number,
  amount: number,
  extra: Partial<InvestmentOperation> = {}
): InvestmentOperation =>
  op(investmentId, 'derivative', date, quantity, amount, {
    derivativeKind: 'option',
    derivativeCode: code,
    derivativeSide: side,
    optionType: code[4] <= 'L' ? 'call' : 'put',
    derivativeUnderlying: code.slice(0, 4),
    ...extra,
  });

describe('tabela clássica Bovespa (exercício)', () => {
  it('faixas e fronteiras exatas', () => {
    expect(classicBovespaExerciseFee(0)).toBe(0);
    expect(classicBovespaExerciseFee(100)).toBe(2.7);
    expect(classicBovespaExerciseFee(135.07)).toBe(2.7);
    expect(classicBovespaExerciseFee(135.08)).toBe(2.7); // 2% = 2,7016
    expect(classicBovespaExerciseFee(498.62)).toBe(9.97);
    expect(classicBovespaExerciseFee(498.63)).toBe(9.97); // 1,5% + 2,49
    expect(classicBovespaExerciseFee(1000)).toBe(17.49);
    expect(classicBovespaExerciseFee(1514.69)).toBe(25.21);
    expect(classicBovespaExerciseFee(1514.7)).toBe(25.21); // 1% + 10,06
    expect(classicBovespaExerciseFee(2190)).toBe(31.96);
    expect(classicBovespaExerciseFee(3029.38)).toBe(40.35);
    expect(classicBovespaExerciseFee(3029.39)).toBe(40.36); // 0,5% + 25,21
    expect(classicBovespaExerciseFee(10000)).toBe(75.21);
  });
});

describe('configuração de corretoras (lógica da tela de Ajustes)', () => {
  it('sugestão BTG/Necton é só rascunho pré-preenchido de R$ 1,50', () => {
    const suggestion = suggestedBtgNectonBroker();
    expect(suggestion).toMatchObject({
      name: 'BTG/Necton',
      equityFee: 1.5,
      optionFee: 1.5,
      exerciseFee: 1.5,
      exerciseFeeMode: 'fixed',
    });
    expect(suggestedBtgNectonBroker([suggestion.id]).id).not.toBe(suggestion.id);
  });

  it('normalize descarta inválido/duplicado e validate aponta duplicado', () => {
    expect(
      normalizeBrokerFees([
        broker,
        { ...broker, name: 'Outra' },
        { id: 'x', name: 'X' },
        'lixo',
        null,
      ])
    ).toEqual([broker]);
    expect(normalizeBrokerFees(undefined)).toEqual([]);
    expect(validateBrokerFees([broker, { ...broker, id: 'outra' }])).toMatch(/Já existe/);
    expect(validateBrokerFees([{ ...broker, equityFee: -1 }])).toMatch(/Confira/);
    expect(validateBrokerFees([broker])).toBeNull();
  });

  it('slug, parse/format de taxa e última corretora usada', () => {
    expect(brokerIdFromName('BTG/Necton')).toBe('btg-necton');
    expect(brokerIdFromName('XP Investimentos', ['xp-investimentos'])).toBe('xp-investimentos-2');
    expect(parseBrokerFeeInput('1,50')).toBe(1.5);
    expect(parseBrokerFeeInput('1.50')).toBe(1.5);
    expect(parseBrokerFeeInput('')).toBeNull();
    expect(parseBrokerFeeInput('-1')).toBeNull();
    expect(formatBrokerFeeInput(1.5)).toBe('1,50');
    const other = { ...broker, id: 'xp', name: 'XP' };
    expect(
      lastUsedBrokerId(
        [
          { brokerId: 'xp', createdAt: new Date('2026-01-10T12:00:00Z') },
          { brokerId: 'btg-necton', createdAt: new Date('2026-02-10T12:00:00Z') },
          { brokerId: 'sumiu', createdAt: new Date('2026-03-10T12:00:00Z') },
        ],
        [broker, other]
      )
    ).toBe('btg-necton');
  });
});

describe('DARF com taxas por corretora', () => {
  it('compra capitaliza no custo e venda deduz; parcial reconhece proporcional', () => {
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000),
        op('a', 'sell', '2026-02-12', 50, 750),
        op('a', 'sell', '2026-03-12', 50, 750),
      ],
      undefined,
      [broker]
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    // custo 50 x (1010/100) = 505; resultado 750 - 505 - taxa venda 10
    expect(feb.sales[0].result).toBe(235);
    expect(feb.sales[0].fees).toBe(15); // metade da compra (5) + venda (10)
    expect(feb.brokerFees).toEqual([{ brokerId: 'btg-necton', brokerName: 'BTG/Necton', amount: 15 }]);
    expect(feb.totalFees).toBe(15);
    const mar = months.find((m) => m.month === '2026-03')!;
    expect(mar.sales[0].result).toBe(235);
    expect(mar.totalFees).toBe(15);
  });

  it('sem corretora: taxa zero com aviso; corretora fora da configuração idem', () => {
    const semBroker = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000, { brokerId: null }),
        op('a', 'sell', '2026-02-12', 100, 1500, { brokerId: null }),
      ],
      undefined,
      [broker]
    );
    const feb = semBroker.find((m) => m.month === '2026-02')!;
    expect(feb.sales[0].result).toBe(500);
    expect(feb.sales[0].fees).toBe(0);
    expect(feb.brokerFees).toEqual([{ brokerId: null, brokerName: 'Sem corretora', amount: 0 }]);
    expect(feb.warnings.join(' ')).toMatch(/2 perna\(s\).*sem corretora.*taxa estimada zero/);

    const desconhecida = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000, { brokerId: 'sumiu' }),
        op('a', 'sell', '2026-02-12', 100, 1500, { brokerId: 'sumiu' }),
      ],
      undefined,
      [broker]
    );
    const feb2 = desconhecida.find((m) => m.month === '2026-02')!;
    expect(feb2.sales[0].fees).toBe(0);
    expect(feb2.warnings.join(' ')).toMatch(/"sumiu" fora da configuração/);
  });

  it('day trade deduz as duas pernas na caixa day; resto swing rateia a taxa', () => {
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000),
        op('a', 'buy', '2026-02-12', 100, 1200),
        op('a', 'sell', '2026-02-12', 150, 2100),
      ],
      undefined,
      [broker]
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    const day = feb.sales.find((s) => s.category === 'day_trade')!;
    // day 100: 1400 - 1200 - (3 da compra + 3x100/150 da venda)
    expect(day.result).toBe(195);
    expect(day.fees).toBe(5);
    const swing = feb.sales.find((s) => s.category === 'stock_swing')!;
    // swing 50: 700 - 505 - 10x50/150
    expect(swing.result).toBeCloseTo(191.67, 2);
    expect(swing.fees).toBeCloseTo(8.33, 2);
    expect(feb.totalFees).toBeCloseTo(13.33, 2);
    expect(feb.categories.find((c) => c.category === 'day_trade')!.result).toBe(195);
  });

  it('FII usa a mesma taxa fixa de ação/ETF/FII', () => {
    const months = computeTaxMonths(
      [asset('f', 'MXRF11', 'fii')],
      [op('f', 'buy', '2026-01-12', 100, 1000), op('f', 'sell', '2026-02-12', 100, 1100)],
      undefined,
      [broker]
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.sales[0].result).toBe(80); // 1100 - 1010 - 10
    expect(feb.totalFees).toBe(20);
  });

  it('opção: duas pernas deduzem no mês do encerramento, não no da abertura', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 1000),
        optionOp('a', 'BBASK219', 'buy', '2025-11-10', 100, 400),
      ],
      '2025-12-15',
      [broker]
    );
    const oct = months.find((m) => m.month === '2025-10')!;
    expect(oct.totalFees).toBe(0);
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.sales[0].result).toBe(592); // 1000 - 400 - 4 - 4
    expect(nov.sales[0].fees).toBe(8);
    expect(nov.brokerFees).toEqual([{ brokerId: 'btg-necton', brokerName: 'BTG/Necton', amount: 8 }]);
  });

  it('pó deduz as duas pernas no mês do vencimento', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 1000)],
      '2025-12-15',
      [broker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.sales[0].result).toBe(992); // abertura 4 + vencimento 4
    expect(nov.totalFees).toBe(8);
  });

  it('day trade de opção deduz as duas pernas na caixa day', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        optionOp('a', 'BBASK219', 'buy', '2025-11-10', 100, 50),
        optionOp('a', 'BBASK219', 'sell', '2025-11-10', 100, 250),
      ],
      '2025-12-15',
      [broker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.categories.find((c) => c.category === 'day_trade')!.result).toBe(194);
    expect(nov.totalFees).toBe(6);
  });

  it('exercício (venda) deduz abertura + taxa de exercício no mês do exercício', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op('a', 'buy', '2025-01-13', 1000, 20000),
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 300),
        op('a', 'sell', '2025-11-25', 100, 2190),
      ],
      '2025-12-15',
      [broker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    const sale = nov.sales.find((s) => s.category === 'exercise')!;
    // venda 2190 + prêmio 300 - custo 100x20,01 - exercício 6 - abertura 4
    expect(sale.result).toBe(479);
    expect(sale.fees).toBe(11); // + 1 da taxa de compra capitalizada
    expect(nov.totalFees).toBe(11);
  });

  it('exercício pela tabela clássica usa o volume financeiro exercido', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op('a', 'buy', '2025-01-13', 1000, 20000, { brokerId: classicBroker.id }),
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 300, { brokerId: classicBroker.id }),
        op('a', 'sell', '2025-11-25', 100, 2190, { brokerId: classicBroker.id }),
      ],
      '2025-12-15',
      [classicBroker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    const sale = nov.sales.find((s) => s.category === 'exercise')!;
    // exercício clássico sobre 2190: 1% + 10,06 = 31,96; abertura 4
    expect(sale.result).toBeCloseTo(453.04, 2);
    expect(nov.totalFees).toBeCloseTo(36.96, 2);
  });

  it('compra por exercício deduz taxas no mês e não capitaliza no custo médio', () => {
    const months = computeTaxMonths(
      [asset('a', 'RADL3')],
      [
        optionOp('a', 'RADLQ202', 'sell', '2025-04-15', 400, 552),
        op('a', 'buy', '2025-05-20', 400, 8064),
        op('a', 'sell', '2025-08-11', 400, 22000),
      ],
      '2025-09-15',
      [broker]
    );
    const may = months.find((m) => m.month === '2025-05')!;
    // Abertura + exercício deduzem em maio (resultado negativo da
    // categoria exercício), pela corretora da opção.
    expect(may.sales).toHaveLength(1);
    expect(may.sales[0]).toMatchObject({ category: 'exercise', result: -10, fees: 10 });
    expect(may.totalFees).toBe(10);
    const aug = months.find((m) => m.month === '2025-08')!;
    // custo 8064 - prêmio 552 = 7512 (taxa NÃO capitalizada);
    // resultado 22000 - 7512 - venda 10, sem taxa de exercício antiga
    expect(aug.sales[0].result).toBe(14478);
    expect(aug.sales[0].fees).toBe(10);
    expect(aug.totalFees).toBe(10);
  });
  it('zeragem parcial rateia a taxa de abertura entre os fechamentos', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 1000),
        optionOp('a', 'BBASK219', 'buy', '2025-11-10', 40, 200),
        optionOp('a', 'BBASK219', 'buy', '2025-11-12', 60, 300),
      ],
      '2025-12-15',
      [broker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.sales[0].result).toBeCloseTo(194.4, 2); // 200 - 1,60 - 4
    expect(nov.sales[1].result).toBeCloseTo(293.6, 2); // 300 - 2,40 - 4
    expect(nov.totalFees).toBe(12);
  });

  it('split preserva a taxa capitalizada e o resumo separa corretoras', () => {
    const other: BrokerFeeConfig = { ...broker, id: 'xp', name: 'XP', equityFee: 20 };
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000),
        op('a', 'corporate', '2026-02-12', 100, 0, { corporateKind: 'split', brokerId: null }),
        op('a', 'sell', '2026-03-12', 100, 750, { brokerId: 'xp' }),
      ],
      undefined,
      [broker, other]
    );
    const mar = months.find((m) => m.month === '2026-03')!;
    expect(mar.sales[0].result).toBe(225); // 750 - 505 - 20
    expect(mar.brokerFees).toEqual([
      { brokerId: 'xp', brokerName: 'XP', amount: 20 },
      { brokerId: 'btg-necton', brokerName: 'BTG/Necton', amount: 5 },
    ]);
  });


  it('exercício de duas séries numa liquidação só: taxa uma vez, fatiada', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op('a', 'buy', '2025-01-13', 1000, 20000),
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 300),
        optionOp('a', 'BBASK220', 'sell', '2025-10-20', 100, 300),
        op('a', 'sell', '2025-11-25', 200, 4390),
      ],
      '2025-12-15',
      [broker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    const sales = nov.sales.filter((sale) => sale.category === 'exercise');
    expect(sales).toHaveLength(2);
    // Taxa fixa de exercício R$ 6 uma vez por liquidação (3 + 3),
    // não R$ 6 por série alocada.
    for (const sale of sales) expect(sale.result).toBe(487);
    // 6 exercício + 4 + 4 aberturas + 2 da taxa de compra no custo médio
    expect(nov.totalFees).toBe(16);
  });

  it('exercício clássico: tabela sobre o volume total da liquidação', () => {
    const slices = exerciseFeeAllocationsForSettlement(
      [classicBroker],
      classicBroker.id,
      [2190, 2190],
      'op-x'
    );
    // Tabela sobre 4.380 = 0,5% + 25,21 = 47,11 (não 2x sobre 2.190);
    // fatias somam exatamente a taxa da liquidação.
    expect(slices.map((slice) => slice.amount)).toEqual([23.56, 23.55]);

    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op('a', 'buy', '2025-01-13', 1000, 20000, { brokerId: classicBroker.id }),
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 300, { brokerId: classicBroker.id }),
        optionOp('a', 'BBASK220', 'sell', '2025-10-20', 100, 300, { brokerId: classicBroker.id }),
        op('a', 'sell', '2025-11-25', 200, 4390, { brokerId: classicBroker.id }),
      ],
      '2025-12-15',
      [classicBroker]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    // Tabela sobre 4.390 = 47,16 + aberturas 8 + compra no custo 2
    expect(nov.totalFees).toBeCloseTo(57.16, 2);
  });

  it('saldo inicial substitui o reconstruído a partir do mês seguinte, por caixa', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        optionOp('a', 'BBASA219', 'sell', '2024-12-10', 100, 1000),
        optionOp('a', 'BBASA219', 'buy', '2024-12-12', 100, 500),
        optionOp('a', 'BBASB219', 'sell', '2025-01-10', 100, 1000),
        optionOp('a', 'BBASB219', 'buy', '2025-01-13', 100, 673),
      ],
      '2025-03-15',
      [broker],
      { referenceMonth: '2024-12', common: 161.57, day: 829.67, fii: 0 }
    );
    const jan = months.find((m) => m.month === '2025-01')!;
    // Resultado jan 327 - taxas 8 = 319; base 319 - 161,57 = 157,43
    const option = jan.categories.find((c) => c.category === 'option')!;
    expect(option.result).toBe(319);
    expect(option.lossCarryIn).toBe(161.57);
    expect(option.taxableBase).toBeCloseTo(157.43, 2);
    const day = jan.categories.find((c) => c.category === 'day_trade')!;
    expect(day.lossCarryOut).toBe(829.67);
    expect(normalizeTaxOpeningLoss({ referenceMonth: '2024-13', common: 1, day: 0, fii: 0 })).toBeNull();
    expect(normalizeTaxOpeningLoss({ referenceMonth: '2024-12', common: -1, day: 0, fii: 0 })).toBeNull();
    expect(normalizeTaxOpeningLoss(null)).toBeNull();
  });

  it('taxa capitalizada exibida segue o custo médio, não FIFO', () => {
    const other: BrokerFeeConfig = { ...broker, id: 'xp', name: 'XP', equityFee: 20 };
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-01-12', 100, 1000),
        op('a', 'buy', '2026-01-13', 100, 1000, { brokerId: 'xp' }),
        op('a', 'sell', '2026-02-12', 100, 1500),
        op('a', 'sell', '2026-03-12', 100, 1500),
      ],
      undefined,
      [broker, other]
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    // Custo médio 2.030/200: venda de metade reconhece metade das
    // taxas de compra (5 BTG + 10 XP), não os 10 do lote mais antigo.
    expect(feb.sales[0].cost).toBe(1015);
    expect(feb.sales[0].result).toBe(475);
    expect(feb.sales[0].fees).toBe(25);
    expect(feb.brokerFees).toEqual([
      { brokerId: 'btg-necton', brokerName: 'BTG/Necton', amount: 15 },
      { brokerId: 'xp', brokerName: 'XP', amount: 10 },
    ]);
    const mar = months.find((m) => m.month === '2026-03')!;
    expect(mar.sales[0].fees).toBe(25);
    expect(mar.totalFees).toBe(25);
  });

  it('taxa de abertura de opção segue o prêmio médio, não FIFO', () => {
    const other: BrokerFeeConfig = { ...broker, id: 'xp', name: 'XP', optionFee: 10 };
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        optionOp('a', 'BBASK219', 'sell', '2025-10-20', 100, 1000),
        optionOp('a', 'BBASK219', 'sell', '2025-10-21', 100, 1000, { brokerId: 'xp' }),
        optionOp('a', 'BBASK219', 'buy', '2025-11-10', 100, 400),
      ],
      '2025-11-15',
      [broker, other]
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    // Fecha metade da posição: metade das aberturas (2 + 5) + zeragem 4
    expect(nov.sales[0].result).toBe(589);
    expect(nov.sales[0].fees).toBe(11);
    expect(nov.brokerFees).toEqual([
      { brokerId: 'btg-necton', brokerName: 'BTG/Necton', amount: 6 },
      { brokerId: 'xp', brokerName: 'XP', amount: 5 },
    ]);
  });

  it('day trade em corretoras diferentes avisa (tratado como day trade)', () => {
    const other: BrokerFeeConfig = { ...broker, id: 'xp', name: 'XP' };
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op('a', 'buy', '2026-02-12', 100, 1000),
        op('a', 'sell', '2026-02-12', 100, 1200, { brokerId: 'xp' }),
      ],
      undefined,
      [broker, other]
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.warnings.join(' ')).toMatch(/corretoras diferentes.*day trade/);
    expect(feb.totalFees).toBe(6);
  });

});

describe('persistência e API do brokerId', () => {
  it('buildOperationDocData grava/limpa/preserva corretora', () => {
    expect(
      buildOperationDocData({
        type: 'buy', quantity: 1, unitPrice: 10, amount: 10, quotaDate: null,
        brokerId: 'btg-necton', editing: false,
      }).brokerId
    ).toBe('btg-necton');
    expect(
      buildOperationDocData({
        type: 'income', quantity: 0, unitPrice: 0, amount: 10, quotaDate: null,
        brokerId: 'btg-necton', editing: true,
      }).brokerId
    ).toBeNull();
    expect(
      buildOperationDocData({
        type: 'buy', quantity: 1, unitPrice: 10, amount: 10, quotaDate: null, editing: true,
      })
    ).not.toHaveProperty('brokerId');
  });

  it('cache local valida brokerId só em compra/venda/opção', () => {
    const base = {
      id: 'op1', userId: 'u', investmentId: 'a', quantity: 1, unitPrice: 10, amount: 10,
      date: new Date('2026-01-12T12:00:00Z'),
    };
    expect(isValidCachedOperation({ ...base, type: 'buy', brokerId: 'btg-necton' }, 'u')).toBe(true);
    expect(isValidCachedOperation({ ...base, type: 'income', brokerId: 'btg-necton' }, 'u')).toBe(false);
    expect(isValidCachedOperation({ ...base, type: 'buy', brokerId: 'id com espaço' }, 'u')).toBe(false);
  });

  it('rules validam brokerId e a lista de corretoras', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    expect(rules).toContain("data.type in ['buy', 'sell', 'derivative']");
    expect(rules).toContain('function isValidBrokerFee(broker)');
    expect(rules).toContain("broker.exerciseFeeMode in ['fixed', 'bovespa_classic']");
    expect(rules).toContain('isValidUserSettings(request.resource.data)');
    // Update valida só o campo alterado (brokerFees legado não trava
    // outras escritas) e o dono pode deletar o próprio userSettings.
    expect(rules).toContain('function isValidUserSettingsUpdate()');
    expect(rules).toContain('affectedKeys()');
    expect(rules).toContain('allow delete: if isOwner(userId) && isAuthorized();');
    expect(rules).not.toContain('allow write: if isOwner(userId)');
  });

  it('primeira compra na criação do ativo tem seletor de corretora (última usada)', () => {
    const modals = readFileSync(
      new URL('../src/components/InvestmentModals.tsx', import.meta.url),
      'utf8'
    );
    expect(modals).toContain('id="investment-initial-broker"');
    expect(modals).toContain('useState(defaultBrokerId');
    expect(modals).toContain('brokerId: initialBrokerId || null');
    const view = readFileSync(
      new URL('../src/components/InvestmentsView.tsx', import.meta.url),
      'utf8'
    );
    expect(view).toContain('convertedInitial.brokerId');
    expect(view).toContain('brokersError={brokersLoadError}');
    // Falha ao carregar corretoras: aviso próprio, sem zerar a lista.
    expect(view).toContain('Não consegui carregar as corretoras de Ajustes');
    expect(view).not.toContain('setBrokers([]);\n        setStoredLastBrokerId(null);');
  });

  it('API: brokerId cria/preserva/limpa e rejeita tipo sem taxa ou id inválido', async () => {
    const stock = asset('a', 'PETR4') as never;
    const created = await parseOperationDraft(stock, null, {
      type: 'buy', date: '2026-01-12', quantity: 100, unitPrice: 10, brokerId: 'btg-necton',
    });
    expect(created.brokerId).toBe('btg-necton');
    expect(buildOperationUpdates(created).brokerId).toBe('btg-necton');

    const editing = {
      id: 'op1', userId: 'u', investmentId: 'a', type: 'buy',
      date: new Date('2026-01-12T12:00:00Z'), quantity: 100, unitPrice: 10, amount: 1000,
      brokerId: 'btg-necton',
    } as never;
    const preserved = await parseOperationDraft(stock, editing, { quantity: 100 });
    expect(preserved.brokerId).toBe('btg-necton');
    const cleared = await parseOperationDraft(stock, editing, { brokerId: null });
    expect(cleared.brokerId).toBeNull();

    await expect(
      parseOperationDraft(stock, null, { type: 'income', amount: 10, brokerId: 'btg-necton' })
    ).rejects.toThrow(/brokerId/);
    await expect(
      parseOperationDraft(stock, null, {
        type: 'buy', quantity: 1, unitPrice: 10, brokerId: 'id com espaço',
      })
    ).rejects.toThrow(/brokerId/);
  });
});

describe('corretora automática por linha do extrato B3', () => {
  it('cria a base conhecida faltante com as taxas combinadas', () => {
    const resolved = resolveBrokersForInstitutions([], [
      'BANCO BTG PACTUAL S/A',
      'CLEAR CORRETORA - GRUPO XP',
      'GENIAL INVESTIMENTOS CVM S.A.',
      'XP INVESTIMENTOS CCTVM S/A',
      'BANCO C6 S.A.',
      'BANCO ITAÚ S.A.',
      'BANCO BTG PACTUAL S/A',
    ]);
    expect(resolved.created.map((b) => b.id)).toEqual(['btg', 'clear', 'genial', 'xp', 'c6', 'itau']);
    expect(resolved.created[0]).toMatchObject({
      name: 'BANCO BTG PACTUAL S/A', equityFee: 1.5, optionFee: 1.5,
      exerciseFee: 1.5, exerciseFeeMode: 'fixed', dayTradeFee: 1.5,
    });
    // Nome nasce exato como no extrato B3 (id/taxas da base conhecida).
    expect(resolved.created.map((b) => b.name)).toEqual([
      'BANCO BTG PACTUAL S/A',
      'CLEAR CORRETORA - GRUPO XP',
      'GENIAL INVESTIMENTOS CVM S.A.',
      'XP INVESTIMENTOS CCTVM S/A',
      'BANCO C6 S.A.',
      'BANCO ITAÚ S.A.',
    ]);
    for (const other of resolved.created.slice(1)) {
      expect(other).toMatchObject({
        equityFee: 0, optionFee: 0, exerciseFee: 0,
        exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0,
      });
    }
    // Clear menciona XP no nome jurídico, mas a linha é da Clear.
    expect(brokerIdForInstitution(resolved, 'CLEAR CORRETORA - GRUPO XP')).toBe('clear');
    expect(brokerIdForInstitution(resolved, 'Banco BTG Pactual S/A')).toBe('btg');
  });

  it('reutiliza corretora já configurada sem duplicar nem sobrescrever taxas', () => {
    const existing = [{ ...broker, equityFee: 9 }];
    const resolved = resolveBrokersForInstitutions(existing, ['BANCO BTG PACTUAL S/A', 'NECTON']);
    expect(resolved.created).toEqual([]);
    expect(resolved.brokers).toEqual(existing);
    expect(brokerIdForInstitution(resolved, 'BANCO BTG PACTUAL S/A')).toBe('btg-necton');
  });

  it('desconhecida vira base zerada/tabela com nome do extrato; vazia não cria', () => {
    const resolved = resolveBrokersForInstitutions([], ['BANCO XYZ S.A.', '', null, undefined]);
    expect(resolved.created).toHaveLength(1);
    expect(resolved.created[0]).toMatchObject({
      id: 'banco-xyz-s-a', name: 'BANCO XYZ S.A.', equityFee: 0,
      exerciseFeeMode: 'bovespa_classic',
    });
    expect(brokerIdForInstitution(resolved, '')).toBeNull();
  });

  it('teto de corretoras: não cria nem inventa vínculo', () => {
    const full = Array.from({ length: MAX_BROKERS }, (_, i) => ({
      ...broker, id: `c${i}`, name: `Corretora ${i}`,
    }));
    const resolved = resolveBrokersForInstitutions(full, ['BANCO BTG PACTUAL S/A']);
    expect(resolved.created).toEqual([]);
    expect(brokerIdForInstitution(resolved, 'BANCO BTG PACTUAL S/A')).toBeNull();
  });

  it('importação grava brokerId por linha e API expõe /brokers', () => {
    const view = readFileSync(new URL('../src/components/InvestmentsView.tsx', import.meta.url), 'utf8');
    expect(view).toContain('brokerIdForInstitution(resolvedBrokers, proposal.institution)');
    expect(view).toContain('loadUserSettingsFromServer(userId)');
    const modal = readFileSync(new URL('../src/components/B3ImportModal.tsx', import.meta.url), 'utf8');
    expect(modal).toContain('Corretora automática por linha do extrato');
    expect(modal).not.toContain('Corretora deste arquivo');
    const api = readFileSync(new URL('../api/v1.ts', import.meta.url), 'utf8');
    expect(api).toContain("resource === 'brokers'");
    expect(api).toContain('handleResolveBrokers');
    const skill = readFileSync(new URL('../public/vidi-skill.md', import.meta.url), 'utf8');
    expect(skill).toContain('POST /brokers/resolve');
    expect(skill).toContain('version: 2026-12-31');
  });
});
