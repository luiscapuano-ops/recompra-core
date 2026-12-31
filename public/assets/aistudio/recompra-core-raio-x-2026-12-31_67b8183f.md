# Raio-X de Código — recompra-core

- **Aplicação:** `recompra-core`
- **Gerado em (UTC):** `2026-12-31T02:03:16.529Z`
- **Arquivo:** `recompra-core-raio-x-2026-12-31.md`

---

## Diretrizes do Repositório (`GEMINI.md`)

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

---

## Resumo Quantitativo (`src/`)

| Categoria | Arquivos | Linhas |
| --- | ---: | ---: |
| Produção (`src/**/*.{ts,tsx}`, sem `*.test.*` / `__tests__`) | 142 | 194191 |
| Testes (`*.test.*`, `*.spec.*`, `__tests__`) | 70 | 67707 |
| **Total** | **212** | **261898** |

## Top 15 Maiores Arquivos de Produção

| # | Arquivo | Linhas | Pasta / Camada | Resumo |
| ---: | --- | ---: | --- | --- |
| 1 | `src/services/discoveryGraphService.ts` | 7025 | `services` | Exports: SUPPORTED_RETAILER_SLUGS, ALL_RETAILER_SLUGS, SupportedRetailerSlug, getActiveRetailerSlugs |
| 2 | `src/services/taxonomyCommercialEnricher.ts` | 5922 | `services` | Exports: PRODUCT_TAXONOMY_COLLECTION, GLOBAL_CATALOG_COLLECTION, PRICE_BASIS_VALUES, PriceBasis |
| 3 | `src/services/storeEanIndexService.ts` | 5862 | `services` | Exports: STORE_SKU_INDEX_COLLECTION, STORE_EAN_INDEX_STATUS_COLLECTION, STORE_EAN_INDEX_STATUS_DOC_ID, STORE_EAN_INDEXED_NETWORKS |
| 4 | `src/functions/adminOperations.ts` | 5033 | `functions` | Exports: DEFAULT_CANONICAL_LOCATIONS, RBAC_ROLES, RbacRoleId, RbacRoleConfig |
| 5 | `src/engines/repurchase.ts` | 4942 | `engines` | Exports: BUY_NOW_FEEDBACK_VALIDITY_DAYS, BUY_NOW_DECAY_REAL_MIN_OVERDUE_DAYS, BUY_NOW_DECAY_REAL_CYCLE_MULTIPLIER, BUY_NOW_DECAY_BASAL_MIN_OVERDUE_DAYS |
| 6 | `src/services/storeSkuTaxonomyBackfillService.ts` | 4456 | `services` | Exports: UNTRUSTED_CATEGORY_PATH_NETWORKS, isTrustedCategoryPathForNetwork, filterTrustedCategoryPathsForNetwork, StoreSkuMappingSource |
| 7 | `src/functions/ingestPurchase.ts` | 4438 | `functions` | Exports: INGEST_PURCHASE_SOURCES, IngestPurchaseSource, IngestPurchasePayloadSchema, IngestPurchasePayload |
| 8 | `src/services/sefazFiscalDetailsService.ts` | 4271 | `services` | Exports: SEFAZ_SP_QRCODE_BASE_URL, SEFAZ_SP_PUBLICA_BASE_URL, SEFAZ_SVRS_QRCODE_BASE_URL, USER_PURCHASE_SUBCOLLECTIONS |
| 9 | `src/services/catalogCommercialEnricher.ts` | 4138 | `services` | Exports: OPEN_FOOD_FACTS_PRODUCT_API_BASE, OPEN_FOOD_FACTS_SEARCH_API_URL, BLUESOFT_SANDBOX_CACHE_COLLECTION, OPEN_FOOD_FACTS_USER_AGENT |
| 10 | `src/engines/taxonomy.ts` | 4074 | `engines` | Exports: normalizeCategoriaMacro, detectBlockedCrossLinks, resolveProductTaxonomy, OFFICIAL_CATEGORIA_MACRO_LIST |
| 11 | `src/components/console/DatabaseExplorerTab.tsx` | 3985 | `components/console` | Exports: DatabaseExplorerTab |
| 12 | `src/components/console/OperationsDiagnosticsTab.tsx` | 3334 | `components/console` | Exports: OperationsDiagnosticsTab |
| 13 | `src/services/householdBasalProfileService.ts` | 3283 | `services` | Exports: BASAL_V6_HORIZON_WEEKS, BASAL_V6_HORIZON_DAYS, BrandPriceProfileLabel, DIETARY_PREFERENCE_CODES |
| 14 | `src/services/catalogPropagationService.ts` | 3279 | `services` | Exports: MAX_FIRESTORE_BATCH_OPERATIONS, DEFAULT_PROPAGATION_BATCH_SIZE, DEFAULT_SAME_DATE_CYCLE_FALLBACK_DAYS, GroupRecurrencePrediction |
| 15 | `src/engines/canonicalTaxonomy.ts` | 3066 | `engines` | Exports: CANONICAL_STORAGE_LOCATIONS, FORBIDDEN_STORAGE_LOCATIONS, normalizeCanonicalStorageLocation, toCanonicalStorageLocation |

## Inventário Completo de `src/` por Pasta

### `src/` (2 arquivos · 1238 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `App.tsx` | Produção | 1220 | `App` |
| `main.tsx` | Produção | 18 | — |

### `src/client/` (2 arquivos · 623 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `recompraCoreClient.ts` | Produção | 386 | `RecompraCoreClientConfig`, `ApiMeta`, `HealthResponseData`, `IngestPreviewRequest`, `IngestPreviewResponseData`, `UrgencyEvaluateRequest` |
| `etapa5.test.ts` | Teste | 237 | — |

### `src/components/` (2 arquivos · 376 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `AdminSessionAuthBar.tsx` | Produção | 224 | `AdminRbacSessionInfo`, `AdminSessionAuthBar` |
| `BearerTokenBar.tsx` | Produção | 152 | `BearerTokenBar` |

