/**
 * Taxas de corretagem por corretora — motor puro compartilhado app/API.
 *
 * Sem período/vigência por decisão do produto: a configuração atual vale
 * para todo o histórico na estimativa do IR/DARF. É estimativa para
 * apuração, não substitui a nota de corretagem (emolumentos, liquidação,
 * ISS e outras taxas da nota ficam fora).
 *
 * Exercício de opção tem dois modos:
 * - `fixed`: valor fixo por exercício;
 * - `bovespa_classic`: tabela clássica de corretagem da Bovespa sobre o
 *   volume financeiro exercido (referências públicas: Terra, Mirae e
 *   ADVFN). Não é uma tabela vigente garantida de nenhuma corretora —
 *   é o modo clássico que o usuário escolhe explicitamente em Ajustes.
 */

export type ExerciseFeeMode = 'fixed' | 'bovespa_classic';
export const EXERCISE_FEE_MODES: ExerciseFeeMode[] = ['fixed', 'bovespa_classic'];

export interface BrokerFeeConfig {
  /** Id estável gravado na operação (`brokerId`); renomear não muda o id. */
  id: string;
  name: string;
  /** Taxa fixa por operação de ação/ETF/FII (swing). */
  equityFee: number;
  /** Taxa fixa por operação de opção (compra/lançamento/zeragem). */
  optionFee: number;
  /** Taxa fixa de exercício quando `exerciseFeeMode === 'fixed'`. */
  exerciseFee: number;
  exerciseFeeMode: ExerciseFeeMode;
  /** Taxa fixa por perna de day trade (ação/ETF/FII/opção). */
  dayTradeFee: number;
}

export type BrokerFeeKind = 'equity' | 'option' | 'exercise' | 'day_trade';

/**
 * Saldo de prejuízo a compensar vindo de fora do histórico importado
 * (declaração/myProfit), por caixa, na virada do mês de referência.
 * A partir do mês seguinte o motor usa este saldo no lugar do que o
 * extrato reconstruiria até ali — extrato incompleto (futuros, notas,
 * custo pré-extrato) não pode inventar nem apagar prejuízo declarado.
 */
export interface TaxOpeningLoss {
  /** Mês de referência YYYY-MM; o saldo vale para o mês seguinte. */
  referenceMonth: string;
  common: number;
  day: number;
  fii: number;
}

const MAX_OPENING_LOSS = 100000000;
export function isValidTaxOpeningLoss(value: unknown): value is TaxOpeningLoss {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const loss = value as Record<string, unknown>;
  const amount = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_OPENING_LOSS;
  return (
    typeof loss.referenceMonth === 'string' &&
    /^(19[9][0-9]|20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(loss.referenceMonth) &&
    amount(loss.common) && amount(loss.day) && amount(loss.fii)
  );
}

/** Lê `userSettings.taxOpeningLoss`; inválido/ausente vira null. */
export function normalizeTaxOpeningLoss(value: unknown): TaxOpeningLoss | null {
  if (!isValidTaxOpeningLoss(value)) return null;
  return {
    referenceMonth: value.referenceMonth,
    common: round2(value.common),
    day: round2(value.day),
    fii: round2(value.fii),
  };
}

/** Uma parcela de taxa reconhecida num mês do DARF, com a corretora dela. */
export interface BrokerFeeAllocation {
  brokerId: string | null;
  brokerName: string;
  kind: BrokerFeeKind;
  amount: number;
  operationId?: string | null;
  /** true quando a operação não tinha corretora (taxa estimada zero). */
  missingBroker?: boolean;
  /** true quando o brokerId não existe mais na configuração (taxa zero). */
  unknownBroker?: boolean;
}

export const MAX_BROKERS = 12;
export const BROKER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_FEE = 100000;

const round2 = (v: number) => Math.round(v * 100) / 100;

export function isValidBrokerId(value: unknown): value is string {
  return typeof value === 'string' && BROKER_ID_RE.test(value);
}

function isValidFee(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_FEE;
}

export function isValidBrokerFeeConfig(value: unknown): value is BrokerFeeConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const broker = value as Record<string, unknown>;
  return (
    isValidBrokerId(broker.id) &&
    typeof broker.name === 'string' &&
    broker.name.trim().length > 0 &&
    broker.name.trim().length <= 60 &&
    isValidFee(broker.equityFee) &&
    isValidFee(broker.optionFee) &&
    isValidFee(broker.exerciseFee) &&
    (broker.exerciseFeeMode === 'fixed' || broker.exerciseFeeMode === 'bovespa_classic') &&
    isValidFee(broker.dayTradeFee)
  );
}

/**
 * Lê a lista gravada em `userSettings.brokerFees` descartando item
 * inválido/duplicado (dado podre não derruba a tela nem o DARF).
 */
