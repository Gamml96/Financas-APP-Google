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
 *
 * Autenticação obrigatória (sessão na whitelist, como /api/history): sem
 * ela, qualquer um variando CNPJs forçava leitura+escrita no cache
 * Firestore da CVM (até ~80R+20W por chamada em lote) — escrita pública
 * na cota do projeto (auditoria de cota, item 5). Sem sessão: 401/403
 * antes de tocar CVM ou Firestore (0R/0W). Cache-Control privado.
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
import { authorizeMarketRequest } from './_lib/sessionAuth.js';

export const config = { maxDuration: 45 };

const MAX_BATCH = 20;
/**
 * Piso de data: sem ele, variar datas antigas (1900-01, 1900-02...)
 * forçava download/404 da CVM e leitura do cache mês a mês. Informe
 * diário útil para o app não vai antes disto.
 */
export const FUND_QUOTE_MIN_DATE = '2005-01-01';

function firstString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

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

  const singleParam = firstString(req.query.cnpj);
  const batchParam = firstString(req.query.cnpjs);
  const dateParam = firstString(req.query.date).trim();
  const subclass = firstString(req.query.subclass).trim() || null;
  if (subclass && subclass.length > 128) {
    return res.status(400).json({ error: 'invalid-subclass' });
  }

  const todayIso = brazilTodayIso();

  if (dateParam) {
    if (!isValidIsoDate(dateParam)) {
      return res.status(400).json({ error: 'invalid-date' });
    }
    if (dateParam > todayIso) {
      return res.status(400).json({ error: 'future-date' });
    }
    if (dateParam < FUND_QUOTE_MIN_DATE) {
      return res.status(400).json({ error: 'date-before-floor', minDate: FUND_QUOTE_MIN_DATE });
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
      res.setHeader('Cache-Control', 'private, max-age=1800');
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
      // 404 cacheável no cliente: repetir CNPJ/data sem cota não pode
      // custar CVM+Firestore toda vez. Histórico é imutável (1 dia);
      // mês corrente pode publicar depois (1 hora).
      res.setHeader(
        'Cache-Control',
        dateParam && dateParam < todayIso.slice(0, 8) + '01'
          ? 'private, max-age=86400'
          : 'private, max-age=3600'
      );
      return res.status(404).json({ error: 'quote-not-found' });
    }
    if (dateParam && dateParam < todayIso) {
      res.setHeader('Cache-Control', 'private, max-age=86400');
    } else {
      res.setHeader('Cache-Control', 'private, max-age=1800');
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
