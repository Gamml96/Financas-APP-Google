/**
 * Identidade de ativo para não duplicar card (decisão de Gabriel em
 * 29/12/2026): ao criar "Novo investimento" de um papel que já existe,
 * a compra inicial vai para o card atual — inclusive reabrindo posição
 * encerrada — em vez de criar um segundo card do mesmo papel.
 *
 * Só casa onde a identidade é inequívoca:
 * - Ação/FII/ETF: ticker normalizado igual (caixa, ".SA" e pontuação
 *   ignorados), mesmo se o tipo escolhido no formulário for outro dos
 *   três — o papel é o mesmo.
 * - Fundo: CNPJ da classe igual; se houver subclasses diferentes, só
 *   casa a subclasse exata. Sem subclasse informada e mais de um card
 *   do mesmo CNPJ, é ambíguo e não bloqueia.
 * - Tesouro: mesmo título (família + vencimento).
 * - Renda fixa genérica (CDB, LCI...): sem identificador único — dois
 *   CDBs podem coexistir, então nunca casa.
 */

import { normalizeCnpj } from './investmentFunds';
import { normalizeTicker } from './investmentQuotes';
import type { Investment, InvestmentType } from './investments';
import { isValidTesouroBondRef, tesouroBondKey, type TesouroBondRef } from './tesouro';

export interface NewAssetIdentity {
  type: InvestmentType;
  ticker?: string | null;
  fundCnpj?: string | null;
  fundSubclass?: string | null;
  tesouro?: TesouroBondRef | null;
}

const TICKER_TYPES: InvestmentType[] = ['stock', 'fii', 'etf'];

function normalizeSubclass(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * Card existente que representa o mesmo ativo, ou null quando não há
 * casamento inequívoco. Posição encerrada conta: ela é o card do papel.
 */
export function findExistingAsset(
  assets: Investment[],
  identity: NewAssetIdentity
): Investment | null {
  if (TICKER_TYPES.includes(identity.type)) {
    const ticker = normalizeTicker(identity.ticker);
    if (!ticker) return null;
    return (
      assets.find(
        (asset) => TICKER_TYPES.includes(asset.type) && normalizeTicker(asset.ticker) === ticker
      ) || null
    );
  }

  if (identity.type === 'fund') {
    const cnpj = normalizeCnpj(identity.fundCnpj);
    if (cnpj.length !== 14) return null;
    const candidates = assets.filter(
      (asset) => asset.type === 'fund' && normalizeCnpj(asset.fundCnpj) === cnpj
    );
    if (candidates.length === 0) return null;
    const subclass = normalizeSubclass(identity.fundSubclass);
    if (subclass) {
      const exact = candidates.filter(
        (asset) => normalizeSubclass(asset.fundSubclass) === subclass
      );
      if (exact.length >= 1) return exact[0];
      // Subclasse nova do mesmo fundo: card próprio, não força no de outra.
      return null;
    }
    // Sem subclasse: só casa se houver um único card desse CNPJ.
    return candidates.length === 1 ? candidates[0] : null;
  }

  if (identity.type === 'fixed_income' && isValidTesouroBondRef(identity.tesouro)) {
    const key = tesouroBondKey(identity.tesouro);
    return (
      assets.find(
        (asset) =>
          asset.type === 'fixed_income' &&
          isValidTesouroBondRef(asset.tesouro) &&
          tesouroBondKey(asset.tesouro) === key
      ) || null
    );
  }

  return null;
}
