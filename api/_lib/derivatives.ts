/**
 * Motor puro de derivativos (opções sobre ações/ETF) do Vidi.
 *
 * Sem UI e sem I/O, no mesmo padrão de `api/_lib/performance.ts`: o app
 * importa via `src/services/derivatives.ts` e a API v1 usa direto.
 *
 * Modelo: cada operação de opção é uma operação separada (`type:
 * 'derivative'`) ligada ao card do ativo-base (BBASK219 -> card BBAS3).
 * Ela NÃO mexe na quantidade nem no preço médio da ação. O resultado só
 * realiza no encerramento (zeragem), no vencimento sem zeragem (virar
 * pó: lançador ganha o prêmio, comprador perde) ou no exercício — e no
 * exercício o prêmio não é resultado da opção: ele ajusta o custo (compra
 * da ação) ou o valor de venda da ação liquidada.
 *
 * Calendário B3:
 * - Mensal: 3ª sexta-feira do mês da letra (A-L call jan-dez, M-X put
 *   jan-dez). Antes de mai/2021 era a 3ª segunda-feira.
 * - Semanal: sufixo W1/W2/W4/W5 (não existe W3, que é o mensal), desde
 *   29/01/2024; vence na 1ª/2ª/4ª/5ª sexta do mês. O W de put de
 *   novembro é a letra do mês (posição 5 do código), não sufixo.
 * - Feriado no vencimento antecipa para a sessão anterior (regime da
 *   3ª sexta, desde mai/2021); no regime antigo (3ª segunda, até
 *   abr/2021) o feriado POSTERGAVA para a sessão seguinte.
 * - O ano é inferido da data da operação: primeiro vencimento >= data
 *   da negociação. Série negociada mais de 12 meses antes do vencimento
 *   (ou do ano seguinte com a série do ano corrente ainda viva) pode
 *   inferir o ano errado — por isso o vencimento calculado é gravado na
 *   operação (`derivativeExpiry`) e pode ser corrigido na edição/API.
 *   Semanal só infere com teto de ~6 semanas (série semanal não é
 *   negociada meses antes; acima disso é ano errado -> null/revisão) e
 *   nunca antes da estreia das semanais (29/01/2024).
 * - Exercício: o mês fiscal é o do vencimento/exercício, não o da
 *   liquidação D+2 da ação; venda por exercício não entra na isenção de
 *   R$ 20 mil (IN 1.585 art. 59 §2º IV) e exercício + negociação no
 *   mesmo dia não é day trade (art. 65 §13) — quem segrega é o IR
 *   (`taxDarf.ts`), a partir das alocações daqui.
 * - Pó só é apurado depois da janela de liquidação (D+4 úteis): antes
 *   disso a série fica provisória com aviso, porque a liquidação do
 *   exercício ainda pode chegar. Operação após o vencimento não desloca
 *   o pó: é ignorada com alerta.
 *
 * Futuros (WIN/WDO etc.) ficam fora: ajuste diário não tem modelo aqui.
 */

import {
  feeAllocationFor,
  type BrokerFeeAllocation,
  type BrokerFeeConfig,
} from './brokerFees.js';

export type { BrokerFeeAllocation, BrokerFeeConfig };
export type DerivativeKind = 'option';
export type DerivativeSide = 'buy' | 'sell';
export type OptionType = 'call' | 'put';

export const DERIVATIVE_KINDS: DerivativeKind[] = ['option'];
export const DERIVATIVE_SIDES: DerivativeSide[] = ['buy', 'sell'];
export const OPTION_TYPES: OptionType[] = ['call', 'put'];

/** Operação mínima que o motor enxerga (estrutural, sem importar o app). */
export interface DerivativeOperationLike {
  id?: string;
  type: string;
  date: unknown;
  quantity?: number | null;
  unitPrice?: number | null;
  amount?: number | null;
  derivativeKind?: string | null;
  derivativeCode?: string | null;
  derivativeSide?: string | null;
  optionType?: string | null;
  derivativeExpiry?: string | null;
  derivativeUnderlying?: string | null;
  /** Flag manual na liquidação da ação: código da série exercida. */
  derivativeExerciseCode?: string | null;
  /** Corretora da operação (taxa estimada no IR); ausente = sem corretora. */
  brokerId?: string | null;
  createdAt?: unknown;
}

export interface ParsedOptionCode {
  code: string;
  /** Prefixo do ativo-base (4 caracteres, ex.: BBAS, B3SA) */
  underlying: string;
  optionType: OptionType;
  /** Mês do vencimento, 1-12 */
  month: number;
  /** Dígitos do strike como vêm no código (ex.: '219' -> strike ~21,9) */
  strikeDigits: string;
  /** Semana do vencimento semanal (1, 2, 4 ou 5); null = mensal */
  weekly: 1 | 2 | 4 | 5 | null;
  /** Sufixo E (europeia), quando presente */
  european: boolean;
}

// Raiz pode ter dígito (B3SA3 -> série B3SAA100): 1ª letra + 3 alfanuméricos.
const OPTION_CODE_RE = /^([A-Z][A-Z0-9]{3})([A-X])(\d{1,3})(W[1245])?(E)?$/;

export function parseOptionCode(raw: unknown): ParsedOptionCode | null {
  const code = String(raw ?? '').trim().toUpperCase();
  const match = code.match(OPTION_CODE_RE);
  if (!match) return null;
  const [, underlying, letter, strikeDigits, weeklyRaw, europeanRaw] = match;
  const letterIndex = letter.charCodeAt(0) - 65; // A=0 ... X=23
  return {
    code,
    underlying,
    optionType: letterIndex < 12 ? 'call' : 'put',
    month: (letterIndex % 12) + 1,
    strikeDigits,
    weekly: weeklyRaw ? (Number(weeklyRaw[1]) as 1 | 2 | 4 | 5) : null,
    european: Boolean(europeanRaw),
  };
}

export function isOptionCode(raw: unknown): boolean {
  return parseOptionCode(raw) !== null;
}

/**
 * Raiz da série -> ticker negociável do ativo-base. A raiz sozinha não é
 * papel negociável: BBDC é Bradesco PN (BBDC4), JBSS era JBS ON (JBSS3,
 * hoje BDR JBSS32 — o card histórico mantém o ticker da época das séries).
 * Raiz fora do mapa retorna null: raiz+3 pode ser papel inexistente ou
 * de outra classe, então a importação manda para revisão manual em vez
 * de pré-selecionar um ticker inventado.
 */
