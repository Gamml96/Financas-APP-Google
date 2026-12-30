import { describe, expect, it } from 'vitest';
import {
  B3_IMPORT_CHUNK_PAUSE_MS,
  B3_IMPORT_CHUNK_SIZE,
  TRANSACTIONS_LISTENER_LIMIT,
  USER_DAILY_QUOTA_BUDGET,
  assessUserQuotaBudget,
  budgetMonthForDisplay,
  estimateB3ImportQuota,
  estimateTransactionImportQuota,
  importChunkPauseMs,
  isTransactionsListenerAtLimit,
  loadQuotaUsage,
  recordQuotaUsage,
} from '../src/services/quota';
import {
  B3_MAX_WRITES_PER_BATCH,
  chunkB3Writes,
  estimateB3ImportQuota as estimateFromB3Import,
} from '../src/services/b3Import';

describe('estimateB3ImportQuota', () => {
  it('conta 1 escrita + 1 leitura de eco do listener por documento', () => {
    expect(estimateB3ImportQuota(0)).toEqual({ writes: 0, estimatedReads: 0, total: 0 });
    expect(estimateB3ImportQuota(1)).toEqual({ writes: 1, estimatedReads: 1, total: 2 });
    // Reconstrução típica: 348 operações ≈ 348 escritas + 348 leituras
    expect(estimateB3ImportQuota(348)).toEqual({
      writes: 348,
      estimatedReads: 348,
      total: 696,
    });
  });

  it('saneia entrada inválida sem inventar cota', () => {
    expect(estimateB3ImportQuota(-10)).toEqual({ writes: 0, estimatedReads: 0, total: 0 });
    expect(estimateB3ImportQuota(Number.NaN)).toEqual({
      writes: 0,
      estimatedReads: 0,
      total: 0,
    });
    expect(estimateB3ImportQuota(Number.POSITIVE_INFINITY)).toEqual({
      writes: 0,
      estimatedReads: 0,
      total: 0,
    });
    expect(estimateB3ImportQuota(10.9)).toEqual({
      writes: 10,
      estimatedReads: 10,
      total: 20,
    });
  });

  it('é a mesma função reexportada por b3Import', () => {
    expect(estimateFromB3Import).toBe(estimateB3ImportQuota);
  });
});

describe('chunk da importação B3', () => {
  it('padrão é 200 por lote, abaixo do teto de 500 do writeBatch', () => {
    expect(B3_IMPORT_CHUNK_SIZE).toBe(200);
    expect(B3_MAX_WRITES_PER_BATCH).toBe(200);
    const writes = Array.from({ length: 1001 }, (_, i) => i);
    expect(chunkB3Writes(writes).map((c) => c.length)).toEqual([
      200, 200, 200, 200, 200, 1,
    ]);
    // Pedir mais continua limitado abaixo de 500 (clamp antigo intacto)
    expect(chunkB3Writes(writes, 9999).every((c) => c.length < 500)).toBe(true);
    expect(chunkB3Writes([])).toEqual([]);
  });

  it('pausa só entre lotes, nunca depois do último', () => {
    expect(B3_IMPORT_CHUNK_PAUSE_MS).toBe(250);
    expect(importChunkPauseMs(0, 3)).toBe(250);
    expect(importChunkPauseMs(1, 3)).toBe(250);
    expect(importChunkPauseMs(2, 3)).toBe(0);
    expect(importChunkPauseMs(0, 1)).toBe(0);
    expect(importChunkPauseMs(0, 0)).toBe(0);
    expect(importChunkPauseMs(-1, 3)).toBe(0);
    expect(importChunkPauseMs(Number.NaN, 3)).toBe(0);
  });
});

describe('teto do listener de transações', () => {
  it('é alto (5000): abaixo dele o saldo segue somando tudo', () => {
    expect(TRANSACTIONS_LISTENER_LIMIT).toBe(5000);
    expect(isTransactionsListenerAtLimit(0)).toBe(false);
    expect(isTransactionsListenerAtLimit(4999)).toBe(false);
  });

  it('sinaliza ao atingir o teto (saldo pode ficar parcial)', () => {
    expect(isTransactionsListenerAtLimit(5000)).toBe(true);
    expect(isTransactionsListenerAtLimit(5001)).toBe(true);
    expect(isTransactionsListenerAtLimit(Number.NaN)).toBe(false);
    expect(isTransactionsListenerAtLimit(10, 10)).toBe(true);
    expect(isTransactionsListenerAtLimit(9, 10)).toBe(false);
  });
});


describe('orçamento de cota por usuário e aviso de importação', () => {
  it('estimativa de importação conta resumo por lote e eco de leitura', () => {
    expect(estimateTransactionImportQuota(0)).toMatchObject({ writes: 0, estimatedReads: 0 });
    // 800 lançamentos = 3 lotes de 399 => 803 escritas, ~800 leituras de eco.
    expect(estimateTransactionImportQuota(800)).toMatchObject({
      transactionWrites: 800,
      batches: 3,
      writes: 803,
      estimatedReads: 800,
    });
    expect(estimateTransactionImportQuota(10, { dedupReads: 25 }).estimatedReads).toBe(35);
  });

  it('ok abaixo de 80%, warn a partir de 80%, exceeds acima do orçamento', () => {
    const small = assessUserQuotaBudget({ reads: 0, writes: 0 }, estimateTransactionImportQuota(100));
    expect(small.level).toBe('ok');
    expect(small.requiresConfirmation).toBe(false);

    const warn = assessUserQuotaBudget(
      { reads: USER_DAILY_QUOTA_BUDGET.reads - 500, writes: 0 },
      estimateTransactionImportQuota(400)
    );
    expect(warn.level).toBe('warn');
    expect(warn.requiresConfirmation).toBe(true);

    const exceeds = assessUserQuotaBudget(
      { reads: USER_DAILY_QUOTA_BUDGET.reads, writes: 0 },
      estimateTransactionImportQuota(10)
    );
    expect(exceeds.level).toBe('exceeds');
    expect(exceeds.message).toMatch(/orçamento diário/);
  });

  it('uso diário acumula por usuário/dia no storage', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
    expect(loadQuotaUsage(storage, 'u1', '2026-12-30')).toEqual({ reads: 0, writes: 0 });
    recordQuotaUsage(storage, 'u1', { reads: 10, writes: 2 }, '2026-12-30');
    expect(recordQuotaUsage(storage, 'u1', { reads: 5 }, '2026-12-30')).toEqual({
      reads: 15,
      writes: 2,
    });
    expect(loadQuotaUsage(storage, 'u2', '2026-12-30')).toEqual({ reads: 0, writes: 0 });
    expect(loadQuotaUsage(storage, 'u1', '2026-12-31')).toEqual({ reads: 0, writes: 0 });
  });
});

describe('budgets só do mês exibido', () => {
  it('ouve exatamente o mês filtrado, sem janela de anos', () => {
    expect(budgetMonthForDisplay('2026-12')).toBe('2026-12');
    expect(budgetMonthForDisplay('2026-01')).toBe('2026-01');
    expect(budgetMonthForDisplay('2027-01')).toBe('2027-01');
  });

  it('mês inválido cai para a reserva válida', () => {
    expect(budgetMonthForDisplay('lixo', '2026-06')).toBe('2026-06');
    expect(budgetMonthForDisplay('2026-13', '2026-06')).toBe('2026-06');
    expect(budgetMonthForDisplay('', '2026-06')).toBe('2026-06');
  });
});
