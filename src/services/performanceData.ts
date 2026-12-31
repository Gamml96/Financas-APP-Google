/**
 * Dados da rentabilidade histórica / evolução do patrimônio (Fase 2).
 *
 * Busca as séries públicas no endpoint interno autenticado `/api/history`
 * (Yahoo close/adjclose + cotas CVM) e o CDI em `/api/indices`, monta os
 * inputs do motor puro da fase 1 (`api/_lib/performance.ts`, importado
 * direto — é código sem I/O, o Vite inclui no bundle da tela lazy de
 * Investimentos) e devolve séries prontas para o gráfico.
 *
 * Nenhum dado de carteira sai do cliente: o endpoint só recebe tickers,
 * CNPJs de fundos e o range de datas, com o ID token da sessão.
 */

import {
  aggregatePerformance,
  assetSparkline,
  buildAssetPerformance,
  cdiIndexSeries,
  periodStart,
  pointsIndexSeries,
  slicePeriod,
  type AssetPerformance,
  type BenchmarkPoint,
  type DailyPoint,
  type PerformanceAssetInput,
  type PerformanceOperation,
  type PerformanceAssetType,
  type PerformancePeriod,
  type PortfolioPerformance,
  type PricePoint,
  type ValuePoint,
} from '../../api/_lib/performance';
import { auth } from '../firebase';
import {
  estimateFixedIncome,
  fetchIndices,
  isValidFixedIncomeConfig,
  loadCachedIndices,
  type IndicesData,
} from './fixedIncome';
import { isValidCnpj, normalizeCnpj } from './investmentFunds';
import { isValidTesouroBondRef, tesouroBondKey } from './tesouro';
import { normalizeTicker } from './investmentQuotes';
import { analyzeDerivatives } from './derivatives';
import {
  adjustModeOf,
  isTickerInvestment,
  toIsoDate,
  type Investment,
  type InvestmentOperation,
} from './investments';

export type { PerformancePeriod };
export type PerformanceClassFilter = PerformanceAssetType | 'all';

export interface HistorySeriesPayload {
  points: Array<[string, number]>;
  returnPoints: Array<[string, number]>;
  adjusted: boolean;
}

export interface HistoryPayload {
  series: Record<string, HistorySeriesPayload>;
  funds: Record<string, Array<[string, number, string | null]>>;
  /** Série de PU de venda por título do Tesouro ("selic|2029-03-01") */
  tesouro: Record<string, Array<[string, number]>>;
  errors: string[];
}

export interface PerformanceData {
  from: string;
  to: string;
  /** Série diária por ativo (janela cheia; recorte por período é local) */
  assets: AssetPerformance[];
  /** Motivo legível de exclusão por ativo, quando fora da curva */
  excludedReasons: Record<string, string>;
  /** true quando algum ticker veio sem adjclose (retorno só de preço) */
  hasUnadjusted: boolean;
  cdi: BenchmarkPoint[];
  ibov: BenchmarkPoint[];
  fetchedAt: string;
}

const MAX_FUND_MONTHS = 366;
const MAX_RANGE_DAYS = 3650;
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

/** Custo em fundo-meses (meses inclusivos + 1 de forward-fill), como no servidor. */
export function fundMonthsCost(fundCount: number, from: string, to: string): number {
  const months =
    (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
    (Number(to.slice(5, 7)) - Number(from.slice(5, 7))) +
    1;
  return fundCount * (months + 1);
}

/**
 * Divide os CNPJs em grupos que respeitam o teto de 366 fundo-meses por
 * requisição. Um fundo sozinho nunca estoura (range máximo ~122 meses).
 */
/**
 * Teto de tickers por requisição do /api/history (MAX_TICKERS=30 no
 * servidor, que corta o excedente em silêncio). Com a reconstrução B3 a
 * carteira passou de 30 papéis e os últimos da lista — inclusive FIIs
 * atuais — ficavam "sem histórico de cotação" sem nunca terem sido
 * buscados. Cliente busca em lotes abaixo do teto.
 */
export const MAX_TICKERS_PER_REQUEST = 25;

export function chunkTickers(tickers: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < tickers.length; i += MAX_TICKERS_PER_REQUEST) {
    chunks.push(tickers.slice(i, i + MAX_TICKERS_PER_REQUEST));
  }
  return chunks.length > 0 ? chunks : [[]];
}

