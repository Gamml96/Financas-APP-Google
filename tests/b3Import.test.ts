import { describe, expect, it } from 'vitest';
import {
  B3_ALL_FILTERS,
  b3AssetDocId,
  b3ProposalDocId,
  buildB3Proposals,
  chunkB3Writes,
  classifyB3Movement,
  filterB3Proposals,
  parseB3Date,
  parseB3Number,
  parseB3Product,
  resolveB3WriteQuantities,
  setB3FilteredSelection,
  simulateB3Reconstruction,
  summarizeB3Proposals,
  type B3Proposal,
} from '../src/services/b3Import';
import { isApprovable } from '../src/components/B3ImportModal';
import {
  computeAssetMetrics,
  computePosition,
  type Investment,
  type InvestmentOperation,
} from '../src/services/investments';
import { buildAssetPerformance } from '../api/_lib/performance';
import {
  buildPerformanceInputs,
  segmentedReturnPrices,
  type HistoryPayload,
} from '../src/services/performanceData';
import { buildOperationUpdates, parseOperationDraft } from '../api/v1';

const petr: Investment = {
  id: 'petr1',
  userId: 'u1',
  name: 'PETR4',
  ticker: 'PETR4',
  type: 'stock',
};
const tesouro: Investment = {
  id: 'tes1',
  userId: 'u1',
  name: 'Tesouro Selic 2029',
  type: 'fixed_income',
  tesouro: { family: 'selic', maturity: '2029-03-01' },
};

function existingOp(partial: Partial<InvestmentOperation>): InvestmentOperation {
  return {
    id: 'op1',
    userId: 'u1',
    investmentId: 'petr1',
    type: 'buy',
    date: new Date(2026, 0, 5, 12),
    quantity: 100,
    unitPrice: 35.5,
    amount: 3550,
    ...partial,
  };
}

/** Fixture sintética no formato conhecido do extrato de movimentações B3. */
const rows: Array<Record<string, unknown>> = [
  {
    Data: '05/01/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Transferência - Liquidação',
    Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 100,
    'Preço unitário': '35,50',
    'Valor da Operação': '3.550,00',
  },
  {
    Data: '20/03/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Dividendo',
    Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 100,
    'Preço unitário': '0,85',
    'Valor da Operação': '85,00',
  },
  {
    Data: '15/04/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Juros Sobre Capital Próprio',
    Produto: 'BBAS3 - BANCO DO BRASIL S.A.',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 50,
    'Preço unitário': '0,40',
    'Valor da Operação': '20,00',
  },
  {
    Data: '10/05/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Rendimento',
    Produto: 'HGLG11 - CSHG LOGISTICA FII',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 10,
    'Preço unitário': '1,10',
    'Valor da Operação': '11,00',
  },
  {
    Data: '02/06/2026',
    'Entrada/Saída': 'Saída',
    Movimentação: 'Transferência - Liquidação',
    Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 40,
    'Preço unitário': '38,00',
    'Valor da Operação': '1.520,00',
  },
  {
    Data: '03/06/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Transferência',
    Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
    Instituição: 'BTG PACTUAL',
    Quantidade: 60,
    'Preço unitário': '-',
    'Valor da Operação': '-',
  },
  {
    Data: '04/06/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Bonificação em Ativos',
    Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: 5,
    'Preço unitário': '-',
    'Valor da Operação': '-',
  },
  {
    Data: '05/06/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Compra',
    Produto: 'Tesouro Selic 2029',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: '0,35',
    'Preço unitário': '15.000,00',
    'Valor da Operação': '5.250,00',
  },
  {
    Data: '06/06/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Compra',
    Produto: 'Tesouro IPCA+ 2032',
    Instituição: 'XP INVESTIMENTOS',
    Quantidade: '1,00',
    'Preço unitário': '3.000,00',
    'Valor da Operação': '3.000,00',
  },
  {
    Data: '07/06/2026',
    'Entrada/Saída': 'Entrada',
    Movimentação: 'Aplicação',
    Produto: 'CDB - BANCO EXEMPLO S.A.',
    Instituição: 'BANCO EXEMPLO',
    Quantidade: 1,
    'Preço unitário': '10.000,00',
    'Valor da Operação': '10.000,00',
  },
];

describe('parse B3', () => {
  it('número e data em padrão BR', () => {
    expect(parseB3Number('1.234,56')).toBe(1234.56);
    expect(parseB3Number('-')).toBe(0);
    expect(parseB3Number(42.5)).toBe(42.5);
    expect(parseB3Date('05/01/2026')).toBe('2026-01-05');
    expect(parseB3Date(new Date(2026, 0, 5, 12))).toBe('2026-01-05');
  });

  it('produto -> ticker/classe/Tesouro/renda fixa', () => {
    expect(parseB3Product('PETR4 - PETROBRAS')).toMatchObject({ ticker: 'PETR4', type: 'stock' });
    expect(parseB3Product('HGLG11 - CSHG LOG')).toMatchObject({ ticker: 'HGLG11', type: 'fii' });
    expect(parseB3Product('BOVA11 - ISHARES')).toMatchObject({ ticker: 'BOVA11', type: 'etf' });
    expect(parseB3Product('Tesouro Selic 2029')).toMatchObject({
      tesouroFamily: 'selic',
      tesouroYear: 2029,
    });
    expect(parseB3Product('CDB - BANCO X').type).toBe('fixed_income');
    expect(parseB3Product('COISA ESTRANHA').uncertain).toBeTruthy();
  });

  it('classificação de movimentações', () => {
    expect(classifyB3Movement('Dividendo', 'Entrada')).toEqual({
      kind: 'income',
      incomeKind: 'dividend',
    });
    expect(classifyB3Movement('Transferência - Liquidação', 'Saída').kind).toBe('sell');
    expect(classifyB3Movement('Transferência', 'Entrada').kind).toBe('transfer');
    expect(classifyB3Movement('Desdobramento', 'Entrada')).toMatchObject({ kind: 'corporate', corporateKind: 'split' });
  });
});

