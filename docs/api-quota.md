# Orçamento de cota da API v1 (servidor)

Como a API evita gastar a cota gratuita do Firestore com a própria
infraestrutura: autenticação, rate limit, varreduras, idempotência e
tombstones. Código: `api/v1.ts`, `api/_lib/apiQuota.ts`,
`api/_lib/sessionAuth.ts`, `scripts/purge-tombstones.mjs`.

## Autenticação e rate limit sem escrita por requisição

Antes, cada requisição com chave de API fazia **1 leitura + 1 transação
de escrita** em `apiKeys` (contador `rlStart/rlCount` + `lastUsedAt`).
Agora:

- A ficha da chave (uid, escopos, limite, salt/hash, metadados) fica em
  **cache de memória por 30 s** (`AUTH_CACHE_TTL_MS`). Dentro do TTL,
  autenticar custa **0 leituras e 0 escritas** no Firestore. O segredo
  continua conferido por scrypt a cada chamada, contra o hash
  cacheado; segredo errado não envenena o cache.
- Chave inexistente/revogada tem cache negativo de 10 s, para martelar
  a API com chave inválida não virar leitura por tentativa.
- O **rate limit é local**: janela fixa de 1 minuto por chave, em
  memória da instância serverless, com headers `X-RateLimit-Limit`,
  `X-RateLimit-Remaining`, `X-RateLimit-Reset` em toda resposta
  autenticada (inclusive no `429`, que também traz `Retry-After`).
  Sessão do app tem teto local generoso (240/min por usuário).
- A whitelist de sessão (`allowed_users`) também cacheia o positivo
  por 5 min (single-flight por e-mail); o negativo nunca é cacheado.
- `GET /me` não relê `apiKeys`: usa os metadados do cache de auth.

### Tradeoffs assumidos (segurança)

- **Revogação não é instantânea entre instâncias.** Revogar apaga o
  cache da instância que atendeu a revogação; outra instância quente
  pode aceitar a chave por **até 30 s** (remover da whitelist de
  sessão pode levar até 5 min neste processo). O mesmo vale para
  mudança de escopo/limite. É o preço de
  não ler o Firestore a cada requisição; o TTL curto limita a janela.
  Emergência (chave vazada em uso ativo): revogue **e** faça um novo
  deploy/rotacione a service account para derrubar as instâncias
  quentes — não existe canal de invalidação entre lambdas sem voltar
  à leitura por requisição.
- **Rate limit é por instância.** Com N instâncias quentes, o teto
  efetivo pode chegar a N × `limitPerMinute`. É proteção de cota
  aproximada, não garantia global — contador global exigiria a
  escrita por requisição removida aqui. Os orçamentos por requisição
  (abaixo) são a trava dura de custo por chamada.
- **`lastUsedAt` é aproximado.** Não é mais gravado a cada uso; a API
  expõe o último uso visto pela instância que respondeu ou o valor
  legado gravado, o mais recente. Pode parecer desatualizado na tela
  de Ajustes. Campos legados `rlStart/rlCount` são ignorados.

## Orçamentos por requisição

Constantes em `API_QUOTA_BUDGETS` (`api/_lib/apiQuota.ts`). Estourar
**não** devolve resultado parcial como se fosse completo:

| Rota | Orçamento | Ao estourar |
| --- | ---: | --- |
| `GET /summary` | 5.000 leituras (1 consulta OR) | `413 quota-budget-exceeded` |
| `GET /transactions` | 2.000 varridos/página | página curta/vazia com `hasMore`+`nextCursor` (cursor avança pela varredura) |
| `GET /investments/:id/operations` | 2.000 varridos/página, 200 itens/página (máx. 500) | idem, paginar |
| Detalhe/validação de operações | 5.000 operações lidas | `413` orientando paginar/filtrar/`detail=0` |
| `GET /investments` | 1.000 ativos | `413` orientando `?type=`/expurgo |
| Contas/categorias | 1.000 | `413` |
| Renomear categoria | 2.000 varridos (só vivos reescritos) | `413` **antes** de escrever qualquer coisa |
| Editar/excluir grupo (`scope=future`) | 1.000 lançamentos | `413` antes de escrever |
| Guarda de conta/categoria em uso | 2.000 varridos p/ contar vivos | vivo achado = `409` (contagem pode vir truncada); só tombstone no orçamento = `413` |
| Dedup por `externalId` | 500 tombstones varridos | `413` (expurgar ou trocar o externalId) |
| `DELETE /investments/:id` | 2.000 operações varridas (vivos + tombstones, pré-contagem agregada) | `413` **antes** de escrever qualquer coisa (excluir operações em lotes/expurgar tombstones antes) |
| `POST /investments/operations:batch` | 5.000 leituras / 1.000 escritas (ou `quotaBudget` menor do cliente) | `413` antes do commit, sem gravar nada |
| `POST /investments/operations:batch-update` | 5.000 leituras / 450 escritas (ou `quotaBudget` menor do cliente) | `413` antes do commit, sem gravar nada |

