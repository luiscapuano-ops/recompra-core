# Raio-X de Código — Recompra Mobile

- **Aplicativo:** Recompra Mobile
- **Gerado em (UTC):** 2026-12-31T04:05:27.721Z
- **Escopo analisado:** `src/**/*.ts` e `src/**/*.tsx`

---

## 1. Diretrizes do Projeto (`GEMINI.md`)

# GEMINI.md — Diretrizes de Engenharia · Recompra Mobile

Leia e siga integralmente estas regras antes de planejar, criar ou alterar qualquer arquivo neste repositório.

## 1. Princípios Inegociáveis

- **Soluções 100% gerais e conceituais:** proibido hardcoding por marca, SKU, EAN, loja ou rede de teste. Toda regra deve operar sobre sinais estruturais, taxonomia canônica e contratos genéricos.
- **Escopo mínimo e cirúrgico:** altere apenas os arquivos e funções estritamente ligados à tarefa atual. Não refatore telas, hooks ou módulos estáveis fora do escopo pedido.
- **Proteção dos Hard Gates:** nunca altere `src/services/offerCompatibilityGates.ts` nem as heurísticas de pesáveis/cold start sem pedido explícito do usuário.
- **Preservação de invariantes:** nunca regrida garantias já validadas de cotação (`totalPrice`, `R$/kg`, escala `1 un`, Modal Trocar ordenado por `P` e `decisionStep`, frescor de promoção `>48h` e histórico exibindo marca/SKU real da nota).
- **Padrão UX Mobile (`390×844px`):**
  - Primeira dobra limpa sem empilhar cabeçalhos fixos.
  - Zero emojis literais na UI (use apenas ícones da biblioteca instalada ou SVGs semânticos do projeto).
  - Linguagem cotidiana e humana, sem jargão estatístico ou de engenharia.
- **Segurança por padrão:** nunca exponha segredos no cliente (`VITE_*`), valide entradas no servidor, confine leituras de disco dentro da raiz do projeto e exija autenticação + autorização server-side em rotas protegidas (`/api/*`).

## 2. Contratos & Dados

- **Datas de NFC-e (upload vs. emissão):**
  - Mantenha `uploadedAt` / `createdAt` estritamente separados da data real de emissão fiscal (`data_emissao` / `dhEmi` → `data`).
  - Rascunhos otimistas em background devem sempre reconciliar a data real de emissão no cache local e no Firestore assim que o `recompra-core` concluir.
- **Firestore sem falhas silenciosas:**
  - Nunca engula erros de escrita ou exclusão (`deleteDoc`, `setDoc`, `updateDoc`, `writeBatch`).
  - Na exclusão de compras, resolva o documento real em `users/{uid}/compras` via `firestoreDocId`, `compraId` e fallback por `id` / `chave_acesso` / `access_key`.
  - Limpe documentos vinculados (`users/{uid}/itens_expandidos` e `processed_imports`), cancele operações pendentes no `sync_outbox` e invalide caches locais/SWR (`recompra_home_swr_v1_<uid>`).
  - Em caso de erro ou documento ausente, faça rollback na UI e exiba mensagem clara.
- **Links externos, UTMs e Afiliados:**
  - Preserve intactos todos os parâmetros UTM (incluindo `attributes[utm_*]` nos permalinks Shopify do St. Marche), query params e fragmentos `#` ao anexar parâmetros de afiliados (`outboundAffiliateService.ts`).
  - Registre cliques de saída em modo *fire-and-forget* não-bloqueante.
- **Cache persistente (`localStorage`):**
  - Todo uso deve ter guarda contra ausência de `window` e `QuotaExceededError`, TTL explícito e invalidação limpa ao trocar CEP, perfil ou forçar recotação.
- **Permissões Super Admin:**
  - Qualquer ferramenta ou endpoint administrativo deve validar token Firebase e permissão `isSuperAdmin()` no servidor, sem confiar apenas em flags de cliente.

## 3. Validação Enxuta Obrigatória (Economia de Cota)

Nunca rode a suíte completa de testes por padrão. Ao final de cada tarefa, execute **apenas** estes três comandos:

1. `node --import tsx --test <arquivos_de_teste_afetados>` — testes unitários afetados ou novos
2. `npx tsc --noEmit` — verificação estrita de tipos TypeScript
3. `npm run build` — validação final do bundle de produção Vite

## 4. Mapa Rápido dos Arquivos Centrais

- `src/services/offerCompatibilityGates.ts` — Hard Gates determinísticos de compatibilidade e proteção contra falsos positivos.
- `src/services/skuProbabilityEngine.ts` — Motor probabilístico (`P`) para ranqueamento e seleção automática de SKUs.
- `src/services/storeSearchCascadeResolver.ts` — Resolução em cascata por loja e coerência de candidatos no Modal Trocar.
- `src/services/historicalSkuResolver.ts` — Consolidação de SKUs habituais da casa a partir do histórico de compras.
- `src/services/multiStoreAuditEngine.ts` — Auditoria de cestas, totais e comparabilidade entre redes ativas.
- `src/services/basketNormalizationUtils.ts` — Normalização de unidades, packs, quantidades e itens pesáveis.
- `src/services/supermarketProxyParsers.ts` — Contratos de oferta (`MarketOffer`, `MarketLookupResponse`) e parsers das redes.
- `src/services/userSyncService.ts` — Sincronização Firestore/IndexedDB, deserialização de compras e cache SWR por UID.
- `src/services/expandedItemsRealtimeService.ts` — Listeners em tempo real (`itens_expandidos`, `compras`), histórico por item e exclusão real de compras.
- `src/services/recompraCoreClient.ts` — Cliente HTTP do Recompra Core (ingestão NFC-e em background, recálculo e reconciliação pós-Core).
- `src/services/outboundAffiliateService.ts` — Gancho configurável de afiliados por rede preservando UTMs e log *fire-and-forget* de cliques.
- `src/components/tabs/BuyTab.tsx` — Fluxo principal de Lista, Cotação em 2 fases, cache persistente por item e fechamento de cesta.

## 5. Boas Práticas de Operação

- Mantenha logs diagnósticos sem vazar tokens, e-mails ou dados sensíveis.
- Prefira funções puras testáveis nos serviços em `src/services/` e componentes finos em `src/components/`.
- Em endpoints de `server.ts`, use sempre `verifyFirebaseIdToken`, bloqueie rotas internas em produção quando aplicável e retorne erros HTTP limpos sem stack traces.

---

## 2. Resumo Quantitativo

| Categoria | Arquivos | Linhas |
| --- | ---: | ---: |
| Produção (`src/**/*.ts,tsx`, excluindo testes) | 150 | 190996 |
| Testes (`*.test.*` / `__tests__`) | 109 | 62058 |
| **Total** | **259** | **253054** |

---

## 3. Top 15 Maiores Arquivos de Produção

