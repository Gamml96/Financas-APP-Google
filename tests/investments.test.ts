import { describe, expect, it } from 'vitest';
import {
  computeAssetMetrics,
  computePosition,
  parseDecimalInput,
  summarizePortfolio,
  type Investment,
  type InvestmentOperation,
} from '../src/services/investments';

// Ativos e operações sintéticos — nenhum dado real da carteira.

let seq = 0;
function op(partial: Partial<InvestmentOperation>): InvestmentOperation {
  seq += 1;
  return {
    id: `op-${seq}`,
    userId: 'user-teste',
    investmentId: 'ativo-1',
    type: 'buy',
    date: '2026-01-10',
    quantity: 0,
    unitPrice: 0,
    amount: 0,
    createdAt: `2026-01-10T12:00:${String(seq).padStart(2, '0')}`,
    ...partial,
  };
}

const ACAO: Investment = { id: 'ativo-1', userId: 'user-teste', name: 'ACAO EXEMPLO', ticker: 'EXEM3', type: 'stock' };

describe('computePosition — preço médio ponderado', () => {
  it('compras recalculam quantidade, preço médio e investido', () => {
    const position = computePosition(ACAO, [
      op({ date: '2026-01-10', quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ date: '2026-02-10', quantity: 100, unitPrice: 12, amount: 1200 }),
    ]);
    expect(position.quantity).toBe(200);
    expect(position.averagePrice).toBeCloseTo(11);
    expect(position.invested).toBeCloseTo(2200);
    expect(position.realizedGain).toBe(0);
  });

  it('venda mantém o preço médio e apura o resultado realizado', () => {
    const position = computePosition(ACAO, [
      op({ date: '2026-01-10', quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ date: '2026-02-10', quantity: 100, unitPrice: 12, amount: 1200 }),
      op({ date: '2026-03-10', type: 'sell', quantity: 50, unitPrice: 15, amount: 750 }),
    ]);
    expect(position.quantity).toBe(150);
    expect(position.averagePrice).toBeCloseTo(11);
    expect(position.invested).toBeCloseTo(1650);
    expect(position.realizedGain).toBeCloseTo(200); // (15 - 11) x 50
  });

  it('vender tudo zera quantidade, custo e preço médio', () => {
    const position = computePosition(ACAO, [
      op({ quantity: 10, unitPrice: 10, amount: 100 }),
      op({ date: '2026-02-10', type: 'sell', quantity: 10, unitPrice: 8, amount: 80 }),
    ]);
    expect(position.quantity).toBe(0);
    expect(position.invested).toBe(0);
    expect(position.averagePrice).toBe(0);
    expect(position.realizedGain).toBeCloseTo(-20);
  });

  it('operações fora de ordem são ordenadas por data', () => {
    const position = computePosition(ACAO, [
      op({ date: '2026-02-10', quantity: 100, unitPrice: 12, amount: 1200 }),
      op({ date: '2026-01-10', quantity: 100, unitPrice: 10, amount: 1000 }),
    ]);
    expect(position.averagePrice).toBeCloseTo(11);
    expect(position.operations[0].date).toBe('2026-01-10');
  });

  it('ajuste inicial reancora quantidade e custo', () => {
    const position = computePosition(ACAO, [
      op({ type: 'adjust', adjustMode: 'initial', quantity: 40, amount: 800 }),
    ]);
    expect(position.quantity).toBe(40);
    expect(position.invested).toBe(800);
    expect(position.averagePrice).toBeCloseTo(20);
  });

  it('ajuste de conferência corrige a quantidade mantendo o preço médio', () => {
    const position = computePosition(ACAO, [
      op({ quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ date: '2026-02-10', type: 'adjust', adjustMode: 'reconcile', quantity: 90, amount: 950 }),
    ]);
    expect(position.quantity).toBe(90);
    expect(position.averagePrice).toBeCloseTo(10);
    expect(position.invested).toBeCloseTo(900);
  });
});

describe('computePosition — fundo por cotas e renda fixa', () => {
  it('fundo com cotas usa o mesmo preço médio sobre as cotas', () => {
    const fundo: Investment = { id: 'fundo-1', userId: 'user-teste', name: 'FUNDO EXEMPLO', type: 'fund' };
    const position = computePosition(fundo, [
      op({ investmentId: 'fundo-1', quantity: 100, unitPrice: 2, amount: 200 }),
      op({ investmentId: 'fundo-1', date: '2026-02-10', quantity: 100, unitPrice: 3, amount: 300 }),
    ]);
    expect(position.fundQuotaMode).toBe(true);
    expect(position.quantity).toBe(200);
    expect(position.averagePrice).toBeCloseTo(2.5);
    expect(position.invested).toBeCloseTo(500);
  });

  it('renda fixa soma aportes e subtrai resgates', () => {
    const cdb: Investment = { id: 'cdb-1', userId: 'user-teste', name: 'CDB EXEMPLO', type: 'fixed_income' };
    const position = computePosition(cdb, [
      op({ investmentId: 'cdb-1', amount: 1000 }),
      op({ investmentId: 'cdb-1', date: '2026-02-10', amount: 500 }),
      op({ investmentId: 'cdb-1', date: '2026-03-10', type: 'sell', amount: 300 }),
    ]);
    expect(position.invested).toBe(1200);
    expect(position.quantity).toBe(0);
  });
});

