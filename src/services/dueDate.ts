import { addMonths, isBefore, startOfDay, subDays } from 'date-fns';

/**
 * Calcula o vencimento da fatura em que uma compra no crédito cai,
 * a partir do dia de fechamento e do dia de vencimento do cartão.
 *
 * Regra (mesma usada historicamente no App.tsx; a API v1 tem uma variante
 * em UTC em `api/v1.ts`):
 * - Procura o primeiro vencimento cujo fechamento ainda não passou em
 *   relação à data da compra (compra no dia do fechamento já entra na
 *   fatura seguinte).
 * - Se o dia de fechamento é maior que o dia de vencimento, o fechamento
 *   é no mês anterior ao vencimento.
 * - Fechamento que cai no fim de semana volta para a sexta-feira
 *   (sábado -> -1 dia, domingo -> -2 dias).
 */
export function calculateDueDate(purchaseDate: Date, closingDay: number, dueDay: number): Date {
  const purchase = startOfDay(purchaseDate);

  // Começamos tentando o vencimento do mês atual
  let candidateDueDate = new Date(purchase.getFullYear(), purchase.getMonth(), dueDay);

  // Função para calcular o fechamento real de um vencimento específico
  const getClosingDate = (dDate: Date) => {
    let cDate = new Date(dDate.getFullYear(), dDate.getMonth(), closingDay);
    // Se o dia de fechamento for maior que o dia de vencimento, o fechamento é no mês anterior ao vencimento.
    if (closingDay > dDate.getDate()) {
      cDate = addMonths(cDate, -1);
    }

    // Ajuste para sexta-feira se cair no final de semana (Sábado -> -1, Domingo -> -2)
    const dayOfWeek = cDate.getDay();
    if (dayOfWeek === 6) return subDays(cDate, 1);
    if (dayOfWeek === 0) return subDays(cDate, 2);
    return cDate;
  };

  // Procuramos o primeiro vencimento cujo fechamento ainda não passou em relação à data da compra
  // Verificamos até 3 meses para garantir que encontramos o ciclo correto
  for (let i = 0; i < 3; i++) {
    const closing = getClosingDate(candidateDueDate);
    // Se a compra for ANTES do fechamento, pertence a esta fatura
    if (isBefore(purchase, startOfDay(closing))) {
      return startOfDay(candidateDueDate);
    }
    candidateDueDate = addMonths(candidateDueDate, 1);
  }

  return startOfDay(candidateDueDate);
}
