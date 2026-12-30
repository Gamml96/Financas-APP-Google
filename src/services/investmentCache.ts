/**
 * Cache local + leitura incremental real dos investimentos.
 *
 * Como a leitura cobrada cai de verdade:
 *
 * 1. **Watermark composto (`updatedAt` + docId)** — depois da primeira
 *    sincronização completa, o listener de cada coleção
 *    (`investments`/`investmentOperations`) ouve só
 *    `where('userId','==',uid) + orderBy('updatedAt') +
 *    orderBy(documentId()) + startAfter(cursor.updatedAt, cursor.docId)`.
 *    O cursor é o par (`updatedAt`, docId) do documento confirmado pelo
 *    servidor mais adiante nessa ordem, salvo por usuário/coleção junto
 *    do cache local. Sem folga/overlap: documento no mesmo instante do
 *    cursor mas com docId maior entra; o próprio documento do cursor e
 *    os anteriores no mesmo instante não são relidos a cada abertura.
 *    Reabrir a tela cobra só os documentos alterados desde o cursor
 *    (mínimo de 1 leitura por query), não a coleção inteira. Cursor
 *    legado salvo sem docId migra com `docId: ''`: `startAfter(ts, '')`
 *    relê uma única vez os documentos daquele instante exato (o cursor
 *    antigo já era o maior `updatedAt` menos 100 ms) e o avanço seguinte
 *    grava o par composto exato.
 *    É isto — e não o cache persistente do Firestore — que economiza
 *    na reabertura típica: pela regra de billing, listener desconectado
 *    por mais de 30 minutos é cobrado como query nova sobre o conjunto
 *    de resultados; com a query de watermark esse conjunto é só o que
 *    mudou. O cache persistente (IndexedDB, `src/firebase.ts`) continua
 *    útil para offline e para reconexões dentro de 30 minutos.
 * 2. **Cache local (localStorage)** — hidrata a tela instantaneamente e
 *    mantém a carteira visível, com aviso, se o listener falhar (ex.:
 *    cota `resource-exhausted`). Sozinho ele não reduz cobrança; quem
 *    reduz é a query de watermark sobre os dados que ele guarda.
 *
 * Deleções usam **tombstone**: excluir grava `deletedAt` +
 * `updatedAt: serverTimestamp()` em vez de apagar o documento, então a
 * exclusão feita em outro aparelho/API entra pela query de watermark e
 * remove o item do cache. Como rede de segurança (cliente antigo que
 * apaga de verdade ou grava sem `updatedAt`, relógio adulterado etc.),
 * há **reconciliação completa periódica** (a cada
 * `FULL_RECONCILIATION_INTERVAL_MS`) e **manual** (botão
 * "Sincronizar tudo" na tela): listener sem watermark, conjunto
 * autoritativo do servidor substitui o cache.
 *
 * Primeira vez / legado: sem cache ou cache v1 (sem cursor) =>
 * sincronização completa; o cursor nasce dela. Se a reconciliação
 * completa não encontra NENHUM documento com `updatedAt` são (coleção
 * só de legados, ou vazia), não há cursor para nascer — sem marca
 * explícita, toda abertura repetiria a sync completa para sempre.
 * Nesse caso persiste `cursorlessReconciled` e a abertura seguinte
 * ouve watermark desde o epoch (`startAfter(epoch, '')`): os legados já
 * cacheados ficam, e qualquer escrita atual (app com
 * `serverTimestamp()`, API v1) carimba `updatedAt` e entra por essa
 * query, avançando o cursor de verdade. O que escapar (legado
 * alterado/apagado sem `updatedAt` por cliente antigo) a
 * reconciliação periódica de 7 dias corrige, como nos demais casos.
 *
 * Cursor envenenado: `updatedAt` muito no futuro (relógio adulterado,
 * escrita via Admin SDK, que ignora as rules) NÃO avança o cursor além
 * do teto `agora + WATERMARK_MAX_FUTURE_SKEW_MS` — senão toda escrita
 * real seguinte ficaria atrás do cursor e invisível até a reconciliação.
 * O documento futuro é relido a cada abertura (1 leitura) até ser
 * reescrito com `updatedAt` são. Cursor salvo já futuro/corrompido
 * vira estado de erro/recuperação (`meta.corruption`): itens válidos
 * hidratam, mas a abertura força reconciliação completa, que RESETA
 * o cursor a partir do conjunto autoritativo (pode regredir ou virar
 * null se a coleção esvaziou) em vez de só avançar monotonicamente.
 *
 * Módulo puro: não importa Firebase nem acessa rede. O storage é
 * injetável para teste; no app é o `localStorage` do navegador.
 */

import {
  CORPORATE_KINDS,
  INCOME_KINDS,
  INVESTMENT_ADJUST_MODES,
  INVESTMENT_OPERATION_TYPES,
  INVESTMENT_TYPES,
  OPERATION_SOURCES,
  type Investment,
  type InvestmentOperation,
} from './investments';

export interface InvestmentCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type InvestmentCacheCollection = 'assets' | 'operations';

/**
 * Cursor de watermark composto: par (`updatedAt`, docId) mais adiante
 * confirmado pelo servidor, na ordem `orderBy('updatedAt') +
 * orderBy(documentId())` da query. `docId` é opcional só para ler
 * cursor legado persistido antes do cursor composto (migra para `''`,
 * ver cabeçalho); todo cursor produzido por `advanceWatermark` traz o
 * docId exato.
 */
export interface InvestmentWatermark {
  seconds: number;
  nanoseconds: number;
  docId?: string;
}

/** Documento confirmado pelo servidor candidato a avançar o cursor. */
export interface WatermarkDoc {
  id: string;
  updatedAt: unknown;
}

/**
 * Cache presente mas não confiável. Não é "sem cache": é estado de
 * erro/recuperação — a abertura força reconciliação completa e a tela
 * pode avisar, em vez de confiar silenciosamente num cursor podre ou
 * fingir que nunca houve cache.
 * - `invalid-payload`: JSON/versão/dono/savedAt ilegíveis (itens fora).
 * - `invalid-items`: algum item com forma inválida (coleção fora).
 * - `invalid-cursor`: cursor malformado ou sem reconciliação válida
 *   que o sustente (itens válidos hidratam, cursor cai para null).
 * - `future-cursor`: cursor além do teto anti-futuro (idem).
 */
export type InvestmentCacheCorruption =
  | 'invalid-payload'
  | 'invalid-items'
  | 'invalid-cursor'
  | 'future-cursor';

export interface InvestmentCollectionCacheMeta {
  /** Epoch ms da última persistência confirmada pelo servidor. */
  savedAt: number | null;
  cursor: InvestmentWatermark | null;
  /** Epoch ms da última reconciliação completa confirmada. */
  lastFullSyncAt: number | null;
  /**
   * A última reconciliação completa confirmada não achou nenhum
   * `updatedAt` são (só legados sem `updatedAt`, ou coleção vazia),
   * então `cursor` é null legitimamente — não é legado v1 nem cursor
   * perdido/corrompido. Com a reconciliação em dia, a abertura ouve
   * watermark desde o epoch em vez de repetir a sync completa.
   * Só vale com `cursor === null` e `lastFullSyncAt` válido.
   */
  cursorlessReconciled: boolean;
  /** Havia payload válido deste usuário/coleção no aparelho. */
  hasCache: boolean;
  /** Corrupção detectada na leitura; null = payload são ou ausente. */
  corruption: InvestmentCacheCorruption | null;
}