export function normalizeBrokerFees(value: unknown): BrokerFeeConfig[] {
  if (!Array.isArray(value)) return [];
  const result: BrokerFeeConfig[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of value) {
    if (!isValidBrokerFeeConfig(item)) continue;
    const name = item.name.trim();
    const nameKey = name.toLocaleLowerCase('pt-BR');
    if (seenIds.has(item.id) || seenNames.has(nameKey)) continue;
    seenIds.add(item.id);
    seenNames.add(nameKey);
    result.push({
      id: item.id,
      name,
      equityFee: round2(item.equityFee),
      optionFee: round2(item.optionFee),
      exerciseFee: round2(item.exerciseFee),
      exerciseFeeMode: item.exerciseFeeMode,
      dayTradeFee: round2(item.dayTradeFee),
    });
    if (result.length >= MAX_BROKERS) break;
  }
  return result;
}

/** Valida a lista inteira para salvar (Ajustes/API): erro legível ou null. */
export function validateBrokerFees(brokers: BrokerFeeConfig[]): string | null {
  if (brokers.length > MAX_BROKERS) {
    return `No máximo ${MAX_BROKERS} corretoras.`;
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const broker of brokers) {
    if (!isValidBrokerFeeConfig(broker)) {
      return 'Confira nome e taxas: valores maiores ou iguais a zero, nome preenchido.';
    }
    if (ids.has(broker.id)) return `Corretora duplicada (${broker.name}).`;
    const nameKey = broker.name.trim().toLocaleLowerCase('pt-BR');
    if (names.has(nameKey)) return `Já existe uma corretora chamada "${broker.name.trim()}".`;
    ids.add(broker.id);
    names.add(nameKey);
  }
  return null;
}

