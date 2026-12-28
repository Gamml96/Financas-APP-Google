import { describe, expect, it } from 'vitest';
import {
  assetDisplayLabel,
  assetDisplayName,
  automaticAssetName,
  effectiveNickname,
} from '../src/services/assetDisplayName';
import type { Investment } from '../src/services/investments';

function asset(partial: Partial<Investment>): Investment {
  return { id: 'a1', userId: 'u1', name: '', type: 'stock', ...partial };
}

describe('nome automático do ativo', () => {
  it('ação/FII/ETF: ticker em destaque, oficial da cotação como subtítulo', () => {
    const display = assetDisplayName(
      asset({ name: 'PETR4', ticker: 'PETR4' }),
      'Petróleo Brasileiro S.A. - Petrobras'
    );
    expect(display.title).toBe('PETR4');
    expect(display.subtitle).toBe('Petróleo Brasileiro S.A. - Petrobras');
    expect(display.nickname).toBeNull();
  });

  it('sem nome oficial, subtítulo é a classe (não inventa empresa)', () => {
    expect(assetDisplayName(asset({ name: 'HGLG11', type: 'fii', ticker: 'HGLG11' })).subtitle).toBe('FII');
  });

  it('apelido preenchido vai em destaque, ticker/produto embaixo', () => {
    const display = assetDisplayName(
      asset({ name: 'PETR4', ticker: 'PETR4', nickname: 'Petro da reserva' }),
      'Petrobras'
    );
    expect(display.title).toBe('Petro da reserva');
    expect(display.subtitle).toBe('PETR4 · Petrobras');
  });

  it('legado: name diferente do ticker vira apelido, sem apagar o que foi escrito', () => {
    const legacy = asset({ name: 'Petrobras PN', ticker: 'PETR4' });
    expect(effectiveNickname(legacy)).toBe('Petrobras PN');
    expect(assetDisplayName(legacy).title).toBe('Petrobras PN');
    expect(assetDisplayName(legacy).subtitle).toBe('PETR4');
  });

  it('legado: name igual ao ticker (qualquer caixa) é automático, sem apelido', () => {
    expect(effectiveNickname(asset({ name: 'petr4', ticker: 'PETR4' }))).toBeNull();
  });

  it('apelido limpo no Editar (null) volta ao automático mesmo com name legado', () => {
    const cleared = asset({ name: 'Petrobras PN', ticker: 'PETR4', nickname: null });
    expect(effectiveNickname(cleared)).toBeNull();
    expect(assetDisplayName(cleared).title).toBe('PETR4');
  });

  it('fundo: nome oficial CVM guardado em name, sem apelido legado', () => {
    const fund = asset({ name: 'XP MALLS FUNDO DE INVESTIMENTO', type: 'fund', fundCnpj: '12345678000190' });
    expect(automaticAssetName(fund)).toBe('XP MALLS FUNDO DE INVESTIMENTO');
    expect(effectiveNickname(fund)).toBeNull();
    const nicknamed = assetDisplayName({ ...fund, nickname: 'Shoppings' });
    expect(nicknamed.title).toBe('Shoppings');
    expect(nicknamed.subtitle).toBe('XP MALLS FUNDO DE INVESTIMENTO');
  });

  it('renda fixa: produto pela configuração, instituição das notas como subtítulo', () => {
    const fi = asset({
      name: 'Renda Fixa · 110% do CDI',
      type: 'fixed_income',
      notes: 'BTG',
      fixedIncome: { rateType: 'post', indexer: 'cdi', postMode: 'percent', indexPercent: 110, base: 252 },
    });
    const display = assetDisplayName(fi);
    expect(display.title).toBe('Renda Fixa · 110% do CDI');
    expect(display.subtitle).toBe('BTG');
  });

  it('renda fixa legada com nome livre vira apelido', () => {
    const legacy = asset({
      name: 'CDB Banco Inter',
      type: 'fixed_income',
      fixedIncome: { rateType: 'post', indexer: 'cdi', postMode: 'percent', indexPercent: 110, base: 252 },
    });
    expect(assetDisplayName(legacy).title).toBe('CDB Banco Inter');
    expect(assetDisplayName(legacy).subtitle).toBe('Renda Fixa · 110% do CDI');
  });

  it('label único para exclusão/ordenação junta título e subtítulo', () => {
    expect(assetDisplayLabel(asset({ name: 'PETR4', ticker: 'PETR4', nickname: 'Petro' }))).toBe(
      'Petro (PETR4)'
    );
  });
});