| # | Arquivo | Linhas | Pasta / Camada | Resumo |
| ---: | --- | ---: | --- | --- |
| 1 | `src/services/storeSearchCascadeResolver.ts` | 10718 | src/services (Serviços & Motores) | Motor de Busca em Cascata Orientado 100% pela Taxonomia Mestre (`storeSearchCascadeResolver`). Opera exclusivamente a partir do... |
| 2 | `src/components/tabs/BuyTab.tsx` | 8570 | src/components/tabs (Abas Principais) | Exporta: UndoBuyDecisionInfo, BuyTabQuickEditPayload, BuyTabDemoPreviewConfig, BuyTab |
| 3 | `src/services/skuProbabilityEngine.ts` | 6484 | src/services (Serviços & Motores) | Pure Probabilistic & Deterministic SKU Selection Engine (`skuProbabilityEngine.ts`). Models how a human shopper chooses 1 SKU p... |
| 4 | `src/App.tsx` | 6076 | src (Raiz / App Shell) | SPDX-License-Identifier: Apache-2.0 |
| 5 | `src/services/recompraCoreProxyCore.ts` | 5818 | src/services (Serviços & Motores) | Exporta: RecompraCorePurchaseSource, ALLOWED_CORE_PURCHASE_SOURCES, RecompraCoreRecalculateReason, ALLOWED_CORE_RECALCULATE_REASONS |
| 6 | `src/services/supermarketProxyParsers.ts` | 5357 | src/services (Serviços & Motores) | Exporta: MarketStoreId, CORE_FOUR_MARKET_STORE_IDS, MARKET_STORE_IDS, MARKET_STORE_LABELS |
| 7 | `src/services/userSyncService.ts` | 5143 | src/services (Serviços & Motores) | Exporta: CURRENT_MIGRATION_VERSION, OperationType, FirestoreErrorInfo, EmailNotVerifiedError |
| 8 | `src/services/marketPriceService.ts` | 4786 | src/services (Serviços & Motores) | Exporta: CepMarketCoverageResult, clearCepCoverageMemoryCache, getCachedCepMarketCoverage, fetchCepMarketCoverageWithCache |
| 9 | `src/services/productClassifier.ts` | 4006 | src/services (Serviços & Motores) | Exporta: ClassificationContext, RemoteClassifyPayload, ClassifyPurchaseItemsOptions, STRUCTURED_CALIBRATION_PROFILES |
| 10 | `src/services/offerCompatibilityGates.ts` | 3890 | src/services (Serviços & Motores) | Shared Conceptual Hard Compatibility Gates (`offerCompatibilityGates.ts`). 100% general, domain-driven structural barriers shar... |
| 11 | `src/services/productTaxonomyEngine.ts` | 3453 | src/services (Serviços & Motores) | Exporta: MeasurementDimension, TaxonomyResolutionSource, ProteinGroup, CanonicalTaxonomyMasterEntry |
| 12 | `src/services/multiStoreAuditEngine.ts` | 3279 | src/services (Serviços & Motores) | Exporta: StoreId, AuditSessionStatus, ItemInputOrigin, AuditBasketItem |
| 13 | `src/components/ShoppingItemDetailModal.tsx` | 3041 | src/components (Componentes UI) | Exporta: ShoppingItemDetailModal |
| 14 | `src/services/discoveryCatalogClient.ts` | 3016 | src/services (Serviços & Motores) | Exporta: DISCOVERY_CATALOG_CACHE_TTL_MS, DISCOVERY_CATALOG_MIN_SLOTS, DISCOVERY_CATALOG_MAX_SLOTS, DISCOVERY_CATALOG_MAX_ALTERNATIVES_PER_SLOT |
| 15 | `src/services/similarityGraphClient.ts` | 2997 | src/services (Serviços & Motores) | Exporta: SimilarityRelationType, SIMILARITY_RELATION_ORDER, SimilarityGraphStoreOfferHint, SimilarityGraphCandidate |

---

## 4. Inventário Completo de `src/` por Pasta

### `src` (3 arquivos · 6981 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `App.tsx` | Produção | 6076 | `App` |
| `types.ts` | Produção | 884 | `ClassificationConfidence`, `LocalArmazenamentoOficial`, `CategoriaPrincipalOficial`, `ClassificationSourcePriority`, `ClassificationAuditSnapshot`, `NormalizedFiscalProductInput`, `NormalizedFiscalProductOutput`, `PurchaseItem` |
| `main.tsx` | Produção | 21 | — |

### `src/components` (15 arquivos · 12841 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `ShoppingItemDetailModal.tsx` | Produção | 3041 | `ShoppingItemDetailModal` |
| `OnboardingBasalV6Modal.tsx` | Produção | 1696 | `OnboardingBasalV6ModalProps`, `OnboardingBasalV6Modal` |
| `ProductChartModal.tsx` | Produção | 1254 | `ProductChartModal` |
| `NFCeScannerModal.tsx` | Produção | 1200 | `NFCeScannerModal` |
| `GenericProductDetailModal.tsx` | Produção | 1193 | `GenericProductDetailModal` |
| `LoginScreen.tsx` | Produção | 791 | `LoginErrorState`, `LoginScreen` |
| `BarcodeScannerModal.tsx` | Produção | 623 | `BarcodeScannerModal` |
| `NFCeReviewModal.tsx` | Produção | 601 | `NFCeReviewModal` |
| `ProductBarcodeModal.tsx` | Produção | 588 | `ProductBarcodeModal` |
| `GmailImportPreviewModal.tsx` | Produção | 415 | `GmailImportPreviewModal` |
| `DemoScriptOverlay.tsx` | Produção | 401 | `DemoScriptOverlayProps`, `DemoScriptOverlay` |
| `InstallModal.tsx` | Produção | 341 | `InstallModal` |
| `FirstPurchasesHubModal.tsx` | Produção | 313 | `FirstPurchasesHubModalProps`, `FirstPurchasesHubModal` |
| `LegalConsentScreen.tsx` | Produção | 247 | `LegalConsentScreenProps`, `LegalConsentScreen` |
| `ProductThumbnail.tsx` | Produção | 137 | `ProductThumbnail` |

### `src/components/comprar` (11 arquivos · 13823 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `DescobertasView.tsx` | Produção | 2815 | `AcceptedDiscoveryEntry`, `DescobertasViewProps`, `DescobertasView` |
| `FinalDiscoveryCheckoutDrawer.tsx` | Produção | 2358 | `FinalCheckoutSavedResult`, `ObaHortifrutiClosingSession`, `FinalDiscoveryCheckoutDrawer` |
| `MarketComparisonSummaryPanel.tsx` | Produção | 2167 | `PerStoreQuoteProgressSummary`, `isStoreLineLoading`, `MarketComparisonSummaryPanel` |
| `QuickAddQuoteItemInline.tsx` | Produção | 1935 | `QuickAddQuoteItemDraft`, `AutocompleteSuggestion`, `QuickAddSearchResult`, `QuickAddSessionEntry`, `ResolvedQuickAddSessionItem`, `tokenizeSearchWords`, `filterAndRankQuickAddSuggestions`, `buildQuickAddDraftFromAction` |
| `ReviewDeckView.tsx` | Produção | 1214 | `DeckTimeAxis`, `DeckRoomId`, `DECK_OFFICIAL_ROOMS`, `formatDeckHumanContext`, `ReviewDeckViewProps`, `ReviewDeckView` |
| `PostMarketInterestsModal.tsx` | Produção | 1096 | `PostMarketInterestsModal` |
| `PasteTextListModal.tsx` | Produção | 744 | `ConfirmedParsedTextListItem`, `PasteTextListModalProps`, `PasteTextListModal` |
| `AssortmentIntersectionVisualizer.tsx` | Produção | 726 | `AssortmentIntersectionVisualizer` |
| `matchTypeVisuals.ts` | Produção | 382 | `MatchTypeCardTheme`, `getMatchTypeVisualTheme`, `formatPendingOrangeBannerMessage`, `resolveForkedLineCleanDisplayLabels` |
| `PackageSizeIcon.tsx` | Produção | 209 | `PackageSizeComparisonState`, `PackageSizeComparisonResult`, `resolvePackageSizeComparison`, `formatCompactDietaryAlertText`, `PackageSizeIcon` |
| `MarketSwapSheet.tsx` | Produção | 177 | `MarketSwapSheetProps`, `MarketSwapSheet` |

### `src/components/guide` (1 arquivos · 362 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `AppHowToUseModal.tsx` | Produção | 362 | `AppHowToUseModalProps`, `AppHowToUseModal` |

### `src/components/history` (1 arquivos · 881 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `HistorySpendingView.tsx` | Produção | 881 | `HistorySpendingView` |

### `src/components/icons` (1 arquivos · 721 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `AppIcons.tsx` | Produção | 721 | `APP_ICON_STROKE_WIDTH`, `AppIconProps`, `HalfLevelIcon`, `EmptyZeroIcon`, `NotNowClockArrowIcon`, `CartPlusIcon`, `QuotationPodiumIcon`, `PackageSizeSameIcon` |

### `src/components/interests` (1 arquivos · 188 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `InterestsPicker.tsx` | Produção | 188 | `InterestsPickerGridProps`, `InterestsPickerGrid`, `InterestsEditorSheetProps`, `InterestsEditorSheet` |

