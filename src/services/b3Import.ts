/**
 * Importação do extrato de movimentações da Área do Investidor B3.
 *
 * Parser puro (linhas já lidas do Excel pelo SheetJS) + classificação +
 * deduplicação contra o que já existe, gerando uma FILA DE PROPOSTAS.
 * Nada aqui grava: a tela mostra cada item (novo, duplicado provável,
 * revisão manual, ignorado) e só grava o que Gabriel aprovar.
 *
 * Formato conhecido do arquivo (cabeçalhos podem variar de caixa/acento):
 * Data | Entrada/Saída | Movimentação | Produto | Instituição |
 * Quantidade | Preço unitário | Valor da Operação
 *
 * Compra/venda/opção e bonificação usam quantidade x preço unitário
 * como valor da proposta quando os dois vêm no arquivo. A coluna
 * "Valor da Operação" fica preservada para sinalizar divergência
 * (extrato real já trouxe 200 x R$ 0,65 com valor de R$ 65), mas não
 * sobrescreve o cálculo. Provento/transferência/evento sem preço de
 * execução mantêm o valor informado, que pode ser líquido ou apenas
 * referência de custódia.
 */

import {
  toIsoDate,
  type CorporateKind,
  type IncomeKind,
  type Investment,
  type InvestmentOperation,
  type InvestmentType,
} from './investments';
import { normalizeTicker } from './investmentQuotes';
import {
  inferOptionExpiry,
  parseOptionCode,
  underlyingTicker,
  type DerivativeSide,
  type OptionType,
} from './derivatives';
import { isValidTesouroBondRef, type TesouroBondRef } from './tesouro';
import { B3_IMPORT_CHUNK_SIZE } from './quota';

// Estimativa de cota da importação (escritas + eco do listener),
// reexportada aqui porque é neste módulo que a aprovação a procura;
// a conta pura mora em services/quota.ts.
export { estimateB3ImportQuota, type B3ImportQuotaEstimate } from './quota';

export type B3ProposalKind =
  | 'buy'
  | 'sell'
  | 'income'
  | 'corporate'
  | 'derivative'
  | 'transfer'
  | 'other';
export type B3ProposalStatus = 'new' | 'duplicate' | 'review' | 'ignored';

export interface B3NewAssetDraft {
  name: string;
  ticker?: string;
  type: InvestmentType;
  tesouro?: TesouroBondRef | null;
  notes?: string;
}