### `src/components/console/` (26 arquivos · 29314 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `DatabaseExplorerTab.tsx` | Produção | 3985 | `DatabaseExplorerTab` |
| `OperationsDiagnosticsTab.tsx` | Produção | 3334 | `OperationsDiagnosticsTab` |
| `MasterTaxonomyTab.tsx` | Produção | 2574 | `MasterTaxonomyTab` |
| `BluesoftSandboxTab.tsx` | Produção | 1828 | `BluesoftSandboxTab` |
| `MarketingPushesTab.tsx` | Produção | 1441 | `MarketingPushesTabProps`, `MarketingPushesTab` |
| `EanOracleAndStoreIndexPanel.tsx` | Produção | 1426 | `EanOracleAndStoreIndexPanel` |
| `CatalogHealthNetworksTab.tsx` | Produção | 1194 | `CatalogHealthNetworksTab` |
| `FunnelTaxonomyAnalyticsTab.tsx` | Produção | 1107 | `FunnelTaxonomyAnalyticsTab` |
| `UserAppMirrorTab.tsx` | Produção | 1106 | `MirrorSubView`, `UserAppMirrorTabProps`, `UserAppMirrorTab` |
| `TierMatrixAndEmailsSection.tsx` | Produção | 1103 | `TierMatrixAndEmailsSectionProps`, `TierMatrixAndEmailsSection` |
| `PromptRegistryTab.tsx` | Produção | 1029 | `PromptRegistryTabProps`, `PromptRegistryTab` |
| `PredictionAccuracyTab.tsx` | Produção | 1005 | `PredictionAccuracyTabProps`, `PredictionAccuracyTab` |
| `IntegrationsHealthTab.tsx` | Produção | 960 | `IntegrationsHealthTabProps`, `IntegrationsHealthTab` |
| `ControlPanelTab.tsx` | Produção | 852 | `ControlPanelTab` |
| `CurationDeskTab.tsx` | Produção | 802 | `CurationDeskTab` |
| `TaxonomyMaintenancePanel.tsx` | Produção | 716 | `TaxonomyMaintenancePanel` |
| `UserAppMirrorPreview.tsx` | Produção | 677 | `UserAppMirrorPreviewProps`, `UserAppMirrorPreview` |
| `UserJourneyTimelinePanel.tsx` | Produção | 571 | `UserJourneyTimelinePanelProps`, `UserJourneyTimelinePanel` |
| `BasalDayZeroCalibrationPanel.tsx` | Produção | 535 | `BasalDayZeroCalibrationPanel` |
| `RbacGovernanceTab.tsx` | Produção | 514 | `RbacGovernanceTab` |
| `HouseholdBasalProfileSummary.tsx` | Produção | 512 | `ClientHouseholdCompositionV6`, `ClientMedicalRestrictionEntry`, `ClientHouseholdBasalSummaryV6`, `extractBasalV6SummaryFromRow`, `HouseholdBasalProfileDetailCard` |
| `AmazonRecomendaAdminCard.tsx` | Produção | 483 | `AmazonRecomendaAdminCard` |
| `types.ts` | Produção | 464 | `ConsoleTabId`, `CatalogMasterRow`, `NetworkPipelineRunHistoryItem`, `NetworkHealthRow`, `TaxonomyMacroNode`, `TaxonomyLocationNode` |
| `LifecycleEmailLogsSection.tsx` | Produção | 391 | `LifecycleLogStageFilter`, `LifecycleEmailLogsSectionProps`, `formatLifecycleLogDateTimePt`, `filterLifecycleEmailLogs`, `LifecycleEmailLogsSection` |
| `ArchitectureFlowDiagram.tsx` | Produção | 363 | `ArchitectureFlowDiagram` |
| `RecordDetailDrawer.tsx` | Produção | 342 | `RecordDetailDrawerProps`, `RecordDetailDrawer` |

