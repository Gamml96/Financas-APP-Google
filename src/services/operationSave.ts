import type {
  CorporateKind,
  DerivativeKind,
  DerivativeSide,
  IncomeKind,
  InvestmentAdjustMode,
  InvestmentOperationType,
  OperationSource,
  OptionType,
} from './investments';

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
  /** Derivativo (opção): código/lado/call-put/vencimento/base */
  derivativeKind?: DerivativeKind | null;
  derivativeCode?: string | null;
  derivativeSide?: DerivativeSide | null;
  optionType?: OptionType | null;
  derivativeExpiry?: string | null;
  derivativeUnderlying?: string | null;
  /** Liquidação da ação: flag manual da série exercida */
  derivativeExerciseCode?: string | null;
  /** Corretora (id de Ajustes); null limpa. Só compra/venda/opção. */
  brokerId?: string | null;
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
    data.derivativeKind = input.type === 'derivative' ? input.derivativeKind ?? 'option' : null;
    data.derivativeCode = input.type === 'derivative' ? input.derivativeCode ?? null : null;
    data.derivativeSide = input.type === 'derivative' ? input.derivativeSide ?? null : null;
    data.optionType = input.type === 'derivative' ? input.optionType ?? null : null;
    data.derivativeExpiry = input.type === 'derivative' ? input.derivativeExpiry ?? null : null;
    data.derivativeUnderlying =
      input.type === 'derivative' ? input.derivativeUnderlying ?? null : null;
    // undefined preserva a flag gravada (editar compra/venda sem tocar
    // nela não apaga); null limpa explicitamente.
    if (input.derivativeExerciseCode !== undefined) {
      data.derivativeExerciseCode = input.derivativeExerciseCode;
    }
    // Corretora: undefined preserva; null limpa; tipo sem taxa
    // (provento/ajuste/corporativo) sempre limpa.
    if (input.type === 'buy' || input.type === 'sell' || input.type === 'derivative') {
      if (input.brokerId !== undefined) data.brokerId = input.brokerId;
    } else {
      data.brokerId = null;
    }
  } else {
    if (input.quotaDate) data.quotaDate = input.quotaDate;
    if (input.contractedRate != null) data.contractedRate = input.contractedRate;
    if (input.type === 'adjust') data.adjustMode = input.adjustMode ?? 'reconcile';
    if (input.type === 'income') data.incomeKind = input.incomeKind ?? 'other';
    if (input.type === 'corporate') data.corporateKind = input.corporateKind ?? 'bonus';
    if (input.type === 'derivative') {
      data.derivativeKind = input.derivativeKind ?? 'option';
      if (input.derivativeCode) data.derivativeCode = input.derivativeCode;
      if (input.derivativeSide) data.derivativeSide = input.derivativeSide;
      if (input.optionType) data.optionType = input.optionType;
      if (input.derivativeExpiry) data.derivativeExpiry = input.derivativeExpiry;
      if (input.derivativeUnderlying) data.derivativeUnderlying = input.derivativeUnderlying;
    }
    if (input.derivativeExerciseCode) {
      data.derivativeExerciseCode = input.derivativeExerciseCode;
    }
    if (
      input.brokerId &&
      (input.type === 'buy' || input.type === 'sell' || input.type === 'derivative')
    ) {
      data.brokerId = input.brokerId;
    }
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