export interface LoadedInvestmentCache {
  assets: Investment[];
  operations: InvestmentOperation[];
  assetsMeta: InvestmentCollectionCacheMeta;
  operationsMeta: InvestmentCollectionCacheMeta;
  /** Atalhos de `assetsMeta.savedAt` / `operationsMeta.savedAt`. */
  assetsSavedAt: number | null;
  operationsSavedAt: number | null;
}

/**
 * Payload v2: itens + cursor + última reconciliação. A chave continua
 * `v1` para o payload antigo ser lido (hidrata a tela) e migrado na
 * primeira persistência; v1 não tem cursor, então força sync completa.
 */
const CACHE_PAYLOAD_VERSION = 2;
const KEY_PREFIX = 'vidi:investments-cache';
/**
 * Tetos de segurança do JSON gravado. O localStorage costuma limitar
 * ~5 MB por origem (compartilhado com os caches de cotações/índices);
 * acima disso preferimos descartar o cache a estourar a cota e quebrar
 * os outros caches. Vale teto por coleção E teto total das duas.
 * A carteira atual (47 ativos + ~1.140 operações) fica bem abaixo.
 */
export const MAX_CACHE_COLLECTION_CHARS = 3_000_000;
export const MAX_CACHE_TOTAL_CHARS = 4_000_000;
/** Reconciliação completa automática quando a última passa disto. */
export const FULL_RECONCILIATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Teto anti-futuro do cursor: `updatedAt` além de `agora + 5 min` é
 * tratado como envenenado e não avança (nem é aceito vindo do disco).
 * 5 min cobre o skew normal relógio do aparelho × servidor (o
 * `serverTimestamp()` é hora do servidor; as rules usam a mesma
 * tolerância contra `request.time`) sem deixar um `updatedAt` de
 * 2100 esconder todas as escritas reais seguintes.
 */
export const WATERMARK_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
/**
 * Cursor-sentinela da coleção reconciliada sem nenhum `updatedAt`
 * (só legados/vazia): a query vira `startAfter(epoch, '')`, que devolve
 * qualquer documento que ganhe `updatedAt` daqui em diante sem reler
 * os legados já cacheados. Não é cursor de verdade: nunca persiste
 * (o payload guarda `cursor: null` + `cursorlessReconciled`) e some
 * assim que um `updatedAt` são avança o cursor real.
 */
export const LEGACY_EPOCH_CURSOR: InvestmentWatermark = { seconds: 0, nanoseconds: 0, docId: '' };

export function investmentCacheKey(userId: string, collection: InvestmentCacheCollection): string {
  return `${KEY_PREFIX}:v1:${userId}:${collection}`;
}

/**
 * Flag de "cache limpo no logout" no próprio localStorage (compartilhado
 * entre abas): o flush de desmontagem de qualquer aba — inclusive outra
 * aba que só percebe o logout pelo `onAuthStateChanged` — consulta a
 * flag antes de gravar e não ressuscita o cache apagado. A flag sai na
 * próxima montagem da tela já logada (`resumeInvestmentCachePersist`).
 */
function clearedFlagKey(userId: string): string {
  return `${KEY_PREFIX}:cleared:${userId}`;
}

export function isInvestmentCachePersistSuppressed(
  storage: InvestmentCacheStorage | null,
  userId: string
): boolean {
  if (!storage || !userId) return false;
  try {
    return storage.getItem(clearedFlagKey(userId)) !== null;
  } catch {
    return false;
  }
}

/**
 * Logout: apaga o cache local de investimentos do usuário e arma a flag
 * que vence o flush de desmontagem. O IndexedDB do Firestore é limpo à
 * parte no logout do App (`src/services/logoutFlow.ts`; exige
 * `terminate()` + reload).
 */
export function clearInvestmentCache(
  storage: InvestmentCacheStorage | null,
  userId: string,
  now: number = Date.now()
): void {
  if (!storage || !userId) return;
  try {
    // Flag primeiro: se algo falhar no meio, nenhum flush regrava.
    storage.setItem(clearedFlagKey(userId), String(now));
  } catch {
    // Sem flag, ao menos tenta remover os dados abaixo.
  }
  for (const collection of ['assets', 'operations'] as const) {
    try {
      storage.removeItem?.(investmentCacheKey(userId, collection));
    } catch {
      // Storage indisponível: nada mais a fazer aqui.
    }
  }
}

/** Tela montada já logada: persistir volta a ser permitido. */
export function resumeInvestmentCachePersist(
  storage: InvestmentCacheStorage | null,
  userId: string
): void {
  if (!storage || !userId) return;
  try {
    storage.removeItem?.(clearedFlagKey(userId));
  } catch {
    // Se a flag não sair, o cache só não persiste nesta sessão.
  }
}

/** localStorage do navegador, ou null fora dele / se o acesso falhar. */
export function defaultInvestmentCacheStorage(): InvestmentCacheStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Serialização (Timestamp do Firestore não sobrevive ao JSON puro)
// ---------------------------------------------------------------------------

const TIMESTAMP_MARKER = '__vidiTimestamp';

interface TimestampLike {
  seconds: number;
  nanoseconds: number;
}

function timestampParts(value: unknown): TimestampLike | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    const seconds = Math.floor(ms / 1000);
    return { seconds, nanoseconds: (ms - seconds * 1000) * 1_000_000 };
  }
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  // Timestamp do SDK (web ou admin): tem toDate() e seconds/nanoseconds.
  // Detectar antes de recursar: os campos internos não são enumeráveis
  // da forma esperada e o JSON puro perderia a data.
  if (
    typeof obj.toDate === 'function' &&
    typeof obj.seconds === 'number' &&
    typeof obj.nanoseconds === 'number'
  ) {
    return { seconds: obj.seconds, nanoseconds: obj.nanoseconds };
  }
  if (typeof obj._seconds === 'number' && typeof obj._nanoseconds === 'number') {
    return { seconds: obj._seconds, nanoseconds: obj._nanoseconds };
  }
  // Forma já revivida do cache ({seconds, nanoseconds} e nada mais):
  // regrava como Timestamp para o round-trip ser estável.
  const keys = Object.keys(obj);
  if (
    keys.length === 2 &&
    typeof obj.seconds === 'number' &&
    typeof obj.nanoseconds === 'number'
  ) {
    return { seconds: obj.seconds, nanoseconds: obj.nanoseconds };
  }
  return null;
}

/** Converte um valor (com Timestamps/Dates aninhados) em JSON seguro. */
export function encodeCacheValue(value: unknown): unknown {
  const ts = timestampParts(value);
  if (ts) return { [TIMESTAMP_MARKER]: [ts.seconds, ts.nanoseconds] };
  if (Array.isArray(value)) return value.map((item) => encodeCacheValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = encodeCacheValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * Inverso de `encodeCacheValue`. Timestamp volta como
 * `{ seconds, nanoseconds }` puro — formato que `toDate()` de
 * `services/investments` já entende, sem precisar do SDK aqui.
 */
export function decodeCacheValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeCacheValue(item));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const marker = obj[TIMESTAMP_MARKER];
    if (
      Object.keys(obj).length === 1 &&
      Array.isArray(marker) &&
      typeof marker[0] === 'number' &&
      typeof marker[1] === 'number'
    ) {
      return { seconds: marker[0], nanoseconds: marker[1] };
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      out[key] = decodeCacheValue(entry);
    }
    return out;
  }
  return value;
}

/** Stringify estável (chaves ordenadas) para comparar documentos. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Igualdade profunda entre dois documentos, normalizando Timestamp/Date/
 * forma revivida do cache para a mesma representação. É o que permite
 * reaproveitar a referência do objeto em memória quando o snapshot traz
 * um documento idêntico ao já exibido (ex.: snapshot do IndexedDB logo
 * após hidratar do localStorage).
 */
