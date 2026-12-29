import { describe, expect, it } from 'vitest';
import { findExistingAsset } from '../src/services/assetIdentity';
import type { Investment } from '../src/services/investments';

function asset(partial: Partial<Investment>): Investment {
  return { id: 'a1', userId: 'u1', name: '', type: 'stock', ...partial };
}

const pssa = asset({ id: 'pssa', name: 'PSSA3', ticker: 'PSSA3' });
const mxrf = asset({ id: 'mxrf', name: 'MXRF11', ticker: 'MXRF11', type: 'fii' });
const fundo = asset({
  id: 'fundo1',
  name: 'Fundo Exemplo',
  type: 'fund',
  fundCnpj: '12345678000190',
});
const fundoSubA = asset({
  id: 'fundoA',
  name: 'Fundo Exemplo A',
  type: 'fund',
  fundCnpj: '12345678000190',
  fundSubclass: 'classe-a',
});
const fundoSubB = asset({
  id: 'fundoB',
  name: 'Fundo Exemplo B',
  type: 'fund',
  fundCnpj: '12345678000190',
  fundSubclass: 'classe-b',
});
const tesouro = asset({
  id: 'tesouro2032',
  name: 'Tesouro IPCA+ 2032',
  type: 'fixed_income',
  tesouro: { family: 'ipca', maturity: '2032-08-15' },
});
const cdb1 = asset({ id: 'cdb1', name: 'Renda Fixa · 102,5% do CDI', type: 'fixed_income' });
const cdb2 = asset({ id: 'cdb2', name: 'Renda Fixa · 104% do CDI', type: 'fixed_income' });

describe('detecção de ativo já existente (sem card duplicado)', () => {
  it('ticker igual casa, normalizando caixa, .SA e pontuação', () => {
    expect(findExistingAsset([pssa], { type: 'stock', ticker: 'pssa3' })?.id).toBe('pssa');
    expect(findExistingAsset([pssa], { type: 'stock', ticker: 'PSSA3.SA' })?.id).toBe('pssa');
    expect(findExistingAsset([pssa], { type: 'stock', ticker: ' pssa3 ' })?.id).toBe('pssa');
  });

  it('mesmo papel com tipo trocado no formulário ainda casa (ação x FII x ETF)', () => {
    expect(findExistingAsset([mxrf], { type: 'stock', ticker: 'MXRF11' })?.id).toBe('mxrf');
    expect(findExistingAsset([pssa], { type: 'etf', ticker: 'PSSA3' })?.id).toBe('pssa');
  });

  it('ticker diferente ou vazio não casa', () => {
    expect(findExistingAsset([pssa], { type: 'stock', ticker: 'BBAS3' })).toBeNull();
    expect(findExistingAsset([pssa], { type: 'stock', ticker: '' })).toBeNull();
    expect(findExistingAsset([pssa], { type: 'stock' })).toBeNull();
  });

  it('fundo casa pelo CNPJ, com ou sem máscara', () => {
    expect(
      findExistingAsset([fundo], { type: 'fund', fundCnpj: '12.345.678/0001-90' })?.id
    ).toBe('fundo1');
    expect(findExistingAsset([fundo], { type: 'fund', fundCnpj: '99999999000199' })).toBeNull();
    expect(findExistingAsset([fundo], { type: 'fund' })).toBeNull();
  });

  it('fundo com subclasses: só casa a subclasse exata', () => {
    const assets = [fundoSubA, fundoSubB];
    expect(
      findExistingAsset(assets, {
        type: 'fund',
        fundCnpj: '12345678000190',
        fundSubclass: 'classe-b',
      })?.id
    ).toBe('fundoB');
    // subclasse nova do mesmo fundo ganha card próprio
    expect(
      findExistingAsset(assets, {
        type: 'fund',
        fundCnpj: '12345678000190',
        fundSubclass: 'classe-c',
      })
    ).toBeNull();
    // sem subclasse e dois cards do mesmo CNPJ: ambíguo, não bloqueia
    expect(findExistingAsset(assets, { type: 'fund', fundCnpj: '12345678000190' })).toBeNull();
  });

  it('Tesouro casa pelo mesmo título (família + vencimento)', () => {
    expect(
      findExistingAsset([tesouro], {
        type: 'fixed_income',
        tesouro: { family: 'ipca', maturity: '2032-08-15' },
      })?.id
    ).toBe('tesouro2032');
    expect(
      findExistingAsset([tesouro], {
        type: 'fixed_income',
        tesouro: { family: 'ipca', maturity: '2035-05-15' },
      })
    ).toBeNull();
    expect(
      findExistingAsset([tesouro], {
        type: 'fixed_income',
        tesouro: { family: 'selic', maturity: '2032-08-15' },
      })
    ).toBeNull();
  });

  it('renda fixa genérica nunca casa: dois CDBs podem coexistir', () => {
    expect(findExistingAsset([cdb1, cdb2], { type: 'fixed_income' })).toBeNull();
    expect(findExistingAsset([cdb1], { type: 'fixed_income', tesouro: null })).toBeNull();
  });
});
