import { describe, expect, it } from 'vitest';
import {
  filterDuplicates,
  hashGroupId,
  isDuplicate,
  markImported,
  toDateKey,
  transactionKey,
} from '../src/services/faturaDedup';
import type { FaturaTransaction } from '../src/services/faturaService';

function tx(partial: Partial<FaturaTransaction>): FaturaTransaction {
  return {
    date: '2026-10-05',
    description: 'LOJA EXEMPLO',
    amount: 100,
    category: 'Compras',
    type: 'purchase',
    ...partial,
  };
}

describe('toDateKey', () => {
  it('aceita string ISO, Date, Timestamp-like e {seconds}', () => {
    expect(toDateKey('2026-10-05')).toBe('2026-10-05');
    expect(toDateKey(new Date(2026, 9, 5, 15, 30))).toBe('2026-10-05');
    expect(toDateKey({ toDate: () => new Date(2026, 9, 5) })).toBe('2026-10-05');
    const seconds = Math.floor(new Date(2026, 9, 5, 12).getTime() / 1000);
    expect(toDateKey({ seconds })).toBe('2026-10-05');
  });

  it('retorna vazio para valores inválidos', () => {
    expect(toDateKey(null)).toBe('');
    expect(toDateKey(undefined)).toBe('');
    expect(toDateKey('não é data')).toBe('');
  });
});

describe('chaves de deduplicação', () => {
  it('transactionKey normaliza descrição e valor', () => {
    expect(transactionKey({ date: '2026-10-05', description: '  Loja Exemplo ', amount: 100 })).toBe(
      '2026-10-05|loja exemplo|100.00'
    );
  });

  it('hashGroupId usa descrição + total de parcelas (sem o valor)', () => {
    expect(hashGroupId({ description: 'Loja Exemplo', installmentTotal: 3 })).toBe(
      'fatura-loja exemplo-3'
    );
    // Formato do Firestore (installment/totalInstallments) gera a mesma chave
    expect(hashGroupId({ description: 'LOJA EXEMPLO', totalInstallments: 3 })).toBe(
      'fatura-loja exemplo-3'
    );
  });
});

describe('isDuplicate / markImported / filterDuplicates', () => {
  it('detecta avulsa já importada por data + descrição + valor', () => {
    const groups = new Map<string, number[]>();
    const byDate = new Map<string, boolean>();
    markImported(groups, byDate, tx({}));
    expect(isDuplicate(groups, byDate, tx({}))).toBe(true);
    expect(isDuplicate(groups, byDate, tx({ amount: 101 }))).toBe(false);
    expect(isDuplicate(groups, byDate, tx({ date: '2026-10-06' }))).toBe(false);
  });

  it('parcelada: tolera ajuste de centavos/IOF entre parcelas da mesma compra', () => {
    const groups = new Map<string, number[]>();
    const byDate = new Map<string, boolean>();
    // Parcela já salva no Firestore (formato installment/totalInstallments)
    markImported(groups, byDate, {
      date: '2026-08-12',
      description: 'LOJA EXEMPLO',
      amount: 100,
      installment: 1,
      totalInstallments: 3,
    } as any);
    // Próxima fatura traz a parcela 2/3 com valor levemente ajustado
    expect(
      isDuplicate(groups, byDate, tx({ date: '2026-09-12', amount: 100.4, installmentNumber: 2, installmentTotal: 3 }))
    ).toBe(true);
    // Valor muito diferente = outra compra com a mesma descrição
    expect(
      isDuplicate(groups, byDate, tx({ date: '2026-09-12', amount: 150, installmentNumber: 2, installmentTotal: 3 }))
    ).toBe(false);
    // Total de parcelas diferente = outra compra
    expect(
      isDuplicate(groups, byDate, tx({ date: '2026-09-12', amount: 100, installmentNumber: 2, installmentTotal: 6 }))
    ).toBe(false);
  });

  it('filterDuplicates separa novas de já importadas e deduplica dentro do lote', () => {
    const groups = new Map<string, number[]>();
    const byDate = new Map<string, boolean>();
    markImported(groups, byDate, tx({ description: 'JA IMPORTADA', amount: 10 }));

    const lote = [
      tx({ description: 'JA IMPORTADA', amount: 10 }),
      tx({ description: 'NOVA', amount: 20 }),
      tx({ description: 'NOVA', amount: 20 }),
      tx({ description: 'PARCELADA', amount: 50, installmentNumber: 1, installmentTotal: 2 }),
    ];
    const { newTransactions, skipped } = filterDuplicates(lote, groups, byDate);
    expect(newTransactions.map((t) => t.description)).toEqual(['NOVA', 'PARCELADA']);
    expect(skipped).toHaveLength(2);
  });
});
