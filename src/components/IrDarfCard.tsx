import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Receipt } from 'lucide-react';
import {
  selectTaxDarfPaid,
  subscribeUserSettings,
  updateUserSettings,
} from '../services/userSettings';
import { cn } from '../utils/cn';
import type { Investment, InvestmentOperation } from '../services/investments';
import {
  DARF_CODE,
  TAX_CATEGORY_LABEL,
  computeTaxMonths,
  type BrokerFeeConfig,
  type TaxMonth,
  type TaxOpeningLoss,
} from '../services/taxDarf';
import { normalizeTaxOpeningLoss } from '../services/brokerFees';

interface Props {
  userId: string;
  assets: Investment[];
  operations: InvestmentOperation[];
  /** Corretoras/taxas de Ajustes (estimativa; sem vigência). */
  brokers?: BrokerFeeConfig[];
  /** Falha ao carregar as corretoras: taxas podem estar zeradas/desatualizadas. */
  brokersError?: string | null;
  /** Corretoras só do cache local: taxas podem estar zeradas/velhas. */
  brokersStale?: boolean;
  formatCurrency: (v: number) => string;
  /**
   * Ativos/operações confirmados pelo servidor (e online). Sem isso a
   * apuração pode estar sobre o cache local velho e marcar DARF pago
   * exige confirmação explícita do usuário.
   */
  isDataSynced: boolean;
}