describe('fila de propostas', () => {
  it('classifica, casa ativo existente, cria novo e ignora com motivo', () => {
    const proposals = buildB3Proposals(rows, [petr, tesouro], [existingOp({})]);
    const byRow = new Map(proposals.map((p) => [p.rowIndex, p]));

    // Compra já cadastrada = duplicado provável
    expect(byRow.get(0)?.status).toBe('duplicate');
    // Dividendo novo no ativo existente
    expect(byRow.get(1)).toMatchObject({
      status: 'new',
      kind: 'income',
      incomeKind: 'dividend',
      assetId: 'petr1',
      amount: 85,
    });
    // JCP de ativo inexistente cria o ativo ao aprovar
    expect(byRow.get(2)?.status).toBe('new');
    expect(byRow.get(2)?.newAsset).toMatchObject({ ticker: 'BBAS3', type: 'stock' });
    // Rendimento de FII novo
    expect(byRow.get(3)).toMatchObject({ status: 'new', incomeKind: 'fund_income' });
    expect(byRow.get(3)?.newAsset?.type).toBe('fii');
    // Venda por liquidação
    expect(byRow.get(4)).toMatchObject({ status: 'new', kind: 'sell', assetId: 'petr1' });
    // Transferência ignorada; bonificação vira evento corporativo em revisão
    expect(byRow.get(5)?.status).toBe('ignored');
    expect(byRow.get(6)).toMatchObject({ status: 'review', kind: 'corporate', corporateKind: 'bonus' });
    // Tesouro existente casa por família/ano
    expect(byRow.get(7)).toMatchObject({ status: 'new', assetId: 'tes1' });
    // Tesouro sem cadastro: revisão (vencimento exato não vem no arquivo)
    expect(byRow.get(8)?.status).toBe('review');
    expect(isApprovable(byRow.get(8)!)).toBe(false);
    // CDB cria renda fixa nova
    expect(byRow.get(9)?.status).toBe('new');
    expect(byRow.get(9)?.newAsset?.type).toBe('fixed_income');
  });

  it('deduplica provento existente e linha repetida no arquivo', () => {
    const income = existingOp({
      id: 'op-inc',
      type: 'income',
      incomeKind: 'dividend',
      date: new Date(2026, 2, 20, 12),
      quantity: 100,
      unitPrice: 0.85,
      amount: 85,
    });
    // Multiplicidade: um cadastrado consome uma proposta; a repetição
    // legítima segue nova e aprovável.
    const proposals = buildB3Proposals([rows[1], rows[1]], [petr], [income]);
    expect(proposals[0].status).toBe('duplicate');
    expect(proposals[1].status).toBe('new');
    // Sem nenhum cadastrado, duas linhas iguais são as duas novas.
    const semCadastro = buildB3Proposals([rows[1], rows[1]], [petr], []);
    expect(semCadastro.map((p) => p.status)).toEqual(['new', 'new']);
  });

  it('COGNT720: amount é quantidade x preço unitário e divergência é sinalizada', () => {
    const proposals = buildB3Proposals(
      [
        {
          Data: '06/07/2020',
          'Entrada/Saída': 'Debito',
          Movimentação: 'Venda',
          Produto: 'Opção de Venda - COGNT720 - COGN',
          Instituição: 'CLEAR CORRETORA - GRUPO XP',
          Quantidade: 200,
          'Preço unitário': 0.65,
          'Valor da Operação': 65,
        },
      ],
      [{ id: 'cogn1', userId: 'u1', name: 'COGN3', ticker: 'COGN3', type: 'stock' }],
      []
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      status: 'new',
      kind: 'derivative',
      derivativeCode: 'COGNT720',
      derivativeSide: 'sell',
      quantity: 200,
      unitPrice: 0.65,
      amount: 130,
      reportedAmount: 65,
    });
    expect(proposals[0].amountWarning).toMatch(/Valor da Operação diverge/);
    expect(proposals[0].amountWarning).toMatch(/quantidade × preço unitário/);
    expect(summarizeB3Proposals(proposals, new Set()).amountWarningCount).toBe(1);

    // Reimportação não duplica: operação legada gravada com o Valor
    // do arquivo (65) casa pelo reportedAmount e fica duplicada, com
    // o warning visível para correção à parte. Operação já corrigida
    // (130) casa pelo amount calculado.
    const cogn = { id: 'cogn1', userId: 'u1', name: 'COGN3', ticker: 'COGN3', type: 'stock' as const };
    const row = {
      Data: '06/07/2020',
      'Entrada/Saída': 'Debito',
      Movimentação: 'Venda',
      Produto: 'Opção de Venda - COGNT720 - COGN',
      Instituição: 'CLEAR CORRETORA - GRUPO XP',
      Quantidade: 200,
      'Preço unitário': 0.65,
      'Valor da Operação': 65,
    };
    const legacy = existingOp({
      id: 'cognt720-legada',
      investmentId: 'cogn1',
      type: 'derivative',
      derivativeCode: 'COGNT720',
      derivativeSide: 'sell',
      derivativeExpiry: proposals[0].derivativeExpiry,
      date: new Date(2020, 6, 6, 12),
      quantity: 200,
      unitPrice: 0.325,
      amount: 65,
    });
    const reimportLegacy = buildB3Proposals([row], [cogn], [legacy]);
    expect(reimportLegacy[0].status).toBe('duplicate');
    expect(reimportLegacy[0].amount).toBe(130);
    expect(reimportLegacy[0].amountWarning).toBeTruthy();
    expect(reimportLegacy[0].reason).toMatch(/não duplicar/);

    const corrected = { ...legacy, id: 'cognt720-corrigida', unitPrice: 0.65, amount: 130 };
    const reimportCorrected = buildB3Proposals([row], [cogn], [corrected]);
    expect(reimportCorrected[0].status).toBe('duplicate');
    expect(reimportCorrected[0].reason).toMatch(/operação igual/);
  });

  it('quantidade x preço vale em compra/venda/bonificação, sem apagar Valor de provento', () => {
    const row = (
      movimentacao: string,
      direcao: string,
      quantidade: number,
      preco: number,
      valor: number
    ) => ({
      Data: '10/03/2026',
      'Entrada/Saída': direcao,
      Movimentação: movimentacao,
      Produto: 'PETR4 - PETROLEO BRASILEIRO S.A. PETROBRAS',
      Instituição: 'XP INVESTIMENTOS',
      Quantidade: quantidade,
      'Preço unitário': preco,
      'Valor da Operação': valor,
    });
    const proposals = buildB3Proposals(
      [
        row('Compra', 'Credito', 10, 35.5, 300),
        row('Venda', 'Debito', 4, 38, 200),
        row('Bonificação em Ativos', 'Credito', 5, 6.52, 30),
        // Provento pode vir líquido/divergir por arredondamento do preço
        // por ação: o Valor informado continua sendo o caixa recebido.
        row('Dividendo', 'Credito', 100, 0.85, 84),
        // Split não tem preço de execução: não inventar amount.
        row('Desdobro', 'Credito', 100, 20, 0),
      ],
      [petr],
      []
    );
    expect(proposals[0]).toMatchObject({ kind: 'buy', amount: 355, reportedAmount: 300 });
    expect(proposals[0].amountWarning).toBeTruthy();
    expect(proposals[1]).toMatchObject({ kind: 'sell', amount: 152, reportedAmount: 200 });
    expect(proposals[1].amountWarning).toBeTruthy();
    expect(proposals[2]).toMatchObject({
      kind: 'corporate',
      corporateKind: 'bonus',
      amount: 32.6,
      reportedAmount: 30,
    });
    expect(proposals[2].amountWarning).toBeTruthy();
    expect(proposals[3]).toMatchObject({ kind: 'income', amount: 84, reportedAmount: 84 });
    expect(proposals[3].amountWarning).toBeUndefined();
    expect(proposals[4]).toMatchObject({ kind: 'corporate', corporateKind: 'split', amount: 0 });
    expect(proposals[4].amountWarning).toBeUndefined();
  });

  it('formato real: Credito/Debito, provento transferido, opção, ETF Tesouro', () => {
    // Casos sintéticos anonimizados a partir do extrato real validado em
    // 28/12/2026 (direção vem "Credito"/"Debito", sem acento).
    const realRows: Array<Record<string, unknown>> = [
      {
        Data: '10/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'Dividendo',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA X',
        Quantidade: 100, 'Preço unitário': '-', 'Valor da Operação': 50,
      },
      {
        Data: '12/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'Dividendo - Transferido',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA Y',
        Quantidade: 100, 'Preço unitário': '-', 'Valor da Operação': 50,
      },
      {
        Data: '12/02/2026', 'Entrada/Saída': 'Debito', Movimentação: 'Dividendo - Transferido',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA X',
        Quantidade: 100, 'Preço unitário': '-', 'Valor da Operação': 50,
      },
      {
        Data: '15/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'Compra',
        Produto: 'Opção de Compra - ABCDA123 - EMPRESA', Instituição: 'CORRETORA X',
        Quantidade: 100, 'Preço unitário': 1, 'Valor da Operação': 100,
      },
      {
        Data: '16/02/2026', 'Entrada/Saída': 'Credito',
        Movimentação: 'Transferência - Liquidação',
        Produto: 'LFTS11 - EXEMPLO TESOURO SELIC ETF – FUNDO DE ÍNDICE',
        Instituição: 'CORRETORA X', Quantidade: 10,
        'Preço unitário': 100, 'Valor da Operação': 1000,
      },
      {
        Data: '17/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'PAGAMENTO DE JUROS',
        Produto: 'CRA - EXEMPLO SECURITIZADORA', Instituição: 'CORRETORA X',
        Quantidade: 1, 'Preço unitário': '-', 'Valor da Operação': 80,
      },
      {
        Data: '18/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'Desdobro',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA X',
        Quantidade: 100, 'Preço unitário': '-', 'Valor da Operação': '-',
      },
      {
        Data: '19/02/2026', 'Entrada/Saída': 'Credito', Movimentação: 'Reembolso',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA X',
        Quantidade: 0, 'Preço unitário': '-', 'Valor da Operação': 30,
      },
      {
        Data: '20/02/2026', 'Entrada/Saída': 'Debito',
        Movimentação: 'Transferência - Liquidação',
        Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.', Instituição: 'CORRETORA X',
        Quantidade: 100, 'Preço unitário': '-', 'Valor da Operação': '-',
      },
    ];
    const proposals = buildB3Proposals(realRows, [], []);
    const byRow = new Map(proposals.map((p) => [p.rowIndex, p]));
    expect(byRow.get(0)).toMatchObject({ status: 'new', kind: 'income' });
    // Par transferido ignorado: não conta o provento em dobro
    expect(byRow.get(1)?.status).toBe('ignored');
    expect(byRow.get(2)?.status).toBe('ignored');
    expect(byRow.get(1)?.reason).toMatch(/transferido entre instituições/);
    // Opção entra como derivativo; raiz ABCD fora do mapa de bases vai
    // para revisão, sem ticker inventado pré-selecionado.
    expect(byRow.get(3)).toMatchObject({
      status: 'review',
      kind: 'derivative',
      derivativeCode: 'ABCDA123',
      derivativeSide: 'buy',
      derivativeExpiry: '2027-01-15',
    });
    expect(byRow.get(3)?.newAsset).toBeUndefined();
    // ETF de Tesouro Selic é ETF, não título do Tesouro
    expect(byRow.get(4)).toMatchObject({ status: 'new', kind: 'buy' });
    expect(byRow.get(4)?.newAsset).toMatchObject({ ticker: 'LFTS11', type: 'etf' });
    expect(byRow.get(5)).toMatchObject({ status: 'new', kind: 'income', incomeKind: 'interest' });
    expect(byRow.get(6)).toMatchObject({ status: 'review', kind: 'corporate', corporateKind: 'split' });
    // Reembolso de provento do empréstimo (BTC) é receita, tipo próprio
    expect(byRow.get(7)).toMatchObject({ status: 'new', kind: 'income', incomeKind: 'reimbursement' });
    expect(byRow.get(8)?.status).toBe('ignored');
    expect(byRow.get(8)?.reason).toMatch(/sem valor nem preço/);
  });

  it('empréstimo de ativos: liquidação casada não vira compra/venda', () => {
    // Casos sintéticos anonimizados: contrato "Empréstimo" Credito num dia
    // e liquidação Debito das mesmas ações no dia útil seguinte é entrega
    // ao tomador (BTC), não venda; devolução é o espelho.
    const lendingRow = (
      data: string,
      direcao: string,
      movimentacao: string,
      quantidade: number,
      preco: number | string = '-',
      valor: number | string = '-'
    ): Record<string, unknown> => ({
      Data: data,
      'Entrada/Saída': direcao,
      Movimentação: movimentacao,
      Produto: 'ABCD3 - EMPRESA EXEMPLO S.A.',
      Instituição: 'CORRETORA X',
      Quantidade: quantidade,
      'Preço unitário': preco,
      'Valor da Operação': valor,
    });
    const liquidacao = 'Transferência - Liquidação';

    // Saída casada (terça -> quarta) e devolução casada: tudo ignorado.
    const emprestimo = buildB3Proposals(
      [
        lendingRow('15/12/2026', 'Credito', 'Empréstimo', 1000),
        lendingRow('16/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
        lendingRow('15/01/2027', 'Debito', 'Fim de Empréstimo', 1000),
        lendingRow('15/01/2027', 'Credito', liquidacao, 1000, 22, 22000),
      ],
      [],
      []
    );
    expect(emprestimo.map((p) => p.status)).toEqual([
      'ignored',
      'ignored',
      'ignored',
      'ignored',
    ]);
    expect(emprestimo[1].kind).toBe('other');
    expect(emprestimo[1].reason).toMatch(/empréstimo de ativos \(BTC\): propriedade mantida/);
    expect(emprestimo[3].reason).toMatch(/empréstimo de ativos \(BTC\)/);

    // Saída casada cruzando o fim de semana (sexta -> segunda).
    const fimDeSemana = buildB3Proposals(
      [
        lendingRow('11/12/2026', 'Credito', 'Empréstimo', 500),
        lendingRow('14/12/2026', 'Debito', liquidacao, 500, 20, 10000),
      ],
      [],
      []
    );
    expect(fimDeSemana[1].status).toBe('ignored');

    // Venda e compra reais sem empréstimo continuam venda/compra.
    const reais = buildB3Proposals(
      [
        lendingRow('16/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
        lendingRow('17/12/2026', 'Credito', liquidacao, 1000, 21, 21000),
      ],
      [],
      []
    );
    expect(reais[0]).toMatchObject({ status: 'new', kind: 'sell' });
    expect(reais[1]).toMatchObject({ status: 'new', kind: 'buy' });

    // Quantidade diferente não casa: liquidação segue sendo venda.
    const qtdDiferente = buildB3Proposals(
      [
        lendingRow('15/12/2026', 'Credito', 'Empréstimo', 1000),
        lendingRow('16/12/2026', 'Debito', liquidacao, 500, 20, 10000),
      ],
      [],
      []
    );
    expect(qtdDiferente[1]).toMatchObject({ status: 'new', kind: 'sell' });

    // Fora da janela (contrato 3 dias úteis antes) também não casa.
    const foraDaJanela = buildB3Proposals(
      [
        lendingRow('11/12/2026', 'Credito', 'Empréstimo', 1000),
        lendingRow('16/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
      ],
      [],
      []
    );
    expect(foraDaJanela[1]).toMatchObject({ status: 'new', kind: 'sell' });

    // Multiplicidade: um contrato casa uma liquidação; a segunda igual
    // no dia seguinte é venda de verdade.
    const multiplicidade = buildB3Proposals(
      [
        lendingRow('15/12/2026', 'Credito', 'Empréstimo', 1000),
        lendingRow('16/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
        lendingRow('17/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
      ],
      [],
      []
    );
    expect(multiplicidade[1].status).toBe('ignored');
    expect(multiplicidade[2]).toMatchObject({ status: 'new', kind: 'sell' });

    // Renovação mensal não gera operação nem casa liquidação vizinha.
    const renovacao = buildB3Proposals(
      [
        lendingRow('15/12/2026', 'Credito', 'Empréstimo - Renovação', 1000),
        lendingRow('16/12/2026', 'Debito', liquidacao, 1000, 20, 20000),
      ],
      [],
      []
    );
    expect(renovacao[0].status).toBe('ignored');
    expect(renovacao[1]).toMatchObject({ status: 'new', kind: 'sell' });
  });

  it('cabeçalhos com caixa/acento diferentes também casam', () => {
    const proposals = buildB3Proposals(
      [
        {
          DATA: '20/03/2026',
          'ENTRADA/SAIDA': 'Entrada',
          MOVIMENTACAO: 'Dividendo',
          PRODUTO: 'PETR4 - PETROBRAS',
          INSTITUICAO: 'XP',
          QUANTIDADE: 100,
          'PRECO UNITARIO': '0,85',
          'VALOR DA OPERACAO': '85,00',
        },
      ],
      [petr],
      []
    );
    expect(proposals[0]).toMatchObject({ status: 'new', kind: 'income', amount: 85 });
  });
});

describe('provento no modelo', () => {
  const ops: InvestmentOperation[] = [
    existingOp({}),
    existingOp({
      id: 'inc1',
      type: 'income',
      incomeKind: 'dividend',
      date: new Date(2026, 2, 20, 12),
      quantity: 0,
      unitPrice: 0,
      amount: 85,
    }),
    existingOp({
      id: 'inc2',
      type: 'income',
      incomeKind: 'jcp',
      date: new Date(2025, 11, 20, 12),
      quantity: 0,
      unitPrice: 0,
      amount: 40,
    }),
  ];

  it('não mexe em quantidade, custo nem preço médio', () => {
    const position = computePosition(petr, ops);
    expect(position.quantity).toBe(100);
    expect(position.invested).toBe(3550);
    expect(position.averagePrice).toBe(35.5);
  });

  it('métricas: recebido no ano, total e yield on cost', () => {
    const metrics = computeAssetMetrics(petr, ops, 38, { todayIso: '2026-12-28' });
    expect(metrics.incomeYear).toBe(85);
    expect(metrics.incomeTotal).toBe(125);
    expect(metrics.yieldOnCostPct).toBeCloseTo((85 / 3550) * 100, 6);
  });

  it('rentabilidade: provento é retorno do dia, sem dupla contagem', () => {
    // Compra 100 x R$ 10; preço cai de 10 para 9 no dia do dividendo de
    // R$ 100 (R$ 1/ação): retorno total do dia = 0, não -10% nem +10%.
    const perf = buildAssetPerformance(
      {
        id: 'a1',
        type: 'stock',
        operations: [
          { type: 'buy', date: '2026-01-05', quantity: 100, amount: 1000, unitPrice: 10 },
          { type: 'income', date: '2026-01-07', quantity: 0, amount: 100 },
        ],
        prices: [
          { date: '2026-01-05', price: 10 },
          { date: '2026-01-06', price: 10 },
          { date: '2026-01-07', price: 9 },
        ],
      },
      '2026-01-05',
      '2026-01-07'
    );
    const last = perf.daily[perf.daily.length - 1];
    expect(last.dailyReturn).toBeCloseTo(0, 6);
    expect(last.value).toBe(900);
    // Aportado líquido cai pelo provento: ganho = valor - aportado = 0.
    expect(last.netContributed).toBe(900);
    expect(last.index).toBeCloseTo(100, 4);
  });

  it('com provento registrado, adjclose só até o primeiro registro', () => {
    const history: HistoryPayload = {
      series: {
        PETR4: {
          points: [['2026-01-05', 35.5]],
          returnPoints: [['2026-01-05', 30]],
          adjusted: true,
        },
      },
      funds: {},
      tesouro: {},
      errors: [],
    };
    const withIncome = buildPerformanceInputs(
      [petr],
      new Map([['petr1', [ops[0], ops[1]]]]),
      history,
      null,
      '2026-01-01',
      '2026-12-28'
    );
    // Ponto anterior ao provento (20/03) segue pelo adjclose.
    expect(withIncome.inputs[0].returnPrices).toEqual([{ date: '2026-01-05', price: 30 }]);
    const withoutIncome = buildPerformanceInputs(
      [petr],
      new Map([['petr1', [existingOp({})]]]),
      history,
      null,
      '2026-01-01',
      '2026-12-28'
    );
    expect(withoutIncome.inputs[0].returnPrices).toHaveLength(1);
  });

  it('API: draft de provento só com valor + incomeKind', async () => {
    const asset = { ...petr, nickname: null, ticker: 'PETR4' };
    const draft = await parseOperationDraft(asset as never, null, {
      type: 'income',
      date: '2026-03-20',
      amount: 85,
      incomeKind: 'dividend',
    });
    expect(draft).toMatchObject({ type: 'income', amount: 85, incomeKind: 'dividend' });
    await expect(
      parseOperationDraft(asset as never, null, {
        type: 'income',
        amount: 85,
        incomeKind: 'errado',
      })
    ).rejects.toThrow(/incomeKind/);
  });
});

describe('custo de ata da bonificação', () => {
  it('API deriva amount/unitPrice, preserva edição e rejeita split com custo', async () => {
    const asset = { ...petr, nickname: null, ticker: 'PETR4' };
    const byUnit = await parseOperationDraft(asset as never, null, {
      type: 'corporate', date: '2023-06-13', quantity: 5, corporateKind: 'bonus', unitPrice: 6.52,
    });
    expect(byUnit).toMatchObject({ amount: 32.6, unitPrice: 6.52, corporateKind: 'bonus' });
    const byAmount = await parseOperationDraft(asset as never, null, {
      type: 'corporate', date: '2023-06-13', quantity: 5, corporateKind: 'bonus', amount: 32.6,
    });
    expect(byAmount.unitPrice).toBeCloseTo(6.52);
    const editing = existingOp({
      id: 'bonus1', type: 'corporate', corporateKind: 'bonus',
      date: new Date(2023, 5, 13, 12), quantity: 5, unitPrice: 6.52, amount: 32.6,
    });
    const preserved = await parseOperationDraft(asset as never, editing as never, { quantity: 5 });
    expect(preserved).toMatchObject({ amount: 32.6, unitPrice: 6.52 });
    const cleared = await parseOperationDraft(asset as never, editing as never, { amount: null });
    expect(cleared).toMatchObject({ amount: 0, unitPrice: 0 });
    await expect(parseOperationDraft(asset as never, null, {
      type: 'corporate', quantity: 5, corporateKind: 'bonus', amount: 10, unitPrice: 6.52,
    })).rejects.toThrow(/consistentes/);
    await expect(parseOperationDraft(asset as never, null, {
      type: 'corporate', quantity: 100, corporateKind: 'split', amount: 10,
    })).rejects.toThrow(/só valem para bonificação/);
    const quantityOnly = await parseOperationDraft(asset as never, editing as never, { quantity: 10 });
    expect(quantityOnly.amount).toBeCloseTo(32.6);
    expect(quantityOnly.unitPrice).toBeCloseTo(3.26);
    const nullAmountWithUnit = await parseOperationDraft(asset as never, null, {
      type: 'corporate', quantity: 5, corporateKind: 'bonus', amount: null, unitPrice: 6.52,
    });
    expect(nullAmountWithUnit.amount).toBeCloseTo(32.6);
    await expect(parseOperationDraft(asset as never, editing as never, { amount: -32.6 }))
      .rejects.toThrow(/não pode ser negativo/);
    await expect(parseOperationDraft(asset as never, null, {
      type: 'corporate', quantity: 1_000_000, corporateKind: 'bonus', unitPrice: 1_000_000_000_000,
    })).rejects.toThrow(/excede o limite/);
  });

  it('reconstrução B3 soma custo de ata da bonificação', () => {
    const row = (data: string, mov: string, qtd: number, preco: unknown, valor: unknown) => ({
      Data: data, 'Entrada/Saída': 'Credito', Movimentação: mov, Produto: 'ABCD3 - EMPRESA EXEMPLO',
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': preco, 'Valor da Operação': valor,
    });
    const proposals = buildB3Proposals([
      row('01/01/2026', 'Transferência - Liquidação', 100, 10, 1000),
      row('02/01/2026', 'Bonificação em Ativos', 5, 6.52, 32.6),
    ], [], []);
    expect(proposals[1]).toMatchObject({ kind: 'corporate', corporateKind: 'bonus', amount: 32.6, unitPrice: 6.52 });
    const sim = simulateB3Reconstruction(proposals);
    expect(sim.assets[0].finalQuantity).toBe(105);
    expect(sim.assets[0].finalCost).toBeCloseTo(1032.6);
  });
});

describe('mustFix da revisão PR #29', () => {
  it('PATCH grava incomeKind: troca kind e converte de/para income', async () => {
    const asset = { ...petr, nickname: null, ticker: 'PETR4' };
    const editingIncome = existingOp({
      id: 'inc1', type: 'income', incomeKind: 'dividend',
      date: new Date(2026, 2, 20, 12), quantity: 0, unitPrice: 0, amount: 85,
    });
    // Trocar o tipo do provento
    const troca = await parseOperationDraft(asset as never, editingIncome as never, {
      incomeKind: 'jcp',
    });
    expect(buildOperationUpdates(troca).incomeKind).toBe('jcp');
    // Converter provento -> compra limpa o incomeKind
    const viraCompra = await parseOperationDraft(asset as never, editingIncome as never, {
      type: 'buy', quantity: 10, amount: 350,
    });
    expect(buildOperationUpdates(viraCompra).incomeKind).toBeNull();
    // Converter compra -> provento preenche (default other e explícito)
    const editingBuy = existingOp({});
    const viraIncome = await parseOperationDraft(asset as never, editingBuy as never, {
      type: 'income', amount: 85,
    });
    expect(buildOperationUpdates(viraIncome).incomeKind).toBe('other');
    const viraJcp = await parseOperationDraft(asset as never, editingBuy as never, {
      type: 'income', amount: 85, incomeKind: 'jcp',
    });
    expect(buildOperationUpdates(viraJcp).incomeKind).toBe('jcp');
  });

  it('adjclose segmentado: passado preservado, split não vira prejuízo', () => {
    // Close: 10 -> 10 (ex-div antigo, adj sobe) -> 9,50 -> split 2:1 -> 4,75
    const prices = [
      { date: '2026-01-05', price: 10 },
      { date: '2026-02-05', price: 10 },
      { date: '2026-03-20', price: 9.5 },
      { date: '2026-04-01', price: 4.75 },
      { date: '2026-04-02', price: 4.75 },
    ];
    const adj = [
      { date: '2026-01-05', price: 9 },
      { date: '2026-02-05', price: 9.9 },
      { date: '2026-03-20', price: 9.9 },
      { date: '2026-04-01', price: 9.9 },
      { date: '2026-04-02', price: 9.9 },
    ];
    const seg = segmentedReturnPrices(prices, adj, '2026-03-20');
    // Antes do provento: adjclose (retorno do dividendo antigo preservado)
    expect(seg[0].price).toBe(9);
    expect(seg[1].price).toBe(9.9);
    // No provento: close (9,5/10 sobre 9,9), sem adjclose dobrando
    expect(seg[2].price).toBeCloseTo(9.9 * 0.95, 8);
    // Split 2:1: nível não cai pela metade
    expect(seg[3].price).toBeCloseTo(seg[2].price, 8);
    expect(seg[4].price).toBeCloseTo(seg[2].price, 8);
    // Sem provento: adjclose inteiro
    expect(segmentedReturnPrices(prices, adj, null)).toEqual(adj);
  });

  it('dedupe considera incomeKind: dividendo e JCP iguais coexistem', () => {
    const dividendo = existingOp({
      id: 'op-div', type: 'income', incomeKind: 'dividend',
      date: new Date(2026, 2, 20, 12), quantity: 100, unitPrice: 0.85, amount: 85,
    });
    const jcpRow = { ...rows[1], Movimentação: 'Juros Sobre Capital Próprio' };
    const proposals = buildB3Proposals([rows[1], jcpRow], [petr], [dividendo]);
    expect(proposals[0].status).toBe('duplicate');
    expect(proposals[1]).toMatchObject({ status: 'new', incomeKind: 'jcp' });
  });

  it('Tesouro com juros semestrais não casa com o título comum', () => {
    const ipcaComum: Investment = {
      id: 'tes2', userId: 'u1', name: 'Tesouro IPCA+ 2035', type: 'fixed_income',
      tesouro: { family: 'ipca', maturity: '2035-05-15' },
    };
    expect(parseB3Product('Tesouro IPCA+ com Juros Semestrais 2035').unsupported)
      .toMatch(/juros semestrais/);
    expect(parseB3Product('Tesouro Prefixado com Juros Semestrais 2033').unsupported)
      .toMatch(/fase 2/);
    const proposals = buildB3Proposals(
      [{
        Data: '05/06/2026', 'Entrada/Saída': 'Entrada', Movimentação: 'Compra',
        Produto: 'Tesouro IPCA+ com Juros Semestrais 2035', Instituição: 'XP',
        Quantidade: 1, 'Preço unitário': '4.000,00', 'Valor da Operação': '4.000,00',
      }],
      [ipcaComum],
      []
    );
    expect(proposals[0].status).toBe('ignored');
    expect(proposals[0].assetId).toBeUndefined();
    expect(isApprovable(proposals[0])).toBe(false);
  });

  it('lote fatiado abaixo de 500 e ids determinísticos p/ retry', () => {
    const writes = Array.from({ length: 1001 }, (_, i) => i);
    const chunks = chunkB3Writes(writes);
    // Padrão 200/lote (backpressure de cota; era 400) — ver quota.ts
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 200, 200, 200, 1]);
    expect(chunkB3Writes(writes, 9999).every((c) => c.length < 500)).toBe(true);
    expect(chunkB3Writes([])).toEqual([]);
    const proposals = buildB3Proposals([rows[1], rows[1]], [petr], []);
    const id0 = b3ProposalDocId('u1', proposals[0]);
    expect(b3ProposalDocId('u1', proposals[0])).toBe(id0);
    // Repetição legítima (outra linha) tem id próprio; outro usuário também
    expect(b3ProposalDocId('u1', proposals[1])).not.toBe(id0);
    expect(b3ProposalDocId('u2', proposals[0])).not.toBe(id0);
    expect(b3AssetDocId('u1', 'PETR4')).toBe(b3AssetDocId('u1', 'PETR4'));
  });
});

describe('filtros da fila de propostas', () => {
  const proposal = (partial: Partial<B3Proposal>): B3Proposal => ({
    rowIndex: 0,
    status: 'new',
    kind: 'buy',
    date: '2026-01-05',
    product: 'PETR4 - PETROBRAS PN',
    movement: 'Transferência - Liquidação',
    institution: 'Corretora X',
    quantity: 100,
    unitPrice: 35.5,
    amount: 3550,
    assetId: 'petr1',
    assetLabel: 'PETR4',
    ...partial,
  });
  const queue: B3Proposal[] = [
    proposal({ rowIndex: 0 }),
    proposal({ rowIndex: 1, kind: 'sell', amount: 1000 }),
    proposal({ rowIndex: 2, kind: 'income', incomeKind: 'dividend', amount: 120.5 }),
    proposal({ rowIndex: 3, kind: 'income', incomeKind: 'jcp', amount: 80 }),
    proposal({
      rowIndex: 4,
      kind: 'income',
      incomeKind: 'fund_income',
      amount: 200,
      product: 'HGLG11 - CSHG LOGISTICA FII',
      assetLabel: 'HGLG11',
    }),
    proposal({ rowIndex: 5, kind: 'income', incomeKind: 'interest', amount: 50 }),
    proposal({
      rowIndex: 6,
      kind: 'transfer',
      status: 'ignored',
      amount: 3550,
      movement: 'Transferência',
    }),
    proposal({
      rowIndex: 7,
      kind: 'other',
      status: 'ignored',
      amount: 120.5,
      movement: 'Dividendo - Transferido',
    }),
    proposal({ rowIndex: 8, kind: 'income', incomeKind: 'dividend', status: 'duplicate', amount: 120.5 }),
    proposal({
      rowIndex: 9,
      status: 'review',
      assetId: undefined,
      newAsset: { name: 'Fundo Y', type: 'fund' },
      product: 'Fundo Y',
      assetLabel: 'Fundo Y',
      reason: 'fundo sem CNPJ identificado no produto: confira antes de aprovar',
    }),
  ];
  const rowsOf = (list: B3Proposal[]) => list.map((p) => p.rowIndex);

  it('filtra por tipo e subtipo de provento', () => {
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'income' }))).toEqual([2, 3, 4, 5, 8]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'dividend' }))).toEqual([2, 8]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'jcp' }))).toEqual([3]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'fund_income' }))).toEqual([4]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'interest' }))).toEqual([5]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'buy' }))).toEqual([0, 9]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'sell' }))).toEqual([1]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'transfer_ignored' }))).toEqual([6, 7]);
  });

  it('combina status e busca sem acento por ticker/produto', () => {
    expect(
      rowsOf(filterB3Proposals(queue, { type: 'income', status: 'new', search: '' }))
    ).toEqual([2, 3, 4, 5]);
    expect(
      rowsOf(filterB3Proposals(queue, { type: 'all', status: 'ignored', search: '' }))
    ).toEqual([6, 7]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, search: 'hglg11' }))).toEqual([4]);
    expect(rowsOf(filterB3Proposals(queue, { ...B3_ALL_FILTERS, search: 'petrobras' }))).toContain(0);
    expect(filterB3Proposals(queue, { ...B3_ALL_FILTERS, search: 'vale3' })).toEqual([]);
  });

  it('resume o recorte: itens, soma e selecionados no filtro', () => {
    const filtered = filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'income' });
    const summary = summarizeB3Proposals(filtered, new Set([2, 8, 0]));
    expect(summary.count).toBe(5);
    expect(summary.totalAmount).toBe(571);
    expect(summary.approvableCount).toBe(4); // duplicado fora
    expect(summary.selectedCount).toBe(1); // só o dividendo novo; 8 duplicado, 0 fora do filtro
    expect(summary.selectedAmount).toBe(120.5);
  });

  it('selecionar filtro só pega aprovaveis e preserva seleção de outros filtros', () => {
    const income = filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'income' });
    const selected = setB3FilteredSelection(new Set([0]), income, true);
    expect([...selected].sort((a, b) => a - b)).toEqual([0, 2, 3, 4, 5]);
    const cleared = setB3FilteredSelection(selected, income, false);
    expect([...cleared]).toEqual([0]);
    const ignored = filterB3Proposals(queue, { ...B3_ALL_FILTERS, type: 'transfer_ignored' });
    expect([...setB3FilteredSelection(new Set(), ignored, true)]).toEqual([]);
  });
  it('auditoria de tipos: empréstimo/reembolso, renda fixa, futuros e eventos', () => {
    const row = (mov: string, dir: string, produto: string, qtd: unknown, preco: unknown, valor: unknown) => ({
      Data: '10/03/2026', 'Entrada/Saída': dir, Movimentação: mov, Produto: produto,
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': preco, 'Valor da Operação': valor,
    });
    const rows = [
      row('Empréstimo', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 100, '-', 4.2), // taxa BTC
      row('Empréstimo', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 100, '-', '-'), // contrato
      row('Empréstimo', 'Debito', 'ABCD3 - EMPRESA EXEMPLO', 100, '-', 1.1), // taxa paga
      row('Reembolso', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 0, '-', 55),
      row('COMPRA / VENDA', 'Credito', 'CDB - CDBEXEMPLO1 - BANCO X', 10, 100, 1000),
      row('COMPRA / VENDA', 'Debito', 'CDB - CDBEXEMPLO1 - BANCO X', 10, 110, 1100),
      row('APLICAÇÃO', 'Credito', 'CDB - CDBEXEMPLO2', 5, 100, 500),
      row('RESGATE ANTECIPADO', 'Debito', 'CDB - CDBEXEMPLO2', 5, 105, 525),
      row('VENCIMENTO', 'Debito', 'CDB - CDBEXEMPLO3 - BANCO X', 1, '-', '-'),
      row('Compra', 'Credito', 'Futuro - WINM99', '-', 130000, '-'),
      row('Leilão de Fração', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 0.5, 20, 10),
      row('Bonificação em Ativos', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 10, '-', '-'),
      row('Atualização', 'Credito', 'ABCD11 - FUNDO EXEMPLO', 20, '-', '-'),
      row('Cessão de Direitos', 'Credito', 'ABCD12 - EMPRESA EXEMPLO', 20, '-', '-'),
    ];
    const proposals = buildB3Proposals(rows, [], []);
    const byRow = new Map(proposals.map((p) => [p.rowIndex, p]));
    expect(byRow.get(0)).toMatchObject({ status: 'new', kind: 'income', incomeKind: 'lending', amount: 4.2 });
    expect(byRow.get(1)?.status).toBe('ignored');
    expect(byRow.get(2)?.status).toBe('ignored');
    expect(byRow.get(2)?.reason).toMatch(/não é receita/);
    expect(byRow.get(3)).toMatchObject({ status: 'new', kind: 'income', incomeKind: 'reimbursement' });
    expect(byRow.get(4)).toMatchObject({ kind: 'buy' });
    expect(byRow.get(5)).toMatchObject({ kind: 'sell' });
    expect(byRow.get(6)).toMatchObject({ kind: 'buy' });
    expect(byRow.get(7)).toMatchObject({ kind: 'sell' });
    expect(byRow.get(8)?.reason).toMatch(/vencimento sem valor/);
    expect(byRow.get(9)?.reason).toMatch(/futuros não são suportados/);
    expect(byRow.get(10)).toMatchObject({ kind: 'sell', amount: 10 });
    expect(byRow.get(11)).toMatchObject({ status: 'review', kind: 'corporate', corporateKind: 'bonus', quantity: 10 });
    expect(byRow.get(12)?.reason).toMatch(/atualização/);
    expect(byRow.get(13)?.reason).toMatch(/cessão de direitos/);
    // Filtros novos da fila
    expect(filterB3Proposals(proposals, { ...B3_ALL_FILTERS, type: 'lending' }).map((p) => p.rowIndex)).toEqual([0]);
    expect(filterB3Proposals(proposals, { ...B3_ALL_FILTERS, type: 'reimbursement' }).map((p) => p.rowIndex)).toEqual([3]);
  });


  it('reconstrução cronológica fecha quantidade com evento corporativo e pede posição inicial', () => {
    const row = (mov: string, dir: string, produto: string, qtd: unknown, preco: unknown, valor: unknown) => ({
      Data: '10/03/2026', 'Entrada/Saída': dir, Movimentação: mov, Produto: produto,
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': preco, 'Valor da Operação': valor,
    });
    const rows = [
      row('Transferência - Liquidação', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 100, 10, 1000),
      row('Bonificação em Ativos', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 10, '-', '-'),
      row('Desdobro', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 110, '-', '-'),
      row('Grupamento', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 22, '-', '-'),
      row('Dividendo', 'Credito', 'ABCD3 - EMPRESA EXEMPLO', 22, '-', 50),
      row('Transferência - Liquidação', 'Debito', 'WXYZ3 - OUTRA EXEMPLO', 26, 5, 130),
    ];
    // datas crescentes para a ordem cronológica
    rows.forEach((r, i) => { r.Data = `0${i + 1}/01/2026`; });
    const proposals = buildB3Proposals(rows, [], []);
    const sim = simulateB3Reconstruction(proposals);
    const abcd = sim.assets.find((a) => a.label.includes('ABCD3'))!;
    expect(abcd.finalQuantity).toBe(22); // grupamento: linha traz o alvo 22 (delta 198 removido)
    const grup = proposals.find((p) => p.corporateKind === 'reverse_split')!;
    expect(grup.targetQuantity).toBe(22);
    expect(resolveB3WriteQuantities(proposals).get(grup.rowIndex)).toBe(198);
    expect(abcd.finalCost).toBe(1000); // custo preservado nos eventos
    expect(abcd.incomeTotal).toBe(50);
    const wxyz = sim.assets.find((a) => a.label.includes('WXYZ3'))!;
    expect(wxyz.neededInitialQuantity).toBe(26);
    expect(sim.needsInitial).toBe(true);
    const withInitial = simulateB3Reconstruction(proposals, { WXYZ3: { quantity: 26, cost: 104 } });
    expect(withInitial.needsInitial).toBe(false);
    expect(withInitial.assets.find((a) => a.label.includes('WXYZ3'))!.finalQuantity).toBe(0);
  });

  it('devolução BTC: taxa de empréstimo casa liquidação crédito com valor; compra real não some', () => {
    const row = (data: string, mov: string, dir: string, qtd: unknown, valor: unknown) => ({
      Data: data, 'Entrada/Saída': dir, Movimentação: mov, Produto: 'ABCD3 - EMPRESA EXEMPLO',
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': '-', 'Valor da Operação': valor,
    });
    const proposals = buildB3Proposals([
      row('01/12/2026', 'Empréstimo', 'Credito', 300, '-'), // contrato saída
      row('02/12/2026', 'Transferência - Liquidação', 'Debito', 300, 9000), // entrega
      row('21/12/2026', 'Empréstimo', 'Credito', 300, 1.19), // taxa = devolução
      row('22/12/2026', 'Transferência - Liquidação', 'Credito', 300, 9600), // retorno, não compra
      row('23/12/2026', 'Transferência - Liquidação', 'Credito', 300, 9600), // compra real (multiplicidade)
    ], [], []);
    expect(proposals[1]).toMatchObject({ status: 'ignored' });
    expect(proposals[2]).toMatchObject({ kind: 'income', incomeKind: 'lending' });
    expect(proposals[3]).toMatchObject({ status: 'ignored', kind: 'other' });
    expect(proposals[3].reason).toMatch(/empréstimo de ativos/);
    expect(proposals[4]).toMatchObject({ status: 'new', kind: 'buy', quantity: 300 });
  });

  it('subscrição convertida vira compra em revisão; atualização sem recibo segue ignorada', () => {
    const row = (data: string, mov: string, produto: string, qtd: number) => ({
      Data: data, 'Entrada/Saída': 'Credito', Movimentação: mov, Produto: produto,
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': '-', 'Valor da Operação': '-',
    });
    const proposals = buildB3Proposals([
      row('13/12/2025', 'Recibo de Subscrição', 'WXYZ13 - FUNDO EXEMPLO FII', 108),
      row('06/02/2026', 'Atualização', 'WXYZ11 - FUNDO EXEMPLO FII', 108),
      row('18/11/2025', 'Atualização', 'ABCD3 - EMPRESA EXEMPLO', 300),
    ], [], []);
    expect(proposals[1]).toMatchObject({ status: 'review', kind: 'buy', quantity: 108, amount: 0 });
    expect(proposals[1].reason).toMatch(/custo/);
    expect(proposals[2]).toMatchObject({ status: 'ignored' });
    const sim = simulateB3Reconstruction(proposals.filter((p) => p.status !== 'ignored'));
    expect(sim.assets.find((a) => a.label.includes('WXYZ11'))!.finalQuantity).toBe(108);
  });

  it('ETF XXXXETF11 e units 11 classificam certo', () => {
    expect(parseB3Product('LFTSETF11 - INVESTO TEVA TESOURO SELIC ETF')).toMatchObject({ ticker: 'LFTS11', type: 'etf' }); // alias do ETF renomeado
    expect(parseB3Product('IMABETF11 - IT NOW ID ETF IMA-B')).toMatchObject({ ticker: 'IMABETF11', type: 'etf' });
    expect(parseB3Product('BPAC11 - BANCO BTG PACTUAL S/A')).toMatchObject({ ticker: 'BPAC11', type: 'stock' });
    expect(parseB3Product('TAEE11 - TRANSMISSORA ALIANCA S/A')).toMatchObject({ type: 'stock' });
    expect(parseB3Product('KLBN11 - KLABIN S/A')).toMatchObject({ type: 'stock' });
    expect(parseB3Product('WXYZ11 - FUNDO EXEMPLO FII')).toMatchObject({ type: 'fii' });
  });

  it('devolução consolidada casa soma de taxas; contrato sem valor casa devolução sem taxa', () => {
    const row = (data: string, mov: string, dir: string, qtd: unknown, valor: unknown) => ({
      Data: data, 'Entrada/Saída': dir, Movimentação: mov, Produto: 'ABCD3 - EMPRESA EXEMPLO',
      Instituição: 'CORRETORA X', Quantidade: qtd, 'Preço unitário': '-', 'Valor da Operação': valor,
    });
    const proposals = buildB3Proposals([
      row('19/11/2026', 'Empréstimo', 'Credito', 178, 0.37),
      row('19/11/2026', 'Empréstimo', 'Credito', 20, 0.04),
      row('23/11/2026', 'Transferência - Liquidação', 'Credito', 198, 1886.94),
      row('27/11/2026', 'Empréstimo', 'Credito', 200, '-'),
      row('27/11/2026', 'Transferência - Liquidação', 'Debito', 200, '-'),
      row('28/11/2026', 'Empréstimo', 'Credito', 200, '-'),
      row('01/12/2026', 'Transferência - Liquidação', 'Credito', 200, 3210),
    ], [], []);
    expect(proposals[2]).toMatchObject({ status: 'ignored', kind: 'other' });
    expect(proposals[4]).toMatchObject({ status: 'ignored' });
    expect(proposals[6]).toMatchObject({ status: 'ignored', kind: 'other' });
  });
});
