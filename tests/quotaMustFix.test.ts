import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  API_QUOTA_BUDGETS,
  LocalRateLimiter,
  MARKET_RATE_LIMIT_PER_MINUTE,
  PREAUTH_MISS_IP_LIMIT_PER_MINUTE,
} from '../api/_lib/apiQuota';
import { FUND_QUOTE_MIN_DATE } from '../api/fund-quote';
import {
  planSpreadsheetImport,
  spreadsheetImportDocId,
  type SpreadsheetImportRow,
} from '../src/services/spreadsheetImport';

function row(partial: Partial<SpreadsheetImportRow> = {}): SpreadsheetImportRow {
  return {
    accountId: 'acc1',
    amount: 100,
    type: 'expense',
    paymentType: 'debit',
    category: 'Alimentação',
    description: 'Mercado',
    date: '2026-12-01',
    ...partial,
  };
}

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('mustFix 1: planilha reimportada não sobrescreve edição nem duplica delta', () => {
  it('lançamento importado e editado (chave mudou, id igual) é pulado', () => {
    const original = row();
    const id = spreadsheetImportDocId('u1', original, 0);
    const edited = row({ id, amount: 130, description: 'Mercado editado' });
    const plan = planSpreadsheetImport('u1', [original], [edited]);
    expect(plan.writes).toHaveLength(0);
    expect(plan.skippedDuplicates).toBe(1);
  });
});

describe('mustFix 2: reconstrução do resumo não perde dirty em voo', () => {
  it('App usa geração do dirty e redispara ao fim do voo', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('summaryDirtyGenerationRef');
    expect(app).toContain('dirtyGenerationAtStart');
    expect(app).toMatch(
      /summaryDirtyGenerationRef\.current !== dirtyGenerationAtStart[\s\S]{0,120}setSummaryDirtyNonce/
    );
  });
});

describe('mustFix 3: pré-auth com keyId variável tem teto antes do Firestore', () => {
  it('limiter barra a tentativa acima do teto de miss por IP', () => {
    const limiter = new LocalRateLimiter();
    for (let i = 0; i < PREAUTH_MISS_IP_LIMIT_PER_MINUTE; i++) {
      expect(limiter.consume('preauth-miss-ip:1.2.3.4', PREAUTH_MISS_IP_LIMIT_PER_MINUTE).allowed).toBe(true);
    }
    expect(limiter.consume('preauth-miss-ip:1.2.3.4', PREAUTH_MISS_IP_LIMIT_PER_MINUTE).allowed).toBe(false);
  });

  it('authenticate consome pré-auth e miss antes de ler apiKeys', () => {
    const v1 = read('api/v1.ts');
    const preAuth = v1.indexOf('preauth-ip:');
    const miss = v1.indexOf('preauth-miss-ip:');
    const readKey = v1.indexOf("db.collection('apiKeys').doc(keyId).get()");
    expect(preAuth).toBeGreaterThan(-1);
    expect(miss).toBeGreaterThan(preAuth);
    expect(readKey).toBeGreaterThan(miss);
  });
});

describe('mustFix 4: mercado com rate limit, piso de data e 404 cacheável', () => {
  it('piso de data do fund-quote existe e é aplicado', () => {
    expect(FUND_QUOTE_MIN_DATE).toBe('2005-01-01');
    expect(read('api/fund-quote.ts')).toContain('date-before-floor');
  });

  it('authorizeMarketRequest limita por usuário e 404 ganha Cache-Control', () => {
    expect(MARKET_RATE_LIMIT_PER_MINUTE).toBeGreaterThan(0);
    expect(read('api/_lib/sessionAuth.ts')).toContain('marketRateLimiter.consume');
    const fundQuote = read('api/fund-quote.ts');
    expect(fundQuote).toMatch(/quote-not-found[\s\S]{0,40}/);
    expect(fundQuote).toContain("'private, max-age=86400'");
    // Mês 404 da CVM entra no cache negativo em memória.
    expect(read('api/_lib/cvmFunds.ts')).toContain('Cache negativo em memória');
  });
});

describe('mustFix 5: dedup de operações com orçamento de leituras', () => {
  it('orçamento existe e as duas dedups usam limit + 413', () => {
    expect(API_QUOTA_BUDGETS.operationsDedupReads).toBe(2000);
    const v1 = read('api/v1.ts');
    expect(v1).toContain('.limit(API_QUOTA_BUDGETS.operationsDedupReads + 1)');
    expect(v1).toContain('.limit(remaining + 1)');
    expect(v1).toContain("where('investmentId', '==', investmentId)");
  });
});

describe('mustFix 6: sair da whitelist revoga chave de API e push', () => {
  it('endpoint admin revoga chaves, limpa push e apaga allowed_users', () => {
    const v1 = read('api/v1.ts');
    expect(v1).toContain('handleRemoveAllowedUser');
    expect(v1).toContain("batch.delete(db.collection('allowed_users').doc(email))");
    expect(v1).toContain('pushSubscriptions: null');
    expect(v1).toContain('isKeyOwnerAllowed');
    expect(v1).toContain('ownerEmail');
  });

  it('cliente usa o endpoint e o cron confere a whitelist', () => {
    expect(read('src/components/SettingsManager.tsx')).toContain('/api/v1/admin/allowed-users/');
    const cron = read('api/send-reminders.ts');
    expect(cron).toContain("db.collection('allowed_users').doc(");
    expect(cron).toContain('removedFromWhitelist');
  });
});

describe('re-revisão: limiter com teto duro e tesouro no rate limit de mercado', () => {
  it('mapa do limiter não passa do teto com IPs variados', () => {
    const limiter = new LocalRateLimiter(100);
    for (let i = 0; i < 5000; i++) limiter.consume(`preauth-ip:10.0.${i >> 8}.${i & 255}`, 600);
    // Sem teto duro seriam 5000 entradas; eviction mantém <= 101.
    expect(limiter.consume('preauth-ip:novo', 600).allowed).toBe(true);
    const size = (limiter as unknown as { entries: Map<string, unknown> }).entries.size;
    expect(size).toBeLessThanOrEqual(101);
  });

  it('tesouro usa authorizeMarketRequest e piso de data', () => {
    const tesouro = read('api/tesouro.ts');
    expect(tesouro).toContain('authorizeMarketRequest');
    expect(tesouro).toContain('date-before-floor');
  });
});
