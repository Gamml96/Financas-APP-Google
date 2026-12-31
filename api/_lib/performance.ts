/**
 * Motor puro de rentabilidade histórica e evolução de patrimônio (Fase 1).
 *
 * Sem UI e sem I/O: recebe operações + séries de preço/valor já buscadas e
 * devolve séries diárias prontas para o gráfico. O cálculo roda no cliente
 * (que já carrega investimentos/operações do Firestore com a sessão do
 * usuário); o endpoint interno `api/history.ts` serve só séries públicas
 * (Yahoo/CVM) e exige a sessão do app (ID token + whitelist), para não
 * amplificar cota — nenhum dado de carteira passa por ele. Por ser interno e não
 * fazer parte da API pública v1, não entra em `public/vidi-skill.md`.
 *
 * Método: TWR diário (chain-link). Retorno do dia =
 * (valor_fim - fluxo_externo_do_dia - correção_de_ajuste) / valor_dia_anterior - 1.
 * Aporte (buy) e resgate (sell) são fluxo externo: não viram lucro/prejuízo.
 * Ajuste de posição (reconcile/initial) não é fluxo nem retorno: a variação
 * de valor causada por ele é neutralizada e o dia é sinalizado como quebra.
 *
 * Preço de VALOR e preço de RETORNO são séries separadas: `prices` é o
 * fechamento (close) e manda em patrimônio, pesos e ganho em R$;
 * `returnPrices` é o adjclose e manda só no retorno do dia (aproxima
 * retorno total com proventos reinvestidos). Provento REGISTRADO
 * (operação `income`) é retorno explícito do dia em que cai: entra no
 * numerador do TWR, não é aporte e não mexe na posição. Para não contar
 * duas vezes nem apagar o passado, quem chama segmenta `returnPrices`:
 * adjclose até o primeiro provento registrado, close depois dele
 * (segmentedReturnPrices em performanceData, com correção de split);
 * sem registro, o adjclose segue aproximando o retorno total. Ganho de
 * derivativo (operação sintética `derivative`, amount assinado = resultado
 * realizado no encerramento/vencimento) é retorno explícito igual ao
 * provento, sem virar posição: prêmio aberto não infla o patrimônio.
 * Usar adjclose como valor
 * distorceria o patrimônio histórico antes de split/provento. Sem
 * `returnPrices`, o retorno usa o próprio close (só variação de preço).
 * Posição ainda sem preço conhecido é valorizada pelo custo médio
 * (backfill), nunca a R$ 0. Fundo só em R$ (operações sem cotas, modelo
 * amount-only de computePosition) vale pelo investido com retorno 0 e
 * sinalização `amountOnly`, espelhando computeAssetMetrics.
 */

export type PerformanceAssetType = 'stock' | 'fii' | 'etf' | 'fund' | 'fixed_income';
export type PerformancePeriod = '1M' | '3M' | '6M' | '1A' | 'YTD' | 'ALL';

export interface PerformanceOperation {
  type: 'buy' | 'sell' | 'adjust' | 'income' | 'corporate' | 'derivative';
  corporateKind?: 'bonus' | 'split' | 'reverse_split' | null;
  /** YYYY-MM-DD (dia civil em America/Sao_Paulo) */
  date: string;
  quantity: number;
  amount: number;
  unitPrice?: number | null;
  adjustMode?: 'reconcile' | 'initial' | null;
}

export interface PricePoint {
  date: string;
  price: number;
}

export interface ValuePoint {
  date: string;
  value: number;
}

export interface PerformanceAssetInput {
  id: string;
  type: PerformanceAssetType;
  operations: PerformanceOperation[];
  /**
   * Série de preço unitário de VALOR: fechamento (close) do ticker ou cota
   * de fundo. Ausente, vazia ou só com pontos inválidos = ativo fora da
   * curva, sinalizado em `excluded`.
   */
  prices?: PricePoint[] | null;
  /**
   * Série de preço de RETORNO (adjclose), só para o retorno do dia.
   * Ausente = retorno pela série de valor.
   */
  returnPrices?: PricePoint[] | null;
  /**
   * Série de valor total da posição, para renda fixa: quem chama calcula
   * com a estimativa por indexador existente (`estimateFixedIncome` por dia)
   * e passa os valores. Tem precedência sobre `prices`.
   */
  values?: ValuePoint[] | null;
  /** Exclusão deliberada do chamador (ex.: fundo com subclasse ambígua): nem o fallback estimado entra. */
  forceExcluded?: boolean;
}

