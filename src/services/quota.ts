/**
 * Constantes e contas puras de cota do Firestore no cliente.
 *
 * Contexto: a cota gratuita é diária e o custo dominante é leitura.
 * Listener desconectado por mais de 30 minutos é cobrado como query
 * nova sobre todo o conjunto de resultados ("abertura fria"), então
 * cada documento que um listener sem teto devolve custa 1 leitura.
 * Este módulo só concentra os tetos e a estimativa — quem aplica é
 * App.tsx (transações/budgets/importações) e a importação B3
 * (services/b3Import.ts + InvestmentsView).
 */

/**
 * Teto antigo do listener de transações, mantido só como referência
 * histórica/teste: o listener atual é watermark + cache IndexedDB
 * (services/transactionCache.ts), sem limit — limit truncaria o
 * conjunto completo do qual o saldo exato é somado. Não reintroduzir
 * no listener; a abertura fria agora cobra só o que mudou desde o
 * cursor (reconciliação completa a cada 7 dias/manual).
 */
export const TRANSACTIONS_LISTENER_LIMIT = 5000;

/** true quando a contagem devolvida bateu no teto do listener. */
export function isTransactionsListenerAtLimit(
  count: number,
  limit: number = TRANSACTIONS_LISTENER_LIMIT
): boolean {
  return Number.isFinite(count) && count >= limit;
}

/**
 * Escritas por writeBatch na importação B3 (padrão).
 *
 * Era 400. Baixar para 200 não muda o total de escritas nem o eco do
 * listener (1 leitura por documento gravado, ver
 * estimateB3ImportQuota): muda o ritmo. Lotes menores + pausa entre
 * eles (B3_IMPORT_CHUNK_PAUSE_MS) espalham o pico de escrita/leitura
 * em vez de disparar centenas de documentos de uma vez contra a cota
 * e contra o listener de watermark, que relê cada documento gravado.
 * O teto duro do Firestore continua sendo 500 por batch —
 * chunkB3Writes mantém o clamp abaixo disso para quem pedir mais.
 */
export const B3_IMPORT_CHUNK_SIZE = 200;

/** Pausa curta entre lotes da importação B3 (backpressure). */
export const B3_IMPORT_CHUNK_PAUSE_MS = 250;

/**
 * Pausa a esperar depois do lote `chunkIndex` (0-based) de
 * `totalChunks`: a pausa só existe ENTRE lotes — depois do último
 * não há o que esperar.
 */
export function importChunkPauseMs(
  chunkIndex: number,
  totalChunks: number,
  pauseMs: number = B3_IMPORT_CHUNK_PAUSE_MS
): number {
  if (!Number.isFinite(chunkIndex) || !Number.isFinite(totalChunks)) return 0;
  if (totalChunks <= 1 || chunkIndex < 0 || chunkIndex >= totalChunks - 1) return 0;
  return Math.max(0, Math.floor(pauseMs) || 0);
}

export interface B3ImportQuotaEstimate {
  /** Documentos gravados (operações + ativos novos + ajustes iniciais). */
  writes: number;
  /** Leituras estimadas do eco do listener: 1 por documento gravado. */
  estimatedReads: number;
  /** writes + estimatedReads. */
  total: number;
}

/**
 * Estimativa de cota de uma importação B3 antes de gravar.
 *
 * Cada documento gravado custa 1 escrita e volta pelo listener de
 * watermark dos investimentos, que relê o documento: +1 leitura por
 * documento. É piso, não teto: outro aparelho com o app aberto ecoa
 * as mesmas leituras, e uma abertura fria durante/depois da
 * importação relê o conjunto inteiro do listener. Serve para o
 * usuário/telemetria saber a ordem de grandeza antes de aprovar —
 * ex.: reconstrução de 348 operações ≈ 348 escritas + 348 leituras.
 */
export function estimateB3ImportQuota(writes: number): B3ImportQuotaEstimate {
  const safeWrites = Number.isFinite(writes) ? Math.max(0, Math.floor(writes)) : 0;
  const estimatedReads = safeWrites;
  return { writes: safeWrites, estimatedReads, total: safeWrites + estimatedReads };
}

// ---------------------------------------------------------------------------
// Orçamento de cota por usuário (suave, com aviso na importação)
// ---------------------------------------------------------------------------