export function cacheValuesEqual(a: unknown, b: unknown): boolean {
  return stableStringify(encodeCacheValue(a)) === stableStringify(encodeCacheValue(b));
}

// ---------------------------------------------------------------------------
// Watermark
// ---------------------------------------------------------------------------

/**
 * docId aceitável num cursor: `''` é o piso de migração/epoch (qualquer
 * id real é maior); id real segue as regras do Firestore (sem `/`, sem
 * ser `.`/`..`, sem o padrão reservado `__.*__`, até 1.500 bytes).
 * Ausente (`undefined`) é cursor legado pré-composto, não corrupção.
 */
function isValidCursorDocId(value: unknown): value is string | undefined {
  if (value === undefined || value === '') return true;
  if (typeof value !== 'string') return false;
  if (value === '.' || value === '..' || value.includes('/')) return false;
  if (/^__.*__$/.test(value)) return false;
  return new TextEncoder().encode(value).length <= 1500;
}

function isValidWatermark(value: unknown): value is InvestmentWatermark {
  if (!value || typeof value !== 'object') return false;
  const wm = value as Record<string, unknown>;
  return (
    typeof wm.seconds === 'number' &&
    Number.isInteger(wm.seconds) &&
    typeof wm.nanoseconds === 'number' &&
    Number.isInteger(wm.nanoseconds) &&
    wm.nanoseconds >= 0 &&
    wm.nanoseconds < 1_000_000_000 &&
    isValidCursorDocId(wm.docId)
  );
}

/**
 * Cursor aceitável: forma válida, depois do epoch e dentro da faixa
 * de Timestamp do Firestore. Cursor negativo/zero ou absurdo é
 * corrupção, não watermark (o `startAfter` leria tudo ou nada).
 */
export function isValidWatermarkCursor(value: unknown): value is InvestmentWatermark {
  return (
    isValidWatermark(value) &&
    value.seconds >= 0 &&
    value.seconds <= 253_402_300_799 &&
    (value.seconds > 0 || value.nanoseconds > 0)
  );
}

const isValidCursorWatermark = isValidWatermarkCursor;

/**
 * Forma canônica do cursor: docId sempre presente (`''` quando o
 * cursor legado não tinha). Null para forma inválida/epoch — epoch é
 * sentinela em memória, nunca cursor persistido.
 */
export function normalizeWatermarkCursor(
  value: unknown
): InvestmentWatermark | null {
  if (!isValidWatermarkCursor(value)) return null;
  return { seconds: value.seconds, nanoseconds: value.nanoseconds, docId: value.docId ?? '' };
}

/** Sentinela de legado reconciliado sem `updatedAt` (ver constante). */
export function isLegacyEpochCursor(
  value: InvestmentWatermark | null | undefined
): value is InvestmentWatermark {
  return Boolean(
    value &&
      value.seconds === 0 &&
      value.nanoseconds === 0 &&
      (value.docId === undefined || value.docId === '')
  );
}

export function watermarkToMs(wm: InvestmentWatermark): number {
  return wm.seconds * 1000 + wm.nanoseconds / 1_000_000;
}

/** Cursor/candidato além do teto anti-futuro para o `now` dado. */
export function isFutureWatermark(
  wm: InvestmentWatermark,
  now: number = Date.now(),
  maxFutureSkewMs: number = WATERMARK_MAX_FUTURE_SKEW_MS
): boolean {
  return watermarkToMs(wm) > now + maxFutureSkewMs;
}

/**
 * `updatedAt` (Timestamp/Date/forma do cache/ISO) -> parte temporal do
 * watermark (docId `''`), ou null. Para cursor de documento, ver
 * `watermarkFromDoc`.
 */
export function watermarkFromValue(value: unknown): InvestmentWatermark | null {
  const parts = timestampParts(value);
  if (parts && isValidWatermark(parts)) return { ...parts, docId: '' };
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (Number.isFinite(ms)) return watermarkFromValue(new Date(ms));
  }
  return null;
}

/** Par composto (`updatedAt`, docId) de um documento, ou null. */
export function watermarkFromDoc(doc: WatermarkDoc): InvestmentWatermark | null {
  if (!doc || !isValidCursorDocId(doc.id) || !doc.id) return null;
  const wm = watermarkFromValue(doc.updatedAt);
  return wm ? { ...wm, docId: doc.id } : null;
}

/**
 * Ordem de docId do Firestore é por bytes UTF-8 do id; comparar por
 * code unit UTF-16 divergiria em id com caractere fora do BMP/acentuado
 * e o cursor poderia pular/relêr documento no mesmo instante.
 */
function compareDocIds(a: string, b: string): number {
  if (a === b) return 0;
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const length = Math.min(bytesA.length, bytesB.length);
  for (let i = 0; i < length; i++) {
    if (bytesA[i] !== bytesB[i]) return bytesA[i] < bytesB[i] ? -1 : 1;
  }
  return bytesA.length < bytesB.length ? -1 : 1;
}

export function compareWatermarks(
  a: InvestmentWatermark,
  b: InvestmentWatermark
): number {
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  if (a.nanoseconds !== b.nanoseconds) return a.nanoseconds < b.nanoseconds ? -1 : 1;
  return compareDocIds(a.docId ?? '', b.docId ?? '');
}

export function watermarksEqual(
  a: InvestmentWatermark | null,
  b: InvestmentWatermark | null
): boolean {
  if (a === null || b === null) return a === b;
  return compareWatermarks(a, b) === 0;
}

export interface AdvanceWatermarkOptions {
  /** Epoch ms de referência do teto anti-futuro (injetável p/ teste). */
  now?: number;
  maxFutureSkewMs?: number;
  /**
   * Reconciliação completa: `docs` é o conjunto AUTORITATIVO inteiro,
   * então o cursor é resetado a partir dele — pode regredir (documento
   * mais adiante apagado de verdade, cursor envenenado) ou virar null
   * (coleção vazia/sem `updatedAt` são). Sem reset, o avanço é
   * monotônico sobre o subconjunto que a query de watermark devolveu.
   */
  reset?: boolean;
}

/** Par composto são mais adiante (válido, > epoch, dentro do teto) ou null. */
function maxSaneWatermark(
  docs: readonly WatermarkDoc[],
  now: number,
  maxFutureSkewMs: number
): InvestmentWatermark | null {
  let max: InvestmentWatermark | null = null;
  for (const doc of docs) {
    const wm = watermarkFromDoc(doc);
    if (!wm || !isValidCursorWatermark(wm)) continue;
    // Futuro além do teto: ignora o candidato em vez de clampar —
    // clampar para agora+skew esconderia escritas reais dos próximos
    // minutos; ignorar só relê esse documento a cada abertura.
    if (isFutureWatermark(wm, now, maxFutureSkewMs)) continue;
    if (!max || compareWatermarks(wm, max) > 0) max = wm;
  }
  return max;
}

/**
 * Avança o cursor composto a partir dos documentos de um snapshot
 * confirmado pelo servidor (quem chama garante isso; snapshot de
 * cache/pendente nunca avança). Sem folga: o cursor é exatamente o par
 * (`updatedAt`, docId) mais adiante, e o `startAfter` da próxima
 * abertura exclui esse documento e todos os anteriores — inclusive os
 * do mesmo instante com docId menor — sem esconder documento do mesmo
 * instante com docId maior gravado depois. Sem candidato mais adiante
 * que o cursor atual, devolve o próprio cursor (normalizado) — é o que
 * torna a abertura sem mudanças estável e sem releitura.
 *
 * Teto anti-futuro: candidato além de `now + skew` não avança nada.
 * Cursor atual já envenenado (futuro/malformado) perde o piso
 * monotônico: sem candidato são, o resultado é null — sinal de
 * recuperação que força sync completa na próxima abertura, em vez de
 * persistir o veneno. Com `reset: true` (reconciliação completa) o
 * piso é sempre ignorado; ver `resetWatermarkForReconciliation`.
 */
