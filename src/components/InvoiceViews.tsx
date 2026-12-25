import { Timestamp } from '../firebase';
import { invoiceKey, summarizeInvoices, toDateKey, type InvoiceSummary } from '../services/invoicePayments';
import { type Account, type Category, type Transaction } from '../types';
import { cn } from '../utils/cn';
import { TransactionItem } from './TransactionList';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { ArrowDownRight, ArrowUpRight, Calendar, CheckCircle2, CreditCard, Search, Trash2, Wallet } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

export interface InvoicePaymentInput {
  cardAccountId: string;
  invoiceDueDate: string;
  amount: number;
  date: string;
  sourceAccountId: string;
}

const STATUS_LABEL: Record<InvoiceSummary['status'], string> = {
  aberta: 'Aberta',
  parcial: 'Parcial',
  paga: 'Paga',
};

const STATUS_CLASS: Record<InvoiceSummary['status'], string> = {
  aberta: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  parcial: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300',
  paga: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
};

export function InvoiceView({ transactions, accounts, onEdit, onDelete, onRegisterPayment, onDeletePayment, categories, formatValue }: { 
  transactions: Transaction[], 
  accounts: Account[], 
  onEdit: (tx: Transaction) => void, 
  onDelete: (id: string) => void,
  onRegisterPayment: (payment: InvoicePaymentInput) => Promise<void>,
  onDeletePayment: (paymentTx: Transaction) => Promise<void>,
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

  // Resumo de pagamento por fatura (conta + vencimento), sobre TODOS os
  // lançamentos — a busca não pode esconder pagamento já registrado.
  const summaries = useMemo(() => summarizeInvoices(transactions), [transactions]);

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

    // Fatura que só tem pagamento (compras apagadas) também aparece.
    if (!searchTerm.trim()) {
      for (const summary of summaries.values()) {
        if (summary.accountId !== selectedAccountId || summary.paid <= 0) continue;
        const key = summary.dueDate.slice(0, 7);
        if (monthFilter !== 'all' && key !== monthFilter) continue;
        if (!grouped[key]) grouped[key] = [];
      }
    }

    return Object.entries(grouped)
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, txs]) => {
        // Vencimento da fatura: o mais comum entre os lançamentos do mês
        // (ou o do pagamento, se não houver compra).
        const dueCounts = new Map<string, number>();
        txs.forEach(tx => {
          const due = toDateKey(tx.dueDate || tx.date);
          if (due) dueCounts.set(due, (dueCounts.get(due) ?? 0) + 1);
        });
        let dueDate: string | undefined = [...dueCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        if (!dueDate) {
          dueDate = [...summaries.values()].find(
            sm => sm.accountId === selectedAccountId && sm.dueDate.startsWith(key)
          )?.dueDate;
        }
        const summary = dueDate
          ? summaries.get(invoiceKey(selectedAccountId, dueDate))
          : undefined;
        return {
          month: key,
          dueDate: dueDate ?? `${key}-01`,
          transactions: txs.sort((a, b) => {
            const dateA = a.date instanceof Timestamp ? a.date.toDate() : new Date(a.date);
            const dateB = b.date instanceof Timestamp ? b.date.toDate() : new Date(b.date);
            return dateB.getTime() - dateA.getTime();
          }),
          total: summary?.total ?? txs.reduce((sum, tx) => {
            return sum + (tx.type === 'expense' ? Number(tx.amount) : -Number(tx.amount));
          }, 0),
          summary,
        };
      });
  }, [invoiceTransactions, monthFilter, summaries, selectedAccountId, searchTerm]);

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
            <div className="bg-slate-50 dark:bg-slate-800 px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center gap-3 flex-wrap">
              <div>
                <h3 className="font-bold text-slate-900 dark:text-slate-100 capitalize flex items-center gap-2">
                  {format(parseISO(invoice.month + '-01'), 'MMMM yyyy', { locale: ptBR })}
                  {invoice.summary && (
                    <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-full normal-case', STATUS_CLASS[invoice.summary.status])}>
                      {STATUS_LABEL[invoice.summary.status]}
                    </span>
                  )}
                </h3>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Vence em {format(parseISO(invoice.dueDate), 'dd/MM/yyyy')}
                </span>
              </div>
              <div className="flex items-center gap-4 sm:gap-6 text-right">
                <div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Total</span>
                  <span className="text-sm font-bold text-slate-700 dark:text-slate-300">{formatValue(invoice.total)}</span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">Já pago</span>
                  <span className="text-sm font-bold text-emerald-600 dark:text-emerald-400">{formatValue(invoice.summary?.paid ?? 0)}</span>
                </div>
                <div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block uppercase tracking-wider font-semibold">
                    {(invoice.summary?.credit ?? 0) > 0 ? 'Crédito' : 'Restante'}
                  </span>
                  <span className={cn('text-lg font-bold', (invoice.summary?.remaining ?? invoice.total) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400')}>
                    {formatValue(Math.abs(invoice.summary?.remaining ?? invoice.total))}
                  </span>
                </div>
              </div>
            </div>
            <InvoicePaymentSection
              cardAccountId={selectedAccountId}
              dueDate={invoice.dueDate}
              summary={invoice.summary}
              accounts={accounts}
              onRegisterPayment={onRegisterPayment}
              onDeletePayment={onDeletePayment}
              formatValue={formatValue}
            />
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


/**
 * Pagamentos de uma fatura: lista os registrados (com exclusão das duas
 * pernas) e o formulário de novo pagamento/antecipação. A conta de origem
 * pode ser qualquer conta que não seja só crédito — inclusive o próprio
 * cartão, se ele for híbrido (a transferência se anula no saldo dele e o
 * pagamento conta normalmente).
 */
function InvoicePaymentSection({ cardAccountId, dueDate, summary, accounts, onRegisterPayment, onDeletePayment, formatValue }: {
  cardAccountId: string;
  dueDate: string;
  summary?: InvoiceSummary<Transaction>;
  accounts: Account[];
  onRegisterPayment: (payment: InvoicePaymentInput) => Promise<void>;
  onDeletePayment: (paymentTx: Transaction) => Promise<void>;
  formatValue: (v: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const remaining = summary?.remaining ?? 0;
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const sourceAccounts = accounts.filter(acc => acc.type !== 'credit');
  const [sourceAccountId, setSourceAccountId] = useState('');
  const effectiveSource = sourceAccountId || sourceAccounts.find(a => a.id !== cardAccountId)?.id || sourceAccounts[0]?.id || '';

  const openForm = () => {
    setAmount(remaining > 0 ? String(remaining.toFixed(2)) : '');
    setDate(format(new Date(), 'yyyy-MM-dd'));
    setOpen(true);
  };

  const submit = async () => {
    const value = parseFloat(amount.replace(',', '.'));
    if (!Number.isFinite(value) || value <= 0 || !effectiveSource || !date) return;
    setSaving(true);
    try {
      await onRegisterPayment({
        cardAccountId,
        invoiceDueDate: dueDate,
        amount: Math.round(value * 100) / 100,
        date,
        sourceAccountId: effectiveSource,
      });
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const payments = summary?.payments ?? [];
  const inputClass = 'w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-800 dark:text-slate-200';

  return (
    <div className="px-4 sm:px-6 py-3 border-b border-slate-100 dark:border-slate-800 space-y-3">
      {payments.length > 0 && (
        <ul className="space-y-1.5">
          {payments.map(payment => {
            const paidDate = payment.date instanceof Timestamp ? payment.date.toDate() : new Date(payment.date);
            const source = accounts.find(a => a.id === payment.accountId);
            return (
              <li key={payment.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="flex items-center gap-2 text-slate-600 dark:text-slate-300 min-w-0">
                  <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                  <span className="truncate">
                    Pago em {format(paidDate, 'dd/MM/yyyy')}
                    {source ? ` · saiu de ${source.name}` : ''}
                  </span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="font-semibold text-emerald-600 dark:text-emerald-400">{formatValue(payment.amount)}</span>
                  <button
                    type="button"
                    title="Excluir pagamento"
                    className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg transition-all"
                    onClick={() => {
                      if (window.confirm('Excluir este pagamento da fatura? O valor volta para o restante e o saldo da conta de origem é restaurado.')) {
                        void onDeletePayment(payment);
                      }
                    }}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {!open ? (
        <button
          type="button"
          onClick={openForm}
          className="text-sm font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300"
        >
          Registrar pagamento
        </button>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
          <label className="block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Valor (R$)</span>
            <input
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              placeholder="0,00"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Data do pagamento</span>
            <input type="date" value={date} onChange={e => setDate(e.target.value)} className={inputClass} />
          </label>
          <label className="block">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Saiu de</span>
            <select value={effectiveSource} onChange={e => setSourceAccountId(e.target.value)} className={inputClass}>
              {sourceAccounts.map(acc => (
                <option key={acc.id} value={acc.id}>{acc.name}</option>
              ))}
            </select>
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void submit()}
              className="flex-1 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-semibold rounded-xl transition-colors"
            >
              {saving ? 'Salvando…' : 'Confirmar'}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-4 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-sm font-semibold rounded-xl transition-colors"
            >
              Cancelar
            </button>
          </div>
          <p className="sm:col-span-4 text-xs text-slate-500 dark:text-slate-400">
            Pode ser parcial ou total, antes ou depois do fechamento. O valor baixa do saldo da conta de origem e não vira despesa nova.
          </p>
        </div>
      )}
    </div>
  );
}

export function DebitAuditView({ transactions, accounts, onEdit, onDelete, onTogglePaid, categories, formatValue }: { 
  transactions: Transaction[], 
  accounts: Account[], 
  onEdit: (tx: Transaction) => void, 
  onDelete: (id: string) => void,
  onTogglePaid?: (tx: Transaction) => void,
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
                  onTogglePaid={onTogglePaid}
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
