import type { Timestamp } from '../firebase';

/** Data como vem do Firestore (Timestamp) ou como pode estar em memória/JSON. */
export type DateField = Timestamp | Date | string | number;

export interface TransactionSplit {
  category: string;
  amount: number;
}

export interface Transaction {
  id: string;
  userId: string;
  accountId: string;
  amount: number;
  type: 'income' | 'expense' | 'transfer';
  paymentType: 'credit' | 'debit';
  category: string;
  description: string;
  date: DateField;
  dueDate?: DateField;
  installment?: number;
  totalInstallments?: number;
  isRecurring?: boolean;
  frequency?: 'weekly' | 'monthly' | 'yearly';
  groupId?: string;
  /** Débito: false = cobrança aberta (não mexe no saldo). Ausente = pago (legado). */
  isPaid?: boolean;
  /** Data do pagamento/recebimento quando isPaid. */
  paidAt?: DateField | null;
  /** Pagamento de fatura: conta do cartão cuja fatura foi paga. */
  invoiceAccountId?: string | null;
  /** Pagamento de fatura: vencimento da fatura paga, YYYY-MM-DD. */
  invoiceDueDate?: string | null;
  createdAt: DateField;
  splits?: TransactionSplit[] | null;
  /** Carimbo de escrita (serverTimestamp) do watermark; ausente em legado. */
  updatedAt?: DateField | null;
  /** Tombstone: excluído logicamente; fora da tela/cache, avança o cursor. */
  deletedAt?: DateField | null;
}

/** Linha consolidada da lista compacta (fatura agrupada por vencimento/conta). */
export interface ConsolidatedTransaction extends Transaction {
  isConsolidated?: boolean;
  originalTransactions?: Transaction[];
  /** Fatura consolidada: total, já pago, restante e status do pagamento. */
  invoiceTotal?: number;
  invoicePaid?: number;
  invoiceRemaining?: number;
  invoiceCredit?: number;
  invoiceStatus?: 'aberta' | 'parcial' | 'paga';
}

export interface Account {
  id: string;
  userId: string;
  name: string;
  type: 'checking' | 'savings' | 'credit' | 'hybrid';
  balance: number;
  initialBalance: number;
  initialBalanceDate: DateField;
  closingDay?: number;
  dueDay?: number;
  color: string;
  isFavorite?: boolean;
  favoritePaymentType?: 'credit' | 'debit';
  createdAt: DateField;
}

export interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  type: 'income' | 'expense' | 'both';
  parentId?: string | null;
}

export interface Budget {
  id: string;
  userId: string;
  category: string;
  amount: number;
  month: string;
  createdAt: DateField;
  updatedAt?: DateField | null;
  deletedAt?: DateField | null;
}

export interface UserProfile {
  displayName?: string | null;
  email?: string | null;
  reminderDaysBefore?: number;
  reminderTime?: string;
  pushEnabled?: boolean;
  pushSubscriptions?: Record<
    string,
    { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | null
  >;
  [key: string]: unknown;
}

export type UserProfileUpdate = Partial<
  Pick<UserProfile, 'displayName' | 'reminderDaysBefore' | 'reminderTime'>
>;

/** Payload que o formulário de transação entrega aos handlers de criar/editar. */
export interface TransactionFormData {
  amount: number;
  type: 'income' | 'expense' | 'transfer';
  paymentType: 'credit' | 'debit';
  category: string;
  description: string;
  accountId: string;
  toAccountId?: string;
  installments?: string | number;
  isRecurring?: boolean;
  recurringMonths?: string | number;
  frequency?: 'weekly' | 'monthly' | 'yearly';
  date: string;
  dueDate?: string;
  isSplit?: boolean;
  splits?: TransactionSplit[] | null;
  updateFuture?: boolean;
  invoiceAccountId?: string;
  invoiceDueDate?: string;
  /** Débito: marcação explícita do formulário; undefined = padrão inteligente. */
  isPaid?: boolean;
  /** Data do pagamento (YYYY-MM-DD) quando isPaid. */
  paidAt?: string;
}

/** Documento de transação montado para gravar no Firestore. */
export type TransactionPayload = Record<string, unknown> & {
  amount?: number;
  description?: string;
  category?: string;
  accountId?: string;
  groupId?: string;
  totalInstallments?: number;
  installment?: number;
  isRecurring?: boolean;
  frequency?: 'weekly' | 'monthly' | 'yearly';
  splits?: TransactionSplit[] | null;
  date?: Timestamp;
  dueDate?: Timestamp;
  isPaid?: boolean;
  paidAt?: Timestamp | null;
  /** serverTimestamp() nas escritas do cliente (watermark). */
  updatedAt?: unknown;
  deletedAt?: unknown;
};

export type AccountInput = Omit<Account, 'id' | 'createdAt' | 'userId'>;

export interface CategoryInput {
  name: string;
  icon: string;
  color: string;
  type: 'income' | 'expense' | 'both';
  parentId?: string | null;
}

export interface AllowedUser {
  id: string;
  email?: string;
  addedAt?: DateField;
  addedBy?: string | null;
}

/** Linha mapeada da importação de planilha, pronta para gravar. */
export interface ImportedTransaction {
  accountId: string;
  amount: number;
  type: 'income' | 'expense';
  paymentType: 'credit' | 'debit';
  category: string;
  description: string;
  date: Timestamp;
  dueDate: Timestamp;
}