export function chunkFunds(cnpjs: string[], from: string, to: string): string[][] {
  const perFund = fundMonthsCost(1, from, to);
  const maxPerChunk = Math.max(1, Math.floor(MAX_FUND_MONTHS / Math.max(1, perFund)));
  const chunks: string[][] = [];
  for (let i = 0; i < cnpjs.length; i += maxPerChunk) {
    chunks.push(cnpjs.slice(i, i + maxPerChunk));
  }
  return chunks;
}

/** Janela de busca: da operação mais antiga até hoje, presa a ~10 anos. */
export function performanceRange(
  operations: InvestmentOperation[],
  todayIso: string
): { from: string; to: string } | null {
  let earliest = '';
  for (const op of operations) {
    const iso = toIsoDate(op.date);
    if (!iso || iso > todayIso) continue;
    if (!earliest || iso < earliest) earliest = iso;
  }
  if (!earliest) return null;
  const floor = msToIso(isoToMs(todayIso) - MAX_RANGE_DAYS * DAY_MS);
  return { from: earliest < floor ? floor : earliest, to: todayIso };
}

export const HISTORY_NETWORK_ERROR_MESSAGE =
  'Não foi possível buscar o histórico agora. Verifique a conexão e tente novamente.';

/**
 * Fetch do histórico com um retry em falha de rede. A primeira chamada
 * em lambda fria pode estourar o tempo da função e derrubar a conexão
 * ("Failed to fetch" cru); a segunda reaproveita cache/single-flight do
 * servidor e costuma responder. Resposta HTTP (401/403/500) não é
 * retentada — só rejeição de rede. Erro final em português.
 */
export async function fetchHistoryWithRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  delayMs = 1000
): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch {
    // Respiro curto antes de retentar: não martela o servidor que
    // acabou de derrubar a conexão.
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      return await fetchFn(url, init);
    } catch {
      throw new Error(HISTORY_NETWORK_ERROR_MESSAGE);
    }
  }
}

