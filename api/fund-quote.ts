/**
 * Cota oficial de fundos de investimento (CVM).
 *
 * Modos:
 * - GET /api/fund-quote?cnpj=00829282000134[&date=YYYY-MM-DD][&subclass=ID]
 *   Retorna a cota da data (ou a última cota até a data) para um CNPJ de classe.
 * - GET /api/fund-quote?cnpjs=cnpj1,cnpj2,...[&subclass=ID]
 *   Retorna a cota mais recente de vários fundos (até 20) em uma única chamada.
 *
 * Resposta: { quotes: { [cnpj]: { cnpj, quota, date, subclassId, ... } }, errors: [] }
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  brazilTodayIso,
  getFundQuote,
  getLatestFundQuotes,
  isValidCnpj,
  isValidIsoDate,
  normalizeCnpjDigits,
} from './_lib/cvmFunds.js';

export const config = { maxDuration: 45 };

const MAX_BATCH = 20;

function firstString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const singleParam = firstString(req.query.cnpj);
  const batchParam = firstString(req.query.cnpjs);
  const dateParam = firstString(req.query.date).trim();
  const subclass = firstString(req.query.subclass).trim() || null;

  const todayIso = brazilTodayIso();

  if (dateParam) {
    if (!isValidIsoDate(dateParam)) {
      return res.status(400).json({ error: 'invalid-date' });
    }
    if (dateParam > todayIso) {
      return res.status(400).json({ error: 'future-date' });
    }
  }

  // ----- Busca em lote (últimas cotas) -----
  if (batchParam && !singleParam) {
    const list = Array.from(
      new Set(
        batchParam
          .split(',')
          .map((item) => normalizeCnpjDigits(item))
          .filter(Boolean)
      )
    ).slice(0, MAX_BATCH);

    if (list.length === 0) return res.status(400).json({ error: 'invalid-cnpjs' });
    const invalid = list.filter((cnpj) => !isValidCnpj(cnpj));
    if (invalid.length > 0) return res.status(400).json({ error: 'invalid-cnpj', cnpjs: invalid });

    try {
      const quotes = await getLatestFundQuotes(list, subclass);
      const found: Record<string, unknown> = {};
      const errors: string[] = [];
      for (const cnpj of list) {
        if (quotes[cnpj]) found[cnpj] = quotes[cnpj];
        else errors.push(cnpj);
      }
      res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=3600');
      return res.status(200).json({ quotes: found, errors, fetchedAt: new Date().toISOString() });
    } catch (error) {
      console.error('[fund-quote] falha ao consultar CVM:', (error instanceof Error ? error.message : undefined) || error);
      return res.status(502).json({ error: 'cvm-unavailable' });
    }
  }

  // ----- Busca individual -----
  const cnpj = normalizeCnpjDigits(singleParam);
  if (!cnpj) return res.status(400).json({ error: 'missing-cnpj' });
  if (!isValidCnpj(cnpj)) return res.status(400).json({ error: 'invalid-cnpj' });

  try {
    const quote = await getFundQuote({ cnpj, date: dateParam || null, subclass });
    if (!quote) {
      return res.status(404).json({ error: 'quote-not-found' });
    }
    if (dateParam && dateParam < todayIso) {
      res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
    } else {
      res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=3600');
    }
    return res.status(200).json({
      quotes: { [cnpj]: quote },
      errors: [],
      fetchedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[fund-quote] falha ao consultar CVM:', (error instanceof Error ? error.message : undefined) || error);
    return res.status(502).json({ error: 'cvm-unavailable' });
  }
}
