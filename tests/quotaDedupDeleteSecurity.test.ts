import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FATURA_DEDUP_PAGE_SIZE,
  FATURA_DEDUP_READ_BUDGET,
  buildFaturaDedupQueryPlan,
  nextFaturaDedupPageSize,
} from '../src/services/faturaDedup';
import {
  ASSET_DELETE_OPERATION_BUDGET,
  ASSET_DELETE_PAGE_SIZE,
  assetDeletionBudgetMessage,
  nextAssetDeletionPageSize,
  planAssetDeletion,
} from '../src/services/assetDeletion';
import {
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_FILE_LABEL,
  assertImportFileSize,
  importFileTooLarge,
} from '../src/services/importFile';
import { API_QUOTA_BUDGETS } from '../api/_lib/apiQuota';
import { isAllowedCorsOrigin } from '../api/v1';

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from, `trecho inicial não encontrado: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `trecho final não encontrado: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('dedup da fatura: teto 2000, paginação, janela só das avulsas', () => {
  it('parcelada antiga não alarga a janela das avulsas', () => {
    const plan = buildFaturaDedupQueryPlan([
      { date: '2026-10-03', description: 'AVULSA', amount: 10 },
      { date: '2026-10-20', description: 'OUTRA', amount: 20 },
      // Compra de 2024, parcela 20/24 nesta fatura: dedup é pelo
      // groupId, a data dela não pode virar janela de 2 anos.
      {
        date: '2024-11-15',
        description: 'PARCELADA ANTIGA',
        amount: 100,
        installmentNumber: 20,
        installmentTotal: 24,
      },
    ]);
    expect(plan.dateWindow).toEqual({ start: '2026-10-03', end: '2026-10-20' });
    expect(plan.groupIdChunks).toEqual([['fatura-parcelada antiga-24']]);
  });

  it('só parceladas: nenhuma janela, teto e estimativa do modal no plano', () => {
    const plan = buildFaturaDedupQueryPlan([
      {
        date: '2026-10-05',
        description: 'PARCELADA',
        amount: 100,
        installmentNumber: 2,
        installmentTotal: 6,
      },
    ]);
    expect(plan.dateWindow).toBeNull();
    expect(plan.readBudget).toBe(2_000);
    expect(plan.pageSize).toBe(FATURA_DEDUP_PAGE_SIZE);
    expect(plan.queryCount).toBe(1);
    expect(plan.dedupReadCeiling).toBe(FATURA_DEDUP_READ_BUDGET);
  });

  it('sem consulta alvo, estimativa de dedup é zero', () => {
    const plan = buildFaturaDedupQueryPlan([
      { date: 'não é data', description: 'AVULSA', amount: 10 },
    ]);
    expect(plan.queryCount).toBe(0);
    expect(plan.dedupReadCeiling).toBe(0);
  });

  it('páginas somadas nunca passam do orçamento compartilhado', () => {
    let scanned = 0;
    const pages: number[] = [];
    for (;;) {
      const pageSize = nextFaturaDedupPageSize(scanned);
      if (pageSize === 0) break;
      pages.push(pageSize);
      scanned += pageSize;
    }
    expect(pages).toEqual([400, 400, 400, 400, 400]);
    expect(scanned).toBe(FATURA_DEDUP_READ_BUDGET);
    // Orçamento parcialmente gasto por outra consulta: a próxima
    // página encolhe em vez de estourar o teto.
    expect(nextFaturaDedupPageSize(1_900)).toBe(100);
    expect(nextFaturaDedupPageSize(2_000)).toBe(0);
    expect(nextFaturaDedupPageSize(2_500)).toBe(0);
  });

  it('App pagina as consultas alvo dentro do orçamento e sinaliza truncamento', () => {
    const app = read('../src/App.tsx');
    const handler = sliceBetween(
      app,
      'const handleImportFatura',
      'const handleDeleteAccount'
    );
    expect(handler).toContain('nextFaturaDedupPageSize(');
    expect(handler).toContain('dedupPlan.readBudget');
    expect(handler).toContain('startAfter(cursor)');
    expect(handler).toContain("orderBy('__name__')");
    expect(handler).toContain('dedupTruncated');
    // Sem o getDocs sem teto de antes (todas as consultas de uma vez).
    expect(handler).not.toContain('Promise.allSettled(dedupQueries');
  });

  it('modal estima a dedup pelo teto do plano e avisa truncamento', () => {
    const modal = read('../src/components/FaturaImportModal.tsx');
    expect(modal).toContain('buildFaturaDedupQueryPlan(result.transactions).dedupReadCeiling');
    expect(modal).toContain('{ dedupReads: dedupReadCeiling }');
    expect(modal).toContain('summary.dedupTruncated');
  });
});

