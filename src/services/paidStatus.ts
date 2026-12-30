/**
 * Marcação pago/aberta no app: reexporta o motor puro compartilhado com
 * a API v1 (`api/_lib/paidStatus.ts`, mesmo padrão de derivativos) —
 * cliente e servidor decidem "aberto"/dia de efeito com o MESMO código,
 * sem cópia divergente.
 */
export * from '../../api/_lib/paidStatus';
