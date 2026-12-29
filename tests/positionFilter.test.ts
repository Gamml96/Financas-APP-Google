import { describe, expect, it } from 'vitest';
import {
  countPositions,
  filterPositions,
  matchesAssetSearch,
  positionStatus,
} from '../src/services/positionFilter';
import type { Investment } from '../src/services/investments';

function asset(partial: Partial<Investment>): Investment {
  return { id: 'a1', userId: 'u1', name: '', type: 'stock', ...partial };
}

function item(id: string, quantity: number, hasHistory: boolean, partial: Partial<Investment> = {}) {
  return { asset: asset({ id, name: id, ticker: id, ...partial }), quantity, hasHistory };
}

describe('filtro de posições (Ativas / Encerradas / Todas)', () => {
  it('quantidade > 0 é ativa, mesmo fracionária', () => {
    expect(positionStatus(1000, true)).toBe('active');
    expect(positionStatus(13.11, true)).toBe('active');
    expect(positionStatus(0.0001, true)).toBe('active');
  });

  it('quantidade 0 com histórico é encerrada', () => {
    expect(positionStatus(0, true)).toBe('closed');
    // resíduo de ponto flutuante não vira posição ativa
    expect(positionStatus(1e-12, true)).toBe('closed');
  });

  it('recém-cadastrado sem operação aparece em Ativas (não some da página)', () => {
    expect(positionStatus(0, false)).toBe('active');
  });

  it('contadores dos chips somam o total', () => {
    const items = [
      item('BBAS3', 1000, true),
      item('MXRF11', 608, true, { type: 'fii' }),
      item('PETR4', 0, true),
      item('VALE3', 0, true),
      item('NOVO3', 0, false),
    ];
    expect(countPositions(items)).toEqual({ active: 3, closed: 2, all: 5 });
  });

  it('padrão Ativas esconde encerradas; Encerradas mostra só elas; Todas mostra tudo', () => {
    const items = [item('BBAS3', 1000, true), item('PETR4', 0, true), item('VALE3', 0, true)];
    expect(filterPositions(items, 'active', '').map((i) => i.asset.id)).toEqual(['BBAS3']);
    expect(filterPositions(items, 'closed', '').map((i) => i.asset.id)).toEqual(['PETR4', 'VALE3']);
    expect(filterPositions(items, 'all', '').map((i) => i.asset.id)).toEqual(['BBAS3', 'PETR4', 'VALE3']);
  });

  it('busca encontra encerrada mesmo com filtro em Ativas', () => {
    const items = [item('BBAS3', 1000, true), item('PETR4', 0, true)];
    expect(filterPositions(items, 'active', 'petr').map((i) => i.asset.id)).toEqual(['PETR4']);
    expect(filterPositions(items, 'closed', 'bbas').map((i) => i.asset.id)).toEqual(['BBAS3']);
  });

  it('busca sem acento/caixa, por ticker, nome e apelido', () => {
    const fundo = asset({ id: 'f1', name: 'Itaú Janeiro FIC', type: 'fund' });
    expect(matchesAssetSearch(fundo, 'itau janeiro')).toBe(true);
    expect(matchesAssetSearch(fundo, 'JANEIRO')).toBe(true);
    expect(matchesAssetSearch(fundo, 'patria')).toBe(false);

    const comApelido = asset({ id: 's1', name: 'PETR4', ticker: 'PETR4', nickname: 'Petro da reserva' });
    expect(matchesAssetSearch(comApelido, 'reserva')).toBe(true);
    expect(matchesAssetSearch(comApelido, 'petr4')).toBe(true);
    expect(matchesAssetSearch(comApelido, '  ')).toBe(true);
  });
});
