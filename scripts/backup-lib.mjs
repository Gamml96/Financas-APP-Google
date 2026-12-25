/**
 * Lógica compartilhada de backup/restore do Vidi (sem dependências).
 *
 * Formato atual (v1), gerado por `scripts/backup.mjs` direto do Firestore:
 * {
 *   format: 'vidi-backup', version: 1, exportedAt: ISO, uid: string,
 *   collections: { accounts: [{ id, data }], transactions: [...], ... }
 * }
 * Timestamps do Firestore viram { __vidiType: 'timestamp', value: ISO }.
 *
 * Também aceita o formato legado de exportação via API v1 (pasta com
 * accounts.json, categories.json, transactions.json, investments.json e
 * opcionalmente me.json) — é o formato do backup manual de 25/12/2026.
 * Esse formato é "lossy": campos calculados são descartados e alguns
 * campos originais não existem nele (ver warnings na normalização).
 *
 * Fora do backup, de propósito: apiKeys (hashes de chaves — restaurar
 * ressuscitaria chaves revogadas; crie chaves novas após um restore),
 * fundQuotaCache e apiIdempotency (caches descartáveis).
 */

export const BACKUP_FORMAT = 'vidi-backup';
export const BACKUP_VERSION = 1;

/** Coleções com campo userId que entram no backup. */
export const USER_COLLECTIONS = [
  'accounts',
  'categories',
  'transactions',
  'budgets',
  'investments',
  'investmentOperations',
];

/** Documentos cujo id é o próprio uid. */
export const UID_DOC_COLLECTIONS = ['users', 'userSettings'];

export const ALL_COLLECTIONS = [...USER_COLLECTIONS, ...UID_DOC_COLLECTIONS];

const TIMESTAMP_MARKER = '__vidiType';

/** Converte um valor do Firestore para JSON puro (Timestamp -> marcador). */
export function serializeValue(value) {
  if (value === null || value === undefined) return value ?? null;
  if (value instanceof Date) {
    return { [TIMESTAMP_MARKER]: 'timestamp', value: value.toISOString() };
  }
  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') {
      return { [TIMESTAMP_MARKER]: 'timestamp', value: value.toDate().toISOString() };
    }
    if (Array.isArray(value)) return value.map(serializeValue);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = serializeValue(item);
    }
    return out;
  }
  return value;
}

/** Inverso de serializeValue: marcador de timestamp -> Date. */
export function deserializeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value[TIMESTAMP_MARKER] === 'timestamp' && typeof value.value === 'string') {
    return new Date(value.value);
  }
  if (Array.isArray(value)) return value.map(deserializeValue);
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = deserializeValue(item);
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Valida um backup já normalizado. Retorna lista de erros (vazia = ok).
 */
export function validateBackup(backup) {
  const errors = [];
  if (!isPlainObject(backup)) return ['backup não é um objeto JSON'];
  if (backup.format !== BACKUP_FORMAT) errors.push(`format esperado "${BACKUP_FORMAT}"`);
  if (backup.version !== BACKUP_VERSION) errors.push(`version esperada ${BACKUP_VERSION}`);
  if (!backup.uid || typeof backup.uid !== 'string') errors.push('uid ausente');
  if (!isPlainObject(backup.collections)) {
    errors.push('collections ausente');
    return errors;
  }
  for (const [name, docs] of Object.entries(backup.collections)) {
    if (!ALL_COLLECTIONS.includes(name)) {
      errors.push(`coleção desconhecida: ${name}`);
      continue;
    }
    if (!Array.isArray(docs)) {
      errors.push(`coleção ${name} não é uma lista`);
      continue;
    }
    const ids = new Set();
    for (const doc of docs) {
      if (!isPlainObject(doc) || typeof doc.id !== 'string' || !doc.id || !isPlainObject(doc.data)) {
        errors.push(`documento inválido em ${name} (esperado {id, data})`);
        continue;
      }
      if (ids.has(doc.id)) errors.push(`id duplicado em ${name}: ${doc.id}`);
      ids.add(doc.id);
    }
  }
  return errors;
}

/** Contagens e somas de conferência de um backup normalizado. */
export function summarizeBackup(backup) {
  const counts = {};
  let totalDocs = 0;
  for (const name of ALL_COLLECTIONS) {
    const docs = backup.collections?.[name] ?? [];
    counts[name] = docs.length;
    totalDocs += docs.length;
  }
  const transactions = backup.collections?.transactions ?? [];
  const sumByType = (type) =>
    Math.round(
      transactions
        .filter((doc) => doc.data.type === type)
        .reduce((sum, doc) => sum + (Number(doc.data.amount) || 0), 0) * 100
    ) / 100;
  return {
    uid: backup.uid,
    exportedAt: backup.exportedAt ?? null,
    source: backup.source ?? 'firestore',
    counts,
    totalDocs,
    transactionsIncome: sumByType('income'),
    transactionsExpense: sumByType('expense'),
    warnings: backup.warnings ?? [],
  };
}

