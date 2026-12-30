/**
 * Constantes e contas puras de cota do Firestore no cliente.
 *
 * Contexto: a cota gratuita é diária e o custo dominante é leitura.
 * Listener desconectado por mais de 30 minutos é cobrado como query
 * nova sobre todo o conjunto de resultados ("abertura fria"), então
 * cada documento que um listener sem teto devolve custa 1 leitura.
 * Este módulo só concentra os tetos e a estimativa — quem aplica é
 * App.tsx (listener de transações) e a importação B3
 * (services/b3Import.ts + InvestmentsView).
 */

/**
 * Teto de segurança do listener de transações (App.tsx).
 *
 * Tradeoff: o saldo em App.tsx soma TODAS as transações desde o
 * initialBalance de cada conta, então janela de data no listener
 * quebraria o saldo (transação antiga fora da janela some da soma).
 * Por isso NÃO há janela: abaixo do teto, nada muda — o listener
 * continua devolvendo a coleção inteira e o saldo segue exato.
 *
 * O limit alto só limita o pior caso da abertura fria (coleção
 * crescendo sem bound = leitura ilimitada). Ele NÃO economiza cota
 * enquanto a coleção estiver abaixo dele. Se um dia o teto for
 * atingido, a query (orderBy date desc) devolve as transações mais
 * recentes e as mais antigas ficam fora: saldo e histórico podem
 * ficar parciais — App.tsx sinaliza isso no console ao atingir o
 * teto, em vez de truncar em silêncio. A saída definitiva, quando
 * isso acontecer, é saldo agregado mantido no servidor ou listener
 * com watermark como o de investimentos; não é este teto.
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
