/**
 * Motor puro de rentabilidade histórica e evolução de patrimônio (Fase 1).
 *
 * Sem UI e sem I/O: recebe operações + séries de preço/valor já buscadas e
 * devolve séries diárias prontas para o gráfico. O cálculo roda no cliente
 * (que já carrega investimentos/operações do Firestore com a sessão do
 * usuário); o endpoint interno `api/history.ts` serve só séries públicas
 * (Yahoo/CVM), seguindo o padrão sem auth de `api/quotes.ts` — nenhum dado
 * de carteira passa por endpoint sem autenticação. Por ser interno e não
 * fazer parte da API pública v1, não entra em `public/vidi-skill.md`.
 *
 * Método: TWR diário (chain-link). Retorno do dia =
 * (valor_fim - fluxo_externo_do_dia - correção_de_ajuste) / valor_dia_anterior - 1.
 * Aporte (buy) e resgate (sell) são fluxo externo: não viram lucro/prejuízo.
 * Ajuste de posição (reconcile/initial) não é fluxo nem retorno: a variação
 * de valor causada por ele é neutralizada e o dia é sinalizado como quebra.
 *
 * Preços de ticker devem ser ajustados (adjclose) quando disponíveis, para
 * aproximar retorno total com proventos reinvestidos; sem adjclose, é só
 * variação de preço — quem chama sinaliza isso na UI.
 */

export type PerformanceAssetType = 'stock' | 'fii' | 'etf' | 'fund' | 'fixed_income';
export type PerformancePeriod = '1M' | '3M' | '6M' | '1A' | 'YTD' | 'ALL';

export interface PerformanceOperation {
  type: 'buy' | 'sell' | 'adjust';
  /** YYYY-MM-DD (dia civil em America/Sao_Paulo) */
  date: string;
  quantity: number;
  amount: number;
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
   * Série de preço unitário (ticker adjclose ou cota de fundo). Ausente ou
   * vazia = ativo fora da curva, sinalizado em `excluded`.
   */
  prices?: PricePoint[] | null;
  /**
   * Série de valor total da posição, para renda fixa: quem chama calcula
   * com a estimativa por indexador existente (`estimateFixedIncome` por dia)
   * e passa os valores. Tem precedência sobre `prices`.
   */
  values?: ValuePoint[] | null;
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
  /** Houve ajuste de posição neste dia (quebra sinalizada, sem retorno inventado) */
  adjusted: boolean;
}

export interface AssetPerformance {
  id: string;
  type: PerformanceAssetType;
  /** Fora da curva (sem histórico de preço/valor) */
  excluded: boolean;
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
  /** Variação de valor causada por ajuste: neutralizada no retorno */
  adjustmentDelta: number;
  adjusted: boolean;
}

