# Backup e restore do Vidi

Scripts: `scripts/backup.mjs` (gera o backup) e `scripts/restore.mjs`
(restaura). A lógica compartilhada fica em `scripts/backup-lib.mjs` e é
coberta por `tests/backupRestore.test.ts`.

## O que entra no backup

Todos os documentos do usuário nas coleções `accounts`, `categories`,
`transactions`, `budgets`, `investments` e `investmentOperations`
(filtro `userId == uid`), mais os documentos `users/{uid}` e
`userSettings/{uid}`. Timestamps são gravados como
`{ "__vidiType": "timestamp", "value": "<ISO>" }` e voltam como
timestamp no restore.

**Fora de propósito:**

- `apiKeys` — guarda hashes das chaves de API. Restaurar ressuscitaria
  chaves revogadas. Depois de um restore, crie chaves novas em Ajustes.
- `fundQuotaCache` e `apiIdempotency` — caches descartáveis, refeitos
  pelo uso.
- `allowed_users` e `firestore.rules` — são configuração do projeto,
  não dados do usuário. As regras vivem no repositório
  (`firestore.rules`); a whitelist é gerenciada no console do Firebase.

## Gerar um backup

Requer a service account do Firebase (a mesma da API v1). Nunca commite
a credencial nem o arquivo de backup — o `.gitignore` já ignora
`backups/` e `*.backup.json`, e o script grava com permissão `0600`.

```bash
FIREBASE_SERVICE_ACCOUNT=/caminho/seguro/service-account.json \
  npm run backup -- --uid <uid>
# gera backups/vidi-backup-AAAA-MM-DD.json e imprime contagens de conferência
```

Opções: `--out <arquivo>` muda o destino; `--force` sobrescreve um
arquivo existente. `FIRESTORE_DATABASE_ID` pode ser definida se o banco
não for o padrão do app.

Guarde o backup fora da máquina de desenvolvimento (ex.: nuvem pessoal
com criptografia) e teste o restore de tempos em tempos — backup que
nunca foi restaurado é só uma esperança.

## Restaurar

O padrão é **dry-run**: valida o backup e mostra o plano (contagens,
somas de receitas/despesas, avisos) sem escrever nada.

```bash
# 1. Conferir o plano
npm run restore -- backups/vidi-backup-AAAA-MM-DD.json

# 2. (Opcional) Restaurar para arquivos locais, para inspecionar
npm run restore -- backups/vidi-backup-AAAA-MM-DD.json --local restore-output/

# 3. Escrever no Firestore (exige confirmação explícita)
FIREBASE_SERVICE_ACCOUNT=/caminho/seguro/service-account.json \
VIDI_RESTORE_CONFIRM=RESTAURAR \
  npm run restore -- backups/vidi-backup-AAAA-MM-DD.json --apply --uid <uid>
```

Regras de segurança do `--apply`:

- Exige `--uid` de destino e `VIDI_RESTORE_CONFIRM=RESTAURAR`.
- Se o uid do backup for diferente do destino, exige também
  `--allow-different-uid` (reescreve o campo `userId` e os documentos
  `users`/`userSettings` para o novo uid).
- Escreve com os ids originais usando `set()`: sobrescreve documentos
  de mesmo id, mas **não apaga** documentos que existam no Firestore e
  não estejam no backup. Para um restore "limpo", apague os dados do
  usuário antes (ou restaure em um uid novo).

## Backup legado (exportação via API)

O `restore.mjs` também aceita a pasta da exportação manual via API v1
(`accounts.json`, `categories.json`, `transactions.json`,
`investments.json`, `me.json`) — formato do backup de 25/12/2026.
Esse formato é incompleto e o restore avisa no plano:

- Campos calculados da API (P&L, valor atual, posição) são descartados.
- Contas voltam com `balance`/`initialBalance` zerados (a API não
  exporta saldos) — confira e ajuste após o restore.
- Categorias ganham ids determinísticos e ícone `Tag` (a API não
  exporta id/ícone das categorias personalizadas).
- `budgets` e `userSettings` não existem na exportação e não voltam.

Prefira sempre o backup novo (`backup.mjs`), que é fiel ao Firestore.

## Depois do restore

1. Abra o app e confira saldos, fatura atual e carteira de investimentos.
2. Crie chaves de API novas em Ajustes (as antigas não voltam).
3. Se restaurou em uid novo, confira `allowed_users` no console do
   Firebase para o e-mail conseguir entrar.
