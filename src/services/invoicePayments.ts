/**
 * Pagamento de fatura de cartão (antecipação parcial/total).
 *
 * Um pagamento é uma transferência comum do app (duas pernas: despesa na
 * conta de origem e receita na conta do cartão, categoria "Transferência",
 * fora dos totais de despesa/receita) com vínculo explícito à fatura:
 * `invoiceAccountId` (conta do cartão) + `invoiceDueDate` (YYYY-MM-DD do
 * vencimento). As duas pernas carregam os campos; a soma do pago conta só
 * a perna de despesa, para não dobrar.
 *
 * Lógica pura, sem Firebase: recebe lançamentos estruturais e devolve o
 * resumo por fatura (total, já pago, restante, crédito e status).
 */

export type InvoiceStatus = 'aberta' | 'parcial' | 'paga';

export interface InvoiceTxLike {
  id?: string;
  accountId: string;
  amount: number;
  type: string;
  paymentType: string;
  category?: string;
  /** Timestamp do Firestore, Date, string ISO ou ms. */
  date?: unknown;
  dueDate?: unknown;
  groupId?: string;
  invoiceAccountId?: string | null;
  invoiceDueDate?: string | null;
}

export interface InvoiceSummary<T extends InvoiceTxLike = InvoiceTxLike> {
  accountId: string;
  /** Vencimento da fatura, YYYY-MM-DD. */
  dueDate: string;
  /** Soma dos lançamentos de crédito da fatura (estorno/receita subtrai). */
  total: number;
  /** Soma dos pagamentos vinculados (pernas de despesa). */
  paid: number;
  /** total − paid; negativo quando pagou a mais. */
  remaining: number;
  /** Excesso pago além do total (>= 0). */
  credit: number;
  status: InvoiceStatus;
  /** Pernas de despesa dos pagamentos, mais recentes primeiro. */
  payments: T[];
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Normaliza uma data (Timestamp/Date/string/ms) para YYYY-MM-DD local. */
export function toDateKey(value: unknown): string | null {
  if (!value) return null;
  let date: Date;
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    date = (value as { toDate: () => Date }).toDate();
  } else if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  } else {
    date = new Date(value as string | number);
  }
  if (isNaN(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function invoiceKey(accountId: string, dueDate: string): string {
  return `${accountId}|${dueDate}`;
}

/** Perna de despesa de um pagamento de fatura (a que conta na soma do pago). */
export function isInvoicePaymentLeg(tx: InvoiceTxLike): boolean {
  return (
    tx.type === 'expense' &&
    tx.category === 'Transferência' &&
    typeof tx.invoiceAccountId === 'string' &&
    tx.invoiceAccountId.length > 0 &&
    typeof tx.invoiceDueDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(tx.invoiceDueDate)
  );
}

function statusOf(total: number, paid: number, remaining: number): InvoiceStatus {
  if (paid <= 0) return 'aberta';
  return remaining > 0.005 ? 'parcial' : 'paga';
}

/**
 * Agrupa lançamentos por fatura (conta do cartão + vencimento) e resume
 * total/pago/restante de cada uma. Faturas só com pagamento (sem compra)
 * também aparecem, com total 0.
 */
export function summarizeInvoices<T extends InvoiceTxLike>(
  transactions: T[]
): Map<string, InvoiceSummary<T>> {
  const map = new Map<string, InvoiceSummary<T>>();
  const ensure = (accountId: string, dueDate: string): InvoiceSummary<T> => {
    const key = invoiceKey(accountId, dueDate);
    let summary = map.get(key);
    if (!summary) {
      summary = {
        accountId,
        dueDate,
        total: 0,
        paid: 0,
        remaining: 0,
        credit: 0,
        status: 'aberta',
        payments: [],
      };
      map.set(key, summary);
    }
    return summary;
  };

  for (const tx of transactions) {
    if (isInvoicePaymentLeg(tx)) {
      const summary = ensure(tx.invoiceAccountId as string, tx.invoiceDueDate as string);
      summary.paid += Number(tx.amount) || 0;
      summary.payments.push(tx);
      continue;
    }
    if (tx.paymentType === 'credit' && tx.category !== 'Transferência') {
      const dueDate = toDateKey(tx.dueDate ?? tx.date);
      if (!dueDate) continue;
      const summary = ensure(tx.accountId, dueDate);
      const amount = Number(tx.amount) || 0;
      summary.total += tx.type === 'income' ? -amount : amount;
    }
  }

  for (const summary of map.values()) {
    summary.total = round2(summary.total);
    summary.paid = round2(summary.paid);
    summary.remaining = round2(summary.total - summary.paid);
    summary.credit = round2(Math.max(0, summary.paid - summary.total));
    summary.status = statusOf(summary.total, summary.paid, summary.remaining);
    summary.payments.sort((a, b) => {
      const da = toDateKey(a.date) ?? '';
      const db = toDateKey(b.date) ?? '';
      return db.localeCompare(da);
    });
  }
  return map;
}

/** Resumo de uma fatura específica (zeros/aberta se não houver lançamentos). */
export function summarizeInvoice<T extends InvoiceTxLike>(
  transactions: T[],
  accountId: string,
  dueDate: string
): InvoiceSummary<T> {
  return (
    summarizeInvoices(transactions).get(invoiceKey(accountId, dueDate)) ?? {
      accountId,
      dueDate,
      total: 0,
      paid: 0,
      remaining: 0,
      credit: 0,
      status: 'aberta',
      payments: [],
    }
  );
}
