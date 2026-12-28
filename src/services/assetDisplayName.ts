/**
 * Nome de exibição do investimento: automático a partir do ativo, com
 * apelido opcional (decisão de Gabriel em 28/12/2026).
 *
 * - Ação/FII/ETF: ticker em destaque; nome oficial da cotação (Yahoo/brapi,
 *   já buscado para o preço) como subtítulo quando disponível.
 * - Fundo: nome oficial da CVM guardado em `name` (vem da busca de fundos).
 * - Renda fixa: "Renda Fixa · <descrição da configuração>"; Tesouro
 *   Direto: "Tesouro Selic 2029" (família + ano do vencimento).
 *
 * Compatibilidade: `name` continua existindo no Firestore/API. Em cards
 * antigos sem `nickname`, um `name` diferente do automático (ex.: "Petro"
 * para PETR4, "CDB BTG" para renda fixa) é tratado como apelido — nada do
 * que o usuário escreveu é apagado. Fundo antigo: `name` é o oficial.
 */

import { fixedIncomeDescription, type FixedIncomeConfig } from './fixedIncome';
import { INVESTMENT_TYPE_INFO, type Investment } from './investments';
import { isValidTesouroBondRef, tesouroBondName } from './tesouro';

export interface AssetDisplayName {
  /** Título do card/detalhe/tabela */
  title: string;
  /** Linha secundária (ticker/produto quando há apelido, oficial/classe sem) */
  subtitle: string;
  /** Nome automático derivado do ativo */
  automatic: string;
  /** Apelido efetivo (campo novo ou legado), ou null */
  nickname: string | null;
}

type AssetLike = Pick<Investment, 'name' | 'type' | 'ticker' | 'notes' | 'fixedIncome' | 'tesouro'> & {
  nickname?: string | null;
};

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function sameText(a: string, b: string): boolean {
  return a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }) === 0;
}

/** Nome automático do ativo, sem apelido. */
export function automaticAssetName(asset: AssetLike): string {
  const info = INVESTMENT_TYPE_INFO[asset.type];
  if (info?.hasTicker) {
    const ticker = clean(asset.ticker).toUpperCase();
    if (ticker) return ticker;
  }
  if (asset.type === 'fixed_income') {
    if (isValidTesouroBondRef(asset.tesouro)) return tesouroBondName(asset.tesouro);
    const description = fixedIncomeDescription(asset.fixedIncome as FixedIncomeConfig | null);
    return description ? `Renda Fixa · ${description}` : 'Renda Fixa';
  }
  if (asset.type === 'fund') {
    // `name` guarda o nome oficial vindo da busca CVM.
    return clean(asset.name) || 'Fundo';
  }
  return clean(asset.name) || info?.label || 'Investimento';
}

/**
 * Apelido efetivo: campo `nickname` quando presente (string vazia = sem
 * apelido, decisão explícita no Editar); sem o campo, legado — `name`
 * diferente do automático vira apelido, exceto fundo (name é o oficial).
 */
export function effectiveNickname(asset: AssetLike): string | null {
  // Campo presente (mesmo null/vazio) = decisão explícita; ausente = legado.
  if (asset.nickname !== undefined) {
    return clean(asset.nickname) || null;
  }
  if (asset.type === 'fund') return null;
  const stored = clean(asset.name);
  if (!stored) return null;
  return sameText(stored, automaticAssetName(asset)) ? null : stored;
}

export function assetDisplayName(asset: AssetLike, officialName?: string | null): AssetDisplayName {
  const automatic = automaticAssetName(asset);
  const nickname = effectiveNickname(asset);
  const info = INVESTMENT_TYPE_INFO[asset.type];
  const official = clean(officialName);
  const notes = clean(asset.notes);

  if (nickname) {
    const detail = official && !sameText(official, automatic) ? `${automatic} · ${official}` : automatic;
    return { title: nickname, subtitle: detail, automatic, nickname };
  }

  let subtitle = '';
  if (info?.hasTicker) subtitle = official && !sameText(official, automatic) ? official : info.label;
  else if (asset.type === 'fixed_income') {
    subtitle = isValidTesouroBondRef(asset.tesouro)
      ? notes || `Vence em ${asset.tesouro.maturity.split('-').reverse().join('/')}`
      : notes;
  }
  else if (asset.type === 'fund') subtitle = info?.label ?? '';
  return { title: automatic, subtitle, automatic, nickname: null };
}

/**
 * Valor inicial do campo Apelido no Editar: apelido efetivo (inclui o
 * legado derivado de `name`), para editar sem tocar não apagar nada.
 */
export function initialNicknameInput(asset: AssetLike): string {
  return effectiveNickname(asset) || '';
}

export interface AssetNamePayload {
  /** Nome automático gravado em `name` */
  name: string;
  /** Apelido com trim; vazio vira null (decisão explícita de limpar) */
  nickname: string | null;
}

/**
 * Monta name + nickname do payload de edição a partir do estado do
 * formulário. `asset` traz type/ticker/notes/fixedIncome do formulário e,
 * para fundo, o nome oficial CVM em `name`.
 */
export function buildAssetNamePayload(asset: AssetLike, nicknameInput: string): AssetNamePayload {
  return {
    name: automaticAssetName(asset),
    nickname: clean(nicknameInput) || null,
  };
}

/** Texto único para ordenação/busca/exclusão: título + subtítulo. */
export function assetDisplayLabel(asset: AssetLike, officialName?: string | null): string {
  const display = assetDisplayName(asset, officialName);
  return display.subtitle ? `${display.title} (${display.subtitle})` : display.title;
}
