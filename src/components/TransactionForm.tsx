import { Timestamp } from '../firebase';
import { suggestCategory } from '../services/categorySuggestion';
import { calculateDueDate } from '../services/dueDate';
import { appliesToPaidStatus, defaultPaidForNewTx, effectiveBalanceDate } from '../services/paidStatus';
import { type Account, type Category, type Transaction, type TransactionFormData } from '../types';
import { cn } from '../utils/cn';
import { addMonths, eachDayOfInterval, endOfMonth, format, isAfter, isBefore, isSameDay, parseISO, startOfDay, startOfMonth } from 'date-fns';
import { AlertTriangle, ArrowRightLeft, Calendar, CheckCircle2, Clock, CreditCard, DollarSign, Edit, Layers, List, Plus, RefreshCcw, Sparkles, Tag, Trash2, Wallet } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';

export function TransactionForm({ onSubmit, onCancel, categories: allCategories, accounts, initialData, transactions, learnedCategories = {}, formatCurrency }: { onSubmit: (data: TransactionFormData) => Promise<void>, onCancel: () => void, categories: Category[], accounts: Account[], initialData?: Transaction, transactions: Transaction[], learnedCategories?: Record<string, string>, formatCurrency: (val: number) => string }) {
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [updateFuture, setUpdateFuture] = useState(false);
  const [isAutoCategorizing, setIsAutoCategorizing] = useState(false);
  const [formData, setFormData] = useState({
    amount: initialData ? initialData.amount.toString() : '',
    type: initialData ? initialData.type : 'expense' as 'income' | 'expense' | 'transfer',
    paymentType: initialData ? initialData.paymentType : (() => {
      const initialAccountId = accounts.find(a => a.isFavorite)?.id || accounts[0]?.id || '';
      const initialAccount = accounts.find(a => a.id === initialAccountId);
      if (initialAccount?.favoritePaymentType) {
        return initialAccount.favoritePaymentType;
      }
      return (initialAccount?.type === 'credit' ? 'credit' : 'debit') as 'credit' | 'debit';
    })(),
    category: initialData ? initialData.category : '',
    description: initialData ? initialData.description : '',
    accountId: initialData ? initialData.accountId : (accounts.find(a => a.isFavorite)?.id || accounts[0]?.id || ''),
    toAccountId: '',
    installments: initialData ? (initialData.totalInstallments?.toString() || '1') : '1',
    isRecurring: initialData ? (initialData.isRecurring || false) : false,
    frequency: initialData ? (initialData.frequency || 'monthly') : 'monthly' as 'weekly' | 'monthly' | 'yearly',
    recurringMonths: '12',
    date: (() => {
      if (!initialData) return format(new Date(), 'yyyy-MM-dd');
      const d = initialData.date instanceof Timestamp ? initialData.date.toDate() : new Date(initialData.date);
      return isNaN(d.getTime()) ? format(new Date(), 'yyyy-MM-dd') : format(d, 'yyyy-MM-dd');
    })(),
    dueDate: (() => {
      if (!initialData?.dueDate) return '';
      const d = initialData.dueDate instanceof Timestamp ? initialData.dueDate.toDate() : new Date(initialData.dueDate);
      return isNaN(d.getTime()) ? '' : format(d, 'yyyy-MM-dd');
    })(),
    // undefined = não mexido: vale o padrão inteligente (novo) ou o
    // estado atual (edição, incl. legado sem campo = pago).
    isPaid: initialData ? initialData.isPaid : undefined as boolean | undefined,
    paidAt: (() => {
      const raw = initialData?.paidAt ?? initialData?.date;
      if (!raw) return '';
      const d = raw instanceof Timestamp ? raw.toDate() : new Date(raw as string);
      return isNaN(d.getTime()) ? '' : format(d, 'yyyy-MM-dd');
    })(),
    isSplit: initialData?.splits && initialData.splits.length > 0 ? true : false,
    splits: initialData?.splits ? initialData.splits.map(s => ({ category: s.category, amount: s.amount.toString() })) : [{ category: '', amount: '' }]
  });

  // Conta padrão: se o formulário abriu antes das contas carregarem, o select
  // mostrava a primeira conta mas o estado ficava vazio (erro "selecione uma conta").
  useEffect(() => {
    if (initialData || formData.accountId || accounts.length === 0) return;
    const preferred = accounts.find(a => a.isFavorite)?.id || accounts[0].id;
    setFormData(prev => (prev.accountId ? prev : { ...prev, accountId: preferred }));
  }, [accounts, formData.accountId, initialData]);

  // Intelligent Categorization logic
  useEffect(() => {
    if (initialData || formData.isSplit || !formData.description || formData.description.length < 3) return;

    const timer = setTimeout(() => {
      // Mesma premissa da importação de fatura: aprendizado salvo e, depois,
      // categoria mais frequente entre lançamentos com descrição igual/parecida.
      const suggestion = suggestCategory(formData.description, transactions, learnedCategories);

      if (suggestion && suggestion.category !== formData.category) {
        setIsAutoCategorizing(true);
        setFormData(prev => ({ ...prev, category: suggestion.category }));
        setTimeout(() => setIsAutoCategorizing(false), 2000);
      }
    }, 800); // Debounce

    return () => clearTimeout(timer);
  }, [formData.description, transactions, initialData, formData.isSplit, learnedCategories]);

  const categories = useMemo(() => {
    return allCategories
      .filter(c => c.type === (formData.type === 'transfer' ? 'expense' : formData.type) || c.type === 'both')
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allCategories, formData.type]);

  const selectedAccount = accounts.find(a => a.id === formData.accountId);
  const prevTriggers = useRef(initialData ? {
    date: formData.date,
    accountId: formData.accountId,
    paymentType: formData.paymentType
  } : {
    date: '',
    accountId: '',
    paymentType: ''
  });
  const lastSyncAccountIdRef = useRef(initialData ? formData.accountId : '');

  // Set default category when type changes
  useEffect(() => {
    if (formData.type === 'transfer') {
      if (formData.category !== 'Transferência' || formData.paymentType !== 'debit') {
        setFormData(prev => ({ ...prev, category: 'Transferência', paymentType: 'debit' }));
      }
      return;
    }
    if (categories.length > 0 && !categories.find(c => c.name === formData.category)) {
      setFormData(prev => ({ ...prev, category: categories[0].name }));
    }
  }, [formData.type, categories, formData.category, formData.paymentType]);

  // Sync payment type with account type / favorite payment type
  useEffect(() => {
    if (selectedAccount) {
      const isAccountChanged = lastSyncAccountIdRef.current !== formData.accountId;
      lastSyncAccountIdRef.current = formData.accountId;

      if (isAccountChanged) {
        const favType = selectedAccount.favoritePaymentType || (selectedAccount.type === 'credit' ? 'credit' : 'debit');
        const supportsCredit = selectedAccount.type === 'credit' || selectedAccount.type === 'hybrid' || selectedAccount.favoritePaymentType === 'credit';
        const supportsDebit = selectedAccount.type !== 'credit';

        if (favType === 'credit' && supportsCredit) {
          setFormData(prev => ({ ...prev, paymentType: 'credit' }));
        } else if (favType === 'debit' && supportsDebit) {
          setFormData(prev => ({ ...prev, paymentType: 'debit' }));
        }
      } else {
        const supportsCredit = selectedAccount.type === 'credit' || selectedAccount.type === 'hybrid' || selectedAccount.favoritePaymentType === 'credit';
        const supportsDebit = selectedAccount.type !== 'credit';

        if (formData.paymentType === 'credit' && !supportsCredit) {
          setFormData(prev => ({ ...prev, paymentType: 'debit' }));
        } else if (formData.paymentType === 'debit' && !supportsDebit) {
          setFormData(prev => ({ ...prev, paymentType: 'credit' }));
        }
      }
    }
  }, [formData.accountId, selectedAccount?.id, selectedAccount?.type, selectedAccount?.favoritePaymentType, formData.paymentType]);

  // Update due date automatically for credit card transactions
  useEffect(() => {
    // Only recalculate if the triggers (date, account, paymentType) actually changed
    const triggersChanged = prevTriggers.current.date !== formData.date || 
                            prevTriggers.current.accountId !== formData.accountId ||
                            prevTriggers.current.paymentType !== formData.paymentType;

    if (triggersChanged) {
      prevTriggers.current = { 
        date: formData.date, 
        accountId: formData.accountId, 
        paymentType: formData.paymentType 
      };

      if (formData.paymentType === 'credit' && selectedAccount && formData.date) {
        const closingDay = selectedAccount.closingDay || 5;
        const dueDay = selectedAccount.dueDay || 15;
        const dateObj = new Date(formData.date + 'T12:00:00');
        if (!isNaN(dateObj.getTime())) {
          const calculated = calculateDueDate(dateObj, closingDay, dueDay);
          const formattedCalculated = format(calculated, 'yyyy-MM-dd');
          
          if (formData.dueDate !== formattedCalculated) {
            setFormData(prev => ({ ...prev, dueDate: formattedCalculated }));
          }
        }
      }
      // Débito mantém o vencimento informado (boleto/cobrança futura).
    }
  }, [formData.date, formData.accountId, formData.paymentType, selectedAccount?.closingDay, selectedAccount?.dueDay]);

  const projectionData = useMemo(() => {
    const amount = parseFloat(formData.amount.replace(',', '.'));
    if (isNaN(amount) || amount <= 0 || formData.type !== 'expense') return null;

    const simDate = parseISO(formData.date);
    const numInstallments = parseInt(formData.installments) || 1;
    
    // Projetar para os próximos 4 meses
    const start = startOfMonth(new Date());
    const end = endOfMonth(addMonths(new Date(), 4));
    const days = eachDayOfInterval({ start, end });

    let firstNegative: { date: string, balance: number } | null = null;

    for (const day of days) {
      let totalBalance = 0;

      accounts.forEach(acc => {
        let initialDate: Date;
        if (acc.initialBalanceDate instanceof Timestamp) {
          initialDate = acc.initialBalanceDate.toDate();
        } else if (acc.initialBalanceDate) {
          initialDate = new Date(acc.initialBalanceDate);
        } else {
          initialDate = new Date(0);
        }
        
        if (isBefore(day, startOfDay(initialDate)) && !isSameDay(day, initialDate)) {
          return;
        }

        let currentAccBalance = Number(acc.initialBalance) || 0;

        // Transações reais (excluindo a que estamos editando se for o caso)
        transactions
          .filter(tx => tx.accountId === acc.id && tx.id !== initialData?.id)
          .forEach(tx => {
            const txDate = effectiveBalanceDate(tx);
            if (!txDate) return;
            if (isAfter(startOfDay(txDate), startOfDay(initialDate)) || isSameDay(txDate, initialDate)) {
              if (isBefore(startOfDay(txDate), startOfDay(day)) || isSameDay(txDate, day)) {
                if (tx.type === 'income') currentAccBalance += Number(tx.amount);
                else currentAccBalance -= Number(tx.amount);
              }
            }
          });

        // Transação atual sendo preenchida
        if (acc.id === formData.accountId) {
          for (let i = 0; i < numInstallments; i++) {
            let simTxDate = simDate;
            if (formData.paymentType === 'credit' && selectedAccount?.closingDay && selectedAccount?.dueDay) {
              const purchaseDate = addMonths(simDate, i);
              simTxDate = calculateDueDate(purchaseDate, selectedAccount.closingDay, selectedAccount.dueDay);
            } else {
              simTxDate = addMonths(simDate, i);
            }

            if (isBefore(startOfDay(simTxDate), startOfDay(day)) || isSameDay(simTxDate, day)) {
              const instAmount = amount / numInstallments;
              if (formData.type === 'income') currentAccBalance += instAmount;
              else currentAccBalance -= instAmount;
            }
          }
        }

        totalBalance += currentAccBalance;
      });

      if (totalBalance < 0 && !firstNegative) {
        firstNegative = { date: format(day, 'dd/MM'), balance: totalBalance };
        break; // Já encontramos o primeiro dia negativo, podemos parar
      }
    }

    return firstNegative;
  }, [formData.amount, formData.date, formData.type, formData.accountId, formData.installments, formData.paymentType, accounts, transactions, initialData, selectedAccount]);

  const paidApplicable = appliesToPaidStatus({
    type: formData.type,
    paymentType: formData.paymentType,
    category: formData.category,
    date: formData.date,
  });
  const defaultPaid = defaultPaidForNewTx({
    type: formData.type,
    paymentType: formData.paymentType,
    category: formData.category,
    date: parseISO(formData.date),
    dueDate: formData.dueDate ? parseISO(formData.dueDate) : null,
  }).isPaid;
  const displayPaid = formData.isPaid ?? (initialData ? true : defaultPaid);

  if (accounts.length === 0) {
    return (
      <div className="text-center py-8">
        <p className="text-slate-500 mb-4">Você precisa criar uma conta primeiro.</p>
        <button 
          type="button"
          onClick={onCancel}
          className="px-6 py-2 bg-indigo-600 text-white rounded-xl"
        >
          Voltar
        </button>
      </div>
    );
  }

  return (
    <form className="space-y-4" onSubmit={async (e) => {
      e.preventDefault();
      if (isSubmitting) return;
      
      setError(null);
      const amount = parseFloat(formData.amount.replace(',', '.'));
      
      if (isNaN(amount) || amount <= 0) {
        setError("Por favor, insira um valor válido maior que zero.");
        return;
      }

      let finalSplits = [];
      if (formData.isSplit) {
        let splitTotal = 0;
        for (const split of formData.splits) {
          const splitAmount = parseFloat(split.amount.replace(',', '.'));
          if (isNaN(splitAmount) || splitAmount <= 0) {
            setError("Todos os valores da divisão devem ser válidos e maiores que zero.");
            return;
          }
          if (!split.category) {
            setError("Todas as divisões devem ter uma categoria selecionada.");
            return;
          }
          splitTotal += splitAmount;
          finalSplits.push({ category: split.category, amount: splitAmount });
        }

        if (Math.abs(splitTotal - amount) > 0.01) {
          setError(`A soma das divisões (${splitTotal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}) deve ser igual ao valor total (${amount.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}).`);
          return;
        }
      }
      
      if (!formData.isSplit && !formData.category) {
        setError("Por favor, selecione uma categoria.");
        return;
      }

      if (!formData.accountId) {
        setError("Por favor, selecione uma conta.");
        return;
      }

      if (formData.type === 'transfer' && !formData.toAccountId) {
        setError("Por favor, selecione a conta de destino.");
        return;
      }

      setIsSubmitting(true);
      try {
        await onSubmit({
          ...formData,
          amount,
          splits: formData.isSplit ? finalSplits : null,
          updateFuture
        });
      } catch (err) {
        setError("Ocorreu um erro ao salvar a transação. Por favor, tente novamente.");
        console.error(err);
      } finally {
        setIsSubmitting(false);
      }
    }}>
      {error && (
        <div className="p-3 bg-rose-50 border border-rose-100 text-rose-600 text-sm rounded-xl">
          {error}
        </div>
      )}
      <div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl mb-6">
        <button
          type="button"
          onClick={() => setFormData({ ...formData, type: 'expense', category: 'Alimentação' })}
          className={cn(
            "flex-1 py-2 rounded-lg text-sm font-semibold transition-all",
            formData.type === 'expense' ? "bg-white dark:bg-slate-700 text-rose-600 dark:text-rose-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
          )}
        >
          Despesa
        </button>
        <button
          type="button"
          onClick={() => setFormData({ ...formData, type: 'income', category: 'Salário' })}
          className={cn(
            "flex-1 py-2 rounded-lg text-sm font-semibold transition-all",
            formData.type === 'income' ? "bg-white dark:bg-slate-700 text-emerald-600 dark:text-emerald-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
          )}
        >
          Receita
        </button>
        <button
          type="button"
          onClick={() => setFormData({ ...formData, type: 'transfer', category: 'Transferência' })}
          className={cn(
            "flex-1 py-2 rounded-lg text-sm font-semibold transition-all",
            formData.type === 'transfer' ? "bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
          )}
        >
          Transferência
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5">
        {/* Conta e Tipo de Pagamento */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              <Wallet className="w-4 h-4 text-slate-400" />
              {formData.type === 'transfer' ? 'Origem' : 'Conta'}
            </label>
            <select
              value={formData.accountId}
              onChange={(e) => setFormData({ ...formData, accountId: e.target.value })}
              className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
            >
              {accounts.map(a => (
                <option key={a.id} value={a.id} className="dark:bg-slate-900">{a.name}</option>
              ))}
            </select>
          </div>
          {formData.type === 'transfer' ? (
            <div>
              <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                <ArrowRightLeft className="w-4 h-4 text-slate-400" />
                Destino
              </label>
              <select
                required
                value={formData.toAccountId}
                onChange={(e) => setFormData({ ...formData, toAccountId: e.target.value })}
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
              >
                <option value="" className="dark:bg-slate-900">Selecione a conta</option>
                {accounts.filter(a => a.id !== formData.accountId).map(a => (
                  <option key={a.id} value={a.id} className="dark:bg-slate-900">{a.name}</option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                <CreditCard className="w-4 h-4 text-slate-400" />
                Pagamento
              </label>
              <select
                value={formData.paymentType}
                onChange={(e) => setFormData({ ...formData, paymentType: e.target.value as 'credit' | 'debit' })}
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
              >
                {selectedAccount?.type !== 'credit' && <option value="debit" className="dark:bg-slate-900">Débito / Dinheiro</option>}
                {(selectedAccount?.type === 'credit' || selectedAccount?.type === 'hybrid' || selectedAccount?.favoritePaymentType === 'credit') && <option value="credit" className="dark:bg-slate-900">Cartão de Crédito</option>}
              </select>
            </div>
          )}
        </div>

        {/* Descrição */}
        <div>
          <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
            <Edit className="w-4 h-4 text-slate-400" />
            Descrição
          </label>
          <div className="relative">
            <input
              type="text"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
              placeholder="Ex: Aluguel, Supermercado, Salário..."
            />
            <AnimatePresence>
              {isAutoCategorizing && (
                <motion.div 
                  initial={{ opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="absolute -top-6 right-0 text-[10px] font-bold text-indigo-600 dark:text-indigo-400 flex items-center gap-1"
                >
                  <Sparkles className="w-3 h-3" />
                  Categoria sugerida!
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Seletor de Dividir Transação */}
        {formData.type === 'expense' && (
          <div className="p-4 bg-slate-50/50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800 transition-all hover:border-indigo-100 dark:hover:border-indigo-900/30">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className={cn(
                  "p-2 rounded-lg transition-colors",
                  formData.isSplit ? "bg-indigo-100 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-400" : "bg-slate-100 dark:bg-slate-800 text-slate-400"
                )}>
                  <Layers className="w-4 h-4" />
                </div>
                <div className="flex flex-col">
                  <span className="text-sm font-semibold text-slate-700 dark:text-slate-300">Dividir Transação</span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Alocar em múltiplas categorias</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFormData({ ...formData, isSplit: !formData.isSplit })}
                className={cn(
                  "w-10 h-5 rounded-full transition-all relative",
                  formData.isSplit ? "bg-indigo-600" : "bg-slate-300 dark:bg-slate-700"
                )}
              >
                <div className={cn(
                  "absolute top-1 w-3 h-3 bg-white rounded-full transition-all shadow-sm",
                  formData.isSplit ? "right-1" : "left-1"
                )} />
              </button>
            </div>
          </div>
        )}

        {/* Categoria ou Divisão */}
        {!formData.isSplit ? (
          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              <Tag className="w-4 h-4 text-slate-400" />
              Categoria
            </label>
            <select
              value={formData.category}
              onChange={(e) => setFormData({ ...formData, category: e.target.value })}
              className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
            >
              {categories
                .filter(c => !c.parentId && (c.type === 'both' || c.type === formData.type))
                .map(parent => {
                  const subs = categories.filter(c => c.parentId === parent.id);
                  if (subs.length === 0) {
                    return <option key={parent.id} value={parent.name}>{parent.name}</option>;
                  }
                  return (
                    <optgroup key={parent.id} label={parent.name} className="dark:bg-slate-900">
                      <option value={parent.name}>{parent.name} (Geral)</option>
                      {subs.map(sub => (
                        <option key={sub.id} value={sub.name}>{sub.name}</option>
                      ))}
                    </optgroup>
                  );
                })}
            </select>
          </div>
        ) : (
          <div className="p-4 bg-slate-50/50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-3">
              <Layers className="w-4 h-4 text-slate-400" />
              Divisão por Categorias
            </label>
            <div className="space-y-3">
              {formData.splits.map((split, index) => (
                <div key={index} className="flex gap-2 items-start">
                  <div className="flex-1">
                    <select
                      value={split.category}
                      onChange={(e) => {
                        const newSplits = [...formData.splits];
                        newSplits[index].category = e.target.value;
                        setFormData({ ...formData, splits: newSplits });
                      }}
                      className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 text-slate-900 dark:text-slate-100"
                    >
                      <option value="">Categoria</option>
                      {categories
                        .filter(c => !c.parentId && (c.type === 'both' || c.type === formData.type))
                        .map(parent => {
                          const subs = categories.filter(c => c.parentId === parent.id);
                          if (subs.length === 0) {
                            return <option key={parent.id} value={parent.name}>{parent.name}</option>;
                          }
                          return (
                            <optgroup key={parent.id} label={parent.name} className="dark:bg-slate-900">
                              <option value={parent.name}>{parent.name} (Geral)</option>
                              {subs.map(sub => (
                                <option key={sub.id} value={sub.name}>{sub.name}</option>
                              ))}
                            </optgroup>
                          );
                        })}
                    </select>
                  </div>
                  <div className="w-32 relative">
                    <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[10px] text-slate-400 font-bold">R$</span>
                    <input
                      type="number"
                      step="0.01"
                      value={split.amount}
                      onChange={(e) => {
                        const newSplits = [...formData.splits];
                        newSplits[index].amount = e.target.value;
                        setFormData({ ...formData, splits: newSplits });
                      }}
                      className="w-full pl-7 pr-2 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 text-slate-900 dark:text-slate-100"
                      placeholder="0,00"
                    />
                  </div>
                  {formData.splits.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const newSplits = formData.splits.filter((_, i) => i !== index);
                        setFormData({ ...formData, splits: newSplits });
                      }}
                      className="p-2 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded-lg transition-all"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                onClick={() => {
                  setFormData({ ...formData, splits: [...formData.splits, { category: '', amount: '' }] });
                }}
                className="text-xs font-bold text-indigo-600 dark:text-indigo-400 flex items-center gap-1 hover:underline ml-1"
              >
                <Plus className="w-3 h-3" />
                Adicionar Categoria
              </button>
            </div>
          </div>
        )}

        {/* Valor e Parcelas */}
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              <DollarSign className="w-4 h-4 text-slate-400" />
              Valor
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold">R$</span>
              <input
                required
                type="number"
                step="0.01"
                value={formData.amount}
                onChange={(e) => setFormData({ ...formData, amount: e.target.value })}
                className="w-full pl-9 pr-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all font-bold text-lg"
                placeholder="0,00"
              />
            </div>
          </div>
          {formData.paymentType === 'credit' && (
            <div>
              <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                <List className="w-4 h-4 text-slate-400" />
                Parcelas
              </label>
              <input
                type="number"
                min="1"
                max="48"
                value={formData.installments}
                onChange={(e) => setFormData({ ...formData, installments: e.target.value })}
                className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
              />
            </div>
          )}
        </div>

        {/* Data e Vencimento */}
        <div className={cn("grid gap-4", formData.type !== 'transfer' ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1")}>
          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              <Calendar className="w-4 h-4 text-slate-400" />
              Data
            </label>
            <input
              required
              type="date"
              value={formData.date}
              onChange={(e) => setFormData({ ...formData, date: e.target.value })}
              className="w-full px-4 py-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
            />
          </div>
          {formData.type !== 'transfer' && (
            <div className="p-3 bg-indigo-50/50 dark:bg-indigo-900/20 rounded-xl border border-indigo-100 dark:border-indigo-800/50">
              <label className="flex items-center gap-2 text-xs font-bold text-indigo-700 dark:text-indigo-400 mb-1.5">
                <Calendar className="w-3 h-3" />
                {formData.paymentType === 'credit' ? 'Vencimento da Fatura' : 'Vencimento (opcional)'}
              </label>
              <input
                type="date"
                value={formData.dueDate}
                onChange={(e) => setFormData({ ...formData, dueDate: e.target.value })}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-indigo-200 dark:border-indigo-700 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 dark:focus:ring-indigo-400 outline-none text-slate-900 dark:text-slate-100 transition-all"
              />
            </div>
          )}
        </div>

        {/* Pago/Aberta (débito): cobrança futura nasce aberta e só mexe
            no saldo quando marcada como paga. */}
        {paidApplicable && (
          <div className="p-4 bg-slate-50/50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className={cn(
                  "p-2 rounded-lg transition-colors",
                  displayPaid ? "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400" : "bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400"
                )}>
                  {displayPaid ? <CheckCircle2 className="w-4 h-4" /> : <Clock className="w-4 h-4" />}
                </div>
                <div className="flex flex-col">
                  <span className="text-sm font-semibold text-slate-700 dark:text-slate-300">
                    {displayPaid ? (formData.type === 'income' ? 'Recebida' : 'Paga') : 'Aberta'}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    {displayPaid ? 'Já mexeu no saldo da conta' : 'Ainda não mexe no saldo'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFormData({ ...formData, isPaid: !displayPaid })}
                className={cn(
                  "w-12 h-6 rounded-full transition-all relative",
                  displayPaid ? "bg-emerald-600" : "bg-amber-500"
                )}
                title={displayPaid ? 'Marcar como aberta' : 'Marcar como paga'}
              >
                <div className={cn(
                  "absolute top-1 w-4 h-4 bg-white rounded-full transition-all shadow-sm",
                  displayPaid ? "right-1" : "left-1"
                )} />
              </button>
            </div>
            {displayPaid && (
              <div className="mt-3">
                <label className="block text-[10px] uppercase tracking-wider font-bold text-slate-400 dark:text-slate-500 mb-1">
                  {formData.type === 'income' ? 'Data do recebimento' : 'Data do pagamento'}
                </label>
                <input
                  type="date"
                  value={formData.paidAt || formData.date}
                  onChange={(e) => setFormData({ ...formData, paidAt: e.target.value, isPaid: true })}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500/20 text-slate-900 dark:text-slate-100"
                />
              </div>
            )}
          </div>
        )}

        {/* Toggles e Opções Extras */}
        <div className="space-y-3">
          {!formData.isSplit && (
            <div className="p-4 bg-slate-50/50 dark:bg-slate-800/50 rounded-2xl border border-slate-100 dark:border-slate-800 transition-all hover:border-indigo-100 dark:hover:border-indigo-900/30">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                  <div className={cn(
                    "p-2 rounded-lg transition-colors",
                    formData.isRecurring ? "bg-indigo-100 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-400" : "bg-slate-100 dark:bg-slate-800 text-slate-400"
                  )}>
                    <RefreshCcw className="w-4 h-4" />
                  </div>
                  <div className="flex flex-col">
                    <span className="text-sm font-semibold text-slate-700 dark:text-slate-300">Transação Recorrente</span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">Repetir automaticamente</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setFormData({ ...formData, isRecurring: !formData.isRecurring })}
                  className={cn(
                    "w-12 h-6 rounded-full transition-all relative",
                    formData.isRecurring ? "bg-indigo-600" : "bg-slate-300 dark:bg-slate-700"
                  )}
                >
                  <div className={cn(
                    "absolute top-1 w-4 h-4 bg-white rounded-full transition-all shadow-sm",
                    formData.isRecurring ? "right-1" : "left-1"
                  )} />
                </button>
              </div>

              <AnimatePresence>
                {formData.isRecurring && (
                  <motion.div 
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    className="grid grid-cols-2 gap-4 pt-3 border-t border-slate-200 dark:border-slate-700"
                  >
                    <div>
                      <label className="block text-[10px] uppercase tracking-wider font-bold text-slate-400 dark:text-slate-500 mb-1">Frequência</label>
                      <select
                        value={formData.frequency}
                        onChange={(e) => setFormData({ ...formData, frequency: e.target.value as 'weekly' | 'monthly' | 'yearly' })}
                        className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500/20 text-slate-900 dark:text-slate-100"
                      >
                        <option value="weekly" className="dark:bg-slate-900">Semanal</option>
                        <option value="monthly" className="dark:bg-slate-900">Mensal</option>
                        <option value="yearly" className="dark:bg-slate-900">Anual</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase tracking-wider font-bold text-slate-400 dark:text-slate-500 mb-1">Repetir por (vezes)</label>
                      <input
                        type="number"
                        min="2"
                        max="60"
                        value={formData.recurringMonths}
                        onChange={(e) => setFormData({ ...formData, recurringMonths: e.target.value })}
                        className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500/20 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}

          {initialData?.groupId && (
            <div className="p-4 bg-amber-50/50 dark:bg-amber-900/20 rounded-2xl border border-amber-100 dark:border-amber-800/50 transition-all">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className={cn(
                    "p-2 rounded-lg transition-colors",
                    updateFuture ? "bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400" : "bg-slate-100 dark:bg-slate-800 text-slate-400"
                  )}>
                    <RefreshCcw className="w-4 h-4" />
                  </div>
                  <div className="flex flex-col">
                    <span className="text-sm font-semibold text-slate-700 dark:text-slate-300">Atualizar próximas?</span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">Aplicar mudanças a todas as parcelas futuras</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setUpdateFuture(!updateFuture)}
                  className={cn(
                    "w-10 h-5 rounded-full transition-all relative",
                    updateFuture ? "bg-amber-600" : "bg-slate-300 dark:bg-slate-700"
                  )}
                >
                  <div className={cn(
                    "absolute top-1 w-3 h-3 bg-white rounded-full transition-all shadow-sm",
                    updateFuture ? "right-1" : "left-1"
                  )} />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {projectionData && (
        <motion.div 
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-800 rounded-xl flex items-start gap-3 mb-4"
        >
          <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-bold text-amber-800 dark:text-amber-400">Alerta de Fluxo de Caixa</p>
            <p className="text-xs text-amber-700 dark:text-amber-500 mt-1">
              Esta despesa fará seu saldo ficar negativo em <span className="font-bold">{projectionData.date}</span> (Projeção: {formatCurrency(projectionData.balance)}).
            </p>
          </div>
        </motion.div>
      )}

      <div className="flex gap-3 pt-4">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 py-3 border border-slate-200 dark:border-slate-700 rounded-xl font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
        >
          Cancelar
        </button>
        <button
          type="submit"
          disabled={isSubmitting}
          className={cn(
            "flex-1 py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed",
            isSubmitting && "animate-pulse"
          )}
        >
          {isSubmitting ? 'Salvando...' : (initialData ? 'Atualizar Transação' : 'Salvar Transação')}
        </button>
      </div>
    </form>
  );
}
