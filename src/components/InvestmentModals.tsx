import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { X, Loader2, AlertCircle, Info, Calendar, Search, Check, SlidersHorizontal } from 'lucide-react';
import { cn } from '../utils/cn';
import {
  CORPORATE_KIND_LABEL,
  INCOME_KIND_LABEL,
  INVESTMENT_TYPE_INFO,
  INVESTMENT_TYPE_ORDER,
  type CorporateKind,
  type IncomeKind,
  type Investment,
  type InvestmentAdjustMode,
  type InvestmentOperation,
  type InvestmentOperationType,
  type InvestmentPosition,
  type InvestmentType,
  computePosition,
  formatQuantity,
  fromIsoDate,
  parseDecimalInput,
  toIsoDate,
  todayIsoDate,
} from '../services/investments';
import { normalizeTicker } from '../services/investmentQuotes';
import type { BrokerFeeConfig } from '../services/brokerFees';
import {
  inferOptionExpiry,
  parseOptionCode,
  type DerivativeSide,
} from '../services/derivatives';
import {
  assetDisplayName,
  buildAssetNamePayload,
  initialNicknameInput,
} from '../services/assetDisplayName';
import {
  fixedIncomeDescription,
  isValidFixedIncomeConfig,
  normalizeFixedIncomeConfig,
  type FixedIncomeConfig,
  type FixedIncomeIndexer,
  type FixedIncomePostMode,
  type FixedIncomeQuotaEstimate,
  type FixedIncomeRateType,
} from '../services/fixedIncome';
import {
  fetchFundOfficialName,
  fetchLatestFundQuote,
  formatCnpj,
  isPlaceholderFundName,
  isValidCnpj,
  normalizeCnpj,
  searchFundsByName,
  type FundQuote,
  type FundSearchResult,
} from '../services/investmentFunds';
import {
  fetchTesouroCatalog,
  isValidContractedRate,
  isValidTesouroBondRef,
  parseTesouroBondKey,
  tesouroBondKey,
  tesouroBondName,
  tesouroRateLabel,
  type TesouroBondQuote,
  type TesouroBondRef,
} from '../services/tesouro';

const inputClass =
  'w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 transition-colors disabled:opacity-60 disabled:cursor-not-allowed';
const labelClass = 'block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1.5';
const secondaryButtonClass =
  'px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 shrink-0';

function formatIsoDateBR(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Rótulo do campo de taxa contratada por família do Tesouro. */
function contractedRateLabel(family: TesouroBondRef['family'] | undefined): string {
  if (family === 'selic') return 'Ágio/deságio contratado (% a.a.)';
  if (family === 'ipca') return 'Taxa contratada — IPCA + (% a.a.)';
  return 'Taxa contratada (% a.a.)';
}

function formatQuota(value: number): string {
  if (!isFinite(value)) return '—';
  return value.toLocaleString('pt-BR', { minimumFractionDigits: 6, maximumFractionDigits: 8 });
}

function ModalShell({
  children,
  onClose,
  maxWidth = 'max-w-lg',
}: {
  children: React.ReactNode;
  onClose: () => void;
  maxWidth?: string;
}) {
  return (
    <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
        className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
      />
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 40, opacity: 0 }}
        className={cn(
          'modal-panel bg-white dark:bg-slate-900 w-full rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]',
          maxWidth
        )}
      >
        {children}
      </motion.div>
    </div>
  );
}

export interface AssetFormPayload {
  name: string;
  nickname?: string | null;
  type: InvestmentType;
  ticker?: string;
  manualValue?: number;
  notes?: string;
  /** CNPJ da classe do fundo (14 dígitos) */
  fundCnpj?: string;
  /** Subclasse de cotas selecionada (quando o fundo tem mais de uma) */
  fundSubclass?: string;
  /** Configuração de rentabilidade da renda fixa */
  fixedIncome?: FixedIncomeConfig;
  /** Título do Tesouro Direto, quando o produto é Tesouro (null limpa) */
  tesouro?: TesouroBondRef | null;
}

export interface InitialOperationPayload {
  type: 'buy';
  date: Date;
  /** Tesouro: 0 = derivar pelo PU oficial do dia da compra */
  quantity: number;
  unitPrice: number;
  amount: number;
  /** Tesouro: taxa contratada da compra em % a.a. */
  contractedRate?: number | null;
  /** Corretora da primeira compra (ação/ETF/FII); null = sem corretora */
  brokerId?: string | null;
}

interface InvestmentAssetModalProps {
  asset?: Investment | null;
  /** Impede trocar o tipo quando já existem operações lançadas */
  lockType?: boolean;
  /** Corretoras configuradas em Ajustes (taxa estimada no DARF) */
  brokers?: BrokerFeeConfig[];
  /** Última corretora usada: pré-selecionada na primeira compra */
  defaultBrokerId?: string | null;
  /** Falha ao carregar as corretoras (aviso próprio, ≠ nenhuma cadastrada) */
  brokersError?: string | null;
  onClose: () => void;
  onSubmit: (payload: AssetFormPayload, initialOperation?: InitialOperationPayload) => Promise<void>;
}