export const OPTION_UNDERLYING_TICKERS: Record<string, string> = {
  BBDC: 'BBDC4',
  BRAV: 'BRAV3',
  COGN: 'COGN3',
  CXSE: 'CXSE3',
  CYRE: 'CYRE3',
  JBSS: 'JBSS3',
  LREN: 'LREN3',
  // PN/unit líquidas com opção: raiz+3 seria papel errado ou inexistente.
  PETR: 'PETR4',
  ITUB: 'ITUB4',
  ITSA: 'ITSA4',
  CMIG: 'CMIG4',
  ELET: 'ELET3',
  GGBR: 'GGBR4',
  GOAU: 'GOAU4',
  KLBN: 'KLBN11',
  TAEE: 'TAEE11',
  BPAC: 'BPAC11',
  SANB: 'SANB11',
  BRAP: 'BRAP4',
  FESA: 'FESA4',
  PINE: 'PINE4',
  SAPR: 'SAPR11',
  ALUP: 'ALUP11',
  ENGI: 'ENGI11',
  // ON líquidas com opção (base é a própria ON).
  BBAS: 'BBAS3',
  VALE: 'VALE3',
  ABEV: 'ABEV3',
  WEGE: 'WEGE3',
  RENT: 'RENT3',
  SUZB: 'SUZB3',
  EQTL: 'EQTL3',
  PRIO: 'PRIO3',
  RADL: 'RADL3',
  SBSP: 'SBSP3',
  B3SA: 'B3SA3',
  BBSE: 'BBSE3',
  CSAN: 'CSAN3',
  EMBR: 'EMBR3',
  HYPE: 'HYPE3',
  MGLU: 'MGLU3',
  MULT: 'MULT3',
  PSSA: 'PSSA3',
  RAIZ: 'RAIZ4',
  RDOR: 'RDOR3',
  RAIL: 'RAIL3',
  SMTO: 'SMTO3',
  TOTS: 'TOTS3',
  UGPA: 'UGPA3',
  VBBR: 'VBBR3',
  VIVT: 'VIVT3',
  YDUQ: 'YDUQ3',
};

export function underlyingTicker(underlying: unknown): string | null {
  const root = String(underlying ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{3}$/.test(root)) return null;
  return OPTION_UNDERLYING_TICKERS[root] ?? null;
}

// ---------------------------------------------------------------------------
// Calendário (datas civis YYYY-MM-DD, aritmética em UTC sobre o dia civil)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

function isoToMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function msToIso(ms: number): string {
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

export function isIsoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return msToIso(isoToMs(value)) === value;
}

function addDaysIso(iso: string, days: number): string {
  return msToIso(isoToMs(iso) + days * DAY_MS);
}

function weekdayOf(iso: string): number {
  return new Date(isoToMs(iso)).getUTCDay(); // 0=dom ... 6=sáb
}

/** Domingo de Páscoa (computus gregoriano) para os feriados móveis. */
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const FIXED_HOLIDAYS = new Set([
  '01-01', // Confraternização
  '04-21', // Tiradentes
  '05-01', // Dia do Trabalho
  '09-07', // Independência
  '10-12', // Nossa Senhora Aparecida
  '11-02', // Finados
  '11-15', // Proclamação da República
  '11-20', // Consciência Negra (feriado nacional desde 2024; B3 já fechava)
  '12-24', // véspera de Natal: sem pregão
  '12-25', // Natal
  '12-31', // véspera de Ano Novo: sem pregão
]);

/** Feriado nacional (fixo ou móvel) ou dia sem pregão (24/31 dez). */
export function isB3Holiday(iso: string): boolean {
  if (FIXED_HOLIDAYS.has(iso.slice(5))) return true;
  const easter = easterSunday(Number(iso.slice(0, 4)));
  return (
    iso === addDaysIso(easter, -48) || // Carnaval (segunda)
    iso === addDaysIso(easter, -47) || // Carnaval (terça)
    iso === addDaysIso(easter, -2) || // Sexta-feira Santa
    iso === addDaysIso(easter, 60) // Corpus Christi
  );
}

export function isB3BusinessDay(iso: string): boolean {
  const weekday = weekdayOf(iso);
  return weekday >= 1 && weekday <= 5 && !isB3Holiday(iso);
}

/** Sessão anterior quando o vencimento cai em feriado/fim de semana. */
export function previousB3Session(iso: string): string {
  let day = iso;
  while (!isB3BusinessDay(day)) day = addDaysIso(day, -1);
  return day;
}

/** Sessão seguinte (regime pré-mai/2021: feriado postergava o vencimento). */
export function nextB3Session(iso: string): string {
  let day = iso;
  while (!isB3BusinessDay(day)) day = addDaysIso(day, 1);
  return day;
}

/** Soma n dias úteis B3 (n negativo volta); n=0 devolve a própria data. */
export function addB3BusinessDays(iso: string, n: number): string {
  let day = iso;
  const step = n >= 0 ? 1 : -1;
  for (let i = 0; i < Math.abs(n); i++) {
    day = addDaysIso(day, step);
    while (!isB3BusinessDay(day)) day = addDaysIso(day, step);
  }
  return day;
}

/** Dias úteis B3 entre duas datas (mesmo dia = 0; sinal = direção). */
export function b3BusinessDayDiff(from: string, to: string): number {
  if (!isIsoDay(from) || !isIsoDay(to)) return Number.POSITIVE_INFINITY;
  const step = to >= from ? 1 : -1;
  let diff = 0;
  let day = from;
  while (day !== to) {
    day = addDaysIso(day, step);
    if (isB3BusinessDay(day)) diff += step;
    if (Math.abs(diff) > 3660) break;
  }
  return diff;
}

/** n-ésimo dia da semana do mês (weekday 0=dom..6=sáb); null se não existe. */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): string | null {
  const first = `${year}-${String(month).padStart(2, '0')}-01`;
  const offset = (weekday - weekdayOf(first) + 7) % 7;
  const day = addDaysIso(first, offset + 7 * (n - 1));
  return Number(day.slice(5, 7)) === month ? day : null;
}

/** Semanais existem desde 29/01/2024 (primeiro vencimento semanal). */
export const WEEKLY_OPTIONS_SINCE = '2024-01-29';
/** Mensal era 3ª segunda até abr/2021; de mai/2021 em diante, 3ª sexta. */
export const MONTHLY_FRIDAY_SINCE = '2021-05';

/**
 * Vencimento efetivo da série num ano/mês dados (já antecipado por
 * feriado). Null quando a semana não existe no mês (ex.: W5 em mês com
 * só 4 sextas) ou semanal antes da estreia das semanais.
 */
