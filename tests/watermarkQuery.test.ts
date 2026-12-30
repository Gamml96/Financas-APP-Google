import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('cursor watermark (regressão odd segments)', () => {
  const helper = readFileSync(new URL('../src/services/watermarkQuery.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../src/components/InvestmentsView.tsx', import.meta.url), 'utf8');

  it('documentId usa DocumentReference, nunca docId string', () => {
    expect(helper).toContain('startAfter(updatedAt, doc(db, collectionName, cursor.docId))');
    expect(helper).not.toContain("startAfter(updatedAt, cursor.docId");
    expect(app).not.toContain("runtime.cursor.docId ?? ''");
    expect(view).not.toContain("runtime.cursor.docId ?? ''");
  });

  it('legado/epoch sem docId ouve do instante salvo', () => {
    expect(helper).toContain('if (!cursor.docId)');
    expect(helper).toContain('startAt(updatedAt)');
  });

  it('transações e investimentos usam o helper', () => {
    expect(app).toContain("watermarkQueryConstraints(db, 'transactions', runtime.cursor)");
    expect(view).toContain('watermarkQueryConstraints(db, firestoreCollection, runtime.cursor)');
  });
});
