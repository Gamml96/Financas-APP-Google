/**
 * Apuração mensal de IR de renda variável (DARF código 6015) — motor puro.
 *
 * Categorias: ações swing 15% (isenção se vendas de ações no mês ≤ R$ 20 mil),
 * day trade 20%, FII 20% sem isenção, ETF/BDR 15% swing / 20% day sem isenção.
 * Opções: resultado na caixa comum (15%, sem isenção de R$ 20 mil) no mês do
 * encerramento ou do vencimento (pó, só depois da janela de liquidação);
 * day trade de opção na caixa day trade (20%), casado FIFO. Exercício não
 * é pó: o prêmio ajusta o custo/valor de venda da ação liquidada, a porção
 * exercida é segregada da negociação comum na mesma operação, entra no mês
 * do exercício/vencimento (não no da liquidação D+2), NÃO conta na isenção
 * de R$ 20 mil nem é tributada por ela (IN 1.585 art. 59 §2º IV: 15% na
 * caixa comum), exercício + negociação no mesmo dia não é day trade
 * (art. 65 §13) e a porção exercida não sofre IRRF de 0,005%.
 * IRRF estimado de opções: day trade 1% sobre o resultado positivo do dia;
 * comum 0,005% sobre a soma algébrica positiva dos prêmios do dia, com
 * dispensa se o IRRF do dia for ≤ R$ 1; saldos compensam nos meses
 * seguintes da mesma caixa. Prejuízo acumulado compensa só dentro da mesma
 * caixa. DARF < R$ 10 acumula para o mês seguinte. Cripto/exterior/renda
 * fixa/fundos e futuros fora (futuros: limitação declarada).
 *
 * Limitação: sem taxas; IRRF é estimado — conferir com a nota.
 */
import { analyzeDerivatives } from './derivatives';
import {
  adjustModeOf,
  corporateQuantityDelta,
  sortOperations,
  toIsoDate,
  type Investment,
  type InvestmentOperation,
} from './investments';

export type TaxCategory =
  | 'stock_swing'
  | 'day_trade'
  | 'fii'
  | 'etf_bdr_swing'
  | 'option'
  | 'exercise';