describe('computeAssetMetrics e summarizePortfolio', () => {
  it('valor atual e P&L a partir do preço de mercado', () => {
    const metrics = computeAssetMetrics(
      ACAO,
      [
        op({ quantity: 100, unitPrice: 10, amount: 1000 }),
        op({ date: '2026-02-10', quantity: 100, unitPrice: 12, amount: 1200 }),
        op({ date: '2026-03-10', type: 'sell', quantity: 50, unitPrice: 15, amount: 750 }),
      ],
      13
    );
    expect(metrics.currentValue).toBeCloseTo(1950); // 150 x 13
    expect(metrics.invested).toBeCloseTo(1650);
    expect(metrics.pnl).toBeCloseTo(300);
    expect(metrics.pnlPct).toBeCloseTo((300 / 1650) * 100);
    expect(metrics.hasMarketPrice).toBe(true);
  });

  it('sem cotação, usa o preço médio como valor atual (P&L zero)', () => {
    const metrics = computeAssetMetrics(ACAO, [op({ quantity: 10, unitPrice: 10, amount: 100 })], null);
    expect(metrics.hasMarketPrice).toBe(false);
    expect(metrics.currentValue).toBeCloseTo(100);
    expect(metrics.pnl).toBeCloseTo(0);
  });

  it('resumo da carteira soma totais e participação por tipo', () => {
    const fii: Investment = { id: 'fii-1', userId: 'user-teste', name: 'FII EXEMPLO', ticker: 'EXEM11', type: 'fii' };
    const metricsAcao = computeAssetMetrics(ACAO, [op({ quantity: 100, unitPrice: 10, amount: 1000 })], 12);
    const metricsFii = computeAssetMetrics(
      fii,
      [op({ investmentId: 'fii-1', quantity: 10, unitPrice: 100, amount: 1000 })],
      80
    );
    const summary = summarizePortfolio(
      [ACAO, fii],
      new Map([
        [ACAO.id, metricsAcao],
        [fii.id, metricsFii],
      ])
    );
    expect(summary.invested).toBeCloseTo(2000);
    expect(summary.currentValue).toBeCloseTo(2000); // 1200 + 800
    expect(summary.pnl).toBeCloseTo(0);
    const byType = Object.fromEntries(summary.byType.map((entry) => [entry.type, entry]));
    expect(byType.stock.share).toBeCloseTo(60);
    expect(byType.fii.share).toBeCloseTo(40);
    expect(byType.fii.pnl).toBeCloseTo(-200);
  });
});

describe('parseDecimalInput', () => {
  it('aceita vírgula decimal e milhar brasileiro', () => {
    expect(parseDecimalInput('1.234,56')).toBeCloseTo(1234.56);
    expect(parseDecimalInput('42,5')).toBeCloseTo(42.5);
    expect(parseDecimalInput(10)).toBe(10);
    expect(parseDecimalInput('')).toBeNaN();
    expect(parseDecimalInput(null)).toBeNaN();
  });
});

describe('computePosition — evento corporativo', () => {
  it('bonificação soma quantidade preservando custo e preço médio cai', () => {
    const p = computePosition(ACAO, [
      op({ quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ type: 'corporate', corporateKind: 'bonus', date: '2026-02-10', quantity: 10, unitPrice: 0, amount: 0 }),
    ]);
    expect(p.quantity).toBe(110);
    expect(p.invested).toBeCloseTo(1000);
    expect(p.averagePrice).toBeCloseTo(1000 / 110);
  });
  it('bonificação com custo de ata soma ao custo total e ao preço médio', () => {
    const p = computePosition(ACAO, [
      op({ quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ type: 'corporate', corporateKind: 'bonus', date: '2026-02-10', quantity: 5, unitPrice: 6.52, amount: 32.6 }),
    ]);
    expect(p.quantity).toBe(105);
    expect(p.invested).toBeCloseTo(1032.6);
    expect(p.averagePrice).toBeCloseTo(1032.6 / 105);
  });
  it('split e grupamento ajustam quantidade sem mexer no custo', () => {
    const p = computePosition(ACAO, [
      op({ quantity: 100, unitPrice: 10, amount: 1000 }),
      op({ type: 'corporate', corporateKind: 'split', date: '2026-02-10', quantity: 100, unitPrice: 0, amount: 0 }),
      op({ type: 'corporate', corporateKind: 'reverse_split', date: '2026-03-10', quantity: 180, unitPrice: 0, amount: 0 }),
    ]);
    expect(p.quantity).toBe(20);
    expect(p.invested).toBeCloseTo(1000);
    expect(p.averagePrice).toBeCloseTo(50);
  });
});
