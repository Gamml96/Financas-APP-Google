/**
 * Planejamento puro da exclusão de um ativo (cliente): teto de
 * varredura, paginação e atalho local quando sincronizado.
 *
 * Excluir ativo tombstona todas as operações dele. Antes o cliente
 * fazia um `getDocsFromServer` sem teto de TODAS as operações do
 * ativo (a API já paginava, mas também sem teto total): ativo com
 * histórico enorme = leitura/escrita sem limite numa ação só.
 *
 * Agora:
 * - teto de {@link ASSET_DELETE_OPERATION_BUDGET} documentos varridos
 *   por exclusão, com pré-contagem antes de escrever qualquer coisa
 *   (acima do teto, nada é excluído — sem metade tombstonada);
 * - varredura no servidor paginada por cursor (páginas de
 *   {@link ASSET_DELETE_PAGE_SIZE}), coletando os ids vivos antes de
 *   gravar;
 * - atalho local: com as duas coleções confirmadas pelo servidor
 *   (sincronizado), a lista local de operações É o conjunto do
 *   servidor — usar os ids locais e pular a varredura inteira (0
 *   leituras). Sem sync confirmado, vale a varredura no servidor,
 *   porque operação lançada em outro aparelho sobreviveria órfã.
 *
 * A contagem inclui tombstones porque o teto limita a VARREDURA:
 * ativo com muitas operações já excluídas pode estourar o teto mesmo
 * com poucas vivas — a saída é expurgar tombstones antigos ou
 * excluir operações vivas em lotes antes (mesma regra do rename de
 * categoria na API).
 */

/** Teto de documentos varridos (vivos + tombstones) por exclusão. */
export const ASSET_DELETE_OPERATION_BUDGET = 2_000;

/** Documentos por página da varredura no servidor / por lote. */
export const ASSET_DELETE_PAGE_SIZE = 400;

export type AssetDeletionSource = 'local' | 'server';

export interface AssetDeletionPlan {
  /** De onde vêm os ids das operações a tombstonar. */
  source: AssetDeletionSource;
  /** true quando a pré-contagem já passa do teto: não escrever nada. */
  exceedsBudget: boolean;
  budget: number;
  pageSize: number;
}

/**
 * Decide a fonte e o estouro do teto a partir da pré-contagem
 * conhecida: contagem local quando sincronizado (atalho, sem
 * leitura) ou contagem agregada do servidor quando não. Contagem
 * desconhecida (null, servidor ainda não contou) planeja a varredura
 * paginada — quem executa confere o teto página a página.
 */
export function planAssetDeletion(input: {
  /** As duas coleções estão confirmadas pelo servidor. */
  synced: boolean;
  /** Operações vivas do ativo na tela (pré-contagem local). */
  localCount: number;
  /** Pré-contagem do servidor (vivos + tombstones), se já feita. */
  serverCount?: number | null;
}): AssetDeletionPlan {
  const budget = ASSET_DELETE_OPERATION_BUDGET;
  if (input.synced) {
    return {
      source: 'local',
      exceedsBudget: input.localCount > budget,
      budget,
      pageSize: ASSET_DELETE_PAGE_SIZE,
    };
  }
  return {
    source: 'server',
    exceedsBudget:
      input.serverCount !== null &&
      input.serverCount !== undefined &&
      input.serverCount > budget,
    budget,
    pageSize: ASSET_DELETE_PAGE_SIZE,
  };
}

/**
 * Tamanho da próxima página da varredura no servidor, dado quanto já
 * foi varrido. 0 = teto atingido, não consultar mais (quem executa
 * trata página cheia no teto como estouro e aborta sem escrever).
 */
export function nextAssetDeletionPageSize(
  scanned: number,
  budget: number = ASSET_DELETE_OPERATION_BUDGET,
  pageSize: number = ASSET_DELETE_PAGE_SIZE
): number {
  const safeScanned = Number.isFinite(scanned) ? Math.max(0, Math.floor(scanned)) : 0;
  const safeBudget = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
  const safePage = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 1;
  return Math.min(safePage, Math.max(0, safeBudget - safeScanned));
}

/** Mensagem única do estouro do teto (cliente e orientação ao usuário). */
export function assetDeletionBudgetMessage(count: number): string {
  return (
    `Este investimento tem ${count} operações no servidor (incluindo já excluídas), ` +
    `acima do teto de ${ASSET_DELETE_OPERATION_BUDGET} por exclusão — nada foi excluído. ` +
    'Exclua operações em lotes ou expurgue tombstones antigos antes de excluir o investimento.'
  );
}
