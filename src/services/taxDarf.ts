/**
 * Apuração mensal de IR de renda variável (DARF código 6015) — motor puro.
 *
 * Categorias: ações swing 15% (isenção se vendas de ações no mês ≤ R$ 20 mil),
 * day trade 20%, FII 20% sem isenção, ETF/BDR 15% swing / 20% day sem isenção.
 * Prejuízo acumulado compensa só dentro da mesma categoria. DARF < R$ 10
 * acumula para o mês seguinte. Cripto/exterior/renda fixa/fundos fora.
 *
 * Limitação: sem taxas; IRRF dedo-duro estimado — conferir com a nota.
 */
import {
  adjustModeOf,
  corporateQuantityDelta,
  sortOperations,
  toIsoDate,
  type Investment,
  type InvestmentOperation,
} from './investments';

export type TaxCategory = 'stock_swing' | 'day_trade' | 'fii' | 'etf_bdr_swing';
export const TAX_CATEGORY_LABEL: Record<TaxCategory, string> = {
  stock_swing: 'Ações (swing)',
  day_trade: 'Day trade',
  fii: 'FII',
  etf_bdr_swing: 'ETF/BDR (swing)',
};
export const TAX_RATE: Record<TaxCategory, number> = {
  stock_swing: 0.15,
  day_trade: 0.2,
  fii: 0.2,
  etf_bdr_swing: 0.15,
};
export const STOCK_EXEMPTION_LIMIT = 20000;
export const DARF_MINIMUM = 10;
export const DARF_CODE = '6015';

export interface TaxSale {
  date: string;
  month: string;
  ticker: string;
  category: TaxCategory;
  quantity: number;
  proceeds: number;
  cost: number;
  result: number;
  dayTrade?: boolean;
  warning?: string;
}

export interface TaxMonthCategory {
  category: TaxCategory;
  salesTotal: number;
  result: number;
  exempt: boolean;
  lossCarryIn: number;
  taxableBase: number;
  tax: number;
  lossCarryOut: number;
}

export interface TaxMonth {
  month: string; // YYYY-MM
  categories: TaxMonthCategory[];
  sales: TaxSale[];
  taxDue: number; // IR apurado no mês
  darfAccumulatedIn: number; // <R$10 vindo de meses anteriores
  darfAmount: number; // valor a pagar neste mês (0 se acumulando/isento)
  darfCarryOut: number; // <R$10 levado ao mês seguinte
  status: 'exempt' | 'below_minimum' | 'due';
  dueDate: string; // último dia útil (seg-sex) do mês seguinte, YYYY-MM-DD
}

const FIXED_INCOME_ETF = new Set(['LFTB11','LFTS11','IMAB11','B5P211','IB5M11','IDKA11','IRFM11','DEBB11','FIXA11','BLFT11','NTNS11','LFTB11']);
function assetClass(asset: Investment): 'stock' | 'fii' | 'etf_bdr' | null {
  // ETF de renda fixa: IR retido na fonte, fora do DARF 6015.
  if (FIXED_INCOME_ETF.has((asset.ticker || '').toUpperCase())) return null;
  if (asset.type === 'fii') return 'fii';
  if (asset.type === 'etf') return 'etf_bdr';
  if (asset.type === 'stock') {
    const ticker = (asset.ticker || '').toUpperCase();
    if (/(32|33|34|35|36|39)$/.test(ticker)) return 'etf_bdr'; // BDR
    if (/(11|12|13)$/.test(ticker)) return 'etf_bdr'; // unit/direito: sem isenção
    return 'stock';
  }
  return null;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

const NATIONAL_HOLIDAYS = new Set([
  '2024-01-01','2024-02-12','2024-02-13','2024-03-29','2024-04-21','2024-05-01','2024-05-30','2024-09-07','2024-10-12','2024-11-02','2024-11-15','2024-11-20','2024-12-25',
  '2025-01-01','2025-03-03','2025-03-04','2025-04-18','2025-04-21','2025-05-01','2025-06-19','2025-09-07','2025-10-12','2025-11-02','2025-11-15','2025-11-20','2025-12-25',
  '2026-01-01','2026-02-16','2026-02-17','2026-04-03','2026-04-21','2026-05-01','2026-06-04','2026-09-07','2026-10-12','2026-11-02','2026-11-15','2026-11-20','2026-12-25',
  '2027-01-01','2027-02-08','2027-02-09','2027-03-26','2027-04-21','2027-05-01','2027-05-27','2027-09-07','2027-10-12','2027-11-02','2027-11-15','2027-11-20','2027-12-25',
]);
export function darfDueDate(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)); // último dia do mês seguinte
  const fixedHoliday = (d: Date) => ['01-01','04-21','05-01','09-07','10-12','11-02','11-15','11-20','12-25','12-31']
    .includes(d.toISOString().slice(5, 10));
  while (last.getUTCDay() === 0 || last.getUTCDay() === 6 || fixedHoliday(last) ||
    NATIONAL_HOLIDAYS.has(last.toISOString().slice(0, 10))) {
    last.setUTCDate(last.getUTCDate() - 1);
  }
  return last.toISOString().slice(0, 10);
}

