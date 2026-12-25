#!/usr/bin/env node
/**
 * Restore de um backup do Vidi (formato v1 ou exportação legada via API).
 *
 * Por padrão é DRY-RUN: só valida e mostra o plano, sem escrever nada.
 *
 * Uso:
 *   node scripts/restore.mjs <backup.json | pasta-do-backup>            # dry-run
 *   node scripts/restore.mjs <backup> --local <pasta> [--force]         # restaura p/ arquivos locais
 *   FIREBASE_SERVICE_ACCOUNT=... VIDI_RESTORE_CONFIRM=RESTAURAR \
 *     node scripts/restore.mjs <backup> --apply --uid <uid>             # escreve no Firestore
 *
 * Segurança:
 *  - --apply exige --uid e VIDI_RESTORE_CONFIRM=RESTAURAR.
 *  - Se o uid do backup for diferente do --uid, exige --allow-different-uid
 *    (reescreve userId e os documentos users/userSettings).
 *  - Escreve com os ids originais usando set() (sobrescreve documentos de
 *    mesmo id; NÃO apaga documentos que não estejam no backup).
 * Ver docs/backup-restore.md.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_COLLECTIONS,
  deserializeValue,
  normalizeLegacyApiExport,
  rewriteUid,
  summarizeBackup,
  validateBackup,
} from './backup-lib.mjs';
import { getFirestoreAdmin } from './firestore-admin.mjs';

function parseArgs(argv) {
  const args = { apply: false, force: false, allowDifferentUid: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--force') args.force = true;
    else if (arg === '--allow-different-uid') args.allowDifferentUid = true;
    else if (arg === '--uid') args.uid = argv[++i];
    else if (arg === '--local') args.local = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('--')) throw new Error(`Argumento desconhecido: ${arg}`);
    else if (!args.input) args.input = arg;
    else throw new Error(`Argumento inesperado: ${arg}`);
  }
  return args;
}

const HELP = `Uso:
  node scripts/restore.mjs <backup.json|pasta>                 dry-run (padrão)
  node scripts/restore.mjs <backup> --local <pasta> [--force]  restaura para arquivos locais
  node scripts/restore.mjs <backup> --apply --uid <uid>        escreve no Firestore
      (exige FIREBASE_SERVICE_ACCOUNT e VIDI_RESTORE_CONFIRM=RESTAURAR)`;

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Aceita arquivo v1, pasta com backup.json ou pasta da exportação legada. */
function loadBackup(input) {
  if (!existsSync(input)) throw new Error(`Não encontrado: ${input}`);
  if (statSync(input).isFile()) return readJson(input);

  const files = readdirSync(input);
  const v1File = files.find((file) => file === 'backup.json') ||
    files.find((file) => /^vidi-backup.*\.json$/.test(file));
  if (v1File) return readJson(join(input, v1File));

  const legacy = {};
  for (const name of ['accounts', 'categories', 'transactions', 'investments', 'me']) {
    const path = join(input, `${name}.json`);
    if (existsSync(path)) legacy[name] = readJson(path);
  }
  if (!legacy.transactions && !legacy.accounts) {
    throw new Error(
      `Pasta sem backup.json nem exportação legada (accounts.json/transactions.json): ${input}`
    );
  }
  return normalizeLegacyApiExport(legacy);
}

function restoreLocal(backup, targetDir, force) {
  if (existsSync(targetDir) && readdirSync(targetDir).length > 0 && !force) {
    throw new Error(`${targetDir} já existe e não está vazia. Use --force para sobrescrever.`);
  }
  mkdirSync(targetDir, { recursive: true });
  for (const name of ALL_COLLECTIONS) {
    const docs = backup.collections[name] ?? [];
    writeFileSync(join(targetDir, `${name}.json`), JSON.stringify(docs, null, 2) + '\n');
  }
  writeFileSync(
    join(targetDir, '_restore-summary.json'),
    JSON.stringify(summarizeBackup(backup), null, 2) + '\n'
  );
}

async function restoreFirestore(backup) {
  const db = await getFirestoreAdmin();
  let written = 0;
  for (const name of ALL_COLLECTIONS) {
    const docs = backup.collections[name] ?? [];
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch();
      for (const doc of docs.slice(i, i + 400)) {
        batch.set(db.collection(name).doc(doc.id), deserializeValue(doc.data));
      }
      await batch.commit();
      written += Math.min(400, docs.length - i);
    }
    if (docs.length) console.log(`  ${name}: ${docs.length} documento(s)`);
  }
  return written;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.input) {
    console.log(HELP);
    process.exit(args.help ? 0 : 1);
  }
  if (args.apply && args.local) throw new Error('Use --apply OU --local, não os dois.');

  let backup = loadBackup(args.input);
  const errors = validateBackup(backup);
  if (errors.length) throw new Error(`Backup inválido: ${errors.join('; ')}`);

  console.log('Plano de restore:');
  console.log(JSON.stringify(summarizeBackup(backup), null, 2));

  if (args.local) {
    restoreLocal(backup, args.local, args.force);
    console.log(`Restore local gravado em ${args.local} (nenhuma escrita no Firestore).`);
    return;
  }

  if (!args.apply) {
    console.log('DRY-RUN: nada foi escrito. Use --local <pasta> ou --apply --uid <uid>.');
    return;
  }

  if (!args.uid) throw new Error('--apply exige --uid <uid de destino>.');
  if (process.env.VIDI_RESTORE_CONFIRM !== 'RESTAURAR') {
    throw new Error('--apply exige VIDI_RESTORE_CONFIRM=RESTAURAR no ambiente.');
  }
  if (backup.uid !== args.uid) {
    if (!args.allowDifferentUid) {
      throw new Error(
        `uid do backup (${backup.uid}) difere do destino (${args.uid}). ` +
          'Use --allow-different-uid para reescrever a posse dos documentos.'
      );
    }
    backup = rewriteUid(backup, args.uid);
    console.log(`Posse reescrita para o uid ${args.uid}.`);
  }

  console.log('Escrevendo no Firestore...');
  const written = await restoreFirestore(backup);
  console.log(`Restore concluído: ${written} documento(s) escritos.`);
  console.log('Lembrete: chaves de API não fazem parte do backup — crie novas em Ajustes.');
}

main().catch((error) => {
  console.error(`Erro: ${error.message}`);
  process.exit(1);
});
