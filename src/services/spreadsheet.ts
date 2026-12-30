import { assertImportFileSize } from './importFile';
/**
 * Leitura/escrita de planilhas (XLSX/XLS) da importação de transações.
 *
 * Usa o SheetJS oficial (0.20.3, tarball do CDN da SheetJS): a versão
 * 0.18.5 publicada no npm tem vulnerabilidades conhecidas sem correção
 * naquele registro. A API é a mesma, então o comportamento (incl. leitura
 * de .xls antigo e datas como Date) é preservado.
 *
 * O import é dinâmico: a biblioteca só é baixada quando o usuário
 * realmente importa um arquivo ou baixa o modelo, fora do bundle inicial.
 */

export type SpreadsheetRow = Record<string, unknown>;

/** Lê a primeira aba da planilha como linhas de objetos (cabeçalho = chaves). */
export async function parseSpreadsheet(data: ArrayBuffer): Promise<SpreadsheetRow[]> {
  assertImportFileSize({ size: data.byteLength });
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(data, { type: 'array', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  return XLSX.utils.sheet_to_json(worksheet, { defval: '' }) as SpreadsheetRow[];
}

/** Gera o arquivo .xlsx do modelo de importação e dispara o download. */
export async function downloadSpreadsheetTemplate(
  rows: SpreadsheetRow[],
  fileName: string
): Promise<void> {
  const XLSX = await import('xlsx');
  const worksheet = XLSX.utils.json_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Template');
  XLSX.writeFile(workbook, fileName);
}
