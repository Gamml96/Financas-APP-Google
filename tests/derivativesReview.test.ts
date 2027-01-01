import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  analyzeDerivatives,
  inferOptionExpiry,
  parseOptionCode,
} from '../src/services/derivatives';
import type { Investment, InvestmentOperation } from '../src/services/investments';
import { computeTaxMonths } from '../src/services/taxDarf';
import {
  b3ProposalUnitPrice,
  buildB3Proposals,
  isB3ProposalApprovable,
  parseB3Product,
} from '../src/services/b3Import';
import { aggregatePerformance, buildAssetPerformance } from '../api/_lib/performance';
import { parseOperationDraft } from '../api/v1';
import { buildOperationDocData } from '../src/services/operationSave';

let seq = 0;
function op(partial: Partial<InvestmentOperation>): InvestmentOperation {
  return {
    id: `rop${seq++}`,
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
const withAsset = (operation: InvestmentOperation, investmentId = 'a') => ({
  ...operation,
  investmentId,
});

describe('1. venda por exercício fora da isenção de 20k', () => {
  it('operação misturada: porção exercida tributa 15%, comum segue isenta', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ type: 'buy', date: d('2025-01-06'), quantity: 1000, unitPrice: 10, amount: 10000 }),
        withAsset(optionOp('BBASK219', 'sell', '2025-10-20', 300, 93)),
        // Liquidação 500: 300 exercidas + 200 negociação comum
        op({ type: 'sell', date: d('2025-11-25'), quantity: 500, unitPrice: 21.92, amount: 10960 }),
      ],
      '2025-12-31'
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    const exercise = nov.categories.find((c) => c.category === 'exercise')!;
    const swing = nov.categories.find((c) => c.category === 'stock_swing')!;
    expect(exercise.result).toBe(3669); // 300x21,92 + 93 prêmio - 300x10 custo
    expect(swing.salesTotal).toBe(4384); // só a porção comum conta no limite
    expect(swing.exempt).toBe(true);
    expect(nov.taxDue).toBeCloseTo(550.35, 2); // 15% do exercício, sem IRRF
  });
});

describe('2. mês do exercício e day trade', () => {
  it('liquidação em setembro, exercício/vencimento em agosto: IR em agosto', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ type: 'buy', date: d('2025-01-06'), quantity: 100, unitPrice: 10, amount: 1000 }),
        withAsset(optionOp('BBASH219W5', 'sell', '2025-08-01', 100, 100)), // vence 29/08/2025
        op({ type: 'sell', date: d('2025-09-02'), quantity: 100, unitPrice: 21.92, amount: 2192 }),
      ],
      '2025-12-31'
    );
    const aug = months.find((m) => m.month === '2025-08')!;
    expect(aug.categories.find((c) => c.category === 'exercise')!.result).toBe(1292);
    const sep = months.find((m) => m.month === '2025-09');
    expect(sep?.sales ?? []).toHaveLength(0);
  });

  it('exercício + negociação no mesmo dia não é day trade', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ type: 'buy', date: d('2025-01-06'), quantity: 100, unitPrice: 10, amount: 1000 }),
        withAsset(optionOp('BBASH219W5', 'sell', '2025-08-01', 100, 100)),
        op({ type: 'sell', date: d('2025-09-02'), quantity: 100, unitPrice: 21.92, amount: 2192 }),
        op({ type: 'buy', date: d('2025-08-29'), quantity: 100, unitPrice: 22, amount: 2200 }),
      ],
      '2025-12-31'
    );
    const aug = months.find((m) => m.month === '2025-08')!;
    expect(aug.categories.find((c) => c.category === 'day_trade')!.result).toBe(0);
    expect(aug.categories.find((c) => c.category === 'exercise')!.result).toBe(1292);
  });
});

