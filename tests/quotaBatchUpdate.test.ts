import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  MAX_BATCH_OPERATIONS,
  assertWithinQuotaBudget,
  estimateBatchUpdateUsage,
  isOperationUpdateNoop,
  parseBatchUpdateOperations,
  parseQuotaBudget,
} from '../api/v1';

// Lote de atualização + orçamento de cota: helpers puros (sem Firestore
// real). O handler em si fica para validação no preview, como os demais.

function errorInfo(fn: () => unknown): { status?: number; code?: string } {
  try {
    fn();
  } catch (error) {
    return error as { status?: number; code?: string };
  }
  throw new Error('não lançou');
}

const item = (i: number) => ({
  investmentId: `asset-${i % 3}`,
  operationId: `op-${i}`,
  brokerId: 'btg',
});

describe('parseBatchUpdateOperations', () => {
  it('aceita 1 e 400 itens, preservando índice/investmentId/operationId', () => {
    expect(parseBatchUpdateOperations({ operations: [item(0)] })).toHaveLength(1);
    const parsed = parseBatchUpdateOperations({
      operations: Array.from({ length: MAX_BATCH_OPERATIONS }, (_, i) => item(i)),
    });
    expect(parsed).toHaveLength(400);
    expect(parsed[399]).toMatchObject({ index: 399, operationId: 'op-399' });
  });

  it('401 itens é 413 batch-too-large orientando fatiar', () => {
    const error = errorInfo(() =>
      parseBatchUpdateOperations({
        operations: Array.from({ length: 401 }, (_, i) => item(i)),
      })
    );
    expect(error.status).toBe(413);
    expect(error.code).toBe('batch-too-large');
  });

  it('rejeita operationId ausente, com barra e repetido no lote', () => {
    expect(
      errorInfo(() =>
        parseBatchUpdateOperations({ operations: [{ investmentId: 'a1', brokerId: 'btg' }] })
      ).status
    ).toBe(400);
    expect(
      errorInfo(() =>
        parseBatchUpdateOperations({
          operations: [{ investmentId: 'a1', operationId: 'a/b' }],
        })
      ).status
    ).toBe(400);
    expect(
      errorInfo(() =>
        parseBatchUpdateOperations({
          operations: [
            { investmentId: 'a1', operationId: 'op-1', brokerId: 'btg' },
            { investmentId: 'a1', operationId: 'op-1', quantity: 10 },
          ],
        })
      ).status
    ).toBe(400);
    // Typo e campo não editável são erro, não unchanged silencioso.
    expect(
      errorInfo(() =>
        parseBatchUpdateOperations({
          operations: [{ investmentId: 'a1', operationId: 'op-1', brokerID: 'btg' }],
        })
      ).status
    ).toBe(400);
    expect(
      errorInfo(() =>
        parseBatchUpdateOperations({
          operations: [{ investmentId: 'a1', operationId: 'op-1', externalId: 'x' }],
        })
      ).status
    ).toBe(400);
  });
});

describe('parseQuotaBudget', () => {
  const defaults = { maxEstimatedReads: 5000, maxEstimatedWrites: 450 };

  it('ausente usa o teto da rota; parcial completa com o padrão', () => {
    expect(parseQuotaBudget({}, defaults)).toEqual(defaults);
    expect(parseQuotaBudget({ quotaBudget: { maxEstimatedReads: 100 } }, defaults)).toEqual({
      maxEstimatedReads: 100,
      maxEstimatedWrites: 450,
    });
  });

  it('rejeita chave desconhecida (typo não cai no teto da rota)', () => {
    expect(
      errorInfo(() => parseQuotaBudget({ quotaBudget: { maxEstimatedRead: 10 } }, defaults))
        .status
    ).toBe(400);
  });

  it('rejeita não-objeto, zero, fracionário e acima do teto da rota', () => {
    expect(errorInfo(() => parseQuotaBudget({ quotaBudget: 10 }, defaults)).status).toBe(400);
    expect(
      errorInfo(() => parseQuotaBudget({ quotaBudget: { maxEstimatedReads: 0 } }, defaults))
        .status
    ).toBe(400);
    expect(
      errorInfo(() => parseQuotaBudget({ quotaBudget: { maxEstimatedWrites: 1.5 } }, defaults))
        .status
    ).toBe(400);
    expect(
      errorInfo(() => parseQuotaBudget({ quotaBudget: { maxEstimatedReads: 5001 } }, defaults))
        .status
    ).toBe(400);
  });
});

