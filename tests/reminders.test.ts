import { describe, expect, it } from 'vitest';
import {
  billsInWindow,
  buildBillsByUser,
  eligibleUsers,
  reminderDaysOf,
  reminderWindow,
} from '../api/_lib/reminders';
import type { ReminderDoc } from '../api/_lib/reminders';

const SUB = {
  device1: { endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } },
};

// 28/12/2026 10:00 em São Paulo (UTC-3).
const NOW = new Date('2026-12-28T13:00:00.000Z');
const TODAY = '2026-12-28';

function user(id: string, data: Record<string, unknown>): ReminderDoc {
  return { id, data: { pushSubscriptions: SUB, reminderTime: '09:00', ...data } };
}

function tx(id: string, data: Record<string, unknown>): ReminderDoc {
  return { id, data: { userId: 'u1', type: 'expense', amount: 100, ...data } };
}

describe('eligibleUsers — quem pode receber nesta execução', () => {
  it('sem inscrição não conta nem entra', () => {
    const r = eligibleUsers([{ id: 'x', data: {} }], NOW);
    expect(r.users).toBe(0);
    expect(r.eligible).toHaveLength(0);
  });

  it('antes do horário configurado é pulado (sem ler lançamentos)', () => {
    const r = eligibleUsers([user('u1', { reminderTime: '18:00' })], NOW);
    expect(r.users).toBe(1);
    expect(r.skipped).toBe(1);
    expect(r.eligible).toHaveLength(0);
  });

  it('já recebeu hoje é pulado', () => {
    const r = eligibleUsers([user('u1', { lastPushDate: TODAY })], NOW);
    expect(r.skipped).toBe(1);
    expect(r.eligible).toHaveLength(0);
  });

  it('snooze ativo pula; snooze vencido libera mesmo já tendo recebido', () => {
    const active = eligibleUsers(
      [user('u1', { snoozeUntil: new Date(NOW.getTime() + 3600_000) })],
      NOW
    );
    expect(active.eligible).toHaveLength(0);

    const due = eligibleUsers(
      [
        user('u1', {
          lastPushDate: TODAY,
          snoozeUntil: new Date(NOW.getTime() - 60_000),
        }),
      ],
      NOW
    );
    expect(due.eligible).toHaveLength(1);
  });

  it('antecedência padrão é 3 dias', () => {
    const r = eligibleUsers([user('u1', {})], NOW);
    expect(r.today).toBe(TODAY);
    expect(r.eligible[0].reminderDays).toBe(3);
  });

  it('reminderDays tem teto 0–30 (valor absurdo não abre janela gigante)', () => {
    expect(reminderDaysOf({ reminderDaysBefore: 3650 })).toBe(30);
    expect(reminderDaysOf({ reminderDaysBefore: -5 })).toBe(0);
    expect(reminderDaysOf({ reminderDaysBefore: 7 })).toBe(7);
    expect(reminderDaysOf({ reminderDaysBefore: 2.9 })).toBe(2);
    expect(reminderDaysOf({})).toBe(3);
    expect(reminderDaysOf({ reminderDaysBefore: 'não é número' })).toBe(3);
    const r = eligibleUsers([user('u1', { reminderDaysBefore: 3650 })], NOW);
    expect(r.eligible[0].reminderDays).toBe(30);
    // Janela máxima: hoje + 31 dias (exclusivo), não anos.
    expect(reminderWindow(TODAY, r.eligible).endDay).toBe('2027-01-28');
  });

  it('verificado hoje sem contas não é reconsultado de hora em hora', () => {
    const r = eligibleUsers([user('u1', { lastReminderCheckDate: TODAY })], NOW);
    expect(r.skipped).toBe(1);
    expect(r.eligible).toHaveLength(0);
  });

  it('snooze vencido hoje libera mesmo após verificação sem contas', () => {
    const r = eligibleUsers(
      [
        user('u1', {
          lastReminderCheckDate: TODAY,
          snoozeUntil: new Date(NOW.getTime() - 60_000),
        }),
      ],
      NOW
    );
    expect(r.eligible).toHaveLength(1);
    expect(r.eligible[0].snoozeDue).toBe(true);
    expect(r.expiredSnoozeIds).toEqual([]);
  });

  it('snooze vencido em dia anterior expira: não libera e é listado p/ limpar', () => {
    const yesterday = new Date(NOW.getTime() - 24 * 3600_000);
    const r = eligibleUsers(
      [user('u1', { lastPushDate: TODAY, snoozeUntil: yesterday })],
      NOW
    );
    expect(r.eligible).toHaveLength(0);
    expect(r.expiredSnoozeIds).toEqual(['u1']);
    // Sem push hoje, continua elegível pelo fluxo normal (1x), com o
    // snooze expirado listado para limpeza — não elegível para sempre.
    const normal = eligibleUsers([user('u1', { snoozeUntil: yesterday })], NOW);
    expect(normal.eligible).toHaveLength(1);
    expect(normal.eligible[0].snoozeDue).toBe(false);
    expect(normal.expiredSnoozeIds).toEqual(['u1']);
  });

  it('pushEnabled=false não recebe e entra na auto-cura (limpar 1x)', () => {
    const r = eligibleUsers([user('u1', { pushEnabled: false })], NOW);
    expect(r.eligible).toHaveLength(0);
    expect(r.users).toBe(1);
    expect(r.skipped).toBe(1);
    expect(r.pushCleanupIds).toEqual(['u1']);
  });

  it('resíduo sem assinatura válida ({aparelho: null}) entra na auto-cura', () => {
    const r = eligibleUsers(
      [
        { id: 'u1', data: { pushSubscriptions: { device1: null } } },
        { id: 'u2', data: { pushSubscriptions: {} } },
        { id: 'u3', data: { pushSubscriptions: { device1: { endpoint: 'x' } } } },
        // Sem o campo (query != null nem traz): nada a limpar.
        { id: 'u4', data: {} },
        { id: 'u5', data: { pushSubscriptions: null } },
      ],
      NOW
    );
    expect(r.eligible).toHaveLength(0);
    expect(r.users).toBe(0);
    expect(r.pushCleanupIds).toEqual(['u1', 'u2', 'u3']);
  });

  it('habilitado com assinatura válida não entra na auto-cura', () => {
    const r = eligibleUsers([user('u1', { pushEnabled: true })], NOW);
    expect(r.eligible).toHaveLength(1);
    expect(r.pushCleanupIds).toEqual([]);
  });
});

