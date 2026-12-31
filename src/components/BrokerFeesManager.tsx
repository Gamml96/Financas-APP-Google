/**
 * Ajustes → Corretoras e taxas: lista de corretoras com taxa fixa de
 * ação/ETF/FII, opção, exercício (fixo ou tabela clássica da Bovespa) e
 * day trade. Sem período/vigência: a configuração salva vale para todo
 * o histórico na estimativa do IR/DARF. Nada grava sem o botão Salvar —
 * inclusive a sugestão BTG/Necton, que só pré-preenche o rascunho.
 */
import { useEffect, useRef, useState } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { auth } from '../firebase';
import {
  selectBrokerSettings,
  subscribeUserSettings,
  updateUserSettings,
} from '../services/userSettings';
import {
  MAX_BROKERS,
  brokerIdFromName,
  formatBrokerFeeInput,
  normalizeBrokerFees,
  parseBrokerFeeInput,
  suggestedBtgNectonBroker,
  validateBrokerFees,
  type BrokerFeeConfig,
  type ExerciseFeeMode,
} from '../services/brokerFees';

interface BrokerDraft {
  key: string;
  /** Id gravado (vazio = corretora nova, id gerado ao salvar). */
  id: string;
  name: string;
  equityFee: string;
  optionFee: string;
  exerciseFee: string;
  exerciseFeeMode: ExerciseFeeMode;
  dayTradeFee: string;
}

let draftSeq = 0;
const draftFromConfig = (broker: BrokerFeeConfig): BrokerDraft => ({
  key: `draft-${draftSeq++}`,
  id: broker.id,
  name: broker.name,
  equityFee: formatBrokerFeeInput(broker.equityFee),
  optionFee: formatBrokerFeeInput(broker.optionFee),
  exerciseFee: formatBrokerFeeInput(broker.exerciseFee),
  exerciseFeeMode: broker.exerciseFeeMode,
  dayTradeFee: formatBrokerFeeInput(broker.dayTradeFee),
});

const blankDraft = (): BrokerDraft => ({
  key: `draft-${draftSeq++}`,
  id: '',
  name: '',
  equityFee: '0,00',
  optionFee: '0,00',
  exerciseFee: '0,00',
  exerciseFeeMode: 'fixed',
  dayTradeFee: '0,00',
});

const inputClass =
  'w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100';
const labelClass = 'block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1';

