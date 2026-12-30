#!/usr/bin/env node
/**
 * Expurgo de tombstones antigos e de registros vencidos de
 * idempotência. DRY-RUN por padrão: só conta. Para apagar, --apply.
 *
 * Uso:
 *   FIREBASE_SERVICE_ACCOUNT=/caminho/service-account.json \
 *     node scripts/purge-tombstones.mjs [--apply] \
 *       [--retention-days 180] [--max-deletes 1000] [--uid <uid>]
 *
 * Retenção mínima de 90 dias (trava no lib). Faça backup antes do
 * primeiro --apply (scripts/backup.mjs). Ver docs/api-quota.md.
 */
import { getFirestoreAdmin } from './firestore-admin.mjs';
import {
  parsePurgeArgs,
  purgeExpiredIdempotency,
  purgeTombstoneCollection,
} from './purge-tombstones-lib.mjs';

const HELP = `Uso: node scripts/purge-tombstones.mjs [--apply] [--retention-days N>=90] [--max-deletes N] [--uid <uid>]
Sem --apply é dry-run (só conta). Requer FIREBASE_SERVICE_ACCOUNT e, opcionalmente, FIRESTORE_DATABASE_ID.`;

async function main() {
  const args = parsePurgeArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  const now = new Date();
  const cutoff = new Date(now.getTime() - args.retentionDays * 24 * 60 * 60 * 1000);
  const db = await getFirestoreAdmin();

  const results = [];
  let remaining = args.maxDeletes;
  for (const collection of ['investmentOperations', 'investments', 'transactions']) {
    if (remaining <= 0) break;
    const result = await purgeTombstoneCollection(db, collection, {
      cutoff,
      maxDeletes: remaining,
      apply: args.apply,
      uid: args.uid,
    });
    results.push(result);
    remaining -= result.candidates;
  }
  if (remaining > 0) {
    results.push(
      await purgeExpiredIdempotency(db, {
        now,
        maxDeletes: remaining,
        apply: args.apply,
      })
    );
  }

  console.log(
    JSON.stringify(
      {
        mode: args.apply ? 'apply' : 'dry-run',
        retentionDays: args.retentionDays,
        cutoff: cutoff.toISOString(),
        uid: args.uid,
        results,
      },
      null,
      2
    )
  );
  if (!args.apply) {
    console.log('Dry-run: nada foi apagado. Repita com --apply para expurgar.');
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
