import { type Budget, type Category } from '../types';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Edit, Tag, Trash2 } from 'lucide-react';
import { useState } from 'react';

export function BudgetManager({ budgets, categories, currentMonth, onSave, onDelete, loading = false, formatValue = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) }: {
  budgets: Budget[],
  categories: Category[],
  currentMonth: string,
  onSave: (category: string, amount: number) => Promise<void>,
  onDelete: (id: string) => Promise<void>,
  /**
   * Orçamentos do mês exibido ainda não carregaram (o listener ouve
   * só esse mês): salvar agora poderia duplicar um orçamento que já
   * existe mas ainda não chegou — o botão espera o snapshot.
   */
  loading?: boolean,
  formatValue?: (value: number) => string
}) {
  const [newBudget, setNewBudget] = useState({
    category: categories[0]?.name || '',
    amount: ''
  });
  const [editingId, setEditingId] = useState<string | null>(null);

  const currentBudgets = budgets.filter(b => b.month === currentMonth);

  const handleEdit = (budget: Budget) => {
    setEditingId(budget.id);
    setNewBudget({
      category: budget.category,
      amount: budget.amount.toString()
    });
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setNewBudget({
      category: categories[0]?.name || '',
      amount: ''
    });
  };

  return (
    <div className="space-y-6">
      <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-200 dark:border-slate-700">
        <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 mb-4">
          {editingId ? 'Editar Orçamento' : `Definir Orçamento para ${format(parseISO(currentMonth + "-01"), 'MMMM yyyy', { locale: ptBR })}`}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Categoria</label>
            <select
              value={newBudget.category}
              onChange={(e) => setNewBudget({ ...newBudget, category: e.target.value })}
              disabled={!!editingId}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100 disabled:opacity-50"
            >
              {categories.map(c => (
                <option key={c.id} value={c.name} className="dark:bg-slate-900">{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Valor Limite (R$)</label>
            <input 
              type="number"
              value={newBudget.amount}
              onChange={(e) => setNewBudget({ ...newBudget, amount: e.target.value })}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100"
              placeholder="0.00"
            />
          </div>
        </div>
        <div className="flex gap-2 mt-4">
          <button
            onClick={() => {
              if (newBudget.category && newBudget.amount) {
                onSave(newBudget.category, parseFloat(newBudget.amount));
                setNewBudget({ ...newBudget, amount: '' });
                setEditingId(null);
              }
            }}
            disabled={loading}
            className="flex-1 bg-indigo-600 text-white py-2 rounded-lg font-semibold text-sm hover:bg-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? 'Carregando orçamentos do mês...' : editingId ? 'Atualizar Orçamento' : 'Salvar Orçamento'}
          </button>
          {editingId && (
            <button
              onClick={handleCancelEdit}
              className="px-4 py-2 bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg font-semibold text-sm hover:bg-slate-300 dark:hover:bg-slate-600 transition-all"
            >
              Cancelar
            </button>
          )}
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300">Orçamentos Ativos</h3>
        {currentBudgets.length === 0 ? (
          <p className="text-sm text-slate-400 dark:text-slate-500 text-center py-4">Nenhum orçamento definido para este mês.</p>
        ) : (
          <div className="space-y-3">
            {currentBudgets.map(budget => {
              const cat = categories.find(c => c.name === budget.category);
              return (
                <div key={budget.id} className="flex items-center justify-between p-3 bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 rounded-xl">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg flex items-center justify-center text-white" style={{ backgroundColor: cat?.color || '#64748b' }}>
                      <Tag className="w-4 h-4" />
                    </div>
                    <div>
                      <p className="font-semibold text-sm text-slate-900 dark:text-slate-100">{budget.category}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">Limite: {formatValue(budget.amount)}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button 
                      onClick={() => handleEdit(budget)}
                      className="p-2 text-slate-300 dark:text-slate-600 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-lg transition-all"
                      title="Editar"
                    >
                      <Edit className="w-4 h-4" />
                    </button>
                    <button 
                      onClick={() => onDelete(budget.id)}
                      className="p-2 text-slate-300 dark:text-slate-600 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg transition-all"
                      title="Excluir"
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
  );
}
