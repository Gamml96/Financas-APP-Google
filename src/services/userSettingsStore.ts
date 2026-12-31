/**
 * Store singleton do documento `userSettings/{uid}` (núcleo puro).
 *
 * Antes cada tela abria o próprio `onSnapshot` no mesmo documento:
 * App (categoryMappings), Ajustes → Corretoras (brokerFees),
 * Investimentos (brokerFees/lastBrokerId) e IR/DARF (taxDarfPaid).
 * Listener duplicado no mesmo documento é leitura duplicada na
 * abertura fria e eco duplicado a cada escrita. Aqui um único
 * listener por uid alimenta todos os assinantes, e cada assinante
 * declara um SELETOR: só é avisado quando a fatia que ele usa muda
 * de verdade (igualdade profunda — snapshot novo com o mesmo
 * conteúdo, ex.: eco de metadata ou escrita em outro campo, não
 * acorda quem não usa aquele campo).
 *
 * O núcleo não importa o Firebase (testável sem rede): quem injeta o
 * `subscribeDoc` real é `services/userSettings.ts`.
 */

export interface UserSettingsData {
  categoryMappings?: Record<string, string>;
  brokerFees?: unknown;
  lastBrokerId?: unknown;
  taxDarfPaid?: Record<string, boolean>;
  taxOpeningLoss?: unknown;
  [key: string]: unknown;
}

export interface UserSettingsState {
  uid: string;
  /** Já chegou o primeiro snapshot (documento existe ou não). */
  loaded: boolean;
  exists: boolean;
  data: UserSettingsData | null;
  /** Snapshot veio só do cache local (ainda não confirmado pelo servidor). */
  fromCache: boolean;
  /** Último erro do listener; snapshot novo limpa. */
  error: Error | null;
}

export interface UserSettingsSnapshot {
  exists: boolean;
  data: UserSettingsData | null;
  fromCache: boolean;
}

/** Abre o listener do documento; devolve o unsubscribe. */
export type UserSettingsDocSubscriber = (
  uid: string,
  onNext: (snapshot: UserSettingsSnapshot) => void,
  onError: (error: Error) => void
) => () => void;

export type UserSettingsSelector<T> = (state: UserSettingsState) => T;

export interface UserSettingsStore {
  /**
   * Assina a fatia escolhida pelo seletor. Se o documento já foi
   * carregado (ou já errou), o listener é chamado na hora com o
   * estado atual — montar uma tela depois não espera snapshot novo.
   * Devolve o unsubscribe (idempotente); o último assinante fecha o
   * listener do documento e descarta o cache do uid.
   */
  subscribe<T>(
    uid: string,
    selector: UserSettingsSelector<T>,
    listener: (selected: T) => void
  ): () => void;
  /** Estado atual em memória (sem abrir listener); null = sem assinantes. */
  getState(uid: string): UserSettingsState | null;
}

/** Igualdade profunda para dado JSON (o conteúdo de userSettings). */
export function userSettingsDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => userSettingsDeepEqual(item, b[index]));
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      userSettingsDeepEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key]
      )
  );
}

interface SubscriberEntry {
  selector: UserSettingsSelector<unknown>;
  listener: (selected: never) => void;
  /** Última fatia entregue; `hasDelivered` separa "nada ainda" de undefined. */
  hasDelivered: boolean;
  lastSelected: unknown;
}

interface UidEntry {
  state: UserSettingsState;
  subscribers: Set<SubscriberEntry>;
  /** Unsubscribe do listener do documento; null = listener morto/ausente. */
  unsubscribeDoc: (() => void) | null;
}

