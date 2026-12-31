import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Plus,
  RefreshCcw,
  TrendingUp,
  TrendingDown,
  Wallet,
  Layers,
  PieChart as PieChartIcon,
  Trash2,
  Edit,
  X,
  ChevronRight,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  Loader2,
  Calendar,
  Save,
  LayoutGrid,
  Table,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  SlidersHorizontal,
  Search,
} from 'lucide-react';
import {
  collection,
  addDoc,
  doc,
  setDoc,
  updateDoc,
  writeBatch,
  onSnapshot,
  query,
  where,
  orderBy,
  documentId,
  startAfter,
  limit,
  getCountFromServer,
  Timestamp,
  serverTimestamp,
  db,
} from '../firebase';
import { watermarkQueryConstraints } from '../services/watermarkQuery';
import { getDocsFromServer } from 'firebase/firestore';
import { cn } from '../utils/cn';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import {
  CORPORATE_KIND_LABEL,
  INCOME_KIND_LABEL,
  operationSource,
  INVESTMENT_TYPE_INFO,
  INVESTMENT_TYPE_ORDER,
  type Investment,
  type InvestmentOperation,
  type InvestmentOperationType,
  type InvestmentType,
  type AssetMetrics,
  type PortfolioSummary,
  computeAssetMetrics,
  summarizePortfolio,
  isTickerInvestment,
  toDate,
  toIsoDate,
  formatQuantity,
  formatPercent,
  parseDecimalInput,
} from '../services/investments';
import { normalizeTicker, loadCachedQuotes, fetchQuotes, type Quote } from '../services/investmentQuotes';
import { assetDisplayLabel, assetDisplayName } from '../services/assetDisplayName';
import {
  POSITION_FILTER_LABEL,
  POSITION_FILTER_ORDER,
  countPositions,
  filterPositions,
  type PositionFilter,
} from '../services/positionFilter';
import {
  estimateFixedIncome,
  estimateFixedIncomeQuotas,
  fetchIndices,
  fixedIncomeBaseLabel,
  fixedIncomeDescription,
  isValidFixedIncomeConfig,
  loadCachedIndices,
  type FixedIncomeQuotaEstimate,
  type IndicesData,
} from '../services/fixedIncome';
import {
  fetchFundQuoteForDate,
  fetchLatestFundQuotes,
  formatCnpj,
  fundQuoteKey,
  isValidCnpj,
  loadCachedFundQuotes,
  normalizeCnpj,
  type FundQuote,
  type FundQuoteTarget,
} from '../services/investmentFunds';
import {
  deriveTesouroQuantity,
  fetchTesouroPuForDate,
  fetchTesouroQuotes,
  isValidContractedRate,
  isValidTesouroBondRef,
  loadCachedTesouroQuotes,
  tesouroBondKey,
  tesouroContractedRateLabel,
  type TesouroBondQuote,
  type TesouroBondRef,
} from '../services/tesouro';
import { buildOperationDocData, operationSaveErrorMessage } from '../services/operationSave';
import {
  advanceWatermark,
  applyInvestmentDocChanges,
  classifyInvestmentSyncError,
  defaultInvestmentCacheStorage,
  deriveInvestmentIndexNotice,
  initialInvestmentSyncState,
  investmentCacheCorruptionMessage,
  investmentSyncErrorMessage,
  isLegacyEpochCursor,
  LEGACY_EPOCH_CURSOR,
  loadInvestmentCache,
  planInvestmentSync,
  reconcileInvestmentSnapshot,
  resumeInvestmentCachePersist,
  saveInvestmentCacheCollection,
  transitionInvestmentSync,
  watermarksEqual,
  type InvestmentCacheCollection,
  type InvestmentSyncState,
  type InvestmentWatermark,
} from '../services/investmentCache';
import { findExistingAsset } from '../services/assetIdentity';
import { B3ImportModal } from './B3ImportModal';
import {
  b3AssetDocId,
  b3ProposalDocId,
  chunkB3Writes,
  estimateB3ImportQuota,
  b3ProposalAssetKey,
  b3ProposalUnitPrice,
  resolveB3WriteQuantities,
  type B3InitialPosition,
  type B3Proposal,
} from '../services/b3Import';
import { importChunkPauseMs } from '../services/quota';
import {
  assetDeletionBudgetMessage,
  nextAssetDeletionPageSize,
  planAssetDeletion,
} from '../services/assetDeletion';
import IrDarfCard from './IrDarfCard';
import { shouldLoadMarketData, shouldRememberBroker } from '../services/quotaGuards';
import {
  loadUserSettingsFromServer,
  selectBrokerSettings,
  subscribeUserSettings,
  updateUserSettings,
} from '../services/userSettings';
import {
  brokerIdForInstitution,
  lastUsedBrokerId,
  normalizeBrokerFees,
  resolveBrokersForInstitutions,
  type BrokerFeeConfig,
} from '../services/brokerFees';
import PerformanceCard, {
  AssetSparkline,
  periodLabel,
  usePerformanceData,
  type PerformanceViewMode,
} from './PerformanceCard';
import {
  assetPeriodSparkline,
  type PerformanceClassFilter,
  type PerformancePeriod,
} from '../services/performanceData';
import {
  InvestmentAssetModal,
  InvestmentOperationModal,
  type AssetFormPayload,
  type InitialOperationPayload,
  type OperationFormPayload,
  type OperationQuotaPreviewInput,
} from './InvestmentModals';

interface InvestmentsViewProps {
  userId: string;
  formatCurrency: (value: number) => string;
  isPrivateMode?: boolean;
  /**
   * 'investments' (padrão): carteira. 'darf': só a seção IR/DARF,
   * acessada pelo menu Mais — mesma carga/cache de ativos e operações,
   * sem poluir a página de Investimentos.
   */
  section?: 'investments' | 'darf';
}

interface Feedback {
  type: 'success' | 'error';
  message: string;
}

type InvestmentsViewMode = 'cards' | 'table';

type InvestmentSortKey =
  | 'name'
  | 'quantity'
  | 'averagePrice'
  | 'invested'
  | 'currentValue'
  | 'pnl'
  | 'pnlPct';

interface InvestmentSortState {
  key: InvestmentSortKey;
  direction: 'asc' | 'desc';
}

const INVESTMENTS_VIEW_MODE_KEY = 'financas:investments:viewMode';

function readInitialInvestmentsViewMode(): InvestmentsViewMode {
  if (typeof window === 'undefined') return 'cards';
  try {
    return window.localStorage.getItem(INVESTMENTS_VIEW_MODE_KEY) === 'table' ? 'table' : 'cards';
  } catch {
    return 'cards';
  }
}

function formatDateBR(value: unknown): string {
  const d = toDate(value);
  if (!d.getTime()) return '—';
  return d.toLocaleDateString('pt-BR');
}

