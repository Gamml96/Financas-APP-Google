import { describe, expect, it } from 'vitest';
import {
  formatCnpj,
  isPlaceholderFundName,
  pickExactFundResult,
  type FundSearchResult,
} from '../src/services/investmentFunds';

const CNPJ = '00829282000134';

describe('isPlaceholderFundName', () => {
  it('detecta o legado "Fundo <CNPJ>" do mesmo CNPJ', () => {
    expect(isPlaceholderFundName(`Fundo ${formatCnpj(CNPJ)}`, CNPJ)).toBe(true);
    expect(isPlaceholderFundName(`fundo ${CNPJ}`, formatCnpj(CNPJ))).toBe(true);
    expect(isPlaceholderFundName('Fundo', CNPJ)).toBe(true);
    expect(isPlaceholderFundName('', CNPJ)).toBe(true);
    expect(isPlaceholderFundName(null, CNPJ)).toBe(true);
  });

  it('não confunde nome oficial nem placeholder de outro CNPJ', () => {
    expect(isPlaceholderFundName('ITAU EMPRESA RENDA FIXA FI', CNPJ)).toBe(false);
    expect(isPlaceholderFundName('FUNDO DE INVESTIMENTO EM COTAS', CNPJ)).toBe(false);
    expect(isPlaceholderFundName(`Fundo ${formatCnpj('11222333000181')}`, CNPJ)).toBe(false);
  });

  it('sem CNPJ de referência, "Fundo <número>" é provisório', () => {
    expect(isPlaceholderFundName(`Fundo ${formatCnpj(CNPJ)}`)).toBe(true);
  });
});

describe('pickExactFundResult', () => {
  const results: FundSearchResult[] = [
    { cnpj: '11222333000181', name: 'OUTRO FUNDO', type: 'FI' },
    { cnpj: CNPJ, name: 'FUNDO OFICIAL CVM', type: 'FI' },
    { cnpj: CNPJ, name: '  ', type: 'FI' },
  ];

  it('escolhe só o CNPJ exato com nome', () => {
    expect(pickExactFundResult(results, formatCnpj(CNPJ))?.name).toBe('FUNDO OFICIAL CVM');
  });

  it('fallback null sem exato ou CNPJ incompleto', () => {
    expect(pickExactFundResult(results, '44555666000199')).toBeNull();
    expect(pickExactFundResult(results, '00829282')).toBeNull();
    expect(pickExactFundResult([], CNPJ)).toBeNull();
  });
});