export function createUserSettingsStore(
  subscribeDoc: UserSettingsDocSubscriber
): UserSettingsStore {
  const entries = new Map<string, UidEntry>();

  const deliver = (entry: UidEntry, subscriber: SubscriberEntry): void => {
    const selected = subscriber.selector(entry.state);
    if (
      subscriber.hasDelivered &&
      userSettingsDeepEqual(subscriber.lastSelected, selected)
    ) {
      return;
    }
    subscriber.hasDelivered = true;
    subscriber.lastSelected = selected;
    try {
      subscriber.listener(selected as never);
    } catch (error) {
      // Um assinante quebrado não pode derrubar os demais nem a store.
      console.error('[userSettings] listener falhou:', error);
    }
  };

  const notifyAll = (entry: UidEntry): void => {
    // Cópia: listener pode desassinar (ou assinar) durante a entrega.
    for (const subscriber of [...entry.subscribers]) {
      if (entry.subscribers.has(subscriber)) deliver(entry, subscriber);
    }
  };

  const startDocListener = (uid: string, entry: UidEntry): void => {
    if (entry.unsubscribeDoc) return;
    entry.unsubscribeDoc = subscribeDoc(
      uid,
      (snapshot) => {
        // Listener de um uid já descartado (último assinante saiu e
        // outro entrou) não pode escrever no estado novo.
        if (entries.get(uid) !== entry) return;
        entry.state = {
          uid,
          loaded: true,
          exists: snapshot.exists,
          data: snapshot.data,
          fromCache: snapshot.fromCache,
          error: null,
        };
        notifyAll(entry);
      },
      (error) => {
        if (entries.get(uid) !== entry) return;
        // Erro encerra o listener no Firestore: marca como morto para
        // o próximo assinante tentar de novo, em vez de ficar preso
        // no erro para sempre. O dado já carregado é mantido.
        entry.unsubscribeDoc = null;
        entry.state = { ...entry.state, error };
        notifyAll(entry);
      }
    );
  };

  return {
    subscribe(uid, selector, listener) {
      if (!uid) return () => {};
      let entry = entries.get(uid);
      if (!entry) {
        entry = {
          state: {
            uid,
            loaded: false,
            exists: false,
            data: null,
            fromCache: false,
            error: null,
          },
          subscribers: new Set(),
          unsubscribeDoc: null,
        };
        entries.set(uid, entry);
      }
      const subscriber: SubscriberEntry = {
        selector: selector as UserSettingsSelector<unknown>,
        listener: listener as (selected: never) => void,
        hasDelivered: false,
        lastSelected: undefined,
      };
      entry.subscribers.add(subscriber);
      startDocListener(uid, entry);
      // Já carregado/errado: entrega imediata (dedup pelo seletor
      // vale também para o snapshot seguinte, se nada mudar).
      if (entry.state.loaded || entry.state.error) deliver(entry, subscriber);

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        entry.subscribers.delete(subscriber);
        if (entry.subscribers.size === 0) {
          entry.unsubscribeDoc?.();
          entry.unsubscribeDoc = null;
          if (entries.get(uid) === entry) entries.delete(uid);
        }
      };
    },
    getState(uid) {
      return entries.get(uid)?.state ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// Seletores das telas (estáveis: podem ir direto no useEffect)
// ---------------------------------------------------------------------------

export interface CategoryMappingsSelection {
  loaded: boolean;
  error: string | null;
  categoryMappings: Record<string, string>;
}

export const selectCategoryMappings: UserSettingsSelector<CategoryMappingsSelection> = (
  state
) => ({
  loaded: state.loaded,
  error: state.error?.message ?? null,
  categoryMappings: state.data?.categoryMappings ?? {},
});

export interface BrokerSettingsSelection {
  loaded: boolean;
  error: string | null;
  brokerFees: unknown;
  lastBrokerId: string | null;
  /**
   * Snapshot só do cache local: lista vazia aqui NÃO prova que não há
   * corretora cadastrada (pode ser cópia velha anterior ao cadastro).
   * Ajustes mostra "sincronizando" e trava salvar; DARF avisa stale.
   */
  fromCache: boolean;
}

export const selectBrokerSettings: UserSettingsSelector<BrokerSettingsSelection> = (
  state
) => ({
  loaded: state.loaded,
  error: state.error?.message ?? null,
  brokerFees: state.data?.brokerFees,
  lastBrokerId:
    typeof state.data?.lastBrokerId === 'string' ? state.data.lastBrokerId : null,
  fromCache: state.fromCache,
});

export interface TaxDarfPaidSelection {
  loaded: boolean;
  error: string | null;
  taxDarfPaid: Record<string, boolean>;
  /** Saldo inicial de prejuízo configurado (validar com normalizeTaxOpeningLoss). */
  taxOpeningLoss: unknown;
  /** false = marcações confirmadas pelo servidor (não só cache local). */
  fromCache: boolean;
}

export const selectTaxDarfPaid: UserSettingsSelector<TaxDarfPaidSelection> = (state) => ({
  loaded: state.loaded,
  error: state.error?.message ?? null,
  taxDarfPaid: state.data?.taxDarfPaid ?? {},
  taxOpeningLoss: state.data?.taxOpeningLoss ?? null,
  fromCache: state.fromCache,
});