async function fetchHistoryChunk(
  tickers: string[],
  funds: string[],
  from: string,
  to: string,
  tesouro: string[] = []
): Promise<HistoryPayload> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão expirada. Entre novamente para ver o histórico.');
  const token = await user.getIdToken();
  const params = new URLSearchParams({ from, to });
  if (tickers.length > 0) params.set('tickers', tickers.join(','));
  if (funds.length > 0) params.set('funds', funds.join(','));
  if (tesouro.length > 0) params.set('tesouro', tesouro.join(','));
  const response = await fetchHistoryWithRetry(fetch, `/api/history?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (response.status === 401) {
    throw new Error('Sessão expirada. Entre novamente para ver o histórico.');
  }
  if (response.status === 403) {
    throw new Error('Sua conta não está autorizada a consultar o histórico.');
  }
  if (!response.ok) {
    throw new Error(`Não foi possível buscar o histórico agora (${response.status}).`);
  }
  const data = (await response.json()) as Partial<HistoryPayload>;
  return {
    series: data.series || {},
    funds: data.funds || {},
    tesouro: data.tesouro || {},
    errors: data.errors || [],
  };
}

function toPricePoints(points: Array<[string, number]> | undefined): PricePoint[] {
  return (points || [])
    .filter((p) => Array.isArray(p) && typeof p[0] === 'string' && Number(p[1]) > 0)
    .map(([date, price]) => ({ date, price: Number(price) }));
}

/**
 * Valores diários estimados da renda fixa. Em janelas muito longas amostra
 * a cada 3 dias (mais dias de operação e o último), porque
 * estimateFixedIncome por dia varre os índices a cada chamada; o motor
 * faz forward-fill entre os pontos.
 */
export function fixedIncomeDailyValues(
  asset: Investment,
  operations: InvestmentOperation[],
  indices: IndicesData | null,
  from: string,
  to: string
): ValuePoint[] {
  if (!indices || !isValidFixedIncomeConfig(asset.fixedIncome)) return [];
  const totalDays = Math.round((isoToMs(to) - isoToMs(from)) / DAY_MS) + 1;
  const step = totalDays > 1100 ? 3 : 1;
  const opDays = new Set(
    operations.map((op) => toIsoDate(op.date)).filter((iso) => iso >= from && iso <= to)
  );
  // estimateFixedIncome soma TODAS as operações que recebe, prendendo as
  // futuras ao dia estimado com fator 1 — sem filtrar, um aporte de amanhã
  // já valia hoje na curva. Só entram operações até o dia (inclui âncora
  // futura, que também não pode valer antes da data dela).
  const datedOps = operations
    .map((op) => ({ op, iso: toIsoDate(op.date) }))
    .filter((entry) => entry.iso)
    .sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
  const values: ValuePoint[] = [];
  for (let i = 0; i < totalDays; i++) {
    const day = msToIso(isoToMs(from) + i * DAY_MS);
    if (i % step !== 0 && day !== to && !opDays.has(day)) continue;
    const opsUntilDay = datedOps.filter((entry) => entry.iso <= day).map((entry) => entry.op);
    const estimate = estimateFixedIncome(asset, opsUntilDay, indices, day);
    if (estimate && Number.isFinite(estimate.value)) {
      values.push({ date: day, value: Math.max(0, estimate.value) });
    }
  }
  return values;
}


/**
 * Série de retorno segmentada quando há provento registrado.
 *
 * Antes do primeiro provento registrado, o adjclose aproxima o retorno
 * total (dividendos antigos não registrados entram por ele). A partir
 * dele, o retorno é close + provento explícito do motor — manter o
 * adjclose contaria o provento duas vezes, e desligá-lo para todo o
 * histórico apagaria o retorno dos dividendos antigos.
 *
 * Split/desdobramento depois da troca: o close cai na proporção do
 * split e o adjclose não; quando a razão adjclose/close do dia é (quase)
 * um inteiro ou inverso de inteiro, o fator do dia usa o adjclose —
 * split não é prejuízo. (Dividendo especial >~50% pode parecer split;
 * limitação documentada.)
 */
export function segmentedReturnPrices(
  prices: PricePoint[],
  returnPoints: PricePoint[],
  firstIncomeDate: string | null
): PricePoint[] {
  const adj = [...returnPoints].sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!firstIncomeDate || adj.length === 0) return adj;
  const close = [...prices].sort((a, b) => (a.date < b.date ? -1 : 1));
  if (close.length === 0) return adj;
  const adjByDate = new Map(adj.map((pt) => [pt.date, pt.price]));
  const out: PricePoint[] = [];
  let level = 0;
  let prevClose = 0;
  let prevAdj = 0;
  let lastAdj = 0;
  for (const pt of close) {
    const adjPrice = adjByDate.get(pt.date) ?? lastAdj;
    if (adjPrice > 0) lastAdj = adjPrice;
    if (pt.date < firstIncomeDate) {
      if (adjPrice > 0) level = adjPrice;
    } else if (level <= 0) {
      // Provento antes do início da série: começa no close.
      level = pt.price;
    } else if (prevClose > 0) {
      const closeFactor = pt.price / prevClose;
      let factor = closeFactor;
      if (adjPrice > 0 && prevAdj > 0 && closeFactor > 0) {
        const ratio = adjPrice / prevAdj / closeFactor;
        const nearInt = Math.round(ratio);
        const nearInv = ratio > 0 ? 1 / Math.round(1 / ratio) : 0;
        const isSplit =
          ratio > 1.4 &&
          ((nearInt >= 2 && Math.abs(ratio - nearInt) / nearInt < 0.02) ||
            (nearInv > 0 && ratio < 0.72 && Math.abs(ratio - nearInv) / nearInv < 0.02));
        if (isSplit) factor = adjPrice / prevAdj;
      }
      level *= factor;
    }
    if (level > 0) out.push({ date: pt.date, price: level });
    prevClose = pt.price;
    if (adjPrice > 0) prevAdj = adjPrice;
  }
  return out;
}

export interface BuiltInputs {
  inputs: PerformanceAssetInput[];
  excludedReasons: Record<string, string>;
  hasUnadjusted: boolean;
}

/** Monta os inputs do motor a partir dos ativos/operações e das séries buscadas. */
export function buildPerformanceInputs(
  assets: Investment[],
  operationsByAsset: Map<string, InvestmentOperation[]>,
  history: HistoryPayload,
  indices: IndicesData | null,
  from: string,
  to: string
): BuiltInputs {
  const inputs: PerformanceAssetInput[] = [];
  const excludedReasons: Record<string, string> = {};
  let hasUnadjusted = false;

  for (const asset of assets) {
    const ops = operationsByAsset.get(asset.id) || [];
    // Derivativos: a operação de opção não entra como fluxo; o resultado
    // realizado (zeragem/pó) entra como retorno em caixa no mês em que
    // realiza, e o prêmio exercido ajusta o valor da compra/venda da ação.
    const derivativeAnalysis = analyzeDerivatives(ops, to);
    const operations: PerformanceOperation[] = ops
      .filter((op) => op.type !== 'derivative')
      .map((op) => ({
        type: op.type as PerformanceOperation['type'],
        date: toIsoDate(op.date),
        quantity: Number(op.quantity) || 0,
        amount:
          Math.abs(Number(op.amount) || 0) +
          (op.type === 'buy' || op.type === 'sell'
            ? derivativeAnalysis.stockAdjustments.get(op.id) || 0
            : 0),
        unitPrice: Number(op.unitPrice) || null,
        adjustMode: op.type === 'adjust' ? adjustModeOf(op) : null,
        corporateKind: op.type === 'corporate' ? op.corporateKind ?? null : null,
      }))
      .filter((op) => op.date && op.date <= to);
    for (const event of derivativeAnalysis.events) {
      if (event.date > to) continue;
      operations.push({
        type: 'derivative',
        date: event.date,
        quantity: event.quantity,
        amount: event.result,
        unitPrice: null,
        adjustMode: null,
        corporateKind: null,
      });
    }
    operations.sort((a, b) => a.date.localeCompare(b.date));
    const hasDerivativeGain = derivativeAnalysis.events.length > 0;

    const input: PerformanceAssetInput = { id: asset.id, type: asset.type, operations };

    if (isTickerInvestment(asset.type)) {
      const ticker = normalizeTicker(asset.ticker || '');
      const series = ticker ? history.series[ticker] : undefined;
      if (!ticker) {
        // Card só de opções (sem base): entra pelo ganho em caixa.
        if (!hasDerivativeGain) excludedReasons[asset.id] = 'sem ticker cadastrado';
      } else if (!series || series.points.length === 0) {
        if (!hasDerivativeGain) excludedReasons[asset.id] = 'sem histórico de cotação';
      } else {
        input.prices = toPricePoints(series.points);
        // Provento registrado: adjclose só até o primeiro registro;
        // depois, close + provento explícito (ver segmentedReturnPrices).
        const incomeDates = operations
          .filter((op) => op.type === 'income')
          .map((op) => op.date)
          .sort();
        input.returnPrices = segmentedReturnPrices(
          input.prices,
          toPricePoints(series.returnPoints),
          incomeDates[0] ?? null
        );
        if (!series.adjusted && incomeDates.length === 0) hasUnadjusted = true;
      }
    } else if (asset.type === 'fund') {
      const cnpj = normalizeCnpj(asset.fundCnpj);
      const subclass = (asset.fundSubclass || '').trim() || null;
      const entries = isValidCnpj(cnpj) ? history.funds[cnpj] || [] : [];
      // Fundo por cotas precisa da série da subclasse certa; fundo só em R$
      // entra pelo investido (amountOnly no motor) e não depende de cota.
      const nonAdjust = operations.filter((op) => op.type === 'buy' || op.type === 'sell');
      const quotaOps = nonAdjust.filter(
        (op) => op.quantity > 0 && (op.unitPrice || 0) > 0
      );
      const needsQuota = quotaOps.length > 0 && quotaOps.length === nonAdjust.length;
      const distinctSubclasses = Array.from(
        new Set(entries.map(([, , sub]) => sub).filter((sub): sub is string => Boolean(sub)))
      );
      if (!subclass && distinctSubclasses.length > 1) {
        // Misturar subclasses do mesmo CNPJ inventa uma cota que não existe.
        // Espelha a tela de cota: sem subclasse escolhida, fica fora com aviso.
        if (needsQuota) {
          excludedReasons[asset.id] =
            'fundo com mais de uma subclasse de cotas; selecione a subclasse em Editar';
          input.forceExcluded = true;
        }
      } else {
        // Subclasse escolhida: só os pontos dela (null = série única, quando
        // não há ponto da subclasse). Sem escolha e uma única subclasse na
        // série: usa só ela, sem misturar pontos null de outra série.
        const effectiveSub = subclass || distinctSubclasses[0] || null;
        const chosen = effectiveSub
          ? entries.filter(([, , sub]) => sub === effectiveSub)
          : entries.filter(([, , sub]) => sub === null);
        const fallback =
          chosen.length === 0 && subclass
            ? entries.filter(([, , sub]) => sub === null)
            : chosen;
        if (fallback.length > 0) {
          input.prices = fallback.map(([date, quota]) => ({ date, price: Number(quota) }));
        } else if (!isValidCnpj(cnpj)) {
          if (needsQuota) {
            excludedReasons[asset.id] = 'sem CNPJ para buscar a cota na CVM';
          }
        } else if (needsQuota) {
          excludedReasons[asset.id] = 'sem cota histórica na CVM';
        }
      }
    } else if (asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro)) {
      // Tesouro: preço é o PU de venda oficial; quantidade são os títulos.
      const points = toPricePoints(history.tesouro[tesouroBondKey(asset.tesouro)]);
      const nonAdjust = operations.filter((op) => op.type === 'buy' || op.type === 'sell');
      const quantityOps = nonAdjust.filter((op) => op.quantity > 0);
      if (points.length === 0) {
        excludedReasons[asset.id] = 'sem PU histórico do Tesouro (título vencido ou fora do arquivo oficial)';
      } else if (nonAdjust.length > 0 && quantityOps.length !== nonAdjust.length) {
        excludedReasons[asset.id] = 'operação do Tesouro sem quantidade de títulos';
      } else {
        input.prices = points;
      }
    } else if (asset.type === 'fixed_income') {
      if (!isValidFixedIncomeConfig(asset.fixedIncome)) {
        excludedReasons[asset.id] = 'sem rentabilidade configurada';
      } else if (!indices) {
        excludedReasons[asset.id] = 'índices do Banco Central indisponíveis';
      } else {
        input.values = fixedIncomeDailyValues(asset, ops, indices, from, to);
        if (input.values.length === 0) {
          excludedReasons[asset.id] = 'sem estimativa de valor no período';
        }
      }
    }

    inputs.push(input);
  }

  return { inputs, excludedReasons, hasUnadjusted };
}

// Cache em memória por assinatura dos dados: trocar período/classe é
// recorte local, sem nova busca. Nova operação/ativo muda a assinatura.
const dataCache = new Map<string, PerformanceData>();

/**
 * Assinatura única dos dados que alimentam a curva, usada pelo cache em
 * memória e pelo hook da tela. Cobre tudo que muda o resultado: tipo,
 * ticker, CNPJ, subclasse e config de renda fixa do ativo; tipo, data,
 * quantidade, preço, valor e modo de ajuste de cada operação. Editar
 * qualquer um desses campos muda a assinatura e força recálculo — antes,
 * editar quantidade/preço servia a curva velha do cache.
 */
export function performanceSignature(
  assets: Investment[],
  operations: InvestmentOperation[],
  to: string
): string {
  const num = (value: unknown) => String(Number(value) || 0);
  const assetPart = assets
    .map((a) => {
      const fi = a.fixedIncome;
      const fiPart = fi
        ? [fi.rateType, fi.indexer || '', fi.postMode || '', num(fi.rate), num(fi.indexPercent), num(fi.base)].join(',')
        : '';
      const tesouroPart = isValidTesouroBondRef(a.tesouro) ? tesouroBondKey(a.tesouro) : '';
      return `${a.id}:${a.type}:${a.ticker || ''}:${a.fundCnpj || ''}:${a.fundSubclass || ''}:${fiPart}:${tesouroPart}`;
    })
    .sort()
    .join('|');
  const opsPart = operations
    .map(
      (op) =>
        `${op.investmentId}:${op.type}:${toIsoDate(op.date)}:${num(op.quantity)}:${num(op.unitPrice)}:${num(op.amount)}:${
          op.type === 'adjust'
            ? adjustModeOf(op)
            : op.type === 'corporate'
              ? op.corporateKind ?? ''
              : op.type === 'derivative'
                ? `${op.derivativeCode ?? ''}/${op.derivativeSide ?? ''}/${op.derivativeExpiry ?? ''}`
                : op.derivativeExerciseCode ?? ''
        }`
    )
    .sort()
    .join('|');
  return `${to}#${assetPart}#${opsPart}`;
}

