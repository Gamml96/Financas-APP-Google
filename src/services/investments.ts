/**
 * Modelo e cálculos puros do módulo de investimentos.
 *
 * - Renda variável (ações, FIIs, ETFs): posição calculada a partir das
 *   operações de compra/venda pelo método do preço médio ponderado.
 * - Fundos e renda fixa: acompanhamento por aportes/resgates (valor líquido
 *   investido) + valor atual informado manualmente pelo usuário.
 */

import type { FixedIncomeConfig, FixedIncomeQuotaEstimate } from './fixedIncome';
import {
  analyzeDerivatives,
  type DerivativeKind,
  type DerivativeSide,
  type DerivativeSummary,
  type OptionType,
} from './derivatives';
import {
  computeTesouroCurve,
  isValidContractedRate,
  isValidTesouroBondRef,
  type TesouroBondRef,
  type TesouroCurve,
  type TesouroCurveIndices,
  type TesouroLot,
} from './tesouro';

export type { TesouroCurve, TesouroLot };

export type { TesouroBondRef };

export type { DerivativeKind, DerivativeSide, DerivativeSummary, OptionType };

export type InvestmentType = 'stock' | 'fii' | 'etf' | 'fund' | 'fixed_income';
/** Tipos que a tela sabe renderizar; fora disto é dado inválido (cache descarta). */
export const INVESTMENT_TYPES: InvestmentType[] = [
  'stock',
  'fii',
  'etf',
  'fund',
  'fixed_income',
];
export type InvestmentOperationType =
  | 'buy'
  | 'sell'
  | 'adjust'
  | 'income'
  | 'corporate'
  | 'derivative';
export const INVESTMENT_OPERATION_TYPES: InvestmentOperationType[] = [
  'buy',
  'sell',
  'adjust',
  'income',
  'corporate',
  'derivative',
];
/** Origem do lançamento: importado do extrato da B3 ou lançado manualmente. */
export type OperationSource = 'b3' | 'manual';
export const OPERATION_SOURCES: OperationSource[] = ['b3', 'manual'];

/**
 * Origem efetiva da operação, sem migração: campo `source` explícito manda;
 * operação antiga da reconstrução (externalId `recon2026-*`) ou da
 * importação B3 (id determinístico `b3-*`) conta como B3; o resto, manual.
 */
export function operationSource(operation: {
  id?: string | null;
  source?: OperationSource | null;
  externalId?: string | null;
}): OperationSource {
  if (operation.source === 'b3' || operation.source === 'manual') return operation.source;
  if (operation.externalId?.startsWith('recon2026-')) return 'b3';
  if (operation.id?.startsWith('b3-')) return 'b3';
  return 'manual';
}


/** Evento corporativo (`corporate`): split/grupamento preservam custo; bonificação pode somar custo de ata. */
export type CorporateKind = 'bonus' | 'split' | 'reverse_split';
export const CORPORATE_KINDS: CorporateKind[] = ['bonus', 'split', 'reverse_split'];
export const CORPORATE_KIND_LABEL: Record<CorporateKind, string> = {
  bonus: 'Bonificação em ativos',
  split: 'Desdobramento (split)',
  reverse_split: 'Grupamento (inplit)',
};

/** Tipo do provento recebido (operação `income`): não é aporte nem venda. */
export type IncomeKind =
  | 'dividend'
  | 'jcp'
  | 'fund_income'
  | 'interest'
  | 'lending'
  | 'reimbursement'
  | 'other';

export const INCOME_KINDS: IncomeKind[] = [
  'dividend',
  'jcp',
  'fund_income',
  'interest',
  'lending',
  'reimbursement',
  'other',
];
export const INCOME_KIND_LABEL: Record<IncomeKind, string> = {
  dividend: 'Dividendo',
  jcp: 'Juros sobre capital próprio',
  fund_income: 'Rendimento',
  interest: 'Juros',
  lending: 'Empréstimo de ativos',
  reimbursement: 'Reembolso de proventos',
  other: 'Provento',
};

/**
 * Modo do ajuste de posição:
 * - `reconcile`: conferência. Corrige a quantidade para o que a corretora mostra
 *   e mantém o preço médio (o custo acompanha a nova quantidade).
 * - `initial`: posição inicial. Reancora quantidade e custo, e o preço médio passa
 *   a ser `valor / quantidade` (usado para histórico antigo ou desdobramento).
 */
export type InvestmentAdjustMode = 'reconcile' | 'initial';
export const INVESTMENT_ADJUST_MODES: InvestmentAdjustMode[] = ['reconcile', 'initial'];

