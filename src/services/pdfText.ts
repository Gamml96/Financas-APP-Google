/**
 * Extração do texto do PDF no próprio navegador (pdf.js).
 * O arquivo nunca sai do dispositivo.
 *
 * O pdf.js é carregado sob demanda: só entra no bundle quando o usuário
 * realmente importa uma fatura, mantendo a abertura do app leve.
 */

import type { PdfTextItem } from './pdfLines';
import { buildLines } from './pdfLines';
import { installPdfPolyfills } from './pdfCompat';
import { assertFaturaFileSize } from './importFile';

/** O PDF está protegido por senha (ou a senha informada está errada). */
export class PdfPasswordError extends Error {
  /** true quando o PDF abriu mas a senha digitada está errada */
  readonly incorrect: boolean;

  constructor(incorrect: boolean) {
    super(
      incorrect
        ? 'Senha incorreta. Confira e tente novamente.'
        : 'Este PDF está protegido por senha.'
    );
    this.name = 'PdfPasswordError';
    this.incorrect = incorrect;
  }
}

/**
 * Devolve as linhas de cada página do PDF.
 * `password` só é necessário para faturas protegidas.
 */
export async function extractPdfPages(file: File, password?: string): Promise<string[][]> {
  assertFaturaFileSize(file);
  // Polyfills precisam existir ANTES do pdf.js ser carregado.
  const { needsMainThreadWorker } = installPdfPolyfills();

  // Build "legacy": polyfilla recursos novos (Map.getOrInsertComputed,
  // URL.parse, Iterator helpers...) que faltam no Safari/iOS. O build
  // moderno quebra em iPhones com iOS < 18.4.
  //
  // Em iPhones antigos o Web Worker não herda os polyfills (outro contexto).
  // Nesse caso carregamos o worker como módulo na thread principal e o
  // registramos em `globalThis.pdfjsWorker`, forçando o pdf.js a usar o
  // "fake worker" — que roda no mesmo contexto dos polyfills.
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    needsMainThreadWorker
      ? import('pdfjs-dist/legacy/build/pdf.worker.min.mjs')
      : import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);

  if (needsMainThreadWorker) {
    (globalThis as unknown as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
  } else {
    pdfjs.GlobalWorkerOptions.workerSrc = (worker as { default: string }).default;
  }

  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjs.getDocument({ data, password });

  let pdf;
  try {
    pdf = await loadingTask.promise;
  } catch (err) {
    // pdf.js sinaliza senha ausente/errada com PasswordException.
    const pdfErr = err as { name?: unknown; code?: unknown; constructor?: { name?: unknown } } | null;
    if (pdfErr?.name === 'PasswordException' || pdfErr?.constructor?.name === 'PasswordException') {
      // code 2 = INCORRECT_PASSWORD
      throw new PdfPasswordError(pdfErr?.code === 2 || Boolean(password));
    }
    throw err;
  }

  try {
    const pages: string[][] = [];
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      pages.push(buildLines(content.items as unknown as PdfTextItem[]));
      page.cleanup();
    }
    return pages;
  } finally {
    await loadingTask.destroy();
  }
}
