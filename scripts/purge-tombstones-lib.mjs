/**
 * Expurgo seguro de tombstones (investments/investmentOperations/
 * transactions) e de
 * registros vencidos de apiIdempotency. Lógica pura/testável; o CLI é
 * scripts/purge-tombstones.mjs (dry-run por padrão).
 *
 * Por que é seguro expurgar tombstone antigo:
 *  - o app sincroniza investimentos e transações por watermark
 *    composto (updatedAt + docId)
 *    e enxerga a exclusão pelo tombstone; aparelho que volta dentro da
 *    retenção ainda encontra o tombstone e apaga localmente;
 *  - aparelho fora por mais que a retenção também passou do intervalo
 *    de reconciliação completa (7 dias): ao voltar,
 *    a reconciliação compara o conjunto autoritativo do servidor e
 *    remove o que não existe mais, tombstone ou não;
 *  - recriar operação com o mesmo externalId depois do expurgo cria
 *    documento novo no id determinístico — mesmo efeito prático da
 *    "ressurreição" de tombstone que a API já fazia; transação com o
 *    mesmo externalId já é recriável antes do expurgo (a dedup ignora
 *    tombstone), o expurgo só limpa o acúmulo.
 *
 * Trava de segurança: retenção mínima de 90 dias (não dá para pedir
 * menos), teto de exclusões por execução, dry-run por padrão e delete
 * com precondition no updateTime lido (documento ressuscitado entre a
 * leitura e o delete não é apagado).
 */

export const MIN_RETENTION_DAYS = 90;
export const DEFAULT_RETENTION_DAYS = 180;
export const DEFAULT_MAX_DELETES = 1000;
export const MAX_DELETES_CAP = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Registro de idempotência com mais de 7 dias está vencido com folga. */
export const IDEMPOTENCY_LEGACY_PURGE_AGE_MS = 7 * DAY_MS;

export function parsePurgeArgs(argv) {
  const args = {
    apply: false,
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxDeletes: DEFAULT_MAX_DELETES,
    uid: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--retention-days') args.retentionDays = Number(argv[++i]);
    else if (arg === '--max-deletes') args.maxDeletes = Number(argv[++i]);
    else if (arg === '--uid') args.uid = argv[++i] || null;
    else throw new Error(`Argumento desconhecido: ${arg}`);
  }
  if (
    !Number.isInteger(args.retentionDays) ||
    args.retentionDays < MIN_RETENTION_DAYS
  ) {
    throw new Error(
      `--retention-days deve ser inteiro >= ${MIN_RETENTION_DAYS} (retenção mínima de segurança).`
    );
  }
  if (
    !Number.isInteger(args.maxDeletes) ||
    args.maxDeletes < 1 ||
    args.maxDeletes > MAX_DELETES_CAP
  ) {
    throw new Error(`--max-deletes deve ser inteiro entre 1 e ${MAX_DELETES_CAP}.`);
  }
  return args;
}

export function timestampMs(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value._seconds === 'number') return value._seconds * 1000;
  return 0;
}

/**
 * Tombstone expurgável: deletedAt antes do corte E nenhuma escrita
 * depois do corte (updatedAt recente = alguém mexeu no túmulo há
 * pouco; espera a próxima janela).
 */
export function isPurgeableTombstone(data, cutoffMs) {
  const deletedAt = timestampMs(data?.deletedAt);
  if (!deletedAt || deletedAt >= cutoffMs) return false;
  const updatedAt = timestampMs(data?.updatedAt);
  return !updatedAt || updatedAt < cutoffMs;
}

async function deleteDocs(db, docs, apply) {
  if (!apply || docs.length === 0) return { deleted: 0, skippedRace: 0 };
  const batch = db.batch();
  for (const doc of docs) {
    batch.delete(doc.ref, { lastUpdateTime: doc.updateTime });
  }
  try {
    await batch.commit();
    return { deleted: docs.length, skippedRace: 0 };
  } catch {
    // Algum documento mudou entre leitura e delete (ex.: ressuscitou):
    // tenta um a um com a mesma precondition e pula quem mudou.
    let deleted = 0;
    let skippedRace = 0;
    for (const doc of docs) {
      try {
        await doc.ref.delete({ lastUpdateTime: doc.updateTime });
        deleted += 1;
      } catch {
        skippedRace += 1;
      }
    }
    return { deleted, skippedRace };
  }
}

