/**
 * Executa tarefas assíncronas com concorrência limitada, preservando a
 * ordem dos resultados. Usado para buscar meses da CVM em paralelo sem
 * disparar dezenas de downloads simultâneos num range longo.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index], index);
    }
  }

  // allSettled: em rejeição, espera os demais workers terminarem em vez
  // de deixar downloads/escritas órfãos rodando após o erro.
  const settled = await Promise.allSettled(Array.from({ length: workers }, () => worker()));
  const failed = settled.find(
    (entry): entry is PromiseRejectedResult => entry.status === 'rejected'
  );
  if (failed) throw failed.reason;
  return results;
}