### Lotes de operações e orçamento da tarefa

Manutenção em massa por chamadas individuais (ex.: 723 PATCHes para
vincular corretora) queimou a cota diária em 31/12/2026: cada chamada
relia ativo + operação + configurações. Os lotes resolvem:

- **Criação** (`operations:batch`): ativos via `getAll`, dedup em
  chunks `in`, configurações 1x, histórico só de venda/ajuste.
- **Atualização** (`operations:batch-update`): até 400 edições,
  ativos e operações via `getAll`, configurações 1x se houver
  `brokerId`, histórico só dos ativos com venda/ajuste entrando ou
  saindo, validação sequencial em memória e **um único writeBatch
  atômico** com precondition `lastUpdateTime` por operação. Item já
  no estado desejado é `unchanged` e não escreve (repetir o lote é
  seguro mesmo sem `Idempotency-Key`).
- **`quotaBudget` no corpo** (`maxEstimatedReads`/`maxEstimatedWrites`):
  orçamento da tarefa, menor ou igual ao teto da rota. A estimativa
  prévia aborta `413 quota-budget-exceeded` antes de qualquer leitura;
  o histórico do lote de atualização carrega com o orçamento restante
  como teto; e a estimativa final é conferida antes do commit.
  Resposta traz `usage` + saldo estimado do orçamento, para o agente
  fatiar o próximo lote sem reler a carteira inteira.

Respostas de leitura cara trazem `usage: { estimatedReads,
estimatedWrites, readBudget? }` e a rota loga `vidi_api_usage` sem
dado pessoal. Não há orçamento diário global: ele exigiria contador
compartilhado com escrita por requisição. A combinação é rate limit
local + teto por chamada.

## Summary e listagens (varreduras residuais)

- `GET /summary` não varre mais 4 meses: é 1 consulta `Filter.or`
  com as 3 condições do mês — `date` no mês, `dueDate` no mês e
  pagamentos de fatura vinculados (`category=Transferência` +
  `invoiceDueDate` no mês, qualquer data de pagamento: pagar em
  fevereiro a fatura de janeiro conta como paga no resumo de
  janeiro). Cada documento volta uma única vez (antes, lançamento
  com `date` e `dueDate` no mês era lido em duplicidade nas
  consultas separadas). `truncated` segue na resposta por
  compatibilidade, sempre `false`; estouro é `413`.
- `GET /transactions` empurra um filtro para o Firestore
  (`accountId`, ou `type`, ou faixa de `dueDate`) e aplica o resto em
  memória dentro do orçamento da página. O cursor guarda a **posição
  da varredura**: vão grande sem casamento não prende mais a
  paginação nem relê o mesmo trecho. Página vazia com
  `hasMore: true` significa "continue".
- `GET /investments/:id/operations` pagina por `(date, id)`, padrão
  200. Antes devolvia o histórico inteiro sem teto.
- `GET /keys` pagina por `(createdAt, id)` (padrão/máx. 100) sem
  projetar salt/hash; criar chave conta ativas por agregação.
- `PATCH/DELETE` de operação e `PATCH` de investimento aceitam
  `?detail=0` para não reler o histórico do ativo só para montar a
  resposta (padrão continua com detalhe).
- Sem segunda varredura: favoritar conta reaproveita a lista lida;
  excluir categoria busca subcategorias por `parentId`; excluir
  investimento tombstona operações em blocos de cursor; ativo+operação
  vêm num `getAll`.

**Índices:** as consultas novas dependem dos índices compostos de
`firestore.indexes.json`. Publique os índices e espere a construção
terminar **antes** de subir o código, senão as rotas respondem erro
de índice ausente (`FAILED_PRECONDITION`).

## Idempotência com TTL de verdade

- Registro em `apiIdempotency` com `expiresAt`: concluído vale 24 h;
  reserva em andamento tem **lease de 2 min** (maior que o
  `maxDuration` de 45 s). Requisição que cai no meio não trava mais a
  chave para sempre: vencido o lease, outra requisição toma a reserva
  com precondition no `updateTime` (corrida vira `409`, não duplicata).