export interface B3Proposal {
  /** Índice da linha no arquivo (estável dentro da importação) */
  rowIndex: number;
  status: B3ProposalStatus;
  kind: B3ProposalKind;
  /** YYYY-MM-DD */
  date: string;
  product: string;
  movement: string;
  institution: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  /** "Valor da Operação" exatamente como veio no arquivo, quando houver */
  reportedAmount?: number;
  /** Divergência entre Valor da Operação e quantidade x preço unitário */
  amountWarning?: string;
  incomeKind?: IncomeKind;
  corporateKind?: CorporateKind;
  /** Opção: código da série, lado, call/put e vencimento calculado */
  derivativeCode?: string;
  derivativeSide?: DerivativeSide;
  optionType?: OptionType;
  derivativeExpiry?: string;
  derivativeUnderlying?: string;
  /** Grupamento: quantidade da linha é a resultante (alvo), não o delta */
  targetQuantity?: number;
  /** Ativo existente casado (ticker/Tesouro/nome), quando houver */
  assetId?: string;
  assetLabel?: string;
  assetType?: InvestmentType;
  /** Rascunho de ativo a criar ao aprovar, quando não existe */
  newAsset?: B3NewAssetDraft;
  /** Motivo legível para duplicate/review/ignored */
  reason?: string;
}

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function headerKey(value: string): string {
  return normalizeText(value).replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIASES: Record<string, string[]> = {
  date: ['data', 'datamovimentacao', 'dataliquidacao', 'dataoperacao'],
  direction: ['entradasaida', 'entradaousaida', 'tipo'],
  movement: ['movimentacao', 'tipomovimentacao', 'historico', 'descricao'],
  product: ['produto', 'ativo', 'papel', 'titulo'],
  institution: ['instituicao', 'corretora', 'banco', 'custodiante'],
  quantity: ['quantidade', 'qtd', 'quantidadeativos'],
  unitPrice: ['precounitario', 'preco', 'valorunitario', 'pu'],
  amount: ['valordaoperacao', 'valoroperacao', 'valortotal', 'valor'],
};

function pickField(row: Record<string, unknown>, field: string): unknown {
  const aliases = HEADER_ALIASES[field];
  for (const key of Object.keys(row)) {
    if (aliases.includes(headerKey(key))) return row[key];
  }
  return undefined;
}

/** Número em padrão BR ("1.234,56"), simples ou já numérico da planilha. */
export function parseB3Number(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const cleaned = String(value ?? '')
    .replace(/[R$\s]/g, '')
    .trim();
  if (!cleaned || cleaned === '-') return 0;
  const negative = cleaned.startsWith('-') || /^\(.*\)$/.test(cleaned);
  const digits = cleaned.replace(/[()\-]/g, '');
  const parsed = digits.includes(',')
    ? Number(digits.replace(/\./g, '').replace(',', '.'))
    : Number(digits);
  if (!Number.isFinite(parsed)) return 0;
  return negative ? -parsed : parsed;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatBrl(value: number): string {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/** Data da planilha (Date, dd/mm/aaaa ou aaaa-mm-dd) -> YYYY-MM-DD. */
export function parseB3Date(value: unknown): string {
  if (value instanceof Date && !isNaN(value.getTime())) return toIsoDate(value);
  const text = String(value ?? '').trim();
  const br = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (br) {
    return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  }
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return '';
}

// Units (pacote ON+PN) terminam em 11 mas são ação, não FII.
const KNOWN_UNITS = new Set([
  'BPAC11', 'TAEE11', 'KLBN11', 'SANB11', 'SAPR11', 'ALUP11', 'ENGI11',
  'RANI11', 'ISAE11', 'TRPL11', 'BIDI11', 'MODL11', 'SULA11', 'PSSA11',
]);

const KNOWN_ETFS = new Set([
  'BOVA11', 'IVVB11', 'SMAL11', 'HASH11', 'BOVV11', 'XBOV11', 'PIBB11',
  'ECOO11', 'GOVE11', 'MATB11', 'FIND11', 'ISUS11', 'DIVO11', 'SPXI11',
  'NASD11', 'EURP11', 'ASIA11', 'USTK11', 'TECK11', 'QBTC11', 'ETHE11',
]);

export interface ParsedProduct {
  ticker?: string;
  type?: InvestmentType;
  tesouroFamily?: TesouroBondRef['family'];
  tesouroYear?: number;
  /** Nome limpo para cadastrar (sem o ticker repetido) */
  name: string;
  /** Identificação fraca: proposta vai para revisão manual */
  uncertain?: string;
  /** Produto sem modelo no Vidi (ex.: futuros): proposta ignorada com motivo */
  unsupported?: string;
  /** Opção sobre ação/ETF: série identificada, ligada ao ativo-base */
  derivative?: { code: string; underlying: string; optionType: OptionType };
}

/** Produto da B3 -> ticker/classe/Tesouro/renda fixa/fundo quando dá. */
export function parseB3Product(product: string): ParsedProduct {
  const raw = String(product || '').trim();
  const norm = normalizeText(raw);

  // Opções ("Opção de Compra - BBASK219 - BBAS"): operação de derivativo
  // ligada ao card do ativo-base, sem mexer na posição da ação.
  const optionMatch = raw.match(
    /^Opção de (Compra|Venda)\s*-\s*([A-Z][A-Z0-9]{3}[A-X]\d{1,3}(?:W[1245])?E?)\b/i
  );
  if (optionMatch) {
    const parsedOption = parseOptionCode(optionMatch[2]);
    if (parsedOption) {
      return {
        name: raw,
        derivative: {
          code: parsedOption.code,
          underlying: parsedOption.underlying,
          optionType: parsedOption.optionType,
        },
      };
    }
    return { name: raw, uncertain: 'código de opção não reconhecido: confira manualmente' };
  }
  if (/^opcao de (compra|venda)\b/.test(norm)) {
    return { name: raw, uncertain: 'opção sem código de série identificável: confira manualmente' };
  }
  // Futuros (WIN/WDO etc.): ajuste diário, sem modelo no Vidi (limitação).
  if (/^futuro\b/.test(norm)) {
    return {
      name: raw,
      unsupported: 'futuros não são suportados no Vidi (limitação): ajuste diário fora do IR/rentabilidade daqui, confira manualmente',
    };
  }

  // Ticker antes de Tesouro: ETF de Tesouro Selic ("LFTS11 - ... TESOURO
  // SELIC ETF") é ETF cotado, não título do Tesouro Direto.
  const tickerFirst = raw
    .toUpperCase()
    .match(/^([A-Z][A-Z0-9]{3}ETF\d{2}|[A-Z][A-Z0-9]{3}\d{1,2})\b/);
  const tesouro = tickerFirst
    ? null
    : norm.match(/tesouro\s+(selic|prefixado|ipca\+?|igpm|renda\+?|educa\+?)/);
  if (tesouro) {
    // Juros semestrais/cupom é fase 2: nunca casar com o título comum da
    // mesma família/ano (o PU e a curva são outros).
    if (/juros semestrais|com juros|\bcupom\b/.test(norm)) {
      return {
        type: 'fixed_income',
        name: raw,
        unsupported:
          'Tesouro com juros semestrais (cupom) é fase 2: não casa com o título comum, cadastre manualmente',
      };
    }
    const yearMatch = raw.match(/(20\d{2})/);
    const year = yearMatch ? Number(yearMatch[1]) : undefined;
    const family =
      tesouro[1] === 'selic'
        ? 'selic'
        : tesouro[1] === 'prefixado'
          ? 'prefixado'
          : tesouro[1].startsWith('ipca')
            ? 'ipca'
            : undefined;
    if (!family) {
      return {
        type: 'fixed_income',
        name: raw,
        uncertain: 'título do Tesouro fora da fase 1 (juros semestrais/Renda+/Educa+/IGPM): cadastre manualmente',
      };
    }
    return {
      type: 'fixed_income',
      tesouroFamily: family,
      tesouroYear: year,
      name: raw,
      uncertain: year
        ? undefined
        : 'vencimento do Tesouro não identificado no produto',
    };
  }

  const tickerMatch = raw
    .toUpperCase()
    .match(/\b([A-Z][A-Z0-9]{3}ETF\d{2}|[A-Z][A-Z0-9]{3}\d{1,2})\b/);
  if (tickerMatch) {
    const rawTicker = normalizeTicker(tickerMatch[1]);
    // ETF renomeado na B3: mesmo fundo, ticker novo no extrato recente.
    const ticker = rawTicker === 'LFTSETF11' ? 'LFTS11' : rawTicker;
    const suffix = ticker.replace(/^[A-Z][A-Z0-9]{3}/, '');
    const type: InvestmentType =
      KNOWN_ETFS.has(ticker) || /ETF\d{2}$/.test(ticker) || /\betf\b/.test(norm)
        ? 'etf'
        : KNOWN_UNITS.has(ticker)
          ? 'stock'
          : suffix === '11'
            ? 'fii'
            : 'stock';
    const name = raw.replace(new RegExp(`^${ticker}\\s*[-–—]?\\s*`, 'i'), '').trim() || ticker;
    return { ticker, type, name };
  }

  if (/\b(cdb|lci|lca|lc|lf|rdb|debenture|cri|cra)\b/.test(norm)) {
    return { type: 'fixed_income', name: raw };
  }
  if (norm.includes('fundo') || /\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/.test(raw)) {
    return {
      type: 'fund',
      name: raw,
      uncertain: 'fundo sem CNPJ identificado no produto: confira antes de aprovar',
    };
  }
  return { name: raw, uncertain: 'produto não identificado (sem ticker/Tesouro/renda fixa/fundo)' };
}

interface Classified {
  kind: B3ProposalKind;
  incomeKind?: IncomeKind;
  corporateKind?: CorporateKind;
  /** Opção: código da série, lado, call/put e vencimento calculado */
  derivativeCode?: string;
  derivativeSide?: DerivativeSide;
  optionType?: OptionType;
  derivativeExpiry?: string;
  derivativeUnderlying?: string;
  ignoredReason?: string;
}

const LENDING_REASON =
  'empréstimo de ativos (BTC): propriedade mantida, liquidação não é compra/venda';

/** Movimentação da B3 -> compra/venda/provento/transferência/outros. */
export function classifyB3Movement(
  movement: string,
  direction: string,
  amount = 0
): Classified {
  const mov = normalizeText(movement);
  const dir = normalizeText(direction);
  const isIn = dir.startsWith('entrada') || dir === 'credito' || dir === 'c';
  const isOut = dir.startsWith('saida') || dir === 'debito' || dir === 'd';

  // "Dividendo - Transferido" (idem JCP/Rendimento) vem em par
  // crédito+débito de mesmo valor: é o provento mudando de instituição,
  // não provento novo. Importar contaria em dobro com a linha original.
  if (/transferido/.test(mov)) {
    return {
      kind: 'other',
      ignoredReason:
        'provento transferido entre instituições (par crédito/débito): a linha original do provento é a que conta',
    };
  }
  // Exercício de opção: a linha do exercício em si não é compra da
  // opção pelo strike — quem conta é a liquidação da ação (compra/venda
  // no strike, linha própria), com o prêmio ajustando custo/valor.
  // Nunca virar proposta de compra com prêmio = strike x quantidade.
  if (/exerc/.test(mov) && !/subscri/.test(mov)) {
    return {
      kind: 'other',
      ignoredReason:
        'exercício de opção: a liquidação da ação (compra/venda no strike) é a linha que conta; confira se ela entrou e marque a flag de exercício nela se a detecção automática não casar',
    };
  }
  if (/dividendo/.test(mov)) return { kind: 'income', incomeKind: 'dividend' };
  if (/juros sobre capital|jcp/.test(mov)) return { kind: 'income', incomeKind: 'jcp' };
  if (/rendimento/.test(mov)) return { kind: 'income', incomeKind: 'fund_income' };
  if (/pagamento de juros|^juros|juros$|cupom/.test(mov)) {
    return { kind: 'income', incomeKind: 'interest' };
  }
  // Reembolso: provento pago enquanto o papel estava emprestado (BTC),
  // repassado pelo tomador ao doador. É receita, com tipo próprio porque
  // o tratamento fiscal pode diferir do dividendo direto.
  if (/reembolso/.test(mov)) return { kind: 'income', incomeKind: 'reimbursement' };
  // Leilão de fração: frações de bonificação/grupamento vendidas em leilão
  // e creditadas em dinheiro — é venda da fração, com valor e quantidade.
  if (/leilao de fra/.test(mov)) return { kind: 'sell' };
  if (/amortiza/.test(mov)) {
    return {
      kind: 'other',
      ignoredReason: 'amortização devolve principal: confira manualmente (não é só provento)',
    };
  }
  // Empréstimo de ativos (BTC): a propriedade é mantida, só a custódia
  // muda. Contrato/renovação/devolução sem valor nunca vira operação; a
  // liquidação casada é tratada em buildB3Proposals. Linha de Empréstimo
  // Credito COM valor é a taxa recebida pelo doador (renovação/contrato):
  // provento de empréstimo. Debito com valor (taxa paga/IR) não é receita.
  if (
    /emprestimo|devolucao de ativos/.test(mov) &&
    !/juros|rendimento|remuneracao/.test(mov)
  ) {
    if (isIn && amount > 0) return { kind: 'income', incomeKind: 'lending' };
    return {
      kind: 'other',
      ignoredReason:
        isOut && amount > 0
          ? 'empréstimo de ativos (BTC) com valor a débito (taxa paga/imposto): confira manualmente, não é receita'
          : LENDING_REASON,
    };
  }
  // Evento corporativo: delta de quantidade sem dinheiro; custo preservado.
  if (/bonifica/.test(mov)) return { kind: 'corporate', corporateKind: 'bonus' };
  if (/desdobramento|desdobro/.test(mov)) return { kind: 'corporate', corporateKind: 'split' };
  if (/grupamento/.test(mov)) return { kind: 'corporate', corporateKind: 'reverse_split' };
  // Eventos que mexem só em quantidade/código, sem dinheiro na linha.
  // Não viram ajuste automático: a quantidade da linha é o delta do evento
  // (ou o código novo), e a posição cadastrada já reflete o evento —
  // aplicar de novo duplicaria. Motivo preciso para conferir na fila.
  const corporate: Array<[RegExp, string]> = [
    [/fracao em ativos/, 'fração em ativos: sobra de bonificação/grupamento retirada da custódia; o dinheiro vem no leilão de fração'],
    [/atualiza/, 'atualização: substituição de instrumento (ex.: recibo de subscrição virando ação/cota); a compra já entrou pela liquidação'],
    [/cessao de direitos/, 'cessão de direitos: direito de subscrição vendido/transferido; o valor, se houve, vem na liquidação'],
    [/direitos? de subscri|direito de subscri/, 'direito de subscrição recebido: é o direito de comprar, não a compra; expira se não exercer'],
    [/recibo de subscri/, 'recibo de subscrição: comprovante do exercício, vira ação/cota na atualização'],
    [/solicitacao de subscri|subscri/, 'subscrição: pedido/exercício sem valor na linha; a compra entra pela liquidação'],
    [/garantia|bloqueio|desbloqueio/, 'garantia/bloqueio de custódia: não altera a posição'],
    [/taxa|imposto|irrf|come.?cotas/, 'taxa/imposto retido: confira manualmente, não é operação do ativo'],
  ];
  for (const [pattern, reason] of corporate) {
    if (pattern.test(mov)) return { kind: 'other', ignoredReason: reason };
  }
  // "COMPRA / VENDA" de renda fixa (CDB etc.): quem decide é a direção.
  if (/^compra \/ venda$/.test(mov)) {
    if (isIn) return { kind: 'buy' };
    if (isOut) return { kind: 'sell' };
    return { kind: 'other', ignoredReason: 'compra/venda de renda fixa sem Entrada/Saída identificada' };
  }
  if (/^vencimento$/.test(mov)) {
    return {
      kind: 'other',
      ignoredReason: 'vencimento sem valor na linha: o resgate/saldo vem em linha própria, confira manualmente',
    };
  }
  if (/compra|aplicacao|aquisicao/.test(mov)) return { kind: 'buy' };
  if (/venda|resgate/.test(mov)) return { kind: 'sell' };
  if (/transferencia.*liquidacao|liquidacao/.test(mov)) {
    // Liquidação de compra/venda na B3: entrada = comprou, saída = vendeu.
    if (isIn) return { kind: 'buy' };
    if (isOut) return { kind: 'sell' };
    return { kind: 'other', ignoredReason: 'liquidação sem Entrada/Saída identificada' };
  }
  if (/transferencia/.test(mov)) return { kind: 'transfer' };
  if (/credito|debito/.test(mov) && (isIn || isOut)) {
    return { kind: 'other', ignoredReason: `movimentação "${movement}" genérica: confira manualmente` };
  }
  return { kind: 'other', ignoredReason: `movimentação "${movement}" não reconhecida` };
}

function assetLabel(asset: Investment): string {
  return asset.ticker || asset.name;
}

function matchExistingAsset(
  parsed: ParsedProduct,
  product: string,
  assets: Investment[]
): Investment | undefined {
  if (parsed.ticker) {
    const byTicker = assets.find(
      (a) => a.ticker && normalizeTicker(a.ticker) === parsed.ticker
    );
    if (byTicker) return byTicker;
  }
  if (parsed.tesouroFamily && parsed.tesouroYear) {
    const byTesouro = assets.find(
      (a) =>
        isValidTesouroBondRef(a.tesouro) &&
        a.tesouro.family === parsed.tesouroFamily &&
        a.tesouro.maturity.startsWith(String(parsed.tesouroYear))
    );
    if (byTesouro) return byTesouro;
  }
  const productNorm = normalizeText(product);
  return assets.find((a) => {
    const nameNorm = normalizeText(a.name);
    return nameNorm.length >= 6 && (productNorm.includes(nameNorm) || nameNorm.includes(productNorm));
  });
}

/**
 * Ativo-base da opção: só casa ticker EXATO do mapa raiz->base
 * (PETR -> PETR4). Card de outra classe com o mesmo prefixo (PETR3)
 * nunca recebe a opção: vira revisão, com o card da base certa como
 * proposta. Raiz fora do mapa também é revisão — sem ticker inventado
 * (raiz+3 pode não existir). Sem nenhum candidato, casa o card legado
 * de opções já criado (nome = raiz, sem ticker).
 */
function matchDerivativeBase(
  underlying: string,
  assets: Investment[]
): { asset?: Investment; ambiguous: boolean; candidates: Investment[]; knownTicker: string | null } {
  const knownTicker = underlyingTicker(underlying);
  const prefixCandidates = assets.filter(
    (a) =>
      (a.type === 'stock' || a.type === 'etf' || a.type === 'fii') &&
      a.ticker &&
      normalizeTicker(a.ticker).startsWith(underlying)
  );
  if (knownTicker) {
    const exact = prefixCandidates.filter(
      (a) => normalizeTicker(a.ticker as string) === knownTicker
    );
    if (exact.length === 1) {
      return { asset: exact[0], ambiguous: false, candidates: prefixCandidates, knownTicker };
    }
    if (exact.length > 1) {
      return { asset: undefined, ambiguous: true, candidates: prefixCandidates, knownTicker };
    }
    // Nenhum card da classe certa: se há outra classe com o prefixo,
    // revisão (não anexar errado); sem candidato, cria a base do mapa.
    return {
      asset: undefined,
      ambiguous: prefixCandidates.length > 0,
      candidates: prefixCandidates,
      knownTicker,
    };
  }
  if (prefixCandidates.length > 0) {
    // Raiz fora do mapa com card(s) de prefixo: classe desconhecida.
    return { asset: undefined, ambiguous: true, candidates: prefixCandidates, knownTicker };
  }
  const standalone = assets.find(
    (a) =>
      (!a.ticker || normalizeTicker(a.ticker) === underlying) &&
      a.name.trim().toUpperCase() === underlying
  );
  return {
    asset: standalone,
    ambiguous: false,
    candidates: standalone ? [standalone] : [],
    knownTicker,
  };
}

const CENT = 0.01;

function isDuplicateOf(
  proposal: Pick<
    B3Proposal,
    | 'kind'
    | 'date'
    | 'quantity'
    | 'amount'
    | 'reportedAmount'
    | 'incomeKind'
    | 'corporateKind'
    | 'derivativeCode'
    | 'derivativeSide'
    | 'derivativeExpiry'
  >,
  op: InvestmentOperation,
  amountField: 'amount' | 'reportedAmount' = 'amount'
): boolean {
  const opKind = op.type;
  if (proposal.kind === 'corporate' && op.corporateKind !== (proposal as B3Proposal).corporateKind) return false;
  if (opKind !== proposal.kind) return false;
  // Opção deduplica por série + lado: compra e venda da mesma série no
  // mesmo dia/valor são operações distintas.
  if (
    proposal.kind === 'derivative' &&
    ((op.derivativeCode || '').toUpperCase() !== (proposal.derivativeCode || '') ||
      op.derivativeSide !== proposal.derivativeSide ||
      // Mesma série/lado com vencimento gravado diferente é outra série.
      (Boolean(op.derivativeExpiry) &&
        Boolean(proposal.derivativeExpiry) &&
        op.derivativeExpiry !== proposal.derivativeExpiry))
  ) {
    return false;
  }
  // Dividendo e JCP de mesmo valor/dia são proventos distintos.
  if (
    proposal.kind === 'income' &&
    (op.incomeKind ?? 'other') !== (proposal.incomeKind ?? 'other')
  ) {
    return false;
  }
  if (toIsoDate(op.date) !== proposal.date) return false;
  const existingAmount = Math.abs(Number(op.amount) || 0);
  const proposalAmount =
    amountField === 'reportedAmount' ? proposal.reportedAmount : proposal.amount;
  if (proposalAmount === undefined) return false;
  const legacyBonusWithoutCost =
    amountField === 'amount' &&
    proposal.kind === 'corporate' &&
    proposal.corporateKind === 'bonus' &&
    existingAmount <= CENT;
  if (!legacyBonusWithoutCost && Math.abs(existingAmount - proposalAmount) > CENT) return false;
  // Provento deduplica por data+ativo+valor; compra/venda também quantidade
  // (quando os dois lados têm quantidade).
  const opQty = Math.abs(Number(op.quantity) || 0);
  if (proposal.kind !== 'income' && proposal.quantity > 0 && opQty > 0) {
    return Math.abs(opQty - proposal.quantity) <= 1e-6;
  }
  return true;
}

/**
 * Dias úteis entre duas datas ISO (seg–sex, sem feriados): mesmo dia = 0,
 * sexta -> segunda = 1. Sinal indica a direção (to antes de from = negativo).
 */
function businessDayDiff(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return Number.POSITIVE_INFINITY;
  const step = end >= start ? 1 : -1;
  let diff = 0;
  for (let t = start + step * 86_400_000; step > 0 ? t <= end : t >= end; t += step * 86_400_000) {
    const weekday = new Date(t).getUTCDay();
    if (weekday >= 1 && weekday <= 5) diff += step;
  }
  return diff;
}

interface LendingMarker {
  rowIndex: number;
  /**
   * 'return' = taxa/fim/devolução; 'any' = contrato sem valor, que pode
   * preceder tanto a entrega (liquidação débito) quanto a devolução
   * sem taxa (liquidação crédito) — quem decide é a liquidação seguinte.
   */
  phase: 'return' | 'any';
  key: string;
  quantity: number;
  date: string;
  consumed: boolean;
}

/**
 * Liquidação casada com empréstimo de ativos (BTC) não é compra/venda.
 *
 * Saída: contrato "Empréstimo" (Credito) no mesmo dia ou dia útil anterior
 * e, em seguida, "Transferência - Liquidação" Debito da mesma quantidade
 * com preço de referência — é a entrega ao tomador, não venda.
 * Devolução: liquidação Credito casada com fim/devolução do empréstimo
 * (janela de 1 dia útil para qualquer lado) — não é compra.
 *
 * Para não engolir compra/venda real coincidente, o casamento exige
 * produto + quantidade exatos, janela curta e um marcador de empréstimo
 * ainda não consumido (multiplicidade: um contrato casa uma liquidação).
 * Renovação mensal não é marcador: não move custódia.
 *
 * Retorna os rowIndex das liquidações que são só empréstimo.
 */
function matchLendingLiquidations(
  rows: Array<Record<string, unknown>>
): Set<number> {
  const markers: LendingMarker[] = [];
  const liquidations: Array<{
    rowIndex: number;
    phase: 'out' | 'return';
    key: string;
    quantity: number;
    date: string;
  }> = [];

  rows.forEach((row, rowIndex) => {
    const product = String(pickField(row, 'product') ?? '').trim();
    const movement = String(pickField(row, 'movement') ?? '').trim();
    if (!product || !movement) return;
    const date = parseB3Date(pickField(row, 'date'));
    const quantity = Math.abs(parseB3Number(pickField(row, 'quantity')));
    const amount = Math.abs(parseB3Number(pickField(row, 'amount')));
    if (!date || quantity <= 0) return;
    const mov = normalizeText(movement);
    const dir = normalizeText(String(pickField(row, 'direction') ?? ''));
    const isIn = dir.startsWith('entrada') || dir === 'credito' || dir === 'c';
    const isOut = dir.startsWith('saida') || dir === 'debito' || dir === 'd';
    const parsed = parseB3Product(product);
    const key = parsed.ticker ?? normalizeText(product);

    const isLending =
      /emprestimo|devolucao de ativos/.test(mov) &&
      !/juros|rendimento|remuneracao/.test(mov);
    if (isLending) {
      if (/renova/.test(mov)) return; // renovação não move custódia
      const explicitReturn = /devolu|fim|encerr|vencimento|retorno/.test(mov);
      // Padrão real B3: contrato de saída é "Empréstimo" Credito SEM valor
      // e a entrega é a liquidação Debito do dia seguinte; na devolução,
      // "Empréstimo" Credito COM valor pequeno (taxa do doador) precede a
      // liquidação Credito com valor cheio de referência. Taxa = retorno.
      const phase =
        explicitReturn || isOut || (isIn && amount > 0)
          ? 'return'
          : isIn
            ? 'any'
            : null;
      if (phase) {
        markers.push({ rowIndex, phase, key, quantity, date, consumed: false });
      }
      return;
    }

    if (/liquidacao/.test(mov) && (isIn || isOut)) {
      liquidations.push({
        rowIndex,
        phase: isOut ? 'out' : 'return',
        key,
        quantity,
        date,
      });
    }
  });

  const matched = new Set<number>();
  liquidations
    .sort((a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex)
    .forEach((liquidation) => {
      let best: LendingMarker | undefined;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const marker of markers) {
        if (marker.consumed) continue;
        if (liquidation.phase === 'out' && marker.phase !== 'any') continue;
        if (marker.key !== liquidation.key) continue;
        if (Math.abs(marker.quantity - liquidation.quantity) > 1e-6) continue;
        const diff = businessDayDiff(marker.date, liquidation.date);
        // Marcador sempre antes da liquidação (mesmo dia até 2 dias úteis):
        // taxa/contrato registrado depois não casa — evita a liquidação
        // roubar o marcador da devolução seguinte.
        const inWindow = diff >= 0 && diff <= 2;
        if (!inWindow) continue;
        if (Math.abs(diff) < bestDiff) {
          best = marker;
          bestDiff = Math.abs(diff);
        }
      }
      if (best) {
        best.consumed = true;
        matched.add(liquidation.rowIndex);
        return;
      }
      // Devolução consolidada: liquidação crédito cuja quantidade é a
      // soma de taxas de empréstimo recentes (lotes devolvidos juntos).
      if (liquidation.phase === 'return') {
        const candidates = markers.filter(
          (marker) =>
            !marker.consumed &&
            marker.phase === 'return' &&
            marker.key === liquidation.key &&
            businessDayDiff(marker.date, liquidation.date) >= 0 &&
            businessDayDiff(marker.date, liquidation.date) <= 2
        );
        const combo: LendingMarker[] = [];
        const search = (start: number, remaining: number): boolean => {
          if (Math.abs(remaining) <= 1e-6) return combo.length >= 2;
          if (combo.length >= 3 || remaining < -1e-6) return false;
          for (let i = start; i < candidates.length; i++) {
            combo.push(candidates[i]);
            if (search(i + 1, remaining - candidates[i].quantity)) return true;
            combo.pop();
          }
          return false;
        };
        if (search(0, liquidation.quantity)) {
          combo.forEach((marker) => (marker.consumed = true));
          matched.add(liquidation.rowIndex);
        }
      }
    });
  return matched;
}

/**
 * Atualização que é conversão de recibo de subscrição (XXXX13 -> XXXX11):
 * existe linha "Recibo de Subscrição" do mesmo emissor/quantidade antes
 * (janela de 90 dias). As demais Atualizações (retorno de custódia etc.)
 * seguem ignoradas. Retorna os rowIndex das conversões.
 */
function matchSubscriptionConversions(
  rows: Array<Record<string, unknown>>
): Set<number> {
  const receipts: Array<{ base: string; quantity: number; date: string; consumed: boolean }> = [];
  const updates: Array<{ rowIndex: number; base: string; quantity: number; date: string }> = [];
  rows.forEach((row, rowIndex) => {
    const product = String(pickField(row, 'product') ?? '').trim();
    const movement = normalizeText(String(pickField(row, 'movement') ?? ''));
    const date = parseB3Date(pickField(row, 'date'));
    const quantity = Math.abs(parseB3Number(pickField(row, 'quantity')));
    const ticker = parseB3Product(product).ticker;
    if (!date || quantity <= 0 || !ticker) return;
    const base = ticker.slice(0, 4);
    if (/recibo de subscri/.test(movement)) {
      receipts.push({ base, quantity, date, consumed: false });
    } else if (/atualiza/.test(movement)) {
      updates.push({ rowIndex, base, quantity, date });
    }
  });
  const matched = new Set<number>();
  updates
    .sort((a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex)
    .forEach((update) => {
      const receipt = receipts.find(
        (r) =>
          !r.consumed &&
          r.base === update.base &&
          Math.abs(r.quantity - update.quantity) <= 1e-6 &&
          r.date <= update.date &&
          businessDayDiff(r.date, update.date) <= 65
      );
      if (receipt) {
        receipt.consumed = true;
        matched.add(update.rowIndex);
      }
    });
  return matched;
}

/**
 * Linhas do Excel -> fila de propostas classificada e deduplicada.
 * `operations` são todas as operações existentes (de todos os ativos).
 */
export function buildB3Proposals(
  rows: Array<Record<string, unknown>>,
  assets: Investment[],
  operations: InvestmentOperation[]
): B3Proposal[] {
  const proposals: B3Proposal[] = [];
  const lendingLiquidations = matchLendingLiquidations(rows);
  const subscriptionConversions = matchSubscriptionConversions(rows);
  const opsByAsset = new Map<string, InvestmentOperation[]>();
  for (const op of operations) {
    const list = opsByAsset.get(op.investmentId) || [];
    list.push(op);
    opsByAsset.set(op.investmentId, list);
  }

  rows.forEach((row, rowIndex) => {
    const product = String(pickField(row, 'product') ?? '').trim();
    const movement = String(pickField(row, 'movement') ?? '').trim();
    if (!product && !movement) return; // linha vazia/rodapé
    const date = parseB3Date(pickField(row, 'date'));
    const direction = String(pickField(row, 'direction') ?? '');
    const institution = String(pickField(row, 'institution') ?? '').trim();
    const quantity = Math.abs(parseB3Number(pickField(row, 'quantity')));
    const unitPrice = Math.abs(parseB3Number(pickField(row, 'unitPrice')));
    const reportedAmount = roundMoney(
      Math.abs(parseB3Number(pickField(row, 'amount')))
    );

    const isSubscriptionConversion = subscriptionConversions.has(rowIndex);
    // A classificação de empréstimo depende do valor informado (taxa
    // recebida x contrato sem valor); ela não pode enxergar um total
    // calculado a partir de preço de referência.
    const classified = isSubscriptionConversion
      ? ({ kind: 'buy' } as Classified)
      : classifyB3Movement(movement, direction, reportedAmount);
    const parsed = parseB3Product(product);
    const movementNorm = normalizeText(movement);
    const isDerivative =
      Boolean(parsed.derivative) &&
      (classified.kind === 'buy' || classified.kind === 'sell') &&
      (movementNorm === 'compra' || movementNorm === 'venda');
    // Preço unitário é preço de execução em compra/venda (inclui opção
    // e liquidação) e custo de ata na bonificação. Nesses casos, a
    // decisão é quantidade x preço unitário; o Valor da Operação só
    // sinaliza divergência. Conversão de subscrição fica fora porque
    // o custo pago não vem nesta linha. Provento pode vir líquido e
    // transferência/split podem trazer preço só de referência.
    const usesUnitPriceAmount =
      !isSubscriptionConversion &&
      !lendingLiquidations.has(rowIndex) &&
      !parsed.unsupported &&
      !(parsed.derivative && !isDerivative) &&
      quantity > 0 &&
      unitPrice > 0 &&
      (classified.kind === 'buy' ||
        classified.kind === 'sell' ||
        (classified.kind === 'corporate' && classified.corporateKind === 'bonus'));
    const computedAmount = roundMoney(quantity * unitPrice);
    const amount = usesUnitPriceAmount ? computedAmount : reportedAmount;
    const amountWarning =
      usesUnitPriceAmount &&
      reportedAmount > 0 &&
      Math.abs(computedAmount - reportedAmount) > 0.01
        ? `Valor da Operação diverge no arquivo (${formatBrl(reportedAmount)}); usando quantidade × preço unitário (${formatBrl(computedAmount)}). Confira antes de aprovar.`
        : undefined;
    const base: B3Proposal = {
      rowIndex,
      status: 'new',
      kind: isDerivative ? 'derivative' : classified.kind,
      derivativeCode: isDerivative ? parsed.derivative?.code : undefined,
      derivativeSide: isDerivative
        ? classified.kind === 'sell'
          ? 'sell'
          : 'buy'
        : undefined,
      optionType: isDerivative ? parsed.derivative?.optionType : undefined,
      derivativeUnderlying: isDerivative ? parsed.derivative?.underlying : undefined,
      derivativeExpiry:
        isDerivative && parsed.derivative && date
          ? inferOptionExpiry(parsed.derivative.code, date) ?? undefined
          : undefined,
      date,
      product,
      movement,
      institution,
      quantity,
      unitPrice,
      amount,
      reportedAmount: reportedAmount > 0 ? reportedAmount : undefined,
      amountWarning,
      incomeKind: classified.incomeKind,
      corporateKind: classified.corporateKind,
      targetQuantity:
        classified.corporateKind === 'reverse_split' ? quantity : undefined,
    };

    if (!date) {
      proposals.push({ ...base, status: 'ignored', reason: 'data não identificada na linha' });
      return;
    }
    if (lendingLiquidations.has(rowIndex)) {
      // Entrega/devolução de empréstimo (BTC): custódia muda, posição não.
      proposals.push({
        ...base,
        kind: 'other',
        status: 'ignored',
        reason: LENDING_REASON,
      });
      return;
    }
    if (classified.kind === 'other') {
      proposals.push({ ...base, status: 'ignored', reason: classified.ignoredReason });
      return;
    }
    if (parsed.unsupported) {
      proposals.push({ ...base, status: 'ignored', reason: parsed.unsupported });
      return;
    }
    if (parsed.derivative && !isDerivative) {
      // Produto é opção, mas a movimentação não é compra/venda da série
      // (exercício, vencimento, liquidação, transferência): nunca virar
      // proposta de compra/venda da opção — exercício conta pela
      // liquidação da ação, pó pelo motor.
      proposals.push({
        ...base,
        kind: 'other',
        status: 'ignored',
        reason:
          classified.ignoredReason ||
          `movimentação "${movement}" de opção não é compra/venda da série: confira manualmente (exercício conta pela liquidação da ação; vencimento vira pó no motor)`,
      });
      return;
    }
    if (isDerivative && quantity <= 0) {
      proposals.push({
        ...base,
        status: 'ignored',
        reason: 'opção com quantidade zerada/ausente no arquivo: confira manualmente',
      });
      return;
    }
    if (isDerivative) {
      // Lado x direção no extrato B3 (entrada/saída do ativo): compra
      // é Crédito (entrada), venda/lançamento é Débito (saída).
      // Divergência = lado inválido.
      const dirNorm = normalizeText(direction);
      const isIn = dirNorm.startsWith('entrada') || dirNorm === 'credito' || dirNorm === 'c';
      const isOut = dirNorm.startsWith('saida') || dirNorm === 'debito' || dirNorm === 'd';
      if ((base.derivativeSide === 'buy' && isOut) || (base.derivativeSide === 'sell' && isIn)) {
        proposals.push({
          ...base,
          status: 'review',
          reason: `lado da opção (${base.derivativeSide === 'buy' ? 'compra' : 'venda'}) diverge da Entrada/Saída (${direction}): confira antes de aprovar`,
        });
        return;
      }
    }
    if (classified.kind === 'transfer') {
      proposals.push({
        ...base,
        status: 'ignored',
        reason: 'transferência de custódia não altera a posição: confira se o ativo já está cadastrado',
      });
      return;
    }
    if (classified.kind === 'corporate' && quantity <= 0) {
      proposals.push({ ...base, status: 'ignored', reason: 'evento corporativo sem quantidade no arquivo: confira manualmente' });
      return;
    }
    if (amount <= 0 && classified.kind !== 'corporate' && !isSubscriptionConversion) {
      proposals.push({
        ...base,
        status: 'ignored',
        reason:
          quantity > 0
            ? 'sem valor nem preço unitário no arquivo (só quantidade): confira manualmente'
            : 'valor da operação zerado/ausente',
      });
      return;
    }

    const derivativeMatch =
      isDerivative && parsed.derivative
        ? matchDerivativeBase(parsed.derivative.underlying, assets)
        : null;
    const existing = derivativeMatch
      ? derivativeMatch.asset
      : matchExistingAsset(parsed, product, assets);
    if (existing) {
      base.assetId = existing.id;
      base.assetLabel = assetLabel(existing);
      base.assetType = existing.type;
    } else if (isDerivative && parsed.derivative) {
      // Série sem ativo-base cadastrado: cria o card do ativo-base real
      // (ticker negociável, ex.: BRAV -> BRAV3; BBDC -> BBDC4), encerrado
      // com quantidade zero e os derivativos dentro — nunca card com a
      // raiz solta, que não é papel negociável.
      const baseTicker = derivativeMatch?.knownTicker ?? null;
      if (baseTicker) {
        base.newAsset = {
          name: baseTicker,
          ticker: baseTicker,
          type: 'stock',
          notes: `Ativo-base das opções ${parsed.derivative.underlying} (criado pela importação B3, sem posição na ação)`,
        };
        base.assetLabel = baseTicker;
      } else {
        // Raiz fora do mapa: nenhum ticker pré-selecionado (raiz+3 pode
        // não existir); revisão manual para cadastrar a base real.
        base.assetLabel = parsed.derivative.underlying;
      }
    } else if (parsed.type) {
      base.newAsset = {
        name: parsed.ticker || parsed.name,
        ticker: parsed.ticker,
        type: parsed.type,
        // Tesouro novo sem vencimento exato não cria sozinho (revisão).
        tesouro: null,
        notes: institution ? `Instituição (B3): ${institution}` : undefined,
      };
      base.assetLabel = parsed.ticker || parsed.name;
    }

    // Dedupe com multiplicidade: cada operação existente consome no
    // máximo UMA proposta. Dois proventos legítimos iguais no arquivo
    // com só um já cadastrado geram um duplicado e um novo; sem nenhum
    // cadastrado, os dois são novos (repetição real não é descartada).
    // Base ambígua (PETR3/PETR4): dedupe olha TODOS os candidatos —
    // a operação já lançada pode estar em qualquer um dos cards.
    const dedupeAssetIds =
      isDerivative && derivativeMatch && derivativeMatch.candidates.length > 0
        ? derivativeMatch.candidates.map((candidate) => candidate.id)
        : existing
          ? [existing.id]
          : [];
    let duplicateFound = false;
    let duplicateByReportedAmount = false;
    // Primeiro casa o valor calculado (quantidade x preço). Se não
    // houver, casa o Valor da Operação do arquivo: operação legada
    // gravada pela regra antiga (COGNT720: R$ 65 em vez de R$ 130)
    // não pode virar proposta nova e duplicar na reimportação. O
    // warning continua visível para a correção ser feita à parte.
    for (const amountField of ['amount', 'reportedAmount'] as const) {
      if (amountField === 'reportedAmount' && !base.amountWarning) continue;
      for (const assetId of dedupeAssetIds) {
        const existingOps = opsByAsset.get(assetId) || [];
        const matchIndex = existingOps.findIndex((op) =>
          isDuplicateOf(base, op, amountField)
        );
        if (matchIndex >= 0) {
          existingOps.splice(matchIndex, 1);
          duplicateFound = true;
          duplicateByReportedAmount = amountField === 'reportedAmount';
          break;
        }
      }
      if (duplicateFound) break;
    }
    if (duplicateFound) {
      proposals.push({
        ...base,
        status: 'duplicate',
        reason: duplicateByReportedAmount
          ? 'já existe operação com o Valor da Operação do arquivo; não duplicar — confira se ela precisa de correção para quantidade × preço unitário'
          : 'já existe operação igual (data, ativo, tipo, quantidade e valor)',
      });
      return;
    }

    if (isDerivative && derivativeMatch?.ambiguous) {
      const known = derivativeMatch.knownTicker;
      proposals.push({
        ...base,
        status: 'review',
        reason: known
          ? `base da opção é ${known}, mas só há card de outra classe com o prefixo ${parsed.derivative?.underlying} (${derivativeMatch.candidates.map(assetLabel).join(', ')}): aprovar cria o card ${known} encerrado, sem anexar na classe errada`
          : `raiz ${parsed.derivative?.underlying} fora do mapa de ativos-base e há card(s) com esse prefixo (${derivativeMatch.candidates.map(assetLabel).join(', ')}): confira a classe do ativo-base antes de aprovar`,
      });
      return;
    }
    if (isDerivative && parsed.derivative && !existing && !base.newAsset) {
      proposals.push({
        ...base,
        status: 'review',
        reason: `raiz ${parsed.derivative.underlying} fora do mapa de ativos-base: cadastre o ativo-base real e reimporte (nenhum ticker foi pré-selecionado)`,
      });
      return;
    }
    if (isDerivative && !base.derivativeExpiry) {
      proposals.push({
        ...base,
        status: 'review',
        reason: 'vencimento da opção não calculado a partir do código/data: confira antes de aprovar',
      });
      return;
    }
    if (parsed.uncertain && !existing) {
      proposals.push({ ...base, status: 'review', reason: parsed.uncertain });
      return;
    }
    if (!existing && !base.newAsset) {
      proposals.push({
        ...base,
        status: 'review',
        reason: parsed.uncertain || 'ativo não identificado: cadastre manualmente',
      });
      return;
    }
    if (parsed.tesouroFamily && !existing) {
      proposals.push({
        ...base,
        status: 'review',
        reason:
          'Tesouro identificado pela família/ano, mas o vencimento exato não vem no arquivo: cadastre o título e reimporte, ou aprove após conferir',
      });
      return;
    }
    if (isSubscriptionConversion) {
      proposals.push({
        ...base,
        status: 'review',
        reason:
          'subscrição convertida: recibo virou cota/ação; quantidade entra, mas o custo pago na subscrição não vem nesta linha — informe o custo editando a operação após aprovar',
      });
      return;
    }
    if (classified.kind === 'corporate') {
      // Modo normal: posição cadastrada (snapshot) já pode refletir o
      // evento; aplicar o delta duplicaria. Revisão, nunca lote automático.
      // No modo reconstrução completa a fila trata como aprovável normal.
      proposals.push({
        ...base,
        status: 'review',
        reason: 'evento corporativo: confira se a posição atual já reflete — aplicar sobre snapshot duplica a quantidade. No modo reconstrução completa entra na ordem cronológica.',
      });
      return;
    }
    proposals.push(base);
  });

  return proposals;
}

/**
 * Revisão só aprova quando dá para gravar sem inventar dado
 * (ex.: Tesouro sem vencimento exato, não). Duplicado/ignorado, nunca.
 */
/**
 * Preço unitário a gravar: sempre o do arquivo quando ele existe.
 * Em compra/venda/opção/bonificação, o amount da proposta já é
 * quantidade x esse preço; nunca derivar o preço de um Valor da
 * Operação divergente (foi assim que 200 x R$ 0,65 virou R$ 0,325).
 * Sem preço no arquivo, deriva do valor total para a gravação seguir
 * consistente.
 */
export function b3ProposalUnitPrice(
  proposal: Pick<B3Proposal, 'quantity' | 'unitPrice' | 'amount'> &
    Partial<Pick<B3Proposal, 'kind' | 'corporateKind'>>
): number {
  const { quantity, unitPrice, amount, kind, corporateKind } = proposal;
  // Provento grava só o caixa (amount); preço por ação do arquivo não
  // vira custo. Split/grupamento idem. Sem amount, preço de
  // referência (ex.: conversão de subscrição) não inventa custo.
  if (kind === 'income' || kind === 'transfer' || kind === 'other') return 0;
  if (kind === 'corporate' && corporateKind !== 'bonus') return 0;
  if (!(amount > 0)) return 0;
  if (unitPrice > 0) return unitPrice;
  if (quantity > 0) {
    return Math.round((amount / quantity) * 1e8) / 1e8;
  }
  return unitPrice;
}

export function isB3ProposalApprovable(proposal: B3Proposal): boolean {
  // Opção sem vencimento calculado (semanal fora da janela/ano errado)
  // não aprova: gravaria série sem vencimento e o motor ignoraria.
  if (proposal.kind === 'derivative' && !proposal.derivativeExpiry) return false;
  if (proposal.status === 'new') return Boolean(proposal.assetId || proposal.newAsset);
  if (proposal.status !== 'review') return false;
  if (!proposal.assetId && !proposal.newAsset) return false;
  if (/tesouro/i.test(proposal.reason || '')) return false;
  return true;
}

/** Filtro por tipo da fila: proventos têm subtipos próprios. */
export type B3ProposalTypeFilter =
  | 'all'
  | 'income'
  | 'dividend'
  | 'jcp'
  | 'fund_income'
  | 'interest'
  | 'lending'
  | 'reimbursement'
  | 'buy'
  | 'sell'
  | 'derivative'
  | 'corporate'
  | 'transfer_ignored';

export type B3ProposalStatusFilter = 'all' | B3ProposalStatus;

export interface B3ProposalFilters {
  type: B3ProposalTypeFilter;
  status: B3ProposalStatusFilter;
  /** Busca livre por ticker/produto/movimentação/instituição (sem acento). */
  search: string;
}

export const B3_ALL_FILTERS: B3ProposalFilters = { type: 'all', status: 'all', search: '' };

function matchesType(proposal: B3Proposal, type: B3ProposalTypeFilter): boolean {
  switch (type) {
    case 'all':
      return true;
    case 'income':
      return proposal.kind === 'income';
    case 'dividend':
    case 'jcp':
    case 'fund_income':
    case 'interest':
    case 'lending':
    case 'reimbursement':
      return proposal.kind === 'income' && (proposal.incomeKind ?? 'other') === type;
    case 'buy':
      return proposal.kind === 'buy';
    case 'sell':
      return proposal.kind === 'sell';
    case 'derivative':
      return proposal.kind === 'derivative';
    case 'corporate':
      return proposal.kind === 'corporate';
    case 'transfer_ignored':
      // Transferências de custódia e demais movimentações que não viram
      // operação (inclui provento "transferido" entre instituições).
      return proposal.kind === 'transfer' || proposal.kind === 'other';
  }
}

function matchesSearch(proposal: B3Proposal, search: string): boolean {
  const query = normalizeText(search);
  if (!query) return true;
  const haystack = normalizeText(
    [
      proposal.product,
      proposal.assetLabel || '',
      proposal.newAsset?.ticker || '',
      proposal.newAsset?.name || '',
      proposal.movement,
      proposal.institution,
    ].join(' ')
  );
  return query.split(' ').every((term) => haystack.includes(term));
}

/** Aplica tipo + status + busca na fila, preservando a ordem do arquivo. */
export function filterB3Proposals(
  proposals: B3Proposal[],
  filters: B3ProposalFilters
): B3Proposal[] {
  return proposals.filter(
    (proposal) =>
      matchesType(proposal, filters.type) &&
      (filters.status === 'all' || proposal.status === filters.status) &&
      matchesSearch(proposal, filters.search)
  );
}

export interface B3ProposalSummary {
  count: number;
  /** Soma bruta dos valores exibidos (compra/venda/provento, sem sinal). */
  totalAmount: number;
  approvableCount: number;
  selectedCount: number;
  selectedAmount: number;
  /** Linhas em que Valor da Operação diverge de quantidade x preço */
  amountWarningCount: number;
}

/** Resumo do recorte atual para analisar antes de aprovar. */
export function summarizeB3Proposals(
  filtered: B3Proposal[],
  selected: ReadonlySet<number>
): B3ProposalSummary {
  const summary: B3ProposalSummary = {
    count: filtered.length,
    totalAmount: 0,
    approvableCount: 0,
    selectedCount: 0,
    selectedAmount: 0,
    amountWarningCount: 0,
  };
  for (const proposal of filtered) {
    summary.totalAmount += proposal.amount;
    if (proposal.amountWarning) summary.amountWarningCount++;
    if (isB3ProposalApprovable(proposal)) {
      summary.approvableCount++;
      if (selected.has(proposal.rowIndex)) {
        summary.selectedCount++;
        summary.selectedAmount += proposal.amount;
      }
    }
  }
  summary.totalAmount = Math.round(summary.totalAmount * 100) / 100;
  summary.selectedAmount = Math.round(summary.selectedAmount * 100) / 100;
  return summary;
}

/**
 * Seleciona/desmarca os aprovaveis do recorte atual, mantendo intacta a
 * seleção feita em outros filtros. Duplicado/ignorado nunca entra.
 */
export function setB3FilteredSelection(
  selected: ReadonlySet<number>,
  filtered: B3Proposal[],
  select: boolean
): Set<number> {
  const next = new Set(selected);
  for (const proposal of filtered) {
    if (select) {
      if (isB3ProposalApprovable(proposal)) next.add(proposal.rowIndex);
    } else {
      next.delete(proposal.rowIndex);
    }
  }
  return next;
}

/**
 * Escritas por writeBatch na aprovação, por padrão: 200 (era 400).
 * Não é o teto do Firestore (500, clamp em chunkB3Writes) — é ritmo:
 * lote menor + pausa entre lotes espalha o pico de escrita e do eco
 * do listener de watermark contra a cota. Ver services/quota.ts.
 */
export const B3_MAX_WRITES_PER_BATCH = B3_IMPORT_CHUNK_SIZE;

/** Fatia escritas em lotes abaixo do limite do writeBatch. */
export function chunkB3Writes<T>(
  writes: T[],
  maxPerBatch: number = B3_MAX_WRITES_PER_BATCH
): T[][] {
  const size = Math.max(1, Math.min(499, Math.floor(maxPerBatch) || 1));
  const chunks: T[][] = [];
  for (let i = 0; i < writes.length; i += size) {
    chunks.push(writes.slice(i, i + size));
  }
  return chunks;
}

function stableHash(text: string): string {
  // cyrb53: determinístico entre sessões, suficiente para idempotência.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

/**
 * Id determinístico da operação importada: repetir a aprovação após erro
 * parcial regrava o mesmo documento (set), sem duplicar. A linha do
 * arquivo entra na chave para repetições legítimas seguirem distintas.
 */
export function b3ProposalDocId(userId: string, proposal: B3Proposal): string {
  return `b3-${stableHash(
    [
      userId,
      proposal.rowIndex,
      proposal.date,
      proposal.kind,
      proposal.incomeKind ?? '',
      proposal.derivativeCode ?? '',
      proposal.derivativeSide ?? '',
      normalizeText(proposal.product),
      normalizeText(proposal.movement),
      proposal.quantity,
      proposal.amount,
    ].join('|')
  )}`;
}

/** Id determinístico do ativo criado pela importação (retry não duplica). */
export function b3AssetDocId(userId: string, key: string): string {
  return `b3-asset-${stableHash(`${userId}|${key}`)}`;
}

export interface B3InitialPosition {
  quantity: number;
  /** Custo total da posição inicial (R$); sem ele, preço médio nasce 0 */
  cost?: number;
}

export interface B3ReconstructionAsset {
  key: string;
  label: string;
  finalQuantity: number;
  finalCost: number;
  averagePrice: number;
  incomeTotal: number;
  realizedGain: number;
  /** Menor saldo cronológico; negativo = falta posição inicial pré-extrato */
  minQuantity: number;
  /** Quantidade inicial mínima para o saldo nunca ficar negativo */
  neededInitialQuantity: number;
  operations: number;
}

export interface B3Reconstruction {
  assets: B3ReconstructionAsset[];
  /** Opções aprovadas na reconstrução (gravam sem mexer na posição da ação) */
  derivativeCount: number;
  /** Propostas fora da reconstrução (fundos/CDB manual, Tesouro, ignorados) */
  excluded: B3Proposal[];
  /** true quando algum ativo precisa de posição inicial informada */
  needsInitial: boolean;
}

export function b3ProposalAssetKey(proposal: B3Proposal): string {
  return (
    proposal.assetId ||
    proposal.newAsset?.ticker ||
    proposal.assetLabel ||
    normalizeText(proposal.product)
  );
}

/**
 * Modo reconstrução completa: simula cronologicamente as propostas
 * selecionadas (compra, venda, provento, empréstimo/reembolso e evento
 * corporativo) e mostra a posição final por ativo ANTES de gravar.
 * Fundos e renda fixa (CDB/Tesouro) ficam fora — cadastro manual.
 * Saldo negativo no caminho indica posição anterior ao extrato:
 * `neededInitialQuantity` é o mínimo a informar como posição inicial.
 */
export function simulateB3Reconstruction(
  proposals: B3Proposal[],
  initial: Record<string, B3InitialPosition> = {}
): B3Reconstruction {
  const excluded: B3Proposal[] = [];
  let derivativeCount = 0;
  const byKey = new Map<string, B3ReconstructionAsset & { quantity: number; cost: number }>();
  const sorted = [...proposals].sort(
    (a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex
  );
  for (const proposal of sorted) {
    if (
      proposal.kind === 'derivative' &&
      proposal.status !== 'ignored' &&
      proposal.status !== 'duplicate'
    ) {
      derivativeCount++;
      continue;
    }
    const assetType = proposal.assetType ?? proposal.newAsset?.type;
    const isManualClass =
      assetType === 'fund' ||
      assetType === 'fixed_income' ||
      (!proposal.assetId && !proposal.newAsset);
    if (
      isManualClass ||
      !['buy', 'sell', 'income', 'corporate'].includes(proposal.kind) ||
      proposal.status === 'ignored' ||
      proposal.status === 'duplicate'
    ) {
      excluded.push(proposal);
      continue;
    }
    const key = b3ProposalAssetKey(proposal);
    let state = byKey.get(key);
    if (!state) {
      const start = initial[key];
      state = {
        key,
        label: proposal.assetLabel || proposal.product,
        quantity: Math.max(0, Number(start?.quantity) || 0),
        cost: Math.max(0, Number(start?.cost) || 0),
        finalQuantity: 0,
        finalCost: 0,
        averagePrice: 0,
        incomeTotal: 0,
        realizedGain: 0,
        minQuantity: Number.POSITIVE_INFINITY,
        neededInitialQuantity: 0,
        operations: 0,
      };
      byKey.set(key, state);
    }
    state.operations++;
    if (proposal.kind === 'buy') {
      state.quantity += proposal.quantity;
      state.cost += proposal.amount;
    } else if (proposal.kind === 'sell') {
      const avg = state.quantity > 0 ? state.cost / state.quantity : 0;
      const sold = Math.min(proposal.quantity, Math.max(0, state.quantity));
      state.realizedGain += proposal.amount - sold * avg;
      state.quantity -= proposal.quantity;
      state.cost = state.quantity > 1e-9 ? state.quantity * avg : 0;
      if (state.quantity <= 1e-9 && state.quantity >= -1e-9) state.quantity = 0;
    } else if (proposal.kind === 'income') {
      state.incomeTotal += proposal.amount;
    } else if (proposal.kind === 'corporate') {
      if (proposal.corporateKind === 'reverse_split') {
        // Linha de grupamento traz a quantidade RESULTANTE (alvo):
        // delta = alvo - posição simulada até aqui.
        const target = proposal.targetQuantity ?? proposal.quantity;
        state.quantity = target;
      } else {
        state.quantity += proposal.quantity;
        if (proposal.corporateKind === 'bonus') state.cost += Math.max(0, proposal.amount || 0);
      }
      if (state.quantity <= 1e-9 && state.quantity >= -1e-9) {
        state.quantity = 0;
        state.cost = 0;
      }
    }
    state.minQuantity = Math.min(state.minQuantity, state.quantity);
  }
  const assets = [...byKey.values()]
    .map((state) => {
      const needed = state.minQuantity < -1e-9 ? -state.minQuantity : 0;
      return {
        key: state.key,
        label: state.label,
        finalQuantity: Math.round(state.quantity * 1e8) / 1e8,
        finalCost: Math.round(state.cost * 100) / 100,
        averagePrice: state.quantity > 0 ? state.cost / state.quantity : 0,
        incomeTotal: Math.round(state.incomeTotal * 100) / 100,
        realizedGain: Math.round(state.realizedGain * 100) / 100,
        minQuantity: Number.isFinite(state.minQuantity) ? state.minQuantity : state.quantity,
        neededInitialQuantity: Math.round(needed * 1e8) / 1e8,
        operations: state.operations,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    assets,
    derivativeCount,
    excluded,
    needsInitial: assets.some((a) => a.neededInitialQuantity > 0),
  };
}


/**
 * Quantidade a gravar por proposta aprovada. Só difere da linha no
 * grupamento: a operação `corporate` grava o delta removido
 * (posição simulada cronologicamente - alvo), nunca o alvo.
 */
export function resolveB3WriteQuantities(
  proposals: B3Proposal[],
  initial: Record<string, B3InitialPosition> = {}
): Map<number, number> {
  const quantities = new Map<string, number>();
  const writeQuantity = new Map<number, number>();
  const sorted = [...proposals].sort(
    (a, b) => a.date.localeCompare(b.date) || a.rowIndex - b.rowIndex
  );
  for (const proposal of sorted) {
    const key = b3ProposalAssetKey(proposal);
    if (!quantities.has(key)) {
      quantities.set(key, Math.max(0, Number(initial[key]?.quantity) || 0));
    }
    const current = quantities.get(key) || 0;
    if (proposal.kind === 'buy') quantities.set(key, current + proposal.quantity);
    else if (proposal.kind === 'sell') quantities.set(key, current - proposal.quantity);
    else if (proposal.kind === 'corporate') {
      if (proposal.corporateKind === 'reverse_split') {
        const target = proposal.targetQuantity ?? proposal.quantity;
        writeQuantity.set(proposal.rowIndex, Math.max(0, current - target));
        quantities.set(key, target);
        continue;
      }
      quantities.set(key, current + proposal.quantity);
    }
    writeQuantity.set(proposal.rowIndex, proposal.quantity);
  }
  return writeQuantity;
}
