import { defineConfig } from 'vitest/config';

// Testes unitários da lógica pura (parser de fatura, dedup, vencimento,
// investimentos, backup/restore). Ambiente Node, sem DOM e sem rede:
// nenhum teste acessa Firebase ou dados reais.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
