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
- **Primeira vez / legado**: sem cache ou cache v1 (sem cursor) ⇒
  sincronização completa; o cursor nasce dela e o listener troca para
  watermark na mesma sessão. Se a reconciliação não acha nenhum
  documento com `updatedAt` são (só legados, ou coleção vazia), não há
  cursor para nascer: persiste a marca `cursorlessReconciled` e as
  aberturas seguintes ouvem watermark desde o epoch (`updatedAt > 0`)
  com a reconciliação em dia — legado já cacheado não força sync
  completa a cada abertura. Documentos legados sem `updatedAt` já
  cacheados continuam válidos: toda escrita atual carimba `updatedAt`
  com relógio do Firestore (app com `serverTimestamp()`, API v1 com
  `FieldValue.serverTimestamp()` — nunca `Timestamp.now()` da lambda),
  então alteração/exclusão futura deles entra pelo watermark-epoch e
  avança o cursor de verdade.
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
- Coleção sem nenhum `updatedAt` (só legados ou vazia) não gera
  cursor: depois da primeira reconciliação completa ela fica em
  watermark-epoch (`cursorlessReconciled`) até a reconciliação
  periódica de 7 dias ou um documento ganhar `updatedAt`. Legado
  alterado/apagado sem `updatedAt` por cliente antigo só aparece
  nessa reconciliação, como nos demais casos.
- Escrita feita offline e app fechado antes da confirmação: o item
  pode sumir da tela ao reabrir offline e voltar quando a fila do
  Firestore confirmar no servidor (o cache local não guarda timestamp
  estimado).

## Preview isolado (projeto Firebase próprio, ex.: `vidi-preview`)

Objetivo: testar PR no preview sem gastar cota nem tocar dado de
produção. Cliente, auth e Firestore do preview são de um projeto
Firebase separado; o servidor nunca usa sessão desse projeto para ler
ou gravar no Firestore de produção.

### 1. Projeto de preview (uma vez)

1. Criar o projeto Firebase de preview (ex.: `vidi-preview`) e um app
   Web nele; anotar a config (apiKey, authDomain, projectId,
   storageBucket, messagingSenderId, appId).
2. Authentication: habilitar **só o provedor Google** (não habilitar
   e-mail/senha nem anônimo — identidade no servidor é por e-mail
   verificado) e adicionar os domínios autorizados do preview (o
   domínio fixo de preview e `localhost`).
3. Firestore: criar o banco `(default)`, publicar as mesmas
   `firestore.rules` e os índices de `firestore.indexes.json` **nesse
   projeto** e aguardar os índices ficarem prontos.
4. Criar `allowed_users/<email>` para cada pessoa que vai testar
   (o admin também pode entrar sem o documento, mas o e-mail precisa
   estar verificado — login Google já vem verificado). Semear só dado
   de teste; nunca copiar dado real de produção para cá sem pensar.

### 2. Variáveis na Vercel (escopo Preview, nunca Production)

Definir **todas** as sete `VITE_FIREBASE_*` (ver `.env.example`),
incluindo `VITE_FIREBASE_FIRESTORE_DATABASE_ID=(default)`. O override
é tudo-ou-nada (`src/firebase.ts`): faltando qualquer uma, o app de
preview não sobe e a tela de erro lista os nomes faltantes — de
propósito, para nunca misturar auth de um projeto com banco de outro.
Depois de mudar variável, redeploy do preview.

### 3. O que funciona em cada modo

**Modo leve (só as `VITE_FIREBASE_*`; service account segue a de
produção):**

- App (auth + Firestore direto do cliente): tudo no projeto de
  preview, cota e dados separados.
- `/api/history` e `/api/tesouro` (read-only, dados de mercado):
  aceitam a sessão do preview. A whitelist é lida no Firestore de
  preview via REST com o próprio token; admin e qualquer sessão de
  outro projeto exigem `email_verified`.
- `/api/v1`: **bloqueada** com `503 cross-project-blocked` enquanto o
  projeto da sessão diferir do projeto da service account — vale para
  sessão do preview e para chave de API de produção usada contra a URL
  de preview. Nada lê nem escreve no Firestore de produção por aqui.
- Cache CVM (`fundQuotaCache`): **desligado** nesse estado; cotas vêm
  de memória do processo + download da CVM, sem ler/gravar o cache de
  produção. Efeito colateral aceito: lambda fria baixa o ZIP da CVM de
  novo.
- `/api/send-reminders` e `/api/snooze`: **bloqueados** com
  `503 cross-project-blocked` nesse estado, antes de tocar o
  Firestore ou enviar push. Eles não têm sessão (cron/segredo e link
  assinado), então a guarda é pelo env do deploy: cron ou link de
  snooze acionado na URL de preview não lê/grava dado nem manda push
  de produção. O cron em produção, sem env divergente, segue normal.

**Isolamento completo (v1 e cache CVM também no preview):**

1. Criar uma service account **no projeto de preview**.
2. Na Vercel, **só no escopo Preview**, sobrescrever
   `FIREBASE_SERVICE_ACCOUNT` com o JSON dela e
   `FIRESTORE_DATABASE_ID=(default)`. Production mantém os valores de
   produção (variável com escopos diferentes por ambiente).
3. Conferir que o `project_id` dessa service account é igual a
   `VITE_FIREBASE_PROJECT_ID`. Se divergir, v1, send-reminders,
   snooze e cache CVM voltam a bloquear (fail-closed) em vez de vazar
   para o outro projeto.
4. Nesse modo, `/api/v1` opera sobre o banco de preview (inclusive
   `apiKeys` próprias do preview), o cache CVM grava no preview e
   `send-reminders`/`snooze` operam só sobre o banco de preview.

Não definir `FIREBASE_PROJECT_ID` salvo necessidade. Se definir, tem
de ser o **mesmo** projeto de `VITE_FIREBASE_PROJECT_ID`: divergência
entre as duas é erro de configuração e falha fechado com
`500 server-misconfigured` (mensagem nomeando as variáveis) em
sessão, v1, send-reminders e snooze — não vale "precedência" de uma
sobre a outra. Divergir só da service account (as duas iguais entre
si, diferentes dela) é o estado cross-project acima: sessão
read-only de mercado funciona, o resto bloqueia com 503.

### 4. Verificação depois do setup

- Login no preview mostra só dado de teste (contas/carteira do
  projeto de preview), e o console do Firebase de produção não ganha
  leitura/escrita do teste.
- Modo leve: `GET /api/v1/me` com o token do preview responde
  `503 cross-project-blocked`; gráficos (`/api/history`) e cota de
  fundo (`/api/fund-quote`) funcionam. `POST /api/send-reminders`
  (com o segredo do cron) e `POST /api/snooze` (link assinado) na URL
  de preview também respondem `503 cross-project-blocked`.
- Isolamento completo: `GET /api/v1/me` com o token do preview
  responde 200 e uma escrita de teste aparece só no console do
  projeto de preview.
- Produção sem as `VITE_FIREBASE_*`: comportamento inalterado (config
  versionada, v1 e cache CVM normais).