- A chave é escopada por rota (`POST /transactions`,
  `POST /investments`, `POST /investments/:id/operations`,
  `POST /investments/operations:batch`) e guarda a impressão
  (hash canônico) do corpo: mesma chave com corpo diferente dentro da
  validade é `409 idempotency-key-reuse`, não replay errado.
- `complete`/`release` só mexem na própria reserva (precondition):
  conclusão tardia após perder o lease não sobrescreve a reserva de
  outra requisição.
- **Expurgo:** ative a política TTL do Firestore no campo `expiresAt`
  da coleção `apiIdempotency` para o banco apagar vencidos sozinho,
  ex.: `gcloud firestore fields ttls update expiresAt
  --collection-group=apiIdempotency --enable-ttl` (confirme projeto e
  banco nomeado). Sem a política, registro vencido é sobrescrito na
  reutilização da chave e o script de expurgo abaixo limpa o resto.

## Transações: carimbo, tombstone e delta do resumo

Toda escrita de transação da API (criar/editar/excluir, grupo/futuras,
vínculo de fatura, pago/aberta, renomear categoria) passa pelo mesmo
caminho do cliente (`api/_lib/transactionWrites.ts`): `updatedAt` de
`serverTimestamp()`, exclusão como tombstone (`deletedAt` +
`updatedAt`, nunca delete físico) e delta do documento resumo
(`userSummaries/{uid}`, motor compartilhado `api/_lib/userSummary.ts`)
no **mesmo batch** (lotes de 399 + resumo), com `revision + 1`.
Conta criada/editada (saldo inicial)/excluída atualiza a entrada
`accounts.{id}` do resumo no mesmo batch. Custo extra: 1 leitura do
resumo por escrita com delta não-vazio (para não criar resumo parcial
quando ele ainda não existe — aí o delta é pulado e a reconciliação
do cliente constrói do conjunto completo) + 1 escrita do resumo por
lote. Edição sem efeito no resumo (ex.: só descrição) não lê nem
escreve o resumo.

Tombstone não existe para a API: fora de lista/resumo mensal/lembrete,
`404` em detalhe/edição/exclusão, ignorado na dedup por `externalId`
(excluído pode ser recriado com o mesmo id externo) e não bloqueia
excluir conta/categoria. A resposta de transação traz `updatedAt`
(estimado na escrita, real na leitura; `null` em legado).

## Expurgo seguro de tombstones

Exclusão de investimento/operação/transação é tombstone (`deletedAt`
+ `updatedAt`) para o app sincronizar por watermark. Tombstone
acumula e entra nas varreduras. Expurgo manual e conservador:

```bash
# dry-run (só conta)
FIREBASE_SERVICE_ACCOUNT=/caminho/service-account.json \
  node scripts/purge-tombstones.mjs
# apagar de verdade (faça backup antes: scripts/backup.mjs)
FIREBASE_SERVICE_ACCOUNT=/caminho/service-account.json \
  node scripts/purge-tombstones.mjs --apply --retention-days 180
```

A varredura usa o range `deletedAt > epoch AND deletedAt < corte`
(com `--uid`, índice composto `userId + deletedAt`): sem o piso no
epoch, `deletedAt < corte` incluiria todo documento vivo com
`deletedAt: null` (null vem antes de Timestamp na ordem de tipos do
Firestore) e o expurgo leria a coleção inteira a cada execução.

Travas: dry-run por padrão, **retenção mínima de 90 dias** (padrão
180), teto de exclusões por execução (padrão 1.000, máx. 5.000),
`--uid` opcional, delete com precondition no `updateTime` (documento
ressuscitado entre leitura e delete é pulado) e tombstone com
`updatedAt` recente é pulado. Também limpa `apiIdempotency` vencido.

Por que 90+ dias é seguro: aparelho que volta dentro da retenção
ainda encontra o tombstone pelo watermark e apaga localmente;
aparelho fora por mais que isso também passou da reconciliação
completa de 7 dias do app, que compara o conjunto autoritativo do
servidor e remove o que não existe mais. Recriar operação com o mesmo
`externalId` depois do expurgo cria documento novo no id
determinístico — mesmo efeito da ressurreição de tombstone atual.
Transação com o mesmo `externalId` já é recriável antes do expurgo
(a dedup ignora tombstone); o expurgo só limpa o acúmulo.

Nada expurga sozinho no caminho de requisição: rodar o script é
decisão manual (ex.: trimestral, depois do backup).