describe('3. avisos e pó provisório', () => {
  it('exercício antecipado com flag: exercido, aviso e mês do exercício estimado', () => {
    const stockBuy = op({
      type: 'buy', date: d('2025-05-14'), quantity: 400, unitPrice: 20.16, amount: 8064,
      derivativeExerciseCode: 'RADLQ202',
    });
    const result = analyzeDerivatives(
      [optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552), stockBuy],
      '2025-06-01'
    );
    expect(result.series[0].status).toBe('exercised');
    expect(result.series[0].exercise?.exerciseDate).toBe('2025-05-12'); // D-2 da liquidação
    expect(result.series[0].warnings.join(' ')).toMatch(/antecipado/);
    expect(result.events).toHaveLength(0);
  });

  it('liquidação fora da janela sem flag: aviso visível, não pó silencioso', () => {
    const result = analyzeDerivatives(
      [
        optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552),
        op({ type: 'buy', date: d('2025-05-28'), quantity: 400, unitPrice: 20.16, amount: 8064 }),
      ],
      '2025-06-15'
    );
    expect(result.series[0].status).toBe('expired');
    expect(result.series[0].warnings.join(' ')).toMatch(/fora da janela/);
  });

  it('flag em outro card: aviso no IR, prêmio não ajustado', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ type: 'buy', date: d('2025-01-06'), quantity: 300, unitPrice: 10, amount: 3000 }),
        op({
          type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 21.92, amount: 6576,
          derivativeExerciseCode: 'BBASK219',
        }),
      ],
      '2025-12-31'
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.warnings.join(' ')).toMatch(/outro card/);
  });

  it('pó provisório até a janela de liquidação passar', () => {
    const ops = [optionOp('BBASK219', 'sell', '2025-10-20', 300, 93)];
    const provisional = analyzeDerivatives(ops, '2025-11-24'); // D+1 do vencimento
    expect(provisional.series[0].status).toBe('provisional_expiry');
    expect(provisional.events).toHaveLength(0);
    expect(provisional.totalRealized).toBe(0);
    expect(provisional.series[0].warnings.join(' ')).toMatch(/provisório/);

    const months = computeTaxMonths([asset('a', 'BBAS3')], [withAsset(ops[0])], '2025-11-24');
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.taxDue).toBe(0);
    expect(nov.warnings.join(' ')).toMatch(/provisório/);

    const settled = analyzeDerivatives(ops, '2025-11-28'); // janela D+4 passou
    expect(settled.series[0].status).toBe('expired');
    expect(settled.events).toEqual([
      expect.objectContaining({ date: '2025-11-21', result: 93, kind: 'expiry' }),
    ]);
  });
});

describe('4. IRRF de opções', () => {
  it('comum: 0,005% da soma algébrica positiva do dia, saldo compensa depois', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [withAsset(optionOp('BBASK219', 'sell', '2025-10-20', 1000, 30000))],
      '2025-12-31'
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    // Pó 30.000 x 15% = 4.500 - IRRF de outubro (0,005% x 30.000 = 1,50)
    expect(nov.taxDue).toBeCloseTo(4498.5, 2);
  });

  it('dispensa IRRF do dia ≤ R$ 1 e soma algébrica (compra abate venda)', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        withAsset(optionOp('BBASK219', 'sell', '2025-10-20', 1000, 30000)),
        withAsset(optionOp('BBASL219', 'buy', '2025-10-20', 1000, 10000)),
      ],
      '2026-02-01'
    );
    // Líquido do dia 20.000 -> IRRF 1,00 dispensado; pó nov 30.000 cheio
    const nov = months.find((m) => m.month === '2025-11')!;
    expect(nov.taxDue).toBeCloseTo(4500, 2);
  });

  it('exercício sem IRRF de 0,005%', () => {
    const months = computeTaxMonths(
      [asset('a', 'BBAS3')],
      [
        op({ type: 'buy', date: d('2025-01-06'), quantity: 1000, unitPrice: 10, amount: 10000 }),
        withAsset(optionOp('BBASK100', 'sell', '2025-10-20', 1000, 1000)),
        op({ type: 'sell', date: d('2025-11-25'), quantity: 1000, unitPrice: 100, amount: 100000 }),
      ],
      '2025-12-31'
    );
    const nov = months.find((m) => m.month === '2025-11')!;
    // Resultado 101.000 - 10.000 = 91.000; 15% = 13.650 sem desconto de IRRF
    expect(nov.taxDue).toBeCloseTo(13650, 2);
  });
});