export function performanceCacheKey(
  assets: Investment[],
  operations: InvestmentOperation[],
  to: string
): string {
  return performanceSignature(assets, operations, to);
}

export async function loadPerformanceData(
  assets: Investment[],
  operationsByAsset: Map<string, InvestmentOperation[]>,
  todayIso: string
): Promise<PerformanceData | null> {
  const allOps = assets.flatMap((asset) => operationsByAsset.get(asset.id) || []);
  const range = performanceRange(allOps, todayIso);
  if (!range) return null;
  const { from, to } = range;

  const cacheKey = performanceCacheKey(assets, allOps, to);
  const cached = dataCache.get(cacheKey);
  if (cached) return cached;

  const tickers = Array.from(
    new Set(
      assets
        .filter((asset) => isTickerInvestment(asset.type))
        .map((asset) => normalizeTicker(asset.ticker || ''))
        .filter(Boolean)
    )
  );
  const fundCnpjs = Array.from(
    new Set(
      assets
        .filter((asset) => asset.type === 'fund' && isValidCnpj(asset.fundCnpj))
        .map((asset) => normalizeCnpj(asset.fundCnpj))
    )
  );

  // Índices (CDI + estimativa de renda fixa) em paralelo com o histórico.
  const indicesPromise = fetchIndices(from).catch(
    () => loadCachedIndices(from, { allowStale: true })
  );

  const tesouroKeys = Array.from(
    new Set(
      assets
        .filter((asset) => asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro))
        .map((asset) => tesouroBondKey(asset.tesouro as { family: 'selic' | 'prefixado' | 'ipca'; maturity: string }))
    )
  );

  const fundChunks = chunkFunds(fundCnpjs, from, to);
  const tickerChunks = chunkTickers([...tickers, 'IBOV']);
  const history: HistoryPayload = { series: {}, funds: {}, tesouro: {}, errors: [] };
  // Uma chamada por lote (o maior entre lotes de tickers e de fundos);
  // Tesouro vai na primeira. Nenhum ticker é cortado pelo teto do servidor.
  const calls = Math.max(fundChunks.length, tickerChunks.length, 1);
  for (let i = 0; i < calls; i++) {
    const payload = await fetchHistoryChunk(
      tickerChunks[i] || [],
      fundChunks[i] || [],
      from,
      to,
      i === 0 ? tesouroKeys : []
    );
    Object.assign(history.series, payload.series);
    Object.assign(history.funds, payload.funds);
    Object.assign(history.tesouro, payload.tesouro);
    history.errors.push(...payload.errors);
  }

  const indices = await indicesPromise;
  const built = buildPerformanceInputs(assets, operationsByAsset, history, indices, from, to);
  const assetSeries = built.inputs.map((input) => buildAssetPerformance(input, from, to));

  const data: PerformanceData = {
    from,
    to,
    assets: assetSeries,
    excludedReasons: built.excludedReasons,
    hasUnadjusted: built.hasUnadjusted,
    cdi: indices ? cdiIndexSeries(indices.cdi, from, to) : [],
    ibov: pointsIndexSeries(toPricePoints(history.series.IBOV?.points), from, to),
    fetchedAt: new Date().toISOString(),
  };
  if (dataCache.size > 8) dataCache.clear();
  dataCache.set(cacheKey, data);
  return data;
}

