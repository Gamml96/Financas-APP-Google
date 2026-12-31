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
 * Taxas de corretagem estimadas por corretora (Ajustes, sem vigência —
 * a configuração atual vale para todo o histórico): compra capitaliza no
 * custo (reconhecida na venda, na proporção vendida), venda deduz do
 * resultado, opção deduz as duas pernas no mês do encerramento/vencimento
 * (pó: abertura + perna do vencimento), exercício deduz abertura + taxa
 * de exercício no mês do exercício, pela corretora da opção/liquidação
 * — nunca alocada aos lotes históricos da ação nem capitalizada no
 * custo médio (compra por exercício reconhece as duas no mês, como
 * resultado negativo da categoria exercício), day trade deduz as duas pernas na caixa
 * day. Operação partida (day/swing/exercício) rateia a taxa fixa pela
 * quantidade; a taxa de exercício é por liquidação da ação (tabela
 * clássica sobre o volume total exercido nela), fatiada entre as
 * séries alocadas. A exibição das taxas capitalizadas segue o custo
 * médio (fração da posição vendida), não FIFO, para reconciliar com
 * o custo da venda. Sem corretora na operação (ou corretora fora da
 * configuração): taxa zero com aviso no mês do reconhecimento.
 *
 * Limitação: só corretagem configurada (emolumentos/liquidação/ISS da
 * nota fora); IRRF é estimado — conferir com a nota.
 */
import { analyzeDerivatives } from './derivatives';
import {
  exerciseFeeAllocationsForSettlement,
  feeAllocationFor,
  type BrokerFeeAllocation,
  type BrokerFeeConfig,
  type TaxOpeningLoss,
} from './brokerFees';

export type { BrokerFeeAllocation, BrokerFeeConfig, TaxOpeningLoss };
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
  /** Taxas estimadas deduzidas neste resultado (compra via custo + venda). */
  fees: number;
  feeAllocations: BrokerFeeAllocation[];
  warning?: string;
}

export interface TaxMonthBrokerFees {
  brokerId: string | null;
  brokerName: string;
  amount: number;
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
  /** Taxas estimadas reconhecidas no mês, por corretora. */
  brokerFees: TaxMonthBrokerFees[];
  totalFees: number;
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
  brokerId: string | null;
  operationId: string;
  /** Quantidade total da operação original (rateio da taxa fixa). */
  totalQuantity: number;
  /** Porção exercida segregada: nunca day trade, mês do exercício */
  exercised?: boolean;
  exerciseCode?: string;
  /** Exercício: taxa do exercício + taxa da perna de abertura da opção. */
  exerciseFeeAllocations?: BrokerFeeAllocation[];
}

function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/**
 * Apura todos os meses do histórico, do primeiro ao último com venda
 * tributável ou aviso (ex.: pó provisório). `todayIso` decide o pó
 * provisório (janela de liquidação); padrão hoje.
 */
