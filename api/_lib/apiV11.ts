/**
 * Lógica pura das adições da API v1.1 (Fase 3): validação de categoria,
 * resumo mensal e validação de contas/categorias.
 *
 * Sem Firebase e sem HTTP: o handler em api/v1.ts traduz os resultados
 * para ApiError/respostas. Isso permite testar as regras com Vitest sem
 * tocar no Firestore.
 */

export type TransactionType = 'expense' | 'income';
export type CategoryType = 'income' | 'expense' | 'both';
export type AccountType = 'checking' | 'savings' | 'credit' | 'hybrid';

export interface KnownCategory {
  name: string;
  type: CategoryType;
}

/** Normaliza para comparação: sem acento, minúsculo, espaços colapsados. */
export function normalizeName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

export type CategoryValidation =
  | { ok: true; canonical: string }
  | { ok: false; reason: 'unknown' | 'type-mismatch'; known: string[] };

/**
 * Valida a categoria de um lançamento contra as categorias conhecidas
 * (customizadas do usuário + padrões do app).
 *
 * A comparação ignora acento/caixa e devolve o nome canônico cadastrado,
 * para o lançamento gravar exatamente o nome da categoria. Categoria de
 * receita em lançamento de despesa (e vice-versa) é rejeitada; 'both'
 * aceita os dois.
 */
export function validateCategory(
  category: string,
  type: TransactionType,
  known: KnownCategory[]
): CategoryValidation {
  const target = normalizeName(category);
  const match = known.find((c) => normalizeName(c.name) === target);
  if (!match) {
    return { ok: false, reason: 'unknown', known: known.map((c) => c.name) };
  }
  if (match.type !== 'both' && match.type !== type) {
    return { ok: false, reason: 'type-mismatch', known: known.map((c) => c.name) };
  }
  return { ok: true, canonical: match.name };
}

/** true se já existe um nome igual (ignorando acento/caixa) na lista. */
export function hasDuplicateName(name: string, existing: string[]): boolean {
  const target = normalizeName(name);
  return existing.some((item) => normalizeName(item) === target);
}

// ---------------------------------------------------------------------------
// Resumo mensal
// ---------------------------------------------------------------------------

export interface MonthRange {
  month: string;
  /** Primeiro dia do mês, YYYY-MM-DD. */
  firstDay: string;
  /** Último dia do mês, YYYY-MM-DD. */
  lastDay: string;
  /** Primeiro dia da janela de busca (3 meses antes, p/ vencimentos). */
  windowFirstDay: string;
}

/** Aceita 'YYYY-MM' estrito; devolve null se inválido. */
export function parseMonthInput(raw: string): MonthRange | null {
  const match = /^(\d{4})-(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12 || year < 2000 || year > 2100) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const window = new Date(Date.UTC(year, month - 1 - 3, 1));
  return {
    month: `${year}-${pad(month)}`,
    firstDay: `${year}-${pad(month)}-01`,
    lastDay: `${year}-${pad(month)}-${pad(last)}`,
    windowFirstDay: `${window.getUTCFullYear()}-${pad(window.getUTCMonth() + 1)}-01`,
  };
}

export interface SummaryTransaction {
  type: string;
  amount: number;
  category: string;
  accountId: string;
  paymentType?: string;
  /** Pagamento de fatura: conta do cartão e vencimento (YYYY-MM-DD). */
  invoiceAccountId?: string | null;
  invoiceDueDate?: string | null;
  /** Débito: false = cobrança aberta. Ausente = pago (legado). */
  isPaid?: boolean | null;
  /** Instante da data do lançamento (ms). */
  dateMs: number | null;
  /** Instante do vencimento (ms). */
  dueDateMs: number | null;
}

export interface SummaryBucket {
  income: number;
  expense: number;
  balance: number;
  count: number;
}