function sortedOps(operations: PerformanceOperation[]): PerformanceOperation[] {
  return [...operations]
    .filter((op) => isIsoDay(op.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Reconstrói a posição diária de um ativo entre `from` e `to` (inclusive).
 * Preço do dia é forward-fill do último preço conhecido (fim de semana e
 * feriado repetem o fechamento anterior). Sem preço conhecido até o dia, o
 * valor é 0 até o primeiro preço — quem chama deve começar `from` no
 * primeiro dia com operação ou preço para não achatar a curva.
 */
export function buildAssetPerformance(
  asset: PerformanceAssetInput,
  from: string,
  to: string
): AssetPerformance {
  const ops = sortedOps(asset.operations);
  const hasValues = Boolean(asset.values && asset.values.length > 0);
  const hasPrices = Boolean(asset.prices && asset.prices.length > 0);
  const firstDate = ops.length > 0 ? ops[0].date : null;
  let reliableFrom = firstDate;
  for (const op of ops) {
    if (op.type === 'adjust' && op.adjustMode === 'initial') reliableFrom = op.date;
  }

  if (!hasValues && !hasPrices) {
    return { id: asset.id, type: asset.type, excluded: true, firstDate, reliableFrom, daily: [] };
  }

  const priceByDay = new Map<string, number>();
  for (const point of asset.prices || []) {
    if (isIsoDay(point.date) && Number.isFinite(point.price) && point.price > 0) {
      priceByDay.set(point.date, point.price);
    }
  }
  const valueByDay = new Map<string, number>();
  for (const point of asset.values || []) {
    if (isIsoDay(point.date) && Number.isFinite(point.value)) {
      valueByDay.set(point.date, Math.max(0, point.value));
    }
  }
  const opsByDay = new Map<string, PerformanceOperation[]>();
  for (const op of ops) {
    const list = opsByDay.get(op.date) || [];
    list.push(op);
    opsByDay.set(op.date, list);
  }

  // Estado antes de `from`: aplica operações anteriores para a posição e o
  // aportado entrarem corretos no primeiro dia da janela.
  let quantity = 0;
  let netContributed = 0;
  let lastPrice = 0;
  let lastValue = 0;
  const applyOp = (op: PerformanceOperation, price: number): { flow: number; delta: number } => {
    const amount = Math.abs(Number(op.amount) || 0);
    const opQty = Math.max(0, Number(op.quantity) || 0);
    if (op.type === 'buy') {
      quantity += opQty;
      netContributed += amount;
      return { flow: amount, delta: 0 };
    }
    if (op.type === 'sell') {
      quantity = Math.max(0, quantity - opQty);
      netContributed -= amount;
      return { flow: -amount, delta: 0 };
    }
    // adjust: não é fluxo externo nem retorno.
    const before = quantity;
    if (op.adjustMode === 'initial') {
      quantity = opQty;
      // Reancora o aportado no custo informado: ganho anterior sai da conta.
      netContributed = amount;
    } else if (opQty > 0) {
      quantity = opQty;
    }
    return { flow: 0, delta: (quantity - before) * price };
  };

  for (const op of ops) {
    if (op.date >= from) break;
    applyOp(op, 0);
  }
  // Último preço/valor conhecido antes da janela (forward-fill inicial).
  for (const [day, price] of [...priceByDay.entries()].sort()) {
    if (day < from && price > 0) lastPrice = price;
  }
  for (const [day, value] of [...valueByDay.entries()].sort()) {
    if (day < from) lastValue = value;
  }

  const raw: RawDaily[] = [];
  let prevDayValue = hasValues ? lastValue : quantity * lastPrice;
  for (const day of enumerateDays(from, to)) {
    const price = priceByDay.get(day);
    if (price !== undefined) lastPrice = price;
    const dayValue = valueByDay.get(day);
    if (dayValue !== undefined) lastValue = dayValue;

    let flow = 0;
    let delta = 0;
    let adjusted = false;
    let initialAdjust = false;
    for (const op of opsByDay.get(day) || []) {
      const result = applyOp(op, lastPrice);
      flow += result.flow;
      delta += result.delta;
      if (op.type === 'adjust') adjusted = true;
      if (op.type === 'adjust' && op.adjustMode === 'initial') initialAdjust = true;
    }

    const value = hasValues ? lastValue : quantity * lastPrice;
    if (initialAdjust) {
      // Reancoragem: o dia inteiro é quebra de série, retorno zero por
      // definição — nada do salto de valor vira rentabilidade.
      delta = value - flow - prevDayValue;
    }
    prevDayValue = value;
    raw.push({ date: day, value, netContributed, flow, adjustmentDelta: delta, adjusted });
  }

  return {
    id: asset.id,
    type: asset.type,
    excluded: false,
    firstDate,
    reliableFrom,
    daily: withIndex(raw),
  };
}

/** Aplica o índice TWR base 100 sobre dias brutos consecutivos. */
function withIndex(raw: RawDaily[]): DailyPoint[] {
  let index = 100;
  let prevValue = 0;
  return raw.map((day, i) => {
    if (i > 0 && prevValue > 0) {
      const gain = day.value - day.flow - day.adjustmentDelta - prevValue;
      index *= 1 + gain / prevValue;
    }
    prevValue = day.value;
    return {
      date: day.date,
      value: round2(day.value),
      netContributed: round2(day.netContributed),
      flow: round2(day.flow),
      index: round4(index),
      adjusted: day.adjusted,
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

  if (included.length === 0 || included[0].daily.length === 0) {
    return { daily: [], returnPct: 0, gain: 0, excludedAssetIds, reliableFrom: null };
  }

  const days = included[0].daily.map((point) => point.date);
  const raw: RawDaily[] = days.map((date, i) => {
    let value = 0;
    let netContributed = 0;
    let flow = 0;
    let adjusted = false;
    for (const asset of included) {
      const point = asset.daily[i];
      if (!point) continue;
      value += point.value;
      netContributed += point.netContributed;
      flow += point.flow;
      adjusted = adjusted || point.adjusted;
    }
    // A correção de ajuste já foi neutralizada no índice de cada ativo; no
    // agregado, o salto de valor sem fluxo correspondente também não pode
    // virar retorno, então o delta é derivado no cálculo abaixo.
    return { date, value, netContributed, flow, adjustmentDelta: 0, adjusted };
  });

  // TWR do conjunto: em dia com ajuste, o retorno é a média ponderada dos
  // retornos dos ativos (o salto do ajuste não entra); nos demais dias, o
  // retorno sai direto do valor agregado menos fluxo.
  let index = 100;
  const daily: DailyPoint[] = raw.map((day, i) => {
    if (i > 0) {
      const prev = raw[i - 1];
      if (day.adjusted && prev.value > 0) {
        let weighted = 0;
        for (const asset of included) {
          const prevPoint = asset.daily[i - 1];
          const point = asset.daily[i];
          if (!prevPoint || !point || prevPoint.value <= 0) continue;
          const assetReturn = point.index / prevPoint.index - 1;
          weighted += (prevPoint.value / prev.value) * assetReturn;
        }
        index *= 1 + weighted;
      } else if (prev.value > 0) {
        index *= 1 + (day.value - day.flow - prev.value) / prev.value;
      }
    }
    return {
      date: day.date,
      value: round2(day.value),
      netContributed: round2(day.netContributed),
      flow: round2(day.flow),
      index: round4(index),
      adjusted: day.adjusted,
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