export function computeTaxMonths(
  assets: Investment[],
  operations: InvestmentOperation[],
  todayIso?: string,
  brokerFees: BrokerFeeConfig[] = [],
  openingLoss: TaxOpeningLoss | null = null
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
  // Taxas reconhecidas por mês (exibição por corretora + avisos).
  const feeAllocationsByMonth = new Map<string, BrokerFeeAllocation[]>();
  const addFeeAllocations = (date: string, allocations: BrokerFeeAllocation[]) => {
    if (allocations.length === 0) return;
    const month = date.slice(0, 7);
    const list = feeAllocationsByMonth.get(month) || [];
    list.push(...allocations);
    feeAllocationsByMonth.set(month, list);
  };
  const feesOf = (allocations: BrokerFeeAllocation[]) =>
    round2(allocations.reduce((sum, allocation) => sum + allocation.amount, 0));

  for (const asset of assets) {
    const assetOps = byAsset.get(asset.id) || [];
    // Derivativos ligados ao papel (ou card próprio sem base): eventos de
    // encerramento/pó entram na apuração; exercício segrega a ação abaixo.
    const derivativeAnalysis = analyzeDerivatives(assetOps, todayIso, brokerFees);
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
      // Opção: as duas pernas deduzem no mês do encerramento/vencimento
      // (day trade de opção: as duas pernas na caixa day, mesmo mês).
      addFeeAllocations(event.date, event.feeAllocations);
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
        fees: event.fees,
        feeAllocations: event.feeAllocations,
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
    // Taxas de compra capitalizadas no custo médio: vender uma fração
    // da posição reconhece a mesma fração de TODAS as taxas ainda no
    // custo (não FIFO — o custo da venda é preço médio, então a taxa
    // exibida/reconhecida precisa reconciliar com ele, inclusive na
    // divisão por corretora). `displayed` = já exibida no mês do
    // exercício (compra por exercício), não exibir de novo.
    interface CostFeeEntry {
      allocations: BrokerFeeAllocation[];
      displayed: boolean;
    }
    const costFeePool: CostFeeEntry[] = [];
    const pushCostFees = (allocations: BrokerFeeAllocation[], displayed: boolean) => {
      if (allocations.length > 0) costFeePool.push({ allocations, displayed });
    };
    const consumeCostFees = (
      sellQuantity: number
    ): { allocations: BrokerFeeAllocation[]; toDisplay: BrokerFeeAllocation[] } => {
      const allocations: BrokerFeeAllocation[] = [];
      const toDisplay: BrokerFeeAllocation[] = [];
      // Fração da posição atual (antes da venda) que está saindo.
      const fraction =
        quantity > 1e-9 ? Math.min(1, Math.max(0, sellQuantity / quantity)) : 1;
      for (const entry of costFeePool) {
        const taken: BrokerFeeAllocation[] = [];
        entry.allocations = entry.allocations.map((allocation) => {
          const amount = round2(allocation.amount * fraction);
          taken.push({ ...allocation, amount });
          return { ...allocation, amount: round2(allocation.amount - amount) };
        });
        allocations.push(...taken);
        if (!entry.displayed) toDisplay.push(...taken);
      }
      for (let idx = costFeePool.length - 1; idx >= 0; idx--) {
        costFeePool[idx].allocations = costFeePool[idx].allocations.filter(
          (allocation) => allocation.amount > 0 || allocation.missingBroker || allocation.unknownBroker
        );
        if (costFeePool[idx].allocations.length === 0) costFeePool.splice(idx, 1);
      }
      if (fraction >= 1) costFeePool.length = 0;
      return { allocations, toDisplay };
    };
    // Ajuste de conferência mantém o preço médio: a taxa ainda no
    // custo escala na mesma proporção da quantidade corrigida.
    // Split/bonificação/grupamento não mexem no valor da taxa (só
    // espalham pelas novas quantidades via fração da posição).
    const scaleCostFeePool = (oldQuantity: number, newQuantity: number) => {
      if (oldQuantity <= 1e-9) {
        if (newQuantity <= 1e-9) costFeePool.length = 0;
        return;
      }
      const ratio = Math.max(0, newQuantity) / oldQuantity;
      for (const entry of costFeePool) {
        entry.allocations = entry.allocations.map((allocation) => ({
          ...allocation,
          amount: round2(allocation.amount * ratio),
        }));
      }
    };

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
          // Split/bonificação/grupamento: valor total da taxa no custo
          // preservado (espalha pela nova quantidade na fração vendida).
          if (quantity <= 1e-9) { quantity = 0; totalCost = 0; costFeePool.length = 0; }
        } else {
          const q = Math.max(0, Number(op.quantity) || 0);
          if (adjustModeOf(op) === 'initial') {
            quantity = q;
            totalCost = Math.max(0, Number(op.amount) || 0);
            costFeePool.length = 0;
          } else {
            const pm = avg() || Math.max(0, Number(op.unitPrice) || 0);
            const oldQuantity = quantity;
            if (q > 0) quantity = q;
            totalCost = quantity * pm;
            // Conferência mantém preço médio: taxa no custo escala junto.
            scaleCostFeePool(oldQuantity, quantity);
          }
        }
        i++; continue;
      }
      // buy/sell: segrega exercício e junta o dia na fila efetiva.
      const q = Math.max(0, Number(op.quantity) || 0);
      const amt = Math.abs(Number(op.amount) || 0) || q * Math.max(0, Number(op.unitPrice) || 0);
      const opAllocations = allocations.get(op.id) || [];
      const opType: 'buy' | 'sell' = op.type === 'sell' ? 'sell' : 'buy';
      let exercisedQty = 0;
      // Taxa de exercício é por LIQUIDAÇÃO (esta operação da ação), não
      // por alocação/série: primeiro monta as porções exercidas, depois
      // calcula uma taxa só por corretora/data de exercício sobre o
      // volume total e fatia entre as alocações pelo volume de cada uma.
      interface ExercisePortion {
        allocation: (typeof opAllocations)[number];
        allocQty: number;
        portion: number;
        ratio: number;
        openingAllocations: BrokerFeeAllocation[];
        exerciseBrokerId: string | null;
      }
      const exercisePortions: ExercisePortion[] = [];
      for (const allocation of opAllocations) {
        const allocQty = Math.min(allocation.quantity, Math.max(0, q - exercisedQty));
        if (allocQty <= 1e-9) continue;
        exercisedQty += allocQty;
        const portion = q > 0 ? (amt * allocQty) / q : 0;
        const ratio = allocation.quantity > 1e-9 ? allocQty / allocation.quantity : 0;
        // Corretora do exercício: a da opção (perna de abertura); sem
        // ela, a da liquidação da ação. Volume = valor financeiro
        // exercido (strike x quantidade, antes do ajuste do prêmio).
        const openingAllocations = allocation.feeAllocations.map((fee) => ({
          ...fee,
          amount: round2(fee.amount * ratio),
        }));
        const exerciseBrokerId =
          openingAllocations[0]?.brokerId || allocation.stockBrokerId || null;
        if (
          allocation.stockBrokerId &&
          openingAllocations[0]?.brokerId &&
          allocation.stockBrokerId !== openingAllocations[0].brokerId
        ) {
          addWarning(
            allocation.exerciseDate,
            `${allocation.code}: exercício com corretora da liquidação (${allocation.stockBrokerId}) diferente da abertura da opção (${openingAllocations[0].brokerId}); taxa de exercício estimada pela corretora da opção — confira.`
          );
        }
        exercisePortions.push({
          allocation,
          allocQty,
          portion,
          ratio,
          openingAllocations,
          exerciseBrokerId,
        });
      }
      const exerciseGroups = new Map<string, ExercisePortion[]>();
      for (const portion of exercisePortions) {
        const key = `${portion.exerciseBrokerId ?? ''}|${portion.allocation.exerciseDate}`;
        const group = exerciseGroups.get(key) || [];
        group.push(portion);
        exerciseGroups.set(key, group);
      }
      for (const group of exerciseGroups.values()) {
        const exerciseFees = exerciseFeeAllocationsForSettlement(
          brokerFees,
          group[0].exerciseBrokerId,
          group.map((portion) => portion.portion),
          op.id
        );
        group.forEach((portion, index) => {
          pushEffective({
            date: portion.allocation.exerciseDate,
            type: opType,
            quantity: portion.allocQty,
            amount: portion.portion + portion.allocation.premiumAdjustment * portion.ratio,
            brokerId: op.brokerId ?? null,
            operationId: op.id,
            totalQuantity: q,
            exercised: true,
            exerciseCode: portion.allocation.code,
            exerciseFeeAllocations: [exerciseFees[index], ...portion.openingAllocations],
          });
        });
      }
      const commonQty = q - exercisedQty;
      if (commonQty > 1e-9) {
        pushEffective({
          date,
          type: op.type,
          quantity: commonQty,
          amount: q > 0 ? (amt * commonQty) / q : amt,
          brokerId: op.brokerId ?? null,
          operationId: op.id,
          totalQuantity: q,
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
        const exerciseFees = op.exerciseFeeAllocations || [];
        if (op.type === 'buy') {
          // Compra por exercício: prêmio ajusta o custo da ação, mas as
          // taxas (abertura da opção + exercício, pela corretora da
          // opção/liquidação) deduzem no mês do exercício e NÃO
          // capitalizam no custo médio. Capitalizar fazia a taxa de um
          // exercício antigo (ex.: tabela clássica de outra corretora)
          // voltar anos depois na venda da ação, longe do myProfit.
          const fees = feesOf(exerciseFees);
          totalCost += op.amount;
          quantity += op.quantity;
          addFeeAllocations(date, exerciseFees);
          if (fees > 0) {
            sales.push({
              date, month, ticker,
              category: cls === 'fii' ? 'fii' : cls === 'etf_bdr' ? 'etf_bdr_swing' : 'exercise',
              exercised: true,
              quantity: op.quantity, proceeds: 0, cost: fees,
              result: round2(-fees),
              fees,
              feeAllocations: exerciseFees,
            });
          }
        } else {
          const category: TaxCategory =
            cls === 'fii' ? 'fii' : cls === 'etf_bdr' ? 'etf_bdr_swing' : 'exercise';
          const pm = avg();
          const cost = op.quantity * pm;
          const consumed = consumeCostFees(op.quantity);
          const feeAllocations = [...consumed.allocations, ...exerciseFees];
          addFeeAllocations(date, [...consumed.toDisplay, ...exerciseFees]);
          sales.push({
            date, month, ticker, category, exercised: true,
            quantity: op.quantity, proceeds: round2(op.amount), cost: round2(cost),
            result: round2(op.amount - cost - feesOf(exerciseFees)),
            fees: feesOf(feeAllocations),
            feeAllocations,
            warning: op.quantity > quantity + 1e-9
              ? 'venda por exercício maior que a posição registrada (custo pode estar incompleto)'
              : undefined,
          });
          quantity = Math.max(0, quantity - op.quantity);
          totalCost = quantity * pm;
          if (quantity <= 1e-9) { quantity = 0; totalCost = 0; costFeePool.length = 0; }
        }
      }
      // Day trade FIFO: primeiro lote de compra com o primeiro de venda.
      interface Lot {
        quantity: number;
        unitPrice: number;
        brokerId: string | null;
        operationId: string;
        totalQuantity: number;
      }
      const buyLots: Lot[] = [];
      const sellLots: Lot[] = [];
      for (const op of dayOps.filter((entry) => !entry.exercised)) {
        const lot: Lot = {
          quantity: op.quantity,
          unitPrice: op.quantity > 0 ? op.amount / op.quantity : 0,
          brokerId: op.brokerId,
          operationId: op.operationId,
          totalQuantity: op.totalQuantity,
        };
        if (op.type === 'buy') buyLots.push(lot);
        else sellLots.push(lot);
      }
      const lotFee = (lot: Lot, kind: 'equity' | 'day_trade', lotQuantity: number) =>
        feeAllocationFor(brokerFees, lot.brokerId, kind, {
          fraction: lot.totalQuantity > 1e-9 ? lotQuantity / lot.totalQuantity : 1,
          operationId: lot.operationId,
        });
      while (buyLots.length > 0 && sellLots.length > 0) {
        const buy = buyLots[0];
        const sell = sellLots[0];
        const dayQty = Math.min(buy.quantity, sell.quantity);
        const proceeds = sell.unitPrice * dayQty;
        const cost = buy.unitPrice * dayQty;
        if (buy.brokerId && sell.brokerId && buy.brokerId !== sell.brokerId) {
          addWarning(
            date,
            `${ticker} em ${date}: compra e venda no mesmo dia em corretoras diferentes (${buy.brokerId} x ${sell.brokerId}) tratadas como day trade — day trade exige o mesmo intermediário; confira.`
          );
        }
        // Day trade: as duas pernas pagam a taxa de day trade e deduzem
        // na caixa day (FII day: caixa FII, como o resultado).
        const feeAllocations = [lotFee(buy, 'day_trade', dayQty), lotFee(sell, 'day_trade', dayQty)];
        addFeeAllocations(date, feeAllocations);
        sales.push({
          date, month, ticker,
          category: cls === 'fii' ? 'fii' : 'day_trade', dayTrade: true,
          quantity: dayQty, proceeds: round2(proceeds), cost: round2(cost),
          result: round2(proceeds - cost - feesOf(feeAllocations)),
          fees: feesOf(feeAllocations),
          feeAllocations,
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
        // Venda swing: taxa da venda deduz; taxa da compra já está no
        // custo médio e é reconhecida na proporção vendida.
        const sellFee = lotFee(lot, 'equity', lot.quantity);
        const consumed = consumeCostFees(lot.quantity);
        const feeAllocations = [...consumed.allocations, sellFee];
        addFeeAllocations(date, [...consumed.toDisplay, sellFee]);
        sales.push({
          date, month, ticker, category,
          warning: lot.quantity > quantity + 1e-9
            ? 'venda maior que a posição registrada (custo pode estar incompleto)'
            : undefined,
          quantity: lot.quantity, proceeds: round2(proceeds), cost: round2(cost),
          result: round2(proceeds - cost - sellFee.amount),
          fees: feesOf(feeAllocations),
          feeAllocations,
        });
        quantity = Math.max(0, quantity - lot.quantity);
        totalCost = quantity * pm;
        if (quantity <= 1e-9) { quantity = 0; totalCost = 0; costFeePool.length = 0; }
      }
      for (const lot of buyLots) {
        // Compra swing: taxa capitaliza no custo (preço médio fiscal).
        const buyFee = lotFee(lot, 'equity', lot.quantity);
        totalCost += lot.unitPrice * lot.quantity + buyFee.amount;
        quantity += lot.quantity;
        pushCostFees([buyFee], false);
      }
    }
  }

  sales.sort((a, b) => a.date.localeCompare(b.date));
  // Avisos de taxa: sem corretora / corretora fora da configuração
  // entram com taxa zero — avisar no mês do reconhecimento.
  for (const [month, allocations] of feeAllocationsByMonth) {
    const missing = allocations.filter((allocation) => allocation.missingBroker).length;
    if (missing > 0) {
      addWarning(
        `${month}-01`,
        `${missing} perna(s) de operação sem corretora neste mês: taxa estimada zero. Informe a corretora na operação (e cadastre as taxas em Ajustes) para estimar.`
      );
    }
    const unknown = new Map<string, number>();
    for (const allocation of allocations) {
      if (allocation.unknownBroker && allocation.brokerId) {
        unknown.set(allocation.brokerId, (unknown.get(allocation.brokerId) || 0) + 1);
      }
    }
    for (const [brokerId, count] of unknown) {
      addWarning(
        `${month}-01`,
        `${count} perna(s) com corretora "${brokerId}" fora da configuração de Ajustes: taxa estimada zero.`
      );
    }
  }
  const warningMonths = [...warningsByMonth.keys()].sort();
  if (
    sales.length === 0 &&
    warningMonths.length === 0 &&
    premiumDayMap.size === 0 &&
    feeAllocationsByMonth.size === 0 &&
    !openingLoss
  ) return [];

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
    // Mês só com taxa reconhecida (ex.: compra por exercício) aparece.
    ...[...feeAllocationsByMonth.keys()].sort(),
    // Saldo inicial configurado aparece a partir do mês seguinte ao
    // de referência, mesmo sem venda naquele mês.
    ...(openingLoss && nextMonth(openingLoss.referenceMonth) <= (todayIso || new Date().toISOString()).slice(0, 7)
      ? [nextMonth(openingLoss.referenceMonth)]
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
  let openingLossApplied = false;
  const result: TaxMonth[] = [];

  for (const month of months) {
    // Saldo inicial declarado substitui o reconstruído pelo extrato
    // até o mês de referência (uma vez, no primeiro mês seguinte).
    if (openingLoss && !openingLossApplied && month > openingLoss.referenceMonth) {
      lossPool.common = openingLoss.common;
      lossPool.day = openingLoss.day;
      lossPool.fii = openingLoss.fii;
      // A declaração substitui a apuração até a referência inteira:
      // DARF abaixo do mínimo e crédito de IRRF reconstruídos pelo
      // extrato não vazam para o mês seguinte (cobrança em dobro).
      darfCarry = 0;
      irrfPool.common = 0;
      irrfPool.day = 0;
      irrfPool.fii = 0;
      openingLossApplied = true;
    }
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
    const monthFeeAllocations = feeAllocationsByMonth.get(month) || [];
    const brokerFeeTotals = new Map<string, TaxMonthBrokerFees>();
    for (const allocation of monthFeeAllocations) {
      const key = allocation.brokerId ?? '';
      const entry = brokerFeeTotals.get(key) || {
        brokerId: allocation.brokerId,
        brokerName: allocation.brokerName,
        amount: 0,
      };
      entry.amount = round2(entry.amount + allocation.amount);
      brokerFeeTotals.set(key, entry);
    }
    const monthBrokerFees = [...brokerFeeTotals.values()].sort(
      (a, b) => b.amount - a.amount || a.brokerName.localeCompare(b.brokerName)
    );
    result.push({
      month, categories, sales: monthSales, taxDue,
      darfAccumulatedIn: accumulatedIn, darfAmount,
      darfCarryOut: darfCarry, status, dueDate: darfDueDate(month),
      warnings: warningsByMonth.get(month) || [],
      brokerFees: monthBrokerFees,
      totalFees: feesOf(monthFeeAllocations),
    });
  }
  return result;
}