function formatIsoDateBR(iso?: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function formatQuotaValue(value: number): string {
  if (!isFinite(value)) return '—';
  return value.toLocaleString('pt-BR', { minimumFractionDigits: 6, maximumFractionDigits: 8 });
}

function formatMonthBR(month?: string | null): string {
  if (!month || !/^\d{4}-\d{2}$/.test(month)) return '—';
  const [y, m] = month.split('-');
  return `${m}/${y}`;
}

interface FundConversion {
  quantity: number;
  unitPrice: number;
  quotaDate: string;
  quota: number;
  date: string;
}

/**
 * Converte um valor em R$ para cotas do fundo usando a cota oficial da CVM na
 * data da operação (ou a última cota anterior, em fins de semana/feriados).
 */
async function getFundConversion(
  cnpjRaw: string,
  subclass: string | null,
  date: Date,
  amount: number
): Promise<FundConversion> {
  const cnpj = normalizeCnpj(cnpjRaw);
  if (!isValidCnpj(cnpj)) {
    throw new Error('O fundo não tem um CNPJ de classe válido configurado. Edite o investimento e informe o CNPJ.');
  }
  const dateIso = toIsoDate(date);
  if (!dateIso) throw new Error('Data da operação inválida.');
  let quote: FundQuote | null;
  try {
    quote = await fetchFundQuoteForDate(cnpj, dateIso, subclass);
  } catch (error) {
    console.warn('[investments] falha ao consultar cota da CVM na data:', error);
    throw new Error('Não foi possível consultar a cota do fundo na CVM agora. Tente novamente em instantes.');
  }
  if (!quote || !(quote.quota > 0)) {
    throw new Error(
      `Não encontrei cota na CVM para este fundo em ${formatIsoDateBR(dateIso)} (nem nos dias anteriores). Confira o CNPJ do fundo e a data.`
    );
  }
  if (!subclass && quote.subclasses && quote.subclasses.length > 1) {
    throw new Error(
      'Este fundo tem mais de uma subclasse de cotas. Edite o investimento, selecione a subclasse correta e tente novamente.'
    );
  }
  const quantity = Math.round((amount / quote.quota) * 1e8) / 1e8;
  return {
    quantity,
    unitPrice: quote.quota,
    quotaDate: quote.date,
    quota: quote.quota,
    date: quote.date,
  };
}

interface TesouroConversion {
  quantity: number;
  unitPrice: number;
  quotaDate: string;
  exact: boolean;
}

/**
 * Deriva a quantidade de títulos pelo PU de venda oficial do dia da
 * operação (ou anterior mais próximo). Sem PU até a data, erro pedindo a
 * quantidade manual — nunca inventa quantidade.
 */
async function getTesouroConversion(
  ref: TesouroBondRef,
  date: Date,
  amount: number
): Promise<TesouroConversion> {
  const dateIso = toIsoDate(date);
  if (!dateIso) throw new Error('Data da operação inválida.');
  if (dateIso > toIsoDate(new Date())) {
    throw new Error('Data futura não tem PU para derivar a quantidade; informe a quantidade manualmente.');
  }
  let picked;
  try {
    picked = await fetchTesouroPuForDate(ref, dateIso);
  } catch (error) {
    console.warn('[investments] falha ao consultar PU do Tesouro na data:', error);
    throw new Error('Não foi possível consultar o PU do Tesouro agora. Tente novamente ou informe a quantidade manualmente.');
  }
  const derived = picked
    ? deriveTesouroQuantity(amount, [[picked.puDate, picked.puSell]], dateIso)
    : null;
  if (!derived) {
    throw new Error(
      `Não encontrei PU oficial deste título até ${formatIsoDateBR(dateIso)} para derivar a quantidade. Informe a quantidade de títulos manualmente.`
    );
  }
  return {
    quantity: derived.quantity,
    unitPrice: derived.puSell,
    quotaDate: derived.puDate,
    exact: derived.exact,
  };
}

function isQuotaFundAsset(asset: Investment): boolean {
  return asset.type === 'fund' && Boolean(asset.fundCnpj) && isValidCnpj(asset.fundCnpj);
}

function formatQuoteTime(iso?: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatSignedCurrency(value: number, formatCurrency: (value: number) => string): string {
  if (!isFinite(value) || Math.abs(value) < 0.005) return formatCurrency(0);
  return `${value > 0 ? '+' : '-'}${formatCurrency(Math.abs(value))}`;
}

function pnlToneClass(value: number): string {
  if (value > 0.004) return 'text-emerald-600 dark:text-emerald-400';
  if (value < -0.004) return 'text-rose-600 dark:text-rose-400';
  return 'text-slate-500 dark:text-slate-400';
}

export default function InvestmentsView({ userId, formatCurrency, section = 'investments' }: InvestmentsViewProps) {
  // Seção IR/DARF não usa cotação nem performance: nada de buscar
  // cotações/fundos/Tesouro/índices/histórico ao abrir o DARF.
  const loadMarketData = shouldLoadMarketData(section);
  // Hidratação instantânea do cache local deste usuário: a carteira
  // aparece de imediato (e continua visível se o listener falhar, ex.:
  // cota de leituras estourada) enquanto o Firestore sincroniza por trás.
  const [cacheStorage] = useState(defaultInvestmentCacheStorage);
  const [initialCache] = useState(() => loadInvestmentCache(cacheStorage, userId));
  const [assets, setAssets] = useState<Investment[]>(initialCache.assets);
  const [operations, setOperations] = useState<InvestmentOperation[]>(initialCache.operations);
  const [loadingAssets, setLoadingAssets] = useState(initialCache.assetsSavedAt === null);
  const [loadingOperations, setLoadingOperations] = useState(
    initialCache.operationsSavedAt === null
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  // Cache local corrompido nasce com aviso e estado de recuperação; a
  // reconciliação completa confirmada pelo servidor limpa os dois.
  const [cacheNotice, setCacheNotice] = useState<string | null>(() => {
    const messages = [
      initialCache.assetsMeta.corruption,
      initialCache.operationsMeta.corruption,
    ]
      .filter((corruption): corruption is NonNullable<typeof corruption> => corruption !== null)
      .map(investmentCacheCorruptionMessage);
    return messages.length ? Array.from(new Set(messages)).join(' ') : null;
  });
  const [syncStates, setSyncStates] = useState<Record<InvestmentCacheCollection, InvestmentSyncState>>(
    () => ({
      assets: initialInvestmentSyncState(
        planInvestmentSync(initialCache.assetsMeta).mode,
        initialCache.assetsSavedAt,
        initialCache.assetsMeta.corruption
      ),
      operations: initialInvestmentSyncState(
        planInvestmentSync(initialCache.operationsMeta).mode,
        initialCache.operationsSavedAt,
        initialCache.operationsMeta.corruption
      ),
    })
  );
  const [forceFullNonce, setForceFullNonce] = useState(0);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // "Sincronizado" expira ao desconectar: sem rede, o listener pode
  // ficar mudo sem disparar erro e o selo verde viraria mentira (a
  // tela está no cache local). online/offline derruba o estado na
  // hora; ao voltar, só o snapshot do servidor confirma de novo.
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === 'undefined' || navigator.onLine
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const [quotesLoading, setQuotesLoading] = useState(false);
  const [quotesError, setQuotesError] = useState<string | null>(null);
  const [quotesUpdatedAt, setQuotesUpdatedAt] = useState<Date | null>(null);

  const [fundQuotes, setFundQuotes] = useState<Record<string, FundQuote>>({});
  const [fundsLoading, setFundsLoading] = useState(false);
  const [fundsError, setFundsError] = useState<string | null>(null);

  const [tesouroQuotes, setTesouroQuotes] = useState<Record<string, TesouroBondQuote>>({});
  const [tesouroLoading, setTesouroLoading] = useState(false);
  const [tesouroError, setTesouroError] = useState<string | null>(null);

  const [indices, setIndices] = useState<IndicesData | null>(null);
  const [indicesLoading, setIndicesLoading] = useState(false);
  const [indicesError, setIndicesError] = useState<string | null>(null);

  const [showAssetModal, setShowAssetModal] = useState(false);
  const [showB3Import, setShowB3Import] = useState(false);
  // Corretoras/taxas (Ajustes) + última usada, de userSettings.
  const [brokers, setBrokers] = useState<BrokerFeeConfig[]>([]);
  const [storedLastBrokerId, setStoredLastBrokerId] = useState<string | null>(null);
  const storedLastBrokerIdRef = useRef<string | null>(null);
  // Falha ao carregar corretoras: aviso próprio (≠ nenhuma cadastrada).
  const [brokersLoadError, setBrokersLoadError] = useState<string | null>(null);
  // Corretoras só do cache local: lista pode estar vazia/velha e o
  // DARF calcularia taxa zero como se fosse verdade — avisa stale.
  const [brokersStale, setBrokersStale] = useState(false);
  useEffect(() => {
    // Store singleton de userSettings: mesmo listener do App/Ajustes,
    // seletor só acorda quando corretoras/última usada mudam.
    return subscribeUserSettings(userId, selectBrokerSettings, (selected) => {
      if (selected.error) {
        // Mantém a última lista conhecida (se houver) e avisa: lista
        // vazia aqui NÃO significa "nenhuma corretora cadastrada".
        setBrokersLoadError(
          'Não consegui carregar as corretoras de Ajustes — a lista pode estar vazia ou desatualizada e a taxa estimada do DARF pode ficar zero. Confira a conexão e recarregue a tela.'
        );
        return;
      }
      if (!selected.loaded) return;
      setBrokers(normalizeBrokerFees(selected.brokerFees));
      setBrokersStale(selected.fromCache);
      storedLastBrokerIdRef.current = selected.lastBrokerId;
      setStoredLastBrokerId(storedLastBrokerIdRef.current);
      setBrokersLoadError(null);
    });
  }, [userId]);
  const defaultBrokerId =
    storedLastBrokerId && brokers.some((broker) => broker.id === storedLastBrokerId)
      ? storedLastBrokerId
      : lastUsedBrokerId(operations, brokers);
  const rememberBroker = async (brokerId: string | null | undefined) => {
    // Guarda no-op: última corretora já é essa, não regrava.
    if (!shouldRememberBroker(storedLastBrokerIdRef.current, brokerId)) return;
    storedLastBrokerIdRef.current = brokerId!;
    setStoredLastBrokerId(brokerId!);
    try {
      await updateUserSettings(userId, { lastBrokerId: brokerId });
    } catch {
      // Última corretora é conveniência: falhar aqui não desfaz a operação.
    }
  };
  const [editingAsset, setEditingAsset] = useState<Investment | null>(null);
  const [detailAssetId, setDetailAssetId] = useState<string | null>(null);
  const [operationModal, setOperationModal] = useState<{
    asset: Investment;
    type: InvestmentOperationType;
    operation?: InvestmentOperation;
  } | null>(null);

  const [perfViewMode, setPerfViewMode] = useState<PerformanceViewMode>('return');
  const [perfPeriod, setPerfPeriod] = useState<PerformancePeriod>('6M');
  const [perfClassFilter, setPerfClassFilter] = useState<PerformanceClassFilter>('all');

  const [viewMode, setViewMode] = useState<InvestmentsViewMode>(readInitialInvestmentsViewMode);
  // Filtro de posições: padrão Ativas, encerradas só quando pedidas
  const [positionFilter, setPositionFilter] = useState<PositionFilter>('active');
  const [assetSearch, setAssetSearch] = useState('');
  const [tableSort, setTableSort] = useState<InvestmentSortState>({ key: 'name', direction: 'asc' });

  useEffect(() => {
    try {
      window.localStorage.setItem(INVESTMENTS_VIEW_MODE_KEY, viewMode);
    } catch {
      // Armazenamento indisponível/cheio: mantém apenas em memória
    }
  }, [viewMode]);

  // Carrega investimentos e operações do usuário com leitura
  // incremental real (ver src/services/investmentCache.ts):
  //
  // - Com cursor salvo e reconciliação em dia, o listener ouve só o
  //   que está depois do par composto (`updatedAt`, docId) do cursor,
  //   sem folga/overlap (índice composto userId+updatedAt): reabrir
  //   cobra os documentos alterados, mesmo com a desconexão >30 min
  //   que faria a query inteira ser cobrada de novo.
  // - Sem cache/cursor (primeira vez ou legado), reconciliação vencida
  //   (7 dias) ou "Sincronizar tudo": listener completo reconcilia o
  //   conjunto autoritativo e, confirmado pelo servidor, troca para o
  //   listener de watermark na mesma sessão. Coleção reconciliada sem
  //   nenhum updatedAt (só legados) ouve watermark desde o epoch nas
  //   aberturas seguintes, sem repetir a completa por legado cacheado.
  // - Deleções são tombstone (deletedAt + updatedAt), então entram pelo
  //   watermark; a reconciliação completa cobre cliente antigo que
  //   apaga de verdade ou grava sem updatedAt.
  // - includeMetadataChanges: a virada fromCache->servidor e a
  //   confirmação de escrita pendente chegam como snapshot
  //   metadata-only; ela confirma a sincronização (savedAt avança),
  //   mas só persiste se itens/cursor/reconciliação mudaram de fato.
  // - savedAt por coleção só avança com snapshot do servidor sem
  //   escrita pendente; snapshot de cache nunca avança nem persiste.
  // - Se o listener falhar (ex.: cota estourada), os dados em cache
  //   continuam na tela com aviso, em vez de a carteira esvaziar.
  const assetsRef = useRef<Investment[]>(initialCache.assets);
  const operationsRef = useRef<InvestmentOperation[]>(initialCache.operations);
  const loadedUserRef = useRef<string>(userId);
  const persistTimersRef = useRef<
    Partial<Record<InvestmentCacheCollection, ReturnType<typeof setTimeout>>>
  >({});
  const pendingPersistRef = useRef<
    Partial<
      Record<
        InvestmentCacheCollection,
        {
          items: (Investment | InvestmentOperation)[];
          cursor: InvestmentWatermark | null;
          lastFullSyncAt: number | null;
          cursorlessReconciled: boolean;
          savedAt: number;
        }
      >
    >
  >({});

  useEffect(() => {
    // Montada já logada: desfaz a flag de limpeza do logout anterior.
    resumeInvestmentCachePersist(cacheStorage, userId);
    const forceFull = forceFullNonce > 0;
    let metas = {
      assets: initialCache.assetsMeta,
      operations: initialCache.operationsMeta,
    };
    if (loadedUserRef.current !== userId) {
      // Troca de usuário sem remontar (a key={user.uid} no App já
      // remonta; isto é cinto e suspensório): hidrata do novo dono.
      loadedUserRef.current = userId;
      const cached = loadInvestmentCache(cacheStorage, userId);
      metas = { assets: cached.assetsMeta, operations: cached.operationsMeta };
      assetsRef.current = cached.assets;
      operationsRef.current = cached.operations;
      setAssets(cached.assets);
      setOperations(cached.operations);
    }
    setLoadingAssets(!metas.assets.hasCache && assetsRef.current.length === 0);
    setLoadingOperations(!metas.operations.hasCache && operationsRef.current.length === 0);
    setLoadError(null);
    // Corrupção detectada na leitura do cache: avisa e fica em estado
    // de recuperação até a reconciliação completa confirmar (o
    // publishSync limpa o aviso quando as duas coleções sincronizam).
    // No "Sincronizar tudo" manual o meta em memória é o da montagem,
    // já recuperado/persistido — não reexibe o aviso.
    const corruptionMessages = forceFull
      ? []
      : [metas.assets.corruption, metas.operations.corruption]
          .filter(
            (corruption): corruption is NonNullable<typeof corruption> => corruption !== null
          )
          .map(investmentCacheCorruptionMessage);
    setCacheNotice(
      corruptionMessages.length ? Array.from(new Set(corruptionMessages)).join(' ') : null
    );
    const assetsPlan = planInvestmentSync(metas.assets, { forceFull });
    const operationsPlan = planInvestmentSync(metas.operations, { forceFull });

    interface CollectionRuntime {
      mode: 'full' | 'watermark';
      cursor: InvestmentWatermark | null;
      lastFullSyncAt: number | null;
      cursorlessReconciled: boolean;
      hasCache: boolean;
      indexFallback: boolean;
      fullReconciled: boolean;
      fullSyncRecorded: boolean;
      generation: number;
      unsubscribe: (() => void) | null;
      sync: InvestmentSyncState;
    }
    const runtimes: Record<InvestmentCacheCollection, CollectionRuntime> = {
      assets: {
        mode: assetsPlan.mode,
        // Cursor do plano, não o cru do meta: cursor corrompido/futuro
        // o plano descarta (null) e a sync completa o reconstrói.
        cursor: assetsPlan.cursor,
        lastFullSyncAt: metas.assets.lastFullSyncAt,
        cursorlessReconciled: metas.assets.cursorlessReconciled,
        hasCache: metas.assets.hasCache,
        indexFallback: false,
        fullReconciled: false,
        fullSyncRecorded: false,
        generation: 0,
        unsubscribe: null,
        sync: initialInvestmentSyncState(
          assetsPlan.mode,
          metas.assets.savedAt,
          forceFull ? null : metas.assets.corruption
        ),
      },
      operations: {
        mode: operationsPlan.mode,
        cursor: operationsPlan.cursor,
        lastFullSyncAt: metas.operations.lastFullSyncAt,
        cursorlessReconciled: metas.operations.cursorlessReconciled,
        hasCache: metas.operations.hasCache,
        indexFallback: false,
        fullReconciled: false,
        fullSyncRecorded: false,
        generation: 0,
        unsubscribe: null,
        sync: initialInvestmentSyncState(
          operationsPlan.mode,
          metas.operations.savedAt,
          forceFull ? null : metas.operations.corruption
        ),
      },
    };
    const publishSync = () => {
      setSyncStates({ assets: runtimes.assets.sync, operations: runtimes.operations.sync });
      if (
        runtimes.assets.sync.status === 'synced' &&
        runtimes.operations.sync.status === 'synced'
      ) {
        setLoadError(null);
        setCacheNotice(null);
      }
    };
    publishSync();

    const flushPersist = (collectionName: InvestmentCacheCollection) => {
      const timer = persistTimersRef.current[collectionName];
      if (timer) clearTimeout(timer);
      delete persistTimersRef.current[collectionName];
      const pending = pendingPersistRef.current[collectionName];
      delete pendingPersistRef.current[collectionName];
      if (!pending) return;
      // A flag de logout dentro de saveInvestmentCacheCollection vence
      // este flush na desmontagem (inclusive de outra aba).
      saveInvestmentCacheCollection(
        cacheStorage,
        userId,
        collectionName,
        pending.items,
        {
          cursor: pending.cursor,
          lastFullSyncAt: pending.lastFullSyncAt,
          cursorlessReconciled: pending.cursorlessReconciled,
        },
        pending.savedAt
      );
    };
    const flushAllPersist = () => {
      flushPersist('assets');
      flushPersist('operations');
    };
    // Fechar/esconder a aba não pode perder o debounce de 400 ms.
    const onPageHide = () => flushAllPersist();
    window.addEventListener('pagehide', onPageHide);

    const schedulePersist = (
      collectionName: InvestmentCacheCollection,
      items: (Investment | InvestmentOperation)[],
      savedAt: number
    ) => {
      const runtime = runtimes[collectionName];
      pendingPersistRef.current[collectionName] = {
        items,
        cursor: runtime.cursor,
        lastFullSyncAt: runtime.lastFullSyncAt,
        cursorlessReconciled: runtime.cursorlessReconciled,
        savedAt,
      };
      const timer = persistTimersRef.current[collectionName];
      if (timer) clearTimeout(timer);
      // Debounce: importação B3 gera rajada de snapshots; gravar o JSON
      // inteiro a cada um travaria a tela sem benefício.
      persistTimersRef.current[collectionName] = setTimeout(
        () => flushPersist(collectionName),
        400
      );
    };

    type SnapshotLike = {
      metadata: { fromCache: boolean; hasPendingWrites: boolean };
      docs: {
        id: string;
        metadata: { hasPendingWrites: boolean };
        data: (options?: { serverTimestamps?: 'estimate' }) => Record<string, unknown>;
      }[];
      docChanges: () => {
        type: 'added' | 'modified' | 'removed';
        doc: {
          id: string;
          data: (options?: { serverTimestamps?: 'estimate' }) => Record<string, unknown>;
        };
      }[];
    };

    const startListener = (
      collectionName: InvestmentCacheCollection,
      firestoreCollection: string,
      mode: 'full' | 'watermark',
      getCurrent: () => (Investment | InvestmentOperation)[],
      apply: (next: never[]) => void,
      setLoading: (value: boolean) => void
    ) => {
      const runtime = runtimes[collectionName];
      runtime.mode = mode;
      runtime.fullReconciled = false;
      runtime.fullSyncRecorded = false;
      const generation = ++runtime.generation;
      const baseQuery =
        mode === 'watermark' && runtime.cursor
          ? query(
              collection(db, firestoreCollection),
              where('userId', '==', userId),
              ...watermarkQueryConstraints(runtime.cursor)
            )
          : query(collection(db, firestoreCollection), where('userId', '==', userId));

      const handleSnapshot = (snapshot: SnapshotLike) => {
        if (generation !== runtime.generation) return;
        const current = getCurrent();
        const fromServer = !snapshot.metadata.fromCache;
        const hasPendingWrites = snapshot.metadata.hasPendingWrites;
        // docChanges() sem includeMetadataChanges: snapshot
        // metadata-only vem com zero mudanças.
        const changes = snapshot.docChanges().map((change) => ({
          type: change.type,
          id: change.doc.id,
          data:
            change.type === 'removed'
              ? undefined
              : change.doc.data({ serverTimestamps: 'estimate' }),
        }));
        let next: (Investment | InvestmentOperation)[];
        let docsData: { id: string; data: Record<string, unknown>; pending: boolean }[] | null =
          null;
        if (runtime.mode === 'full' && fromServer && !runtime.fullReconciled) {
          // Conjunto autoritativo: remove apagado de verdade/tombstone
          // que o docChanges() inicial (só 'added') não mostraria.
          docsData = snapshot.docs.map((docSnap) => ({
            id: docSnap.id,
            data: docSnap.data({ serverTimestamps: 'estimate' }),
            pending: docSnap.metadata.hasPendingWrites,
          }));
          next = reconcileInvestmentSnapshot(current, docsData);
          runtime.fullReconciled = true;
        } else {
          next = applyInvestmentDocChanges(current, changes);
        }
        if (next !== current) apply(next as never[]);
        setLoading(false);

        if (!fromServer) {
          // Snapshot só do IndexedDB: mostra, mas não confirma nada —
          // savedAt/cursor não avançam e nada é persistido.
          runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'cache-snapshot' });
          publishSync();
          return;
        }

        const confirmedAt = Date.now();
        // Cursor avança só de documentos confirmados pelo servidor
        // (pendente local tem updatedAt estimado, não conta).
        if (!docsData) {
          docsData = snapshot.docs.map((docSnap) => ({
            id: docSnap.id,
            data: docSnap.data({ serverTimestamps: 'estimate' }),
            pending: docSnap.metadata.hasPendingWrites,
          }));
        }
        // Reconciliação completa ainda não registrada: o conjunto é
        // autoritativo, então o cursor nasce dele sem piso do anterior
        // (reset) — cura cursor envenenado/alto demais e coleção que
        // esvaziou (cursor volta a null). No watermark, só avança.
        const nextCursor = advanceWatermark(
          runtime.cursor,
          docsData
            .filter((doc) => !doc.pending)
            .map((doc) => ({ id: doc.id, updatedAt: doc.data.updatedAt })),
          {
            reset:
              runtime.mode === 'full' && runtime.fullReconciled && !runtime.fullSyncRecorded,
          }
        );
        const cursorChanged = !watermarksEqual(nextCursor, runtime.cursor);
        runtime.cursor = nextCursor;
        // Cursor real nasceu/avançou: a marca de legado sem updatedAt
        // não descreve mais a coleção.
        if (nextCursor && !isLegacyEpochCursor(nextCursor)) {
          runtime.cursorlessReconciled = false;
        }
        let fullSyncChanged = false;
        if (
          runtime.mode === 'full' &&
          runtime.fullReconciled &&
          !runtime.fullSyncRecorded &&
          !hasPendingWrites
        ) {
          // Primeira confirmação da reconciliação completa neste
          // listener: registra quando foi (mesmo se nada mudou, é o
          // que evita repetir a sync completa na próxima abertura).
          // Sem nenhum updatedAt são o cursor fica null: marca
          // cursorlessReconciled para a próxima abertura ir de
          // watermark-epoch, não de sync completa de novo (loop do
          // legado já cacheado).
          runtime.fullSyncRecorded = true;
          runtime.lastFullSyncAt = confirmedAt;
          runtime.cursorlessReconciled = nextCursor === null;
          fullSyncChanged = true;
        }

        if (hasPendingWrites) {
          // Escrita local ainda não confirmada: segue "sincronizando"
          // e não persiste estado com timestamp estimado. A confirmação
          // chega via includeMetadataChanges.
          if (runtime.sync.status === 'synced') {
            runtime.sync = transitionInvestmentSync(runtime.sync, {
              type: 'start',
              mode: runtime.mode,
            });
            publishSync();
          }
          return;
        }

        runtime.sync = transitionInvestmentSync(runtime.sync, {
          type: 'server-confirmed',
          savedAt: confirmedAt,
        });
        runtime.hasCache = true;
        publishSync();

        // Persiste só com mudança real (itens, cursor ou
        // reconciliação). Snapshot metadata-only/sem mudança não grava
        // — savedAt em memória avançou, o do disco fica conservador.
        if (next !== current || cursorChanged || fullSyncChanged) {
          schedulePersist(collectionName, next, confirmedAt);
        }

        // Sync completa confirmada: troca para o listener de watermark
        // na mesma sessão. Sem cursor real mas reconciliada sem
        // updatedAt (só legados/vazia), o watermark parte do epoch —
        // ficar no completo releria a coleção a cada reconexão longa.
        // Sem índice (fallback), fica no completo.
        if (
          runtime.mode === 'full' &&
          (runtime.cursor || runtime.cursorlessReconciled) &&
          !runtime.indexFallback
        ) {
          if (!runtime.cursor) runtime.cursor = LEGACY_EPOCH_CURSOR;
          runtime.sync = { ...runtime.sync, mode: 'watermark' };
          const oldUnsubscribe = runtime.unsubscribe;
          startListener(collectionName, firestoreCollection, 'watermark', getCurrent, apply, setLoading);
          oldUnsubscribe?.();
        }
      };

      const handleError = (error: unknown) => {
        if (generation !== runtime.generation) return;
        console.error('[investments] erro ao sincronizar investimentos:', error);
        if (
          runtime.mode === 'watermark' &&
          !runtime.indexFallback &&
          classifyInvestmentSyncError(error) === 'index'
        ) {
          // Índice composto ainda não publicado: cai para a sync
          // completa nesta sessão em vez de quebrar a tela. Publicar
          // firestore.indexes.json resolve (ver docs/firestore-cache.md).
          runtime.indexFallback = true;
          // O banner deriva do estado (deriveInvestmentIndexNotice):
          // o erro de índice arma indexFallback e o start da completa
          // o mantém; só watermark confirmado pelo servidor limpa.
          runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'error', error });
          runtime.sync = transitionInvestmentSync(runtime.sync, {
            type: 'start',
            mode: 'full',
          });
          publishSync();
          const oldUnsubscribe = runtime.unsubscribe;
          startListener(collectionName, firestoreCollection, 'full', getCurrent, apply, setLoading);
          oldUnsubscribe?.();
          return;
        }
        runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'error', error });
        publishSync();
        setLoading(false);
        const hasCachedData =
          runtimes.assets.hasCache ||
          runtimes.operations.hasCache ||
          assetsRef.current.length > 0 ||
          operationsRef.current.length > 0;
        const savedAts = [runtimes.assets.sync.savedAt, runtimes.operations.sync.savedAt].filter(
          (value): value is number => value !== null
        );
        const message = investmentSyncErrorMessage(error, {
          hasCachedData,
          cachedAt: savedAts.length ? Math.min(...savedAts) : null,
        });
        // Com cache, a carteira segue na tela: aviso, não erro bloqueante.
        if (hasCachedData) setCacheNotice(message);
        else setLoadError(message);
      };

      runtime.unsubscribe = onSnapshot(
        baseQuery,
        { includeMetadataChanges: true },
        (snapshot) => handleSnapshot(snapshot as unknown as SnapshotLike),
        handleError
      );
    };

    runtimes.assets.sync = transitionInvestmentSync(runtimes.assets.sync, {
      type: 'start',
      mode: assetsPlan.mode,
    });
    runtimes.operations.sync = transitionInvestmentSync(runtimes.operations.sync, {
      type: 'start',
      mode: operationsPlan.mode,
    });
    // O start limpa o erro; cache corrompido continua em recuperação
    // até o servidor confirmar a reconciliação completa.
    if (!forceFull && metas.assets.corruption) {
      runtimes.assets.sync = transitionInvestmentSync(runtimes.assets.sync, {
        type: 'corrupt-cache',
      });
    }
    if (!forceFull && metas.operations.corruption) {
      runtimes.operations.sync = transitionInvestmentSync(runtimes.operations.sync, {
        type: 'corrupt-cache',
      });
    }
    publishSync();

    startListener(
      'assets',
      'investments',
      assetsPlan.mode,
      () => assetsRef.current,
      (next: Investment[]) => {
        assetsRef.current = next;
        setAssets(next);
      },
      setLoadingAssets
    );
    startListener(
      'operations',
      'investmentOperations',
      operationsPlan.mode,
      () => operationsRef.current,
      (next: InvestmentOperation[]) => {
        operationsRef.current = next;
        setOperations(next);
      },
      setLoadingOperations
    );

    return () => {
      window.removeEventListener('pagehide', onPageHide);
      runtimes.assets.generation++;
      runtimes.operations.generation++;
      runtimes.assets.unsubscribe?.();
      runtimes.operations.unsubscribe?.();
      flushAllPersist();
    };
    // initialCache só vale na montagem (key={user.uid} remonta por usuário)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, cacheStorage, forceFullNonce]);

  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 5000);
    return () => clearTimeout(timer);
  }, [feedback]);

  const operationsByAsset = useMemo(() => {
    const map = new Map<string, InvestmentOperation[]>();
    for (const operation of operations) {
      const list = map.get(operation.investmentId) || [];
      list.push(operation);
      map.set(operation.investmentId, list);
    }
    return map;
  }, [operations]);

  const tickersKey = useMemo(() => {
    if (!loadMarketData) return '';
    return Array.from(
      new Set(
        assets
          .filter((asset) => isTickerInvestment(asset.type))
          .map((asset) => normalizeTicker(asset.ticker || ''))
          .filter(Boolean)
      )
    )
      .sort()
      .join(',');
  }, [assets, loadMarketData]);

  const refreshQuotes = async (force = false) => {
    const tickers = tickersKey ? tickersKey.split(',') : [];
    if (tickers.length === 0) return;
    setQuotesLoading(true);
    setQuotesError(null);
    try {
      const fresh = await fetchQuotes(tickers, { force });
      if (Object.keys(fresh).length > 0) {
        setQuotes((prev) => ({ ...prev, ...fresh }));
      }
      setQuotesUpdatedAt(new Date());
    } catch (error) {
      console.warn('[investments] falha ao atualizar cotações:', error);
      setQuotesError('Não foi possível atualizar as cotações agora. Exibindo a última cotação salva.');
    } finally {
      setQuotesLoading(false);
    }
  };

  useEffect(() => {
    if (!tickersKey) return;
    const tickers = tickersKey.split(',');
    setQuotes((prev) => ({ ...prev, ...loadCachedQuotes(tickers) }));
    void refreshQuotes(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickersKey]);

  const getAssetQuote = (asset: Investment): Quote | undefined => {
    if (!isTickerInvestment(asset.type)) return undefined;
    const ticker = normalizeTicker(asset.ticker || '');
    return ticker ? quotes[ticker] : undefined;
  };

  // Fundos com CNPJ válido: cotas oficiais da CVM
  const fundTargets = useMemo<FundQuoteTarget[]>(() => {
    if (!loadMarketData) return [];
    const map = new Map<string, FundQuoteTarget>();
    for (const asset of assets) {
      if (!isQuotaFundAsset(asset)) continue;
      const cnpj = normalizeCnpj(asset.fundCnpj);
      const subclass = (asset.fundSubclass || '').trim() || null;
      map.set(fundQuoteKey(cnpj, subclass), { cnpj, subclass });
    }
    return Array.from(map.values());
  }, [assets, loadMarketData]);

  const fundTargetsKey = useMemo(
    () => fundTargets.map((item) => fundQuoteKey(item.cnpj, item.subclass)).sort().join(','),
    [fundTargets]
  );

  const refreshFundQuotes = async (force = false) => {
    if (fundTargets.length === 0) return;
    setFundsLoading(true);
    setFundsError(null);
    try {
      const fresh = await fetchLatestFundQuotes(fundTargets, { force });
      if (Object.keys(fresh).length > 0) {
        setFundQuotes((prev) => ({ ...prev, ...fresh }));
      }
      setQuotesUpdatedAt(new Date());
    } catch (error) {
      console.warn('[investments] falha ao atualizar cotas de fundos:', error);
      setFundsError('Não foi possível atualizar as cotas dos fundos agora. Exibindo a última cota salva.');
    } finally {
      setFundsLoading(false);
    }
  };

  useEffect(() => {
    if (!fundTargetsKey) return;
    setFundQuotes((prev) => ({ ...prev, ...loadCachedFundQuotes(fundTargets) }));
    void refreshFundQuotes(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fundTargetsKey]);

  // Renda fixa: data mais antiga entre as movimentações dos ativos configurados
  const fixedIncomeAssets = useMemo(
    () =>
      assets.filter(
        (asset) =>
          asset.type === 'fixed_income' &&
          !isValidTesouroBondRef(asset.tesouro) &&
          isValidFixedIncomeConfig(asset.fixedIncome)
      ),
    [assets]
  );

  // Tesouro Direto: PU oficial dos títulos em carteira
  const tesouroRefs = useMemo<TesouroBondRef[]>(() => {
    if (!loadMarketData) return [];
    const map = new Map<string, TesouroBondRef>();
    for (const asset of assets) {
      if (asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro)) {
        map.set(tesouroBondKey(asset.tesouro), asset.tesouro);
      }
    }
    return Array.from(map.values());
  }, [assets, loadMarketData]);

  const tesouroKey = useMemo(
    () => tesouroRefs.map(tesouroBondKey).sort().join(','),
    [tesouroRefs]
  );

  const refreshTesouroQuotes = async (force = false) => {
    if (tesouroRefs.length === 0) return;
    setTesouroLoading(true);
    setTesouroError(null);
    try {
      const fresh = await fetchTesouroQuotes(tesouroRefs, { force });
      if (Object.keys(fresh).length > 0) {
        setTesouroQuotes((prev) => ({ ...prev, ...fresh }));
      }
      setQuotesUpdatedAt(new Date());
    } catch (error) {
      console.warn('[investments] falha ao atualizar PU do Tesouro:', error);
      setTesouroQuotes((prev) => ({
        ...loadCachedTesouroQuotes(tesouroRefs, { allowStale: true }),
        ...prev,
      }));
      setTesouroError(
        'Não foi possível atualizar o PU do Tesouro Direto agora. Exibindo o último PU salvo ou o valor investido.'
      );
    } finally {
      setTesouroLoading(false);
    }
  };

  useEffect(() => {
    if (!tesouroKey) return;
    setTesouroQuotes((prev) => ({
      ...loadCachedTesouroQuotes(tesouroRefs, { allowStale: true }),
      ...prev,
    }));
    void refreshTesouroQuotes(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tesouroKey]);

  const indicesFrom = useMemo(() => {
    if (!loadMarketData) return '';
    let earliest = '';
    // Curva do Tesouro IPCA+/Selic também usa as séries do BCB desde a compra
    const curveAssets = assets.filter(
      (asset) =>
        asset.type === 'fixed_income' &&
        isValidTesouroBondRef(asset.tesouro) &&
        asset.tesouro.family !== 'prefixado' &&
        (operationsByAsset.get(asset.id) || []).some((op) =>
          isValidContractedRate(op.contractedRate)
        )
    );
    for (const asset of [...fixedIncomeAssets, ...curveAssets]) {
      for (const op of operationsByAsset.get(asset.id) || []) {
        const iso = toIsoDate(op.date);
        if (!iso) continue;
        if (!earliest || iso < earliest) earliest = iso;
      }
    }
    return earliest;
  }, [assets, fixedIncomeAssets, operationsByAsset, loadMarketData]);

  const refreshIndices = async (force = false) => {
    if (!indicesFrom) return;
    setIndicesLoading(true);
    setIndicesError(null);
    try {
      const data = await fetchIndices(indicesFrom, { force });
      setIndices(data);
      setQuotesUpdatedAt(new Date());
    } catch (error) {
      console.warn('[investments] falha ao atualizar índices do BCB:', error);
      setIndices((prev) => prev || loadCachedIndices(indicesFrom, { allowStale: true }));
      setIndicesError('Não foi possível atualizar os índices do Banco Central agora. Exibindo a última estimativa disponível.');
    } finally {
      setIndicesLoading(false);
    }
  };

  useEffect(() => {
    if (!indicesFrom) return;
    const cached = loadCachedIndices(indicesFrom, { allowStale: true });
    if (cached) setIndices(cached);
    void refreshIndices(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indicesFrom]);

  const isRefreshingAll = quotesLoading || fundsLoading || indicesLoading || tesouroLoading;
  const hasAutoUpdates = Boolean(tickersKey || fundTargetsKey || indicesFrom || tesouroKey);

  const refreshAll = async (force = false) => {
    const tasks: Array<Promise<void>> = [];
    if (tickersKey) tasks.push(refreshQuotes(force));
    if (fundTargetsKey) tasks.push(refreshFundQuotes(force));
    if (indicesFrom) tasks.push(refreshIndices(force));
    if (tesouroKey) tasks.push(refreshTesouroQuotes(force));
    await Promise.all(tasks);
  };

  const getAssetFundQuote = (asset: Investment): FundQuote | undefined => {
    if (asset.type !== 'fund' || !asset.fundCnpj) return undefined;
    return fundQuotes[fundQuoteKey(asset.fundCnpj, asset.fundSubclass || null)];
  };

  const metricsByAsset = useMemo(() => {
    const map = new Map<string, AssetMetrics>();
    const todayIso = toIsoDate(new Date());
    for (const asset of assets) {
      const ops = operationsByAsset.get(asset.id) || [];
      const quote = getAssetQuote(asset);
      let fundQuota: { quota: number; date?: string | null } | null = null;
      let fixedIncomeEstimate: number | null = null;
      let fixedIncomeQuotas: FixedIncomeQuotaEstimate | null = null;
      let tesouroQuote: { puSell: number; date?: string | null; rateBuy?: number | null } | null = null;

      if (isTickerInvestment(asset.type)) {
        // cotações de renda variável já vêm em quote
      } else if (asset.type === 'fund') {
        const fq = getAssetFundQuote(asset);
        if (fq) fundQuota = { quota: fq.quota, date: fq.date };
      } else if (asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro)) {
        const quote = tesouroQuotes[tesouroBondKey(asset.tesouro)];
        if (quote) tesouroQuote = { puSell: quote.puSell, date: quote.date, rateBuy: quote.rateBuy };
      } else if (asset.type === 'fixed_income') {
        const estimate = estimateFixedIncome(asset, ops, indices, todayIso);
        fixedIncomeEstimate = estimate ? estimate.value : null;
        fixedIncomeQuotas = estimateFixedIncomeQuotas(asset, ops, indices, todayIso);
      }

      map.set(
        asset.id,
        computeAssetMetrics(asset, ops, quote?.price ?? null, {
          fundQuota,
          fixedIncomeEstimate,
          fixedIncomeQuotas,
          tesouroQuote,
          tesouroIndices: indices,
          todayIso,
        })
      );
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assets, operationsByAsset, quotes, fundQuotes, indices, tesouroQuotes]);

  const summary = useMemo(() => summarizePortfolio(assets, metricsByAsset), [assets, metricsByAsset]);

  // Rentabilidade histórica/patrimônio (fase 2): busca preguiçosa ao abrir
  // a tela; período/classe são recorte local sobre o cache em memória.
  const performanceState = usePerformanceData(
    assets,
    operationsByAsset,
    loadMarketData && !loadingAssets && !loadingOperations
  );

  const sparkByAsset = useMemo(() => {
    const map = new Map<
      string,
      { points: Array<{ date: string; index: number }>; returnPct: number; excluded: boolean; amountOnly: boolean; estimated: boolean }
    >();
    if (!performanceState.data) return map;
    for (const assetSeries of performanceState.data.assets) {
      if (perfClassFilter !== 'all' && assetSeries.type !== perfClassFilter) continue;
      const spark = assetPeriodSparkline(assetSeries, perfPeriod);
      map.set(assetSeries.id, {
        points: spark.points,
        returnPct: spark.returnPct,
        excluded: assetSeries.excluded,
        amountOnly: Boolean(assetSeries.amountOnly),
        estimated: Boolean(assetSeries.estimated),
      });
    }
    return map;
  }, [performanceState.data, perfPeriod, perfClassFilter]);

  const sortedAssets = useMemo(
    () =>
      [...assets].sort((a, b) => {
        const typeDiff = INVESTMENT_TYPE_ORDER.indexOf(a.type) - INVESTMENT_TYPE_ORDER.indexOf(b.type);
        if (typeDiff !== 0) return typeDiff;
        return assetDisplayName(a).title.localeCompare(assetDisplayName(b).title, 'pt-BR');
      }),
    [assets]
  );

  const tableAssets = useMemo(() => {
    const direction = tableSort.direction === 'asc' ? 1 : -1;
    const metricValue = (asset: Investment, key: Exclude<InvestmentSortKey, 'name'>): number => {
      const metrics = metricsByAsset.get(asset.id);
      if (!metrics) return 0;
      const value = metrics[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    };
    return [...assets].sort((a, b) => {
      let cmp: number;
      if (tableSort.key === 'name') {
        cmp = assetDisplayName(a).title.localeCompare(assetDisplayName(b).title, 'pt-BR', { sensitivity: 'base' });
      } else {
        cmp = metricValue(a, tableSort.key) - metricValue(b, tableSort.key);
      }
      if (cmp === 0) {
        cmp = assetDisplayName(a).title.localeCompare(assetDisplayName(b).title, 'pt-BR', { sensitivity: 'base' });
        if (cmp === 0) cmp = a.id.localeCompare(b.id);
      }
      return cmp * direction;
    });
  }, [assets, metricsByAsset, tableSort]);

  const positionItems = useMemo(
    () =>
      assets.map((asset) => ({
        asset,
        quantity: metricsByAsset.get(asset.id)?.quantity ?? 0,
        hasHistory: (operationsByAsset.get(asset.id) || []).length > 0,
      })),
    [assets, metricsByAsset, operationsByAsset]
  );
  const positionCounts = useMemo(() => countPositions(positionItems), [positionItems]);
  const visibleAssetIds = useMemo(
    () => new Set(filterPositions(positionItems, positionFilter, assetSearch).map((item) => item.asset.id)),
    [positionItems, positionFilter, assetSearch]
  );
  const visibleSortedAssets = useMemo(
    () => sortedAssets.filter((asset) => visibleAssetIds.has(asset.id)),
    [sortedAssets, visibleAssetIds]
  );
  const visibleTableAssets = useMemo(
    () => tableAssets.filter((asset) => visibleAssetIds.has(asset.id)),
    [tableAssets, visibleAssetIds]
  );
  const isSearching = assetSearch.trim().length > 0;

  const handleTableSort = (key: InvestmentSortKey) => {
    setTableSort((prev) =>
      prev.key === key
        ? { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: 'asc' }
    );
  };

  const detailAsset = detailAssetId ? assets.find((asset) => asset.id === detailAssetId) || null : null;

  useEffect(() => {
    if (detailAssetId && !loadingAssets && !assets.some((asset) => asset.id === detailAssetId)) {
      setDetailAssetId(null);
    }
  }, [detailAssetId, assets, loadingAssets]);

  useBodyScrollLock(showAssetModal || showB3Import || Boolean(detailAsset) || Boolean(operationModal));

  const closeAssetModal = () => {
    setShowAssetModal(false);
    setEditingAsset(null);
  };

  const bothCollectionsSynced =
    isOnline &&
    syncStates.assets.status === 'synced' &&
    syncStates.operations.status === 'synced';
  const isSyncing =
    syncStates.assets.status === 'syncing' || syncStates.operations.status === 'syncing';
  // Banner de índice derivado: aparece só enquanto alguma coleção
  // estiver em fallback e some quando o watermark volta a confirmar.
  const indexNotice = deriveInvestmentIndexNotice(syncStates.assets, syncStates.operations);

  /**
   * Escrita com a tela ainda no cache local (sincronizando, listener
   * em erro ou offline) pode agir sobre dado velho: criar ativo que
   * já existe no servidor (card duplicado) ou operação que já foi
   * lançada em outro aparelho, editar ativo/operação por cima de
   * alteração feita em outro aparelho, excluir ativo que já ganhou
   * operações, importar B3 duplicando o que já entrou, marcar DARF
   * pago com apuração desatualizada. Vale para TODA escrita de
   * investimentos (criar, editar, excluir, importar, DARF, valor
   * manual). Só prossegue após a confirmação do servidor nas duas
   * coleções ou com confirmação explícita do usuário ciente do
   * cache velho.
   */
  const confirmIfNotSynced = (action: string): boolean => {
    if (bothCollectionsSynced) return true;
    return window.confirm(
      `Seus investimentos ainda não sincronizaram com o servidor — a tela pode estar mostrando a cópia salva neste aparelho, possivelmente desatualizada. ${action} com base nesses dados pode sobrescrever, apagar ou duplicar itens. Continuar mesmo assim?`
    );
  };

  const handleSaveAsset = async (payload: AssetFormPayload, initialOperation?: InitialOperationPayload) => {
    const assetBeingEdited = editingAsset;
    // Editar sobre cache velho sobrescreve alteração de outro
    // aparelho; criar sobre cache velho pode duplicar ativo que já
    // existe no servidor (o "já existe" abaixo também decide sobre
    // esta lista) ou lançar a compra inicial em dobro. Avisa antes
    // de qualquer escrita/conversão (cancelar mantém o modal aberto
    // com o que foi digitado).
    if (
      !confirmIfNotSynced(
        assetBeingEdited ? 'Editar este investimento' : 'Criar este investimento'
      )
    ) {
      throw new Error(
        assetBeingEdited
          ? 'Edição não salva: aguarde a sincronização com o servidor e salve de novo para não sobrescrever dados mais recentes.'
          : 'Não salvo: aguarde a sincronização com o servidor e tente de novo para conferir se este investimento já existe.'
      );
    }
    const isFund = payload.type === 'fund';
    const fundCnpjDigits = isFund ? normalizeCnpj(payload.fundCnpj || '') : null;
    const fundSubclassValue = isFund ? payload.fundSubclass || null : null;
    const fixedIncomeConfig = payload.type === 'fixed_income' && payload.fixedIncome ? payload.fixedIncome : null;
    const tesouroRef =
      payload.type === 'fixed_income' && isValidTesouroBondRef(payload.tesouro)
        ? payload.tesouro
        : null;

    if (isFund && !isValidCnpj(fundCnpjDigits)) {
      throw new Error('Informe um CNPJ de classe de fundo válido (14 dígitos).');
    }

    let convertedInitial: (InitialOperationPayload & { quotaDate?: string }) | undefined = initialOperation;
    if (initialOperation && tesouroRef && !(initialOperation.quantity > 0)) {
      const conversion = await getTesouroConversion(
        tesouroRef,
        initialOperation.date,
        initialOperation.amount
      );
      convertedInitial = {
        ...initialOperation,
        quantity: conversion.quantity,
        unitPrice: conversion.unitPrice,
        quotaDate: conversion.quotaDate,
      };
    }
    if (initialOperation && isFund) {
      const conversion = await getFundConversion(
        fundCnpjDigits || '',
        fundSubclassValue,
        initialOperation.date,
        initialOperation.amount
      );
      convertedInitial = {
        ...initialOperation,
        quantity: conversion.quantity,
        unitPrice: conversion.unitPrice,
        quotaDate: conversion.quotaDate,
      };
    }

    const existingAsset = assetBeingEdited
      ? null
      : findExistingAsset(assets, {
          type: payload.type,
          ticker: payload.ticker,
          fundCnpj: fundCnpjDigits,
          fundSubclass: fundSubclassValue,
          tesouro: tesouroRef,
        });

    // "Já existe" decidido sobre cache velho pode lançar a compra no
    // card errado/duplicar: coberto pela guarda de criação no início
    // (uma confirmação só, sem perguntar duas vezes).

    try {
      if (assetBeingEdited) {
        await updateDoc(doc(db, 'investments', assetBeingEdited.id), {
          name: payload.name,
          nickname: payload.nickname?.trim() ? payload.nickname.trim() : null,
          type: payload.type,
          ticker: payload.ticker ?? null,
          manualValue: payload.manualValue ?? null,
          manualValueAt: payload.manualValue !== undefined ? Timestamp.now() : null,
          notes: payload.notes ?? null,
          fundCnpj: fundCnpjDigits,
          fundSubclass: fundSubclassValue,
          fixedIncome: fixedIncomeConfig,
          tesouro: tesouroRef,
          updatedAt: serverTimestamp(),
        });
        setFeedback({ type: 'success', message: 'Investimento atualizado.' });
      } else if (existingAsset) {
        // Papel já existe (ativa ou encerrada): nada de card duplicado —
        // a compra inicial entra no card atual, reabrindo se encerrada.
        const existing = existingAsset;
        const label = assetDisplayLabel(existing);
        const wasClosed =
          (metricsByAsset.get(existing.id)?.quantity ?? 0) <= 1e-9 &&
          (operationsByAsset.get(existing.id) || []).length > 0;
        if (convertedInitial) {
          await addDoc(collection(db, 'investmentOperations'), {
            userId,
            investmentId: existing.id,
            type: convertedInitial.type,
            date: Timestamp.fromDate(convertedInitial.date),
            quantity: convertedInitial.quantity,
            unitPrice: convertedInitial.unitPrice,
            amount: convertedInitial.amount,
            ...(convertedInitial.quotaDate ? { quotaDate: convertedInitial.quotaDate } : {}),
            ...(convertedInitial.contractedRate != null
              ? { contractedRate: convertedInitial.contractedRate }
              : {}),
            ...(convertedInitial.brokerId &&
            (payload.type === 'stock' || payload.type === 'fii' || payload.type === 'etf')
              ? { brokerId: convertedInitial.brokerId }
              : {}),
            source: 'manual',
            createdAt: Timestamp.now(),
            updatedAt: serverTimestamp(),
          });
          setFeedback({
            type: 'success',
            message: wasClosed
              ? `Você já tinha ${label} (posição encerrada) — compra lançada no card existente e posição reaberta.`
              : `Você já tem ${label} — compra lançada no card existente, sem duplicar.`,
          });
        } else {
          setFeedback({
            type: 'success',
            message: `Você já tem ${label} — nenhum card novo criado. Lance a compra dentro do card dele.`,
          });
        }
      } else {
        const assetRef = doc(collection(db, 'investments'));
        const batch = writeBatch(db);
        const assetData: Record<string, unknown> = {
          userId,
          name: payload.name,
          type: payload.type,
          createdAt: Timestamp.now(),
          updatedAt: serverTimestamp(),
        };
        if (payload.ticker) assetData.ticker = payload.ticker;
        if (payload.manualValue !== undefined) {
          assetData.manualValue = payload.manualValue;
          assetData.manualValueAt = Timestamp.now();
        }
        if (payload.notes) assetData.notes = payload.notes;
        if (fundCnpjDigits) assetData.fundCnpj = fundCnpjDigits;
        if (fundSubclassValue) assetData.fundSubclass = fundSubclassValue;
        if (fixedIncomeConfig) assetData.fixedIncome = fixedIncomeConfig;
        if (tesouroRef) assetData.tesouro = tesouroRef;
        batch.set(assetRef, assetData);

        if (convertedInitial) {
          const operationRef = doc(collection(db, 'investmentOperations'));
          batch.set(operationRef, {
            userId,
            investmentId: assetRef.id,
            type: convertedInitial.type,
            date: Timestamp.fromDate(convertedInitial.date),
            quantity: convertedInitial.quantity,
            unitPrice: convertedInitial.unitPrice,
            amount: convertedInitial.amount,
            ...(convertedInitial.quotaDate ? { quotaDate: convertedInitial.quotaDate } : {}),
            ...(convertedInitial.contractedRate != null
              ? { contractedRate: convertedInitial.contractedRate }
              : {}),
            ...(convertedInitial.brokerId &&
            (payload.type === 'stock' || payload.type === 'fii' || payload.type === 'etf')
              ? { brokerId: convertedInitial.brokerId }
              : {}),
            source: 'manual',
            createdAt: Timestamp.now(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
        setFeedback({
          type: 'success',
          message: convertedInitial
            ? convertedInitial.quotaDate
              ? `Investimento e primeiro aporte adicionados (${formatQuantity(convertedInitial.quantity)} cotas pela cota de ${formatIsoDateBR(convertedInitial.quotaDate)}).`
              : 'Investimento e primeira operação adicionados.'
            : 'Investimento adicionado.',
        });
      }
      if (convertedInitial?.brokerId) await rememberBroker(convertedInitial.brokerId);
    } catch (error) {
      console.error('[investments] erro ao salvar investimento:', error);
      throw new Error('Não foi possível salvar o investimento. Confira sua conexão e tente novamente.');
    }
  };

  const handleSaveOperation = async (
    asset: Investment,
    editingOperation: InvestmentOperation | null,
    payload: OperationFormPayload
  ) => {
    // Editar operação sobre cache velho sobrescreve alteração de
    // outro aparelho; criar sobre cache velho pode duplicar operação
    // já lançada lá (ou vender mais que a posição real). Avisa antes
    // de qualquer escrita/conversão (cancelar mantém o modal aberto).
    if (
      !confirmIfNotSynced(
        editingOperation ? 'Editar esta operação' : 'Criar esta operação'
      )
    ) {
      throw new Error(
        editingOperation
          ? 'Edição não salva: aguarde a sincronização com o servidor e salve de novo para não sobrescrever dados mais recentes.'
          : 'Não salvo: aguarde a sincronização com o servidor e tente de novo para conferir se esta operação já foi lançada.'
      );
    }
    const isFund = asset.type === 'fund';
    const editingQuotaFund = Boolean(
      editingOperation &&
        Number(editingOperation.quantity) > 0 &&
        Number(editingOperation.unitPrice) > 0
    );
    const shouldConvertFund =
      isFund &&
      payload.type !== 'income' &&
      payload.type !== 'derivative' &&
      payload.type !== 'corporate' &&
      (!editingOperation || editingQuotaFund);

    let conversion: FundConversion | null = null;
    let tesouroConversion: TesouroConversion | null = null;
    const tesouroRef =
      asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro) ? asset.tesouro : null;
    if (
      tesouroRef &&
      payload.type !== 'adjust' &&
      payload.type !== 'income' &&
      payload.type !== 'derivative' &&
      payload.type !== 'corporate' &&
      !(payload.quantity > 0)
    ) {
      tesouroConversion = await getTesouroConversion(tesouroRef, payload.date, payload.amount);
      if (payload.type === 'sell') {
        const baseOps = editingOperation
          ? (operationsByAsset.get(asset.id) || []).filter((op) => op.id !== editingOperation.id)
          : operationsByAsset.get(asset.id) || [];
        const baseQuantity = computeAssetMetrics(asset, baseOps, null).quantity;
        if (tesouroConversion.quantity > baseQuantity + 1e-9) {
          throw new Error(
            `O resgate de ${formatCurrency(payload.amount)} equivale a ${formatQuantity(tesouroConversion.quantity)} títulos pelo PU do dia, mais que os ${formatQuantity(baseQuantity)} em carteira.`
          );
        }
      }
    }
    if (shouldConvertFund) {
      conversion = await getFundConversion(
        asset.fundCnpj || '',
        asset.fundSubclass || null,
        payload.date,
        payload.amount
      );
    }

    let nextQuantity: number;
    let nextUnitPrice: number;
    let nextQuotaDate: string | null;
    if (conversion) {
      nextQuantity = conversion.quantity;
      nextUnitPrice = conversion.unitPrice;
      nextQuotaDate = conversion.quotaDate;
    } else if (tesouroConversion) {
      nextQuantity = tesouroConversion.quantity;
      nextUnitPrice = tesouroConversion.unitPrice;
      nextQuotaDate = tesouroConversion.quotaDate;
    } else if (isFund && editingOperation) {
      // Fundo legado (sem cotas): preserva o formato original do lançamento
      nextQuantity = Number(editingOperation.quantity) || 0;
      nextUnitPrice = Number(editingOperation.unitPrice) || 0;
      nextQuotaDate = editingOperation.quotaDate ?? null;
    } else {
      nextQuantity = payload.quantity;
      nextUnitPrice = payload.unitPrice;
      nextQuotaDate = null;
    }

    try {
      const docData = buildOperationDocData({
        type: payload.type,
        quantity: nextQuantity,
        unitPrice: nextUnitPrice,
        amount: payload.amount,
        quotaDate: nextQuotaDate,
        contractedRate: tesouroRef ? payload.contractedRate ?? null : null,
        adjustMode: payload.adjustMode,
        incomeKind: payload.incomeKind ?? null,
        corporateKind: payload.corporateKind ?? null,
        derivativeKind: payload.type === 'derivative' ? 'option' : null,
        derivativeCode: payload.derivativeCode ?? null,
        derivativeSide: payload.derivativeSide ?? null,
        optionType: payload.optionType ?? null,
        derivativeExpiry: payload.derivativeExpiry ?? null,
        derivativeUnderlying: payload.derivativeUnderlying ?? null,
        derivativeExerciseCode:
          payload.derivativeExerciseCode !== undefined
            ? payload.derivativeExerciseCode
            : editingOperation?.derivativeExerciseCode ?? null,
        brokerId: payload.brokerId,
        editing: Boolean(editingOperation),
      });
      if (editingOperation) {
        await updateDoc(doc(db, 'investmentOperations', editingOperation.id), {
          ...docData,
          date: Timestamp.fromDate(payload.date),
          updatedAt: serverTimestamp(),
        });
      } else {
        await addDoc(collection(db, 'investmentOperations'), {
          userId,
          investmentId: asset.id,
          ...docData,
          date: Timestamp.fromDate(payload.date),
          createdAt: Timestamp.now(),
          updatedAt: serverTimestamp(),
        });
      }

      await rememberBroker(payload.brokerId);
      const info = INVESTMENT_TYPE_INFO[asset.type];
      if (editingOperation) {
        setFeedback({
          type: 'success',
          message: conversion
            ? `Lançamento atualizado: ${payload.type === 'buy' ? 'aporte' : 'resgate'} de ${formatCurrency(payload.amount)} convertido em ${formatQuantity(conversion.quantity)} cotas pela cota de ${formatIsoDateBR(conversion.date)} (R$ ${formatQuotaValue(conversion.quota)}).`
            : tesouroConversion
              ? `Lançamento atualizado: ${formatQuantity(tesouroConversion.quantity)} títulos pelo PU de ${formatIsoDateBR(tesouroConversion.quotaDate)}${tesouroConversion.exact ? '' : ' (dia útil anterior)'}.`
              : 'Lançamento atualizado.',
        });
      } else if (conversion) {
        setFeedback({
          type: 'success',
          message: `${payload.type === 'buy' ? 'Aporte' : 'Resgate'} de ${formatCurrency(payload.amount)} convertido em ${formatQuantity(conversion.quantity)} cotas pela cota de ${formatIsoDateBR(conversion.date)} (R$ ${formatQuotaValue(conversion.quota)}).`,
        });
      } else if (tesouroConversion) {
        setFeedback({
          type: 'success',
          message: `${payload.type === 'buy' ? 'Compra' : 'Resgate'} de ${formatCurrency(payload.amount)} = ${formatQuantity(tesouroConversion.quantity)} títulos pelo PU de ${formatIsoDateBR(tesouroConversion.quotaDate)}${tesouroConversion.exact ? '' : ' (dia útil anterior)'}.`,
        });
      } else {
        setFeedback({
          type: 'success',
          message:
            payload.type === 'income'
              ? 'Provento registrado com sucesso.'
              : payload.type === 'derivative'
                ? 'Opção registrada com sucesso.'
                : payload.type === 'buy'
                ? `${info.buyLabel} registrada com sucesso.`
                : `${info.sellLabel} registrada com sucesso.`,
        });
      }
    } catch (error) {
      console.error('[investments] erro ao salvar operação:', error);
      throw new Error(operationSaveErrorMessage(error, Boolean(editingOperation)));
    }
  };

  const previewFixedIncomeQuotas = (
    asset: Investment,
    existingOperations: InvestmentOperation[],
    editingOperation: InvestmentOperation | null,
    input: OperationQuotaPreviewInput
  ): FixedIncomeQuotaEstimate | null => {
    if (isValidTesouroBondRef(asset.tesouro)) return null;
    const baseOperations = editingOperation
      ? existingOperations.filter((op) => op.id !== editingOperation.id)
      : existingOperations;
    const previewOperation: InvestmentOperation = {
      id: '__preview__',
      userId,
      investmentId: asset.id,
      type: input.type,
      date: Timestamp.fromDate(input.date),
      quantity: 0,
      unitPrice: 0,
      amount: input.amount,
    };
    return estimateFixedIncomeQuotas(asset, [...baseOperations, previewOperation], indices, toIsoDate(new Date()));
  };

  /** Grava propostas B3 aprovadas: cria ativo novo quando preciso, em lote. */
  const handleApproveB3Proposals = async (
    proposals: B3Proposal[],
    onProgress?: (written: number, total: number) => void,
    initialPositions?: Record<string, B3InitialPosition>,
    brokerId?: string | null
  ) => {
    if (!confirmIfNotSynced('Importar o extrato da B3')) {
      throw new Error(
        'Importação cancelada: aguarde a sincronização com o servidor e aprove de novo.'
      );
    }
    // Corretora automática por linha: a instituição de cada
    // movimentação do extrato vira o brokerId dela (arquivo com
    // instituições misturadas não recebe mais uma corretora só).
    // Leitura fresca das configurações (1 leitura) para mesclar a base
    // sem sobrescrever configuração feita em outro aparelho; corretora
    // conhecida/desconhecida que falta é criada antes das operações.
    // O seletor manual do modal vira só fallback para linha sem
    // instituição (ou que não coube no teto de corretoras).
    let resolvedBrokers: ReturnType<typeof resolveBrokersForInstitutions>;
    try {
      const settings = await loadUserSettingsFromServer(userId);
      // Só linha com taxa cria base: provento/corporativo/renda fixa
      // não grava brokerId, então não consome vaga do teto.
      const taxableInstitutions = proposals
        .filter((proposal) => {
          if (proposal.kind === 'derivative') return true;
          if (proposal.kind !== 'buy' && proposal.kind !== 'sell') return false;
          const type =
            proposal.newAsset?.type ||
            assets.find((asset) => asset.id === proposal.assetId)?.type;
          return type === 'stock' || type === 'fii' || type === 'etf';
        })
        .map((proposal) => proposal.institution);
      resolvedBrokers = resolveBrokersForInstitutions(
        normalizeBrokerFees(settings?.brokerFees),
        taxableInstitutions
      );
      if (resolvedBrokers.created.length > 0) {
        await updateUserSettings(userId, { brokerFees: resolvedBrokers.brokers });
        setBrokers(resolvedBrokers.brokers);
      }
    } catch (error) {
      console.error('[b3-import] erro ao resolver corretoras do extrato:', error);
      throw new Error(
        'Não consegui conferir/cadastrar as corretoras do extrato sem risco de sobrescrever Ajustes. Confira a conexão e aprove de novo; nada foi gravado.'
      );
    }
    const fallbackBrokerId =
      brokerId && resolvedBrokers.brokers.some((broker) => broker.id === brokerId)
        ? brokerId
        : null;
    let lastImportedBrokerId: string | null = null;
    // Monta todas as escritas e fatia em lotes abaixo do limite de 500
    // do writeBatch. Ids determinísticos: repetir após erro parcial
    // regrava os mesmos documentos, sem duplicar operação nem ativo.
    const writes: Array<{ ref: ReturnType<typeof doc>; data: Record<string, unknown> }> = [];
    const createdByKey = new Map<string, string>();
    // Grupamento grava delta removido, não a quantidade-alvo da linha.
    const writeQuantities = resolveB3WriteQuantities(proposals, initialPositions);
    for (const proposal of proposals) {
      let assetId = proposal.assetId;
      if (!assetId && proposal.newAsset) {
        const key =
          proposal.newAsset.ticker ||
          `${proposal.newAsset.type}:${proposal.newAsset.name.toLowerCase()}`;
        assetId = createdByKey.get(key);
        if (!assetId) {
          assetId = b3AssetDocId(userId, key);
          createdByKey.set(key, assetId);
          const assetData: Record<string, unknown> = {
            userId,
            name: proposal.newAsset.name,
            type: proposal.newAsset.type,
            createdAt: Timestamp.now(),
            updatedAt: serverTimestamp(),
          };
          if (proposal.newAsset.ticker) assetData.ticker = proposal.newAsset.ticker;
          if (proposal.newAsset.notes) assetData.notes = proposal.newAsset.notes;
          writes.push({ ref: doc(db, 'investments', assetId), data: assetData });
        }
      }
      if (!assetId) continue;
      const [y, m, d] = proposal.date.split('-').map(Number);
      const opData: Record<string, unknown> = {
        userId,
        investmentId: assetId,
        type: proposal.kind,
        date: Timestamp.fromDate(new Date(y, m - 1, d, 12, 0, 0, 0)),
        quantity: writeQuantities.get(proposal.rowIndex) ?? proposal.quantity,
        unitPrice: b3ProposalUnitPrice(proposal),
        amount: proposal.amount,
        source: 'b3',
        createdAt: Timestamp.now(),
        updatedAt: serverTimestamp(),
      };
      // Corretora da linha (instituição do extrato), com o seletor
      // manual só como fallback: só operação com taxa
      // (ação/ETF/FII/opção).
      const proposalAssetType =
        proposal.newAsset?.type ||
        assets.find((asset) => asset.id === assetId)?.type;
      const lineBrokerId =
        brokerIdForInstitution(resolvedBrokers, proposal.institution) || fallbackBrokerId;
      if (
        lineBrokerId &&
        (proposal.kind === 'derivative' ||
          ((proposal.kind === 'buy' || proposal.kind === 'sell') &&
            (proposalAssetType === 'stock' ||
              proposalAssetType === 'fii' ||
              proposalAssetType === 'etf')))
      ) {
        opData.brokerId = lineBrokerId;
        lastImportedBrokerId = lineBrokerId;
      }
      if (proposal.kind === 'income') opData.incomeKind = proposal.incomeKind ?? 'other';
      if (proposal.kind === 'derivative') {
        opData.derivativeKind = 'option';
        opData.derivativeCode = proposal.derivativeCode;
        opData.derivativeSide = proposal.derivativeSide;
        opData.optionType = proposal.optionType;
        opData.derivativeExpiry = proposal.derivativeExpiry;
        opData.derivativeUnderlying = proposal.derivativeUnderlying;
      }
      if (proposal.kind === 'corporate') {
        opData.corporateKind = proposal.corporateKind ?? 'bonus';
        // Bonificação preserva custo de ata da linha; split/grupamento zero.
        if (opData.corporateKind !== 'bonus') {
          opData.amount = 0;
          opData.unitPrice = 0;
        }
      }
      writes.push({
        ref: doc(db, 'investmentOperations', b3ProposalDocId(userId, proposal)),
        data: opData,
      });
    }
    // Reconstrução: posição inicial pré-extrato vira ajuste 'initial' no
    // dia anterior à primeira proposta do ativo (custo informado ou 0).
    if (initialPositions) {
      for (const [key, initial] of Object.entries(initialPositions)) {
        if (!(initial.quantity > 0)) continue;
        const assetProposals = proposals.filter((p) => b3ProposalAssetKey(p) === key);
        if (assetProposals.length === 0) continue;
        const first = assetProposals[0];
        const assetId =
          first.assetId ||
          (first.newAsset
            ? createdByKey.get(
                first.newAsset.ticker ||
                  `${first.newAsset.type}:${first.newAsset.name.toLowerCase()}`
              )
            : undefined);
        if (!assetId) continue;
        const earliest = assetProposals.map((p) => p.date).sort()[0];
        const [y, m, d] = earliest.split('-').map(Number);
        const date = new Date(y, m - 1, d - 1, 12, 0, 0, 0);
        writes.push({
          ref: doc(db, 'investmentOperations', b3AssetDocId(userId, `initial:${key}`)),
          data: {
            userId,
            investmentId: assetId,
            type: 'adjust',
            adjustMode: 'initial',
            date: Timestamp.fromDate(date),
            quantity: initial.quantity,
            unitPrice: initial.cost && initial.quantity > 0 ? initial.cost / initial.quantity : 0,
            amount: initial.cost || 0,
            source: 'b3',
            createdAt: Timestamp.now(),
            updatedAt: serverTimestamp(),
          },
        });
      }
    }
    // Estimativa de cota antes de gravar: cada documento custa 1
    // escrita e volta pelo listener de watermark (+1 leitura/doc).
    // Telemetria de contagens no console; o feedback de sucesso
    // repete a estimativa para quem aprovou.
    const quotaEstimate = estimateB3ImportQuota(writes.length);
    const chunks = chunkB3Writes(writes);
    console.info('[b3-import] estimativa de cota Firestore', {
      ...quotaEstimate,
      chunks: chunks.length,
      chunkSize: chunks[0]?.length ?? 0,
    });
    let written = 0;
    try {
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        const chunk = chunks[chunkIndex];
        const batch = writeBatch(db);
        for (const write of chunk) batch.set(write.ref, write.data);
        await batch.commit();
        written += chunk.length;
        onProgress?.(written, writes.length);
        // Backpressure: pausa curta entre lotes para espalhar o pico
        // de escrita/eco do listener contra a cota (não depois do
        // último lote). Ids determinísticos seguem valendo no retry.
        const pauseMs = importChunkPauseMs(chunkIndex, chunks.length);
        if (pauseMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }
      }
    } catch (error) {
      console.error('[b3-import] erro ao gravar lote:', error, {
        written,
        totalWrites: writes.length,
        ...quotaEstimate,
      });
      throw new Error(
        written > 0
          ? `Gravados ${written} de ${writes.length} itens antes do erro. Tente aprovar de novo: o que já gravou não duplica.`
          : 'Não foi possível gravar as propostas aprovadas. Tente novamente.'
      );
    }
    console.info('[b3-import] gravação concluída', {
      written,
      chunks: chunks.length,
      ...quotaEstimate,
    });
    await rememberBroker(lastImportedBrokerId || fallbackBrokerId);
    setFeedback({
      type: 'success',
      message: `Importação B3: ${proposals.length} ${
        proposals.length === 1 ? 'item gravado' : 'itens gravados'
      } (estimativa de cota: ${quotaEstimate.writes} escritas + ${quotaEstimate.estimatedReads} leituras do eco do listener).`,
    });
  };

  const handleDeleteOperation = async (operation: InvestmentOperation) => {
    if (!confirmIfNotSynced('Excluir esta operação')) return;
    if (!window.confirm('Excluir esta operação? O preço médio e a posição serão recalculados.')) return;
    try {
      // Tombstone, não deleteDoc: a exclusão precisa entrar pela query
      // de watermark composto (updatedAt + docId) nos outros aparelhos.
      await updateDoc(doc(db, 'investmentOperations', operation.id), {
        deletedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setFeedback({ type: 'success', message: 'Operação excluída.' });
    } catch (error) {
      console.error('[investments] erro ao excluir operação:', error);
      setFeedback({ type: 'error', message: 'Não foi possível excluir a operação.' });
    }
  };

  const deletingAssetRef = useRef(false);

  const handleDeleteAsset = async (asset: Investment) => {
    if (deletingAssetRef.current) return;
    if (!confirmIfNotSynced('Excluir este investimento')) return;
    if (!window.confirm(`Excluir "${assetDisplayLabel(asset)}" e todo o histórico de operações?`)) return;
    deletingAssetRef.current = true;
    try {
      // Teto de varredura + pré-contagem + atalho local (ver
      // services/assetDeletion.ts): sincronizado, a lista local é o
      // conjunto do servidor e a exclusão não relê nada; sem sync
      // confirmado, a lista local pode estar velha (operação de outro
      // aparelho sobreviveria órfã), então conta e varre NO SERVIDOR
      // antes de excluir qualquer coisa — paginado e dentro do teto.
      // Acima do teto ou com a busca falhando (offline/cota), nada é
      // excluído: excluir pela metade com base no cache, não.
      const localOperationIds = (operationsByAsset.get(asset.id) || []).map(
        (operation) => operation.id
      );
      const localCount = localOperationIds.length;
      let serverOperationIds: string[];
      const localPlan = planAssetDeletion({
        synced: bothCollectionsSynced,
        localCount,
      });
      if (localPlan.source === 'local') {
        if (localPlan.exceedsBudget) {
          setFeedback({
            type: 'error',
            message: assetDeletionBudgetMessage(localCount),
          });
          return;
        }
        serverOperationIds = localOperationIds;
      } else {
        try {
          const operationsQuery = query(
            collection(db, 'investmentOperations'),
            where('userId', '==', userId),
            where('investmentId', '==', asset.id)
          );
          // Pré-contagem agregada (vivos + tombstones, que é o que a
          // varredura leria): acima do teto, aborta antes de escrever.
          const serverCount = (await getCountFromServer(operationsQuery)).data().count;
          const serverPlan = planAssetDeletion({
            synced: false,
            localCount,
            serverCount,
          });
          if (serverPlan.exceedsBudget) {
            setFeedback({
              type: 'error',
              message: assetDeletionBudgetMessage(serverCount),
            });
            return;
          }
          const liveIds: string[] = [];
          let scanned = 0;
          let cursor: Awaited<ReturnType<typeof getDocsFromServer>>['docs'][number] | null =
            null;
          for (;;) {
            const pageSize = nextAssetDeletionPageSize(
              scanned,
              serverPlan.budget,
              serverPlan.pageSize
            );
            if (pageSize === 0) {
              // Cresceu entre a pré-contagem e a varredura: nada foi
              // escrito ainda, abortar é limpo.
              setFeedback({
                type: 'error',
                message: assetDeletionBudgetMessage(scanned),
              });
              return;
            }
            const page: Awaited<ReturnType<typeof getDocsFromServer>> =
              await getDocsFromServer(
                cursor
                  ? query(operationsQuery, orderBy(documentId()), startAfter(cursor), limit(pageSize))
                  : query(operationsQuery, orderBy(documentId()), limit(pageSize))
              );
            scanned += page.size;
            for (const docSnap of page.docs) {
              const data = docSnap.data() as { deletedAt?: unknown };
              if (data.deletedAt === undefined || data.deletedAt === null) {
                liveIds.push(docSnap.id);
              }
            }
            if (page.size < pageSize || scanned >= serverCount) break;
            if (scanned >= serverPlan.budget && scanned < serverCount) {
              // Página cheia no teto e a pré-contagem diz que há mais
              // (cresceu entre contar e varrer): aborta sem escrever.
              // scanned == serverCount == teto é o caso exato válido.
              setFeedback({
                type: 'error',
                message: assetDeletionBudgetMessage(scanned),
              });
              return;
            }
            cursor = page.docs[page.docs.length - 1];
          }
          serverOperationIds = liveIds;
        } catch (error) {
          console.error('[investments] erro ao buscar operações no servidor:', error);
          setFeedback({
            type: 'error',
            message:
              'Não foi possível confirmar as operações deste investimento no servidor, então nada foi excluído. Confira sua conexão e tente de novo.',
          });
          return;
        }

        // Servidor tem operação que a tela não mostrava: o usuário
        // confirma de novo sabendo o tamanho real do que vai sair.
        if (
          serverOperationIds.length !== localCount &&
          !window.confirm(
            `No servidor este investimento tem ${serverOperationIds.length} ${
              serverOperationIds.length === 1 ? 'operação' : 'operações'
            } (a tela mostrava ${localCount}). Excluir o investimento e todas elas mesmo assim?`
          )
        ) {
          return;
        }
      }

      // Tombstone nas operações e depois no ativo (ver
      // handleDeleteOperation). Falha no meio é parcial de verdade:
      // diz quantas já saíram e que repetir a exclusão termina o
      // serviço (a busca no servidor ignora as já excluídas).
      let tombstoned = 0;
      try {
        for (let i = 0; i < serverOperationIds.length; i += 400) {
          const batch = writeBatch(db);
          serverOperationIds.slice(i, i + 400).forEach((operationId) => {
            batch.update(doc(db, 'investmentOperations', operationId), {
              deletedAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          });
          await batch.commit();
          tombstoned += Math.min(400, serverOperationIds.length - i);
        }
      } catch (error) {
        console.error('[investments] erro ao excluir operações do investimento:', error);
        setFeedback({
          type: 'error',
          message:
            tombstoned > 0
              ? `Exclusão parcial: ${tombstoned} de ${serverOperationIds.length} operações já foram excluídas, mas o investimento continua na carteira. Tente excluir de novo para terminar.`
              : 'Não foi possível excluir as operações deste investimento; nada foi excluído. Tente de novo.',
        });
        return;
      }

      try {
        await updateDoc(doc(db, 'investments', asset.id), {
          deletedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        console.error('[investments] erro ao excluir investimento:', error);
        setFeedback({
          type: 'error',
          message:
            serverOperationIds.length > 0
              ? `As ${serverOperationIds.length} operações foram excluídas, mas o investimento em si não saiu. Tente excluir de novo para terminar.`
              : 'Não foi possível excluir o investimento. Tente de novo.',
        });
        return;
      }
      setDetailAssetId(null);
      setFeedback({ type: 'success', message: 'Investimento excluído.' });
    } finally {
      deletingAssetRef.current = false;
    }
  };

  const handleUpdateManualValue = async (asset: Investment, value: number | null) => {
    // Valor manual gravado sobre cache velho pode apagar um valor
    // mais recente de outro aparelho: mesma guarda da edição.
    if (!confirmIfNotSynced('Alterar o valor atual deste investimento')) {
      throw new Error(
        'Valor não salvo: aguarde a sincronização com o servidor e tente de novo.'
      );
    }
    try {
      await updateDoc(doc(db, 'investments', asset.id), {
        manualValue: value,
        manualValueAt: value === null ? null : Timestamp.now(),
        updatedAt: serverTimestamp(),
      });
      setFeedback({
        type: 'success',
        message: value === null ? 'Usando o valor calculado automaticamente.' : 'Valor atual atualizado.',
      });
    } catch (error) {
      console.error('[investments] erro ao atualizar valor manual:', error);
      throw new Error('Não foi possível salvar o valor atual.');
    }
  };

  const isLoading = loadingAssets || loadingOperations;
  const detailMetrics = detailAsset ? metricsByAsset.get(detailAsset.id) || computeAssetMetrics(detailAsset, [], null) : null;
  const detailQuote = detailAsset ? getAssetQuote(detailAsset) : undefined;
  const detailFundQuote = detailAsset ? getAssetFundQuote(detailAsset) : undefined;

  // Seção IR/DARF (menu Mais): reusa a carga/cache acima e mostra só a
  // apuração, sem cotações, gráficos ou lista de posições.
  if (section === 'darf') {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">IR / DARF</h1>
          <p className="text-slate-500 dark:text-slate-400 mt-0.5">
            Apuração mensal do imposto sobre os investimentos (código 6015).
          </p>
          {!isOnline ? (
            <p className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400 mt-1">
              <AlertTriangle className="w-3.5 h-3.5" />
              Sem conexão — exibindo a cópia salva neste aparelho, que pode estar desatualizada.
            </p>
          ) : isSyncing ? (
            <p className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mt-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Sincronizando com o servidor…
            </p>
          ) : bothCollectionsSynced ? (
            <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400 mt-1">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Sincronizado
            </p>
          ) : null}
        </div>
        {loadError && (
          <div className="flex items-start gap-2 p-4 rounded-2xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-sm">
            <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}
        {indexNotice && (
          <div className="flex items-start gap-2 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-sm">
            <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
            <span>{indexNotice}</span>
          </div>
        )}
        {cacheNotice && (
          <div className="flex items-start gap-2 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-sm">
            <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
            <span>{cacheNotice}</span>
          </div>
        )}
        <IrDarfCard userId={userId} assets={assets} operations={operations} brokers={brokers} brokersError={brokersLoadError} brokersStale={brokersStale} formatCurrency={formatCurrency} isDataSynced={bothCollectionsSynced} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Investimentos</h1>
          <p className="text-slate-500 dark:text-slate-400 mt-0.5">
            Acompanhe sua carteira, preço médio e rentabilidade.
          </p>
          {!isOnline ? (
            <p className="flex items-center gap-1.5 text-xs text-amber-600 dark:text-amber-400 mt-1">
              <AlertTriangle className="w-3.5 h-3.5" />
              Sem conexão — exibindo a cópia salva neste aparelho, que pode estar desatualizada.
            </p>
          ) : isSyncing ? (
            <p className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mt-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Sincronizando com o servidor…
            </p>
          ) : bothCollectionsSynced ? (
            <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400 mt-1">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Sincronizado
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {hasAutoUpdates && (
            <button
              onClick={() => void refreshAll(true)}
              disabled={isRefreshingAll}
              className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-60"
            >
              <RefreshCcw className={cn('w-4 h-4', isRefreshingAll && 'animate-spin')} />
              {isRefreshingAll
                ? 'Atualizando...'
                : tickersKey || fundTargetsKey
                  ? 'Atualizar cotações'
                  : 'Atualizar índices'}
            </button>
          )}
          <button
            onClick={() => setForceFullNonce((nonce) => nonce + 1)}
            disabled={isSyncing || !isOnline}
            title="Reconciliação completa com o servidor (lê a carteira inteira; use se algo parecer faltando)"
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-60"
          >
            Sincronizar tudo
          </button>
          <button
            onClick={() => setShowB3Import(true)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            Importar B3
          </button>
          <button
            onClick={() => {
              setEditingAsset(null);
              setShowAssetModal(true);
            }}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition-colors"
          >
            <Plus className="w-4 h-4" />
            Novo investimento
          </button>
        </div>
      </div>

      {/* Banners */}
      {loadError && (
        <div className="flex items-start gap-2 p-4 rounded-2xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-sm">
          <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}
      {indexNotice && (
        <div className="flex items-start gap-2 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-sm">
          <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
          <span>{indexNotice}</span>
        </div>
      )}
      {cacheNotice && (
        <div className="flex items-start gap-2 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-sm">
          <AlertTriangle className="w-5 h-5 mt-0.5 shrink-0" />
          <span>{cacheNotice}</span>
        </div>
      )}
      {feedback && (
        <div
          className={cn(
            'flex items-start gap-2 p-4 rounded-2xl border text-sm',
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800/50 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300'
          )}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 mt-0.5 shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}
      {quotesError && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{quotesError}</span>
        </div>
      )}
      {fundsError && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{fundsError}</span>
        </div>
      )}
      {tesouroError && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{tesouroError}</span>
        </div>
      )}
      {indicesError && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{indicesError}</span>
        </div>
      )}

      {isLoading ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-12 flex flex-col items-center justify-center gap-3 text-slate-500 dark:text-slate-400">
          <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
          <span className="text-sm">Carregando seus investimentos...</span>
        </div>
      ) : assets.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 rounded-3xl p-10 text-center">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mb-4">
            <TrendingUp className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100">
            Comece a acompanhar sua carteira
          </h3>
          <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto mt-2 leading-relaxed">
            Cadastre ações, FIIs, ETFs, fundos ou renda fixa. Para ações, FIIs e ETFs o preço médio e o
            preço de mercado são calculados automaticamente; para fundos usamos a cota oficial da CVM e
            para renda fixa estimamos o valor pelos índices do Banco Central.
          </p>
          <button
            onClick={() => {
              setEditingAsset(null);
              setShowAssetModal(true);
            }}
            className="mt-6 inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition-colors"
          >
            <Plus className="w-4 h-4" />
            Adicionar investimento
          </button>
        </div>
      ) : (
        <>
          {/* Resumo */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <SummaryCard
              label="Valor investido"
              value={formatCurrency(summary.invested)}
              icon={<Wallet className="w-5 h-5" />}
              iconClass="bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
            />
            <SummaryCard
              label="Valor atual"
              value={formatCurrency(summary.currentValue)}
              icon={<Layers className="w-5 h-5" />}
              iconClass="bg-indigo-50 text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-400"
            />
            <SummaryCard
              label="Resultado"
              value={formatSignedCurrency(summary.pnl, formatCurrency)}
              subvalue={formatPercent(summary.pnlPct)}
              toneClass={pnlToneClass(summary.pnl)}
              icon={
                summary.pnl < -0.004 ? (
                  <TrendingDown className="w-5 h-5" />
                ) : (
                  <TrendingUp className="w-5 h-5" />
                )
              }
              iconClass={cn(
                summary.pnl > 0.004
                  ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400'
                  : summary.pnl < -0.004
                    ? 'bg-rose-50 text-rose-600 dark:bg-rose-900/30 dark:text-rose-400'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              )}
            />
          </div>

          {/* Rentabilidade histórica / evolução do patrimônio */}
          <PerformanceCard
            assets={assets}
            state={performanceState}
            viewMode={perfViewMode}
            onViewModeChange={setPerfViewMode}
            period={perfPeriod}
            onPeriodChange={setPerfPeriod}
            classFilter={perfClassFilter}
            onClassFilterChange={setPerfClassFilter}
            formatCurrency={formatCurrency}
          />

          {/* Distribuição por classe */}
          {summary.byType.length > 0 && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm">
              <div className="flex items-center justify-between gap-3 mb-4">
                <h3 className="font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                  <PieChartIcon className="w-4 h-4 text-indigo-500" />
                  Distribuição por classe
                </h3>
                <span className="text-xs text-slate-400 dark:text-slate-500">Valor atual</span>
              </div>
              <div className="h-2.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden flex">
                {summary.byType.map((entry) => (
                  <div
                    key={entry.type}
                    className={cn('h-full transition-all', INVESTMENT_TYPE_INFO[entry.type].barClass)}
                    style={{ width: `${Math.max(entry.share, 0)}%` }}
                    title={`${INVESTMENT_TYPE_INFO[entry.type].plural}: ${entry.share.toFixed(1)}%`}
                  />
                ))}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mt-4">
                {summary.byType.map((entry) => {
                  const info = INVESTMENT_TYPE_INFO[entry.type];
                  return (
                    <div
                      key={entry.type}
                      className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={cn('w-2.5 h-2.5 rounded-full shrink-0', info.barClass)} />
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
                            {info.plural}
                          </p>
                          <p className="text-[11px] text-slate-400 dark:text-slate-500">
                            {entry.share.toFixed(1)}% da carteira
                          </p>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          {formatCurrency(entry.currentValue)}
                        </p>
                        <p className={cn('text-[11px] font-semibold', pnlToneClass(entry.pnl))}>
                          {formatPercent(entry.pnlPct)}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Carteira */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">Minha carteira</h2>
              <div className="flex flex-wrap items-center gap-3">
                <div className="text-right">
                  <span className="text-xs text-slate-400 dark:text-slate-500">
                    {visibleAssetIds.size === assets.length
                      ? `${assets.length} ${assets.length === 1 ? 'ativo' : 'ativos'}`
                      : `${visibleAssetIds.size} de ${assets.length} ativos`}
                  </span>
                  {quotesUpdatedAt && (
                    <p className="text-[10px] text-slate-400 dark:text-slate-500">
                      Valores verificados às{' '}
                      {quotesUpdatedAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                    </p>
                  )}
                </div>
                <div
                  className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700"
                  role="group"
                  aria-label="Modo de visualização da carteira"
                >
                  <button
                    type="button"
                    onClick={() => setViewMode('cards')}
                    aria-pressed={viewMode === 'cards'}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                      viewMode === 'cards'
                        ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                    )}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                    Cards
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('table')}
                    aria-pressed={viewMode === 'table'}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                      viewMode === 'table'
                        ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                    )}
                  >
                    <Table className="w-3.5 h-3.5" />
                    Tabela
                  </button>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div
                className="inline-flex items-center gap-1.5"
                role="group"
                aria-label="Filtrar posições da carteira"
              >
                {POSITION_FILTER_ORDER.map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    onClick={() => setPositionFilter(filter)}
                    aria-pressed={positionFilter === filter}
                    className={cn(
                      'px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors',
                      positionFilter === filter
                        ? 'bg-indigo-600 border-indigo-600 text-white'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                    )}
                  >
                    {POSITION_FILTER_LABEL[filter]} · {positionCounts[filter]}
                  </button>
                ))}
              </div>
              <div className="relative flex-1 min-w-[180px] max-w-xs">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500 pointer-events-none" />
                <input
                  type="search"
                  value={assetSearch}
                  onChange={(event) => setAssetSearch(event.target.value)}
                  placeholder="Buscar ativo..."
                  aria-label="Buscar ativo na carteira"
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                />
              </div>
              {isSearching && (
                <span className="text-[11px] text-slate-400 dark:text-slate-500">
                  Busca em todas as posições, ativas e encerradas.
                </span>
              )}
            </div>
            {visibleAssetIds.size === 0 ? (
              <div className="bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 rounded-2xl p-8 text-center text-sm text-slate-500 dark:text-slate-400">
                {isSearching
                  ? `Nenhum ativo encontrado para "${assetSearch.trim()}".`
                  : positionFilter === 'closed'
                    ? 'Nenhuma posição encerrada.'
                    : 'Nenhuma posição ativa no momento.'}
              </div>
            ) : viewMode === 'cards' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {visibleSortedAssets.map((asset) => {
                  const metrics = metricsByAsset.get(asset.id) || computeAssetMetrics(asset, [], null);
                  const quote = getAssetQuote(asset);
                  return (
                    <AssetCard
                      key={asset.id}
                      asset={asset}
                      metrics={metrics}
                      quote={quote}
                      formatCurrency={formatCurrency}
                      spark={sparkByAsset.get(asset.id)}
                      sparkPeriodLabel={periodLabel(perfPeriod)}
                      onClick={() => setDetailAssetId(asset.id)}
                    />
                  );
                })}
              </div>
            ) : (
              <InvestmentsTable
                assets={visibleTableAssets}
                metricsByAsset={metricsByAsset}
                summary={summary}
                formatCurrency={formatCurrency}
                sort={tableSort}
                onSort={handleTableSort}
                onSelect={(asset) => setDetailAssetId(asset.id)}
              />
            )}
          </div>
        </>
      )}

      <AnimatePresence>
        {showB3Import && (
          <B3ImportModal
            assets={assets}
            operations={operations}
            brokers={brokers}
            defaultBrokerId={defaultBrokerId}
            brokersError={brokersLoadError}
            formatCurrency={formatCurrency}
            onClose={() => setShowB3Import(false)}
            onApprove={handleApproveB3Proposals}
          />
        )}
        {detailAsset && detailMetrics && (
          <InvestmentDetailModal
            key={detailAsset.id}
            asset={detailAsset}
            metrics={detailMetrics}
            quote={detailQuote}
            fundQuote={detailFundQuote}
            indices={indices}
            formatCurrency={formatCurrency}
            quotesLoading={isRefreshingAll}
            onRefreshQuote={() => void refreshAll(true)}
            onClose={() => setDetailAssetId(null)}
            onEdit={() => {
              setEditingAsset(detailAsset);
              setShowAssetModal(true);
            }}
            onDelete={() => handleDeleteAsset(detailAsset)}
            onNewOperation={(type) => setOperationModal({ asset: detailAsset, type })}
            onEditOperation={(operation) =>
              setOperationModal({ asset: detailAsset, type: operation.type, operation })
            }
            onDeleteOperation={handleDeleteOperation}
            brokers={brokers}
            onUpdateManualValue={(value) => handleUpdateManualValue(detailAsset, value)}
          />
        )}
        {operationModal && (
          <InvestmentOperationModal
            key={`${operationModal.asset.id}-${operationModal.type}-${operationModal.operation?.id || 'new'}`}
            asset={operationModal.asset}
            initialType={operationModal.type}
            operation={operationModal.operation || null}
            position={
              metricsByAsset.get(operationModal.asset.id)?.position ||
              computeAssetMetrics(operationModal.asset, [], null).position
            }
            formatCurrency={formatCurrency}
            currentEstimatedValue={metricsByAsset.get(operationModal.asset.id)?.currentValue ?? null}
            maxRedemption={
              operationModal.asset.type === 'fund' || operationModal.asset.type === 'fixed_income'
                ? metricsByAsset.get(operationModal.asset.id)?.currentValue ?? null
                : null
            }
            fixedIncomeQuotaPreview={
              operationModal.asset.type === 'fixed_income'
                ? (input) =>
                    previewFixedIncomeQuotas(
                      operationModal.asset,
                      operationsByAsset.get(operationModal.asset.id) || [],
                      operationModal.operation || null,
                      input
                    )
                : undefined
            }
            brokers={brokers}
            defaultBrokerId={defaultBrokerId}
            brokersError={brokersLoadError}
            onClose={() => setOperationModal(null)}
            onSubmit={(payload) =>
              handleSaveOperation(operationModal.asset, operationModal.operation || null, payload)
            }
          />
        )}
        {showAssetModal && (
          <InvestmentAssetModal
            key={editingAsset?.id || 'new-investment'}
            asset={editingAsset}
            brokers={brokers}
            defaultBrokerId={defaultBrokerId}
            brokersError={brokersLoadError}
            lockType={Boolean(editingAsset && (operationsByAsset.get(editingAsset.id)?.length || 0) > 0)}
            onClose={closeAssetModal}
            onSubmit={handleSaveAsset}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

function SummaryCard({
  label,
  value,
  subvalue,
  icon,
  iconClass,
  toneClass,
}: {
  label: string;
  value: string;
  subvalue?: string;
  icon: React.ReactNode;
  iconClass: string;
  toneClass?: string;
}) {
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm flex items-center gap-4">
      <div className={cn('w-11 h-11 rounded-xl flex items-center justify-center shrink-0', iconClass)}>
        {icon}
      </div>
      <div className="min-w-0">
        <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">{label}</p>
        <p className={cn('text-xl font-bold truncate', toneClass || 'text-slate-900 dark:text-slate-100')}>
          {value}
        </p>
        {subvalue && <p className={cn('text-xs font-semibold', toneClass || 'text-slate-400')}>{subvalue}</p>}
      </div>
    </div>
  );
}

function AssetCard({
  asset,
  metrics,
  quote,
  formatCurrency,
  spark,
  sparkPeriodLabel,
  onClick,
}: {
  asset: Investment;
  metrics: AssetMetrics;
  quote?: Quote;
  formatCurrency: (value: number) => string;
  spark?: {
    points: Array<{ date: string; index: number }>;
    returnPct: number;
    excluded: boolean;
    amountOnly: boolean;
    estimated: boolean;
  };
  sparkPeriodLabel: string;
  onClick: () => void;
}) {
  const info = INVESTMENT_TYPE_INFO[asset.type];
  const tone = pnlToneClass(metrics.pnl);
  const positive = metrics.pnl > 0.004;
  const negative = metrics.pnl < -0.004;
  const quoteTime = quote ? formatQuoteTime(quote.updatedAt) : null;
  const isFund = asset.type === 'fund';
  const isTesouro = asset.type === 'fixed_income' && isValidTesouroBondRef(asset.tesouro);
  const fiDescription =
    asset.type === 'fixed_income' && !isTesouro ? fixedIncomeDescription(asset.fixedIncome) : '';
  const display = assetDisplayName(asset, quote?.name);

  return (
    <button
      type="button"
      onClick={onClick}
      className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm hover:shadow-md hover:border-indigo-200 dark:hover:border-indigo-800 transition-all group flex flex-col gap-4 w-full"
    >
      <div className="flex items-start justify-between gap-3 w-full">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={cn('w-2 h-2 rounded-full shrink-0', info.barClass)} />
            <p className="font-bold text-slate-900 dark:text-slate-100 truncate">{display.title}</p>
          </div>
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            {display.subtitle && (
              <span className="text-[11px] font-semibold tracking-wide text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                {display.subtitle}
              </span>
            )}
            {isFund && asset.fundCnpj && (
              <span className="text-[11px] font-semibold tracking-wide text-slate-500 dark:text-slate-400">
                {formatCnpj(asset.fundCnpj)}
              </span>
            )}
            <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-full', info.chipClass)}>
              {info.label}
            </span>
            {fiDescription && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                {fiDescription}
              </span>
            )}
            {asset.notes && (
              <span className="text-[11px] text-slate-400 dark:text-slate-500 truncate max-w-[120px]">
                {asset.notes}
              </span>
            )}
          </div>
        </div>
        <ChevronRight className="w-4 h-4 text-slate-300 dark:text-slate-600 group-hover:text-indigo-500 transition-colors shrink-0 mt-1" />
      </div>

      {info.usesQuotes ? (
        <div className="grid grid-cols-3 gap-2 w-full">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Quantidade
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {formatQuantity(metrics.quantity)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Preço médio
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {formatCurrency(metrics.averagePrice)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Preço atual
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
            </p>
          </div>
        </div>
      ) : isTesouro ? (
        <div className="grid grid-cols-3 gap-2 w-full">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Títulos
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {formatQuantity(metrics.quantity)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              PU médio
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {metrics.averagePrice > 0 ? formatCurrency(metrics.averagePrice) : '—'}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              PU de venda
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
            </p>
          </div>
        </div>
      ) : isFund ? (
        <div className="grid grid-cols-3 gap-2 w-full">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Cotas
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {formatQuantity(metrics.quantity)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Cota média
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {metrics.averagePrice > 0 ? formatCurrency(metrics.averagePrice) : '—'}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Cota atual
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
            </p>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-2 w-full">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Cotas calculadas
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {asset.type === 'fixed_income' && metrics.fixedIncomeQuotas
                ? formatQuantity(metrics.fixedIncomeQuotas.quantity)
                : '—'}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Valor investido
            </p>
            <p className="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">
              {formatCurrency(metrics.invested)}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
              Resultado
            </p>
            <p className={cn('text-xs font-bold truncate', tone)}>
              {formatSignedCurrency(metrics.pnl, formatCurrency)}
            </p>
          </div>
        </div>
      )}

      <div className="flex items-end justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 w-full">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500">
            Valor atual
          </p>
          <p className="text-lg font-bold text-slate-900 dark:text-slate-100 truncate">
            {formatCurrency(metrics.currentValue)}
          </p>
          {info.usesQuotes && !metrics.hasMarketPrice && (
            <p className="text-[10px] text-amber-600 dark:text-amber-400">Sem cotação no momento</p>
          )}
          {info.usesQuotes && quoteTime && metrics.hasMarketPrice && (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">Cotação: {quoteTime}</p>
          )}
          {isFund && metrics.hasMarketPrice && metrics.referenceDate && (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">
              Cota CVM de {formatIsoDateBR(metrics.referenceDate)}
            </p>
          )}
          {isFund && !metrics.hasMarketPrice && (
            <p className="text-[10px] text-amber-600 dark:text-amber-400">
              {metrics.valueSource === 'manual' ? 'Valor manual (sem cota)' : 'Sem cota da CVM'}
            </p>
          )}
          {asset.type === 'fixed_income' && metrics.valueSource === 'fixed_estimate' && (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">Estimativa automática</p>
          )}
          {asset.type === 'fixed_income' && metrics.valueSource === 'manual' && (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">Valor informado manualmente</p>
          )}
          {asset.type === 'fixed_income' && metrics.valueSource === 'tesouro_market' && metrics.referenceDate && (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">
              PU oficial de {formatIsoDateBR(metrics.referenceDate)}
            </p>
          )}
          {isTesouro && metrics.tesouroCurve?.markToMarketDiff != null && (
            <p
              className={cn(
                'text-[10px] font-semibold',
                pnlToneClass(metrics.tesouroCurve.markToMarketDiff)
              )}
            >
              Marcação vs curva: {formatSignedCurrency(metrics.tesouroCurve.markToMarketDiff, formatCurrency)}
              {metrics.tesouroCurve.markToMarketDiffPct != null
                ? ` (${formatPercent(metrics.tesouroCurve.markToMarketDiffPct)})`
                : ''}
            </p>
          )}
          {metrics.derivatives && (
            <p
              className={cn(
                'text-[10px] font-semibold',
                pnlToneClass(metrics.derivatives.totalRealized)
              )}
            >
              Opções realizadas: {formatSignedCurrency(metrics.derivatives.totalRealized, formatCurrency)}
            </p>
          )}
          {metrics.incomeYear > 0 && (
            <p className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
              Proventos no ano: {formatCurrency(metrics.incomeYear)}
              {metrics.yieldOnCostPct != null
                ? ` · yield on cost ${formatPercent(metrics.yieldOnCostPct)}`
                : ''}
            </p>
          )}
          {asset.type === 'fixed_income' && metrics.valueSource === 'invested' && (
            <p className="text-[10px] text-amber-600 dark:text-amber-400">
              {isTesouro ? 'Sem PU do Tesouro (valor investido)' : 'Sem estimativa automática'}
            </p>
          )}
        </div>
        <div className="text-right shrink-0">
          <p className={cn('text-sm font-bold flex items-center justify-end gap-1', tone)}>
            {positive ? (
              <TrendingUp className="w-3.5 h-3.5" />
            ) : negative ? (
              <TrendingDown className="w-3.5 h-3.5" />
            ) : null}
            {formatPercent(metrics.pnlPct)}
          </p>
          <p className={cn('text-xs font-semibold', tone)}>
            {formatSignedCurrency(metrics.pnl, formatCurrency)}
          </p>
        </div>
      </div>

      {spark && (
        <div className="flex items-center justify-between gap-3 w-full">
          {spark.excluded ? (
            <p className="text-[10px] text-slate-400 dark:text-slate-500">
              Sem histórico para o gráfico
            </p>
          ) : (
            <>
              <AssetSparkline points={spark.points} returnPct={spark.returnPct} />
              <div className="text-right">
                <p className={cn('text-xs font-bold', pnlToneClass(spark.returnPct))}>
                  {formatPercent(spark.returnPct)}
                </p>
                <p className="text-[10px] text-slate-400 dark:text-slate-500">
                  em {sparkPeriodLabel}
                  {spark.amountOnly ? ' · só em R$' : spark.estimated ? ' · estimado' : ''}
                </p>
              </div>
            </>
          )}
        </div>
      )}
    </button>
  );
}

function InvestmentDetailModal({
  asset,
  metrics,
  quote,
  fundQuote,
  indices,
  formatCurrency,
  quotesLoading,
  onRefreshQuote,
  onClose,
  onEdit,
  onDelete,
  onNewOperation,
  onEditOperation,
  onDeleteOperation,
  brokers = [],
  onUpdateManualValue,
}: {
  asset: Investment;
  brokers?: BrokerFeeConfig[];
  metrics: AssetMetrics;
  quote?: Quote;
  fundQuote?: FundQuote;
  indices?: IndicesData | null;
  formatCurrency: (value: number) => string;
  quotesLoading: boolean;
  onRefreshQuote: () => void;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onNewOperation: (type: InvestmentOperationType) => void;
  onEditOperation: (operation: InvestmentOperation) => void;
  onDeleteOperation: (operation: InvestmentOperation) => void;
  onUpdateManualValue: (value: number | null) => Promise<void>;
}) {
  const info = INVESTMENT_TYPE_INFO[asset.type];
  const tone = pnlToneClass(metrics.pnl);
  const quoteTime = quote ? formatQuoteTime(quote.updatedAt) : null;
  const isFund = asset.type === 'fund';
  const isFixedIncome = asset.type === 'fixed_income';
  const fundQuotaMode = isFund && Boolean(metrics.position.fundQuotaMode);
  const isTesouro = isFixedIncome && isValidTesouroBondRef(asset.tesouro);
  const canSell =
    info.usesQuotes || fundQuotaMode || isTesouro ? metrics.quantity > 1e-9 : metrics.invested > 0.005;
  const fiDescription = isFixedIncome && !isTesouro ? fixedIncomeDescription(asset.fixedIncome) : '';
  const display = assetDisplayName(asset, quote?.name);
  const fiBase = isFixedIncome && asset.fixedIncome ? fixedIncomeBaseLabel(asset.fixedIncome) : '';
  const fiEstimate =
    isFixedIncome && !isTesouro
      ? estimateFixedIncome(asset, metrics.position.operations, indices, toIsoDate(new Date()))
      : null;
  const canOverrideManual = isFixedIncome || (isFund && !fundQuotaMode);

  const [manualInput, setManualInput] = useState(
    asset.manualValue !== undefined && asset.manualValue !== null
      ? String(asset.manualValue).replace('.', ',')
      : ''
  );
  const [savingManual, setSavingManual] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [manualSaved, setManualSaved] = useState(false);

  useEffect(() => {
    setManualInput(
      asset.manualValue !== undefined && asset.manualValue !== null
        ? String(asset.manualValue).replace('.', ',')
        : ''
    );
  }, [asset.id, asset.manualValue]);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setManualError(null);
    setManualSaved(false);
    const parsed = parseDecimalInput(manualInput);
    if (!isFinite(parsed) || parsed < 0) {
      setManualError('Informe um valor atual válido.');
      return;
    }
    setSavingManual(true);
    try {
      await onUpdateManualValue(Math.round(parsed * 100) / 100);
      setManualSaved(true);
    } catch (error) {
      setManualError((error instanceof Error ? error.message : undefined) || 'Não foi possível salvar o valor atual.');
    } finally {
      setSavingManual(false);
    }
  };

  const handleUseAutoValue = async () => {
    setManualError(null);
    setManualSaved(false);
    setSavingManual(true);
    try {
      await onUpdateManualValue(null);
      setManualInput('');
      setManualSaved(true);
    } catch (error) {
      setManualError((error instanceof Error ? error.message : undefined) || 'Não foi possível voltar ao valor automático.');
    } finally {
      setSavingManual(false);
    }
  };

  const displayOperations = [...metrics.position.operations].reverse();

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
        className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
      >
        <div className="p-6 space-y-5">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 break-words">{display.title}</h2>
                {display.subtitle && (
                  <span className="text-xs font-semibold tracking-wide px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    {display.subtitle}
                  </span>
                )}
                <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-full', info.chipClass)}>
                  {info.label}
                </span>
                {isFund && asset.fundCnpj && (
                  <span className="text-[11px] font-semibold tracking-wide text-slate-500 dark:text-slate-400">
                    {formatCnpj(asset.fundCnpj)}
                    {asset.fundSubclass ? ` · ${asset.fundSubclass}` : ''}
                  </span>
                )}
                {fiDescription && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                    {fiDescription}
                  </span>
                )}
              </div>
              {asset.notes && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{asset.notes}</p>
              )}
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

          {/* Resumo da posição */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {info.usesQuotes ? (
              <>
                <MetricTile label="Quantidade" value={formatQuantity(metrics.quantity)} />
                <MetricTile label="Preço médio" value={formatCurrency(metrics.averagePrice)} />
                <MetricTile
                  label="Preço atual"
                  value={metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
                  hint={metrics.hasMarketPrice ? undefined : 'sem cotação'}
                />
                <MetricTile label="Valor investido" value={formatCurrency(metrics.invested)} />
                <MetricTile label="Valor atual" value={formatCurrency(metrics.currentValue)} />
                <MetricTile
                  label="Resultado"
                  value={formatSignedCurrency(metrics.pnl, formatCurrency)}
                  hint={formatPercent(metrics.pnlPct)}
                  toneClass={tone}
                />
              </>
            ) : isTesouro ? (
              <>
                <MetricTile label="Títulos" value={formatQuantity(metrics.quantity)} />
                <MetricTile label="PU médio" value={formatCurrency(metrics.averagePrice)} />
                <MetricTile
                  label="PU de venda"
                  value={metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
                  hint={metrics.hasMarketPrice ? `em ${formatIsoDateBR(metrics.referenceDate)}` : 'sem PU'}
                />
                <MetricTile label="Valor investido" value={formatCurrency(metrics.invested)} />
                <MetricTile label="Valor atual" value={formatCurrency(metrics.currentValue)} />
                <MetricTile
                  label="Resultado"
                  value={formatSignedCurrency(metrics.pnl, formatCurrency)}
                  hint={formatPercent(metrics.pnlPct)}
                  toneClass={tone}
                />
              </>
            ) : fundQuotaMode ? (
              <>
                <MetricTile label="Cotas" value={formatQuantity(metrics.quantity)} />
                <MetricTile label="Cota média" value={formatCurrency(metrics.averagePrice)} />
                <MetricTile
                  label="Cota atual"
                  value={metrics.hasMarketPrice ? formatCurrency(metrics.currentPrice) : '—'}
                  hint={metrics.hasMarketPrice ? `em ${formatIsoDateBR(metrics.referenceDate)}` : 'sem cota'}
                />
                <MetricTile label="Custo investido" value={formatCurrency(metrics.invested)} />
                <MetricTile label="Valor atual" value={formatCurrency(metrics.currentValue)} />
                <MetricTile
                  label="Resultado"
                  value={formatSignedCurrency(metrics.pnl, formatCurrency)}
                  hint={formatPercent(metrics.pnlPct)}
                  toneClass={tone}
                />
              </>
            ) : (
              <>
                {fiDescription && (
                  <MetricTile
                    label="Rentabilidade"
                    value={fiDescription}
                    hint={fiBase}
                  />
                )}
                {isFixedIncome && metrics.fixedIncomeQuotas && (
                  <MetricTile
                    label="Cotas calculadas"
                    value={formatQuantity(metrics.fixedIncomeQuotas.quantity)}
                    hint={`cota hoje R$ ${formatQuotaValue(metrics.fixedIncomeQuotas.currentQuota)}`}
                  />
                )}
                <MetricTile label="Valor investido" value={formatCurrency(metrics.invested)} />
                <MetricTile label="Valor atual" value={formatCurrency(metrics.currentValue)} />
                <MetricTile
                  label="Resultado"
                  value={formatSignedCurrency(metrics.pnl, formatCurrency)}
                  hint={formatPercent(metrics.pnlPct)}
                  toneClass={tone}
                />
              </>
            )}
          </div>

          {(info.usesQuotes || fundQuotaMode || isTesouro) && metrics.realizedGain !== 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 text-sm">
              <span className="text-slate-500 dark:text-slate-400">
                {fundQuotaMode || isTesouro
                  ? 'Resultado realizado em resgates'
                  : 'Resultado realizado em vendas'}
              </span>
              <span className={cn('font-bold', pnlToneClass(metrics.realizedGain))}>
                {formatSignedCurrency(metrics.realizedGain, formatCurrency)}
              </span>
            </div>
          )}

          {metrics.incomeTotal > 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-emerald-50/60 dark:bg-emerald-900/10 border border-emerald-100 dark:border-emerald-800/40 text-sm">
              <span className="text-slate-500 dark:text-slate-400">
                Proventos recebidos no ano
                {metrics.yieldOnCostPct != null
                  ? ` · yield on cost ${formatPercent(metrics.yieldOnCostPct)}`
                  : ''}
                <span className="block text-xs">
                  Total desde sempre: {formatCurrency(metrics.incomeTotal)}
                </span>
              </span>
              <span className="font-bold text-emerald-600 dark:text-emerald-400">
                {formatCurrency(metrics.incomeYear)}
              </span>
            </div>
          )}

          {/* Derivativos (opções) ligados ao papel */}
          {metrics.derivatives && (
            <div className="px-4 py-3 rounded-xl bg-amber-50/60 dark:bg-amber-900/10 border border-amber-100 dark:border-amber-800/40 text-sm space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="font-bold text-slate-800 dark:text-slate-100">Derivativos</span>
                <span className={cn('font-bold', pnlToneClass(metrics.derivatives.totalRealized))}>
                  {formatSignedCurrency(metrics.derivatives.totalRealized, formatCurrency)}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 dark:text-slate-500">
                Total realizado do papel (zeragem e vencimento/pó; prêmio exercido ajusta a
                ação). Opção não mexe na quantidade/preço médio. Futuros não são suportados
                (limitação).
              </p>
              <div className="space-y-1.5">
                {metrics.derivatives.series.map((series) => (
                  <div
                    key={`${series.code}-${series.expiry}`}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-slate-600 dark:text-slate-300"
                  >
                    <span className="font-bold text-slate-800 dark:text-slate-100">
                      {series.code}
                    </span>
                    <span>{series.optionType === 'call' ? 'Call' : 'Put'}</span>
                    <span>vence {formatIsoDateBR(series.expiry)}</span>
                    {series.premiumSold > 0 && (
                      <span>lançado {formatCurrency(series.premiumSold)}</span>
                    )}
                    {series.premiumBought > 0 && (
                      <span>comprado {formatCurrency(series.premiumBought)}</span>
                    )}
                    <span>
                      {series.status === 'open'
                        ? `aberta ${formatQuantity(Math.abs(series.openQuantity))} un. (${series.openQuantity < 0 ? 'lançada' : 'comprada'})`
                        : series.status === 'closed'
                          ? `encerrada${series.closedAt ? ` em ${formatIsoDateBR(series.closedAt)}` : ''}`
                          : series.status === 'exercised'
                            ? `exercida em ${formatIsoDateBR(series.exercise?.exerciseDate)} (liquidação em ${formatIsoDateBR(series.exercise?.date)})`
                            : series.status === 'partial_exercise'
                              ? 'exercício parcial + pó no restante'
                              : series.status === 'provisional_expiry'
                                ? 'vencida — pó provisório (aguardando liquidação)'
                                : 'vencida (pó)'}
                    </span>
                    <span className={cn('font-bold', pnlToneClass(series.realizedResult))}>
                      {formatSignedCurrency(series.realizedResult, formatCurrency)}
                    </span>
                    {series.warnings.map((warning) => (
                      <span key={warning} className="w-full text-[11px] text-amber-700 dark:text-amber-300">
                        {warning}
                      </span>
                    ))}
                  </div>
                ))}
              </div>
              {metrics.derivatives.warnings.map((warning) => (
                <p key={warning} className="text-[11px] text-amber-700 dark:text-amber-300">
                  {warning}
                </p>
              ))}
            </div>
          )}

          {/* Cotação (renda variável) */}
          {info.usesQuotes && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-900/10 border border-indigo-100 dark:border-indigo-800/40 text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-start gap-1.5">
                <Info className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                <span>
                  {quote && metrics.hasMarketPrice ? (
                    <>
                      Cotação de mercado: <strong>{formatCurrency(quote.price)}</strong>
                      {quoteTime ? ` · atualizada em ${quoteTime}` : ''}
                    </>
                  ) : (
                    'Sem cotação de mercado disponível no momento — usando o preço médio como referência.'
                  )}
                </span>
              </span>
              <button
                type="button"
                onClick={onRefreshQuote}
                disabled={quotesLoading}
                className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 disabled:opacity-60"
              >
                <RefreshCcw className={cn('w-3.5 h-3.5', quotesLoading && 'animate-spin')} />
                {quotesLoading ? 'Atualizando...' : 'Atualizar cotação'}
              </button>
            </div>
          )}

          {/* Cota do fundo (CVM) */}
          {isFund && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-900/10 border border-indigo-100 dark:border-indigo-800/40 text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-start gap-1.5">
                <Info className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                <span>
                  {metrics.hasMarketPrice && fundQuote ? (
                    <>
                      Cota oficial da CVM de <strong>{formatIsoDateBR(fundQuote.date)}</strong>:{' '}
                      <strong>R$ {formatQuotaValue(fundQuote.quota)}</strong>
                      {fundQuote.stale ? ' (última cota em cache)' : ''}
                      {fundQuotaMode
                        ? ` · ${formatQuantity(metrics.quantity)} cotas`
                        : ' · sem operações em cotas para multiplicar'}
                    </>
                  ) : fundQuotaMode ? (
                    'As operações estão em cotas, mas não há cota atual disponível. Use o valor manual como reserva.'
                  ) : asset.fundCnpj ? (
                    'Este fundo ainda não tem operações convertidas em cotas. Novos aportes e resgates serão convertidos automaticamente; o valor atual usa o campo manual.'
                  ) : (
                    'Informe o CNPJ da classe do fundo em Editar para buscar a cota oficial na CVM e converter aportes e resgates em cotas.'
                  )}
                </span>
              </span>
              {asset.fundCnpj && (
                <button
                  type="button"
                  onClick={onRefreshQuote}
                  disabled={quotesLoading}
                  className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 disabled:opacity-60"
                >
                  <RefreshCcw className={cn('w-3.5 h-3.5', quotesLoading && 'animate-spin')} />
                  {quotesLoading ? 'Atualizando...' : 'Atualizar cota'}
                </button>
              )}
            </div>
          )}

          {/* PU do Tesouro Direto */}
          {isTesouro && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-900/10 border border-indigo-100 dark:border-indigo-800/40 text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-start gap-1.5">
                <Info className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                <span>
                  {metrics.hasMarketPrice ? (
                    <>
                      PU de venda oficial de <strong>{formatIsoDateBR(metrics.referenceDate)}</strong>:{' '}
                      <strong>{formatCurrency(metrics.currentPrice)}</strong> por título ·{' '}
                      {formatQuantity(metrics.quantity)} títulos. Valor de mercado sem IR nem taxa
                      de custódia da B3.
                    </>
                  ) : metrics.valueSource === 'manual' ? (
                    'Valor atual informado manualmente (sobrescrevendo o PU oficial).'
                  ) : (
                    'Sem PU atual no arquivo oficial (título vencido ou fonte indisponível). O valor atual usa o total investido como reserva.'
                  )}
                </span>
              </span>
              <button
                type="button"
                onClick={onRefreshQuote}
                disabled={quotesLoading}
                className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 disabled:opacity-60"
              >
                <RefreshCcw className={cn('w-3.5 h-3.5', quotesLoading && 'animate-spin')} />
                {quotesLoading ? 'Atualizando...' : 'Atualizar PU'}
              </button>
            </div>
          )}

          {/* Curva × mercado do Tesouro (taxa contratada de cada compra) */}
          {isTesouro && metrics.tesouroCurve && isValidTesouroBondRef(asset.tesouro) && (
            <div className="px-4 py-3 rounded-xl bg-emerald-50/60 dark:bg-emerald-900/10 border border-emerald-100 dark:border-emerald-800/40 text-xs text-slate-600 dark:text-slate-300 space-y-1.5">
              <p className="font-bold text-slate-800 dark:text-slate-200">Curva × mercado</p>
              <div className="flex items-center justify-between gap-3">
                <span>Taxa contratada (média das compras)</span>
                <strong>
                  {tesouroContractedRateLabel(asset.tesouro.family, metrics.tesouroCurve.contractedRate)}
                </strong>
              </div>
              {metrics.tesouroCurve.currentRate != null && (
                <div className="flex items-center justify-between gap-3">
                  <span>Taxa atual do título</span>
                  <strong>
                    {tesouroContractedRateLabel(asset.tesouro.family, metrics.tesouroCurve.currentRate)}
                  </strong>
                </div>
              )}
              <div className="flex items-center justify-between gap-3">
                <span>Valor na curva (se levar até o vencimento)</span>
                <strong>{formatCurrency(metrics.tesouroCurve.curveValue)}</strong>
              </div>
              {metrics.tesouroCurve.marketValue != null && (
                <div className="flex items-center justify-between gap-3">
                  <span>Valor a mercado (PU de venda)</span>
                  <strong>{formatCurrency(metrics.tesouroCurve.marketValue)}</strong>
                </div>
              )}
              {metrics.tesouroCurve.markToMarketDiff != null && (
                <div className="flex items-center justify-between gap-3">
                  <span>Marcação a mercado</span>
                  <strong className={pnlToneClass(metrics.tesouroCurve.markToMarketDiff)}>
                    {formatSignedCurrency(metrics.tesouroCurve.markToMarketDiff, formatCurrency)}
                    {metrics.tesouroCurve.markToMarketDiffPct != null
                      ? ` (${formatPercent(metrics.tesouroCurve.markToMarketDiffPct)})`
                      : ''}
                  </strong>
                </div>
              )}
              <p className="text-[11px] text-slate-400 dark:text-slate-500">
                Curva aproximada pela taxa contratada de cada compra (sem IR/custódia). O valor
                atual e a rentabilidade usam a marcação a mercado.
              </p>
            </div>
          )}

          {/* Estimativa de renda fixa */}
          {isFixedIncome && !isTesouro && (
            <div className="px-4 py-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-900/10 border border-indigo-100 dark:border-indigo-800/40 text-xs text-slate-600 dark:text-slate-300 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-start gap-1.5">
                  <Info className="w-4 h-4 text-indigo-500 shrink-0 mt-0.5" />
                  <span>
                    {fiEstimate ? (
                      <>
                        Estimativa automática: <strong>{formatCurrency(fiEstimate.value)}</strong> corrigindo cada
                        aporte/resgate pelos índices oficiais do BCB até hoje. Aproximação sem IR, IOF nem taxas
                        administrativas.
                      </>
                    ) : metrics.valueSource === 'manual' ? (
                      'Valor atual informado manualmente (sobrescrevendo a estimativa).'
                    ) : !asset.fixedIncome || !isValidFixedIncomeConfig(asset.fixedIncome) ? (
                      'Configure a rentabilidade (pré ou pós-fixada) em Editar para calcular a estimativa automática.'
                    ) : (
                      'Não foi possível calcular a estimativa agora (índices indisponíveis ou série ainda sem dados). O valor atual usa o total investido como reserva.'
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={onRefreshQuote}
                  disabled={quotesLoading}
                  className="inline-flex items-center gap-1.5 font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 disabled:opacity-60"
                >
                  <RefreshCcw className={cn('w-3.5 h-3.5', quotesLoading && 'animate-spin')} />
                  {quotesLoading ? 'Atualizando...' : 'Atualizar índices'}
                </button>
              </div>
              {fiEstimate && fiEstimate.warnings.length > 0 && (
                <ul className="pl-5 list-disc text-amber-700 dark:text-amber-300 space-y-0.5">
                  {fiEstimate.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Valor atual manual (fundos legados / renda fixa) */}
          {canOverrideManual && (
            <form
              onSubmit={handleManualSubmit}
              className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 space-y-2.5"
            >
              <div>
                <label htmlFor="detail-manual-value" className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
                  {isFixedIncome ? 'Sobrescrever valor atual (R$)' : 'Valor atual da posição (R$)'}
                </label>
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                  {isTesouro
                    ? 'Opcional. Informe o saldo bruto do extrato para sobrescrever o valor pelo PU oficial; deixe em branco (ou use o botão abaixo) para voltar ao PU.'
                    : isFixedIncome
                      ? 'Opcional. Informe o saldo bruto do extrato para sobrescrever a estimativa automática; deixe em branco (ou use o botão abaixo) para voltar à estimativa.'
                    : 'Atualize com o saldo bruto que aparece no extrato do banco ou da corretora.'}
                </p>
              </div>
              <div className="flex gap-2">
                <input
                  id="detail-manual-value"
                  type="text"
                  inputMode="decimal"
                  value={manualInput}
                  onChange={(e) => {
                    setManualInput(e.target.value);
                    setManualSaved(false);
                    setManualError(null);
                  }}
                  placeholder="Ex.: 10500,00"
                  className="flex-1 min-w-0 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
                />
                <button
                  type="submit"
                  disabled={savingManual}
                  className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors flex items-center gap-1.5 shrink-0"
                >
                  {savingManual ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  Salvar
                </button>
              </div>
              {isFixedIncome && metrics.valueSource === 'manual' && (
                <button
                  type="button"
                  onClick={() => void handleUseAutoValue()}
                  disabled={savingManual}
                  className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 disabled:opacity-60"
                >
                  {isTesouro ? 'Voltar ao PU oficial' : 'Voltar à estimativa automática'}
                </button>
              )}
              {Boolean(asset.manualValueAt) && (
                <p className="text-[11px] text-slate-400 dark:text-slate-500">
                  Última atualização: {formatDateBR(asset.manualValueAt)}
                </p>
              )}
              {manualError && (
                <p className="text-xs text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" /> {manualError}
                </p>
              )}
              {manualSaved && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> Valor atual salvo.
                </p>
              )}
            </form>
          )}

          {/* Ações */}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onNewOperation('buy')}
              className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition-colors"
            >
              <Plus className="w-4 h-4" />
              {info.buyLabel}
            </button>
            <button
              type="button"
              onClick={() => onNewOperation('sell')}
              disabled={!canSell}
              className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {info.sellLabel}
            </button>
            <button
              type="button"
              onClick={() => onNewOperation('income')}
              className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold transition-colors"
            >
              <Plus className="w-4 h-4" />
              Provento
            </button>
            {info.usesQuotes && (
              <button
                type="button"
                onClick={() => onNewOperation('derivative')}
                className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold transition-colors"
              >
                <Plus className="w-4 h-4" />
                Opção
              </button>
            )}
            <button
              type="button"
              onClick={() => onNewOperation('adjust')}
              className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors"
            >
              <SlidersHorizontal className="w-4 h-4" />
              Ajustar
            </button>
            <div className="flex-1" />
            <button
              type="button"
              onClick={onEdit}
              className="flex items-center gap-1.5 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-semibold transition-colors"
            >
              <Edit className="w-4 h-4" />
              Editar
            </button>
            <button
              type="button"
              onClick={onDelete}
              className="flex items-center gap-1.5 px-3 py-2.5 rounded-xl border border-rose-200 dark:border-rose-800/60 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 text-sm font-semibold transition-colors"
            >
              <Trash2 className="w-4 h-4" />
              Excluir
            </button>
          </div>

          {/* Histórico de operações */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Calendar className="w-4 h-4 text-slate-400" />
                Operações
              </h3>
              <span className="text-xs text-slate-400 dark:text-slate-500">
                {displayOperations.length} {displayOperations.length === 1 ? 'registro' : 'registros'}
              </span>
            </div>

            {displayOperations.length === 0 ? (
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 text-center text-sm text-slate-500 dark:text-slate-400">
                {info.usesQuotes
                  ? `Nenhuma operação lançada. Use "${info.buyLabel}" para registrar sua primeira compra.`
                  : `Nenhum ${info.buyLabel.toLowerCase()} lançado ainda.`}
              </div>
            ) : (
              <div className="space-y-2">
                {displayOperations.map((operation) => {
                  const isBuy = operation.type === 'buy';
                  const isAdjust = operation.type === 'adjust';
                  const isIncome = operation.type === 'income';
                  const isCorporate = operation.type === 'corporate';
                  const isDerivative = operation.type === 'derivative';
                  return (
                    <div
                      key={operation.id}
                      className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={cn(
                              'text-[10px] font-bold px-2 py-0.5 rounded-full',
                              isAdjust
                                ? 'bg-violet-50 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'
                                : isDerivative
                                  ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
                                  : isIncome
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                                  : isBuy
                                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                                  : 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
                            )}
                          >
                            {isAdjust
                              ? operation.adjustMode === 'initial'
                                ? 'Redefinir posição'
                                : 'Corrigir quantidade'
                              : isDerivative
                                ? `Opção ${operation.derivativeCode || ''} · ${
                                    operation.derivativeSide === 'sell' ? 'lançamento' : 'compra'
                                  }`
                                : isCorporate
                                ? CORPORATE_KIND_LABEL[operation.corporateKind ?? 'bonus']
                                : isIncome
                                ? INCOME_KIND_LABEL[operation.incomeKind ?? 'other']
                                : isBuy
                                  ? info.buyLabel
                                  : info.sellLabel}
                          </span>
                          {operationSource(operation) === 'b3' && (
                            <span
                              title="Importado do extrato da B3"
                              className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-slate-200 text-slate-400 dark:border-slate-700 dark:text-slate-500"
                            >
                              B3
                            </span>
                          )}
                          {operation.brokerId && (
                            <span
                              title="Corretora da operação (taxa estimada no DARF)"
                              className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-indigo-200 text-indigo-500 dark:border-indigo-800 dark:text-indigo-300"
                            >
                              {brokers.find((broker) => broker.id === operation.brokerId)?.name ||
                                operation.brokerId}
                            </span>
                          )}
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            {formatDateBR(operation.date)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                          {isDerivative ? (
                            `${operation.optionType === 'put' ? 'Put' : 'Call'} · ${formatQuantity(operation.quantity)} un. × prêmio ${formatCurrency(operation.unitPrice)} · vence ${formatIsoDateBR(operation.derivativeExpiry)}`
                          ) : isCorporate ? (
                            operation.corporateKind === 'bonus' && Number(operation.amount) > 0
                              ? `+${formatQuantity(operation.quantity)} un. · custo de ata ${formatCurrency(operation.amount)} (${formatCurrency(operation.unitPrice)}/un.)`
                              : `${operation.corporateKind === 'reverse_split' ? '−' : '+'}${formatQuantity(operation.quantity)} un. · custo total preservado, preço médio recalculado`
                          ) : isIncome ? (
                            'Provento recebido (retorno, não é aporte)'
                          ) : isAdjust ? (
                            <>
                              Valor informado: {formatCurrency(operation.amount)}
                              {operation.quantity > 0 &&
                                ` · ${formatQuantity(operation.quantity)} ${
                                  info.usesQuotes ? 'un.' : 'cotas'
                                }`}
                              {operation.quotaDate
                                ? ` · cota de ${formatIsoDateBR(operation.quotaDate)}`
                                : ''}
                              {typeof operation.correctionValue === 'number' &&
                                operation.correctionValue !== 0 &&
                                ` · corrigiu ${operation.correctionValue >= 0 ? '+' : '−'}${formatCurrency(
                                  Math.abs(operation.correctionValue)
                                )}`}
                            </>
                          ) : info.usesQuotes ? (
                            `${formatQuantity(operation.quantity)} un. × ${formatCurrency(operation.unitPrice)}`
                          ) : isFund && Number(operation.quantity) > 0 && Number(operation.unitPrice) > 0 ? (
                            `${formatQuantity(operation.quantity)} cotas × ${formatCurrency(operation.unitPrice)}${
                              operation.quotaDate
                                ? ` · cota de ${formatIsoDateBR(operation.quotaDate)}`
                                : ''
                            }`
                          ) : isFund ? (
                            'Movimentação de aporte/resgate (sem cotas registradas)'
                          ) : isTesouro && Number(operation.quantity) > 0 ? (
                            <>
                              {formatQuantity(operation.quantity)} títulos ×{' '}
                              {formatCurrency(operation.unitPrice)}
                              {isValidContractedRate(operation.contractedRate) &&
                              isValidTesouroBondRef(asset.tesouro)
                                ? ` · taxa contratada ${tesouroContractedRateLabel(asset.tesouro.family, operation.contractedRate)}`
                                : ''}
                              {operation.quotaDate
                                ? ` · PU de ${formatIsoDateBR(operation.quotaDate)}`
                                : ''}
                            </>
                          ) : (
                            'Movimentação de renda fixa'
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={cn(
                            'text-sm font-bold',
                            isAdjust
                              ? 'text-violet-600 dark:text-violet-400'
                              : isCorporate
                                ? 'text-teal-600 dark:text-teal-400'
                              : isIncome || (isDerivative && operation.derivativeSide === 'sell')
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : isBuy
                                ? 'text-slate-900 dark:text-slate-100'
                                : 'text-rose-600 dark:text-rose-400'
                          )}
                        >
                          {isBuy || isIncome || (isDerivative && operation.derivativeSide === 'sell')
                            ? '+ '
                            : isAdjust || isCorporate
                              ? ''
                              : '- '}
                          {formatCurrency(operation.amount)}
                        </span>
                        <button
                          type="button"
                          onClick={() => onEditOperation(operation)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:text-indigo-400 dark:hover:bg-indigo-900/20 transition-colors"
                          title="Editar operação"
                          aria-label="Editar operação"
                        >
                          <Edit className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteOperation(operation)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20 transition-colors"
                          title="Excluir operação"
                          aria-label="Excluir operação"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );
}

const INVESTMENT_TABLE_COLUMNS: Array<{
  key: InvestmentSortKey;
  label: string;
  align: 'left' | 'right';
}> = [
  { key: 'name', label: 'Ativo', align: 'left' },
  { key: 'quantity', label: 'Quantidade', align: 'right' },
  { key: 'averagePrice', label: 'Preço médio', align: 'right' },
  { key: 'invested', label: 'Valor investido', align: 'right' },
  { key: 'currentValue', label: 'Valor de mercado', align: 'right' },
  { key: 'pnl', label: 'Lucro', align: 'right' },
  { key: 'pnlPct', label: 'Rentabilidade', align: 'right' },
];

function hasTrackedQuantity(asset: Investment, metrics: AssetMetrics): boolean {
  if (isTickerInvestment(asset.type)) return true;
  if (asset.type === 'fund') return Boolean(metrics.position.fundQuotaMode);
  if (asset.type === 'fixed_income') {
    return Boolean(metrics.position.tesouroMode) || Boolean(metrics.fixedIncomeQuotas);
  }
  return false;
}

function getTableValueHint(
  asset: Investment,
  metrics: AssetMetrics
): { text: string; tone: 'muted' | 'warning' } | null {
  if (isTickerInvestment(asset.type)) {
    return metrics.hasMarketPrice ? null : { text: 'sem cotação', tone: 'warning' };
  }
  if (asset.type === 'fund') {
    if (metrics.hasMarketPrice) return null;
    return {
      text: metrics.valueSource === 'manual' ? 'valor manual (sem cota)' : 'sem cota da CVM',
      tone: 'warning',
    };
  }
  if (asset.type === 'fixed_income') {
    if (metrics.valueSource === 'tesouro_market') {
      return {
        text: metrics.referenceDate ? `PU de ${formatIsoDateBR(metrics.referenceDate)}` : 'PU oficial',
        tone: 'muted',
      };
    }
    if (metrics.valueSource === 'fixed_estimate') return { text: 'estimativa automática', tone: 'muted' };
    if (metrics.valueSource === 'manual') return { text: 'valor manual', tone: 'muted' };
    return {
      text: metrics.position.tesouroMode ? 'sem PU do Tesouro' : 'sem estimativa automática',
      tone: 'warning',
    };
  }
  return null;
}

function InvestmentsTable({
  assets,
  metricsByAsset,
  summary,
  formatCurrency,
  sort,
  onSort,
  onSelect,
}: {
  assets: Investment[];
  metricsByAsset: Map<string, AssetMetrics>;
  summary: PortfolioSummary;
  formatCurrency: (value: number) => string;
  sort: InvestmentSortState;
  onSort: (key: InvestmentSortKey) => void;
  onSelect: (asset: Investment) => void;
}) {
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[960px] border-collapse text-left">
          <thead>
            <tr className="bg-slate-50/80 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800">
              {INVESTMENT_TABLE_COLUMNS.map((column) => {
                const active = sort.key === column.key;
                const SortIcon = active ? (sort.direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className={cn(
                      'px-4 py-3 text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 whitespace-nowrap',
                      column.align === 'right' && 'text-right'
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onSort(column.key)}
                      title={`Ordenar por ${column.label}`}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md transition-colors hover:text-indigo-600 dark:hover:text-indigo-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40',
                        active && 'text-slate-900 dark:text-slate-100'
                      )}
                    >
                      {column.label}
                      <SortIcon className="w-3.5 h-3.5 shrink-0" />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {assets.map((asset) => {
              const metrics = metricsByAsset.get(asset.id) || computeAssetMetrics(asset, [], null);
              const info = INVESTMENT_TYPE_INFO[asset.type];
              const isFund = asset.type === 'fund';
              const showQuantity = hasTrackedQuantity(asset, metrics);
              const valueHint = getTableValueHint(asset, metrics);
              const tone = pnlToneClass(metrics.pnl);
              const fiDescription =
                asset.type === 'fixed_income' ? fixedIncomeDescription(asset.fixedIncome) : '';
              const display = assetDisplayName(asset);
              return (
                <tr
                  key={asset.id}
                  onClick={() => onSelect(asset)}
                  className="cursor-pointer hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                >
                  <td className="px-4 py-3">
                    <div className="flex items-start gap-2 min-w-[240px]">
                      <span className={cn('w-2 h-2 rounded-full shrink-0 mt-1.5', info.barClass)} />
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect(asset);
                          }}
                          className="text-left text-sm font-semibold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                        >
                          {display.title}
                        </button>
                        <div className="flex items-center gap-1.5 flex-wrap mt-1">
                          {display.subtitle && (
                            <span className="text-[10px] font-semibold tracking-wide text-slate-500 dark:text-slate-400">
                              {display.subtitle}
                            </span>
                          )}
                          {isFund && asset.fundCnpj && (
                            <span className="text-[10px] font-semibold tracking-wide text-slate-500 dark:text-slate-400">
                              {formatCnpj(asset.fundCnpj)}
                            </span>
                          )}
                          <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-full', info.chipClass)}>
                            {info.label}
                          </span>
                          {fiDescription && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                              {fiDescription}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap text-sm font-semibold text-slate-700 dark:text-slate-200">
                    {showQuantity ? formatQuantity(metrics.quantity) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap text-sm font-semibold text-slate-700 dark:text-slate-200">
                    {metrics.averagePrice > 0 ? formatCurrency(metrics.averagePrice) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap text-sm font-semibold text-slate-700 dark:text-slate-200">
                    {formatCurrency(metrics.invested)}
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      {formatCurrency(metrics.currentValue)}
                    </p>
                    {valueHint && (
                      <p
                        className={cn(
                          'text-[10px] font-semibold mt-0.5',
                          valueHint.tone === 'warning'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-400 dark:text-slate-500'
                        )}
                      >
                        {valueHint.text}
                      </p>
                    )}
                  </td>
                  <td className={cn('px-4 py-3 text-right whitespace-nowrap text-sm font-bold', tone)}>
                    {formatSignedCurrency(metrics.pnl, formatCurrency)}
                  </td>
                  <td className={cn('px-4 py-3 text-right whitespace-nowrap text-sm font-bold', tone)}>
                    {formatPercent(metrics.pnlPct)}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/60">
              <td className="px-4 py-3 text-sm font-bold text-slate-900 dark:text-slate-100">Total</td>
              <td className="px-4 py-3 text-right text-sm font-semibold text-slate-400 dark:text-slate-500">—</td>
              <td className="px-4 py-3 text-right text-sm font-semibold text-slate-400 dark:text-slate-500">—</td>
              <td className="px-4 py-3 text-right whitespace-nowrap text-sm font-bold text-slate-900 dark:text-slate-100">
                {formatCurrency(summary.invested)}
              </td>
              <td className="px-4 py-3 text-right whitespace-nowrap text-sm font-bold text-slate-900 dark:text-slate-100">
                {formatCurrency(summary.currentValue)}
              </td>
              <td
                className={cn(
                  'px-4 py-3 text-right whitespace-nowrap text-sm font-bold',
                  pnlToneClass(summary.pnl)
                )}
              >
                {formatSignedCurrency(summary.pnl, formatCurrency)}
              </td>
              <td
                className={cn(
                  'px-4 py-3 text-right whitespace-nowrap text-sm font-bold',
                  pnlToneClass(summary.pnl)
                )}
              >
                {formatPercent(summary.pnlPct)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

function MetricTile({
  label,
  value,
  hint,
  toneClass,
}: {
  label: string;
  value: string;
  hint?: string;
  toneClass?: string;
}) {
  return (
    <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-3 min-w-0">
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500">{label}</p>
      <p className={cn('text-sm font-bold truncate mt-0.5', toneClass || 'text-slate-900 dark:text-slate-100')}>
        {value}
      </p>
      {hint && <p className={cn('text-[11px] font-semibold', toneClass || 'text-slate-400 dark:text-slate-500')}>{hint}</p>}
    </div>
  );
}