export function advanceWatermark(
  cursor: InvestmentWatermark | null,
  docs: readonly WatermarkDoc[],
  options: AdvanceWatermarkOptions = {}
): InvestmentWatermark | null {
  const now = options.now ?? Date.now();
  const maxFutureSkewMs = options.maxFutureSkewMs ?? WATERMARK_MAX_FUTURE_SKEW_MS;
  const max = maxSaneWatermark(docs, now, maxFutureSkewMs);
  if (options.reset) return max;
  const floor =
    cursor && isLegacyEpochCursor(cursor)
      ? LEGACY_EPOCH_CURSOR
      : cursor &&
          isValidCursorWatermark(cursor) &&
          !isFutureWatermark(cursor, now, maxFutureSkewMs)
        ? normalizeWatermarkCursor(cursor)
        : null;
  if (!max) return floor;
  if (floor && compareWatermarks(max, floor) <= 0) return floor;
  return max;
}

/**
 * Cursor ao fim de uma reconciliação completa confirmada: reset a
 * partir do conjunto autoritativo, sem piso do cursor anterior.
 * É o que cura cursor envenenado/futuro e coleção que esvaziou.
 */
export function resetWatermarkForReconciliation(
  docs: readonly WatermarkDoc[],
  options: Omit<AdvanceWatermarkOptions, 'reset'> = {}
): InvestmentWatermark | null {
  return advanceWatermark(null, docs, { ...options, reset: true });
}

export type InvestmentSyncMode = 'full' | 'watermark';

export interface InvestmentSyncPlan {
  mode: InvestmentSyncMode;
  reason:
    | 'no-cache'
    | 'legacy-no-cursor'
    | 'legacy-no-updated-at'
    | 'periodic'
    | 'manual'
    | 'watermark'
    | 'corrupt-cache'
    | 'corrupt-cursor';
  cursor: InvestmentWatermark | null;
}

/**
 * Decide como ouvir a coleção nesta abertura:
 * - cache corrompido (payload/itens) ou cursor corrompido/futuro =>
 *   completa de recuperação, sem confiar no cursor salvo;
 * - sem cache válido, cache legado sem cursor (v1 ou cursor perdido
 *   sem marca de reconciliação) ou reconciliação vencida (7 dias) /
 *   pedida manualmente => completa;
 * - reconciliada sem nenhum `updatedAt` (`cursorlessReconciled`) e
 *   reconciliação em dia => watermark desde o epoch: legado já
 *   cacheado não força sync completa a cada abertura, e documento
 *   que ganhar `updatedAt` entra pela query;
 * - com cursor são e reconciliação em dia => só depois do par
 *   composto (`updatedAt`, docId) do cursor (`startAfter`).
 * O cursor é revalidado aqui (não só na leitura do disco) para meta
 * montada em memória com cursor envenenado também cair em recuperação.
 * O epoch sentinela em memória não é corrupção.
 */
export function planInvestmentSync(
  meta: InvestmentCollectionCacheMeta,
  options: { now?: number; forceFull?: boolean } = {}
): InvestmentSyncPlan {
  const now = options.now ?? Date.now();
  if (meta.corruption === 'invalid-payload' || meta.corruption === 'invalid-items') {
    return { mode: 'full', reason: 'corrupt-cache', cursor: null };
  }
  if (meta.corruption === 'invalid-cursor' || meta.corruption === 'future-cursor') {
    return { mode: 'full', reason: 'corrupt-cursor', cursor: null };
  }
  if (
    meta.cursor &&
    !isLegacyEpochCursor(meta.cursor) &&
    (!isValidCursorWatermark(meta.cursor) || isFutureWatermark(meta.cursor, now))
  ) {
    return { mode: 'full', reason: 'corrupt-cursor', cursor: null };
  }
  if (options.forceFull)
    return { mode: 'full', reason: 'manual', cursor: normalizeWatermarkCursor(meta.cursor) };
  if (!meta.hasCache) return { mode: 'full', reason: 'no-cache', cursor: null };
  const reconciliationDue =
    meta.lastFullSyncAt === null ||
    // Reconciliação "no futuro" nunca venceria: meta podre, refaz.
    meta.lastFullSyncAt > now + WATERMARK_MAX_FUTURE_SKEW_MS ||
    now - meta.lastFullSyncAt >= FULL_RECONCILIATION_INTERVAL_MS;
  if (!meta.cursor || isLegacyEpochCursor(meta.cursor)) {
    if (meta.cursorlessReconciled && meta.lastFullSyncAt !== null) {
      return reconciliationDue
        ? { mode: 'full', reason: 'periodic', cursor: null }
        : { mode: 'watermark', reason: 'legacy-no-updated-at', cursor: LEGACY_EPOCH_CURSOR };
    }
    return { mode: 'full', reason: 'legacy-no-cursor', cursor: null };
  }
  if (reconciliationDue) {
    return { mode: 'full', reason: 'periodic', cursor: normalizeWatermarkCursor(meta.cursor) };
  }
  return { mode: 'watermark', reason: 'watermark', cursor: normalizeWatermarkCursor(meta.cursor) };
}

/** Documento excluído (tombstone): fora da tela/cache, mas avança cursor. */
export function isInvestmentTombstone(data: Record<string, unknown>): boolean {
  return data.deletedAt !== undefined && data.deletedAt !== null;
}

// ---------------------------------------------------------------------------
// Validação de forma da hidratação
// ---------------------------------------------------------------------------