/**
 * Orçamento diário SUAVE por usuário, não a cota do projeto: a cota
 * gratuita do Firestore é do projeto inteiro (ordem de 50 mil leituras
 * / 20 mil escritas por dia no plano Spark) e é compartilhada entre
 * todos os usuários e o servidor. Dividir por usuário evita que uma
 * importação grande de um só consuma o dia de todo mundo sem aviso.
 * 10 mil/4 mil = um quinto da cota gratuita: até ~5 usuários ativos
 * no orçamento cheio. É aviso, não bloqueio: passar pede confirmação
 * explícita na importação; o Firestore continua sendo quem corta.
 */
export const USER_DAILY_QUOTA_BUDGET = {
  reads: 10_000,
  writes: 4_000,
} as const;

/** Fração do orçamento a partir da qual a importação pede confirmação. */
export const USER_QUOTA_WARN_RATIO = 0.8;

export interface QuotaUsage {
  reads: number;
  writes: number;
}

export interface ImportQuotaEstimate {
  /** Documentos de transação gravados. */
  transactionWrites: number;
  /** Lotes (cada lote grava também 1 documento resumo). */
  batches: number;
  /** Escritas totais: transações + 1 resumo por lote. */
  writes: number;
  /**
   * Leituras estimadas: eco do listener de watermark (1 por documento
   * gravado) + consultas de deduplicação já feitas/previstas.
   */
  estimatedReads: number;
  total: number;
}

/**
 * Estimativa de cota de uma importação de transações (planilha ou
 * fatura) antes de gravar, já contando o documento resumo atualizado
 * no mesmo lote. É piso: outro aparelho aberto ecoa as leituras.
 */
export function estimateTransactionImportQuota(
  transactionWrites: number,
  options: { batchSize?: number; dedupReads?: number } = {}
): ImportQuotaEstimate {
  const writes = Number.isFinite(transactionWrites)
    ? Math.max(0, Math.floor(transactionWrites))
    : 0;
  const batchSize = Math.min(
    499,
    Math.max(1, Math.floor(options.batchSize ?? 399) || 399)
  );
  const batches = writes === 0 ? 0 : Math.ceil(writes / batchSize);
  const dedupReads = Number.isFinite(options.dedupReads)
    ? Math.max(0, Math.floor(options.dedupReads ?? 0))
    : 0;
  const totalWrites = writes + batches;
  const estimatedReads = writes + dedupReads;
  return {
    transactionWrites: writes,
    batches,
    writes: totalWrites,
    estimatedReads,
    total: totalWrites + estimatedReads,
  };
}

export type QuotaBudgetLevel = 'ok' | 'warn' | 'exceeds';

export interface QuotaBudgetAssessment {
  level: QuotaBudgetLevel;
  /** Uso estimado de hoje neste aparelho (leituras/escritas). */
  usage: QuotaUsage;
  estimate: ImportQuotaEstimate;
  projected: QuotaUsage;
  budget: { reads: number; writes: number };
  /** Fração do orçamento projetada (0..>1), o maior entre leitura/escrita. */
  projectedRatio: number;
  /** Exige confirmação explícita antes de importar. */
  requiresConfirmation: boolean;
  message: string;
}

/**
 * Compara uso do dia + estimativa da importação com o orçamento por
 * usuário. `warn` a partir de 80% projetado, `exceeds` acima de 100%.
 * O uso é estimativa local (este aparelho); outro aparelho/API não
 * entra na conta — por isso aviso, nunca bloqueio.
 */
