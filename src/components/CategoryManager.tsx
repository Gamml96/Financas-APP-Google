import { DEFAULT_CATEGORIES } from '../lib/appShared';
import { type Category, type CategoryInput } from '../types';
import { cn } from '../utils/cn';
import { CategoryIcon } from './ui';
import { Edit, PlusCircle, RefreshCcw, Tag, Trash2 } from 'lucide-react';
import { useState } from 'react';

export function CategoryCard({ cat, onEdit, onDelete, isSubcategory = false }: { 
  cat: Category, 
  onEdit: (cat: Category) => void, 
  onDelete: (id: string) => void,
  isSubcategory?: boolean
}) {
  return (
    <div className={cn(
      "group flex items-center justify-between p-3.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl hover:shadow-md transition-all",
      isSubcategory && "ml-4 sm:ml-6 border-l-4 border-l-slate-100 dark:border-l-slate-700"
    )}>
      <div className="flex items-center gap-3 min-w-0">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center text-white shadow-sm shrink-0" style={{ backgroundColor: cat.color }}>
          <CategoryIcon iconName={cat.icon} className="w-5 h-5" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">{cat.name}</p>
          <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
            {cat.type === 'expense' ? 'Despesa' : cat.type === 'income' ? 'Receita' : 'Ambos'}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-1 transition-all">
        <button 
          onClick={() => onEdit(cat)}
          className="p-2 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-lg transition-all"
        >
          <Edit className="w-4 h-4" />
        </button>
        <button 
          onClick={() => onDelete(cat.id)}
          className="p-2 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg transition-all"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

export function CategoryManager({ customCategories, allCategories, onAdd, onUpdate, onDelete }: { 
  customCategories: Category[], 
  allCategories: Category[],
  onAdd: (data: CategoryInput) => void, 
  onUpdate: (id: string, data: Partial<CategoryInput>) => void,
  onDelete: (id: string) => void 
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formData, setFormData] = useState({
    name: '',
    type: 'expense' as 'income' | 'expense' | 'both',
    color: '#6366f1',
    icon: 'Tag',
    parentId: ''
  });
  const [showIconPicker, setShowIconPicker] = useState(false);

  const COLORS = [
    '#6366f1', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#06b6d4', '#64748b',
    '#f43f5e', '#d946ef', '#a855f7', '#0ea5e9', '#14b8a6', '#22c55e', '#84cc16', '#eab308',
    '#f97316', '#71717a', '#78350f', '#1e3a8a', '#14532d', '#701a75', '#4c1d95', '#451a03'
  ];

  const ICONS = [
    'Tag', 'DollarSign', 'Utensils', 'Home', 'Car', 'Tv', 'Heart', 'ShoppingBag', 
    'Coffee', 'Bus', 'Plane', 'Music', 'Gamepad2', 'Gift', 'Briefcase', 'GraduationCap', 
    'Stethoscope', 'Zap', 'Wifi', 'Smartphone', 'Laptop', 'Camera', 'Film', 'Book', 
    'Dumbbell', 'Palette', 'Scissors', 'Wrench', 'Hammer', 'Truck', 'Package', 'Store', 
    'Pizza', 'Beer', 'Wine', 'IceCream', 'Apple', 'Leaf', 'Flower2', 'Cloud', 
    'Umbrella', 'Flame', 'Mountain', 'Waves', 'Smile', 'User', 'Users', 'Shield', 
    'Lock', 'Key', 'Flag', 'MapPin', 'Globe', 'Rocket', 'Train', 'Bike', 'RefreshCcw', 'Wallet',
    'Sparkles', 'Brush', 'Gem', 'Shirt', 'Crown', 'Diamond', 'Baby', 'Milk', 'ToyBrick', 'CookingPot',
    'Cat', 'Dog', 'PawPrint', 'Palmtree', 'Ticket', 'HeartHandshake', 'PartyPopper', 'Mic2', 'Music2',
    'Droplets', 'CloudRain', 'Sun', 'Moon'
  ];

  const handleEdit = (cat: Category) => {
    setEditingId(cat.id);
    setFormData({
      name: cat.name,
      type: cat.type,
      color: cat.color,
      icon: cat.icon,
      parentId: cat.parentId || ''
    });
  };

  const handleCancel = () => {
    setEditingId(null);
    setFormData({ name: '', type: 'expense', color: '#6366f1', icon: 'Tag', parentId: '' });
    setShowIconPicker(false);
  };

  const handleSubmit = () => {
    if (!formData.name) return;
    
    const data = {
      ...formData,
      parentId: formData.parentId || null
    };

    if (editingId) {
      onUpdate(editingId, data);
    } else {
      onAdd(data);
    }
    handleCancel();
  };

  // Group categories for the list
  const parentCategories = allCategories.filter(c => !c.parentId);
  const subCategories = customCategories.filter(c => c.parentId);
  const orphanCustomCategories = customCategories.filter(c => !c.parentId);

  return (
    <div className="space-y-8">
      {/* Form Section */}
      <div className="bg-slate-50 dark:bg-slate-800/50 p-5 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-sm">
        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-4 flex items-center gap-2">
          {editingId ? <Edit className="w-4 h-4 text-indigo-600" /> : <PlusCircle className="w-4 h-4 text-indigo-600" />}
          {editingId ? 'Editar Categoria' : 'Nova Categoria Personalizada'}
        </h3>
        
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wider">Nome</label>
              <input 
                type="text"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className="w-full px-4 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100 transition-all font-medium"
                placeholder="Ex: Academia, Assinaturas..."
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wider">Tipo</label>
              <select
                value={formData.type}
                onChange={(e) => setFormData({ ...formData, type: e.target.value as Category['type'] })}
                className="w-full px-4 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100 transition-all font-medium"
              >
                <option value="expense">Despesa</option>
                <option value="income">Receita</option>
                <option value="both">Ambos</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wider">Categoria Pai (Opcional)</label>
            <select
              value={formData.parentId}
              onChange={(e) => {
                const parentId = e.target.value;
                const parent = allCategories.find(c => c.id === parentId);
                setFormData({ 
                  ...formData, 
                  parentId,
                  // Inherit color and icon if it's a new subcategory
                  color: parent ? parent.color : formData.color,
                  icon: parent ? parent.icon : formData.icon,
                  type: parent ? parent.type : formData.type
                });
              }}
              className="w-full px-4 py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-slate-100 transition-all font-medium"
            >
              <option value="">Nenhuma (Categoria Principal)</option>
              {parentCategories.filter(c => c.id !== editingId).map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          
          <div className="flex flex-col sm:flex-row gap-6">
            <div className="flex-1">
              <label className="block text-xs font-bold text-slate-500 dark:text-slate-400 mb-3 uppercase tracking-wider">Cor da Categoria</label>
              <div className="grid grid-cols-8 gap-2">
                {COLORS.map(c => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setFormData({ ...formData, color: c })}
                    className={cn(
                      "w-7 h-7 rounded-full border-2 transition-all hover:scale-110",
                      formData.color === c ? "border-slate-900 dark:border-slate-100 scale-110 ring-2 ring-indigo-500/20" : "border-transparent"
                    )}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
            </div>

            <div className="sm:w-32">
              <label className="block text-xs font-bold text-slate-500 dark:text-slate-400 mb-3 uppercase tracking-wider">Ícone</label>
              <button
                type="button"
                onClick={() => setShowIconPicker(!showIconPicker)}
                className="w-full aspect-square bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl flex items-center justify-center hover:bg-slate-50 dark:hover:bg-slate-700 transition-all group relative"
                style={{ color: formData.color }}
              >
                <CategoryIcon iconName={formData.icon} className="w-8 h-8" />
                <div className="absolute -bottom-1 -right-1 bg-indigo-600 text-white p-1 rounded-full shadow-lg">
                  <RefreshCcw className="w-3 h-3" />
                </div>
              </button>
            </div>
          </div>

          {showIconPicker && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-4 rounded-2xl shadow-xl max-h-48 overflow-y-auto">
              <div className="grid grid-cols-8 sm:grid-cols-10 gap-2">
                {ICONS.map(icon => (
                  <button
                    key={icon}
                    type="button"
                    onClick={() => {
                      setFormData({ ...formData, icon });
                      setShowIconPicker(false);
                    }}
                    className={cn(
                      "p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-all",
                      formData.icon === icon ? "bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600" : "text-slate-500"
                    )}
                  >
                    <CategoryIcon iconName={icon} className="w-5 h-5" />
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="flex gap-3 pt-2">
            {editingId && (
              <button
                onClick={handleCancel}
                className="flex-1 px-4 py-2.5 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-xl font-bold text-sm hover:bg-slate-100 dark:hover:bg-slate-800 transition-all"
              >
                Cancelar
              </button>
            )}
            <button
              onClick={handleSubmit}
              className="flex-[2] bg-indigo-600 text-white py-2.5 rounded-xl font-bold text-sm hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none active:scale-[0.98]"
            >
              {editingId ? 'Salvar Alterações' : 'Criar Categoria'}
            </button>
          </div>
        </div>
      </div>

      {/* List Section */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 uppercase tracking-widest">Suas Categorias</h3>
          <span className="text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-500 px-2 py-0.5 rounded-full">
            {customCategories.length} TOTAL
          </span>
        </div>
        
        {customCategories.length === 0 ? (
          <div className="text-center py-12 bg-slate-50 dark:bg-slate-800/30 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700">
            <Tag className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm text-slate-400 dark:text-slate-500">Nenhuma categoria personalizada ainda.</p>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Grouped View */}
            {parentCategories.map(parent => {
              const children = subCategories.filter(c => c.parentId === parent.id);
              const isCustomParent = customCategories.some(c => c.id === parent.id);
              
              if (!isCustomParent && children.length === 0) return null;

              return (
                <div key={parent.id} className="space-y-3">
                  <div className="flex items-center gap-2 px-1">
                    <div className="w-2 h-2 rounded-full" style={{ backgroundColor: parent.color }} />
                    <h4 className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">{parent.name}</h4>
                  </div>
                  
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {isCustomParent && !parent.parentId && (
                      <CategoryCard 
                        cat={parent} 
                        onEdit={handleEdit} 
                        onDelete={onDelete} 
                      />
                    )}
                    {children.map(child => (
                      <CategoryCard 
                        key={child.id}
                        cat={child} 
                        onEdit={handleEdit} 
                        onDelete={onDelete} 
                        isSubcategory
                      />
                    ))}
                  </div>
                </div>
              );
            })}

            {/* Orphan custom categories (shouldn't happen with current logic but good for safety) */}
            {orphanCustomCategories.filter(c => !parentCategories.some(p => p.id === c.id)).length > 0 && (
              <div className="space-y-3">
                <h4 className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider px-1">Outras</h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {orphanCustomCategories.filter(c => !parentCategories.some(p => p.id === c.id)).map(cat => (
                    <CategoryCard 
                      key={cat.id}
                      cat={cat} 
                      onEdit={handleEdit} 
                      onDelete={onDelete} 
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Default Categories (Read-only) */}
      <div>
        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 uppercase tracking-widest mb-4">Categorias Padrão</h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {DEFAULT_CATEGORIES.map(cat => (
            <div key={cat.id} className="flex items-center gap-2 p-2.5 bg-slate-50 dark:bg-slate-800/50 rounded-xl opacity-60 border border-slate-100 dark:border-slate-700/50">
              <div className="w-7 h-7 rounded-lg flex items-center justify-center text-white text-[10px]" style={{ backgroundColor: cat.color }}>
                <CategoryIcon iconName={cat.icon} className="w-3.5 h-3.5" />
              </div>
              <span className="text-xs font-bold text-slate-600 dark:text-slate-400 truncate">{cat.name}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