export const TAX_CATEGORY_LABEL: Record<TaxCategory, string> = {
  stock_swing: 'Ações (swing)',
  day_trade: 'Day trade',
  fii: 'FII',
  etf_bdr_swing: 'ETF/BDR (swing)',
  option: 'Opções',
  exercise: 'Exercício de opção',
};
export const TAX_RATE: Record<TaxCategory, number> = {
  stock_swing: 0.15,
  day_trade: 0.2,
  fii: 0.2,
  etf_bdr_swing: 0.15,
  option: 0.15,
  exercise: 0.15,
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
  /** Resultado de opção (encerramento/pó): fora da isenção; IRRF pelos prêmios */
  derivative?: boolean;
  /** Venda por exercício: fora da isenção de 20k e do IRRF de 0,005% */
  exercised?: boolean;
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
  /** Avisos do mês (pó provisório, exercício provável/fora da janela etc.) */
  warnings: string[];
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

interface EffectiveOp {
  date: string;
  type: 'buy' | 'sell';
  quantity: number;
  amount: number;
  /** Porção exercida segregada: nunca day trade, mês do exercício */
  exercised?: boolean;
  exerciseCode?: string;
}

/**
 * Apura todos os meses do histórico, do primeiro ao último com venda
 * tributável ou aviso (ex.: pó provisório). `todayIso` decide o pó
 * provisório (janela de liquidação); padrão hoje.
 */
export function computeTaxMonths(
  assets: Investment[],
  operations: InvestmentOperation[],
  todayIso?: string
): TaxMonth[] {
  const byAsset = new Map<string, InvestmentOperation[]>();
  for (const op of operations) {
    const list = byAsset.get(op.investmentId) || [];
    list.push(op);
    byAsset.set(op.investmentId, list);
  }

  const sales: TaxSale[] = [];
  const warningsByMonth = new Map<string, string[]>();
  const addWarning = (date: string | null, message: string) => {
    if (!date) return;
    const month = date.slice(0, 7);
    const list = warningsByMonth.get(month) || [];
    if (!list.includes(message)) list.push(message);
    warningsByMonth.set(month, list);
  };
  // Prêmios de opções por dia, somando todos os cards (IRRF).
  const premiumDayMap = new Map<string, { commonPremiumNet: number; dayTradeResult: number }>();

  for (const asset of assets) {
    const assetOps = byAsset.get(asset.id) || [];
    // Derivativos ligados ao papel (ou card próprio sem base): eventos de
    // encerramento/pó entram na apuração; exercício segrega a ação abaixo.
    const derivativeAnalysis = analyzeDerivatives(assetOps, todayIso);
    for (const warning of derivativeAnalysis.warningDetails) {
      addWarning(warning.date, warning.message);
    }
    for (const series of derivativeAnalysis.series) {
      for (const warning of series.warningDetails) {
        addWarning(warning.date, warning.message);
      }
    }
    for (const day of derivativeAnalysis.premiumDays) {
      const entry = premiumDayMap.get(day.date) || { commonPremiumNet: 0, dayTradeResult: 0 };
      entry.commonPremiumNet = round2(entry.commonPremiumNet + day.commonPremiumNet);
      entry.dayTradeResult = round2(entry.dayTradeResult + day.dayTradeResult);
      premiumDayMap.set(day.date, entry);
    }
    const seriesWarnings = new Map(
      derivativeAnalysis.series.map((series) => [
        `${series.code}|${series.expiry}`,
        series.warnings.join(' '),
      ])
    );
    for (const event of derivativeAnalysis.events) {
      sales.push({
        date: event.date,
        month: event.date.slice(0, 7),
        ticker: event.code,
        category: event.dayTrade ? 'day_trade' : 'option',
        dayTrade: event.dayTrade || undefined,
        derivative: true,
        quantity: event.quantity,
        proceeds: event.proceeds,
        cost: event.cost,
        result: event.result,
        warning: seriesWarnings.get(`${event.code}|${event.expiry}`) || undefined,
      });
    }
    const cls = assetClass(asset);
    if (!cls) continue;
    const ticker = (asset.ticker || asset.name || '').toUpperCase();
    const ops = sortOperations(assetOps);
    let quantity = 0;
    let totalCost = 0;
    const avg = () => (quantity > 1e-9 ? totalCost / quantity : 0);

    // Operações efetivas: a porção exercida de cada liquidação vira
    // operação própria na data do exercício (prêmio ajustando o valor);
    // o restante comum fica na data da liquidação. Assim o exercício
    // não soma na isenção de 20k, não casa day trade com negociação do
    // mesmo dia e entra no mês certo, mesmo misturado numa operação só.
    const allocations = derivativeAnalysis.stockExerciseAllocations;
    const effectiveByDate = new Map<string, EffectiveOp[]>();
    const pushEffective = (op: EffectiveOp) => {
      const list = effectiveByDate.get(op.date) || [];
      list.push(op);
      effectiveByDate.set(op.date, list);
    };

    let i = 0;
    while (i < ops.length) {
      const op = ops[i];
      const date = toIsoDate(op.date);
      if (!date) { i++; continue; }
      if (op.type === 'income' || op.type === 'derivative') { i++; continue; }
      if (op.type === 'corporate' || op.type === 'adjust') {
        // Eventos que mexem na posição entram na ordem, mas as operações
        // efetivas de dias anteriores precisam ser processadas antes.
        flushEffectiveBefore(date);
        if (op.type === 'corporate') {
          // Bonificação: custo fiscal é o valor atribuído em ata (amount,
          // se informado); sem ele, limitação explícita na tela.
          if (op.corporateKind === 'bonus' && Number(op.amount) > 0) totalCost += Number(op.amount);
          quantity = Math.max(0, quantity + corporateQuantityDelta(op));
          if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
        } else {
          const q = Math.max(0, Number(op.quantity) || 0);
          if (adjustModeOf(op) === 'initial') {
            quantity = q;
            totalCost = Math.max(0, Number(op.amount) || 0);
          } else {
            const pm = avg() || Math.max(0, Number(op.unitPrice) || 0);
            if (q > 0) quantity = q;
            totalCost = quantity * pm;
          }
        }
        i++; continue;
      }
      // buy/sell: segrega exercício e junta o dia na fila efetiva.
      const q = Math.max(0, Number(op.quantity) || 0);
      const amt = Math.abs(Number(op.amount) || 0) || q * Math.max(0, Number(op.unitPrice) || 0);
      const opAllocations = allocations.get(op.id) || [];
      let exercisedQty = 0;
      for (const allocation of opAllocations) {
        const allocQty = Math.min(allocation.quantity, Math.max(0, q - exercisedQty));
        if (allocQty <= 1e-9) continue;
        exercisedQty += allocQty;
        const portion = q > 0 ? (amt * allocQty) / q : 0;
        pushEffective({
          date: allocation.exerciseDate,
          type: op.type,
          quantity: allocQty,
          amount: portion + allocation.premiumAdjustment * (allocQty / allocation.quantity),
          exercised: true,
          exerciseCode: allocation.code,
        });
      }
      const commonQty = q - exercisedQty;
      if (commonQty > 1e-9) {
        pushEffective({
          date,
          type: op.type,
          quantity: commonQty,
          amount: q > 0 ? (amt * commonQty) / q : amt,
        });
      }
      i++;
    }
    flushEffectiveBefore('9999-12-31');

    function flushEffectiveBefore(limitDate: string) {
      for (const date of [...effectiveByDate.keys()].sort()) {
        if (date >= limitDate) break;
        const dayOps = effectiveByDate.get(date) || [];
        effectiveByDate.delete(date);
        processDay(date, dayOps);
      }
    }

    function processDay(date: string, dayOps: EffectiveOp[]) {
      const month = date.slice(0, 7);
      // Exercício primeiro (posição/custo do dia), sem casar day trade:
      // exercício + negociação no mesmo dia não é day trade (art. 65 §13).
      for (const op of dayOps.filter((entry) => entry.exercised)) {
        if (op.type === 'buy') {
          totalCost += op.amount;
          quantity += op.quantity;
        } else {
          const category: TaxCategory =
            cls === 'fii' ? 'fii' : cls === 'etf_bdr' ? 'etf_bdr_swing' : 'exercise';
          const pm = avg();
          const cost = op.quantity * pm;
          sales.push({
            date, month, ticker, category, exercised: true,
            quantity: op.quantity, proceeds: round2(op.amount), cost: round2(cost),
            result: round2(op.amount - cost),
            warning: op.quantity > quantity + 1e-9
              ? 'venda por exercício maior que a posição registrada (custo pode estar incompleto)'
              : undefined,
          });
          quantity = Math.max(0, quantity - op.quantity);
          totalCost = quantity * pm;
          if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
        }
      }
      // Day trade FIFO: primeiro lote de compra com o primeiro de venda.
      interface Lot { quantity: number; unitPrice: number }
      const buyLots: Lot[] = [];
      const sellLots: Lot[] = [];
      for (const op of dayOps.filter((entry) => !entry.exercised)) {
        const lot = {
          quantity: op.quantity,
          unitPrice: op.quantity > 0 ? op.amount / op.quantity : 0,
        };
        if (op.type === 'buy') buyLots.push(lot);
        else sellLots.push(lot);
      }
      while (buyLots.length > 0 && sellLots.length > 0) {
        const buy = buyLots[0];
        const sell = sellLots[0];
        const dayQty = Math.min(buy.quantity, sell.quantity);
        const proceeds = sell.unitPrice * dayQty;
        const cost = buy.unitPrice * dayQty;
        sales.push({
          date, month, ticker,
          category: cls === 'fii' ? 'fii' : 'day_trade', dayTrade: true,
          quantity: dayQty, proceeds: round2(proceeds), cost: round2(cost),
          result: round2(proceeds - cost),
        });
        buy.quantity -= dayQty;
        sell.quantity -= dayQty;
        if (buy.quantity <= 1e-9) buyLots.shift();
        if (sell.quantity <= 1e-9) sellLots.shift();
      }
      // Swing: vendas restantes pelo custo médio anterior ao dia, depois
      // compras restantes entram na posição.
      for (const lot of sellLots) {
        const category: TaxCategory =
          cls === 'fii' ? 'fii' : cls === 'etf_bdr' ? 'etf_bdr_swing' : 'stock_swing';
        const pm = avg();
        const cost = lot.quantity * pm;
        const proceeds = lot.unitPrice * lot.quantity;
        sales.push({
          date, month, ticker, category,
          warning: lot.quantity > quantity + 1e-9
            ? 'venda maior que a posição registrada (custo pode estar incompleto)'
            : undefined,
          quantity: lot.quantity, proceeds: round2(proceeds), cost: round2(cost),
          result: round2(proceeds - cost),
        });
        quantity = Math.max(0, quantity - lot.quantity);
        totalCost = quantity * pm;
        if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
      }
      for (const lot of buyLots) {
        totalCost += lot.unitPrice * lot.quantity;
        quantity += lot.quantity;
      }
    }
  }

  sales.sort((a, b) => a.date.localeCompare(b.date));
  const warningMonths = [...warningsByMonth.keys()].sort();
  if (sales.length === 0 && warningMonths.length === 0 && premiumDayMap.size === 0) return [];

  const premiumMonths = [...premiumDayMap.keys()].map((date) => date.slice(0, 7)).sort();
  const monthCandidates = [
    ...(sales.length > 0 ? [sales[0].month, sales[sales.length - 1].month] : []),
    // IRRF de prêmio pode cair em mês anterior ao resultado (lançamento
    // em outubro, pó em novembro): o saldo precisa entrar na apuração.
    ...(premiumMonths.length > 0
      ? [premiumMonths[0], premiumMonths[premiumMonths.length - 1]]
      : []),
    ...(warningMonths.length > 0
      ? [warningMonths[0], warningMonths[warningMonths.length - 1]]
      : []),
  ].sort();
  const months: string[] = [];
  const first = monthCandidates[0];
  const last = monthCandidates[monthCandidates.length - 1];
  let [y, m] = first.split('-').map(Number);
  while (`${y}-${String(m).padStart(2, '0')}` <= last) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }

  // Três caixas de prejuízo (IN 1.585): comum (ações+ETF+BDR swing,
  // opções e exercício), day trade só day trade, FII fechada.
  const lossPool: Record<'common' | 'day' | 'fii', number> = { common: 0, day: 0, fii: 0 };
  const poolOf = (c: TaxCategory) => (c === 'day_trade' ? 'day' : c === 'fii' ? 'fii' : 'common') as 'common' | 'day' | 'fii';
  const irrfPool: Record<'common' | 'day' | 'fii', number> = { common: 0, day: 0, fii: 0 };
  let darfCarry = 0;
  const result: TaxMonth[] = [];

  for (const month of months) {
    const monthSales = sales.filter((s) => s.month === month);
    // Isenção de 20k: só vendas comuns de ações. Venda por exercício não
    // soma no limite nem é isenta (art. 59 §2º IV).
    const stockSalesTotal = monthSales
      .filter((s) => s.category === 'stock_swing' && !s.exercised)
      .reduce((sum, s) => sum + s.proceeds, 0);
    const categories: TaxMonthCategory[] = [];
    let taxDue = 0;
    // IRRF dedo-duro estimado (sem nota): comum/FII 0,005% da venda com
    // dispensa se soma do mês ≤ R$ 1; day 1% do resultado líquido do dia.
    // Opções: day 1% do resultado do dia (somado ao day trade do dia);
    // comum 0,005% da soma algébrica positiva dos prêmios do dia, com
    // dispensa se o IRRF do dia for ≤ R$ 1. Exercício: sem IRRF.
    const irrfMonth: Record<string, number> = { common: 0, fii: 0 };
    const dayNet = new Map<string, number>();
    for (const sale of monthSales) {
      if (sale.derivative) continue; // IRRF de opção vem dos prêmios, abaixo
      if (sale.dayTrade) {
        dayNet.set(sale.date, (dayNet.get(sale.date) || 0) + sale.result);
      } else if (!sale.exercised) {
        const pool = poolOf(sale.category);
        irrfMonth[pool] = (irrfMonth[pool] || 0) + sale.proceeds * 0.00005;
      }
    }
    for (const [date, premium] of premiumDayMap) {
      if (!date.startsWith(month)) continue;
      if (premium.dayTradeResult !== 0) {
        dayNet.set(date, (dayNet.get(date) || 0) + premium.dayTradeResult);
      }
      if (premium.commonPremiumNet > 0) {
        const irrfDay = premium.commonPremiumNet * 0.00005;
        if (irrfDay > 1) irrfPool.common = round2(irrfPool.common + irrfDay);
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
      const rate = pool === 'common' ? 0.15 : 0.2;
      let tax = round2(base * rate);
      const irrfUsed = Math.min(irrfPool[pool], tax);
      irrfPool[pool] = round2(irrfPool[pool] - irrfUsed);
      tax = round2(tax - irrfUsed);
      taxDue = round2(taxDue + tax);
      // Base/IR da caixa rateados entre as categorias positivas da caixa
      // (ações swing + opções + exercício dividem a comum); saldo de
      // prejuízo numa só.
      const poolCats = categories.filter((c) => poolOf(c.category) === pool);
      const positiveCats = poolCats.filter((c) => !c.exempt && c.result > 0);
      const positiveTotal = positiveCats.reduce((sum, c) => sum + c.result, 0);
      for (const cat of positiveCats) {
        cat.taxableBase = round2((base * cat.result) / positiveTotal);
        cat.tax = round2((tax * cat.result) / positiveTotal);
      }
      const carryCat =
        positiveCats[0] || poolCats.find((c) => c.result !== 0) || poolCats[0];
      carryCat.lossCarryIn = lossIn;
      carryCat.lossCarryOut = lossPool[pool];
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
      warnings: warningsByMonth.get(month) || [],
    });
  }
  return result;
}
