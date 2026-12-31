# recompra-core — Diretrizes de Engenharia

Leia este guia integralmente antes de propor ou aplicar qualquer alteração neste repositório.

## 1. Princípios Inegociáveis

- **Soluções 100% gerais e determinísticas:**
  - Proibido hardcoding por marca, SKU, EAN ou rede de teste em código de produção.
  - Toda regra de classificação, parsing de peso/unidade, cotação, higiene ou ranking deve ser conceitual, auditável e reproduzível.
- **Escopo mínimo e cirúrgico:**
  - Altere apenas os arquivos e funções diretamente ligados à tarefa solicitada.
  - Evite refatorações laterais, mudanças cosméticas não pedidas ou alterações em contratos ativos sem necessidade.
- **Prompts e modelos de IA:**
  - Nunca alterar o texto nem subir o modelo (`gemini-3.5-flash-lite`) de `mobile_discovery_occasion` sem pedido explícito.
  - Manter seleção de SKUs em vitrines e ocasiões 100% determinística (zero IA em tempo real para ranquear ou escolher SKUs).
- **Segurança fail-closed:**
  - Toda rota `/api/admin/*` deve validar autenticação e perfil `super_admin` no servidor.
  - Nunca expor segredos, credenciais ou arquivos fora da raiz controlada do projeto.

## 2. Proteção de Cota do Firestore (Crítico)

- **Proibido full scan e consultas amplas por rede:**
  - Nunca ler a coleção inteira `store_sku_index` sem filtro nem executar `.where('network', '==', ...).get()` sem filtro seletivo em runtime ou jobs recorrentes.
- **Uso obrigatório de índices compostos, projeções e limites:**
  - Filtrar sempre por campos seletivos apoiados pelos índices compostos existentes (`mapped_product_type_key + network + in_stock`, `mapped_product_type_key + in_stock`, `network + gtin`, `brand`).
  - Usar `.select(...)` trazendo apenas os campos estritamente necessários e impor limites explícitos (`maxDocs` / `limit`).
- **Contagens e resumos pré-calculados:**
  - Para contagens e painéis de status, usar `AggregateQuery` (`.count().get()`) ou os resumos persistidos/cacheados em `config/`:
    - `config/store_sku_active_stock_summary`
    - `config/store_sku_price_quartiles_summary`
- **Economia de gravações na coleta diária:**
  - Preservar sempre o *skip* de gravações redundantes (`shouldSkipRedundantStoreSkuWrite`) nos crawlers.
  - Manter contabilização separada de `skus_skipped` vs. `updated`.
- **Preservação de curadoria humana:**
  - Nunca sobrescrever registros ou campos protegidos por `manual_override`.

## 3. Validação Enxuta Obrigatória

Não execute a suíte completa de testes por padrão para preservar tempo e cota. Após concluir todas as edições da tarefa, valide uma única vez com:

```bash
npx tsx --test <arquivos_de_teste_afetados>
npx tsc --noEmit
npm run build
```

## 4. Mapa Rápido dos Arquivos Centrais

- `src/services/storeEanIndexService.ts` — Raspagem diária VTEX/GPA/Shopify, `category_rank`, skip de gravações redundantes e índices de `store_sku_index`.
- `src/services/storeSkuTaxonomyBackfillService.ts` — Backfill e classificação taxonômica determinística dos SKUs das redes.
- `src/services/discoveryGraphService.ts` — Grafo de descoberta, recomendações por interesse e hidratação determinística de ocasiões.
- `src/services/discoveryShowcaseEngine.ts` — Motor determinístico de 3 camadas (Higiene, Ranking Curva A e Diversidade) e curadoria de vitrine.
- `src/services/discoveryOccasionPlanService.ts` — Orquestração de planos de ocasião (`mobile_discovery_occasion`) e whitelist viva por estoque ativo.
- `src/services/taxonomyCommercialEnricher.ts` — Enriquecimento comercial e regras canônicas de taxonomia.
- `src/services/quoteTaxonomyCandidatesService.ts` — Seleção e ranqueamento de candidatos por taxonomia para cotação multi-rede.
- `src/services/obaHortifrutiConnectorService.ts` — Conector VTEX dedicado do Oba Hortifruti e consolidação em `store_sku_index`.
- `src/services/adminDiagnosticsExportService.ts` — Consolidação de diagnósticos operacionais do Core em Markdown.
- `src/services/codeInventoryService.ts` — Geração dinâmica de Raio-X de código (`GEMINI.md` + inventário de `src/`) somente leitura.
- `src/functions/eanOracleAndIndexRoutes.ts` — Rotas administrativas do Oráculo de EAN, status e disparos de indexação.
- `src/functions/adminOperations.ts` — Operações administrativas gerais do console, manutenção e gatilhos de curadoria.
- `src/functions/adminDiagnosticsRoutes.ts` — Rotas somente leitura de diagnóstico e Raio-X de código (Super Admin).
