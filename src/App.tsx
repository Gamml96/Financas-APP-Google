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
import { OperationType, Timestamp, User, addDoc, auth, collection, db, deleteDoc, doc, getDoc, getDocs, handleFirestoreError, logout, onAuthStateChanged, onSnapshot, orderBy, query, setDoc, signInWithGoogle, updateDoc, where, writeBatch } from './firebase';
import { useBodyScrollLock } from './hooks/useBodyScrollLock';
import { useSheetDrag } from './hooks/useSheetDrag';
import { ADMIN_EMAIL, APP_ICON, DEFAULT_CATEGORIES, FINANCIAL_TIPS, safeStorage } from './lib/appShared';
import { normalizeDescription } from './services/categorySuggestion';
import { calculateDueDate } from './services/dueDate';
import { filterDuplicates, hashGroupId, transactionKey } from './services/faturaDedup';
import { buildFaturaSchedule } from './services/faturaSchedule';
import { type FaturaTransaction } from './services/faturaService';
import { invoiceKey, summarizeInvoices, toDateKey } from './services/invoicePayments';
import { appliesToPaidStatus, defaultPaidForNewTx, effectiveBalanceDate, isOpen } from './services/paidStatus';
import { type PushStatus, disablePush, enablePush, syncPush } from './services/pushNotifications';
import { type Account, type AccountInput, type Budget, type Category, type CategoryInput, type Transaction, type TransactionFormData, type TransactionPayload, type UserProfile, type UserProfileUpdate } from './types';
import { cn } from './utils/cn';
import { addDays, addMonths, addWeeks, addYears, eachDayOfInterval, endOfDay, endOfMonth, format, isAfter, isBefore, isSameDay, isToday, isWithinInterval, parseISO, startOfDay, startOfMonth, subDays, subMonths } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { AlertCircle, AlertTriangle, ArrowDownRight, ArrowUpRight, Bell, BellOff, Calendar, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CreditCard, Eye, EyeOff, FileText, Filter, Layers, LayoutDashboard, LayoutGrid, List, LogOut, Moon, PieChart as PieChartIcon, Plus, PlusCircle, RefreshCcw, Search, Settings, Shield, Sun, Tag, TrendingUp, Wallet, Wifi, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React from 'react';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

// Telas pesadas fora do bundle inicial: só baixam quando abertas.
const FaturaImportModal = React.lazy(() => import('./components/FaturaImportModal'));
const InvestmentsView = React.lazy(() => import('./components/InvestmentsView'));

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
  const [loading, setLoading] = useState(true);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [learnedCategories, setLearnedCategories] = useState<Record<string, string>>({});

  // Salva um mapeamento aprendido (descrição normalizada -> categoria) no Firestore
  const handleLearnCategory = async (description: string, category: string) => {
    if (!user) return;
    const key = normalizeDescription(description);
    if (!key) return;
    try {
      const ref = doc(db, 'userSettings', user.uid);
      await setDoc(ref, { categoryMappings: { [key]: category } }, { merge: true });
      setLearnedCategories((prev) => ({ ...prev, [key]: category }));
    } catch (e) {
      console.warn('Falha ao salvar categoria aprendida:', e);
    }
  };
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [customCategories, setCustomCategories] = useState<Category[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [viewMode, setViewMode] = useState<'purchase' | 'due'>('due');
  const [analysisLevel, setAnalysisLevel] = useState<'category' | 'subcategory'>('subcategory');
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

  const [activeView, setActiveView] = useState<'dashboard' | 'invoices' | 'debit_audit' | 'investments'>('dashboard');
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

  // Sincroniza a assinatura de push (notificações com o app fechado).
  // Só assina automaticamente se a permissão já tiver sido concedida.
  useEffect(() => {
    if (!user || !isAuthReady) return;
    let cancelled = false;
    syncPush(user.uid)
      .then((status) => {
        if (cancelled) return;
        setPushStatus(status);
        if (status === 'enabled') setNotificationsEnabled(true);
      })
      .catch(() => {
        if (!cancelled) setPushStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [user?.uid, isAuthReady]);

  // O navegador pode renovar a assinatura; nesse caso salvamos de novo.
  useEffect(() => {
    if (!('serviceWorker' in navigator) || !user) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_SUBSCRIPTION_CHANGED') {
        syncPush(user.uid).then(setPushStatus).catch(() => {});
      }
    };
    navigator.serviceWorker.addEventListener('message', handleMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleMessage);
  }, [user?.uid]);

  const requestNotificationPermission = async () => {
    if (!user) return;
    setPushBusy(true);
    try {
      const result = await enablePush(user.uid);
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
      const result = await disablePush(user.uid);
      setPushStatus(result.status);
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

      const reminderDays = userProfile?.reminderDaysBefore !== undefined ? userProfile.reminderDaysBefore : 3;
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
        if (userEmail === ADMIN_EMAIL) {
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

  // Transactions Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const q = query(
      collection(db, 'transactions'),
      where('userId', '==', user.uid),
      orderBy('date', 'desc')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const txs = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Transaction[];
      setTransactions(txs);
    }, (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'transactions');
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // User Profile Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const unsubscribe = onSnapshot(doc(db, 'users', user.uid), (docSnap) => {
      if (docSnap.exists()) {
        setUserProfile(docSnap.data() as UserProfile);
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

  // Aprendizado de categorização: carrega o mapa salvo do usuário
  useEffect(() => {
    if (!user || !isAuthReady) return;
    const ref = doc(db, 'userSettings', user.uid);
    const unsubscribe = onSnapshot(ref, (snap) => {
      if (snap.exists()) {
        const data = snap.data() as { categoryMappings?: Record<string, string> } | undefined;
        setLearnedCategories(data?.categoryMappings || {});
      } else {
        setLearnedCategories({});
      }
    }, () => setLearnedCategories({}));
    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Budgets Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const q = query(
      collection(db, 'budgets'),
      where('userId', '==', user.uid)
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const bgs = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Budget[];
      setBudgets(bgs);
    }, (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'budgets');
      } catch (e) {
        console.error(e);
      }
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Accounts Listener
  useEffect(() => {
    if (!user || !isAuthReady) return;

    const q = query(
      collection(db, 'accounts'),
      where('userId', '==', user.uid),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const accs = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Account[];
      setAccounts(accs);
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
      // Para análise e orçamento, respeita o viewMode (Compra vs Vencimento)
      const dateToUse = (viewMode === 'due' && tx.paymentType === 'credit' && tx.dueDate) 
        ? (tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate!))
        : (tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date));
      
      return isWithinInterval(dateToUse, { start, end }) && 
             (selectedAccountId === 'all' || tx.accountId === selectedAccountId);
    });
  }, [transactions, filterMonth, dateRange, selectedAccountId, viewMode]);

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
          
          if (analysisLevel === 'category' && cat?.parentId) {
            const parent = allCategories.find(p => p.id === cat.parentId);
            if (parent) {
              categoryName = parent.name;
              categoryColor = parent.color;
            } else {
              categoryColor = cat.color;
            }
          } else if (cat) {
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
  }, [analysisTransactions, allCategories, analysisLevel]);

  const budgetProgress = useMemo(() => {
    const monthStr = format(filterMonth, 'yyyy-MM');
    const currentBudgets = budgets.filter(b => b.month === monthStr);
    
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
  }, [budgets, categoryData, filterMonth, allCategories]);

  const dailyBalanceData = useMemo(() => {
    const start = startOfMonth(filterMonth);
    const end = endOfMonth(filterMonth);
    const days = eachDayOfInterval({ start, end });

    return days.map(day => {
      let totalBalance = 0;

      accounts
        .filter(acc => selectedAccountId === 'all' || acc.id === selectedAccountId)
        .forEach(acc => {
        let initialDate: Date;
        if (acc.initialBalanceDate instanceof Timestamp) {
          initialDate = acc.initialBalanceDate.toDate();
        } else if (acc.initialBalanceDate) {
          initialDate = new Date(acc.initialBalanceDate);
        } else {
          initialDate = new Date(0);
        }
        
        if (isNaN(initialDate.getTime())) {
          initialDate = new Date(0);
        }
        
        // Se o dia atual for anterior à data do saldo inicial, não contamos essa conta ainda
        if (isBefore(day, startOfDay(initialDate)) && !isSameDay(day, initialDate)) {
          return;
        }

        let currentAccBalance = Number(acc.initialBalance) || 0;

        // Somar todas as transações desta conta que ocorreram entre a data inicial e o dia atual
        transactions.filter(tx => tx.accountId === acc.id).forEach(tx => {
          // Crédito: vencimento da fatura. Débito aberto: não mexe.
          // Débito pago: data do pagamento (paidAt).
          const txDate = effectiveBalanceDate(tx);
          if (!txDate) return;

          if (isAfter(startOfDay(txDate), startOfDay(initialDate)) || isSameDay(txDate, initialDate)) {
            if (isBefore(startOfDay(txDate), startOfDay(day)) || isSameDay(txDate, day)) {
              const amount = Number(tx.amount) || 0;
              if (tx.type === 'income') currentAccBalance += amount;
              else currentAccBalance -= amount;
            }
          }
        });

        totalBalance += currentAccBalance;
      });

      return {
        date: format(day, 'dd/MM'),
        balance: totalBalance
      };
    });
  }, [accounts, transactions, filterMonth, selectedAccountId]);

  const chartOffset = useMemo(() => {
    const dataMax = Math.max(...dailyBalanceData.map((i) => i.balance));
    const dataMin = Math.min(...dailyBalanceData.map((i) => i.balance));

    if (dataMax <= 0) return 0;
    if (dataMin >= 0) return 1;

    return dataMax / (dataMax - dataMin);
  }, [dailyBalanceData]);

  const handleAddTransaction = async (data: TransactionFormData) => {
    if (!user) return;
    try {
      const { installments, isRecurring, recurringMonths, frequency, toAccountId, isPaid: formIsPaid, paidAt: formPaidAt, ...baseData } = data;
      const numInstallments = parseInt(String(installments)) || 1;
      const numRecurring = isRecurring ? (parseInt(String(recurringMonths)) || 12) : 1;
      const totalIterations = Math.max(numInstallments, numRecurring);
      
      const groupId = totalIterations > 1 ? (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15)) : undefined;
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
          await addDoc(collection(db, 'transactions'), sourceData);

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
          await addDoc(collection(db, 'transactions'), destData);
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

          await addDoc(collection(db, 'transactions'), transactionData);
        }
      }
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
            batch.update(doc(db, 'accounts', acc.id), { isFavorite: false });
          }
        });
        const newDocRef = doc(collection(db, 'accounts'));
        batch.set(newDocRef, {
          ...data,
          userId: user.uid,
          createdAt: Timestamp.now()
        });
        await batch.commit();
      } else {
        await addDoc(collection(db, 'accounts'), {
          ...data,
          userId: user.uid,
          createdAt: Timestamp.now()
        });
      }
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
            batch.update(doc(db, 'accounts', acc.id), { isFavorite: false });
          }
        });
        batch.update(doc(db, 'accounts', id), {
          ...data,
          updatedAt: Timestamp.now()
        });
        await batch.commit();
      } else {
        await updateDoc(doc(db, 'accounts', id), {
          ...data,
          updatedAt: Timestamp.now()
        });
      }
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
  ): Promise<{ imported: number; skipped: number; futureInstallments: number; skippedTransactions?: FaturaTransaction[]; futureInstallmentsList?: Array<{ description: string; amount: number; installment: number; totalInstallments: number; dueDate: string }> }> => {
    if (!user) throw new Error('Sessão expirada. Faça login novamente.');

    const accountId = selectedAccountId || accounts.find(acc => acc.type === 'credit' || acc.type === 'hybrid')?.id || accounts[0]?.id;
    if (!accountId) throw new Error('Nenhuma conta encontrada para vincular as transações.');

    const creditAccount = accounts.find(acc => acc.id === accountId);
    const createFuture = options.createFutureInstallments !== false;

    // 🔒 Deduplicação: lê as transações existentes DIRETO do Firestore (não do estado
    // React), para não depender do timing do onSnapshot — se a importação anterior
    // acabou de gravar as parcelas futuras, o estado pode ainda estar desatualizado.
    const existingGroups = new Map<string, number[]>();
    const existingByDate = new Map<string, boolean>();
    try {
      const snap = await getDocs(query(collection(db, 'transactions'), where('userId', '==', user.uid)));
      snap.forEach((docSnap) => {
        const tx = { id: docSnap.id, ...docSnap.data() } as Transaction & { installmentTotal?: number };
        const total = Number(tx.totalInstallments ?? tx.installmentTotal ?? 0);
        if (total > 1) {
          const key = hashGroupId(tx);
          const amt = Number(tx.amount || 0);
          const list = existingGroups.get(key) || [];
          if (!list.some((a) => Math.abs(a - amt) < 0.005)) list.push(amt);
          existingGroups.set(key, list);
        }
        existingByDate.set(transactionKey(tx), true);
      });
    } catch (e) {
      console.warn('[dedup] falha ao ler Firestore, usando estado local:', e);
      transactions.forEach((tx) => {
        const total = Number(tx.totalInstallments ?? (tx as Transaction & { installmentTotal?: number }).installmentTotal ?? 0);
        if (total > 1) {
          const key = hashGroupId(tx);
          const amt = Number(tx.amount || 0);
          const list = existingGroups.get(key) || [];
          if (!list.some((a) => Math.abs(a - amt) < 0.005)) list.push(amt);
          existingGroups.set(key, list);
        }
        existingByDate.set(transactionKey(tx), true);
      });
    }

    const { newTransactions, skipped } = filterDuplicates(extractedTransactions, existingGroups, existingByDate);
    if (newTransactions.length === 0) {
      return {
        imported: 0,
        skipped: skipped.length,
        futureInstallments: 0,
        skippedTransactions: skipped,
        futureInstallmentsList: [],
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

    // Firestore aceita até 500 operações por batch — envia em blocos de 400.
    try {
      for (let i = 0; i < payloads.length; i += 400) {
        const batch = writeBatch(db);
        payloads.slice(i, i + 400).forEach((payload) => {
          batch.set(doc(colRef), payload);
        });
        await batch.commit();
      }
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
    };
  };
  const handleDeleteAccount = async (id: string) => {
    try {
      await deleteDoc(doc(db, 'accounts', id));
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
        const batch = writeBatch(db);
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
            batch.update(doc(db, 'transactions', tx.id), updateData);
          }
        });
        
        await batch.commit();
        setToast({ message: `${futureTransactions.length} transações atualizadas com sucesso!`, type: 'success' });
      } else {
        await updateDoc(doc(db, 'transactions', editingTransaction.id), {
          ...baseData,
          ...paidUpdate,
          date: Timestamp.fromDate(purchaseDate),
          dueDate: Timestamp.fromDate(dueDate),
          splits: data.splits || null
        });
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

  /** Recria documentos apagados preservando o mesmo ID. */
  const restoreTransactions = async (docs: Array<{ id: string; data: Omit<Transaction, 'id'> }>) => {
    if (docs.length === 0) return;
    try {
      const batch = writeBatch(db);
      docs.forEach((d) => batch.set(doc(db, 'transactions', d.id), d.data));
      await batch.commit();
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
      const batch = writeBatch(db);
      legs.forEach(t => batch.delete(doc(db, 'transactions', t.id)));
      await batch.commit();
      toastDeleted('Pagamento da fatura excluído.', snapshots);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, 'transactions-invoice-payment');
    }
  };

  /** Marca cobrança aberta como paga/recebida (hoje) ou reabre. */
  const handleTogglePaid = async (tx: Transaction) => {
    try {
      if (isOpen(tx)) {
        await updateDoc(doc(db, 'transactions', tx.id), {
          isPaid: true,
          paidAt: Timestamp.fromDate(startOfDay(new Date())),
        });
        setToast({ message: tx.type === 'income' ? 'Marcado como recebido!' : 'Marcado como pago!', type: 'success' });
      } else {
        await updateDoc(doc(db, 'transactions', tx.id), { isPaid: false, paidAt: null });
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
        await deleteDoc(doc(db, 'transactions', id));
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
      const batch = writeBatch(db);
      transactions.forEach((tx) => {
        batch.delete(doc(db, 'transactions', tx.id));
      });
      await batch.commit();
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
        <AccessDeniedView onLogout={logout} userEmail={user.email || ''} />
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
                  const reminderDays = userProfile?.reminderDaysBefore !== undefined ? userProfile.reminderDaysBefore : 3;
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
                onClick={logout}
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
                      formatter={(value) => [formatCurrency(Number(value)), 'Saldo']}
                    />
                    <Area 
                      type="monotone" 
                      dataKey="balance" 
                      stroke="url(#strokeBalance)" 
                      strokeWidth={3}
                      fillOpacity={1} 
                      fill="url(#colorBalance)" 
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

        {/* New Analysis Section at the bottom */}
        <div className="mt-12 space-y-6">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">Análise Detalhada</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">Entenda seu comportamento de consumo e orçamentos.</p>
            </div>
            
            {/* Analysis Mode Toggles */}
            <div className="flex flex-wrap gap-3">
              {/* View Mode Toggle (Date basis) */}
              <div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl shadow-inner">
                <button
                  onClick={() => setViewMode('due')}
                  className={cn(
                    "px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2",
                    viewMode === 'due' 
                      ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" 
                      : "text-slate-500 dark:text-slate-400 hover:text-slate-700"
                  )}
                >
                  <Calendar className="w-4 h-4" />
                  <span>Vencimento</span>
                </button>
                <button
                  onClick={() => setViewMode('purchase')}
                  className={cn(
                    "px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2",
                    viewMode === 'purchase' 
                      ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" 
                      : "text-slate-500 dark:text-slate-400 hover:text-slate-700"
                  )}
                >
                  <PlusCircle className="w-4 h-4" />
                  <span>Compra</span>
                </button>
              </div>

              {/* Category/Subcategory Toggle */}
              <div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl shadow-inner">
                <button
                  onClick={() => setAnalysisLevel('category')}
                  className={cn(
                    "px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2",
                    analysisLevel === 'category' 
                      ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" 
                      : "text-slate-500 dark:text-slate-400 hover:text-slate-700"
                  )}
                >
                  <LayoutGrid className="w-4 h-4" />
                  <span>Categorias</span>
                </button>
                <button
                  onClick={() => setAnalysisLevel('subcategory')}
                  className={cn(
                    "px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-2",
                    analysisLevel === 'subcategory' 
                      ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" 
                      : "text-slate-500 dark:text-slate-400 hover:text-slate-700"
                  )}
                >
                  <Layers className="w-4 h-4" />
                  <span>Subcategorias</span>
                </button>
              </div>

            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            <div className="lg:col-span-2 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm">
              <h3 className="text-lg font-semibold mb-6 text-slate-900 dark:text-slate-100">Análise de Gastos por Categoria</h3>
              <div className="h-[400px] w-full">
                {categoryData.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart 
                      data={categoryData} 
                      layout="vertical"
                      margin={{ left: 20, right: 30, top: 0, bottom: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" horizontal={true} vertical={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                      <XAxis 
                        type="number" 
                        axisLine={false} 
                        tickLine={false} 
                        tick={{fill: '#64748b', fontSize: 10}}
                        tickFormatter={(value) => formatCurrency(value)}
                      />
                      <YAxis 
                        dataKey="name" 
                        type="category" 
                        axisLine={false} 
                        tickLine={false} 
                        tick={{fill: '#64748b', fontSize: 11}}
                        width={100}
                      />
                      <Tooltip 
                        formatter={(value) => {
                          const total = categoryData.reduce((acc, curr) => acc + curr.value, 0);
                          const percent = ((Number(value) / total) * 100).toFixed(1);
                          return [`${formatCurrency(Number(value))} (${percent}%)`, 'Valor'];
                        }}
                        contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)' }}
                        cursor={{ fill: '#f8fafc', opacity: 0.1 }}
                      />
                      <Bar 
                        dataKey="value" 
                        radius={[0, 6, 6, 0]} 
                        barSize={20} 
                        className="cursor-pointer outline-none"
                        onClick={(data) => {
                          if (data && data.name) {
                            setCategoryFilter(data.name);
                            const extratoSection = document.getElementById('extrato-section');
                            if (extratoSection) extratoSection.scrollIntoView({ behavior: 'smooth' });
                          }
                        }}
                      >
                        {categoryData.map((entry, index) => (
                          <Cell key={`cell-${index}`} fill={entry.color} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="flex items-center justify-center h-full text-slate-400 dark:text-slate-500">
                    Sem dados para este período
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-8">
              <div className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm">
                <h3 className="text-lg font-semibold mb-6 text-slate-900 dark:text-slate-100">Distribuição de Despesas</h3>
                <div className="h-[250px] w-full">
                  {categoryData.length > 0 ? (
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={categoryData}
                          cx="50%"
                          cy="50%"
                          innerRadius={60}
                          outerRadius={80}
                          paddingAngle={5}
                          dataKey="value"
                          onClick={(data) => {
                            if (data && data.name) {
                              setCategoryFilter(data.name);
                              const extratoSection = document.getElementById('extrato-section');
                              if (extratoSection) extratoSection.scrollIntoView({ behavior: 'smooth' });
                            }
                          }}
                        >
                          {categoryData.map((entry, index) => (
                            <Cell key={`cell-${index}`} fill={entry.color} className="cursor-pointer outline-none" />
                          ))}
                        </Pie>
                        <Tooltip 
                          formatter={(value) => {
                            const total = categoryData.reduce((acc, curr) => acc + curr.value, 0);
                            const percent = ((Number(value) / total) * 100).toFixed(1);
                            return [`${formatCurrency(Number(value))} (${percent}%)`, 'Valor'];
                          }}
                          contentStyle={{ 
                            backgroundColor: '#1e293b', 
                            borderRadius: '12px', 
                            border: 'none', 
                            boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)',
                            color: '#f8fafc'
                          }}
                          itemStyle={{ color: '#f8fafc' }}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  ) : (
                    <div className="flex items-center justify-center h-full text-slate-400 dark:text-slate-500">
                      Nenhuma despesa registrada
                    </div>
                  )}
                </div>
                <div className="mt-4 space-y-2">
                  {(() => {
                    const total = categoryData.reduce((acc, curr) => acc + curr.value, 0);
                    return categoryData.slice(0, 5).map((cat, i) => {
                      const percent = total > 0 ? ((cat.value / total) * 100).toFixed(1) : '0';
                      return (
                        <div key={i} className="flex justify-between items-center text-sm">
                          <div className="flex items-center gap-2">
                            <div className="w-3 h-3 rounded-full" style={{ backgroundColor: cat.color }} />
                            <span className="text-slate-600 dark:text-slate-400">{cat.name}</span>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-slate-800 px-1.5 py-0.5 rounded border border-slate-100 dark:border-slate-700">
                              {percent}%
                            </span>
                            <span className="font-medium text-slate-900 dark:text-slate-100">
                              {formatCurrency(cat.value)}
                            </span>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>

              {/* Orçamentos do Mês - MOVED HERE */}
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
    ) : activeView === 'investments' ? (
      <Suspense fallback={<LazyFallback />}>
        <InvestmentsView
          userId={user.uid}
          formatCurrency={formatCurrency}
          isPrivateMode={isPrivateMode}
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
                  budgets={budgets}
                  categories={allCategories.filter(c => c.type === 'expense' || c.type === 'both')}
                  currentMonth={format(filterMonth, 'yyyy-MM')}
                  formatValue={formatCurrency}
                  onSave={async (category, amount) => {
                    if (!user) return;
                    const monthStr = format(filterMonth, 'yyyy-MM');
                    const existing = budgets.find(b => b.category === category && b.month === monthStr);
                    if (existing) {
                      await updateDoc(doc(db, 'budgets', existing.id), { amount });
                    } else {
                      await addDoc(collection(db, 'budgets'), {
                        userId: user.uid,
                        category,
                        amount,
                        month: monthStr,
                        createdAt: Timestamp.now()
                      });
                    }
                  }}
                  onDelete={async (id) => {
                    await deleteDoc(doc(db, 'budgets', id));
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
                  accounts={accounts}
                  categories={allCategories}
                  onImport={async (transactions) => {
                    if (!user) return;
                    try {
                      for (const tx of transactions) {
                        await addDoc(collection(db, 'transactions'), {
                          ...tx,
                          userId: user.uid,
                          createdAt: Timestamp.now()
                        });
                      }
                      setShowImportModal(false);
                    } catch (error) {
                      handleFirestoreError(error, OperationType.WRITE, 'transactions');
                    }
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
                      await deleteDoc(doc(db, 'transactions', transactionToDelete.id));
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
                      const batch = writeBatch(db);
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
                      futureTransactions.forEach(tx => {
                        batch.delete(doc(db, 'transactions', tx.id));
                      });
                      const snapshots = futureTransactions.map(snapshotForUndo);
                      await batch.commit();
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
                  const reminderDays = userProfile?.reminderDaysBefore !== undefined ? userProfile.reminderDaysBefore : 3;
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
                  Você será notificado {userProfile?.reminderDaysBefore || 3} dias antes do vencimento.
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
