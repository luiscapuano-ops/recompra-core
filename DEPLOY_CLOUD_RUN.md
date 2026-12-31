# Deploy no Google Cloud Run — `recompra-core` (Etapa 4)

Guia de build, configuração de variáveis e validação pós-deploy no projeto **`zinc-shard-226315`**.

## 1. Pré-requisitos no GCP (`zinc-shard-226315`)

- APIs habilitadas: `run.googleapis.com`, `cloudbuild.googleapis.com`, `artifactregistry.googleapis.com`, `secretmanager.googleapis.com` e `firestore.googleapis.com`.
- Conta de serviço do Cloud Run (ex.: `recompra-core-sa@zinc-shard-226315.iam.gserviceaccount.com`) com papel mínimo de acesso ao Firestore:
  - `roles/datastore.user` (leitura e escrita nas coleções da base `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`).
- Em produção no Cloud Run, **não defina `FIREBASE_SERVICE_ACCOUNT_KEY`**: o SDK usa **Application Default Credentials (ADC)** automaticamente.

## 2. Criar o segredo `RECOMPRA_API_TOKEN` no Secret Manager

```bash
printf '%s' 'SEU_TOKEN_FORTE_AQUI' | gcloud secrets create recompra-api-token \
  --project=zinc-shard-226315 \
  --data-file=-
```

Conceda leitura do segredo (`roles/secretmanager.secretAccessor`) à conta de serviço do Cloud Run.

## 3. Deploy direto via Dockerfile no Cloud Run

```bash
gcloud run deploy recompra-core \
  --project=zinc-shard-226315 \
  --region=southamerica-east1 \
  --source=. \
  --port=3000 \
  --set-env-vars="NODE_ENV=production,FIREBASE_PROJECT_ID=zinc-shard-226315,FIREBASE_DATABASE_ID=ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318" \
  --set-secrets="RECOMPRA_API_TOKEN=recompra-api-token:latest" \
  --no-allow-unauthenticated
```

> Observação: o Cloud Run injeta automaticamente a variável `PORT` em runtime e o `server.ts` escuta em `0.0.0.0:${PORT}` (padrão `3000`).

## 4. Variáveis de ambiente em produção

| Variável | Valor em Produção | Descrição |
| --- | --- | --- |
| `NODE_ENV` | `production` | Ativa o modo de produção do Express servindo `/api/v1/*` e `dist/`. |
| `PORT` | `3000` (ou injetada pelo Cloud Run) | Porta HTTP do container. |
| `FIREBASE_PROJECT_ID` | `zinc-shard-226315` | Projeto Firebase/GCP alvo. |
| `FIREBASE_DATABASE_ID` | `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318` | Base Firestore Native padrão do `recompra-core`. |
| `RECOMPRA_API_TOKEN` | Secret Manager | Token Bearer exigido em rotas administrativas e `POST /api/v1/reprocess` quando `dry_run !== true`. |
| `PIPELINE_INTERNAL_TOKEN` | Secret Manager | Token interno oficial (header `X-Internal-Pipeline-Token`) para jobs de Cloud Scheduler em `/api/internal/pipeline/*` (fallback para `CRON_SECRET`). |
| `CRON_SECRET` | Secret Manager | Segredo compartilhado (header `X-Cron-Secret`) para disparos em `/api/cron/*` e fallback de `PIPELINE_INTERNAL_TOKEN`. |
| `RECOMPRA_ALLOWED_ORIGINS` | Lista separada por vírgula | Origens CORS autorizadas (ex.: Recompra Mobile e Console Admin). Substitui a variável legada `CORS_ALLOWED_ORIGINS`. |
| `ADMIN_SESSION_SECRET` | Secret Manager (opcional) | Segredo HMAC para cookies HttpOnly de sessão RBAC do Console Admin (vazio = deriva de `RECOMPRA_API_TOKEN`). |
| `RETAILER_PROXY_URL` | Secret Manager (opcional) | URL HTTPS/HTTP do proxy residencial brasileiro usado **apenas em fallback** quando um varejista ou a SEFAZ-SP retorna WAF `403`/`429`/CAPTCHA. Vazio = desativado (custo `$0`, nunca bloqueia o boot). |
| `RETAILER_PROXY_MODE` | `fallback_only` (padrão) | Garante que o tráfego normal saia sempre direto do Cloud Run (`southamerica-east1`) e só acione o proxy quando houver bloqueio WAF/circuit breaker. |
| `RETAILER_PROXY_DAILY_MAX_CALLS` | `300` (opcional) | Teto diário rígido de chamadas via proxy fallback para controle absoluto de custo/banda. |

> Na inicialização, `validateOperationalEnvConfig()` bloqueia qualquer uso acidental de `FIREBASE_DATABASE_ID=(default)` e registra avisos claros caso `PIPELINE_INTERNAL_TOKEN`, `RECOMPRA_ALLOWED_ORIGINS` ou variáveis legadas desalinhadas sejam detectados em produção.

## 5. Validação via Smoke Test (`dry_run: true`)

Sem gravar dados no Firestore:

- **Offline / CI local** (sobe servidor efêmero em memória automaticamente):
  ```bash
  npm run smoke:etapa4
  ```
