# Recompra Core — Arquitetura Viva

Documento de referência operacional e arquitetural do **`recompra-core`** (backend Express + Cloud Run + Firestore nativo + Console de Governança Web).

> **Segurança:** este documento lista exclusivamente nomes de variáveis de ambiente e contratos públicos/internos — nunca armazena tokens, senhas, chaves privadas ou segredos reais.

---

## 1. Visão Geral & Infraestrutura

| Componente | Detalhe |
| --- | --- |
| **Runtime** | Node.js + TypeScript (`server.ts`, Express + SPA React/Vite para o Console Admin) |
| **Hospedagem** | Google Cloud Run (porta `3000` em dev / `PORT` em produção) |
| **Projeto GCP** | `zinc-shard-226315` |
| **Banco de Dados** | Cloud Firestore nativo (`ai-studio-recompra-4aaba43e-b19b-4348-bdf6-a45fe79a0318`) |
| **IA Generativa** | `@google/genai` (modelo padrão `gemini-3.5-flash-lite` via `GEMINI_API_KEY`) |
| **Redes Varejistas Monitoradas** | `mambo` (VTEX), `paodeacucar` (GPA API), `naturaldaterra` (VTEX), `stmarche` (Shopify) |

---

## 2. Domínios Funcionais

1. **Taxonomia Mestre (`product_taxonomy`)**
   - Fonte de verdade canônica de produtos (`subcategoria_slug__produto_generico_slug`), agrupada nas 11 categorias macro oficiais.
   - Contém `dimensional_profile`, `search_aliases`, `negative_keywords`, `mapped_store_categories`, `basal_config`, `active` e `quotable`.
   - Itens duráveis não recorrentes (bazar) ficam isolados em `utilidades_domesticas__bazar_nao_recorrente` (`active: true`, `quotable: false`) para não competirem com nós cotáveis.
   - Exportação viva dos critérios e prompts via `GET /api/admin/taxonomy/criteria-markdown` (`recompra-criterios-taxonomia-ia.md`), filtrando apenas nós ativos (`active !== false`).

2. **Índice Unificado das 4 Redes (`store_sku_index`) & Classificador Determinístico de 3 Camadas**
   - Chave determinística `${network}__${store_sku_id}` com preço regular, promocional, fidelidade, disponibilidade e `mapped_product_type_key`.
   - **Classificador determinístico (zero IA):**
     - *Camada 1:* GTIN validado no `global_products_catalog`.
     - *Camada 2:* Corredor de loja (`store_category_trees`) restringindo a família candidata.
     - *Camada 3:* Validação textual sobre o título do SKU com blindagem conceitual global (cabeça sintática / *head noun*, isolamento de espécie proteica, precedência composta, separação de forma em Pet e exclusão de nós `quotable: false`).

3. **Catálogo Mestre (`global_products_catalog`) & Oráculo de EAN**
   - Consolida SKUs observados em cupons fiscais e vitrines com proteção rígida de `manual_override: true`.
   - Enriquecimento comercial em cascata (vitrines oficiais, Bluesoft Cosmos, Open Food Facts com trava anti-ruído).

4. **Ingestão Fiscal (NF-e / NFC-e / Caixa Fiscal) & Fila Zero-Touch**
   - Recebe compras do Mobile (`POST /api/users/ingest-purchase`, QR SEFAZ SP via Infosimples) e da caixa fiscal (`nf.recompra@gmail.com`).
   - Enfileira processamento assíncrono durável em `pipeline_jobs` sem bloquear o retorno HTTP ao app.

5. **Motor de Consumo, Previsão 3.0 & Perfil Domiciliar Basal v6**
   - Recalcula histórico expandido, intervalos de reposição, urgência e restrições alimentares (`medicalRestrictions` / `answers.strictMedicalRestrictions`) via `recalculateUser.ts`.