export interface MonthlySummary {
  totals: SummaryBucket;
  byCategory: Array<SummaryBucket & { category: string }>;
  byAccount: Array<SummaryBucket & { accountId: string; accountName: string | null }>;
  due: SummaryBucket & {
    byAccount: Array<SummaryBucket & { accountId: string; accountName: string | null }>;
    /** Faturas de crédito vencendo no mês, com pago/restante. */
    /** Débitos abertos vencendo no mês (isPaid === false). */
    open: SummaryBucket;
    invoices: Array<{
      accountId: string;
      accountName: string | null;
      dueDate: string;
      total: number;
      paid: number;
      remaining: number;
      status: 'aberta' | 'parcial' | 'paga';
    }>;
  };
}

function emptyBucket(): SummaryBucket {
  return { income: 0, expense: 0, balance: 0, count: 0 };
}

function addTo(bucket: SummaryBucket, tx: SummaryTransaction): void {
  const amount = Number.isFinite(tx.amount) ? tx.amount : 0;
  if (tx.type === 'income') bucket.income += amount;
  else bucket.expense += amount;
  bucket.count += 1;
}

function finish(bucket: SummaryBucket): SummaryBucket {
  bucket.income = Math.round(bucket.income * 100) / 100;
  bucket.expense = Math.round(bucket.expense * 100) / 100;
  bucket.balance = Math.round((bucket.income - bucket.expense) * 100) / 100;
  return bucket;
}

/**
 * Agrega o resumo do mês.
 *
 * `totals`/`byCategory`/`byAccount` usam a data do lançamento dentro do
 * mês; `due` usa o vencimento dentro do mês (fatura de crédito lançada
 * no mês anterior entra aqui). Os limites são instantes [startMs, endMs]
 * já resolvidos no fuso de São Paulo pelo handler.
 */
export function summarizeMonth(
  transactions: SummaryTransaction[],
  accountNames: Map<string, string>,
  startMs: number,
  endMs: number
): MonthlySummary {
  const totals = emptyBucket();
  const due = emptyBucket();
  const categories = new Map<string, SummaryBucket>();
  const accounts = new Map<string, SummaryBucket>();
  const dueAccounts = new Map<string, SummaryBucket>();
  const open = emptyBucket();

  const bucketFor = (map: Map<string, SummaryBucket>, key: string) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = emptyBucket();
      map.set(key, bucket);
    }
    return bucket;
  };

  for (const tx of transactions) {
    if (tx.dateMs !== null && tx.dateMs >= startMs && tx.dateMs <= endMs) {
      addTo(totals, tx);
      addTo(bucketFor(categories, tx.category || 'Outros'), tx);
      addTo(bucketFor(accounts, tx.accountId || ''), tx);
    }
    if (tx.dueDateMs !== null && tx.dueDateMs >= startMs && tx.dueDateMs <= endMs) {
      addTo(due, tx);
      addTo(bucketFor(dueAccounts, tx.accountId || ''), tx);
      if (
        tx.isPaid === false &&
        tx.paymentType !== 'credit' &&
        tx.category !== 'Transferência' &&
        !tx.invoiceAccountId
      ) {
        addTo(open, tx);
      }
    }
  }

  const toAccountList = (map: Map<string, SummaryBucket>) =>
    [...map.entries()]
      .map(([accountId, bucket]) => ({
        accountId,
        accountName: accountNames.get(accountId) ?? null,
        ...finish(bucket),
      }))
      .sort((a, b) => b.expense - a.expense || b.income - a.income);

  // Faturas vencendo no mês: total do crédito por cartão+vencimento menos
  // os pagamentos vinculados (perna de despesa da transferência). Pagamento
  // lançado depois do fim do mês não está na janela de busca e não entra.
  const invoiceMap = new Map<string, { accountId: string; dueDate: string; total: number; paid: number }>();
  const invoiceFor = (accountId: string, dueDate: string) => {
    const key = `${accountId}|${dueDate}`;
    let entry = invoiceMap.get(key);
    if (!entry) {
      entry = { accountId, dueDate, total: 0, paid: 0 };
      invoiceMap.set(key, entry);
    }
    return entry;
  };
  for (const tx of transactions) {
    const amount = Number.isFinite(tx.amount) ? tx.amount : 0;
    if (
      tx.type === 'expense' &&
      tx.category === 'Transferência' &&
      tx.invoiceAccountId &&
      tx.invoiceDueDate &&
      /^\d{4}-\d{2}-\d{2}$/.test(tx.invoiceDueDate)
    ) {
      invoiceFor(tx.invoiceAccountId, tx.invoiceDueDate).paid += amount;
    } else if (
      tx.paymentType === 'credit' &&
      tx.category !== 'Transferência' &&
      tx.dueDateMs !== null &&
      tx.dueDateMs >= startMs &&
      tx.dueDateMs <= endMs
    ) {
      const dueDate = new Date(tx.dueDateMs).toISOString().slice(0, 10);
      const entry = invoiceFor(tx.accountId || '', dueDate);
      entry.total += tx.type === 'income' ? -amount : amount;
    }
  }
  const invoices = [...invoiceMap.values()]
    .filter((entry) => entry.dueDate >= new Date(startMs).toISOString().slice(0, 10) && entry.dueDate <= new Date(endMs - 3 * 60 * 60 * 1000).toISOString().slice(0, 10))
    .map((entry) => {
      const total = Math.round(entry.total * 100) / 100;
      const paid = Math.round(entry.paid * 100) / 100;
      const remaining = Math.round((total - paid) * 100) / 100;
      return {
        accountId: entry.accountId,
        accountName: accountNames.get(entry.accountId) ?? null,
        dueDate: entry.dueDate,
        total,
        paid,
        remaining,
        status: (paid <= 0 ? 'aberta' : remaining > 0.005 ? 'parcial' : 'paga') as
          | 'aberta'
          | 'parcial'
          | 'paga',
      };
    })
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  return {
    totals: finish(totals),
    byCategory: [...categories.entries()]
      .map(([category, bucket]) => ({ category, ...finish(bucket) }))
      .sort((a, b) => b.expense - a.expense || b.income - a.income),
    byAccount: toAccountList(accounts),
    due: { ...finish(due), byAccount: toAccountList(dueAccounts), open: finish(open), invoices },
  };
}

