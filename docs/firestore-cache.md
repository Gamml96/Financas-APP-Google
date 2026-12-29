# Cache e leituras do Firestore (investimentos)

Motivação: a cota gratuita de leituras estourou em 29/12/2026. A tela de
investimentos ouvia duas coleções inteiras (`investments` +
`investmentOperations`); com 47 ativos e ~1.140 operações, cada abertura
cobrava ~1.187 leituras só nesses dois listeners.

## A regra dos 30 minutos (por que cache persistente sozinho não basta)

Pela documentação de billing do Firestore, listener com persistência
offline desconectado por **mais de 30 minutos** é cobrado **como uma
query nova sobre todo o conjunto de resultados** ao reconectar. Ou seja:
o cache persistente em IndexedDB (`src/firebase.ts`,
`persistentLocalCache` + `persistentMultipleTabManager`) economiza em
reconexões rápidas e dá offline, mas **não** economiza entre aberturas
espaçadas do app — o caso típico. A economia real vem de encolher o
conjunto de resultados da query: é a leitura incremental por watermark.

## Leitura incremental por watermark (`updatedAt > cursor`)

Depois da primeira sincronização completa, cada coleção é ouvida com:

```
where('userId', '==', uid) + where('updatedAt', '>', cursor) + orderBy('updatedAt')
```

- O **cursor** é o maior `updatedAt` confirmado pelo servidor (menos
  100 ms de folga, para nenhum documento gravado no mesmo instante do
  maior já visto ficar para trás), salvo por usuário/coleção no cache
  local (`src/services/investmentCache.ts`, payload v2 com itens +
  cursor + data da última reconciliação).
- Reabrir cobra só os documentos alterados desde o cursor (mínimo de
  1 leitura por query vazia; são 2 queries). Query com um único campo
  de intervalo não paga entradas de índice à parte.
- **Primeira vez / legado**: sem cache, cache v1 (sem cursor) ou nenhum
  documento com `updatedAt` ⇒ sincronização completa; o cursor nasce
  dela e o listener troca para watermark na mesma sessão. Documentos
  legados sem `updatedAt` já cacheados continuam válidos: toda escrita
  atual carimba `updatedAt` (app com `serverTimestamp()`, API v1 com
  relógio do servidor), então alteração/exclusão futura deles entra
  pelo watermark.
- **Deleções são tombstone**: excluir grava `deletedAt` +
  `updatedAt: serverTimestamp()` em vez de apagar (app e API v1). A
  exclusão feita em outro aparelho/API entra pelo watermark e remove o
  item da tela/cache. Para a API, documento excluído responde 404 e
  some das listas, como antes.
- **Reconciliação completa periódica e manual** (rede de segurança
  para cliente antigo que apaga de verdade ou grava sem `updatedAt`):
  automática quando a última passa de 7 dias, e pelo botão
  **"Sincronizar tudo"** na tela. É o listener sem watermark; o
  conjunto autoritativo do servidor substitui o cache.

### ⚠️ Deploy do índice composto (obrigatório para o watermark)

A query `userId ==` + `updatedAt >` exige índice composto, declarado em
[`firestore.indexes.json`](../firestore.indexes.json) para
`investments` e `investmentOperations` (`userId` ASC, `updatedAt` ASC).
Publicar com a Firebase CLI (`firebase deploy --only firestore:indexes`)
ou pelo console, **antes ou junto** do deploy do app, e aguardar o
índice ficar pronto. Sem ele, o app não quebra: o erro
`failed-precondition` de índice é detectado, a tela cai para
sincronização completa temporária e mostra aviso pedindo a publicação
do índice — mas volta a cobrar a coleção inteira a cada abertura até o
índice existir. As rules ganharam `deletedAt` opcional nos validadores
de investimento/operação (`firestore.rules`); publicar junto. (Mesmo
sem as rules novas o tombstone passa, pois os validadores não têm
`hasOnly`, mas o certo é publicar.)

## Cache local (localStorage) e sincronização

- Hidrata a tela instantaneamente e mantém a carteira visível, com
  aviso de possível desatualização, se o listener falhar (ex.: cota
  `resource-exhausted`). Sozinho, **não** reduz leitura cobrada.
- `includeMetadataChanges: true`: a virada cache→servidor e a
  confirmação de escrita pendente chegam como snapshot metadata-only.
  Ela confirma a sincronização, mas **não persiste** se nada mudou de
  fato (itens/cursor/reconciliação iguais).
- `savedAt` por coleção só avança com snapshot do servidor sem escrita
  pendente; snapshot só do IndexedDB nunca avança nem persiste.
  Escrita local pendente (timestamp estimado) não é persistida: a
  confirmação chega pelo metadata change e aí sim grava.
