/**
 * Cliente da API pública do Vidi (v1).
 *
 * As rotas de chave exigem a sessão do app: o Firebase ID token é enviado no
 * lugar da chave. O token da chave em si só aparece uma vez, na criação.
 */

import { auth } from '../firebase';

const BASE = '/api/v1';

export const API_SCOPES = [
  { id: 'transactions:write', label: 'Criar lançamentos', description: 'Permite criar despesas e receitas.' },
  { id: 'transactions:update', label: 'Editar lançamentos', description: 'Permite corrigir valor, categoria, descrição e datas, inclusive parcelas futuras.' },
  { id: 'transactions:delete', label: 'Excluir lançamentos', description: 'Permite apagar lançamentos, inclusive parcelas futuras de um grupo.' },
  { id: 'transactions:read', label: 'Ler lançamentos', description: 'Permite consultar o histórico.' },
  { id: 'investments:read', label: 'Ler investimentos', description: 'Permite consultar a carteira, valores atuais, posições e operações.' },
  { id: 'investments:write', label: 'Criar investimentos e operações', description: 'Permite cadastrar investimentos e lançar aportes, compras, resgates e vendas.' },
  { id: 'investments:update', label: 'Editar investimentos e operações', description: 'Permite alterar dados do investimento, valor manual e lançamentos.' },
  { id: 'investments:delete', label: 'Excluir investimentos e operações', description: 'Permite apagar operações e investimentos (com todo o histórico).' },
  { id: 'accounts:read', label: 'Ler contas', description: 'Necessário para descobrir o accountId.' },
  { id: 'accounts:write', label: 'Criar contas', description: 'Permite cadastrar novas contas/cartões.' },
  { id: 'accounts:update', label: 'Editar contas', description: 'Permite alterar nome, cor, fechamento e vencimento das contas.' },
  { id: 'accounts:delete', label: 'Excluir contas', description: 'Permite apagar contas sem lançamentos.' },
  { id: 'categories:read', label: 'Ler categorias', description: 'Permite escolher uma categoria válida.' },
  { id: 'categories:write', label: 'Criar categorias', description: 'Permite cadastrar novas categorias.' },
  { id: 'categories:update', label: 'Editar categorias', description: 'Permite alterar e renomear categorias (renomear atualiza os lançamentos).' },
  { id: 'categories:delete', label: 'Excluir categorias', description: 'Permite apagar categorias sem lançamentos.' },
] as const;

export const DEFAULT_API_SCOPES = [
  'transactions:write',
  'accounts:read',
  'categories:read',
  'investments:read',
];

export interface ApiKeySummary {
  id: string;
  label: string;
  hint: string;
  scopes: string[];
  revoked: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
}

export interface CreatedApiKey {
  key: Omit<ApiKeySummary, 'revoked'>;
  token: string;
}

interface ApiEnvelope<T> {
  ok: boolean;
  error?: { code: string; message: string };
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sessão expirada. Entre novamente.');

  const token = await user.getIdToken();
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });

  const data = (await response.json().catch(() => null)) as (T & ApiEnvelope<T>) | null;
  if (!response.ok || !data?.ok) {
    throw new Error(data?.error?.message || `Falha na requisição (${response.status}).`);
  }
  return data as T;
}

export async function listApiKeys(): Promise<ApiKeySummary[]> {
  const data = await request<{ keys: ApiKeySummary[] }>('/keys');
  return data.keys;
}

export async function createApiKey(label: string, scopes: string[]): Promise<CreatedApiKey> {
  const data = await request<CreatedApiKey>('/keys', {
    method: 'POST',
    body: JSON.stringify({ label, scopes }),
  });
  return data;
}

export async function revokeApiKey(id: string): Promise<void> {
  await request(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