export function assessUserQuotaBudget(
  usage: QuotaUsage,
  estimate: ImportQuotaEstimate,
  budget: { reads: number; writes: number } = USER_DAILY_QUOTA_BUDGET
): QuotaBudgetAssessment {
  const safeUsage: QuotaUsage = {
    reads: Math.max(0, Math.floor(usage.reads) || 0),
    writes: Math.max(0, Math.floor(usage.writes) || 0),
  };
  const projected: QuotaUsage = {
    reads: safeUsage.reads + estimate.estimatedReads,
    writes: safeUsage.writes + estimate.writes,
  };
  const readRatio = budget.reads > 0 ? projected.reads / budget.reads : 0;
  const writeRatio = budget.writes > 0 ? projected.writes / budget.writes : 0;
  const projectedRatio = Math.max(readRatio, writeRatio);
  const level: QuotaBudgetLevel =
    projectedRatio > 1 ? 'exceeds' : projectedRatio >= USER_QUOTA_WARN_RATIO ? 'warn' : 'ok';
  const percent = Math.round(projectedRatio * 100);
  const message =
    level === 'exceeds'
      ? `Esta importação deve passar do orçamento diário de cota do seu usuário ` +
        `(projeção de ${percent}%: ~${projected.reads} leituras e ~${projected.writes} escritas hoje, ` +
        `orçamento de ${budget.reads}/${budget.writes}). A cota é compartilhada entre todos os usuários; ` +
        `considere importar amanhã ou em partes menores.`
      : level === 'warn'
        ? `Esta importação deve levar o uso de hoje a ~${percent}% do orçamento diário de cota ` +
          `do seu usuário (~${projected.reads} leituras e ~${projected.writes} escritas, ` +
          `orçamento de ${budget.reads}/${budget.writes}).`
        : `Estimativa desta importação: ~${estimate.writes} escritas e ~${estimate.estimatedReads} leituras ` +
          `(uso projetado de hoje: ~${percent}% do orçamento diário do seu usuário).`;
  return {
    level,
    usage: safeUsage,
    estimate,
    projected,
    budget,
    projectedRatio,
    requiresConfirmation: level !== 'ok',
    message,
  };
}

// ---------------------------------------------------------------------------
// Uso diário estimado neste aparelho (localStorage por usuário/dia)
// ---------------------------------------------------------------------------

export interface QuotaUsageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const QUOTA_USAGE_PREFIX = 'vidi:quota-usage:';

/** Dia civil em America/Sao_Paulo (a cota do Firestore reseta no fuso do Pacífico; aqui é só o balde local do aviso). */
export function quotaUsageDayKey(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function quotaUsageKey(userId: string, day: string = quotaUsageDayKey()): string {
  return `${QUOTA_USAGE_PREFIX}${userId}:${day}`;
}

export function loadQuotaUsage(
  storage: QuotaUsageStorage | null,
  userId: string,
  day: string = quotaUsageDayKey()
): QuotaUsage {
  if (!storage || !userId) return { reads: 0, writes: 0 };
  try {
    const raw = storage.getItem(quotaUsageKey(userId, day));
    if (!raw) return { reads: 0, writes: 0 };
    const parsed = JSON.parse(raw) as Partial<QuotaUsage>;
    return {
      reads: Math.max(0, Math.floor(Number(parsed.reads) || 0)),
      writes: Math.max(0, Math.floor(Number(parsed.writes) || 0)),
    };
  } catch {
    return { reads: 0, writes: 0 };
  }
}

/** Soma ao uso do dia e devolve o total; falha de storage não quebra nada. */
export function recordQuotaUsage(
  storage: QuotaUsageStorage | null,
  userId: string,
  delta: Partial<QuotaUsage>,
  day: string = quotaUsageDayKey()
): QuotaUsage {
  const current = loadQuotaUsage(storage, userId, day);
  const next: QuotaUsage = {
    reads: current.reads + Math.max(0, Math.floor(delta.reads ?? 0) || 0),
    writes: current.writes + Math.max(0, Math.floor(delta.writes ?? 0) || 0),
  };
  if (storage && userId) {
    try {
      storage.setItem(quotaUsageKey(userId, day), JSON.stringify(next));
    } catch {
      // Sem persistir, o aviso só fica menos preciso nesta sessão.
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Janela de budgets
// ---------------------------------------------------------------------------

export interface BudgetWindow {
  /** YYYY-MM inicial (inclusive). */
  startMonth: string;
  /** YYYY-MM final (inclusive). */
  endMonth: string;
}

/**
 * Janela do listener de budgets: o ano do mês filtrado ± 1 ano.
 * Antes ouvia todos os budgets de todos os meses para sempre; a tela
 * só usa o mês filtrado (BudgetManager e progresso). Quantizar por
 * ano evita requery a cada clique de mês: navegar dentro do ano não
 * relê nada, cruzar o ano relê só a janela nova (poucos documentos).
 * Mês inválido cai para o ano corrente.
 */
export function budgetWindowForMonth(
  month: string,
  fallbackYear: number = new Date().getFullYear()
): BudgetWindow {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month ?? '');
  const year = match ? Number(match[1]) : fallbackYear;
  return {
    startMonth: `${year - 1}-01`,
    endMonth: `${year + 1}-12`,
  };
}