export interface DailyPoint {
  date: string;
  /** Patrimônio no fim do dia (R$) */
  value: number;
  /** Aportes líquidos acumulados até o dia (R$); distância p/ value = ganho */
  netContributed: number;
  /** Fluxo externo do dia: aporte positivo, resgate negativo */
  flow: number;
  /** Índice TWR base 100 no primeiro dia da série */
  index: number;
  /** Retorno TWR do dia em fração (0,01 = +1%); 0 no primeiro dia */
  dailyReturn: number;
  /** Houve ajuste de posição neste dia (quebra sinalizada, sem retorno inventado) */
  adjusted: boolean;
  /** Retorno em caixa do dia (provento + resultado de derivativo), R$ */
  cashGain?: number;
}

export interface AssetPerformance {
  id: string;
  type: PerformanceAssetType;
  /** Fora da curva (sem histórico de preço/valor) */
  excluded: boolean;
  /**
   * Fundo só em R$ (operações sem cotas, como em computePosition): vale
   * pelo investido, retorno 0 — a UI deve sinalizar que não acompanha a
   * cota. Nunca vale R$ 0 silencioso.
   */
  amountOnly?: boolean;
  /**
   * Sem série de cotação: curva estimada pelo fluxo de caixa real das
   * operações (último preço de operação conhecido entre eventos; retorno
   * do trecho exato: venda + proventos - compra). UI sinaliza estimado.
   */
  estimated?: boolean;
  /** Só retorno em caixa (card de opções sem posição/preço): valor 0, ganho no fluxo */
  cashOnly?: boolean;
  /** Primeiro dia com posição ou fluxo; null se nunca houve */
  firstDate: string | null;
  /**
   * Início confiável: data do último ajuste `initial` (reancoragem), ou
   * firstDate quando não há. Antes disso a reconstrução é aproximada.
   */
  reliableFrom: string | null;
  daily: DailyPoint[];
}

export interface PortfolioPerformance {
  daily: DailyPoint[];
  /** Rentabilidade TWR do período da série, em % */
  returnPct: number;
  /** Ganho em R$ no fim da série: value - netContributed */
  gain: number;
  excludedAssetIds: string[];
  estimatedAssetIds: string[];
  reliableFrom: string | null;
}

// ---------------------------------------------------------------------------
// Datas civis (YYYY-MM-DD, sem fuso: aritmética em UTC sobre o dia civil)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

export function isIsoDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function dayToMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function msToDay(ms: number): string {
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

export function addDays(day: string, days: number): string {
  return msToDay(dayToMs(day) + days * DAY_MS);
}

/** Todos os dias civis de `from` a `to`, inclusive. */
export function enumerateDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let ms = dayToMs(from); ms <= dayToMs(to); ms += DAY_MS) days.push(msToDay(ms));
  return days;
}

/** Início do período terminando em `endDay`; ALL devolve null (sem corte). */
export function periodStart(period: PerformancePeriod, endDay: string): string | null {
  if (period === 'ALL') return null;
  if (period === 'YTD') return `${endDay.slice(0, 4)}-01-01`;
  const months = period === '1M' ? 1 : period === '3M' ? 3 : period === '6M' ? 6 : 12;
  const [y, m, d] = endDay.split('-').map(Number);
  const total = y * 12 + (m - 1) - months;
  const year = Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  // Prende o dia ao último dia do mês destino (31/03 - 1M = 28/02).
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return msToDay(Date.UTC(year, month, Math.min(d, lastDay)));
}

// ---------------------------------------------------------------------------
// Série diária por ativo
// ---------------------------------------------------------------------------

interface RawDaily {
  date: string;
  value: number;
  netContributed: number;
  flow: number;
  dailyReturn: number;
  adjusted: boolean;
  cashGain: number;
}