// ---------------------------------------------------------------------------
// Validação de contas e categorias (CRUD)
// ---------------------------------------------------------------------------

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

const ACCOUNT_TYPES: AccountType[] = ['checking', 'savings', 'credit', 'hybrid'];
const CATEGORY_TYPES: CategoryType[] = ['income', 'expense', 'both'];

function readName(
  body: Record<string, unknown>,
  partial: boolean
): ValidationResult<string | undefined> {
  const raw = body.name;
  if (raw === undefined) {
    return partial
      ? { ok: true, value: undefined }
      : { ok: false, message: 'O campo "name" é obrigatório.' };
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, message: 'O campo "name" deve ser um texto não vazio.' };
  }
  if (raw.trim().length > 60) {
    return { ok: false, message: 'O campo "name" excede 60 caracteres.' };
  }
  return { ok: true, value: raw.trim() };
}

function readOptionalText(
  body: Record<string, unknown>,
  field: string,
  max: number
): ValidationResult<string | undefined> {
  const raw = body[field];
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, message: `O campo "${field}" deve ser texto.` };
  }
  if (raw.trim().length > max) {
    return { ok: false, message: `O campo "${field}" excede ${max} caracteres.` };
  }
  return { ok: true, value: raw.trim() };
}

function readDay(
  body: Record<string, unknown>,
  field: string
): ValidationResult<number | undefined> {
  const raw = body[field];
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 31) {
    return { ok: false, message: `O campo "${field}" deve ser um inteiro entre 1 e 31.` };
  }
  return { ok: true, value };
}

export interface AccountInput {
  name?: string;
  type?: AccountType;
  color?: string;
  closingDay?: number;
  dueDay?: number;
  initialBalance?: number;
  isFavorite?: boolean;
  favoritePaymentType?: 'credit' | 'debit';
}