export function optionExpiryForYear(parsed: ParsedOptionCode, year: number): string | null {
  let nominal: string | null;
  if (parsed.weekly) {
    nominal = nthWeekdayOfMonth(year, parsed.month, 5, parsed.weekly);
  } else if (`${year}-${String(parsed.month).padStart(2, '0')}` < MONTHLY_FRIDAY_SINCE) {
    nominal = nthWeekdayOfMonth(year, parsed.month, 1, 3);
  } else {
    nominal = nthWeekdayOfMonth(year, parsed.month, 5, 3);
  }
  if (!nominal) return null;
  // Regime antigo (3ª segunda, até abr/2021): feriado POSTERGAVA para a
  // sessão seguinte. Regime da 3ª sexta (e semanais): antecipa.
  const effective =
    !parsed.weekly && nominal < '2021-05-01'
      ? nextB3Session(nominal)
      : previousB3Session(nominal);
  if (parsed.weekly && effective < WEEKLY_OPTIONS_SINCE) return null;
  return effective;
}

/**
 * Vencimento inferido da data da negociação: o primeiro vencimento da
 * série em ou depois da data. Null se o código é inválido, a data não
 * é um dia ISO válido, a semanal é anterior à estreia das semanais ou
 * o vencimento semanal inferido está a mais de ~6 semanas (ano errado
 * provável: série semanal não negocia meses antes — vai para revisão).
 */