export interface Investment {
  id: string;
  userId: string;
  name: string;
  /** Apelido opcional; sem ele o nome é automático (ticker/produto) */
  nickname?: string | null;
  ticker?: string;
  type: InvestmentType;
  /** Valor atual total (R$) para fundos e renda fixa — usado como fallback/override manual */
  manualValue?: number;
  manualValueAt?: unknown;
  /** CNPJ da classe do fundo (14 dígitos, sem máscara) */
  fundCnpj?: string;
  /** ID da subclasse de cotas, quando o fundo tiver mais de uma */
  fundSubclass?: string;
  /** Configuração de rentabilidade da renda fixa (pré ou pós-fixada) */
  fixedIncome?: FixedIncomeConfig;
  /** Título do Tesouro Direto (fase 1), quando a renda fixa é Tesouro */
  tesouro?: TesouroBondRef | null;
  notes?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  /** Tombstone de exclusão (sincronização por watermark); fora da tela/cache */
  deletedAt?: unknown;
}

export interface InvestmentOperation {
  id: string;
  userId: string;
  investmentId: string;
  type: InvestmentOperationType;
  date: unknown;
  /** Quantidade de unidades/cotas (fundos: cotas convertidas pela cota da data) */
  quantity: number;
  /** Preço por unidade/cota (fundos: valor da cota usado na conversão) */
  unitPrice: number;
  /** Valor total da operação em R$ */
  amount: number;
  /** Data-base da cota/PU usada na conversão (fundos/Tesouro), YYYY-MM-DD */
  quotaDate?: string;
  /** Tesouro: taxa contratada da compra em % a.a. (Selic: ágio/deságio) */
  contractedRate?: number | null;
  /** Ajuste: 'reconcile' (conferência) ou 'initial' (posição inicial). Só em type='adjust' */
  adjustMode?: InvestmentAdjustMode;
  /** Ajuste: quanto a posição em R$ foi corrigida em relação à estimativa do app */
  correctionValue?: number;
  /** Ajuste: quantas unidades/cotas foram corrigidas */
  correctionQuantity?: number;
  /** Provento: tipo do rendimento recebido. Só em type='income' */
  incomeKind?: IncomeKind | null;
  /** Evento corporativo: tipo. Só em type='corporate'; quantity é o delta (bônus/split somam, grupamento subtrai). Em bonus, amount/unitPrice são o custo fiscal de ata (opcional). */
  corporateKind?: CorporateKind | null;
  /** Derivativo: só 'option' por enquanto (futuros fora). Só em type='derivative' */
  derivativeKind?: DerivativeKind | null;
  /** Derivativo: código da série (ex.: BBASK219). Só em type='derivative' */
  derivativeCode?: string | null;
  /** Derivativo: compra ou venda (lançamento) da opção. Só em type='derivative' */
  derivativeSide?: DerivativeSide | null;
  /** Derivativo: call ou put (derivado da letra do código). Só em type='derivative' */
  optionType?: OptionType | null;
  /** Derivativo: vencimento efetivo calculado (YYYY-MM-DD). Só em type='derivative' */
  derivativeExpiry?: string | null;
  /** Derivativo: prefixo do ativo-base (ex.: BBAS). Só em type='derivative' */
  derivativeUnderlying?: string | null;
  /** Liquidação da ação: flag manual do código da série exercida nela */
  derivativeExerciseCode?: string | null;
  /**
   * Corretora da operação (id de `userSettings.brokerFees`), para estimar
   * a taxa no IR/DARF. Só compra/venda de ação/ETF/FII e opção; ausente/
   * null = sem corretora (taxa estimada zero, com aviso no DARF).
   */
  brokerId?: string | null;
  /** Origem do lançamento; ausente em operação antiga (ver operationSource) */
  source?: OperationSource | null;
  externalId?: string | null;
  createdAt?: unknown;
  /** Última escrita da operação (toda criação/edição grava; legado pode não ter) */
  updatedAt?: unknown;
  /** Tombstone de exclusão (sincronização por watermark); fora da tela/cache */
  deletedAt?: unknown;
}

export const INVESTMENT_TYPE_ORDER: InvestmentType[] = ['stock', 'fii', 'etf', 'fund', 'fixed_income'];

export const INVESTMENT_TYPE_INFO: Record<
  InvestmentType,
  {
    label: string;
    plural: string;
    hasTicker: boolean;
    usesQuotes: boolean;
    buyLabel: string;
    sellLabel: string;
    chipClass: string;
    barClass: string;
  }
> = {
  stock: {
    label: 'Ação',
    plural: 'Ações',
    hasTicker: true,
    usesQuotes: true,
    buyLabel: 'Comprar',
    sellLabel: 'Vender',
    chipClass: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300',
    barClass: 'bg-indigo-500',
  },
  fii: {
    label: 'FII',
    plural: 'Fundos Imobiliários',
    hasTicker: true,
    usesQuotes: true,
    buyLabel: 'Comprar',
    sellLabel: 'Vender',
    chipClass: 'bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
    barClass: 'bg-sky-500',
  },
  etf: {
    label: 'ETF',
    plural: 'ETFs',
    hasTicker: true,
    usesQuotes: true,
    buyLabel: 'Comprar',
    sellLabel: 'Vender',
    chipClass: 'bg-violet-50 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300',
    barClass: 'bg-violet-500',
  },
  fund: {
    label: 'Fundo',
    plural: 'Fundos de Investimento',
    hasTicker: false,
    usesQuotes: false,
    buyLabel: 'Aportar',
    sellLabel: 'Resgatar',
    chipClass: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    barClass: 'bg-amber-500',
  },
  fixed_income: {
    label: 'Renda Fixa',
    plural: 'Renda Fixa',
    hasTicker: false,
    usesQuotes: false,
    buyLabel: 'Aportar',
    sellLabel: 'Resgatar',
    chipClass: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    barClass: 'bg-emerald-500',
  },
};

