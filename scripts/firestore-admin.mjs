/**
 * Inicialização do firebase-admin para os scripts de backup/restore.
 * Mesmas variáveis de ambiente da API v1 (api/v1.ts):
 *  - FIREBASE_SERVICE_ACCOUNT: JSON da service account OU caminho do arquivo
 *  - FIRESTORE_DATABASE_ID: opcional (padrão: banco nomeado do app)
 *
 * A credencial nunca deve ser commitada nem impressa em log.
 */
import { readFileSync } from 'node:fs';

const DEFAULT_DB_ID = 'ai-studio-8f364394-09b6-4d90-aa4f-30e9ff874962';

export async function getFirestoreAdmin() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error(
      'FIREBASE_SERVICE_ACCOUNT não definida (JSON da service account ou caminho do arquivo).'
    );
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw.trim().startsWith('{') ? raw : readFileSync(raw, 'utf8'));
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT inválida (JSON ou caminho ilegível).');
  }

  const { cert, getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  if (!getApps().length) {
    initializeApp({
      credential: cert(serviceAccount),
      projectId: String(serviceAccount.project_id || ''),
    });
  }
  return getFirestore(getApps()[0], process.env.FIRESTORE_DATABASE_ID || DEFAULT_DB_ID);
}