// Conjuntos derivados das constantes de `investments` (fonte única):
// tipo fora daqui a tela não sabe renderizar — inclusive 'crypto'/'other',
// que as rules ainda aceitam por legado mas o modelo do app não tem.
const ASSET_TYPES = new Set<string>(INVESTMENT_TYPES);
const OPERATION_TYPES = new Set<string>(INVESTMENT_OPERATION_TYPES);
const CORPORATE_KIND_SET = new Set<string>(CORPORATE_KINDS);
const INCOME_KIND_SET = new Set<string>(INCOME_KINDS);
const ADJUST_MODE_SET = new Set<string>(INVESTMENT_ADJUST_MODES);
const OPERATION_SOURCE_SET = new Set<string>(OPERATION_SOURCES);
const DERIVATIVE_KIND_SET = new Set(['option']);
const DERIVATIVE_SIDE_SET = new Set(['buy', 'sell']);
const OPTION_TYPE_SET = new Set(['call', 'put']);
/** Mesmo formato das rules/motor de derivativos (raiz pode ter dígito). */
const OPTION_CODE_RE = /^[A-Z][A-Z0-9]{3}[A-X][0-9]{1,3}(W[1245])?E?$/;
const DERIVATIVE_FIELDS = [
  'derivativeKind',
  'derivativeCode',
  'derivativeSide',
  'optionType',
  'derivativeExpiry',
  'derivativeUnderlying',
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isOptionalEnum(value: unknown, allowed: ReadonlySet<string>): boolean {
  return value === undefined || value === null || (typeof value === 'string' && allowed.has(value));
}

function isNullOrAbsent(record: Record<string, unknown>, field: string): boolean {
  return record[field] === undefined || record[field] === null;
}

/** YYYY-MM-DD de verdade (mês/dia existentes), não só o formato. */
function isIsoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function isTimestampLike(value: unknown): boolean {
  return watermarkFromValue(value) !== null;
}

function isOptionalTimestamp(value: unknown): boolean {
  return value === undefined || value === null || isTimestampLike(value);
}

/**
 * Derivativo hidratado precisa ser consistente como nas rules: código
 * de opção válido, call/put batendo com a letra do mês (A-L call,
 * M-X put), base = raiz do código, vencimento ISO e valores > 0 com
 * amount ~ quantidade × prêmio. Fora de `type='derivative'`, campo de
 * derivativo presente é dado podre (a escrita atual anula todos); a
 * flag de exercício só vale em compra/venda com código válido.
 */
function isValidCachedDerivativeFields(op: Record<string, unknown>): boolean {
  if (op.type !== 'derivative') {
    if (!DERIVATIVE_FIELDS.every((field) => isNullOrAbsent(op, field))) return false;
    return (
      isNullOrAbsent(op, 'derivativeExerciseCode') ||
      ((op.type === 'buy' || op.type === 'sell') &&
        typeof op.derivativeExerciseCode === 'string' &&
        OPTION_CODE_RE.test(op.derivativeExerciseCode))
    );
  }
  if (!isNullOrAbsent(op, 'derivativeExerciseCode')) return false;
  if (typeof op.derivativeKind !== 'string' || !DERIVATIVE_KIND_SET.has(op.derivativeKind)) {
    return false;
  }
  if (typeof op.derivativeCode !== 'string' || !OPTION_CODE_RE.test(op.derivativeCode)) {
    return false;
  }
  if (typeof op.derivativeSide !== 'string' || !DERIVATIVE_SIDE_SET.has(op.derivativeSide)) {
    return false;
  }
  if (typeof op.optionType !== 'string' || !OPTION_TYPE_SET.has(op.optionType)) return false;
  const monthLetter = op.derivativeCode[4];
  if (op.optionType === 'call' && !(monthLetter >= 'A' && monthLetter <= 'L')) return false;
  if (op.optionType === 'put' && !(monthLetter >= 'M' && monthLetter <= 'X')) return false;
  if (
    typeof op.derivativeUnderlying !== 'string' ||
    !/^[A-Z][A-Z0-9]{3}$/.test(op.derivativeUnderlying) ||
    !op.derivativeCode.startsWith(op.derivativeUnderlying)
  ) {
    return false;
  }
  if (!isIsoDay(op.derivativeExpiry)) return false;
  if (!isFiniteNumber(op.quantity) || op.quantity <= 0) return false;
  if (!isFiniteNumber(op.unitPrice) || op.unitPrice <= 0) return false;
  if (!isFiniteNumber(op.amount) || op.amount <= 0) return false;
  const expected = op.quantity * op.unitPrice;
  const tolerance = op.amount * 0.01 + 0.02;
  return Math.abs(op.amount - expected) <= tolerance;
}

/**
 * Forma mínima para um ativo hidratado ser confiável. Cache parcial ou
 * adulterado é pior que cache nenhum: com watermark, o documento que
 * falta nunca seria buscado. Por isso qualquer item inválido descarta
 * a coleção inteira (sync completa) em vez de filtrar item a item.
 */
export function isValidCachedAsset(item: unknown, userId: string): item is Investment {
  if (!item || typeof item !== 'object') return false;
  const asset = item as Record<string, unknown>;
  return (
    typeof asset.id === 'string' &&
    asset.id.length > 0 &&
    asset.userId === userId &&
    typeof asset.name === 'string' &&
    asset.name.length > 0 &&
    typeof asset.type === 'string' &&
    ASSET_TYPES.has(asset.type) &&
    isOptionalString(asset.ticker) &&
    isOptionalString(asset.nickname) &&
    isOptionalString(asset.fundCnpj) &&
    isOptionalString(asset.fundSubclass) &&
    isOptionalString(asset.notes) &&
    isOptionalFiniteNumber(asset.manualValue) &&
    (asset.fixedIncome === undefined ||
      asset.fixedIncome === null ||
      (typeof asset.fixedIncome === 'object' && !Array.isArray(asset.fixedIncome))) &&
    (asset.tesouro === undefined ||
      asset.tesouro === null ||
      (typeof asset.tesouro === 'object' && !Array.isArray(asset.tesouro))) &&
    isOptionalTimestamp(asset.manualValueAt) &&
    isOptionalTimestamp(asset.createdAt) &&
    isOptionalTimestamp(asset.updatedAt) &&
    // Tombstone nunca é persistido; se apareceu, o payload não é nosso.
    (asset.deletedAt === undefined || asset.deletedAt === null)
  );
}

export function isValidCachedOperation(
  item: unknown,
  userId: string
): item is InvestmentOperation {
  if (!item || typeof item !== 'object') return false;
  const op = item as Record<string, unknown>;
  return (
    typeof op.id === 'string' &&
    op.id.length > 0 &&
    op.userId === userId &&
    typeof op.investmentId === 'string' &&
    op.investmentId.length > 0 &&
    typeof op.type === 'string' &&
    OPERATION_TYPES.has(op.type) &&
    isTimestampLike(op.date) &&
    isNonNegativeNumber(op.quantity) &&
    isNonNegativeNumber(op.unitPrice) &&
    isNonNegativeNumber(op.amount) &&
    // Enums presentes precisam ser conhecidos (rótulo/cálculo quebram
    // com valor estranho); ausentes seguem válidos por legado — ex.:
    // corporate antigo sem corporateKind conta como delta positivo.
    isOptionalEnum(op.corporateKind, CORPORATE_KIND_SET) &&
    isOptionalEnum(op.incomeKind, INCOME_KIND_SET) &&
    isOptionalEnum(op.adjustMode, ADJUST_MODE_SET) &&
    isOptionalEnum(op.source, OPERATION_SOURCE_SET) &&
    // Corretora: id válido só em compra/venda/opção; resto é dado podre.
    (isNullOrAbsent(op, 'brokerId') ||
      ((op.type === 'buy' || op.type === 'sell' || op.type === 'derivative') &&
        typeof op.brokerId === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(op.brokerId))) &&
    isValidCachedDerivativeFields(op) &&
    isOptionalString(op.externalId) &&
    (op.quotaDate === undefined || op.quotaDate === null || isIsoDay(op.quotaDate)) &&
    isOptionalFiniteNumber(op.contractedRate) &&
    isOptionalFiniteNumber(op.correctionValue) &&
    isOptionalFiniteNumber(op.correctionQuantity) &&
    isOptionalTimestamp(op.createdAt) &&
    isOptionalTimestamp(op.updatedAt) &&
    (op.deletedAt === undefined || op.deletedAt === null)
  );
}

// ---------------------------------------------------------------------------
// Leitura/gravação do cache por usuário
// ---------------------------------------------------------------------------

interface CachePayload {
  version: number;
  userId: string;
  savedAt: number;
  cursor?: InvestmentWatermark | null;
  lastFullSyncAt?: number | null;
  /** Reconciliada sem nenhum `updatedAt` são (ver meta). */
  cursorlessReconciled?: boolean;
  items: unknown[];
}

const EMPTY_META: InvestmentCollectionCacheMeta = {
  savedAt: null,
  cursor: null,
  lastFullSyncAt: null,
  cursorlessReconciled: false,
  hasCache: false,
  corruption: null,
};

function corruptMeta(corruption: InvestmentCacheCorruption): InvestmentCollectionCacheMeta {
  return { ...EMPTY_META, corruption };
}

function loadCollection<T extends { id: string; userId: string }>(
  storage: InvestmentCacheStorage | null,
  userId: string,
  collection: InvestmentCacheCollection,
  validate: (item: unknown, userId: string) => item is T,
  now: number
): { items: T[]; meta: InvestmentCollectionCacheMeta } {
  if (!storage || !userId) return { items: [], meta: EMPTY_META };
  let raw: string | null;
  try {
    raw = storage.getItem(investmentCacheKey(userId, collection));
  } catch {
    // Storage indisponível não é corrupção do payload: sem cache.
    return { items: [], meta: EMPTY_META };
  }
  if (!raw) return { items: [], meta: EMPTY_META };
  let parsed: Partial<CachePayload> | null;
  try {
    parsed = JSON.parse(raw) as Partial<CachePayload> | null;
  } catch {
    return { items: [], meta: corruptMeta('invalid-payload') };
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed.version !== 1 && parsed.version !== CACHE_PAYLOAD_VERSION) ||
    parsed.userId !== userId ||
    !Array.isArray(parsed.items) ||
    parsed.items.length > 100_000 ||
    !isFiniteNumber(parsed.savedAt) ||
    parsed.savedAt <= 0
  ) {
    return { items: [], meta: corruptMeta('invalid-payload') };
  }
  const items: T[] = [];
  const seenIds = new Set<string>();
  for (const rawItem of parsed.items) {
    const item = decodeCacheValue(rawItem);
    if (!validate(item, userId) || seenIds.has(item.id)) {
      return { items: [], meta: corruptMeta('invalid-items') };
    }
    seenIds.add(item.id);
    items.push(item);
  }
  if (parsed.version === 1) {
    // Legado sem cursor: hidrata e força sync completa, sem corrupção.
    return {
      items,
      meta: {
        savedAt: parsed.savedAt,
        cursor: null,
        lastFullSyncAt: null,
        cursorlessReconciled: false,
        hasCache: true,
        corruption: null,
      },
    };
  }
  const lastFullSyncAt =
    isFiniteNumber(parsed.lastFullSyncAt) &&
    parsed.lastFullSyncAt > 0 &&
    parsed.lastFullSyncAt <= now + WATERMARK_MAX_FUTURE_SKEW_MS
      ? parsed.lastFullSyncAt
      : null;
  // Daqui em diante os itens são válidos e hidratam; o que pode estar
  // podre é só o cursor/meta — cai para null e a abertura reconcilia
  // completo (recuperação), com a corrupção registrada no meta.
  let cursor: InvestmentWatermark | null = null;
  let corruption: InvestmentCacheCorruption | null = null;
  if (parsed.cursor !== null && parsed.cursor !== undefined) {
    if (!isValidCursorWatermark(parsed.cursor)) {
      corruption = 'invalid-cursor';
    } else if (isFutureWatermark(parsed.cursor, now)) {
      corruption = 'future-cursor';
    } else if (lastFullSyncAt === null) {
      // Cursor sem reconciliação válida que o sustente não é confiável.
      corruption = 'invalid-cursor';
    } else {
      // Legado sem docId migra para docId '' (ver cabeçalho).
      cursor = normalizeWatermarkCursor(parsed.cursor);
    }
  } else if (parsed.lastFullSyncAt !== null && parsed.lastFullSyncAt !== undefined && lastFullSyncAt === null) {
    corruption = 'invalid-cursor';
  }
  return {
    items,
    meta: {
      savedAt: parsed.savedAt,
      cursor,
      lastFullSyncAt: corruption ? null : lastFullSyncAt,
      // A marca só vale no estado que ela descreve: sem cursor, com
      // reconciliação válida e sem corrupção. Fora disso é ignorada
      // (cursor real manda; corrupção força recuperação).
      cursorlessReconciled:
        parsed.cursorlessReconciled === true &&
        cursor === null &&
        lastFullSyncAt !== null &&
        corruption === null,
      hasCache: true,
      corruption,
    },
  };
}