6. **Cotação, Descobertas & Similaridade**
   - Entrega candidatos por taxonomia (`POST /api/quote/taxonomy-candidates`), grafo de descobertas (`/api/discovery`) e produtos similares (`/api/products`).

---

## 3. Coleções Principais no Firestore

### Coleções Raiz
- `product_taxonomy` — nós canônicos da taxonomia mestre.
- `store_sku_index` — catálogo e preços das 4 redes (`${network}__${store_sku_id}`).
- `store_category_trees` — árvores oficiais de departamentos/corredores por rede.
- `global_products_catalog` — catálogo mestre consolidado de SKUs.
- `admin_users` — controle de acesso RBAC (`super_admin`, `curator`, `viewer`, `active`).
- `pipeline_jobs` — fila durável Zero-Touch e lotes Pareto.
- `prompt_registry` — prompts versionados (Core e Mobile) com rollback.
- `audit_shopping_sessions` — auditoria cotação vs. checkout real.
- `config/store_ean_index_status` — checkpoint de rotação noturna, cursores por rede e histórico das últimas 5 execuções por rede (`last_run_by_network` e `recent_runs_by_network`).
- `config/pipeline_automation` — configuração da rotina diária e gatilho NF-e.

### Subcoleções por Usuário (`users/{uid}/...`)
- `compras` — compras fiscais ingeridas.
- `itens_expandidos` — itens normalizados e vinculados a `product_type_key`.
- `metricas_previsoes` — ciclos, previsão de término e status de reposição.
- `preferencias_itens` / `item_preferences` — preferências de marca/produto.
- `shopping_lists` / `listas_compras` / `favoritos` — listas e itens salvos.
- `audit_shopping_sessions` — sessões fechadas do usuário.

---

## 4. Autenticação, RBAC e Segurança

| Canal | Mecanismo | Regra |
| --- | --- | --- |
| **Console Admin Web** | Cookie `HttpOnly` assinado (`recompra_admin_session`, `HMAC-SHA256`, `SameSite=Lax`, `Secure` em HTTPS/prod, TTL 12h) | Validado a cada requisição contra `admin_users` (`role === 'super_admin'` e `active === true`). Mutações autenticadas por cookie validam `Origin` / `Referer` (*same-origin* CSRF). |
| **CLI / Integrações Externas** | Header `Authorization: Bearer <token>` | Comparado em tempo constante (`crypto.timingSafeEqual`) com `RECOMPRA_API_TOKEN`. |
| **Cloud Scheduler / Cron** | Header `X-Cron-Secret` ou Bearer `RECOMPRA_API_TOKEN` | Validado em `POST /api/cron/*`. No painel web, `POST /api/cron/daily-pipeline?network=<rede>` também aceita sessão RBAC `super_admin` válida. |
| **App Mobile (Usuário)** | Firebase Auth ID Token (`Authorization: Bearer <idToken>`) | Validado via Firebase Admin SDK nos endpoints `/api/users/*` e `/api/quote/*`. |

### Variáveis de Ambiente Relevantes (somente nomes)
- `RECOMPRA_API_TOKEN` — token Bearer para integrações externas e CLI.
- `ADMIN_SESSION_SECRET` — chave HMAC dedicada para assinatura do cookie `HttpOnly` (quando omitida, deriva via SHA-256 de `RECOMPRA_API_TOKEN`).
- `ADMIN_CONSOLE_PASSWORD` — credencial dedicada opcional para abertura de sessão no painel web.
- `TRUST_IAP_IDENTITY` — quando `"true"`, permite auto-bootstrap a partir do header confiável `x-goog-authenticated-user-email` do Google Cloud IAP.
- `CRON_SECRET` — segredo enviado pelo Cloud Scheduler no header `X-Cron-Secret`.
- `GEMINI_API_KEY` — chave da API Gemini.
- `FIREBASE_SERVICE_ACCOUNT_KEY` — credencial de serviço (ou ADC no Cloud Run).

---

## 5. Mapa de Endpoints Principais

