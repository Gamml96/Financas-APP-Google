import { Timestamp } from '../firebase';
import { type Account, type AccountInput } from '../types';
import { cn } from '../utils/cn';
import { format } from 'date-fns';
import { CreditCard, Edit, Star, Trash2, Wallet } from 'lucide-react';
import { useState } from 'react';

export function AccountManager({ accounts, onAdd, onUpdate, onDelete }: { accounts: Account[], onAdd: (data: AccountInput) => void, onUpdate: (id: string, data: Partial<Account>) => void, onDelete: (id: string) => void }) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newAcc, setNewAcc] = useState({
    name: '',
    type: 'checking' as 'checking' | 'savings' | 'credit' | 'hybrid',
    balance: 0,
    initialBalance: '0',
    initialBalanceDate: format(new Date(), 'yyyy-MM-dd'),
    closingDay: '5',
    dueDay: '15',
    color: '#6366f1',
    isFavorite: false,
    favoritePaymentType: 'debit' as 'credit' | 'debit'
  });

  const COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#06b6d4', '#64748b'];

  const resetForm = () => {
    setEditingId(null);
    setNewAcc({ 
      name: '', 
      type: 'checking', 
      balance: 0, 
      initialBalance: '0',
      initialBalanceDate: format(new Date(), 'yyyy-MM-dd'),
      closingDay: '5', 
      dueDay: '15', 
      color: '#6366f1',
      isFavorite: false,
      favoritePaymentType: 'debit'
    });
  };

  return (
    <div className="space-y-8">
      <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-200 dark:border-slate-700">
        <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 mb-4">
          {editingId ? 'Editar Conta' : 'Adicionar Nova Conta'}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Nome</label>
            <input 
              type="text"
              value={newAcc.name}
              onChange={(e) => setNewAcc({ ...newAcc, name: e.target.value })}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
              placeholder="ex: Conta Corrente"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Tipo</label>
            <select
              value={newAcc.type}
              onChange={(e) => {
                const val = e.target.value as Account['type'];
                setNewAcc({ 
                  ...newAcc, 
                  type: val,
                  favoritePaymentType: val === 'credit' ? 'credit' : (val === 'savings' ? 'debit' : 'debit')
                });
              }}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
            >
              <option value="checking" className="dark:bg-slate-900">Corrente</option>
              <option value="savings" className="dark:bg-slate-900">Poupança</option>
              <option value="credit" className="dark:bg-slate-900">Cartão de Crédito</option>
              <option value="hybrid" className="dark:bg-slate-900">Híbrida (Corrente + Cartão)</option>
            </select>
          </div>
        </div>

        {(newAcc.type === 'checking' || newAcc.type === 'hybrid') && (
          <div className="mt-4">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5 flex items-center gap-1.5">
              <Star className="w-3.5 h-3.5 text-indigo-500 fill-current" />
              Meio de Pagamento de Preferência
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setNewAcc({ ...newAcc, favoritePaymentType: 'debit' })}
                className={cn(
                  "flex items-center justify-center gap-2 px-4 py-3 border rounded-xl text-sm font-semibold transition-all shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/50",
                  newAcc.favoritePaymentType === 'debit'
                    ? "bg-indigo-50 dark:bg-indigo-900/40 border-indigo-500 text-indigo-700 dark:text-indigo-300 ring-2 ring-indigo-500/10"
                    : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-700/50"
                )}
              >
                <Wallet className="w-4 h-4 shrink-0" />
                <span>Débito / Dinheiro</span>
              </button>
              <button
                type="button"
                onClick={() => setNewAcc({ ...newAcc, favoritePaymentType: 'credit' })}
                className={cn(
                  "flex items-center justify-center gap-2 px-4 py-3 border rounded-xl text-sm font-semibold transition-all shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/50",
                  newAcc.favoritePaymentType === 'credit'
                    ? "bg-indigo-50 dark:bg-indigo-900/40 border-indigo-500 text-indigo-700 dark:text-indigo-300 ring-2 ring-indigo-500/10"
                    : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-700/50"
                )}
              >
                <CreditCard className="w-4 h-4 shrink-0" />
                <span>Cartão de Crédito</span>
              </button>
            </div>
            <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-1.5">
              Este meio de pagamento será selecionado automaticamente ao lançar transações nesta conta.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Saldo Inicial</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs">R$</span>
              <input 
                type="number"
                step="0.01"
                value={newAcc.initialBalance}
                onChange={(e) => setNewAcc({ ...newAcc, initialBalance: e.target.value })}
                className="w-full pl-8 pr-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
                placeholder="0,00"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Data do Saldo Inicial</label>
            <input 
              type="date"
              value={newAcc.initialBalanceDate}
              onChange={(e) => setNewAcc({ ...newAcc, initialBalanceDate: e.target.value })}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        {(newAcc.type === 'credit' || newAcc.type === 'hybrid' || newAcc.favoritePaymentType === 'credit') && (
          <div className="grid grid-cols-2 gap-4 mt-4">
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Dia de Fechamento</label>
              <input 
                type="number"
                min="1"
                max="31"
                value={newAcc.closingDay}
                onChange={(e) => setNewAcc({ ...newAcc, closingDay: e.target.value })}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Dia de Vencimento</label>
              <input 
                type="number"
                min="1"
                max="31"
                value={newAcc.dueDay}
                onChange={(e) => setNewAcc({ ...newAcc, dueDay: e.target.value })}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>
        )}
        
        <div className="mt-4">
          <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-2">Cor</label>
          <div className="flex flex-wrap gap-2">
            {COLORS.map(c => (
              <button
                key={c}
                type="button"
                onClick={() => setNewAcc({ ...newAcc, color: c })}
                className={cn(
                  "w-8 h-8 rounded-full border-2 transition-all",
                  newAcc.color === c ? "border-slate-900 dark:border-slate-100 scale-110" : "border-transparent"
                )}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </div>

        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setNewAcc({ ...newAcc, isFavorite: !newAcc.isFavorite })}
            className={cn(
              "flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-all",
              newAcc.isFavorite 
                ? "bg-amber-50 dark:bg-amber-900/20 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800" 
                : "bg-white dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700"
            )}
          >
            <Star className={cn("w-4 h-4", newAcc.isFavorite && "fill-current")} />
            {newAcc.isFavorite ? 'Conta Favorita' : 'Marcar como Favorita'}
          </button>
          <p className="text-[10px] text-slate-400 dark:text-slate-500">A conta favorita será pré-selecionada em novos lançamentos.</p>
        </div>

        <div className="flex gap-3 mt-6">
          {editingId && (
            <button
              onClick={resetForm}
              className="flex-1 bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 py-2 rounded-lg font-semibold text-sm hover:bg-slate-300 dark:hover:bg-slate-600 transition-all"
            >
              Cancelar
            </button>
          )}
          <button
            onClick={() => {
              if (newAcc.name) {
                const finalFavoritePayment = newAcc.type === 'credit' ? 'credit' : (newAcc.type === 'savings' ? 'debit' : newAcc.favoritePaymentType);
                const data = {
                  ...newAcc,
                  favoritePaymentType: finalFavoritePayment,
                  initialBalance: parseFloat(newAcc.initialBalance) || 0,
                  closingDay: parseInt(newAcc.closingDay) || 5,
                  dueDay: parseInt(newAcc.dueDay) || 15,
                  initialBalanceDate: Timestamp.fromDate(new Date(newAcc.initialBalanceDate + 'T12:00:00'))
                };
                if (editingId) {
                  onUpdate(editingId, data);
                } else {
                  onAdd(data);
                }
                resetForm();
              }
            }}
            className="flex-[2] bg-indigo-600 text-white py-2 rounded-lg font-semibold text-sm hover:bg-indigo-700 transition-all"
          >
            {editingId ? 'Atualizar Conta' : 'Adicionar Conta'}
          </button>
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">Suas Contas</h3>
        {accounts.map(acc => (
          <div key={acc.id} className="flex items-center justify-between p-3 bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 rounded-xl">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg flex items-center justify-center text-white" style={{ backgroundColor: acc.color }}>
                <CreditCard className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <p className="font-semibold text-sm text-slate-900 dark:text-slate-100">{acc.name}</p>
                  {acc.isFavorite && (
                    <Star className="w-3 h-3 text-amber-500 fill-current" />
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 capitalize flex flex-wrap items-center gap-1.5">
                  <span>
                    {acc.type === 'checking' ? 'Corrente' : 
                     acc.type === 'savings' ? 'Poupança' : 
                     acc.type === 'credit' ? 'Cartão de Crédito' : 
                     'Híbrida (Corrente + Cartão)'} 
                  </span>
                  {(acc.favoritePaymentType || acc.type === 'credit' || acc.type === 'hybrid') && (
                    <span className="text-indigo-600 dark:text-indigo-400 font-medium font-sans lowercase text-[10px]">
                      (★ {acc.favoritePaymentType === 'credit' || acc.type === 'credit' ? 'crédito' : 'débito'})
                    </span>
                  )}
                  {(acc.type === 'credit' || acc.type === 'hybrid' || acc.favoritePaymentType === 'credit') && (
                    <span className="text-[10px] text-slate-400 dark:text-slate-500">
                      (Fechamento: {acc.closingDay}, Vencimento: {acc.dueDay})
                    </span>
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button 
                onClick={() => {
                  let initialDate: Date;
                  if (acc.initialBalanceDate instanceof Timestamp) {
                    initialDate = acc.initialBalanceDate.toDate();
                  } else if (acc.initialBalanceDate) {
                    initialDate = new Date(acc.initialBalanceDate);
                  } else {
                    initialDate = new Date();
                  }

                  if (isNaN(initialDate.getTime())) {
                    initialDate = new Date();
                  }

                  setEditingId(acc.id);
                  setNewAcc({
                    name: acc.name,
                    type: acc.type,
                    balance: acc.balance,
                    initialBalance: (acc.initialBalance || 0).toString(),
                    initialBalanceDate: format(initialDate, 'yyyy-MM-dd'),
                    closingDay: (acc.closingDay || 5).toString(),
                    dueDay: (acc.dueDay || 15).toString(),
                    color: acc.color,
                    isFavorite: acc.isFavorite || false,
                    favoritePaymentType: acc.favoritePaymentType || (acc.type === 'credit' ? 'credit' : 'debit')
                  });
                }}
                className="p-2 text-slate-300 dark:text-slate-600 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-lg transition-all"
              >
                <Edit className="w-4 h-4" />
              </button>
              <button 
                onClick={() => onDelete(acc.id)}
                className="p-2 text-slate-300 dark:text-slate-600 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg transition-all"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
