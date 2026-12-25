import { Timestamp } from '../firebase';
import { type Account, type Category, type Transaction } from '../types';
import { cn } from '../utils/cn';
import { TransactionItem } from './TransactionList';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { ArrowDownRight, ArrowUpRight, Calendar, CreditCard, Search, Wallet } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

export function InvoiceView({ transactions, accounts, onEdit, onDelete, categories, formatValue }: { 
  transactions: Transaction[], 
  accounts: Account[], 
  onEdit: (tx: Transaction) => void, 
  onDelete: (id: string) => void,
  categories: Category[],
  formatValue: (v: number) => string
}) {
  const creditAccounts = accounts.filter(acc => acc.type === 'credit' || acc.type === 'hybrid');
  const [selectedAccountId, setSelectedAccountId] = useState<string>(() => {
    const favorite = creditAccounts.find(a => a.isFavorite);
    return favorite?.id || creditAccounts[0]?.id || '';
  });
  const [monthFilter, setMonthFilter] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');

  useEffect(() => {
    if (!selectedAccountId && creditAccounts.length > 0) {
      const favorite = creditAccounts.find(a => a.isFavorite);
      setSelectedAccountId(favorite?.id || creditAccounts[0].id);
    }
  }, [creditAccounts, selectedAccountId]);

  const invoiceTransactions = useMemo(() => {
    if (!selectedAccountId) return [];
    let filtered = transactions.filter(tx => 
      tx.accountId === selectedAccountId && 
      tx.paymentType === 'credit'
    );

    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase().trim();
      filtered = filtered.filter(tx => 
        (tx.description?.toLowerCase().includes(term)) || 
        (tx.category?.toLowerCase().includes(term)) ||
        (tx.amount?.toString().includes(term))
      );
    }

    return filtered;
  }, [transactions, selectedAccountId, searchTerm]);

  const allMonths = useMemo(() => {
    const months = new Set<string>();
    invoiceTransactions.forEach(tx => {
      const dateToUse = tx.dueDate || tx.date;
      const date = dateToUse instanceof Timestamp ? dateToUse.toDate() : new Date(dateToUse);
      if (!isNaN(date.getTime())) {
        months.add(format(date, 'yyyy-MM'));
      }
    });
    return Array.from(months).sort((a, b) => b.localeCompare(a));
  }, [invoiceTransactions]);

  const invoices = useMemo(() => {
    const grouped: Record<string, Transaction[]> = {};
    invoiceTransactions.forEach(tx => {
      const dateToUse = tx.dueDate || tx.date;
      const date = dateToUse instanceof Timestamp ? dateToUse.toDate() : new Date(dateToUse);
      if (isNaN(date.getTime())) return;
      const key = format(date, 'yyyy-MM');
      
      if (monthFilter !== 'all' && key !== monthFilter) return;

      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(tx);
    });

    return Object.entries(grouped)
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, txs]) => ({
        month: key,
        transactions: txs.sort((a, b) => {
          const dateA = a.date instanceof Timestamp ? a.date.toDate() : new Date(a.date);
          const dateB = b.date instanceof Timestamp ? b.date.toDate() : new Date(b.date);
          return dateB.getTime() - dateA.getTime();
        }),
        total: txs.reduce((sum, tx) => {
          // Para auditoria de faturas, somamos o valor absoluto ou subtraímos se for receita?
          // Geralmente faturas são despesas. Se houver um estorno (receita), ele subtrai do total.
          return sum + (tx.type === 'expense' ? Number(tx.amount) : -Number(tx.amount));
        }, 0)
      }));
  }, [invoiceTransactions, monthFilter]);

  if (creditAccounts.length === 0) {
    return (
      <div className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
        <CreditCard className="w-12 h-12 text-slate-300 mx-auto mb-4" />
        <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Nenhum cartão de crédito encontrado</h3>
        <p className="text-slate-500 dark:text-slate-400">Adicione uma conta do tipo "Cartão de Crédito" para ver as faturas.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-20 sm:pb-0">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Auditoria de Faturas</h2>
          <p className="text-slate-500 dark:text-slate-400 text-sm">Visualize os gastos detalhados por fatura de cartão.</p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full lg:w-auto">
          <div className="relative flex-1 sm:min-w-[240px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <input 
              type="text"
              placeholder="Buscar na fatura..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm text-sm outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all"
            />
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="flex items-center gap-2 px-3 py-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm">
              <CreditCard className="w-4 h-4 text-slate-400 shrink-0" />
              <select 
                value={selectedAccountId}
                onChange={(e) => setSelectedAccountId(e.target.value)}
                className="text-sm font-semibold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-300"
              >
                {creditAccounts.map(acc => (
                  <option key={acc.id} value={acc.id}>{acc.name}</option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2 px-3 py-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm">
              <Calendar className="w-4 h-4 text-slate-400 shrink-0" />
              <select 
                value={monthFilter}
                onChange={(e) => setMonthFilter(e.target.value)}
                className="text-sm font-semibold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-300 capitalize"
              >
                <option value="all">Todos os Meses</option>
                {allMonths.map(month => (
                  <option key={month} value={month}>
                    {format(parseISO(month + '-01'), 'MMMM yyyy', { locale: ptBR })}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6">
        {invoices.map(invoice => (
          <div key={invoice.month} className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
            <div className="bg-slate-50 dark:bg-slate-800 px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
              <h3 className="font-bold text-slate-900 dark:text-slate-100 capitalize">
                {format(parseISO(invoice.month + '-01'), 'MMMM yyyy', { locale: ptBR })}
              </h3>
              <div className="text-right">
                <span className="text-xs text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Total da Fatura</span>
                <span className="text-lg font-bold text-rose-600 dark:text-rose-400">
                  {formatValue(invoice.total)}
                </span>
              </div>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {invoice.transactions.map(tx => (
                <TransactionItem 
                  key={tx.id} 
                  tx={tx} 
                  categories={categories}
                  accounts={accounts}
                  onEdit={onEdit} 
                  onDelete={onDelete} 
                  formatValue={formatValue}
                />
              ))}
            </div>
          </div>
        ))}
        {invoices.length === 0 && (
          <div className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
            <Search className="w-12 h-12 text-slate-300 mx-auto mb-4" />
            <p className="text-slate-500 dark:text-slate-400">Nenhuma transação encontrada para este cartão.</p>
          </div>
        )}
      </div>
    </div>
  );
}

export function DebitAuditView({ transactions, accounts, onEdit, onDelete, categories, formatValue }: { 
  transactions: Transaction[], 
  accounts: Account[], 
  onEdit: (tx: Transaction) => void, 
  onDelete: (id: string) => void,
  categories: Category[],
  formatValue: (v: number) => string
}) {
  const debitAccounts = accounts.filter(acc => acc.type !== 'credit');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [monthFilter, setMonthFilter] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'expense' | 'income'>('expense');

  const debitTransactions = useMemo(() => {
    let filtered = transactions.filter(tx => tx.paymentType === 'debit' && tx.category !== 'Transferência');

    if (selectedAccountId !== 'all') {
      filtered = filtered.filter(tx => tx.accountId === selectedAccountId);
    }

    if (typeFilter !== 'all') {
      filtered = filtered.filter(tx => tx.type === typeFilter);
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
  }, [transactions, selectedAccountId, typeFilter, searchTerm]);

  const allMonths = useMemo(() => {
    const months = new Set<string>();
    debitTransactions.forEach(tx => {
      const dateToUse = tx.date;
      const date = dateToUse instanceof Timestamp ? dateToUse.toDate() : new Date(dateToUse);
      if (!isNaN(date.getTime())) {
        months.add(format(date, 'yyyy-MM'));
      }
    });
    return Array.from(months).sort((a, b) => b.localeCompare(a));
  }, [debitTransactions]);

  const monthlyDebits = useMemo(() => {
    const grouped: Record<string, Transaction[]> = {};
    debitTransactions.forEach(tx => {
      const dateToUse = tx.date;
      const date = dateToUse instanceof Timestamp ? dateToUse.toDate() : new Date(dateToUse);
      if (isNaN(date.getTime())) return;
      const key = format(date, 'yyyy-MM');
      
      if (monthFilter !== 'all' && key !== monthFilter) return;

      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(tx);
    });

    return Object.entries(grouped)
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, txs]) => ({
        month: key,
        transactions: txs.sort((a, b) => {
          const dateA = a.date instanceof Timestamp ? a.date.toDate() : new Date(a.date);
          const dateB = b.date instanceof Timestamp ? b.date.toDate() : new Date(b.date);
          return dateB.getTime() - dateA.getTime();
        }),
        totalExpenses: txs.reduce((sum, tx) => {
          return sum + (tx.type === 'expense' ? Number(tx.amount) : 0);
        }, 0),
        totalIncome: txs.reduce((sum, tx) => {
          return sum + (tx.type === 'income' ? Number(tx.amount) : 0);
        }, 0)
      }));
  }, [debitTransactions, monthFilter]);

  return (
    <div className="space-y-6">
      {/* Title Header */}
      <div>
        <h2 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Auditoria de Débito</h2>
        <p className="text-slate-500 dark:text-slate-400 text-sm">Organize e monitore seus gastos à vista e movimentações em conta corrente e poupança.</p>
      </div>

      {/* Responsive Filters Bar Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-slate-50/40 dark:bg-slate-850/20 p-3 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800">
        {/* Type Filter Buttons Group */}
        <div className="flex bg-slate-100 dark:bg-slate-800 p-1 rounded-xl h-10 shrink-0">
          <button
            onClick={() => setTypeFilter('expense')}
            className={cn(
              "flex-1 text-xs font-bold rounded-lg transition-all",
              typeFilter === 'expense'
                ? "bg-white dark:bg-slate-900 text-rose-600 dark:text-rose-450 shadow-sm"
                : "text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            )}
          >
            Despesas
          </button>
          <button
            onClick={() => setTypeFilter('income')}
            className={cn(
              "flex-1 text-xs font-bold rounded-lg transition-all",
              typeFilter === 'income'
                ? "bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-sm"
                : "text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            )}
          >
            Receitas
          </button>
          <button
            onClick={() => setTypeFilter('all')}
            className={cn(
              "flex-1 text-xs font-bold rounded-lg transition-all",
              typeFilter === 'all'
                ? "bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm"
                : "text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            )}
          >
            Tudo
          </button>
        </div>

        {/* Search Input */}
        <div className="relative h-10">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input 
            type="text"
            placeholder="Buscar no débito..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full h-full pl-10 pr-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm text-xs outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent transition-all text-slate-700 dark:text-slate-300"
          />
        </div>

        {/* Account Dropdown */}
        <div className="flex items-center gap-2 px-3 h-10 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm">
          <Wallet className="w-4 h-4 text-slate-400 shrink-0" />
          <select 
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
            className="text-xs font-semibold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-300 outline-none"
          >
            <option value="all">Todas as Contas</option>
            {debitAccounts.map(acc => (
              <option key={acc.id} value={acc.id}>{acc.name}</option>
            ))}
          </select>
        </div>

        {/* Month Dropdown */}
        <div className="flex items-center gap-2 px-3 h-10 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm">
          <Calendar className="w-4 h-4 text-slate-400 shrink-0" />
          <select 
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            className="text-xs font-semibold border-none bg-transparent focus:ring-0 p-0 w-full cursor-pointer text-slate-700 dark:text-slate-300 capitalize outline-none"
          >
            <option value="all">Todos os Meses</option>
            {allMonths.map(month => (
              <option key={month} value={month}>
                {format(parseISO(month + '-01'), 'MMMM yyyy', { locale: ptBR })}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6">
        {monthlyDebits.map(group => (
          <div key={group.month} className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
            <div className="bg-slate-50 dark:bg-slate-800/50 px-4 sm:px-6 py-3.5 sm:py-4 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center flex-wrap gap-2">
              <h3 className="font-bold text-slate-900 dark:text-slate-100 capitalize">
                {format(parseISO(group.month + '-01'), 'MMMM yyyy', { locale: ptBR })}
              </h3>
              <div className="flex items-center gap-4 sm:gap-6">
                <div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-bold">Resumo do Mês</span>
                  <div className="flex items-center gap-3 mt-0.5">
                    {typeFilter !== 'income' && group.totalExpenses > 0 && (
                      <span className="text-sm font-bold text-rose-600 dark:text-rose-450 flex items-center gap-0.5">
                        <ArrowDownRight className="w-3.5 h-3.5 shrink-0" />
                        {formatValue(group.totalExpenses)}
                      </span>
                    )}
                    {typeFilter !== 'expense' && group.totalIncome > 0 && (
                      <span className="text-sm font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
                        <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                        {formatValue(group.totalIncome)}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {group.transactions.map(tx => (
                <TransactionItem 
                  key={tx.id} 
                  tx={tx} 
                  categories={categories}
                  accounts={accounts}
                  onEdit={onEdit} 
                  onDelete={onDelete} 
                  formatValue={formatValue}
                />
              ))}
            </div>
          </div>
        ))}
        {monthlyDebits.length === 0 && (
          <div className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
            <Search className="w-12 h-12 text-slate-300 mx-auto mb-4" />
            <p className="text-slate-500 dark:text-slate-400">Nenhuma movimentação no débito encontrada.</p>
          </div>
        )}
      </div>
    </div>
  );
}
