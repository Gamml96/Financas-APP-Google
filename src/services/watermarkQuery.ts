import {
  Timestamp,
  documentId,
  orderBy,
  startAfter,
  startAt,
  type QueryConstraint,
} from 'firebase/firestore';

export interface WatermarkCursorLike {
  seconds: number;
  nanoseconds: number;
  docId?: string;
}

/**
 * Constraints do listener incremental.
 *
 * Query de coleção (não grupo): com docId real, o desempate é
 * `orderBy(documentId())` e o cursor é `startAfter(updatedAt, docId)`
 * com o id como string, como o SDK exige. DocumentReference quebra
 * ("Expected a string for document ID... got a object", PR #41) e
 * docId vazio '' quebra nomeando a coleção ("odd number of
 * segments", PR #40, cursor legado/epoch normalizado com docId '').
 *
 * Cursor legado/epoch/inválido sem docId utilizável ouve a partir do
 * instante salvo (`startAt(updatedAt)`, sem desempate por id), relendo
 * só os documentos daquele instante uma vez; o avanço seguinte grava
 * o par composto exato. Nunca lança por cursor podre.
 */
function isUsableDocId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !/^__.*__$/.test(value) &&
    new TextEncoder().encode(value).length <= 1500
  );
}

export function watermarkQueryConstraints(
  cursor: WatermarkCursorLike
): QueryConstraint[] {
  const updatedAt = new Timestamp(cursor.seconds, cursor.nanoseconds);
  if (!isUsableDocId(cursor.docId)) {
    return [orderBy('updatedAt'), startAt(updatedAt)];
  }
  return [
    orderBy('updatedAt'),
    orderBy(documentId()),
    startAfter(updatedAt, cursor.docId),
  ];
}