### `src/components/products` (1 arquivos · 322 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `CanonicalTaxonomyFields.tsx` | Produção | 322 | `CanonicalTaxonomyFields` |

### `src/components/public` (2 arquivos · 567 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `PrivacyPolicyScreen.tsx` | Produção | 319 | `PrivacyPolicyScreen` |
| `TermsOfServiceScreen.tsx` | Produção | 248 | `TermsOfServiceScreen` |

### `src/components/recomenda` (1 arquivos · 1453 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `AmazonRecomendaView.tsx` | Produção | 1453 | `AmazonRecomendaViewProps`, `AmazonRecomendaView` |

### `src/components/tabs` (7 arquivos · 15242 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `BuyTab.tsx` | Produção | 8570 | `UndoBuyDecisionInfo`, `BuyTabQuickEditPayload`, `BuyTabDemoPreviewConfig`, `BuyTab` |
| `ProductsTab.tsx` | Produção | 2370 | `ProductsTab` |
| `SettingsTab.tsx` | Produção | 1563 | `ThemeMode`, `SettingsTabProps`, `SettingsTab` |
| `HistoryTab.tsx` | Produção | 1187 | `HistoryTab` |
| `HomeTab.tsx` | Produção | 1073 | `HomeDiscoveryThemeIntent`, `HomeTab` |
| `AdvisorTab.tsx` | Produção | 424 | `AdvisorTab` |
| `AdvisorComingSoonView.tsx` | Produção | 55 | `AdvisorComingSoonView` |

### `src/components/ui` (3 arquivos · 265 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `EditorialCover.tsx` | Produção | 127 | `LegacyOccasionCoverKey`, `EditorialCoverKey`, `INTEREST_COVER_IMAGES`, `EDITORIAL_COVER_IMAGES`, `EditorialCoverProps`, `EditorialCover` |
| `MobileBottomSheet.tsx` | Produção | 126 | `MobileBottomSheetProps`, `MobileBottomSheet` |
| `RepurchaseActionIcons.tsx` | Produção | 12 | `HalfLevelIcon`, `EmptyZeroIcon`, `NotNowClockArrowIcon`, `CartPlusIcon`, `QuotationPodiumIcon` |

### `src/config` (1 arquivos · 7 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `featureFlags.ts` | Produção | 7 | `ENABLE_AI_ADVISOR` |

### `src/constants` (1 arquivos · 1687 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `curatedOccasions.ts` | Produção | 1687 | `CuratedOccasionImageKey`, `CuratedOccasionSku`, `OCCASION_SHOPPING_ORIGIN`, `formatHybridShoppingItemName`, `formatOccasionVisualTag`, `CURATED_OCCASION_SKUS`, `BuildCuratedDeckParams`, `buildCuratedOccasionDeck` |

### `src/hooks` (2 arquivos · 430 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `useStoreCartSelection.ts` | Produção | 389 | `StoreCartItemSelection`, `StoreCartSelectionSummary`, `MultiStoreCartSelectionState`, `buildStoreCartSelectionSnapshot`, `useStoreCartSelection` |
| `usePWAInstall.ts` | Produção | 41 | `usePWAInstall` |

