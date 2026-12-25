#!/usr/bin/env node
/**
 * Backup completo dos dados de um usuário do Vidi, direto do Firestore.
 *
 * Uso:
 *   FIREBASE_SERVICE_ACCOUNT=/caminho/service-account.json \
 *     node scripts/backup.mjs --uid <uid> [--out backups/vidi-backup-AAAA-MM-DD.json] [--force]
 *
 * Somente leitura no Firestore. O arquivo gerado contém dados financeiros:
 * guarde fora do repositório (o .gitignore já ignora backups/ e *.backup.json).
 * Ver docs/backup-restore.md.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  UID_DOC_COLLECTIONS,
  USER_COLLECTIONS,
  serializeValue,
  summarizeBackup,
  validateBackup,
} from './backup-lib.mjs';
import { getFirestoreAdmin } from './firestore-admin.mjs';

function parseArgs(argv) {
  const args = { force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--uid') args.uid = argv[++i];
    else if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`Argumento desconhecido: ${argv[i]}`);
  }
  return args;
}

const HELP = `Uso: node scripts/backup.mjs --uid <uid> [--out <arquivo.json>] [--force]
Requer FIREBASE_SERVICE_ACCOUNT (JSON ou caminho) e, opcionalmente, FIRESTORE_DATABASE_ID.`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.uid) {
    console.log(HELP);
    process.exit(args.help ? 0 : 1);
  }

  const today = new Date().toISOString().slice(0, 10);
  const out = args.out || `backups/vidi-backup-${today}.json`;
  if (existsSync(out) && !args.force) {
    throw new Error(`${out} já existe. Use --out com outro nome ou --force para sobrescrever.`);
  }

  const db = await getFirestoreAdmin();
  const collections = {};

  for (const name of USER_COLLECTIONS) {
    const snapshot = await db.collection(name).where('userId', '==', args.uid).get();
    collections[name] = snapshot.docs.map((doc) => ({
      id: doc.id,
      data: serializeValue(doc.data()),
    }));
  }
  for (const name of UID_DOC_COLLECTIONS) {
    const doc = await db.collection(name).doc(args.uid).get();
    collections[name] = doc.exists ? [{ id: doc.id, data: serializeValue(doc.data()) }] : [];
  }

  const backup = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    uid: args.uid,
    source: 'firestore',
    collections,
  };

  const errors = validateBackup(backup);
  if (errors.length) throw new Error(`Backup gerado inválido: ${errors.join('; ')}`);

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(backup, null, 2) + '\n', { mode: 0o600 });

  const summary = summarizeBackup(backup);
  console.log(`Backup gravado em ${out}`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error) => {
  console.error(`Erro: ${error.message}`);
  process.exit(1);
});
