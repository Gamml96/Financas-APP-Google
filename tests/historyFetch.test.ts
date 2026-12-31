import { describe, expect, it, vi } from 'vitest';
import { mapWithConcurrency } from '../api/_lib/concurrency';
import {
  isFreshNegativeMonthCache,
  NEGATIVE_MONTH_CACHE_TTL_MS,
} from '../api/_lib/cvmFunds';
import {
  fetchHistoryWithRetry,
  HISTORY_NETWORK_ERROR_MESSAGE,
} from '../src/services/performanceData';

describe('mapWithConcurrency (meses CVM em paralelo)', () => {
  it('respeita o limite e preserva a ordem dos resultados', async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 6, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      // Termina fora de ordem de propósito: resultado segue a entrada.
      await new Promise((resolve) => setTimeout(resolve, (20 - item) % 5));
      active -= 1;
      return item * 2;
    });
    expect(maxActive).toBeLessThanOrEqual(6);
    expect(maxActive).toBeGreaterThan(1);
    expect(results).toEqual(items.map((i) => i * 2));
  });

  it('rejeição espera os demais workers (sem trabalho órfão)', async () => {
    let finished = 0;
    await expect(
      mapWithConcurrency([0, 1, 2], 3, async (item) => {
        await new Promise((resolve) => setTimeout(resolve, item === 0 ? 1 : 20));
        finished += 1;
        if (item === 0) throw new Error('boom');
        return item;
      })
    ).rejects.toThrow('boom');
    expect(finished).toBe(3);
  });

  it('lista vazia e limite maior que a lista não quebram', async () => {
    await expect(mapWithConcurrency([], 6, async () => 1)).resolves.toEqual([]);
    await expect(mapWithConcurrency([1, 2], 99, async (i) => i + 1)).resolves.toEqual([2, 3]);
  });
});

describe('cache negativo de mês de fundo', () => {
  const now = Date.UTC(2026, 11, 31);
  it('mês passado dentro de 30 dias é fresco', () => {
    expect(isFreshNegativeMonthCache('2019-01', '2026-12', now - 1000, now)).toBe(true);
    expect(
      isFreshNegativeMonthCache('2026-10', '2026-12', now - NEGATIVE_MONTH_CACHE_TTL_MS + 1, now)
    ).toBe(true);
  });
  it('vencido o TTL, mês corrente ou sem fetchedAt não vale', () => {
    expect(
      isFreshNegativeMonthCache('2019-01', '2026-12', now - NEGATIVE_MONTH_CACHE_TTL_MS, now)
    ).toBe(false);
    expect(isFreshNegativeMonthCache('2026-12', '2026-12', now - 1000, now)).toBe(false);
    expect(isFreshNegativeMonthCache('2019-01', '2026-12', 0, now)).toBe(false);
  });
  it('mês imediatamente anterior nunca negativa por 30 dias (CVM pode não ter publicado)', () => {
    expect(isFreshNegativeMonthCache('2026-11', '2026-12', now - 1000, now)).toBe(false);
    expect(isFreshNegativeMonthCache('2026-10', '2026-12', now - 1000, now)).toBe(true);
  });
});

describe('fetchHistoryWithRetry', () => {
  it('falha de rede uma vez: retenta e devolve a resposta', async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const response = await fetchHistoryWithRetry(fetchFn as never, '/api/history', {}, 0);
    expect(response.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('falha de rede duas vezes: erro em português, sem "Failed to fetch"', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetchHistoryWithRetry(fetchFn as never, '/api/history', {}, 0)).rejects.toThrow(
      HISTORY_NETWORK_ERROR_MESSAGE
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('resposta HTTP de erro não é retentada', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const response = await fetchHistoryWithRetry(fetchFn as never, '/api/history', {}, 0);
    expect(response.status).toBe(500);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
