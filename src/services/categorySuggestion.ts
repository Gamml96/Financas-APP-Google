/**
 * Sugestão de categoria compartilhada entre o lançamento manual e a
 * importação de fatura.
 *
 * Mesma premissa nos dois fluxos:
 * 1. Se existe um aprendizado salvo para a descrição, usa ele.
 * 2. Senão, procura lançamentos existentes com a mesma descrição (primeiro
 *    iguais, depois parecidos) e usa a categoria mais frequente entre eles.
 */

import { normalize } from './faturaParser';

export interface CategoryHistoryItem {
  description?: string | null;
  category?: string | null;
}

export interface CategorySuggestion {
  category: string;
  source: 'learned' | 'history-exact' | 'history-partial';
}

export interface SuggestCategoryOptions {
  /** Quando informado, só sugere categorias presentes nesta lista. */
  availableCategories?: string[];
}

/** Normaliza descrição para comparação: sem acento, minúscula, espaços colapsados. */
export function normalizeDescription(text?: string | null): string {
  return normalize(String(text ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Verifica se `inner` aparece em `outer` como trecho isolado (não no meio de outra palavra). */
function containsWholeTerm(outer: string, inner: string): boolean {
  if (inner.length < 2) return false;
  let from = 0;
  while (from <= outer.length - inner.length) {
    const idx = outer.indexOf(inner, from);
    if (idx === -1) return false;
    const before = idx === 0 ? '' : outer[idx - 1];
    const after = idx + inner.length >= outer.length ? '' : outer[idx + inner.length];
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = idx + 1;
  }
  return false;
}

function matchesDescription(existing: string, target: string): boolean {
  if (existing === target) return true;
  // Trecho isolado (palavra/frase) em qualquer direção. Na fatura a descrição
  // importada costuma ser mais completa que a cadastrada
  // (ex.: "MERCADO LIVRE *1234" x "Mercado Livre").
  if (containsWholeTerm(existing, target) || containsWholeTerm(target, existing)) return true;
  // Digitação manual parcial de uma palavra já cadastrada (ex.: "netfl" ->
  // "Netflix"), sem casar com o começo de um nome diferente ("Uber" x
  // "Uberlândia").
  if (target.length >= 3 && existing.startsWith(target) && target.length >= existing.length * 0.5) return true;
  return false;
}

function pickMostFrequentCategory(items: CategoryHistoryItem[], availableSet?: Set<string>): string | null {
  const frequency = new Map<string, number>();
  for (const item of items) {
    const category = String(item?.category ?? '').trim();
    if (!category) continue;
    if (availableSet && !availableSet.has(category)) continue;
    frequency.set(category, (frequency.get(category) || 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [category, count] of frequency) {
    // Empate fica com a primeira vista (as transações vêm ordenadas por data desc)
    if (count > bestCount) {
      best = category;
      bestCount = count;
    }
  }
  return best;
}

/** Busca um mapeamento aprendido (descrição normalizada -> categoria). */
export function lookupLearnedCategory(
  description: string | null | undefined,
  learnedCategories?: Record<string, string> | null
): string | null {
  if (!learnedCategories) return null;
  const key = normalizeDescription(description);
  if (!key) return null;
  const direct = learnedCategories[key];
  if (direct) return direct;
  // Compatibilidade com chaves antigas salvas sem trim/colapso de espaços
  const raw = String(description ?? '');
  const legacy = learnedCategories[normalize(raw).trim()] ?? learnedCategories[normalize(raw)];
  return legacy || null;
}

/**
 * Sugere uma categoria para `description` com base no histórico do usuário.
 * Retorna `null` quando não há aprendizado nem lançamento parecido.
 */
export function suggestCategory(
  description: string | null | undefined,
  transactions: CategoryHistoryItem[] | null | undefined,
  learnedCategories?: Record<string, string> | null,
  options: SuggestCategoryOptions = {}
): CategorySuggestion | null {
  const target = normalizeDescription(description);
  if (!target) return null;

  const availableSet = options.availableCategories && options.availableCategories.length > 0
    ? new Set(options.availableCategories)
    : undefined;
  const isAllowed = (category: string) => !availableSet || availableSet.has(category);

  // 1. Aprendizado salvo (correção manual anterior)
  const learned = lookupLearnedCategory(description, learnedCategories);
  const learnedCategory = learned ? learned.trim() : '';
  if (learnedCategory && isAllowed(learnedCategory)) {
    return { category: learnedCategory, source: 'learned' };
  }

  if (!transactions || transactions.length === 0) return null;

  // 2. Lançamentos existentes com a mesma descrição (exata ou parecida)
  const exact: CategoryHistoryItem[] = [];
  const partial: CategoryHistoryItem[] = [];
  for (const tx of transactions) {
    if (!tx || !tx.category) continue;
    const existing = normalizeDescription(tx.description);
    if (!existing) continue;
    if (existing === target) exact.push(tx);
    else if (matchesDescription(existing, target)) partial.push(tx);
  }

  const exactCategory = pickMostFrequentCategory(exact, availableSet);
  if (exactCategory) return { category: exactCategory, source: 'history-exact' };

  const partialCategory = pickMostFrequentCategory(partial, availableSet);
  if (partialCategory) return { category: partialCategory, source: 'history-partial' };

  return null;
}