export function inferOptionExpiry(code: unknown, tradeDateIso: string): string | null {
  const parsed = parseOptionCode(code);
  if (!parsed || !isIsoDay(tradeDateIso)) return null;
  if (parsed.weekly && tradeDateIso < WEEKLY_OPTIONS_SINCE) return null;
  const tradeYear = Number(tradeDateIso.slice(0, 4));
  for (let year = tradeYear - 1; year <= tradeYear + 2; year++) {
    const expiry = optionExpiryForYear(parsed, year);
    if (expiry && expiry >= tradeDateIso) {
      if (parsed.weekly && isoToMs(expiry) - isoToMs(tradeDateIso) > 42 * DAY_MS) {
        return null;
      }
      return expiry;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Séries, resultado realizado e exercício
// ---------------------------------------------------------------------------

export interface DerivativeRealizedEvent {
  /** Data do encerramento ou do vencimento (pó), YYYY-MM-DD */
  date: string;
  code: string;
  optionType: OptionType;
  expiry: string;
  quantity: number;
  /** Ganho (+) ou perda (-) realizado em R$ */
  result: number;
  /** Day trade (compra e venda da série no mesmo dia) x caixa comum */
  dayTrade: boolean;
  kind: 'close' | 'expiry';
  /** Prêmio bruto da perna de encerramento (venda) no evento, p/ exibição */
  proceeds: number;
  /** Custo/prêmio da posição encerrada no evento */
  cost: number;
  /**
   * Taxas estimadas das pernas reconhecidas neste evento (abertura +
   * zeragem; pó: só abertura; day trade: as duas pernas), quando a
   * análise recebe a configuração de corretoras. `result` já vem
   * líquido delas nesse caso; sem configuração, 0 e resultado bruto.
   */
  fees: number;
  feeAllocations: BrokerFeeAllocation[];
}

export interface DerivativeExercise {
  /** Operação da ação liquidada (compra/venda) casada com o exercício */
  stockOperationId: string | null;
  /** Data da liquidação da ação (D+2; extrato) */
  date: string;
  /**
   * Data fiscal do exercício: vencimento (exercício no vencimento) ou
   * exercício antecipado estimado (liquidação - 2 dias úteis). É o mês
   * desta data que conta no IR, não o da liquidação.
   */
  exerciseDate: string;
  code: string;
  expiry: string;
  optionType: OptionType;
  /** Lado da ação liquidada: 'buy' (long call/short put) ou 'sell' */
  stockSide: 'buy' | 'sell';
  quantity: number;
  /**
   * Ajuste do prêmio sobre a ação: somar ao custo da compra ou ao valor
   * da venda. Long call exercida: +prêmio pago; short put: -prêmio
   * recebido; short call: +prêmio recebido; long put: -prêmio pago.
   */
  premiumAdjustment: number;
  /** Taxa estimada da perna de abertura da opção exercida (mês do exercício). */
  openingFees: number;
  feeAllocations: BrokerFeeAllocation[];
  /** Corretora da liquidação da ação (cobra o exercício), se informada. */
  stockBrokerId: string | null;
  /** true quando a flag manual na liquidação confirmou o exercício */
  flagged: boolean;
}

export interface DerivativeSeriesSummary {
  code: string;
  underlying: string;
  optionType: OptionType;
  expiry: string;
  weekly: 1 | 2 | 4 | 5 | null;
  /** Prêmio total comprado (compras da série) */
  premiumBought: number;
  /** Prêmio total lançado/vendido (vendas da série) */
  premiumSold: number;
  /** Quantidade aberta com sinal (+ comprado, - lançado) após o vencimento */
  openQuantity: number;
  /** Quantidade aberta antes do vencimento (zeragem/exercício/pó) */
  positionAtExpiry: number;
  /** Resultado realizado da série (zeragem + pó), sem o prêmio exercido */
  realizedResult: number;
  /** Resultado day trade incluído no realizado */
  dayTradeResult: number;
  status:
    | 'open'
    | 'closed'
    | 'expired'
    | 'exercised'
    | 'partial_exercise'
    /** Vencida, mas a janela de liquidação (D+4) ainda não passou: pó não apurado */
    | 'provisional_expiry';
  /** Data do último encerramento, quando zerada antes do vencimento */
  closedAt: string | null;
  /** Primeira alocação de exercício (compatibilidade); ver `exercises` */
  exercise: DerivativeExercise | null;
  /** Todas as alocações de exercício (liquidação pode vir partida) */
  exercises: DerivativeExercise[];
  /** Limitações/avisos da série (exercício parcial, detecção provável) */
  warnings: string[];
  warningDetails: DerivativeWarning[];
  operations: DerivativeOperationLike[];
}

export interface DerivativeWarning {
  /** Data a que o aviso se refere (vencimento/liquidação), YYYY-MM-DD ou null */
  date: string | null;
  message: string;
}

/** Prêmios de um dia, para o IRRF de opções (ver taxDarf). */
export interface DerivativePremiumDay {
  date: string;
  /**
   * Soma algébrica dos prêmios comuns do dia: vendas (+) menos compras
   * (-), excluída a porção casada como day trade. IRRF comum de
   * 0,005% incide sobre o valor positivo do dia.
   */
  commonPremiumNet: number;
  /** Resultado day trade de opções do dia (IRRF de 1% se positivo) */
  dayTradeResult: number;
}

export interface DerivativeSummary {
  series: DerivativeSeriesSummary[];
  /** Soma do resultado realizado de todas as séries do papel */
  totalRealized: number;
  /** Eventos realizados (zeragem/pó) para IR e rentabilidade */
  events: DerivativeRealizedEvent[];
  /**
   * Ajuste de prêmio por operação da ação (id -> R$ a somar no custo da
   * compra ou no valor da venda), vindo de exercício detectado/marcado.
   */
  stockAdjustments: Map<string, number>;
  /**
   * Alocações de exercício por operação da ação (id -> alocações), para
   * o IR segregar a porção exercida da negociação comum na mesma
   * operação (isenção de 20k, mês do exercício, sem day trade/IRRF).
   */
  stockExerciseAllocations: Map<string, DerivativeExercise[]>;
  /** Prêmios por dia (IRRF de opções); exercício não gera prêmio aqui */
  premiumDays: DerivativePremiumDay[];
  warnings: string[];
  warningDetails: DerivativeWarning[];
}

const EPS = 1e-9;
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Data local YYYY-MM-DD de Timestamp/Date/string (mesma regra do app). */
export function derivativeOpDateIso(value: unknown): string {
  if (!value) return '';
  let date: Date;
  if (value instanceof Date) date = value;
  else if (typeof value === 'object') {
    const ts = value as { toDate?: unknown; seconds?: unknown };
    if (typeof ts.toDate === 'function') date = (ts.toDate as () => Date)();
    else if (typeof ts.seconds === 'number') date = new Date(ts.seconds * 1000);
    else date = new Date(value as unknown as string);
  } else {
    date = new Date(value as string | number);
  }
  if (isNaN(date.getTime()) || !date.getTime()) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function opAmount(op: DerivativeOperationLike): number {
  const amount = Math.abs(Number(op.amount) || 0);
  if (amount > 0) return amount;
  return Math.abs(Number(op.quantity) || 0) * Math.abs(Number(op.unitPrice) || 0);
}

interface OpenFeeEntry {
  allocation: BrokerFeeAllocation;
}

interface SeriesState {
  parsed: ParsedOptionCode;
  expiry: string;
  operations: DerivativeOperationLike[];
  premiumBought: number;
  premiumSold: number;
  openQuantity: number;
  avgPremium: number;
  realizedResult: number;
  dayTradeResult: number;
  closedAt: string | null;
  events: DerivativeRealizedEvent[];
  /** Taxas das pernas de abertura ainda não reconhecidas (prêmio médio). */
  feePool: OpenFeeEntry[];
}

/**
 * Strike provável a partir dos dígitos do código, na escala do preço da
 * ação liquidada (219 pode ser 21,9 ou 219; 11 pode ser 11 ou 1,1).
 * Devolve a diferença relativa para o candidato mais próximo.
 */
function strikeDistance(strikeDigits: string, stockPrice: number): number {
  const digits = Number(strikeDigits);
  if (!(digits > 0) || !(stockPrice > 0)) return Number.POSITIVE_INFINITY;
  let best = Number.POSITIVE_INFINITY;
  for (const divisor of [1, 10, 100, 1000]) {
    const strike = digits / divisor;
    best = Math.min(best, Math.abs(strike - stockPrice) / stockPrice);
  }
  return best;
}

/**
 * Analisa as operações de um ativo (ação + derivativos ligados a ele):
 * agrupa por série (código + vencimento), apura zeragem/day trade/pó e
 * detecta exercício casando a posição aberta no vencimento com a
 * liquidação da ação (compra/venda) na janela de liquidação (vencimento
 * até D+4 úteis), na direção certa e com preço perto do strike. A
 * liquidação pode vir partida em várias operações. A flag manual
 * `derivativeExerciseCode` na liquidação tem prioridade global (casa
 * antes da detecção automática de qualquer série) e dispensa
 * janela/preço — é o caminho do exercício antecipado e da liquidação
 * fora da janela. Sem flag, liquidação antecipada/fora da janela ou com
 * preço longe do strike gera aviso visível, nunca pó silencioso.
 *
 * `todayIso` decide o pó: série vencida só apura pó depois que a janela
 * de liquidação passa (antes fica provisória, sem evento, porque a
 * liquidação do exercício ainda pode chegar). Operação de opção após o
 * vencimento é ignorada com alerta — o pó fica no vencimento.
 */
export function analyzeDerivatives(
  operations: DerivativeOperationLike[],
  todayIso?: string,
  brokerFees?: BrokerFeeConfig[]
): DerivativeSummary {
  // Sem configuração (tela/API de posição): resultado bruto, como antes.
  // Com configuração (IR/DARF, mesmo lista vazia): taxas das pernas são
  // reconhecidas no encerramento/vencimento/exercício e o resultado dos
  // eventos vem líquido; sem corretora na operação, taxa zero sinalizada.
  const feesEnabled = brokerFees !== undefined;
  const feeFor = (
    brokerId: string | null | undefined,
    kind: 'option' | 'day_trade',
    fraction: number,
    operationId?: string | null
  ): BrokerFeeAllocation | null =>
    feesEnabled
      ? feeAllocationFor(brokerFees, brokerId, kind, { fraction, operationId })
      : null;
  const scaleAllocation = (
    allocation: BrokerFeeAllocation | null,
    ratio: number
  ): BrokerFeeAllocation | null =>
    allocation ? { ...allocation, amount: round2(allocation.amount * ratio) } : null;
  const pushFeePool = (state: SeriesState, allocation: BrokerFeeAllocation | null) => {
    if (!allocation) return;
    state.feePool.push({ allocation });
  };
  // Reconhece a fração da posição (prêmio médio) que está encerrando/
  // exercendo/vencendo, de TODAS as pernas de abertura ainda no pool
  // — não FIFO, para a taxa exibida reconciliar com o prêmio médio.
  const consumeFeePool = (
    state: SeriesState,
    quantity: number,
    positionQuantity: number
  ): BrokerFeeAllocation[] => {
    const fraction =
      positionQuantity > EPS ? Math.min(1, Math.max(0, quantity / positionQuantity)) : 1;
    const allocations: BrokerFeeAllocation[] = [];
    for (const entry of state.feePool) {
      const amount = round2(entry.allocation.amount * fraction);
      allocations.push({ ...entry.allocation, amount });
      entry.allocation = {
        ...entry.allocation,
        amount: round2(entry.allocation.amount - amount),
      };
    }
    for (let idx = state.feePool.length - 1; idx >= 0; idx--) {
      const allocation = state.feePool[idx].allocation;
      if (allocation.amount <= 0 && !allocation.missingBroker && !allocation.unknownBroker) {
        state.feePool.splice(idx, 1);
      }
    }
    if (fraction >= 1) state.feePool.length = 0;
    return allocations;
  };
  const feesOf = (allocations: BrokerFeeAllocation[]) =>
    round2(allocations.reduce((sum, allocation) => sum + allocation.amount, 0));
  const today = todayIso && isIsoDay(todayIso) ? todayIso : derivativeOpDateIso(new Date());
  const warningDetails: DerivativeWarning[] = [];
  const warn = (date: string | null, message: string) =>
    warningDetails.push({ date, message });
  const derivativeOps = operations.filter((op) => op.type === 'derivative');
  const stockOps = operations
    .filter((op) => op.type === 'buy' || op.type === 'sell')
    .map((op) => ({ op, date: derivativeOpDateIso(op.date) }))
    .filter((entry) => entry.date)
    .sort((a, b) => a.date.localeCompare(b.date));

  // Agrupa por série: código + vencimento (gravado ou inferido da 1ª data).
  const bySeries = new Map<string, SeriesState>();
  const sortedDerivativeOps = [...derivativeOps].sort((a, b) => {
    const diff = derivativeOpDateIso(a.date).localeCompare(derivativeOpDateIso(b.date));
    if (diff !== 0) return diff;
    return derivativeOpDateIso(a.createdAt).localeCompare(derivativeOpDateIso(b.createdAt));
  });
  for (const op of sortedDerivativeOps) {
    const parsed = parseOptionCode(op.derivativeCode);
    const date = derivativeOpDateIso(op.date);
    if (!parsed || !date) {
      warn(
        date || null,
        `Operação de derivativo sem código de opção válido (${String(op.derivativeCode ?? '?')}) ignorada no cálculo.`
      );
      continue;
    }
    if (op.derivativeSide !== 'buy' && op.derivativeSide !== 'sell') {
      warn(
        date,
        `${parsed.code} em ${date}: lado da opção inválido (${String(op.derivativeSide ?? 'ausente')}); operação ignorada — confira o lançamento.`
      );
      continue;
    }
    if (!(Math.abs(Number(op.quantity) || 0) > EPS) || !(opAmount(op) > EPS)) {
      warn(
        date,
        `${parsed.code} em ${date}: quantidade/prêmio zerado; operação ignorada — confira o lançamento.`
      );
      continue;
    }
    if (
      typeof op.derivativeUnderlying === 'string' &&
      op.derivativeUnderlying.trim() &&
      op.derivativeUnderlying.trim().toUpperCase() !== parsed.underlying
    ) {
      warn(
        date,
        `${parsed.code}: ativo-base gravado (${op.derivativeUnderlying}) não bate com o prefixo do código (${parsed.underlying}); usando o código.`
      );
    }
    let expiry: string | null;
    if (isIsoDay(op.derivativeExpiry)) {
      expiry = op.derivativeExpiry;
      const expiryMonth = Number(expiry.slice(5, 7));
      const monthDiff = Math.min(
        Math.abs(expiryMonth - parsed.month),
        12 - Math.abs(expiryMonth - parsed.month)
      );
      if (monthDiff > 1) {
        warn(
          date,
          `${parsed.code}: vencimento gravado ${expiry} não bate com o mês da letra do código; confira o vencimento.`
        );
      }
    } else {
      if (op.derivativeExpiry) {
        warn(
          date,
          `${parsed.code}: vencimento gravado inválido (${String(op.derivativeExpiry)}); recalculando pelo calendário B3.`
        );
      }
      expiry = inferOptionExpiry(parsed.code, date);
    }
    if (!expiry) {
      warn(
        date,
        `Não consegui calcular o vencimento de ${parsed.code} a partir de ${date} (semanal fora da janela de ~6 semanas ou anterior a 2024 exige revisão); operação ignorada.`
      );
      continue;
    }
    const key = `${parsed.code}|${expiry}`;
    let state = bySeries.get(key);
    if (!state) {
      state = {
        parsed,
        expiry,
        operations: [],
        premiumBought: 0,
        premiumSold: 0,
        openQuantity: 0,
        avgPremium: 0,
        realizedResult: 0,
        dayTradeResult: 0,
        closedAt: null,
        events: [],
        feePool: [],
      };
      bySeries.set(key, state);
    }
    state.operations.push(op);
  }

  const states = [...bySeries.values()].sort(
    (a, b) => a.expiry.localeCompare(b.expiry) || a.parsed.code.localeCompare(b.parsed.code)
  );

  // Prêmios por dia (IRRF de opções): soma algébrica comum + day trade.
  const premiumDayMap = new Map<string, DerivativePremiumDay>();
  const premiumDay = (date: string) => {
    let entry = premiumDayMap.get(date);
    if (!entry) {
      entry = { date, commonPremiumNet: 0, dayTradeResult: 0 };
      premiumDayMap.set(date, entry);
    }
    return entry;
  };

  interface SeriesWork {
    state: SeriesState;
    positionAtExpiry: number;
    remaining: number;
    exercises: DerivativeExercise[];
    warnings: DerivativeWarning[];
    provisionalDust: boolean;
  }
  const work = new Map<SeriesState, SeriesWork>();

  for (const state of states) {
    const { parsed, expiry } = state;
    const seriesWarnings: DerivativeWarning[] = [];
    const inWindowOps: DerivativeOperationLike[] = [];
    for (const op of state.operations) {
      const date = derivativeOpDateIso(op.date);
      if (date > expiry) {
        seriesWarnings.push({
          date: expiry,
          message: `${parsed.code}: operação em ${date}, após o vencimento ${expiry}, ignorada — o resultado (pó/exercício) fica no vencimento; confira a data/vencimento gravado.`,
        });
      } else {
        inWindowOps.push(op);
      }
    }

    const byDay = new Map<string, DerivativeOperationLike[]>();
    for (const op of inWindowOps) {
      const date = derivativeOpDateIso(op.date);
      const list = byDay.get(date) || [];
      list.push(op);
      byDay.set(date, list);
    }

    interface TradeMeta {
      brokerId: string | null;
      operationId: string | null;
      /** Quantidade total da operação (rateio da taxa fixa por porção). */
      totalQuantity: number;
    }
    const applyTrade = (
      side: DerivativeSide,
      quantity: number,
      amount: number,
      date: string,
      meta: TradeMeta
    ) => {
      if (quantity <= EPS) return;
      const premium = amount / quantity;
      const signed = side === 'buy' ? quantity : -quantity;
      // Taxa desta porção da operação; reconhecida na zeragem (perna de
      // fechamento) ou diferida no pool (perna de abertura).
      const tradeFee = feeFor(
        meta.brokerId,
        'option',
        meta.totalQuantity > EPS ? quantity / meta.totalQuantity : 1,
        meta.operationId
      );
      if (Math.abs(state.openQuantity) <= EPS || (state.openQuantity > 0) === (signed > 0)) {
        const newQuantity = state.openQuantity + signed;
        state.avgPremium =
          (state.avgPremium * Math.abs(state.openQuantity) + amount) / Math.abs(newQuantity);
        state.openQuantity = newQuantity;
        state.closedAt = null;
        pushFeePool(state, tradeFee);
        return;
      }
      // Zeragem (parcial ou total) contra a posição aberta.
      const closeQty = Math.min(Math.abs(state.openQuantity), quantity);
      const wasLong = state.openQuantity > 0;
      const grossResult = wasLong
        ? (premium - state.avgPremium) * closeQty
        : (state.avgPremium - premium) * closeQty;
      // Zeragem reconhece as duas pernas: abertura (pool, prêmio médio) + esta.
      const closingFee = scaleAllocation(tradeFee, quantity > EPS ? closeQty / quantity : 1);
      const feeAllocations = [
        ...consumeFeePool(state, closeQty, Math.abs(state.openQuantity)),
        ...(closingFee ? [closingFee] : []),
      ];
      const fees = feesOf(feeAllocations);
      const event: DerivativeRealizedEvent = {
        date,
        code: parsed.code,
        optionType: parsed.optionType,
        expiry,
        quantity: closeQty,
        result: round2(grossResult - fees),
        dayTrade: false,
        kind: 'close',
        proceeds: round2(wasLong ? premium * closeQty : state.avgPremium * closeQty),
        cost: round2(wasLong ? state.avgPremium * closeQty : premium * closeQty),
        fees,
        feeAllocations,
      };
      state.events.push(event);
      state.realizedResult = round2(state.realizedResult + event.result);
      state.openQuantity += wasLong ? -closeQty : closeQty;
      if (Math.abs(state.openQuantity) <= EPS) {
        state.openQuantity = 0;
        state.avgPremium = 0;
        state.closedAt = date;
      }
      const remainder = quantity - closeQty;
      if (remainder > EPS) {
        // Virada de mão: o excedente abre posição contrária no prêmio do dia.
        state.openQuantity = side === 'buy' ? remainder : -remainder;
        state.avgPremium = premium;
        state.closedAt = null;
        pushFeePool(
          state,
          scaleAllocation(tradeFee, quantity > EPS ? remainder / quantity : 0)
        );
      }
    };

    for (const date of [...byDay.keys()].sort()) {
      const dayOps = byDay.get(date) || [];
      // Day trade FIFO: primeiro lote de compra casa com o primeiro de
      // venda do dia (não a média do dia).
      interface Lot {
        quantity: number;
        unitPremium: number;
        brokerId: string | null;
        operationId: string | null;
        totalQuantity: number;
      }
      const buyLots: Lot[] = [];
      const sellLots: Lot[] = [];
      for (const op of dayOps) {
        const quantity = Math.abs(Number(op.quantity) || 0);
        const amount = opAmount(op);
        const lot: Lot = {
          quantity,
          unitPremium: quantity > 0 ? amount / quantity : 0,
          brokerId: op.brokerId ?? null,
          operationId: op.id ?? null,
          totalQuantity: quantity,
        };
        if (op.derivativeSide === 'sell') {
          sellLots.push(lot);
          state.premiumSold = round2(state.premiumSold + amount);
        } else {
          buyLots.push(lot);
          state.premiumBought = round2(state.premiumBought + amount);
        }
      }
      while (buyLots.length > 0 && sellLots.length > 0) {
        const buy = buyLots[0];
        const sell = sellLots[0];
        const quantity = Math.min(buy.quantity, sell.quantity);
        const proceeds = sell.unitPremium * quantity;
        const cost = buy.unitPremium * quantity;
        if (buy.brokerId && sell.brokerId && buy.brokerId !== sell.brokerId) {
          const message = `${parsed.code} em ${date}: compra e venda no mesmo dia em corretoras diferentes (${buy.brokerId} x ${sell.brokerId}) tratadas como day trade — day trade exige o mesmo intermediário; confira.`;
          if (!seriesWarnings.some((warning) => warning.message === message)) {
            seriesWarnings.push({ date, message });
          }
        }
        // Day trade: as duas pernas pagam a taxa de day trade da
        // corretora de cada uma, deduzidas na caixa day do mês.
        const feeAllocations = [
          feeFor(buy.brokerId, 'day_trade', buy.totalQuantity > EPS ? quantity / buy.totalQuantity : 1, buy.operationId),
          feeFor(sell.brokerId, 'day_trade', sell.totalQuantity > EPS ? quantity / sell.totalQuantity : 1, sell.operationId),
        ].filter((allocation): allocation is BrokerFeeAllocation => allocation !== null);
        const fees = feesOf(feeAllocations);
        const event: DerivativeRealizedEvent = {
          date,
          code: parsed.code,
          optionType: parsed.optionType,
          expiry,
          quantity,
          result: round2(proceeds - cost - fees),
          dayTrade: true,
          kind: 'close',
          proceeds: round2(proceeds),
          cost: round2(cost),
          fees,
          feeAllocations,
        };
        state.events.push(event);
        state.realizedResult = round2(state.realizedResult + event.result);
        state.dayTradeResult = round2(state.dayTradeResult + event.result);
        premiumDay(date).dayTradeResult = round2(
          premiumDay(date).dayTradeResult + event.result
        );
        buy.quantity -= quantity;
        sell.quantity -= quantity;
        if (buy.quantity <= EPS) buyLots.shift();
        if (sell.quantity <= EPS) sellLots.shift();
      }
      // Restante comum do dia: prêmio algébrico (venda +, compra -) e
      // posição/zeragem lote a lote, na ordem.
      for (const lot of sellLots) {
        premiumDay(date).commonPremiumNet = round2(
          premiumDay(date).commonPremiumNet + lot.unitPremium * lot.quantity
        );
        applyTrade('sell', lot.quantity, lot.unitPremium * lot.quantity, date, lot);
      }
      for (const lot of buyLots) {
        premiumDay(date).commonPremiumNet = round2(
          premiumDay(date).commonPremiumNet - lot.unitPremium * lot.quantity
        );
        applyTrade('buy', lot.quantity, lot.unitPremium * lot.quantity, date, lot);
      }
    }

    work.set(state, {
      state,
      positionAtExpiry: state.openQuantity,
      remaining: Math.abs(state.openQuantity),
      exercises: [],
      warnings: seriesWarnings,
      provisionalDust: false,
    });
  }

  // Quantidade de cada liquidação da ação já consumida por exercício
  // (uma liquidação não exerce duas séries com a mesma quantidade).
  const stockQtyConsumed = new Map<string, number>();
  const stockAdjustments = new Map<string, number>();
  const stockExerciseAllocations = new Map<string, DerivativeExercise[]>();
  const stockAvailable = (entry: (typeof stockOps)[number]) =>
    Math.abs(Number(entry.op.quantity) || 0) -
    (entry.op.id ? stockQtyConsumed.get(entry.op.id) || 0 : 0);
  const flagOf = (entry: (typeof stockOps)[number]) =>
    typeof entry.op.derivativeExerciseCode === 'string' &&
    entry.op.derivativeExerciseCode.trim()
      ? entry.op.derivativeExerciseCode.trim().toUpperCase()
      : null;

  const allocateExercise = (
    seriesWork: SeriesWork,
    entry: (typeof stockOps)[number],
    quantity: number,
    flagged: boolean
  ) => {
    const { state } = seriesWork;
    const { parsed, expiry } = state;
    const long = seriesWork.positionAtExpiry > 0;
    const stockSide: 'buy' | 'sell' = (parsed.optionType === 'call') === long ? 'buy' : 'sell';
    // Prêmio da parte exercida ajusta a ação, não vira resultado:
    // long call +prêmio no custo; short put -prêmio no custo;
    // short call +prêmio na venda; long put -prêmio na venda.
    const premiumPortion = state.avgPremium * quantity;
    const signedAdjustment =
      parsed.optionType === 'call' ? Math.abs(premiumPortion) : -Math.abs(premiumPortion);
    let exerciseDate = expiry;
    if (flagged && entry.date <= expiry) {
      // Liquidação antecipada: exercício estimado D-2 úteis da liquidação.
      const firstTrade = derivativeOpDateIso(state.operations[0]?.date);
      const estimated = addB3BusinessDays(entry.date, -2);
      exerciseDate = firstTrade && estimated < firstTrade ? entry.date : estimated;
      if (entry.date < expiry) {
        seriesWork.warnings.push({
          date: exerciseDate,
          message: `${parsed.code}: exercício antecipado marcado (liquidação em ${entry.date}); mês fiscal estimado pelo exercício em ${exerciseDate} (D-2 da liquidação) — confira com a nota.`,
        });
      }
    }
    // Exercício reconhece a taxa da perna de abertura da opção no mês
    // do exercício (a taxa do exercício em si quem calcula é o IR, pelo
    // volume financeiro da liquidação e modo da corretora).
    const feeAllocations = consumeFeePool(state, quantity, seriesWork.remaining);
    const exercise: DerivativeExercise = {
      stockOperationId: entry.op.id ?? null,
      date: entry.date,
      exerciseDate,
      code: parsed.code,
      expiry,
      optionType: parsed.optionType,
      stockSide,
      quantity,
      premiumAdjustment: round2(signedAdjustment),
      openingFees: feesOf(feeAllocations),
      feeAllocations,
      stockBrokerId: entry.op.brokerId ?? null,
      flagged,
    };
    seriesWork.exercises.push(exercise);
    seriesWork.remaining = Math.max(0, seriesWork.remaining - quantity);
    if (entry.op.id) {
      stockQtyConsumed.set(entry.op.id, (stockQtyConsumed.get(entry.op.id) || 0) + quantity);
      stockAdjustments.set(
        entry.op.id,
        round2((stockAdjustments.get(entry.op.id) || 0) + signedAdjustment)
      );
      const list = stockExerciseAllocations.get(entry.op.id) || [];
      list.push(exercise);
      stockExerciseAllocations.set(entry.op.id, list);
    }
    if (!flagged) {
      seriesWork.warnings.push({
        date: expiry,
        message: `Exercício provável de ${parsed.code} detectado pela liquidação da ação em ${entry.date}; confira com a nota/extrato.`,
      });
    }
  };

  const stockSideOf = (seriesWork: SeriesWork): 'buy' | 'sell' =>
    (seriesWork.state.parsed.optionType === 'call') ===
    (seriesWork.positionAtExpiry > 0)
      ? 'buy'
      : 'sell';

  // 1) Flag manual tem prioridade global: casa antes de qualquer
  // detecção automática, mesmo com liquidação fora da janela/preço.
  for (const entry of stockOps) {
    const flag = flagOf(entry);
    if (!flag) continue;
    if (!parseOptionCode(flag)) {
      warn(
        entry.date,
        `Flag de exercício inválida (${flag}) na operação da ação em ${entry.date}; ignorada.`
      );
      continue;
    }
    const candidates = states
      .map((state) => work.get(state)!)
      .filter(
        (seriesWork) =>
          seriesWork.state.parsed.code === flag &&
          seriesWork.remaining > EPS &&
          entry.op.type === stockSideOf(seriesWork) &&
          stockAvailable(entry) > EPS
      )
      .sort((a, b) => {
        // Vencimento mais próximo da liquidação (sem passar dela, se houver).
        const aPast = a.state.expiry <= entry.date ? 0 : 1;
        const bPast = b.state.expiry <= entry.date ? 0 : 1;
        if (aPast !== bPast) return aPast - bPast;
        return aPast === 0
          ? b.state.expiry.localeCompare(a.state.expiry)
          : a.state.expiry.localeCompare(b.state.expiry);
      });
    if (candidates.length === 0) {
      warn(
        entry.date,
        `Liquidação da ação em ${entry.date} marcada como exercício de ${flag}, mas não há posição aberta dessa série neste card — confira se a opção está lançada em outro card ou se a flag está no papel errado. O prêmio não foi ajustado.`
      );
      continue;
    }
    const target = candidates[0];
    allocateExercise(
      target,
      entry,
      Math.min(stockAvailable(entry), target.remaining),
      true
    );
  }

  // 2) Detecção automática na janela de liquidação, com liquidação
  // partida (várias operações somam) e desempate por proximidade da
  // janela, distância do strike, data e preço.
  for (const state of states) {
    const seriesWork = work.get(state)!;
    const { parsed, expiry } = state;
    if (seriesWork.remaining <= EPS || expiry > today) continue;
    const stockSide = stockSideOf(seriesWork);
    const unitPriceOf = (entry: (typeof stockOps)[number]) => {
      const qty = Math.abs(Number(entry.op.quantity) || 0);
      return (
        Math.abs(Number(entry.op.unitPrice) || 0) ||
        (qty > 0 ? opAmount(entry.op) / qty : 0)
      );
    };
    const candidates = stockOps
      .filter((entry) => entry.op.type === stockSide && !flagOf(entry))
      .map((entry) => ({
        entry,
        diff: b3BusinessDayDiff(expiry, entry.date),
        strikeDist: strikeDistance(parsed.strikeDigits, unitPriceOf(entry)),
        unitPrice: unitPriceOf(entry),
      }))
      .filter(
        (candidate) =>
          candidate.diff >= 0 &&
          candidate.diff <= 4 &&
          candidate.strikeDist <= 0.06 &&
          stockAvailable(candidate.entry) > EPS
      )
      .sort(
        (a, b) =>
          a.diff - b.diff ||
          a.strikeDist - b.strikeDist ||
          a.entry.date.localeCompare(b.entry.date) ||
          a.unitPrice - b.unitPrice
      );
    for (const candidate of candidates) {
      if (seriesWork.remaining <= EPS) break;
      allocateExercise(
        seriesWork,
        candidate.entry,
        Math.min(stockAvailable(candidate.entry), seriesWork.remaining),
        false
      );
    }

    // Avisos de quase-casamento: nunca pó silencioso.
    if (seriesWork.remaining > EPS) {
      const openQty = Math.abs(seriesWork.positionAtExpiry);
      for (const entry of stockOps) {
        if (entry.op.type !== stockSide || flagOf(entry)) continue;
        const available = stockAvailable(entry);
        if (available <= EPS) continue;
        const diff = b3BusinessDayDiff(expiry, entry.date);
        const strikeDist = strikeDistance(parsed.strikeDigits, unitPriceOf(entry));
        if (
          diff >= -10 &&
          diff < 0 &&
          strikeDist <= 0.06 &&
          available >= seriesWork.remaining * 0.5
        ) {
          seriesWork.warnings.push({
            date: expiry,
            message: `${parsed.code}: liquidação da ação em ${entry.date}, antes do vencimento ${expiry}, com quantidade/preço de exercício antecipado — se foi exercício, marque a flag derivativeExerciseCode nessa operação; sem a marca, o restante vira pó.`,
          });
        } else if (
          diff > 4 &&
          diff <= 15 &&
          strikeDist <= 0.06 &&
          available >= seriesWork.remaining * 0.5
        ) {
          seriesWork.warnings.push({
            date: expiry,
            message: `${parsed.code}: liquidação da ação em ${entry.date}, fora da janela de liquidação do vencimento ${expiry}, com quantidade/preço de exercício — se foi exercício, marque a flag derivativeExerciseCode nessa operação; sem a marca, o restante vira pó.`,
          });
        } else if (
          diff >= 0 &&
          diff <= 4 &&
          strikeDist > 0.06 &&
          strikeDist <= 0.25 &&
          available >= seriesWork.remaining * 0.99
        ) {
          seriesWork.warnings.push({
            date: expiry,
            message: `${parsed.code}: liquidação da ação em ${entry.date} na janela do vencimento, com quantidade casando mas preço longe do strike do código — se foi exercício, marque a flag derivativeExerciseCode; sem a marca, o restante vira pó.`,
          });
        }
      }
      if (seriesWork.exercises.length > 0) {
        const exercisedQty = openQty - seriesWork.remaining;
        seriesWork.warnings.push({
          date: expiry,
          message: `Exercício parcial de ${parsed.code}: ${exercisedQty} de ${openQty} exercidas; o restante é tratado como pó no vencimento — limitação, confira.`,
        });
      }
    }
  }

  const seriesSummaries: DerivativeSeriesSummary[] = [];
  const allEvents: DerivativeRealizedEvent[] = [];

  for (const state of states) {
    const seriesWork = work.get(state)!;
    const { parsed, expiry } = state;
    const positionAtExpiry = seriesWork.positionAtExpiry;
    const exercisedQty = seriesWork.exercises.reduce((sum, e) => sum + e.quantity, 0);
    let status: DerivativeSeriesSummary['status'];

    if (seriesWork.remaining > EPS && expiry <= today) {
      const windowEnd = addB3BusinessDays(expiry, 4);
      if (today <= windowEnd) {
        // Janela de liquidação ainda aberta: pó provisório, não apurado.
        seriesWork.provisionalDust = true;
        seriesWork.warnings.push({
          date: expiry,
          message: `${parsed.code} venceu em ${expiry} e a janela de liquidação vai até ${windowEnd}: pó provisório, ainda não apurado no IR — se houver exercício, a liquidação da ação (D+2) ajusta o prêmio em vez de virar pó.`,
        });
        status = exercisedQty > EPS ? 'partial_exercise' : 'provisional_expiry';
      } else {
        const long = positionAtExpiry > 0;
        const dustQty = seriesWork.remaining;
        const grossResult = long ? -state.avgPremium * dustQty : state.avgPremium * dustQty;
        // Pó reconhece as duas pernas no mês do vencimento: abertura
        // (pool) + perna do vencimento, espelhada por ordem de abertura
        // na mesma corretora — opção paga taxa na abertura e no
        // encerramento/vencimento, não só na abertura.
        const openingFees = consumeFeePool(state, dustQty, dustQty);
        const feeAllocations = [
          ...openingFees,
          ...openingFees.map((fee) => ({ ...fee })),
        ];
        const fees = feesOf(feeAllocations);
        const event: DerivativeRealizedEvent = {
          date: expiry,
          code: parsed.code,
          optionType: parsed.optionType,
          expiry,
          quantity: dustQty,
          result: round2(grossResult - fees),
          dayTrade: false,
          kind: 'expiry',
          proceeds: round2(long ? 0 : state.avgPremium * dustQty),
          cost: round2(long ? state.avgPremium * dustQty : 0),
          fees,
          feeAllocations,
        };
        state.events.push(event);
        state.realizedResult = round2(state.realizedResult + event.result);
        status = exercisedQty > EPS ? 'partial_exercise' : 'expired';
      }
    } else if (exercisedQty > EPS && seriesWork.remaining <= EPS) {
      status = 'exercised';
    } else if (exercisedQty > EPS) {
      status = 'partial_exercise';
    } else if (Math.abs(positionAtExpiry) <= EPS) {
      status = state.closedAt ? 'closed' : expiry > today ? 'open' : 'expired';
    } else {
      status = 'open';
    }

    const openQuantity =
      expiry > today || seriesWork.provisionalDust
        ? Math.sign(positionAtExpiry) * seriesWork.remaining
        : 0;
    if (expiry <= today && !seriesWork.provisionalDust) {
      state.openQuantity = 0;
      state.avgPremium = 0;
    }

    allEvents.push(...state.events);
    seriesSummaries.push({
      code: parsed.code,
      underlying: parsed.underlying,
      optionType: parsed.optionType,
      expiry,
      weekly: parsed.weekly,
      premiumBought: state.premiumBought,
      premiumSold: state.premiumSold,
      openQuantity,
      positionAtExpiry,
      realizedResult: state.realizedResult,
      dayTradeResult: state.dayTradeResult,
      status,
      closedAt: status === 'closed' ? state.closedAt : null,
      exercise: seriesWork.exercises[0] ?? null,
      exercises: seriesWork.exercises,
      warnings: seriesWork.warnings.map((w) => w.message),
      warningDetails: seriesWork.warnings,
      operations: state.operations,
    });
  }

  allEvents.sort((a, b) => a.date.localeCompare(b.date) || a.code.localeCompare(b.code));
  const premiumDays = [...premiumDayMap.values()]
    .map((entry) => ({
      date: entry.date,
      commonPremiumNet: round2(entry.commonPremiumNet),
      dayTradeResult: round2(entry.dayTradeResult),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    series: seriesSummaries,
    totalRealized: round2(seriesSummaries.reduce((sum, s) => sum + s.realizedResult, 0)),
    events: allEvents,
    stockAdjustments,
    stockExerciseAllocations,
    premiumDays,
    warnings: warningDetails.map((w) => w.message),
    warningDetails,
  };
}
