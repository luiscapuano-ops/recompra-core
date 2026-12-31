/**
 * Entrypoints públicos da Etapa 3 do `recompra-core`
 * (compatíveis com Google Cloud Functions v2, Cloud Run e Express).
 */

export {
  createCoreHttpRouter,
  createHealthHandler,
  createIngestPreviewHandler,
  createReprocessHandler,
  createUrgencyEvaluateHandler,
  healthHandler,
  ingestPreviewHandler,
  reprocessHandler,
  urgencyEvaluateHandler,
  IngestPreviewPayloadSchema,
  ReprocessPayloadSchema,
  UrgencyEvaluatePayloadSchema,
  type ApiErrorResponse,
  type ApiResponseMeta,
  type ApiSuccessResponse,
  type HttpHandlerDeps,
} from './http.ts';

export {
  applyIngestPurchaseCorsHeaders,
  createIngestPurchaseHandler,
  executeIngestPurchase,
  FirestoreIngestPurchaseStore,
  INGEST_PURCHASE_SOURCES,
  ingestPurchaseHandler,
  IngestPurchasePayloadSchema,
  InMemoryIngestPurchaseStore,
  mergeCatalogProductPreservingOverride,
  verifyRequiredBearerToken,
  type IngestPurchaseHandlerDeps,
  type IngestPurchasePayload,
  type IngestPurchaseResponse,
  type IngestPurchaseSource,
  type IngestPurchaseStore,
} from './ingestPurchase.ts';

export {
  createRecalculateUserHandler,
  executeRecalculateUser,
  FirestoreRecalculateUserStore,
  InMemoryRecalculateUserStore,
  RecalculateUserPayloadSchema,
  type RecalculateUserHandlerDeps,
  type RecalculateUserPayload,
  type RecalculateUserStore,
  type RecalculateUserSummary,
} from './recalculateUser.ts';

export {
  runReprocessPipeline,
  type MarketPriceFetcher,
  type MarketPriceFetchParams,
  type ReprocessPipelineDeps,
  type ReprocessPipelineInput,
  type ReprocessPipelineResult,
  type ReprocessPipelineSummary,
} from '../jobs/reprocessPipeline.ts';

export {
  createFirestoreRecompraRepository,
  FirestoreRecompraRepository,
  InMemoryRecompraRepository,
  mergeNormalizedItemPreservingOverride,
  mergePreferencePreservingOverride,
  RECOMPRA_COLLECTIONS,
  sanitizeFirestoreDocId,
  type MarketComparisonSnapshot,
  type NormalizedItemRecord,
  type PipelineRunRecord,
  type PurchaseRecord,
  type RecompraRepository,
  type RepurchasePreferenceRecord,
  type UpsertResult,
} from '../jobs/firestoreRepo.ts';

export {
  createQuoteRouter,
  QuoteTaxonomyCandidatesBodySchema,
  type QuoteRoutesDeps,
} from './quoteRoutes.ts';

export {
  createAdminTaxonomyCommercialRouter,
  createMobileTaxonomyCommercialRouter,
  type TaxonomyCommercialRoutesDeps,
} from './taxonomyCommercialRoutes.ts';

export {
  createAdminAmazonRecomendaRouter,
  createPublicAmazonRecomendaRouter,
  createPublicUnauthenticatedAmazonRecomendaRouter,
  type AmazonRecomendaRoutesDeps,
  type PublicUnauthenticatedAmazonRecomendaDeps,
} from './amazonRecomendaRoutes.ts';

export {
  createAdminDiagnosticsRouter,
  type AdminDiagnosticsRoutesDeps,
} from './adminDiagnosticsRoutes.ts';
