/**
 * Peças puras do orçamento de cota da API v1: cache em memória com TTL
 * curto e rate limit local (por instância serverless quente).
 *
 * Por que local, sem Firestore: o desenho anterior fazia 1 leitura + 1
 * transação de escrita em `apiKeys` a CADA requisição autenticada por
 * chave (contador de rate limit + lastUsedAt). Com a cota gratuita do
 * Firestore, a própria autenticação virava custo fixo de leitura E
 * escrita por chamada — inclusive nas leituras que a API tenta
 * economizar. Aqui:
 *
 *  - a ficha da chave (uid, escopos, limite, salt/hash) fica em memória
 *    por AUTH_CACHE_TTL_MS; dentro do TTL, autenticar custa 0 leituras
 *    e 0 escritas (o segredo continua conferido por scrypt a cada
 *    chamada, contra o hash cacheado);
 *  - o contador de requisições/minuto é um mapa em memória, por chave,
 *    nesta instância. Headers X-RateLimit-* refletem esse contador.
 *
 * Tradeoffs assumidos (documentados em docs/api-quota.md):
 *  - REVOGAÇÃO NÃO É INSTANTÂNEA entre instâncias: revogar apaga o
 *    cache da instância que atendeu a revogação, mas outra instância
 *    quente pode aceitar a chave por até AUTH_CACHE_TTL_MS. O mesmo
 *    vale para mudança de escopo/limite e para a whitelist de sessão.
 *    TTL curto (30 s) limita a janela; quem precisa de corte imediato
 *    em emergência deve também rotacionar a service account/derrubar
 *    o deploy — não há canal de invalidação entre lambdas sem voltar
 *    a ler o Firestore por requisição.
 *  - RATE LIMIT É POR INSTÂNCIA: com N instâncias quentes, o teto
 *    efetivo pode chegar a N × limitPerMinute. É proteção de cota
 *    aproximada, não garantia global — um contador global exigiria a
 *    escrita por requisição que estamos removendo.
 *  - lastUsedAt não é mais gravado a cada uso: a API expõe o último
 *    uso visto por esta instância (memória) ou o valor legado gravado,
 *    o que for mais recente. Pode ficar desatualizado entre instâncias.
 */

export const AUTH_CACHE_TTL_MS = 30_000;
/** Cache negativo (chave inexistente/revogada): mais curto que o positivo. */
export const AUTH_NEGATIVE_CACHE_TTL_MS = 10_000;
export const RATE_LIMIT_WINDOW_MS = 60_000;
/** Sessão do app: teto local generoso, só contra varredura abusiva. */
export const SESSION_RATE_LIMIT_PER_MINUTE = 240;
/**
 * Pré-auth por IP: variar o keyId furava o cache negativo (cada keyId
 * novo = 1 leitura no Firestore) e o scrypt. Teto por IP antes de
 * qualquer leitura/verificação, e teto bem menor só para cache miss
 * (que é quem lê o Firestore) — chave legítima em cache não paga o
 * teto de miss.
 */
export const PREAUTH_IP_LIMIT_PER_MINUTE = 600;
export const PREAUTH_MISS_IP_LIMIT_PER_MINUTE = 60;
export const PREAUTH_MISS_GLOBAL_LIMIT_PER_MINUTE = 600;
/** Endpoints de mercado: teto por usuário (sessão na whitelist). */
export const MARKET_RATE_LIMIT_PER_MINUTE = 240;

/**
 * Orçamentos de leitura por requisição (documentos retornados pelo
 * Firestore, mínimo 1 por query). Estourar não devolve resultado
 * parcial silencioso: a rota responde 413 quota-budget-exceeded
 * orientando o recorte barato (paginar/filtrar), exceto nas listagens
 * paginadas, onde o cursor avança pela varredura e hasMore/nextCursor
 * permitem continuar sem reler o que já foi varrido.
 */
