# Playbook: Como Plugar uma Nova Rede no `recompra-core` (e Espelhar no Recompra Mobile)

Guia operacional enxuto baseado na arquitetura atual do `recompra-core` (usando o **Oba Hortifruti** como referência de rede VTEX 1 clique e o futuro **Carrefour** como exemplo).

---

## 1. Registro da Nova Rede no `recompra-core`

### 1.1 Fonte única de verdade (`src/config/retailNetworks.ts`)
Adicione a nova rede em `RETAIL_NETWORK_REGISTRY` com um `RetailNetworkMetadata` completo. A função `getActiveNetworks()` (e o alias `listRetailNetworks()`) passa a expô-la automaticamente no Painel Admin, na Esteira Hierárquica (Etapas 1 e 4), no Pré-Aquecimento Pareto e nos serviços dinâmicos assim que a flag estiver ativa.

Campos obrigatórios para configurar na entrada:
- **`slug` e `aliases`**: identificador canônico (ex.: `carrefour`) e variações aceitas na normalização (`normalizeOptionalRetailNetworkSlug`).
- **`name`, `platform` (`vtex` | `gpa` | `shopify`), `checkoutMode` (`one_click` | `deep_link` | `search_assist`), `minOrderValue`**: metadados comerciais exibidos no Admin e no Mobile.
- **Domínios & URLs**: `baseUrl`, `catalogSearchBaseUrl`, `categoryTreeUrl`, `checkoutCartBaseUrl` e `allowedHosts` (defesa SSRF).
- **`spRegion` (São Paulo capital)**:
  - `cep`: CEP âncora SP (ex.: `'04538-133'`).
  - `salesChannel` (`sc`): canal de vendas VTEX (ex.: `'1'`).
  - `defaultSellerId` e `spBranchSellerId`: seller padrão (`'1'`) e seller regional SP validado antes de consolidar preços.
  - `spRegionId`: `regionId` VTEX codificado no cookie `vtex_segment` quando a rede exige regionalização de preço/estoque.
- **`featureFlagEnvVar`, `enabledByDefault: false`, `activeInDefaultPodium: false`**: mantém a rede isolada atrás de flag até validação completa.

### 1.2 Pontos de conector, schema e segurança no `recompra-core`
Além do registro em `src/config/retailNetworks.ts`, conecte os pontos técnicos específicos abaixo:

1. **Allowlist SSRF e Árvore de Categorias (`src/services/storeCategoryTreeService.ts`):**
   - Adicione os domínios HTTPS da nova rede em `ALLOWED_RETAILER_HOSTS`.
   - Para redes VTEX padrão com `categoryTreeUrl`, `getRegisteredStoreCategoryProviders()` já sintetiza o provider dinamicamente via `getActiveNetworks()`. Se precisar de endpoints alternativos (`*.vtexcommercestable.com.br`), registre um `StoreCategoryProvider` explícito.
   - Adicione o slug em `EXTENDED_NETWORK_SLUGS` (se aplicável).
2. **Índice unificado `store_sku_index` (`src/services/storeEanIndexService.ts`):**
   - Inclua o slug em `ALL_STORE_SKU_INDEX_NETWORKS`, `isStoreSkuIndexNetwork()`, `SP_DEFAULT_CATALOG_HUBS` (com `cep`, `salesChannel`, `sellerId`, `regionId`) e `VTEX_NETWORK_CONFIG` (para VTEX).
   - Inclua o slug na rotação noturna dinâmica (`getActiveNightlyCatalogRotationOrder()`).
   - **Pesáveis (`unitMultiplier`) e bloqueio de EAN interno:**
     - Em `parseVtexProductsPageForIndex()`, trate códigos internos de balança (curtos `< 8` dígitos ou prefixo `2*` em itens `kg`/`g`/`unitMultiplier < 1`) zerando `gtin = null`, nunca gravando código interno como GTIN GS1 comercial (veja também `classifyObaEan()` em `src/services/obaHortifrutiConnectorService.ts`).
     - Preserve `measurement_unit` e `unit_multiplier` (ex.: `0.1` ou `0.2` kg) para cálculo de cliques no carrinho 1 clique (`Math.round(desiredKg / unitMultiplier)`).
   - **Tratamento de marca vazia / marca própria:**
     - Se a API da rede devolver `brand` vazio ou igual ao nome da loja, sanitize via `normalizeStoreSkuIndexRecord()` (garantindo que `brand` seja repassado no parser VTEX quando existir e omitido quando vazio/nome da loja).
3. **Resiliência HTTP e Telemetria (`src/services/retailHttpClient.ts` e `src/services/apiTelemetryService.ts`):**
   - Adicione o slug em `ResilientHttpProviderId` (`retailHttpClient.ts`) e em `EXTERNAL_API_PROVIDERS` (`apiTelemetryService.ts`) com `category: 'retail_network'` e `ping_endpoint`.