/**
 * Varre uma coleção de tombstones em blocos de cursor até o teto de
 * candidatos da execução. Devolve contagens; `truncated: true` quando
 * o teto foi atingido e pode haver mais (rode de novo).
 *
 * O range é `deletedAt > epoch AND deletedAt < cutoff`: só
 * `deletedAt < cutoff` incluiria todo documento VIVO com
 * `deletedAt: null` (na ordem de tipos do Firestore, null vem antes de
 * qualquer Timestamp), varrendo a coleção inteira a cada expurgo e
 * cobrando leitura de documento que nunca é candidato. O piso no epoch
 * exclui null/ausente e mantém só tombstone com carimbo real; com
 * `--uid`, o índice composto `userId + deletedAt` serve o range.
 */
export async function purgeTombstoneCollection(db, collection, options) {
  const { cutoff, maxDeletes, apply, uid = null } = options;
  const cutoffMs = cutoff.getTime();
  let scanned = 0;
  let candidates = 0;
  let deleted = 0;
  let skippedRace = 0;
  let skippedRecent = 0;
  let cursor = null;

  while (candidates < maxDeletes) {
    let query = db
      .collection(collection)
      .where('deletedAt', '>', new Date(0))
      .where('deletedAt', '<', cutoff);
    if (uid) query = query.where('userId', '==', uid);
    query = query.orderBy('deletedAt').orderBy('__name__').limit(400);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    scanned += page.size;

    const purgeable = [];
    for (const doc of page.docs) {
      if (candidates + purgeable.length >= maxDeletes) break;
      if (isPurgeableTombstone(doc.data(), cutoffMs)) purgeable.push(doc);
      else skippedRecent += 1;
    }
    candidates += purgeable.length;
    const result = await deleteDocs(db, purgeable, apply);
    deleted += result.deleted;
    skippedRace += result.skippedRace;

    cursor = page.docs[page.docs.length - 1];
    if (page.size < 400) break;
  }

  return {
    collection,
    scanned,
    candidates,
    deleted,
    skippedRace,
    skippedRecent,
    truncated: candidates >= maxDeletes,
  };
}

/**
 * Registros de idempotência vencidos: `expiresAt` no passado (campo
 * novo, também usado pela política TTL do Firestore) ou legado com
 * createdAt de mais de 7 dias (TTL é 24 h, lease é 2 min — vencido
 * com folga, inclusive reserva travada de requisição que caiu).
 */
export async function purgeExpiredIdempotency(db, options) {
  const { now, maxDeletes, apply } = options;
  const seen = new Set();
  let scanned = 0;
  let candidates = 0;
  let deleted = 0;
  let skippedRace = 0;

  const passes = [
    { field: 'expiresAt', before: now },
    { field: 'createdAt', before: new Date(now.getTime() - IDEMPOTENCY_LEGACY_PURGE_AGE_MS) },
  ];
  for (const pass of passes) {
    let cursor = null;
    while (candidates < maxDeletes) {
      let query = db
        .collection('apiIdempotency')
        .where(pass.field, '<', pass.before)
        .orderBy(pass.field)
        .orderBy('__name__')
        .limit(400);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      scanned += page.size;

      const purgeable = [];
      for (const doc of page.docs) {
        if (seen.has(doc.id)) continue;
        if (candidates + purgeable.length >= maxDeletes) break;
        seen.add(doc.id);
        purgeable.push(doc);
      }
      candidates += purgeable.length;
      const result = await deleteDocs(db, purgeable, apply);
      deleted += result.deleted;
      skippedRace += result.skippedRace;

      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }

  return {
    collection: 'apiIdempotency',
    scanned,
    candidates,
    deleted,
    skippedRace,
    skippedRecent: 0,
    truncated: candidates >= maxDeletes,
  };
}
