import type { CorporateKind, IncomeKind, InvestmentAdjustMode, InvestmentOperationType, OperationSource } from './investments';

export interface OperationDocInput {
  type: InvestmentOperationType;
  quantity: number;
  unitPrice: number;
  amount: number;
  quotaDate: string | null;
  /** Tesouro: taxa contratada; null limpa, undefined não mexe no campo */
  contractedRate?: number | null;
  adjustMode?: InvestmentAdjustMode;
  /** Provento: tipo do rendimento; null limpa */
  incomeKind?: IncomeKind | null;
  corporateKind?: CorporateKind | null;
  /** Origem do lançamento; padrão 'manual' ao criar, preservada ao editar */
  source?: OperationSource;
  /** true ao editar: campos anuláveis são gravados como null para limpar */
  editing: boolean;
}

/**
 * Campos da operação gravados no Firestore (sem userId/investmentId/date/
 * timestamps, que a tela adiciona). Nunca inclui undefined — o Firestore
 * rejeita — e grava adjustMode, sem o qual "Redefinir posição" viraria
 * "Corrigir quantidade" ao reler.
 */
export function buildOperationDocData(input: OperationDocInput): Record<string, unknown> {
  const data: Record<string, unknown> = {
    type: input.type,
    quantity: input.quantity,
    unitPrice: input.unitPrice,
    amount: input.amount,
  };
  // Origem: lançamento novo nasce manual (importação B3 grava 'b3' por
  // fora); editar não muda a origem, salvo pedido explícito.
  if (input.source) data.source = input.source;
  else if (!input.editing) data.source = 'manual';
  if (input.editing) {
    data.quotaDate = input.quotaDate;
    data.contractedRate = input.contractedRate ?? null;
    data.adjustMode = input.type === 'adjust' ? input.adjustMode ?? 'reconcile' : null;
    data.incomeKind = input.type === 'income' ? input.incomeKind ?? 'other' : null;
    data.corporateKind = input.type === 'corporate' ? input.corporateKind ?? 'bonus' : null;
  } else {
    if (input.quotaDate) data.quotaDate = input.quotaDate;
    if (input.contractedRate != null) data.contractedRate = input.contractedRate;
    if (input.type === 'adjust') data.adjustMode = input.adjustMode ?? 'reconcile';
    if (input.type === 'income') data.incomeKind = input.incomeKind ?? 'other';
    if (input.type === 'corporate') data.corporateKind = input.corporateKind ?? 'bonus';
  }
  return data;
}

/**
 * Mensagem de erro ao salvar sem culpar a conexão quando o Firestore
 * negou por regra/validação (permission-denied/invalid-argument).
 */
export function operationSaveErrorMessage(error: unknown, editing: boolean): string {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
  const action = editing ? 'atualizar o lançamento' : 'salvar a operação';
  if (code.includes('permission-denied')) {
    return `Não foi possível ${action}: o banco de dados recusou a gravação (permissão/regra). Se persistir, avise o Gabiru com um print.`;
  }
  if (code.includes('invalid-argument')) {
    return `Não foi possível ${action}: algum dado foi recusado pelo banco de dados. Confira os valores e tente novamente.`;
  }
  if (code.includes('unavailable') || code.includes('deadline-exceeded') || code.includes('network')) {
    return `Não foi possível ${action}. Confira sua conexão e tente novamente.`;
  }
  return `Não foi possível ${action}. Tente novamente; se persistir, avise o Gabiru com um print.`;
}