describe('5. operação após o vencimento', () => {
  it('pó fica no vencimento e a operação tardia gera alerta', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
        optionOp('BBASK219', 'buy', '2025-11-24', 300, 10, '2025-11-21'),
      ],
      '2025-12-15'
    );
    expect(result.totalRealized).toBe(93);
    expect(result.events[0]).toMatchObject({ date: '2025-11-21', result: 93 });
    expect(result.series[0].warnings.join(' ')).toMatch(/após o vencimento/);
  });
});

describe('6/7. UI: flag preservada e vencimento gravado', () => {
  it('editar compra/venda sem tocar na flag não apaga derivativeExerciseCode', () => {
    const untouched = buildOperationDocData({
      type: 'sell', quantity: 100, unitPrice: 20, amount: 2000, quotaDate: null, editing: true,
    });
    expect('derivativeExerciseCode' in untouched).toBe(false);
    const flagged = buildOperationDocData({
      type: 'sell', quantity: 100, unitPrice: 20, amount: 2000, quotaDate: null,
      derivativeExerciseCode: 'BBASK219', editing: true,
    });
    expect(flagged.derivativeExerciseCode).toBe('BBASK219');
    const cleared = buildOperationDocData({
      type: 'sell', quantity: 100, unitPrice: 20, amount: 2000, quotaDate: null,
      derivativeExerciseCode: null, editing: true,
    });
    expect(cleared.derivativeExerciseCode).toBeNull();
  });

  it('modal tem campo de flag e campo de vencimento inicializado do gravado', () => {
    const modal = readFileSync(
      new URL('../src/components/InvestmentModals.tsx', import.meta.url),
      'utf8'
    );
    expect(modal).toContain('operation-exercise-code');
    expect(modal).toContain('operation-derivative-expiry');
    expect(modal).toContain("operation?.derivativeExpiry ?? ''");
    expect(modal).toContain("operation?.derivativeExerciseCode ?? ''");
  });
});

describe('8. firestore.rules: validação cruzada', () => {
  it('regras exigem campos consistentes e restringem campos/flag', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    expect(rules).toContain('function isValidDerivativeOperation(data)');
    expect(rules).toContain('data.quantity > 0 && data.unitPrice > 0 && data.amount > 0');
    expect(rules).toContain('data.derivativeUnderlying.size() == 4');
    expect(rules).toContain("data.type in ['buy', 'sell'] && isOptionCode(data.derivativeExerciseCode)");
    expect(rules).toContain('derivativeFieldsNull(data)');
    expect(rules).toContain('[A-Z][A-Z0-9]{3}');
  });
});

describe('9. API amarra base/exercício ao card e limita vencimento', () => {
  const bbas = { ...asset('a', 'BBAS3'), nickname: null };
  const petr = { ...asset('b', 'PETR4'), nickname: null };

  it('série de outro papel é rejeitada no card', async () => {
    await expect(
      parseOperationDraft(petr as never, null, {
        type: 'derivative', date: '2025-10-20', quantity: 300, unitPrice: 0.31,
        derivativeCode: 'BBASK219', derivativeSide: 'sell',
      })
    ).rejects.toThrow(/ativo-base/);
    await expect(
      parseOperationDraft(petr as never, null, {
        type: 'sell', date: '2025-11-25', quantity: 300, unitPrice: 21.92,
        derivativeExerciseCode: 'BBASK219',
      })
    ).rejects.toThrow(/ativo-base/);
  });

  it('vencimento fora do mês da letra ou ano absurdo é rejeitado', async () => {
    await expect(
      parseOperationDraft(bbas as never, null, {
        type: 'derivative', date: '2025-10-20', quantity: 300, unitPrice: 0.31,
        derivativeCode: 'BBASK219', derivativeSide: 'sell', derivativeExpiry: '2026-01-16',
      })
    ).rejects.toThrow(/derivativeExpiry/);
    await expect(
      parseOperationDraft(bbas as never, null, {
        type: 'derivative', date: '2025-10-20', quantity: 300, unitPrice: 0.31,
        derivativeCode: 'BBASK219', derivativeSide: 'sell', derivativeExpiry: '2035-11-16',
      })
    ).rejects.toThrow(/derivativeExpiry/);
  });

  it('raiz com dígito (B3SA) aceita no card B3SA3', async () => {
    const b3sa = { ...asset('c', 'B3SA3'), nickname: null };
    const draft = await parseOperationDraft(b3sa as never, null, {
      type: 'derivative', date: '2025-10-20', quantity: 100, unitPrice: 0.5,
      derivativeCode: 'B3SAK100', derivativeSide: 'sell',
    });
    expect(draft).toMatchObject({ derivativeUnderlying: 'B3SA', derivativeExpiry: '2025-11-21' });
  });
});

