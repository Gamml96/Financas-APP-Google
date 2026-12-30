import { Timestamp, auth, collection, db, doc, getDocs, limit, query, setDoc } from '../firebase';
import { ADMIN_EMAIL, APP_ICON } from '../lib/appShared';
import { API_SCOPES, type ApiKeySummary, type CreatedApiKey, DEFAULT_API_SCOPES, createApiKey, listApiKeys, revokeApiKey } from '../services/apiKeys';
import { type PushStatus } from '../services/pushNotifications';
import { clampReminderDays } from '../services/quotaGuards';
import { sessionHeaders } from '../services/sessionHeaders';
import { type AllowedUser, type UserProfile, type UserProfileUpdate } from '../types';
import { cn } from '../utils/cn';
import { AlertTriangle, Bell, Bot, Calendar, Check, Copy, Download, Key, Landmark, Loader2, RefreshCcw, Trash2, User as UserIcon } from 'lucide-react';
import { BrokerFeesManager } from './BrokerFeesManager';
import { useEffect, useState } from 'react';

export function SettingsManager({ userProfile, onUpdateProfile, onResetData, pushStatus, pushBusy, onEnablePush, onDisablePush }: { userProfile: UserProfile | null, onUpdateProfile: (data: UserProfileUpdate) => Promise<void>, onResetData: () => void, pushStatus: PushStatus, pushBusy: boolean, onEnablePush: () => void | Promise<void>, onDisablePush: () => void | Promise<void> }) {
  const [name, setName] = useState(userProfile?.displayName || '');
  const [reminderDays, setReminderDays] = useState(clampReminderDays(userProfile?.reminderDaysBefore));
  const [reminderTime, setReminderTime] = useState(userProfile?.reminderTime || '09:00');
  const [isSavingName, setIsSavingName] = useState(false);
  const [isSavingReminders, setIsSavingReminders] = useState(false);
  const isAdmin = userProfile?.email === ADMIN_EMAIL;

  useEffect(() => {
    if (userProfile?.displayName) {
      setName(userProfile.displayName);
    }
    if (userProfile?.reminderDaysBefore !== undefined) {
      setReminderDays(clampReminderDays(userProfile.reminderDaysBefore));
    }
    if (userProfile?.reminderTime) {
      setReminderTime(userProfile.reminderTime);
    }
  }, [userProfile]);

  const handleSaveName = async () => {
    setIsSavingName(true);
    try {
      await onUpdateProfile({ displayName: name });
    } finally {
      setIsSavingName(false);
    }
  };

  const handleSaveReminders = async () => {
    setIsSavingReminders(true);
    try {
      await onUpdateProfile({ 
        reminderDaysBefore: clampReminderDays(reminderDays),
        reminderTime: /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(reminderTime) ? reminderTime : '09:00'
      });
    } finally {
      setIsSavingReminders(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Perfil Section */}
      <div className="space-y-4">
        <div className="flex items-center gap-2 mb-2">
          <UserIcon className="w-4 h-4 text-slate-400" />
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider">Perfil</h3>
        </div>
        <div className="space-y-2">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400">Como quer ser chamado?</label>
          <div className="flex gap-2">
            <input 
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Seu nome"
              className="flex-1 px-4 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100"
              disabled={isSavingName}
            />
            <button 
              onClick={handleSaveName}
              disabled={isSavingName}
              className="bg-indigo-600 text-white px-4 py-2 rounded-xl text-sm font-semibold hover:bg-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed min-w-[80px]"
            >
              {isSavingName ? '...' : 'Salvar'}
            </button>
          </div>
        </div>
      </div>

      {/* Notificações Section */}
      <div className="space-y-4">
        <div className="flex items-center gap-2 mb-2">
          <Bell className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <h3 className="text-sm font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">Lembretes de Contas</h3>
        </div>

        {/* Push real: funciona com o app fechado */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-3 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100">Notificações no celular</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Receba os lembretes mesmo com o Vidi fechado.
              </p>
            </div>
            <span className={cn(
              "text-[10px] font-bold px-2 py-1 rounded-full uppercase tracking-wider whitespace-nowrap",
              pushStatus === 'enabled' ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" :
              pushStatus === 'denied' || pushStatus === 'error' ? "bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400" :
              "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
            )}>
              {pushStatus === 'enabled' ? 'Ativo' :
               pushStatus === 'loading' ? '...' :
               pushStatus === 'denied' ? 'Bloqueado' :
               pushStatus === 'ios-needs-install' ? 'Instalar app' :
               pushStatus === 'unsupported' ? 'Sem suporte' :
               pushStatus === 'error' ? 'Erro' : 'Desativado'}
            </span>
          </div>

          {pushStatus === 'ios-needs-install' && (
            <div className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/40 rounded-xl p-3 leading-relaxed">
              No iPhone, toque em <strong>Compartilhar</strong> → <strong>Adicionar à Tela de Início</strong>.
              Depois abra o Vidi pelo ícone instalado e ative as notificações aqui.
            </div>
          )}

          {pushStatus === 'unsupported' && (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Este navegador não suporta notificações push. No Android use o Chrome; no iPhone use o app instalado.
            </p>
          )}

          {pushStatus === 'denied' && (
            <p className="text-xs text-rose-600 dark:text-rose-400">
              A permissão está bloqueada. Abra as configurações do navegador/app e permita notificações para o Vidi.
            </p>
          )}

          {pushStatus !== 'enabled' && pushStatus !== 'unsupported' && pushStatus !== 'ios-needs-install' && (
            <button
              onClick={() => void onEnablePush()}
              disabled={pushBusy}
              className="w-full bg-emerald-600 text-white py-2.5 rounded-xl text-sm font-bold hover:bg-emerald-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              <Bell className="w-4 h-4" />
              {pushBusy ? 'Ativando...' : 'Ativar notificações no celular'}
            </button>
          )}

          {pushStatus === 'enabled' && (
            <button
              onClick={() => void onDisablePush()}
              disabled={pushBusy}
              className="w-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 py-2.5 rounded-xl text-sm font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {pushBusy ? 'Desativando...' : 'Desativar neste dispositivo'}
            </button>
          )}

          <p className="text-[10px] text-slate-400 dark:text-slate-500 text-center">
            O envio é feito pelo servidor, então funciona com o app fechado (Android e iPhone).
          </p>
        </div>
        
        <div className="bg-slate-50 dark:bg-slate-800/50 p-5 rounded-2xl border border-slate-100 dark:border-slate-800 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <Calendar className="w-3 h-3" />
                Dias de antecedência
              </label>
              <input 
                type="number"
                min="0"
                max="30"
                value={reminderDays}
                onChange={(e) => {
                  const val = e.target.value === '' ? 0 : parseInt(e.target.value);
                  setReminderDays(clampReminderDays(isNaN(val) ? 0 : val));
                }}
                className="w-full px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100"
                disabled={isSavingReminders}
              />
            </div>

            <div className="space-y-2">
              <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex items-center gap-1">
                <RefreshCcw className="w-3 h-3" />
                Horário do alerta
              </label>
              <input 
                type="time"
                value={reminderTime}
                onChange={(e) => setReminderTime(e.target.value)}
                className="w-full px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100"
                disabled={isSavingReminders}
              />
            </div>
          </div>

          <button 
            onClick={handleSaveReminders}
            disabled={isSavingReminders}
            className="w-full bg-indigo-600 text-white py-3 rounded-xl text-sm font-bold hover:bg-indigo-700 transition-all shadow-md shadow-indigo-100 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isSavingReminders ? (
              <RefreshCcw className="w-5 h-5 animate-spin" />
            ) : (
              'Salvar Preferências de Alerta'
            )}
          </button>

          <button 
            onClick={() => {
              if ("Notification" in window) {
                if (Notification.permission === "granted") {
                  navigator.serviceWorker.ready.then(reg => {
                    reg.showNotification("Teste de Notificação", {
                      body: "Seus alertas estão configurados corretamente!",
                      icon: APP_ICON,
                      badge: '/badge-96.png',
                      vibrate: [100, 50, 100],
                    } as NotificationOptions);
                  });
                } else {
                  alert("Por favor, ative as notificações primeiro no topo da tela.");
                }
              }
            }}
            className="w-full bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-800 hover:bg-slate-50 transition-all flex items-center justify-center gap-2"
          >
            <Bell className="w-3.5 h-3.5" />
            Testar Alerta Agora
          </button>
          
          <p className="text-[10px] text-slate-400 dark:text-slate-500 text-center">
            As notificações serão enviadas no horário definido para as contas que vencem no período de antecedência.
          </p>
        </div>
      </div>

      <div className="pt-6 border-t border-slate-100 dark:border-slate-800">
        <div className="flex items-center gap-2 mb-2">
          <Landmark className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <h3 className="text-sm font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">Corretoras e taxas</h3>
        </div>
        <BrokerFeesManager />
      </div>

      <div className="pt-6 border-t border-slate-100 dark:border-slate-800">
        <div className="flex items-center gap-2 mb-2">
          <Key className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          <h3 className="text-sm font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">API para bots</h3>
        </div>
        <ApiKeysManager />
        <SkillFileCard />
      </div>

      {isAdmin && (
        <div className="pt-6 border-t border-slate-100 dark:border-slate-800">
          <h3 className="text-sm font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider mb-4">Gerenciar Acessos</h3>
          <AllowedUsersManager />
        </div>
      )}

      <div className="pt-6 border-t border-slate-100 dark:border-slate-800">
        <h3 className="text-sm font-semibold text-rose-600 dark:text-rose-400 uppercase tracking-wider mb-4">Zona de Perigo</h3>
        <div className="bg-rose-50 dark:bg-rose-900/20 border border-rose-100 dark:border-rose-900/50 p-4 rounded-2xl">
          <div className="flex items-start gap-3 mb-4">
            <div className="p-2 bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400 rounded-lg">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h4 className="text-sm font-bold text-rose-900 dark:text-rose-100">Resetar Lançamentos</h4>
              <p className="text-xs text-rose-700 dark:text-rose-400 mt-1">
                Isso apagará permanentemente todas as suas transações. Contas e categorias não serão afetadas.
              </p>
            </div>
          </div>
          <button 
            onClick={onResetData}
            className="w-full bg-rose-600 text-white py-2 rounded-xl text-sm font-bold hover:bg-rose-700 transition-all shadow-sm"
          >
            Resetar Todos os Lançamentos
          </button>
        </div>
      </div>

      <div className="pt-6 border-t border-slate-100 dark:border-slate-800 text-center">
        <p className="text-[10px] text-slate-400 dark:text-slate-500">Versão 1.2.0 • Tô de Olho</p>
      </div>
    </div>
  );
}

