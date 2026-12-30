import {
  Timestamp,
  doc,
  documentId,
  orderBy,
  startAfter,
  startAt,
  type Firestore,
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
 * Com docId, o desempate é `orderBy(documentId())` e o cursor precisa
 * ser uma DocumentReference (`doc(db, coleção, docId)`): passar o id
 * como string faz o Firestore interpretar o valor como caminho de
 * documento e a query quebra ("odd number of segments").
 *
 * Cursor legado/epoch sem docId não tem documento para referenciar:
 * ouve a partir do instante salvo (`startAt(updatedAt)`, sem desempate
 * por id), relendo só os documentos daquele instante uma vez; o avanço
 * seguinte grava o par composto exato.
 */
export function watermarkQueryConstraints(
  db: Firestore,
  collectionName: string,
  cursor: WatermarkCursorLike
): QueryConstraint[] {
  const updatedAt = new Timestamp(cursor.seconds, cursor.nanoseconds);
  if (!cursor.docId) {
    return [orderBy('updatedAt'), startAt(updatedAt)];
  }
  return [
    orderBy('updatedAt'),
    orderBy(documentId()),
    startAfter(updatedAt, doc(db, collectionName, cursor.docId)),
  ];
}