/**
 * Hidrata ativos e operações salvos deste usuário (vazio se não
 * houver). `now` é a referência do teto anti-futuro do cursor.
 */
export function loadInvestmentCache(
  storage: InvestmentCacheStorage | null,
  userId: string,
  options: { now?: number } = {}
): LoadedInvestmentCache {
  const now = options.now ?? Date.now();
  const assets = loadCollection<Investment>(storage, userId, 'assets', isValidCachedAsset, now);
  const operations = loadCollection<InvestmentOperation>(
    storage,
    userId,
    'operations',
    isValidCachedOperation,
    now
  );
  return {
    assets: assets.items,
    operations: operations.items,
    assetsMeta: assets.meta,
    operationsMeta: operations.meta,
    assetsSavedAt: assets.meta.savedAt,
    operationsSavedAt: operations.meta.savedAt,
  };
}

export interface SaveInvestmentCacheOptions {
  cursor: InvestmentWatermark | null;
  lastFullSyncAt: number | null;
  /**
   * Reconciliação completa confirmada sem nenhum `updatedAt` são:
   * persiste a marca para a próxima abertura ir de watermark-epoch
   * em vez de repetir a sync completa. Ignorado se houver cursor
   * real ou reconciliação inválida.
   */
  cursorlessReconciled?: boolean;
  /** Injetáveis para teste; padrão são os tetos do módulo. */
  maxCollectionChars?: number;
  maxTotalChars?: number;
}

/**
 * Persiste uma coleção do usuário com cursor/reconciliação. Retorna
 * false (sem lançar) se o storage estiver indisponível/cheio ou os
 * tetos estourarem — cache é otimização, nunca pode quebrar a tela.
 * Em qualquer falha de persistência o cache velho da coleção é
 * REMOVIDO: manter itens/cursor antigos faria a próxima abertura
 * confiar num watermark que já não corresponde aos dados salvos.
 * Com a flag de logout armada, não grava nem remove nada.
 */
export function saveInvestmentCacheCollection(
  storage: InvestmentCacheStorage | null,
  userId: string,
  collection: InvestmentCacheCollection,
  items: readonly { id: string; userId: string }[],
  options: SaveInvestmentCacheOptions,
  now: number = Date.now()
): boolean {
  if (!storage || !userId) return false;
  if (isInvestmentCachePersistSuppressed(storage, userId)) return false;
  const key = investmentCacheKey(userId, collection);
  const discardOldCache = () => {
    try {
      storage.removeItem?.(key);
    } catch {
      // Nada mais a fazer; a próxima sync completa se o payload sumir
      // ou o cursor não bater com os itens.
    }
  };
  try {
    // Nunca persistir cursor envenenado: futuro/malformado (ou sem
    // reconciliação válida) grava como null — itens hidratam na
    // próxima abertura, mas ela reconcilia completo e reseta o cursor.
    const lastFullSyncAt =
      isFiniteNumber(options.lastFullSyncAt) &&
      options.lastFullSyncAt > 0 &&
      options.lastFullSyncAt <= now + WATERMARK_MAX_FUTURE_SKEW_MS
        ? options.lastFullSyncAt
        : null;
    const cursor =
      options.cursor &&
      isValidCursorWatermark(options.cursor) &&
      !isFutureWatermark(options.cursor, now) &&
      lastFullSyncAt !== null
        ? normalizeWatermarkCursor(options.cursor)
        : null;
    const payload: CachePayload = {
      version: CACHE_PAYLOAD_VERSION,
      userId,
      savedAt: now,
      cursor,
      lastFullSyncAt,
      // Epoch sentinela/marca só persistem como marca + cursor null;
      // cursor envenenado saneado para null SEM a marca continua
      // forçando sync completa na próxima abertura.
      ...(options.cursorlessReconciled && cursor === null && lastFullSyncAt !== null
        ? { cursorlessReconciled: true }
        : {}),
      items: items.map((item) => encodeCacheValue(item)),
    };
    const raw = JSON.stringify(payload);
    const maxCollection = options.maxCollectionChars ?? MAX_CACHE_COLLECTION_CHARS;
    const maxTotal = options.maxTotalChars ?? MAX_CACHE_TOTAL_CHARS;
    if (raw.length > maxCollection) {
      discardOldCache();
      return false;
    }
    const otherCollection: InvestmentCacheCollection =
      collection === 'assets' ? 'operations' : 'assets';
    const otherRaw = storage.getItem(investmentCacheKey(userId, otherCollection));
    if (raw.length + (otherRaw?.length ?? 0) > maxTotal) {
      discardOldCache();
      return false;
    }
    storage.setItem(key, raw);
    return true;
  } catch {
    discardOldCache();
    return false;
  }
}

