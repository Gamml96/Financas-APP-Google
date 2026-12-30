/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */


import { AccountManager } from './components/AccountManager';
import { AccessDeniedView, LoginView } from './components/AuthViews';
import { BudgetManager } from './components/BudgetManager';
import { CategoryManager } from './components/CategoryManager';
import { ImportModal } from './components/ImportModal';
import { DebitAuditView, InvoiceView } from './components/InvoiceViews';
import { SettingsManager } from './components/SettingsManager';
import { TransactionForm } from './components/TransactionForm';
import { TransactionList } from './components/TransactionList';
import { BottomNav, ErrorBoundary, LazyFallback, Logo } from './components/layout';
import { SummaryCard } from './components/ui';
import { OperationType, Timestamp, User, addDoc, auth, collection, db, deleteDoc, doc, documentId, getDoc, getDocs, handleFirestoreError, increment, limit, onAuthStateChanged, onSnapshot, orderBy, query, runTransaction, serverTimestamp, setDoc, signInWithGoogle, startAfter, updateDoc, where, writeBatch } from './firebase';
import { signOut } from 'firebase/auth';
import { clearIndexedDbPersistence, terminate, waitForPendingWrites } from 'firebase/firestore';
import { advanceWatermark, classifyInvestmentSyncError, initialInvestmentSyncState, isLegacyEpochCursor, transitionInvestmentSync, watermarksEqual, LEGACY_EPOCH_CURSOR, type InvestmentSyncState, type InvestmentWatermark } from './services/investmentCache';
import { clearInvestmentCache, defaultInvestmentCacheStorage, resumeInvestmentCachePersist } from './services/investmentCache';
import { applyTransactionDocChanges, clearTransactionCache, defaultTransactionCacheStore, loadTransactionCache, planTransactionSync, reconcileTransactionSnapshot, resumeTransactionCachePersist, saveTransactionCache } from './services/transactionCache';
import { USER_SUMMARY_COLLECTION, USER_SUMMARY_VERSION, buildUserSummary, parseUserSummary, summaryDelta, summaryDeltaPayload, userSummaryMatches, type UserSummary } from './services/userSummary';
import { runLogoutFlow } from './services/logoutFlow';
import { useBodyScrollLock } from './hooks/useBodyScrollLock';
import { useSheetDrag } from './hooks/useSheetDrag';
import { ADMIN_EMAIL, APP_ICON, DEFAULT_CATEGORIES, FINANCIAL_TIPS, safeStorage } from './lib/appShared';
import { normalizeDescription } from './services/categorySuggestion';
import { calculateDueDate } from './services/dueDate';
import { addExistingForDedup, buildFaturaDedupQueryPlan, filterDuplicates, hashGroupId, nextFaturaDedupPageSize } from './services/faturaDedup';
import { planSpreadsheetImport } from './services/spreadsheetImport';
import { clampReminderDays, shouldLearnCategory } from './services/quotaGuards';
import { buildFaturaSchedule } from './services/faturaSchedule';
import { type FaturaTransaction } from './services/faturaService';
import { invoiceKey, summarizeInvoices, toDateKey } from './services/invoicePayments';
import { appliesToPaidStatus, defaultPaidForNewTx, effectiveBalanceDate, isOpen } from './services/paidStatus';
import { buildCashFlowSeries } from './services/cashFlow';
import { budgetMonthForDisplay, loadQuotaUsage, recordQuotaUsage, type QuotaUsage } from './services/quota';
import { type PushStatus, disablePush, enablePush, getDeviceId, syncPush } from './services/pushNotifications';
import { selectCategoryMappings, subscribeUserSettings, updateUserSettings } from './services/userSettings';
import { type Account, type AccountInput, type Budget, type Category, type CategoryInput, type Transaction, type TransactionFormData, type TransactionPayload, type UserProfile, type UserProfileUpdate } from './types';
import { cn } from './utils/cn';
import { addDays, addMonths, addWeeks, addYears, eachDayOfInterval, endOfDay, endOfMonth, format, isAfter, isBefore, isSameDay, isToday, isWithinInterval, parseISO, startOfDay, startOfMonth, subDays, subMonths } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { AlertCircle, AlertTriangle, BarChart3, ArrowDownRight, ArrowUpRight, Bell, BellOff, Calendar, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CreditCard, Eye, EyeOff, FileText, Filter, Layers, LayoutDashboard, List, LogOut, Moon, PieChart as PieChartIcon, Plus, Receipt, RefreshCcw, Search, Settings, Shield, Sun, Tag, TrendingUp, Wallet, Wifi, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React from 'react';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Area, AreaChart, CartesianGrid, Legend, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

// Telas pesadas fora do bundle inicial: só baixam quando abertas.
const FaturaImportModal = React.lazy(() => import('./components/FaturaImportModal'));
const InvestmentsView = React.lazy(() => import('./components/InvestmentsView'));
const AnalysisView = React.lazy(() => import('./components/AnalysisView'));

/**
 * Caches de cotação/índices no localStorage (chaves dos serviços de
 * cotação, fundos, Tesouro e índices). Não são por usuário, mas
 * revelam os papéis da carteira de quem usou o aparelho: saem no
 * logout junto com o cache de investimentos.
 */
const QUOTE_CACHE_KEYS = [
  'vidi_investment_quotes_v1',
  'vidi_fund_quotes_v1',
  'vidi_tesouro_quotes_v1',
  'vidi_investment_indices_v1',
];

/** Prefixo das chaves do cache de investimentos (ver investmentCache.ts). */
const INVESTMENT_CACHE_PREFIX = 'vidi:investments-cache:';

/** Budgets ainda não carregados do mês exibido (identidade estável). */
const EMPTY_BUDGETS: Budget[] = [];

/**
 * Limpa os caches locais de investimentos de TODOS os usuários que já
 * usaram este aparelho (não só o atual — aparelho compartilhado não
 * guarda carteira de ninguém) e os caches de cotação.
 * `clearInvestmentCache` arma a flag que impede o flush de
 * desmontagem (desta ou de outra aba) de regravar o cache apagado;
 * as flags ficam de propósito, o dado sai.
 */
function clearAllLocalCaches(currentUid: string | undefined): void {
  // Cache de transações em IndexedDB (todos os usuários do aparelho):
  // flag anti-flush síncrona + remoção assíncrona best-effort.
  void clearTransactionCache();
  const storage = defaultInvestmentCacheStorage();
  if (!storage || typeof window === 'undefined') return;
  try {
    const local = window.localStorage;
    const keys: string[] = [];
    for (let i = 0; i < local.length; i++) {
      const key = local.key(i);
      if (key) keys.push(key);
    }
    const uids = new Set<string>();
    if (currentUid) uids.add(currentUid);
    for (const key of keys) {
      if (!key.startsWith(INVESTMENT_CACHE_PREFIX)) continue;
      // v1:<uid>:assets|operations ou cleared:<uid>
      const parts = key.slice(INVESTMENT_CACHE_PREFIX.length).split(':');
      if ((parts[0] === 'v1' || parts[0] === 'cleared') && parts[1]) uids.add(parts[1]);
    }
    uids.forEach((uid) => clearInvestmentCache(storage, uid));
    // Qualquer chave restante do prefixo que não seja a flag
    // anti-flush sai também (formato futuro/legado não vaza).
    for (const key of keys) {
      if (
        key.startsWith(INVESTMENT_CACHE_PREFIX) &&
        !key.startsWith(`${INVESTMENT_CACHE_PREFIX}cleared:`)
      ) {
        try {
          local.removeItem(key);
        } catch {
          // Storage indisponível: nada mais a fazer aqui.
        }
      }
    }
    for (const key of QUOTE_CACHE_KEYS) {
      try {
        local.removeItem(key);
      } catch {
        // Idem.
      }
    }
    // Uso estimado de cota por usuário/dia também sai no logout.
    for (const key of keys) {
      if (key.startsWith('vidi:quota-usage:')) {
        try {
          local.removeItem(key);
        } catch {
          // Idem.
        }
      }
    }
  } catch {
    // localStorage inacessível (modo privado etc.): sem cache para limpar.
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}

function AppContent() {
  const [user, setUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const userProfileRef = useRef<UserProfile | null>(null);
  const userProfileUidRef = useRef<string | null>(null);
  const [loadedProfileUid, setLoadedProfileUid] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const transactionsRef = useRef<Transaction[]>([]);
  const transactionsOwnerRef = useRef<string | null>(null);
  const [txSync, setTxSync] = useState<InvestmentSyncState>(() =>
    initialInvestmentSyncState('full', null)
  );
  const [txSyncNotice, setTxSyncNotice] = useState<string | null>(null);
  const [forceTxFullSyncNonce, setForceTxFullSyncNonce] = useState(0);
  const [userSummary, setUserSummary] = useState<UserSummary | null>(null);
  const userSummaryRef = useRef<UserSummary | null>(null);
  const [summaryLoadedUid, setSummaryLoadedUid] = useState<string | null>(null);
  const summaryDirtyRef = useRef(false);
  // Geração do dirty: reconstrução só limpa o dirty que ela mesma viu;
  // dirty marcado DURANTE a reconstrução (conta mexida, delta pendente)
  // sobrevive e dispara nova conferência ao fim do voo.
  const summaryDirtyGenerationRef = useRef(0);
  const summaryRebuildInFlightRef = useRef(false);
  const [summaryDirtyNonce, setSummaryDirtyNonce] = useState(0);
  const [accountsServerReadyUid, setAccountsServerReadyUid] = useState<string | null>(null);
  const [quotaUsage, setQuotaUsage] = useState<QuotaUsage>({ reads: 0, writes: 0 });
  const markSummaryDirty = () => {
    summaryDirtyRef.current = true;
    summaryDirtyGenerationRef.current += 1;
    setSummaryDirtyNonce((n) => n + 1);
  };
  const recordUsage = (delta: Partial<QuotaUsage>) => {
    if (!user) return;
    setQuotaUsage(recordQuotaUsage(defaultInvestmentCacheStorage(), user.uid, delta));
  };
  const [learnedCategories, setLearnedCategories] = useState<Record<string, string>>({});
  // Espelho síncrono para a guarda no-op não depender do timing do estado.
  const learnedCategoriesRef = useRef<Record<string, string>>({});

  // Salva um mapeamento aprendido (descrição normalizada -> categoria) no Firestore.
  // Guarda no-op: mapeamento já igual não regrava (era 1 escrita por
  // lançamento criado/editado, mesmo sem mudar nada).
  const handleLearnCategory = async (description: string, category: string) => {
    if (!user) return;
    const key = normalizeDescription(description);
    if (!shouldLearnCategory(learnedCategoriesRef.current, key, category)) return;
    learnedCategoriesRef.current = { ...learnedCategoriesRef.current, [key]: category };
    try {
      await updateUserSettings(user.uid, { categoryMappings: { [key]: category } });
      setLearnedCategories((prev) => ({ ...prev, [key]: category }));
    } catch (e) {
      // Escrita falhou: desfaz o espelho para uma próxima tentativa gravar.
      if (learnedCategoriesRef.current[key] === category) {
        const next = { ...learnedCategoriesRef.current };
        delete next[key];
        learnedCategoriesRef.current = next;
      }
      console.warn('Falha ao salvar categoria aprendida:', e);
    }
  };
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [customCategories, setCustomCategories] = useState<Category[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  // Para qual uid+mês o snapshot de budgets já chegou: o listener
  // ouve só o mês exibido, então mês/usuário trocado ainda não tem
  // dado — mostrar/salvar com o snapshot anterior duplicaria.
  const [budgetsLoadedKey, setBudgetsLoadedKey] = useState<string | null>(null);
  const [budgetIndexFallback, setBudgetIndexFallback] = useState(false);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [transactionToDelete, setTransactionToDelete] = useState<Transaction | null>(null);
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [showBudgetModal, setShowBudgetModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [showFaturaModal, setShowFaturaModal] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showNotificationCenter, setShowNotificationCenter] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  // Trava o scroll do fundo enquanto qualquer modal estiver aberto (essencial no celular)
  useBodyScrollLock(
    showAddModal ||
    Boolean(editingTransaction) ||
    Boolean(transactionToDelete) ||
    showAccountModal ||
    showCategoryModal ||
    showBudgetModal ||
    showImportModal ||
    showFaturaModal ||
    showResetModal ||
    showSettingsModal ||
    showNotificationCenter
  );
  useSheetDrag();

  const [activeView, setActiveView] = useState<'dashboard' | 'invoices' | 'debit_audit' | 'investments' | 'analysis' | 'darf'>('dashboard');
  const [listMode, setListMode] = useState<'detailed' | 'compact'>('compact');
  const [filterMonth, setFilterMonth] = useState(new Date());
  const [dateRange, setDateRange] = useState<{ start: string; end: string } | null>(null);
  const [typeFilter, setTypeFilter] = useState<'all' | 'income' | 'expense' | 'open'>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [paymentTypeFilter, setPaymentTypeFilter] = useState<'all' | 'credit' | 'debit'>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [filtersCollapsed, setFiltersCollapsed] = useState(true);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatus>('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const [isOffline, setIsOffline] = useState(() => typeof navigator !== 'undefined' ? !navigator.onLine : false);
  const [toast, setToast] = useState<{
    message: string;
    type: 'success' | 'error' | 'info';
    action?: { label: string; onClick: () => void };
  } | null>(null);

  // Online/Offline handling
  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      setToast({ message: "Conexão restaurada! Sincronizando dados...", type: 'success' });
    };
    const handleOffline = () => {
      setIsOffline(true);
      setToast({ message: "Você está offline. As alterações serão salvas localmente.", type: 'info' });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const logoutInFlightRef = useRef(false);

  /**
   * Logout sem deixar dado neste aparelho, sem botão morto: a
   * orquestração (src/services/logoutFlow.ts) garante que falha ou
   * trava na limpeza de cache/IndexedDB ou na espera das escritas
   * pendentes nunca impede o signOut, e que signOut falho sempre dá
   * feedback (toast) com a persistência do cache restaurada.
   */
  const handleLogout = async () => {
    if (logoutInFlightRef.current) return;
    logoutInFlightRef.current = true;
    const uid = auth.currentUser?.uid ?? user?.uid;
    try {
      await runLogoutFlow({
        clearLocalCaches: () => clearAllLocalCaches(uid),
        waitForPendingWrites: () => waitForPendingWrites(db),
        signOut: () => signOut(auth),
        resumeCachePersist: () => {
          if (uid) resumeInvestmentCachePersist(defaultInvestmentCacheStorage(), uid);
        },
        clearIndexedDb: async () => {
          await terminate(db);
          await clearIndexedDbPersistence(db);
        },
        reload: () => window.location.reload(),
        onSignOutError: () =>
          setToast({
            message: 'Não foi possível sair agora. Confira sua conexão e tente de novo.',
            type: 'error',
          }),
      });
    } finally {
      // Reload com sucesso desmonta a página; se ele não acontecer
      // (bloqueado/no-op) ou o signOut falhar, o botão volta a viver.
      logoutInFlightRef.current = false;
    }
  };
  const [isPrivateMode, setIsPrivateMode] = useState(() => {
    if (typeof window !== 'undefined') {
      return safeStorage.getItem('isPrivateMode') === 'true';
    }
    return false;
  });
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window !== 'undefined') {
      return (safeStorage.getItem('theme') as 'light' | 'dark') || 'light';
    }
    return 'light';
  });

  // Theme effect
  useEffect(() => {
    const root = window.document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    safeStorage.setItem('theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => prev === 'light' ? 'dark' : 'light');
  };

  const togglePrivateMode = () => {
    setIsPrivateMode(prev => {
      const newVal = !prev;
      safeStorage.setItem('isPrivateMode', String(newVal));
      return newVal;
    });
  };

  const formatCurrency = (value: number) => {
    if (isPrivateMode) return 'R$ ••••';
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    }).format(value);
  };

  /** Versão sem centavos, para eixos de gráfico (também respeita o modo privado). */
  const formatCurrencyCompact = (value: number) => {
    if (isPrivateMode) return 'R$ ••••';
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
      maximumFractionDigits: 0,
    }).format(value);
  };

  /** Texto mascarado quando o modo privado está ativo (mesmo para eixos). */
  const formatCurrencyMasked = () => 'R$ ••••';

  const dailyTip = useMemo(() => {
    const today = new Date();
    const dateString = `${today.getFullYear()}-${today.getMonth()}-${today.getDate()}`;
    let hash = 0;
    for (let i = 0; i < dateString.length; i++) {
      hash = ((hash << 5) - hash) + dateString.charCodeAt(i);
      hash |= 0;
    }
    const index = Math.abs(hash) % FINANCIAL_TIPS.length;
    return FINANCIAL_TIPS[index];
  }, []);

  // Toast auto-hide (mais tempo quando tem "Desfazer")
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), toast.action ? 8000 : 5000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  // Notification Permission Check & SW Registration
  useEffect(() => {
    if ("Notification" in window) {
      setNotificationsEnabled(Notification.permission === "granted");
    }
    
    // Register Service Worker for mobile notifications
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js")
        .then(async (reg) => {
          console.log("Service Worker registrado:", reg);
          
          // Tentar registrar Periodic Sync para notificações em segundo plano mais confiáveis
          try {
            const status = await navigator.permissions.query({
              name: 'periodic-background-sync' as PermissionName,
            });
            
            if (status.state === 'granted' && 'periodicSync' in reg) {
              await (reg as ServiceWorkerRegistration & {
                periodicSync: { register: (tag: string, options: { minInterval: number }) => Promise<void> };
              }).periodicSync.register('check-bills', {
                minInterval: 24 * 60 * 60 * 1000, // Tentar 1x por dia pelo menos
              });
              console.log('Periodic Sync registrado!');
            }
          } catch (e) {
            console.log('Periodic Sync não suportado ou negado');
          }
        })
        .catch(err => console.error("Erro ao registrar Service Worker:", err));
    }
  }, []);

  // Assinatura push deste aparelho já salva no perfil (para a guarda
  // no-op: sincronizar sem mudança não grava nada).
  const knownPushState = () => {
    const profile = userProfileRef.current;
    // Perfil de outro usuário (troca de conta sem recarregar) não vale
    // como conhecido: a assinatura salva é a dele, não a do atual.
    if (!profile || userProfileUidRef.current !== user?.uid) return undefined;
    const deviceId = getDeviceId();
    return {
      subscription: profile.pushSubscriptions?.[deviceId] ?? null,
      pushEnabled: profile.pushEnabled,
      // Outro aparelho assinado: desativar este não desliga a flag
      // global nem o cron para os demais.
      hasOtherSubscriptions: Object.entries(profile.pushSubscriptions ?? {}).some(
        ([id, sub]) =>
          id !== deviceId && Boolean(sub?.endpoint && sub.keys?.p256dh && sub.keys?.auth)
      ),
    };
  };

  // Sincroniza a assinatura de push (notificações com o app fechado).
  // Só assina automaticamente se a permissão já tiver sido concedida.
  // Espera o perfil carregar: com a assinatura conhecida, a abertura do
  // app não regrava a mesma assinatura (era 1 escrita por abertura).
  const profileLoaded = userProfile !== null && loadedProfileUid === user?.uid;
  useEffect(() => {
    if (!user || !isAuthReady || !profileLoaded) return;
    let cancelled = false;
    syncPush(user.uid, knownPushState())
      .then((status) => {
        if (cancelled) return;
        setPushStatus(status);
        if (status === 'enabled') setNotificationsEnabled(true);
        // Desativado (opt-out/flag) também desliga o fallback local:
        // desativar não pode virar "avisa com o app aberto".
        if (status === 'disabled' || status === 'denied') {
          setNotificationsEnabled(false);
        }
      })
      .catch(() => {
        if (!cancelled) setPushStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [user?.uid, isAuthReady, profileLoaded]);

  // O navegador pode renovar a assinatura; nesse caso salvamos de novo.
  useEffect(() => {
    if (!('serviceWorker' in navigator) || !user) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') {
        syncPush(user.uid, knownPushState()).then(setPushStatus).catch(() => {});
      }
    };
    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
  }, [user?.uid]);

  const requestNotificationPermission = async () => {
    if (!user) return;
    setPushBusy(true);
    try {
      const result = await enablePush(user.uid, knownPushState());
      setPushStatus(result.status);

      if (result.status === 'enabled') {
        setNotificationsEnabled(true);
        setToast({ message: result.message, type: 'success' });

        // Notificação de teste local para confirmar que a permissão funciona.
        try {
          const registration = await navigator.serviceWorker.ready;
          await registration.showNotification('Vidi', {
            body: 'Notificações ativadas! Você será avisado mesmo com o app fechado.',
            icon: APP_ICON,
            badge: '/badge-96.png',
            tag: 'vidi-welcome',
          } as NotificationOptions);
        } catch (e) {
          console.warn('Não foi possível exibir a notificação de teste:', e);
        }
      } else {
        setToast({
          message: result.message,
          type: result.status === 'denied' || result.status === 'unsupported' || result.status === 'error'
            ? 'error'
            : 'info',
        });
      }
    } finally {
      setPushBusy(false);
    }
  };

  const handleDisablePush = async () => {
    if (!user) return;
    setPushBusy(true);
    try {
      const result = await disablePush(user.uid, knownPushState());
      setPushStatus(result.status);
      if (result.status === 'disabled') setNotificationsEnabled(false);
      setToast({ message: result.message, type: 'info' });
    } finally {
      setPushBusy(false);
    }
  };

  // Check for upcoming bills (fallback local; quando o push do servidor está
  // ativo, ele é quem envia — evitando notificação duplicada).
  useEffect(() => {
    if (!notificationsEnabled || pushStatus === 'enabled' || transactions.length === 0 || !user) return;

    const checkUpcomingBills = () => {
      const now = new Date();
      
      // Check if it's the right time to notify
      const configuredTime = userProfile?.reminderTime || '09:00';
      const [configHour, configMinute] = configuredTime.split(':').map(Number);
      
      const currentHour = now.getHours();
      const currentMinute = now.getMinutes();
      
      // Only check if we are at or after the configured time
      if (currentHour < configHour || (currentHour === configHour && currentMinute < configMinute)) {
        return;
      }

      const reminderDays = clampReminderDays(userProfile?.reminderDaysBefore);
      const futureDate = endOfDay(addDays(now, reminderDays));
      const startRange = startOfDay(now);

      // Fatura de crédito entra pelo restante (total − pagamentos
      // vinculados); fatura paga não gera aviso.
      const invoiceSummaries = summarizeInvoices(transactions);
      const upcomingBills: Array<{ id: string; description: string; category: string; amount: number; dueDate: Date }> = [];
      const seenInvoices = new Set<string>();
      for (const tx of transactions) {
        if (tx.type !== 'expense' || !tx.dueDate || tx.category === 'Transferência') continue;
        const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
        if (dueDate < startRange || dueDate > futureDate) continue;
        if (tx.paymentType === 'credit') {
          const key = invoiceKey(tx.accountId, toDateKey(tx.dueDate) ?? '');
          if (seenInvoices.has(key)) continue;
          seenInvoices.add(key);
          const remaining = invoiceSummaries.get(key)?.remaining ?? (Number(tx.amount) || 0);
          if (remaining <= 0.005) continue;
          upcomingBills.push({
            id: key,
            description: `Fatura ${accounts.find(a => a.id === tx.accountId)?.name || 'do cartão'}`,
            category: 'Cartão',
            amount: remaining,
            dueDate,
          });
        } else {
          // Débito já pago (marcado) não avisa; aberto e legado avisam.
          if (tx.isPaid === true) continue;
          upcomingBills.push({
            id: tx.id,
            description: tx.description || '',
            category: tx.category,
            amount: Number(tx.amount) || 0,
            dueDate,
          });
        }
      }

      if (upcomingBills.length === 0) return;

      // Create a unique key for this set of bills to avoid re-notifying if nothing changed
      const billsKey = upcomingBills.map(b => `${b.id}:${b.amount}`).sort().join('_');
      const storageKey = `notified_summary_${user.uid}_${format(now, 'yyyy-MM-dd')}`;
      
      // If we already notified today about these exact bills, skip
      if (safeStorage.getItem(storageKey) === billsKey) return;

      const totalAmount = upcomingBills.reduce((sum, b) => sum + b.amount, 0);
      const title = upcomingBills.length === 1 ? "Conta a vencer em breve!" : "Contas a vencer em breve!";
      const body = upcomingBills.length === 1 
        ? `A conta "${upcomingBills[0].description || upcomingBills[0].category}" de ${formatCurrency(upcomingBills[0].amount)} vence em ${format(upcomingBills[0].dueDate, 'dd/MM/yyyy')}.`
        : `Você tem ${upcomingBills.length} contas vencendo nos próximos dias, totalizando ${formatCurrency(totalAmount)}.`;

      try {
        if ("serviceWorker" in navigator) {
          navigator.serviceWorker.ready.then(registration => {
            registration.showNotification(title, {
              body,
              icon: APP_ICON,
              badge: '/badge-96.png',
              vibrate: [200, 100, 200],
              tag: 'upcoming_bills_summary' // Consolidate into one notification slot
            } as NotificationOptions);
          });
        } else {
          new Notification(title, {
            body,
            icon: APP_ICON,
            tag: 'upcoming_bills_summary'
          });
        }
        safeStorage.setItem(storageKey, billsKey);
      } catch (e) {
        console.warn("Falha ao enviar notificação nativa:", e);
      }
    };

    checkUpcomingBills();
    // Check every 1 hour
    const interval = setInterval(checkUpcomingBills, 3600000);
    return () => clearInterval(interval);
  }, [notificationsEnabled, pushStatus, transactions, user, userProfile]);

  // Auth Listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      if (currentUser) {
        // Check if user is authorized
        const userEmail = currentUser.email?.toLowerCase() || '';
        if (!currentUser.emailVerified) {
          // Rules/servidor exigem e-mail verificado: sem isso o app
          // abriria autorizado mas todo listener tomaria permission-denied.
          setIsAuthorized(false);
        } else if (userEmail === ADMIN_EMAIL) {
          setIsAuthorized(true);
        } else {
          try {
            const allowedDoc = await getDoc(doc(db, 'allowed_users', userEmail));
            setIsAuthorized(allowedDoc.exists());
          } catch (error) {
            console.error("Erro ao verificar autorização:", error);
            setIsAuthorized(false);
          }
        }
      } else {
        setIsAuthorized(null);
      }
      setUser(currentUser);
      setIsAuthReady(true);
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // Transactions Listener: watermark + cache IndexedDB, igual aos
  // investimentos. Primeira abertura/sem cache/reconciliação vencida
  // (7 dias)/manual = sincronização completa (conjunto autoritativo,
  // cursor nasce dela); depois só o que está depois do par composto
  // (`updatedAt`, docId) do cursor, sem folga/overlap. O conjunto
  // completo fica em memória/cache, então saldo e histórico seguem
  // exatos sem reler a coleção a cada abertura. Deleção é tombstone.
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const uid = user.uid;
    if (transactionsOwnerRef.current !== uid) {
      // Troca de conta sem reload: nunca mostrar transação do anterior.
      transactionsOwnerRef.current = uid;
      transactionsRef.current = [];
      setTransactions([]);
    }
    resumeTransactionCachePersist();
    setQuotaUsage(loadQuotaUsage(defaultInvestmentCacheStorage(), uid));
    let cancelled = false;
    let generation = 0;
    let unsubscribe: (() => void) | null = null;
    let persistTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPersist: {
      items: Transaction[];
      cursor: InvestmentWatermark | null;
      lastFullSyncAt: number | null;
      cursorlessReconciled: boolean;
      savedAt: number;
    } | null = null;
    const runtime = {
      mode: 'full' as 'full' | 'watermark',
      cursor: null as InvestmentWatermark | null,
      lastFullSyncAt: null as number | null,
      cursorlessReconciled: false,
      hasCache: false,
      indexFallback: false,
      fullReconciled: false,
      fullSyncRecorded: false,
      sync: initialInvestmentSyncState('full', null),
    };
    const store = defaultTransactionCacheStore();
    const publishSync = () => {
      if (!cancelled) setTxSync(runtime.sync);
    };
    const applyTransactions = (next: Transaction[]) => {
      transactionsRef.current = next;
      if (!cancelled) setTransactions(next);
    };
    const flushPersist = () => {
      if (persistTimer) clearTimeout(persistTimer);
      persistTimer = null;
      const pending = pendingPersist;
      pendingPersist = null;
      if (!pending) return;
      void saveTransactionCache(
        store,
        uid,
        pending.items,
        {
          cursor: pending.cursor,
          lastFullSyncAt: pending.lastFullSyncAt,
          cursorlessReconciled: pending.cursorlessReconciled,
        },
        pending.savedAt
      );
    };
    const schedulePersist = (items: Transaction[], savedAt: number) => {
      pendingPersist = {
        items,
        cursor: runtime.cursor,
        lastFullSyncAt: runtime.lastFullSyncAt,
        cursorlessReconciled: runtime.cursorlessReconciled,
        savedAt,
      };
      if (persistTimer) clearTimeout(persistTimer);
      persistTimer = setTimeout(flushPersist, 400);
    };
    const onPageHide = () => flushPersist();
    window.addEventListener('pagehide', onPageHide);

    const startListener = (mode: 'full' | 'watermark') => {
      runtime.mode = mode;
      runtime.fullReconciled = false;
      runtime.fullSyncRecorded = false;
      const gen = ++generation;
      const q =
        mode === 'watermark' && runtime.cursor
          ? query(
              collection(db, 'transactions'),
              where('userId', '==', uid),
              orderBy('updatedAt'),
              orderBy(documentId()),
              startAfter(
                new Timestamp(runtime.cursor.seconds, runtime.cursor.nanoseconds),
                runtime.cursor.docId ?? ''
              )
            )
          : query(collection(db, 'transactions'), where('userId', '==', uid));
      let firstServerSnapshot = true;
      unsubscribe = onSnapshot(
        q,
        { includeMetadataChanges: true },
        (snapshot) => {
          if (cancelled || gen !== generation) return;
          const current = transactionsRef.current;
          const fromServer = !snapshot.metadata.fromCache;
          const hasPendingWrites = snapshot.metadata.hasPendingWrites;
          const changes = snapshot.docChanges().map((change) => ({
            type: change.type,
            id: change.doc.id,
            data:
              change.type === 'removed'
                ? undefined
                : (change.doc.data({ serverTimestamps: 'estimate' }) as Record<string, unknown>),
          }));
          let next: Transaction[];
          let docsData: { id: string; data: Record<string, unknown>; pending: boolean }[] | null = null;
          if (runtime.mode === 'full' && fromServer && !runtime.fullReconciled) {
            docsData = snapshot.docs.map((docSnap) => ({
              id: docSnap.id,
              data: docSnap.data({ serverTimestamps: 'estimate' }) as Record<string, unknown>,
              pending: docSnap.metadata.hasPendingWrites,
            }));
            next = reconcileTransactionSnapshot(current, docsData);
            runtime.fullReconciled = true;
          } else {
            next = applyTransactionDocChanges(current, changes);
          }
          if (next !== current) applyTransactions(next);
          if (!fromServer) return;
          // Uso estimado de cota: abertura cobra o conjunto devolvido
          // (completa = tudo; watermark = alterados, mínimo 1);
          // depois, só os documentos que mudaram em cada snapshot.
          if (firstServerSnapshot) {
            firstServerSnapshot = false;
            recordUsage({ reads: Math.max(1, snapshot.size) });
          } else if (changes.length > 0) {
            recordUsage({ reads: changes.length });
          }
          const confirmedAt = Date.now();
          if (!docsData) {
            docsData = snapshot.docs.map((docSnap) => ({
              id: docSnap.id,
              data: docSnap.data({ serverTimestamps: 'estimate' }) as Record<string, unknown>,
              pending: docSnap.metadata.hasPendingWrites,
            }));
          }
          const nextCursor = advanceWatermark(
            runtime.cursor,
            docsData
              .filter((d) => !d.pending)
              .map((d) => ({ id: d.id, updatedAt: d.data.updatedAt })),
            {
              reset:
                runtime.mode === 'full' && runtime.fullReconciled && !runtime.fullSyncRecorded,
            }
          );
          const cursorChanged = !watermarksEqual(nextCursor, runtime.cursor);
          runtime.cursor = nextCursor;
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
            runtime.fullSyncRecorded = true;
            runtime.lastFullSyncAt = confirmedAt;
            runtime.cursorlessReconciled = nextCursor === null;
            fullSyncChanged = true;
            // Reconciliação completa também confere o documento resumo.
            markSummaryDirty();
          }
          if (hasPendingWrites) {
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
          setTxSyncNotice(null);
          if (next !== current || cursorChanged || fullSyncChanged) {
            schedulePersist(next, confirmedAt);
          }
          if (
            runtime.mode === 'full' &&
            (runtime.cursor || runtime.cursorlessReconciled) &&
            !runtime.indexFallback
          ) {
            if (!runtime.cursor) runtime.cursor = LEGACY_EPOCH_CURSOR;
            runtime.sync = { ...runtime.sync, mode: 'watermark' };
            const oldUnsubscribe = unsubscribe;
            startListener('watermark');
            oldUnsubscribe?.();
          }
        },
        (error) => {
          if (cancelled || gen !== generation) return;
          console.error('[transactions] erro ao sincronizar transações:', error);
          if (
            runtime.mode === 'watermark' &&
            !runtime.indexFallback &&
            classifyInvestmentSyncError(error) === 'index'
          ) {
            runtime.indexFallback = true;
            runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'error', error });
            runtime.sync = transitionInvestmentSync(runtime.sync, {
              type: 'start',
              mode: 'full',
            });
            publishSync();
            setTxSyncNotice(
              'Índice de sincronização incremental de transações ainda não publicado no Firestore: usando sincronização completa temporária. Publique firestore.indexes.json.'
            );
            const oldUnsubscribe = unsubscribe;
            startListener('full');
            oldUnsubscribe?.();
            return;
          }
          runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'error', error });
          publishSync();
          setTxSyncNotice(
            runtime.hasCache || transactionsRef.current.length > 0
              ? 'Não foi possível sincronizar agora (cota ou conexão). Exibindo a cópia salva neste aparelho; o saldo pode estar desatualizado.'
              : 'Não foi possível carregar as transações agora (cota ou conexão).'
          );
          try {
            handleFirestoreError(error, OperationType.LIST, 'transactions');
          } catch (e) {
            console.error(e);
          }
        }
      );
    };

    void (async () => {
      const loaded = await loadTransactionCache(store, uid);
      if (cancelled) return;
      runtime.cursor = loaded.meta.cursor;
      runtime.lastFullSyncAt = loaded.meta.lastFullSyncAt;
      runtime.cursorlessReconciled = loaded.meta.cursorlessReconciled;
      runtime.hasCache = loaded.meta.hasCache;
      applyTransactions(loaded.transactions);
      const plan = planTransactionSync(loaded.meta, {
        forceFull: forceTxFullSyncNonce > 0,
      });
      runtime.cursor = plan.cursor;
      runtime.sync = initialInvestmentSyncState(
        plan.mode,
        loaded.meta.savedAt,
        forceTxFullSyncNonce > 0 ? null : loaded.meta.corruption
      );
      runtime.sync = transitionInvestmentSync(runtime.sync, {
        type: 'start',
        mode: plan.mode,
      });
      if (forceTxFullSyncNonce === 0 && loaded.meta.corruption) {
        runtime.sync = transitionInvestmentSync(runtime.sync, { type: 'corrupt-cache' });
        setTxSyncNotice(
          'A cópia das transações salva neste aparelho estava inválida. Recarregando por completo do servidor.'
        );
      }
      publishSync();
      startListener(plan.mode);
    })();

    return () => {
      cancelled = true;
      generation++;
      window.removeEventListener('pagehide', onPageHide);
      unsubscribe?.();
      flushPersist();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, isAuthReady, forceTxFullSyncNonce]);

  // Documento resumo por usuário: 1 leitura (listener do documento).
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const uid = user.uid;
    userSummaryRef.current = null;
    setUserSummary(null);
    setSummaryLoadedUid(null);
    const unsubscribe = onSnapshot(
      doc(db, USER_SUMMARY_COLLECTION, uid),
      (snap) => {
        const parsed = snap.exists() ? parseUserSummary(snap.data(), uid) : null;
        userSummaryRef.current = parsed;
        setUserSummary(parsed);
        setSummaryLoadedUid(uid);
      },
      (error) => {
        // Resumo é conferência: sem ele a tela segue exata pelo cache
        // completo; a reconstrução tenta de novo na reconciliação.
        console.warn('[summary] erro ao ler documento resumo:', error);
        setSummaryLoadedUid(uid);
      }
    );
    return () => unsubscribe();
  }, [user, isAuthReady]);

  // User Profile Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const unsubscribe = onSnapshot(doc(db, 'users', user.uid), (docSnap) => {
      if (docSnap.exists()) {
        userProfileRef.current = docSnap.data() as UserProfile;
        userProfileUidRef.current = user.uid;
        setLoadedProfileUid(user.uid);
        setUserProfile(userProfileRef.current);
      } else {
        // Create initial profile if it doesn't exist
        setDoc(doc(db, 'users', user.uid), {
          uid: user.uid,
          email: user.email,
          displayName: user.displayName,
          photoURL: user.photoURL,
          createdAt: Timestamp.now(),
          currency: 'BRL',
          reminderDaysBefore: 3,
          reminderTime: '09:00'
        });
      }
    }, (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, `users/${user.uid}`);
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Aprendizado de categorização: mapa salvo do usuário, pela store
  // singleton de userSettings (um listener para App/Ajustes/
  // Investimentos/DARF; este seletor só acorda se o mapa mudar).
  useEffect(() => {
    if (!user || !isAuthReady) return;
    return subscribeUserSettings(user.uid, selectCategoryMappings, (selected) => {
      if (selected.error) {
        learnedCategoriesRef.current = {};
        setLearnedCategories({});
        return;
      }
      if (!selected.loaded) return;
      learnedCategoriesRef.current = selected.categoryMappings;
      setLearnedCategories(learnedCategoriesRef.current);
    });
  }, [user, isAuthReady]);

  // Budgets Listener: só o mês exibido (a tela não usa outro mês).
  // Navegar de mês relê só os poucos documentos do mês novo, em vez
  // de uma janela de anos a cada abertura fria. Tombstone fora.
  const budgetMonth = budgetMonthForDisplay(format(filterMonth, 'yyyy-MM'));
  const budgetsKey = user ? `${user.uid}:${budgetMonth}` : null;
  const budgetsLoaded = budgetsKey !== null && budgetsLoadedKey === budgetsKey;
  // Snapshot de outro mês/usuário não é exibido nem usado para salvar.
  const displayedBudgets = budgetsLoaded ? budgets : EMPTY_BUDGETS;
  useEffect(() => {
    // Troca de usuário tenta o índice de novo; dentro da sessão o
    // fallback fica fixo (tentar a cada mês custaria a query que
    // falha + a varredura completa de novo).
    setBudgetIndexFallback(false);
  }, [user?.uid]);
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const uid = user.uid;

    const q = budgetIndexFallback
      ? query(collection(db, 'budgets'), where('userId', '==', uid))
      : query(
          collection(db, 'budgets'),
          where('userId', '==', uid),
          where('month', '==', budgetMonth)
        );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const bgs = snapshot.docs
        .map(doc => ({
          id: doc.id,
          ...doc.data()
        }) as Budget)
        .filter((b) => !b.deletedAt && b.month === budgetMonth);
      setBudgets(bgs);
      setBudgetsLoadedKey(`${uid}:${budgetMonth}`);
    }, (error) => {
      // Índice userId+month ainda não publicado: cai para a query
      // antiga (só userId) filtrando o mês no cliente, em vez de
      // ficar sem budgets. Publicar firestore.indexes.json resolve
      // na próxima abertura/troca de usuário.
      if (!budgetIndexFallback && classifyInvestmentSyncError(error) === 'index') {
        console.warn('[budgets] índice userId+month ausente; usando query sem mês no servidor.');
        setBudgetIndexFallback(true);
        return;
      }
      try {
        handleFirestoreError(error, OperationType.LIST, 'budgets');
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, isAuthReady, budgetMonth, budgetIndexFallback]);

  // Accounts Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const uid = user.uid;
    setAccountsServerReadyUid(null);

    const q = query(
      collection(db, 'accounts'),
      where('userId', '==', uid),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(q, { includeMetadataChanges: true }, (snapshot) => {
      const accs = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Account[];
      setAccounts(accs);
      // Resumo só reconcilia com contas confirmadas pelo servidor:
      // reconstruir de cache velho gravaria saldo inicial errado.
      if (!snapshot.metadata.fromCache) setAccountsServerReadyUid(uid);
    }, (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'accounts');
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Custom Categories Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const q = query(
      collection(db, 'categories'),
      where('userId', '==', user.uid)
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const cats = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Category[];
      setCustomCategories(cats);
    }, (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'categories');
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Combined Categories
  const allCategories = useMemo(() => {
    return [...DEFAULT_CATEGORIES, ...customCategories];
  }, [customCategories]);

  // Categorias usadas na importação de fatura (a IA só escolhe entre as do usuário)
  const faturaCategories = useMemo(
    () => Array.from(new Set(
      allCategories
        .filter(c => c.type !== 'income' && c.name !== 'Transferência')
        .map(c => c.name)
    )),
    [allCategories]
  );

  // Calculations
  const filteredTransactions = useMemo(() => {
    let start: Date;
    let end: Date;

    if (dateRange && dateRange.start && dateRange.end) {
      start = startOfDay(new Date(dateRange.start + 'T00:00:00'));
      end = endOfMonth(new Date(dateRange.end + 'T23:59:59')); // Use endOfMonth or just the date
      // Actually endOfDay is better for end date
      const endDate = new Date(dateRange.end + 'T23:59:59');
      end = endDate;
    } else {
      start = startOfMonth(filterMonth);
      end = endOfMonth(filterMonth);
    }

    return transactions.filter(tx => {
      // Para o dashboard principal (Fluxo de Caixa, Saldo, Lista), sempre usamos a data de vencimento para cartões.
      const dateToUse = (tx.paymentType === 'credit' && tx.dueDate) 
        ? (tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!))
        : (tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date));
      
      return isWithinInterval(dateToUse, { start, end }) && 
             (selectedAccountId === 'all' || tx.accountId === selectedAccountId);
    });
  }, [transactions, filterMonth, dateRange, selectedAccountId]);

  const analysisTransactions = useMemo(() => {
    let start: Date;
    let end: Date;

    if (dateRange && dateRange.start && dateRange.end) {
      start = startOfDay(new Date(dateRange.start + 'T00:00:00'));
      end = new Date(dateRange.end + 'T23:59:59');
    } else {
      start = startOfMonth(filterMonth);
      end = endOfMonth(filterMonth);
    }

    return transactions.filter(tx => {
      // Orçamento: sempre pelo vencimento do cartão (base/compra é escolha da aba Análises)
      const dateToUse = (tx.paymentType === 'credit' && tx.dueDate) 
        ? (tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!))
        : (tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date));
      
      return isWithinInterval(dateToUse, { start, end }) && 
             (selectedAccountId === 'all' || tx.accountId === selectedAccountId);
    });
  }, [transactions, filterMonth, dateRange, selectedAccountId]);

  const displayTransactions = useMemo(() => {
    let filtered = filteredTransactions;
    
    if (typeFilter === 'open') {
      filtered = filtered.filter(tx => isOpen(tx));
    } else if (typeFilter !== 'all') {
      filtered = filtered.filter(tx => tx.type === typeFilter);
    }

    if (categoryFilter !== 'all') {
      filtered = filtered.filter(tx => tx.category === categoryFilter);
    }

    if (paymentTypeFilter !== 'all') {
      filtered = filtered.filter(tx => tx.paymentType === paymentTypeFilter);
    }
    
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase().trim();
      filtered = filtered.filter(tx => 
        (tx.description?.toLowerCase().includes(term)) || 
        (tx.category?.toLowerCase().includes(term)) ||
        (tx.amount?.toString().includes(term))
      );
    }
    
    return filtered;
  }, [filteredTransactions, typeFilter, categoryFilter, paymentTypeFilter, searchTerm]);

  const totals = useMemo(() => {
    return filteredTransactions.reduce((acc, tx) => {
      const amount = Number(tx.amount) || 0;
      if (tx.type === 'income' && tx.category !== 'Transferência') acc.income += amount;
      else if (tx.type === 'expense' && tx.category !== 'Transferência') acc.expense += amount;
      return acc;
    }, { income: 0, expense: 0 });
  }, [filteredTransactions]);

  const previousPeriodTransactions = useMemo(() => {
    let start: Date;
    let end: Date;

    if (dateRange && dateRange.start && dateRange.end) {
      const currentStart = startOfDay(new Date(dateRange.start + 'T00:00:00'));
      const currentEnd = new Date(dateRange.end + 'T23:59:59');
      const duration = currentEnd.getTime() - currentStart.getTime();
      
      start = new Date(currentStart.getTime() - duration - 1000);
      end = new Date(currentEnd.getTime() - duration - 1000);
    } else {
      const prevMonth = subMonths(filterMonth, 1);
      start = startOfMonth(prevMonth);
      end = endOfMonth(prevMonth);
    }

    return transactions.filter(tx => {
      let dateToUse = tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date);
      if (tx.paymentType === 'credit' && tx.dueDate) {
        dateToUse = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
      }
      return isWithinInterval(dateToUse, { start, end }) && 
             (selectedAccountId === 'all' || tx.accountId === selectedAccountId);
    });
  }, [transactions, filterMonth, dateRange, selectedAccountId]);

  const previousTotals = useMemo(() => {
    return previousPeriodTransactions.reduce((acc, tx) => {
      const amount = Number(tx.amount) || 0;
      if (tx.type === 'income' && tx.category !== 'Transferência') acc.income += amount;
      else if (tx.type === 'expense' && tx.category !== 'Transferência') acc.expense += amount;
      return acc;
    }, { income: 0, expense: 0 });
  }, [previousPeriodTransactions]);

  const incomeTrend = useMemo(() => {
    if (previousTotals.income === 0) return totals.income > 0 ? '+100%' : '0%';
    const diff = ((totals.income - previousTotals.income) / previousTotals.income) * 100;
    if (Math.abs(diff) < 0.1) return '0%';
    return `${diff > 0 ? '+' : ''}${diff.toFixed(1)}%`;
  }, [totals.income, previousTotals.income]);

  const expenseTrend = useMemo(() => {
    if (previousTotals.expense === 0) return totals.expense > 0 ? '+100%' : '0%';
    const diff = ((totals.expense - previousTotals.expense) / previousTotals.expense) * 100;
    if (Math.abs(diff) < 0.1) return '0%';
    return `${diff > 0 ? '+' : ''}${diff.toFixed(1)}%`;
  }, [totals.expense, previousTotals.expense]);

  const balance = totals.income - totals.expense;
  const previousBalance = previousTotals.income - previousTotals.expense;
  
  const balanceTrend = useMemo(() => {
    if (previousBalance === 0) return balance > 0 ? '+100%' : '0%';
    const diff = ((balance - previousBalance) / Math.abs(previousBalance)) * 100;
    if (Math.abs(diff) < 0.1) return '0%';
    return `${diff > 0 ? '+' : ''}${diff.toFixed(1)}%`;
  }, [balance, previousBalance]);

  const handleQuickFilter = (type: string) => {
    const today = new Date();
    let start: Date;
    let end: Date = endOfDay(today);

    switch (type) {
      case 'today':
        start = startOfDay(today);
        break;
      case 'yesterday':
        start = startOfDay(subDays(today, 1));
        end = endOfDay(subDays(today, 1));
        break;
      case 'last7':
        start = startOfDay(subDays(today, 6));
        break;
      case 'last30':
        start = startOfDay(subDays(today, 29));
        break;
      case 'thisMonth':
        start = startOfMonth(today);
        end = endOfMonth(today);
        break;
      case 'lastMonth':
        const lastMonth = subMonths(today, 1);
        start = startOfMonth(lastMonth);
        end = endOfMonth(lastMonth);
        break;
      default:
        return;
    }

    setDateRange({
      start: format(start, 'yyyy-MM-dd'),
      end: format(end, 'yyyy-MM-dd')
    });
  };

  const handleExportCSV = () => {
    if (displayTransactions.length === 0) return;

    const headers = ['Data', 'Vencimento', 'Descrição', 'Categoria', 'Conta', 'Tipo', 'Valor', 'Status'];
    const rows = displayTransactions.map(tx => {
      const date = tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date);
      const dueDate = tx.dueDate ? (tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!)) : null;
      const account = accounts.find(a => a.id === tx.accountId)?.name || 'N/A';
      const type = tx.type === 'income' ? 'Receita' : tx.type === 'expense' ? 'Despesa' : 'Transferência';
      const status = isOpen(tx) ? 'Aberta' : (tx.type === 'income' ? 'Recebido' : 'Pago');
      
      return [
        format(date, 'dd/MM/yyyy'),
        dueDate ? format(dueDate, 'dd/MM/yyyy') : '-',
        tx.description || '-',
        tx.category,
        account,
        type,
        tx.amount.toString().replace('.', ','),
        status
      ];
    });

    const csvContent = [
      headers.join(';'),
      ...rows.map(row => row.join(';'))
    ].join('\n');

    const blob = new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `transacoes_${format(new Date(), 'yyyy-MM-dd_HHmm')}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const totalCurrentBalance = useMemo(() => {
    const today = startOfDay(new Date());
    return accounts
      .filter(acc => selectedAccountId === 'all' || acc.id === selectedAccountId)
      .reduce((sum, acc) => {
      let initialDate: Date;
      if (acc.initialBalanceDate instanceof Timestamp) {
        initialDate = acc.initialBalanceDate.toDate();
      } else if (acc.initialBalanceDate) {
        initialDate = new Date(acc.initialBalanceDate);
      } else {
        initialDate = new Date(0);
      }
      
      if (isNaN(initialDate.getTime())) initialDate = new Date(0);
      
      if (isBefore(today, startOfDay(initialDate)) && !isSameDay(today, initialDate)) return sum;

      let currentAccBalance = Number(acc.initialBalance) || 0;

      transactions.filter(tx => tx.accountId === acc.id).forEach(tx => {
        const txDate = effectiveBalanceDate(tx);
        if (!txDate) return;

        if (isAfter(startOfDay(txDate), startOfDay(initialDate)) || isSameDay(txDate, initialDate)) {
          if (isBefore(startOfDay(txDate), today) || isSameDay(txDate, today)) {
            const amount = Number(tx.amount) || 0;
            if (tx.type === 'income') currentAccBalance += amount;
            else currentAccBalance -= amount;
          }
        }
      });
      return sum + currentAccBalance;
    }, 0);
  }, [accounts, transactions, selectedAccountId]);

  const categoryData = useMemo(() => {
    const data: Record<string, { name: string, value: number, color: string }> = {};
    analysisTransactions
      .filter(t => t.type === 'expense' && t.category !== 'Transferência')
      .forEach(tx => {
        const processCategory = (catName: string, amount: number) => {
          let categoryName = catName;
          let categoryColor = '#64748b';

          const cat = allCategories.find(c => c.name === catName);
          // Orçamento compara na categoria lançada (subcategoria), como era o padrão.
          if (cat) {
            categoryColor = cat.color;
          }

          if (!data[categoryName]) {
            data[categoryName] = { name: categoryName, value: 0, color: categoryColor };
          }
          data[categoryName].value += amount;
        };

        if (tx.splits && tx.splits.length > 0) {
          tx.splits.forEach(split => {
            processCategory(split.category, Number(split.amount) || 0);
          });
        } else {
          processCategory(tx.category, Number(tx.amount) || 0);
        }
      });
    return Object.values(data).sort((a, b) => b.value - a.value);
  }, [analysisTransactions, allCategories]);

  const budgetProgress = useMemo(() => {
    const monthStr = format(filterMonth, 'yyyy-MM');
    const currentBudgets = displayedBudgets.filter(b => b.month === monthStr);
    
    return currentBudgets.map(budget => {
      const spent = categoryData.find(c => c.name === budget.category)?.value || 0;
      const percent = budget.amount > 0 ? (spent / budget.amount) * 100 : 0;
      const cat = allCategories.find(c => c.name === budget.category);
      
      return {
        ...budget,
        spent,
        percent,
        color: cat?.color || '#64748b'
      };
    });
  }, [displayedBudgets, categoryData, filterMonth, allCategories]);

  const dailyBalanceData = useMemo(
    () =>
      buildCashFlowSeries({
        accounts,
        transactions,
        filterMonth,
        selectedAccountId,
      }),
    [accounts, transactions, filterMonth, selectedAccountId]
  );

  const chartOffset = useMemo(() => {
    const values = dailyBalanceData.flatMap((i) =>
      [i.realized, i.forecast].filter((v): v is number => v !== null)
    );
    const dataMax = Math.max(...values);
    const dataMin = Math.min(...values);

    if (dataMax <= 0) return 0;
    if (dataMin >= 0) return 1;

    return dataMax / (dataMax - dataMin);
  }, [dailyBalanceData]);

  // Reconciliação do documento resumo: reconstrói do conjunto
  // completo quando ele não existe, quando uma escrita não pôde
  // aplicar delta (conta mexida, resumo ausente) ou na sincronização
  // completa periódica/manual. Só com transações e contas confirmadas
  // pelo servidor — reconstruir de cache velho gravaria resumo errado.
  // A gravação é transacional com checagem de revision: delta de
  // outra escrita/aba no meio aborta a reconstrução (ela tenta de
  // novo) em vez de sobrescrever o incremento.
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const uid = user.uid;
    if (summaryLoadedUid !== uid || accountsServerReadyUid !== uid) return;
    if (txSync.status !== 'synced') return;
    if (userSummary && !summaryDirtyRef.current) return;
    if (summaryRebuildInFlightRef.current) return;
    const dirtyGenerationAtStart = summaryDirtyGenerationRef.current;
    const expected = buildUserSummary(uid, accounts, transactions, (userSummary?.revision ?? 0) + 1);
    if (userSummary && userSummaryMatches(userSummary, expected)) {
      if (summaryDirtyGenerationRef.current === dirtyGenerationAtStart) {
        summaryDirtyRef.current = false;
      }
      return;
    }
    summaryRebuildInFlightRef.current = true;
    const baseRevision = userSummary?.revision ?? 0;
    void (async () => {
      try {
        await runTransaction(db, async (tx) => {
          const ref = doc(db, USER_SUMMARY_COLLECTION, uid);
          const snap = await tx.get(ref);
          const current = snap.exists() ? parseUserSummary(snap.data(), uid) : null;
          if ((current?.revision ?? 0) !== baseRevision) {
            throw new Error('summary-changed');
          }
          tx.set(ref, {
            ...expected,
            updatedAt: serverTimestamp(),
            reconciledAt: serverTimestamp(),
          });
        });
        if (summaryDirtyGenerationRef.current === dirtyGenerationAtStart) {
          summaryDirtyRef.current = false;
        }
        userSummaryRef.current = expected;
        setUserSummary(expected);
        recordUsage({ writes: 1 });
      } catch (error) {
        if ((error as Error)?.message !== 'summary-changed') {
          console.warn('[summary] falha ao reconciliar documento resumo:', error);
        }
        // Mantém dirty: próxima sincronização/escrita tenta de novo.
      } finally {
        summaryRebuildInFlightRef.current = false;
        // Dirty que chegou em voo: o efeito rodou e saiu pelo guarda
        // in-flight; sem novo nonce ninguém reconferia.
        if (summaryDirtyRef.current && summaryDirtyGenerationRef.current !== dirtyGenerationAtStart) {
          setSummaryDirtyNonce((n) => n + 1);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, isAuthReady, summaryLoadedUid, accountsServerReadyUid, txSync.status, userSummary, accounts, transactions, summaryDirtyNonce]);

  interface TxWriteOp {
    id: string;
    kind: 'set' | 'update' | 'tombstone';
    data?: Record<string, unknown>;
    before?: Transaction | null;
    after?: Record<string, unknown> | Transaction | null;
  }

  const newTransactionId = () => doc(collection(db, 'transactions')).id;

  /**
   * Único caminho de escrita de transações do cliente: carimba
   * `updatedAt` (serverTimestamp, watermark), exclusão vira tombstone
   * e o documento resumo recebe o delta no MESMO lote (increment).
   * Lotes de até 399 transações + 1 resumo (teto de 500 do batch).
   * Sem resumo ainda, marca dirty para reconciliar depois que o
   * listener confirmar o novo conjunto.
   */
  const commitTransactionWrites = async (ops: TxWriteOp[]) => {
    if (!user || ops.length === 0) return;
    const uid = user.uid;
    let summaryDeltaPending = false;
    for (let i = 0; i < ops.length; i += 399) {
      const chunk = ops.slice(i, i + 399);
      const batch = writeBatch(db);
      for (const op of chunk) {
        const ref = doc(db, 'transactions', op.id);
        if (op.kind === 'tombstone') {
          batch.update(ref, {
            deletedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else if (op.kind === 'set') {
          batch.set(ref, {
            ...(op.data ?? {}),
            deletedAt: null,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.update(ref, {
            ...(op.data ?? {}),
            deletedAt: null,
            updatedAt: serverTimestamp(),
          });
        }
      }
      const delta = summaryDelta(
        chunk.map((op) => op.before).filter((tx): tx is Transaction => Boolean(tx)),
        chunk
          .map((op) => op.after)
          .filter((tx): tx is Record<string, unknown> => Boolean(tx)) as unknown as Transaction[]
      );
      let summaryWrites = 0;
      if (delta.length > 0) {
        if (userSummaryRef.current) {
          batch.set(
            doc(db, USER_SUMMARY_COLLECTION, uid),
            {
              userId: uid,
              version: USER_SUMMARY_VERSION,
              revision: increment(1),
              updatedAt: serverTimestamp(),
              ...summaryDeltaPayload(delta, increment),
            },
            { merge: true }
          );
          summaryWrites = 1;
        } else {
          summaryDeltaPending = true;
        }
      }
      await batch.commit();
      recordUsage({ writes: chunk.length + summaryWrites });
    }
    if (summaryDeltaPending) markSummaryDirty();
  };

  const handleAddTransaction = async (data: TransactionFormData) => {
    if (!user) return;
    try {
      const { installments, isRecurring, recurringMonths, frequency, toAccountId, isPaid: formIsPaid, paidAt: formPaidAt, ...baseData } = data;
      const numInstallments = parseInt(String(installments)) || 1;
      const numRecurring = isRecurring ? (parseInt(String(recurringMonths)) || 12) : 1;
      const totalIterations = Math.max(numInstallments, numRecurring);
      
      const groupId = totalIterations > 1 ? (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15)) : undefined;
      const writeOps: TxWriteOp[] = [];
      const purchaseDate = parseISO(data.date);
      if (isNaN(purchaseDate.getTime())) throw new Error("Data de compra inválida");
      
      const account = accounts.find(a => a.id === data.accountId);
      const totalAmount = baseData.amount;
      const installmentAmount = numInstallments > 1 ? Math.floor((totalAmount / numInstallments) * 100) / 100 : totalAmount;
      const remainder = numInstallments > 1 ? Math.round((totalAmount - (installmentAmount * numInstallments)) * 100) / 100 : 0;

      for (let i = 0; i < totalIterations; i++) {
        let currentDate: Date;
        
        if (isRecurring) {
          if (frequency === 'weekly') {
            currentDate = addWeeks(purchaseDate, i);
          } else if (frequency === 'yearly') {
            currentDate = addYears(purchaseDate, i);
          } else {
            currentDate = addMonths(purchaseDate, i);
          }
        } else {
          currentDate = purchaseDate;
        }
        
        let dueDate = currentDate;
        if (data.paymentType !== 'credit' && data.dueDate) {
          const parsedDueDate = parseISO(data.dueDate);
          if (!isNaN(parsedDueDate.getTime())) {
            const offset = startOfDay(parsedDueDate).getTime() - startOfDay(purchaseDate).getTime();
            dueDate = new Date(startOfDay(currentDate).getTime() + offset);
          }
        }
        if (data.paymentType === 'credit') {
          if (i === 0 && data.dueDate) {
            const parsedDueDate = parseISO(data.dueDate);
            if (!isNaN(parsedDueDate.getTime())) {
              dueDate = parsedDueDate;
            }
          } else if ((account?.type === 'credit' || account?.type === 'hybrid') && account.closingDay && account.dueDay) {
            const baseDateForDueDate = addMonths(purchaseDate, i);
            dueDate = calculateDueDate(baseDateForDueDate, account.closingDay, account.dueDay);
          }
        }

        let currentAmount = installmentAmount;
        if (i === 0 && numInstallments > 1) {
          currentAmount = Math.round((installmentAmount + remainder) * 100) / 100;
        }

        // Calculate proportional splits if they exist
        let currentSplits = null;
        if (data.splits && data.splits.length > 0) {
          const totalAmount = data.amount;
          currentSplits = data.splits.map((split) => ({
            category: split.category,
            amount: Math.round((currentAmount * (split.amount / totalAmount)) * 100) / 100
          }));
          
          // Adjust last split for rounding errors
          const splitsSum = currentSplits.reduce((sum: number, s) => sum + s.amount, 0);
          const diff = Math.round((currentAmount - splitsSum) * 100) / 100;
          if (diff !== 0 && currentSplits.length > 0) {
            currentSplits[currentSplits.length - 1].amount = Math.round((currentSplits[currentSplits.length - 1].amount + diff) * 100) / 100;
          }
        }

        // Marcação pago/aberta: explícita do formulário vale para a
        // primeira ocorrência; as seguintes seguem o nascimento
        // inteligente pela própria data/vencimento.
        const paidDefault = defaultPaidForNewTx({
          type: data.type,
          paymentType: data.paymentType,
          category: baseData.category,
          date: currentDate,
          dueDate,
          invoiceAccountId: data.invoiceAccountId,
        });
        const explicitPaid = i === 0 && formIsPaid !== undefined ? formIsPaid : undefined;
        const bornPaid = explicitPaid ?? paidDefault.isPaid;
        const bornPaidAt = bornPaid
          ? (explicitPaid && formPaidAt && !isNaN(parseISO(formPaidAt).getTime())
              ? parseISO(formPaidAt)
              : paidDefault.paidAt ?? currentDate)
          : null;
        const paidFields = appliesToPaidStatus({
          type: data.type,
          paymentType: data.paymentType,
          category: baseData.category,
          date: currentDate,
          invoiceAccountId: data.invoiceAccountId,
        })
          ? { isPaid: bornPaid, paidAt: bornPaidAt ? Timestamp.fromDate(bornPaidAt) : null }
          : {};

        if (data.type === 'transfer') {
          const transferGroupId = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15);
          
          // 1. Create Expense (Source)
          const sourceData: TransactionPayload = {
            ...baseData,
            amount: currentAmount,
            type: 'expense',
            userId: user.uid,
            createdAt: Timestamp.now(),
            date: Timestamp.fromDate(currentDate),
            dueDate: Timestamp.fromDate(dueDate),
            groupId: totalIterations > 1 ? groupId : transferGroupId,
            isPaid: true,
            paidAt: Timestamp.fromDate(currentDate),
            description: baseData.description || `Transferência para ${accounts.find(a => a.id === toAccountId)?.name}`
          };
          if (isRecurring) {
            sourceData.isRecurring = true;
            sourceData.frequency = frequency;
          }
          writeOps.push({ id: newTransactionId(), kind: 'set', data: sourceData as Record<string, unknown>, after: sourceData as Record<string, unknown> });

          // 2. Create Income (Destination)
          const destData: TransactionPayload = {
            ...baseData,
            amount: currentAmount,
            type: 'income',
            accountId: toAccountId,
            userId: user.uid,
            createdAt: Timestamp.now(),
            date: Timestamp.fromDate(currentDate),
            dueDate: Timestamp.fromDate(dueDate),
            groupId: totalIterations > 1 ? groupId : transferGroupId,
            isPaid: true,
            paidAt: Timestamp.fromDate(currentDate),
            description: baseData.description || `Transferência de ${accounts.find(a => a.id === baseData.accountId)?.name}`
          };
          if (isRecurring) {
            destData.isRecurring = true;
            destData.frequency = frequency;
          }
          writeOps.push({ id: newTransactionId(), kind: 'set', data: destData as Record<string, unknown>, after: destData as Record<string, unknown> });
        } else {
          const transactionData: TransactionPayload = {
            ...baseData,
            amount: currentAmount,
            userId: user.uid,
            createdAt: Timestamp.now(),
            date: Timestamp.fromDate(currentDate),
            dueDate: Timestamp.fromDate(dueDate),
            splits: currentSplits,
            ...paidFields
          };

          if (numInstallments > 1) {
            transactionData.installment = i + 1;
            transactionData.totalInstallments = numInstallments;
            transactionData.groupId = groupId;
          } else if (isRecurring) {
            transactionData.isRecurring = true;
            transactionData.frequency = frequency;
            transactionData.groupId = groupId;
          }

          writeOps.push({ id: newTransactionId(), kind: 'set', data: transactionData as Record<string, unknown>, after: transactionData as Record<string, unknown> });
        }
      }
      await commitTransactionWrites(writeOps);
      // Aprende a categoria para futuras sugestões (manual e importação)
      if (baseData.description && baseData.category) {
        handleLearnCategory(baseData.description, baseData.category).catch(() => {});
      }
      setShowAddModal(false);
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'transactions');
      return false;
    }
  };

  const handleAddAccount = async (data: AccountInput) => {
    if (!user) return;
    try {
      if (data.isFavorite) {
        // Unset other favorites
        const batch = writeBatch(db);
        accounts.forEach(acc => {
          if (acc.isFavorite) {
            batch.update(doc(db, 'accounts', acc.id), { isFavorite: false, updatedAt: serverTimestamp() });
          }
        });
        const newDocRef = doc(collection(db, 'accounts'));
        batch.set(newDocRef, {
          ...data,
          userId: user.uid,
          createdAt: Timestamp.now(),
          updatedAt: serverTimestamp()
        });
        await batch.commit();
      } else {
        await addDoc(collection(db, 'accounts'), {
          ...data,
          userId: user.uid,
          createdAt: Timestamp.now(),
          updatedAt: serverTimestamp()
        });
      }
      markSummaryDirty();
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'accounts');
    }
  };

  const handleUpdateAccount = async (id: string, data: Partial<Account>) => {
    if (!user) return;
    try {
      if (data.isFavorite) {
        // Unset other favorites
        const batch = writeBatch(db);
        accounts.forEach(acc => {
          if (acc.id !== id && acc.isFavorite) {
            batch.update(doc(db, 'accounts', acc.id), { isFavorite: false, updatedAt: serverTimestamp() });
          }
        });
        batch.update(doc(db, 'accounts', id), {
          ...data,
          updatedAt: serverTimestamp()
        });
        await batch.commit();
      } else {
        await updateDoc(doc(db, 'accounts', id), {
          ...data,
          updatedAt: serverTimestamp()
        });
      }
      markSummaryDirty();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `accounts/${id}`);
    }
  };

  /**
   * Importa transações extraídas de uma fatura de cartão de crédito (PDF).
   *
   * - Deduplica por groupId (parceladas) e por data+descrição+valor (avulsas).
   * - Estornos viram 'income'.
   * - Quando a compra é parcelada e a fatura traz a parcela N de M, as parcelas
   *   seguintes (N+1 ... M) são criadas automaticamente nos meses seguintes,
   *   no mesmo grupo, para que a próxima fatura reconheça e não duplique.
   *
   * @returns resumo da importação (importados, ignorados, parcelas futuras criadas)
   */
  const handleImportFatura = async (
    extractedTransactions: FaturaTransaction[],
    selectedAccountId?: string,
    options: {
      createFutureInstallments?: boolean;
      /** Vencimento da fatura importada (YYYY-MM-DD) — define em qual fatura os lançamentos entram */
      invoiceDueDate?: string;
      /** Fim do período da fatura (fallback quando o vencimento não vem no PDF) */
      statementPeriodEnd?: string;
    } = {}
  ): Promise<{ imported: number; skipped: number; futureInstallments: number; skippedTransactions?: FaturaTransaction[]; futureInstallmentsList?: Array<{ description: string; amount: number; installment: number; totalInstallments: number; dueDate: string }>; dedupTruncated?: boolean }> => {
    if (!user) throw new Error('Sessão expirada. Faça login novamente.');

    const accountId = selectedAccountId || accounts.find(acc => acc.type === 'credit' || acc.type === 'hybrid')?.id || accounts[0]?.id;
    if (!accountId) throw new Error('Nenhuma conta encontrada para vincular as transações.');

    const creditAccount = accounts.find(acc => acc.id === accountId);
    const createFuture = options.createFutureInstallments !== false;

    // 🔒 Deduplicação SEM scan total: antes lia TODAS as transações do
    // usuário a cada importação. Agora une (a) o estado já carregado no
    // app (zero leituras; cobre legado/manual sem groupId) com
    // (b) consultas alvo no servidor — parceladas pelo groupId
    // determinístico e avulsas pela janela de datas SÓ das avulsas —
    // para não depender do timing do onSnapshot se a importação
    // anterior acabou de gravar as parcelas futuras. As consultas alvo
    // paginam por cursor dentro de um orçamento SOMADO de leituras
    // (dedupPlan.readBudget): groupId genérico ou janela movimentada
    // não vira leitura sem teto. Estourar o orçamento ou falhar uma
    // consulta (ex.: índice ainda não publicado) degrada para o estado
    // local + o que já foi lido, com `dedupTruncated` no resumo —
    // bloquear a importação para sempre numa conta movimentada seria
    // pior que o risco residual (o estado local é o conjunto completo).
    const existingGroups = new Map<string, number[]>();
    const existingByDate = new Map<string, boolean>();
    transactions.forEach((tx) => addExistingForDedup(existingGroups, existingByDate, tx));
    const dedupPlan = buildFaturaDedupQueryPlan(extractedTransactions);
    const dedupBaseQueries: Array<ReturnType<typeof query>> = [];
    for (const chunk of dedupPlan.groupIdChunks) {
      dedupBaseQueries.push(
        query(
          collection(db, 'transactions'),
          where('userId', '==', user.uid),
          where('groupId', 'in', chunk),
          orderBy('__name__')
        )
      );
    }
    if (dedupPlan.dateWindow) {
      dedupBaseQueries.push(
        query(
          collection(db, 'transactions'),
          where('userId', '==', user.uid),
          where('accountId', '==', accountId),
          where('date', '>=', Timestamp.fromDate(startOfDay(parseISO(dedupPlan.dateWindow.start)))),
          where('date', '<', Timestamp.fromDate(addDays(startOfDay(parseISO(dedupPlan.dateWindow.end)), 1))),
          orderBy('date'),
          orderBy('__name__')
        )
      );
    }
    let dedupScanned = 0;
    let dedupReads = 0;
    let dedupTruncated = false;
    for (const baseQuery of dedupBaseQueries) {
      let cursor: Awaited<ReturnType<typeof getDocs>>['docs'][number] | null = null;
      for (;;) {
        const pageSize = nextFaturaDedupPageSize(
          dedupReads,
          dedupPlan.readBudget,
          dedupPlan.pageSize
        );
        if (pageSize === 0) {
          // Orçamento esgotado com consulta ainda por fazer: a dedup
          // do servidor ficou parcial (o estado local segue valendo).
          dedupTruncated = true;
          break;
        }
        let page: Awaited<ReturnType<typeof getDocs>>;
        try {
          page = await getDocs(
            cursor
              ? query(baseQuery, startAfter(cursor), limit(pageSize))
              : query(baseQuery, limit(pageSize))
          );
        } catch (error) {
          console.warn('[dedup] consulta alvo falhou, seguindo com o estado local:', error);
          dedupTruncated = true;
          break;
        }
        dedupReads += Math.max(1, page.size);
        dedupScanned += page.size;
        page.forEach((docSnap) => {
          addExistingForDedup(
            existingGroups,
            existingByDate,
            docSnap.data() as Transaction & { installmentTotal?: number }
          );
        });
        if (page.size < pageSize) break;
        // Página cheia exatamente no teto: pode haver mais documentos
        // além do orçamento — marca truncado sem gastar outra leitura
        // para confirmar.
        if (dedupReads >= dedupPlan.readBudget) {
          dedupTruncated = true;
          break;
        }
        cursor = page.docs[page.docs.length - 1];
      }
    }
    if (dedupReads > 0) recordUsage({ reads: dedupReads });
    if (dedupTruncated) {
      console.warn(
        `[dedup] orçamento de ${dedupPlan.readBudget} leituras atingido ou consulta alvo falhou; ` +
          'dedup seguiu com o estado local + documentos já lidos.'
      );
    }

    const { newTransactions, skipped } = filterDuplicates(extractedTransactions, existingGroups, existingByDate);
    if (newTransactions.length === 0) {
      return {
        imported: 0,
        skipped: skipped.length,
        futureInstallments: 0,
        skippedTransactions: skipped,
        futureInstallmentsList: [],
        dedupTruncated,
      };
    }

    const colRef = collection(db, 'transactions');
    const payloads: TransactionPayload[] = [];
    let futureInstallments = 0;
    const futureInstallmentsList: Array<{ description: string; amount: number; installment: number; totalInstallments: number; dueDate: string }> = [];

    const hasClosingInfo = !!creditAccount &&
      (creditAccount.type === 'credit' || creditAccount.type === 'hybrid') &&
      !!creditAccount.closingDay && !!creditAccount.dueDay;

    // Fallback: estima o vencimento pelo fechamento do cartão quando o PDF não traz a data.
    const estimateDueDate = hasClosingInfo
      ? (base: Date) =>
          calculateDueDate(base, creditAccount!.closingDay!, creditAccount!.dueDay!)
      : undefined;

    newTransactions.forEach((tx) => {
      const isRefund = tx.type === 'refund';
      const schedule = buildFaturaSchedule(tx, {
        invoiceDueDate: options.invoiceDueDate,
        createFutureInstallments: createFuture,
        estimateDueDate,
      });

      const base: TransactionPayload = {
        accountId,
        amount: Math.abs(Number(tx.amount) || 0),
        type: isRefund ? 'income' : 'expense',
        paymentType: 'credit',
        category: isRefund ? 'Outros' : (tx.category || 'Outros'),
        description: String(tx.description || 'Importado'),
        userId: user.uid,
        createdAt: Timestamp.now(),
      };

      if (schedule.hasInstallment) {
        base.groupId = hashGroupId(tx);
        base.totalInstallments = schedule.current.totalInstallments;
        base.installment = schedule.current.installment;
      }

      payloads.push({
        ...base,
        date: Timestamp.fromDate(schedule.current.date),
        dueDate: Timestamp.fromDate(schedule.current.dueDate),
      });

      // 📅 Parcelas futuras: cria N+1 ... M nas faturas seguintes
      schedule.future.forEach((entry) => {
        payloads.push({
          ...base,
          installment: entry.installment,
          date: Timestamp.fromDate(entry.date),
          dueDate: Timestamp.fromDate(entry.dueDate),
        });
        futureInstallments++;
        futureInstallmentsList.push({
          description: base.description!,
          amount: base.amount!,
          installment: entry.installment!,
          totalInstallments: base.totalInstallments!,
          dueDate: entry.dueDate.toISOString().slice(0, 10),
        });
      });
    });

    // Lotes via commitTransactionWrites: updatedAt de watermark +
    // delta do documento resumo no mesmo lote.
    try {
      await commitTransactionWrites(
        payloads.map((payload) => ({
          id: doc(colRef).id,
          kind: 'set' as const,
          data: payload as Record<string, unknown>,
          after: payload as Record<string, unknown>,
        }))
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'transactions');
      throw new Error('Não foi possível salvar os lançamentos no banco. Tente novamente.');
    }

    return {
      imported: newTransactions.length,
      skipped: skipped.length,
      futureInstallments,
      skippedTransactions: skipped,
      futureInstallmentsList,
      dedupTruncated,
    };
  };
  const handleDeleteAccount = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'accounts', id));
      markSummaryDirty();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `accounts/${id}`);
    }
  };

  const handleUpdateTransaction = async (data: TransactionFormData) => {
    if (!user || !editingTransaction) return;
    try {
      const { installments, updateFuture, isPaid: formIsPaid, paidAt: formPaidAt, ...baseData } = data;
      const account = accounts.find(a => a.id === data.accountId);
      const purchaseDate = parseISO(data.date);

      // Marcação pago/aberta editada no formulário (só débito marcável).
      const paidUpdate: TransactionPayload = {};
      if (formIsPaid !== undefined && appliesToPaidStatus({
        type: data.type,
        paymentType: data.paymentType,
        category: data.category,
        date: purchaseDate,
        invoiceAccountId: data.invoiceAccountId,
      })) {
        paidUpdate.isPaid = formIsPaid;
        paidUpdate.paidAt = formIsPaid
          ? Timestamp.fromDate(formPaidAt && !isNaN(parseISO(formPaidAt).getTime()) ? parseISO(formPaidAt) : purchaseDate)
          : null;
      }

      let dueDate = purchaseDate;
      if (data.paymentType !== 'credit' && data.dueDate) {
        const parsedDueDate = parseISO(data.dueDate);
        if (!isNaN(parsedDueDate.getTime())) dueDate = parsedDueDate;
      }
      if (data.paymentType === 'credit') {
        if (data.dueDate) {
          dueDate = parseISO(data.dueDate);
        } else if ((account?.type === 'credit' || account?.type === 'hybrid') && account.closingDay && account.dueDay) {
          dueDate = calculateDueDate(purchaseDate, account.closingDay, account.dueDay);
        }
      }

      if (updateFuture && editingTransaction.groupId) {
        const writeOps: TxWriteOp[] = [];
        const currentTxDate = editingTransaction.date instanceof Timestamp 
          ? editingTransaction.date.toDate() 
          : (typeof editingTransaction.date === 'string' ? parseISO(editingTransaction.date) : new Date(editingTransaction.date));
        
        // Use startOfDay for offset to avoid time drift issues
        const offset = startOfDay(purchaseDate).getTime() - startOfDay(currentTxDate).getTime();
        const dateChanged = offset !== 0;

        // Find all transactions in the group that are on or after the current one's date
        const futureTransactions = transactions.filter(tx => {
          const txDate = tx.date instanceof Timestamp 
            ? tx.date.toDate() 
            : (typeof tx.date === 'string' ? parseISO(tx.date) : new Date(tx.date));
          
          return tx.groupId === editingTransaction.groupId && 
                 txDate >= currentTxDate;
        });

        // Identify what changed in the form compared to the editing transaction
        const changes: TransactionPayload = {};
        if (Number(data.amount) !== Number(editingTransaction.amount)) changes.amount = Number(data.amount);
        if (data.category !== editingTransaction.category) changes.category = data.category;
      // Aprende a correção de categoria para futuras importações
      if (data.category && data.category !== editingTransaction.category && editingTransaction.description) {
        handleLearnCategory(editingTransaction.description, data.category).catch(() => {});
      }
        if (data.description !== editingTransaction.description) changes.description = data.description;
        if (data.accountId !== editingTransaction.accountId) changes.accountId = data.accountId;
        if (data.paymentType !== editingTransaction.paymentType) changes.paymentType = data.paymentType;
        if (data.type !== editingTransaction.type) changes.type = data.type;
        if (data.isRecurring !== editingTransaction.isRecurring) changes.isRecurring = data.isRecurring;
        if (data.frequency !== editingTransaction.frequency) changes.frequency = data.frequency;

        futureTransactions.forEach(tx => {
          const isCurrent = tx.id === editingTransaction.id;
          const updateData: TransactionPayload = { ...changes };

          const txOriginalDate = tx.date instanceof Timestamp 
            ? tx.date.toDate() 
            : (typeof tx.date === 'string' ? parseISO(tx.date) : new Date(tx.date));
          
          // Handle Date
          let newTxDate = txOriginalDate;
          if (dateChanged) {
            newTxDate = new Date(txOriginalDate.getTime() + offset);
            updateData.date = Timestamp.fromDate(newTxDate);
          } else if (isCurrent) {
            updateData.date = Timestamp.fromDate(purchaseDate);
          }

          if (isCurrent) Object.assign(updateData, paidUpdate);

          // Handle Due Date
          if (isCurrent) {
            updateData.dueDate = Timestamp.fromDate(dueDate);
          } else {
            // For future transactions
            if (data.paymentType === 'credit') {
              const accountChanged = data.accountId !== editingTransaction.accountId;
              
              if (dateChanged || accountChanged) {
                if ((account?.type === 'credit' || account?.type === 'hybrid') && account.closingDay && account.dueDay) {
                  const newTxDueDate = calculateDueDate(newTxDate, account.closingDay, account.dueDay);
                  updateData.dueDate = Timestamp.fromDate(newTxDueDate);
                } else if (tx.dueDate && dateChanged) {
                  const txOriginalDueDate = tx.dueDate instanceof Timestamp 
                    ? tx.dueDate.toDate() 
                    : (typeof tx.dueDate === 'string' ? parseISO(tx.dueDate) : new Date(tx.dueDate!));
                  const newTxDueDate = new Date(txOriginalDueDate.getTime() + offset);
                  updateData.dueDate = Timestamp.fromDate(newTxDueDate);
                }
              }
            } else if (dateChanged) {
              const txOriginalDueDate = tx.dueDate instanceof Timestamp
                ? tx.dueDate.toDate()
                : (typeof tx.dueDate === 'string' ? parseISO(tx.dueDate) : tx.dueDate ? new Date(tx.dueDate) : txOriginalDate);
              updateData.dueDate = Timestamp.fromDate(new Date(txOriginalDueDate.getTime() + offset));
            }
          }

          // Handle Splits
          if (data.splits && data.splits.length > 0) {
            const txAmount = updateData.amount || tx.amount;
            const totalAmount = data.amount;
            updateData.splits = data.splits.map((split) => ({
              category: split.category,
              amount: Math.round((txAmount * (split.amount / totalAmount)) * 100) / 100
            }));
            
            // Adjust last split for rounding errors
            const splitsSum = updateData.splits.reduce((sum: number, s) => sum + s.amount, 0);
            const diff = Math.round((txAmount - splitsSum) * 100) / 100;
            if (diff !== 0 && updateData.splits.length > 0) {
              updateData.splits[updateData.splits.length - 1].amount = Math.round((updateData.splits[updateData.splits.length - 1].amount + diff) * 100) / 100;
            }
          } else if (editingTransaction.splits && (!data.splits || data.splits.length === 0)) {
            updateData.splits = null;
          }

          if (Object.keys(updateData).length > 0) {
            writeOps.push({
              id: tx.id,
              kind: 'update',
              data: updateData as Record<string, unknown>,
              before: tx,
              after: { ...tx, ...updateData } as Record<string, unknown>,
            });
          }
        });

        await commitTransactionWrites(writeOps);
        setToast({ message: `${futureTransactions.length} transações atualizadas com sucesso!`, type: 'success' });
      } else {
        const updateData = {
          ...baseData,
          ...paidUpdate,
          date: Timestamp.fromDate(purchaseDate),
          dueDate: Timestamp.fromDate(dueDate),
          splits: data.splits || null
        };
        await commitTransactionWrites([{
          id: editingTransaction.id,
          kind: 'update',
          data: updateData as Record<string, unknown>,
          before: editingTransaction,
          after: { ...editingTransaction, ...updateData } as Record<string, unknown>,
        }]);
        setToast({ message: "Transação atualizada com sucesso!", type: 'success' });
      }
      setEditingTransaction(null);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `transactions/${editingTransaction.id}`);
      setToast({ message: "Erro ao atualizar transação.", type: 'error' });
    }
  };

  /** Guarda o documento exatamente como estava, para poder recriar no "Desfazer". */
  const snapshotForUndo = (tx: Transaction) => {
    const { id, ...data } = tx;
    return { id, data };
  };

  /** Restaura tombstones preservando o mesmo ID (deletedAt volta a null). */
  const restoreTransactions = async (docs: Array<{ id: string; data: Omit<Transaction, 'id'> }>) => {
    if (docs.length === 0) return;
    try {
      await commitTransactionWrites(
        docs.map((d) => ({
          id: d.id,
          kind: 'set' as const,
          data: d.data as unknown as Record<string, unknown>,
          after: d.data as unknown as Record<string, unknown>,
        }))
      );
      setToast({
        message: docs.length > 1 ? `${docs.length} transações restauradas!` : 'Transação restaurada!',
        type: 'success',
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'transactions-undo');
      setToast({ message: 'Não foi possível desfazer a exclusão.', type: 'error' });
    }
  };

  /** Toast de exclusão com botão "Desfazer". */
  const toastDeleted = (message: string, docs: Array<{ id: string; data: Omit<Transaction, 'id'> }>) => {
    setToast({
      message,
      type: 'success',
      action: {
        label: 'Desfazer',
        onClick: () => {
          setToast(null);
          restoreTransactions(docs);
        },
      },
    });
  };

  /**
   * Registra pagamento (antecipação parcial/total) de uma fatura como
   * transferência da conta de origem para a conta do cartão, com vínculo
   * explícito (invoiceAccountId/invoiceDueDate) nas duas pernas. Baixa o
   * saldo da conta que pagou e não conta como despesa nova.
   */
  const handleRegisterInvoicePayment = async (payment: {
    cardAccountId: string;
    invoiceDueDate: string;
    amount: number;
    date: string;
    sourceAccountId: string;
  }) => {
    const card = accounts.find(a => a.id === payment.cardAccountId);
    const dueLabel = format(parseISO(payment.invoiceDueDate), 'dd/MM/yyyy');
    const ok = await handleAddTransaction({
      amount: payment.amount,
      type: 'transfer',
      paymentType: 'debit',
      category: 'Transferência',
      description: `Pagamento fatura ${card?.name || 'cartão'} · vence ${dueLabel}`,
      accountId: payment.sourceAccountId,
      toAccountId: payment.cardAccountId,
      installments: 1,
      date: payment.date,
      invoiceAccountId: payment.cardAccountId,
      invoiceDueDate: payment.invoiceDueDate,
    });
    if (ok) setToast({ message: 'Pagamento da fatura registrado!', type: 'success' });
  };

  /** Exclui um pagamento de fatura: apaga as duas pernas da transferência. */
  const handleDeleteInvoicePayment = async (paymentTx: Transaction) => {
    const legs = paymentTx.groupId
      ? transactions.filter(t => t.groupId === paymentTx.groupId)
      : [paymentTx];
    try {
      const snapshots = legs.map(snapshotForUndo);
      await commitTransactionWrites(
        legs.map((t) => ({ id: t.id, kind: 'tombstone' as const, before: t }))
      );
      toastDeleted('Pagamento da fatura excluído.', snapshots);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'transactions-invoice-payment');
    }
  };

  /** Marca cobrança aberta como paga/recebida (hoje) ou reabre. */
  const handleTogglePaid = async (tx: Transaction) => {
    try {
      if (isOpen(tx)) {
        const updateData = {
          isPaid: true,
          paidAt: Timestamp.fromDate(startOfDay(new Date())),
        };
        await commitTransactionWrites([{
          id: tx.id, kind: 'update', data: updateData, before: tx,
          after: { ...tx, ...updateData } as Record<string, unknown>,
        }]);
        setToast({ message: tx.type === 'income' ? 'Marcado como recebido!' : 'Marcado como pago!', type: 'success' });
      } else {
        const updateData = { isPaid: false, paidAt: null };
        await commitTransactionWrites([{
          id: tx.id, kind: 'update', data: updateData, before: tx,
          after: { ...tx, ...updateData } as Record<string, unknown>,
        }]);
        setToast({ message: 'Cobrança reaberta.', type: 'success' });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `transactions/${tx.id}`);
    }
  };

  const handleDeleteTransaction = async (id: string) => {
    const tx = transactions.find(t => t.id === id);
    if (tx?.groupId) {
      setTransactionToDelete(tx);
    } else if (tx) {
      try {
        const snapshot = snapshotForUndo(tx);
        await commitTransactionWrites([{ id, kind: 'tombstone', before: tx }]);
        toastDeleted('Transação excluída.', [snapshot]);
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `transactions/${id}`);
      }
    }
  };

  const handleAddCategory = async (data: CategoryInput) => {
    if (!user) return;
    try {
      await addDoc(collection(db, 'categories'), {
        ...data,
        userId: user.uid
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'categories');
    }
  };

  const handleResetData = async () => {
    if (!user) return;
    setIsResetting(true);
    try {
      await commitTransactionWrites(
        transactions.map((tx) => ({ id: tx.id, kind: 'tombstone' as const, before: tx }))
      );
      setShowResetModal(false);
      setShowSettingsModal(false);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'transactions-batch');
    } finally {
      setIsResetting(false);
    }
  };

  const handleUpdateProfile = async (data: UserProfileUpdate) => {
    if (!user) return;
    try {
      await updateDoc(doc(db, 'users', user.uid), {
        ...data,
        updatedAt: Timestamp.now()
      });
      setToast({ message: "Configurações salvas com sucesso!", type: 'success' });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
      setToast({ message: "Erro ao salvar configurações.", type: 'error' });
    }
  };

  const handleUpdateCategory = async (id: string, data: Partial<CategoryInput>) => {
    if (!user) return;
    try {
      await updateDoc(doc(db, 'categories', id), data);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `categories/${id}`);
    }
  };

  const handleDeleteCategory = async (id: string) => {
    try {
      const batch = writeBatch(db);
      
      // Clear parentId for subcategories
      const subcategories = customCategories.filter(c => c.parentId === id);
      subcategories.forEach(sub => {
        batch.update(doc(db, 'categories', sub.id), { parentId: null });
      });
      
      // Delete the category
      batch.delete(doc(db, 'categories', id));
      
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `categories/${id}`);
    }
  };

  if (loading) {
    return (
      <div className={cn("flex items-center justify-center min-h-screen bg-slate-50 dark:bg-slate-950", theme === 'dark' && 'dark')}>
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-indigo-600"></div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className={theme === 'dark' ? 'dark' : ''}>
        <LoginView onLogin={signInWithGoogle} />
      </div>
    );
  }

  if (isAuthorized === false) {
    return (
      <div className={theme === 'dark' ? 'dark' : ''}>
        <AccessDeniedView onLogout={() => void handleLogout()} userEmail={user.email || ''} />
      </div>
    );
  }

  return (
    <div className={cn(
      "min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans transition-colors duration-300",
      theme === 'dark' && 'dark'
    )}>
      {/* Navbar */}
      <nav className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between h-16 items-center">
            <button 
              onClick={() => setActiveView('dashboard')}
              className="flex items-center gap-3 hover:opacity-80 transition-opacity active:scale-95 group"
            >
              <Logo className="w-8 h-8" />
              <div className="flex flex-col">
                <span className="text-xl font-black tracking-tight text-slate-900 dark:text-white leading-tight">Vidi</span>
              </div>
            </button>
            
            <div className="flex items-center gap-2 sm:gap-4">
              <button 
                onClick={togglePrivateMode}
                className="p-2 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition-all"
                title={isPrivateMode ? "Mostrar valores" : "Ocultar valores"}
              >
                {isPrivateMode ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>

              <button 
                onClick={() => {
                  if (pushStatus === 'enabled') {
                    setShowNotificationCenter(true);
                  } else {
                    requestNotificationPermission();
                  }
                }}
                disabled={pushBusy}
                className={cn(
                  "p-2 rounded-full transition-colors relative disabled:opacity-50",
                  pushStatus === 'enabled' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-400 hover:text-indigo-600 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
                title={pushStatus === 'enabled' ? "Ver Notificações" : "Ativar Notificações"}
              >
                {pushStatus === 'enabled' ? <Bell className="w-5 h-5" /> : <BellOff className="w-5 h-5" />}
                {pushStatus === 'enabled' && transactions.some(tx => {
                  if (tx.type !== 'expense' || !tx.dueDate || tx.category === 'Transferência') return false;
                  if (tx.paymentType !== 'credit' && tx.isPaid === true) return false;
                  const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
                  const now = new Date();
                  const reminderDays = clampReminderDays(userProfile?.reminderDaysBefore);
                  const futureDate = endOfDay(addDays(now, reminderDays));
                  return dueDate >= startOfDay(now) && dueDate <= futureDate;
                }) && (
                  <span className="absolute top-1 right-1 w-2 h-2 bg-rose-500 rounded-full border-2 border-white dark:border-slate-900"></span>
                )}
              </button>

              <button 
                onClick={toggleTheme}
                className="p-2 rounded-full text-slate-400 hover:text-indigo-600 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                title={theme === 'light' ? "Modo Escuro" : "Modo Claro"}
              >
                {theme === 'light' ? <Moon className="w-5 h-5" /> : <Sun className="w-5 h-5" />}
              </button>
              
              <button 
                onClick={() => setActiveView('dashboard')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'dashboard' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <LayoutDashboard className="w-4 h-4" />
                <span className="text-sm font-medium">Dashboard</span>
              </button>
              <button 
                onClick={() => setActiveView('analysis')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'analysis' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <BarChart3 className="w-4 h-4" />
                <span className="text-sm font-medium">Análises</span>
              </button>
              <button 
                onClick={() => setActiveView('investments')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'investments' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <TrendingUp className="w-4 h-4" />
                <span className="text-sm font-medium">Investimentos</span>
              </button>
              <button 
                onClick={() => setActiveView('darf')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'darf' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <Receipt className="w-4 h-4" />
                <span className="text-sm font-medium">IR/DARF</span>
              </button>
              <button 
                onClick={() => setActiveView('invoices')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'invoices' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <CreditCard className="w-4 h-4" />
                <span className="text-sm font-medium">Faturas</span>
              </button>
              <button 
                onClick={() => setActiveView('debit_audit')}
                className={cn(
                  "hidden md:flex items-center gap-2 px-3 py-2 rounded-lg transition-colors",
                  activeView === 'debit_audit' ? "text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20" : "text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-slate-50 dark:hover:bg-slate-800"
                )}
              >
                <Wallet className="w-4 h-4" />
                <span className="text-sm font-medium">Débito</span>
              </button>
              <button 
                onClick={() => setShowAccountModal(true)}
                className="hidden sm:flex items-center gap-2 text-slate-600 hover:text-indigo-600 px-3 py-2 rounded-lg hover:bg-slate-50 transition-colors"
              >
                <CreditCard className="w-4 h-4" />
                <span className="text-sm font-medium">Contas</span>
              </button>
              <button 
                onClick={() => setShowCategoryModal(true)}
                className="hidden sm:flex items-center gap-2 text-slate-600 hover:text-indigo-600 px-3 py-2 rounded-lg hover:bg-slate-50 transition-colors"
              >
                <Tag className="w-4 h-4" />
                <span className="text-sm font-medium">Categorias</span>
              </button>
              <button 
                onClick={() => setShowBudgetModal(true)}
                className="hidden sm:flex items-center gap-2 text-slate-600 hover:text-indigo-600 px-3 py-2 rounded-lg hover:bg-slate-50 transition-colors"
              >
                <PieChartIcon className="w-4 h-4" />
                <span className="text-sm font-medium">Orçamentos</span>
              </button>
              <button 
                onClick={() => setShowSettingsModal(true)}
                className="hidden sm:flex items-center gap-2 text-slate-600 hover:text-indigo-600 px-3 py-2 rounded-lg hover:bg-slate-50 transition-colors"
                title="Configurações"
              >
                <Settings className="w-4 h-4" />
                <span className="text-sm font-medium">Ajustes</span>
              </button>
              <div className="hidden sm:flex flex-col items-end">
                <span className="text-sm font-medium">
                  {userProfile?.displayName || user.displayName}
                  {false && (
                    <span className="ml-2 px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 rounded">
                      TESTE
                    </span>
                  )}
                </span>
                <span className="text-xs text-slate-500">{user.email}</span>
              </div>
              <button 
                onClick={() => {}}
                className={cn(
                  "p-2 rounded-full transition-colors",
                  false
                    ? "text-amber-600 bg-amber-50 dark:bg-amber-900/30 hover:bg-amber-100 dark:hover:bg-amber-900/50"
                    : "text-slate-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                )}
                title={false ? "Desativar Modo Teste" : "Ativar Modo Teste (bypass Firebase)"}
              >
                {false ? <AlertTriangle className="w-4 h-4" /> : <Shield className="w-4 h-4" />}
              </button>
              <button 
                onClick={() => void handleLogout()}
                className="p-2 text-slate-500 hover:text-red-600 hover:bg-red-50 rounded-full transition-colors"
                title="Logout"
              >
                <LogOut className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>
      </nav>

      {/* Offline Indicator */}
      <AnimatePresence>
        {isOffline && (
          <motion.div 
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="bg-amber-500 text-white text-[10px] sm:text-xs font-bold py-1.5 px-4 text-center sticky top-16 z-20 flex items-center justify-center gap-2"
          >
            <Wifi className="w-3 h-3 sm:w-4 sm:h-4 animate-pulse" />
            Modo Offline Ativo - Suas alterações serão sincronizadas quando a internet voltar
          </motion.div>
        )}
      </AnimatePresence>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 pb-24 sm:pb-8">
        {activeView === 'dashboard' ? (
          <>
            {/* Header & Month Filter */}
            <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-6 mb-8">
              <div className="flex justify-between items-center w-full lg:w-auto">
                <div>
                  <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Painel Financeiro</h1>
                  <p className="text-slate-500 dark:text-slate-400">Olá, {(userProfile?.displayName || user.displayName)?.split(' ')[0]}! Veja como estão suas finanças.</p>
                </div>
                <button 
                  onClick={() => setShowSettingsModal(true)}
                  className="lg:hidden p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm text-slate-400 hover:text-indigo-600 transition-all"
                >
                  <Settings className="w-5 h-5" />
                </button>
              </div>
              
              <div className="flex flex-col md:flex-row items-stretch md:items-center gap-3 w-full lg:w-auto">
                {/* Main Filters Group */}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  {/* Account Selector */}
                  <div className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm min-w-[180px] h-11">
                    <CreditCard className="w-4 h-4 text-indigo-500 shrink-0" />
                    <select 
                      value={selectedAccountId}
                      onChange={(e) => setSelectedAccountId(e.target.value)}
                      className="text-sm font-bold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-200"
                    >
                      <option value="all">Todas as Contas</option>
                      {accounts.map(acc => (
                        <option key={acc.id} value={acc.id}>{acc.name}</option>
                      ))}
                    </select>
                  </div>

                  {/* Month Navigator */}
                  <div className="flex items-center justify-between bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-1 shadow-sm h-11">
                    <button 
                      onClick={() => {
                        setFilterMonth(subMonths(filterMonth, 1));
                        setDateRange(null);
                      }}
                      className="p-2 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-all text-slate-400 hover:text-indigo-600"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </button>
                    <div className="px-4 font-bold min-w-[130px] text-center capitalize text-sm text-slate-700 dark:text-slate-200 flex flex-col items-center">
                      <span>{format(filterMonth, 'MMMM yyyy', { locale: ptBR })}</span>
                      {!isSameDay(startOfMonth(filterMonth), startOfMonth(new Date())) && (
                        <button 
                          onClick={() => {
                            setFilterMonth(new Date());
                            setDateRange(null);
                          }}
                          className="text-[9px] font-bold text-indigo-600 dark:text-indigo-400 uppercase hover:underline"
                        >
                          Ir para hoje
                        </button>
                      )}
                    </div>
                    <button 
                      onClick={() => {
                        const nextMonth = new Date(filterMonth);
                        nextMonth.setMonth(nextMonth.getMonth() + 1);
                        setFilterMonth(nextMonth);
                        setDateRange(null);
                      }}
                      className="p-2 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg transition-all text-slate-400 hover:text-indigo-600"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </button>
                  </div>
                </div>

                {/* Secondary Filters Group (hidden on mobile, visible on md+) */}
                <div className="hidden md:flex items-stretch gap-3">
                  {/* Quick Filter */}
                  <div className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm min-w-[160px] h-11">
                    <Calendar className="w-4 h-4 text-indigo-500 shrink-0" />
                    <select 
                      onChange={(e) => handleQuickFilter(e.target.value)}
                      className="text-sm font-bold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-200"
                      value=""
                    >
                      <option value="" disabled>Período Rápido</option>
                      <option value="today">Hoje</option>
                      <option value="yesterday">Ontem</option>
                      <option value="last7">Últimos 7 dias</option>
                      <option value="last30">Últimos 30 dias</option>
                      <option value="thisMonth">Este Mês</option>
                      <option value="lastMonth">Mês Passado</option>
                    </select>
                  </div>

                  {/* Date Range */}
                  <div className="flex items-center gap-3 px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm h-11">
                    <Filter className="w-4 h-4 text-slate-400 shrink-0" />
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="flex flex-col">
                        <span className="text-[8px] font-bold text-slate-400 uppercase leading-none mb-0.5">Início</span>
                        <input 
                          type="date"
                          value={dateRange?.start || ''}
                          onChange={(e) => setDateRange({ start: e.target.value, end: dateRange?.end || '' })}
                          className="text-xs font-bold border-none bg-transparent focus:ring-0 p-0 w-[105px] text-slate-600 dark:text-slate-300"
                        />
                      </div>
                      <span className="text-slate-300 dark:text-slate-600 font-bold mt-2">→</span>
                      <div className="flex flex-col">
                        <span className="text-[8px] font-bold text-slate-400 uppercase leading-none mb-0.5">Fim</span>
                        <input 
                          type="date"
                          value={dateRange?.end || ''}
                          onChange={(e) => setDateRange({ start: dateRange?.start || '', end: e.target.value })}
                          className="text-xs font-bold border-none bg-transparent focus:ring-0 p-0 w-[105px] text-slate-600 dark:text-slate-300"
                        />
                      </div>
                    </div>
                    {dateRange && (
                      <button 
                        onClick={() => setDateRange(null)}
                        className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full text-slate-400 hover:text-rose-500 transition-colors"
                        title="Limpar período customizado"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Filtros secundários recolhíveis no mobile */}
              <div className="md:hidden mt-3">
                <button
                  onClick={() => setFiltersCollapsed(prev => !prev)}
                  aria-expanded={!filtersCollapsed}
                  className="w-full flex items-center justify-between px-4 py-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm text-sm font-bold text-slate-700 dark:text-slate-200"
                >
                  <span className="flex items-center gap-2">
                    <Filter className="w-4 h-4 text-indigo-500" />
                    Filtros
                    {(typeFilter !== 'all' || categoryFilter !== 'all' || paymentTypeFilter !== 'all' || searchTerm || dateRange) && (
                      <span className="w-2 h-2 rounded-full bg-indigo-500" />
                    )}
                  </span>
                  <ChevronDown className={cn("w-4 h-4 transition-transform", !filtersCollapsed && "rotate-180")} />
                </button>

                <AnimatePresence>
                  {!filtersCollapsed && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      className="overflow-hidden"
                    >
                      <div className="flex flex-col gap-3 mt-3">
                        {/* Quick Filter */}
                        <div className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm h-11">
                          <Calendar className="w-4 h-4 text-indigo-500 shrink-0" />
                          <select
                            onChange={(e) => handleQuickFilter(e.target.value)}
                            className="text-sm font-bold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-200"
                            value=""
                          >
                            <option value="" disabled>Período Rápido</option>
                            <option value="today">Hoje</option>
                            <option value="yesterday">Ontem</option>
                            <option value="last7">Últimos 7 dias</option>
                            <option value="last30">Últimos 30 dias</option>
                            <option value="thisMonth">Este Mês</option>
                            <option value="lastMonth">Mês Passado</option>
                          </select>
                        </div>

                        {/* Date Range */}
                        <div className="flex items-center gap-3 px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm h-11">
                          <Filter className="w-4 h-4 text-slate-400 shrink-0" />
                          <div className="flex items-center gap-2 shrink-0">
                            <div className="flex flex-col">
                              <span className="text-[8px] font-bold text-slate-400 uppercase leading-none mb-0.5">Início</span>
                              <input
                                type="date"
                                value={dateRange?.start || ''}
                                onChange={(e) => setDateRange({ start: e.target.value, end: dateRange?.end || '' })}
                                className="text-xs font-bold border-none bg-transparent focus:ring-0 p-0 w-[105px] text-slate-600 dark:text-slate-300"
                              />
                            </div>
                            <span className="text-slate-300 dark:text-slate-600 font-bold mt-2">→</span>
                            <div className="flex flex-col">
                              <span className="text-[8px] font-bold text-slate-400 uppercase leading-none mb-0.5">Fim</span>
                              <input
                                type="date"
                                value={dateRange?.end || ''}
                                onChange={(e) => setDateRange({ start: dateRange?.start || '', end: e.target.value })}
                                className="text-xs font-bold border-none bg-transparent focus:ring-0 p-0 w-[105px] text-slate-600 dark:text-slate-300"
                              />
                            </div>
                          </div>
                          {dateRange && (
                            <button
                              onClick={() => setDateRange(null)}
                              className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full text-slate-400 hover:text-rose-500 transition-colors"
                              title="Limpar período customizado"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          )}
                        </div>

                        {/* Clear All Filters */}
                        {(dateRange || typeFilter !== 'all' || categoryFilter !== 'all' || searchTerm || selectedAccountId !== 'all') && (
                          <button
                            onClick={() => {
                              setDateRange(null);
                              setTypeFilter('all');
                              setCategoryFilter('all');
                              setSearchTerm('');
                              setSelectedAccountId('all');
                              setPaymentTypeFilter('all');
                              setFilterMonth(new Date());
                            }}
                            className="flex items-center justify-center gap-2 px-4 py-2 bg-rose-50 dark:bg-rose-900/20 text-rose-600 dark:text-rose-400 rounded-xl text-sm font-bold transition-all hover:bg-rose-100 dark:hover:bg-rose-900/40 h-11"
                            title="Limpar todos os filtros"
                          >
                            <X className="w-4 h-4" />
                            <span>Limpar</span>
                          </button>
                        )}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>

        {/* Sincronização incremental de transações */}
        <div className="flex flex-wrap items-center gap-2 -mt-4 mb-6 text-xs text-slate-500 dark:text-slate-400">
          <span>
            {txSync.status === 'synced'
              ? 'Transações sincronizadas (leitura só dos alterados).'
              : txSync.status === 'error'
                ? 'Transações exibidas da cópia local.'
                : 'Sincronizando transações…'}
          </span>
          <button
            onClick={() => setForceTxFullSyncNonce((n) => n + 1)}
            className="font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
          >
            Sincronizar tudo
          </button>
          <span>
            Cota estimada hoje neste aparelho: ~{quotaUsage.reads} leituras / ~{quotaUsage.writes} escritas.
          </span>
          {txSyncNotice && (
            <span className="w-full text-amber-600 dark:text-amber-400">{txSyncNotice}</span>
          )}
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-6 mb-8">
          <SummaryCard 
            title="Saldo Total" 
            amount={totalCurrentBalance} 
            icon={<Wallet className="w-5 h-5 sm:w-6 sm:h-6" />} 
            color="indigo"
            alertOnNegative={true}
            formatValue={formatCurrency}
          />
          <SummaryCard 
            title="Saldo do Mês" 
            amount={balance} 
            icon={<TrendingUp className="w-5 h-5 sm:w-6 sm:h-6" />} 
            color="indigo"
            trend={balanceTrend}
            alertOnNegative={true}
            formatValue={formatCurrency}
          />
          <SummaryCard 
            title="Receita Mensal" 
            amount={totals.income} 
            icon={<ArrowUpRight className="w-5 h-5 sm:w-6 sm:h-6" />} 
            color="emerald"
            trend={incomeTrend}
            formatValue={formatCurrency}
          />
          <SummaryCard 
            title="Despesas Mensais" 
            amount={totals.expense} 
            icon={<ArrowDownRight className="w-5 h-5 sm:w-6 sm:h-6" />} 
            color="rose"
            trend={expenseTrend}
            formatValue={formatCurrency}
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Charts Section */}
          <div className="lg:col-span-2 space-y-8">
            {/* Fluxo de Caixa Diário - MOVED TO TOP */}
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm">
              <h3 className="text-lg font-semibold mb-6 text-slate-900 dark:text-slate-100">Fluxo de Caixa Diário</h3>
              <div className="h-[300px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={dailyBalanceData}>
                    <defs>
                      <linearGradient id="colorBalance" x1="0" y1="0" x2="0" y2="1">
                        <stop offset={chartOffset} stopColor="#10b981" stopOpacity={0.2}/>
                        <stop offset={chartOffset} stopColor="#f43f5e" stopOpacity={0.2}/>
                      </linearGradient>
                      <linearGradient id="strokeBalance" x1="0" y1="0" x2="0" y2="1">
                        <stop offset={chartOffset} stopColor="#10b981" stopOpacity={1}/>
                        <stop offset={chartOffset} stopColor="#f43f5e" stopOpacity={1}/>
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                    <XAxis 
                      dataKey="date" 
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: '#94a3b8', fontSize: 10 }}
                      minTickGap={30}
                    />
                    <YAxis 
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: '#94a3b8', fontSize: 10 }}
                      tickFormatter={(value) => formatCurrencyCompact(value)}
                    />
                    <Tooltip 
                      contentStyle={{ 
                        backgroundColor: theme === 'dark' ? '#0f172a' : '#fff', 
                        borderRadius: '12px', 
                        border: 'none', 
                        boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)',
                        color: theme === 'dark' ? '#f8fafc' : '#1e293b'
                      }}
                      itemStyle={{ color: theme === 'dark' ? '#f8fafc' : '#1e293b' }}
                      formatter={(value, name) => [formatCurrency(Number(value)), name === 'realized' ? 'Realizado' : 'Previsto']}
                    />
                    <Legend
                      formatter={(value) => (value === 'realized' ? 'Realizado' : 'Previsto')}
                      wrapperStyle={{ fontSize: 12 }}
                    />
                    {dailyBalanceData.some((i) => i.isToday) && (
                      <ReferenceLine
                        x={dailyBalanceData.find((i) => i.isToday)?.date}
                        stroke="#94a3b8"
                        strokeDasharray="3 3"
                        label={{ value: 'Hoje', position: 'insideTopRight', fill: '#94a3b8', fontSize: 10 }}
                      />
                    )}
                    <Area
                      type="monotone"
                      dataKey="realized"
                      name="realized"
                      stroke="url(#strokeBalance)"
                      strokeWidth={3}
                      fillOpacity={1}
                      fill="url(#colorBalance)"
                      connectNulls={false}
                    />
                    <Area
                      type="monotone"
                      dataKey="forecast"
                      name="forecast"
                      stroke="#6366f1"
                      strokeWidth={2}
                      strokeDasharray="6 4"
                      fillOpacity={0.06}
                      fill="#6366f1"
                      connectNulls={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div id="extrato-section" className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm">
              <div className="flex flex-col gap-6 mb-6">
                {/* Top Row: Title and Main Actions */}
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                  <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Extrato</h3>
                  
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
                    <button 
                      onClick={() => setShowFaturaModal(true)}
                      className="w-full sm:w-auto flex items-center justify-center gap-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400 px-4 py-2.5 rounded-xl hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-all font-semibold text-sm shadow-sm active:scale-95"
                    >
                      <FileText className="w-4 h-4 shrink-0" />
                      <span className="truncate">Importar Fatura (PDF)</span>
                    </button>
                    <button 
                      onClick={() => setShowImportModal(true)}
                      className="w-full sm:w-auto flex items-center justify-center gap-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 px-4 py-2.5 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-700 transition-all font-semibold text-sm shadow-sm active:scale-95"
                    >
                      <RefreshCcw className="w-4 h-4 shrink-0" />
                      <span className="truncate">Importar CSV/XLSX</span>
                    </button>
                    <button 
                      onClick={() => setShowAddModal(true)}
                      className="w-full sm:w-auto flex items-center justify-center gap-2 bg-indigo-600 text-white px-4 py-2.5 rounded-xl hover:bg-indigo-700 transition-all font-semibold text-sm active:scale-95 shadow-sm shadow-indigo-200 dark:shadow-none"
                    >
                      <Plus className="w-4 h-4 shrink-0" />
                      <span>Nova Transação</span>
                    </button>
                  </div>
                </div>

                {/* Bottom Row: Filters */}
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                  {/* Type Filter */}
                  <div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl shadow-inner h-10">
                    <button 
                      onClick={() => setTypeFilter('all')}
                      className={cn(
                        "flex-1 text-[10px] font-bold rounded-lg transition-all",
                        typeFilter === 'all' ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
                      )}
                    >
                      Todas
                    </button>
                    <button 
                      onClick={() => setTypeFilter('income')}
                      className={cn(
                        "flex-1 text-[10px] font-bold rounded-lg transition-all",
                        typeFilter === 'income' ? "bg-white dark:bg-slate-700 text-emerald-600 dark:text-emerald-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
                      )}
                    >
                      Receitas
                    </button>
                    <button 
                      onClick={() => setTypeFilter('expense')}
                      className={cn(
                        "flex-1 text-[10px] font-bold rounded-lg transition-all",
                        typeFilter === 'expense' ? "bg-white dark:bg-slate-700 text-rose-600 dark:text-rose-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
                      )}
                    >
                      Despesas
                    </button>
                    <button
                      onClick={() => setTypeFilter('open')}
                      className={cn(
                        "flex-1 text-[10px] font-bold rounded-lg transition-all",
                        typeFilter === 'open' ? "bg-white dark:bg-slate-700 text-amber-600 dark:text-amber-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
                      )}
                    >
                      Em aberto
                    </button>
                  </div>

                  {/* Search Filter */}
                  <div className="relative h-10">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input 
                      type="text"
                      placeholder="Buscar..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="w-full h-full pl-9 pr-8 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none transition-all text-slate-900 dark:text-slate-100"
                    />
                    {searchTerm && (
                      <button 
                        onClick={() => setSearchTerm('')}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>

                  {/* Combined Filters: Category, Payment Type & Toggle */}
                  <div className="md:col-span-2 flex items-center gap-2">
                    <div className="flex-1 h-10">
                      <select
                        value={categoryFilter}
                        onChange={(e) => setCategoryFilter(e.target.value)}
                        className="w-full h-full px-2 sm:px-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-[10px] sm:text-xs outline-none focus:ring-2 focus:ring-indigo-500/20 text-slate-700 dark:text-slate-300 cursor-pointer"
                      >
                        <option value="all">Categorias</option>
                        {allCategories.filter(c => !c.parentId).map(cat => (
                          <option key={cat.id} value={cat.name}>{cat.name}</option>
                        ))}
                      </select>
                    </div>

                    <div className="flex-1 h-10">
                      <select
                        value={paymentTypeFilter}
                        onChange={(e) => setPaymentTypeFilter(e.target.value as 'all' | 'credit' | 'debit')}
                        className="w-full h-full px-2 sm:px-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-[10px] sm:text-xs outline-none focus:ring-2 focus:ring-indigo-500/20 text-slate-700 dark:text-slate-300 cursor-pointer"
                      >
                        <option value="all">Pagamentos</option>
                        <option value="debit">Débito</option>
                        <option value="credit">Crédito</option>
                      </select>
                    </div>

                    <button
                      onClick={() => setListMode(prev => prev === 'detailed' ? 'compact' : 'detailed')}
                      className={cn(
                        "p-2.5 rounded-xl border transition-all shrink-0",
                        listMode === 'compact' 
                          ? "bg-indigo-50 dark:bg-indigo-900/30 border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400"
                          : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400"
                      )}
                      title={listMode === 'compact' ? "Visualização Detalhada" : "Visualização Compacta"}
                    >
                      {listMode === 'compact' ? <List className="w-4 h-4" /> : <Layers className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>
              
              <TransactionList 
                transactions={displayTransactions}
                allTransactions={transactions}
                categories={allCategories}
                accounts={accounts}
                onDelete={handleDeleteTransaction}
                onEdit={setEditingTransaction}
                onTogglePaid={handleTogglePaid}
                listMode={listMode}
                formatValue={formatCurrency}
              />
            </div>
          </div>

          {/* Sidebar Section */}
          <div className="space-y-8">
            <div className="bg-indigo-900 text-white p-6 rounded-2xl shadow-xl overflow-hidden relative">
              <div className="relative z-10">
                <h3 className="text-lg font-semibold mb-2">Dica Financeira do Dia</h3>
                <p className="text-indigo-100 text-sm leading-relaxed italic">
                  "{dailyTip}"
                </p>
              </div>
              <div className="absolute -bottom-4 -right-4 opacity-10">
                <TrendingUp className="w-24 h-24" />
              </div>
            </div>
          </div>
        </div>

        {/* Orçamentos do mês (gráficos de análise moram na aba Análises) */}
        <div className="mt-12">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            <div className="space-y-8">
              <div className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm">
                <div className="flex justify-between items-center mb-6">
                  <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Orçamentos do Mês</h3>
                  <button 
                    onClick={() => setShowBudgetModal(true)}
                    className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 text-sm font-medium"
                  >
                    Configurar
                  </button>
                </div>
                
                {budgetProgress.length === 0 ? (
                  <div className="text-center py-6">
                    <PieChartIcon className="w-12 h-12 text-slate-200 dark:text-slate-800 mx-auto mb-3" />
                    <p className="text-sm text-slate-500 dark:text-slate-400">Nenhum orçamento definido para este mês.</p>
                  </div>
                ) : (
                  <div className="space-y-6">
                    {budgetProgress.map((budget) => (
                      <div key={budget.id} className="space-y-2">
                        <div className="flex justify-between items-end">
                          <div>
                            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">{budget.category}</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              {formatCurrency(budget.spent)} de {formatCurrency(budget.amount)}
                            </p>
                          </div>
                          <span className={cn(
                            "text-xs font-bold px-2 py-0.5 rounded-full",
                            budget.percent >= 100 ? "bg-rose-100 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400" : 
                            budget.percent >= 80 ? "bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400" : 
                            "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400"
                          )}>
                            {Math.round(budget.percent)}%
                          </span>
                        </div>
                        <div className="h-2 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                          <motion.div 
                            initial={{ width: 0 }}
                            animate={{ width: `${Math.min(budget.percent, 100)}%` }}
                            className={cn(
                              "h-full rounded-full transition-all duration-500",
                              budget.percent >= 100 ? "bg-rose-500" : 
                              budget.percent >= 80 ? "bg-amber-500" : 
                              "bg-emerald-500"
                            )}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </>
    ) : activeView === 'analysis' ? (
      <Suspense fallback={<LazyFallback />}>
        <AnalysisView
          transactions={transactions}
          accounts={accounts}
          categories={allCategories}
          formatCurrency={formatCurrency}
          formatCurrencyCompact={formatCurrencyCompact}
        />
      </Suspense>
    ) : activeView === 'investments' || activeView === 'darf' ? (
      <Suspense fallback={<LazyFallback />}>
        <InvestmentsView
          key={`${user.uid}-${activeView}`}
          userId={user.uid}
          formatCurrency={formatCurrency}
          isPrivateMode={isPrivateMode}
          section={activeView === 'darf' ? 'darf' : 'investments'}
        />
      </Suspense>
    ) : (
      <div className="space-y-6">
        {/* Sub-tabs for Credit vs Debit Auditor */}
        <div className="flex border-b border-slate-200 dark:border-slate-800">
          <button
            onClick={() => setActiveView('invoices')}
            className={cn(
              "px-4 py-2 border-b-2 font-bold text-sm transition-all pb-3 flex items-center gap-2",
              activeView === 'invoices'
                ? "border-indigo-600 text-indigo-600 dark:text-indigo-400 border-b-indigo-600 dark:border-b-indigo-400"
                : "border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            )}
          >
            <CreditCard className="w-4 h-4" />
            <span>Auditoria de Faturas</span>
          </button>
          <button
            onClick={() => setActiveView('debit_audit')}
            className={cn(
              "px-4 py-2 border-b-2 font-bold text-sm transition-all pb-3 flex items-center gap-2",
              activeView === 'debit_audit'
                ? "border-indigo-600 text-indigo-600 dark:text-indigo-400 border-b-indigo-600 dark:border-b-indigo-400"
                : "border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            )}
          >
            <Wallet className="w-4 h-4" />
            <span>Auditoria de Débito</span>
          </button>
        </div>

        {activeView === 'invoices' ? (
          <InvoiceView 
            transactions={transactions} 
            accounts={accounts} 
            onEdit={setEditingTransaction} 
            onDelete={handleDeleteTransaction}
            onRegisterPayment={handleRegisterInvoicePayment}
            onDeletePayment={handleDeleteInvoicePayment}
            categories={allCategories}
            formatValue={formatCurrency}
          />
        ) : (
          <DebitAuditView 
            transactions={transactions} 
            accounts={accounts} 
            onEdit={setEditingTransaction} 
            onDelete={handleDeleteTransaction}
            onTogglePaid={handleTogglePaid}
            categories={allCategories}
            formatValue={formatCurrency}
          />
        )}
      </div>
    )}
  </main>

      {/* Mobile Navigation Bar - REMOVED redundant one */}

      {/* Bottom Navigation for Mobile */}
      <BottomNav 
        activeView={activeView} 
        setActiveView={setActiveView} 
        onAdd={() => setShowAddModal(true)}
        onAccounts={() => setShowAccountModal(true)}
        onCategories={() => setShowCategoryModal(true)}
        onSettings={() => setShowSettingsModal(true)}
        onInvoices={() => setActiveView('invoices')}
        onBudgets={() => setShowBudgetModal(true)}
        onInvestments={() => setActiveView('investments')}
        onAnalysis={() => setActiveView('analysis')}
        onDarf={() => setActiveView('darf')}
      />

      {/* Modals */}
      <AnimatePresence>


        {showBudgetModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowBudgetModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Gerenciar Orçamentos</h2>
                  <button onClick={() => setShowBudgetModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <BudgetManager
                  budgets={displayedBudgets}
                  categories={allCategories.filter(c => c.type === 'expense' || c.type === 'both')}
                  currentMonth={format(filterMonth, 'yyyy-MM')}
                  loading={!budgetsLoaded}
                  formatValue={formatCurrency}
                  onSave={async (category, amount) => {
                    if (!user || !budgetsLoaded) return;
                    const monthStr = format(filterMonth, 'yyyy-MM');
                    const existing = displayedBudgets.find(b => b.category === category && b.month === monthStr);
                    if (existing) {
                      await updateDoc(doc(db, 'budgets', existing.id), {
                        amount,
                        deletedAt: null,
                        updatedAt: serverTimestamp(),
                      });
                    } else {
                      await addDoc(collection(db, 'budgets'), {
                        userId: user.uid,
                        category,
                        amount,
                        month: monthStr,
                        createdAt: Timestamp.now(),
                        updatedAt: serverTimestamp()
                      });
                    }
                    recordUsage({ writes: 1 });
                  }}
                  onDelete={async (id) => {
                    await updateDoc(doc(db, 'budgets', id), {
                      deletedAt: serverTimestamp(),
                      updatedAt: serverTimestamp(),
                    });
                    recordUsage({ writes: 1 });
                  }}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Toast Notifications */}
      <AnimatePresence>
        {toast && (
          <motion.div 
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            role="status"
            aria-live="polite"
            className="fixed left-1/2 -translate-x-1/2 z-[100] w-auto max-w-[calc(100%-2rem)] md:max-w-md bottom-[calc(7rem+var(--sab,0px))] md:bottom-8"
          >
            <div className={cn(
              "px-4 py-3 rounded-2xl shadow-lg border flex items-center gap-3",
              toast.type === 'success' ? "bg-emerald-50 border-emerald-100 text-emerald-700" :
              toast.type === 'error' ? "bg-rose-50 border-rose-100 text-rose-700" :
              "bg-slate-800 border-slate-700 text-white"
            )}>
              {toast.type === 'success' && <CheckCircle2 className="w-5 h-5 shrink-0" />}
              {toast.type === 'error' && <AlertCircle className="w-5 h-5 shrink-0" />}
              <span className="text-sm font-medium flex-1 min-w-0 break-words">{toast.message}</span>
              {toast.action && (
                <button
                  onClick={() => {
                    const action = toast.action!;
                    setToast(null);
                    action.onClick();
                  }}
                  className="shrink-0 text-sm font-bold underline underline-offset-2 hover:opacity-80"
                >
                  {toast.action.label}
                </button>
              )}
              <button
                onClick={() => setToast(null)}
                aria-label="Fechar aviso"
                className="ml-1 shrink-0 p-1 rounded-lg hover:opacity-70"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showAddModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowAddModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Nova Transação</h2>
                  <button onClick={() => setShowAddModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <TransactionForm 
                  onSubmit={async (data) => { await handleAddTransaction(data); }}
                  onCancel={() => setShowAddModal(false)} 
                  categories={allCategories}
                  accounts={accounts}
                  transactions={transactions}
                  learnedCategories={learnedCategories}
                  formatCurrency={formatCurrency}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Edit Transaction Modal */}
      <AnimatePresence>
        {editingTransaction && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setEditingTransaction(null)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Editar Transação</h2>
                  <button onClick={() => setEditingTransaction(null)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <TransactionForm 
                  onSubmit={handleUpdateTransaction} 
                  onCancel={() => setEditingTransaction(null)} 
                  categories={allCategories}
                  accounts={accounts}
                  initialData={editingTransaction}
                  transactions={transactions}
                  learnedCategories={learnedCategories}
                  formatCurrency={formatCurrency}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      {/* Import Modal */}
      <AnimatePresence>
        {showImportModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowImportModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Importar Transações</h2>
                  <button onClick={() => setShowImportModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <ImportModal
                  quotaUsage={quotaUsage}
                  accounts={accounts}
                  categories={allCategories}
                  onImport={async (imported) => {
                    if (!user) throw new Error('Sessão expirada. Faça login novamente.');
                    // Plano antes de gravar: teto de linhas, deduplicação
                    // contra o estado já carregado (zero leituras) e id
                    // determinístico — reimportar não duplica e repetir
                    // após erro parcial regrava o mesmo documento.
                    // Escrita em lotes de 400, não 1 addDoc por linha.
                    const plan = planSpreadsheetImport(user.uid, imported, transactions);
                    try {
                      await commitTransactionWrites(
                        plan.writes.map(({ id, row }) => {
                          const data = {
                            ...row,
                            userId: user.uid,
                            createdAt: Timestamp.now(),
                          } as unknown as Record<string, unknown>;
                          return { id, kind: 'set' as const, data, after: data };
                        })
                      );
                    } catch (error) {
                      handleFirestoreError(error, OperationType.WRITE, 'transactions');
                      throw new Error(
                        'Não foi possível salvar os lançamentos. Importar o mesmo arquivo de novo é seguro: linhas já gravadas são deduplicadas.'
                      );
                    }
                    setShowImportModal(false);
                    setToast({
                      message:
                        plan.skippedDuplicates > 0
                          ? `Importação concluída: ${plan.writes.length} lançamento(s) novo(s), ${plan.skippedDuplicates} duplicado(s) ignorado(s).`
                          : `Importação concluída: ${plan.writes.length} lançamento(s).`,
                      type: 'success',
                    });
                  }}
                  onCancel={() => setShowImportModal(false)}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      {/* Fatura PDF Import Modal (Gemini AI) */}
      <AnimatePresence>
        {showFaturaModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowFaturaModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Importar Fatura (PDF)</h2>
                  <button onClick={() => setShowFaturaModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <Suspense fallback={<LazyFallback />}>
                <FaturaImportModal
                  quotaUsage={quotaUsage}
                  accounts={accounts}
                  categories={faturaCategories}
                  learnedCategories={learnedCategories}
                  transactions={transactions}
                  onLearnCategory={handleLearnCategory}
                  onClose={() => setShowFaturaModal(false)}
                  onImport={handleImportFatura}
                />
                </Suspense>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Account Management Modal */}
      <AnimatePresence>
        {showAccountModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowAccountModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Gerenciar Contas</h2>
                  <button onClick={() => setShowAccountModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <AccountManager 
                  accounts={accounts}
                  onAdd={handleAddAccount}
                  onUpdate={handleUpdateAccount}
                  onDelete={handleDeleteAccount}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {transactionToDelete && (
          <div className="modal-root fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-sm">
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl shadow-2xl p-6"
            >
              <div className="flex items-center gap-3 mb-4 text-rose-600">
                <AlertTriangle className="w-6 h-6" />
                <h3 className="text-lg font-bold">Excluir Transação</h3>
              </div>
              <p className="text-slate-600 dark:text-slate-400 mb-6 text-sm">
                Esta transação faz parte de um grupo (parcelas ou recorrência). Como deseja prosseguir?
              </p>
              <div className="space-y-3">
                <button
                  onClick={async () => {
                    try {
                      const snapshot = snapshotForUndo(transactionToDelete);
                      await commitTransactionWrites([{ id: transactionToDelete.id, kind: 'tombstone', before: transactionToDelete }]);
                      toastDeleted('Transação excluída.', [snapshot]);
                    } catch (error) {
                      handleFirestoreError(error, OperationType.DELETE, `transactions/${transactionToDelete.id}`);
                    }
                    setTransactionToDelete(null);
                  }}
                  className="w-full py-3 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition-all text-sm"
                >
                  Excluir apenas esta
                </button>
                <button
                  onClick={async () => {
                    try {
                      const currentTxDate = transactionToDelete.date instanceof Timestamp 
                        ? transactionToDelete.date.toDate() 
                        : (typeof transactionToDelete.date === 'string' ? parseISO(transactionToDelete.date) : new Date(transactionToDelete.date));
                      const futureTransactions = transactions.filter(tx => {
                        const txDate = tx.date instanceof Timestamp 
                          ? tx.date.toDate() 
                          : (typeof tx.date === 'string' ? parseISO(tx.date) : new Date(tx.date));
                        return tx.groupId === transactionToDelete.groupId && 
                               tx.type === transactionToDelete.type &&
                               txDate >= currentTxDate;
                      });
                      const snapshots = futureTransactions.map(snapshotForUndo);
                      await commitTransactionWrites(
                        futureTransactions.map((tx) => ({ id: tx.id, kind: 'tombstone' as const, before: tx }))
                      );
                      toastDeleted(`${futureTransactions.length} transações excluídas.`, snapshots);
                    } catch (error) {
                      handleFirestoreError(error, OperationType.DELETE, 'transactions-batch');
                    }
                    setTransactionToDelete(null);
                  }}
                  className="w-full py-3 bg-rose-600 text-white rounded-xl font-semibold hover:bg-rose-700 transition-all text-sm shadow-lg shadow-rose-100 dark:shadow-none"
                >
                  Excluir esta e todas as próximas
                </button>
                <button
                  onClick={() => setTransactionToDelete(null)}
                  className="w-full py-3 text-slate-500 dark:text-slate-400 font-medium hover:text-slate-700 dark:hover:text-slate-200 transition-all text-sm"
                >
                  Cancelar
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showCategoryModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowCategoryModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Gerenciar Categorias</h2>
                  <button onClick={() => setShowCategoryModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <CategoryManager 
                  customCategories={customCategories}
                  allCategories={allCategories}
                  onAdd={handleAddCategory}
                  onUpdate={handleUpdateCategory}
                  onDelete={handleDeleteCategory}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showNotificationCenter && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowNotificationCenter(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-lg rounded-2xl shadow-2xl relative z-10 overflow-hidden flex flex-col max-h-[80vh]"
            >
              <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex justify-between items-center bg-white dark:bg-slate-900">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-indigo-50 dark:bg-indigo-900/30 rounded-lg">
                    <Bell className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                  </div>
                  <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">Notificações</h2>
                </div>
                <button onClick={() => setShowNotificationCenter(false)} className="p-2 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full transition-colors">
                  <X className="w-5 h-5 text-slate-400" />
                </button>
              </div>
              
              <div className="flex-1 overflow-y-auto p-6 bg-slate-50/50 dark:bg-slate-950/50">
                {(() => {
                  const now = new Date();
                  const reminderDays = clampReminderDays(userProfile?.reminderDaysBefore);
                  const futureDate = endOfDay(addDays(now, reminderDays));
                  const startRange = startOfDay(now);

                  const upcomingBills = transactions.filter(tx => {
                    if (tx.type !== 'expense' || !tx.dueDate || tx.category === 'Transferência') return false;
                    if (tx.paymentType !== 'credit' && tx.isPaid === true) return false;
                    const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
                    return dueDate >= startRange && dueDate <= futureDate;
                  });

                  if (upcomingBills.length === 0) {
                    return (
                      <div className="text-center py-12">
                        <div className="bg-white dark:bg-slate-900 w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4 shadow-sm">
                          <BellOff className="w-8 h-8 text-slate-200 dark:text-slate-800" />
                        </div>
                        <h3 className="text-slate-900 dark:text-slate-100 font-semibold mb-1">Tudo em dia!</h3>
                        <p className="text-slate-500 dark:text-slate-400 text-sm">Nenhuma conta vencendo nos próximos {reminderDays} dias.</p>
                      </div>
                    );
                  }

                  // Group by Month
                  const grouped: Record<string, Transaction[]> = {};
                  upcomingBills.forEach(tx => {
                    const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
                    const key = format(dueDate, 'yyyy-MM');
                    if (!grouped[key]) grouped[key] = [];
                    grouped[key].push(tx);
                  });

                  return Object.entries(grouped)
                    .sort((a, b) => a[0].localeCompare(b[0]))
                    .map(([monthKey, bills]) => (
                      <div key={monthKey} className="mb-8 last:mb-0">
                        <div className="flex items-center gap-3 mb-4">
                          <span className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 bg-white dark:bg-slate-900 px-2 py-1 rounded-md border border-slate-100 dark:border-slate-800 shadow-sm capitalize">
                            {format(parseISO(monthKey + '-01'), 'MMMM yyyy', { locale: ptBR })}
                          </span>
                          <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800"></div>
                        </div>
                        <div className="space-y-3">
                          {bills.sort((a, b) => {
                            const d1 = a.dueDate instanceof Timestamp ? a.dueDate.toDate() : new Date(a.dueDate!);
                            const d2 = b.dueDate instanceof Timestamp ? b.dueDate.toDate() : new Date(b.dueDate!);
                            return d1.getTime() - d2.getTime();
                          }).map(tx => {
                            const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!);
                            const isOverdue = isBefore(dueDate, startOfDay(now));
                            const isTodayDue = isToday(dueDate);

                            return (
                              <div key={tx.id} className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm hover:border-indigo-200 dark:hover:border-indigo-800 transition-all group">
                                <div className="flex justify-between items-start mb-2">
                                  <div className="flex items-center gap-3">
                                    <div className={cn(
                                      "p-2 rounded-lg",
                                      isOverdue ? "bg-rose-50 dark:bg-rose-900/20 text-rose-600 dark:text-rose-400" :
                                      isTodayDue ? "bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400" :
                                      "bg-indigo-50 dark:bg-indigo-900/20 text-indigo-600 dark:text-indigo-400"
                                    )}>
                                      <AlertCircle className="w-4 h-4" />
                                    </div>
                                    <div>
                                      <p className="font-bold text-slate-900 dark:text-slate-100 text-sm leading-tight">{tx.description || tx.category}</p>
                                      <p className="text-[10px] text-slate-500 dark:text-slate-400 font-medium uppercase tracking-wide mt-0.5">
                                        Vence em {format(dueDate, "dd 'de' MMMM", { locale: ptBR })}
                                      </p>
                                    </div>
                                  </div>
                                  <div className="text-right">
                                    <p className="font-bold text-slate-900 dark:text-slate-100 text-sm">{formatCurrency(tx.amount)}</p>
                                    <span className={cn(
                                      "text-[9px] font-bold px-1.5 py-0.5 rounded uppercase tracking-wider",
                                      isOverdue ? "bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-400" :
                                      isTodayDue ? "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400" :
                                      "bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-400"
                                    )}>
                                      {isOverdue ? 'Atrasado' : isTodayDue ? 'Vence Hoje' : 'Próximo'}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex justify-end gap-2 mt-3 pt-3 border-t border-slate-50 dark:border-slate-800 opacity-0 group-hover:opacity-100 transition-opacity">
                                  <button 
                                    onClick={() => {
                                      setEditingTransaction(tx);
                                      setShowNotificationCenter(false);
                                    }}
                                    className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
                                  >
                                    Ver Detalhes
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ));
                })()}
              </div>
              
              <div className="p-4 bg-white dark:bg-slate-900 border-t border-slate-100 dark:border-slate-800 text-center">
                <p className="text-[10px] text-slate-400 dark:text-slate-500 font-medium">
                  Você será notificado {clampReminderDays(userProfile?.reminderDaysBefore)} dias antes do vencimento.
                </p>
              </div>
            </motion.div>
          </div>
        )}

        {showSettingsModal && (
          <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowSettingsModal(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-lg rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
            >
              <div className="p-6">
                <div className="flex justify-between items-center mb-6">
                  <h2 className="text-xl font-bold">Configurações</h2>
                  <button onClick={() => setShowSettingsModal(false)} className="p-2 hover:bg-slate-100 rounded-full">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <SettingsManager 
                  userProfile={userProfile}
                  onUpdateProfile={handleUpdateProfile}
                  onResetData={() => setShowResetModal(true)}
                  pushStatus={pushStatus}
                  pushBusy={pushBusy}
                  onEnablePush={requestNotificationPermission}
                  onDisablePush={handleDisablePush}
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showResetModal && (
          <div className="modal-root fixed inset-0 z-[60] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isResetting && setShowResetModal(false)}
              className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 40, opacity: 0 }}
              className="modal-panel bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh] border border-slate-200 dark:border-slate-800"
            >
              <div className="p-8 text-center">
                <div className="w-16 h-16 bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400 rounded-2xl flex items-center justify-center mx-auto mb-6">
                  <AlertTriangle className="w-8 h-8" />
                </div>
                <h2 className="text-2xl font-bold text-slate-900 dark:text-slate-100 mb-2">Resetar Dados?</h2>
                <p className="text-slate-500 dark:text-slate-400 mb-8">
                  Esta ação irá excluir **todas** as suas transações de receita e despesa permanentemente. As contas e categorias serão mantidas.
                </p>
                
                <div className="flex flex-col gap-3">
                  <button
                    onClick={handleResetData}
                    disabled={isResetting}
                    className="w-full bg-rose-600 text-white py-3 rounded-xl font-bold hover:bg-rose-700 transition-all shadow-lg shadow-rose-200 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                  >
                    {isResetting ? (
                      <>
                        <RefreshCcw className="w-5 h-5 animate-spin" />
                        Resetando...
                      </>
                    ) : (
                      'Sim, excluir tudo'
                    )}
                  </button>
                  <button
                    onClick={() => setShowResetModal(false)}
                    disabled={isResetting}
                    className="w-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 py-3 rounded-xl font-bold hover:bg-slate-200 dark:hover:bg-slate-700 transition-all disabled:opacity-50"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}

// Sub-components
