import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const rules = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const indexes = JSON.parse(
  readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8')
) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string }> }> };

describe('transações watermark/tombstone/resumo (contrato estático)', () => {
  it('nenhuma escrita de transação fora do helper (sem delete físico)', () => {
    expect(app).not.toMatch(/deleteDoc\(doc\(db, 'transactions'/);
    expect(app).not.toMatch(/batch\.delete\(doc\(db, 'transactions'/);
    expect(app).not.toMatch(/addDoc\(collection\(db, 'transactions'\)/);
    expect(app).not.toMatch(/updateDoc\(doc\(db, 'transactions'/);
    expect(app).toContain('commitTransactionWrites');
    expect(app).toContain("orderBy(documentId())");
    expect(app).toContain('startAfter(');
  });

  it('índices compostos de watermark e janela de budgets declarados', () => {
    const has = (coll: string, fields: string[]) =>
      indexes.indexes.some(
        (idx) =>
          idx.collectionGroup === coll &&
          idx.fields.map((f) => f.fieldPath).join(',') === fields.join(',')
      );
    expect(has('transactions', ['userId', 'updatedAt'])).toBe(true);
    expect(has('budgets', ['userId', 'month'])).toBe(true);
  });

  it('rules: resumo só do dono, budget no formato real, carimbos anti-futuro', () => {
    expect(rules).toContain('match /userSummaries/{userId}');
    expect(rules).toContain('isValidUserSummary');
    expect(rules).toContain("data.category is string");
    expect(rules).toContain('data.amount is number && data.amount >= 0');
    expect(rules).toContain("optWriteTs(data, 'deletedAt')");
  });
});
