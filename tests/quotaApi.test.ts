import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_BATCH_BODY_BYTES,
  MAX_BATCH_OPERATIONS,
  chunkArray,
  compareInvestmentOrder,
  decodeInvestmentsCursor,
  deterministicOperationId,
  encodeInvestmentsCursor,
  isAlreadyExistsError,
  operationDedupKey,
  paginateInvestments,
  parseBatchOperations,
  parseBooleanQueryParam,
  parseInvestmentsLimit,
  readBody,
  serializeBasicInvestment,
} from '../api/v1';

// Helpers puros das rotas enxutas de cota (sem Firestore real): id
// determinístico, envelope do lote, chunks `in`, cursor/paginação e
// parsing de query. Os handlers em si dependem do Firestore e ficam para
// validação no preview.

function errorInfo(fn: () => unknown): { status?: number; code?: string } {
  try {
    fn();
  } catch (error) {
    return error as { status?: number; code?: string };
  }
  throw new Error('não lançou');
}

describe('deterministicOperationId', () => {
  it('é ext- + sha256(uid|investmentId|externalId), estável', () => {
    const expected = `ext-${createHash('sha256').update('u1|asset1|b3-123').digest('hex')}`;
    expect(deterministicOperationId('u1', 'asset1', 'b3-123')).toBe(expected);
    expect(deterministicOperationId('u1', 'asset1', 'b3-123')).toBe(expected);
  });

  it('muda com usuário, ativo ou externalId (escopo do dedup)', () => {
    const base = deterministicOperationId('u1', 'asset1', 'b3-123');
    expect(deterministicOperationId('u2', 'asset1', 'b3-123')).not.toBe(base);
    expect(deterministicOperationId('u1', 'asset2', 'b3-123')).not.toBe(base);
    expect(deterministicOperationId('u1', 'asset1', 'b3-124')).not.toBe(base);
    // Mesmo externalId em outro ativo não é duplicado deste.
    expect(operationDedupKey('asset1', 'b3-123')).not.toBe(
      operationDedupKey('asset2', 'b3-123')
    );
  });
});

describe('chunkArray (in de 30)', () => {
  it('fatia 400 externalIds em chunks de até 30', () => {
    const chunks = chunkArray(
      Array.from({ length: 400 }, (_, i) => `ext-${i}`),
      30
    );
    expect(chunks).toHaveLength(14);
    expect(chunks.slice(0, 13).every((chunk) => chunk.length === 30)).toBe(true);
    expect(chunks[13]).toHaveLength(10);
    expect(chunks.flat()).toHaveLength(400);
  });

  it('lista vazia não gera query', () => {
    expect(chunkArray([], 30)).toEqual([]);
  });
});

describe('parseBatchOperations', () => {
  const item = (i: number) => ({
    investmentId: `asset-${i % 3}`,
    type: 'derivative',
    externalId: `b3-${i}`,
  });

  it('aceita 1 e 400 operações, preservando índice/investmentId/externalId', () => {
    expect(parseBatchOperations({ operations: [item(0)] })).toHaveLength(1);
    const parsed = parseBatchOperations({
      operations: Array.from({ length: MAX_BATCH_OPERATIONS }, (_, i) => item(i)),
    });
    expect(parsed).toHaveLength(400);
    expect(parsed[399]).toMatchObject({ index: 399, externalId: 'b3-399' });
  });

  it('401 operações é 413 batch-too-large orientando fatiar', () => {
    const error = errorInfo(() =>
      parseBatchOperations({
        operations: Array.from({ length: 401 }, (_, i) => item(i)),
      })
    );
    expect(error.status).toBe(413);
    expect(error.code).toBe('batch-too-large');
  });

  it('rejeita envelope vazio, item sem investmentId e id com barra', () => {
    expect(errorInfo(() => parseBatchOperations({})).status).toBe(400);
    expect(errorInfo(() => parseBatchOperations({ operations: [] })).status).toBe(400);
    expect(
      errorInfo(() => parseBatchOperations({ operations: [{ type: 'buy' }] })).status
    ).toBe(400);
    expect(
      errorInfo(() =>
        parseBatchOperations({ operations: [{ investmentId: 'a/b', type: 'buy' }] })
      ).status
    ).toBe(400);
  });

  it('externalId ausente vira string vazia (sem dedup)', () => {
    const [parsed] = parseBatchOperations({
      operations: [{ investmentId: 'asset-1', type: 'buy' }],
    });
    expect(parsed.externalId).toBe('');
  });
});

describe('readBody com limite do lote', () => {
  const reqWith = (body: unknown, contentLength?: string) =>
    ({
      headers: contentLength ? { 'content-length': contentLength } : {},
      body,
    }) as never;

  it('256 KB só quando o limite maior é pedido', () => {
    const big = { operations: [{ investmentId: 'a', notes: 'x'.repeat(40 * 1024) }] };
    expect(errorInfo(() => readBody(reqWith(big))).status).toBe(413);
    expect(readBody(reqWith(big), MAX_BATCH_BODY_BYTES)).toEqual(big);
  });

  it('acima de 256 KB continua 413 mesmo no lote', () => {
    const huge = { operations: [{ investmentId: 'a', notes: 'x'.repeat(300 * 1024) }] };
    expect(errorInfo(() => readBody(reqWith(huge), MAX_BATCH_BODY_BYTES)).status).toBe(413);
    expect(
      errorInfo(() => readBody(reqWith({}, String(300 * 1024)), MAX_BATCH_BODY_BYTES)).status
    ).toBe(413);
  });
});

