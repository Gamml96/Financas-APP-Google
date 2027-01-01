/**
 * Importação do extrato de movimentações da Área do Investidor B3.
 *
 * Fluxo: escolher o Excel -> fila de propostas (novo, duplicado provável,
 * revisão manual, ignorado) -> aprovar um a um ou em lote os novos.
 * Nada grava sem aprovação explícita.
 */

import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, CheckCircle2, FileUp, Loader2, Search, X } from 'lucide-react';
import { cn } from '../utils/cn';
import {
  B3_ALL_FILTERS,
  buildB3Proposals,
  filterB3Proposals,
  isB3ProposalApprovable,
  setB3FilteredSelection,
  simulateB3Reconstruction,
  summarizeB3Proposals,
  type B3InitialPosition,
  type B3Proposal,
  type B3ProposalFilters,
  type B3ProposalStatusFilter,
  type B3ProposalTypeFilter,
} from '../services/b3Import';
import { CORPORATE_KIND_LABEL, INCOME_KIND_LABEL, formatQuantity, type Investment, type InvestmentOperation } from '../services/investments';
import { parseSpreadsheet } from '../services/spreadsheet';
import { assertImportFileSize } from '../services/importFile';
import type { BrokerFeeConfig } from '../services/brokerFees';

interface B3ImportModalProps {
  assets: Investment[];
  operations: InvestmentOperation[];
  formatCurrency: (value: number) => string;
  onClose: () => void;
  /** Corretoras configuradas em Ajustes (taxa estimada no DARF). */
  brokers?: BrokerFeeConfig[];
  /** Última corretora usada: fallback manual p/ linha sem instituição. */
  defaultBrokerId?: string | null;
  /** Falha ao carregar as corretoras (aviso próprio, ≠ nenhuma cadastrada) */
  brokersError?: string | null;
  /** Grava as propostas aprovadas (cria ativo quando necessário). */
  onApprove: (
    proposals: B3Proposal[],
    onProgress?: (written: number, total: number) => void,
    initialPositions?: Record<string, B3InitialPosition>,
    fallbackBrokerId?: string | null
  ) => Promise<void>;
}

const STATUS_INFO: Record<B3Proposal['status'], { label: string; chip: string }> = {
  new: {
    label: 'Novo',
    chip: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  },
  duplicate: {
    label: 'Duplicado provável',
    chip: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  },
  review: {
    label: 'Revisão manual',
    chip: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  },
  ignored: {
    label: 'Ignorado',
    chip: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
  },
};

function kindLabel(proposal: B3Proposal): string {
  if (proposal.kind === 'buy') return 'Compra/aporte';
  if (proposal.kind === 'sell') return 'Venda/resgate';
  if (proposal.kind === 'income') return INCOME_KIND_LABEL[proposal.incomeKind ?? 'other'];
  if (proposal.kind === 'corporate') return CORPORATE_KIND_LABEL[proposal.corporateKind ?? 'bonus'];
  if (proposal.kind === 'derivative') {
    return `Opção ${proposal.derivativeCode || ''} · ${
      proposal.derivativeSide === 'sell' ? 'lançamento' : 'compra'
    } (${proposal.optionType === 'put' ? 'put' : 'call'})`;
  }
  if (proposal.kind === 'transfer') return 'Transferência';
  return proposal.movement || 'Movimentação';
}

/** Revisão só aprova quando dá para gravar sem inventar dado (ex.: Tesouro sem vencimento, não). */
export const isApprovable = isB3ProposalApprovable;

const TYPE_FILTERS: Array<{ value: B3ProposalTypeFilter; label: string }> = [
  { value: 'all', label: 'Todos' },
  { value: 'income', label: 'Proventos' },
  { value: 'dividend', label: 'Dividendos' },
  { value: 'jcp', label: 'JCP' },
  { value: 'fund_income', label: 'Rendimentos' },
  { value: 'interest', label: 'Juros' },
  { value: 'lending', label: 'Empréstimo' },
  { value: 'reimbursement', label: 'Reembolso' },
  { value: 'buy', label: 'Compras' },
  { value: 'sell', label: 'Vendas' },
  { value: 'derivative', label: 'Opções' },
  { value: 'corporate', label: 'Eventos corporativos' },
  { value: 'transfer_ignored', label: 'Transferências/ignorados' },
];

