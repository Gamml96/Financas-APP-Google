import { describe, expect, it } from 'vitest';
import {
  guessCategory,
  installmentDueLabel,
  monthLabel,
  normalize,
  parseFatura,
  projectNextInvoice,
} from '../src/services/faturaParser';

// Fixtures 100% sintéticas, montadas a partir dos layouts que o parser
// reconhece (BTG, C6 e Nubank). Nenhum dado real de fatura aqui.

const BTG_PAGES: string[][] = [
  [
    'BTG Pactual',
    'fatura de Novembro de 2026',
    'Vencimento: 10/11',
    'Período de compras: 03/10 até 02/11',
    'Total a pagar R$ 732,40',
    'Juros e encargos R$ 10,00',
    'Próx. R$ 100,00',
    'Lançamentos do cartão',
    '05 out PADARIA EXEMPLO R$ 42,50',
    '12 set AMAZON EXEMPLO 2/3 R$ 100,00',
    '20 out AIRBNB EXEMPLO USD 100,00',
    'Conversão para real R$ 540,00',
    '25 out NETFLIX EXEMPLO R$ 39,90',
    '15 out FARMACIA EXEMPLO R$ 30,00',
    'Total de compras e despesas R$ 752,40',
    'Total de créditos recebidos -R$ 30,00',
    '20 out FARMACIA EXEMPLO R$ 30,00',
    'Encargos e juros',
    '01 nov IOF EXEMPLO R$ 10,00',
  ],
];

const C6_PAGES: string[][] = [
  [
    'BANCO C6 S.A.',
    'Vencimento: 05/12/2026',
    'fechamento desta fatura em 28/11/26',
    'Total a pagar R$ 275,00',
    'Compras nacionais 300,00',
    'Compras internacionais 0,00',
    'Estornos / Crédito na Fatura (-) 25,00',
    'Transações do cartão',
    '10 nov SUPERMERCADO EXEMPLO 250,00',
    '15 nov AMAZON EXEMPLO - Parcela 1/2 50,00',
    '20 nov ESTORNO AMAZON EXEMPLO 25,00',
  ],
];

const NUBANK_PAGES: string[][] = [
  [
    'Nubank',
    'Data de vencimento: 03 NOV 2026',
    'Período vigente: 20 SET a 26 OUT',
    'Total a pagar R$ 117,50',
    'Total de compras de todos os cartões R$ 142,50',
    'Saldo em aberto da próxima fatura R$ 100,00',
    'TRANSAÇÕES',
    '08 OUT PADARIA EXEMPLO R$ 42,50',
    '09 OUT',
    'AMAZON EXEMPLO Parcela 2/3 R$ 100,00',
    '10 OUT Estorno FARMACIA EXEMPLO - R$ 30,00',
    '11 OUT Pagamento recebido - R$ 500,00',
    '12 OUT Multa EXEMPLO R$ 5,00',
  ],
];

describe('parseFatura — BTG', () => {
  const fatura = parseFatura(BTG_PAGES);

  it('lê o cabeçalho (mês de referência, vencimento, período e totais)', () => {
    expect(fatura.bankName).toBe('BTG Pactual');
    expect(fatura.referenceMonth).toBe('2026-11');
    expect(fatura.invoiceDueDate).toBe('2026-11-10');
    expect(fatura.statementPeriodStart).toBe('2026-10-03');
    expect(fatura.statementPeriodEnd).toBe('2026-11-02');
    expect(fatura.totals).toMatchObject({
      purchases: 752.4,
      credits: 30,
      fees: 10,
      total: 732.4,
      nextInvoice: 100,
    });
  });

  it('extrai compras, parcela, compra internacional convertida, estorno e encargo', () => {
    expect(fatura.transactions).toHaveLength(7);

    const padaria = fatura.transactions.find((t) => t.description.includes('PADARIA'));
    expect(padaria).toMatchObject({ date: '2026-10-05', amount: 42.5, type: 'purchase' });

    const parcela = fatura.transactions.find((t) => t.description.includes('AMAZON'));
    expect(parcela).toMatchObject({
      date: '2026-09-12',
      amount: 100,
      installmentNumber: 2,
      installmentTotal: 3,
    });

    const internacional = fatura.transactions.find((t) => t.description.includes('AIRBNB'));
    expect(internacional).toMatchObject({ amount: 540, currency: 'USD', type: 'purchase' });

    const estorno = fatura.transactions.find((t) => t.type === 'refund');
    expect(estorno).toMatchObject({ date: '2026-10-20', amount: 30 });

    const iof = fatura.transactions.find((t) => t.description.includes('IOF'));
    expect(iof).toMatchObject({ amount: 10, type: 'fee' });
  });

  it('compensa compra e estorno de mesmo valor e avisa', () => {
    const compensados = fatura.transactions.filter((t) => t.compensated);
    expect(compensados).toHaveLength(2);
    expect(fatura.warnings).toHaveLength(1);
    expect(fatura.warnings[0]).toContain('compensados');
  });

  it('projeta a próxima fatura a partir das parcelas restantes', () => {
    expect(projectNextInvoice(fatura.transactions)).toBe(100);
  });
});