export function BrokerFeesManager() {
  const [drafts, setDrafts] = useState<BrokerDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Falha de CARREGAMENTO é aviso próprio (≠ nenhuma cadastrada) e
  // trava o salvar: gravar por cima apagaria as corretoras salvas.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Snapshot só de cache: pode ser cópia velha (vazia ou parcial —
  // corretoras criadas via API/outro aparelho não estão nela). Lista
  // vazia mostra "sincronizando" em vez de "nenhuma cadastrada"; em
  // qualquer cache o salvar trava, porque gravar o array inteiro por
  // cima apagaria corretoras que só existem no servidor.
  const [brokersFromCache, setBrokersFromCache] = useState(false);
  const [cacheListEmpty, setCacheListEmpty] = useState(false);
  const dirtyRef = useRef(false);
  const lastBrokerIdRef = useRef<string | null>(null);

  useEffect(() => {
    const uid = auth.currentUser?.uid;
    if (!uid) {
      setLoading(false);
      setError('Entre na conta para configurar as corretoras.');
      return;
    }
    // Store singleton de userSettings: um listener só para o app
    // inteiro, e este seletor só acorda quando corretoras/última
    // usada mudam (escrita em outro campo não mexe no rascunho).
    return subscribeUserSettings(uid, selectBrokerSettings, (selected) => {
      if (selected.error) {
        setLoading(false);
        setLoadError(
          'Não consegui carregar as corretoras salvas — isto não quer dizer que não há nenhuma cadastrada. Confira a conexão e recarregue a tela; salvar está travado para não apagar a configuração existente.'
        );
        return;
      }
      if (!selected.loaded) return;
      lastBrokerIdRef.current = selected.lastBrokerId;
      const brokers = normalizeBrokerFees(selected.brokerFees);
      setBrokersFromCache(selected.fromCache);
      setCacheListEmpty(brokers.length === 0);
      // Rascunho em edição não é sobrescrito por snapshot de outro aparelho.
      if (!dirtyRef.current) {
        setDrafts(brokers.map(draftFromConfig));
      }
      setLoadError(null);
      setLoading(false);
    });
  }, []);

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
    setNotice(null);
  };

  const updateDraft = (key: string, patch: Partial<BrokerDraft>) => {
    markDirty();
    setDrafts((prev) => prev.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)));
  };

  const addBlank = () => {
    if (drafts.length >= MAX_BROKERS) {
      setError(`No máximo ${MAX_BROKERS} corretoras.`);
      return;
    }
    markDirty();
    setError(null);
    setDrafts((prev) => [...prev, blankDraft()]);
  };

  const addSuggestion = () => {
    if (drafts.some((draft) => draft.name.trim().toLocaleLowerCase('pt-BR') === 'btg/necton')) {
      setError('A sugestão BTG/Necton já está na lista — confira os valores e salve.');
      return;
    }
    if (drafts.length >= MAX_BROKERS) {
      setError(`No máximo ${MAX_BROKERS} corretoras.`);
      return;
    }
    markDirty();
    setError(null);
    const suggestion = suggestedBtgNectonBroker(drafts.map((draft) => draft.id).filter(Boolean));
    setDrafts((prev) => [...prev, draftFromConfig(suggestion)]);
    setNotice(
      'Sugestão BTG/Necton pré-preenchida (R$ 1,50 por operação/exercício). Confira as taxas e toque em Salvar corretoras — nada foi gravado ainda.'
    );
  };

  const removeDraft = (key: string) => {
    markDirty();
    setDrafts((prev) => prev.filter((draft) => draft.key !== key));
  };

  const handleSave = async () => {
    const uid = auth.currentUser?.uid;
    if (!uid || saving || loadError || brokersFromCache) return;
    const usedIds = new Set(drafts.map((draft) => draft.id).filter(Boolean));
    const configs: BrokerFeeConfig[] = [];
    for (const draft of drafts) {
      const equityFee = parseBrokerFeeInput(draft.equityFee);
      const optionFee = parseBrokerFeeInput(draft.optionFee);
      const exerciseFee = parseBrokerFeeInput(draft.exerciseFee);
      const dayTradeFee = parseBrokerFeeInput(draft.dayTradeFee);
      if (!draft.name.trim() || equityFee === null || optionFee === null || exerciseFee === null || dayTradeFee === null) {
        setError('Confira nome e taxas de cada corretora (valores a partir de zero, ex.: 1,50).');
        return;
      }
      const id = draft.id || brokerIdFromName(draft.name, usedIds);
      usedIds.add(id);
      configs.push({
        id,
        name: draft.name.trim(),
        equityFee,
        optionFee,
        exerciseFee,
        exerciseFeeMode: draft.exerciseFeeMode,
        dayTradeFee,
      });
    }
    const validation = validateBrokerFees(configs);
    if (validation) {
      setError(validation);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = { brokerFees: configs };
      if (
        lastBrokerIdRef.current &&
        !configs.some((broker) => broker.id === lastBrokerIdRef.current)
      ) {
        payload.lastBrokerId = null;
      }
      await updateUserSettings(uid, payload);
      dirtyRef.current = false;
      setDirty(false);
      setDrafts(configs.map(draftFromConfig));
      setNotice('Corretoras salvas. As taxas valem para todo o histórico do DARF (sem vigência).');
    } catch {
      setError('Não consegui salvar as corretoras. Confira a conexão e tente de novo.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-slate-400">
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Carregando corretoras...
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
        Taxa fixa por operação, usada só para estimar o IR/DARF (compra entra no custo,
        venda/opção/exercício/day trade deduzem no mês certo). <strong>Sem vigência:</strong>{' '}
        a taxa salva vale para todo o histórico. Emolumentos e outras taxas da nota ficam fora —
        confira com a nota de corretagem. Operação sem corretora entra com taxa zero e aviso no DARF.
      </p>

      {loadError && (
        <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-900/40 rounded-xl p-2.5">
          {loadError}
        </p>
      )}
      {!loadError && brokersFromCache && (
        <p className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-900/40 rounded-xl p-2.5">
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          Sincronizando corretoras com o servidor — a cópia salva neste aparelho{' '}
          {cacheListEmpty ? 'está vazia e ' : ''}pode estar desatualizada. Salvar está travado
          até confirmar a lista real.
        </p>
      )}
      {!loadError && !brokersFromCache && drafts.length === 0 && (
        <p className="text-xs text-slate-400 dark:text-slate-500">
          Nenhuma corretora cadastrada. Adicione uma ou use a sugestão abaixo.
        </p>
      )}

      {drafts.map((draft) => (
        <div
          key={draft.key}
          className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 shadow-sm"
        >
          <div className="flex items-end gap-2">
            <div className="flex-1 min-w-0">
              <label className={labelClass} htmlFor={`broker-name-${draft.key}`}>
                Corretora
              </label>
              <input
                id={`broker-name-${draft.key}`}
                type="text"
                value={draft.name}
                maxLength={60}
                placeholder="Ex.: BTG/Necton"
                onChange={(e) => updateDraft(draft.key, { name: e.target.value })}
                className={inputClass}
              />
            </div>
            <button
              type="button"
              onClick={() => removeDraft(draft.key)}
              className="p-2.5 text-rose-500 hover:text-rose-700 rounded-xl border border-slate-200 dark:border-slate-700"
              title="Remover corretora da lista (operações antigas ficam sem taxa configurada)"
              aria-label={`Remover ${draft.name || 'corretora'}`}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass} htmlFor={`broker-equity-${draft.key}`}>
                Ação/ETF/FII (R$/operação)
              </label>
              <input
                id={`broker-equity-${draft.key}`}
                type="text"
                inputMode="decimal"
                value={draft.equityFee}
                onChange={(e) => updateDraft(draft.key, { equityFee: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`broker-option-${draft.key}`}>
                Opção (R$/operação)
              </label>
              <input
                id={`broker-option-${draft.key}`}
                type="text"
                inputMode="decimal"
                value={draft.optionFee}
                onChange={(e) => updateDraft(draft.key, { optionFee: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`broker-day-${draft.key}`}>
                Day trade (R$/perna)
              </label>
              <input
                id={`broker-day-${draft.key}`}
                type="text"
                inputMode="decimal"
                value={draft.dayTradeFee}
                onChange={(e) => updateDraft(draft.key, { dayTradeFee: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`broker-exercise-mode-${draft.key}`}>
                Exercício de opção
              </label>
              <select
                id={`broker-exercise-mode-${draft.key}`}
                value={draft.exerciseFeeMode}
                onChange={(e) =>
                  updateDraft(draft.key, { exerciseFeeMode: e.target.value as ExerciseFeeMode })
                }
                className={inputClass}
              >
                <option value="fixed">Valor fixo</option>
                <option value="bovespa_classic">Tabela clássica Bovespa</option>
              </select>
            </div>
            {draft.exerciseFeeMode === 'fixed' ? (
              <div>
                <label className={labelClass} htmlFor={`broker-exercise-${draft.key}`}>
                  Exercício (R$ fixo)
                </label>
                <input
                  id={`broker-exercise-${draft.key}`}
                  type="text"
                  inputMode="decimal"
                  value={draft.exerciseFee}
                  onChange={(e) => updateDraft(draft.key, { exerciseFee: e.target.value })}
                  className={inputClass}
                />
              </div>
            ) : (
              <p className="col-span-2 text-[11px] text-slate-400 dark:text-slate-500 leading-relaxed">
                Tabela clássica de corretagem da Bovespa sobre o volume exercido (referências:
                Terra, Mirae e ADVFN): até R$ 135,07 → R$ 2,70; R$ 135,08–498,62 → 2%;
                R$ 498,63–1.514,69 → 1,5% + R$ 2,49; R$ 1.514,70–3.029,38 → 1% + R$ 10,06;
                acima → 0,5% + R$ 25,21. É a tabela clássica, não uma tabela vigente garantida
                da corretora.
              </p>
            )}
          </div>
        </div>
      ))}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={addBlank}
          disabled={brokersFromCache}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus className="w-3.5 h-3.5" /> Adicionar corretora
        </button>
        <button
          type="button"
          onClick={addSuggestion}
          disabled={brokersFromCache}
          className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 dark:border-indigo-800 px-3 py-2 text-xs font-semibold text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-900/20 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus className="w-3.5 h-3.5" /> Sugestão BTG/Necton (R$ 1,50)
        </button>
      </div>

      {error && (
        <p className="text-xs text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-900/20 border border-rose-100 dark:border-rose-900/40 rounded-xl p-2.5">
          {error}
        </p>
      )}
      {notice && (
        <p className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-100 dark:border-emerald-900/40 rounded-xl p-2.5">
          {notice}
        </p>
      )}

      <button
        type="button"
        onClick={() => void handleSave()}
        disabled={saving || !dirty || Boolean(loadError) || brokersFromCache}
        className="w-full bg-indigo-600 text-white py-3 rounded-xl text-sm font-bold hover:bg-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
      >
        {saving && <Loader2 className="w-4 h-4 animate-spin" />}
        Salvar corretoras
      </button>
    </div>
  );
}
