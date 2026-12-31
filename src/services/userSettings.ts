/**
 * Singleton de `userSettings/{uid}` ligado ao Firestore.
 *
 * Um único listener por uid para o app inteiro (App, Ajustes →
 * Corretoras, Investimentos, IR/DARF), com seletores que só avisam
 * quem usa o campo que mudou — ver o núcleo puro e o porquê em
 * `userSettingsStore.ts`. `includeMetadataChanges` é necessário para
 * IR/DARF e corretoras saberem se o snapshot já foi confirmado pelo
 * servidor (fromCache); os demais seletores ignoram metadata e o
 * dedup da store não os acorda em eco de metadata.
 */

import { db, doc, onSnapshot, setDoc } from '../firebase';
import { getDocFromServer } from 'firebase/firestore';
import {
  createUserSettingsStore,
  type UserSettingsData,
  type UserSettingsSelector,
} from './userSettingsStore';

export {
  selectBrokerSettings,
  selectCategoryMappings,
  selectTaxDarfPaid,
  type BrokerSettingsSelection,
  type CategoryMappingsSelection,
  type TaxDarfPaidSelection,
  type UserSettingsData,
  type UserSettingsSelector,
  type UserSettingsState,
} from './userSettingsStore';

const store = createUserSettingsStore((uid, onNext, onError) =>
  onSnapshot(
    doc(db, 'userSettings', uid),
    { includeMetadataChanges: true },
    (snap) =>
      onNext({
        exists: snap.exists(),
        data: snap.exists() ? (snap.data() as UserSettingsData) : null,
        fromCache: snap.metadata.fromCache,
      }),
    (error) => onError(error)
  )
);

/** Assina uma fatia de userSettings (ver seletores em userSettingsStore). */
export function subscribeUserSettings<T>(
  uid: string,
  selector: UserSettingsSelector<T>,
  listener: (selected: T) => void
): () => void {
  return store.subscribe(uid, selector, listener);
}

/** Escrita parcial (merge) no documento; o eco volta pela store. */
export async function updateUserSettings(
  uid: string,
  payload: Record<string, unknown>
): Promise<void> {
  await setDoc(doc(db, 'userSettings', uid), payload, { merge: true });
}

/**
 * Leitura fresca (servidor, 1 leitura) para mesclar sem sobrescrever
 * o que outro aparelho gravou — ex.: criar corretora faltante na
 * importação B3 a partir da lista atual, não da cacheada na tela.
 */
export async function loadUserSettingsFromServer(
  uid: string
): Promise<UserSettingsData | null> {
  const snap = await getDocFromServer(doc(db, 'userSettings', uid));
  return snap.exists() ? (snap.data() as UserSettingsData) : null;
}