export function InvestmentAssetModal({
  asset,
  lockType = false,
  brokers = [],
  defaultBrokerId = null,
  brokersError = null,
  onClose,
  onSubmit,
}: InvestmentAssetModalProps) {
  const isEditing = Boolean(asset);
  const [type, setType] = useState<InvestmentType>(asset?.type || 'stock');
  // Nome é automático (ticker/produto/oficial CVM); apelido opcional só no Editar.
  const [fundOfficialName, setFundOfficialName] = useState(asset?.type === 'fund' ? asset.name || '' : '');
  const [nickname, setNickname] = useState(asset ? initialNicknameInput(asset) : '');
  const [ticker, setTicker] = useState(asset?.ticker || '');
  const [manualValue, setManualValue] = useState(
    asset?.manualValue !== undefined && asset?.manualValue !== null
      ? String(asset.manualValue).replace('.', ',')
      : ''
  );
  const [notes, setNotes] = useState(asset?.notes || '');
  const [initialDate, setInitialDate] = useState(todayIsoDate());
  const [initialQuantity, setInitialQuantity] = useState('');
  const [initialPrice, setInitialPrice] = useState('');
  const [initialAmount, setInitialAmount] = useState('');
  const [initialRate, setInitialRate] = useState('');
  // Primeira compra: última corretora usada pré-selecionada.
  const [initialBrokerId, setInitialBrokerId] = useState(defaultBrokerId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Fundos
  const [fundCnpj, setFundCnpj] = useState(asset?.fundCnpj ? formatCnpj(asset.fundCnpj) : '');
  const [fundSubclass, setFundSubclass] = useState(asset?.fundSubclass || '');
  const [fundQuote, setFundQuote] = useState<FundQuote | null>(null);
  const [fundQuoteLoading, setFundQuoteLoading] = useState(false);
  const [fundQuoteError, setFundQuoteError] = useState<string | null>(null);
  const [fundSearchQuery, setFundSearchQuery] = useState('');
  const [fundSearchLoading, setFundSearchLoading] = useState(false);
  const [fundSearchResults, setFundSearchResults] = useState<FundSearchResult[] | null>(null);
  const [fundSearchError, setFundSearchError] = useState<string | null>(null);
  const [fundNameLoading, setFundNameLoading] = useState(false);
  const [fundNameNotice, setFundNameNotice] = useState<string | null>(null);
  // CNPJ ao qual o nome oficial atual pertence (evita nome de outro fundo).
  const fundOfficialCnpjRef = useRef(
    asset?.type === 'fund' && asset.fundCnpj && !isPlaceholderFundName(asset.name, asset.fundCnpj)
      ? normalizeCnpj(asset.fundCnpj)
      : ''
  );
  const fundNameRequestRef = useRef(0);

  // Renda fixa
  const initialFixedIncome = asset?.fixedIncome && isValidFixedIncomeConfig(asset.fixedIncome) ? asset.fixedIncome : null;
  const [fiRateType, setFiRateType] = useState<FixedIncomeRateType>(initialFixedIncome?.rateType || 'post');
  const [fiIndexer, setFiIndexer] = useState<FixedIncomeIndexer>(initialFixedIncome?.indexer || 'cdi');
  const [fiPostMode, setFiPostMode] = useState<FixedIncomePostMode>(initialFixedIncome?.postMode || 'percent');
  const [fiRate, setFiRate] = useState(
    initialFixedIncome?.rate !== undefined && initialFixedIncome?.rate !== null
      ? String(initialFixedIncome.rate).replace('.', ',')
      : ''
  );
  const [fiIndexPercent, setFiIndexPercent] = useState(
    initialFixedIncome?.indexPercent !== undefined && initialFixedIncome?.indexPercent !== null
      ? String(initialFixedIncome.indexPercent).replace('.', ',')
      : '100'
  );
  const [fiBase, setFiBase] = useState<252 | 365>(initialFixedIncome?.base === 365 ? 365 : 252);
  // Tesouro Direto (fase 1): produto dentro da renda fixa
  const initialTesouro = isValidTesouroBondRef(asset?.tesouro) ? asset.tesouro : null;
  const [fiProduct, setFiProduct] = useState<'generic' | 'tesouro'>(
    initialTesouro ? 'tesouro' : 'generic'
  );
  const [tesouroKey, setTesouroKey] = useState(initialTesouro ? tesouroBondKey(initialTesouro) : '');
  const [tesouroCatalog, setTesouroCatalog] = useState<TesouroBondQuote[] | null>(null);
  const [tesouroLoading, setTesouroLoading] = useState(false);
  const [tesouroError, setTesouroError] = useState<string | null>(null);
  const selectedTesouro = parseTesouroBondKey(tesouroKey);
  const selectedTesouroQuote =
    tesouroCatalog?.find((quote) => tesouroBondKey(quote) === tesouroKey) || null;

  const info = INVESTMENT_TYPE_INFO[type];
  const typeLocked = isEditing && lockType;
  const isFund = type === 'fund';
  const isFixedIncome = type === 'fixed_income';
  const fundLocked = typeLocked && asset?.type === 'fund';
  const isTesouro = isFixedIncome && fiProduct === 'tesouro';

  const lookupFund = async (rawCnpj: string, subclass?: string | null) => {
    const digits = normalizeCnpj(rawCnpj);
    if (!isValidCnpj(digits)) {
      setFundQuote(null);
      setFundQuoteError('CNPJ inválido. Confira os 14 dígitos.');
      return;
    }
    setFundQuoteLoading(true);
    setFundQuoteError(null);
    try {
      const quote = await fetchLatestFundQuote(digits, subclass || null);
      setFundQuote(quote);
      if (!quote) {
        setFundQuoteError(
          'CNPJ válido, mas não encontrei cota no informe da CVM. Confira se é o CNPJ da classe do fundo; você ainda pode salvar e tentar atualizar depois.'
        );
      }
    } catch {
      setFundQuote(null);
      setFundQuoteError('Não foi possível consultar a CVM agora. Você pode salvar e tentar atualizar depois.');
    } finally {
      setFundQuoteLoading(false);
    }
  };

  /**
   * Busca o nome oficial na CVM pelo CNPJ e preenche o formulário (sem
   * gravar nada: só salva quando o usuário salvar). Falha/não achado mantém
   * o fallback "Fundo <CNPJ>" com aviso discreto, sem bloquear o cadastro.
   * Apelido não é tocado.
   */
  const lookupFundName = async (rawCnpj: string): Promise<string | null> => {
    const digits = normalizeCnpj(rawCnpj);
    if (!isValidCnpj(digits)) return null;
    if (fundOfficialCnpjRef.current === digits && fundOfficialName.trim()) {
      return fundOfficialName.trim();
    }
    const request = ++fundNameRequestRef.current;
    setFundNameLoading(true);
    try {
      const official = await fetchFundOfficialName(digits);
      if (fundNameRequestRef.current !== request) return null;
      if (official) {
        fundOfficialCnpjRef.current = digits;
        setFundOfficialName(official);
        setFundNameNotice(null);
        return official;
      }
      setFundNameNotice('Não encontrei o nome oficial desse CNPJ na CVM; o card fica como "Fundo <CNPJ>" por enquanto.');
      return null;
    } catch {
      if (fundNameRequestRef.current === request) {
        setFundNameNotice('Não foi possível consultar o nome do fundo na CVM agora; você pode salvar e tentar de novo ao editar.');
      }
      return null;
    } finally {
      if (fundNameRequestRef.current === request) setFundNameLoading(false);
    }
  };

  useEffect(() => {
    if (asset?.type === 'fund' && asset.fundCnpj && isValidCnpj(asset.fundCnpj)) {
      void lookupFund(asset.fundCnpj, asset.fundSubclass || null);
      // Legado "Fundo <CNPJ>": busca o oficial para preencher o Editar.
      // Nada é gravado sem o usuário salvar.
      if (isPlaceholderFundName(asset.name, asset.fundCnpj)) {
        void lookupFundName(asset.fundCnpj);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!isTesouro || tesouroCatalog || tesouroLoading) return;
    setTesouroLoading(true);
    setTesouroError(null);
    fetchTesouroCatalog()
      .then((bonds) => setTesouroCatalog(bonds))
      .catch(() =>
        setTesouroError(
          'Não foi possível carregar os títulos do Tesouro Direto agora. Tente novamente em instantes.'
        )
      )
      .finally(() => setTesouroLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTesouro]);

  const handleFundSearch = async () => {
    const query = fundSearchQuery.trim();
    if (query.length < 2) {
      setFundSearchError('Digite ao menos 2 caracteres do nome do fundo.');
      return;
    }
    if (fundLocked) return;
    setFundSearchLoading(true);
    setFundSearchError(null);
    setFundSearchResults(null);
    try {
      const results = await searchFundsByName(query);
      setFundSearchResults(results);
      if (results.length === 0) {
        setFundSearchError('Nenhuma classe ativa encontrada com esse nome. Tente outras palavras ou informe o CNPJ.');
      }
    } catch {
      setFundSearchError('Não foi possível buscar os fundos na CVM agora. Tente novamente ou informe o CNPJ.');
    } finally {
      setFundSearchLoading(false);
    }
  };

  const selectFundSearchResult = (result: FundSearchResult) => {
    const digits = normalizeCnpj(result.cnpj);
    setFundCnpj(formatCnpj(digits));
    fundOfficialCnpjRef.current = digits;
    setFundOfficialName(result.name);
    setFundNameNotice(null);
    setFundSubclass('');
    setFundQuote(null);
    setFundQuoteError(null);
    setFundSearchResults(null);
    setFundSearchQuery(result.name);
    void lookupFund(digits, null);
  };

  const buildFixedIncomeConfig = (): { config: FixedIncomeConfig | null; error: string | null } => {
    const base: 252 | 365 = fiBase === 365 ? 365 : 252;
    if (fiRateType === 'pre') {
      const rate = parseDecimalInput(fiRate);
      if (!isFinite(rate) || rate < 0 || rate > 1000) {
        return { config: null, error: 'Informe a taxa fixa anual em % (ex.: 12,5).' };
      }
      return { config: { rateType: 'pre', rate, base }, error: null };
    }
    if (fiIndexer === 'ipca' || fiPostMode === 'spread') {
      const rate = parseDecimalInput(fiRate);
      if (!isFinite(rate) || rate < 0 || rate > 1000) {
        return {
          config: null,
          error: fiIndexer === 'ipca' ? 'Informe o spread anual do IPCA+ em % (ex.: 6,0).' : 'Informe o spread anual em % (ex.: 2,0).',
        };
      }
      const config: FixedIncomeConfig = { rateType: 'post', indexer: fiIndexer, rate, base };
      if (fiIndexer !== 'ipca') config.postMode = 'spread';
      return { config, error: null };
    }
    const indexPercent = parseDecimalInput(fiIndexPercent);
    if (!isFinite(indexPercent) || indexPercent <= 0 || indexPercent > 1000) {
      return { config: null, error: 'Informe o percentual do indexador (ex.: 110).' };
    }
    return {
      config: { rateType: 'post', indexer: fiIndexer, postMode: 'percent', indexPercent, base },
      error: null,
    };
  };

  const fiPreviewConfig = isFixedIncome ? buildFixedIncomeConfig().config : null;
  const fiPreview = fiPreviewConfig && isValidFixedIncomeConfig(fiPreviewConfig)
    ? fixedIncomeDescription(normalizeFixedIncomeConfig(fiPreviewConfig))
    : '';

  const parsedInitialQty = parseDecimalInput(initialQuantity);
  const parsedInitialPrice = parseDecimalInput(initialPrice);
  const initialTotal =
    info.usesQuotes && isFinite(parsedInitialQty) && parsedInitialQty > 0 && isFinite(parsedInitialPrice) && parsedInitialPrice > 0
      ? parsedInitialQty * parsedInitialPrice
      : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);


    const cleanTicker = normalizeTicker(ticker);
    if (info.hasTicker) {
      if (!cleanTicker) {
        setError('Informe o código (ticker) do ativo. Ex.: PETR4, HGLG11, BOVA11.');
        return;
      }
      if (!/^[A-Z0-9]{2,12}$/.test(cleanTicker)) {
        setError('Código inválido. Use apenas letras e números (ex.: PETR4, HGLG11).');
        return;
      }
    }

    let fundCnpjDigits: string | undefined;
    let fundSubclassValue: string | undefined;
    if (isFund) {
      const digits = normalizeCnpj(fundCnpj);
      if (!isValidCnpj(digits)) {
        setError('Informe um CNPJ de classe de fundo válido (14 dígitos).');
        return;
      }
      if (fundQuote?.subclasses && fundQuote.subclasses.length > 1 && !fundSubclass) {
        setError('Selecione a subclasse de cotas do fundo.');
        return;
      }
      fundCnpjDigits = digits;
      fundSubclassValue = fundSubclass || undefined;
    }

    let fixedIncomeConfig: FixedIncomeConfig | undefined;
    let tesouroRef: TesouroBondRef | null = null;
    if (isTesouro) {
      if (!selectedTesouro) {
        setError('Selecione o título do Tesouro Direto.');
        return;
      }
      tesouroRef = selectedTesouro;
    } else if (isFixedIncome) {
      const built = buildFixedIncomeConfig();
      if (built.error || !built.config) {
        setError(built.error || 'Configuração de renda fixa inválida.');
        return;
      }
      fixedIncomeConfig = normalizeFixedIncomeConfig(built.config);
    }

    let manualValueNumber: number | undefined;
    if (!info.usesQuotes && manualValue.trim()) {
      const parsed = parseDecimalInput(manualValue);
      if (!isFinite(parsed) || parsed < 0) {
        setError('Valor atual inválido.');
        return;
      }
      manualValueNumber = Math.round(parsed * 100) / 100;
    }

    let initialOperation: InitialOperationPayload | undefined;
    if (!isEditing) {
      if (info.usesQuotes) {
        const hasQuantity = initialQuantity.trim().length > 0;
        const hasPrice = initialPrice.trim().length > 0;
        if (hasQuantity || hasPrice) {
          if (!hasQuantity || !hasPrice) {
            setError('Preencha quantidade e preço unitário para lançar a primeira compra, ou deixe os dois em branco.');
            return;
          }
          const quantity = parseDecimalInput(initialQuantity);
          const unitPrice = parseDecimalInput(initialPrice);
          if (!isFinite(quantity) || quantity <= 0) {
            setError('Quantidade inválida.');
            return;
          }
          if (!isFinite(unitPrice) || unitPrice <= 0) {
            setError('Preço unitário inválido.');
            return;
          }
          initialOperation = {
            type: 'buy',
            date: fromIsoDate(initialDate),
            quantity,
            unitPrice,
            amount: Math.round(quantity * unitPrice * 100) / 100,
            brokerId: initialBrokerId || null,
          };
        }
      } else if (isTesouro && (initialQuantity.trim() || initialAmount.trim() || initialRate.trim())) {
        const amount = parseDecimalInput(initialAmount);
        const contractedRate = parseDecimalInput(initialRate);
        const quantity = initialQuantity.trim() ? parseDecimalInput(initialQuantity) : 0;
        if (!isFinite(amount) || amount <= 0) {
          setError('Informe o valor pago pelos títulos.');
          return;
        }
        if (!isValidContractedRate(contractedRate)) {
          setError('Informe a taxa contratada da compra em % ao ano (ex.: 8,25; no Selic, o ágio/deságio).');
          return;
        }
        if (initialQuantity.trim() && (!isFinite(quantity) || quantity <= 0)) {
          setError('Quantidade de títulos inválida. Deixe em branco para derivar pelo PU do dia.');
          return;
        }
        const roundedAmount = Math.round(amount * 100) / 100;
        initialOperation = {
          type: 'buy',
          date: fromIsoDate(initialDate),
          quantity,
          unitPrice: quantity > 0 ? Math.round((roundedAmount / quantity) * 1e8) / 1e8 : 0,
          amount: roundedAmount,
          contractedRate,
        };
      } else if (initialAmount.trim()) {
        const amount = parseDecimalInput(initialAmount);
        if (!isFinite(amount) || amount <= 0) {
          setError('Valor do aporte inválido.');
          return;
        }
        const roundedAmount = Math.round(amount * 100) / 100;
        initialOperation = {
          type: 'buy',
          date: fromIsoDate(initialDate),
          quantity: 0,
          unitPrice: 0,
          amount: roundedAmount,
        };
      }
    }

    setSaving(true);
    try {
      // Última chance de pegar o nome oficial antes de salvar pelo CNPJ.
      let officialName = fundOfficialName.trim();
      if (isFund && fundCnpjDigits && isPlaceholderFundName(officialName, fundCnpjDigits)) {
        officialName = (await lookupFundName(fundCnpjDigits)) || officialName;
      }
      const namePayload = buildAssetNamePayload(
        {
          name: isFund ? officialName || `Fundo ${formatCnpj(fundCnpjDigits || '')}` : '',
          type,
          ticker: info.hasTicker ? cleanTicker : undefined,
          notes: notes.trim() || undefined,
          fixedIncome: isFixedIncome ? fixedIncomeConfig : undefined,
          tesouro: isTesouro ? tesouroRef : undefined,
        },
        nickname
      );
      await onSubmit(
        {
          name: namePayload.name,
          nickname: isEditing ? namePayload.nickname : undefined,
          type,
          ticker: info.hasTicker ? cleanTicker : undefined,
          manualValue: info.usesQuotes ? undefined : manualValueNumber,
          notes: notes.trim() || undefined,
          fundCnpj: isFund ? fundCnpjDigits : undefined,
          fundSubclass: isFund ? fundSubclassValue : undefined,
          fixedIncome: isFixedIncome ? fixedIncomeConfig : undefined,
          tesouro: isFixedIncome ? tesouroRef : undefined,
        },
        initialOperation
      );
      onClose();
    } catch (err) {
      setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar o investimento. Tente novamente.');
      setSaving(false);
    }
  };

  return (
    <ModalShell onClose={onClose}>
      <form onSubmit={handleSubmit} className="p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              {isEditing ? 'Editar investimento' : 'Novo investimento'}
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
              {isEditing
                ? 'Atualize os dados do ativo.'
                : 'Cadastre o ativo e, se quiser, já registre a primeira compra ou aporte.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            aria-label="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div>
          <label className={labelClass}>Tipo de investimento</label>
          <div className="flex flex-wrap gap-2">
            {INVESTMENT_TYPE_ORDER.map((option) => {
              const optionInfo = INVESTMENT_TYPE_INFO[option];
              const selected = type === option;
              return (
                <button
                  key={option}
                  type="button"
                  disabled={typeLocked && !selected}
                  onClick={() => !typeLocked && setType(option)}
                  className={cn(
                    'flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold transition-all',
                    selected
                      ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800',
                    typeLocked && !selected && 'opacity-40 cursor-not-allowed'
                  )}
                >
                  <span className={cn('w-2 h-2 rounded-full', optionInfo.barClass)} />
                  {optionInfo.plural}
                </button>
              );
            })}
          </div>
          {typeLocked && (
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
              O tipo não pode ser alterado porque já existem operações lançadas.
            </p>
          )}
        </div>

        {isEditing ? (
          <div>
            <label htmlFor="investment-nickname" className={labelClass}>
              Apelido (opcional)
            </label>
            <input
              id="investment-nickname"
              type="text"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="Ex.: Reserva, Viagem — vazio usa o nome automático"
              className={inputClass}
              maxLength={60}
            />
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
              O nome do card é automático pelo ativo; o apelido só aparece em destaque se você preencher.
            </p>
          </div>
        ) : (
          <p className="text-[11px] text-slate-400 dark:text-slate-500">
            O nome do card é automático pelo ativo (ticker, fundo ou produto). Apelido opcional fica no Editar, depois de cadastrar.
          </p>
        )}

        {info.hasTicker && (
          <div>
            <label htmlFor="investment-ticker" className={labelClass}>
              Código na B3 (ticker)
            </label>
            <input
              id="investment-ticker"
              type="text"
              value={ticker}
              onChange={(e) => setTicker(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12))}
              placeholder="Ex.: PETR4, HGLG11, BOVA11"
              className={cn(inputClass, 'uppercase font-bold tracking-wide')}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
            />
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
              Usado para buscar o preço atualizado no mercado.
            </p>
          </div>
        )}

        {isFund && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/30 p-4 space-y-4">
            <div>
              <label htmlFor="investment-fund-cnpj" className={labelClass}>
                CNPJ da classe do fundo
              </label>
              <div className="flex gap-2">
                <input
                  id="investment-fund-cnpj"
                  type="text"
                  inputMode="numeric"
                  value={fundCnpj}
                  disabled={fundLocked}
                  onChange={(e) => {
                    const digits = normalizeCnpj(e.target.value);
                    setFundCnpj(formatCnpj(digits));
                    setFundQuote(null);
                    setFundQuoteError(null);
                    setFundNameNotice(null);
                    if (digits !== fundOfficialCnpjRef.current) {
                      fundOfficialCnpjRef.current = '';
                      setFundOfficialName('');
                    }
                    if (digits !== normalizeCnpj(asset?.fundCnpj || '')) setFundSubclass('');
                  }}
                  onBlur={() => {
                    if (fundLocked) return;
                    const digits = normalizeCnpj(fundCnpj);
                    if (digits.length > 0 && !fundQuoteLoading) { void lookupFund(digits, fundSubclass); void lookupFundName(digits); }
                  }}
                  placeholder="00.000.000/0000-00"
                  className={cn(inputClass, 'font-semibold tracking-wide')}
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => { void lookupFund(fundCnpj, fundSubclass); void lookupFundName(fundCnpj); }}
                  disabled={fundLocked || fundQuoteLoading || !fundCnpj.trim()}
                  className={secondaryButtonClass}
                >
                  {fundQuoteLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  Verificar
                </button>
              </div>
              <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
                É o CNPJ da classe (não o do fundo). Usado para buscar a cota oficial na CVM.
              </p>
              {fundNameLoading && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Buscando nome oficial na CVM...
                </p>
              )}
              {!fundNameLoading && fundOfficialName.trim() && !isPlaceholderFundName(fundOfficialName, fundCnpj) && (
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-2">
                  Nome oficial na CVM: <strong>{fundOfficialName.trim()}</strong>
                </p>
              )}
              {fundNameNotice && !fundNameLoading && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {fundNameNotice}
                </p>
              )}
              {fundQuoteLoading && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Consultando cota na CVM...
                </p>
              )}
              {fundQuote && !fundQuoteLoading && (
                <div className="mt-2 flex items-start gap-2 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/50 text-xs text-emerald-700 dark:text-emerald-300">
                  <Check className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>
                    Cota de <strong>{formatIsoDateBR(fundQuote.date)}</strong>:{' '}
                    <strong>R$ {formatQuota(fundQuote.quota)}</strong>
                    {fundQuote.stale ? ' (última cota em cache)' : ''}
                  </span>
                </div>
              )}
              {fundQuoteError && !fundQuoteLoading && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {fundQuoteError}
                </p>
              )}
              {fundQuote?.subclasses && fundQuote.subclasses.length > 1 && (
                <div className="mt-3">
                  <label className={labelClass}>Subclasse de cotas</label>
                  <div className="flex flex-wrap gap-2">
                    {fundQuote.subclasses.map((sub) => {
                      const id = sub.id || '';
                      const selected = fundSubclass === id;
                      return (
                        <button
                          key={id || 'default'}
                          type="button"
                          onClick={() => {
                            setFundSubclass(id);
                            void lookupFund(normalizeCnpj(fundCnpj), id);
                          }}
                          className={cn(
                            'px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold transition-colors text-left',
                            selected
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                          )}
                        >
                          <span className="block">{id || 'Subclasse padrão'}</span>
                          <span className="block font-normal opacity-80">R$ {formatQuota(sub.quota)}</span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
                    Este fundo tem mais de uma subclasse de cotas. Escolha a que aparece no seu extrato.
                  </p>
                </div>
              )}
            </div>

            <div className="border-t border-slate-200 dark:border-slate-700 pt-3">
              <label htmlFor="investment-fund-search" className={labelClass}>
                Ou busque pelo nome do fundo na CVM
              </label>
              <div className="flex gap-2">
                <input
                  id="investment-fund-search"
                  type="text"
                  value={fundSearchQuery}
                  disabled={fundLocked}
                  onChange={(e) => {
                    setFundSearchQuery(e.target.value);
                    setFundSearchError(null);
                    setFundSearchResults(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleFundSearch();
                    }
                  }}
                  placeholder="Ex.: ITAU EMPRESA RENDA FIXA"
                  className={inputClass}
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => void handleFundSearch()}
                  disabled={fundLocked || fundSearchLoading || fundSearchQuery.trim().length < 2}
                  className={secondaryButtonClass}
                >
                  {fundSearchLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  Buscar
                </button>
              </div>
              {fundSearchLoading && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Buscando classes ativas no registro da CVM...
                </p>
              )}
              {fundSearchError && !fundSearchLoading && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {fundSearchError}
                </p>
              )}
              {fundSearchResults && fundSearchResults.length > 0 && !fundSearchLoading && (
                <div className="mt-2 max-h-56 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
                  {fundSearchResults.map((result) => (
                    <button
                      key={result.cnpj}
                      type="button"
                      onClick={() => selectFundSearchResult(result)}
                      className="w-full text-left px-3 py-2.5 hover:bg-indigo-50 dark:hover:bg-indigo-900/20 transition-colors"
                    >
                      <p className="text-xs font-semibold text-slate-800 dark:text-slate-100">{result.name}</p>
                      <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                        {formatCnpj(result.cnpj)}
                        {result.type ? ` · ${result.type}` : ''}
                      </p>
                    </button>
                  ))}
                </div>
              )}
              {fundLocked && (
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
                  O CNPJ não pode ser alterado porque já existem operações lançadas neste fundo.
                </p>
              )}
            </div>
          </div>
        )}

        {isFixedIncome && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/30 p-4 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-bold text-slate-800 dark:text-slate-200">
                {isTesouro ? 'Tesouro Direto' : 'Rentabilidade'}
              </p>
              <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                {isTesouro
                  ? selectedTesouro
                    ? tesouroBondName(selectedTesouro)
                    : 'Selecione o título'
                  : fiPreview || 'Configure a taxa'}
              </span>
            </div>

            <div>
              <label className={labelClass}>Produto</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setFiProduct('generic')}
                  className={cn(
                    'px-2 py-2 rounded-lg border text-xs font-semibold transition-colors',
                    fiProduct === 'generic'
                      ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  )}
                >
                  CDB / LCI / outros
                </button>
                <button
                  type="button"
                  onClick={() => setFiProduct('tesouro')}
                  className={cn(
                    'px-2 py-2 rounded-lg border text-xs font-semibold transition-colors',
                    fiProduct === 'tesouro'
                      ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  )}
                >
                  Tesouro Direto
                </button>
              </div>
            </div>

            {isTesouro ? (
              <div className="space-y-3">
                <div>
                  <label htmlFor="tesouro-bond" className={labelClass}>
                    Título oficial
                  </label>
                  <select
                    id="tesouro-bond"
                    value={tesouroKey}
                    onChange={(e) => setTesouroKey(e.target.value)}
                    className={inputClass}
                    disabled={tesouroLoading}
                  >
                    <option value="">
                      {tesouroLoading ? 'Carregando títulos oficiais...' : 'Selecione o título'}
                    </option>
                    {selectedTesouro &&
                      !(tesouroCatalog || []).some(
                        (quote) => tesouroBondKey(quote) === tesouroKey
                      ) && (
                        <option value={tesouroKey}>
                          {tesouroBondName(selectedTesouro)} · vence{' '}
                          {formatIsoDateBR(selectedTesouro.maturity)} (atual)
                        </option>
                      )}
                    {(tesouroCatalog || []).map((quote) => (
                      <option key={tesouroBondKey(quote)} value={tesouroBondKey(quote)}>
                        {quote.name} · vence {formatIsoDateBR(quote.maturity)} ·{' '}
                        {tesouroRateLabel(quote)}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
                    Selic, Prefixado e IPCA+ sem juros semestrais, da lista oficial do Tesouro
                    Nacional.
                  </p>
                </div>
                {tesouroLoading && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Carregando títulos e PU
                    oficiais...
                  </p>
                )}
                {tesouroError && !tesouroLoading && (
                  <p className="text-xs text-amber-700 dark:text-amber-300 flex items-start gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {tesouroError}
                  </p>
                )}
                {selectedTesouroQuote && !tesouroLoading && (
                  <div className="flex items-start gap-2 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/50 text-xs text-emerald-700 dark:text-emerald-300">
                    <Check className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>
                      PU de venda de <strong>{formatIsoDateBR(selectedTesouroQuote.date)}</strong>:{' '}
                      <strong>
                        {selectedTesouroQuote.puSell.toLocaleString('pt-BR', {
                          style: 'currency',
                          currency: 'BRL',
                        })}
                      </strong>{' '}
                      por título · taxa de compra {tesouroRateLabel(selectedTesouroQuote)}
                    </span>
                  </div>
                )}
                <div className="flex items-start gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-indigo-500" />
                  <span>
                    O valor atual é a quantidade de títulos × PU de venda oficial (preço de
                    resgate, data-base do último dia útil). Não inclui IR nem taxa de custódia da
                    B3.
                  </span>
                </div>
              </div>
            ) : (
              <>

            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl">
              <button
                type="button"
                onClick={() => setFiRateType('pre')}
                className={cn(
                  'py-2 rounded-lg text-sm font-semibold transition-all',
                  fiRateType === 'pre'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                )}
              >
                Pré-fixada
              </button>
              <button
                type="button"
                onClick={() => setFiRateType('post')}
                className={cn(
                  'py-2 rounded-lg text-sm font-semibold transition-all',
                  fiRateType === 'post'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                )}
              >
                Pós-fixada
              </button>
            </div>

            {fiRateType === 'post' && (
              <div>
                <label className={labelClass}>Indexador</label>
                <div className="flex flex-wrap gap-2">
                  {(['cdi', 'selic', 'ipca'] as const).map((indexer) => (
                    <button
                      key={indexer}
                      type="button"
                      onClick={() => {
                        setFiIndexer(indexer);
                        if (indexer === 'ipca') setFiPostMode('spread');
                      }}
                      className={cn(
                        'px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors',
                        fiIndexer === indexer
                          ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                      )}
                    >
                      {indexer === 'cdi' ? 'CDI' : indexer === 'selic' ? 'Selic' : 'IPCA'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {fiRateType === 'post' && fiIndexer !== 'ipca' && (
              <div>
                <label className={labelClass}>Forma de remuneração</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setFiPostMode('percent')}
                    className={cn(
                      'px-2 py-2 rounded-lg border text-xs font-semibold transition-colors',
                      fiPostMode === 'percent'
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    )}
                  >
                    % do {fiIndexer === 'cdi' ? 'CDI' : 'Selic'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setFiPostMode('spread')}
                    className={cn(
                      'px-2 py-2 rounded-lg border text-xs font-semibold transition-colors',
                      fiPostMode === 'spread'
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    )}
                  >
                    {fiIndexer === 'cdi' ? 'CDI' : 'Selic'} + spread
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {fiRateType === 'pre' || fiIndexer === 'ipca' || fiPostMode === 'spread' ? (
                <div>
                  <label htmlFor="fi-rate" className={labelClass}>
                    {fiRateType === 'pre'
                      ? 'Taxa fixa (% ao ano)'
                      : fiIndexer === 'ipca'
                        ? 'Spread do IPCA+ (% ao ano)'
                        : 'Spread (% ao ano)'}
                  </label>
                  <input
                    id="fi-rate"
                    type="text"
                    inputMode="decimal"
                    value={fiRate}
                    onChange={(e) => setFiRate(e.target.value)}
                    placeholder={fiRateType === 'pre' ? 'Ex.: 12,5' : fiIndexer === 'ipca' ? 'Ex.: 6,0' : 'Ex.: 2,0'}
                    className={inputClass}
                  />
                </div>
              ) : (
                <div>
                  <label htmlFor="fi-percent" className={labelClass}>
                    Percentual do {fiIndexer === 'cdi' ? 'CDI' : 'Selic'} (%)
                  </label>
                  <input
                    id="fi-percent"
                    type="text"
                    inputMode="decimal"
                    value={fiIndexPercent}
                    onChange={(e) => setFiIndexPercent(e.target.value)}
                    placeholder="Ex.: 110"
                    className={inputClass}
                  />
                </div>
              )}
              {(fiRateType === 'pre' || fiIndexer === 'ipca' || fiPostMode === 'spread') && (
                <div>
                  <label htmlFor="fi-base" className={labelClass}>
                    Base de cálculo
                  </label>
                  <select
                    id="fi-base"
                    value={fiBase}
                    onChange={(e) => setFiBase(e.target.value === '365' ? 365 : 252)}
                    className={inputClass}
                  >
                    <option value={252}>Dias úteis (252)</option>
                    <option value={365}>Dias corridos (365)</option>
                  </select>
                </div>
              )}
            </div>

            <div className="flex items-start gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-indigo-500" />
              <span>
                O valor atual é estimado corrigindo cada aporte e resgate pela taxa informada, com índices oficiais do
                Banco Central (CDI, Selic e IPCA). Não inclui IR, IOF nem taxas de administração. Você pode
                sobrescrever o valor manualmente se preferir.
              </span>
            </div>
              </>
            )}
          </div>
        )}

        {!info.usesQuotes && (
          <div>
            <label htmlFor="investment-manual-value" className={labelClass}>
              {isFund ? 'Valor atual manual (opcional)' : isFixedIncome ? 'Sobrescrever valor atual (opcional)' : 'Valor atual (opcional)'}
            </label>
            <input
              id="investment-manual-value"
              type="text"
              inputMode="decimal"
              value={manualValue}
              onChange={(e) => setManualValue(e.target.value)}
              placeholder="Ex.: 10500,00"
              className={inputClass}
            />
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
              {isFund
                ? 'Usado apenas como reserva se a cota da CVM não estiver disponível.'
                : isFixedIncome
                  ? 'Deixe em branco para usar a estimativa automática pela rentabilidade acima.'
                  : 'Quanto esse investimento vale hoje.'}
            </p>
          </div>
        )}

        <div>
          <label htmlFor="investment-notes" className={labelClass}>
            Observações (opcional)
          </label>
          <input
            id="investment-notes"
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Ex.: banco, corretora, vencimento..."
            className={inputClass}
          />
        </div>

        {!isEditing && (
          <div className="bg-slate-50 dark:bg-slate-800/50 rounded-2xl p-4 border border-slate-200 dark:border-slate-700 space-y-3">
            <div>
              <p className="text-sm font-bold text-slate-800 dark:text-slate-200">
                {info.usesQuotes ? 'Primeira compra (opcional)' : 'Primeiro aporte (opcional)'}
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                {isFund
                  ? 'O valor será convertido em cotas pela cota da CVM na data informada.'
                  : isTesouro
                    ? 'Informe o valor pago e a taxa contratada; a quantidade é derivada pelo PU oficial do dia da compra (ou informe a quantidade do extrato).'
                    : 'Pode deixar em branco e lançar depois dentro do investimento.'}
              </p>
            </div>

            <div>
              <label htmlFor="investment-initial-date" className={labelClass}>
                <span className="inline-flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" />
                  Data
                </span>
              </label>
              <input
                id="investment-initial-date"
                type="date"
                value={initialDate}
                onChange={(e) => setInitialDate(e.target.value)}
                className={inputClass}
              />
            </div>

            {isTesouro ? (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="investment-initial-amount" className={labelClass}>
                    Valor pago (R$)
                  </label>
                  <input
                    id="investment-initial-amount"
                    type="text"
                    inputMode="decimal"
                    value={initialAmount}
                    onChange={(e) => setInitialAmount(e.target.value)}
                    placeholder="Ex.: 5000,00"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="investment-initial-rate" className={labelClass}>
                    {contractedRateLabel(selectedTesouro?.family)}
                  </label>
                  <input
                    id="investment-initial-rate"
                    type="text"
                    inputMode="decimal"
                    value={initialRate}
                    onChange={(e) => setInitialRate(e.target.value)}
                    placeholder={selectedTesouro?.family === 'selic' ? 'Ex.: 0,06' : 'Ex.: 8,25'}
                    className={inputClass}
                  />
                </div>
                <div className="col-span-2">
                  <label htmlFor="investment-initial-qty" className={labelClass}>
                    Quantidade de títulos (opcional)
                  </label>
                  <input
                    id="investment-initial-qty"
                    type="text"
                    inputMode="decimal"
                    value={initialQuantity}
                    onChange={(e) => setInitialQuantity(e.target.value)}
                    placeholder="Em branco = derivar pelo PU do dia da compra"
                    className={inputClass}
                  />
                </div>
              </div>
            ) : info.usesQuotes ? (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="investment-initial-qty" className={labelClass}>
                    Quantidade
                  </label>
                  <input
                    id="investment-initial-qty"
                    type="text"
                    inputMode="decimal"
                    value={initialQuantity}
                    onChange={(e) => setInitialQuantity(e.target.value)}
                    placeholder="Ex.: 100"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label htmlFor="investment-initial-price" className={labelClass}>
                    Preço unitário (R$)
                  </label>
                  <input
                    id="investment-initial-price"
                    type="text"
                    inputMode="decimal"
                    value={initialPrice}
                    onChange={(e) => setInitialPrice(e.target.value)}
                    placeholder="Ex.: 35,50"
                    className={inputClass}
                  />
                </div>
              </div>
            ) : (
              <div>
                <label htmlFor="investment-initial-amount" className={labelClass}>
                  Valor aportado (R$)
                </label>
                <input
                  id="investment-initial-amount"
                  type="text"
                  inputMode="decimal"
                  value={initialAmount}
                  onChange={(e) => setInitialAmount(e.target.value)}
                  placeholder="Ex.: 5000,00"
                  className={inputClass}
                />
              </div>
            )}

            {info.usesQuotes && (
              <div>
                <label htmlFor="investment-initial-broker" className={labelClass}>
                  Corretora
                </label>
                <select
                  id="investment-initial-broker"
                  value={initialBrokerId}
                  onChange={(e) => setInitialBrokerId(e.target.value)}
                  className={inputClass}
                >
                  <option value="">Sem corretora (taxa estimada zero no DARF)</option>
                  {initialBrokerId && !brokers.some((broker) => broker.id === initialBrokerId) && (
                    <option value={initialBrokerId}>
                      {initialBrokerId} (fora da configuração de Ajustes)
                    </option>
                  )}
                  {brokers.map((broker) => (
                    <option key={broker.id} value={broker.id}>
                      {broker.name}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                  {brokersError
                    ? brokersError
                    : brokers.length === 0
                      ? 'Nenhuma corretora cadastrada: cadastre as taxas em Ajustes → Corretoras e taxas. Sem corretora, o DARF estima taxa zero e avisa.'
                      : defaultBrokerId && initialBrokerId === defaultBrokerId
                        ? 'Pré-selecionada a última corretora usada. A taxa configurada entra na estimativa do IR/DARF.'
                        : 'A taxa configurada em Ajustes entra na estimativa do IR/DARF.'}
                </p>
              </div>
            )}

            {initialTotal > 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Total da compra:{' '}
                <span className="font-bold text-slate-800 dark:text-slate-200">
                  {initialTotal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                </span>
              </p>
            )}
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-xs">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex gap-3 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving}
            className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {isEditing ? 'Salvar alterações' : 'Adicionar investimento'}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export interface OperationFormPayload {
  type: InvestmentOperationType;
  date: Date;
  /** Tesouro compra/resgate: 0 = derivar pelo PU oficial do dia */
  quantity: number;
  unitPrice: number;
  amount: number;
  /** Tesouro: taxa contratada da compra em % a.a. (null limpa) */
  contractedRate?: number | null;
  /** Ajuste: 'reconcile' (conferência) ou 'initial' (posição inicial) */
  adjustMode?: InvestmentAdjustMode;
  /** Provento: tipo do rendimento recebido */
  incomeKind?: IncomeKind | null;
  /** Evento corporativo: bonificação/split/grupamento */
  corporateKind?: CorporateKind | null;
  /** Derivativo (opção): série, lado, call/put, vencimento e base */
  derivativeCode?: string | null;
  derivativeSide?: DerivativeSide | null;
  optionType?: 'call' | 'put' | null;
  derivativeExpiry?: string | null;
  derivativeUnderlying?: string | null;
  /** Compra/venda da ação: série exercida (flag manual); null limpa */
  derivativeExerciseCode?: string | null;
  /** Corretora da operação (taxa no DARF); null = sem corretora */
  brokerId?: string | null;
}

export interface OperationQuotaPreviewInput {
  date: Date;
  type: InvestmentOperationType;
  amount: number;
}

interface InvestmentOperationModalProps {
  asset: Investment;
  initialType: InvestmentOperationType;
  position: InvestmentPosition;
  formatCurrency: (value: number) => string;
  /** Valor máximo para resgate (valor atual estimado/mercado); padrão: total investido */
  maxRedemption?: number | null;
  /** Valor atual estimado pelo app (para mostrar o desvio no ajuste) */
  currentEstimatedValue?: number | null;
  /** Quando presente, edita um lançamento existente */
  operation?: InvestmentOperation | null;
  /** Renda fixa: cotas calculadas considerando a operação informada */
  fixedIncomeQuotaPreview?: (input: OperationQuotaPreviewInput) => FixedIncomeQuotaEstimate | null;
  /** Corretoras configuradas em Ajustes (taxa estimada no DARF) */
  brokers?: BrokerFeeConfig[];
  /** Última corretora usada: pré-selecionada em lançamento manual novo */
  defaultBrokerId?: string | null;
  /** Falha ao carregar as corretoras (aviso próprio, ≠ nenhuma cadastrada) */
  brokersError?: string | null;
  onClose: () => void;
  onSubmit: (payload: OperationFormPayload) => Promise<void>;
}

export function InvestmentOperationModal({
  asset,
  initialType,
  position,
  formatCurrency,
  maxRedemption,
  currentEstimatedValue,
  operation,
  fixedIncomeQuotaPreview,
  brokers = [],
  defaultBrokerId = null,
  brokersError = null,
  onClose,
  onSubmit,
}: InvestmentOperationModalProps) {
  const info = INVESTMENT_TYPE_INFO[asset.type];
  const usesQuotes = info.usesQuotes;
  const isFund = asset.type === 'fund';
  const isTesouro = asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro);
  const editing = Boolean(operation);
  const editingLegacyFundOp = Boolean(
    isFund && operation && !(Number(operation.quantity) > 0 && Number(operation.unitPrice) > 0)
  );
  const convertsFundToQuotas = isFund && !editingLegacyFundOp;

  const [opType, setOpType] = useState<InvestmentOperationType>(operation?.type ?? initialType);
  const [adjustMode, setAdjustMode] = useState<InvestmentAdjustMode>(
    operation?.adjustMode === 'initial' ? 'initial' : 'reconcile'
  );
  const [date, setDate] = useState(
    operation ? toIsoDate(operation.date) || todayIsoDate() : todayIsoDate()
  );
  const [quantity, setQuantity] = useState(
    operation && (usesQuotes || isTesouro || operation.type === 'adjust' || operation.type === 'corporate')
      ? String(operation.quantity ?? 0).replace('.', ',')
      : ''
  );
  const [unitPrice, setUnitPrice] = useState(
    operation && (usesQuotes || operation.type === 'corporate')
      ? String(
          Number(operation.unitPrice) > 0
            ? operation.unitPrice
            : operation.type === 'corporate' && Number(operation.quantity) > 0
              ? Number(operation.amount || 0) / Number(operation.quantity)
              : 0
        ).replace('.', ',')
      : ''
  );
  const [amount, setAmount] = useState(
    operation ? String(operation.amount ?? 0).replace('.', ',') : ''
  );
  const [contractedRate, setContractedRate] = useState(
    operation && typeof operation.contractedRate === 'number'
      ? String(operation.contractedRate).replace('.', ',')
      : ''
  );
  const [incomeKind, setIncomeKind] = useState<IncomeKind>(operation?.incomeKind ?? 'dividend');
  const [corporateKind, setCorporateKind] = useState<CorporateKind>(operation?.corporateKind ?? 'bonus');
  const [derivativeCode, setDerivativeCode] = useState(operation?.derivativeCode ?? '');
  const [derivativeSide, setDerivativeSide] = useState<DerivativeSide>(
    operation?.derivativeSide ?? 'sell'
  );
  // Vencimento gravado é preservado na edição (não recalcula pela data);
  // em branco = calcular pelo calendário B3.
  const [derivativeExpiryInput, setDerivativeExpiryInput] = useState(
    operation?.derivativeExpiry ?? ''
  );
  const [derivativeExerciseCode, setDerivativeExerciseCode] = useState(
    operation?.derivativeExerciseCode ?? ''
  );
  // Manual novo: última corretora usada pré-selecionada; editando, a da operação.
  const [brokerId, setBrokerId] = useState(operation?.brokerId ?? defaultBrokerId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Posição sem o lançamento editado (para validar e pré-visualizar a alteração)
  const basePosition = operation
    ? computePosition(
        asset,
        position.operations.filter((op) => op.id !== operation.id)
      )
    : position;

  const parsedQuantity = parseDecimalInput(quantity);
  const parsedPrice = parseDecimalInput(unitPrice);
  const parsedAmount = parseDecimalInput(amount);
  const parsedRate = parseDecimalInput(contractedRate);
  const total = isFinite(parsedQuantity) && parsedQuantity > 0 && isFinite(parsedPrice) && parsedPrice > 0
    ? parsedQuantity * parsedPrice
    : 0;
  const validAmount = isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;

  const isBuy = opType === 'buy';
  const isSell = opType === 'sell';
  const isAdjust = opType === 'adjust';
  const isIncome = opType === 'income';
  const isDerivative = opType === 'derivative';
  const isCorporate = opType === 'corporate';
  const parsedOption = isDerivative ? parseOptionCode(derivativeCode) : null;
  const inferredDerivativeExpiry =
    parsedOption && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? inferOptionExpiry(parsedOption.code, date)
      : null;
  const derivativeExpiry =
    /^\d{4}-\d{2}-\d{2}$/.test(derivativeExpiryInput)
      ? derivativeExpiryInput
      : inferredDerivativeExpiry;
  const isToday = date === todayIsoDate();

  const fixedIncomeQuotasPreview =
    !usesQuotes &&
    !isTesouro &&
    asset.type === 'fixed_income' &&
    fixedIncomeQuotaPreview &&
    validAmount > 0 &&
    /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? fixedIncomeQuotaPreview({ date: fromIsoDate(date), type: opType, amount: validAmount })
      : null;

  let preview: { label: string; value: string; tone: 'neutral' | 'positive' | 'negative' } | null = null;
  if (isAdjust && validAmount > 0 && typeof currentEstimatedValue === 'number' && currentEstimatedValue > 0) {
    const drift = validAmount - currentEstimatedValue;
    preview = {
      label: 'Em relação à estimativa do app',
      value: `${drift >= 0 ? '+' : '−'}${formatCurrency(Math.abs(drift))}`,
      tone: drift === 0 ? 'neutral' : Math.abs(drift) <= 0.005 * currentEstimatedValue ? 'neutral' : 'positive',
    };
  } else if (isCorporate && isFinite(parsedQuantity) && parsedQuantity > 0) {
    const delta = corporateKind === 'reverse_split' ? -parsedQuantity : parsedQuantity;
    const newQuantity = Math.max(0, basePosition.quantity + delta);
    const bonusCost = corporateKind === 'bonus' ? total : 0;
    preview = {
      label: 'Novo preço médio estimado',
      value: formatCurrency(newQuantity > 0 ? (basePosition.invested + bonusCost) / newQuantity : 0),
      tone: 'neutral',
    };
  } else if (isDerivative && total > 0) {
    preview = {
      label: derivativeSide === 'sell' ? 'Prêmio lançado (recebido)' : 'Prêmio comprado (pago)',
      value: formatCurrency(total),
      tone: 'neutral',
    };
  } else if (usesQuotes && total > 0) {
    if (isBuy && parsedQuantity > 0) {
      const newQuantity = basePosition.quantity + parsedQuantity;
      const newAverage = newQuantity > 0 ? (basePosition.invested + total) / newQuantity : 0;
      preview = { label: 'Novo preço médio estimado', value: formatCurrency(newAverage), tone: 'neutral' };
    } else if (!isBuy && parsedQuantity > 0) {
      const gain = (parsedPrice - basePosition.averagePrice) * parsedQuantity;
      preview = {
        label: 'Resultado estimado da venda',
        value: `${gain >= 0 ? '+' : ''}${formatCurrency(gain)}`,
        tone: gain > 0 ? 'positive' : gain < 0 ? 'negative' : 'neutral',
      };
    }
  } else if (isTesouro && !isAdjust && validAmount > 0 && isFinite(parsedQuantity) && parsedQuantity > 0) {
    if (isBuy) {
      const newQuantity = basePosition.quantity + parsedQuantity;
      const newAverage = newQuantity > 0 ? (basePosition.invested + validAmount) / newQuantity : 0;
      preview = { label: 'Novo PU médio estimado', value: formatCurrency(newAverage), tone: 'neutral' };
    } else {
      const gain = validAmount - basePosition.averagePrice * parsedQuantity;
      preview = {
        label: 'Resultado estimado do resgate',
        value: `${gain >= 0 ? '+' : ''}${formatCurrency(gain)}`,
        tone: gain > 0 ? 'positive' : gain < 0 ? 'negative' : 'neutral',
      };
    }
  } else if (!usesQuotes && !isIncome && validAmount > 0) {
    const quotaFund =
      isFund && (position.fundQuotaMode || Boolean(operation && !editingLegacyFundOp));
    if (quotaFund && !isBuy) {
      // Em fundos por cotas o custo cai na proporção das cotas resgatadas
      // (calculadas com a cota da data), então não mostramos estimativa aqui.
      preview = null;
    } else {
      const newInvested = basePosition.invested + (isBuy ? validAmount : -validAmount);
      preview = {
        label: quotaFund
          ? 'Custo investido após o aporte'
          : isFund
            ? 'Custo investido após a operação'
            : 'Valor investido após a operação',
        value: formatCurrency(Math.max(0, newInvested)),
        tone: 'neutral',
      };
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (isIncome) {
      if (!isFinite(parsedAmount) || parsedAmount <= 0) {
        setError('Informe o valor do provento recebido maior que zero.');
        return;
      }
      setSaving(true);
      try {
        await onSubmit({
          type: 'income',
          date: fromIsoDate(date),
          quantity: 0,
          unitPrice: 0,
          amount: Math.round(parsedAmount * 100) / 100,
          incomeKind,
          brokerId: null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar o provento. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (isCorporate) {
      if (!isFinite(parsedQuantity) || parsedQuantity <= 0) {
        setError('Informe a quantidade do evento maior que zero.');
        return;
      }
      const bonusPrice = corporateKind === 'bonus' && unitPrice.trim() ? parsedPrice : 0;
      if (corporateKind === 'bonus' && unitPrice.trim() && (!isFinite(bonusPrice) || bonusPrice < 0)) {
        setError('Custo de ata por ação inválido. Informe zero ou deixe em branco se não houver.');
        return;
      }
      setSaving(true);
      try {
        await onSubmit({
          type: 'corporate',
          date: fromIsoDate(date),
          quantity: parsedQuantity,
          unitPrice: bonusPrice,
          amount: Math.round(parsedQuantity * bonusPrice * 100) / 100,
          corporateKind,
          brokerId: null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar o evento corporativo. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (isAdjust) {
      // Ajuste de posição: corrige a posição para o que a corretora mostra.
      if (usesQuotes || isTesouro) {
        if (!isFinite(parsedQuantity) || parsedQuantity <= 0) {
          setError(
            isTesouro
              ? 'Informe a quantidade de títulos que aparece na corretora.'
              : 'Informe a quantidade que aparece na corretora.'
          );
          return;
        }
        const hasValue = isFinite(parsedAmount) && parsedAmount > 0;
        const adjAmount = hasValue ? Math.round(parsedAmount * 100) / 100 : 0;
        if (adjustMode === 'initial' && !hasValue) {
          setError('Em "Redefinir posição", informe também o valor na corretora.');
          return;
        }
        if (isTesouro && contractedRate.trim() && !isValidContractedRate(parsedRate)) {
          setError('Taxa contratada inválida. Informe em % ao ano ou deixe em branco.');
          return;
        }
        setSaving(true);
        try {
          await onSubmit({
            type: 'adjust',
            date: fromIsoDate(date),
            quantity: parsedQuantity,
            unitPrice: adjAmount > 0 ? Math.round((adjAmount / parsedQuantity) * 1e8) / 1e8 : 0,
            amount: adjAmount,
            contractedRate: isTesouro
              ? contractedRate.trim()
                ? parsedRate
                : null
              : undefined,
            adjustMode,
            brokerId: null,
          });
          onClose();
        } catch (err) {
          setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar o ajuste. Tente novamente.');
          setSaving(false);
        }
        return;
      }

      // Fundos e renda fixa: o valor informado é obrigatório; a quantidade é opcional.
      if (!isFinite(parsedAmount) || parsedAmount <= 0) {
        setError('Informe o valor que aparece na corretora.');
        return;
      }
      const adjQuantity = isFund && isFinite(parsedQuantity) && parsedQuantity > 0 ? parsedQuantity : 0;
      setSaving(true);
      try {
        await onSubmit({
          type: 'adjust',
          date: fromIsoDate(date),
          quantity: adjQuantity,
          unitPrice: 0,
          amount: Math.round(parsedAmount * 100) / 100,
          adjustMode,
          brokerId: null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar o ajuste. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (isDerivative) {
      if (!parsedOption) {
        setError('Informe o código da série da opção (ex.: BBASK219 ou PETRJ337W2).');
        return;
      }
      const basePrefix = (asset.ticker || asset.name || '').toUpperCase().slice(0, 4);
      if (basePrefix && parsedOption.underlying !== basePrefix) {
        setError(
          `A série ${parsedOption.code} é de ${parsedOption.underlying}, não deste ativo (${basePrefix}). Lance no card do ativo-base.`
        );
        return;
      }
      if (!isFinite(parsedQuantity) || parsedQuantity <= 0) {
        setError('Informe a quantidade de opções maior que zero.');
        return;
      }
      if (!isFinite(parsedPrice) || parsedPrice <= 0) {
        setError('Informe o prêmio por opção maior que zero.');
        return;
      }
      if (!derivativeExpiry) {
        setError('Não consegui calcular o vencimento dessa série nessa data. Confira o código e a data, ou informe o vencimento.');
        return;
      }
      if (derivativeExpiryInput && !/^\d{4}-\d{2}-\d{2}$/.test(derivativeExpiryInput)) {
        setError('Vencimento da opção inválido. Informe uma data válida ou deixe em branco para calcular.');
        return;
      }
      setSaving(true);
      try {
        await onSubmit({
          type: 'derivative',
          date: fromIsoDate(date),
          quantity: parsedQuantity,
          unitPrice: parsedPrice,
          amount: Math.round(parsedQuantity * parsedPrice * 100) / 100,
          derivativeCode: parsedOption.code,
          derivativeSide,
          optionType: parsedOption.optionType,
          derivativeExpiry,
          derivativeUnderlying: parsedOption.underlying,
          brokerId: brokerId || null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar a opção. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (usesQuotes) {
      const exerciseCodeRaw = derivativeExerciseCode.trim().toUpperCase();
      const parsedExercise = exerciseCodeRaw ? parseOptionCode(exerciseCodeRaw) : null;
      if (exerciseCodeRaw && !parsedExercise) {
        setError('Código da série exercida inválido (ex.: BBASK219). Deixe em branco se não foi exercício.');
        return;
      }
      if (parsedExercise) {
        const basePrefix = (asset.ticker || asset.name || '').toUpperCase().slice(0, 4);
        if (basePrefix && parsedExercise.underlying !== basePrefix) {
          setError(
            `A série exercida ${parsedExercise.code} é de ${parsedExercise.underlying}, não deste ativo (${basePrefix}).`
          );
          return;
        }
      }
      if (!isFinite(parsedQuantity) || parsedQuantity <= 0) {
        setError('Informe uma quantidade maior que zero.');
        return;
      }
      if (!isFinite(parsedPrice) || parsedPrice <= 0) {
        setError('Informe um preço unitário maior que zero.');
        return;
      }
      if (!isBuy && parsedQuantity > basePosition.quantity + 1e-9) {
        setError(
          editing
            ? `Você possui apenas ${formatQuantity(basePosition.quantity)} unidades disponíveis fora este lançamento.`
            : `Você possui apenas ${formatQuantity(basePosition.quantity)} unidades deste ativo.`
        );
        return;
      }
      const roundedAmount = Math.round(parsedQuantity * parsedPrice * 100) / 100;
      setSaving(true);
      try {
        await onSubmit({
          type: opType,
          date: fromIsoDate(date),
          quantity: parsedQuantity,
          unitPrice: parsedPrice,
          amount: roundedAmount,
          derivativeExerciseCode: parsedExercise ? parsedExercise.code : null,
          brokerId: brokerId || null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar a operação. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (isTesouro) {
      if (!isFinite(parsedAmount) || parsedAmount <= 0) {
        setError(`Informe o valor ${isBuy ? 'pago' : 'resgatado'} maior que zero.`);
        return;
      }
      if (isBuy && !isValidContractedRate(parsedRate)) {
        setError(
          'Informe a taxa contratada da compra em % ao ano (ex.: 8,25; no Selic, o ágio/deságio).'
        );
        return;
      }
      // Quantidade opcional: em branco, deriva pelo PU oficial do dia.
      const hasQuantity = quantity.trim().length > 0;
      if (hasQuantity && (!isFinite(parsedQuantity) || parsedQuantity <= 0)) {
        setError('Quantidade de títulos inválida. Deixe em branco para derivar pelo PU do dia.');
        return;
      }
      if (!isBuy && hasQuantity && parsedQuantity > basePosition.quantity + 1e-9) {
        setError(
          editing
            ? `Você possui apenas ${formatQuantity(basePosition.quantity)} títulos fora este lançamento.`
            : `Você possui apenas ${formatQuantity(basePosition.quantity)} títulos deste investimento.`
        );
        return;
      }
      const roundedAmount = Math.round(parsedAmount * 100) / 100;
      const finalQuantity = hasQuantity ? parsedQuantity : 0;
      setSaving(true);
      try {
        await onSubmit({
          type: opType,
          date: fromIsoDate(date),
          quantity: finalQuantity,
          unitPrice:
            finalQuantity > 0 ? Math.round((roundedAmount / finalQuantity) * 1e8) / 1e8 : 0,
          amount: roundedAmount,
          contractedRate: isBuy ? parsedRate : null,
          brokerId: null,
        });
        onClose();
      } catch (err) {
        setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar a operação. Tente novamente.');
        setSaving(false);
      }
      return;
    }

    if (!isFinite(parsedAmount) || parsedAmount <= 0) {
      setError(`Informe um valor de ${isBuy ? 'aporte' : 'resgate'} maior que zero.`);
      return;
    }
    const baseLimit =
      typeof maxRedemption === 'number' && isFinite(maxRedemption)
        ? Math.max(0, maxRedemption)
        : Math.max(0, basePosition.invested);
    const redemptionLimit =
      baseLimit +
      (editing && operation?.type === 'sell' ? Math.max(0, Number(operation.amount) || 0) : 0);
    if (!isBuy && parsedAmount > redemptionLimit + 0.01) {
      setError(
        editing
          ? `O valor do resgate não pode ser maior que o limite disponível (${formatCurrency(redemptionLimit)}).`
          : `O valor do resgate não pode ser maior que o valor atual do investimento (${formatCurrency(redemptionLimit)}).`
      );
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        type: opType,
        date: fromIsoDate(date),
        quantity: 0,
        unitPrice: 0,
        amount: Math.round(parsedAmount * 100) / 100,
        brokerId: null,
      });
      onClose();
    } catch (err) {
      setError((err instanceof Error ? err.message : undefined) || 'Não foi possível salvar a operação. Tente novamente.');
      setSaving(false);
    }
  };

  return (
    <ModalShell onClose={onClose}>
      <form onSubmit={handleSubmit} className="p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
              {editing
                ? 'Editar lançamento'
                : isBuy
                  ? info.buyLabel
                  : isSell
                    ? info.sellLabel
                    : isIncome
                      ? 'Provento'
                      : isDerivative
                        ? 'Opção'
                        : isCorporate
                          ? 'Evento corporativo'
                          : 'Ajustar posição'}{' '}
              · {assetDisplayName(asset).title}
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">{assetDisplayName(asset).subtitle || assetDisplayName(asset).automatic}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            aria-label="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div
          className={cn(
            'grid gap-2 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl',
            usesQuotes ? 'grid-cols-6' : 'grid-cols-5'
          )}
        >
          <button
            type="button"
            onClick={() => setOpType('buy')}
            className={cn(
              'py-2 rounded-lg text-sm font-semibold transition-all',
              isBuy
                ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            )}
          >
            {info.buyLabel}
          </button>
          <button
            type="button"
            onClick={() => setOpType('sell')}
            className={cn(
              'py-2 rounded-lg text-sm font-semibold transition-all',
              isSell
                ? 'bg-white dark:bg-slate-900 text-rose-600 dark:text-rose-400 shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            )}
          >
            {info.sellLabel}
          </button>
          <button
            type="button"
            onClick={() => setOpType('adjust')}
            className={cn(
              'py-2 rounded-lg text-sm font-semibold transition-all',
              isAdjust
                ? 'bg-white dark:bg-slate-900 text-violet-600 dark:text-violet-400 shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            )}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 inline-block mr-1 -mt-0.5" />
            Conferir
          </button>
          <button
            type="button"
            onClick={() => setOpType('income')}
            className={cn(
              'py-2 rounded-lg text-sm font-semibold transition-all',
              isIncome
                ? 'bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            )}
          >
            Provento
          </button>
          {usesQuotes && (
            <button
              type="button"
              onClick={() => setOpType('derivative')}
              className={cn(
                'py-2 rounded-lg text-sm font-semibold transition-all',
                isDerivative
                  ? 'bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              )}
            >
              Opção
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpType('corporate')}
            className={cn(
              'py-2 rounded-lg text-sm font-semibold transition-all',
              isCorporate
                ? 'bg-white dark:bg-slate-900 text-teal-600 dark:text-teal-400 shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            )}
          >
            Evento
          </button>
        </div>

        <div className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700">
          <Info className="w-4 h-4 mt-0.5 shrink-0 text-indigo-500" />
          <span>
            {usesQuotes ? (
              <>
                Posição atual: <strong>{formatQuantity(position.quantity)} un.</strong> · Preço médio:{' '}
                <strong>{formatCurrency(position.averagePrice)}</strong>
              </>
            ) : isTesouro ? (
              <>
                Posição atual: <strong>{formatQuantity(position.quantity)} títulos</strong> · PU
                médio: <strong>{formatCurrency(position.averagePrice)}</strong> · Custo:{' '}
                <strong>{formatCurrency(Math.max(0, position.invested))}</strong>
              </>
            ) : isFund && position.fundQuotaMode ? (
              <>
                Posição atual: <strong>{formatQuantity(position.quantity)} cotas</strong> · Cota média:{' '}
                <strong>{formatCurrency(position.averagePrice)}</strong> · Custo:{' '}
                <strong>{formatCurrency(Math.max(0, position.invested))}</strong>
              </>
            ) : (
              <>
                Total investido: <strong>{formatCurrency(Math.max(0, position.invested))}</strong>
              </>
            )}
          </span>
        </div>

        {isAdjust && (
          <div className="space-y-4 pt-2 pb-2">
            <div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-1">
                <strong>Qual a diferença?</strong> — <strong>Corrigir quantidade</strong> acerta o número de cotas para bater com o extrato, sem mudar seu preço médio. <strong>Redefinir posição</strong> recomeça a posição com quantidade e custo novos.
              </p>
              <label className={labelClass}>Modo de ajuste</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setAdjustMode('reconcile')}
                  className={cn(
                    'p-3 rounded-xl border text-left transition-all',
                    adjustMode === 'reconcile'
                      ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-900/20'
                      : 'border-slate-200 dark:border-slate-700'
                  )}
                >
                  <p className="text-sm font-bold text-indigo-600 dark:text-indigo-300">Corrigir quantidade</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    Ajusta o número de cotas para bater com o extrato do banco/corretora. Seu preço médio não muda.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setAdjustMode('initial')}
                  className={cn(
                    'p-3 rounded-xl border text-left transition-all',
                    adjustMode === 'initial'
                      ? 'border-violet-500 bg-violet-100 dark:bg-violet-900/20'
                      : 'border-slate-200 dark:border-slate-700'
                  )}
                >
                  <p className="text-sm font-bold text-violet-600 dark:text-violet-300">Redefinir posição</p>
                  <p className="text-[10px] text-slate-500 mt-0.5">
                    Você informa quantidade e custo novos. O histórico anterior é ignorado no cálculo.
                  </p>
                </button>
              </div>
            </div>
          </div>
        )}
        {isFund && editingLegacyFundOp && (
          <div className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700">
            <Info className="w-4 h-4 mt-0.5 shrink-0 text-indigo-500" />
            <span>
              Este lançamento está no formato legado (sem cotas). A edição mantém o registro em R$ sem conversão.
            </span>
          </div>
        )}

        <div>
          <label htmlFor="operation-date" className={labelClass}>
            Data da operação
          </label>
          <input
            id="operation-date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className={inputClass}
          />
        </div>

        {isDerivative && (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="operation-derivative-code" className={labelClass}>
                Código da série
              </label>
              <input
                id="operation-derivative-code"
                type="text"
                value={derivativeCode}
                onChange={(e) => setDerivativeCode(e.target.value.toUpperCase())}
                placeholder="Ex.: BBASK219"
                className={inputClass}
                autoFocus
              />
            </div>
            <div>
              <label htmlFor="operation-derivative-side" className={labelClass}>
                Lado
              </label>
              <select
                id="operation-derivative-side"
                value={derivativeSide}
                onChange={(e) => setDerivativeSide(e.target.value as DerivativeSide)}
                className={inputClass}
              >
                <option value="sell">Lançamento (venda)</option>
                <option value="buy">Compra</option>
              </select>
            </div>
            <div className="col-span-2">
              <label htmlFor="operation-derivative-expiry" className={labelClass}>
                Vencimento da série
              </label>
              <input
                id="operation-derivative-expiry"
                type="date"
                value={derivativeExpiryInput}
                onChange={(e) => setDerivativeExpiryInput(e.target.value)}
                className={inputClass}
              />
              <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                {parsedOption
                  ? `${parsedOption.optionType === 'call' ? 'Call' : 'Put'} de ${parsedOption.underlying}` +
                    (parsedOption.weekly ? ` semanal W${parsedOption.weekly}` : ' mensal') +
                    (derivativeExpiry
                      ? ` · vence em ${formatIsoDateBR(derivativeExpiry)}`
                      : ' · vencimento não calculado nessa data')
                  : 'Opção ligada a este ativo, sem mexer na quantidade/preço médio da ação. Futuros não são suportados.'}
                {' '}Em branco, calcula pelo calendário B3; na edição, o vencimento gravado é mantido.
              </p>
            </div>
          </div>
        )}

        {(isBuy || isSell) && usesQuotes && (
          <div>
            <label htmlFor="operation-exercise-code" className={labelClass}>
              Exercício de opção (opcional)
            </label>
            <input
              id="operation-exercise-code"
              type="text"
              value={derivativeExerciseCode}
              onChange={(e) => setDerivativeExerciseCode(e.target.value.toUpperCase())}
              placeholder="Ex.: BBASK219 — deixe em branco se foi negociação comum"
              className={inputClass}
            />
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
              Marque quando esta {isBuy ? 'compra' : 'venda'} da ação é a liquidação do exercício
              da série (inclusive antecipado ou fora da janela): o prêmio ajusta o{' '}
              {isBuy ? 'custo' : 'valor de venda'} e a porção exercida não conta na isenção de
              R$ 20 mil do IR.
            </p>
          </div>
        )}

        {usesQuotes && (isBuy || isSell || isDerivative) && (
          <div>
            <label htmlFor="operation-broker" className={labelClass}>
              Corretora
            </label>
            <select
              id="operation-broker"
              value={brokerId}
              onChange={(e) => setBrokerId(e.target.value)}
              className={inputClass}
            >
              <option value="">Sem corretora (taxa estimada zero no DARF)</option>
              {brokerId && !brokers.some((broker) => broker.id === brokerId) && (
                <option value={brokerId}>{brokerId} (fora da configuração de Ajustes)</option>
              )}
              {brokers.map((broker) => (
                <option key={broker.id} value={broker.id}>
                  {broker.name}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
              {brokersError
                ? brokersError
                : brokers.length === 0
                  ? 'Nenhuma corretora cadastrada: cadastre as taxas em Ajustes → Corretoras e taxas. Sem corretora, o DARF estima taxa zero e avisa.'
                  : !operation && defaultBrokerId && brokerId === defaultBrokerId
                    ? 'Pré-selecionada a última corretora usada. A taxa configurada entra na estimativa do IR/DARF.'
                    : 'A taxa configurada em Ajustes entra na estimativa do IR/DARF.'}
            </p>
          </div>
        )}

        {isCorporate ? (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="operation-corporate-kind" className={labelClass}>
                Tipo de evento
              </label>
              <select
                id="operation-corporate-kind"
                value={corporateKind}
                onChange={(e) => setCorporateKind(e.target.value as CorporateKind)}
                className={inputClass}
              >
                {(Object.keys(CORPORATE_KIND_LABEL) as CorporateKind[]).map((kind) => (
                  <option key={kind} value={kind}>
                    {CORPORATE_KIND_LABEL[kind]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="operation-quantity" className={labelClass}>
                Quantidade do evento
              </label>
              <input
                id="operation-quantity"
                type="text"
                inputMode="decimal"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder="Ex.: 5"
                className={inputClass}
                autoFocus
              />
            </div>
            {corporateKind === 'bonus' && (
              <div className="col-span-2">
                <label htmlFor="operation-price" className={labelClass}>
                  Custo de ata por ação (R$, opcional)
                </label>
                <input
                  id="operation-price"
                  type="text"
                  inputMode="decimal"
                  value={unitPrice}
                  onChange={(e) => setUnitPrice(e.target.value)}
                  placeholder="Ex.: 6,52 — em branco = custo zero"
                  className={inputClass}
                />
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                  Valor atribuído em ata: soma ao custo total/preço médio e ao custo fiscal do DARF, sem virar aporte.
                </p>
              </div>
            )}
            {corporateKind !== 'bonus' && (
              <p className="col-span-2 text-[11px] text-slate-400 dark:text-slate-500">
                Split/grupamento só ajustam a quantidade e preservam o custo total.
              </p>
            )}
          </div>
        ) : isIncome ? (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="operation-income-kind" className={labelClass}>
                Tipo de provento
              </label>
              <select
                id="operation-income-kind"
                value={incomeKind}
                onChange={(e) => setIncomeKind(e.target.value as IncomeKind)}
                className={inputClass}
              >
                {(Object.keys(INCOME_KIND_LABEL) as IncomeKind[]).map((kind) => (
                  <option key={kind} value={kind}>
                    {INCOME_KIND_LABEL[kind]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="operation-amount" className={labelClass}>
                Valor recebido (R$)
              </label>
              <input
                id="operation-amount"
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="Ex.: 123,45"
                className={inputClass}
                autoFocus
              />
            </div>
            <p className="col-span-2 text-[11px] text-slate-400 dark:text-slate-500">
              Provento é retorno: entra na rentabilidade e no recebido do ano, sem virar aporte
              nem mexer na quantidade/preço médio.
            </p>
          </div>
        ) : isTesouro ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="operation-price" className={labelClass}>
                  {isAdjust
                    ? 'Valor total (R$)'
                    : isBuy
                      ? 'Valor pago (R$)'
                      : 'Valor resgatado (R$)'}
                </label>
                <input
                  id="operation-price"
                  type="text"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="Ex.: 5000,00"
                  className={inputClass}
                  autoFocus
                />
              </div>
              {!isSell && (
                <div>
                  <label htmlFor="operation-rate" className={labelClass}>
                    {contractedRateLabel(
                      isValidTesouroBondRef(asset.tesouro) ? asset.tesouro.family : undefined
                    )}
                    {isAdjust ? ' (opcional)' : ''}
                  </label>
                  <input
                    id="operation-rate"
                    type="text"
                    inputMode="decimal"
                    value={contractedRate}
                    onChange={(e) => setContractedRate(e.target.value)}
                    placeholder={
                      isValidTesouroBondRef(asset.tesouro) && asset.tesouro.family === 'selic'
                        ? 'Ex.: 0,06'
                        : 'Ex.: 8,25'
                    }
                    className={inputClass}
                  />
                </div>
              )}
            </div>
            <div>
              <label htmlFor="operation-quantity" className={labelClass}>
                Quantidade de títulos{isAdjust ? '' : ' (opcional)'}
              </label>
              <input
                id="operation-quantity"
                type="text"
                inputMode="decimal"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder={
                  isAdjust ? 'Ex.: 0,35' : 'Em branco = derivar pelo PU oficial do dia'
                }
                className={inputClass}
              />
              {!isAdjust && (
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1.5">
                  Sem quantidade, ela é calculada pelo PU de venda oficial da data da operação
                  (ou do dia útil anterior). Informe a do extrato se quiser o número exato.
                </p>
              )}
            </div>
          </div>
        ) : usesQuotes || (isAdjust && asset.type !== 'fixed_income') ? (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="operation-quantity" className={labelClass}>
                Quantidade
                {isAdjust && asset.type === 'fund' ? ' (opcional)' : ''}
              </label>
              <input
                id="operation-quantity"
                type="text"
                inputMode="decimal"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                placeholder="Ex.: 10"
                className={inputClass}
                autoFocus
              />
            </div>
            <div>
              <label htmlFor="operation-price" className={labelClass}>
                {isAdjust
                  ? 'Valor total (R$)'
                  : isDerivative
                    ? 'Prêmio por opção (R$)'
                    : 'Preço unitário (R$)'}
              </label>
              <input
                id="operation-price"
                type="text"
                inputMode="decimal"
                value={isAdjust ? amount : unitPrice}
                onChange={(e) => (isAdjust ? setAmount(e.target.value) : setUnitPrice(e.target.value))}
                placeholder={isAdjust ? 'Ex.: 1000,00' : 'Ex.: 35,50'}
                className={inputClass}
              />
            </div>
          </div>
        ) : (
          <div>
            <label htmlFor="operation-amount" className={labelClass}>
              {isBuy ? 'Valor do aporte (R$)' : 'Valor do resgate (R$)'}
            </label>
            <input
              id="operation-amount"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Ex.: 1000,00"
              className={inputClass}
              autoFocus
            />
          </div>
        )}

        <div className="bg-slate-50 dark:bg-slate-800/50 rounded-xl p-3 border border-slate-200 dark:border-slate-700 space-y-1.5 text-sm">
          {(isCorporate ? total > 0 : isAdjust || isTesouro || isIncome ? validAmount > 0 : usesQuotes ? total > 0 : validAmount > 0) && (
            <div className="flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400">
                {isAdjust ? 'Valor informado' : 'Total da operação'}
              </span>
              <span className="font-bold text-slate-900 dark:text-slate-100">
                {formatCurrency(isCorporate ? total : isAdjust || isTesouro || isIncome ? validAmount : usesQuotes ? total : validAmount)}
              </span>
            </div>
          )}
          {preview && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-slate-500 dark:text-slate-400">{preview.label}</span>
              <span
                className={cn(
                  'font-bold',
                  preview.tone === 'positive'
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : preview.tone === 'negative'
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-slate-900 dark:text-slate-100'
                )}
              >
                {preview.value}
              </span>
            </div>
          )}
          {fixedIncomeQuotasPreview && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-slate-500 dark:text-slate-400">Cotas calculadas após a operação</span>
              <span className="font-bold text-slate-900 dark:text-slate-100">
                {formatQuantity(fixedIncomeQuotasPreview.quantity)}
              </span>
            </div>
          )}
          {!preview && (isCorporate ? !(parsedQuantity > 0) : usesQuotes && !isTesouro && !isIncome ? total <= 0 : validAmount <= 0) && (
            <p className="text-xs text-slate-400 dark:text-slate-500">
              Preencha os valores para ver o resumo da operação.
            </p>
          )}
        </div>

        {error && (
          <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-xs">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex gap-3 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving}
            className={cn(
              'flex-1 py-2.5 rounded-xl disabled:opacity-50 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2',
              isBuy ? 'bg-indigo-600 hover:bg-indigo-700' : isSell ? 'bg-rose-600 hover:bg-rose-700' : isIncome ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-violet-600 hover:bg-violet-700'
            )}
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {editing ? 'Salvar alterações' : isAdjust ? 'Salvar ajuste' : isIncome ? 'Salvar provento' : isCorporate ? 'Salvar evento' : isBuy ? info.buyLabel : info.sellLabel}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