/** Slug estável a partir do nome, sem colidir com os ids existentes. */
export function brokerIdFromName(name: string, existingIds: Iterable<string> = []): string {
  const base =
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'corretora';
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Sugestão BTG/Necton pré-preenchida (R$ 1,50 por operação/exercício).
 * Só vira configuração se o usuário adicionar e salvar em Ajustes —
 * nunca é gravada sozinha.
 */
export function suggestedBtgNectonBroker(existingIds: Iterable<string> = []): BrokerFeeConfig {
  return {
    id: brokerIdFromName('BTG/Necton', existingIds),
    name: 'BTG/Necton',
    equityFee: 1.5,
    optionFee: 1.5,
    exerciseFee: 1.5,
    exerciseFeeMode: 'fixed',
    dayTradeFee: 1.5,
  };
}

/**
 * Tabela clássica de corretagem da Bovespa sobre o volume financeiro:
 * até R$ 135,07: R$ 2,70; R$ 135,08–498,62: 2%;
 * R$ 498,63–1.514,69: 1,5% + R$ 2,49; R$ 1.514,70–3.029,38:
 * 1% + R$ 10,06; acima: 0,5% + R$ 25,21.
 * Referências públicas da tabela clássica: Terra, Mirae e ADVFN.
 */
export function classicBovespaExerciseFee(financialVolume: number): number {
  const volume = Math.abs(Number(financialVolume) || 0);
  if (volume <= 0) return 0;
  if (volume <= 135.07) return 2.7;
  if (volume <= 498.62) return round2(volume * 0.02);
  if (volume <= 1514.69) return round2(volume * 0.015 + 2.49);
  if (volume <= 3029.38) return round2(volume * 0.01 + 10.06);
  return round2(volume * 0.005 + 25.21);
}

export function brokerFeeFor(
  broker: BrokerFeeConfig,
  kind: BrokerFeeKind,
  financialVolume = 0
): number {
  switch (kind) {
    case 'equity':
      return round2(broker.equityFee);
    case 'option':
      return round2(broker.optionFee);
    case 'day_trade':
      return round2(broker.dayTradeFee);
    case 'exercise':
      return broker.exerciseFeeMode === 'bovespa_classic'
        ? classicBovespaExerciseFee(financialVolume)
        : round2(broker.exerciseFee);
  }
}

export function brokerById(
  brokers: BrokerFeeConfig[],
  brokerId: string | null | undefined
): BrokerFeeConfig | null {
  if (!brokerId) return null;
  return brokers.find((broker) => broker.id === brokerId) || null;
}

/**
 * Taxa de uma operação/porção. Sem corretora ou corretora fora da
 * configuração: taxa zero sinalizada (o DARF avisa, não inventa valor).
 * `fraction` rateia a taxa fixa quando a operação é partida entre
 * day trade/swing/exercício (estimativa proporcional à quantidade).
 */
export function feeAllocationFor(
  brokers: BrokerFeeConfig[],
  brokerId: string | null | undefined,
  kind: BrokerFeeKind,
  options: {
    financialVolume?: number;
    fraction?: number;
    operationId?: string | null;
  } = {}
): BrokerFeeAllocation {
  const fraction = Math.min(1, Math.max(0, options.fraction ?? 1));
  if (!brokerId) {
    return {
      brokerId: null,
      brokerName: 'Sem corretora',
      kind,
      amount: 0,
      operationId: options.operationId ?? null,
      missingBroker: true,
    };
  }
  const broker = brokerById(brokers, brokerId);
  if (!broker) {
    return {
      brokerId,
      brokerName: brokerId,
      kind,
      amount: 0,
      operationId: options.operationId ?? null,
      unknownBroker: true,
    };
  }
  const full = brokerFeeFor(broker, kind, options.financialVolume ?? 0);
  return {
    brokerId: broker.id,
    brokerName: broker.name,
    kind,
    amount: round2(full * fraction),
    operationId: options.operationId ?? null,
  };
}

/**
 * Taxa de exercício de UMA liquidação da ação, fatiada entre as
 * alocações (séries) que ela liquidou: a corretora cobra por
 * liquidação, não por alocação — no modo clássico a tabela incide
 * sobre o volume financeiro TOTAL exercido na liquidação, e cada
 * alocação reconhece a fatia proporcional ao seu volume (a última
 * fica com o resíduo de arredondamento, soma = taxa da liquidação).
 */
export function exerciseFeeAllocationsForSettlement(
  brokers: BrokerFeeConfig[],
  brokerId: string | null | undefined,
  volumes: number[],
  operationId?: string | null
): BrokerFeeAllocation[] {
  const weights = volumes.map((volume) => Math.abs(Number(volume) || 0));
  const totalVolume = weights.reduce((sum, weight) => sum + weight, 0);
  const full = feeAllocationFor(brokers, brokerId, 'exercise', {
    financialVolume: totalVolume,
    operationId: operationId ?? null,
  });
  // Volume zerado (liquidação sem valor): fatia igual, taxa fixa uma vez.
  const denominator = totalVolume > 0 ? totalVolume : weights.length;
  let allocated = 0;
  return weights.map((weight, index) => {
    const isLast = index === weights.length - 1;
    const amount = isLast
      ? round2(full.amount - allocated)
      : round2(full.amount * ((totalVolume > 0 ? weight : 1) / denominator));
    allocated = round2(allocated + amount);
    return { ...full, amount };
  });
}

/** Última corretora usada (manual): a do lançamento mais recente com broker. */
export function lastUsedBrokerId(
  operations: Array<{ brokerId?: string | null; createdAt?: unknown; date?: unknown }>,
  brokers: BrokerFeeConfig[]
): string | null {
  const valid = new Set(brokers.map((broker) => broker.id));
  const stamp = (value: unknown): number => {
    if (!value) return 0;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'object') {
      const ts = value as { toDate?: unknown; seconds?: unknown };
      if (typeof ts.toDate === 'function') return (ts.toDate as () => Date)().getTime();
      if (typeof ts.seconds === 'number') return ts.seconds * 1000;
    }
    const parsed = new Date(value as string | number).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  };
  let best: { id: string; at: number } | null = null;
  for (const operation of operations) {
    if (!operation.brokerId || !valid.has(operation.brokerId)) continue;
    const at = stamp(operation.createdAt) || stamp(operation.date);
    if (!best || at >= best.at) best = { id: operation.brokerId, at };
  }
  return best?.id ?? null;
}

/** Valor de taxa digitado ("1,50" ou "1.50") -> número; null se inválido. */
export function parseBrokerFeeInput(raw: string): number | null {
  const text = raw.trim().replace(/\s/g, '');
  if (!text) return null;
  const normalized = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0 || value > MAX_FEE) return null;
  return round2(value);
}

export function formatBrokerFeeInput(value: number): string {
  return value.toFixed(2).replace('.', ',');
}

/**
 * Instituição do extrato B3 -> corretora configurada.
 *
 * A importação grava `brokerId` por linha: a instituição de cada
 * movimentação manda, não uma escolha única por arquivo. Corretora
 * conhecida que ainda não existe na configuração é criada com a base
 * combinada (BTG R$ 1,50 em tudo, exercício fixo; Clear/Genial/XP/C6/
 * Itaú zeradas com exercício pela tabela clássica Bovespa — taxa que o
 * usuário não confirmou não é inventada, ele ajusta em Ajustes).
 * Instituição desconhecida também vira corretora zerada/tabela, com o
 * nome do extrato, para o vínculo não se perder. Quem já configurou
 * (ex.: "BTG/Necton" com outro id/taxas) é reutilizado, nunca duplicado
 * nem sobrescrito.
 */