export function validateAccountInput(
  body: Record<string, unknown>,
  partial: boolean
): ValidationResult<AccountInput> {
  const name = readName(body, partial);
  if (name.ok === false) return name;
  const color = readOptionalText(body, 'color', 30);
  if (color.ok === false) return color;
  const closingDay = readDay(body, 'closingDay');
  if (closingDay.ok === false) return closingDay;
  const dueDay = readDay(body, 'dueDay');
  if (dueDay.ok === false) return dueDay;

  const value: AccountInput = {};
  if (name.value !== undefined) value.name = name.value;
  if (color.value !== undefined) value.color = color.value;
  if (closingDay.value !== undefined) value.closingDay = closingDay.value;
  if (dueDay.value !== undefined) value.dueDay = dueDay.value;

  if (body.type !== undefined) {
    if (!ACCOUNT_TYPES.includes(body.type as AccountType)) {
      return {
        ok: false,
        message: `"type" deve ser um de: ${ACCOUNT_TYPES.join(', ')}.`,
      };
    }
    value.type = body.type as AccountType;
  } else if (!partial) {
    value.type = 'checking';
  }

  if (body.initialBalance !== undefined) {
    const initialBalance = Number(body.initialBalance);
    if (!Number.isFinite(initialBalance) || Math.abs(initialBalance) > 100_000_000) {
      return { ok: false, message: '"initialBalance" deve ser um número válido.' };
    }
    value.initialBalance = initialBalance;
  }

  if (body.isFavorite !== undefined) {
    if (typeof body.isFavorite !== 'boolean') {
      return { ok: false, message: '"isFavorite" deve ser booleano.' };
    }
    value.isFavorite = body.isFavorite;
  }

  if (body.favoritePaymentType !== undefined) {
    if (body.favoritePaymentType !== 'credit' && body.favoritePaymentType !== 'debit') {
      return { ok: false, message: '"favoritePaymentType" deve ser "credit" ou "debit".' };
    }
    value.favoritePaymentType = body.favoritePaymentType;
  }

  if (partial && Object.keys(value).length === 0) {
    return { ok: false, message: 'Informe ao menos um campo para atualizar.' };
  }
  return { ok: true, value };
}

export interface CategoryInput {
  name?: string;
  type?: CategoryType;
  color?: string;
  icon?: string;
  /** undefined = não mexer; null = remover pai; string = novo pai. */
  parentId?: string | null;
}

