/**
 * Planejamento da importação de planilha (CSV/XLSX) sem tocar o Firestore.
 *
 * Antes: uma escrita sequencial (`addDoc`) por linha, sem deduplicação,
 * sem teto e sem estimativa — reimportar o mesmo arquivo duplicava tudo
 * e um arquivo grande consumia a cota de escritas sem aviso.
 *
 * Agora o plano é calculado antes de gravar:
 * - teto duro de linhas por importação (acima disso, dividir o arquivo);
 * - estimativa de escritas/lotes para a tela de confirmação;
 * - deduplicação contra o que já existe (estado já carregado no app,
 *   zero leituras novas) contando multiplicidade: se já há 1 lançamento
 *   igual e a planilha traz 2, só 1 é gravado;
 * - id determinístico por conteúdo + ocorrência: repetir a importação
 *   após erro parcial regrava o mesmo documento, sem duplicar;
 * - escrita em lotes de 400 (limite do writeBatch é 500).
 */

import { toDateKey } from './faturaDedup';

/** Teto de linhas por importação de planilha (5 lotes de 400). */
export const MAX_SPREADSHEET_IMPORT_ROWS = 2000;
/** Escritas por writeBatch. */
export const SPREADSHEET_IMPORT_BATCH_SIZE = 400;
/** Acima disto a tela exige confirmação explícita da estimativa. */
export const SPREADSHEET_IMPORT_CONFIRM_THRESHOLD = 400;

export interface SpreadsheetImportRow {
  /** Id do lançamento existente, quando houver (dedup por id determinístico). */
  id?: string;
  accountId: string;
  amount: number;
  type: string;
  paymentType: string;
  category: string;
  description: string;
  date: unknown;
  dueDate?: unknown;
}

export interface SpreadsheetImportEstimate {
  rows: number;
  /** Teto de escritas (antes da deduplicação contra o existente). */
  maxWrites: number;
  batches: number;
  requiresConfirmation: boolean;
  exceedsCap: boolean;
  maxRows: number;
}

export function estimateSpreadsheetImport(rows: number): SpreadsheetImportEstimate {
  const count = Math.max(0, Math.floor(rows) || 0);
  return {
    rows: count,
    maxWrites: count,
    batches: Math.ceil(count / SPREADSHEET_IMPORT_BATCH_SIZE),
    requiresConfirmation: count > SPREADSHEET_IMPORT_CONFIRM_THRESHOLD,
    exceedsCap: count > MAX_SPREADSHEET_IMPORT_ROWS,
    maxRows: MAX_SPREADSHEET_IMPORT_ROWS,
  };
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chave de deduplicação de uma linha da planilha / lançamento existente. */
export function spreadsheetTransactionKey(tx: SpreadsheetImportRow): string {
  return [
    tx.accountId,
    toDateKey(tx.date),
    Number(tx.amount || 0).toFixed(2),
    tx.type,
    tx.paymentType,
    normalizeText(tx.category || ''),
    normalizeText(tx.description || ''),
  ].join('|');
}

function stableHash(text: string, seed: number): string {
  // cyrb53: determinístico entre sessões, suficiente para idempotência.
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

/**
 * Id determinístico da linha importada. A ocorrência (0, 1, 2... entre
 * linhas idênticas do arquivo) entra na chave para repetições legítimas
 * seguirem distintas, mas estáveis entre reimportações do mesmo arquivo.
 */
export function spreadsheetImportDocId(
  userId: string,
  tx: SpreadsheetImportRow,
  occurrence: number
): string {
  const key = `${userId}|${spreadsheetTransactionKey(tx)}|${occurrence}`;
  return `sheet-${stableHash(key, 0)}${stableHash(key, 0x9e3779b9)}`;
}

export interface SpreadsheetImportPlan<T extends SpreadsheetImportRow> {
  writes: Array<{ id: string; row: T }>;
  /** Linhas puladas por já existirem (inclui reimportação do arquivo). */
  skippedDuplicates: number;
  estimate: SpreadsheetImportEstimate;
}

/**
 * Monta o plano de escrita. Lança se passar do teto — nada é gravado
 * pela metade por arquivo grande demais; o usuário divide e importa
 * em partes (a deduplicação torna as partes seguras de repetir).
 */
export function planSpreadsheetImport<T extends SpreadsheetImportRow>(
  userId: string,
  rows: T[],
  existing: SpreadsheetImportRow[]
): SpreadsheetImportPlan<T> {
  const estimate = estimateSpreadsheetImport(rows.length);
  if (estimate.exceedsCap) {
    throw new Error(
      `A planilha tem ${rows.length} linhas e o limite por importação é ` +
        `${MAX_SPREADSHEET_IMPORT_ROWS}. Divida o arquivo em partes menores ` +
        `e importe uma de cada vez (linhas repetidas são deduplicadas).`
    );
  }

  const existingCount = new Map<string, number>();
  const existingIds = new Set<string>();
  for (const tx of existing) {
    const key = spreadsheetTransactionKey(tx);
    existingCount.set(key, (existingCount.get(key) || 0) + 1);
    if (tx.id) existingIds.add(tx.id);
  }

  const occurrenceByKey = new Map<string, number>();
  const writes: Array<{ id: string; row: T }> = [];
  let skippedDuplicates = 0;
  for (const row of rows) {
    const key = spreadsheetTransactionKey(row);
    const occurrence = occurrenceByKey.get(key) || 0;
    occurrenceByKey.set(key, occurrence + 1);
    if (occurrence < (existingCount.get(key) || 0)) {
      skippedDuplicates += 1;
      continue;
    }
    const id = spreadsheetImportDocId(userId, row, occurrence);
    // Lançamento importado e depois EDITADO muda de chave de conteúdo,
    // mas mantém o id determinístico: reimportar o arquivo não pode
    // sobrescrever a edição nem aplicar o delta do resumo de novo
    // (contribuição editada + linha original = duplicado no resumo).
    if (existingIds.has(id)) {
      skippedDuplicates += 1;
      continue;
    }
    writes.push({ id, row });
  }

  return { writes, skippedDuplicates, estimate };
}

/** Fatia as escritas em lotes de até 400 para o writeBatch. */
export function chunkSpreadsheetWrites<T>(writes: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < writes.length; i += SPREADSHEET_IMPORT_BATCH_SIZE) {
    chunks.push(writes.slice(i, i + SPREADSHEET_IMPORT_BATCH_SIZE));
  }
  return chunks;
}