- **Contra uma instância ativa (local ou Cloud Run)**:
  ```bash
  SMOKE_BASE_URL="https://SEU-SERVICO.run.app" npm run smoke:etapa4
  ```

## 6. Agendamento periódico via Cloud Scheduler (Etapa 5)

Para reprocessar compras e recalcular urgências automaticamente sem duplicar gravações:

1. Habilite a API do Cloud Scheduler no projeto `zinc-shard-226315`:
   ```bash
   gcloud services enable cloudscheduler.googleapis.com --project=zinc-shard-226315
   ```
2. Crie uma conta de serviço dedicada ao agendador com papel `roles/run.invoker` no serviço `recompra-core` (para invocar o Cloud Run privado via OIDC).
3. Crie o job diário apontando para `POST /api/v1/reprocess`, informando um `idempotency_key` determinístico por janela/rotina e o cabeçalho `Authorization: Bearer <RECOMPRA_API_TOKEN>` (buscando o valor do Secret Manager no momento da configuração — nunca faça commit do token):
   ```bash
   RECOMPRA_TOKEN="$(gcloud secrets versions access latest --secret=recompra-api-token --project=zinc-shard-226315)"

   gcloud scheduler jobs create http recompra-core-reprocess-diario \
     --project=zinc-shard-226315 \
     --location=southamerica-east1 \
     --schedule="0 6 * * *" \
     --time-zone="America/Sao_Paulo" \
     --uri="https://SEU-SERVICO.run.app/api/v1/reprocess" \
     --http-method=POST \
     --headers="Content-Type=application/json,Authorization=Bearer ${RECOMPRA_TOKEN}" \
     --message-body='{"dry_run":false,"limit":200,"target_market":"carrefour","idempotency_key":"scheduler_diario_recompra"}' \
     --attempt-deadline=180s \
     --max-retry-attempts=3
   ```

> **Boas práticas de idempotência**:
> - Para execuções únicas por dia (ex.: via Cloud Workflows ou trigger que gera a data corrente `YYYY-MM-DD`), utilize `idempotency_key` no formato `scheduler_2026_11_28`. Assim, qualquer retentativa automática do Cloud Scheduler dentro do mesmo dia recebe `idempotent_replay: true` sem reescrever o Firestore.
> - Para testar o agendamento sem gravar dados, dispare inicialmente com `"dry_run": true` e valide a resposta HTTP `200` nos logs do Cloud Run.

## 7. Blindagem Zero-Touch sob Cloud Run Scale-to-Zero (Cloud Scheduler)

Para garantir 100% de operação autônoma mesmo quando o Cloud Run escala para zero instâncias (quando `setInterval` em memória fica inativo), provisione os 3 jobs abaixo no projeto `zinc-shard-226315` usando o token interno unificado (`PIPELINE_INTERNAL_TOKEN` ou fallback `CRON_SECRET`):

```bash
PIPELINE_SECRET="$(gcloud secrets versions access latest --secret=recompra-pipeline-internal-token --project=zinc-shard-226315)"
SERVICE_URL="https://SEU-SERVICO.run.app"

# 1) Dreno da fila pipeline_jobs (enriquecimento pós-nota, retry exponencial NFC-e 5m/15m/60m, curadoria e safety net)
gcloud scheduler jobs create http recompra-core-drain-queue \
  --project=zinc-shard-226315 \
  --location=southamerica-east1 \
  --schedule="*/2 * * * *" \
  --time-zone="America/Sao_Paulo" \
  --uri="${SERVICE_URL}/api/internal/pipeline/drain-queue" \
  --http-method=POST \
  --headers="Content-Type=application/json,X-Internal-Pipeline-Token=${PIPELINE_SECRET}" \
  --message-body='{"limit":20,"force":false}' \
  --attempt-deadline=180s

# 2) Varredura automática da caixa nf.recompra@gmail.com (encaminhamento de notas por e-mail)
gcloud scheduler jobs create http recompra-core-poll-nf-inbox \
  --project=zinc-shard-226315 \
  --location=southamerica-east1 \
  --schedule="*/3 * * * *" \
  --time-zone="America/Sao_Paulo" \
  --uri="${SERVICE_URL}/api/internal/pipeline/poll-nf-inbox" \
  --http-method=POST \
  --headers="Content-Type=application/json,X-Internal-Pipeline-Token=${PIPELINE_SECRET}" \
  --message-body='{}' \
  --attempt-deadline=180s

# 3) Pipeline diário completo (Etapas 1..5 + Safety Net paginado + dreno final + catálogo semanal discovery_catalog)
gcloud scheduler jobs create http recompra-core-daily-pipeline \
  --project=zinc-shard-226315 \
  --location=southamerica-east1 \
  --schedule="5 4 * * *" \
  --time-zone="America/Sao_Paulo" \
  --uri="${SERVICE_URL}/api/cron/daily-pipeline" \
  --http-method=POST \
  --headers="Content-Type=application/json,X-Cron-Secret=${PIPELINE_SECRET}" \
  --message-body='{"force":false}' \
  --attempt-deadline=540s
```