// ---------------------------------------------------------------------------
// Aplicação incremental de snapshots
// ---------------------------------------------------------------------------

export interface InvestmentDocChange {
  type: 'added' | 'modified' | 'removed';
  id: string;
  /** Dados do documento (sem o id); ausente em 'removed'. */
  data?: Record<string, unknown>;
}

export interface InvestmentDoc {
  id: string;
  data: Record<string, unknown>;
}

function docToItem<T extends { id: string }>(doc: InvestmentDoc): T {
  return { ...doc.data, id: doc.id } as T;
}

/**
 * Aplica `snapshot.docChanges()` sobre o estado atual:
 * - added: entra no fim; se o id já existe (snapshot inicial após
 *   hidratar do cache traz tudo como 'added'), substitui no lugar;
 * - modified: substitui no lugar, preservando a ordem;
 * - removed e tombstone (`deletedAt`): sai da lista.
 * Documento com conteúdo idêntico ao atual mantém a referência antiga,
 * e se nada mudou de fato a própria lista atual é devolvida (mesma
 * referência) para o React não re-renderizar à toa.
 */
export function applyInvestmentDocChanges<T extends { id: string }>(
  current: readonly T[],
  changes: readonly InvestmentDocChange[]
): T[] {
  if (changes.length === 0) return current as T[];
  const indexById = new Map<string, number>();
  current.forEach((item, index) => indexById.set(item.id, index));
  const next: (T | null)[] = [...current];
  let changed = false;

  for (const change of changes) {
    const existingIndex = indexById.get(change.id);
    const isRemoval =
      change.type === 'removed' || (change.data !== undefined && isInvestmentTombstone(change.data));
    if (isRemoval) {
      if (existingIndex !== undefined && next[existingIndex] !== null) {
        next[existingIndex] = null;
        indexById.delete(change.id);
        changed = true;
      }
      continue;
    }
    if (!change.data) continue;
    const item = docToItem<T>({ id: change.id, data: change.data });
    if (existingIndex !== undefined && next[existingIndex] !== null) {
      if (!cacheValuesEqual(next[existingIndex], item)) {
        next[existingIndex] = item;
        changed = true;
      }
    } else {
      indexById.set(change.id, next.length);
      next.push(item);
      changed = true;
    }
  }

  if (!changed) return current as T[];
  return next.filter((item): item is T => item !== null);
}

/**
 * Reconcilia o estado com o conjunto autoritativo de uma sincronização
 * completa confirmada pelo servidor: documento ausente (apagado de
 * verdade por cliente antigo) e tombstone saem; idênticos reaproveitam
 * a referência atual.
 */
export function reconcileInvestmentSnapshot<T extends { id: string }>(
  current: readonly T[],
  docs: readonly InvestmentDoc[]
): T[] {
  const liveDocs = docs.filter((doc) => !isInvestmentTombstone(doc.data));
  const currentById = new Map<string, T>();
  for (const item of current) currentById.set(item.id, item);
  let identical = liveDocs.length === current.length;
  const next = liveDocs.map((doc, index) => {
    const item = docToItem<T>(doc);
    const existing = currentById.get(doc.id);
    if (existing && cacheValuesEqual(existing, item)) {
      if (current[index] !== existing) identical = false;
      return existing;
    }
    identical = false;
    return item;
  });
  return identical ? (current as T[]) : next;
}

// ---------------------------------------------------------------------------
// Máquina de estados da sincronização (cota mantém o cache na tela)
// ---------------------------------------------------------------------------

export type InvestmentSyncErrorKind = 'quota' | 'offline' | 'index' | 'corrupt-cache' | 'other';

export interface InvestmentSyncState {
  status: 'syncing' | 'synced' | 'error';
  mode: InvestmentSyncMode;
  errorKind: InvestmentSyncErrorKind | null;
  /** Última confirmação do servidor (epoch ms); null = nunca nesta cópia. */
  savedAt: number | null;
  /**
   * Query de watermark já falhou por índice ausente e a coleção caiu
   * para sync completa. Só limpa quando um listener de watermark é
   * confirmado pelo servidor (índice publicado de verdade) — sync
   * completa confirmada não prova nada sobre o índice. É daqui que o
   * aviso de índice da tela deve derivar (`deriveInvestmentIndexNotice`),
   * para ele sumir sozinho quando o índice passar a funcionar.
   */
  indexFallback: boolean;
}

export type InvestmentSyncEvent =
  | { type: 'start'; mode: InvestmentSyncMode }
  | { type: 'cache-snapshot' }
  | { type: 'server-confirmed'; savedAt: number }
  | { type: 'corrupt-cache' }
  | { type: 'error'; error: unknown };

export function initialInvestmentSyncState(
  mode: InvestmentSyncMode,
  savedAt: number | null,
  corruption: InvestmentCacheCorruption | null = null
): InvestmentSyncState {
  // Cache corrompido nasce em estado de erro/recuperação (a abertura
  // já está planejada como reconciliação completa); a confirmação do
  // servidor limpa. Sem corrupção, nasce sincronizando como antes.
  return corruption
    ? { status: 'error', mode, errorKind: 'corrupt-cache', savedAt, indexFallback: false }
    : { status: 'syncing', mode, errorKind: null, savedAt, indexFallback: false };
}

export const INVESTMENT_INDEX_NOTICE =
  'Índice de sincronização incremental ainda não publicado no Firestore: usando sincronização completa temporária. Publique firestore.indexes.json para voltar à leitura só dos alterados.';

/**
 * Aviso de índice derivado dos estados das coleções: presente só
 * enquanto alguma coleção estiver em fallback por índice; some
 * quando o watermark volta a ser confirmado (índice ok).
 */
export function deriveInvestmentIndexNotice(
  ...states: readonly InvestmentSyncState[]
): string | null {
  return states.some((state) => state.indexFallback) ? INVESTMENT_INDEX_NOTICE : null;
}

export function investmentCacheCorruptionMessage(
  corruption: InvestmentCacheCorruption
): string {
  if (corruption === 'future-cursor' || corruption === 'invalid-cursor') {
    return 'O marcador de sincronização salvo neste aparelho estava inválido. Recarregando seus investimentos por completo para corrigir.';
  }
  return 'A cópia dos investimentos salva neste aparelho estava corrompida e foi descartada. Recarregando por completo do servidor.';
}

/**
 * Transições por coleção:
 * - start: (re)ouvindo, ainda sem confirmação do servidor; mantém
 *   `indexFallback` (tentar de novo não prova que o índice existe);
 * - cache-snapshot: snapshot só do IndexedDB — NÃO confirma nada,
 *   savedAt não avança;
 * - server-confirmed: snapshot do servidor (mesmo metadata-only, ex.:
 *   `fromCache` virando false) — sincronizado, savedAt avança; se o
 *   listener confirmado é o de watermark, o índice está ok e o
 *   fallback/aviso de índice limpa;
 * - corrupt-cache: cache local podre detectado — estado de
 *   erro/recuperação até a reconciliação completa confirmar;
 * - error: listener morreu (cota/offline/índice/outro) — dados em
 *   cache continuam na tela com aviso; savedAt fica no último ok.
 *   Erro de índice no watermark arma `indexFallback`.
 */
