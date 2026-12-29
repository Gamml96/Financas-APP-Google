import { initializeApp } from 'firebase/app';
import { 
  getAuth, 
  signInWithPopup, 
  GoogleAuthProvider, 
  signOut, 
  onAuthStateChanged,
  User
} from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  getFirestore,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  query,
  where,
  onSnapshot,
  orderBy,
  addDoc,
  deleteDoc,
  updateDoc,
  writeBatch,
  Timestamp,
  serverTimestamp,
  terminate,
  clearIndexedDbPersistence,
  waitForPendingWrites
} from 'firebase/firestore';
import {
  clearInvestmentCache,
  defaultInvestmentCacheStorage,
  resumeInvestmentCachePersist
} from './services/investmentCache';
import defaultFirebaseConfig from '../firebase-applet-config.json';

// Preview pode apontar para um projeto Firebase próprio (cota e dados
// de teste separados dos de produção) via variáveis VITE_FIREBASE_*
// definidas só no ambiente Preview da Vercel. Sem nenhuma delas, vale a
// config versionada (produção).
//
// Override é TUDO OU NADA: se qualquer VITE_FIREBASE_* estiver
// definida, todas têm de estar (inclusive o banco, explícito —
// '(default)' no projeto de preview). Override parcial é erro de
// configuração e o app não sobe: misturar, por exemplo, auth do
// preview com banco de produção (ou o contrário) vazaria dado de teste
// para produção em silêncio. Falhar alto na abertura é o comportamento
// certo; a mensagem lista só os nomes faltantes, nunca valores.
//
// No servidor, token desse projeto só é aceito pelos endpoints
// read-only de mercado enquanto a service account for a de produção;
// api/v1 bloqueia e o cache CVM fica em memória (api/_lib/sessionAuth.ts,
// api/v1.ts, api/_lib/cvmFunds.ts). Setup completo em
// docs/firestore-cache.md ("Preview isolado").
const FIREBASE_ENV_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_FIRESTORE_DATABASE_ID',
] as const;

export function resolveFirebaseConfig(env: Record<string, string | undefined>) {
  const values = Object.fromEntries(
    FIREBASE_ENV_KEYS.map((key) => [key, env[key]?.trim() || ''])
  ) as Record<(typeof FIREBASE_ENV_KEYS)[number], string>;
  const present = FIREBASE_ENV_KEYS.filter((key) => values[key].length > 0);
  if (present.length === 0) return defaultFirebaseConfig;
  if (present.length < FIREBASE_ENV_KEYS.length) {
    const missing = FIREBASE_ENV_KEYS.filter((key) => !values[key]);
    throw new Error(
      `Configuração Firebase parcial: defina todas as variáveis VITE_FIREBASE_* ` +
        `ou nenhuma. Faltando: ${missing.join(', ')}.`
    );
  }
  return {
    apiKey: values.VITE_FIREBASE_API_KEY,
    authDomain: values.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: values.VITE_FIREBASE_PROJECT_ID,
    storageBucket: values.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: values.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appId: values.VITE_FIREBASE_APP_ID,
    firestoreDatabaseId: values.VITE_FIREBASE_FIRESTORE_DATABASE_ID,
  };
}

const firebaseConfig = resolveFirebaseConfig(import.meta.env ?? {});

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

// Use the provided firestoreDatabaseId or default to '(default)'
const databaseId = firebaseConfig.firestoreDatabaseId && !firebaseConfig.firestoreDatabaseId.includes('TODO') 
  ? firebaseConfig.firestoreDatabaseId 
  : '(default)';

// Cache persistente em IndexedDB (API atual do firebase 12; substitui o
// depreciado enableMultiTabIndexedDbPersistence). Ele dá offline e
// resume barato em reconexão rápida — mas, pela regra de billing,
// listener desconectado por mais de 30 minutos é cobrado como query
// nova sobre todo o conjunto de resultados. A economia real entre
// aberturas espaçadas vem da query de watermark dos investimentos
// (updatedAt > cursor, ver src/services/investmentCache.ts), cujo
// conjunto é só o que mudou. O gerenciador multi-aba sincroniza
// queries e escritas entre abas abertas.
//
// Fallback seguro: fora do navegador ou se o IndexedDB estiver
// indisponível (modo privado, navegador antigo, HMR com instância já
// criada), cai para o Firestore sem persistência — o app funciona igual,
// só volta a ler tudo do servidor a cada abertura.
function createDb() {
  if (typeof window === 'undefined') {
    return getFirestore(app, databaseId);
  }
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      databaseId
    );
  } catch (err) {
    console.warn(
      'Cache persistente do Firestore indisponível; seguindo sem persistência offline.',
      err
    );
    return getFirestore(app, databaseId);
  }
}

export const db = createDb();

const googleProvider = new GoogleAuthProvider();
// Sempre mostra o seletor de contas do Google (permite escolher "Usar outra conta"),
// em vez de entrar direto com a última conta usada no navegador.
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const signInWithGoogle = () => signInWithPopup(auth, googleProvider);

/**
 * Logout limpa os dados locais do usuário neste aparelho:
 * 1. cache local de investimentos (localStorage) + flag que impede o
 *    flush de desmontagem (desta ou de outra aba) de regravá-lo;
 * 2. signOut;
 * 3. IndexedDB do Firestore via terminate() + clearIndexedDbPersistence()
 *    e reload da página (terminate torna o `db` inutilizável, então o
 *    reload é obrigatório; logout já é um ponto terminal).
 * Escritas offline ainda na fila: espera até 1,5s por elas antes de
 * limpar; o que não confirmou nesse prazo é descartado com o cache —
 * sair da conta em aparelho compartilhado não deixa dado para trás.
 * Se outra aba estiver aberta, a limpeza do IndexedDB pode falhar
 * (failed-precondition); o reload acontece mesmo assim e a cópia da
 * outra aba só some quando ela também sair/fechar.
 */
export async function logout(): Promise<void> {
  const uid = auth.currentUser?.uid;
  const storage = defaultInvestmentCacheStorage();
  if (uid) clearInvestmentCache(storage, uid);
  try {
    await Promise.race([
      waitForPendingWrites(db),
      new Promise((resolve) => setTimeout(resolve, 1500))
    ]);
    await signOut(auth);
  } catch (err) {
    // Logout falhou: usuário continua logado, cache volta a persistir.
    if (uid) resumeInvestmentCachePersist(storage, uid);
    throw err;
  }
  if (typeof window === 'undefined') return;
  try {
    await terminate(db);
    await clearIndexedDbPersistence(db);
  } catch (err) {
    console.warn('Não foi possível limpar o cache IndexedDB no logout.', err);
  }
  window.location.reload();
}

export { 
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  getDocs,
  query, 
  where, 
  onSnapshot, 
  orderBy, 
  addDoc, 
  deleteDoc, 
  updateDoc, 
  writeBatch,
  Timestamp,
  serverTimestamp,
  onAuthStateChanged
};
export type { User };

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  }
  console.error('Firestore Error: ', JSON.stringify(errInfo));
}