### `src/services` (96 arquivos · 134686 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `storeSearchCascadeResolver.ts` | Produção | 10718 | `CascadeItemContext`, `HabitualSkuProfile`, `CascadeSearchPlan`, `CascadeAttemptLog`, `StoreCascadeResolution`, `MultiStoreApprovedPoolSnapshot`, `MultiStoreCascadeResult`, `CascadeTransportAdapters` |
| `skuProbabilityEngine.ts` | Produção | 6484 | `CONTINUOUS_PACK_BAND_MIN`, `CONTINUOUS_PACK_BAND_MAX`, `DISCRETE_COUNT_BAND_MIN`, `DISCRETE_COUNT_BAND_MAX`, `ALLOWED_SUBMULTIPLE_FACTORS`, `ALLOWED_FAMILY_SUBMULTIPLE_FACTORS`, `MAX_SUBMULTIPLE_DELIVERED_ERROR`, `MAX_SUBMULTIPLE_DELIVERED_ERROR_FAMILY` |
| `recompraCoreProxyCore.ts` | Produção | 5818 | `RecompraCorePurchaseSource`, `ALLOWED_CORE_PURCHASE_SOURCES`, `RecompraCoreRecalculateReason`, `ALLOWED_CORE_RECALCULATE_REASONS`, `RECOMPRA_CORE_DEFAULT_TIMEOUT_MS`, `RECOMPRA_CORE_NFCE_INGEST_TIMEOUT_MS`, `CoreIngestItemInput`, `ValidatedCoreIngestPayload` |
| `supermarketProxyParsers.ts` | Produção | 5357 | `MarketStoreId`, `CORE_FOUR_MARKET_STORE_IDS`, `MARKET_STORE_IDS`, `MARKET_STORE_LABELS`, `MarketCoverageStatus`, `MarketProviderStatus`, `UnavailabilityReason`, `DEFAULT_PILOT_CEP_DIGITS` |
| `userSyncService.ts` | Produção | 5143 | `CURRENT_MIGRATION_VERSION`, `OperationType`, `FirestoreErrorInfo`, `EmailNotVerifiedError`, `isEmailNotVerifiedError`, `SyncFailureKind`, `sanitizeSyncFailureKind`, `handleFirestoreError` |
| `marketPriceService.ts` | Produção | 4786 | `CepMarketCoverageResult`, `clearCepCoverageMemoryCache`, `getCachedCepMarketCoverage`, `fetchCepMarketCoverageWithCache`, `MarketLookupParams`, `stripUndefinedDeep`, `StoreItemQuoteProgressStatus`, `StoreItemQuoteProgressTier` |
| `productClassifier.ts` | Produção | 4006 | `ClassificationContext`, `RemoteClassifyPayload`, `ClassifyPurchaseItemsOptions`, `STRUCTURED_CALIBRATION_PROFILES`, `matchStructuredCalibrationProfile`, `areDescriptionsFamilyCompatible`, `collectAllowedUserSubcategoriesByLocal`, `findLearnedMappingForItem` |
| `offerCompatibilityGates.ts` | Produção | 3890 | `AlcoholicSubfamily`, `CulinaryFormClass`, `HardCompatibilityTarget`, `HardCompatibilityCandidate`, `HardCompatibilityOptions`, `HardCompatibilityResult`, `OfferDensityRegime`, `ProteinSpeciesClass` |
| `productTaxonomyEngine.ts` | Produção | 3453 | `MeasurementDimension`, `TaxonomyResolutionSource`, `ProteinGroup`, `CanonicalTaxonomyMasterEntry`, `RawTaxonomyItemInput`, `CatalogTaxonomyMatchInput`, `ResolvedProductTaxonomy`, `UNIVERSAL_NFCE_ABBREVIATIONS` |
| `multiStoreAuditEngine.ts` | Produção | 3279 | `StoreId`, `AuditSessionStatus`, `ItemInputOrigin`, `AuditBasketItem`, `AuditRemovedItem`, `AuditStoreBasket`, `AuditShoppingSessionDocument`, `StoreForkSubstitution` |
| `discoveryCatalogClient.ts` | Produção | 3016 | `DISCOVERY_CATALOG_CACHE_TTL_MS`, `DISCOVERY_CATALOG_MIN_SLOTS`, `DISCOVERY_CATALOG_MAX_SLOTS`, `DISCOVERY_CATALOG_MAX_ALTERNATIVES_PER_SLOT`, `DISCOVERY_CATALOG_MAX_SPONSORED_SLOTS`, `DEFAULT_SPONSORED_BADGE_LABEL`, `CanonicalDietaryRestriction`, `DiscoveryCatalogItem` |
| `similarityGraphClient.ts` | Produção | 2997 | `SimilarityRelationType`, `SIMILARITY_RELATION_ORDER`, `SimilarityGraphStoreOfferHint`, `SimilarityGraphCandidate`, `SimilarityGraphLookupResult`, `SimilaritySignalResult`, `FirebaseUserTokenSource`, `normalizeSimilarityRelationType` |
| `expandedItemsRealtimeService.ts` | Produção | 2626 | `ExpandedItemDoc`, `resolveDocEffectiveQuantity`, `CanonicalCoreCatalogHint`, `resolveCanonicalCoreItemFields`, `parseExpandedItemDoc`, `subscribeUserExpandedItems`, `subscribeUserCompras`, `formatFavoriteSkuLabel` |
| `productImageResolver.ts` | Produção | 2603 | `GlobalCatalogProductRecord`, `GlobalCatalogLookupIndex`, `ProductImageLookupIndex`, `createEmptyGlobalCatalogLookupIndex`, `createEmptyProductImageLookupIndex`, `extractValidProductImageUrl`, `buildPurchaseImageIndex`, `buildCompactDescriptionKey` |
| `historicalSkuResolver.ts` | Produção | 2272 | `HistoricalSkuCandidate`, `GlobalCatalogProductMetadata`, `SupermarketDeparaBySku`, `ProductTaxonomyFallbackMetadata`, `SiblingTaxonomyExclusionRule`, `DynamicTaxonomyStage2Config`, `isHistoricalSkuValidForStore`, `buildOrderedHistoricalSkusForProductType` |
| `discoveryOccasionSchema.ts` | Produção | 2247 | `DEFAULT_DISCOVERY_DAILY_QUOTA_LIMIT`, `DISCOVERY_ORIGIN_TAG`, `MAX_DISCOVERY_SLOTS`, `MIN_DISCOVERY_SLOTS`, `MAX_DISCOVERY_ALTERNATIVES_PER_SLOT`, `MAX_HYDRATED_SKUS_PER_OPTION`, `DiscoveryUnit`, `DiscoveryOccasionCoreSkuOffer` |
| `fiscalProductNormalizer.ts` | Produção | 2198 | `LOCAL_ARMAZENAMENTO_OFICIAL_LIST`, `NORMALIZED_OUTPUT_KEYS`, `LearnedClassificationRule`, `validateStrictEan`, `decompactGluedFiscalText`, `expandFiscalAbbreviations`, `normalizeFiscalProduct`, `normalizeFiscalProductsBatch` |
| `substituteModalUtils.ts` | Produção | 2049 | `getMarketLineActionPriority`, `sortMarketLineItemsByActionPriority`, `prioritizeRecentlyAddedLineItems`, `CheckoutReviewEntry`, `sortCheckoutReviewEntries`, `HistoricalSkuStoreMatch`, `AvailableHistoricalSkuOffer`, `formatDietaryDivergenceBadge` |
| `recompraRankEngine.ts` | Produção | 2033 | `RecompraRankRoom`, `RECOMPRA_RANK_ROOMS`, `PurchaseFrequencyOption`, `KitchenUsageOption`, `Scale0to3`, `DietaryRuleOption`, `LifestyleDietaryPreferenceKey`, `StrictMedicalRestrictionKey` |
| `db.ts` | Produção | 1996 | `LEGACY_UNSCOPED_LOCAL_KEYS`, `ACTIVE_UID_STORAGE_KEY`, `SCOPED_STORAGE_PREFIX`, `SyncOutboxOpType`, `SyncOutboxOp`, `LocalMigrationRecord`, `getDB`, `getProductByBarcode` |
| `quoteDiagnosticMarkdownExporter.ts` | Produção | 1972 | `QuoteDiagnosticRejectedCandidate`, `QuoteDiagnosticStoreTrace`, `QuoteDiagnosticEvaluatedStorePool`, `ExportStoreId`, `ExportStoreDescriptor`, `QuoteDiagnosticExportContext`, `resolveExportStores`, `isSuperAdminRole` |
| `variantQualifierUtils.ts` | Produção | 1916 | `VariantQualifierKey`, `ExtractedVariantQualifiers`, `VariantCompatibilityResult`, `formatDietaryQualifiersLabel`, `extractVariantQualifiers`, `extractDietaryQualifiersFromPreferences`, `isProfileQualifierApplicableToCategory`, `resolveEligibleProfileQualifiersForPool` |
| `basketNormalizationUtils.ts` | Produção | 1910 | `PackagingTier`, `normalizeIndustrializedUnitQuantity`, `isWeighableQuantity`, `normalizeWeighableQuantityKg`, `formatKgLabel`, `NormalizedQuantityDisplay`, `formatNormalizedItemQuantity`, `NormalizedLineTotalParams` |
| `discoveryGraphCarouselService.ts` | Produção | 1861 | `DISCOVERY_ENTRY_OCCASION_CATEGORIES`, `sortSimilarityCandidatesByScoreDesc`, `FetchSimilarProductsFn`, `FetchDiscoveryOccasionCandidatesFn`, `LookupMarketCachePhotoFn`, `matchOptionToCanonicalProductTypeKey`, `enrichOccasionPlanWithSimilarityGraph`, `resolveEffectivePostMarketInterests` |
| `taxonomy.ts` | Produção | 1795 | `LOCAIS_ARMAZENAMENTO_OFICIAIS`, `FORBIDDEN_STORAGE_LOCATIONS`, `MAIN_PRODUCT_CATEGORIES`, `STORAGE_LOCATIONS_DISPLAY`, `ONDE_GUARDAMOS_LIST`, `StorageLocationDisplay`, `OndeGuardamosOption`, `CATEGORIAS_OFICIAIS` |
| `nfceParser.ts` | Produção | 1738 | `formatCNPJ`, `formatChaveAcesso`, `validateChaveModulo11`, `extractModeloNota`, `normalizeItemName`, `sanitizeNfceDescription`, `parseDANFEKey`, `parseNFCeQRCode` |
| `commercialRulesService.ts` | Produção | 1694 | `BrandSensitivityLevel`, `CommercialDimensionalProfile`, `MappedStoreCategories`, `CommercialTaxonomyRule`, `CommercialRulesFetchResult`, `normalizeMappedStoreCategories`, `normalizeDimensionalProfile`, `normalizeBrandSensitivity` |
| `recompraCoreClient.ts` | Produção | 1678 | `RecompraCoreIngestResponse`, `RecompraCoreRecalculateResponse`, `RecompraCoreOnboardingCompleteResponse`, `RecompraCoreNfceQrProcessResponse`, `CoreIngestUpdateEvent`, `subscribeCoreIngestUpdates`, `inferPurchaseIngestSource`, `buildPendingCoreNfceCompra` |
| `savingsRadarEngine.ts` | Produção | 1493 | `SavingsEnvironmentFilter`, `SavingsSortMode`, `SavingsOpportunityType`, `RadarCandidateProduct`, `SmartSwapDetails`, `SavingsOpportunity`, `UnavailableStoreInfo`, `StockoutFallbackAdvisory` |
| `shoppingListDecisionUtils.ts` | Produção | 1465 | `isMeaningfulBrand`, `isMeaningfulSize`, `formatHabitualSkuParts`, `formatHabitualSuggestionLine`, `resolveCanonicalShoppingProductTypeKey`, `isPlaceholderTaxonomyLabel`, `HybridShoppingMergeKeyInput`, `buildShoppingListMergeKey` |
| `userTierClient.ts` | Produção | 1439 | `UserTierFeatureRule`, `UserTierSource`, `LocalTierMilestones`, `UserTierState`, `FirstCartComparedMetadata`, `ActivationTriggerResult`, `StorageLike`, `FirebaseUserTokenSource` |
| `householdProfileV6Service.ts` | Produção | 1413 | `sanitizeOnboardingV6Answers`, `parseHouseholdProfileV6Doc`, `readCachedHouseholdProfileV6`, `fetchHouseholdProfileV6`, `subscribeHouseholdProfileV6`, `SyncBasalToUserCatalogOptions`, `syncBasalItemsToUserProductsAndPreferences`, `clearSupersededBasalProductsForRealItems` |
| `metricasPrevisoesRealtimeService.ts` | Produção | 1409 | `MetricaPrevisaoV2Doc`, `DEFAULT_FORECAST_OUTLIER_THRESHOLD_DAYS`, `normalizeMetricaPrevisaoDoc`, `filterForecastHistoryOutliers`, `formatDailyHouseholdConsumption`, `FormatHumanConsumptionOptions`, `formatHumanConsumptionPace`, `resolvePredictionHumanConsumptionPace` |
| `storeCartLauncher.ts` | Produção | 1308 | `StoreSlugInput`, `LaunchStoreCartItem`, `RecompraCartHelperPayload`, `RecompraCartHelper`, `VtexNativeCartBridgePayload`, `RecompraNativeBridge`, `LaunchStoreCartParams`, `LaunchDirectStoreCartParams` |
| `canonicalTaxonomy.ts` | Produção | 1295 | `CanonicalProductFamily`, `CanonicalProductResolution`, `roundMoney`, `roundQuantity`, `CANONICAL_PRODUCT_FAMILIES`, `getCanonicalFamilyById`, `ResolveCanonicalInput`, `resolveCanonicalProductFamily` |
| `auth.ts` | Produção | 1123 | `firebaseApp`, `auth`, `db`, `SCOPES`, `AccessTokenSessionInfo`, `AuthFlowContext`, `PendingRedirectState`, `MappedAuthError` |
| `resolvedSelectionEngine.ts` | Produção | 1114 | `PricingComparisonMode`, `ResolvedSelectionStatus`, `ResolvedSelectionSource`, `ResolvedStoreSelection`, `ResolvedSelectionMap`, `StoreCartConnectorConfig`, `STORE_CART_CONNECTORS`, `StoreCartSkippedItem` |
| `storeEanIndexClient.ts` | Produção | 1023 | `StoreEanNetworkId`, `StoreIndexSourceCollection`, `StoreEanIndexHit`, `StoreEanIndexDocReader`, `StoreSkuIndexDocReader`, `StoreSkuIndexGtinQueryReader`, `StoreSkuIndexGondolaQueryReader`, `StoreSkuIndexGondolaLookupResult` |
| `auditSessionService.ts` | Produção | 968 | `clearAllAuditSessionLocalStorage`, `stripUndefinedDeep`, `buildCanonicalAuditSessionCreateFields`, `buildCanonicalAuditSessionUpdateFields`, `autoSaveStoreBasketInFirestore`, `autoSaveActiveQuotationSessionInFirestore`, `loadActiveDraftAuditSession`, `clearLocalActiveDraftAuditSession` |
| `exportUtils.ts` | Produção | 956 | `FormatShoppingListWhatsAppOptions`, `formatComparedNetworksPhrase`, `computeEstimatedSavingsNote`, `generateHistoryTxt`, `exportHistoryAsTxt`, `formatShoppingListForWhatsApp`, `getWhatsAppShareUrl`, `copyTextToClipboard` |
| `postOnboardingDemoEngine.ts` | Produção | 948 | `DemoScriptPause`, `DemoSessionMode`, `DemoReturnTab`, `DemoSessionState`, `DemoReplenishmentItem`, `DemoInMemoryAppData`, `DemoStoreQuoteRow`, `DemoFourStoreComparison` |
| `economizarMatrixEngine.ts` | Produção | 945 | `HeatmapTier`, `StoreSkuOverrideMap`, `MatrixStoreCell`, `MatrixProductRow`, `MatrixSubcategoryGroup`, `MatrixLocationGroup`, `StoreBasketVerdict`, `ExecutiveVerdictSummary` |
| `amazonRecomendaService.ts` | Produção | 936 | `AMAZON_ASSOCIATE_TAG`, `AMAZON_CART_BASE_URL`, `AMAZON_CART_STORAGE_KEY`, `AMAZON_SEEN_STORAGE_KEY`, `AMAZON_CART_UPDATED_EVENT`, `AMAZON_COMPLIANCE_DISCLAIMER`, `AmazonRecomendaCategory`, `AmazonRecomendaItem` |
| `skuPlausibilityValidator.ts` | Produção | 897 | `CandidateSku`, `TargetItemContext`, `SkuPlausibilityResult`, `MAX_PLAUSIBLE_SUBSTITUTE_PRICE_RATIO`, `isHeterogeneousComboOffer`, `RetailMacroDomain`, `RetailSubAisle`, `validateMacroDepartmentCompatibility` |
| `spendingAnalyticsService.ts` | Produção | 887 | `MonthlySpendPoint`, `CategoryTopItem`, `CategorySpendSlice`, `StoreShareEntry`, `MonthDetailAnalytics`, `PersonalInflationItem`, `PersonalInflationSummary`, `SpendingPeriodId` |
| `productDisplayUtils.ts` | Produção | 883 | `HarmonizedProductNameInput`, `isRawTruncatedFiscalDescription`, `isRawReceiptOrSkuCode`, `humanizeCommercialText`, `resolveHarmonizedProductName`, `getFiscalAuditDescription`, `formatOfferTitleWithBrand`, `BuyTabCleanDisplayNameInput` |
| `packagingAuditEngine.ts` | Produção | 869 | `PackagingStructureType`, `PackagingUnitType`, `BenchmarkUnitLabel`, `GtinPackagingType`, `PackagingAuditInput`, `PackagingAuditResult`, `PackagingDecompositionOnly`, `stripPackTokensFromText` |
| `savingsReportExporter.ts` | Produção | 861 | `SavingsReportFormat`, `BuildSavingsReportParams`, `GeneratedSavingsReport`, `buildSavingsComparisonReport`, `downloadSavingsComparisonReport` |
| `activeTaxonomyPicker.ts` | Produção | 835 | `EDITABLE_STORAGE_ROOMS`, `EditableStorageRoomValue`, `normalizeToEditableStorageRoom`, `ActiveTaxonomyNodeOption`, `ActiveTaxonomyPickerIndex`, `buildActiveTaxonomyPickerIndex`, `findCanonicalActiveNode`, `findCanonicalActiveSubcategory` |
| `categorySuggestionSchema.ts` | Produção | 810 | `SUGGEST_ALLOWED_LOCATIONS`, `SuggestedOndeGuardamos`, `HouseholdPreferenceHint`, `AlternativeCatalogHit`, `CategorySuggestionRequest`, `CategorySuggestionResponse`, `CATEGORY_SUGGESTION_SYSTEM_PROMPT`, `sanitizeCategorySuggestionInput` |
| `hierarchyResolver.ts` | Produção | 779 | `ExternalCatalogProductMetadata`, `SkuLevel5Attributes`, `FiveLevelClassificationInput`, `FiveLevelClassificationResult`, `ConflictDetectionResult`, `sanitizeSkuBarcodeFields`, `extractSkuLevel5Attributes`, `detectClassificationConflict` |
| `sefazSpParser.ts` | Produção | 764 | `SefazSpItem`, `SefazSpParseResult`, `ValidationQrResult`, `validateSefazSpQrUrl`, `parsePtBrNumber`, `parsePtBrQuantity`, `convertHtmlToPlainText`, `extractSefazHtmlIssuerName` |
| `buyFocusUtils.ts` | Produção | 753 | `BuyFocusLevel`, `isPredictionInactiveOrDecayed`, `resolveEffectiveHouseTripHorizonDays`, `isPredictionDueInHouseHorizon`, `matchesBuyFocusLevel`, `getBuyPriorityTier`, `compareBuyPriority`, `countEssentialItemsDueWithinDays` |
| `marketProfileRanking.ts` | Produção | 737 | `CanonicalBrandPriceProfile`, `RecompraIndexDistribution`, `ProfileIndexWeights`, `resolveRecompraIndexProfileWeights`, `RankedStoreMetrics`, `ProfileMarketRankingResult`, `normalizeBrandPriceProfile`, `getProfileHeroKickerLabel` |
| `itemQuoteCacheService.ts` | Produção | 735 | `ITEM_QUOTE_CACHE_STORAGE_PREFIX`, `ITEM_QUOTE_CACHE_TTL_MS`, `ITEM_QUOTE_CACHE_MAX_ENTRIES`, `ITEM_QUOTE_CACHE_AUDIT_TOP_LIMIT`, `CompactCachedAuditRejectedEntry`, `CompactCachedAuditStoreSummary`, `CachedItemQuoteEntry`, `SemanticItemQuoteKeyParams` |
| `routineProductHierarchy.ts` | Produção | 723 | `computeSingleSkuMedian`, `isWeighableButcherOrProduce`, `buildShortSkuLabel`, `buildRoutineSkuProfile`, `buildRoutineProductItemFromGroup`, `buildRoutineProductItemFromPredictionFallback`, `auditOfferWithWeighableNormalization` |
| `productsTabHierarchy.ts` | Produção | 720 | `CatalogSortOption`, `ResolvedGroupDisplayTaxonomy`, `ProductGenericNode`, `ProductSubcategoryNode`, `ProductLocationNode`, `ProductTypePresetOption`, `getProductGroupStableKey`, `resolveGroupDisplayTaxonomy` |
| `priceBenchmarksService.ts` | Produção | 669 | `HistoricalPriceBenchmark`, `PriceBenchmarkComparison`, `PriceBenchmarksFetchResult`, `normalizePriceBenchmarksPayload`, `fetchPriceBenchmarksWithCache`, `getCachedPriceBenchmark`, `setPriceBenchmarksCache`, `clearPriceBenchmarksCache` |
| `gmailPurchaseExtractor.ts` | Produção | 661 | `decodeBase64UrlSafe`, `normalizeBase64FromGmailUrlSafe`, `stripHtmlToPlainText`, `extractNfUrlFromEmailContent`, `GmailCoreAttachment`, `GmailMessagePart`, `GmailMessageDetail`, `validateIsCompletedPurchase` |
| `homeCadenceTimelineUtils.ts` | Produção | 594 | `CADENCE_WINDOW_DAYS`, `CADENCE_MIN_DOT_DIAMETER_PX`, `CADENCE_MAX_DOT_DIAMETER_PX`, `CADENCE_MAX_TOP_MARKETS`, `MarketColorSpec`, `formatCleanMarketName`, `parseCompraCalendarDayMs`, `formatUtcDayMsShortBR` |
| `substituteSimilarityEngine.ts` | Produção | 575 | `SimilarityScoreBreakdown`, `SubstituteSimilarityResult`, `ComputeSubstituteSimilarityParams`, `computeSubstituteSimilarityScore`, `calibrateApprovedSubstituteScore` |
| `purchaseTimelineUtils.ts` | Produção | 556 | `PriceTrendDirection`, `PurchaseTimelineNode`, `PurchaseTimelineInterval`, `PurchaseTimelinePredictionMarker`, `PurchaseTimelineModel`, `BuildPurchaseTimelineParams`, `getTodayIsoLocal`, `parseIsoDateToUtcNoonMs` |
| `shopifyVariantResolverCore.ts` | Produção | 539 | `ShopifyOnDemandResolutionInput`, `ShopifyOnDemandResolutionResult`, `extractShopifyHandleFromUrlOrSlug`, `extractBuyableShopifyVariantIdFromProductData`, `extractBuyableShopifyVariantIdFromHtml`, `ValidateResolveShopifyVariantsResult`, `validateResolveShopifyVariantsPayload`, `resolveShopifyVariantForProductOnDemand` |
| `qrImageDecoder.ts` | Produção | 499 | `QrDecodeStage`, `QrImageDecodeResult`, `QrImageDecodeOptions`, `detectQrCodeDetailedFromImageFile`, `detectQrCodeFromImageFile` |
| `economizarMatrixExporter.ts` | Produção | 485 | `EconomizarAiMarkdownExportParams`, `buildEconomizarAiAnalysisMarkdown`, `downloadEconomizarAiAnalysisMarkdown` |
| `parseTextListService.ts` | Produção | 476 | `PARSE_TEXT_LIST_MAX_CHARS`, `PARSE_TEXT_LIST_COUNTER_THRESHOLD`, `PARSE_TEXT_LIST_DEFAULT_MAX_ITEMS`, `ParsedTextListUnit`, `ParsedTextListIntentMode`, `ParsedTextListItem`, `DeterministicParsedSlots`, `extractDeterministicSlotsFromText` |
| `purchaseNormalizationUtils.ts` | Produção | 464 | `isEstablishmentFooterNoise`, `lookupStoreNameByCnpj`, `normalizeEstabelecimento`, `sanitizeEstablishmentName`, `extractExplicitFreightFromText`, `PurchaseFreightReconciliation`, `computePurchaseFreight` |
| `itemQuoteCache.ts` | Produção | 450 | `ITEM_QUOTE_CACHE_STORAGE_KEY`, `ITEM_QUOTE_CACHE_TTL_MS`, `MAX_CACHED_ITEM_QUOTES`, `CachedItemQuoteEntry`, `ItemQuoteCacheKeyParams`, `buildItemQuoteCacheKey`, `getCachedItemQuote`, `setCachedItemQuote` |
| `userInterestsCatalog.ts` | Produção | 442 | `UserInterestId`, `UserInterestCategory`, `USER_INTEREST_CATEGORIES`, `USER_INTEREST_ID_SET`, `MAX_USER_INTERESTS`, `NormalizedInterestPayloadEntry`, `NormalizedInterestPayloadBundle`, `normalizeInterestLabelForCore` |
| `liveQrScanner.ts` | Produção | 440 | `CameraDeviceInfo`, `LiveQrCapabilities`, `LiveQrScannerHandle`, `StartLiveQrScannerOptions`, `pickPreferredRearCameraDeviceId`, `startLiveQrScanner` |
| `discoveryProfileService.ts` | Produção | 439 | `DiscoveryProfileDoc`, `DiscoverySwipeActionType`, `DiscoverySwipeSignalEvent`, `getClientDefaultDiscoveryQuotaLimit`, `createEmptyDiscoveryProfile`, `normalizeDiscoveryProfileDoc`, `getQuotaSnapshotFromProfile`, `applyDiscoverySwipeSignalsToProfile` |
| `legalDocuments.ts` | Produção | 411 | `PublicLegalRoute`, `CURRENT_LEGAL_TERMS_VERSION`, `CURRENT_LEGAL_PRIVACY_VERSION`, `LEGAL_LAST_UPDATED_LABEL`, `FORWARDING_RECEIPT_EMAIL`, `DPO_CONTACT_EMAIL`, `CANONICAL_PRIVACY_PATH`, `CANONICAL_TERMS_PATH` |
| `discoveryBasicsService.ts` | Produção | 409 | `DiscoveryBasicIconKey`, `HouseholdBasicItem`, `HOUSEHOLD_BASICS_CATALOG`, `DISCOVERY_ORIGIN_CATALOG`, `DISCOVERY_STATUS_NEVER_BOUGHT`, `DISCOVERY_SHOPPING_ORIGIN`, `DISCOVERY_VISUAL_TAG`, `isBasicAlreadyInRecurringPurchases` |
| `fiscalIngestionSanitizer.ts` | Produção | 406 | `FiscalDiscardRule`, `FISCAL_DISCARD_RULES`, `FiscalIngestionEvaluation`, `normalizeAsciiLower`, `isBlacklistedFiscalText`, `evaluateFiscalItemIngestion`, `isItemBlockedFromRepurchaseOrRadar`, `SanitizedFiscalBatchResult` |
| `usageTelemetry.ts` | Produção | 399 | `UsageTelemetryCategory`, `TelemetryDeviceType`, `UsageTelemetryMetaValue`, `UsageTelemetryMeta`, `UsageTelemetryEvent`, `UsageBatchDocument`, `getTelemetrySessionId`, `detectTelemetryDeviceType` |
| `consumptionRateFormatter.ts` | Produção | 376 | `PackageMeasure`, `HumanConsumptionRateInput`, `extractPackageMeasureFromText`, `extractPackageMeasureFromCandidates`, `formatHumanConsumptionRate`, `formatHumanConsumptionRateFromPrediction` |
| `vtexFreshCartCore.ts` | Produção | 374 | `VtexFreshCartStoreSlug`, `VtexFreshCartItemInput`, `VtexFreshCartValidationResult`, `VtexFreshCartSessionResult`, `VTEX_FRESH_CART_STORE_DOMAINS`, `VTEX_FRESH_CART_DEFAULT_TIMEOUT_MS`, `normalizeVtexFreshCartStoreSlug`, `validateVtexFreshSessionPayload` |
| `codeInventoryService.ts` | Produção | 370 | `CodeInventoryFileEntry`, `CodeInventorySummary`, `GenerateCodeInventoryOptions`, `buildCodeInventorySummary`, `renderCodeInventoryMarkdown`, `generateCodeInventoryMarkdown` |
| `outboundAffiliateService.ts` | Produção | 357 | `AffiliateNetworkConfig`, `AffiliateConfigMap`, `OutboundStoreClickEvent`, `OutboundClickSink`, `OUTBOUND_CLICK_LOG_STORAGE_KEY`, `resolveAffiliateConfigMap`, `appendAffiliateParamsToUrl`, `buildOutboundStoreUrl` |
| `gmail.ts` | Produção | 356 | `GmailFetchResult`, `GmailCoreIngestSyncResult`, `GmailSyncMode`, `syncGmailPurchasesViaCore`, `fetchPurchasesFromGmail` |
| `discoveryCorePromptClient.ts` | Produção | 325 | `ActiveDiscoveryPromptBundle`, `fetchActiveDiscoveryPromptAndTaxonomy`, `resetActiveDiscoveryPromptCacheForTests`, `CORE_DISCOVERY_OCCASION_PROMPT_KEY`, `formatTaxonomyWhitelistForPrompt`, `interpolateDiscoveryPromptTemplate`, `normalizeActivePromptAndTaxonomyResponse` |
| `marketPreferencesCatalog.ts` | Produção | 314 | `MarketIntegrationMode`, `MarketCatalogEntry`, `MAX_PREFERRED_MARKETS`, `AVAILABLE_MARKETS`, `DEFAULT_PREFERRED_MARKETS`, `OBA_HORTIFRUTI_CATALOG_ENTRY`, `getVisibleAvailableMarkets`, `getMarketCatalogEntry` |
| `obaHortifrutiConnector.ts` | Produção | 301 | `OBA_HORTIFRUTI_STORE_ID`, `ObaHortifrutiStoreId`, `ExtendedMarketStoreId`, `OBA_HORTIFRUTI_MIN_ORDER_BRL`, `OBA_HORTIFRUTI_SALES_CHANNEL`, `OBA_HORTIFRUTI_SELLER_ID`, `OBA_HORTIFRUTI_ORIGIN`, `OBA_HORTIFRUTI_CLEAR_CART_RAW_URL` |
| `categorySuggestionService.ts` | Produção | 279 | `buildCategorySuggestionPayloadFromProduct`, `requestCategorySuggestionFromAI`, `CategorySuggestionRequest`, `CategorySuggestionResponse`, `HouseholdPreferenceHint` |
| `activeSessionStateService.ts` | Produção | 251 | `ActiveSessionTabId`, `ActiveBuyModeId`, `ActiveBuyQuoteSnapshot`, `ActiveDiscoveryDraft`, `ActiveOnboardingDraft`, `ActiveMobileSessionState`, `ACTIVE_SESSION_STORAGE_PREFIX`, `ACTIVE_SESSION_TTL_MS` |
| `userRegionContext.ts` | Produção | 243 | `UserProfileAddressLike`, `UserProfileContextLike`, `ActiveRegionContext`, `inferRegionLabelFromCep`, `getActiveUserRegionContext`, `saveActiveUserCep`, `clearUserRegionLocalCache`, `subscribeUserCepChanges` |
| `discoveryCarouselUtils.ts` | Produção | 242 | `DiscoveryCarouselAdvanceResult`, `getSlotOptions`, `normalizeDiscoveryCarouselCompareKey`, `buildDiscoveryCarouselOptionUid`, `resolveNextDiscoveryCarouselPosition`, `resolvePreservedCarouselIndices`, `PostMarketCarouselAdvanceResult`, `resolveNextPostMarketCarouselState` |
| `productChartUtils.ts` | Produção | 207 | `formatIsoDateLocal`, `normalizeToIsoDateString`, `computeIsoDateFromDaysOffset`, `PredictionForecastInput`, `resolveEffectivePredictedNextIsoDate`, `isSyntheticBasalHistoryRecord`, `isBasalItemWithoutRealPurchases` |
| `paoDeAcucarAssistedCart.ts` | Produção | 193 | `PAO_DE_ACUCAR_ORIGIN`, `PAO_DE_ACUCAR_SEARCH_BASE_URL`, `PAO_DE_ACUCAR_CART_URL`, `PaoDeAcucarAssistedItemStatus`, `getPaoDeAcucarCartUrl`, `resolvePaoDeAcucarItemStatus`, `PaoDeAcucarAssistedProductInput`, `PaoDeAcucarAssistedProductRow` |
| `ftueFlow.ts` | Produção | 192 | `UserFtueImportChoice`, `UserLegalConsentRecord`, `UserFtueDemoOutcome`, `UserFtueState`, `FtueStage`, `EvaluateFtueStageInput`, `evaluateFtueStage`, `sanitizeLegalConsentRecord` |
| `firebaseAnalytics.ts` | Produção | 176 | `AmazonRecomendaOrigin`, `AnalyticsEventParams`, `logSafeAnalyticsEvent`, `trackAmazonCtaClick`, `trackAmazonCarouselView`, `trackAmazonItemWant`, `trackAmazonCategoryChange`, `trackAmazonCartOpen` |
| `householdPreferencesService.ts` | Produção | 174 | `DEFAULT_STORAGE_LOCATIONS`, `DEFAULT_ALERT_LEAD_DAYS`, `MIN_ALERT_LEAD_DAYS`, `MAX_ALERT_LEAD_DAYS`, `HouseholdPreferences`, `createDefaultHouseholdPreferences`, `normalizeStoredCep`, `normalizeStorageLocationsList` |
| `occasionPlanner.ts` | Produção | 168 | `OccasionCategoryId`, `OccasionCategoryDefinition`, `OccasionSubScenario`, `OCCASION_CATEGORIES`, `getOccasionCategoryById`, `buildInterestSubScenarios`, `getOccasionSubScenarios` |
| `onboardingBasalResultUtils.ts` | Produção | 130 | `resolveCleanBasalVariantChip`, `countActiveBasalRooms`, `removeItemFromBasalResult` |
| `utmUtils.ts` | Produção | 65 | `withRecompraUtm`, `withShopifyRecompraUtm` |
| `radarAuditSnapshotStore.ts` | Produção | 56 | `RadarAuditSnapshot`, `setLatestRadarAuditSnapshot`, `getLatestRadarAuditSnapshot`, `clearLatestRadarAuditSnapshot`, `subscribeRadarAuditSnapshot` |

