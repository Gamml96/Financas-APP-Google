import type { Category } from '../types';

// Safe localStorage wrapper to prevent SecurityError inside restricted iframes
export const safeStorage = {
  getItem: (key: string): string | null => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch (e) {
      console.warn("Storage access denied:", e);
    }
    return null;
  },
  setItem: (key: string, value: string): void => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch (e) {
      console.warn("Storage write denied:", e);
    }
  },
  removeItem: (key: string): void => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (e) {
      console.warn("Storage remove denied:", e);
    }
  }
};

export const APP_ICON = "/icon-512.png";
export const ADMIN_EMAIL = "gamml1996@gmail.com";

export const FINANCIAL_TIPS = [
  "Economizar não é sobre quanto você ganha, mas sobre quanto você não gasta com bobagens. 😉",
  "Seu 'eu do futuro' vai te agradecer por não ter comprado aquele gadget que você só usou uma vez.",
  "Cafézinho na rua é bom, mas já viu como o saldo da conta sorri quando você faz em casa?",
  "Regra de ouro: se você não pode comprar duas vezes, você não pode comprar.",
  "Dinheiro não traz felicidade, mas boletos pagos trazem uma paz inexplicável, né?",
  "Antes de comprar, pergunte-se: 'Eu preciso disso ou só estou entediado?'",
  "Investir é como plantar uma árvore. O melhor momento foi há 20 anos, o segundo melhor é agora! 🌱",
  "Cuidado com as 'pequenas' comprinhas de 10 reais. Elas são as ninjas que esvaziam sua conta.",
  "Ter um fundo de emergência é como ter um guarda-chuva: você espera não usar, mas fica feliz quando tem.",
  "O melhor investimento que você pode fazer é em você mesmo. Mas um CDB também ajuda! 📈",
  "Não compare seu capítulo 1 com o capítulo 20 de outra pessoa. Cada bolso tem sua história.",
  "Promoção só é desconto se você já ia comprar o item. Caso contrário, é gasto! 💸",
  "Organizar as finanças é o primeiro passo para realizar aquele sonho que parece impossível.",
  "Dê nome aos seus bois: cada real deve ter um destino certo no seu orçamento.",
  "A disciplina financeira é a liberdade de amanhã. Aguenta firme! 💪",
  "Pagar-se primeiro é a regra número 1. Guarde uma parte antes de começar a gastar.",
  "Sua saúde financeira é tão importante quanto sua saúde física. Cuide bem dela!",
  "Evite compras por impulso. Espere 24 horas antes de fechar o carrinho. 🛒",
  "O cartão de crédito é um aliado, não um inimigo. Use com sabedoria e pague o total!",
  "Pequenas economias hoje geram grandes conquistas amanhã. Acredite no processo.",
  "Evite ir ao supermercado com fome. Seu estômago é um péssimo consultor financeiro. 🛒",
  "Automatize seus investimentos. O que os olhos não veem, o coração (e o bolso) não sente falta.",
  "Revisar suas assinaturas mensais uma vez por semestre pode revelar gastos fantasmas que você nem usa mais.",
  "A inflação do estilo de vida é real. Se seu salário aumentar, não aumente seus gastos na mesma proporção. 🚀",
  "Comprar à vista com desconto é sempre melhor do que parcelar 'sem juros' (que muitas vezes já estão embutidos).",
  "Um orçamento não te impede de gastar, ele te dá permissão para gastar sem culpa. ✅",
  "Acompanhar seus gastos diariamente te dá o controle que você precisa para mudar seus hábitos.",
  "Não invista em algo que você não entende. O conhecimento é o melhor escudo contra perdas. 🛡️",
  "Pequenas economias geram grandes resultados a longo prazo. O poder dos juros compostos é seu melhor amigo.",
  "Ter metas claras (como uma viagem ou a casa própria) torna o ato de economizar muito mais prazeroso. ✈️",
  "O equilíbrio é a chave. Economize para o futuro, mas não esqueça de viver o presente com responsabilidade.",
  "Dívidas com juros altos (como cheque especial e rotativo) devem ser sua prioridade absoluta de quitação. ⚠️",
  "Aprenda a dizer 'não' para convites que não cabem no seu orçamento atual. Amigos de verdade vão entender.",
  "Seu extrato bancário é o reflexo das suas prioridades. O que ele diz sobre você hoje? 🤔"
];

// Types

export const DEFAULT_CATEGORIES: Category[] = [
  { id: '1', name: 'Salário', icon: 'DollarSign', color: '#10b981', type: 'income' },
  { id: '2', name: 'Alimentação', icon: 'Utensils', color: '#f59e0b', type: 'expense' },
  { id: '3', name: 'Aluguel', icon: 'Home', color: '#3b82f6', type: 'expense' },
  { id: '4', name: 'Transporte', icon: 'Car', color: '#6366f1', type: 'expense' },
  { id: '5', name: 'Entretenimento', icon: 'Tv', color: '#ec4899', type: 'expense' },
  { id: '6', name: 'Saúde', icon: 'Heart', color: '#ef4444', type: 'expense' },
  { id: '7', name: 'Compras', icon: 'ShoppingBag', color: '#8b5cf6', type: 'expense' },
  { id: '8', name: 'Outros', icon: 'MoreHorizontal', color: '#6b7280', type: 'both' },
  { id: '9', name: 'Transferência', icon: 'RefreshCcw', color: '#6366f1', type: 'both' },
];

// Error Boundary Component
