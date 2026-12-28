/**
 * Tesouro Direto (fase 1): catálogo oficial e PU atual.
 *
 * GET /api/tesouro
 *   -> { bonds: [{ family, maturity, name, date, rateBuy, rateSell,
 *                  puBuy, puSell }], stale, fetchedAt }
 * GET /api/tesouro?bonds=selic|2029-03-01,prefixado|2031-01-01
 *   -> { quotes: { "selic|2029-03-01": {...} }, errors: [...], stale }
 *
 * Fonte: Tesouro Transparente (ver api/_lib/tesouro.ts). Endpoint interno
 * autenticado como /api/history: sem sessão na whitelist, 401/403 antes
 * de qualquer consulta à fonte (leve, ~15 KB, cacheada 6h com stale-while-revalidate).
 * Não faz parte da API pública v1, por isso não entra em
 * public/vidi-skill.md (o campo `tesouro` do investimento, sim).
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { brazilTodayIso } from './_lib/cvmFunds.js';
import { SessionAuthError, requireAllowedSession } from './_lib/sessionAuth.js';
import {
  loadTesouroBonds,
  parseTesouroBondKey,
  tesouroBondKey,
  tesouroCatalog,
  type TesouroBondRef,
} from './_lib/tesouro.js';

export const config = { maxDuration: 60 };

const MAX_BONDS = 30;

function firstString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  try {
    await requireAllowedSession(req.headers.authorization);
  } catch (error) {
    if (error instanceof SessionAuthError) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(error.status).json({ error: error.code });
    }
    console.error('[tesouro] falha de auth:', error instanceof Error ? error.message : error);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ error: 'auth-unavailable' });
  }

  const rawBonds = firstString(req.query.bonds).trim();
  const refs: TesouroBondRef[] = [];
  if (rawBonds) {
    const seen = new Set<string>();
    for (const part of rawBonds.split(',')) {
      const ref = parseTesouroBondKey(part);
      if (!ref) continue;
      const key = tesouroBondKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push(ref);
      if (refs.length >= MAX_BONDS) break;
    }
    if (refs.length === 0) {
      return res.status(400).json({ error: 'invalid-bonds' });
    }
  }

  try {
    const { bonds, fetchedAt, stale } = await loadTesouroBonds();
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (refs.length === 0) {
      return res.status(200).json({
        bonds: tesouroCatalog(bonds, brazilTodayIso()),
        stale,
        fetchedAt: new Date(fetchedAt).toISOString(),
      });
    }
    const quotes: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const ref of refs) {
      const key = tesouroBondKey(ref);
      const series = bonds.get(key);
      if (series && series.latest.puSell > 0) quotes[key] = series.latest;
      else errors.push(key);
    }
    return res.status(200).json({
      quotes,
      errors,
      stale,
      fetchedAt: new Date(fetchedAt).toISOString(),
    });
  } catch (error) {
    console.error(
      '[tesouro] falha ao consultar Tesouro Transparente:',
      error instanceof Error ? error.message : error
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'tesouro-unavailable' });
  }
}
