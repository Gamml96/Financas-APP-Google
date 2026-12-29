/**
 * Importação do extrato de movimentações da Área do Investidor B3.
 *
 * Fluxo: escolher o Excel -> fila de propostas (novo, duplicado provável,
 * revisão manual, ignorado) -> aprovar um a um ou em lote os novos.
 * Nada grava sem aprovação explícita.
 */

import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react';
import { cn } from '../utils/cn';
import { buildB3Proposals, type B3Proposal } from '../services/b3Import';
import { INCOME_KIND_LABEL, formatQuantity, type Investment, type InvestmentOperation } from '../services/investments';
import { parseSpreadsheet } from '../services/spreadsheet';

interface B3ImportModalProps {
  assets: Investment[];
  operations: InvestmentOperation[];
  formatCurrency: (value: number) => string;
  onClose: () => void;
  /** Grava as propostas aprovadas (cria ativo quando necessário). */
  onApprove: (
    proposals: B3Proposal[],
    onProgress?: (written: number, total: number) => void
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
  if (proposal.kind === 'transfer') return 'Transferência';
  return proposal.movement || 'Movimentação';
}

/** Revisão só aprova quando dá para gravar sem inventar dado (ex.: Tesouro sem vencimento, não). */
export function isApprovable(proposal: B3Proposal): boolean {
  if (proposal.status === 'new') return Boolean(proposal.assetId || proposal.newAsset);
  if (proposal.status !== 'review') return false;
  if (!proposal.assetId && !proposal.newAsset) return false;
  if (/tesouro/i.test(proposal.reason || '')) return false;
  return true;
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

  const counts = useMemo(() => {
    const result = { new: 0, duplicate: 0, review: 0, ignored: 0 };
    for (const proposal of proposals || []) result[proposal.status]++;
    return result;
  }, [proposals]);

  const handleFile = async (file: File) => {
    setError(null);
    setLoading(true);
    setDoneCount(0);
    try {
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
      setProposals(built);
      // Novos vêm pré-selecionados; revisão manual, não.
      setSelected(
        new Set(built.filter((p) => p.status === 'new').map((p) => p.rowIndex))
      );
    } catch (err) {
      console.error('[b3-import] erro ao ler arquivo:', err);
      setError('Não foi possível ler o arquivo. Confira se é o Excel (.xlsx) da B3.');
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
      await onApprove(items, (written, total) =>
        setSavingProgress(`Gravando ${written} de ${total}…`)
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
              <div className="flex flex-wrap gap-2 text-xs font-semibold">
                <span className={cn('px-2.5 py-1 rounded-full', STATUS_INFO.new.chip)}>
                  {counts.new} novos
                </span>
                <span className={cn('px-2.5 py-1 rounded-full', STATUS_INFO.duplicate.chip)}>
                  {counts.duplicate} duplicados
                </span>
                <span className={cn('px-2.5 py-1 rounded-full', STATUS_INFO.review.chip)}>
                  {counts.review} para revisão
                </span>
                <span className={cn('px-2.5 py-1 rounded-full', STATUS_INFO.ignored.chip)}>
                  {counts.ignored} ignorados
                </span>
              </div>

              <div className="space-y-2 max-h-[45vh] overflow-y-auto pr-1">
                {proposals.map((proposal) => {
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
                          {proposal.institution ? ` · ${proposal.institution}` : ''}
                        </p>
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