### `src/config/` (3 arquivos · 668 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `retailNetworks.ts` | Produção | 350 | `RetailNetworkCheckoutMode`, `RetailNetworkPlatform`, `RetailNetworkSpRegionConfig`, `RetailNetworkMetadata`, `OBA_HORTIFRUTI_FEATURE_FLAG_ENV`, `OBA_HORTIFRUTI_SLUG` |
| `env.ts` | Produção | 185 | `DEFAULT_FIREBASE_DATABASE_ID`, `EnvConfig`, `env`, `resolveAllowedCorsOrigins`, `resolvePipelineInternalToken`, `OperationalEnvValidationReport` |
| `firebase.ts` | Produção | 133 | `CredentialMode`, `getFirebaseApp`, `getDb`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`, `getCredentialMode` |

### `src/engines/` (27 arquivos · 36734 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `repurchase.ts` | Produção | 4942 | `BUY_NOW_FEEDBACK_VALIDITY_DAYS`, `BUY_NOW_DECAY_REAL_MIN_OVERDUE_DAYS`, `BUY_NOW_DECAY_REAL_CYCLE_MULTIPLIER`, `BUY_NOW_DECAY_BASAL_MIN_OVERDUE_DAYS`, `BUY_NOW_DECAY_BASAL_CYCLE_MULTIPLIER`, `BUY_NOW_DECAY_MAX_OVERDUE_DAYS` |
| `taxonomy.ts` | Produção | 4074 | `normalizeCategoriaMacro`, `detectBlockedCrossLinks`, `resolveProductTaxonomy`, `OFFICIAL_CATEGORIA_MACRO_LIST`, `OFFICIAL_STORAGE_LOCATIONS`, `canonicalizeHomeStorageLocation` |
| `canonicalTaxonomy.ts` | Produção | 3066 | `CANONICAL_STORAGE_LOCATIONS`, `FORBIDDEN_STORAGE_LOCATIONS`, `normalizeCanonicalStorageLocation`, `toCanonicalStorageLocation`, `isForbiddenStorageLocation`, `normalizeUnifiedSubcategory` |
| `curationAiSuggester.ts` | Produção | 2405 | `CURATION_GEMINI_MODEL`, `CURATION_GEMINI_TIMEOUT_MS`, `CURATION_GEMINI_MIN_BATCH_SIZE`, `CURATION_GEMINI_MAX_BATCH_SIZE`, `CURATION_GEMINI_BATCH_SIZE`, `CURATION_GEMINI_BATCH_TIMEOUT_MS` |
| `skuPlausibility.ts` | Produção | 2241 | `PlausibilitySkuProfile`, `PlausibilityDecision`, `TaxonomyEquivalenceDecision`, `areTaxonomiesEquivalentForComparison`, `isPlausibleEquivalentSku`, `isGlobalCatalogEntryCoherentWithReceiptItem` |
| `motor2aCascade.test.ts` | Teste | 2162 | — |
| `ingestion.ts` | Produção | 1778 | `stripDiacritics`, `sanitizeSpreadsheetCell`, `stripSefazAndFiscalNoise`, `normalizeReceiptText`, `expandFiscalAbbreviations`, `extractPackagingInfo` |
| `taxonomyPhysicalConsumption.ts` | Produção | 1737 | `CONSUMPTION_BASE_UNITS`, `ConsumptionBaseUnit`, `BRAND_SENSITIVITY_VALUES`, `BrandSensitivity`, `CULINARY_FORM_CLASSES`, `CulinaryFormClass` |
| `horizonProbabilityAndFeedback.test.ts` | Teste | 1674 | — |
| `catalogQualityGates.ts` | Produção | 1529 | `SupermarketScopeGateInput`, `SupermarketScopeGateResult`, `isFoodOrBeverageTaxonomyContext`, `evaluateSupermarketScopeGate`, `BAZAR_NON_RECURRING_PRODUCT_TYPE_KEY`, `DurableBazarItemInput` |
| `predictionEngineV2.test.ts` | Teste | 1240 | — |
| `unifiedPredictionEngine.test.ts` | Teste | 1212 | — |
| `globalCatalogSchema.ts` | Produção | 1151 | `GLOBAL_CATALOG_CANONICAL_FIELDS`, `GlobalCatalogCanonicalField`, `PRODUCT_PRICE_TIERS`, `ProductPriceTier`, `GLOBAL_CATALOG_CANONICAL_FIELD_SET`, `LEGACY_DUPLICATE_CATALOG_FIELDS` |
| `skuUnificationAndPurge.test.ts` | Teste | 1112 | — |
| `bluesoftEnrichment.ts` | Produção | 1059 | `BLUESOFT_API_BASE_URL`, `OPEN_FOOD_FACTS_BASE_URL`, `BLUESOFT_PING_SAMPLE_EAN`, `DEFAULT_BLUESOFT_BATCH_LIMIT`, `MAX_BLUESOFT_BATCH_LIMIT`, `DEFAULT_BLUESOFT_TIMEOUT_MS` |
| `catalogSanitization.ts` | Produção | 993 | `EAN_LOOKUP_NOT_FOUND_COOLDOWN_DAYS`, `EAN_LOOKUP_NOT_FOUND_COOLDOWN_MS`, `CatalogHealthStatus`, `EanLookupStatus`, `TaxonomyNodeHealthRef`, `CatalogSkuHealthEvaluation` |
| `etapa2b.test.ts` | Teste | 830 | — |
| `motor2aCascade.ts` | Produção | 697 | `Motor2AClassificationLayer`, `CurationAiSuggestLike`, `CurationAiBatchSuggestLike`, `Motor2AAiSuggestion`, `Motor2ACascadeItemInput`, `Motor2ACascadeOptions` |
| `normalizedRateEmaEngine.test.ts` | Teste | 552 | — |
| `functionalFamiliesAndDailyRecalc.test.ts` | Teste | 520 | — |
| `domainIntelligence.test.ts` | Teste | 377 | — |
| `etapa2a.test.ts` | Teste | 319 | — |
| `marketCache.ts` | Produção | 312 | `MARKET_CACHE_TTL_MS`, `StoreOfferPriceBasis`, `MarketPriceRecord`, `MarketCacheEntry`, `MarketPriceLookupOptions`, `MarketPriceLookupResult` |
| `unitPricing.ts` | Produção | 303 | `ElementaryUnitLabel`, `NormalizedQuantityParams`, `NormalizedQuantityResult`, `SymmetricSavingsResult`, `isTrueWeighableKg`, `calculateNormalizedQuantity` |
| `globalCatalogSchema.test.ts` | Teste | 222 | — |
| `functionalFamilies.ts` | Produção | 198 | `CANONICAL_FUNCTIONAL_FAMILY_ENTRIES`, `CANONICAL_FUNCTIONAL_FAMILY_MAP`, `sanitizeFunctionalFamily`, `FunctionalFamilyTaxonomyLike`, `resolveFunctionalFamilyForNode`, `buildFunctionalFamilyByKeyMap` |
| `taxonomyBrandExceptions.ts` | Produção | 29 | `DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS` |

### `src/functions/` (41 arquivos · 40791 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `adminOperations.ts` | Produção | 5033 | `DEFAULT_CANONICAL_LOCATIONS`, `RBAC_ROLES`, `RbacRoleId`, `RbacRoleConfig`, `DEFAULT_RBAC_ROLES`, `MasterSubcategoryEntry` |
| `ingestPurchase.ts` | Produção | 4438 | `INGEST_PURCHASE_SOURCES`, `IngestPurchaseSource`, `IngestPurchasePayloadSchema`, `IngestPurchasePayload`, `IngestPurchaseResponse`, `IngestTaxonomyWhitelistNode` |
| `governanceConsole.ts` | Produção | 2763 | `ADMIN_USER_ROLES`, `AdminUserRole`, `AdminUserRecord`, `GovernancePermissionMatrixRow`, `GOVERNANCE_PERMISSION_MATRIX`, `FOUR_NETWORKS` |
| `recalculateUser.ts` | Produção | 2408 | `RecalculateUserPayloadSchema`, `RecalculateUserPayload`, `RecalculateUserBatchDeleteOp`, `RecalculateUserBatchSetOp`, `RecalculateUserBatchOp`, `RecalculateUserStore` |
| `taxonomyCommercialRoutes.ts` | Produção | 2135 | `AdminUserRbacRecord`, `TaxonomyCommercialRoutesDeps`, `createAdminTaxonomyCommercialRouter`, `createMobileTaxonomyCommercialRouter` |
| `recalculateUser.test.ts` | Teste | 1852 | — |
| `userAppMirrorRoutes.ts` | Produção | 1407 | `DEFAULT_APP_MIRROR_CACHE_TTL_MS`, `DEFAULT_USER_LIST_CACHE_TTL_MS`, `DEFAULT_TAXONOMY_CACHE_TTL_MS`, `AdminUserDirectoryEntry`, `AppMirrorRoomStockSummary`, `AppMirrorMetricItem` |
| `userIngestPurchaseRoutes.ts` | Produção | 1274 | `UserIngestSourceChannel`, `UserIngestPurchaseStatus`, `UserIngestPurchaseResponse`, `UserIngestDedupLookup`, `UserIngestPurchaseRoutesDeps`, `UserIngestAttachmentSchema` |
| `http.ts` | Produção | 1199 | `ApiResponseMeta`, `ApiSuccessResponse`, `ApiErrorResponse`, `HttpHandlerDeps`, `ReceiptItemSchema`, `ManualOverrideSchema` |
| `userIngestPurchaseRoutes.test.ts` | Teste | 1181 | — |
| `governanceExplorer.test.ts` | Teste | 1148 | — |
| `marketingInsightsRoutes.ts` | Produção | 1025 | `MARKETING_CAMPAIGNS_COLLECTION`, `MARKETING_OVERVIEW_CACHE_TTL_MS`, `AudienceStageKey`, `MarketingInterestCategoryDef`, `MARKETING_INTEREST_CATEGORIES`, `MarketingUserRawBundle` |
| `userOnboardingRoutes.ts` | Produção | 952 | `VerifiedFirebaseUser`, `UserOnboardingRoutesDeps`, `OnboardingCompleteBodySchema`, `createUserOnboardingRouter` |
| `predictionAccuracyRoutes.ts` | Produção | 931 | `PREDICTION_ACCURACY_CACHE_TTL_MS`, `PredictionOriginKey`, `PredictionUrgencyKey`, `PredictionCalcModeKey`, `PredictionFeedbackActionKey`, `PredictionAnomalyCode` |
| `userNfceQrRoutes.test.ts` | Teste | 921 | — |
| `adminCollections.ts` | Produção | 900 | `CollectionDescriptor`, `LEGACY_EMPTY_ROOT_COLLECTIONS`, `KNOWN_RECOMPRA_COLLECTIONS`, `CURATED_OVERRIDE_FIELDS`, `AdminDocumentRecord`, `AdminUserSummary` |
| `eanOracleAndIndexRoutes.ts` | Produção | 872 | `ObaIndexedCounters`, `AdminManagedNetworkStatus`, `AdminEanOracleAndIndexRoutesDeps`, `invalidateStoreIndexNetworkCountsCache`, `queryIndexedCountsForNetworkFromFirestore`, `createAdminEanOracleAndIndexRouter` |
| `userTierAndLifecycleRoutes.ts` | Produção | 857 | `UserTierAndLifecycleRoutesDeps`, `AdminTierAndLifecycleRoutesDeps`, `createUserTierAndLifecycleRouter`, `createAdminTierAndLifecycleRouter` |
| `pipelineRoutes.ts` | Produção | 828 | `PipelineRoutesDeps`, `createAdminPipelineRouter`, `createCronPipelineRouter`, `createInternalPipelineRouter` |
| `userOnboardingRoutes.test.ts` | Teste | 802 | — |
| `amazonRecomendaRoutes.ts` | Produção | 775 | `AmazonRecomendaRoutesDeps`, `createAdminAmazonRecomendaRouter`, `createPublicAmazonRecomendaRouter`, `PUBLIC_AMAZON_RECOMENDA_CACHE_TTL_MS`, `PublicAmazonRecomendaCategoryItem`, `PublicAmazonRecomendaItem` |
| `discoveryGraphRoutes.ts` | Produção | 724 | `DiscoveryGraphRoutesDeps`, `createDiscoveryGraphRouter` |
| `userNfceQrRoutes.ts` | Produção | 634 | `NfceQrProcessStatus`, `NfceQrProcessResponse`, `UserNfceQrRoutesDeps`, `NfceQrProcessBodySchema`, `validateSafePublicHttpUrl`, `isNfcePurchaseAlreadyProcessed` |
| `promptRegistryRoutes.ts` | Produção | 553 | `PromptRegistryRoutesDeps`, `createAdminPromptRegistryRouter`, `createPublicActivePromptsRouter` |
| `productSimilarityRoutes.ts` | Produção | 533 | `UserProductSimilarityRoutesDeps`, `AdminSimilarityGraphRoutesDeps`, `createUserProductSimilarityRouter`, `createAdminSimilarityGraphRouter` |
| `executiveInsightsAndPing.test.ts` | Teste | 499 | — |
| `quoteRoutes.ts` | Produção | 416 | `QuoteRoutesDeps`, `QuoteTaxonomyCandidatesBodySchema`, `OneClickCartBodySchema`, `createQuoteRouter` |
| `discoveryCatalogRoutes.ts` | Produção | 391 | `DiscoveryCatalogRoutesDeps`, `createPublicDiscoveryCatalogRouter`, `createAdminDiscoveryCatalogRouter` |
| `bluesoftSandboxRoutes.ts` | Produção | 372 | `SandboxAdminUserRecord`, `BluesoftSandboxRoutesDeps`, `createBluesoftSandboxRouter` |
| `paretoWarmupRoutes.ts` | Produção | 334 | `AdminParetoWarmupRoutesDeps`, `createAdminParetoWarmupRouter` |
| `marketPriceCacheRoutes.ts` | Produção | 330 | `MarketPriceCacheRoutesDeps`, `createMarketPriceCacheRouter`, `createAdminMarketPriceCacheRouter` |
| `usageTelemetryRoutes.test.ts` | Teste | 314 | — |
| `usageTelemetryRoutes.ts` | Produção | 311 | `DEFAULT_USAGE_TELEMETRY_CACHE_TTL_MS`, `UsageTelemetryRoutesDeps`, `UsageTelemetrySummaryResponse`, `UserUsageSessionsResponse`, `createAdminUsageTelemetryRouter` |
| `nfInboxRoutes.ts` | Produção | 308 | `NfInboxRoutesDeps`, `createAdminNfInboxRouter`, `createCronNfInboxRouter`, `createInternalNfInboxRouter` |
| `adminSessionRoutes.ts` | Produção | 259 | `AdminSessionRoutesDeps`, `createAdminSessionRouter` |
| `parseTextListRoutes.ts` | Produção | 228 | `ParseTextListRoutesDeps`, `ParseTextListBodySchema`, `createParseTextListRouter` |
| `intelligenceRoutes.ts` | Produção | 224 | `IntelligenceRoutesDeps`, `createIntelligenceRouter` |
| `adminDiagnosticsRoutes.ts` | Produção | 214 | `AdminDiagnosticsRoutesDeps`, `createAdminDiagnosticsRouter` |
| `integrationsHealthRoutes.ts` | Produção | 214 | `IntegrationsHealthRoutesDeps`, `createAdminIntegrationsHealthRouter` |
| `health.ts` | Produção | 127 | `CleanHealthFirestoreResult`, `CleanHealthGeminiResult`, `CleanHealthResponse`, `CleanHealthDeps`, `applyPublicHealthCorsHeaders`, `createCleanHealthOptionsHandler` |
| `index.ts` | Produção | 105 | `createCoreHttpRouter`, `createHealthHandler`, `createIngestPreviewHandler`, `createReprocessHandler`, `createUrgencyEvaluateHandler`, `healthHandler` |

### `src/jobs/` (3 arquivos · 2771 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `reprocessPipeline.ts` | Produção | 1081 | `MarketPriceFetchParams`, `MarketPriceFetcher`, `ReprocessPipelineInput`, `ReprocessPipelineDeps`, `ReprocessPipelineSummary`, `ReprocessBasketItem` |
| `etapa3.test.ts` | Teste | 858 | — |
| `firestoreRepo.ts` | Produção | 832 | `RECOMPRA_COLLECTIONS`, `PurchaseRecord`, `NormalizedItemRecord`, `MarketComparisonSnapshot`, `RepurchasePreferenceRecord`, `PipelineRunRecord` |

### `src/scripts/` (3 arquivos · 526 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `smokeEtapa4.ts` | Produção | 326 | `SmokeCheckResult`, `SmokeSuiteResult`, `parseSmokeBaseUrl`, `buildSmokeReprocessPayload`, `runEtapa4SmokeSuite` |
| `testConnection.ts` | Produção | 160 | `FirebaseConnectionResult`, `runFirebaseConnectionTest` |
| `etapa4.test.ts` | Teste | 40 | — |

### `src/services/` (95 arquivos · 145292 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `discoveryGraphService.ts` | Produção | 7025 | `SUPPORTED_RETAILER_SLUGS`, `ALL_RETAILER_SLUGS`, `SupportedRetailerSlug`, `getActiveRetailerSlugs`, `RETAILER_LABEL_BY_SLUG`, `DEFAULT_OCCASION_LIMIT_PER_NODE` |
| `taxonomyCommercialEnricher.ts` | Produção | 5922 | `PRODUCT_TAXONOMY_COLLECTION`, `GLOBAL_CATALOG_COLLECTION`, `PRICE_BASIS_VALUES`, `PriceBasis`, `DIMENSIONAL_UNIT_VALUES`, `DimensionalUnit` |
| `storeEanIndexService.ts` | Produção | 5862 | `STORE_SKU_INDEX_COLLECTION`, `STORE_EAN_INDEX_STATUS_COLLECTION`, `STORE_EAN_INDEX_STATUS_DOC_ID`, `STORE_EAN_INDEXED_NETWORKS`, `StoreEanIndexedNetworkSlug`, `STORE_SKU_INDEXED_NETWORKS` |
| `storeSkuTaxonomyBackfillService.ts` | Produção | 4456 | `UNTRUSTED_CATEGORY_PATH_NETWORKS`, `isTrustedCategoryPathForNetwork`, `filterTrustedCategoryPathsForNetwork`, `StoreSkuMappingSource`, `BackfillCatalogSeedDoc`, `BackfillTaxonomySeedDoc` |
| `sefazFiscalDetailsService.ts` | Produção | 4271 | `SEFAZ_SP_QRCODE_BASE_URL`, `SEFAZ_SP_PUBLICA_BASE_URL`, `SEFAZ_SVRS_QRCODE_BASE_URL`, `USER_PURCHASE_SUBCOLLECTIONS`, `DEFAULT_SEFAZ_FETCH_TIMEOUT_MS`, `MAX_SEFAZ_REDIRECT_HOPS` |
| `catalogCommercialEnricher.ts` | Produção | 4138 | `OPEN_FOOD_FACTS_PRODUCT_API_BASE`, `OPEN_FOOD_FACTS_SEARCH_API_URL`, `BLUESOFT_SANDBOX_CACHE_COLLECTION`, `OPEN_FOOD_FACTS_USER_AGENT`, `OPEN_FOOD_FACTS_BATCH_DELAY_MS`, `STORE_LOOKUP_TIMEOUT_MS` |
| `taxonomyCommercial.test.ts` | Teste | 3583 | — |
| `masterPipelineOrchestrator.test.ts` | Teste | 3526 | — |
| `householdBasalProfileService.ts` | Produção | 3283 | `BASAL_V6_HORIZON_WEEKS`, `BASAL_V6_HORIZON_DAYS`, `BrandPriceProfileLabel`, `DIETARY_PREFERENCE_CODES`, `DietaryPreferenceCode`, `STRICT_MEDICAL_RESTRICTION_CODES` |
| `catalogPropagationService.ts` | Produção | 3279 | `MAX_FIRESTORE_BATCH_OPERATIONS`, `DEFAULT_PROPAGATION_BATCH_SIZE`, `DEFAULT_SAME_DATE_CYCLE_FALLBACK_DAYS`, `GroupRecurrencePrediction`, `extractExplicitUserRecurrencePreference`, `computeRecurrenceAndPredictionForGroup` |
| `masterPipelineOrchestrator.ts` | Produção | 2861 | `SYSTEM_SETTINGS_COLLECTION`, `PIPELINE_AUTOMATION_DOC_ID`, `PIPELINE_RUNS_COLLECTION`, `PIPELINE_RUN_TTL_DAYS`, `DEFAULT_DAILY_RUN_HOUR_BRT`, `DAILY_SCHEDULER_INTERVAL_MS` |
| `taxonomyMigration285Service.ts` | Produção | 2843 | `AllowedMeasureFamily`, `Taxonomy285DeactivationSpec`, `Taxonomy285InPlaceUpdateSpec`, `TaxonomyStoreCategoryCleanupSpec`, `Taxonomy285NewNodeSpec`, `TAXONOMY_285_DEACTIVATIONS` |
| `storeSkuTaxonomyBackfillService.test.ts` | Teste | 2726 | — |
| `discoveryCatalogService.ts` | Produção | 2543 | `DiscoveryStorageLocation`, `DISCOVERY_CATALOG_COLLECTION`, `DISCOVERY_CATALOG_CONTROL_COLLECTION`, `DISCOVERY_CATALOG_CONTROL_DOC_ID`, `DISCOVERY_CATALOG_DEFAULT_PAUSED`, `PRODUCT_TAXONOMY_COLLECTION` |
| `nfInboxEmailService.ts` | Produção | 2489 | `INBOUND_EMAIL_RECEIPTS_COLLECTION`, `NF_INBOX_STATE_COLLECTION`, `NF_INBOX_STATE_DOC_ID`, `DEFAULT_NF_INBOX_EMAIL`, `DEFAULT_NF_INBOX_POLL_MAX_MESSAGES`, `GMAIL_TOKEN_URL` |
| `eanOracleCascadeService.ts` | Produção | 2482 | `EAN_ORACLE_CASCADE_ORDER`, `EanOracleProviderId`, `EanOracleProviderSpec`, `EAN_ORACLE_PROVIDERS`, `ALLOWED_EAN_ORACLE_HOSTS`, `EAN_ORACLE_MEASURE_TOLERANCE_RATIO` |
| `discoveryGraphService.test.ts` | Teste | 2462 | — |
| `unifiedBasalV6GeneratorService.ts` | Produção | 2343 | `HomeStorageLocation`, `MIN_BASAL_RELEVANCE_SCORE`, `ActiveTaxonomyBasalNode`, `CanonicalBasalCartResponseItem`, `UnifiedBasalV6GenerationResult`, `EXTENDED_BASAL_V6_TEMPLATES` |
| `eanOracleAndStoreIndex.test.ts` | Teste | 2280 | — |
| `quoteTaxonomyCandidatesService.ts` | Produção | 2274 | `DEFAULT_MAX_QUOTE_CANDIDATES_PER_KEY`, `MAX_QUOTE_CANDIDATES_PER_KEY`, `MAX_QUOTE_ITEMS_PER_REQUEST`, `QUOTE_SNAPSHOT_CACHE_TTL_MS`, `QUOTE_TAXONOMY_CACHE_TTL_MS`, `QuoteCandidateRelationType` |
| `zeroTouchQueueService.ts` | Produção | 2211 | `PIPELINE_JOBS_COLLECTION`, `CATALOG_ONLY_QUEUE_UID`, `PARETO_WARMUP_QUEUE_UID`, `PARETO_WARMUP_JOB_ID`, `SIMILARITY_GRAPH_QUEUE_UID`, `SIMILARITY_GRAPH_JOB_ID` |
| `amazonRecomendaService.ts` | Produção | 2193 | `AMAZON_RECOMENDA_CATEGORIES_COLLECTION`, `AMAZON_RECOMENDA_CONFIG_COLLECTION`, `AMAZON_RECOMENDA_STATUS_DOC_ID`, `AMAZON_RECOMENDA_SCHEMA_VERSION`, `MAX_AMAZON_RECOMENDA_CATEGORIES`, `MAX_AMAZON_RECOMENDA_OPTIONS_PER_CATEGORY` |
| `paretoCatalogWarmupService.ts` | Produção | 2192 | `PARETO_WARMUP_CONFIG_COLLECTION`, `PARETO_WARMUP_CONFIG_DOC_ID`, `DEFAULT_PARETO_TARGET_PER_NETWORK`, `MIN_PARETO_TARGET_PER_NETWORK`, `MAX_PARETO_TARGET_PER_NETWORK`, `DEFAULT_PARETO_MAX_SLICES_PER_BATCH` |
| `orphanCatalogAbsorptionService.ts` | Produção | 2122 | `ORPHAN_ABSORPTION_SOURCE_NAME`, `DEFAULT_ORPHAN_AI_CONCURRENCY`, `HistoricalOrphanSourceTag`, `HistoricalSourceItem`, `OfficialTaxonomyNodeRecord`, `OrphanCatalogAbsorptionStore` |
| `storeCategoryTreeService.ts` | Produção | 1989 | `STORE_CATEGORY_TREES_COLLECTION`, `GLOBAL_PRODUCTS_CATALOG_COLLECTION`, `DEFAULT_STORE_TREE_FETCH_TIMEOUT_MS`, `DEFAULT_STORE_TREE_RETRY_BACKOFFS_MS`, `DEFAULT_DELAY_BETWEEN_NETWORKS_MS`, `DEFAULT_DELAY_BETWEEN_ENDPOINTS_MS` |
| `lifecycleEmailService.ts` | Produção | 1732 | `LIFECYCLE_TEMPLATES_COLLECTION`, `LIFECYCLE_TEMPLATES_DOC_ID`, `LIFECYCLE_TEST_LOGS_DOC_ID`, `LifecycleEmailStageKey`, `LifecycleEmailStageCode`, `LifecycleEmailLogStatus` |
| `storeAisleDeParaService.ts` | Produção | 1708 | `UMBRELLA_BROAD_AISLE_SEGMENTS`, `BROAD_FAMILY_GROUP_ONLY_SEGMENTS`, `AisleDeParaTaxonomyDoc`, `AisleDeParaTreeDoc`, `StoreAisleDeParaStore`, `ClassifiedStoreAisleDecision` |
| `catalogCommercialEnricher.test.ts` | Teste | 1685 | — |
| `retailHttpClient.ts` | Produção | 1684 | `ResilientHttpProviderId`, `WafBlockKind`, `CircuitBreakerState`, `ProviderCircuitSnapshot`, `RetailerProxyRuntimeSummary`, `BrowserHeaderProfile` |
| `productSimilarityGraphService.ts` | Produção | 1634 | `DEFAULT_MAX_EDGES_PER_SOURCE`, `DEFAULT_SIMILAR_PRODUCTS_LIMIT`, `MAX_SIMILAR_PRODUCTS_LIMIT`, `EXACT_SIZE_RATIO_MIN`, `EXACT_SIZE_RATIO_MAX`, `NormalizedQuantityUnit` |
| `recompraCoreEvolution.test.ts` | Teste | 1600 | — |
| `receiptQuoteMatchService.ts` | Produção | 1577 | `QUOTE_MATCH_MIN_RATE`, `QUOTE_MATCH_WINDOW_DAYS`, `QUOTE_MATCH_WINDOW_MS`, `QuoteSessionSnapshot`, `ReceiptQuoteMatchCandidate`, `ReceiptQuoteLinkPayload` |
| `discoveryOccasionPlanService.test.ts` | Teste | 1530 | — |
| `taxonomyCascadePropagationService.ts` | Produção | 1441 | `UserSubcollectionName`, `TaxonomyCascadeTaxonomyDoc`, `TaxonomyCascadeWriteOp`, `TaxonomyCascadePropagationStore`, `TaxonomyCascadePropagationOptions`, `CatalogManualOverrideAuditEntry` |
| `parseTextListService.ts` | Produção | 1427 | `DEFAULT_PARSE_TEXT_LIST_MAX_ITEMS`, `MAX_PARSE_TEXT_LIST_MAX_ITEMS`, `MAX_PARSE_TEXT_LIST_RAW_CHARS`, `PARSE_TEXT_LIST_LLM_TIMEOUT_MS`, `ParseTextListSource`, `ParseTextListUnit` |
| `bluesoftSandboxService.ts` | Produção | 1347 | `BLUESOFT_SANDBOX_COLLECTION`, `BLUESOFT_SANDBOX_CATALOG_READ_COLLECTION`, `BLUESOFT_SANDBOX_DAILY_QUOTA_LIMIT`, `BLUESOFT_SANDBOX_DEFAULT_DELAY_MS`, `BLUESOFT_SANDBOX_DEFAULT_MAX_RESULTS_PER_TEXT`, `BLUESOFT_COSMOS_OFFICIAL_API_BASE` |
| `apiTelemetryService.ts` | Produção | 1333 | `API_TELEMETRY_DAILY_COLLECTION`, `EXTERNAL_API_PROVIDERS`, `ExternalApiProviderId`, `ExternalApiErrorSample`, `RecordExternalApiCallInput`, `ApiTelemetryDailyDoc` |
| `catalogPropagationService.test.ts` | Teste | 1299 | — |
| `usageTelemetryService.ts` | Produção | 1287 | `UsageEventCategory`, `UsageDeviceType`, `UsageMetadataChip`, `UsageTimelineEvent`, `UsageSessionJourney`, `UsageTelemetrySummary` |
| `promptRegistryService.ts` | Produção | 1265 | `AI_PROMPT_REGISTRY_COLLECTION`, `PROMPT_REGISTRY_CACHE_TTL_MS`, `PROMPT_VERSION_HISTORY_MAX`, `PromptAppTarget`, `PROMPT_REGISTRY_KEYS`, `PromptRegistryKey` |
| `shoppingSessionsFeedbackService.ts` | Produção | 1249 | `AUDIT_SHOPPING_SESSIONS_COLLECTION`, `OfficialPartnerNetwork`, `ConfirmedSessionOfferCandidate`, `ShoppingSessionsFeedbackStore`, `SyncShoppingSessionsParams`, `SyncShoppingSessionsSummary` |
| `discoveryShowcaseEngine.ts` | Produção | 1190 | `DISCOVERY_MAX_SANITY_PRICE_BRL`, `DISCOVERY_REAL_PROMO_MIN_DISCOUNT_RATIO`, `DISCOVERY_REAL_PROMO_MAX_DISCOUNT_RATIO`, `DISCOVERY_FRESHNESS_WINDOW_MS`, `DISCOVERY_SHOWCASE_MIN_CARDS`, `DISCOVERY_SHOWCASE_MAX_CARDS` |
| `obaHortifrutiConnectorService.test.ts` | Teste | 1181 | — |
| `obaHortifrutiConnectorService.ts` | Produção | 1139 | `OBA_BASE_URL`, `OBA_CATALOG_SEARCH_BASE_URL`, `OBA_CHECKOUT_CART_ADD_URL`, `OBA_DEFAULT_SP_CEP`, `OBA_DEFAULT_SALES_CHANNEL`, `OBA_DEFAULT_SELLER_ID` |
| `onda1AuditFixes.test.ts` | Teste | 1089 | — |
| `paretoCatalogWarmupService.test.ts` | Teste | 1084 | — |
| `infosimplesSefazNfce.test.ts` | Teste | 1080 | — |
| `catalogDeduplicationService.ts` | Produção | 1069 | `SHOPPING_LIST_COLLECTION`, `USER_EXPANDED_ITEMS_SUBCOLLECTION`, `DeduplicationAbsorbedItem`, `DeduplicationGroupPlan`, `DeduplicateCatalogResult`, `CatalogReferenceDoc` |
| `priceBenchmarksService.ts` | Produção | 1064 | `PriceBenchmarkBaseUnit`, `PriceBenchmarkBasis`, `NetworkPriceBenchmarkEntry`, `ProductPriceBenchmark`, `PriceBenchmarksResponse`, `CheckoutAccuracySessionRow` |
| `sefazParser.ts` | Produção | 1055 | `DEFAULT_HTTP_SEFAZ_TIMEOUT_MS`, `DEFAULT_HEADLESS_SEFAZ_TIMEOUT_MS`, `HeadlessSefazExtractionParams`, `HttpSefazExtractionParams`, `HeadlessSefazFailureCategory`, `HeadlessSefazExtractionResult` |
| `discoveryCatalogService.test.ts` | Teste | 1046 | — |
| `pofTaxonomyExpansionService.ts` | Produção | 1034 | `CatalogReclassificationDoc`, `CatalogReclassificationStore`, `FirestoreCatalogReclassificationStore`, `SeedPofExpandedTaxonomyResult`, `seedPofExpandedTaxonomyNodes`, `matchSpecificExpandedTaxonomyNode` |
| `nfInboxEmailService.test.ts` | Teste | 1011 | — |
| `userTierService.ts` | Produção | 968 | `USER_TIER_MATRIX_COLLECTION`, `USER_TIER_MATRIX_DOC_ID`, `TierLevelNumber`, `TierLevelKey`, `TierFeatureKey`, `MonthlyActivityStatus` |
| `discoveryOccasionPlanService.ts` | Produção | 959 | `MAX_OCCASION_SLOTS`, `MAX_OCCASION_SUBTITLE_WORDS`, `MAX_OCCASION_REASON_WORDS`, `MAX_OCCASION_OMITTED_NOTES`, `MAX_OCCASION_PROMPT_CONTEXT_CHARS`, `OccasionUnit` |
| `phase1PhysicalAndQuote.test.ts` | Teste | 951 | — |
| `userTierAndLifecycle.test.ts` | Teste | 933 | — |
| `unifiedBasalV6GeneratorService.test.ts` | Teste | 920 | — |
| `receiptQuoteMatchService.test.ts` | Teste | 892 | — |
| `wave2ShowcaseAndRank.test.ts` | Teste | 858 | — |
| `retailHttpClient.test.ts` | Teste | 851 | — |
| `adminDiagnosticsExportService.ts` | Produção | 850 | `DIAGNOSTICS_FRESH_TTL_HOURS`, `DIAGNOSTICS_FRESH_TTL_MS`, `DiagnosticNetworkSkuCounters`, `DiagnosticCategoryTreeSummary`, `AdminDiagnosticsSnapshotData`, `AdminDiagnosticsDataSource` |
| `pofBasalProteinAndTestEmail.test.ts` | Teste | 845 | — |
| `promptRegistryService.test.ts` | Teste | 837 | — |
| `zeroTouchPipeline.test.ts` | Teste | 833 | — |
| `amazonRecomendaService.test.ts` | Teste | 790 | — |
| `adminDiagnosticsExportService.test.ts` | Teste | 775 | — |
| `catalogPipelineHardening.test.ts` | Teste | 758 | — |
| `productSimilarityGraph.test.ts` | Teste | 755 | — |
| `waves2And3Evolution.test.ts` | Teste | 713 | — |
| `catalogStructuralGates.test.ts` | Teste | 707 | — |
| `taxonomyCanonicalExpansion.test.ts` | Teste | 693 | — |
| `adminConsoleEvolution.test.ts` | Teste | 684 | — |
| `welcomeSummaryEmailService.ts` | Produção | 684 | `WelcomeEmailStatus`, `RoomPredictionCount`, `WelcomeSummaryEmailContent`, `WelcomeSummaryUserSnapshot`, `WelcomeSummaryEmailStore`, `WelcomeGmailSender` |
| `marketPriceCacheService.ts` | Produção | 666 | `STORE_OFFER_PRICE_BASIS_VALUES`, `StoreOfferInputSchema`, `StoreOfferInput`, `StoreOfferUpsertBodySchema`, `NormalizedStoreOfferRow`, `PersistedStoreOfferDoc` |
| `catalogSemanticFallbackService.ts` | Produção | 660 | `PRODUCT_TAXONOMY_COLLECTION`, `SemanticFallbackStore`, `FirestoreSemanticFallbackStore`, `SemanticFallbackDeps`, `SemanticFallbackSummary`, `AdHocTaxonomyHygieneSummary` |
| `coreRetailAndQuoteContractFixes.test.ts` | Teste | 656 | — |
| `zeroTouchHardening.test.ts` | Teste | 631 | — |
| `bluesoftSandbox.test.ts` | Teste | 626 | — |
| `adminSessionAuthService.ts` | Produção | 606 | `ADMIN_SESSION_COOKIE_NAME`, `DEFAULT_ADMIN_SESSION_TTL_SEC`, `AdminSessionAuthMethod`, `VerifiedAdminSession`, `AdminSessionRequest`, `AdminUserLookupEntry` |
| `wave1P0Hardening.test.ts` | Teste | 595 | — |
| `firestoreQuotaOptimization.test.ts` | Teste | 586 | — |
| `pofTaxonomyExpansion.test.ts` | Teste | 577 | — |
| `parseTextListService.test.ts` | Teste | 547 | — |
| `taxonomyCascadePropagationService.test.ts` | Teste | 538 | — |
| `storeAisleDeParaService.test.ts` | Teste | 534 | — |
| `catalogStructuralSanitizationService.ts` | Produção | 519 | `StructuralSanitizationOptions`, `StructuralSanitizationSample`, `StructuralCatalogSanitizationResult`, `CanonicalCatalogStatus`, `CanonicalCurationStatus`, `normalizeCatalogCurationStatusFields` |
| `taxonomyMigration285Service.test.ts` | Teste | 496 | — |
| `codeInventoryService.ts` | Produção | 445 | `CODE_INVENTORY_APP_NAME`, `CODE_INVENTORY_OPT_IN_ENV_VAR`, `CODE_INVENTORY_TOP_PRODUCTION_LIMIT`, `CodeInventoryFileEntry`, `CodeInventoryQuantitativeSummary`, `CodeInventoryReport` |
| `codeInventoryService.test.ts` | Teste | 338 | — |
| `paodeacucarResilience.test.ts` | Teste | 245 | — |
| `proteinIsotonicSanitizationService.ts` | Produção | 222 | `CatalogIsotonicDoc`, `ProteinIsotonicSanitizationStore`, `FirestoreProteinIsotonicSanitizationStore`, `InMemoryProteinIsotonicSanitizationStore`, `ProteinIsotonicSanitizationResult`, `sanitizeProteinDrinksMisclassifiedAsIsotonic` |
| `adminSessionAuthService.test.ts` | Teste | 190 | — |
| `householdBasalProfileService.test.ts` | Teste | 94 | — |
| `taxonomyCriteriaMarkdown.test.ts` | Teste | 70 | — |

### `src/types/` (1 arquivos · 220 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `index.ts` | Produção | 220 | `CategoriaMacro`, `CategoriaMacroOrPending`, `CanonicalStorageLocation`, `OndeGuardamosEfetivo`, `OndeGuardamosOrPending`, `MeasurementDimension` |

### `src/utils/` (7 arquivos · 3345 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `adminOperations.test.ts` | Teste | 1589 | — |
| `storeTreeParsers.ts` | Produção | 719 | `StoreTreePlatform`, `StoreCategoryNode`, `normalizeTreeTextForMatch`, `slugifyTreeSegment`, `parseVtexCategoryTreePayload`, `parseVtexIntelligentSearchFacetsPayload` |
| `dataAccess.test.ts` | Teste | 346 | — |
| `tableExport.ts` | Produção | 285 | `MarkdownExportParams`, `XlsxExportParams`, `extractTableColumns`, `formatCellValue`, `exportRowsToMarkdown`, `exportRowsToXlsxBlob` |
| `tableSort.ts` | Produção | 199 | `SortDirection`, `SortColumnType`, `TableSortState`, `DEFAULT_TABLE_SORT`, `parseSortableTimestampMs`, `sortTableRows` |
| `safeApiFetch.ts` | Produção | 153 | `SafeJsonSuccess`, `SafeJsonFailure`, `SafeJsonResult`, `isJsonContentType`, `looksLikeHtmlBody`, `parseJsonResponseSafe` |
| `recompraUtm.ts` | Produção | 54 | `RecompraUtmContext`, `RecompraUtmOptions`, `RECOMPRA_UTM_SOURCE`, `withRecompraUtm` |