4. **De-Para de Gôndolas e Backfill (`src/services/storeAisleDeParaService.ts` e `src/services/storeSkuTaxonomyBackfillService.ts`):**
   - Adicione o slug em `VALID_NETWORK_SET` (`storeAisleDeParaService.ts:18-24`).
   - Se a árvore de categorias da origem for corrompida (como `naturaldaterra`), inclua o slug em `UNTRUSTED_CATEGORY_PATH_NETWORKS` (`storeSkuTaxonomyBackfillService.ts:38-40`).
   - Se a rede precisar de marcas-conceito ou palavras de loja removidas do nome, atualize `src/engines/canonicalTaxonomy.ts` (lista de aliases de loja) sem adicionar marcas comerciais ao classificador.
5. **Cotação, Descoberta e Carrinho 1 Clique:**
   - **`src/services/discoveryGraphService.ts`**: adicione o slug em `ALL_RETAILER_SLUGS`, `RETAILER_LABEL_BY_SLUG`, `getActiveRetailerSlugs()` e `normalizeRetailerSlug()`. (Isso alimenta automaticamente `quoteTaxonomyCandidatesService.ts`, que usa `getActiveRetailerSlugs()`.)
   - **`src/services/marketPriceCacheService.ts`**: adicione em `RETAILER_DISPLAY_NAME_BY_SLUG`.
   - **`src/services/shoppingSessionsFeedbackService.ts`**: se a rede participar de feedback de sessões/benchmarks, adicione em `OfficialPartnerNetwork` / `OFFICIAL_PARTNER_BY_TAXONOMY_SLUG`.
   - **`src/functions/quoteRoutes.ts`**: para redes `one_click`, suporte o slug em `POST /api/quote/one-click-cart` montando `checkout/cart/add?sku=<itemId>&qty=<qty>&seller=<seller>&sc=<sc>` + `withRecompraUtm(url, 'checkout')` (mantendo UTMs antes do `#/cart`).

---

## 2. Feature Flag de Ambiente (`ENABLE_<REDE>`)

- **Convenção:** `ENABLE_<REDE>` (ex.: `ENABLE_OBA_HORTIFRUTI`, futuro `ENABLE_CARREFOUR`).
- **Avaliação:** `isRetailNetworkEnabled()` em `src/config/retailNetworks.ts` trata `'true' | '1' | 'yes' | 'on'` como ativo; qualquer outro valor ou variável ausente mantém a rede desligada.
- **Onde configurar a variável:**
  1. **`.env.example`**: documente `ENABLE_<REDE>="false"` como padrão seguro.
  2. **Desenvolvimento local (`.env`)**: defina `ENABLE_<REDE>="true"` para testar localmente.
  3. **Produção / Cloud Run (`DEPLOY_CLOUD_RUN.md` e serviço Cloud Run):** passe explicitamente `ENABLE_<REDE>=true` em `--set-env-vars` / variáveis do serviço no Cloud Run.
     > **Atenção:** se a flag estiver `true` apenas no ambiente onde o admin rodou a sincronização, mas `false`/ausente no serviço que atende o Recompra Mobile, `POST /api/quote/taxonomy-candidates` filtrará 100% dos SKUs da rede (`activeRetailerSet`) e o Mobile mostrará `0/N · Indisponível`.

---

## 3. Sequência Operacional de Primeira Carga

Execute sempre nesta ordem (com `ENABLE_<REDE>=true` ativo no backend) para evitar impacto nas demais redes:

1. **Dry-Run isolado (0 escritas no Firestore):**
   - Valide região SP (`cep`, `sc`, `regionId`, `sellerId`), estrutura de preços (`Price`, `ListPrice`), `unitMultiplier` de pesáveis e bloqueio de EAN interno.
   - Rota de referência (Oba): `POST /api/admin/store-ean-index/oba/dry-run`.
2. **Etapa 1 — Sincronizar Árvore de Categorias (`store_category_trees/{slug}`):**
   - Dispare via Painel Admin (**Esteira Hierárquica → Etapa 1**) ou `POST /api/admin/taxonomy/sync-store-trees` com `{ "networks": ["<slug>"] }`.
   - Confirme `status: "ok"` e `total_paths > 0`.
3. **De-Para Determinístico de Gôndolas (`aisle_mappings`):**
   - Execute o De-Para de Gôndolas para a nova rede no Painel Admin para popular `aisle_mappings` em `store_category_trees/{slug}` antes da carga em massa.