describe('exclusão de ativo: teto 2000, pré-contagem, paginação, atalho local', () => {
  it('sincronizado usa a lista local (atalho, 0 leituras de varredura)', () => {
    expect(planAssetDeletion({ synced: true, localCount: 348 })).toEqual({
      source: 'local',
      exceedsBudget: false,
      budget: 2_000,
      pageSize: ASSET_DELETE_PAGE_SIZE,
    });
    expect(
      planAssetDeletion({ synced: true, localCount: ASSET_DELETE_OPERATION_BUDGET })
        .exceedsBudget
    ).toBe(false);
    expect(
      planAssetDeletion({
        synced: true,
        localCount: ASSET_DELETE_OPERATION_BUDGET + 1,
      }).exceedsBudget
    ).toBe(true);
  });

  it('sem sync, pré-contagem do servidor decide o estouro antes de escrever', () => {
    expect(
      planAssetDeletion({ synced: false, localCount: 10, serverCount: 2_000 })
    ).toMatchObject({ source: 'server', exceedsBudget: false });
    expect(
      planAssetDeletion({ synced: false, localCount: 10, serverCount: 2_001 })
    ).toMatchObject({ source: 'server', exceedsBudget: true });
    // Ainda não contou: planeja varrer paginado, quem executa confere.
    expect(planAssetDeletion({ synced: false, localCount: 10 })).toMatchObject({
      source: 'server',
      exceedsBudget: false,
    });
  });

  it('páginas da varredura somam no máximo o teto', () => {
    expect(nextAssetDeletionPageSize(0)).toBe(400);
    expect(nextAssetDeletionPageSize(1_700)).toBe(300);
    expect(nextAssetDeletionPageSize(2_000)).toBe(0);
    expect(assetDeletionBudgetMessage(2_500)).toContain('nada foi excluído');
    expect(assetDeletionBudgetMessage(2_500)).toContain('2000');
  });

  it('cliente: atalho local, pré-contagem agregada e varredura paginada', () => {
    const view = read('../src/components/InvestmentsView.tsx');
    const handler = sliceBetween(
      view,
      'const handleDeleteAsset',
      'const handleUpdateManualValue'
    );
    expect(handler).toContain('planAssetDeletion({');
    expect(handler).toContain('synced: bothCollectionsSynced');
    expect(handler).toContain("localPlan.source === 'local'");
    expect(handler).toContain('getCountFromServer(operationsQuery)');
    expect(handler).toContain('nextAssetDeletionPageSize(');
    expect(handler).toContain('startAfter(cursor)');
    expect(handler).toContain('assetDeletionBudgetMessage(');
  });

  it('API: orçamento de 2000 e pré-contagem antes de qualquer escrita', () => {
    expect(API_QUOTA_BUDGETS.investmentDeleteOperations).toBe(2_000);
    const v1 = read('../api/v1.ts');
    const handler = sliceBetween(
      v1,
      'async function handleDeleteInvestment(',
      'async function handleListInvestmentOperations('
    );
    const countAt = handler.indexOf('operationsQuery.count().get()');
    const budgetCheckAt = handler.indexOf('if (total > budget)');
    const firstWriteAt = handler.indexOf('db.batch()');
    expect(countAt).toBeGreaterThanOrEqual(0);
    expect(handler).toContain('API_QUOTA_BUDGETS.investmentDeleteOperations');
    expect(handler).toContain('quotaBudgetError(');
    // Pré-contagem e trava do teto vêm antes do primeiro batch.
    expect(countAt).toBeLessThan(firstWriteAt);
    expect(budgetCheckAt).toBeLessThan(firstWriteAt);
    // Varredura paginada limitada ao orçamento restante.
    expect(handler).toContain('Math.min(400, budget - scanned)');
    expect(handler).toContain('.startAfter(cursor)');
  });
});