describe('10/11/12. parse, calendário antigo e semanal', () => {
  it('raiz com dígito no motor e na importação', () => {
    expect(parseOptionCode('B3SAK100')).toMatchObject({ underlying: 'B3SA', month: 11 });
    expect(parseB3Product('Opção de Compra - B3SAK100 - B3SA').derivative).toMatchObject({
      code: 'B3SAK100', underlying: 'B3SA',
    });
    expect(parseB3Product('B3SA3 - B3 S.A.').ticker).toBe('B3SA3');
  });

  it('pré-mai/2021: feriado posterga para a sessão seguinte', () => {
    // 3ª segunda de fev/2021 = 15/02 (Carnaval seg+ter) -> qua 17/02
    expect(inferOptionExpiry('PETRB300', '2021-01-10')).toBe('2021-02-17');
  });

  it('semanal: teto de ~6 semanas e nada antes de 2024', () => {
    expect(inferOptionExpiry('PETRJ337W2', '2026-08-03')).toBeNull(); // out está longe
    expect(inferOptionExpiry('PETRJ337W2', '2026-09-01')).toBe('2026-10-09');
    expect(inferOptionExpiry('PETRA337W2', '2023-12-01')).toBeNull();
    expect(inferOptionExpiry('PETRB337W1', '2024-01-02')).toBeNull(); // antes da estreia
  });
});

describe('13/14. casamento de exercício', () => {
  it('flag tem prioridade global sobre a detecção automática', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
        optionOp('BBASL219', 'sell', '2025-10-20', 300, 120),
        op({
          type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 21.92, amount: 6576,
          derivativeExerciseCode: 'BBASL219',
        }),
      ],
      '2026-01-15'
    );
    const nov = result.series.find((s) => s.code === 'BBASK219')!;
    const dec = result.series.find((s) => s.code === 'BBASL219')!;
    expect(dec.status).toBe('exercised');
    expect(nov.status).toBe('expired'); // pó, não roubou a liquidação marcada
  });

  it('liquidação partida em várias operações casa a posição', () => {
    const result = analyzeDerivatives(
      [
        optionOp('RADLQ202', 'sell', '2025-04-15', 400, 552),
        op({ type: 'buy', date: d('2025-05-20'), quantity: 150, unitPrice: 20.16, amount: 3024 }),
        op({ type: 'buy', date: d('2025-05-21'), quantity: 250, unitPrice: 20.16, amount: 5040 }),
      ],
      '2025-06-15'
    );
    expect(result.series[0].status).toBe('exercised');
    expect(result.series[0].exercises).toHaveLength(2);
    expect(result.events).toHaveLength(0);
  });

  it('desempate por preço perto do strike no mesmo dia', () => {
    const far = op({ type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 22.5, amount: 6750 });
    const near = op({ type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 21.92, amount: 6576 });
    const result = analyzeDerivatives(
      [optionOp('BBASK219', 'sell', '2025-10-20', 300, 93), far, near],
      '2025-12-15'
    );
    expect(result.stockAdjustments.get(near.id)).toBe(93);
    expect(result.stockAdjustments.has(far.id)).toBe(false);
  });

  it('liquidação no vencimento é considerada; antecipada sem flag avisa', () => {
    const onExpiry = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
        op({ type: 'sell', date: d('2025-11-21'), quantity: 300, unitPrice: 21.92, amount: 6576 }),
      ],
      '2025-12-15'
    );
    expect(onExpiry.series[0].status).toBe('exercised');

    const early = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
        op({ type: 'sell', date: d('2025-11-19'), quantity: 300, unitPrice: 21.92, amount: 6576 }),
      ],
      '2025-12-15'
    );
    expect(early.series[0].status).toBe('expired');
    expect(early.series[0].warnings.join(' ')).toMatch(/antes do vencimento/);
  });

  it('quantidade casando fora da tolerância do strike: aviso', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'sell', '2025-10-20', 300, 93),
        op({ type: 'sell', date: d('2025-11-25'), quantity: 300, unitPrice: 25, amount: 7500 }),
      ],
      '2025-12-15'
    );
    expect(result.series[0].status).toBe('expired');
    expect(result.series[0].warnings.join(' ')).toMatch(/longe do strike/);
  });
});

