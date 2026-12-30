/**
 * Header de sessão para os endpoints internos de mercado (/api/quotes,
 * /api/indices, /api/fund-quote, /api/fund-search, /api/history,
 * /api/tesouro): todos exigem Firebase ID token de conta na whitelist no
 * servidor — sem ele, 401 antes de qualquer download externo ou escrita
 * no cache Firestore (auditoria de cota, item 5).
 */

import { auth } from '../firebase';

export async function sessionHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão expirada. Entre novamente.');
  const token = await user.getIdToken();
  return { Authorization: `Bearer ${token}`, Accept: 'application/json' };
}