// ---------------------------------------------------------------------------
// Recorte por período/classe e resumo (puros, testáveis)
// ---------------------------------------------------------------------------

export interface PerformanceSummary {
  portfolio: PortfolioPerformance;
  sliced: DailyPoint[];
  cdi: BenchmarkPoint[];
  ibov: BenchmarkPoint[];
  returnPct: number;
  cdiPct: number | null;
  ibovPct: number | null;
  /** Diferença para o CDI em pontos percentuais */
  diffVsCdiPp: number | null;
  /** Aportes líquidos dentro do período (aportes - resgates) */
  netFlows: number;
  /** Ganho em R$ gerado dentro do período */
  gainInPeriod: number;
}

/**
 * Rebaseia uma série base-100 para o início do período. `alignFrom` prende
 * o início ao primeiro dia com posição da série filtrada: classe comprada
 * há 1 mês num recorte de 6M compara CDI/Ibovespa só desde a compra, não
 * desde 6 meses atrás quando ela nem existia na carteira.
 */
export function sliceBenchmark(
  points: BenchmarkPoint[],
  period: PerformancePeriod,
  alignFrom?: string | null
): BenchmarkPoint[] {
  if (points.length === 0) return [];
  const periodFrom = periodStart(period, points[points.length - 1].date);
  const start =
    alignFrom && (!periodFrom || alignFrom > periodFrom) ? alignFrom : periodFrom;
  const sliced = start ? points.filter((point) => point.date >= start) : points;
  if (sliced.length === 0) return [];
  const base = sliced[0].index;
  if (base <= 0) return sliced;
  return sliced.map((point) => ({
    date: point.date,
    index: Math.round((point.index / base) * 100 * 10000) / 10000,
  }));
}

