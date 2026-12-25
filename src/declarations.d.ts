/**
 * Declarações mínimas para módulos sem tipos próprios usados pelo app.
 * Só o que é realmente usado — nada de `any` implícito.
 */

declare module 'papaparse' {
  export interface ParseResult<T> {
    data: T[];
    errors: Array<{ type: string; code: string; message: string; row?: number }>;
    meta: { delimiter: string; linebreak: string; aborted: boolean; truncated: boolean; fields?: string[] };
  }

  export interface ParseConfig<T> {
    header?: boolean;
    skipEmptyLines?: boolean | 'greedy';
    complete?: (results: ParseResult<T>) => void;
    error?: (error: Error) => void;
  }

  const Papa: {
    parse<T = Record<string, string>>(input: string, config?: ParseConfig<T>): ParseResult<T>;
  };

  export default Papa;
}

declare module 'pdfjs-dist/legacy/build/pdf.worker.min.mjs' {
  /** Módulo do worker do pdf.js, registrado em `globalThis.pdfjsWorker`. */
  const worker: unknown;
  export default worker;
}
