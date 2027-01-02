import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { cn } from '../utils/cn';
import { AlertTriangle, BarChart3, CreditCard, LayoutDashboard, Loader2, MoreHorizontal, PieChart as PieChartIcon, Plus, Receipt, Settings, Tag, TrendingUp, Wallet } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import React from 'react';
import { Component, useState } from 'react';
import { reloadOnceForChunkError } from '../services/chunkError';

export function LazyFallback() {
  return (
    <div className="flex items-center justify-center py-16">
      <Loader2 className="w-8 h-8 animate-spin text-indigo-600 dark:text-indigo-400" />
    </div>
  );
}

// Utility for Tailwind classes

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error("ErrorBoundary caught an error", error, errorInfo);
    // Chunk lazy antigo (404 após deploy): recarrega sozinho uma vez para
    // pegar a versão nova; com a trava anti-loop ativa, fica a tela de erro.
    reloadOnceForChunkError(error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-center">
          <div className="bg-rose-100 p-4 rounded-full text-rose-600 mb-6">
            <AlertTriangle className="w-12 h-12" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900 mb-2">Ops! Algo deu errado.</h1>
          <p className="text-slate-600 mb-8 max-w-md">
            Ocorreu um erro inesperado. Tente recarregar a página ou fazer login novamente.
          </p>
          <div className="bg-white p-4 rounded-2xl border border-slate-200 text-left mb-8 w-full max-w-lg overflow-auto max-h-48">
            <code className="text-xs text-rose-600 whitespace-pre-wrap">
              {this.state.error?.message || String(this.state.error)}
            </code>
          </div>
          <button 
            onClick={() => window.location.reload()}
            className="bg-indigo-600 text-white px-8 py-3 rounded-2xl font-bold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100"
          >
            Recarregar Aplicativo
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

export function Logo({ className, iconClassName }: { className?: string, iconClassName?: string }) {
  return (
    <div className={cn("flex items-center justify-center", className)}>
      <img src="/icon-512.png" alt="Vidi Logo" className={cn("w-full h-full object-contain rounded-[22%]", iconClassName)} />
    </div>
  );
}

export function BottomNav({ activeView, setActiveView, onAdd, onAccounts, onCategories, onSettings, onInvoices, onBudgets, onInvestments, onAnalysis, onDarf }: {
  activeView: string,
  setActiveView: (v: 'dashboard' | 'invoices' | 'debit_audit' | 'investments' | 'analysis' | 'darf') => void,
  onAdd: () => void,
  onAccounts: () => void,
  onCategories: () => void,
  onSettings: () => void,
  onInvoices: () => void,
  onBudgets: () => void,
  onInvestments: () => void,
  onAnalysis: () => void,
  onDarf: () => void
}) {
  const [showMore, setShowMore] = useState(false);
  useBodyScrollLock(showMore);

  const moreItems = [
    { label: 'Análises', icon: BarChart3, onClick: onAnalysis },
    { label: 'IR/DARF', icon: Receipt, onClick: onDarf },
    { label: 'Contas', icon: Wallet, onClick: onAccounts },
    { label: 'Categorias', icon: Tag, onClick: onCategories },
    { label: 'Orçamentos', icon: PieChartIcon, onClick: onBudgets },
    { label: 'Ajustes', icon: Settings, onClick: onSettings },
  ];

  return (
    <>
      {/* "Mais" sheet: acesso a Análises, IR/DARF, Contas, Categorias, Orçamentos e Ajustes no celular */}
      <AnimatePresence>
        {showMore && (
          <div className="md:hidden fixed inset-0 z-50">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowMore(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              transition={{ type: 'spring', damping: 26, stiffness: 320 }}
              className="absolute bottom-0 left-0 right-0 bg-white dark:bg-slate-900 rounded-t-3xl p-4 pb-[calc(1.25rem+var(--sab,0px))] shadow-2xl"
            >
              <div className="w-10 h-1 bg-slate-200 dark:bg-slate-700 rounded-full mx-auto mb-4" />
              <div className="grid grid-cols-3 gap-2">
                {moreItems.map((item) => (
                  <button
                    key={item.label}
                    onClick={() => {
                      setShowMore(false);
                      item.onClick();
                    }}
                    className="flex flex-col items-center gap-2 py-3 px-1 rounded-2xl bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 active:scale-95 transition-all"
                  >
                    <item.icon className="w-5 h-5" />
                    <span className="text-[10px] font-bold text-center leading-tight">{item.label}</span>
                  </button>
                ))}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <div className="md:hidden fixed bottom-0 left-0 right-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-1 py-3 z-40 flex justify-between items-center pb-[calc(1.5rem+var(--sab,0px))]">
        <button 
          onClick={() => setActiveView('dashboard')}
          className={cn(
            "flex flex-col items-center gap-1 flex-1 transition-colors",
            activeView === 'dashboard' ? "text-indigo-600" : "text-slate-400 dark:text-slate-500"
          )}
        >
          <LayoutDashboard className="w-5 h-5" />
          <span className="text-[9px] font-bold">Início</span>
        </button>


        <button 
          onClick={onInvoices}
          className={cn(
            "flex flex-col items-center gap-1 flex-1 transition-colors",
            (activeView === 'invoices' || activeView === 'debit_audit') ? "text-indigo-600" : "text-slate-400 dark:text-slate-500"
          )}
        >
          <CreditCard className="w-5 h-5" />
          <span className="text-[9px] font-bold">Faturas</span>
        </button>

        <div className="flex-1 flex justify-center">
          <button 
            onClick={onAdd}
            aria-label="Nova transação"
            className="bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400 p-3 rounded-full -mt-10 shadow-md shadow-indigo-100 dark:shadow-none border-4 border-white dark:border-slate-900 active:scale-95 transition-all"
          >
            <Plus className="w-6 h-6" />
          </button>
        </div>

        <button 
          onClick={onInvestments}
          className={cn(
            "flex flex-col items-center gap-1 flex-1 transition-colors",
            activeView === 'investments' ? "text-indigo-600" : "text-slate-400 dark:text-slate-500"
          )}
        >
          <TrendingUp className="w-5 h-5" />
          <span className="text-[9px] font-bold">Investimentos</span>
        </button>

        <button 
          onClick={() => setShowMore(true)}
          className={cn(
            "flex flex-col items-center gap-1 flex-1 transition-colors",
            (showMore || activeView === 'analysis' || activeView === 'darf') ? "text-indigo-600" : "text-slate-400 dark:text-slate-500"
          )}
        >
          <MoreHorizontal className="w-5 h-5" />
          <span className="text-[9px] font-bold">Mais</span>
        </button>
      </div>
    </>
  );
}
