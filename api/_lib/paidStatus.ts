/**
 * Marcação pago/aberta de lançamentos de débito (cobranças futuras).
 *
 * Modelo: `isPaid === false` é o ÚNICO estado "aberto". Lançamento antigo
 * sem o campo (undefined) é tratado como pago, para não mudar saldo
 * histórico de ninguém. `paidAt` guarda a data do pagamento/recebimento.
 *
 * A marcação vale para despesa/receita em débito. Crédito continua pelo
 * vencimento da fatura (pagamento de fatura é outro fluxo) e pernas de
 * transferência (categoria 'Transferência', inclui pagamento de fatura)
 * já são o próprio pagamento — nunca ficam "abertas".
 *
 * Motor puro COMPARTILHADO cliente/servidor: o app reexporta daqui
 * (`src/services/paidStatus.ts`) e a API v1 importa direto, para o
 * delta do documento resumo ser idêntico dos dois lados.
 */

export interface PaidStatusTx {
  type: string;
  paymentType: string;
  category: string;
  date: unknown;
  dueDate?: unknown;
  isPaid?: boolean;
  paidAt?: unknown;
  invoiceAccountId?: string | null;
}

/**
 * Tombstone de transação: excluído logicamente (`deletedAt` gravado),
 * fora de toda leitura/resumo/lembrete, mas presente para o watermark
 * do app enxergar a exclusão. Ausente/null = vivo (legado incluso).
 */
export function isTombstonedTx(data: { deletedAt?: unknown }): boolean {
  return data.deletedAt !== undefined && data.deletedAt !== null;
}

/** Converte Timestamp do Firestore / Date / string / número em Date. */
export function toDateValue(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'object') {
    // Forma revivida do cache local ({seconds, nanoseconds}) e a do
    // Admin SDK ({_seconds, _nanoseconds}): sem isto, transação
    // hidratada do IndexedDB perderia a data no saldo/filtros.
    const record = value as Record<string, unknown>;
    const seconds = record.seconds ?? record._seconds;
    const nanoseconds = record.nanoseconds ?? record._nanoseconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      const ms = seconds * 1000 + (typeof nanoseconds === 'number' ? nanoseconds / 1_000_000 : 0);
      const date = new Date(ms);
      return Number.isNaN(date.getTime()) ? null : date;
    }
  }
  if (typeof value === 'object' && 'toDate' in value) {
    const fn = (value as { toDate?: unknown }).toDate;
    if (typeof fn === 'function') {
      const date = (fn as () => unknown).call(value);
      return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
    }
  }
  if (typeof value === 'string') {
    // 'YYYY-MM-DD' é data civil: meio-dia de São Paulo (15:00 UTC),
    // não meia-noite local nem UTC — o mesmo instante no cliente e na
    // lambda (TZ UTC), e o dia civil em America/Sao_Paulo é o escrito.
    // Meia-noite local divergia: no servidor (UTC) o dia em SP caía
    // para a véspera e o delta do resumo gravava o dia errado.
    const civil = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (civil) {
      const date = new Date(Date.UTC(Number(civil[1]), Number(civil[2]) - 1, Number(civil[3]), 15));
      return Number.isNaN(date.getTime()) ? null : date;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/** A marcação pago/aberta se aplica a este lançamento? */
export function appliesToPaidStatus(tx: PaidStatusTx): boolean {
  return (
    tx.paymentType === 'debit' &&
    (tx.type === 'expense' || tx.type === 'income') &&
    tx.category !== 'Transferência' &&
    !tx.invoiceAccountId
  );
}

/** Aberto = débito marcável com isPaid explicitamente false. */
export function isOpen(tx: PaidStatusTx): boolean {
  return appliesToPaidStatus(tx) && tx.isPaid === false;
}

/**
 * Data em que o lançamento mexe no saldo da conta, ou null se ainda não
 * mexe (aberto). Crédito usa o vencimento da fatura, como sempre.
 * Débito pago usa paidAt (fallback: data do lançamento, caso dos antigos).
 */
export function effectiveBalanceDate(tx: PaidStatusTx): Date | null {
  if (tx.paymentType === 'credit' && tx.dueDate) {
    return toDateValue(tx.dueDate);
  }
  if (isOpen(tx)) return null;
  if (appliesToPaidStatus(tx) && tx.isPaid === true) {
    return toDateValue(tx.paidAt) ?? toDateValue(tx.date);
  }
  return toDateValue(tx.date);
}

export interface NewTxPaidDefault {
  isPaid: boolean;
  /** Data do pagamento quando nasce pago; null quando nasce aberto. */
  paidAt: Date | null;
}

/**
 * Nascimento inteligente de lançamento novo (UI e API):
 * - data futura → aberto;
 * - débito com vencimento futuro (boleto lançado hoje, vence dia 10) → aberto;
 * - caso contrário → pago, com paidAt = data do lançamento.
 * Crédito/transferência não usam a marcação: nascem "pagos" na data.
 */
export function defaultPaidForNewTx(input: {
  type: string;
  paymentType: string;
  category: string;
  date: Date;
  dueDate?: Date | null;
  invoiceAccountId?: string | null;
  today?: Date;
}): NewTxPaidDefault {
  const today = startOfDay(input.today ?? new Date());
  const date = startOfDay(input.date);
  const due = input.dueDate ? startOfDay(input.dueDate) : null;

  const marcavel = appliesToPaidStatus({
    type: input.type,
    paymentType: input.paymentType,
    category: input.category,
    date: input.date,
    invoiceAccountId: input.invoiceAccountId,
  });
  if (!marcavel) return { isPaid: true, paidAt: input.date };
  if (date > today) return { isPaid: false, paidAt: null };
  if (due && due > today) return { isPaid: false, paidAt: null };
  return { isPaid: true, paidAt: input.date };
}

/** Rótulo do selo: Aberta/Paga (despesa), Aberta/Recebida (receita). */
export function paidStatusLabel(tx: PaidStatusTx): 'Aberta' | 'Paga' | 'Recebida' | null {
  if (!appliesToPaidStatus(tx)) return null;
  if (tx.isPaid === false) return 'Aberta';
  // Antigo sem campo só ganha selo se tiver vencimento futuro registrado?
  // Não: sem marcação explícita, sem selo (não polui o histórico).
  if (tx.isPaid !== true) return null;
  return tx.type === 'income' ? 'Recebida' : 'Paga';
}