export const API_QUOTA_BUDGETS = {
  /** GET /summary: documentos da consulta OR única do mês (sem duplicar). */
  summaryReads: 5_000,
  /** GET /transactions: documentos varridos por página. */
  transactionsScanPerPage: 2_000,
  /** GET /investments/:id/operations: varridos por página. */
  operationsScanPerPage: 2_000,
  /** Operações carregadas para detalhe/validação numa requisição. */
  operationsLoad: 5_000,
  /** Ativos carregados numa listagem de investimentos. */
  investmentsAssets: 1_000,
  /** Contas/categorias/chaves listadas de uma vez. */
  referenceList: 1_000,
  /** Lançamentos reescritos num rename de categoria. */
  categoryRenameWrites: 2_000,
  /** Lançamentos de um grupo editados/excluídos de uma vez. */
  transactionGroupWrites: 1_000,
  /**
   * Documentos varridos para contar lançamentos VIVOS (guarda de
   * excluir conta/categoria, trocar tipo): tombstone não bloqueia,
   * mas provar que só há tombstone exige olhar um a um.
   */
  liveTransactionScan: 2_000,
  /** Tombstones varridos na dedup por externalId antes de desistir. */
  externalIdScan: 500,
  /** Documentos lidos na dedup de operações (unitária ou lote inteiro). */
  operationsDedupReads: 2_000,
  /**
   * Documentos varridos (vivos + tombstones) ao excluir um
   * investimento: pré-contagem acima disso responde 413 antes de
   * escrever qualquer coisa (excluir operações em lotes/expurgar
   * tombstones antes), em vez de tombstonar sem teto numa requisição.
   */
  investmentDeleteOperations: 2_000,
  /**
   * Lote de atualização de operações: ativos + operações (getAll) mais o
   * histórico dos ativos com venda/ajuste. O cliente pode pedir teto
   * menor em `quotaBudget` (orçamento da tarefa); maior que isto é
   * recusado para o orçamento não virar bypass do teto da rota.
   */
  operationsBatchUpdateReads: 5_000,
  /**
   * Escritas do lote de atualização num único writeBatch atômico
   * (operações alteradas + ativos com manualValue limpo + idempotência).
   * Acima disso a rota pede fatiar em vez de commitar em pedaços.
   */
  operationsBatchUpdateWrites: 450,
  /**
   * Tetos do lote de criação: dedup e histórico de venda/ajuste
   * dividem este orçamento de leituras (antes somavam sub-tetos
   * separados); o orçamento da tarefa é o `quotaBudget` menor que o
   * cliente informa.
   */
  operationsBatchCreateReads: 5_000,
  operationsBatchCreateWrites: 1_000,
} as const;

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch ms em que a janela atual vira. */
  resetAt: number;
  retryAfterSeconds: number;
}

interface RateEntry {
  windowStart: number;
  count: number;
  lastSeenAt: number;
}

/**
 * Janela fixa por chave, em memória. `now` é injetável para teste.
 * O mapa é limitado: ao passar de maxEntries, entradas com janela
 * vencida são descartadas (nunca as da janela corrente, para o limite
 * não "resetar" por pressão de memória dentro do mesmo minuto).
 */
export class LocalRateLimiter {
  private entries = new Map<string, RateEntry>();

  constructor(private maxEntries = 10_000) {}

  consume(key: string, limit: number, now: number = Date.now()): RateLimitDecision {
    const safeLimit = Math.max(1, Math.trunc(limit) || 1);
    let entry = this.entries.get(key);
    if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
      entry = { windowStart: now, count: 0, lastSeenAt: now };
      this.entries.set(key, entry);
      this.prune(now);
    }
    const resetAt = entry.windowStart + RATE_LIMIT_WINDOW_MS;
    if (entry.count >= safeLimit) {
      return {
        allowed: false,
        limit: safeLimit,
        remaining: 0,
        resetAt,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      };
    }
    entry.count += 1;
    entry.lastSeenAt = now;
    return {
      allowed: true,
      limit: safeLimit,
      remaining: safeLimit - entry.count,
      resetAt,
      retryAfterSeconds: 0,
    };
  }

  /** Último uso aceito nesta instância (para lastUsedAt aproximado). */
  lastSeenAt(key: string): number | null {
    return this.entries.get(key)?.lastSeenAt ?? null;
  }

  forget(key: string): void {
    this.entries.delete(key);
  }

  private prune(now: number): void {
    if (this.entries.size <= this.maxEntries) return;
    // Chaves pré-auth são controladas pelo atacante (IP): sem teto
    // duro, o mapa crescia sem limite e cada IP novo varria tudo
    // (quadrático). Varredura limitada + eviction FIFO das mais
    // antigas mantém tamanho e custo por requisição limitados.
    let scanned = 0;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (++scanned > this.maxEntries) break;
      if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

interface TtlEntry<T> {
  value: T;
  expiresAt: number;
}

/** Cache em memória com TTL por entrada e teto de tamanho (FIFO). */
export class TtlCache<T> {
  private entries = new Map<string, TtlEntry<T>>();

  constructor(private maxEntries = 1_000) {}

  get(key: string, now: number = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number, now: number = Date.now()): void {
    // Reinsert no fim para o descarte FIFO poupar quem foi renovado.
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: now + Math.max(0, ttlMs) });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