export function isTickerInvestment(type: InvestmentType): boolean {
  return INVESTMENT_TYPE_INFO[type]?.usesQuotes ?? false;
}

/** Converte Timestamp do Firestore / Date / string em Date (sem quebrar). */
export function toDate(value: unknown): Date {
  if (!value) return new Date(0);
  if (value instanceof Date) return value;
  if (typeof value === 'object') {
    const ts = value as { toDate?: unknown; seconds?: unknown; nanoseconds?: unknown };
    if (typeof ts.toDate === 'function') return (ts.toDate as () => Date)();
    // Forma revivida do cache local ({seconds, nanoseconds}): mantém a
    // precisão de milissegundos para ordenação por createdAt não empatar.
    // Forma corrompida (seconds fracionário/fora de faixa) vira epoch em
    // vez de Invalid Date, que contaminaria ordenações com NaN.
    if (typeof ts.seconds === 'number' && Number.isInteger(ts.seconds)) {
      const nanos =
        typeof ts.nanoseconds === 'number' &&
        Number.isInteger(ts.nanoseconds) &&
        ts.nanoseconds >= 0 &&
        ts.nanoseconds < 1_000_000_000
          ? ts.nanoseconds
          : 0;
      const date = new Date(ts.seconds * 1000 + Math.floor(nanos / 1_000_000));
      return Number.isNaN(date.getTime()) ? new Date(0) : date;
    }
  }
  const parsed = new Date(value as string | number);
  return isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

/** Data local no formato YYYY-MM-DD (para input type="date"). */
export function toIsoDate(value: unknown): string {
  const d = toDate(value);
  if (!d.getTime()) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Converte YYYY-MM-DD em Date local (meio-dia evita virada de dia por fuso). */
export function fromIsoDate(iso: string): Date {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return new Date();
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

export function todayIsoDate(): string {
  return toIsoDate(new Date());
}

/** Lê número digitado em padrão brasileiro ("1.234,56") ou simples ("1234.56"). */
export function parseDecimalInput(value: string | number | null | undefined): number {
  if (typeof value === 'number') return value;
  const cleaned = String(value ?? '')
    .replace(/[R$\s]/g, '')
    .trim();
  if (!cleaned) return NaN;
  if (cleaned.includes(',')) {
    return Number(cleaned.replace(/\./g, '').replace(',', '.'));
  }
  return Number(cleaned);
}

export function formatQuantity(value: number): string {
  if (!isFinite(value)) return '0';
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 8 }).format(value);
}

export function formatPercent(value: number): string {
  if (!isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

export interface PositionAnchor {
  /** Data do ajuste (YYYY-MM-DD) */
  date: string;
  /** Valor da posição informado na conferência (R$) */
  value: number;
  /** Quantidade/cotas informadas ou derivadas (0 quando o ajuste só corrigiu valor) */
  quantity: number;
  /** Modo do ajuste que originou esta âncora */
  mode: InvestmentAdjustMode;
}

export interface InvestmentPosition {
  /** Quantidade atual de unidades/cotas (renda variável e fundos por cota) */
  quantity: number;
  /** Preço médio ponderado por unidade/cota */
  averagePrice: number;
  /** Custo de aquisição da posição aberta ou valor líquido aportado */
  invested: number;
  /** Resultado já realizado em vendas/resgates */
  realizedGain: number;
  /** Operações ordenadas por data crescente */
  operations: InvestmentOperation[];
  /** true quando a posição de fundo foi calculada por cotas */
  fundQuotaMode?: boolean;
  /** true quando a posição é Tesouro Direto (quantidade de títulos) */
  tesouroMode?: boolean;
  /** Lotes de compra do Tesouro com taxa contratada (restante após resgates) */
  tesouroLots?: TesouroLot[];
  /** Ajuste de posição mais recente que ainda vale (ignora ajustes de data futura) */
  anchor?: PositionAnchor | null;
}

export function sortOperations(operations: InvestmentOperation[]): InvestmentOperation[] {
  return [...operations].sort((a, b) => {
    const dateDiff = toDate(a.date).getTime() - toDate(b.date).getTime();
    if (dateDiff !== 0) return dateDiff;
    return toDate(a.createdAt).getTime() - toDate(b.createdAt).getTime();
  });
}

export function adjustModeOf(operation: InvestmentOperation): InvestmentAdjustMode {
  return operation.adjustMode === 'initial' ? 'initial' : 'reconcile';
}

/** Delta de quantidade de um evento corporativo (grupamento subtrai). */
export function corporateQuantityDelta(operation: InvestmentOperation): number {
  const qty = Math.abs(Number(operation.quantity) || 0);
  return operation.corporateKind === 'reverse_split' ? -qty : qty;
}

/** Custo fiscal de ata da bonificação (amount manda; unitPrice deriva). */
export function corporateBonusCost(operation: InvestmentOperation): number {
  if (operation.type !== 'corporate' || operation.corporateKind !== 'bonus') return 0;
  const amount = Math.max(0, Number(operation.amount) || 0);
  if (amount > 0) return amount;
  return Math.max(0, Number(operation.quantity) || 0) * Math.max(0, Number(operation.unitPrice) || 0);
}

/** Aplica evento corporativo; bonificação soma custo de ata, split/grupamento preservam custo. */
function applyCorporate(state: { quantity: number; totalCost: number; averagePrice: number }, operation: InvestmentOperation): void {
  state.totalCost += corporateBonusCost(operation);
  state.quantity = Math.max(0, state.quantity + corporateQuantityDelta(operation));
  if (state.quantity <= 1e-9) { state.quantity = 0; state.totalCost = 0; state.averagePrice = 0; return; }
  state.averagePrice = state.totalCost / state.quantity;
}

/**
 * Ajuste de posição mais recente (até `throughIso`, inclusive). Retorna também o
 * índice da operação para que os fluxos posteriores sejam aplicados normalmente.
 */
export function findLatestAnchor(
  sortedOperations: InvestmentOperation[],
  throughIso?: string | null
): { operation: InvestmentOperation; index: number; anchor: PositionAnchor } | null {
  let found: { operation: InvestmentOperation; index: number; anchor: PositionAnchor } | null = null;
  sortedOperations.forEach((operation, index) => {
    if (operation.type !== 'adjust') return;
    const date = toIsoDate(operation.date);
    if (!date) return;
    if (throughIso && date > throughIso) return;
    found = {
      operation,
      index,
      anchor: {
        date,
        value: Math.max(0, Number(operation.amount) || 0),
        quantity: Math.max(0, Number(operation.quantity) || 0),
        mode: adjustModeOf(operation),
      },
    };
  });
  return found;
}

/** Ajustes acumulam quanto o app precisou corrigir a posição do usuário. */
export function sumAdjustCorrections(operations: InvestmentOperation[]): {
  value: number;
  quantity: number;
  count: number;
} {
  let value = 0;
  let quantity = 0;
  let count = 0;
  for (const op of operations) {
    if (op.type !== 'adjust') continue;
    count++;
    value += Number(op.correctionValue) || 0;
    quantity += Number(op.correctionQuantity) || 0;
  }
  return { value, quantity, count };
}

/** Aplica um ajuste de posição ao estado (quantidade/custo/preço médio). */
function applyAdjust(state: {
  quantity: number;
  totalCost: number;
  averagePrice: number;
}, operation: InvestmentOperation): void {
  const mode = adjustModeOf(operation);
  const opQuantity = Math.max(0, Number(operation.quantity) || 0);
  const opAmount = Math.max(0, Number(operation.amount) || 0);
  const opUnitPrice = Math.max(0, Number(operation.unitPrice) || 0);

  if (mode === 'initial') {
    state.quantity = opQuantity;
    state.totalCost = opAmount;
    state.averagePrice = opQuantity > 0 ? opAmount / opQuantity : 0;
    return;
  }

  // Conferência: mantém o preço médio e ajusta a quantidade para o que a
  // corretora mostra. Sem preço médio ainda, usa o preço unitário do ajuste.
  if (state.averagePrice <= 0 && opUnitPrice > 0) state.averagePrice = opUnitPrice;
  if (opQuantity > 0) state.quantity = opQuantity;
  state.totalCost = state.quantity * state.averagePrice;
}

/**
 * Preço médio ponderado:
 * - Compra: soma o custo e recalcula a média (custo total / quantidade total).
 * - Venda: baixa a quantidade vendida mantendo o preço médio e apura o
 *   resultado realizado = (preço da venda - preço médio) × quantidade vendida.
 */
export function computePosition(asset: Investment, operations: InvestmentOperation[]): InvestmentPosition {
  const sorted = sortOperations(operations);

  // Fundo com operações convertidas em cotas: mesma lógica do preço médio,
  // mas o custo é o valor em R$ aportado e a quantidade são as cotas.
  const nonAdjust = sorted.filter((op) => op.type === 'buy' || op.type === 'sell');
  const allOpsHaveQuotas =
    nonAdjust.length > 0 &&
    nonAdjust.every((op) => Number(op.quantity) > 0 && Number(op.unitPrice) > 0);

  const tesouroMode = asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro);
  if (tesouroMode || (asset.type === 'fund' && allOpsHaveQuotas)) {
    let quantity = 0;
    let totalCost = 0;
    let averageCost = 0;
    let realizedGain = 0;
    // Lotes do Tesouro com taxa contratada: resgate baixa proporcionalmente
    // de todos os lotes (sem FIFO), mantendo a curva coerente com a posição.
    let tesouroLots: TesouroLot[] = [];
    const scaleLots = (factor: number) => {
      tesouroLots = tesouroLots
        .map((lot) => ({ ...lot, quantity: lot.quantity * factor, amount: lot.amount * factor }))
        .filter((lot) => lot.quantity > 1e-9);
    };

    for (const op of sorted) {
      const opQuantity = Math.max(0, Number(op.quantity) || 0);
      const amount = Math.abs(Number(op.amount) || 0);
      const opUnitPrice = Math.max(0, Number(op.unitPrice) || 0);

      if (op.type === 'adjust') {
        const quantityBefore = quantity;
        const state = { quantity, totalCost, averagePrice: averageCost };
        applyAdjust(state, op);
        quantity = state.quantity;
        totalCost = state.totalCost;
        averageCost = state.averagePrice;
        if (tesouroMode) {
          if (adjustModeOf(op) === 'initial') {
            tesouroLots =
              isValidContractedRate(op.contractedRate) && quantity > 0 && totalCost > 0
                ? [
                    {
                      date: toIsoDate(op.date),
                      quantity,
                      amount: totalCost,
                      contractedRate: op.contractedRate,
                    },
                  ]
                : [];
          } else if (quantityBefore > 0) {
            scaleLots(quantity / quantityBefore);
          } else if (
            isValidContractedRate(op.contractedRate) &&
            quantity > 0 &&
            totalCost > 0
          ) {
            tesouroLots = [
              {
                date: toIsoDate(op.date),
                quantity,
                amount: totalCost,
                contractedRate: op.contractedRate,
              },
            ];
          }
        }
        continue;
      }

      if (op.type === 'income' || op.type === 'derivative') continue; // provento/derivativo não mexe na posição
      if (op.type === 'corporate') {
        const state = { quantity, totalCost, averagePrice: averageCost };
        applyCorporate(state, op);
        quantity = state.quantity; totalCost = state.totalCost; averageCost = state.averagePrice;
        continue;
      }

      if (op.type === 'sell') {
        const quantityBefore = quantity;
        const soldQuantity = Math.min(opQuantity, quantity);
        const proceeds = opQuantity > 0 ? amount * (soldQuantity / opQuantity) : 0;
        realizedGain += proceeds - soldQuantity * averageCost;
        quantity -= soldQuantity;
        if (quantity <= 1e-9) {
          quantity = 0;
          totalCost = 0;
          averageCost = 0;
          tesouroLots = [];
        } else {
          totalCost = quantity * averageCost;
          if (tesouroMode && quantityBefore > 0) scaleLots(quantity / quantityBefore);
        }
      } else {
        const cost = amount > 0 ? amount : opQuantity * opUnitPrice;
        totalCost += cost;
        quantity += opQuantity;
        averageCost = quantity > 0 ? totalCost / quantity : 0;
        if (tesouroMode && isValidContractedRate(op.contractedRate) && opQuantity > 0 && cost > 0) {
          tesouroLots.push({
            date: toIsoDate(op.date),
            quantity: opQuantity,
            amount: cost,
            contractedRate: op.contractedRate,
          });
        }
      }
    }

    return {
      quantity,
      averagePrice: averageCost,
      invested: totalCost,
      realizedGain,
      operations: sorted,
      fundQuotaMode: !tesouroMode,
      tesouroMode,
      tesouroLots: tesouroMode ? tesouroLots : undefined,
      anchor: findLatestAnchor(sorted)?.anchor ?? null,
    };
  }

  if (!isTickerInvestment(asset.type)) {
    let invested = 0;
    for (const op of sorted) {
      if (op.type === 'adjust') {
        invested = Math.max(0, Number(op.amount) || 0);
        continue;
      }
      if (op.type === 'income' || op.type === 'corporate' || op.type === 'derivative') continue; // provento/evento/derivativo não é aporte
      const amount = Math.abs(Number(op.amount) || 0);
      invested += op.type === 'sell' ? -amount : amount;
    }
    return {
      quantity: 0,
      averagePrice: 0,
      invested,
      realizedGain: 0,
      operations: sorted,
      fundQuotaMode: false,
      anchor: findLatestAnchor(sorted)?.anchor ?? null,
    };
  }

  let quantity = 0;
  let totalCost = 0;
  let averagePrice = 0;
  let realizedGain = 0;
  // Exercício de opção: o prêmio ajusta o custo da compra ou o valor da
  // venda da ação liquidada (a operação de derivativo em si não mexe na
  // quantidade nem no preço médio).
  const exerciseAdjustments = analyzeDerivatives(sorted).stockAdjustments;

  for (const op of sorted) {
    const opQuantity = Math.max(0, Number(op.quantity) || 0);
    const opPrice = Math.max(0, Number(op.unitPrice) || 0);

    if (op.type === 'adjust') {
      const state = { quantity, totalCost, averagePrice };
      applyAdjust(state, op);
      quantity = state.quantity;
      totalCost = state.totalCost;
      averagePrice = state.averagePrice;
      continue;
    }

    if (op.type === 'income' || op.type === 'derivative') continue; // provento/derivativo não mexe na posição
    if (op.type === 'corporate') {
      const state = { quantity, totalCost, averagePrice };
      applyCorporate(state, op);
      quantity = state.quantity; totalCost = state.totalCost; averagePrice = state.averagePrice;
      continue;
    }
    const opAmount = opQuantity * opPrice;

    if (op.type === 'sell') {
      const soldQuantity = Math.min(opQuantity, quantity);
      const exerciseAdjustment =
        opQuantity > 0 ? (exerciseAdjustments.get(op.id) || 0) * (soldQuantity / opQuantity) : 0;
      realizedGain += (opPrice - averagePrice) * soldQuantity + exerciseAdjustment;
      quantity -= soldQuantity;
      if (quantity <= 1e-9) {
        quantity = 0;
        totalCost = 0;
        averagePrice = 0;
      } else {
        totalCost = quantity * averagePrice;
      }
    } else {
      totalCost += opAmount + (exerciseAdjustments.get(op.id) || 0);
      quantity += opQuantity;
      averagePrice = quantity > 0 ? totalCost / quantity : 0;
    }
  }

  return {
    quantity,
    averagePrice,
    invested: totalCost,
    realizedGain,
    operations: sorted,
    anchor: findLatestAnchor(sorted)?.anchor ?? null,
  };
}

export type AssetValueSource =
  | 'market'
  | 'fund_quota'
  | 'tesouro_market'
  | 'fixed_estimate'
  | 'manual'
  | 'invested';

export interface AssetMetrics {
  position: InvestmentPosition;
  quantity: number;
  averagePrice: number;
  /** Preço de mercado (ou último preço/cota disponível) por unidade */
  currentPrice: number;
  /** true quando existe cotação de mercado ou cota de fundo válida */
  hasMarketPrice: boolean;
  invested: number;
  currentValue: number;
  pnl: number;
  pnlPct: number;
  realizedGain: number;
  /** Proventos recebidos no ano corrente (R$) */
  incomeYear: number;
  /** Proventos recebidos desde sempre (R$) */
  incomeTotal: number;
  /** Yield on cost: proventos do ano / custo da posição aberta (%) */
  yieldOnCostPct: number | null;
  /** Derivativos (opções) ligados ao papel; null sem nenhuma série */
  derivatives: DerivativeSummary | null;
  /** Valor atual informado manualmente (fundo sem cota / renda fixa) */
  manualValue: number | null;
  /** Origem do valor atual exibido */
  valueSource: AssetValueSource;
  /** Estimativa automática de renda fixa (antes de override manual) */
  estimatedValue: number | null;
  /** Data-base da cota do fundo (YYYY-MM-DD) */
  referenceDate: string | null;
  /** Cotas calculadas de renda fixa (cota virtual base R$ 1,00) */
  fixedIncomeQuotas?: FixedIncomeQuotaEstimate | null;
  /** Curva × mercado do Tesouro (null sem taxa contratada em toda a posição) */
  tesouroCurve?: TesouroCurve | null;
  /** Ajuste de posição mais recente que vale hoje */
  lastAdjust: AdjustInfo | null;
  /** Total já corrigido por ajustes de posição (R$ e unidades/cotas) */
  adjustCorrections: { value: number; quantity: number; count: number };
}

/** Descrição do último ajuste de posição que vale hoje. */
export interface AdjustInfo extends PositionAnchor {
  correctionValue: number;
  correctionQuantity: number;
}

export function buildAdjustInfo(position: InvestmentPosition): AdjustInfo | null {
  if (!position.anchor) return null;
  const adjustOps = position.operations.filter((op) => op.type === 'adjust');
  const lastOp = adjustOps[adjustOps.length - 1];
  return {
    ...position.anchor,
    correctionValue: Number(lastOp?.correctionValue) || 0,
    correctionQuantity: Number(lastOp?.correctionQuantity) || 0,
  };
}

export interface AssetMetricsOptions {
  /** Cota mais recente do fundo (CVM) */
  fundQuota?: { quota: number; date?: string | null } | null;
  /** Estimativa automática de renda fixa */
  fixedIncomeEstimate?: number | null;
  /** Cotas calculadas de renda fixa */
  fixedIncomeQuotas?: FixedIncomeQuotaEstimate | null;
  /** PU de venda atual do Tesouro Direto (+ taxa de compra atual) */
  tesouroQuote?: { puSell: number; date?: string | null; rateBuy?: number | null } | null;
  /** Índices BCB para o valor na curva do Tesouro (IPCA/Selic) */
  tesouroIndices?: TesouroCurveIndices | null;
  /** Hoje (YYYY-MM-DD) para a curva; padrão: data local */
  todayIso?: string;
}

function readManualValue(asset: Investment): number | null {
  return typeof asset.manualValue === 'number' && isFinite(asset.manualValue) && asset.manualValue >= 0
    ? asset.manualValue
    : null;
}

/** Soma proventos recebidos (total e ano de `todayIso`). */
export function summarizeIncome(
  operations: InvestmentOperation[],
  todayIso?: string
): { incomeYear: number; incomeTotal: number } {
  const year = (todayIso || todayIsoDate()).slice(0, 4);
  let incomeYear = 0;
  let incomeTotal = 0;
  for (const op of operations) {
    if (op.type !== 'income') continue;
    const amount = Math.abs(Number(op.amount) || 0);
    incomeTotal += amount;
    if (toIsoDate(op.date).startsWith(year)) incomeYear += amount;
  }
  return { incomeYear, incomeTotal };
}

export function computeAssetMetrics(
  asset: Investment,
  operations: InvestmentOperation[],
  marketPrice?: number | null,
  options: AssetMetricsOptions = {}
): AssetMetrics {
  const position = computePosition(asset, operations);
  const income = summarizeIncome(operations, options.todayIso);
  const incomeFields = {
    incomeYear: income.incomeYear,
    incomeTotal: income.incomeTotal,
    yieldOnCostPct:
      position.invested > 0 ? (income.incomeYear / position.invested) * 100 : null,
  };
  const derivativeSummary = analyzeDerivatives(operations, options.todayIso);
  const derivativeFields = {
    derivatives: derivativeSummary.series.length > 0 ? derivativeSummary : null,
  };
  const lastAdjust = buildAdjustInfo(position);
  const adjustCorrections = sumAdjustCorrections(position.operations);

  if (isTickerInvestment(asset.type)) {
    const validMarket =
      typeof marketPrice === 'number' && isFinite(marketPrice) && marketPrice > 0 ? marketPrice : null;
    const currentPrice = validMarket ?? position.averagePrice;
    const currentValue = position.quantity * currentPrice;
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    return {
      position,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice,
      hasMarketPrice: validMarket !== null,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
      manualValue: null,
      valueSource: 'market',
      estimatedValue: null,
      referenceDate: null,
      fixedIncomeQuotas: null,
      lastAdjust,
      adjustCorrections,
    };
  }

  if (asset.type === 'fund') {
    const manual = readManualValue(asset);
    const quotaCandidate = options.fundQuota;
    const validQuota =
      quotaCandidate &&
      typeof quotaCandidate.quota === 'number' &&
      isFinite(quotaCandidate.quota) &&
      quotaCandidate.quota > 0
        ? quotaCandidate
        : null;

    if (position.fundQuotaMode) {
      if (validQuota) {
        const currentValue = position.quantity * validQuota.quota;
        const pnl = currentValue - position.invested;
        const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
        return {
          position,
          quantity: position.quantity,
          averagePrice: position.averagePrice,
          currentPrice: validQuota.quota,
          hasMarketPrice: true,
          invested: position.invested,
          currentValue,
          pnl,
          pnlPct,
          realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
          manualValue: null,
          valueSource: 'fund_quota',
          estimatedValue: null,
          referenceDate: validQuota.date || null,
          fixedIncomeQuotas: null,
          lastAdjust,
          adjustCorrections,
        };
      }
      const currentValue = manual ?? Math.max(0, position.invested);
      const pnl = currentValue - position.invested;
      const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
      return {
        position,
        quantity: position.quantity,
        averagePrice: position.averagePrice,
        currentPrice: 0,
        hasMarketPrice: false,
        invested: position.invested,
        currentValue,
        pnl,
        pnlPct,
        realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
        manualValue: manual,
        valueSource: manual !== null ? 'manual' : 'invested',
        estimatedValue: null,
        referenceDate: null,
        fixedIncomeQuotas: null,
        lastAdjust,
        adjustCorrections,
      };
    }

    // Fundo legado (operações sem cotas) ou sem operações: valor manual / aportes
    const currentValue = manual ?? Math.max(0, position.invested);
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    return {
      position,
      quantity: 0,
      averagePrice: 0,
      currentPrice: 0,
      hasMarketPrice: false,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: 0,
    ...incomeFields,
      ...derivativeFields,
      ...incomeFields,
      ...derivativeFields,
      manualValue: manual,
      valueSource: manual !== null ? 'manual' : 'invested',
      estimatedValue: null,
      referenceDate: null,
      fixedIncomeQuotas: null,
      lastAdjust,
      adjustCorrections,
    };
  }

  // Tesouro Direto: valor de mercado = títulos x PU de venda. Sem PU
  // (título vencido/fora do arquivo/fonte fora), cai para manual/investido
  // sinalizado em valueSource — nunca zero silencioso.
  if (position.tesouroMode) {
    const manual = readManualValue(asset);
    const quoteCandidate = options.tesouroQuote;
    const validQuote =
      quoteCandidate &&
      typeof quoteCandidate.puSell === 'number' &&
      isFinite(quoteCandidate.puSell) &&
      quoteCandidate.puSell > 0
        ? quoteCandidate
        : null;
    // Conversão de renda fixa genérica: operação legada só com amount
    // deixa quantity=0 com invested>0. Valor de mercado seria 0 e
    // apagaria a posição; cai para investido sinalizado até o ajuste
    // inicial informar a quantidade de títulos.
    const marketValue =
      validQuote && position.quantity > 0
        ? position.quantity * validQuote.puSell
        : null;
    const currentValue = manual ?? marketValue ?? Math.max(0, position.invested);
    const pnl = currentValue - position.invested;
    const pnlPct = position.invested > 0 ? (pnl / position.invested) * 100 : 0;
    // Curva × mercado fica dentro do card/detalhe; o valor atual e a
    // rentabilidade seguem pela marcação a mercado (PU de venda).
    const tesouroCurve =
      isValidTesouroBondRef(asset.tesouro)
        ? computeTesouroCurve({
            family: asset.tesouro.family,
            lots: position.tesouroLots || [],
            quantity: position.quantity,
            marketValue,
            currentRate:
              validQuote && typeof validQuote.rateBuy === 'number' && isFinite(validQuote.rateBuy)
                ? validQuote.rateBuy
                : null,
            indices: options.tesouroIndices,
            todayIso: options.todayIso || toIsoDate(new Date()),
          })
        : null;
    return {
      position,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice: validQuote ? validQuote.puSell : 0,
      hasMarketPrice: validQuote !== null,
      invested: position.invested,
      currentValue,
      pnl,
      pnlPct,
      realizedGain: position.realizedGain,
      ...incomeFields,
      ...derivativeFields,
      manualValue: manual,
      valueSource: manual !== null ? 'manual' : marketValue !== null ? 'tesouro_market' : 'invested',
      estimatedValue: marketValue,
      referenceDate: validQuote?.date || null,
      fixedIncomeQuotas: null,
      tesouroCurve,
      lastAdjust,
      adjustCorrections,
    };
  }

  // Renda fixa: estimativa automática (quando configurada) ou valor manual
  const manual = readManualValue(asset);
  const estimateRaw = options.fixedIncomeEstimate;
  const estimate =
    typeof estimateRaw === 'number' && isFinite(estimateRaw) && estimateRaw >= 0 ? estimateRaw : null;
  const quotaRaw = options.fixedIncomeQuotas;
  const fixedIncomeQuotas =
    quotaRaw &&
    Number.isFinite(quotaRaw.quantity) &&
    quotaRaw.quantity >= 0 &&
    Number.isFinite(quotaRaw.currentQuota) &&
    quotaRaw.currentQuota > 0
      ? quotaRaw
      : null;
  const investedBase = Math.max(0, position.invested);
  const currentValue = manual ?? estimate ?? investedBase;
  const pnl = currentValue - investedBase;
  const pnlPct = investedBase > 0 ? (pnl / investedBase) * 100 : 0;
  return {
    position,
    quantity: fixedIncomeQuotas ? fixedIncomeQuotas.quantity : 0,
    averagePrice:
      fixedIncomeQuotas && fixedIncomeQuotas.quantity > 0
        ? investedBase / fixedIncomeQuotas.quantity
        : 0,
    currentPrice: fixedIncomeQuotas ? fixedIncomeQuotas.currentQuota : 0,
    hasMarketPrice: false,
    invested: investedBase,
    currentValue,
    pnl,
    pnlPct,
    realizedGain: 0,
    ...incomeFields,
      ...derivativeFields,
    manualValue: manual,
    valueSource: manual !== null ? 'manual' : estimate !== null ? 'fixed_estimate' : 'invested',
    estimatedValue: estimate,
    referenceDate: null,
    fixedIncomeQuotas,
    lastAdjust,
    adjustCorrections,
  };
}

export interface PortfolioSummary {
  invested: number;
  currentValue: number;
  pnl: number;
  pnlPct: number;
  byType: Array<{
    type: InvestmentType;
    invested: number;
    currentValue: number;
    pnl: number;
    pnlPct: number;
    share: number;
  }>;
}

export function summarizePortfolio(
  assets: Investment[],
  metricsByAsset: Map<string, AssetMetrics>
): PortfolioSummary {
  let invested = 0;
  let currentValue = 0;
  const byTypeTotals = new Map<InvestmentType, { invested: number; currentValue: number }>();

  for (const asset of assets) {
    const metrics = metricsByAsset.get(asset.id);
    if (!metrics) continue;
    invested += metrics.invested;
    currentValue += metrics.currentValue;
    const entry = byTypeTotals.get(asset.type) || { invested: 0, currentValue: 0 };
    entry.invested += metrics.invested;
    entry.currentValue += metrics.currentValue;
    byTypeTotals.set(asset.type, entry);
  }

  const pnl = currentValue - invested;
  const pnlPct = invested > 0 ? (pnl / invested) * 100 : 0;

  const byType = INVESTMENT_TYPE_ORDER.map((type) => {
    const entry = byTypeTotals.get(type);
    if (!entry) return null;
    const typePnl = entry.currentValue - entry.invested;
    return {
      type,
      invested: entry.invested,
      currentValue: entry.currentValue,
      pnl: typePnl,
      pnlPct: entry.invested > 0 ? (typePnl / entry.invested) * 100 : 0,
      share: currentValue > 0 ? (entry.currentValue / currentValue) * 100 : 0,
    };
  }).filter(Boolean) as PortfolioSummary['byType'];

  return { invested, currentValue, pnl, pnlPct, byType };
}
