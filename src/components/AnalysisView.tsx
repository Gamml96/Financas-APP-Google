/**
 * Aba Análises: gráficos mês a mês (entradas × saídas, despesas por
 * categoria, ranking e próximos vencimentos). Toda a agregação vive em
 * src/services/analytics.ts; aqui é só controle + desenho.
 */
import {
  categoryRanking,
  expensesByCategoryByMonth,
  incomeExpenseByMonth,
  incomeExpenseByWeek,
  monthLabel,
  summarizePeriod,
  upcomingDueItems,
  type UpcomingDueItem,
  type AnalysisBase,
  type AnalysisLevel,
} from '../services/analytics';
import { type Account, type Category, type Transaction } from '../types';
import { cn } from '../utils/cn';
import { ArrowDownRight, ArrowUpRight, BarChart3, Calendar, CalendarClock, CreditCard, Layers, LayoutGrid, PieChart as PieChartIcon, PlusCircle, Wallet, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

interface AnalysisViewProps {
  transactions: Transaction[];
  accounts: Account[];
  categories: Category[];
  formatCurrency: (value: number) => string;
  formatCurrencyCompact: (value: number) => string;
}

type Preset = 1 | 3 | 6 | 12 | 'custom';

const CARD = 'bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm';
const TOOLTIP_STYLE = {
  borderRadius: '12px',
  border: 'none',
  boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)',
  backgroundColor: '#1e293b',
  color: '#f8fafc',
} as const;

function toInputDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function ToggleGroup<T extends string | number>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string; icon?: React.ReactNode }>;
}) {
  return (
    <div className="flex p-1 bg-slate-100 dark:bg-slate-800 rounded-xl shadow-inner">
      {options.map((option) => (
        <button
          key={String(option.value)}
          onClick={() => onChange(option.value)}
          className={cn(
            'px-3 sm:px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5',
            value === option.value
              ? 'bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-400 shadow-sm'
              : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
          )}
        >
          {option.icon}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center justify-center h-full text-slate-400 dark:text-slate-500 gap-2">
      <PieChartIcon className="w-10 h-10 text-slate-200 dark:text-slate-800" />
      <p className="text-sm">{message}</p>
    </div>
  );
}

export default function AnalysisView({
  transactions,
  accounts,
  categories,
  formatCurrency,
  formatCurrencyCompact,
}: AnalysisViewProps) {
  const [preset, setPreset] = useState<Preset>(3);
  const [customStart, setCustomStart] = useState(() => toInputDate(new Date(new Date().getFullYear(), new Date().getMonth(), 1)));
  const [customEnd, setCustomEnd] = useState(() => toInputDate(new Date()));
  const [accountId, setAccountId] = useState<string>('all');
  const [base, setBase] = useState<AnalysisBase>('due');
  const [level, setLevel] = useState<AnalysisLevel>('category');
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [categoryChartMode, setCategoryChartMode] = useState<'stacked' | 'lines'>('stacked');

  const { start, end, periodLabel } = useMemo(() => {
    const now = new Date();
    if (preset === 'custom') {
      const parsedStart = new Date(`${customStart}T00:00:00`);
      const parsedEnd = new Date(`${customEnd}T00:00:00`);
      const valid = !Number.isNaN(parsedStart.getTime()) && !Number.isNaN(parsedEnd.getTime());
      const s = valid && parsedStart <= parsedEnd ? parsedStart : new Date(now.getFullYear(), now.getMonth(), 1);
      const e = valid && parsedStart <= parsedEnd ? parsedEnd : now;
      return {
        start: s,
        end: e,
        periodLabel: `${s.toLocaleDateString('pt-BR')} a ${e.toLocaleDateString('pt-BR')}`,
      };
    }
    const s = new Date(now.getFullYear(), now.getMonth() - (preset - 1), 1);
    const e = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return {
      start: s,
      end: e,
      periodLabel: preset === 1 ? monthLabel(s) : `${monthLabel(s)} a ${monthLabel(e)}`,
    };
  }, [preset, customStart, customEnd]);

  const options = useMemo(
    () => ({ transactions, categories, start, end, accountId, base, level, categoryFilter }),
    [transactions, categories, start, end, accountId, base, level, categoryFilter]
  );

  const summary = useMemo(() => summarizePeriod(options), [options]);
  const isSingleMonth =
    start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth();
  const incomeExpense = useMemo(
    () => (isSingleMonth ? incomeExpenseByWeek(options) : incomeExpenseByMonth(options)),
    [options, isSingleMonth]
  );
  const byCategory = useMemo(() => expensesByCategoryByMonth(options), [options]);
  const ranking = useMemo(() => categoryRanking(options), [options]);
  const upcoming = useMemo(
    () => upcomingDueItems({ transactions, accounts, accountId }),
    [transactions, accounts, accountId]
  );
  const upcomingGroups = useMemo(() => {
    const groups: Array<{ key: string; date: Date; items: UpcomingDueItem[]; total: number }> = [];
    for (const item of upcoming.items) {
      const key = toInputDate(item.dueDate);
      const last = groups[groups.length - 1];
      if (last && last.key === key) {
        last.items.push(item);
        last.total += item.amount;
      } else {
        groups.push({ key, date: item.dueDate, items: [item], total: item.amount });
      }
    }
    return groups;
  }, [upcoming]);
  const hasIncomeExpense = incomeExpense.some((p) => p.income !== 0 || p.expense !== 0);

  const toggleCategoryFilter = (name: string) => {
    if (name === 'Outras') return;
    setCategoryFilter((current) => (current === name ? null : name));
  };

  const variationText = (pct: number | null) =>
    pct === null ? 'sem base anterior' : `${pct > 0 ? '+' : ''}${pct.toFixed(1).replace('.', ',')}% vs. período anterior`;

  const summaryCards: Array<{ label: string; value: string; hint: string; tone?: 'emerald' | 'rose' | 'indigo' }> = [
    { label: 'Entradas', value: formatCurrency(summary.income), hint: variationText(summary.variation.incomePct), tone: 'emerald' },
    { label: 'Saídas', value: formatCurrency(summary.expense), hint: variationText(summary.variation.expensePct), tone: 'rose' },
    {
      label: 'Sobrou',
      value: formatCurrency(summary.net),
      hint: `${summary.variation.netDiff >= 0 ? '+' : ''}${formatCurrency(summary.variation.netDiff)} vs. período anterior`,
      tone: summary.net >= 0 ? 'emerald' : 'rose',
    },
    {
      label: 'Taxa de poupança',
      value: summary.savingsRate === null ? '—' : `${(summary.savingsRate * 100).toFixed(1).replace('.', ',')}%`,
      hint: 'do que entrou, quanto sobrou',
      tone: 'indigo',
    },
    { label: 'Média de gasto/dia', value: formatCurrency(summary.avgExpensePerDay), hint: `${summary.days} dias no período`, tone: 'indigo' },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
          Análises
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          {periodLabel} · {base === 'due' ? 'pelo vencimento' : 'pela data da compra'} · transferências entre contas fora das contas
        </p>
      </div>

      {/* Controles */}
      <div className={cn(CARD, 'space-y-3')}>
        <div className="flex flex-wrap items-center gap-3">
          <ToggleGroup<Preset>
            value={preset}
            onChange={setPreset}
            options={[
              { value: 1, label: '1 mês' },
              { value: 3, label: '3 meses' },
              { value: 6, label: '6 meses' },
              { value: 12, label: '12 meses' },
              { value: 'custom', label: 'Personalizado' },
            ]}
          />
          {preset === 'custom' && (
            <div className="flex items-center gap-2 text-sm">
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-slate-700 dark:text-slate-200"
              />
              <span className="text-slate-400">até</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1.5 text-slate-700 dark:text-slate-200"
              />
            </div>
          )}
          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-sm font-medium text-slate-700 dark:text-slate-200"
            aria-label="Conta"
          >
            <option value="all">Todas as contas</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <ToggleGroup<AnalysisBase>
            value={base}
            onChange={setBase}
            options={[
              { value: 'due', label: 'Vencimento', icon: <Calendar className="w-4 h-4" /> },
              { value: 'purchase', label: 'Compra', icon: <PlusCircle className="w-4 h-4" /> },
            ]}
          />
          <ToggleGroup<AnalysisLevel>
            value={level}
            onChange={(value) => {
              setLevel(value);
              setCategoryFilter(null);
            }}
            options={[
              { value: 'category', label: 'Categoria pai', icon: <LayoutGrid className="w-4 h-4" /> },
              { value: 'subcategory', label: 'Subcategoria', icon: <Layers className="w-4 h-4" /> },
            ]}
          />
          {categoryFilter && (
            <button
              onClick={() => setCategoryFilter(null)}
              className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 px-3 py-1.5 text-xs font-bold hover:bg-indigo-100 dark:hover:bg-indigo-900/50"
            >
              Despesas só de {categoryFilter}
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Cards de resumo */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3 sm:gap-4">
        {summaryCards.map((card) => (
          <div key={card.label} className={CARD}>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">{card.label}</p>
            <p
              className={cn(
                'text-lg sm:text-xl font-black mt-1',
                card.tone === 'emerald' && 'text-emerald-600 dark:text-emerald-400',
                card.tone === 'rose' && 'text-rose-600 dark:text-rose-400',
                card.tone === 'indigo' && 'text-slate-900 dark:text-slate-100'
              )}
            >
              {card.value}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1 flex items-center gap-1">
              {card.label === 'Saídas' && summary.variation.expensePct !== null && (
                summary.variation.expensePct > 0 ? <ArrowUpRight className="w-3 h-3 text-rose-500" /> : <ArrowDownRight className="w-3 h-3 text-emerald-500" />
              )}
              {card.hint}
            </p>
          </div>
        ))}
      </div>

      {/* Entradas × Saídas */}
      <div className={CARD}>
        <h3 className="text-lg font-semibold mb-1 text-slate-900 dark:text-slate-100">
          Entradas × Saídas {isSingleMonth ? 'por semana' : 'mês a mês'}
        </h3>
        <p className="text-xs text-slate-400 dark:text-slate-500 mb-4">
          Linha = saldo líquido do {isSingleMonth ? 'período' : 'mês'} (entradas − saídas)
        </p>
        <div className="h-[320px] w-full">
          {hasIncomeExpense ? (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={incomeExpense} margin={{ left: 0, right: 10, top: 5, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 11 }} />
                <YAxis axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 10 }} tickFormatter={(value: number) => formatCurrencyCompact(value)} width={80} />
                <Tooltip
                  formatter={(value, name) => [formatCurrency(Number(value)), name]}
                  contentStyle={TOOLTIP_STYLE}
                  itemStyle={{ color: '#f8fafc' }}
                  labelStyle={{ color: '#f8fafc' }}
                  cursor={{ fill: '#f8fafc', opacity: 0.1 }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <ReferenceLine y={0} stroke="#cbd5e1" />
                <Bar dataKey="income" name="Entradas" fill="#10b981" radius={[6, 6, 0, 0]} maxBarSize={36} />
                <Bar dataKey="expense" name="Saídas" fill="#f43f5e" radius={[6, 6, 0, 0]} maxBarSize={36} />
                <Line type="monotone" dataKey="net" name="Saldo líquido" stroke="#6366f1" strokeWidth={2.5} dot={{ r: 3 }} />
              </ComposedChart>
            </ResponsiveContainer>
          ) : (
            <EmptyState message="Sem entradas nem saídas neste período" />
          )}
        </div>
      </div>

      {/* Despesas por categoria mês a mês */}
      <div className={CARD}>
        <div className="flex flex-wrap justify-between items-center gap-3 mb-1">
          <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            Despesas por categoria {isSingleMonth ? '' : 'mês a mês'}
          </h3>
          {!isSingleMonth && (
            <ToggleGroup<'stacked' | 'lines'>
              value={categoryChartMode}
              onChange={setCategoryChartMode}
              options={[
                { value: 'stacked', label: 'Empilhado' },
                { value: 'lines', label: 'Linhas' },
              ]}
            />
          )}
        </div>
        <p className="text-xs text-slate-400 dark:text-slate-500 mb-4">
          Top {Math.min(7, byCategory.categories.length)} categorias do período{byCategory.categories.some((c) => c.name === 'Outras') ? ' + Outras' : ''} · clique numa categoria para filtrar as despesas
        </p>
        <div className="h-[340px] w-full">
          {byCategory.categories.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              {categoryChartMode === 'stacked' || isSingleMonth ? (
                <BarChart data={byCategory.months} margin={{ left: 0, right: 10, top: 5, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 11 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 10 }} tickFormatter={(value: number) => formatCurrencyCompact(value)} width={80} />
                  <Tooltip
                    formatter={(value, name) => [formatCurrency(Number(value)), name]}
                    contentStyle={TOOLTIP_STYLE}
                    itemStyle={{ color: '#f8fafc' }}
                    labelStyle={{ color: '#f8fafc' }}
                    cursor={{ fill: '#f8fafc', opacity: 0.1 }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  {byCategory.categories.map((category) => (
                    <Bar
                      key={category.name}
                      dataKey={category.name}
                      name={category.name}
                      stackId="despesas"
                      fill={category.color}
                      maxBarSize={48}
                      className={category.name === 'Outras' ? undefined : 'cursor-pointer outline-none'}
                      onClick={() => toggleCategoryFilter(category.name)}
                    />
                  ))}
                </BarChart>
              ) : (
                <LineChart data={byCategory.months} margin={{ left: 0, right: 10, top: 5, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 11 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 10 }} tickFormatter={(value: number) => formatCurrencyCompact(value)} width={80} />
                  <Tooltip
                    formatter={(value, name) => [formatCurrency(Number(value)), name]}
                    contentStyle={TOOLTIP_STYLE}
                    itemStyle={{ color: '#f8fafc' }}
                    labelStyle={{ color: '#f8fafc' }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  {byCategory.categories.map((category) => (
                    <Line
                      key={category.name}
                      type="monotone"
                      dataKey={category.name}
                      name={category.name}
                      stroke={category.color}
                      strokeWidth={2.5}
                      dot={{ r: 3, className: category.name === 'Outras' ? undefined : 'cursor-pointer' }}
                      onClick={() => toggleCategoryFilter(category.name)}
                    />
                  ))}
                </LineChart>
              )}
            </ResponsiveContainer>
          ) : (
            <EmptyState message="Nenhuma despesa neste período" />
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Ranking do período */}
        <div className={cn(CARD, 'lg:col-span-2')}>
          <h3 className="text-lg font-semibold mb-1 text-slate-900 dark:text-slate-100">Ranking de despesas do período</h3>
          <p className="text-xs text-slate-400 dark:text-slate-500 mb-4">{periodLabel} · clique para filtrar</p>
          <div className="h-[340px] w-full">
            {ranking.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={ranking.slice(0, 10)} layout="vertical" margin={{ left: 20, right: 30, top: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#f1f5f9" className="dark:stroke-slate-800" />
                  <XAxis type="number" axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 10 }} tickFormatter={(value: number) => formatCurrencyCompact(value)} />
                  <YAxis dataKey="name" type="category" axisLine={false} tickLine={false} tick={{ fill: '#64748b', fontSize: 11 }} width={110} />
                  <Tooltip
                    formatter={(value, _name, item) => {
                      const percent = (item?.payload as { percent?: number } | undefined)?.percent ?? 0;
                      return [`${formatCurrency(Number(value))} (${percent.toFixed(1).replace('.', ',')}%)`, 'Valor'];
                    }}
                    contentStyle={TOOLTIP_STYLE}
                    itemStyle={{ color: '#f8fafc' }}
                    labelStyle={{ color: '#f8fafc' }}
                    cursor={{ fill: '#f8fafc', opacity: 0.1 }}
                  />
                  <Bar
                    dataKey="total"
                    radius={[0, 6, 6, 0]}
                    barSize={20}
                    className="cursor-pointer outline-none"
                    onClick={(data) => {
                      const name = (data as { name?: string } | undefined)?.name;
                      if (name) toggleCategoryFilter(name);
                    }}
                  >
                    {ranking.slice(0, 10).map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <EmptyState message="Nenhuma despesa neste período" />
            )}
          </div>
        </div>

        {/* Rosca */}
        <div className={CARD}>
          <h3 className="text-lg font-semibold mb-1 text-slate-900 dark:text-slate-100">Distribuição</h3>
          <p className="text-xs text-slate-400 dark:text-slate-500 mb-2">Participação de cada categoria</p>
          <div className="h-[220px] w-full">
            {ranking.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={ranking}
                    cx="50%"
                    cy="50%"
                    innerRadius={55}
                    outerRadius={80}
                    paddingAngle={3}
                    dataKey="total"
                    nameKey="name"
                    onClick={(data) => {
                      const name = (data as { name?: string } | undefined)?.name;
                      if (name) toggleCategoryFilter(name);
                    }}
                  >
                    {ranking.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} className="cursor-pointer outline-none" />
                    ))}
                  </Pie>
                  <Tooltip
                    formatter={(value, name, item) => {
                      const percent = (item?.payload as { percent?: number } | undefined)?.percent ?? 0;
                      return [`${formatCurrency(Number(value))} (${percent.toFixed(1).replace('.', ',')}%)`, name];
                    }}
                    contentStyle={TOOLTIP_STYLE}
                    itemStyle={{ color: '#f8fafc' }}
                  />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <EmptyState message="Nenhuma despesa registrada" />
            )}
          </div>
          <div className="mt-2 space-y-2">
            {ranking.slice(0, 5).map((cat) => (
              <button
                key={cat.name}
                onClick={() => toggleCategoryFilter(cat.name)}
                className="w-full flex justify-between items-center text-sm hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg px-1 py-0.5"
              >
                <span className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: cat.color }} />
                  <span className="text-slate-600 dark:text-slate-400">{cat.name}</span>
                </span>
                <span className="flex items-center gap-3">
                  <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-slate-800 px-1.5 py-0.5 rounded border border-slate-100 dark:border-slate-700">
                    {cat.percent.toFixed(1).replace('.', ',')}%
                  </span>
                  <span className="font-medium text-slate-900 dark:text-slate-100">{formatCurrency(cat.total)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Próximos vencimentos (lista) */}
      <div className={CARD}>
        <h3 className="text-lg font-semibold mb-1 text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <CalendarClock className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
          Próximos vencimentos
        </h3>
        <p className="text-xs text-slate-400 dark:text-slate-500 mb-4">
          Fatura de cartão pelo restante + débitos em aberto, nos próximos 90 dias
        </p>
        {upcoming.items.length > 0 ? (
          <>
            <div className="grid grid-cols-3 gap-3 mb-5">
              {[
                { label: 'Próximos 30 dias', value: upcoming.totals.next30 },
                { label: 'Próximos 60 dias', value: upcoming.totals.next60 },
                { label: 'Próximos 90 dias', value: upcoming.totals.next90 },
              ].map((total) => (
                <div key={total.label} className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700 px-3 py-2.5">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">{total.label}</p>
                  <p className="text-base sm:text-lg font-black text-slate-900 dark:text-slate-100">{formatCurrency(total.value)}</p>
                </div>
              ))}
            </div>
            <div className="space-y-4">
              {upcomingGroups.map((group) => (
                <div key={group.key}>
                  <div className="flex items-baseline justify-between gap-3 mb-1.5">
                    <p className="text-sm font-bold text-slate-700 dark:text-slate-200 capitalize">
                      {group.date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}
                      <span className="font-medium text-slate-400 dark:text-slate-500">
                        {' · '}{group.date.toLocaleDateString('pt-BR', { weekday: 'long' })}
                      </span>
                    </p>
                    {group.items.length > 1 && (
                      <p className="text-xs font-medium text-slate-400 dark:text-slate-500">{formatCurrency(group.total)} no dia</p>
                    )}
                  </div>
                  <ul className="divide-y divide-slate-100 dark:divide-slate-800 rounded-xl border border-slate-100 dark:border-slate-800 overflow-hidden">
                    {group.items.map((item) => (
                      <li key={item.id} className="flex items-center gap-3 px-3 py-2.5 bg-white dark:bg-slate-900">
                        <span
                          className={cn(
                            'flex items-center justify-center w-8 h-8 rounded-full shrink-0',
                            item.kind === 'invoice'
                              ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400'
                              : 'bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400'
                          )}
                        >
                          {item.kind === 'invoice' ? <CreditCard className="w-4 h-4" /> : <Wallet className="w-4 h-4" />}
                        </span>
                        <span className="flex-1 min-w-0">
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-semibold text-slate-800 dark:text-slate-100 truncate">{item.label}</span>
                            <span className="text-[10px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-slate-800 border border-slate-100 dark:border-slate-700 rounded px-1.5 py-0.5">
                              {item.kind === 'invoice' ? 'Fatura' : 'Débito'}
                            </span>
                            {item.status === 'vencida' && (
                              <span className="text-[10px] font-bold uppercase tracking-wide text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-900/30 rounded px-1.5 py-0.5">Vencida</span>
                            )}
                            {item.status === 'parcial' && (
                              <span className="text-[10px] font-bold uppercase tracking-wide text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 rounded px-1.5 py-0.5">Parcial</span>
                            )}
                          </span>
                          <span className="block text-xs text-slate-400 dark:text-slate-500">
                            {item.accountName ? `${item.accountName} · ` : ''}
                            {item.daysUntil < 0
                              ? `venceu há ${Math.abs(item.daysUntil)} ${Math.abs(item.daysUntil) === 1 ? 'dia' : 'dias'}`
                              : item.daysUntil === 0
                                ? 'vence hoje'
                                : item.daysUntil === 1
                                  ? 'vence amanhã'
                                  : `em ${item.daysUntil} dias`}
                            {item.kind === 'invoice' && item.paid !== undefined && item.paid > 0 && item.total !== undefined
                              ? ` · já pago ${formatCurrency(item.paid)} de ${formatCurrency(item.total)}`
                              : ''}
                          </span>
                        </span>
                        <span className={cn('text-sm font-bold shrink-0', item.status === 'vencida' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-900 dark:text-slate-100')}>
                          {formatCurrency(item.amount)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="py-8">
            <EmptyState message="Nada vencendo nos próximos 90 dias 🎉" />
          </div>
        )}
      </div>
    </div>
  );
}