- Persistência com debounce de 400 ms (importação B3 gera rajada) e
  flush no `pagehide` e na desmontagem.
- Falha ao persistir (storage cheio ou tetos — 3 MB por coleção,
  4 MB total) **remove o cache velho** da coleção: cursor antigo com
  itens antigos faria a próxima abertura confiar num watermark que já
  não corresponde aos dados. Sem cache, a próxima abertura sincroniza
  completo.
- Hidratação valida a forma de cada item (dono, tipo, números, datas,
  ids únicos, sem tombstone): qualquer item inválido descarta a
  coleção inteira — cache parcial com watermark esconderia para sempre
  o documento que falta.
- Máquina de estados por coleção (`syncing`/`synced`/`error` com
  `errorKind` cota/offline/índice/outro): erro mantém o cache na tela
  com aviso; confirmação do servidor limpa. Indicador
  "Sincronizando com o servidor…" / "Sincronizado" no cabeçalho.
- **Escrita destrutiva/importação** (excluir operação/ativo, aprovar
  importação B3) só prossegue após a confirmação do servidor nas duas
  coleções, ou com confirmação explícita do usuário no aviso de que a
  tela pode estar mostrando a cópia local desatualizada.
- `key={user.uid}` na `InvestmentsView`: troca de usuário remonta a
  tela, sem vazar estado/cache entre contas.

## Logout limpa os dados locais

Sair da conta apaga, neste aparelho: o cache local de investimentos
(localStorage, com flag que vence o flush de desmontagem desta e de
outras abas) e o IndexedDB do Firestore (`terminate()` +
`clearIndexedDbPersistence()` + reload, pois `terminate` torna o `db`
inutilizável). Escritas offline na fila são aguardadas por até 1,5 s;
o que não confirmou é descartado com o cache. Se outra aba estiver
aberta, a limpeza do IndexedDB pode falhar (`failed-precondition`); o
reload acontece mesmo assim e a cópia da outra aba só some quando ela
também sair/fechar. Próximo login neste aparelho = sincronização
completa de novo (custo de uma abertura cheia).

## Simulação de leituras (modelo de billing, não medição)

Carteira atual, 30 aberturas espaçadas (>30 min), 3 documentos
alterados entre aberturas, sem reconciliação no período
(`simulateInvestmentListenerReads`, coberto em
`tests/investmentCache.test.ts`):

| Cenário | Leituras |
| --- | ---: |
| Query inteira a cada abertura (30 × 1.187) | 35.610 |
| Só cache persistente, desconexão >30 min | 35.610 (não economiza) |
| Só cache persistente, reconexão ≤30 min | 1.274 |
| **Watermark** (1.187 + 29 × (3+1)) | **1.303** |

Com zero alterações, o watermark cobra o mínimo de 1 leitura por query:
1.187 + 29 × 2 = 1.245. Reconciliações completas entram na conta:
~1 por semana em aberturas diárias soma 4 × 1.187 no mês
(1.187 + 4×1.187 + 25×4 = 6.035 no cenário acima) — ainda ~83% abaixo
da query inteira, e é o preço da rede de segurança contra escrita sem
`updatedAt`/delete físico de cliente antigo.

## Limitações honestas

- É simulação pelo modelo de billing, não medição em produção. O valor
  real depende de o cache local sobreviver (limpeza do navegador, modo
  privado, troca de aparelho/navegador, logout = abertura completa de
  novo) e de outros listeners do app (transações, contas etc. no
  `App.tsx`), que ganham o cache persistente mas não têm watermark.
- Tombstones acumulam documentos excluídos no Firestore (contam
  armazenamento e entram na reconciliação completa). Sem rotina de
  expurgo por ora; se um dia pesarem, expurgar tombstone antigo exige
  garantir que todos os aparelhos já passaram o cursor por ele.
- Escrita de cliente antigo sem `updatedAt`, ou com relógio do aparelho
  muito atrasado gravando `updatedAt` no passado, só aparece na
  reconciliação completa (≤7 dias ou manual). Escritas atuais usam
  relógio do servidor.
- Documento legado sem nenhum `updatedAt` na coleção inteira (ex.:
  carteira vazia) não gera cursor: toda abertura é completa — barata
  enquanto a coleção for vazia/pequena.
- Escrita feita offline e app fechado antes da confirmação: o item
  pode sumir da tela ao reabrir offline e voltar quando a fila do
  Firestore confirmar no servidor (o cache local não guarda timestamp
  estimado).