describe('15. day trade FIFO', () => {
  it('ação: primeiro lote com o primeiro, não a média do dia', () => {
    const months = computeTaxMonths(
      [asset('a', 'PETR4')],
      [
        op({ type: 'buy', date: d('2026-02-10'), quantity: 100, unitPrice: 10, amount: 1000 }),
        op({ type: 'buy', date: d('2026-02-10'), quantity: 100, unitPrice: 20, amount: 2000 }),
        op({ type: 'sell', date: d('2026-02-10'), quantity: 100, unitPrice: 15, amount: 1500 }),
      ],
      '2026-03-01'
    );
    const feb = months.find((m) => m.month === '2026-02')!;
    expect(feb.categories.find((c) => c.category === 'day_trade')!.result).toBe(500);
  });

  it('opção: primeiro lote com o primeiro', () => {
    const result = analyzeDerivatives(
      [
        optionOp('BBASK219', 'buy', '2025-11-03', 100, 100),
        optionOp('BBASK219', 'buy', '2025-11-03', 100, 300),
        optionOp('BBASK219', 'sell', '2025-11-03', 100, 200),
      ],
      '2025-12-15'
    );
    const dayEvent = result.events.find((event) => event.dayTrade)!;
    expect(dayEvent.result).toBe(100); // vendeu a 2 o lote comprado a 1
  });
});

describe('16. rentabilidade: cashGain sem base não some', () => {
  it('pó no 1º dia da janela entra no retorno', () => {
    const stock = buildAssetPerformance(
      {
        id: 'a', type: 'stock',
        operations: [{ type: 'buy', date: '2025-11-03', quantity: 100, amount: 1000, unitPrice: 10 }],
        prices: [
          { date: '2025-11-03', price: 10 },
          { date: '2025-11-04', price: 10 },
        ],
      },
      '2025-11-03',
      '2025-11-04'
    );
    const optionsCard = buildAssetPerformance(
      {
        id: 'cxse', type: 'stock',
        operations: [{ type: 'derivative', date: '2025-11-03', quantity: 100, amount: 93 }],
      },
      '2025-11-03',
      '2025-11-04'
    );
    const portfolio = aggregatePerformance([stock, optionsCard]);
    expect(portfolio.returnPct).toBeCloseTo(9.3, 1);
  });

  it('só card de opções, sem patrimônio: ganho aparece', () => {
    const optionsCard = buildAssetPerformance(
      {
        id: 'cxse', type: 'stock',
        operations: [{ type: 'derivative', date: '2025-11-21', quantity: 100, amount: 93 }],
      },
      '2025-11-21',
      '2025-11-24'
    );
    const portfolio = aggregatePerformance([optionsCard]);
    expect(portfolio.gain).toBe(93);
    expect(portfolio.returnPct).toBeCloseTo(100, 1);
  });
});

