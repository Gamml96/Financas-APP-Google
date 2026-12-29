/**
 * Filtro de posições da página de investimentos (decisão de Gabriel em
 * 29/12/2026): chips no topo — Ativas / Encerradas / Todas, padrão Ativas —
 * para as posições fechadas da reconstrução B3 não poluírem a página.
 *
 * - Ativa: quantidade > 0. Ativo recém-cadastrado, ainda sem nenhuma
 *   operação, também aparece em Ativas (senão ele sumiria da página logo
 *   após o cadastro, antes da primeira compra).
 * - Encerrada: quantidade 0 com histórico de operações.
 * - Todas: tudo.
 *
 * A busca ignora o filtro e procura em todas as posições, para achar um
 * papel encerrado sem precisar trocar de chip antes.
 */

import { assetDisplayName } from './assetDisplayName';
import type { Investment } from './investments';

export type PositionFilter = 'active' | 'closed' | 'all';

export const POSITION_FILTER_LABEL: Record<PositionFilter, string> = {
  active: 'Ativas',
  closed: 'Encerradas',
  all: 'Todas',
};

export const POSITION_FILTER_ORDER: PositionFilter[] = ['active', 'closed', 'all'];

/** Tolerância para resíduo de ponto flutuante na quantidade (cotas fracionárias). */
const QUANTITY_EPSILON = 1e-9;

export type PositionStatus = 'active' | 'closed';

export function positionStatus(quantity: number, hasHistory: boolean): PositionStatus {
  if (quantity > QUANTITY_EPSILON) return 'active';
  return hasHistory ? 'closed' : 'active';
}

export interface PositionFilterCounts {
  active: number;
  closed: number;
  all: number;
}

interface FilterableAsset {
  asset: Investment;
  quantity: number;
  hasHistory: boolean;
}

export function countPositions(items: FilterableAsset[]): PositionFilterCounts {
  let active = 0;
  let closed = 0;
  for (const item of items) {
    if (positionStatus(item.quantity, item.hasHistory) === 'closed') closed += 1;
    else active += 1;
  }
  return { active, closed, all: items.length };
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Busca por ticker, nome, apelido e subtítulo do card, sem acento/caixa. */
export function matchesAssetSearch(asset: Investment, search: string): boolean {
  const term = normalizeSearchText(search);
  if (!term) return true;
  const display = assetDisplayName(asset);
  const haystack = normalizeSearchText(
    [display.title, display.subtitle, display.automatic, asset.name, asset.ticker || '', asset.nickname || ''].join(' ')
  );
  return term.split(/\s+/).every((word) => haystack.includes(word));
}

/**
 * Aplica filtro + busca. Com termo de busca, o filtro é ignorado de
 * propósito: a busca encontra qualquer posição, ativa ou encerrada.
 */
export function filterPositions<T extends FilterableAsset>(
  items: T[],
  filter: PositionFilter,
  search: string
): T[] {
  if (normalizeSearchText(search)) {
    return items.filter((item) => matchesAssetSearch(item.asset, search));
  }
  if (filter === 'all') return items;
  return items.filter((item) => positionStatus(item.quantity, item.hasHistory) === filter);
}