describe('parseFatura — C6', () => {
  const fatura = parseFatura(C6_PAGES);

  it('lê o cabeçalho e os totais', () => {
    expect(fatura.bankName).toBe('C6 Bank');
    expect(fatura.referenceMonth).toBe('2026-12');
    expect(fatura.invoiceDueDate).toBe('2026-12-05');
    expect(fatura.statementPeriodEnd).toBe('2026-11-28');
    expect(fatura.totals).toMatchObject({ purchases: 300, credits: 25, total: 275 });
  });

  it('extrai compra, parcela e estorno sem avisos', () => {
    expect(fatura.transactions).toHaveLength(3);
    expect(fatura.transactions[0]).toMatchObject({
      date: '2026-11-10',
      amount: 250,
      type: 'purchase',
    });
    expect(fatura.transactions[1]).toMatchObject({
      amount: 50,
      installmentNumber: 1,
      installmentTotal: 2,
    });
    expect(fatura.transactions[2]).toMatchObject({ amount: 25, type: 'refund' });
    expect(fatura.warnings).toEqual([]);
  });
});

describe('parseFatura — Nubank', () => {
  const fatura = parseFatura(NUBANK_PAGES);

  it('lê o cabeçalho e os totais', () => {
    expect(fatura.bankName).toBe('Nubank');
    expect(fatura.referenceMonth).toBe('2026-11');
    expect(fatura.invoiceDueDate).toBe('2026-11-03');
    expect(fatura.statementPeriodStart).toBe('2026-09-20');
    expect(fatura.statementPeriodEnd).toBe('2026-10-26');
    expect(fatura.totals).toMatchObject({ purchases: 142.5, total: 117.5, nextInvoice: 100 });
  });

  it('extrai compra, parcela com data em linha separada, estorno, pagamento e multa', () => {
    expect(fatura.transactions).toHaveLength(5);
    expect(fatura.transactions[0]).toMatchObject({
      date: '2026-10-08',
      amount: 42.5,
      type: 'purchase',
    });
    expect(fatura.transactions[1]).toMatchObject({
      date: '2026-10-09',
      amount: 100,
      installmentNumber: 2,
      installmentTotal: 3,
    });
    expect(fatura.transactions[2]).toMatchObject({ amount: 30, type: 'refund' });
    expect(fatura.transactions[3]).toMatchObject({ amount: 500, type: 'payment' });
    expect(fatura.transactions[4]).toMatchObject({ amount: 5, type: 'fee' });
    expect(fatura.warnings).toEqual([]);
  });
});

describe('helpers do parser', () => {
  it('normalize remove acentos e baixa a caixa', () => {
    expect(normalize('Farmácia AÇÃO')).toBe('farmacia acao');
  });

  it('guessCategory reconhece palavras-chave e sinaliza incerteza', () => {
    expect(guessCategory('PADARIA EXEMPLO')).toEqual({
      category: 'Alimentação',
      confident: true,
    });
    expect(guessCategory('XYZABC DESCONHECIDO')).toEqual({ category: '?', confident: false });
  });

  it('monthLabel e installmentDueLabel formatam os rótulos', () => {
    expect(monthLabel('2026-11')).toBe('Novembro/2026');
    expect(monthLabel(undefined)).toBe('');
    expect(installmentDueLabel('2026-11-10', 2)).toBe('Novembro/2026 → Janeiro/2027');
    expect(installmentDueLabel('2026-11-10', 0)).toBe('Novembro/2026 (última)');
    expect(installmentDueLabel(undefined, 2)).toBe('—');
  });

  it('avisa quando os totais lidos não batem com o PDF', () => {
    const pages = [
      [
        'Nubank',
        'Data de vencimento: 03 NOV 2026',
        'Total a pagar R$ 999,99',
        'TRANSAÇÕES',
        '08 OUT PADARIA EXEMPLO R$ 42,50',
      ],
    ];
    const fatura = parseFatura(pages);
    expect(fatura.warnings.some((w) => w.includes('Total calculado'))).toBe(true);
  });
});
