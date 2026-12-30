/** Tetos de arquivo de importação: planilha/B3 10 MB, fatura PDF 20 MB. */
export const MAX_SPREADSHEET_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FATURA_IMPORT_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_SPREADSHEET_IMPORT_FILE_LABEL = '10 MB';
export const MAX_FATURA_IMPORT_FILE_LABEL = '20 MB';
/** Compat: teto genérico = planilha. */
export const MAX_IMPORT_FILE_BYTES = MAX_SPREADSHEET_IMPORT_FILE_BYTES;
export const MAX_IMPORT_FILE_LABEL = MAX_SPREADSHEET_IMPORT_FILE_LABEL;

export function importFileTooLarge(file: { size: number }, maxBytes = MAX_SPREADSHEET_IMPORT_FILE_BYTES): boolean {
  return file.size > maxBytes;
}

export function assertImportFileSize(
  file: { size: number },
  maxBytes = MAX_SPREADSHEET_IMPORT_FILE_BYTES,
  label = MAX_SPREADSHEET_IMPORT_FILE_LABEL
): void {
  if (importFileTooLarge(file, maxBytes)) {
    throw new Error(`Arquivo grande demais (máx: ${label}).`);
  }
}

export function assertFaturaFileSize(file: { size: number }): void {
  assertImportFileSize(file, MAX_FATURA_IMPORT_FILE_BYTES, MAX_FATURA_IMPORT_FILE_LABEL);
}