/**
 * Reescreve o backup para outro uid (restore em conta diferente):
 * campo userId de todos os documentos e id dos documentos users/userSettings.
 */
export function rewriteUid(backup, newUid) {
  const collections = {};
  for (const [name, docs] of Object.entries(backup.collections)) {
    collections[name] = docs.map((doc) => {
      const data = { ...doc.data };
      if ('userId' in data) data.userId = newUid;
      const id = UID_DOC_COLLECTIONS.includes(name) ? newUid : doc.id;
      return { id, data };
    });
  }
  return { ...backup, uid: newUid, collections };
}

// ---------------------------------------------------------------------------
// Formato legado: exportação via API v1
// ---------------------------------------------------------------------------

function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isoToTimestampMarker(value) {
  if (typeof value !== 'string' || !value) return value ?? null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return { [TIMESTAMP_MARKER]: 'timestamp', value: date.toISOString() };
}

function pick(source, fields) {
  const out = {};
  for (const field of fields) {
    if (source[field] !== undefined && source[field] !== null) out[field] = source[field];
  }
  return out;
}

/**
 * Converte a exportação via API ({accounts, categories, transactions,
 * investments, me}) para o formato v1. Campos calculados da API
 * (pnl, currentValue, position, isCredit etc.) são descartados.
 */
export function normalizeLegacyApiExport(legacy) {
  const warnings = [
    'Backup no formato legado (exportação via API): campos calculados foram descartados.',
    'Contas: balance/initialBalance não existem na exportação da API e foram gravados como 0 — confira os saldos após o restore.',
    'Categorias: a exportação não traz id nem ícone; ids determinísticos e ícone "Tag" foram gerados.',
    'Budgets e userSettings não existem na exportação da API e não serão restaurados.',
  ];
  const uid = legacy.me?.uid ?? null;

  const accounts = (legacy.accounts?.accounts ?? []).map((account) => ({
    id: account.id,
    data: {
      userId: uid,
      ...pick(account, ['name', 'type', 'color', 'closingDay', 'dueDay']),
      balance: 0,
      initialBalance: 0,
    },
  }));

  const categories = (legacy.categories?.categories ?? []).map((category) => ({
    id: `legacy-${slugify(category.name)}-${category.type || 'both'}`,
    data: {
      userId: uid,
      name: category.name,
      type: category.type || 'both',
      color: category.color || '#6b7280',
      icon: 'Tag',
    },
  }));

  const transactions = (legacy.transactions?.transactions ?? []).map((tx) => {
    const data = {
      userId: uid,
      ...pick(tx, [
        'accountId',
        'amount',
        'type',
        'paymentType',
        'category',
        'description',
        'installment',
        'totalInstallments',
        'groupId',
        'externalId',
      ]),
      date: isoToTimestampMarker(tx.date),
      createdAt: isoToTimestampMarker(tx.createdAt),
    };
    if (tx.dueDate) data.dueDate = isoToTimestampMarker(tx.dueDate);
    return { id: tx.id, data };
  });

  const investments = [];
  const investmentOperations = [];
  for (const investment of legacy.investments?.investments ?? []) {
    investments.push({
      id: investment.id,
      data: {
        userId: uid,
        ...pick(investment, [
          'name',
          'ticker',
          'type',
          'notes',
          'manualValue',
          'fundCnpj',
          'fundSubclass',
          'fixedIncome',
          'externalId',
        ]),
        ...(investment.manualValueAt
          ? { manualValueAt: isoToTimestampMarker(investment.manualValueAt) }
          : {}),
        createdAt: isoToTimestampMarker(investment.createdAt),
        updatedAt: isoToTimestampMarker(investment.updatedAt),
      },
    });
    for (const operation of investment.operations ?? []) {
      investmentOperations.push({
        id: operation.id,
        data: {
          userId: uid,
          investmentId: operation.investmentId || investment.id,
          ...pick(operation, [
            'type',
            'quantity',
            'unitPrice',
            'amount',
            'quotaDate',
            'adjustMode',
            'correctionValue',
            'correctionQuantity',
            'externalId',
          ]),
          date: isoToTimestampMarker(operation.date),
          createdAt: isoToTimestampMarker(operation.createdAt),
        },
      });
    }
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: null,
    uid,
    source: 'api-export-legado',
    warnings,
    collections: {
      accounts,
      categories,
      transactions,
      budgets: [],
      investments,
      investmentOperations,
      users: [],
      userSettings: [],
    },
  };
}