const STATUS_FILTERS: Array<{ value: B3ProposalStatusFilter; label: string }> = [
  { value: 'all', label: 'Todos os status' },
  { value: 'new', label: 'Novos' },
  { value: 'duplicate', label: 'Duplicados' },
  { value: 'review', label: 'Revisão' },
  { value: 'ignored', label: 'Ignorados' },
];

function FilterChips<T extends string>({
  options,
  value,
  countFor,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  countFor: (value: T) => number;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            aria-pressed={active}
            className={cn(
              'shrink-0 px-2.5 py-1.5 rounded-full text-xs font-semibold border transition-colors',
              active
                ? 'bg-indigo-600 border-indigo-600 text-white'
                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-indigo-300'
            )}
          >
            {option.label}
            <span className={cn('ml-1.5', active ? 'text-indigo-200' : 'text-slate-400')}>
              {countFor(option.value)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function formatDateBR(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

export function B3ImportModal({
  assets,
  operations,
  formatCurrency,
  onClose,
  brokers = [],
  defaultBrokerId = null,
  brokersError = null,
  onApprove,
}: B3ImportModalProps) {
  const [proposals, setProposals] = useState<B3Proposal[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [doneCount, setDoneCount] = useState(0);
  const [savingProgress, setSavingProgress] = useState<string | null>(null);
  const [filters, setFilters] = useState<B3ProposalFilters>(B3_ALL_FILTERS);
  const [reconstruction, setReconstruction] = useState(false);
  // Fallback manual: só vale para linha sem instituição no extrato.
  // A corretora de cada linha vem automática da instituição dela.
  const [brokerId, setBrokerId] = useState(defaultBrokerId ?? '');
  const [initialPositions, setInitialPositions] = useState<Record<string, B3InitialPosition>>({});

  const filtered = useMemo(
    () => filterB3Proposals(proposals || [], filters),
    [proposals, filters]
  );
  const summary = useMemo(
    () => summarizeB3Proposals(filtered, selected),
    [filtered, selected]
  );
  // Contador de cada chip respeita os outros filtros ativos.
  const typeCount = (type: B3ProposalTypeFilter) =>
    filterB3Proposals(proposals || [], { ...filters, type }).length;
  const statusCount = (status: B3ProposalStatusFilter) =>
    filterB3Proposals(proposals || [], { ...filters, status }).length;

  const handleFile = async (file: File) => {
    setError(null);
    setLoading(true);
    setDoneCount(0);
    try {
      assertImportFileSize(file);
      const data = await file.arrayBuffer();
      const rows = await parseSpreadsheet(data);
      const built = buildB3Proposals(rows, assets, operations);
      if (built.length === 0) {
        setError(
          'Nenhuma movimentação reconhecida. Confira se é o extrato de movimentações da Área do Investidor B3 (Excel).'
        );
        setProposals(null);
        return;
      }
      setFileName(file.name);
      // Novo arquivo: fallback volta à sugestão (última usada).
      setBrokerId(defaultBrokerId ?? '');
      setFilters(B3_ALL_FILTERS);
      setProposals(built);
      // Novos vêm pré-selecionados; revisão manual, não. Linha com
      // Valor da Operação divergente também não: conferir o aviso e
      // selecionar conscientemente antes de aprovar em lote.
      setSelected(
        new Set(
          built
            .filter((p) => p.status === 'new' && !p.amountWarning)
            .map((p) => p.rowIndex)
        )
      );
    } catch (err) {
      console.error('[b3-import] erro ao ler arquivo:', err);
      setProposals(null);
      setFileName('');
      setError(err instanceof Error && err.message.includes('grande demais') ? err.message : 'Não foi possível ler o arquivo. Confira se é o Excel (.xlsx) da B3.');
    } finally {
      setLoading(false);
    }
  };

  const toggle = (proposal: B3Proposal) => {
    if (!isApprovable(proposal)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(proposal.rowIndex)) next.delete(proposal.rowIndex);
      else next.add(proposal.rowIndex);
      return next;
    });
  };

  const approve = async (items: B3Proposal[]) => {
    if (items.length === 0 || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onApprove(
        items,
        (written, total) => setSavingProgress(`Gravando ${written} de ${total}…`),
        reconstruction ? initialPositions : undefined,
        brokerId || null
      );
      setDoneCount((count) => count + items.length);
      const approvedRows = new Set(items.map((p) => p.rowIndex));
      setProposals((prev) =>
        (prev || []).map((p) =>
          approvedRows.has(p.rowIndex)
            ? { ...p, status: 'duplicate' as const, reason: 'aprovado e gravado nesta importação' }
            : p
        )
      );
      setSelected((prev) => {
        const next = new Set(prev);
        for (const row of approvedRows) next.delete(row);
        return next;
      });
    } catch (err) {
      setError(
        (err instanceof Error ? err.message : undefined) ||
          'Não foi possível gravar as propostas aprovadas.'
      );
    } finally {
      setSaving(false);
      setSavingProgress(null);
    }
  };

  const selectedProposals = (proposals || []).filter(
    (p) => selected.has(p.rowIndex) && isApprovable(p)
  );
  const reconstructionSim = reconstruction
    ? simulateB3Reconstruction(selectedProposals, initialPositions)
    : null;
  const institutions = [
    ...new Set((proposals || []).map((proposal) => proposal.institution).filter(Boolean)),
  ] as string[];

  return (
    <div className="modal-root fixed inset-0 z-50 flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
        className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
      />
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 40, opacity: 0 }}
        className="modal-panel bg-white dark:bg-slate-900 w-full max-w-2xl rounded-2xl shadow-2xl relative z-10 overflow-y-auto max-h-[90vh]"
      >
        <div className="p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100">
                Importar da B3
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                Extrato de movimentações da Área do Investidor. Nada grava sem você aprovar.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
              aria-label="Fechar"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <label className="flex flex-col items-center justify-center gap-2 p-6 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 cursor-pointer hover:border-indigo-400 transition-colors text-center">
            {loading ? (
              <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
            ) : (
              <FileUp className="w-6 h-6 text-indigo-500" />
            )}
            <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              {fileName || 'Escolher o Excel de movimentações da B3'}
            </span>
            <span className="text-xs text-slate-400 dark:text-slate-500">
              Área do Investidor → Extrato → Movimentações → baixar Excel
            </span>
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFile(file);
                e.target.value = '';
              }}
            />
          </label>

          {error && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50 text-rose-700 dark:text-rose-300 text-xs">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {savingProgress && (
            <div className="text-xs text-slate-500 dark:text-slate-400">{savingProgress}</div>
          )}
          {doneCount > 0 && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/50 text-emerald-700 dark:text-emerald-300 text-xs">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              <span>
                {doneCount} {doneCount === 1 ? 'item gravado' : 'itens gravados'} nesta
                importação.
              </span>
            </div>
          )}

          {proposals && (
            <>
              <div className="rounded-xl border border-indigo-100 dark:border-indigo-900/50 bg-indigo-50/50 dark:bg-indigo-900/10 p-3 space-y-1.5">
                <label
                  htmlFor="b3-broker"
                  className="block text-xs font-bold text-slate-800 dark:text-slate-100"
                >
                  Corretora automática por linha do extrato
                </label>
                <select
                  id="b3-broker"
                  value={brokerId}
                  onChange={(e) => setBrokerId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-100 focus:outline-none focus:border-indigo-400"
                >
                  <option value="">Sem corretora (taxa estimada zero no DARF)</option>
                  {brokers.map((broker) => (
                    <option key={broker.id} value={broker.id}>
                      {broker.name}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Cada compra/venda/opção aprovada recebe a corretora da instituição da
                  própria linha{institutions.length > 0 ? ` (${institutions.join(', ')})` : ''},
                  cadastrando a base em Ajustes se ela ainda não existir (BTG R$ 1,50;
                  demais zeradas com exercício pela tabela clássica — ajuste as taxas em
                  Ajustes → Corretoras e taxas). O seletor acima é só fallback manual para
                  linha sem instituição.
                  {brokersError ? ` ${brokersError}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <button type="button" aria-pressed={!reconstruction} onClick={() => setReconstruction(false)}
                  className={cn('px-2.5 py-1.5 rounded-full font-semibold border', !reconstruction ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300')}>
                  Importação normal
                </button>
                <button type="button" aria-pressed={reconstruction} onClick={() => {
                    setReconstruction(true);
                    setSelected(new Set((proposals || []).filter((p) => isApprovable(p)).map((p) => p.rowIndex)));
                  }}
                  className={cn('px-2.5 py-1.5 rounded-full font-semibold border', reconstruction ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300')}>
                  Reconstrução completa
                </button>
                <span className="text-slate-400 dark:text-slate-500">
                  {reconstruction
                    ? 'Simulação cronológica antes de gravar; fundos/CDB ficam manuais e futuros fora; opções entram ligadas ao ativo-base, sem mexer na posição.'
                    : 'Evento corporativo fica em revisão: aplicar sobre snapshot pode duplicar.'}
                </span>
              </div>
              {reconstructionSim && (
                <div className="rounded-xl border border-indigo-100 dark:border-indigo-900/50 bg-indigo-50/50 dark:bg-indigo-900/10 p-3 space-y-2">
                  <p className="text-xs font-bold text-slate-800 dark:text-slate-100">Posição final simulada ({reconstructionSim.assets.length} ativos)</p>
                  {reconstructionSim.assets.map((asset) => (
                    <div key={asset.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
                      <strong className="text-slate-800 dark:text-slate-100">{asset.label}</strong>
                      <span>{formatQuantity(asset.finalQuantity)} un.</span>
                      <span>custo {formatCurrency(asset.finalCost)}</span>
                      <span>preço médio {formatCurrency(asset.averagePrice)}</span>
                      <span>proventos {formatCurrency(asset.incomeTotal)}</span>
                      {asset.neededInitialQuantity > 0 && (
                        <label className="flex items-center gap-1 text-amber-700 dark:text-amber-300">
                          saldo negativo: posição inicial pré-extrato (mín. {formatQuantity(asset.neededInitialQuantity)})
                          <input type="number" min="0" step="any" className="w-24 px-2 py-1 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900"
                            value={initialPositions[asset.key]?.quantity ?? ''}
                            onChange={(e) => setInitialPositions((prev) => ({ ...prev, [asset.key]: { quantity: Number(e.target.value) || 0, cost: prev[asset.key]?.cost } }))} />
                        </label>
                      )}
                    </div>
                  ))}
                  {reconstructionSim.excluded.length > 0 && (
                    <p className="text-[11px] text-slate-400">{reconstructionSim.excluded.length} itens fora da reconstrução (fundos/CDB/Tesouro manual, futuros, duplicados/ignorados).</p>
                  )}
                </div>
              )}
              <div className="space-y-2">
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="search"
                    value={filters.search}
                    onChange={(e) =>
                      setFilters((prev) => ({ ...prev, search: e.target.value }))
                    }
                    placeholder="Buscar por ticker ou produto (ex.: PETR4)"
                    className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-indigo-400"
                    aria-label="Buscar na fila de propostas"
                  />
                </div>
                <FilterChips
                  options={TYPE_FILTERS}
                  value={filters.type}
                  countFor={typeCount}
                  onChange={(type) => setFilters((prev) => ({ ...prev, type }))}
                />
                <FilterChips
                  options={STATUS_FILTERS}
                  value={filters.status}
                  countFor={statusCount}
                  onChange={(status) => setFilters((prev) => ({ ...prev, status }))}
                />
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    <strong className="text-slate-800 dark:text-slate-100">
                      {summary.count}
                    </strong>{' '}
                    {summary.count === 1 ? 'item' : 'itens'} · soma{' '}
                    <strong className="text-slate-800 dark:text-slate-100">
                      {formatCurrency(summary.totalAmount)}
                    </strong>{' '}
                    · {summary.selectedCount} selecionados neste filtro (
                    {formatCurrency(summary.selectedAmount)})
                    {summary.amountWarningCount > 0 && (
                      <span className="font-semibold text-amber-700 dark:text-amber-300">
                        {' '}· {summary.amountWarningCount}{' '}
                        {summary.amountWarningCount === 1
                          ? 'divergência de Valor da Operação'
                          : 'divergências de Valor da Operação'}{' '}
                        (não pré-selecionadas)
                      </span>
                    )}
                  </span>
                  <span className="flex gap-2 ml-auto">
                    <button
                      type="button"
                      disabled={saving || summary.approvableCount === 0}
                      onClick={() =>
                        setSelected((prev) => setB3FilteredSelection(prev, filtered, true))
                      }
                      className="font-bold text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-40"
                    >
                      Selecionar filtro
                    </button>
                    <button
                      type="button"
                      disabled={saving || summary.selectedCount === 0}
                      onClick={() =>
                        setSelected((prev) => setB3FilteredSelection(prev, filtered, false))
                      }
                      className="font-bold text-slate-500 dark:text-slate-400 hover:underline disabled:opacity-40"
                    >
                      Desmarcar filtro
                    </button>
                  </span>
                </div>
              </div>

              <div className="space-y-2 max-h-[45vh] overflow-y-auto pr-1">
                {filtered.length === 0 && (
                  <p className="text-sm text-slate-400 dark:text-slate-500 text-center py-6">
                    Nenhum item neste filtro.
                  </p>
                )}
                {filtered.map((proposal) => {
                  const approvable = isApprovable(proposal);
                  const checked = selected.has(proposal.rowIndex);
                  return (
                    <div
                      key={proposal.rowIndex}
                      className="flex items-start gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!approvable || saving}
                        onChange={() => toggle(proposal)}
                        className="mt-1 w-4 h-4 accent-indigo-600 disabled:opacity-30"
                        aria-label={`Selecionar ${proposal.product}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={cn(
                              'text-[10px] font-bold px-2 py-0.5 rounded-full',
                              STATUS_INFO[proposal.status].chip
                            )}
                          >
                            {STATUS_INFO[proposal.status].label}
                          </span>
                          <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                            {kindLabel(proposal)}
                          </span>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            {formatDateBR(proposal.date)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 break-words">
                          {proposal.assetLabel || proposal.product}
                          {proposal.newAsset && !proposal.assetId
                            ? ' · ativo novo será criado'
                            : ''}
                          {proposal.quantity > 0
                            ? ` · ${formatQuantity(proposal.quantity)} un.`
                            : ''}
                          {proposal.unitPrice > 0
                            ? ` × ${formatCurrency(proposal.unitPrice)}`
                            : ''}
                          {proposal.kind === 'derivative' && proposal.derivativeExpiry
                            ? ` · vence ${formatDateBR(proposal.derivativeExpiry)}`
                            : ''}
                          {proposal.kind === 'derivative' ? ' · prêmio' : ''}
                          {proposal.institution ? ` · ${proposal.institution}` : ''}
                        </p>
                        <span className="inline-block mt-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300">
                          B3
                        </span>
                        {proposal.amountWarning && (
                          <p className="flex items-start gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300 mt-1">
                            <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
                            <span>{proposal.amountWarning}</span>
                          </p>
                        )}
                        {proposal.reason && (
                          <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">
                            {proposal.reason}
                          </p>
                        )}
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          {formatCurrency(proposal.amount)}
                        </p>
                        {approvable && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void approve([proposal])}
                            className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50"
                          >
                            Aprovar este
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                >
                  Fechar
                </button>
                <button
                  type="button"
                  disabled={saving || selectedProposals.length === 0}
                  onClick={() => void approve(selectedProposals)}
                  className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2"
                >
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  Aprovar selecionados ({selectedProposals.length})
                </button>
              </div>
            </>
          )}
        </div>
      </motion.div>
    </div>
  );
}
