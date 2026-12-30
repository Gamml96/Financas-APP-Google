/**
 * Guardas contra escrita no-op (cota do Firestore).
 *
 * Vários caminhos regravavam o mesmo valor toda vez que rodavam:
 * sincronizar a assinatura push a cada abertura do app, "aprender" uma
 * categoria já aprendida e lembrar a última corretora já lembrada.
 * Cada um custava 1 escrita (e acordava listeners) sem mudar nada.
 * Estas funções puras decidem, com o estado já carregado em memória,
 * se a escrita é necessária — zero leituras novas.
 */

/** Teto de antecedência do lembrete (dias), igual ao da tela e do cron. */
export const MAX_REMINDER_DAYS = 30;

/** Antecedência válida: inteiro entre 0 e 30; inválido vira o padrão. */
export function clampReminderDays(value: unknown, fallback = 3): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_REMINDER_DAYS, Math.max(0, Math.floor(parsed)));
}

export interface SavedPushSubscription {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | null;
}

export interface PushSubscriptionCandidate {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A assinatura salva já é exatamente esta (endpoint + chaves)? */
export function isSamePushSubscription(
  saved: SavedPushSubscription | null | undefined,
  candidate: PushSubscriptionCandidate
): boolean {
  return Boolean(
    saved &&
      saved.endpoint === candidate.endpoint &&
      saved.keys &&
      saved.keys.p256dh === candidate.keys.p256dh &&
      saved.keys.auth === candidate.keys.auth
  );
}

/**
 * Precisa gravar a assinatura?
 * - `saved === undefined`: perfil ainda não carregado, não dá para saber
 *   pelo servidor — quem chama pode usar uma impressão local; aqui,
 *   na dúvida, grava (comportamento antigo).
 * - `saved === null`: perfil carregado e sem assinatura deste aparelho
 *   — grava mesmo que uma impressão local diga o contrário (o documento
 *   pode ter sido apagado/resetado).
 * - assinatura igual e push já habilitado: no-op, não grava.
 */
export function shouldSavePushSubscription(
  saved: SavedPushSubscription | null | undefined,
  candidate: PushSubscriptionCandidate,
  pushEnabled?: boolean
): boolean {
  if (saved === undefined || saved === null) return true;
  if (!isSamePushSubscription(saved, candidate)) return true;
  return pushEnabled === false;
}

/** Só aprende categoria se o mapeamento ainda não é esse. */
export function shouldLearnCategory(
  mappings: Record<string, string>,
  key: string,
  category: string
): boolean {
  return Boolean(key && category) && mappings[key] !== category;
}

/** Só lembra a última corretora se ela mudou. */
export function shouldRememberBroker(
  current: string | null | undefined,
  next: string | null | undefined
): boolean {
  return Boolean(next) && current !== next;
}

/**
 * A seção IR/DARF não usa cotações nem performance: abrir o DARF não
 * pode disparar busca de cotação/fundo/Tesouro/índices nem o histórico
 * de rentabilidade (rede + leituras à toa).
 */
export function shouldLoadMarketData(section: 'investments' | 'darf'): boolean {
  return section !== 'darf';
}