export function transitionInvestmentSync(
  state: InvestmentSyncState,
  event: InvestmentSyncEvent
): InvestmentSyncState {
  switch (event.type) {
    case 'start':
      return { ...state, status: 'syncing', mode: event.mode, errorKind: null };
    case 'cache-snapshot':
      return state;
    case 'server-confirmed':
      return {
        ...state,
        status: 'synced',
        errorKind: null,
        savedAt: event.savedAt,
        indexFallback: state.mode === 'watermark' ? false : state.indexFallback,
      };
    case 'corrupt-cache':
      return { ...state, status: 'error', errorKind: 'corrupt-cache' };
    case 'error': {
      const errorKind = classifyInvestmentSyncError(event.error);
      return {
        ...state,
        status: 'error',
        errorKind,
        indexFallback:
          state.indexFallback || (errorKind === 'index' && state.mode === 'watermark'),
      };
    }
  }
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code || '').toLowerCase();
  }
  return '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.toLowerCase() : '';
}

export function isFirestoreQuotaError(error: unknown): boolean {
  return classifyInvestmentSyncError(error) === 'quota';
}

export function classifyInvestmentSyncError(error: unknown): InvestmentSyncErrorKind {
  const code = errorCode(error);
  const message = errorMessage(error);
  if (code.includes('resource-exhausted') || message.includes('quota')) return 'quota';
  if (code.includes('failed-precondition') && message.includes('index')) return 'index';
  if (
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('network')
  ) {
    return 'offline';
  }
  return 'other';
}

function formatSavedAt(savedAt: number | null | undefined): string {
  if (!savedAt || !Number.isFinite(savedAt)) return '';
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return '';
  return ` (salvos neste aparelho em ${date.toLocaleString('pt-BR')})`;
}

/**
 * Mensagem para falha do listener. Com dados em cache, a tela continua
 * mostrando a carteira e o aviso diz que ela pode estar desatualizada;
 * sem cache, explica que não há cópia local para exibir.
 */
export function investmentSyncErrorMessage(
  error: unknown,
  options: { hasCachedData: boolean; cachedAt?: number | null }
): string {
  const kind = classifyInvestmentSyncError(error);
  if (options.hasCachedData) {
    const when = formatSavedAt(options.cachedAt);
    if (kind === 'quota') {
      return `Cota de leituras do Firestore atingida. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados até a cota resetar.`;
    }
    if (kind === 'offline') {
      return `Sem conexão com o Firestore agora. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados.`;
    }
    if (kind === 'index') {
      return `Índice de sincronização ainda não publicado no Firestore. Exibindo seus investimentos salvos neste aparelho${when}; a sincronização completa temporária pode demorar.`;
    }
    return `Não foi possível sincronizar agora. Exibindo seus investimentos salvos neste aparelho${when}; eles podem estar desatualizados.`;
  }
  if (kind === 'quota') {
    return 'Cota de leituras do Firestore atingida e ainda não há cópia dos investimentos salva neste aparelho. Tente novamente após o reset da cota.';
  }
  if (kind === 'index') {
    return 'Índice de sincronização ainda não publicado no Firestore e ainda não há cópia dos investimentos salva neste aparelho.';
  }
  return 'Não foi possível carregar seus investimentos agora. Tente novamente em instantes.';
}

// ---------------------------------------------------------------------------
// Simulação de leituras cobradas (modelo de billing do Firestore)
// ---------------------------------------------------------------------------

export interface ListenerReadSimulationInput {
  assetCount: number;
  operationCount: number;
  /** Quantas vezes a tela de investimentos é aberta no período. */
  opens: number;
  /**
   * Documentos adicionados/alterados/excluídos (tombstone) entre uma
   * abertura e outra (média, somando as duas coleções).
   */
  changedPerOpen?: number;
  /**
   * Aberturas separadas por mais de 30 minutos de desconexão (o caso
   * típico). Pela regra de billing, listener com persistência
   * desconectado por >30 min é cobrado como query nova sobre todo o
   * conjunto de resultados — é por isso que o cache persistente
   * sozinho NÃO economiza entre aberturas espaçadas, e a query de
   * watermark sim (o conjunto dela é só o que mudou).
   */
  disconnectOver30Min?: boolean;
  /** Reconciliações completas no período além da primeira abertura. */
  fullReconciliations?: number;
}

export interface ListenerReadSimulation {
  docsPerOpen: number;
  /** Query da coleção inteira a cada abertura (sem watermark). */
  readsFullQueryEveryOpen: number;
  /**
   * Só cache persistente (IndexedDB), query inteira: economiza apenas
   * se a reconexão for dentro de 30 minutos; acima disso, cobra tudo.
   */
  readsPersistentCacheOnly: number;
  /**
   * Watermark: 1ª abertura completa; seguintes cobram os alterados
   * (+ mínimo de 1 leitura por query vazia, 2 queries) e as
   * reconciliações completas do período.
   */
  readsWithWatermark: number;
  savedReadsVsFull: number;
  savedPctVsFull: number;
}

/**
 * Estima leituras cobradas pelos dois listeners no modelo de billing
 * do Firestore. É simulação, não medição: depende de o cache local
 * sobreviver (limpeza do navegador, troca de aparelho = abertura
 * completa de novo), de outros listeners do app e de escritas sem
 * `updatedAt` de clientes antigos (corrigidas na reconciliação).
 * A hidratação via localStorage não entra na conta — economiza tempo
 * de tela, não leitura. Queries com um único campo de intervalo não
 * pagam entradas de índice à parte.
 */
export function simulateInvestmentListenerReads(
  input: ListenerReadSimulationInput
): ListenerReadSimulation {
  const docsPerOpen =
    Math.max(0, Math.floor(input.assetCount)) + Math.max(0, Math.floor(input.operationCount));
  const opens = Math.max(0, Math.floor(input.opens));
  const changedPerOpen = Math.min(
    docsPerOpen,
    Math.max(0, Math.floor(input.changedPerOpen ?? 0))
  );
  const over30 = input.disconnectOver30Min ?? true;
  const fullReconciliations = Math.min(
    Math.max(0, opens - 1),
    Math.max(0, Math.floor(input.fullReconciliations ?? 0))
  );
  // Por abertura incremental: alterados + 1 da query que vier vazia
  // (mínimo de 1 leitura por query; são 2 queries).
  const incrementalPerOpen = Math.max(2, changedPerOpen + 1);

  const readsFullQueryEveryOpen = docsPerOpen * opens;
  const readsPersistentCacheOnly =
    opens === 0
      ? 0
      : over30
        ? readsFullQueryEveryOpen
        : docsPerOpen + changedPerOpen * (opens - 1);
  const readsWithWatermark =
    opens === 0
      ? 0
      : docsPerOpen +
        fullReconciliations * docsPerOpen +
        incrementalPerOpen * (opens - 1 - fullReconciliations);
  const savedReadsVsFull = readsFullQueryEveryOpen - readsWithWatermark;
  return {
    docsPerOpen,
    readsFullQueryEveryOpen,
    readsPersistentCacheOnly,
    readsWithWatermark,
    savedReadsVsFull,
    savedPctVsFull:
      readsFullQueryEveryOpen > 0 ? (savedReadsVsFull / readsFullQueryEveryOpen) * 100 : 0,
  };
}