describe('17/18. importação B3', () => {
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

  it('base ambígua: dedupe olha todos os candidatos', () => {
    const existing = {
      ...optionOp('PETRK300', 'sell', '2025-10-20', 300, 93),
      investmentId: 'b', // lançado no PETR4, não no primeiro candidato
    };
    const proposals = buildB3Proposals(
      [row({ Produto: 'Opção de Compra - PETRK300 - PETR' })],
      [asset('a', 'PETR3'), asset('b', 'PETR4')],
      [existing]
    );
    expect(proposals[0].status).toBe('duplicate');
  });

  it('dedupe inclui vencimento: outra série não é duplicada', () => {
    const existing = {
      ...optionOp('BBASK219', 'sell', '2025-10-20', 300, 93, '2026-11-19'),
      investmentId: 'a',
    };
    const proposals = buildB3Proposals([row({})], [asset('a', 'BBAS3')], [existing]);
    expect(proposals[0].status).toBe('new');
  });

  it('quantidade zero barrada e lado divergente vai para revisão', () => {
    const zero = buildB3Proposals(
      [row({ Quantidade: 0 })],
      [asset('a', 'BBAS3')],
      []
    );
    expect(zero[0].status).toBe('ignored');
    expect(zero[0].reason).toMatch(/quantidade zerada/);

    const wrongSide = buildB3Proposals(
      [row({ 'Entrada/Saída': 'Crédito' })], // venda com crédito = divergente
      [asset('a', 'BBAS3')],
      []
    );
    expect(wrongSide[0].status).toBe('review');
    expect(wrongSide[0].reason).toMatch(/diverge/);
  });

  it('semanal fora da janela: revisão não aprovável', () => {
    const proposals = buildB3Proposals(
      [row({
        Data: '03/08/2026',
        Produto: 'Opção de Compra - PETRJ337W2 - PETR',
        Quantidade: 100, 'Preço unitário': 0.1, 'Valor da Operação': 10,
      })],
      [asset('a', 'PETR4')],
      []
    );
    expect(proposals[0].status).toBe('review');
    expect(isB3ProposalApprovable(proposals[0])).toBe(false);
  });

  it('linha de exercício nunca vira compra pelo strike', () => {
    for (const movement of ['Exercício', 'Exercício de Opção', 'Exercício de Opções - Compra']) {
      const proposals = buildB3Proposals(
        [row({
          Movimentação: movement,
          'Entrada/Saída': 'Crédito',
          Quantidade: 300,
          'Preço unitário': 21.9,
          'Valor da Operação': 6570,
        })],
        [asset('a', 'BBAS3')],
        []
      );
      expect(proposals[0].kind).toBe('other');
      expect(proposals[0].status).toBe('ignored');
      expect(proposals[0].reason).toMatch(/exercício de opção/i);
    }
    const underlying = buildB3Proposals(
      [row({
        Movimentação: 'Exercício de Opção',
        Produto: 'RADL3 - RAIA DROGASIL S.A.',
        'Entrada/Saída': 'Crédito',
        Quantidade: 400,
        'Preço unitário': 20.16,
        'Valor da Operação': 8064,
      })],
      [asset('a', 'RADL3')],
      []
    );
    expect(underlying[0].status).toBe('ignored');
    expect(underlying[0].kind).toBe('other');
  });

  it('preço unitário do arquivo prevalece sobre Valor da Operação divergente', () => {
    // Linha real COGNT720: 200 x 0,65 = 130, embora o arquivo traga 65.
    // O preço gravado é 0,65; nunca derivar 0,325 do valor divergente.
    expect(b3ProposalUnitPrice({ quantity: 200, unitPrice: 0.65, amount: 130 })).toBe(0.65);
    // Mesmo se amount ainda vier divergente, o preço do arquivo não é
    // reescrito a partir dele.
    expect(b3ProposalUnitPrice({ quantity: 200, unitPrice: 0.65, amount: 65 })).toBe(0.65);
    expect(b3ProposalUnitPrice({ quantity: 300, unitPrice: 0.31, amount: 93 })).toBe(0.31);
    // Sem preço unitário no arquivo, aí sim deriva do total.
    expect(b3ProposalUnitPrice({ quantity: 100, unitPrice: 0, amount: 85 })).toBe(0.85);
    // Provento e linha sem amount não gravam preço de referência.
    expect(
      b3ProposalUnitPrice({ kind: 'income', quantity: 100, unitPrice: 0.85, amount: 84 })
    ).toBe(0);
    expect(b3ProposalUnitPrice({ kind: 'buy', quantity: 108, unitPrice: 10, amount: 0 })).toBe(0);
  });

  it('liquidação/transferência de opção não vira compra/venda da série', () => {
    const proposals = buildB3Proposals(
      [row({ Movimentação: 'Transferência - Liquidação', 'Entrada/Saída': 'Crédito' })],
      [asset('a', 'BBAS3')],
      []
    );
    expect(proposals[0].status).toBe('ignored');
    expect(proposals[0].kind).toBe('other');
  });
});