describe('assertWithinQuotaBudget', () => {
  it('dentro do orçamento passa; acima é 413 quota-budget-exceeded', () => {
    const budget = { maxEstimatedReads: 100, maxEstimatedWrites: 50 };
    expect(() =>
      assertWithinQuotaBudget({ estimatedReads: 100, estimatedWrites: 50 }, budget, 'Lote')
    ).not.toThrow();
    const error = errorInfo(() =>
      assertWithinQuotaBudget({ estimatedReads: 101, estimatedWrites: 1 }, budget, 'Lote')
    );
    expect(error.status).toBe(413);
    expect(error.code).toBe('quota-budget-exceeded');
    expect(
      errorInfo(() =>
        assertWithinQuotaBudget({ estimatedReads: 1, estimatedWrites: 51 }, budget, 'Lote')
      ).status
    ).toBe(413);
  });
});

describe('estimateBatchUpdateUsage', () => {
  it('conta ativos distintos + operações + configurações + idempotência', () => {
    const items = parseBatchUpdateOperations({
      operations: [item(0), item(1), item(2), item(3)],
    });
    // 3 ativos distintos, 4 operações, 1 leitura de brokerSettings.
    // Escritas no pré-voo são limite inferior (no-op desconhecido);
    // a conferência autoritativa é a final, antes do commit.
    expect(estimateBatchUpdateUsage(items, false)).toEqual({
      estimatedReads: 3 + 4 + 1,
      estimatedWrites: 0,
    });
    expect(estimateBatchUpdateUsage(items, true)).toEqual({
      estimatedReads: 1 + 3 + 4 + 1,
      estimatedWrites: 2,
    });
  });

  it('sem brokerId explícito não lê configurações; brokerId null também não', () => {
    const items = parseBatchUpdateOperations({
      operations: [
        { investmentId: 'a1', operationId: 'op-1', quantity: 10 },
        { investmentId: 'a1', operationId: 'op-2', brokerId: null },
      ],
    });
    expect(estimateBatchUpdateUsage(items, false).estimatedReads).toBe(1 + 2);
  });

  it('723 vínculos fatiados em 400+323 estimam centenas de leituras, não milhares', () => {
    const first = parseBatchUpdateOperations({
      operations: Array.from({ length: 400 }, (_, i) => ({
        investmentId: `asset-${i % 54}`,
        operationId: `op-${i}`,
        brokerId: 'btg',
      })),
    });
    const usage = estimateBatchUpdateUsage(first, true);
    expect(usage.estimatedReads).toBe(1 + 54 + 400 + 1);
    // Pré-voo não aborta o caso de uso: escritas reais (402) cabem no
    // teto de 450 e são conferidas antes do commit.
    expect(usage.estimatedWrites).toBe(2);
    expect(() =>
      assertWithinQuotaBudget(usage, { maxEstimatedReads: 5000, maxEstimatedWrites: 450 }, 'Lote')
    ).not.toThrow();
  });
});

describe('isOperationUpdateNoop', () => {
  it('campos iguais (updatedAt fora) é no-op; campo ausente conta como null', () => {
    expect(
      isOperationUpdateNoop(
        { brokerId: 'btg', quantity: 100 },
        { brokerId: 'btg', quantity: 100, incomeKind: null, updatedAt: 'server' }
      )
    ).toBe(true);
  });

  it('qualquer diferença é escrita', () => {
    expect(isOperationUpdateNoop({ brokerId: 'clear' }, { brokerId: 'btg' })).toBe(false);
    expect(isOperationUpdateNoop({ quantity: 100 }, { quantity: 101 })).toBe(false);
  });

  it('data compara por milissegundo do Timestamp', () => {
    const date = Timestamp.fromMillis(1_700_000_000_000);
    expect(isOperationUpdateNoop({ date }, { date: Timestamp.fromMillis(1_700_000_000_000) })).toBe(
      true
    );
    expect(isOperationUpdateNoop({ date }, { date: Timestamp.fromMillis(1_700_000_001_000) })).toBe(
      false
    );
  });
});