### `src/services/__tests__` (109 arquivos · 62058 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `historicalSkuCascadeResolution.test.ts` | Teste | 2937 | — |
| `threeActDiscoveryFlow.test.ts` | Teste | 2275 | — |
| `substituteDetectionAndModalRanking.test.ts` | Teste | 1968 | — |
| `canonicalFiveFronts.test.ts` | Teste | 1647 | — |
| `recompraCoreIntegration.test.ts` | Teste | 1425 | — |
| `discoveryOccasionEngine.test.ts` | Teste | 1143 | — |
| `onda1P0DataTrust.test.ts` | Teste | 1133 | — |
| `savingsRadarEngine.test.ts` | Teste | 1092 | — |
| `basalCoreFirstAndDemoTour.test.ts` | Teste | 1055 | — |
| `quotationSurgicalFiveFronts.test.ts` | Teste | 1043 | — |
| `productImageResolver.test.ts` | Teste | 989 | — |
| `deltaQuotationAndReviewSystem.test.ts` | Teste | 963 | — |
| `marketPriceProxy.test.ts` | Teste | 932 | — |
| `discoveryCatalogClient.test.ts` | Teste | 922 | — |
| `strictIndexFirstAndCepCoverage.test.ts` | Teste | 922 | — |
| `shoppingListDecisionUtils.test.ts` | Teste | 892 | — |
| `skuProbabilityEngine.test.ts` | Teste | 891 | — |
| `quoteDiagnosticMarkdownExporter.test.ts` | Teste | 877 | — |
| `userSyncService.test.ts` | Teste | 856 | — |
| `structuralSevenFixes.test.ts` | Teste | 837 | — |
| `predictionV2AndMarketRanking.test.ts` | Teste | 823 | — |
| `userTierClient.test.ts` | Teste | 815 | — |
| `canonicalQuotationEngine.test.ts` | Teste | 810 | — |
| `obaHortifrutiConnector.test.ts` | Teste | 800 | — |
| `definitiveFiveFrontsQuotation.test.ts` | Teste | 797 | — |
| `definitiveTierAndDietaryArchitecture.test.ts` | Teste | 774 | — |
| `quotationEngineFiveRefinements.test.ts` | Teste | 762 | — |
| `sixProductionAuditFixes.test.ts` | Teste | 747 | — |
| `forensicAuditSevenFixes.test.ts` | Teste | 729 | — |
| `exportUtils.test.ts` | Teste | 727 | — |
| `bankFirstTwoPhaseQuotation.test.ts` | Teste | 719 | — |
| `similarityGraphIntegration.test.ts` | Teste | 693 | — |
| `eanIndexPerishablesAndGates.test.ts` | Teste | 692 | — |
| `userIntentHint.test.ts` | Teste | 675 | — |
| `storeSearchCascadeResolver.test.ts` | Teste | 667 | — |
| `antiRuptureFiveColorArchitecture.test.ts` | Teste | 660 | — |
| `quotationEngineSixConceptualFixes.test.ts` | Teste | 649 | — |
| `stMarcheCartCommercialRulesDensity.test.ts` | Teste | 637 | — |
| `onda1ClosureUnifiedAddTaxonomyAndQty.test.ts` | Teste | 626 | — |
| `recompraRankEngine.test.ts` | Teste | 612 | — |
| `quotationEngineFourFixes.test.ts` | Teste | 611 | — |
| `nfceBackgroundEmissionAndDelete.test.ts` | Teste | 610 | — |
| `resolvedSelectionDualPricingCart.test.ts` | Teste | 603 | — |
| `firestorePersistenceFeedbackAndQuotation.test.ts` | Teste | 596 | — |
| `unifiedQuotationArchitecture.test.ts` | Teste | 585 | — |
| `commercialIntegrationFinal.test.ts` | Teste | 581 | — |
| `habitualSkuRankingAndSeals.test.ts` | Teste | 573 | — |
| `decisionLadderProfilesAndDietary.test.ts` | Teste | 567 | — |
| `onda1SafeShieldingAndList.test.ts` | Teste | 552 | — |
| `liveQuotationProbabilityIntegration.test.ts` | Teste | 548 | — |
| `quotationAuditAndSimilarity.test.ts` | Teste | 545 | — |
| `quickWinsSixFronts.test.ts` | Teste | 543 | — |
| `totalPriceInvariantAndModalUx.test.ts` | Teste | 538 | — |
| `buyFocusUtils.test.ts` | Teste | 527 | — |
| `waves2And3Regressions.test.ts` | Teste | 524 | — |
| `shopifyCartCompleteResolution.test.ts` | Teste | 509 | — |
| `postDiagnosticFiveSurgicalFixes.test.ts` | Teste | 477 | — |
| `gate4PriceOutlierCalibration.test.ts` | Teste | 470 | — |
| `taxonomyDrivenEligibility.test.ts` | Teste | 438 | — |
| `progressiveFallbackCascade.test.ts` | Teste | 405 | — |
| `storeCatalogAlternatives.test.ts` | Teste | 401 | — |
| `skuPlausibilityValidator.test.ts` | Teste | 389 | — |
| `multipackRankingAndConversion.test.ts` | Teste | 372 | — |
| `substituteModalUtils.test.ts` | Teste | 372 | — |
| `quotationMathAndParsers.test.ts` | Teste | 366 | — |
| `spendingAnalyticsService.test.ts` | Teste | 364 | — |
| `economizarMatrixEngine.test.ts` | Teste | 360 | — |
| `paoDeAcucarAssistedCart.test.ts` | Teste | 356 | — |
| `amazonRecomenda.test.ts` | Teste | 355 | — |
| `buyTabDisplayUtils.test.ts` | Teste | 355 | — |
| `unitWeightPricingRegression.test.ts` | Teste | 342 | — |
| `eightDiagnosticSurgicalFixes.test.ts` | Teste | 340 | — |
| `consumptionRateFormatter.test.ts` | Teste | 338 | — |
| `vtexCartPreClearFlow.test.ts` | Teste | 329 | — |
| `multiStoreAuditEngine.test.ts` | Teste | 321 | — |
| `sefazDetailedTabParser.test.ts` | Teste | 312 | — |
| `discoveryCarouselAdvance.test.ts` | Teste | 300 | — |
| `bootPerformanceLayers.test.ts` | Teste | 287 | — |
| `ftuePhase1.test.ts` | Teste | 287 | — |
| `vtexFreshCartSession.test.ts` | Teste | 281 | — |
| `preferredMarketsAndUxRedesign.test.ts` | Teste | 273 | — |
| `storeCartLauncher.test.ts` | Teste | 261 | — |
| `shoppingListForecastAlignment.test.ts` | Teste | 259 | — |
| `culinaryPhysicalFormGate.test.ts` | Teste | 258 | — |
| `quickAddSearchRanking.test.ts` | Teste | 258 | — |
| `postMarketDiscoveryCartResolution.test.ts` | Teste | 249 | — |
| `packagingAuditEngine.test.ts` | Teste | 246 | — |
| `auditSessionCanonicalFields.test.ts` | Teste | 244 | — |
| `mobileSessionCepCoverageIsolation.test.ts` | Teste | 244 | — |
| `likeForLikeBasket.test.ts` | Teste | 242 | — |
| `categorySuggestion.test.ts` | Teste | 239 | — |
| `finalCheckoutDualTotals.test.ts` | Teste | 235 | — |
| `nfceCaptureAndCoreFallback.test.ts` | Teste | 223 | — |
| `storeSkuIndexDualRead.test.ts` | Teste | 205 | — |
| `mobileThreeEvolutions.test.ts` | Teste | 185 | — |
| `gatesHygieneAndDeparaShield.test.ts` | Teste | 181 | — |
| `gmailOAuthFlow.test.ts` | Teste | 181 | — |
| `codeInventoryService.test.ts` | Teste | 167 | — |
| `activeTaxonomyPicker.test.ts` | Teste | 151 | — |
| `purchaseTimelineUtils.test.ts` | Teste | 131 | — |
| `onboardingBasalResultUtils.test.ts` | Teste | 127 | — |
| `productChartUtils.test.ts` | Teste | 114 | — |
| `occasionPlanner.test.ts` | Teste | 112 | — |
| `unclassifiedSearchQueryGuard.test.ts` | Teste | 110 | — |
| `userInterestsCatalog.test.ts` | Teste | 107 | — |
| `utmUtils.test.ts` | Teste | 84 | — |
| `emailPasswordAuth.test.ts` | Teste | 82 | — |
| `interestCoversMapping.test.ts` | Teste | 37 | — |
| `packageSizeIconDietaryLabel.test.ts` | Teste | 11 | — |

### `src/utils` (3 arquivos · 540 linhas)

| Arquivo | Tipo | Linhas | Principais Exports |
| --- | --- | ---: | --- |
| `browserEnvironment.ts` | Produção | 261 | `PUBLIC_SHARED_URL`, `BrowserEnvironment`, `testStorageAvailable`, `safeStorageGet`, `safeStorageSet`, `safeStorageRemove`, `detectBrowserEnvironment`, `isPreviewProxyUrl` |
| `lazyWithRetry.tsx` | Produção | 143 | `isDynamicImportError`, `triggerGuardedChunkReload`, `lazyWithRetry`, `ChunkErrorBoundary` |
| `dateUtils.ts` | Produção | 136 | `FEEDBACK_DEBOUNCE_WINDOW_MS`, `getLocalDateString`, `getLocalTimeString`, `parseISODate`, `formatDateBR`, `getDaysDifference`, `normalizeActionType`, `buildRepurchaseEventPayload` |