function sortedOps(operations: PerformanceOperation[]): PerformanceOperation[] {
  return [...operations]
    .filter((op) => isIsoDay(op.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Reconstrói a posição diária de um ativo entre `from` e `to` (inclusive).
 * Preço do dia é forward-fill do último preço conhecido (fim de semana e
 * feriado repetem o fechamento anterior). Posição sem preço conhecido até
 * o dia (compra no sábado, série começando depois) é valorizada pelo custo
 * médio — nunca a R$ 0, que zeraria o peso do ativo e poderia zerar o
 * índice agregado. Série só com pontos inválidos vira `excluded`.
 */
export function buildAssetPerformance(
  asset: PerformanceAssetInput,
  from: string,
  to: string
): AssetPerformance {
  const ops = sortedOps(asset.operations);
  const firstDate = ops.length > 0 ? ops[0].date : null;
  let reliableFrom = firstDate;
  for (const op of ops) {
    if (op.type === 'adjust' && op.adjustMode === 'initial') reliableFrom = op.date;
  }

  const validPrices = (points?: PricePoint[] | null) => {
    const map = new Map<string, number>();
    for (const point of points || []) {
      if (isIsoDay(point.date) && Number.isFinite(point.price) && point.price > 0) {
        map.set(point.date, point.price);
      }
    }
    return map;
  };
  const priceByDay = validPrices(asset.prices);
  const returnPriceByDay = validPrices(asset.returnPrices);
  const valueByDay = new Map<string, number>();
  for (const point of asset.values || []) {
    if (isIsoDay(point.date) && Number.isFinite(point.value) && point.value >= 0) {
      valueByDay.set(point.date, point.value);
    }
  }
  const hasValues = valueByDay.size > 0;
  const hasPrices = priceByDay.size > 0 || returnPriceByDay.size > 0;
  // Fundo só em R$: mesma regra de computePosition — fundo em que nem toda
  // operação tem cotas (quantity e unitPrice > 0) é amount-only, quantity 0
  // e investido = soma dos amounts; computeAssetMetrics valora pelo
  // investido (manual ?? invested), sem converter por cota. O motor
  // espelha: patrimônio = investido, retorno 0, sinalizado em amountOnly.
  // Sem isso, value = quantity x preço = R$ 0 distorceria patrimônio e o
  // peso no TWR agregado. Série de valores do chamador tem precedência.
  const nonAdjustOps = ops.filter((op) => op.type === 'buy' || op.type === 'sell');
  const allOpsHaveQuotas =
    nonAdjustOps.length > 0 &&
    nonAdjustOps.every((op) => Number(op.quantity) > 0 && Number(op.unitPrice) > 0);
  const amountOnlyFund = asset.type === 'fund' && !hasValues && ops.length > 0 && !allOpsHaveQuotas;
  // Sem série de cotação (papel encerrado/renomeado, recibo): entra pelo
  // fluxo de caixa real em vez de ficar fora — compra/venda/proventos das
  // operações bastam para o retorno exato do trecho. Renda fixa fica fora
  // deste fallback (tem estimativa própria por indexador/PU).
  const estimated =
    !asset.forceExcluded &&
    !hasValues &&
    !hasPrices &&
    !amountOnlyFund &&
    asset.type !== 'fixed_income' &&
    ops.some((op) => (op.type === 'buy' || op.type === 'sell') && op.quantity > 0 && op.amount > 0);
  // Card só de derivativos (sem base/preço): entra pelo ganho em caixa,
  // valor zero — o agregado soma o cashGain ao retorno da carteira.
  const cashOnly =
    !asset.forceExcluded &&
    !hasValues &&
    !hasPrices &&
    !amountOnlyFund &&
    !estimated &&
    ops.some((op) => op.type === 'derivative');
  if (!hasValues && !hasPrices && !amountOnlyFund && !estimated && !cashOnly) {
    return {
      id: asset.id,
      type: asset.type,
      excluded: true,
      amountOnly: false,
      estimated: false,
      firstDate,
      reliableFrom,
      daily: [],
    };
  }

  const opsByDay = new Map<string, PerformanceOperation[]>();
  for (const op of ops) {
    const list = opsByDay.get(op.date) || [];
    list.push(op);
    opsByDay.set(op.date, list);
  }

  // Estado da posição. `totalCost` acompanha o custo médio como em
  // applyAdjust/computePosition (api/_lib/investments.ts): reconcile mantém
  // o preço médio, então o aportado anda junto com a quantidade corrigida.
  let quantity = 0;
  let totalCost = 0;
  let netContributed = 0;
  /** Valor da posição em modo amount-only (fundo só em R$): o investido. */
  let amountValue = 0;
  /** Preço sintético do modo estimado: último preço de operação conhecido. */
  let syntheticPrice = 0;
  const avgCost = () => (quantity > 0 ? totalCost / quantity : 0);

  interface OpEffect {
    flow: number;
    /** Variação de quantidade causada por reconcile (neutralizada) */
    reconcileQtyDiff: number;
    /** Reconcile só de valor (quantidade 0): salto neutralizado à parte */
    amountOnlyAdjust: boolean;
    /** Salto de valor de ajuste amount-only (neutralizado, ganho não salta) */
    adjustDelta: number;
    /** Provento recebido no dia (retorno explícito) */
    income: number;
    /** Retorno em caixa do dia (provento/derivativo) para o agregado */
    cashGain: number;
  }
  const noAdjust = { reconcileQtyDiff: 0, amountOnlyAdjust: false, adjustDelta: 0, income: 0, cashGain: 0 };
  const applyOp = (op: PerformanceOperation): OpEffect => {
    const amount = Math.abs(Number(op.amount) || 0);
    const opQty = Math.max(0, Number(op.quantity) || 0);
    if (op.type === 'income') {
      // Provento recebido: retorno, não aporte. O caixa sai da posição,
      // então o aportado líquido cai pelo valor (ganho = valor - aportado
      // passa a incluir o provento) e o retorno do dia soma o valor.
      netContributed -= amount;
      return { flow: -amount, ...noAdjust, income: amount, cashGain: amount };
    }
    if (op.type === 'derivative') {
      // Resultado realizado de opção (amount assinado): retorno no mês do
      // encerramento/vencimento, sem posição. Perda entra negativa.
      const result = Number(op.amount) || 0;
      netContributed -= result;
      return { flow: -result, ...noAdjust, income: result, cashGain: result };
    }
    if (amountOnlyFund) {
      // Espelha computePosition (ramo não-ticker): buy soma, sell subtrai,
      // adjust fixa o investido no amount informado. Reconcile move o
      // aportado junto com o salto, para o ganho não saltar.
      if (op.type === 'buy') {
        amountValue += amount;
        netContributed += amount;
        return { flow: amount, ...noAdjust };
      }
      if (op.type === 'sell') {
        amountValue = Math.max(0, amountValue - amount);
        netContributed -= amount;
        return { flow: -amount, ...noAdjust };
      }
      if (op.adjustMode === 'initial') {
        amountValue = amount;
        netContributed = amount;
        return { flow: 0, ...noAdjust };
      }
      const adjustDelta = amount - amountValue;
      amountValue = amount;
      netContributed += adjustDelta;
      return { flow: 0, reconcileQtyDiff: 0, amountOnlyAdjust: true, adjustDelta, income: 0, cashGain: 0 };
    }
    if (op.type === 'corporate') {
      // Evento corporativo sem fluxo: bonificação soma custo de ata ao
      // custo médio (não vira aporte), split/grupamento preservam custo.
      if (op.corporateKind === 'bonus') {
        totalCost += amount > 0 ? amount : opQty * Math.max(0, Number(op.unitPrice) || 0);
      }
      const prevQty = quantity;
      quantity = Math.max(0, quantity + (op.corporateKind === 'reverse_split' ? -opQty : opQty));
      // Modo estimado: preço sintético anda na proporção inversa, senão a
      // bonificação/desdobro viraria ganho inventado.
      if (estimated && syntheticPrice > 0 && prevQty > 0 && quantity > 0) {
        syntheticPrice = (syntheticPrice * prevQty) / quantity;
      }
      if (quantity <= 1e-9) { quantity = 0; totalCost = 0; }
      return { flow: 0, ...noAdjust };
    }
    if (op.type === 'buy') {
      if (estimated && opQty > 0 && amount > 0) syntheticPrice = amount / opQty;
      quantity += opQty;
      totalCost += amount;
      netContributed += amount;
      return { flow: amount, ...noAdjust };
    }
    if (op.type === 'sell') {
      if (estimated && opQty > 0 && amount > 0) syntheticPrice = amount / opQty;
      const sold = Math.min(opQty, quantity);
      totalCost -= sold * avgCost();
      quantity -= sold;
      if (quantity <= 1e-9) {
        quantity = 0;
        totalCost = 0;
      }
      netContributed -= amount;
      return { flow: -amount, ...noAdjust };
    }
    if (op.adjustMode === 'initial') {
      if (estimated && opQty > 0 && amount > 0) syntheticPrice = amount / opQty;
      quantity = opQty;
      totalCost = amount;
      // Reancora o aportado no custo informado: ganho anterior sai da conta.
      netContributed = amount;
      return { flow: 0, ...noAdjust };
    }
    // reconcile: mantém o custo médio; aportado anda qtyDiff x custo médio,
    // para o ganho em R$ não saltar junto com a correção de quantidade.
    if (opQty <= 0) return { flow: 0, reconcileQtyDiff: 0, amountOnlyAdjust: true, adjustDelta: 0, income: 0, cashGain: 0 };
    if (hasValues && quantity <= 0) {
      // Renda fixa nasceu só em R$ (quantity 0) e a conferência informa a
      // quantidade de âncora: não é correção proporcional de posição
      // existente, é estabelecimento de âncora (estimateFixedIncomeQuotas:
      // cota base = valor/quantidade). Tratar como reconcile só de valor:
      // o salto inteiro é neutralizado no loop e o aportado acompanha só
      // o salto — somar qtyDiff x unit aqui dobraria o aportado.
      quantity = opQty;
      totalCost = amount;
      return { flow: 0, reconcileQtyDiff: 0, amountOnlyAdjust: true, adjustDelta: 0, income: 0, cashGain: 0 };
    }
    const unit = avgCost() || Math.max(0, Number(op.unitPrice) || 0) || amount / opQty;
    const qtyDiff = opQty - quantity;
    quantity = opQty;
    totalCost = quantity * unit;
    netContributed += qtyDiff * unit;
    return { flow: 0, reconcileQtyDiff: qtyDiff, amountOnlyAdjust: false, adjustDelta: 0, income: 0, cashGain: 0 };
  };

  // Operações anteriores à janela entram no estado inicial. Reconcile só
  // de valor/âncora pré-janela também neutraliza o salto no aportado,
  // usando a série de valores em volta do dia do ajuste — senão o ganho
  // já nasce distorcido no primeiro dia da janela.
  const sortedValueEntries = [...valueByDay.entries()].sort();
  const valueAtOrBefore = (day: string): number => {
    let found = 0;
    for (const [entryDay, value] of sortedValueEntries) {
      if (entryDay > day) break;
      found = value;
    }
    return found;
  };
  for (const [day, dayOps] of [...opsByDay.entries()].sort()) {
    if (day >= from) break;
    let flow = 0;
    let income = 0;
    let amountOnlyAdjust = false;
    let initialAdjust = false;
    for (const op of dayOps) {
      const effect = applyOp(op);
      flow += effect.flow;
      income += effect.income;
      amountOnlyAdjust = amountOnlyAdjust || effect.amountOnlyAdjust;
      if (op.type === 'adjust' && op.adjustMode === 'initial') initialAdjust = true;
    }
    if (hasValues && amountOnlyAdjust && !initialAdjust) {
      netContributed += valueAtOrBefore(day) - flow - income - valueAtOrBefore(addDays(day, -1));
    }
  }

  // Últimos preços conhecidos antes da janela (forward-fill inicial; quem
  // busca a série inclui o último ponto anterior a `from`).
  let lastClose = 0;
  let lastReturn = 0;
  let lastValue = 0;
  for (const [day, price] of [...priceByDay.entries()].sort()) {
    if (day < from) lastClose = price;
  }
  for (const [day, price] of [...returnPriceByDay.entries()].sort()) {
    if (day < from) lastReturn = price;
  }
  for (const [day, value] of [...valueByDay.entries()].sort()) {
    if (day < from) lastValue = value;
  }
  // adjclose e close têm níveis diferentes; escala o adjclose para o nível
  // do close no primeiro dia em que os dois coexistem, preservando os
  // retornos seguintes sem salto espúrio na transição.
  let returnScale = lastClose > 0 && lastReturn > 0 ? lastClose / lastReturn : 0;

  const effClose = () =>
    estimated && syntheticPrice > 0 ? syntheticPrice : lastClose > 0 ? lastClose : avgCost();
  const effReturn = () => {
    if (lastReturn > 0 && returnScale > 0) return lastReturn * returnScale;
    return effClose();
  };

  const raw: RawDaily[] = [];
  let prevQuantity = quantity;
  let prevValue = hasValues
    ? lastValue
    : amountOnlyFund
      ? Math.max(0, amountValue)
      : quantity * effClose();
  let prevReturnValue = quantity * effReturn();
  for (const day of enumerateDays(from, to)) {
    const close = priceByDay.get(day);
    if (close !== undefined) lastClose = close;
    const ret = returnPriceByDay.get(day);
    if (ret !== undefined) lastReturn = ret;
    if (returnScale === 0 && lastClose > 0 && lastReturn > 0) {
      returnScale = lastClose / lastReturn;
    }
    const dayValue = valueByDay.get(day);
    if (dayValue !== undefined) lastValue = dayValue;

    let flow = 0;
    let reconcileQtyDiff = 0;
    let amountOnlyAdjust = false;
    let adjustDelta = 0;
    let adjusted = false;
    let initialAdjust = false;
    let income = 0;
    let cashGain = 0;
    for (const op of opsByDay.get(day) || []) {
      const effect = applyOp(op);
      flow += effect.flow;
      income += effect.income;
      cashGain += effect.cashGain;
      reconcileQtyDiff += effect.reconcileQtyDiff;
      amountOnlyAdjust = amountOnlyAdjust || effect.amountOnlyAdjust;
      adjustDelta += effect.adjustDelta;
      if (op.type === 'adjust') adjusted = true;
      if (op.type === 'adjust' && op.adjustMode === 'initial') initialAdjust = true;
    }

    const value = hasValues
      ? lastValue
      : amountOnlyFund
        ? Math.max(0, amountValue)
        : quantity * effClose();
    let dailyReturn = 0;
    if (!initialAdjust && prevValue > 0) {
      if (amountOnlyFund) {
        // Valor = investido: fluxo e salto de ajuste explicam tudo, retorno 0.
        dailyReturn = (value - flow - adjustDelta - prevValue) / prevValue;
      } else if (hasValues) {
        // Salto de reconcile não é retorno: com quantidade corrigida, o
        // salto esperado é proporcional à posição; só de valor, é o salto
        // inteiro acima do fluxo (e o aportado acompanha, ganho não salta).
        const delta = amountOnlyAdjust
          ? value - flow - income - prevValue
          : prevQuantity > 0
            ? prevValue * (reconcileQtyDiff / prevQuantity)
            : 0;
        if (amountOnlyAdjust) netContributed += delta;
        dailyReturn = (value - flow - delta - prevValue) / prevValue;
      } else if (estimated) {
        // Caixa manda: (valor - fluxo - correção - anterior) / anterior.
        // Venda total: (0 + venda - anterior); provento: (valor + provento
        // - anterior); compra nova revalia o estoque ao preço da operação.
        const delta = reconcileQtyDiff * effClose();
        dailyReturn = (value - flow - delta - prevValue) / prevValue;
      } else if (prevReturnValue > 0) {
        // Retorno pelo adjclose: fluxo e correção convertidos para a
        // escala do adjclose do dia; valor/peso/ganho seguem pelo close.
        const ratio = effClose() > 0 ? effReturn() / effClose() : 1;
        const returnValue = quantity * effReturn();
        const delta = reconcileQtyDiff * effReturn();
        dailyReturn =
          (returnValue - flow * ratio - delta - prevReturnValue) / prevReturnValue;
      }
    } else if (hasValues && amountOnlyAdjust && !initialAdjust) {
      netContributed += value - flow - income - prevValue;
    }

    raw.push({ date: day, value, netContributed, flow, dailyReturn, adjusted, cashGain });
    prevQuantity = quantity;
    prevValue = value;
    prevReturnValue = quantity * effReturn();
  }

  return {
    id: asset.id,
    type: asset.type,
    excluded: false,
    amountOnly: amountOnlyFund,
    estimated,
    cashOnly,
    firstDate,
    reliableFrom,
    daily: withIndex(raw),
  };
}

/** Aplica o índice TWR base 100 sobre dias brutos consecutivos. */
function withIndex(raw: RawDaily[]): DailyPoint[] {
  let index = 100;
  return raw.map((day, i) => {
    if (i > 0) index *= 1 + day.dailyReturn;
    return {
      date: day.date,
      value: round2(day.value),
      netContributed: round2(day.netContributed),
      flow: round2(day.flow),
      index: round4(index),
      dailyReturn: Math.round(day.dailyReturn * 1e6) / 1e6,
      adjusted: day.adjusted,
      cashGain: round2(day.cashGain || 0),
    };
  });
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Agregação: carteira inteira ou uma classe
// ---------------------------------------------------------------------------

/**
 * Soma os ativos (todos, ou só os da classe) dia a dia e calcula o TWR do
 * conjunto. Ativos excluídos (sem histórico) ficam fora e são listados.
 * Todas as séries precisam cobrir a mesma janela de dias.
 */
export function aggregatePerformance(
  assets: AssetPerformance[],
  typeFilter?: PerformanceAssetType | null
): PortfolioPerformance {
  const included = assets.filter(
    (asset) => !asset.excluded && (!typeFilter || asset.type === typeFilter)
  );
  const excludedAssetIds = assets
    .filter((asset) => asset.excluded && (!typeFilter || asset.type === typeFilter))
    .map((asset) => asset.id);
  const estimatedAssetIds = included.filter((asset) => asset.estimated).map((asset) => asset.id);

  if (included.length === 0 || included[0].daily.length === 0) {
    return { daily: [], returnPct: 0, gain: 0, excludedAssetIds, estimatedAssetIds, reliableFrom: null };
  }

  const days = included[0].daily.map((point) => point.date);
  const raw: RawDaily[] = days.map((date, i) => {
    let value = 0;
    let netContributed = 0;
    let flow = 0;
    let adjusted = false;
    let cashGain = 0;
    for (const asset of included) {
      const point = asset.daily[i];
      if (!point) continue;
      value += point.value;
      netContributed += point.netContributed;
      flow += point.flow;
      adjusted = adjusted || point.adjusted;
      cashGain += point.cashGain || 0;
    }
    return { date, value, netContributed, flow, dailyReturn: 0, adjusted, cashGain };
  });

  // TWR do conjunto: média dos retornos diários dos ativos ponderada pelo
  // valor (close) do dia anterior. Aporte, resgate, ajuste e adjclose já
  // foram tratados no retorno de cada ativo; ativo que entra hoje tem peso
  // zero hoje e passa a pesar amanhã.
  let index = 100;
  // Ganho em caixa (pó/provento) sem patrimônio anterior para servir de
  // base — inclusive no 1º dia da janela — não some: fica pendente e
  // entra no retorno assim que houver patrimônio; se a janela acabar
  // sem patrimônio, entra no último dia sobre o próprio valor.
  let pendingCashGain = 0;
  const daily: DailyPoint[] = raw.map((day, i) => {
    let dailyReturn = 0;
    const base = i === 0 ? day.value : raw[i - 1].value;
    if (i > 0 && base > 0) {
      const prev = raw[i - 1];
      for (const asset of included) {
        const prevPoint = asset.daily[i - 1];
        const point = asset.daily[i];
        if (!prevPoint || !point) continue;
        if (prevPoint.value > 0) {
          dailyReturn += (prevPoint.value / prev.value) * point.dailyReturn;
        } else if (point.cashGain) {
          // Ganho em caixa sem posição no dia anterior (ex.: pó de opção
          // com a ação já vendida, card só de opções): entra no retorno
          // da carteira pelo patrimônio total anterior, sem inflar valor.
          pendingCashGain += point.cashGain;
        }
      }
    } else {
      // 1º dia da janela (ou patrimônio anterior zerado): o retorno do
      // dia dos ativos não entra no índice, mas o ganho em caixa do dia
      // é retorno da janela e entra pela base do próprio dia.
      for (const asset of included) {
        const point = asset.daily[i];
        if (point?.cashGain) pendingCashGain += point.cashGain;
      }
    }
    if (pendingCashGain !== 0) {
      const pendingBase = base > 0 ? base : day.value;
      if (pendingBase > 0) {
        dailyReturn += pendingCashGain / pendingBase;
        pendingCashGain = 0;
      } else if (i === raw.length - 1) {
        dailyReturn += pendingCashGain / Math.abs(pendingCashGain);
        pendingCashGain = 0;
      }
    }
    index *= 1 + dailyReturn;
    return {
      date: day.date,
      value: round2(day.value),
      netContributed: round2(day.netContributed),
      flow: round2(day.flow),
      index: round4(index),
      dailyReturn: Math.round(dailyReturn * 1e6) / 1e6,
      adjusted: day.adjusted,
      cashGain: round2(day.cashGain || 0),
    };
  });

  const last = daily[daily.length - 1];
  const reliableFrom = included.reduce<string | null>((acc, asset) => {
    if (!asset.reliableFrom) return acc;
    return !acc || asset.reliableFrom > acc ? asset.reliableFrom : acc;
  }, null);

  return {
    daily,
    returnPct: round4(index - 100),
    gain: last ? round2(last.value - last.netContributed) : 0,
    excludedAssetIds,
    estimatedAssetIds,
    reliableFrom,
  };
}

// ---------------------------------------------------------------------------
// Benchmarks base 100
// ---------------------------------------------------------------------------

export interface BenchmarkPoint {
  date: string;
  index: number;
}

/**
 * CDI: taxas diárias em % (BCB SGS 12) viram índice base 100 em `from`.
 * Dias sem taxa (fim de semana/feriado) repetem o índice anterior.
 */
export function cdiIndexSeries(
  dailyRates: Array<[string, number]>,
  from: string,
  to: string
): BenchmarkPoint[] {
  const rateByDay = new Map<string, number>();
  for (const [day, rate] of dailyRates) {
    if (isIsoDay(day) && Number.isFinite(rate)) rateByDay.set(day, rate);
  }
  let index = 100;
  return enumerateDays(from, to).map((date, i) => {
    if (i > 0) {
      const rate = rateByDay.get(date);
      if (rate !== undefined) index *= 1 + rate / 100;
    }
    return { date, index: round4(index) };
  });
}

/**
 * Ibovespa (ou qualquer série de pontos): normaliza para base 100 no
 * primeiro ponto conhecido até `from` (forward-fill), repetindo em dias
 * sem pregão.
 */
export function pointsIndexSeries(
  points: PricePoint[],
  from: string,
  to: string
): BenchmarkPoint[] {
  const byDay = new Map<string, number>();
  for (const point of points) {
    if (isIsoDay(point.date) && Number.isFinite(point.price) && point.price > 0) {
      byDay.set(point.date, point.price);
    }
  }
  let base = 0;
  let last = 0;
  for (const [day, price] of [...byDay.entries()].sort()) {
    if (day <= from) {
      base = price;
      last = price;
    }
  }
  return enumerateDays(from, to).map((date) => {
    const price = byDay.get(date);
    if (price !== undefined) {
      last = price;
      if (base === 0) base = price;
    }
    return { date, index: base > 0 && last > 0 ? round4((last / base) * 100) : 100 };
  });
}

// ---------------------------------------------------------------------------
// Recorte por período e sparkline por ativo
// ---------------------------------------------------------------------------

/**
 * Recorta a série diária para o período e rebaseia o índice para 100 no
 * primeiro dia do recorte. Patrimônio/aportado mantêm os valores reais.
 */
export function slicePeriod(daily: DailyPoint[], period: PerformancePeriod): DailyPoint[] {
  if (daily.length === 0) return [];
  const start = periodStart(period, daily[daily.length - 1].date);
  const sliced = start ? daily.filter((point) => point.date >= start) : daily;
  if (sliced.length === 0) return [];
  const base = sliced[0].index;
  if (base <= 0) return sliced;
  return sliced.map((point) => ({ ...point, index: round4((point.index / base) * 100) }));
}

/** Rentabilidade % de uma série já recortada (índice final - 100). */
export function periodReturnPct(daily: DailyPoint[]): number {
  if (daily.length === 0) return 0;
  return round4(daily[daily.length - 1].index - 100);
}

/**
 * Sparkline do card: índice TWR do ativo no período, amostrado para no
 * máximo `maxPoints` pontos (mantém primeiro e último), + % do período.
 */
export function assetSparkline(
  asset: AssetPerformance,
  period: PerformancePeriod,
  maxPoints = 40
): { points: BenchmarkPoint[]; returnPct: number } {
  const sliced = slicePeriod(asset.daily, period);
  if (sliced.length === 0) return { points: [], returnPct: 0 };
  const step = Math.max(1, Math.ceil(sliced.length / Math.max(2, maxPoints)));
  const points: BenchmarkPoint[] = [];
  for (let i = 0; i < sliced.length; i += step) {
    points.push({ date: sliced[i].date, index: sliced[i].index });
  }
  const last = sliced[sliced.length - 1];
  if (points[points.length - 1].date !== last.date) {
    points.push({ date: last.date, index: last.index });
  }
  return { points, returnPct: periodReturnPct(sliced) };
}