describe('query params da listagem enxuta', () => {
  it('parseBooleanQueryParam: 1/true liga, 0/false desliga, resto é 400', () => {
    expect(parseBooleanQueryParam('1', 'summary', false)).toBe(true);
    expect(parseBooleanQueryParam('true', 'summary', false)).toBe(true);
    expect(parseBooleanQueryParam('0', 'includeOperations', true)).toBe(false);
    expect(parseBooleanQueryParam(undefined, 'detail', false)).toBe(false);
    expect(errorInfo(() => parseBooleanQueryParam('sim', 'summary', false)).status).toBe(400);
  });

  it('parseInvestmentsLimit: 1–200, corta acima, rejeita inválido', () => {
    expect(parseInvestmentsLimit(undefined)).toBeNull();
    expect(parseInvestmentsLimit('50')).toBe(50);
    expect(parseInvestmentsLimit('500')).toBe(200);
    expect(errorInfo(() => parseInvestmentsLimit('0')).status).toBe(400);
    expect(errorInfo(() => parseInvestmentsLimit('abc')).status).toBe(400);
  });
});

describe('paginação de investimentos (ordem de hoje + cursor)', () => {
  const assets = [
    { id: 'f1', name: 'KNRI11', type: 'fii' as const },
    { id: 's2', name: 'PETR4', type: 'stock' as const },
    { id: 's1', name: 'BBAS3', type: 'stock' as const },
    { id: 'r1', name: 'Tesouro Selic 2029', type: 'fixed_income' as const },
    { id: 'e1', name: 'BOVA11', type: 'etf' as const },
  ];
  const sorted = [...assets].sort(compareInvestmentOrder);

  it('ordena por tipo (stock, fii, etf, fund, fixed_income) e nome', () => {
    expect(sorted.map((asset) => asset.id)).toEqual(['s1', 's2', 'f1', 'e1', 'r1']);
  });

  it('páginas com cursor cobrem tudo sem repetir nem pular', () => {
    const first = paginateInvestments(sorted, 2, null);
    expect(first.page.map((asset) => asset.id)).toEqual(['s1', 's2']);
    expect(first.hasMore).toBe(true);

    const second = paginateInvestments(
      sorted,
      2,
      decodeInvestmentsCursor(first.nextCursor as string)
    );
    expect(second.page.map((asset) => asset.id)).toEqual(['f1', 'e1']);
    expect(second.hasMore).toBe(true);

    const third = paginateInvestments(
      sorted,
      2,
      decodeInvestmentsCursor(second.nextCursor as string)
    );
    expect(third.page.map((asset) => asset.id)).toEqual(['r1']);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  it('cursor é a chave de ordenação do último item e inválido é 400', () => {
    const cursor = decodeInvestmentsCursor(encodeInvestmentsCursor(sorted[1]));
    expect(cursor).toMatchObject({ name: 'PETR4', id: 's2' });
    expect(errorInfo(() => decodeInvestmentsCursor('não-é-cursor')).status).toBe(400);
    expect(
      errorInfo(() =>
        decodeInvestmentsCursor(
          Buffer.from(JSON.stringify({ typeOrder: 99, name: 'X', id: 'y' })).toString(
            'base64url'
          )
        )
      ).status
    ).toBe(400);
  });
});

describe('serializeBasicInvestment (?summary=1)', () => {
  it('só campos básicos, sem posição nem operações', () => {
    const basic = serializeBasicInvestment({
      id: 'a1',
      userId: 'u1',
      name: 'KNRI11',
      nickname: null,
      type: 'fii',
      ticker: 'KNRI11',
      manualValue: null,
      manualValueAt: null,
      fundCnpj: null,
      fundSubclass: null,
      fixedIncome: null,
      tesouro: null,
      notes: 'não vai',
      externalId: 'ext-asset',
      createdAt: null,
      updatedAt: null,
    });
    expect(basic).toMatchObject({ id: 'a1', name: 'KNRI11', type: 'fii', ticker: 'KNRI11' });
    expect(basic).not.toHaveProperty('operations');
    expect(basic).not.toHaveProperty('position');
    expect(basic).not.toHaveProperty('notes');
    expect(basic).not.toHaveProperty('userId');
  });
});

describe('isAlreadyExistsError (corrida de create)', () => {
  it('reconhece código gRPC 6 e variantes textuais', () => {
    expect(isAlreadyExistsError({ code: 6 })).toBe(true);
    expect(isAlreadyExistsError({ code: 'already-exists' })).toBe(true);
    expect(isAlreadyExistsError(new Error('ALREADY_EXISTS: document exists'))).toBe(true);
    expect(isAlreadyExistsError(new Error('permission denied'))).toBe(false);
    expect(isAlreadyExistsError(null)).toBe(false);
  });
});