describe('segurança já feita: import 10/20 MB, CORS, CSP, rules email_verified', () => {
  it('teto de importação é 10/20 MB exatos (fronteira inclusiva)', () => {
    expect(MAX_IMPORT_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_IMPORT_FILE_LABEL).toBe('10 MB');
    expect(importFileTooLarge({ size: MAX_IMPORT_FILE_BYTES })).toBe(false);
    expect(importFileTooLarge({ size: MAX_IMPORT_FILE_BYTES + 1 })).toBe(true);
    expect(() => assertImportFileSize({ size: MAX_IMPORT_FILE_BYTES })).not.toThrow();
    expect(() => assertImportFileSize({ size: MAX_IMPORT_FILE_BYTES + 1 })).toThrow(
      /10 MB/
    );
  });

  it('todas as entradas de importação passam pelo teto de 10/20 MB', () => {
    const b3 = read('../src/components/B3ImportModal.tsx');
    const spreadsheet = read('../src/components/ImportModal.tsx');
    const fatura = read('../src/components/FaturaImportModal.tsx');
    const pdfText = read('../src/services/pdfText.ts');
    expect(b3).toContain('assertImportFileSize(file)');
    expect(spreadsheet).toContain('assertImportFileSize(file)');
    expect(fatura).toContain('importFileTooLarge(selected, MAX_FATURA_IMPORT_FILE_BYTES)');
    // Defesa em profundidade: quem lê o PDF também confere o tamanho.
    expect(pdfText).toContain('assertFaturaFileSize(file)');
    expect(fatura).toContain('até {MAX_FATURA_IMPORT_FILE_LABEL}');
  });

  it('CORS: só origens próprias; localhost fora de produção; preview alheio não', () => {
    expect(
      isAllowedCorsOrigin('https://financas-app-google.vercel.app', 'production')
    ).toBe(true);
    expect(
      isAllowedCorsOrigin('https://vidi-preview-gamml.vercel.app', 'production')
    ).toBe(true);
    // Regex antiga liberava qualquer financas-app-google*.vercel.app.
    expect(
      isAllowedCorsOrigin('https://financas-app-google-ataque.vercel.app', 'production')
    ).toBe(false);
    expect(
      isAllowedCorsOrigin('https://vidi-fatura-preview.vercel.app', 'production')
    ).toBe(false);
    expect(isAllowedCorsOrigin('http://localhost:3000', 'production')).toBe(false);
    expect(isAllowedCorsOrigin('http://localhost:3000', 'preview')).toBe(true);
    expect(isAllowedCorsOrigin('http://127.0.0.1:5173', undefined)).toBe(true);
    expect(isAllowedCorsOrigin('https://evil.example', 'preview')).toBe(false);
    expect(isAllowedCorsOrigin('', 'preview')).toBe(false);
  });

  it('CSP report-only presente e sem unsafe-eval / wildcard de script', () => {
    const vercel = JSON.parse(read('../vercel.json')) as {
      headers: Array<{
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    const all = vercel.headers.flatMap((entry) => entry.headers);
    const csp = all.find(
      (header) => header.key === 'Content-Security-Policy-Report-Only'
    );
    expect(csp).toBeDefined();
    expect(csp!.value).toContain("default-src 'self'");
    expect(csp!.value).toContain("object-src 'none'");
    expect(csp!.value).toContain("base-uri 'self'");
    expect(csp!.value).not.toContain('unsafe-eval');
    expect(csp!.value).not.toMatch(/script-src[^;]*\*/);
  });

  it('rules exigem email_verified em isAdmin e isAllowedUser', () => {
    const rules = read('../firestore.rules');
    const isAdmin = sliceBetween(rules, 'function hasVerifiedEmail()', 'function isAllowedUser()');
    const isAllowed = sliceBetween(
      rules,
      'function isAllowedUser()',
      'function isAuthorized()'
    );
    expect(isAdmin).toContain(
      "request.auth.token.get('email_verified', false) == true"
    );
    expect(isAdmin).toContain('hasVerifiedEmail()');
    expect(isAllowed).toContain('hasVerifiedEmail()');
  });
});