const KNOWN_BROKERS: Array<{
  key: string;
  pattern: RegExp;
  config: BrokerFeeConfig;
}> = [
  {
    key: 'btg',
    pattern: /\b(btg|necton)\b/,
    config: { id: 'btg', name: 'BTG Pactual', equityFee: 1.5, optionFee: 1.5, exerciseFee: 1.5, exerciseFeeMode: 'fixed', dayTradeFee: 1.5 },
  },
  {
    key: 'clear',
    pattern: /\bclear\b/,
    config: { id: 'clear', name: 'Clear', equityFee: 0, optionFee: 0, exerciseFee: 0, exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0 },
  },
  {
    key: 'genial',
    pattern: /\bgenial\b/,
    config: { id: 'genial', name: 'Genial', equityFee: 0, optionFee: 0, exerciseFee: 0, exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0 },
  },
  {
    key: 'xp',
    pattern: /\bxp\b/,
    config: { id: 'xp', name: 'XP Investimentos', equityFee: 0, optionFee: 0, exerciseFee: 0, exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0 },
  },
  {
    key: 'c6',
    pattern: /\bc6\b/,
    config: { id: 'c6', name: 'C6 Bank', equityFee: 0, optionFee: 0, exerciseFee: 0, exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0 },
  },
  {
    key: 'itau',
    pattern: /\bitau\b/,
    config: { id: 'itau', name: 'Itaú', equityFee: 0, optionFee: 0, exerciseFee: 0, exerciseFeeMode: 'bovespa_classic', dayTradeFee: 0 },
  },
];

/** Nome comparável: sem acento/caixa/pontuação ("BANCO BTG PACTUAL S/A" -> "banco btg pactual s a"). */
export function normalizeInstitutionName(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function knownBrokerFor(normalized: string) {
  return KNOWN_BROKERS.find((known) => known.pattern.test(normalized)) || null;
}

export interface ResolvedInstitutionBrokers {
  /** Lista completa para gravar em `userSettings.brokerFees` (existentes + criadas). */
  brokers: BrokerFeeConfig[];
  /** Só as criadas agora (vazio = nada a gravar em Ajustes). */
  created: BrokerFeeConfig[];
  /** Instituição normalizada -> brokerId (null quando não coube no teto). */
  brokerIdByInstitution: Record<string, string | null>;
}

export function resolveBrokersForInstitutions(
  existing: BrokerFeeConfig[],
  institutions: Iterable<string | null | undefined>
): ResolvedInstitutionBrokers {
  const brokers = [...existing];
  const created: BrokerFeeConfig[] = [];
  const brokerIdByInstitution: Record<string, string | null> = {};
  const findExisting = (normalized: string, knownKey: string | null) =>
    brokers.find((broker) => {
      const brokerNormalized = normalizeInstitutionName(`${broker.id} ${broker.name}`);
      if (knownKey) return knownBrokerFor(brokerNormalized)?.key === knownKey;
      return normalizeInstitutionName(broker.name) === normalized;
    }) || null;

  for (const raw of institutions) {
    const normalized = normalizeInstitutionName(raw);
    if (!normalized || normalized in brokerIdByInstitution) continue;
    const known = knownBrokerFor(normalized);
    const match = findExisting(normalized, known?.key ?? null);
    if (match) {
      brokerIdByInstitution[normalized] = match.id;
      continue;
    }
    if (brokers.length >= MAX_BROKERS) {
      // Teto de corretoras: não cria nem inventa vínculo; a linha cai
      // no fallback manual/sem corretora e o DARF avisa taxa zero.
      brokerIdByInstitution[normalized] = null;
      continue;
    }
    const base: BrokerFeeConfig = known
      ? // Nome exato da instituição no extrato B3 (id/taxas da base
        // conhecida): o cadastro nasce amarrado ao nome da B3, não a
        // um apelido — lançamento e Ajustes mostram o mesmo nome.
        { ...known.config, name: String(raw).trim().slice(0, 60) }
      : {
          id: brokerIdFromName(String(raw).trim()),
          name: String(raw).trim().slice(0, 60),
          equityFee: 0,
          optionFee: 0,
          exerciseFee: 0,
          exerciseFeeMode: 'bovespa_classic',
          dayTradeFee: 0,
        };
    base.id = brokerIdFromName(base.id, brokers.map((broker) => broker.id));
    if (brokers.some((broker) => broker.name.toLocaleLowerCase('pt-BR') === base.name.toLocaleLowerCase('pt-BR'))) {
      base.name = `${base.name} (B3)`.slice(0, 60);
    }
    brokers.push(base);
    created.push(base);
    brokerIdByInstitution[normalized] = base.id;
  }
  return { brokers, created, brokerIdByInstitution };
}

/** brokerId de uma linha do extrato a partir da resolução acima. */
export function brokerIdForInstitution(
  resolved: ResolvedInstitutionBrokers,
  institution: string | null | undefined
): string | null {
  const normalized = normalizeInstitutionName(institution);
  return normalized ? resolved.brokerIdByInstitution[normalized] ?? null : null;
}
