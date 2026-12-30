/**
 * Busca de fundos/classes de investimento no registro oficial da CVM.
 *
 * GET /api/fund-search?q=ITAU%20RENDA%20FIXA
 * GET /api/fund-search?q=00.829.282/0001-34
 *
 * Retorna até 20 classes ativas: { results: [{ cnpj, name, type }], fetchedAt }
 *
 * Autenticação obrigatória (sessão na whitelist, como /api/history): sem
 * ela era proxy público que disparava o download do registro da CVM
 * variando a busca (auditoria de cota, item 5). Cache-Control privado.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { searchFunds } from './_lib/cvmFunds.js';
import { authorizeMarketRequest } from './_lib/sessionAuth.js';

export const config = { maxDuration: 45 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const auth = await authorizeMarketRequest(req.headers.authorization);
  if (!auth.ok) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(auth.status).json({ error: auth.error });
  }

  const raw = req.query.q;
  const query = (Array.isArray(raw) ? raw[0] : raw || '').trim();
  if (query.length < 2) {
    return res.status(400).json({ error: 'query-too-short' });
  }
  if (query.length > 200) {
    return res.status(400).json({ error: 'query-too-long' });
  }

  try {
    const results = await searchFunds(query, 20);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.status(200).json({ results, fetchedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[fund-search] falha ao consultar CVM:', (error instanceof Error ? error.message : undefined) || error);
    return res.status(502).json({ error: 'cvm-unavailable' });
  }
}