const MONTH_LABEL = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const monthLabel = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${MONTH_LABEL[m - 1]}/${y}`;
};
const dateLabel = (iso: string) => iso.split('-').reverse().join('/');

const parseLossInput = (raw: string): number | null => {
  const text = raw.trim().replace(/\s/g, '');
  if (!text) return 0;
  const value = Number(text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text);
  return Number.isFinite(value) && value >= 0 && value <= 100000000
    ? Math.round(value * 100) / 100
    : null;
};
const lossInput = (value: number) => value.toFixed(2).replace('.', ',');

export default function IrDarfCard({ userId, assets, operations, brokers = [], brokersError = null, brokersStale = false, formatCurrency, isDataSynced }: Props) {
  const [openingLoss, setOpeningLoss] = useState<TaxOpeningLoss | null>(null);
  const months = useMemo(
    () => computeTaxMonths(assets, operations, undefined, brokers, openingLoss),
    [assets, operations, brokers, openingLoss]
  );
  const years = useMemo(
    () => [...new Set(months.map((m) => m.month.slice(0, 4)))].sort().reverse(),
    [months]
  );
  const [year, setYear] = useState<string>('');
  const [openMonth, setOpenMonth] = useState<string | null>(null);
  const [paid, setPaid] = useState<Record<string, boolean>>({});
  const [paidError, setPaidError] = useState<string | null>(null);
  // Marcações de pago confirmadas pelo servidor? Snapshot só do cache
  // local (fromCache) pode esconder marcação feita em outro aparelho.
  const [paidFromServer, setPaidFromServer] = useState(false);
  const [lossDraft, setLossDraft] = useState({ referenceMonth: '', common: '0,00', day: '0,00', fii: '0,00' });
  const [lossError, setLossError] = useState<string | null>(null);
  const [lossSaved, setLossSaved] = useState(false);
  const openingKeyRef = useRef<string | null>(null);
  const activeYear = year || years[0] || '';

  useEffect(() => {
    // Store singleton de userSettings (um listener para o app
    // inteiro); o seletor inclui fromCache para saber se as
    // marcações já foram confirmadas pelo servidor.
    return subscribeUserSettings(userId, selectTaxDarfPaid, (selected) => {
      if (selected.error) {
        // Listener morreu: marcações na tela voltam a ser "cache velho".
        setPaidFromServer(false);
        setPaidError('Não consegui carregar os DARFs pagos — confira antes de pagar.');
        return;
      }
      if (!selected.loaded) return;
      setPaid(selected.taxDarfPaid);
      const opening = normalizeTaxOpeningLoss(selected.taxOpeningLoss);
      setOpeningLoss(opening);
      // Só ressincroniza o rascunho quando o saldo gravado muda de
      // fato — marcar DARF pago no mesmo card não apaga edição aberta.
      const openingKey = JSON.stringify(opening);
      if (openingKey === openingKeyRef.current) {
        if (!selected.fromCache) setPaidFromServer(true);
        return;
      }
      openingKeyRef.current = openingKey;
      setLossDraft(opening
        ? {
            referenceMonth: opening.referenceMonth,
            common: lossInput(opening.common),
            day: lossInput(opening.day),
            fii: lossInput(opening.fii),
          }
        : { referenceMonth: '', common: '0,00', day: '0,00', fii: '0,00' });
      if (!selected.fromCache) setPaidFromServer(true);
    });
  }, [userId]);

  const togglePaid = async (month: string) => {
    // Apuração ou marcações sobre cache velho: o valor/mês pode não
    // ser o atual. Avisa antes de gravar; cancelar não muda nada.
    if (!isDataSynced || !paidFromServer || brokersStale) {
      const confirmed = window.confirm(
        'Seus investimentos ainda não sincronizaram com o servidor — esta apuração de IR/DARF pode estar sobre a cópia salva neste aparelho, possivelmente desatualizada. Marcar/desmarcar o DARF como pago mesmo assim?'
      );
      if (!confirmed) return;
    }
    const next = { ...paid, [month]: !paid[month] };
    setPaid(next);
    try {
      await updateUserSettings(userId, { taxDarfPaid: next });
    } catch {
      setPaid(paid);
      setPaidError('Não consegui salvar a marcação de pago.');
    }
  };

  const saveOpeningLoss = async (clear = false) => {
    if (!paidFromServer) {
      setLossError('Aguardando sincronização com o servidor para salvar o saldo inicial.');
      return;
    }
    const common = parseLossInput(lossDraft.common);
    const day = parseLossInput(lossDraft.day);
    const fii = parseLossInput(lossDraft.fii);
    if (!clear && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(lossDraft.referenceMonth) || common === null || day === null || fii === null)) {
      setLossError('Confira o mês de referência e os saldos (valores maiores ou iguais a zero).');
      return;
    }
    const next: TaxOpeningLoss | null = clear
      ? null
      : { referenceMonth: lossDraft.referenceMonth, common: common!, day: day!, fii: fii! };
    try {
      await updateUserSettings(userId, { taxOpeningLoss: next });
      openingKeyRef.current = JSON.stringify(next);
      setOpeningLoss(next);
      setLossError(null);
      setLossSaved(true);
    } catch {
      setLossError('Não consegui salvar o saldo inicial de prejuízo.');
    }
  };

  if (months.length === 0 && !openingLoss) return null;
  const yearMonths = months.filter((m) => m.month.startsWith(activeYear)).reverse();
  const statusLabel = (m: TaxMonth) =>
    paid[m.month] && m.status === 'due'
      ? 'Pago'
      : m.status === 'due'
        ? 'A pagar'
        : m.status === 'below_minimum'
          ? 'Abaixo de R$ 10'
          : 'Isento';

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-sm">
      <div className="flex items-center justify-between gap-3 mb-1">
        <h3 className="font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <Receipt className="w-4 h-4 text-indigo-500" />
          IR / DARF mensal
        </h3>
        <select
          value={activeYear}
          onChange={(e) => setYear(e.target.value)}
          className="text-sm bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1 text-slate-700 dark:text-slate-200"
          aria-label="Ano da apuração"
        >
          {years.map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
      </div>
      <p className="text-xs text-slate-400 dark:text-slate-500 mb-4">
        Código {DARF_CODE} · ações swing 15% (isenção até R$ 20 mil de vendas comuns/mês; venda
        por exercício de opção não conta na isenção e tributa 15%), day trade e
        FII 20%, ETF/BDR e opções 15%. Corretagem estimada pelas taxas de Ajustes →
        Corretoras e taxas (sem vigência: vale para todo o histórico; compra entra no custo,
        venda/opção/exercício/day trade deduzem no mês certo, opção nas duas pernas e exercício pela corretora da opção, sem capitalizar no custo médio; operação sem corretora = taxa
        zero com aviso). Emolumentos/outras taxas da nota fora. IRRF dedo-duro estimado
        (0,005% venda comum e prêmios de opções do dia, 1% day trade inclusive de opções) —
        confira com a nota. Cripto, exterior, renda fixa, ETF de renda fixa e fundos fora.
        Empréstimo BTC e reembolso fora da base. Bonificação sem valor de ata informado entra
        com custo zero. Compra/venda no mesmo dia em corretoras diferentes ainda são tratadas
        como day trade, com aviso no mês. Atraso: multa/Selic pelo Sicalc da Receita.
      </p>
      <div className="divide-y divide-slate-100 dark:divide-slate-800">
        {paidError && <p className="text-xs text-rose-600 dark:text-rose-400 mb-2">{paidError}</p>}
        <details className="mb-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <summary className="cursor-pointer text-sm font-medium text-slate-700 dark:text-slate-200">
            Saldo inicial de prejuízo{openingLoss ? ` (${monthLabel(openingLoss.referenceMonth)}: comum ${formatCurrency(openingLoss.common)}, day ${formatCurrency(openingLoss.day)}, FII ${formatCurrency(openingLoss.fii)})` : ''}
          </summary>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">
            Prejuízo a compensar da declaração/myProfit na virada do mês de referência.
            A partir do mês seguinte ele substitui o saldo reconstruído pelo extrato,
            por caixa (comum, day trade e FII separadas).
          </p>
          <div className="grid grid-cols-2 gap-2 mt-3">
            <label className="text-xs text-slate-600 dark:text-slate-300">
              Mês de referência
              <input type="month" value={lossDraft.referenceMonth} disabled={!paidFromServer}
                onChange={(e) => { setLossDraft({ ...lossDraft, referenceMonth: e.target.value }); setLossSaved(false); }}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1.5 text-sm" />
            </label>
            {([['common', 'Comum (R$)'], ['day', 'Day trade (R$)'], ['fii', 'FII (R$)']] as const).map(([field, label]) => (
              <label key={field} className="text-xs text-slate-600 dark:text-slate-300">
                {label}
                <input inputMode="decimal" value={lossDraft[field]} disabled={!paidFromServer}
                  onChange={(e) => { setLossDraft({ ...lossDraft, [field]: e.target.value }); setLossSaved(false); }}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1.5 text-sm" />
              </label>
            ))}
          </div>
          {lossError && <p className="text-xs text-rose-600 dark:text-rose-400 mt-2">{lossError}</p>}
          {lossSaved && <p className="text-xs text-emerald-600 dark:text-emerald-400 mt-2">Saldo inicial salvo.</p>}
          <div className="flex gap-2 mt-3">
            <button type="button" disabled={!paidFromServer} onClick={() => saveOpeningLoss(false)}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
              Salvar saldo inicial
            </button>
            {openingLoss && (
              <button type="button" disabled={!paidFromServer} onClick={() => saveOpeningLoss(true)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-sm text-slate-700 dark:text-slate-200 disabled:opacity-50">
                Remover
              </button>
            )}
          </div>
        </details>
        {brokersError && (
          <p className="text-xs text-amber-700 dark:text-amber-300 mb-2">{brokersError}</p>
        )}
        {brokersStale && (
          <p className="text-xs text-amber-700 dark:text-amber-300 mb-2">
            Corretoras ainda sincronizando com o servidor — a lista de taxas pode estar vazia
            ou desatualizada neste aparelho e o DARF pode estar calculado com taxa zero.
            Confira os valores antes de pagar/marcar como pago.
          </p>
        )}
        {(!isDataSynced || !paidFromServer) && (
          <p className="text-xs text-amber-700 dark:text-amber-300 mb-2">
            Aguardando sincronização com o servidor — esta apuração pode estar sobre a cópia
            salva neste aparelho. Confira os valores antes de pagar/marcar como pago.
          </p>
        )}
        {yearMonths.map((m) => {
          const open = openMonth === m.month;
          const lossTotal = m.categories.reduce((s, c) => s + c.lossCarryOut, 0);
          return (
            <div key={m.month} className="py-2">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenMonth(open ? null : m.month)}
                className="w-full flex items-center justify-between gap-3 text-left"
              >
                <span className="font-medium text-slate-800 dark:text-slate-100 w-20">
                  {monthLabel(m.month)}
                </span>
                <span className={cn(
                  'text-xs font-semibold px-2 py-0.5 rounded-full',
                  paid[m.month] && m.status === 'due'
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                    : m.status === 'due'
                      ? 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
                      : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                )}>
                  {statusLabel(m)}
                </span>
                {m.warnings.length > 0 && (
                  <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                    {m.warnings.length} aviso{m.warnings.length > 1 ? 's' : ''}
                  </span>
                )}
                <span className="flex-1 text-right text-sm text-slate-600 dark:text-slate-300">
                  {m.status === 'due'
                    ? `${formatCurrency(m.darfAmount)} · vence ${dateLabel(m.dueDate)}`
                    : m.status === 'below_minimum'
                      ? `${formatCurrency(m.darfCarryOut)} acumulando`
                      : '—'}
                </span>
                <ChevronDown className={cn('w-4 h-4 text-slate-400 transition-transform', open && 'rotate-180')} />
              </button>
              {open && (
                <div className="mt-2 ml-1 space-y-2 text-sm">
                  {m.categories
                    .filter((c) => c.salesTotal > 0 || c.lossCarryOut > 0)
                    .map((c) => (
                      <div key={c.category} className="flex flex-wrap gap-x-4 gap-y-0.5 text-slate-600 dark:text-slate-300">
                        <span className="font-medium text-slate-800 dark:text-slate-100">
                          {TAX_CATEGORY_LABEL[c.category]}
                        </span>
                        <span>Vendas {formatCurrency(c.salesTotal)}</span>
                        <span>Resultado {formatCurrency(c.result)}</span>
                        {c.exempt && <span className="text-emerald-600 dark:text-emerald-400">isento (≤ R$ 20 mil)</span>}
                        {c.taxableBase > 0 && <span>Base {formatCurrency(c.taxableBase)}</span>}
                        {c.tax > 0 && <span>IR {formatCurrency(c.tax)}</span>}
                        {c.lossCarryOut > 0 && <span>Prejuízo acumulado {formatCurrency(c.lossCarryOut)}</span>}
                      </div>
                    ))}
                  {lossTotal === 0 && m.sales.length === 0 && (
                    <p className="text-slate-400">Sem vendas tributáveis no mês.</p>
                  )}
                  {m.brokerFees.length > 0 && (
                    <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-slate-600 dark:text-slate-300">
                      <span className="font-medium text-slate-800 dark:text-slate-100">
                        Taxas estimadas do mês
                      </span>
                      {m.brokerFees.map((entry) => (
                        <span key={entry.brokerId ?? 'sem-corretora'}>
                          {entry.brokerName}: {formatCurrency(entry.amount)}
                        </span>
                      ))}
                      {m.brokerFees.length > 1 && (
                        <span>Total: {formatCurrency(m.totalFees)}</span>
                      )}
                    </div>
                  )}
                  {m.warnings.map((warning) => (
                    <p key={warning} className="text-xs text-amber-700 dark:text-amber-300">
                      {warning}
                    </p>
                  ))}
                  {m.sales.length > 0 && (
                    <div className="space-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                      {m.sales.map((s, idx) => (
                        <div key={idx} className="flex flex-wrap gap-x-3">
                          <span>{dateLabel(s.date)}</span>
                          <span className="font-medium">{s.ticker}</span>
                          <span>{TAX_CATEGORY_LABEL[s.category]}</span>
                          <span>{s.quantity} × venda {formatCurrency(s.proceeds)}</span>
                          <span>custo {formatCurrency(s.cost)}</span>
                          {s.fees > 0 && <span>taxas {formatCurrency(s.fees)}</span>}
                          <span className={s.result >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                            {formatCurrency(s.result)}
                          </span>
                          {s.warning && (
                            <span className="w-full text-amber-700 dark:text-amber-300">{s.warning}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {m.darfAccumulatedIn > 0 && (
                    <p className="text-xs text-slate-500">
                      Inclui {formatCurrency(m.darfAccumulatedIn)} acumulados de meses anteriores (abaixo de R$ 10).
                    </p>
                  )}
                  {m.status === 'due' && (
                    <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
                      <input
                        type="checkbox"
                        checked={Boolean(paid[m.month])}
                        onChange={() => togglePaid(m.month)}
                        className="w-4 h-4 accent-indigo-600"
                      />
                      DARF pago
                    </label>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