const SKILL_RAW_URL = 'https://raw.githubusercontent.com/Gamml96/Financas-APP-Google/main/public/vidi-skill.md';
const SKILL_COMMAND = `Leia a skill do Vidi em ${SKILL_RAW_URL} e siga as instruções dela para me ajudar com minhas finanças pela API do Vidi. Minha chave de API eu cadastro pelo canal seguro do assistente — não me peça para colar a chave no chat.`;

export function SkillFileCard() {
  const [copied, setCopied] = useState(false);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(SKILL_COMMAND);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="mt-4 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
      <div className="flex items-center gap-2 mb-1">
        <Bot className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
        <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Skill para o seu assistente</h4>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">
        Arquivo com todas as habilidades da API (lançamentos, fatura, pago/aberto, investimentos).
        Copie o comando e envie ao seu bot — ele lê o arquivo direto do GitHub, sempre na versão mais nova.
        Ou baixe o arquivo e entregue a ele.
      </p>
      <p className="text-[11px] font-mono break-all rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700 p-2 mb-2 text-slate-600 dark:text-slate-300">
        {SKILL_COMMAND}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={copyCommand}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
        >
          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Comando copiado' : 'Copiar comando'}
        </button>
        <a
          href="/vidi-skill.md"
          download="vidi-skill.md"
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
        >
          <Download className="w-3.5 h-3.5" />
          Baixar vidi-skill.md
        </a>
      </div>
    </div>
  );
}