describe('reminderWindow — janela da consulta', () => {
  it('vai de hoje até o maior antecedência entre os elegíveis (exclusivo)', () => {
    const { eligible } = eligibleUsers(
      [user('u1', { reminderDaysBefore: 3 }), user('u2', { reminderDaysBefore: 7 })],
      NOW
    );
    const w = reminderWindow(TODAY, eligible);
    // Início de 28/12 em São Paulo = 03:00Z; fim exclusivo = início de 05/01.
    expect(w.start.toISOString()).toBe('2026-12-28T03:00:00.000Z');
    expect(w.end.toISOString()).toBe('2027-01-05T03:00:00.000Z');
    expect(w.endDay).toBe('2027-01-05');
  });
});

describe('buildBillsByUser + billsInWindow', () => {
  const names = new Map([['c6', 'C6']]);

  it('agrupa fatura por cartão+vencimento e abate pagamento vinculado', () => {
    const docs = [
      tx('a', { accountId: 'c6', paymentType: 'credit', amount: 300, dueDate: new Date('2027-01-05T12:00:00Z') }),
      tx('b', { accountId: 'c6', paymentType: 'credit', amount: 200, dueDate: new Date('2027-01-05T12:00:00Z') }),
      // Pagamento feito antes da janela, trazido pela consulta invoiceDueDate.
      tx('pay', {
        accountId: 'mp',
        paymentType: 'debit',
        category: 'Transferência',
        amount: 450,
        dueDate: new Date('2026-12-20T12:00:00Z'),
        invoiceAccountId: 'c6',
        invoiceDueDate: '2027-01-05',
        groupId: 'g1',
      }),
      tx('pay-in', {
        type: 'income',
        accountId: 'c6',
        category: 'Transferência',
        amount: 450,
        dueDate: new Date('2026-12-20T12:00:00Z'),
        groupId: 'g1',
      }),
    ];
    const bills = billsInWindow(buildBillsByUser(docs, names), 'u1', '2027-01-02', 3);
    expect(bills).toHaveLength(1);
    expect(bills[0]).toMatchObject({ kind: 'invoice', description: 'Fatura C6', amount: 50, transactions: 2 });
  });

  it('fatura totalmente paga não gera lembrete', () => {
    const docs = [
      tx('a', { accountId: 'c6', paymentType: 'credit', amount: 500, dueDate: new Date('2026-12-30T12:00:00Z') }),
      tx('pay', {
        category: 'Transferência',
        amount: 500,
        dueDate: new Date('2026-12-28T12:00:00Z'),
        invoiceAccountId: 'c6',
        invoiceDueDate: '2026-12-30',
      }),
    ];
    expect(billsInWindow(buildBillsByUser(docs, names), 'u1', TODAY, 3)).toHaveLength(0);
  });

  it('débito aberto avisa, pago não, transferência não, fora da janela não', () => {
    const docs = [
      tx('open', { description: 'Aluguel', amount: 1000, dueDate: new Date('2026-12-29T12:00:00Z'), isPaid: false }),
      tx('paid', { description: 'Internet', amount: 100, dueDate: new Date('2026-12-29T12:00:00Z'), isPaid: true }),
      tx('legacy', { description: 'Mensal AP', amount: 1435.69, dueDate: new Date('2026-12-31T12:00:00Z') }),
      tx('far', { description: 'Longe', amount: 10, dueDate: new Date('2027-01-10T12:00:00Z'), isPaid: false }),
      tx('t-out', { category: 'Transferência', amount: 50, dueDate: new Date('2026-12-29T12:00:00Z'), groupId: 'g2' }),
      tx('t-in', { type: 'income', category: 'Transferência', amount: 50, dueDate: new Date('2026-12-29T12:00:00Z'), groupId: 'g2' }),
    ];
    const bills = billsInWindow(buildBillsByUser(docs, names), 'u1', TODAY, 3);
    expect(bills.map((b) => b.description)).toEqual(['Aluguel', 'Mensal AP']);
  });

  it('janela menor do usuário corta o que a consulta maior trouxe', () => {
    const docs = [
      tx('soon', { description: 'Amanhã', dueDate: new Date('2026-12-29T12:00:00Z'), isPaid: false }),
      tx('later', { description: 'Daqui a 5 dias', dueDate: new Date('2027-01-02T12:00:00Z'), isPaid: false }),
    ];
    const byUser = buildBillsByUser(docs, names);
    expect(billsInWindow(byUser, 'u1', TODAY, 1).map((b) => b.description)).toEqual(['Amanhã']);
    expect(billsInWindow(byUser, 'u1', TODAY, 7)).toHaveLength(2);
  });
});