/** Apura todos os meses do histórico, do primeiro ao último com venda tributável. */
export function computeTaxMonths(
  assets: Investment[],
  operations: InvestmentOperation[]
): TaxMonth[] {
  const byAsset = new Map<string, InvestmentOperation[]>();
  for (const op of operations) {
    const list = byAsset.get(op.investmentId) || [];
    list.push(op);
    byAsset.set(op.investmentId, list);
  }

  const sales: TaxSale[] = [];

  for (const asset of assets) {
    const cls = assetClass(asset);
    if (!cls) continue;
    const ticker = (asset.ticker || asset.name || '').toUpperCase();
    const ops = sortOperations(byAsset.get(asset.id) || []);
    let quantity = 0;
    let totalCost = 0;
    const avg = () => (quantity > 1e-9 ? totalCost / quantity : 0);

    // Agrupa compras/vendas por dia para casar day trade.
    let i = 0;
    while (i < ops.length) {
      const op = ops[i];
      const date = toIsoDate(op.date);
      if (!date) { i++; continue; }
      if (op.type === 'income') { i++; continue; }
      if (op.type === 'corporate') {
        // Bonificação: custo fiscal é o valor atribuído em ata (amount, se
        // informado); sem ele, limitação explícita na tela.
        if (op.corporateKind === 'bonus' && Number(op.amount) > 0) totalCost += Number(op.amount);
        quantity = Math.max(0, quantity + corporateQuantityDelta(op));
        if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
        i++; continue;
      }
      if (op.type === 'adjust') {
        const q = Math.max(0, Number(op.quantity) || 0);
        if (adjustModeOf(op) === 'initial') {
          quantity = q;
          totalCost = Math.max(0, Number(op.amount) || 0);
        } else {
          const pm = avg() || Math.max(0, Number(op.unitPrice) || 0);
          if (q > 0) quantity = q;
          totalCost = quantity * pm;
        }
        i++; continue;
      }
      // buy/sell: junta o dia inteiro
      const dayOps: InvestmentOperation[] = [];
      while (i < ops.length && toIsoDate(ops[i].date) === date &&
        (ops[i].type === 'buy' || ops[i].type === 'sell')) {
        dayOps.push(ops[i]); i++;
      }
      let buyQty = 0, buyAmt = 0, sellQty = 0, sellAmt = 0;
      for (const d of dayOps) {
        const q = Math.max(0, Number(d.quantity) || 0);
        const amt = Math.abs(Number(d.amount) || 0) || q * Math.max(0, Number(d.unitPrice) || 0);
        if (d.type === 'buy') { buyQty += q; buyAmt += amt; }
        else { sellQty += q; sellAmt += amt; }
      }
      const month = date.slice(0, 7);
      const dayQty = Math.min(buyQty, sellQty);
      if (dayQty > 1e-9) {
        const proceeds = sellQty > 0 ? (sellAmt * dayQty) / sellQty : 0;
        const cost = buyQty > 0 ? (buyAmt * dayQty) / buyQty : 0;
        sales.push({ date, month, ticker, category: cls === 'fii' ? 'fii' : 'day_trade', dayTrade: true, quantity: dayQty, proceeds: round2(proceeds), cost: round2(cost), result: round2(proceeds - cost) });
      }
      const swingSellQty = sellQty - dayQty;
      const swingBuyQty = buyQty - dayQty;
      const swingBuyAmt = buyQty > 0 ? (buyAmt * swingBuyQty) / buyQty : 0;
      const swingSellAmt = sellQty > 0 ? (sellAmt * swingSellQty) / sellQty : 0;
      if (swingSellQty > 1e-9) {
        const category: TaxCategory = cls === 'fii' ? 'fii' : cls === 'etf_bdr' ? 'etf_bdr_swing' : 'stock_swing';
        const pm = avg();
        const cost = swingSellQty * pm;
        sales.push({ date, month, ticker, category, warning: swingSellQty > quantity + 1e-9 ? 'venda maior que a posição registrada (custo pode estar incompleto)' : undefined, quantity: swingSellQty, proceeds: round2(swingSellAmt), cost: round2(cost), result: round2(swingSellAmt - cost) });
        quantity = Math.max(0, quantity - swingSellQty);
        totalCost = quantity * pm;
        if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
      }
      if (swingBuyQty > 1e-9) {
        totalCost += swingBuyAmt;
        quantity += swingBuyQty;
      }
    }
  }

  sales.sort((a, b) => a.date.localeCompare(b.date));
  if (sales.length === 0) return [];

  const months: string[] = [];
  const first = sales[0].month;
  const last = sales[sales.length - 1].month;
  let [y, m] = first.split('-').map(Number);
  while (`${y}-${String(m).padStart(2, '0')}` <= last) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }

  // Três caixas de prejuízo (IN 1.585): comum (ações+ETF+BDR swing),
  // day trade só day trade, FII fechada.
  const lossPool: Record<'common' | 'day' | 'fii', number> = { common: 0, day: 0, fii: 0 };
  const poolOf = (c: TaxCategory) => (c === 'day_trade' ? 'day' : c === 'fii' ? 'fii' : 'common') as 'common' | 'day' | 'fii';
  const irrfPool: Record<'common' | 'day' | 'fii', number> = { common: 0, day: 0, fii: 0 };
  let darfCarry = 0;
  const result: TaxMonth[] = [];

  for (const month of months) {
    const monthSales = sales.filter((s) => s.month === month);
    const stockSalesTotal = monthSales
      .filter((s) => s.category === 'stock_swing')
      .reduce((sum, s) => sum + s.proceeds, 0);
    const categories: TaxMonthCategory[] = [];
    let taxDue = 0;
    // IRRF dedo-duro estimado (sem nota): comum/FII 0,005% da venda com
    // dispensa se soma do mês ≤ R$ 1; day 1% do resultado líquido do dia.
    const irrfMonth: Record<string, number> = { common: 0, fii: 0 };
    const dayNet = new Map<string, number>();
    for (const sale of monthSales) {
      if (sale.dayTrade) {
        dayNet.set(sale.date, (dayNet.get(sale.date) || 0) + sale.result);
      } else {
        const pool = poolOf(sale.category);
        irrfMonth[pool] = (irrfMonth[pool] || 0) + sale.proceeds * 0.00005;
      }
    }
    for (const pool of ['common', 'fii'] as const) {
      if (irrfMonth[pool] > 1) irrfPool[pool] = round2(irrfPool[pool] + irrfMonth[pool]);
    }
    for (const [date, net] of dayNet) {
      if (net <= 0) continue;
      const fiiDay = monthSales.some((s) => s.date === date && s.dayTrade && s.category === 'fii');
      const pool = fiiDay ? 'fii' : 'day';
      irrfPool[pool] = round2(irrfPool[pool] + net * 0.01);
    }
    const poolResult: Record<string, number> = { common: 0, day: 0, fii: 0 };
    const poolTaxable: Record<string, number> = { common: 0, day: 0, fii: 0 };
    for (const category of Object.keys(TAX_RATE) as TaxCategory[]) {
      const catSales = monthSales.filter((s) => s.category === category);
      const catResult = round2(catSales.reduce((sum, s) => sum + s.result, 0));
      const exempt = category === 'stock_swing' && stockSalesTotal <= STOCK_EXEMPTION_LIMIT && catResult > 0;
      // Lucro isento fora da base; prejuízo em mês isento ENTRA na caixa comum.
      if (!exempt) poolResult[poolOf(category)] = round2(poolResult[poolOf(category)] + catResult);
      categories.push({
        category,
        salesTotal: round2(catSales.reduce((sum, s) => sum + s.proceeds, 0)),
        result: catResult, exempt,
        lossCarryIn: 0, taxableBase: 0, tax: 0, lossCarryOut: 0,
      });
    }
    for (const pool of ['common', 'day', 'fii'] as const) {
      const res = poolResult[pool];
      const lossIn = lossPool[pool];
      let base = 0;
      if (res < 0) lossPool[pool] = round2(lossIn - res);
      else if (res > 0) {
        base = Math.max(0, round2(res - lossIn));
        lossPool[pool] = Math.max(0, round2(lossIn - res));
      }
      poolTaxable[pool] = base;
      const rate = pool === 'common' ? 0.15 : 0.2;
      let tax = round2(base * rate);
      const irrfUsed = Math.min(irrfPool[pool], tax);
      irrfPool[pool] = round2(irrfPool[pool] - irrfUsed);
      tax = round2(tax - irrfUsed);
      taxDue = round2(taxDue + tax);
      const firstCat = categories.find((c) => poolOf(c.category) === pool)!;
      firstCat.lossCarryIn = lossIn;
      firstCat.taxableBase = base;
      firstCat.tax = tax;
      firstCat.lossCarryOut = lossPool[pool];
    }
    // Saldo de IRRF day trade expira em dezembro.
    if (month.endsWith('-12')) irrfPool.day = 0;
    const accumulatedIn = darfCarry;
    const total = round2(taxDue + accumulatedIn);
    let darfAmount = 0;
    let status: TaxMonth['status'];
    if (total <= 0) { status = 'exempt'; darfCarry = 0; }
    else if (total < DARF_MINIMUM) { status = 'below_minimum'; darfCarry = total; }
    else { status = 'due'; darfAmount = total; darfCarry = 0; }
    result.push({
      month, categories, sales: monthSales, taxDue,
      darfAccumulatedIn: accumulatedIn, darfAmount,
      darfCarryOut: darfCarry, status, dueDate: darfDueDate(month),
    });
  }
  return result;
}
