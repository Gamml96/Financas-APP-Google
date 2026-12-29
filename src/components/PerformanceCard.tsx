/**
 * Card de rentabilidade histórica e evolução do patrimônio (Fase 2).
 *
 * Layout aprovado por Gabriel em 28/12/2026: toggle Rentabilidade |
 * Patrimônio, períodos 1M/3M/6M/1A/No ano/Tudo (padrão 6M), filtro por
 * classe, resumo do período e avisos honestos. O estado de
 * período/classe mora na InvestmentsView porque também alimenta a
 * sparkline dos cards de ativo.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info, Loader2 } from 'lucide-react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { cn } from '../utils/cn';
import { assetDisplayName } from '../services/assetDisplayName';
import {
  INVESTMENT_TYPE_INFO,
  INVESTMENT_TYPE_ORDER,
  formatPercent,
  toIsoDate,
  type Investment,
  type InvestmentOperation,
} from '../services/investments';
import {
  downsample,
  loadPerformanceData,
  performanceSignature,
  summarizePerformance,
  type PerformanceClassFilter,
  type PerformanceData,
  type PerformancePeriod,
} from '../services/performanceData';

export type PerformanceViewMode = 'return' | 'wealth';

export const PERFORMANCE_PERIODS: Array<{ value: PerformancePeriod; label: string }> = [
  { value: '1M', label: '1M' },
  { value: '3M', label: '3M' },
  { value: '6M', label: '6M' },
  { value: '1A', label: '1A' },
  { value: 'YTD', label: 'No ano' },
  { value: 'ALL', label: 'Tudo' },
];

export function periodLabel(period: PerformancePeriod): string {
  return PERFORMANCE_PERIODS.find((p) => p.value === period)?.label || period;
}

interface PerformanceState {
  data: PerformanceData | null;
  loading: boolean;
  error: string | null;
}

/**
 * Busca o histórico só quando a tela de Investimentos abre (o componente
 * só monta aqui) e só depois que ativos/operações carregaram. Trocar
 * período/classe não busca de novo: é recorte local com cache em memória.
 */
