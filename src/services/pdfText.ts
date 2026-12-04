/**
 * Extração do texto do PDF no próprio navegador (pdf.js).
 * O arquivo nunca sai do dispositivo.
 *
 * O pdf.js é carregado sob demanda: só entra no bundle quando o usuário
 * realmente importa uma fatura, mantendo a abertura do app leve.
 */

import type { PdfTextItem } from './pdfLines';
import { buildLines } from './pdfLines';

/**
 * O pdf.js v6 (inclusive o build "legacy") usa `Promise.withResolvers`,
 * que só existe a partir do Safari/iOS 17.4. Sem este polyfill, iPhones
 * mais antigos falham com "Promise.withResolvers is not a function" ao
 * importar a fatura. Roda antes do pdf.js ser carregado (import dinâmico
 * dentro de `extractPdfPages`).
 */
type PromiseWithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const promiseCtor = Promise as unknown as { withResolvers?: PromiseWithResolvers };
if (typeof promiseCtor.withResolvers !== 'function') {
  promiseCtor.withResolvers = function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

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
  // Build "legacy": polyfilla recursos novos (Map.getOrInsertComputed,
  // URL.parse, Iterator helpers...) que faltam no Safari/iOS. O build
  // moderno quebra em iPhones com iOS < 18.4.
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);

  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjs.getDocument({ data, password });

  let pdf;
  try {
    pdf = await loadingTask.promise;
  } catch (err: any) {
    // pdf.js sinaliza senha ausente/errada com PasswordException.
    if (err?.name === 'PasswordException' || err?.constructor?.name === 'PasswordException') {
      // code 2 = INCORRECT_PASSWORD
      throw new PdfPasswordError(err?.code === 2 || Boolean(password));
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
