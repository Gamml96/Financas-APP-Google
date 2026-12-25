import { Timestamp } from '../firebase';
import { useIsMobile } from '../hooks/useIsMobile';
import { DEFAULT_CATEGORIES } from '../lib/appShared';
import { invoiceKey, summarizeInvoices } from '../services/invoicePayments';
import { isOpen, paidStatusLabel } from '../services/paidStatus';
import { type Account, type Category, type ConsolidatedTransaction, type Transaction } from '../types';
import { cn } from '../utils/cn';
import { CategoryIcon } from './ui';
import { format, isToday, isYesterday, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Calendar, CheckCircle2, CreditCard, Edit, History, Layers, RefreshCcw, RotateCcw, Tag, Trash2, Wallet } from 'lucide-react';
import { motion } from 'motion/react';
import React from 'react';
import { useMemo, useRef, useState } from 'react';

export function TransactionItem({ tx, categories, accounts, onEdit, onDelete, onTogglePaid, isConsolidated, onToggleExpand, formatValue }: {
  tx: Transaction,
  categories: Category[],
  accounts: Account[],
  onEdit: (tx: Transaction) => void,
  onDelete: (id: string) => void,
  onTogglePaid?: (tx: Transaction) => void,
  isConsolidated?: boolean,
  onToggleExpand?: () => void,
  formatValue: (v: number) => string
}) {
  const purchaseDate = tx.date instanceof Timestamp ? tx.date.toDate() : new Date(tx.date);
  const dueDate = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : (tx.dueDate ? new Date(tx.dueDate) : null);
  const cat = categories.find(c => c.name === tx.category) || DEFAULT_CATEGORIES[7];
  const open = !isConsolidated && isOpen(tx);
  const paidLabel = isConsolidated ? null : paidStatusLabel(tx);
  const account = accounts.find(a => a.id === tx.accountId);

  // Swipe lateral no mobile: arrasta para a direita edita, para a esquerda exclui.
  // Usa a propriedade CSS `translate` (não `transform`) para não brigar com a
  // animação do framer-motion, e `touch-action: pan-y` para a lista continuar
  // rolando na vertical normalmente.
  const canSwipe = useIsMobile() && !isConsolidated;
  const SWIPE_THRESHOLD = 70;
  const cardRef = useRef<HTMLDivElement>(null);
  const origin = useRef({ x: 0, y: 0 });
  const axis = useRef<'none' | 'x' | 'y'>('none');
  const dx = useRef(0);

  const applyTranslate = (px: number, animate: boolean) => {
    const el = cardRef.current;
    if (!el) return;
    el.style.transition = animate ? 'translate 200ms ease' : 'none';
    el.style.translate = px ? `${px}px 0px` : '';
  };

  const onSwipeStart = (event: React.PointerEvent) => {
    if (!canSwipe) return;
    origin.current = { x: event.clientX, y: event.clientY };
    axis.current = 'none';
    dx.current = 0;
  };

  const onSwipeMove = (event: React.PointerEvent) => {
    if (!canSwipe || axis.current === 'y') return;
    const offsetX = event.clientX - origin.current.x;
    const offsetY = event.clientY - origin.current.y;

    if (axis.current === 'none') {
      if (Math.abs(offsetX) < 10 && Math.abs(offsetY) < 10) return;
      // Trava o eixo uma única vez: movimento mais vertical que horizontal
      // é a rolagem da lista, não um swipe.
      axis.current = Math.abs(offsetX) > Math.abs(offsetY) ? 'x' : 'y';
    }
    if (axis.current !== 'x') return;

    dx.current = offsetX;
    applyTranslate(offsetX, false);
  };

  const onSwipeEnd = () => {
    if (!canSwipe) return;
    const moved = dx.current;
    axis.current = 'none';
    dx.current = 0;
    applyTranslate(0, true);

    if (moved <= -SWIPE_THRESHOLD && onDelete) onDelete(tx.id);
    else if (moved >= SWIPE_THRESHOLD && onEdit) onEdit(tx);
  };

  return (
    <div className="relative overflow-hidden rounded-xl">
      {canSwipe && (
        <>
          <div className="absolute inset-y-0 left-0 w-24 flex items-center justify-start pl-5 bg-emerald-500 text-white text-[11px] font-bold uppercase tracking-wide">
            <Edit className="w-3.5 h-3.5 mr-1" />
            Editar
          </div>
          <div className="absolute inset-y-0 right-0 w-24 flex items-center justify-end pr-5 bg-rose-500 text-white text-[11px] font-bold uppercase tracking-wide">
            Excluir
            <Trash2 className="w-3.5 h-3.5 ml-1" />
          </div>
        </>
      )}
      <motion.div 
        ref={cardRef}
        layout
        initial={{ opacity: 0, x: -10 }}
        animate={{ opacity: 1, x: 0 }}
        onDoubleClick={onToggleExpand}
        onPointerDown={onSwipeStart}
        onPointerMove={onSwipeMove}
        onPointerUp={onSwipeEnd}
        onPointerCancel={onSwipeEnd}
        style={canSwipe ? { touchAction: 'pan-y' } : undefined}
        className={cn(
          "relative z-10 bg-white dark:bg-slate-900 group flex flex-col sm:flex-row sm:items-center justify-between p-4 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors border border-transparent hover:border-slate-100 dark:hover:border-slate-800 gap-3 sm:gap-4",
          isConsolidated && "cursor-pointer"
        )}
      >
      <div className="flex items-center gap-3 sm:gap-4 min-w-0 flex-1">
        <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0" style={{ backgroundColor: cat.color }}>
          <CategoryIcon iconName={cat.icon} className="w-4 h-4 sm:w-5 sm:h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center flex-wrap gap-2 mb-0.5">
            <h5 className="font-semibold text-slate-900 dark:text-slate-100 truncate max-w-[150px] sm:max-w-none">
              {tx.description || tx.category}
            </h5>
            <div className="flex items-center gap-1.5">
              {tx.isRecurring && (
                <div className="bg-indigo-50 dark:bg-indigo-900/30 p-1 rounded" title="Recorrente">
                  <RefreshCcw className="w-3 h-3 text-indigo-500" />
                </div>
              )}
              {tx.paymentType === 'credit' && (
                <div className="bg-slate-100 dark:bg-slate-800 p-1 rounded" title="Cartão de Crédito">
                  <CreditCard className="w-3 h-3 text-slate-400" />
                </div>
              )}
              {tx.splits && tx.splits.length > 0 && (
                <div className="bg-amber-50 dark:bg-amber-900/30 p-1 rounded" title="Dividido em várias categorias">
                  <Layers className="w-3 h-3 text-amber-500" />
                </div>
              )}
              {tx.installment && (
                <span className="text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 px-1.5 py-0.5 rounded font-medium">
                  {tx.installment}/{tx.totalInstallments}
                </span>
              )}
              {paidLabel && (
                <span className={cn(
                  'text-[10px] font-bold px-1.5 py-0.5 rounded',
                  paidLabel === 'Aberta'
                    ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
                    : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                )}>
                  {paidLabel}
                </span>
              )}
              {isConsolidated && (tx as ConsolidatedTransaction).invoiceStatus && (tx as ConsolidatedTransaction).invoiceStatus !== 'aberta' && (
                <span className={cn(
                  'text-[10px] font-bold px-1.5 py-0.5 rounded',
                  (tx as ConsolidatedTransaction).invoiceStatus === 'paga'
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                    : 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
                )}>
                  {(tx as ConsolidatedTransaction).invoiceStatus === 'paga' ? 'Paga' : 'Parcial'}
                  {((tx as ConsolidatedTransaction).invoiceCredit ?? 0) > 0
                    ? ` · crédito ${formatValue((tx as ConsolidatedTransaction).invoiceCredit ?? 0)}`
                    : ''}
                </span>
              )}
            </div>
          </div>
          
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] sm:text-xs text-slate-500 dark:text-slate-400">
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded text-slate-700 dark:text-slate-300">
              <Wallet className="w-2.5 h-2.5" />
              <span className="truncate max-w-[80px] sm:max-w-none font-medium">{account?.name || 'N/A'}</span>
            </div>
            <span className="text-slate-300 dark:text-slate-700 hidden sm:inline">•</span>
            <div className="flex items-center gap-1">
              <Tag className="w-2.5 h-2.5 text-slate-400" />
              <span className="truncate max-w-[80px] sm:max-w-none">
                {tx.splits && tx.splits.length > 0 ? 'Múltiplas' : tx.category}
              </span>
            </div>
            <span className="text-slate-300 dark:text-slate-700 hidden sm:inline">•</span>
            <div className="flex items-center gap-1 shrink-0">
              <Calendar className="w-2.5 h-2.5 text-slate-400" />
              <span>{format(purchaseDate, 'dd/MM/yy', { locale: ptBR })}</span>
              {dueDate && (tx.paymentType === 'credit' || open) && (
                <span className="text-rose-500 dark:text-rose-400 font-medium ml-1">
                  (Venc. {format(dueDate, 'dd/MM')})
                </span>
              )}
            </div>
          </div>
          
          {tx.splits && tx.splits.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {tx.splits.map((split, i) => (
                <span key={i} className="text-[9px] bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400 px-1.5 py-0.5 rounded border border-slate-100 dark:border-slate-800">
                  {split.category}: {formatValue(split.amount)}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between sm:justify-end gap-3 sm:gap-4 shrink-0 pl-13 sm:pl-0">
        <span className={cn(
          "font-bold text-lg sm:text-lg",
          open
            ? "text-amber-600 dark:text-amber-400 italic"
            : tx.type === 'income' ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"
        )}>
          {tx.type === 'income' ? '+' : '-'}{formatValue(tx.amount)}
        </span>
        
        {!isConsolidated && (
          <div className="flex items-center gap-1">
            {onTogglePaid && paidLabel && (
              <button
                onClick={() => onTogglePaid(tx)}
                className={cn(
                  "p-2 rounded-lg transition-all",
                  open
                    ? "text-amber-500 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-900/30"
                    : "text-slate-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/30"
                )}
                title={open ? (tx.type === 'income' ? 'Marcar como recebido' : 'Marcar como pago') : 'Reabrir'}
              >
                {open ? <CheckCircle2 className="w-4 h-4" /> : <RotateCcw className="w-4 h-4" />}
              </button>
            )}
            <button
              onClick={() => onEdit(tx)}
              className="p-2 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-lg transition-all"
              title="Editar"
            >
              <Edit className="w-4 h-4" />
            </button>
            <button 
              onClick={() => onDelete(tx.id)}
              className="p-2 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg transition-all"
              title="Excluir"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
      </motion.div>
    </div>
  );
}


export function TransactionList({ transactions, allTransactions, categories, accounts, onDelete, onEdit, onTogglePaid, listMode, formatValue }: { transactions: Transaction[], allTransactions?: Transaction[], categories: Category[], accounts: Account[], onDelete: (id: string) => void, onEdit: (tx: Transaction) => void, onTogglePaid?: (tx: Transaction) => void, listMode: 'detailed' | 'compact', formatValue: (v: number) => string }) {
  const [expandedConsolidated, setExpandedConsolidated] = useState<Set<string>>(new Set());

  const processedTransactions = useMemo(() => {
    if (listMode !== 'compact') return transactions;

    const consolidated: Record<string, ConsolidatedTransaction> = {};
    const result: Transaction[] = [];

    transactions.forEach(tx => {
      if (tx.paymentType === 'credit' && tx.dueDate) {
        const date = tx.dueDate instanceof Timestamp ? tx.dueDate.toDate() : new Date(tx.dueDate);
        const dateKey = format(date, 'yyyy-MM-dd');
        const key = `${dateKey}_${tx.accountId}`;
        
        if (!consolidated[key]) {
          consolidated[key] = {
            ...tx,
            id: key,
            description: `Fatura ${accounts.find(a => a.id === tx.accountId)?.name || 'Cartão'}`,
            amount: 0,
            category: 'Cartão',
            type: 'expense',
            isConsolidated: true,
            originalTransactions: []
          };
        }
        consolidated[key].amount += Number(tx.amount) || 0;
        consolidated[key].originalTransactions!.push(tx);
        consolidated[key].invoiceDueDate = dateKey;
      } else {
        result.push(tx);
      }
    });

    // Fatura consolidada mostra o restante em aberto quando já houve
    // pagamento (parcial/total). Pagamentos podem estar fora do período
    // filtrado, por isso o resumo usa allTransactions quando disponível.
    const summaries = summarizeInvoices(allTransactions ?? transactions);
    for (const item of Object.values(consolidated)) {
      const summary = summaries.get(invoiceKey(item.accountId, item.invoiceDueDate ?? ''));
      if (!summary) continue;
      item.invoiceTotal = summary.total;
      item.invoicePaid = summary.paid;
      item.invoiceRemaining = summary.remaining;
      item.invoiceCredit = summary.credit;
      item.invoiceStatus = summary.status;
      if (summary.paid > 0) item.amount = Math.max(0, summary.remaining);
    }

    const finalResult: Transaction[] = [];
    [...result, ...Object.values(consolidated)].forEach(tx => {
      if ((tx as ConsolidatedTransaction).isConsolidated && expandedConsolidated.has(tx.id)) {
        finalResult.push(...((tx as ConsolidatedTransaction).originalTransactions ?? []));
      } else {
        finalResult.push(tx);
      }
    });

    return finalResult;
  }, [transactions, allTransactions, listMode, accounts, expandedConsolidated]);

  const groupedTransactions = useMemo(() => {
    const groups: Record<string, Transaction[]> = {};
    
    // Sort transactions by date (descending)
    const sorted = [...processedTransactions].sort((a, b) => {
      const dateA = (a.paymentType === 'credit' && a.dueDate) ? a.dueDate : a.date;
      const dateB = (b.paymentType === 'credit' && b.dueDate) ? b.dueDate : b.date;
      const d1 = dateA instanceof Timestamp ? dateA.toDate() : new Date(dateA);
      const d2 = dateB instanceof Timestamp ? dateB.toDate() : new Date(dateB);
      return d2.getTime() - d1.getTime();
    });

    sorted.forEach(tx => {
      const dateToUse = (tx.paymentType === 'credit' && tx.dueDate) ? tx.dueDate : tx.date;
      const date = dateToUse instanceof Timestamp ? dateToUse.toDate() : new Date(dateToUse);
      const dateKey = format(date, 'yyyy-MM-dd');
      
      if (!groups[dateKey]) groups[dateKey] = [];
      groups[dateKey].push(tx);
    });

    return Object.entries(groups).sort((a, b) => b[0].localeCompare(a[0]));
  }, [processedTransactions]);

  const toggleExpand = (id: string) => {
    setExpandedConsolidated(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (transactions.length === 0) {
    return (
      <div className="text-center py-12">
        <div className="bg-slate-50 dark:bg-slate-900 w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4">
          <History className="w-8 h-8 text-slate-300 dark:text-slate-700" />
        </div>
        <p className="text-slate-500 dark:text-slate-400">Nenhuma transação encontrada para este período.</p>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {groupedTransactions.map(([dateKey, txs]) => {
        const date = parseISO(dateKey);
        let dateLabel = format(date, "dd 'de' MMMM", { locale: ptBR });
        
        if (isToday(date)) dateLabel = 'Hoje';
        else if (isYesterday(date)) dateLabel = 'Ontem';

        const dayIncome = txs.reduce((acc, tx) => tx.type === 'income' ? acc + (Number(tx.amount) || 0) : acc, 0);
        const dayExpense = txs.reduce((acc, tx) => tx.type === 'expense' ? acc + (Number(tx.amount) || 0) : acc, 0);
        const dayBalance = dayIncome - dayExpense;

        return (
          <div key={dateKey} className="space-y-4">
            <div className="flex items-center gap-4">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-slate-950 px-2 py-0.5 rounded-md border border-slate-100 dark:border-slate-800 shrink-0">
                {dateLabel}
              </span>
              <div className="h-px flex-1 bg-slate-100 dark:bg-slate-800"></div>
              <div className="flex items-center gap-2 sm:gap-4 text-[10px] font-bold">
                {dayIncome > 0 && (
                  <span className="text-emerald-600 dark:text-emerald-400 hidden sm:inline">
                    +{formatValue(dayIncome)}
                  </span>
                )}
                {dayExpense > 0 && (
                  <span className="text-rose-600 dark:text-rose-400 hidden sm:inline">
                    -{formatValue(dayExpense)}
                  </span>
                )}
                <span className={cn(
                  "px-2 py-0.5 rounded-md border whitespace-nowrap",
                  dayBalance >= 0 
                    ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-100 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400"
                    : "bg-rose-50 dark:bg-rose-900/20 border-rose-100 dark:border-rose-800 text-rose-700 dark:text-rose-400"
                )}>
                  {formatValue(dayBalance)}
                </span>
              </div>
            </div>
            <div className="space-y-3">
              {txs.map(tx => (
                <TransactionItem 
                  key={tx.id} 
                  tx={tx} 
                  categories={categories} 
                  accounts={accounts}
                  onEdit={onEdit}
                  onDelete={onDelete}
                  onTogglePaid={onTogglePaid}
                  isConsolidated={(tx as ConsolidatedTransaction).isConsolidated}
                  onToggleExpand={() => (tx as ConsolidatedTransaction).isConsolidated && toggleExpand(tx.id)}
                  formatValue={formatValue}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