export function validateCategoryInput(
  body: Record<string, unknown>,
  partial: boolean
): ValidationResult<CategoryInput> {
  const name = readName(body, partial);
  if (name.ok === false) return name;
  const color = readOptionalText(body, 'color', 30);
  if (color.ok === false) return color;
  const icon = readOptionalText(body, 'icon', 60);
  if (icon.ok === false) return icon;

  const value: CategoryInput = {};
  if (name.value !== undefined) value.name = name.value;
  if (color.value !== undefined) value.color = color.value;
  if (icon.value !== undefined) value.icon = icon.value;

  if (body.type !== undefined) {
    if (!CATEGORY_TYPES.includes(body.type as CategoryType)) {
      return {
        ok: false,
        message: `"type" deve ser um de: ${CATEGORY_TYPES.join(', ')}.`,
      };
    }
    value.type = body.type as CategoryType;
  } else if (!partial) {
    value.type = 'expense';
  }

  if (body.parentId !== undefined) {
    if (body.parentId !== null && typeof body.parentId !== 'string') {
      return { ok: false, message: '"parentId" deve ser texto ou null.' };
    }
    value.parentId =
      typeof body.parentId === 'string' && body.parentId.trim()
        ? body.parentId.trim()
        : null;
  }

  if (partial && Object.keys(value).length === 0) {
    return { ok: false, message: 'Informe ao menos um campo para atualizar.' };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Apelido do investimento (nickname)
// ---------------------------------------------------------------------------

export const NICKNAME_MAX_LENGTH = 60;

export interface NicknameInput {
  /** Campo presente no corpo (no PATCH, ausente = preservar o atual) */
  provided: boolean;
  /** Apelido com trim; null = sem apelido (limpar no PATCH, não gravar no POST) */
  value: string | null;
}

/**
 * Contrato do `nickname` na API v1 (POST/PATCH de investimento):
 * ausente preserva (PATCH) / não grava (POST); null, vazio ou só espaços
 * limpa; texto é gravado com trim até 60 caracteres; não-texto ou acima
 * do limite é erro 400 no handler.
 */
export function validateNicknameInput(
  body: Record<string, unknown>,
  partial: boolean
): ValidationResult<NicknameInput> {
  const provided = Object.prototype.hasOwnProperty.call(body, 'nickname');
  if (!provided) {
    // POST e PATCH tratam igual aqui; quem chama decide pelo `provided`.
    void partial;
    return { ok: true, value: { provided: false, value: null } };
  }
  const raw = body.nickname;
  if (raw === undefined || raw === null) {
    return { ok: true, value: { provided: true, value: null } };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: 'O campo "nickname" deve ser texto.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > NICKNAME_MAX_LENGTH) {
    return {
      ok: false,
      message: `O campo "nickname" excede ${NICKNAME_MAX_LENGTH} caracteres.`,
    };
  }
  return { ok: true, value: { provided: true, value: trimmed || null } };
}

// ---------------------------------------------------------------------------
// Tesouro Direto (fase 1): validação do campo `tesouro` da API v1
// ---------------------------------------------------------------------------

export type TesouroFamilyInput = 'selic' | 'prefixado' | 'ipca';

export interface TesouroBondInput {
  family: TesouroFamilyInput;
  maturity: string;
}

export interface TesouroFieldInput {
  provided: boolean;
  value: TesouroBondInput | null;
}

/**
 * Valida `tesouro: { family, maturity }`. Ausente = não fornecido (PATCH
 * preserva); null = limpar (volta a ser renda fixa comum, exigindo
 * fixedIncome); objeto inválido = erro. Só as famílias da fase 1
 * (sem juros semestrais, Renda+, Educa+ ou IGPM).
 */
export function validateTesouroInput(
  body: Record<string, unknown>
): ValidationResult<TesouroFieldInput> {
  const provided = Object.prototype.hasOwnProperty.call(body, 'tesouro');
  if (!provided) return { ok: true, value: { provided: false, value: null } };
  const raw = body.tesouro;
  if (raw === undefined || raw === null) {
    return { ok: true, value: { provided: true, value: null } };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      message:
        '"tesouro" deve ser um objeto { "family": "selic"|"prefixado"|"ipca", "maturity": "YYYY-MM-DD" } ou null.',
    };
  }
  const source = raw as Record<string, unknown>;
  const family = source.family;
  if (family !== 'selic' && family !== 'prefixado' && family !== 'ipca') {
    return {
      ok: false,
      message:
        '"tesouro.family" deve ser "selic", "prefixado" ou "ipca" (títulos com juros semestrais, Renda+, Educa+ e IGPM ainda não são suportados).',
    };
  }
  const maturity = typeof source.maturity === 'string' ? source.maturity.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(maturity)) {
    return { ok: false, message: '"tesouro.maturity" deve ser a data de vencimento em YYYY-MM-DD.' };
  }
  const [y, m, d] = maturity.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { ok: false, message: '"tesouro.maturity" não é uma data válida.' };
  }
  return { ok: true, value: { provided: true, value: { family, maturity } } };
}

export interface ContractedRateFieldInput {
  provided: boolean;
  value: number | null;
}

/**
 * Valida `contractedRate` (taxa contratada da compra do Tesouro, % a.a.;
 * Selic = ágio/deságio, pode ser negativo). Ausente = não fornecido (PATCH
 * preserva); null = limpar (posição fica sem curva); número fora da faixa
 * ou não-número = erro.
 */
export function validateContractedRateInput(
  body: Record<string, unknown>
): ValidationResult<ContractedRateFieldInput> {
  const provided = Object.prototype.hasOwnProperty.call(body, 'contractedRate');
  if (!provided) return { ok: true, value: { provided: false, value: null } };
  const raw = body.contractedRate;
  if (raw === undefined || raw === null) {
    return { ok: true, value: { provided: true, value: null } };
  }
  const parsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(parsed) || parsed <= -100 || parsed > 1000) {
    return {
      ok: false,
      message:
        '"contractedRate" deve ser a taxa contratada em % ao ano (ex.: 8.25; no Tesouro Selic é o ágio/deságio, ex.: 0.06 ou -0.05).',
    };
  }
  return { ok: true, value: { provided: true, value: parsed } };
}