export function summarizePerformance(
  data: PerformanceData,
  period: PerformancePeriod,
  classFilter: PerformanceClassFilter
): PerformanceSummary {
  const portfolio = aggregatePerformance(
    data.assets,
    classFilter === 'all' ? null : classFilter
  );
  const sliced = slicePeriod(portfolio.daily, period);
  const firstPositionDay = sliced.find((point) => point.value > 0)?.date || null;
  const cdi = sliceBenchmark(data.cdi, period, firstPositionDay);
  const ibov = sliceBenchmark(data.ibov, period, firstPositionDay);
  const returnPct = sliced.length > 0 ? sliced[sliced.length - 1].index - 100 : 0;
  const cdiPct = cdi.length > 0 ? cdi[cdi.length - 1].index - 100 : null;
  const ibovPct = ibov.length > 0 ? ibov[ibov.length - 1].index - 100 : null;
  const netFlows = sliced.reduce((sum, point) => sum + point.flow, 0);
  // Ganho em R$ somando o retorno diário sobre o patrimônio do dia
  // anterior, a partir do segundo dia do recorte (o primeiro é a base do
  // índice rebaseado, como no returnPct). É a conta que bate com o TWR:
  // aporte/resgate já estão fora do dailyReturn, e reâncora `initial`
  // dentro do período tem retorno zero no dia sem apagar o ganho gerado
  // antes dela — ao contrário de (value - netContributed) fim - início,
  // que a reâncora distorce ao resetar o aportado.
  let gainInPeriod = 0;
  for (let i = 1; i < sliced.length; i++) {
    gainInPeriod += sliced[i - 1].value * sliced[i].dailyReturn;
  }
  return {
    portfolio,
    sliced,
    cdi,
    ibov,
    returnPct,
    cdiPct,
    ibovPct,
    diffVsCdiPp: cdiPct === null ? null : returnPct - cdiPct,
    netFlows,
    gainInPeriod,
  };
}

/** Sparkline + % do ativo no período (retorno acumulado das rodadas). */
export function assetPeriodSparkline(asset: AssetPerformance, period: PerformancePeriod) {
  return assetSparkline(asset, period, 40);
}

/** Amostra pontos para o gráfico não renderizar milhares de nós. */
export function downsample<T>(points: T[], maxPoints = 220): T[] {
  if (points.length <= maxPoints) return points;
  const step = Math.ceil(points.length / maxPoints);
  const out: T[] = [];
  for (let i = 0; i < points.length; i += step) out.push(points[i]);
  if (out[out.length - 1] !== points[points.length - 1]) out.push(points[points.length - 1]);
  return out;
}