4. **Sincronização do Índice (`store_sku_index`) até concluir o 1º ciclo completo:**
   - Dispare `POST /api/admin/store-ean-index/sync` com `{ "networks": ["<slug>"] }` (ou fatias do cron `/api/cron/daily-pipeline?network=<slug>`) **até `completed_cycle: true`** em `config/store_ean_index_status`.
   - **Atenção:** a sincronização VTEX roda em fatias (`maxPages` / `next_cursor`). Interromper nas primeiras fatias deixa apenas os primeiros departamentos (ex.: só Hortifrúti), causando baixa cobertura (`0/20`) em cestas mistas.
5. **Backfill de Taxonomia (`mapped_product_type_key`):**
   - Primeiro valide com `dryRun: true` (`POST /api/admin/backfill-store-sku-taxonomy` filtrando `networks: ["<slug>"]`), depois execute `dryRun: false` (e o fechamento automático do ciclo no `store_ean_index_status` também aciona backfill + marcação de estoque stale).
   - Confirme alta cobertura de SKUs com `in_stock: true`, `price > 0` e `mapped_product_type_key` preenchido em múltiplos departamentos (Mercearia, Laticínios, Hortifrúti, Bebidas, Limpeza, Higiene).

---

## 4. Checklist de Verificação (Core + Painel Admin + Recompra Mobile)

### 4.1 Endpoints no `recompra-core`
- **`POST /api/quote/taxonomy-candidates`**: envie uma cesta real de 10–20 `product_type_key`s variados (hortifrúti + mercearia + laticínios + bebidas) com `ENABLE_<REDE>=true` e valide se `store_offers.<slug>` retorna `available: true` e `effective_price > 0`.
  - *Atenção ao teto `max_candidates_per_key` (padrão `12` em `quoteTaxonomyCandidatesService.ts`):* SKUs pesáveis/exclusivos sem EAN compartilhado entre redes têm `store_presence_count = 1` e podem ser cortados se o nó tiver >12 SKUs multi-rede.
- **`POST /api/quote/one-click-cart`**: valide a montagem da URL multi-item, conversão de `desired_kg` por `unit_multiplier` e preservação das 3 UTMs antes de `#/cart`.
- **`POST /api/discovery/occasion-candidates` e `POST /api/discovery/interest-recommendations`**: valide que a nova rede é aceita em `store`/`store_slug` e aparece em `available_stores`.
- **`GET /api/taxonomy/commercial-rules?network=<slug>`**: confirme retorno de `networks.<slug>.status === "ok"` e `aisle_map_by_network.<slug>`.
- **`GET /api/admin/store-ean-index/status`**: confirme que a rede aparece dinamicamente em `networks[]` com `enabled: true`, contadores reais e `last_run` sem erro.

### 4.2 Telas do Painel Administrativo (`recompra-core`)
Com `ENABLE_<REDE>=true`, valide visualmente (sem precisar criar novos cards):
- **Visão Geral / Controle**: nova rede presente no pulso de redes.
- **Catálogo & Saúde / Redes**: card da rede com cobertura de SKUs, estoque e taxonomia.
- **Índice `store_sku_index` & Oráculo EAN**: linha/card da rede com status da flag, contadores e ações de sync.
- **Esteira Hierárquica (Etapas 1 → 5)**: Etapas 1 e 4 refletindo `N` redes ativas dinamicamente.
- **Pré-Aquecimento Pareto & De-Para de Gôndolas**: nova rede listada automaticamente.
- **Integrações & Saúde**: ping da API pública da nova rede verde.

### 4.3 Pontos que Precisam Estar Espelhados no Recompra Mobile
O `recompra-core` já entrega ofertas e URL de carrinho 1 clique, mas o cliente **Recompra Mobile** precisa espelhar:
1. **Cadastro visual e chave de rede (`slug`)**: reconhecer exatamente o `slug` retornado em `store_offers` / `depara_by_store` (ex.: `'oba'`, futuro `'carrefour'`), com nome de exibição, cor/ícone e ordenação no Pódio/comparador.
2. **Metadados comerciais da rede**: modo de checkout (`one_click` vs `deep_link`), selo `1 clique` e pedido mínimo (`minOrderValue`, ex.: `R$ 89,90` no Oba).
3. **Seleção / visibilidade no comparador**: incluir o `slug` na lista de mercados ativos consultados e exibidos na tela de **Lista & Cotação** (respeitando eventual flag/toggle de beta no app).
4. **Fluxo de Carrinho 1 Clique + Pesáveis**: ao tocar em "Comprar" na nova rede `one_click`, chamar `POST /api/quote/one-click-cart` (ou montar a URL com `itemId`, `desired_kg`/`qty`, `unit_multiplier`, `sellerId`, `sc` e UTMs) tratando corretamente quantidades em kg vs. unidade.
5. **URL base do backend correto**: garantir que o Mobile esteja apontando para a instância do `recompra-core` onde `ENABLE_<REDE>=true` está ativa e o `store_sku_index` concluiu o 1º ciclo completo.
