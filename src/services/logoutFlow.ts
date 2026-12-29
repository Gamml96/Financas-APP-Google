/**
 * Orquestração do logout, isolada do App para ser testável.
 *
 * Regra central: sair da conta vem primeiro e nunca fica "morto" por
 * falha de limpeza. Cada etapa de limpeza (cache local, espera das
 * escritas pendentes, IndexedDB) pode falhar ou travar sem impedir o
 * `signOut` nem o feedback ao usuário:
 *
 * 1. limpa os caches locais (flag anti-flush armada) — falha aqui não
 *    bloqueia nada;
 * 2. espera as escritas pendentes com teto de tempo — rejeição ou
 *    estouro do teto segue para o signOut mesmo assim (escrita não
 *    confirmada é descartada com o cache; em aparelho compartilhado,
 *    sair vem antes);
 * 3. `signOut` — se ele falhar, o usuário continua logado: a
 *    persistência do cache volta, `onSignOutError` dá o feedback
 *    (toast) mesmo se restaurar a persistência também falhar, e nada
 *    é terminado/recarregado;
 * 4. limpa os caches de novo (flush que terminou durante o signOut
 *    não deixa resíduo) e o IndexedDB do Firestore com teto de tempo
 *    (terminate torna o `db` inutilizável e outra aba pode travar a
 *    limpeza) — falha/estouro aqui não segura o reload;
 * 5. reload sempre que o signOut deu certo: é o feedback visível
 *    (tela de login) e o que torna o `db` terminado utilizável de novo.
 */

export interface LogoutFlowDeps {
  /** Limpa caches locais + arma a flag anti-flush. Pode lançar. */
  clearLocalCaches: () => void;
  /** Espera escritas pendentes do Firestore. Pode rejeitar/travar. */
  waitForPendingWrites: () => Promise<unknown>;
  /** Encerra a sessão. Rejeição = usuário continua logado. */
  signOut: () => Promise<unknown>;
  /** Desfaz a flag anti-flush quando o signOut falha. Pode lançar. */
  resumeCachePersist: () => void;
  /** terminate + clearIndexedDbPersistence. Pode rejeitar/travar. */
  clearIndexedDb: () => Promise<unknown>;
  /** Recarrega a página (ponto terminal do logout com sucesso). */
  reload: () => void;
  /** Feedback ao usuário quando o signOut falha (ex.: toast). */
  onSignOutError: (error: unknown) => void;
  /** Teto da espera das escritas pendentes (padrão 1,5 s). */
  waitTimeoutMs?: number;
  /** Teto da limpeza do IndexedDB (padrão 3 s). */
  clearTimeoutMs?: number;
}

export type LogoutFlowResult = 'signed-out' | 'sign-out-failed';

const DEFAULT_WAIT_TIMEOUT_MS = 1500;
const DEFAULT_CLEAR_TIMEOUT_MS = 3000;

/**
 * Corre a promessa contra um teto de tempo. Rejeição depois do teto
 * não vira unhandled rejection: o race já tem handler nela.
 */
async function withTimeout(
  promise: Promise<unknown>,
  timeoutMs: number
): Promise<'settled' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runLogoutFlow(
  deps: LogoutFlowDeps
): Promise<LogoutFlowResult> {
  try {
    deps.clearLocalCaches();
  } catch (err) {
    console.warn('Falha ao limpar caches locais no logout; tentando sair mesmo assim.', err);
  }

  try {
    await withTimeout(
      deps.waitForPendingWrites(),
      deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    );
  } catch (err) {
    console.warn(
      'Falha ao aguardar escritas pendentes no logout; tentando sair mesmo assim.',
      err
    );
  }

  try {
    await deps.signOut();
  } catch (err) {
    console.error('Falha ao sair da conta:', err);
    try {
      deps.resumeCachePersist();
    } catch (resumeErr) {
      console.warn('Falha ao restaurar persistência do cache após logout falho.', resumeErr);
    }
    // Feedback garantido mesmo se restaurar a persistência falhou:
    // botão de sair nunca fica morto em silêncio.
    try {
      deps.onSignOutError(err);
    } catch (feedbackErr) {
      console.warn('Falha ao mostrar feedback do logout.', feedbackErr);
    }
    return 'sign-out-failed';
  }

  try {
    deps.clearLocalCaches();
  } catch (err) {
    console.warn('Falha ao limpar caches locais após sair da conta.', err);
  }

  try {
    const outcome = await withTimeout(
      deps.clearIndexedDb(),
      deps.clearTimeoutMs ?? DEFAULT_CLEAR_TIMEOUT_MS
    );
    if (outcome === 'timeout') {
      console.warn(
        'Limpeza do cache IndexedDB no logout demorou demais; recarregando mesmo assim.'
      );
    }
  } catch (err) {
    console.warn('Não foi possível limpar o cache IndexedDB no logout.', err);
  }

  deps.reload();
  return 'signed-out';
}