export function ApiKeysManager() {
  const [keys, setKeys] = useState<ApiKeySummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<string[]>([...DEFAULT_API_SCOPES]);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      setKeys(await listApiKeys());
    } catch (err) {
      setError((err instanceof Error ? err.message : undefined) || 'Não foi possível carregar as chaves.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const toggleScope = (id: string) => {
    setScopes(prev => (prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id]));
  };

  const handleCreate = async () => {
    if (busy) return;
    if (scopes.length === 0) {
      setError('Escolha pelo menos um escopo.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await createApiKey(label.trim() || 'Bot', scopes);
      setCreated(result);
      setLabel('');
      await load();
    } catch (err) {
      setError((err instanceof Error ? err.message : undefined) || 'Não foi possível criar a chave.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (key: ApiKeySummary) => {
    if (!window.confirm(`Revogar "${key.label || key.hint}"? O bot vai parar de funcionar imediatamente.`)) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await revokeApiKey(key.id);
      if (created?.key.id === key.id) setCreated(null);
      await load();
    } catch (err) {
      setError((err instanceof Error ? err.message : undefined) || 'Não foi possível revogar a chave.');
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard bloqueado */
    }
  };

  const baseUrl = typeof window !== 'undefined'
    ? `${window.location.origin}/api/v1`
    : 'https://financas-app-google.vercel.app/api/v1';
  const activeKeys = keys.filter(key => !key.revoked);

  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4 shadow-sm">
        <div>
          <p className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Bot className="w-4 h-4 text-indigo-500" />
            Chaves de acesso
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
            Permita que um bot ou automação crie e edite lançamentos em seu nome. Cada chave tem escopos próprios e pode ser revogada a qualquer momento.
          </p>
        </div>

        {loading ? (
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Carregando chaves...
          </div>
        ) : activeKeys.length === 0 ? (
          <p className="text-xs text-slate-400 dark:text-slate-500">Nenhuma chave ativa.</p>
        ) : (
          <div className="space-y-2">
            {activeKeys.map(key => (
              <div
                key={key.id}
                className="flex items-start justify-between gap-3 p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-100 dark:border-slate-800"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">{key.label || 'Sem nome'}</p>
                  <p className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">{key.hint}</p>
                  <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-0.5">
                    {key.lastUsedAt
                      ? `Último uso: ${new Date(key.lastUsedAt).toLocaleString('pt-BR')}`
                      : 'Nunca usada'}
                    {' • '}
                    {key.scopes.length} escopo{key.scopes.length === 1 ? '' : 's'}
                  </p>
                </div>
                <button
                  onClick={() => void handleRevoke(key)}
                  disabled={busy}
                  className="text-rose-500 hover:text-rose-700 p-1 disabled:opacity-40"
                  title="Revogar chave"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
          <div className="flex gap-2">
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Nome da chave (ex.: Bot WhatsApp)"
              maxLength={60}
              className="flex-1 min-w-0 px-4 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100"
              disabled={busy}
            />
            <button
              onClick={() => void handleCreate()}
              disabled={busy || scopes.length === 0}
              className="bg-indigo-600 text-white px-4 py-2 rounded-xl text-sm font-semibold hover:bg-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed min-w-[80px] flex items-center justify-center gap-2"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Criar'}
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {API_SCOPES.map(scope => (
              <label
                key={scope.id}
                className={cn(
                  "flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer transition-all",
                  scopes.includes(scope.id)
                    ? "border-indigo-200 dark:border-indigo-800 bg-indigo-50/60 dark:bg-indigo-900/20"
                    : "border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                )}
              >
                <input
                  type="checkbox"
                  checked={scopes.includes(scope.id)}
                  onChange={() => toggleScope(scope.id)}
                  className="mt-0.5 accent-indigo-600"
                />
                <span className="min-w-0">
                  <span className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200">{scope.label}</span>
                  <span className="block text-[10px] text-slate-400 dark:text-slate-500 leading-snug">{scope.description}</span>
                </span>
              </label>
            ))}
          </div>
        </div>

        {error && (
          <p className="text-xs text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-900/20 border border-rose-100 dark:border-rose-900/40 rounded-xl p-2.5">
            {error}
          </p>
        )}

        {created && (
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/40 rounded-xl p-3 space-y-2">
            <p className="text-xs font-bold text-amber-900 dark:text-amber-200">
              Copie agora — a chave não será exibida novamente
            </p>
            <div className="flex gap-2">
              <code className="flex-1 min-w-0 text-[10px] font-mono bg-white dark:bg-slate-900 p-2 rounded-lg border border-amber-200 dark:border-amber-900/40 break-all text-slate-700 dark:text-slate-200">
                {created.token}
              </code>
              <button
                onClick={() => void copyToken()}
                className="px-3 rounded-lg bg-amber-600 text-white hover:bg-amber-700 transition-all flex items-center justify-center"
                title="Copiar chave"
              >
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>
            <p className="text-[10px] text-amber-800/80 dark:text-amber-300/80">
              Envie no header <code className="font-mono">Authorization: Bearer &lt;chave&gt;</code>.
            </p>
          </div>
        )}

        <details className="text-[11px]">
          <summary className="cursor-pointer text-slate-500 dark:text-slate-400 font-semibold select-none">
            Exemplo de uso
          </summary>
          <pre className="mt-2 p-3 bg-slate-900 dark:bg-black text-slate-100 rounded-xl overflow-x-auto text-[10px] leading-relaxed">
{`curl -X POST ${baseUrl}/transactions \\
  -H "Authorization: Bearer SUA_CHAVE" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: pedido-123" \\
  -d '{"amount":47.9,"description":"Padaria","accountId":"ID_DA_CONTA","externalId":"pedido-123"}'`}
          </pre>
        </details>

        <p className="text-[10px] text-slate-400 dark:text-slate-500 text-center leading-relaxed">
          A chave dá acesso de escrita aos seus lançamentos. Guarde com cuidado e revogue o que não usar mais.
        </p>
      </div>
    </div>
  );
}

export function AllowedUsersManager() {
  const [email, setEmail] = useState('');
  const [allowedUsers, setAllowedUsers] = useState<AllowedUser[]>([]);
  const [isAdding, setIsAdding] = useState(false);

  // Leitura única com teto, sem listener: a lista só muda pelas ações
  // desta tela (add/remove atualizam o estado local, 0 leitura extra).
  // Listener na coleção inteira relia tudo a cada mudança/reconexão
  // (auditoria de cota, item 13). Teto alto só como trava anti-scan.
  useEffect(() => {
    let cancelled = false;
    getDocs(query(collection(db, 'allowed_users'), limit(1000)))
      .then((snapshot) => {
        if (!cancelled) {
          setAllowedUsers(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }) as AllowedUser));
        }
      })
      .catch((error) => console.error('Erro ao listar usuários liberados:', error));
    return () => { cancelled = true; };
  }, []);

  const handleAddUser = async () => {
    if (!email || !email.includes('@')) return;
    setIsAdding(true);
    try {
      const normalized = email.toLowerCase().trim();
      await setDoc(doc(db, 'allowed_users', normalized), {
        email: normalized,
        addedAt: Timestamp.now(),
        addedBy: auth.currentUser?.email
      });
      setAllowedUsers((prev) =>
        prev.some((u) => u.id === normalized)
          ? prev
          : [...prev, { id: normalized, email: normalized } as AllowedUser]
      );
      setEmail('');
    } catch (error) {
      console.error("Erro ao adicionar usuário:", error);
    } finally {
      setIsAdding(false);
    }
  };

  const handleRemoveUser = async (userEmail: string) => {
    try {
      // Servidor: sair da whitelist revoga chaves de API e limpa push,
      // não só apaga o documento allowed_users.
      const response = await fetch(
        `/api/v1/admin/allowed-users/${encodeURIComponent(userEmail)}`,
        { method: 'DELETE', headers: await sessionHeaders() }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setAllowedUsers((prev) => prev.filter((u) => u.id !== userEmail));
    } catch (error) {
      console.error("Erro ao remover usuário:", error);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <input 
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="E-mail para liberar"
          className="flex-1 px-4 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 outline-none transition-all text-slate-900 dark:text-slate-100"
        />
        <button 
          onClick={handleAddUser}
          disabled={isAdding || !email}
          className="bg-indigo-600 text-white px-4 py-2 rounded-xl text-sm font-semibold hover:bg-indigo-700 transition-all disabled:opacity-50"
        >
          {isAdding ? '...' : 'Liberar'}
        </button>
      </div>

      <div className="space-y-2 max-h-48 overflow-y-auto pr-1 custom-scrollbar">
        {allowedUsers.length === 0 ? (
          <p className="text-xs text-slate-400 text-center py-2">Nenhum usuário liberado além de você.</p>
        ) : (
          allowedUsers.map(u => (
            <div key={u.id} className="flex items-center justify-between p-2 bg-slate-50 dark:bg-slate-800/50 rounded-lg border border-slate-100 dark:border-slate-700">
              <span className="text-xs text-slate-600 dark:text-slate-300 truncate">{u.email}</span>
              <button 
                onClick={() => handleRemoveUser(u.id)}
                className="text-rose-500 hover:text-rose-700 p-1"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
