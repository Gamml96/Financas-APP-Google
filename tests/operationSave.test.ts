import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOperationDocData, operationSaveErrorMessage } from '../src/services/operationSave';

describe('buildOperationDocData', () => {
  it('ajuste Tesouro corrigir quantidade só com quantidade salva sem undefined e com adjustMode', () => {
    // Caso do Gabriel em 28/12/2026: 13,11 títulos, valor e taxa vazios.
    const data = buildOperationDocData({
      type: 'adjust',
      quantity: 13.11,
      unitPrice: 0,
      amount: 0,
      quotaDate: null,
      contractedRate: null,
      adjustMode: 'reconcile',
      editing: false,
    });
    expect(data).toEqual({
      type: 'adjust',
      quantity: 13.11,
      unitPrice: 0,
      amount: 0,
      adjustMode: 'reconcile',
    });
    expect(Object.values(data)).not.toContain(undefined);
  });

  it('redefinir posição grava adjustMode initial e taxa contratada', () => {
    const data = buildOperationDocData({
      type: 'adjust',
      quantity: 13.11,
      unitPrice: 400,
      amount: 5244,
      quotaDate: null,
      contractedRate: 8.25,
      adjustMode: 'initial',
      editing: false,
    });
    expect(data.adjustMode).toBe('initial');
    expect(data.contractedRate).toBe(8.25);
  });

  it('edição limpa campos anuláveis com null, sem undefined', () => {
    const data = buildOperationDocData({
      type: 'buy',
      quantity: 1,
      unitPrice: 10,
      amount: 10,
      quotaDate: null,
      contractedRate: null,
      editing: true,
    });
    expect(data.quotaDate).toBeNull();
    expect(data.contractedRate).toBeNull();
    expect(data.adjustMode).toBeNull();
    expect(Object.values(data)).not.toContain(undefined);
  });
});

describe('operationSaveErrorMessage', () => {
  it('permission-denied não culpa a conexão', () => {
    const message = operationSaveErrorMessage({ code: 'permission-denied' }, false);
    expect(message).toContain('recusou a gravação');
    expect(message).not.toContain('conexão');
  });

  it('unavailable culpa a conexão', () => {
    expect(operationSaveErrorMessage({ code: 'unavailable' }, false)).toContain('conexão');
  });
});

describe('firestore.rules', () => {
  it('aceita operação adjust/income com adjustMode, contractedRate e incomeKind', () => {
    const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    expect(rules).toContain("data.type in ['buy', 'sell', 'adjust', 'income', 'corporate']");
    expect(rules).toContain(
      "data.incomeKind in ['dividend', 'jcp', 'fund_income', 'interest', 'lending', 'reimbursement', 'other']"
    );
    expect(rules).toContain("data.adjustMode in ['reconcile', 'initial']");
    expect(rules).toContain("optNum(data, 'contractedRate')");
  });
});
