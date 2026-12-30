/**
 * Único caminho de escrita de transações da API v1 — espelho servidor
 * do `commitTransactionWrites` do cliente (App.tsx):
 *
 * - toda escrita carimba `updatedAt: FieldValue.serverTimestamp()`
 *   (relógio do Firestore, watermark do app; nunca o da lambda);
 * - exclusão é tombstone (`deletedAt` + `updatedAt`), nunca delete
 *   físico — o app só enxerga a exclusão pelo watermark;
 * - o documento resumo (`userSummaries/{uid}`) recebe o delta
 *   (`summaryDelta`, motor compartilhado em `./userSummary.js`) no
 *   MESMO batch da transação, com `increment()` e `revision + 1`
 *   (a reconstrução do cliente aborta se a revision mudou no meio).
 *
 * Sem resumo válido gravado, o delta é pulado — nunca criar resumo
 * parcial por increment: a reconciliação do cliente constrói do
 * conjunto completo (que já inclui esta escrita). Conferir a
 * existência custa 1 leitura, e só quando o delta é não-vazio
 * (editar só a descrição, por exemplo, não lê nem escreve resumo).
 *
 * Lotes de até 399 transações + 1 resumo (teto de 500 do batch),
 * igual ao cliente: grupo grande grava em lotes consistentes
 * (transações + delta daquele lote), nunca delta sem transação.
 */

import { FieldValue } from 'firebase-admin/firestore';
import type {
  DocumentData,
  DocumentReference,
  Firestore,
  WriteBatch,
} from 'firebase-admin/firestore';
import {
  USER_SUMMARY_COLLECTION,
  USER_SUMMARY_VERSION,
  parseUserSummary,
  summaryDelta,
  summaryDeltaPayload,
  type SummaryAccountInfo,
  type SummaryDeltaEntry,
  type SummaryTx,
} from './userSummary.js';

export const SERVER_TX_WRITE_CHUNK = 399;

export interface ServerTxWrite {
  ref: DocumentReference;
  kind: 'set' | 'update' | 'tombstone';
  /** Payload da escrita (sem carimbos; o helper carimba). */
  data?: DocumentData;
  /** Estado antes (null/ausente = criação) para o delta do resumo. */
  before?: SummaryTx | null;
  /** Estado depois (null/ausente = exclusão) para o delta do resumo. */
  after?: SummaryTx | null;
}

/**
 * Normaliza o `DocumentData` cru para a forma do resumo, com os
 * mesmos padrões das leituras da API (legado sem paymentType é
 * débito, sem type é despesa). Antes/depois passam pela mesma
 * normalização, então o delta não inventa diferença de formato.
 */
export function summaryTxFromData(data: DocumentData): SummaryTx {
  return {
    accountId: typeof data.accountId === 'string' ? data.accountId : '',
    amount: data.amount,
    type: typeof data.type === 'string' ? data.type : 'expense',
    paymentType: typeof data.paymentType === 'string' ? data.paymentType : 'debit',
    category: typeof data.category === 'string' ? data.category : '',
    date: data.date,
    dueDate: data.dueDate,
    isPaid: typeof data.isPaid === 'boolean' ? data.isPaid : undefined,
    paidAt: data.paidAt,
    invoiceAccountId:
      typeof data.invoiceAccountId === 'string' ? data.invoiceAccountId : null,
    deletedAt: data.deletedAt,
  };
}

/** Há resumo válido gravado para receber delta? (1 leitura) */
export async function hasValidUserSummary(db: Firestore, uid: string): Promise<boolean> {
  const snap = await db.collection(USER_SUMMARY_COLLECTION).doc(uid).get();
  return snap.exists && parseUserSummary(snap.data(), uid) !== null;
}

function summaryRef(db: Firestore, uid: string): DocumentReference {
  return db.collection(USER_SUMMARY_COLLECTION).doc(uid);
}

/** Delta do resumo num batch já aberto (merge + increment). */
export function addSummaryDeltaToBatch(
  db: Firestore,
  batch: WriteBatch,
  uid: string,
  delta: readonly SummaryDeltaEntry[]
): void {
  if (delta.length === 0) return;
  batch.set(
    summaryRef(db, uid),
    {
      userId: uid,
      version: USER_SUMMARY_VERSION,
      revision: FieldValue.increment(1),
      updatedAt: FieldValue.serverTimestamp(),
      ...summaryDeltaPayload(delta, (value) => FieldValue.increment(value)),
    },
    { merge: true }
  );
}

/**
 * Entrada `accounts.{id}` do resumo (conta criada/editada via API) no
 * mesmo batch da conta — sem isto o saldo derivável do resumo ficava
 * sem a conta nova / com saldo inicial velho até a reconciliação.
 */
export function addSummaryAccountToBatch(
  db: Firestore,
  batch: WriteBatch,
  uid: string,
  accountId: string,
  info: SummaryAccountInfo
): void {
  batch.set(
    summaryRef(db, uid),
    {
      userId: uid,
      version: USER_SUMMARY_VERSION,
      revision: FieldValue.increment(1),
      updatedAt: FieldValue.serverTimestamp(),
      accounts: { [accountId]: info },
    },
    { merge: true }
  );
}

/** Remove `accounts.{id}` do resumo no mesmo batch da exclusão da conta. */
export function removeSummaryAccountInBatch(
  db: Firestore,
  batch: WriteBatch,
  uid: string,
  accountId: string
): void {
  batch.set(
    summaryRef(db, uid),
    {
      userId: uid,
      version: USER_SUMMARY_VERSION,
      revision: FieldValue.increment(1),
      updatedAt: FieldValue.serverTimestamp(),
      accounts: { [accountId]: FieldValue.delete() },
    },
    { merge: true }
  );
}

function deltaOf(writes: readonly ServerTxWrite[]): SummaryDeltaEntry[] {
  return summaryDelta(
    writes.map((write) => write.before).filter((tx): tx is SummaryTx => Boolean(tx)),
    writes.map((write) => write.after).filter((tx): tx is SummaryTx => Boolean(tx))
  );
}

/**
 * Grava as escritas em lotes de 399 + resumo. Devolve se o delta foi
 * aplicado (false = delta vazio ou resumo ausente/inválido; neste
 * último caso a reconciliação do cliente fecha a conta).
 */
export async function commitServerTransactionWrites(
  db: Firestore,
  uid: string,
  writes: readonly ServerTxWrite[]
): Promise<{ summaryApplied: boolean }> {
  if (writes.length === 0) return { summaryApplied: false };
  const totalDelta = deltaOf(writes);
  const summaryReady = totalDelta.length > 0 && (await hasValidUserSummary(db, uid));

  for (let index = 0; index < writes.length; index += SERVER_TX_WRITE_CHUNK) {
    const chunk = writes.slice(index, index + SERVER_TX_WRITE_CHUNK);
    const batch = db.batch();
    for (const write of chunk) {
      if (write.kind === 'tombstone') {
        batch.update(write.ref, {
          ...(write.data ?? {}),
          deletedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else if (write.kind === 'set') {
        batch.set(write.ref, {
          ...(write.data ?? {}),
          deletedAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        batch.update(write.ref, {
          ...(write.data ?? {}),
          deletedAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    }
    if (summaryReady) addSummaryDeltaToBatch(db, batch, uid, deltaOf(chunk));
    await batch.commit();
  }
  return { summaryApplied: summaryReady };
}
