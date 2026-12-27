/**
 * Fluxo de caixa diário: realizado x previsto.
 *
 * Realizado (até hoje): saldo como o app já calculava — pagos/recebidos na
 * data efetiva (paidAt), transferências e pagamentos de fatura na data em
 * que saíram/entraram, crédito só no vencimento da fatura, débito aberto
 * fora.
 *
 * Previsto (de hoje em diante): parte do realizado de hoje e soma os
 * eventos futuros até cada dia:
 * - débito/receita em aberto (isPaid === false) no vencimento
 *   (dueDate se houver, senão date); aberto vencido entra logo após hoje;
 * - legado futuro sem isPaid na própria data (ex.: Mensal AP);
 * - fatura de crédito no dueDate. O evento bruto é o total da fatura,
 *   mas o efeito líquido é o RESTANTE: o pagamento já registrado entrou
 *   como receita na conta do cartão (perna da transferência) no
 *   realizado, então total − já pago = restante. Subtrair só o restante
 *   no vencimento contaria o pagamento a favor duas vezes; subtrair o
 *   total sem a perna de entrada contaria o pagamento duas vezes contra.
 *   Fatura totalmente paga: efeito líquido zero no vencimento.
 *
 * Mês passado: só realizado. Mês futuro: só previsto, partindo do
 * realizado de hoje projetado até lá (eventos entre hoje e o dia).
 */
import { effectiveBalanceDate, isOpen, toDateValue, type PaidStatusTx } from './paidStatus';

export interface CashFlowAccount {
  id: string;
  initialBalance?: number | null;
  initialBalanceDate?: unknown;
}

export interface CashFlowTx extends PaidStatusTx {
  accountId: string;
  amount: number;
}

export interface CashFlowPoint {
  date: string;
  realized: number | null;
  forecast: number | null;
  isToday: boolean;
}

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function signedAmount(tx: CashFlowTx): number {
  const amount = Number(tx.amount) || 0;
  return tx.type === 'income' ? amount : -amount;
}

/**
 * Dinheiro tem 2 casas: sem arredondar, a soma em ponto flutuante de uma
 * conta zerada vira algo como 1e-13 (ou -5e-13) e o eixo do gráfico abre
 * um domínio microscópico em volta do zero, com a linha fora do lugar.
 */
function roundMoney(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** Data em que o lançamento entra no previsto (aberto: vencimento). */
function forecastEventDate(tx: CashFlowTx): Date | null {
  if (isOpen(tx)) {
    return toDateValue(tx.dueDate) ?? toDateValue(tx.date);
  }
  return effectiveBalanceDate(tx);
}

export function buildCashFlowSeries(input: {
  accounts: CashFlowAccount[];
  transactions: CashFlowTx[];
  /** Qualquer dia do mês filtrado. */
  filterMonth: Date;
  selectedAccountId: string;
  today?: Date;
}): CashFlowPoint[] {
  const today = startOfDay(input.today ?? new Date());
  const monthStart = new Date(input.filterMonth.getFullYear(), input.filterMonth.getMonth(), 1);
  const monthEnd = new Date(input.filterMonth.getFullYear(), input.filterMonth.getMonth() + 1, 0);

  const accounts = input.accounts.filter(
    (acc) => input.selectedAccountId === 'all' || acc.id === input.selectedAccountId
  );
  const accountIds = new Set(accounts.map((a) => a.id));
  const txs = input.transactions.filter((tx) => accountIds.has(tx.accountId));

  const initialOf = (acc: CashFlowAccount): { date: Date; amount: number } => {
    const parsed = toDateValue(acc.initialBalanceDate);
    return { date: parsed ? startOfDay(parsed) : new Date(0), amount: Number(acc.initialBalance) || 0 };
  };
  const initials = new Map(accounts.map((acc) => [acc.id, initialOf(acc)]));

  /** Evento válido: conta existe e não é anterior ao saldo inicial dela. */
  const eventValid = (tx: CashFlowTx, event: Date): boolean => {
    const initial = initials.get(tx.accountId);
    return !!initial && startOfDay(event) >= initial.date;
  };

  /** Saldo realizado num dia (mesma regra do gráfico antigo). */
  const realizedAt = (day: Date): number => {
    let total = 0;
    for (const acc of accounts) {
      const initial = initials.get(acc.id)!;
      if (day < initial.date) continue;
      total += initial.amount;
    }
    for (const tx of txs) {
      const event = effectiveBalanceDate(tx);
      if (!event || startOfDay(event) > day) continue;
      if (!eventValid(tx, event)) continue;
      total += signedAmount(tx);
    }
    return roundMoney(total);
  };

  const realizedToday = realizedAt(today);

  /** Previsto num dia >= hoje: realizado de hoje + eventos futuros. */
  const forecastAt = (day: Date): number => {
    let total = realizedToday;
    // Saldos iniciais de contas que "nascem" depois de hoje.
    for (const acc of accounts) {
      const initial = initials.get(acc.id)!;
      if (initial.date > today && initial.date <= day) total += initial.amount;
    }
    for (const tx of txs) {
      const event = forecastEventDate(tx);
      if (!event) continue;
      const eventDay = startOfDay(event);
      if (eventDay > day) continue;
      if (!eventValid(tx, event)) continue;
      if (eventDay > today) {
        total += signedAmount(tx);
      } else if (isOpen(tx) && day > today) {
        // Aberto vencido (ou vencendo hoje): não está no realizado,
        // entra no previsto logo após o ponto de hoje.
        total += signedAmount(tx);
      }
    }
    return roundMoney(total);
  };

  const points: CashFlowPoint[] = [];
  for (let day = new Date(monthStart); day <= monthEnd; day.setDate(day.getDate() + 1)) {
    const current = startOfDay(day);
    const pad = (n: number) => String(n).padStart(2, '0');
    points.push({
      date: `${pad(current.getDate())}/${pad(current.getMonth() + 1)}`,
      realized: current <= today ? realizedAt(current) : null,
      forecast: current >= today ? forecastAt(current) : null,
      isToday: current.getTime() === today.getTime(),
    });
  }
  return points;
}