### Autenticação do Painel Admin
- `GET /api/admin/auth/session` — verifica sessão `HttpOnly` (ou auto-bootstrap IAP) e retorna estado autenticado.
- `POST /api/admin/auth/session` — inicia sessão RBAC `super_admin` emitindo cookie `HttpOnly` assinado.
- `POST /api/admin/auth/logout` — revoga o cookie de sessão.

### Governança & Manutenção de Taxonomia (`/api/admin/*`)
- `GET /api/admin/governance/overview` — snapshot consolidado do console, incluindo `networks[]` com `last_pipeline_run` e `recent_pipeline_runs`.
- `POST /api/admin/migrate-taxonomy-285` — migração declarativa idempotente (`dryRun: true | false`) de nós canônicos e limpeza cirúrgica de caminhos contaminados.
- `POST /api/admin/backfill-store-sku-taxonomy` — reclassificação determinística de 3 camadas em `store_sku_index` (`dryRun`, `reverifyExisting`).
- `POST /api/admin/propagate-taxonomy-to-users` — propagação em cascata para `global_products_catalog` e subcoleções dos usuários (`dryRun`, `targetUserId`).
- `GET /api/admin/taxonomy/criteria-markdown` — gera e exporta `recompra-criterios-taxonomia-ia.md` (somente nós ativos).
- `GET /api/admin/pipeline/status` e `POST /api/admin/pipeline/run` — orquestrador de etapas 1 → 5.

### Coleta, Cron & Cloud Scheduler (`/api/cron/*`, `/api/internal/pipeline/*`)
- `POST /api/cron/daily-pipeline` (aceita `?network=mambo|paodeacucar|naturaldaterra|stmarche`) — executa fatia de coleta noturna e atualiza o histórico por rede em `config/store_ean_index_status`.
- `POST /api/cron/nf-inbox-poll` — varredura da caixa fiscal.
- `POST /api/internal/pipeline/drain-queue` — drena jobs pendentes em `pipeline_jobs`.

### Contratos Core ↔ Mobile
- `POST /api/quote/taxonomy-candidates` — candidatos de oferta nas 4 redes por `product_type_key` (somente nós cotáveis).
- `POST /api/users/ingest-purchase` — ingestão de compra fiscal e disparo Zero-Touch.
- `POST /api/core/recalculate-user` — recálculo integral de consumo, ciclos e basal v6.
- `GET /api/taxonomy/*` e `GET /api/prompts/active` — leitura de taxonomia comercial e prompts ativos.
- `GET /api/health` — verificação de saúde (Firestore e Gemini).

---

## 6. Resiliência de Coleta & Observabilidade das 4 Redes

- **Paginação Pão de Açúcar (`paodeacucar`):**
  - Envia `Connection: close` nos retries e nas chamadas da categoria para evitar reutilização de sockets encerrados pelo servidor remoto.
  - Respeita `totalPages` retornado pela resposta anterior para não avançar além da última página válida.
  - Em falhas de conexão na mesma página, realiza até 2 tentativas curtas (`500 ms` e `1500 ms`) com log estruturado (`category`, `page`, `pageSize`, `attempt`, `cause_code`); persistindo a falha, registra aviso (`status: PARCIAL`), encerra a categoria atual e avança o cursor para a próxima categoria sem abortar o ciclo da rede.
  - Mantém backoff imediato (0 retries) para respostas WAF (`403` / `429`).
- **Observabilidade no Painel:**
  - Cada execução de rede grava um registro compacto (`OK`, `PARCIAL` ou `ERRO`, horário, duração, SKUs criados/atualizados, páginas, `cause_code`, `http_status`) em `config/store_ean_index_status` (última execução + histórico limitado a 5 por rede).
  - Exibido diretamente nos 4 cards de **Saúde do Catálogo & Redes** e no bloco **Pulso das 4 Redes** do **Painel de Controle**, cada qual com botão **Rodar agora** para disparo sob demanda.