export function usePerformanceData(
  assets: Investment[],
  operationsByAsset: Map<string, InvestmentOperation[]>,
  ready: boolean
): PerformanceState {
  const [state, setState] = useState<PerformanceState>({
    data: null,
    loading: false,
    error: null,
  });

  // Mesma assinatura do cache em performanceData: editar quantidade, preço,
  // data, modo de ajuste, subclasse ou config de renda fixa recalcula.
  const signature = useMemo(() => {
    const ops = assets.flatMap((asset) => operationsByAsset.get(asset.id) || []);
    return performanceSignature(assets, ops, toIsoDate(new Date()));
  }, [assets, operationsByAsset]);

  useEffect(() => {
    if (!ready || assets.length === 0) return;
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    loadPerformanceData(assets, operationsByAsset, toIsoDate(new Date()))
      .then((data) => {
        if (!cancelled) setState({ data, loading: false, error: null });
      })
      .catch((error) => {
        console.warn('[performance] falha ao buscar histórico:', error);
        if (!cancelled) {
          setState({
            data: null,
            loading: false,
            error:
              error instanceof Error
                ? error.message
                : 'Não foi possível buscar o histórico agora.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, signature]);

  return state;
}

const TOOLTIP_STYLE = {
  borderRadius: '12px',
  border: 'none',
  boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)',
  backgroundColor: '#1e293b',
  color: '#f8fafc',
  fontSize: 12,
} as const;

function formatDayBR(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y.slice(2)}`;
}

function formatPp(value: number): string {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} p.p.`;
}

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'px-3 py-1.5 rounded-full text-xs font-semibold transition-colors whitespace-nowrap',
        active
          ? 'bg-indigo-600 text-white'
          : 'border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
      )}
    >
      {children}
    </button>
  );
}

interface PerformanceCardProps {
  assets: Investment[];
  state: PerformanceState;
  viewMode: PerformanceViewMode;
  onViewModeChange: (mode: PerformanceViewMode) => void;
  period: PerformancePeriod;
  onPeriodChange: (period: PerformancePeriod) => void;
  classFilter: PerformanceClassFilter;
  onClassFilterChange: (filter: PerformanceClassFilter) => void;
  formatCurrency: (value: number) => string;
}

export default function PerformanceCard({
  assets,
  state,
  viewMode,
  onViewModeChange,
  period,
  onPeriodChange,
  classFilter,
  onClassFilterChange,
  formatCurrency,
}: PerformanceCardProps) {
  const { data, loading, error } = state;

  const summary = useMemo(
    () => (data ? summarizePerformance(data, period, classFilter) : null),
    [data, period, classFilter]
  );

  const chartData = useMemo(() => {
    if (!summary) return [];
    const cdiByDay = new Map(summary.cdi.map((p) => [p.date, p.index]));
    const ibovByDay = new Map(summary.ibov.map((p) => [p.date, p.index]));
    const rows = summary.sliced.map((point) => ({
      date: point.date,
      carteira: point.index,
      cdi: cdiByDay.get(point.date) ?? null,
      ibov: ibovByDay.get(point.date) ?? null,
      patrimonio: point.value,
      aportado: point.netContributed,
    }));
    return downsample(rows, 220);
  }, [summary]);

  const { warnings, excludedWarnings } = useMemo(() => {
    if (!data || !summary) return { warnings: [] as string[], excludedWarnings: [] as string[] };
    const list: string[] = [];
    const excluded: string[] = [];
    const nameOf = (id: string) => { const a = assets.find((x) => x.id === id); return a ? assetDisplayName(a).title : 'Ativo'; };
    for (const id of summary.portfolio.excludedAssetIds) {
      excluded.push(`${nameOf(id)} fora do gráfico: ${data.excludedReasons[id] || 'sem histórico'}.`);
    }
    const estimated = data.assets.filter(
      (a) => a.estimated && (classFilter === 'all' || a.type === classFilter)
    );
    if (estimated.length > 0) {
      excluded.push(
        `${estimated.length} ${estimated.length === 1 ? 'ativo com curva estimada' : 'ativos com curva estimada'} pelo fluxo de caixa (sem cotação histórica): ${estimated.map((a) => nameOf(a.id)).join(', ')}. O retorno do período é exato pelo caixa; o caminho entre operações é estimado.`
      );
    }
    const amountOnly = data.assets.filter(
      (a) => a.amountOnly && (classFilter === 'all' || a.type === classFilter)
    );
    for (const asset of amountOnly) {
      excluded.push(`${nameOf(asset.id)} está só em R$ (sem cotas): entra pelo valor investido e não acompanha a cota.`);
    }
    const reliableFrom = summary.portfolio.reliableFrom;
    if (reliableFrom && summary.sliced.length > 0 && reliableFrom > summary.sliced[0].date) {
      list.push(
        `Antes de ${formatDayBR(reliableFrom)} o histórico é reconstruído a partir do cadastro e pode ser aproximado.`
      );
    }
    if (data.hasUnadjusted) {
      list.push('Algum ativo veio sem preço ajustado e sem provento registrado: a rentabilidade dele é só variação de preço.');
    } else {
      list.push('Proventos registrados entram explicitamente na curva; antes do primeiro registro de cada ativo, o preço ajustado aproxima o retorno total.');
    }
    return { warnings: list, excludedWarnings: excluded };
  }, [data, summary, assets, classFilter]);

  const hasSeries = Boolean(summary && summary.sliced.length > 1);
  const classesPresent = INVESTMENT_TYPE_ORDER.filter((type) =>
    assets.some((asset) => asset.type === type)
  );

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-bold text-slate-900 dark:text-slate-100">
          {viewMode === 'return' ? 'Rentabilidade' : 'Evolução do patrimônio'}
        </h3>
        <div
          className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700"
          role="group"
          aria-label="Visão do gráfico"
        >
          {(
            [
              { value: 'return', label: 'Rentabilidade' },
              { value: 'wealth', label: 'Patrimônio' },
            ] as Array<{ value: PerformanceViewMode; label: string }>
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => onViewModeChange(option.value)}
              aria-pressed={viewMode === option.value}
              className={cn(
                'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors',
                viewMode === option.value
                  ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex gap-1.5 mt-4 overflow-x-auto pb-1 -mx-1 px-1">
        {PERFORMANCE_PERIODS.map((option) => (
          <Chip
            key={option.value}
            active={period === option.value}
            onClick={() => onPeriodChange(option.value)}
          >
            {option.label}
          </Chip>
        ))}
      </div>

      {loading && !data ? (
        <div className="h-56 flex flex-col items-center justify-center gap-3 text-slate-500 dark:text-slate-400">
          <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
          <span className="text-sm">Buscando histórico de cotações...</span>
        </div>
      ) : error ? (
        <div className="mt-4 flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 text-amber-700 dark:text-amber-300 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error} O restante da tela segue normal.</span>
        </div>
      ) : !hasSeries ? (
        <div className="h-40 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400 text-center px-4">
          Ainda não há histórico suficiente para desenhar o gráfico neste filtro.
        </div>
      ) : (
        <>
          <div className="h-60 sm:h-72 mt-2">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartData} margin={{ left: 0, right: 8, top: 8, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" strokeOpacity={0.5} />
                <XAxis
                  dataKey="date"
                  tickFormatter={formatDayBR}
                  tick={{ fontSize: 11 }}
                  minTickGap={40}
                />
                <YAxis
                  tick={{ fontSize: 11 }}
                  width={viewMode === 'wealth' ? 64 : 44}
                  domain={['auto', 'auto']}
                  tickFormatter={(value: number) =>
                    viewMode === 'wealth'
                      ? value.toLocaleString('pt-BR', {
                          notation: 'compact',
                          maximumFractionDigits: 1,
                        })
                      : value.toLocaleString('pt-BR', { maximumFractionDigits: 0 })
                  }
                />
                <Tooltip
                  contentStyle={TOOLTIP_STYLE}
                  labelFormatter={(label) => formatDayBR(String(label))}
                  formatter={(rawValue, name) => {
                    const value = Number(rawValue) || 0;
                    if (viewMode === 'wealth') return [formatCurrency(value), String(name)];
                    return [
                      `${(value - 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`,
                      String(name),
                    ];
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {viewMode === 'return' ? (
                  <>
                    <Line type="monotone" dataKey="carteira" name="Carteira" stroke="#6366f1" strokeWidth={2.5} dot={false} />
                    <Line type="monotone" dataKey="cdi" name="CDI" stroke="#f59e0b" strokeWidth={2} dot={false} connectNulls />
                    <Line type="monotone" dataKey="ibov" name="Ibovespa" stroke="#94a3b8" strokeWidth={2} dot={false} connectNulls />
                  </>
                ) : (
                  <>
                    <Area type="monotone" dataKey="patrimonio" name="Patrimônio" stroke="#6366f1" fill="#6366f1" fillOpacity={0.15} strokeWidth={2.5} />
                    <Line type="monotone" dataKey="aportado" name="Aportado líquido" stroke="#f59e0b" strokeWidth={2} dot={false} />
                  </>
                )}
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          {summary && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mt-4">
              <SummaryItem
                label={`Rentabilidade (${periodLabel(period)})`}
                value={formatPercent(summary.returnPct)}
                tone={summary.returnPct}
              />
              <SummaryItem
                label="CDI"
                value={summary.cdiPct === null ? '—' : formatPercent(summary.cdiPct)}
              />
              <SummaryItem
                label="Ibovespa"
                value={summary.ibovPct === null ? '—' : formatPercent(summary.ibovPct)}
              />
              <SummaryItem
                label="Diferença p/ CDI"
                value={summary.diffVsCdiPp === null ? '—' : formatPp(summary.diffVsCdiPp)}
                tone={summary.diffVsCdiPp ?? undefined}
              />
              <SummaryItem
                label="Aportes líquidos"
                value={formatCurrency(summary.netFlows)}
              />
              <SummaryItem
                label="Ganho no período"
                value={formatCurrency(summary.gainInPeriod)}
                tone={summary.gainInPeriod}
              />
            </div>
          )}
        </>
      )}

      <div className="flex gap-1.5 mt-4 overflow-x-auto pb-1 -mx-1 px-1">
        <Chip active={classFilter === 'all'} onClick={() => onClassFilterChange('all')}>
          Todas
        </Chip>
        {classesPresent.map((type) => (
          <Chip
            key={type}
            active={classFilter === type}
            onClick={() => onClassFilterChange(type)}
          >
            {type === 'fii' ? 'FIIs' : INVESTMENT_TYPE_INFO[type].plural}
          </Chip>
        ))}
      </div>

      {hasSeries && (warnings.length > 0 || excludedWarnings.length > 0) && (
        <div className="mt-3 space-y-1">
          {excludedWarnings.length > 0 && (
            <details className="text-[11px] text-slate-400 dark:text-slate-500">
              <summary className="flex items-start gap-1.5 cursor-pointer list-none">
                <Info className="w-3.5 h-3.5 mt-px shrink-0" />
                <span>
                  {excludedWarnings.length}{' '}
                  {excludedWarnings.length === 1 ? 'ativo fora' : 'ativos fora'} do gráfico — ver
                  quais
                </span>
              </summary>
              <div className="mt-1 ml-5 space-y-1">
                {excludedWarnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </div>
            </details>
          )}
          {warnings.map((warning) => (
            <p
              key={warning}
              className="flex items-start gap-1.5 text-[11px] text-slate-400 dark:text-slate-500"
            >
              <Info className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>{warning}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function SummaryItem({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: number;
}) {
  return (
    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 min-w-0">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500 truncate">
        {label}
      </p>
      <p
        className={cn(
          'text-sm font-bold truncate mt-0.5',
          tone === undefined || Math.abs(tone) < 0.004
            ? 'text-slate-900 dark:text-slate-100'
            : tone > 0
              ? 'text-emerald-600 dark:text-emerald-400'
              : 'text-rose-600 dark:text-rose-400'
        )}
      >
        {value}
      </p>
    </div>
  );
}

/** Sparkline do card do ativo: índice TWR no período, SVG leve sem Recharts. */
export function AssetSparkline({
  points,
  returnPct,
}: {
  points: Array<{ date: string; index: number }>;
  returnPct: number;
}) {
  if (points.length < 2) return null;
  const values = points.map((p) => p.index);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const width = 80;
  const height = 28;
  const coords = points
    .map((point, i) => {
      const x = (i / (points.length - 1)) * width;
      const y = height - 2 - ((point.index - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const stroke = returnPct > 0.004 ? '#10b981' : returnPct < -0.004 ? '#f43f5e' : '#94a3b8';
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-20 h-7 shrink-0"
      aria-hidden="true"
      focusable="false"
    >
      <polyline points={coords} fill="none" stroke={stroke} strokeWidth="2" />
    </svg>
  );
}
