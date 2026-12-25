import { describe, expect, it } from 'vitest';
import { DEFAULT_CATEGORIES, FINANCIAL_TIPS, safeStorage } from '../src/lib/appShared';

describe('appShared', () => {
  it('categorias padrão têm ids únicos e incluem Outros/Transferência', () => {
    const ids = DEFAULT_CATEGORIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_CATEGORIES.some((c) => c.name === 'Outros')).toBe(true);
    expect(DEFAULT_CATEGORIES.some((c) => c.name === 'Transferência')).toBe(true);
  });

  it('dicas financeiras não são vazias', () => {
    expect(FINANCIAL_TIPS.length).toBeGreaterThan(0);
    expect(FINANCIAL_TIPS.every((tip) => tip.trim().length > 0)).toBe(true);
  });

  it('safeStorage não quebra sem window/localStorage', () => {
    expect(safeStorage.getItem('inexistente')).toBeNull();
    expect(() => safeStorage.setItem('k', 'v')).not.toThrow();
    expect(() => safeStorage.removeItem('k')).not.toThrow();
  });
});
