import { initializeApp } from 'firebase/app';
import { collection, getFirestore, query, where } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import { watermarkQueryConstraints } from '../src/services/watermarkQuery';

// Construção real da query com o SDK (sem rede): é onde os dois bugs
// estouravam — docId '' (PR #40, "odd number of segments") e
// DocumentReference (PR #41, "Expected a string for document ID").
const db = getFirestore(
  initializeApp({ apiKey: 'test', projectId: 'demo-vidi' }, 'watermark-test')
);

function build(collectionName: string, cursor: { seconds: number; nanoseconds: number; docId?: string }) {
  return query(
    collection(db, collectionName),
    where('userId', '==', 'uid'),
    ...watermarkQueryConstraints(cursor)
  );
}

describe('cursor watermark (construção da query)', () => {
  it('docId real: startAfter(timestamp, docId string) constrói', () => {
    for (const name of ['transactions', 'investments', 'investmentOperations']) {
      expect(() => build(name, { seconds: 1_700_000_000, nanoseconds: 5, docId: 'abc123' })).not.toThrow();
    }
  });

  it("legado/epoch docId '' não quebra (regressão PR #40)", () => {
    for (const name of ['transactions', 'investments']) {
      expect(() => build(name, { seconds: 1_700_000_000, nanoseconds: 0, docId: '' })).not.toThrow();
      expect(() => build(name, { seconds: 0, nanoseconds: 0, docId: '' })).not.toThrow();
      expect(() => build(name, { seconds: 1_700_000_000, nanoseconds: 0 })).not.toThrow();
    }
  });

  it('cursor podre/inválido cai para startAt sem lançar', () => {
    for (const docId of ['a/b', '.', '..', '__x__', 'x'.repeat(2000)]) {
      expect(() => build('investments', { seconds: 1_700_000_000, nanoseconds: 0, docId })).not.toThrow();
    }
  });
});
