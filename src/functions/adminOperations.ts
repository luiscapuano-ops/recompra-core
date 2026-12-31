import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.ts';
import { getDb } from '../config/firebase.ts';
import { getRegisteredNetworkSlugs } from '../config/retailNetworks.ts';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';
import {
  buildCanonicalProductTypeKey,
  buildSubcategoriesByMacroMap,
  canonicalizeHomeStorageLocation,
  containsRetailerBreadcrumb,
  extractCanonicalEan,
  isContaminatedCatalogTaxonomy,
  isExactOfficialCategoriaMacro,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
  looksLikeRawReceiptCode,
  normalizeCanonicalAiClassificationOutput,
  normalizeCategoriaMacro,
  OFFICIAL_STORAGE_LOCATIONS,
  sanitizeCanonicalGenericName,
  stripRetailerBreadcrumbForSignal,
} from '../engines/taxonomy.ts';
import {
  readCanonicalGlobalCatalogDoc,
  serializeCanonicalGlobalCatalogPatch,
} from '../engines/globalCatalogSchema.ts';
import {
  buildAlphanumericCompactSignature,
  buildCanonicalIdentitySignature,
  buildStoreAlias,
  ingestReceiptItem,
  isDiscardableCheckoutBagItem,
  isGenericStorePlaceholder,
  isNumericOnlyOrGtinText,
  normalizarSupermercado,
  normalizeCleanCnpj,
  resolveConceptualPriceBasis,
  resolveFriendlyEmitterName,
  resolveReadableCatalogDescription,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  deriveDimensionalFieldsFromTaxonomy,
  extractNormalizedPackageSize,
  isGlobalCatalogEntryCoherentWithReceiptItem,
} from '../engines/skuPlausibility.ts';
import {
  detectMisclassifiedPerWeightSku,
  evaluateCatalogSkuHealth,
  normalizeBrand,
  stripImproperUnitSuffix,
} from '../engines/catalogSanitization.ts';
import {
  CURATION_GEMINI_DEFAULT_CONCURRENCY,
  CURATION_GEMINI_MODEL,
  CurationAiError,
  getGeminiServerStatus,
  sanitizeCleanDisplayName,
  suggestCurationWithGemini,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchSuggestFn,
  type CurationAiSuggestFn,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import {
  classifyBatchWithMotor2ACascade,
  propagateCatalogChangesAfterMotor2A,
  type Motor2ACascadeResult,
  type Motor2AClassificationLayer,
} from '../engines/motor2aCascade.ts';
import {
  createAdapterBackedPropagationStore,
  extractUserUidFromSubcollectionDocPath,
  FirestoreCatalogPropagationStore,
  propagateCatalogChangesToUsers,
  type CatalogPropagationStore,
  type CatalogPropagationSummary,
} from '../services/catalogPropagationService.ts';
import {
  buildCatalogEnrichmentPatch,
  DEFAULT_BLUESOFT_BATCH_LIMIT,
  isWeighableScaleCandidate,
  lookupBluesoftEan,
  MAX_BLUESOFT_BATCH_LIMIT,
  normalizeAndValidateEan,
  pingBluesoftApi,
  runBluesoftBatchEnrichment,
  type BluesoftEnrichedProduct,
  type BluesoftFetchLike,
  type CatalogCandidateDoc,
} from '../engines/bluesoftEnrichment.ts';
import { validateCollectionPath } from './adminCollections.ts';
import {
  triggerAsyncCanonicalNodesEnrichment,
  type AutoEnrichCanonicalNodesDeps,
  type CanonicalNodeSeed,
} from '../services/taxonomyCommercialEnricher.ts';
import {
  absorbOrphanHistoricalItemsToCatalog,
  type AbsorbOrphanCatalogItemsResult,
  type OrphanCatalogAbsorptionStore,
} from '../services/orphanCatalogAbsorptionService.ts';
import {
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
  resolveCatalogCompactDescriptionKey,
} from '../services/catalogDeduplicationService.ts';
import { mergeSefazDetailedItemsIntoPurchaseItems } from '../services/sefazParser.ts';
import {
  assessPurchaseIncompletenessForInfosimples,
  fetchSefazSpNfceViaInfosimples,
  type FetchInfosimplesSefazSpOptions,
  type InfosimplesSefazSpNfceResult,
} from '../services/sefazFiscalDetailsService.ts';
import {
  drainZeroTouchQueue,
  enqueueCurationZeroTouchFollowUp,
  FirestoreZeroTouchQueueStore,
  type DrainZeroTouchQueueResult,
  type ZeroTouchQueueStore,
  type ZeroTouchRunnerDeps,
} from '../services/zeroTouchQueueService.ts';
import {
  runStoreSkuTaxonomyBackfill,
  type StoreSkuTaxonomyBackfillStore,
} from '../services/storeSkuTaxonomyBackfillService.ts';
import {
  runStoreAisleAutoDePara,
  type StoreAisleDeParaStore,
} from '../services/storeAisleDeParaService.ts';
import {
  runTaxonomyMigration285,
  type TaxonomyMigration285Store,
} from '../services/taxonomyMigration285Service.ts';
import {
  runTaxonomyCascadePropagation,
  type TaxonomyCascadePropagationStore,
} from '../services/taxonomyCascadePropagationService.ts';
import type { RecalculateUserSummary } from './recalculateUser.ts';

const SEGMENT_PATTERN = /^[a-zA-Z0-9._:@-]{1,128}$/;

export const DEFAULT_CANONICAL_LOCATIONS: ReadonlyArray<string> = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
  'Outro',
];

export const RBAC_ROLES = [
  'super_admin',
  'curator',
  'pioneer_friend',
  'standard_user',
] as const;

export type RbacRoleId = (typeof RBAC_ROLES)[number];

export interface RbacRoleConfig {
  role: RbacRoleId;
  label: string;
  description: string;
  permissions: Record<string, boolean>;
  updated_at?: string | null;
}

export const DEFAULT_RBAC_ROLES: ReadonlyArray<RbacRoleConfig> = [
  {
    role: 'super_admin',
    label: 'Super Admin',
    description: 'Acesso total a governança, RBAC, taxonomia mestre, reprocessamento e auditoria.',
    permissions: {
      manage_rbac: true,
      edit_master_taxonomy: true,
      curate_taxonomy: true,
      run_reprocess_write: true,
      run_bluesoft_enrichment: true,
      resolve_audit: true,
      export_data: true,
    },
  },
  {
    role: 'curator',
    label: 'Curador',
    description: 'Curadoria de taxonomia 5 níveis, enriquecimento de catálogo e fila de auditoria.',
    permissions: {
      manage_rbac: false,
      edit_master_taxonomy: true,
      curate_taxonomy: true,
      run_reprocess_write: false,
      run_bluesoft_enrichment: true,
      resolve_audit: true,
      export_data: true,
    },
  },
  {
    role: 'pioneer_friend',
    label: 'Pioneer Friend',
    description: 'Acesso antecipado a recursos experimentais do Recompra sem permissões administrativas.',
    permissions: {
      manage_rbac: false,
      edit_master_taxonomy: false,
      curate_taxonomy: false,
      run_reprocess_write: false,
      run_bluesoft_enrichment: false,
      resolve_audit: false,
      export_data: true,
    },
  },
  {
    role: 'standard_user',
    label: 'Usuário Padrão',
    description: 'Uso padrão do aplicativo Recompra sobre os próprios cupons e cesta recorrente.',
    permissions: {
      manage_rbac: false,
      edit_master_taxonomy: false,
      curate_taxonomy: false,
      run_reprocess_write: false,
      run_bluesoft_enrichment: false,
      resolve_audit: false,
      export_data: false,
    },
  },
];

export interface MasterSubcategoryEntry {
  categoria_macro: string;
  subcategoria: string;
  local_padrao?: string;
}

export interface MasterTaxonomyConfig {
  locais_canonicos: string[];
  subcategorias_funcionais: MasterSubcategoryEntry[];
  ncm_permitidos: string[];
  ncm_bloqueados: string[];
  updated_at: string | null;
  exists: boolean;
}

export interface UserRoleAssignment {
  uid: string;
  email: string;
  role: RbacRoleId;
  display_name?: string;
  updated_at?: string | null;
}

export interface CurationPendingItem {
  id: string;
  collection_path: string;
  descricao: string;
  descricao_original?: string;
  clean_display_name?: string | null;
  catalog_status?: 'ready' | 'pending' | 'out_of_scope';
  ean_lookup_status?: string | null;
  ean_lookup_checked_at?: string | null;
  ean: string | null;
  marca?: string | null;
  commercial_name?: string | null;
  brand?: string | null;
  image_url?: string | null;
  foto_url?: string | null;
  gtin_source?: 'sefaz' | 'store_lookup' | 'none';
  enrichment_source?: 'store_catalog' | 'bluesoft_cosmos' | 'open_food_facts' | 'none';
  enrichment_updated_at?: string | null;
  enrichment_dismissed?: boolean;
  price_basis?: string | null;
  unidade_efetiva?: string | null;
  tamanho?: string | null;
  manual_commercial_override?: boolean;
  enrichment_provider?: string | null;
  taxonomy_source?: string | null;
  classification_layer?: string | null;
  source?: string | null;
  bluesoft_enriched?: boolean;
  ncm?: string | null;
  gpc?: string | null;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  comodo: string;
  manual_override: boolean;
  needs_review: boolean;
  missing_fields: string[];
  updated_at: string | null;
}

export interface AuditQueueItem {
  id: string;
  collection: 'recompra_admin_compras' | 'recompra_admin_itens';
  audit_status: 'pending' | 'reviewed' | 'resolved';
  audit_note: string | null;
  reviewed_at: string | null;
  origem: string;
  mercado: string;
  data: string | null;
  valor_total: number | null;
  item_descricao: string;
  summary: string;
  raw: Record<string, unknown>;
}

export interface AdminOperationsAdapter {
  listCollectionDocs(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  countCollectionDocs?(collectionPath: string): Promise<number>;
  getCollectionDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null>;
  mergeDocumentInTransaction(
    collectionPath: string,
    docId: string,
    updater: (existing: Record<string, unknown> | null) => Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }>;
  batchMergeDocuments?(
    collectionPath: string,
    writes: ReadonlyArray<{ docId: string; patch: Record<string, unknown> }>,
  ): Promise<{ committedCount: number; batchesCommitted: number }>;
  deleteCollectionDoc?(collectionPath: string, docId: string): Promise<void>;
  discoverActiveUserIds?(): Promise<string[]>;
  purgeCollectionInBatches?(
    collectionPath: string,
    batchSize?: number,
  ): Promise<{ deletedCount: number; batchesCommitted: number }>;
}

export interface AdminOperationsRouterDeps {
  adapter?: AdminOperationsAdapter;
  apiToken?: string;
  bluesoftToken?: string;
  bluesoftFetchFn?: BluesoftFetchLike;
  openFoodFactsFetchFn?: BluesoftFetchLike;
  bluesoftCache?: Map<string, BluesoftEnrichedProduct>;
  curationAiSuggester?: CurationAiSuggestFn;
  curationAiBatchSuggester?: CurationAiBatchSuggestFn;
  geminiEnv?: NodeJS.ProcessEnv;
  propagationStore?: CatalogPropagationStore;
  orphanAbsorptionStore?: OrphanCatalogAbsorptionStore;
  orphanAbsorptionExecutor?: () => Promise<AbsorbOrphanCatalogItemsResult>;
  autoEnrichCanonicalNodes?: (seeds: CanonicalNodeSeed[]) => void | Promise<unknown>;
  taxonomyAutoEnrichDeps?: AutoEnrichCanonicalNodesDeps;
  zeroTouchQueueStore?: ZeroTouchQueueStore;
  zeroTouchRunnerDeps?: ZeroTouchRunnerDeps;
  drainZeroTouchQueueFn?: (options: {
    limit?: number;
    force?: boolean;
    uid?: string;
  }) => Promise<DrainZeroTouchQueueResult>;
  fetchInfosimples?: (
    accessKey44: string,
    options?: FetchInfosimplesSefazSpOptions,
  ) => Promise<InfosimplesSefazSpNfceResult>;
  infosimplesEnv?: NodeJS.ProcessEnv;
  backfillStore?: StoreSkuTaxonomyBackfillStore;
  aisleDeParaStore?: StoreAisleDeParaStore;
  taxonomyMigration285Store?: TaxonomyMigration285Store;
  taxonomyCascadePropagationStore?: TaxonomyCascadePropagationStore;
  taxonomyCascadeRecalculateUser?: (
    uid: string,
    referenceDateIso: string,
  ) => Promise<RecalculateUserSummary>;
}

const CurationPendingQuerySchema = z.object({
  source: z
    .enum(['global_products_catalog', 'preferencias_itens', 'itens_expandidos'])
    .default('global_products_catalog'),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'UID de usuário inválido.')
    .optional(),
  include_all: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === true || v === 'true'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const CurationSavePayloadSchema = z.object({
  collection_path: z.string().trim().min(1).max(380),
  doc_id: z.string().trim().min(1).max(128).regex(SEGMENT_PATTERN, 'doc_id inválido.'),
  categoria_macro: z.string().trim().min(1, 'categoria_macro é obrigatório.').max(120),
  subcategoria: z.string().trim().min(1, 'subcategoria é obrigatório.').max(120),
  produto_generico: z.string().trim().min(1, 'produto_generico é obrigatório.').max(120),
  product_type_key: z
    .string()
    .trim()
    .min(1, 'product_type_key é obrigatório.')
    .max(140)
    .regex(
      /^[a-z0-9._-]+$/i,
      'product_type_key deve conter apenas letras, números, pontos, traços ou underlines.',
    ),
  product_type_label: z.string().trim().min(1, 'product_type_label é obrigatório.').max(120),
  comodo: z.string().trim().min(1, 'comodo é obrigatório.').max(120),
});

export const AutoClassifyPayloadSchema = z.object({
  source: z
    .enum(['global_products_catalog', 'preferencias_itens', 'itens_expandidos'])
    .default('global_products_catalog'),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'UID de usuário inválido.')
    .optional(),
  scope: z.enum(['pending', 'all']).optional().default('pending'),
  dry_run: z.boolean().optional().default(false),
  limit: z.coerce.number().int().min(1).max(200).default(15),
  offset: z.coerce.number().int().min(0).max(50000).default(0),
  use_ai_fallback: z.boolean().optional().default(true),
  skip_propagation: z.boolean().optional().default(false),
});

export const CatalogSyncUsersPayloadSchema = z.object({
  catalog_ids: z
    .array(z.string().trim().min(1).max(128).regex(SEGMENT_PATTERN, 'catalog_id inválido.'))
    .max(500)
    .optional(),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'UID de usuário inválido.')
    .optional(),
  dry_run: z.boolean().optional().default(false),
  catalog_limit: z.coerce.number().int().min(1).max(2000).optional().default(1000),
  user_limit: z.coerce.number().int().min(1).max(1000).optional().default(500),
});

const OptionalLooseTextSchema = z
  .union([z.string(), z.number(), z.null(), z.undefined()])
  .transform((val) => {
    if (val === null || val === undefined) return null;
    const trimmed = String(val).trim();
    return trimmed.length > 0 ? trimmed.slice(0, 300) : null;
  });

export const CurationSuggestPayloadSchema = z
  .object({
    id: OptionalLooseTextSchema.optional(),
    nome: OptionalLooseTextSchema.optional(),
    descricao: OptionalLooseTextSchema.optional(),
    descricao_original: OptionalLooseTextSchema.optional(),
    ean: OptionalLooseTextSchema.optional(),
    marca: OptionalLooseTextSchema.optional(),
    tamanho: OptionalLooseTextSchema.optional(),
    ncm: OptionalLooseTextSchema.optional(),
    gpc: OptionalLooseTextSchema.optional(),
    categoria_macro: OptionalLooseTextSchema.optional(),
    subcategoria: OptionalLooseTextSchema.optional(),
    product_type_key: OptionalLooseTextSchema.optional(),
    onde_guardamos_efetivo: OptionalLooseTextSchema.optional(),
    force: z.boolean().optional(),
    subcategorias_por_categoria: z
      .record(z.string(), z.array(z.union([z.string(), z.number()])).max(200))
      .optional(),
  })
  .refine(
    (data) =>
      Boolean(
        (data.descricao && data.descricao.length > 0) ||
          (data.descricao_original && data.descricao_original.length > 0) ||
          (data.nome && data.nome.length > 0) ||
          (data.marca && data.marca.length > 0) ||
          (data.gpc && data.gpc.length > 0) ||
          (data.id && data.id.length > 0),
      ),
    {
      message: 'Informe ao menos nome, descricao, marca, gpc ou id do item para gerar sugestão.',
    },
  );

export const BluesoftSingleEanSchema = z.object({
  ean: z.string().trim().min(8).max(20),
  descricao: z.string().trim().max(240).optional(),
  unidade_raw: z.string().trim().max(24).optional(),
  persist_to_catalog: z.boolean().optional().default(false),
  skip_cache: z.boolean().optional().default(false),
});

export const BluesoftBatchSchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_BLUESOFT_BATCH_LIMIT)
    .default(DEFAULT_BLUESOFT_BATCH_LIMIT),
  dry_run: z.boolean().optional().default(true),
  force: z.boolean().optional().default(false),
});

const NcmCodeSchema = z
  .string()
  .trim()
  .transform((val) => val.replace(/\./g, ''))
  .pipe(
    z
      .string()
      .regex(/^\d{4,8}$/, 'Código NCM inválido (informe de 4 a 8 dígitos, ex.: 04029900).'),
  );

export const MasterTaxonomyPayloadSchema = z
  .object({
    locais_canonicos: z
      .array(z.string().trim().min(1).max(80))
      .min(1, 'Informe ao menos um local canônico.')
      .max(30),
    subcategorias_funcionais: z
      .array(
        z.object({
          categoria_macro: z.string().trim().min(1).max(120),
          subcategoria: z.string().trim().min(1).max(120),
          local_padrao: z.string().trim().max(80).optional(),
        }),
      )
      .max(200)
      .default([]),
    ncm_permitidos: z.array(NcmCodeSchema).max(500).default([]),
    ncm_bloqueados: z.array(NcmCodeSchema).max(500).default([]),
  })
  .superRefine((data, ctx) => {
    const allowedSet = new Set(data.ncm_permitidos);
    const conflict = data.ncm_bloqueados.find((code) => allowedSet.has(code));
    if (conflict) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ncm_bloqueados'],
        message: `Conflito de NCM: "${conflict}" está presente simultaneamente em ncm_permitidos e ncm_bloqueados.`,
      });
    }
  });

export const RbacRoleParamSchema = z.object({
  role: z.enum(RBAC_ROLES),
});

export const RbacRoleUpdatePayloadSchema = z.object({
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(''),
  permissions: z.record(
    z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_]+$/),
    z.boolean(),
  ),
});

export const UserRoleUpsertPayloadSchema = z.object({
  uid: z.string().trim().min(1, 'UID é obrigatório.').max(128).regex(SEGMENT_PATTERN, 'UID inválido.'),
  email: z.string().trim().email('Informe um e-mail válido.').max(160),
  role: z.enum(RBAC_ROLES),
  display_name: z.string().trim().max(120).optional(),
});

const AuditListQuerySchema = z.object({
  queue: z
    .enum(['recompra_admin_compras', 'recompra_admin_itens'])
    .default('recompra_admin_compras'),
  status: z.enum(['all', 'pending', 'resolved']).default('all'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const AuditResolvePayloadSchema = z.object({
  collection: z.enum(['recompra_admin_compras', 'recompra_admin_itens']),
  doc_id: z.string().trim().min(1).max(128).regex(SEGMENT_PATTERN, 'doc_id inválido.'),
  status: z.enum(['reviewed', 'resolved', 'pending']).default('resolved'),
  note: z.string().trim().max(400).optional(),
});

export const EXPLORER_PURGEABLE_TABLES = [
  'catalog_master',
  'itens_expandidos',
  'compras_lidas',
  'preferencias_usuario',
  'economizar_cache',
] as const;

export type ExplorerPurgeableTable = (typeof EXPLORER_PURGEABLE_TABLES)[number];

const PROTECTED_COLLECTION_NAMES: ReadonlySet<string> = new Set([
  'admin_users',
  'app_roles_permissions',
  'app_user_roles',
  'master_taxonomy',
]);

export const EXPLORER_PURGE_BATCH_SIZE = 450;

export const ExplorerPurgeTablePayloadSchema = z.object({
  table: z.enum(EXPLORER_PURGEABLE_TABLES),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'UID de usuário inválido.')
    .optional(),
});

function getConfiguredApiToken(explicitToken?: string): string | null {
  const raw = explicitToken ?? process.env.RECOMPRA_API_TOKEN;
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  return raw.trim();
}

function getConfiguredBluesoftToken(explicitToken?: string): string | null {
  const raw = explicitToken ?? process.env.BLUESOFT_COSMOS_TOKEN ?? env.BLUESOFT_COSMOS_TOKEN;
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  return raw.trim();
}

function verifyBearerTokenIfConfigured(req: Request, expectedToken?: string): boolean {
  if (hasVerifiedSuperAdminSession(req)) {
    return true;
  }
  const configuredToken = getConfiguredApiToken(expectedToken);
  if (!configuredToken) {
    return true;
  }

  const authHeader = req.header('authorization') ?? '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const supplied = match?.[1]?.trim();

  if (!supplied) {
    return false;
  }

  const expectedBuf = Buffer.from(configuredToken, 'utf8');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  if (expectedBuf.length !== suppliedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

function serializeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || depth > 8) {
    return value ?? null;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const maybeTimestamp = value as { toDate?: () => Date };
    if (typeof maybeTimestamp.toDate === 'function') {
      try {
        return maybeTimestamp.toDate().toISOString();
      } catch {
        return null;
      }
    }
    const maybeRef = value as { path?: unknown; firestore?: unknown };
    if (typeof maybeRef.path === 'string' && maybeRef.firestore !== undefined) {
      return maybeRef.path;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        out[k] = serializeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readNumberField(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string') {
      const parsed = Number.parseFloat(val.replace(',', '.'));
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

function isIncompleteValue(val: string): boolean {
  const normalized = val
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  return (
    normalized.length === 0 ||
    normalized === 'nao identificado' ||
    normalized === 'unclassified' ||
    normalized === 'pendente' ||
    normalized === 'outro' ||
    normalized.startsWith('curadoria.') ||
    normalized.startsWith('outros.') ||
    containsRetailerBreadcrumb(val)
  );
}

/**
 * Converte um documento bruto (catálogo global, preferências ou itens expandidos)
 * em um item padronizado de Curadoria de Taxonomia (5 níveis + cômodo), identificando
 * campos ausentes ou pendentes de revisão.
 */
export function buildCurationPendingItem(
  collectionPath: string,
  doc: Record<string, unknown> & { id: string },
): CurationPendingItem {
  const nestedTax =
    doc.taxonomy && typeof doc.taxonomy === 'object'
      ? (doc.taxonomy as Record<string, unknown>)
      : {};
  const nestedIng =
    doc.ingestion && typeof doc.ingestion === 'object'
      ? (doc.ingestion as Record<string, unknown>)
      : {};

  const canonicalDoc =
    collectionPath === 'global_products_catalog'
      ? readCanonicalGlobalCatalogDoc(doc, doc.id)
      : null;

  const categoriaMacro =
    readStringField(doc, ['category_macro', 'categoria_macro']) ||
    readStringField(nestedTax, ['categoria_macro']) ||
    canonicalDoc?.category_macro ||
    '';
  const subcategoria =
    readStringField(doc, ['subcategory', 'subcategoria']) ||
    readStringField(nestedTax, ['subcategoria']) ||
    canonicalDoc?.subcategory ||
    '';
  const produtoGenerico =
    readStringField(doc, ['produto_generico']) ||
    readStringField(nestedTax, ['produto_generico']) ||
    canonicalDoc?.produto_generico ||
    '';
  const productTypeKey =
    readStringField(doc, ['product_type_key']) ||
    readStringField(nestedTax, ['product_type_key']) ||
    canonicalDoc?.product_type_key ||
    '';
  const productTypeLabel =
    readStringField(doc, ['product_type_label']) ||
    readStringField(nestedTax, ['product_type_label']) ||
    canonicalDoc?.product_type_label ||
    '';
  const comodo =
    readStringField(doc, ['storage_location', 'comodo', 'onde_guardamos_efetivo', 'onde_guardamos']) ||
    readStringField(nestedTax, ['onde_guardamos_efetivo']) ||
    canonicalDoc?.storage_location ||
    '';

  const rawCleanDisplayName = readStringField(doc, ['clean_display_name', 'nome_limpo']);
  const cleanDisplayName = rawCleanDisplayName
    ? stripImproperUnitSuffix(rawCleanDisplayName) || null
    : null;
  const priceBasisRaw = readStringField(doc, ['price_basis']).toUpperCase();
  const unitRaw = readStringField(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit']).toUpperCase();
  const misclassifiedPerWeight = detectMisclassifiedPerWeightSku(doc).misclassified;
  const isWeighableDoc =
    !misclassifiedPerWeight && (priceBasisRaw === 'PER_WEIGHT' || unitRaw === 'KG');

  const descricao =
    (isWeighableDoc
      ? readStringField(doc, [
          'clean_display_name',
          'display_name',
          'descricao',
          'descricao_normalizada_salva',
          'description',
          'name',
          'nome',
        ])
      : readStringField(doc, [
          'commercial_name',
          'clean_display_name',
          'display_name',
          'descricao',
          'descricao_normalizada_salva',
          'description',
          'name',
          'nome',
        ])) ||
    readStringField(nestedIng, ['descricao_normalizada_salva', 'descricao_higienizada']) ||
    doc.id;

  const descricaoOriginal =
    readStringField(doc, [
      'descricao_raw',
      'descricaoOriginal',
      'descricao_original',
      'descricao',
      'nome',
      'display_name',
    ]) ||
    readStringField(nestedIng, ['descricao_raw', 'descricao_higienizada']) ||
    descricao;

  const ean =
    normalizeAndValidateEan(doc.ean) ??
    normalizeAndValidateEan(doc.gtin) ??
    normalizeAndValidateEan(doc.barcode) ??
    normalizeAndValidateEan(doc.id);

  const contamination = isContaminatedCatalogTaxonomy(doc);
  const exactOfficialMacro = isExactOfficialCategoriaMacro(categoriaMacro);
  const missingFields: string[] = [];
  if (isIncompleteValue(categoriaMacro) || !exactOfficialMacro) {
    missingFields.push('categoria_macro');
  }
  if (
    isIncompleteValue(subcategoria) ||
    /\(legado\)/i.test(subcategoria) ||
    containsRetailerBreadcrumb(subcategoria) ||
    isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })
  ) {
    missingFields.push('subcategoria');
  }
  if (
    isIncompleteValue(produtoGenerico) ||
    looksLikeRawReceiptCode(produtoGenerico) ||
    !sanitizeCanonicalGenericName(produtoGenerico)
  ) {
    missingFields.push('produto_generico');
  }
  if (isIncompleteValue(productTypeKey) || !isValidCanonicalProductTypeKey(productTypeKey)) {
    missingFields.push('product_type_key');
  }
  if (
    isIncompleteValue(productTypeLabel) ||
    containsRetailerBreadcrumb(productTypeLabel) ||
    /[>»]/.test(productTypeLabel) ||
    looksLikeRawReceiptCode(productTypeLabel) ||
    contamination.reasons.includes('label_generic_mismatch') ||
    contamination.reasons.includes('raw_receipt_code_in_product_type_label')
  ) {
    missingFields.push('product_type_label');
  }
  if (isIncompleteValue(comodo) || comodo.trim().toLowerCase() === 'outro') {
    missingFields.push('comodo');
  }

  const manualOverride = doc.manual_override === true;
  const flaggedForCuration = doc.needs_curation === true;
  const needsReview =
    missingFields.length > 0 || flaggedForCuration || (!manualOverride && contamination.contaminated);

  const normalizedBrand = normalizeBrand(readStringField(doc, ['brand', 'marca', 'fabricante']));
  const marca = normalizedBrand;
  const commercialName = readStringField(doc, ['commercial_name']) || null;
  const brand = normalizedBrand;
  const healthEval = evaluateCatalogSkuHealth(
    {
      ...doc,
      clean_display_name: cleanDisplayName ?? undefined,
      brand: normalizedBrand,
      marca: normalizedBrand,
    },
    new Map(),
  );
  const eanLookupStatus = readStringField(doc, ['ean_lookup_status']) || null;
  const eanLookupCheckedAt =
    typeof doc.ean_lookup_checked_at === 'string' && doc.ean_lookup_checked_at.trim()
      ? doc.ean_lookup_checked_at.trim()
      : null;
  const fotoUrlRaw =
    readStringField(doc, [
      'image_url',
      'foto_url',
      'thumbnail',
      'imagem_url',
      'picture',
      'bluesoft_thumbnail',
      'foto',
    ]) || null;
  const fotoUrl =
    fotoUrlRaw && /^https:\/\//i.test(fotoUrlRaw.trim()) ? fotoUrlRaw.trim() : null;
  const rawGtinSource = readStringField(doc, ['gtin_source']).toLowerCase();
  const gtinSource: 'sefaz' | 'store_lookup' | 'none' =
    rawGtinSource === 'sefaz' || rawGtinSource === 'store_lookup' || rawGtinSource === 'none'
      ? rawGtinSource
      : ean
        ? 'sefaz'
        : 'none';
  const rawEnrichmentSource = readStringField(doc, ['enrichment_source']).toLowerCase();
  const enrichmentSource: 'store_catalog' | 'bluesoft_cosmos' | 'open_food_facts' | 'none' =
    rawEnrichmentSource === 'store_catalog' ||
    rawEnrichmentSource === 'bluesoft_cosmos' ||
    rawEnrichmentSource === 'open_food_facts' ||
    rawEnrichmentSource === 'none'
      ? rawEnrichmentSource
      : 'none';
  const enrichmentUpdatedAt =
    typeof doc.enrichment_updated_at === 'string' && doc.enrichment_updated_at.trim()
      ? doc.enrichment_updated_at.trim()
      : null;
  const priceBasis = readStringField(doc, ['price_basis']) || null;
  const unidadeEfetiva =
    readStringField(doc, ['measurement_unit', 'unidade_efetiva', 'unidade', 'unit']) || null;
  const tamanho =
    readStringField(doc, ['net_quantity', 'tamanho', 'size', 'net_weight', 'volume']) || null;
  const manualCommercialOverride = doc.manual_commercial_override === true;
  const enrichmentProvider =
    readStringField(doc, ['enrichment_provider', 'provider', 'enrichment_source']) || null;
  const taxonomySource =
    readStringField(doc, ['taxonomy_source', 'source']) ||
    readStringField(nestedTax, ['taxonomy_source']) ||
    null;
  const classificationLayer =
    readStringField(doc, ['classification_layer']) ||
    readStringField(nestedTax, ['classification_layer']) ||
    null;
  const sourceField =
    readStringField(doc, ['source', 'origem', 'origin', 'catalog_source', 'marketplace']) || null;
  const bluesoftEnriched = doc.bluesoft_enriched === true;

  const ncmCode = readStringField(doc, ['ncm_code', 'ncm']);
  const ncmDesc = readStringField(doc, ['ncm_description']);
  const ncm = [ncmCode, ncmDesc].filter(Boolean).join(' - ') || null;
  const gpcCode = readStringField(doc, ['gpc_code', 'gpc']);
  const gpcDesc = readStringField(doc, ['gpc_description', 'gpc_label']);
  const gpc = [gpcCode, gpcDesc].filter(Boolean).join(' - ') || null;

  return {
    id: doc.id,
    collection_path: collectionPath,
    descricao,
    descricao_original: descricaoOriginal,
    clean_display_name: cleanDisplayName,
    catalog_status: healthEval.catalog_status,
    ean,
    marca,
    commercial_name: commercialName,
    brand,
    image_url: fotoUrl,
    foto_url: fotoUrl,
    gtin_source: gtinSource,
    enrichment_source: enrichmentSource,
    enrichment_updated_at: enrichmentUpdatedAt,
    enrichment_dismissed: doc.enrichment_dismissed === true,
    ean_lookup_status: eanLookupStatus,
    ean_lookup_checked_at: eanLookupCheckedAt,
    price_basis: priceBasis,
    unidade_efetiva: unidadeEfetiva,
    tamanho,
    manual_commercial_override: manualCommercialOverride,
    enrichment_provider: enrichmentProvider,
    taxonomy_source: taxonomySource,
    classification_layer: classificationLayer,
    source: sourceField,
    bluesoft_enriched: bluesoftEnriched,
    ncm,
    gpc,
    categoria_macro: categoriaMacro,
    subcategoria,
    produto_generico: produtoGenerico,
    product_type_key: productTypeKey,
    product_type_label: productTypeLabel,
    comodo,
    manual_override: manualOverride,
    needs_review: needsReview,
    missing_fields: missingFields,
    updated_at:
      canonicalDoc?.updated_at ??
      (typeof doc.updated_at === 'string'
        ? doc.updated_at
        : typeof doc.updatedAt === 'string'
          ? doc.updatedAt
          : typeof doc.serverUpdatedAt === 'string'
            ? doc.serverUpdatedAt
            : typeof doc.curated_at === 'string'
              ? doc.curated_at
              : null),
  };
}

function detectAuditOrigin(doc: Record<string, unknown>): string {
  const rawOrigin = readStringField(doc, [
    'origem',
    'source',
    'channel',
    'import_source',
    'capture_source',
    'metodo_entrada',
  ]).toLowerCase();

  if (
    rawOrigin.includes('gmail') ||
    rawOrigin.includes('email') ||
    rawOrigin.includes('mail') ||
    Boolean(doc.gmail_message_id) ||
    Boolean(doc.email_id)
  ) {
    return 'Gmail';
  }

  if (
    rawOrigin.includes('qr') ||
    rawOrigin.includes('nfce') ||
    rawOrigin.includes('sefaz') ||
    rawOrigin.includes('camera') ||
    Boolean(doc.qr_url) ||
    Boolean(doc.nfce_url) ||
    Boolean(doc.chave_acesso)
  ) {
    return 'QR Code';
  }

  return rawOrigin.length > 0 ? rawOrigin : 'Manual / App';
}

export function normalizeAuditQueueItem(
  collection: 'recompra_admin_compras' | 'recompra_admin_itens',
  doc: Record<string, unknown> & { id: string },
): AuditQueueItem {
  const rawStatus =
    typeof doc.audit_status === 'string' ? doc.audit_status.toLowerCase().trim() : '';
  let auditStatus: 'pending' | 'reviewed' | 'resolved' = 'pending';
  if (rawStatus === 'resolved' || doc.resolvido === true) {
    auditStatus = 'resolved';
  } else if (rawStatus === 'reviewed' || doc.reviewed === true) {
    auditStatus = 'reviewed';
  }

  const origem = detectAuditOrigin(doc);
  const mercado =
    readStringField(doc, [
      'mercado',
      'market',
      'store_name',
      'estabelecimento',
      'nome_fantasia',
      'emitente',
      'store_id',
    ]) || '—';

  const data =
    readStringField(doc, [
      'data_emissao',
      'data_compra',
      'date',
      'data',
      'created_at',
      'createdAt',
      'updated_at',
    ]) || null;

  const valorTotal = readNumberField(doc, [
    'valor_total',
    'total',
    'total_amount',
    'totalPrice',
    'preco_total',
    'valor_unitario',
    'preco_unitario_efetivo',
    'preco',
  ]);

  const itemDescricao =
    readStringField(doc, [
      'display_name',
      'descricao',
      'descricao_normalizada_salva',
      'descricao_raw',
      'description',
      'product_name',
      'name',
      'nome',
      'motivo',
      'reason',
    ]) || (mercado !== '—' ? mercado : doc.id);

  const summaryParts = [origem, mercado !== '—' ? mercado : '', itemDescricao].filter(
    (part) => part.length > 0,
  );

  return {
    id: doc.id,
    collection,
    audit_status: auditStatus,
    audit_note: typeof doc.audit_note === 'string' ? doc.audit_note : null,
    reviewed_at: typeof doc.reviewed_at === 'string' ? doc.reviewed_at : null,
    origem,
    mercado,
    data,
    valor_total: valorTotal,
    item_descricao: itemDescricao,
    summary: Array.from(new Set(summaryParts)).join(' · ') || doc.id,
    raw: doc,
  };
}

function createFirestoreOperationsAdapter(): AdminOperationsAdapter {
  return {
    async listCollectionDocs(collectionPath: string, limit: number) {
      const db = getDb();
      const snap = await db.collection(collectionPath).limit(limit).get();
      return snap.docs.map((doc) => ({
        ...(serializeValue(doc.data() ?? {}) as Record<string, unknown>),
        id: doc.id,
      }));
    },

    async countCollectionDocs(collectionPath: string) {
      const db = getDb();
      const agg = await db.collection(collectionPath).count().get();
      return agg.data().count ?? 0;
    },

    async getCollectionDoc(collectionPath: string, docId: string) {
      const db = getDb();
      const snap = await db.collection(collectionPath).doc(docId).get();
      if (!snap.exists) {
        return null;
      }
      return {
        ...(serializeValue(snap.data() ?? {}) as Record<string, unknown>),
        id: snap.id,
      };
    },

    async mergeDocumentInTransaction(collectionPath, docId, updater) {
      const db = getDb();
      const docRef = db.collection(collectionPath).doc(docId);

      return db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existing = snap.exists
          ? (serializeValue(snap.data() ?? {}) as Record<string, unknown>)
          : null;
        const rawPatch = updater(existing);
        const patch =
          collectionPath === 'global_products_catalog'
            ? (serializeCanonicalGlobalCatalogPatch(rawPatch, {
                existing,
                docId,
                preserveManualOverride: false,
              }) as Record<string, unknown>)
            : rawPatch;
        tx.set(docRef, patch, { merge: true });
        return {
          ...(existing ?? {}),
          ...patch,
          id: docId,
        };
      });
    },

    async batchMergeDocuments(
      collectionPath: string,
      writes: ReadonlyArray<{ docId: string; patch: Record<string, unknown> }>,
    ): Promise<{ committedCount: number; batchesCommitted: number }> {
      if (writes.length === 0) {
        return { committedCount: 0, batchesCommitted: 0 };
      }
      const db = getDb();
      const col = db.collection(collectionPath);
      const CHUNK_SIZE = 400;
      let committedCount = 0;
      let batchesCommitted = 0;
      for (let i = 0; i < writes.length; i += CHUNK_SIZE) {
        const slice = writes.slice(i, i + CHUNK_SIZE);
        const batch = db.batch();
        for (const item of slice) {
          const patch =
            collectionPath === 'global_products_catalog'
              ? (serializeCanonicalGlobalCatalogPatch(item.patch, {
                  docId: item.docId,
                  preserveManualOverride: false,
                }) as Record<string, unknown>)
              : item.patch;
          batch.set(col.doc(item.docId), patch, { merge: true });
        }
        await batch.commit();
        committedCount += slice.length;
        batchesCommitted += 1;
      }
      return { committedCount, batchesCommitted };
    },

    async deleteCollectionDoc(collectionPath: string, docId: string) {
      const db = getDb();
      await db.collection(collectionPath).doc(docId).delete();
    },

    async discoverActiveUserIds(): Promise<string[]> {
      const db = getDb();
      const uidSet = new Set<string>();
      const [expandedSnap, comprasSnap, prefsSnap, rootRefs] = await Promise.all([
        db
          .collectionGroup('itens_expandidos')
          .select()
          .get()
          .catch(() => null),
        db
          .collectionGroup('compras')
          .select()
          .get()
          .catch(() => null),
        db
          .collectionGroup('preferencias_itens')
          .select()
          .get()
          .catch(() => null),
        db
          .collection('users')
          .listDocuments()
          .catch(() => []),
      ]);

      for (const snap of [expandedSnap, comprasSnap, prefsSnap]) {
        if (!snap) continue;
        for (const doc of snap.docs) {
          const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
          if (uid) uidSet.add(uid);
        }
      }
      for (const ref of rootRefs) {
        if (ref.id) uidSet.add(ref.id);
      }

      return Array.from(uidSet).sort((a, b) => a.localeCompare(b));
    },

    async purgeCollectionInBatches(
      collectionPath: string,
      batchSize = EXPLORER_PURGE_BATCH_SIZE,
    ): Promise<{ deletedCount: number; batchesCommitted: number }> {
      const validPath = validateCollectionPath(collectionPath);
      const segments = validPath.split('/');
      if (segments.some((seg) => PROTECTED_COLLECTION_NAMES.has(seg))) {
        throw new Error(`Coleção protegida não pode ser limpa: ${validPath}`);
      }

      const db = getDb();
      const safeBatchSize = Math.min(Math.max(1, Math.floor(batchSize)), 450);
      let deletedCount = 0;
      let batchesCommitted = 0;

      while (true) {
        const snap = await db.collection(validPath).select().limit(safeBatchSize).get();
        if (snap.empty) {
          break;
        }
        const batch = db.batch();
        for (const doc of snap.docs) {
          batch.delete(doc.ref);
        }
        await batch.commit();
        deletedCount += snap.size;
        batchesCommitted += 1;
      }

      return { deletedCount, batchesCommitted };
    },
  };
}

function classifySafeError(error: unknown): string {
  const err = error as { code?: number | string; message?: string } | undefined;
  const msg = err?.message ?? '';
  const code = String(err?.code ?? '');
  if (code === '7' || msg.includes('PERMISSION_DENIED')) {
    return 'Permissão IAM ausente para ler/editar o Firestore neste ambiente (PERMISSION_DENIED).';
  }
  if (msg.includes('Could not load the default credentials')) {
    return 'Credenciais ADC ou Service Account não configuradas neste ambiente.';
  }
  return 'Firestore indisponível para esta operação.';
}

/**
 * Router de operações administrativas sob `/api/admin`:
 * - Curadoria de Taxonomia (5 níveis + auto-classificação Motor 2A)
 * - Enriquecimento via Open Food Facts + Bluesoft Cosmos (pesáveis, ping, EAN, lote)
 * - Taxonomia Mestre (`master_taxonomy`)
 * - Perfis & Permissões RBAC (`app_roles_permissions` e `app_user_roles`)
 * - Auditoria Administrativa (`recompra_admin_compras` e `recompra_admin_itens`)
 */
export function createAdminOperationsRouter(deps?: AdminOperationsRouterDeps): Router {
  const router = express.Router();
  const adapter = deps?.adapter ?? createFirestoreOperationsAdapter();
  const propagationStore: CatalogPropagationStore =
    deps?.propagationStore ??
    (deps?.adapter
      ? createAdapterBackedPropagationStore(deps.adapter)
      : new FirestoreCatalogPropagationStore());
  const bluesoftCache = deps?.bluesoftCache ?? new Map<string, BluesoftEnrichedProduct>();

  const economyStats = {
    weighables_skipped: 0,
    cache_or_off_saved: 0,
    bluesoft_calls: 0,
  };

  const fireAsyncTaxonomyAutoEnrichment = (seeds: CanonicalNodeSeed[]): void => {
    if (seeds.length === 0) return;
    try {
      if (deps?.autoEnrichCanonicalNodes) {
        void Promise.resolve(deps.autoEnrichCanonicalNodes(seeds)).catch(() => {});
        return;
      }
      if (deps?.taxonomyAutoEnrichDeps !== undefined || !deps?.adapter) {
        void triggerAsyncCanonicalNodesEnrichment(seeds, deps?.taxonomyAutoEnrichDeps);
      }
    } catch {
      // Não-bloqueante: nunca atrasa nem falha a curadoria
    }
  };

  const requireAdminAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!verifyBearerTokenIfConfigured(req, deps?.apiToken)) {
      res.status(401).json({
        ok: false,
        api_token_configured: true,
        error: {
          code: 'UNAUTHORIZED',
          message:
            'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido. Informe o token no campo "Token da API (Bearer)".',
        },
      });
      return;
    }
    next();
  };

  router.use(requireAdminAuth);

  // ---------------------------------------------------------------------------
  // 0. Painel Executivo — Resumo consolidado real do Firestore
  // ---------------------------------------------------------------------------
  router.get('/executive/summary', async (_req: Request, res: Response) => {
    const bluesoftConfigured = getConfiguredBluesoftToken(deps?.bluesoftToken) !== null;

    const safeList = async (
      collectionPath: string,
      limit = 200,
    ): Promise<{ ok: boolean; docs: Array<Record<string, unknown> & { id: string }> }> => {
      try {
        const docs = await adapter.listCollectionDocs(collectionPath, limit);
        return { ok: true, docs };
      } catch {
        return { ok: false, docs: [] };
      }
    };

    const safeCount = async (collectionPath: string, fallbackLimit = 500): Promise<number> => {
      if (adapter.countCollectionDocs) {
        try {
          return await adapter.countCollectionDocs(collectionPath);
        } catch {
          return 0;
        }
      }
      const res = await safeList(collectionPath, fallbackLimit);
      return res.docs.length;
    };

    const [
      catalogRes,
      usersRes,
      adminUsersRes,
      auditComprasRes,
      auditItensRes,
      marketCacheEntriesCount,
      masterRes,
    ] = await Promise.all([
      safeList('global_products_catalog', 500),
      safeList('users', 200),
      safeList('admin_users', 200),
      safeList('recompra_admin_compras', 500),
      safeList('recompra_admin_itens', 500),
      safeCount('store_sku_index', 500),
      safeList('master_taxonomy', 10),
    ]);
    const assignedRoleKeys = new Set<string>();
    for (const doc of adminUsersRes.docs) {
      const emailKey = readStringField(doc, ['email', 'user_email']).toLowerCase();
      const uidKey = readStringField(doc, ['uid']) || doc.id;
      assignedRoleKeys.add(emailKey || uidKey);
    }
    const userRolesRes = {
      ok: adminUsersRes.ok,
      docs: Array.from(assignedRoleKeys),
    };

    const firestoreReachable =
      catalogRes.ok || usersRes.ok || auditComprasRes.ok || auditItensRes.ok;

    // Agregar cupons, itens expandidos, previsões e preferências reais das subcoleções dos usuários
    const sampleUserIds = usersRes.docs.slice(0, 25).map((u) => u.id);
    const userSubCounts = await Promise.all(
      sampleUserIds.map(async (uid) => {
        const [uCompras, uItens, uPrevisoes, uPrefs] = await Promise.all([
          safeList(`users/${uid}/compras`, 200),
          safeList(`users/${uid}/itens_expandidos`, 500),
          safeList(`users/${uid}/metricas_previsoes`, 500),
          safeList(`users/${uid}/preferencias_itens`, 500),
        ]);
        return {
          compras: uCompras.docs.length,
          itens: uItens.docs.length,
          previsoes: uPrevisoes.docs.length,
          preferencias: uPrefs.docs.length,
        };
      }),
    );

    const userComprasTotal = userSubCounts.reduce((acc, row) => acc + row.compras, 0);
    const userItensTotal = userSubCounts.reduce((acc, row) => acc + row.itens, 0);
    const userPrevisoesTotal = userSubCounts.reduce((acc, row) => acc + row.previsoes, 0);
    const userPreferenciasTotal = userSubCounts.reduce((acc, row) => acc + row.preferencias, 0);

    const curationMapped = catalogRes.docs.map((doc) =>
      buildCurationPendingItem('global_products_catalog', doc),
    );
    const catalogPending = curationMapped.filter((item) => item.needs_review).length;
    const catalogClassified = Math.max(0, catalogRes.docs.length - catalogPending);
    const catalogClassifiedPercent =
      catalogRes.docs.length > 0
        ? Math.round((catalogClassified / catalogRes.docs.length) * 100)
        : 0;
    const catalogManualOverride = curationMapped.filter((item) => item.manual_override).length;
    const catalogEnriched = catalogRes.docs.filter((doc) => {
      const provider = readStringField(doc, ['enrichment_provider', 'source']).toLowerCase();
      return (
        doc.bluesoft_enriched === true ||
        provider.includes('cosmos') ||
        provider.includes('bluesoft')
      );
    }).length;
    const catalogOffOrCache = catalogRes.docs.filter((doc) => {
      const provider = readStringField(doc, ['enrichment_provider', 'source']).toLowerCase();
      return (
        provider.includes('openfoodfacts') ||
        provider.includes('open_food_facts') ||
        provider === 'off' ||
        provider.includes('cache') ||
        provider.includes('mambo')
      );
    }).length;

    const comprasMapped = auditComprasRes.docs.map((doc) =>
      normalizeAuditQueueItem('recompra_admin_compras', doc),
    );
    const itensMapped = auditItensRes.docs.map((doc) =>
      normalizeAuditQueueItem('recompra_admin_itens', doc),
    );

    const auditComprasPending = comprasMapped.filter((i) => i.audit_status === 'pending').length;
    const auditItensPending = itensMapped.filter((i) => i.audit_status === 'pending').length;

    const comprasReadTotal = Math.max(comprasMapped.length, userComprasTotal);
    const itensReadTotal = Math.max(itensMapped.length, userItensTotal);
    const effectivePreferenciasTotal = userPreferenciasTotal;
    const totalForecastsAndPrefs = userPrevisoesTotal + effectivePreferenciasTotal;

    const cosmosCacheHits =
      economyStats.cache_or_off_saved +
      economyStats.weighables_skipped +
      bluesoftCache.size +
      catalogOffOrCache;

    res.json({
      ok: true,
      connected: firestoreReachable,
      project_id: env.FIREBASE_PROJECT_ID,
      database_id: env.FIREBASE_DATABASE_ID,
      generated_at: new Date().toISOString(),
      portfolio: {
        total_catalog: catalogRes.docs.length,
        classified_count: catalogClassified,
        classified_percent: catalogClassifiedPercent,
        pending_curation: catalogPending,
        manual_override_count: catalogManualOverride,
        enriched_count: catalogEnriched,
        master_taxonomy_configured: masterRes.docs.length > 0,
      },
      users: {
        total_users: usersRes.docs.length,
        assigned_roles: userRolesRes.docs.length,
      },
      receipts: {
        compras_read: comprasReadTotal,
        itens_read: itensReadTotal,
        user_compras_total: userComprasTotal,
        user_itens_total: userItensTotal,
      },
      forecasts: {
        metricas_previsoes: userPrevisoesTotal,
        preferencias_itens: effectivePreferenciasTotal,
        total_active: totalForecastsAndPrefs,
      },
      audit: {
        compras_total: comprasMapped.length,
        compras_pending: auditComprasPending,
        itens_total: itensMapped.length,
        itens_pending: auditItensPending,
        total_pending: auditComprasPending + auditItensPending,
      },
      apis: {
        bluesoft_configured: bluesoftConfigured,
        market_cache_entries: marketCacheEntriesCount,
        memory_cache_entries: bluesoftCache.size,
        cosmos_usage: {
          api_hits: economyStats.bluesoft_calls,
          cache_hits: cosmosCacheHits,
          catalog_cosmos_count: catalogEnriched,
          catalog_off_or_cache_count: catalogOffOrCache,
        },
        economy: { ...economyStats },
      },
    });
  });

  // ---------------------------------------------------------------------------
  // 1. Curadoria de Taxonomia (5 Níveis) + Auto-classificação Motor 2A
  // ---------------------------------------------------------------------------
  router.get('/curation/pending', async (req: Request, res: Response) => {
    const parsed = CurationPendingQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para listar curadoria pendente.',
        },
      });
      return;
    }

    const { source, uid, include_all: includeAll, limit } = parsed.data;
    if (source !== 'global_products_catalog' && !uid) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'UID_REQUIRED',
          message: `Informe o parâmetro uid para consultar users/{uid}/${source}.`,
        },
      });
      return;
    }

    const collectionPath =
      source === 'global_products_catalog'
        ? 'global_products_catalog'
        : `users/${uid}/${source}`;

    try {
      const validPath = validateCollectionPath(collectionPath);
      const docs = await adapter.listCollectionDocs(validPath, limit);
      const mapped = docs.map((doc) => buildCurationPendingItem(validPath, doc));
      const pendingCount = mapped.filter((item) => item.needs_review).length;
      const items = includeAll ? mapped : mapped.filter((item) => item.needs_review);

      res.json({
        ok: true,
        collection_path: validPath,
        total_scanned: mapped.length,
        pending_count: pendingCount,
        items,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.patch('/curation/item', async (req: Request, res: Response) => {
    const parsed = CurationSavePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Preencha todos os 5 níveis taxonômicos e o cômodo antes de salvar.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'body',
            message: i.message,
          })),
        },
      });
      return;
    }

    let validPath: string;
    try {
      validPath = validateCollectionPath(parsed.data.collection_path);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_COLLECTION_PATH',
          message: err instanceof Error ? err.message : 'Caminho de coleção inválido.',
        },
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const {
      doc_id: docId,
      categoria_macro: rawMacro,
      subcategoria: rawSub,
      produto_generico: rawGenerico,
      product_type_key: rawTypeKey,
      comodo: rawComodo,
    } = parsed.data;

    // Curadoria sem "Outros" nem "curadoria.*": bloqueia salvar manual_override: true com valores inválidos/legados
    const categoria_macro = normalizeCategoriaMacro(rawMacro);
    if (!categoria_macro) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_CATEGORIA_MACRO',
          message:
            'Não é permitido salvar curadoria soberana (manual_override: true) em "Outros" ou categoria inválida. Escolha uma das 11 categorias oficiais.',
        },
      });
      return;
    }

    const subcategoria = rawSub.replace(/\s*\(legado\)\s*$/i, '').trim();
    if (!subcategoria || isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_SUBCATEGORIA',
          message: 'Informe uma subcategoria oficial válida (sem "Curadoria Pendente", "Outros" ou "(legado)").',
        },
      });
      return;
    }

    const produto_generico = sanitizeCanonicalGenericName(rawGenerico);
    if (!produto_generico) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_PRODUTO_GENERICO',
          message:
            'Informe um produto_generico curto e limpo (1 a 3 palavras, sem "Outros" nem nomes de supermercados).',
        },
      });
      return;
    }

    const normalizedKeyInput = rawTypeKey.trim().toLowerCase();
    if (
      normalizedKeyInput.startsWith('curadoria.') ||
      normalizedKeyInput.startsWith('curadoria__') ||
      normalizedKeyInput.startsWith('outros.') ||
      normalizedKeyInput.startsWith('outros__') ||
      containsRetailerBreadcrumb(normalizedKeyInput)
    ) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_PRODUCT_TYPE_KEY',
          message:
            'Não é permitido salvar product_type_key com prefixo "curadoria.", "outros." ou nome de varejista. Use o formato subcategoria_slug__produto_generico_slug.',
        },
      });
      return;
    }

    const product_type_key = isValidCanonicalProductTypeKey(normalizedKeyInput)
      ? normalizedKeyInput
      : buildCanonicalProductTypeKey(subcategoria, produto_generico);
    if (!isValidCanonicalProductTypeKey(product_type_key)) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_PRODUCT_TYPE_KEY',
          message:
            'product_type_key deve seguir o formato subcategoria_slug__produto_generico_slug (ex.: iogurtes__iogurte).',
        },
      });
      return;
    }

    const rawComodoTrimmed = rawComodo.trim();
    if (
      !rawComodoTrimmed ||
      rawComodoTrimmed.toLowerCase() === 'outro' ||
      rawComodoTrimmed.toLowerCase() === 'outros'
    ) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_COMODO',
          message: 'Selecione um local físico válido onde o produto é guardado (não pode ser "Outro").',
        },
      });
      return;
    }

    const comodo = canonicalizeHomeStorageLocation(rawComodoTrimmed, {
      categoria_macro,
      descricao: produto_generico,
    });
    if (!comodo) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_COMODO',
          message: 'Selecione um local físico válido onde o produto é guardado (não pode ser "Outro").',
        },
      });
      return;
    }

    const cleanedLabel = sanitizeCanonicalGenericName(parsed.data.product_type_label);
    const product_type_label =
      cleanedLabel &&
      !containsRetailerBreadcrumb(cleanedLabel) &&
      !isLegacyTaxonomyValue(cleanedLabel, { treatOutrosAsLegacy: true })
        ? cleanedLabel
        : produto_generico;

    try {
      const updated = await adapter.mergeDocumentInTransaction(validPath, docId, (existing) => {
        const hasNestedTaxonomy = Boolean(
          existing && existing.taxonomy && typeof existing.taxonomy === 'object',
        );
        const existingTaxonomy = hasNestedTaxonomy
          ? (existing!.taxonomy as Record<string, unknown>)
          : null;

        const patch: Record<string, unknown> = {
          categoria_macro,
          subcategoria,
          produto_generico,
          product_type_key,
          product_type_label,
          comodo,
          onde_guardamos_efetivo: comodo,
          manual_override: true,
          needs_curation: false,
          curated_at: nowIso,
          updated_at: nowIso,
          manual_override_data: {
            manual_override: true,
            categoria_macro,
            subcategoria,
            produto_generico,
            product_type_key,
            product_type_label,
            onde_guardamos_efetivo: comodo,
            locked_at: nowIso,
          },
        };

        if (existingTaxonomy) {
          patch.taxonomy = {
            ...existingTaxonomy,
            categoria_macro,
            subcategoria,
            produto_generico,
            product_type_key,
            product_type_label,
            onde_guardamos_efetivo: comodo,
            manual_override: true,
          };
          patch.taxonomy_source = 'manual_override';
        }

        if (validPath === 'global_products_catalog') {
          return serializeCanonicalGlobalCatalogPatch(
            {
              category_macro: categoria_macro,
              subcategory: subcategoria,
              product_type_key,
              storage_location: comodo,
              source: 'manual_override',
              manual_override: true,
              needs_curation: false,
              confidence_score: 1,
              updated_at: nowIso,
            },
            {
              existing,
              docId,
              nowIso,
              preserveManualOverride: false,
            },
          );
        }

        return patch;
      });

      let propagation: CatalogPropagationSummary | undefined;
      if (validPath === 'global_products_catalog') {
        try {
          propagation = await propagateCatalogChangesToUsers({
            catalogIds: [docId],
            dryRun: false,
            store: propagationStore,
            referenceDate: nowIso,
          });
        } catch (propError) {
          propagation = {
            executed: false,
            skipped_dry_run: false,
            mode: 'targeted',
            catalog_ids_requested: 1,
            catalog_docs_loaded: 0,
            valid_catalog_docs: 0,
            users_scanned: 0,
            users_synced: 0,
            expanded_items_scanned: 0,
            expanded_items_updated: 0,
            user_overrides_preserved: 0,
            cycles_recalculated: 0,
            batches_committed: 0,
            operations_committed: 0,
            affected_product_type_keys: [],
            users: [],
            warnings: [classifySafeError(propError)],
            duration_ms: 0,
          };
        }
      }

      // Dispara auto-enriquecimento comercial não-bloqueante para o nó canônico vinculado na Curadoria
      const rawUpdatedGpc = readStringField(updated, ['gpc', 'gpc_label', 'gpc_description']) || null;
      fireAsyncTaxonomyAutoEnrichment([
        {
          product_type_key,
          produto_generico,
          product_type_label,
          categoria_macro,
          subcategoria,
          onde_guardamos_efetivo: comodo,
          gpc: rawUpdatedGpc,
        },
      ]);

      // Fluxo Zero-Touch pós-curadoria: enfileira enriquecimento comercial pendente (se faltar EAN/foto/marca
      // em item não pesável) + recálculo integral exclusivamente para os `uid`s afetados.
      let zeroTouchSummary:
        | {
            enqueued_job_ids: string[];
            needs_commercial_enrich: boolean;
            affected_uids_count: number;
          }
        | undefined;
      const effectiveQueueStore: ZeroTouchQueueStore | null =
        deps?.zeroTouchQueueStore ?? (!deps?.adapter ? new FirestoreZeroTouchQueueStore() : null);

      if (effectiveQueueStore) {
        try {
          const affectedUidSet = new Set<string>();
          if (validPath === 'global_products_catalog') {
            for (const userDetail of propagation?.users ?? []) {
              if (userDetail.uid && userDetail.expanded_items_updated > 0) {
                affectedUidSet.add(userDetail.uid);
              }
            }
            // Fallback: se nenhum item foi atualizado mas o usuário possui itens do SKU, também inclui `uid`s escaneados com match
            if (affectedUidSet.size === 0) {
              for (const userDetail of propagation?.users ?? []) {
                if (userDetail.uid && userDetail.cycles_recalculated > 0) {
                  affectedUidSet.add(userDetail.uid);
                }
              }
            }
          } else {
            const directUid = extractUserUidFromSubcollectionDocPath(validPath);
            if (directUid) {
              affectedUidSet.add(directUid);
            }
          }

          zeroTouchSummary = await enqueueCurationZeroTouchFollowUp(
            {
              docId,
              updatedDoc: updated,
              affectedUids: Array.from(affectedUidSet),
            },
            { queueStore: effectiveQueueStore },
          );
        } catch {
          // Não-bloqueante: aprovação humana com manual_override: true já foi confirmada
        }
      }

      res.json({
        ok: true,
        collection_path: validPath,
        doc_id: docId,
        manual_override: true,
        item: buildCurationPendingItem(validPath, updated),
        ...(propagation ? { propagation } : {}),
        ...(zeroTouchSummary ? { zero_touch: zeroTouchSummary } : {}),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.post('/curation/auto-classify', async (req: Request, res: Response) => {
    const parsed = AutoClassifyPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para auto-classificação com Motor 2A.',
        },
      });
      return;
    }

    const {
      source,
      uid,
      scope,
      dry_run: dryRun,
      limit,
      offset,
      use_ai_fallback: useAiFallback,
      skip_propagation: skipPropagation,
    } = parsed.data;
    if (source !== 'global_products_catalog' && !uid) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'UID_REQUIRED',
          message: `Informe o parâmetro uid para auto-classificar users/{uid}/${source}.`,
        },
      });
      return;
    }

    const collectionPath =
      source === 'global_products_catalog'
        ? 'global_products_catalog'
        : `users/${uid}/${source}`;

    try {
      const validPath = validateCollectionPath(collectionPath);
      const rawDocs = await adapter.listCollectionDocs(validPath, 2000);
      const docs = [...rawDocs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const nowIso = new Date().toISOString();

      // Carrega Taxonomia Mestre uma única vez para o lote (subcategorias + locais canônicos)
      const masterEntries: Array<{ categoria_macro: string; subcategoria: string }> = [];
      let validLocations: ReadonlyArray<string> = OFFICIAL_STORAGE_LOCATIONS;
      try {
        const masterDoc = await adapter.getCollectionDoc('master_taxonomy', 'config');
        if (masterDoc && Array.isArray(masterDoc.subcategorias_funcionais)) {
          for (const entry of masterDoc.subcategorias_funcionais) {
            if (entry && typeof entry === 'object') {
              const rec = entry as Record<string, unknown>;
              if (typeof rec.categoria_macro === 'string' && typeof rec.subcategoria === 'string') {
                masterEntries.push({
                  categoria_macro: rec.categoria_macro,
                  subcategoria: rec.subcategoria,
                });
              }
            }
          }
        }
        if (masterDoc && Array.isArray(masterDoc.locais_canonicos)) {
          const filtered = masterDoc.locais_canonicos
            .map(String)
            .filter((loc) => (OFFICIAL_STORAGE_LOCATIONS as ReadonlyArray<string>).includes(loc));
          if (filtered.length > 0) {
            validLocations = filtered;
          }
        }
      } catch {
        // Segue com mapa canônico oficial quando master_taxonomy não está acessível
      }

      const subcategoriesByMacro = buildSubcategoriesByMacroMap(masterEntries);

      let pendingFound = 0;
      let classifiedCount = 0;
      let aiClassifiedCount = 0;
      let deterministicFallbackCount = 0;
      let catalogCacheReusedCount = 0;
      let layer3PendingCurationCount = 0;
      let sanitizedContaminatedCount = 0;
      let eanConvergedCount = 0;
      let aiFallbackErrors = 0;
      let skippedManualOverride = 0;
      let skippedAlreadyComplete = 0;

      interface CanonicalBatchReference {
        descricao: string;
        categoria_macro: string;
        subcategoria: string;
        produto_generico: string;
        product_type_key: string;
        product_type_label: string;
        onde_guardamos_efetivo: string;
        taxonomy_source: string;
        layer: Motor2AClassificationLayer;
      }

      const cleanReferenceByEan = new Map<string, CanonicalBatchReference>();
      const cleanReferenceBySig = new Map<string, CanonicalBatchReference>();

      // Passo 0: indexa referências canônicas limpas por EAN GS1 válido (e assinatura limpa
      // de registros não bloqueados/não pendentes) para convergência de identidade.
      // No modo `scope: 'all'`, indexa apenas referências soberanas (`manual_override: true`)
      // para que todos os demais itens sejam genuinamente reclassificados pelo Motor 2A + IA.
      for (const doc of docs) {
        if (scope === 'all' && doc.manual_override !== true) continue;

        const current = buildCurationPendingItem(validPath, doc);
        const contamination = isContaminatedCatalogTaxonomy(doc);
        const isCleanReference =
          !contamination.contaminated &&
          !current.needs_review &&
          doc.needs_curation !== true &&
          isExactOfficialCategoriaMacro(current.categoria_macro) &&
          current.subcategoria.length > 0 &&
          current.produto_generico.length > 0 &&
          isValidCanonicalProductTypeKey(current.product_type_key) &&
          current.comodo.length > 0 &&
          current.comodo !== 'Outro';

        if (!isCleanReference) continue;

        const normalizedDesc =
          ingestReceiptItem({ descricao_raw: current.descricao }).descricao_normalizada_salva ||
          current.descricao;
        const identity = buildCanonicalIdentitySignature({
          ean: current.ean ?? doc.ean,
          gtin: doc.gtin,
          barcode: doc.barcode,
          normalizedDescription: normalizedDesc,
          rawDescription: current.descricao,
        });

        const ref: CanonicalBatchReference = {
          descricao: normalizedDesc,
          categoria_macro: current.categoria_macro,
          subcategoria: current.subcategoria,
          produto_generico: current.produto_generico,
          product_type_key: current.product_type_key,
          product_type_label: current.produto_generico,
          onde_guardamos_efetivo: current.comodo,
          taxonomy_source:
            doc.manual_override === true ? 'catalog_cache_manual_override' : 'catalog_cache_ean',
          layer: 'layer0_catalog_cache',
        };

        if (identity.canonicalEan && !cleanReferenceByEan.has(identity.canonicalEan)) {
          cleanReferenceByEan.set(identity.canonicalEan, ref);
        }
        if (
          doc.manual_override !== true &&
          identity.compactSignature &&
          !cleanReferenceBySig.has(identity.compactSignature)
        ) {
          cleanReferenceBySig.set(identity.compactSignature, ref);
        }
      }

      interface AutoClassifyCandidate {
        doc: Record<string, unknown> & { id: string };
        current: CurationPendingItem;
        id: string;
        nome: string;
        descricao: string;
        descricao_original: string | null;
        normalizedDescription: string;
        ean: string | null;
        marca: string | null;
        tamanho: string | null;
        ncm: string | null;
        gpc: string | null;
        wasContaminated: boolean;
        contaminationReasons: string[];
        canonicalEan: string | null;
        compactSignature: string;
        identityKey: string;
      }

      const eligibleEntries: Array<{
        doc: Record<string, unknown> & { id: string };
        current: CurationPendingItem;
        contamination: ReturnType<typeof isContaminatedCatalogTaxonomy>;
      }> = [];
      let totalManualOverrideDocs = 0;
      let totalAlreadyCompleteDocs = 0;

      for (const doc of docs) {
        if (doc.manual_override === true) {
          totalManualOverrideDocs += 1;
          continue;
        }

        const current = buildCurationPendingItem(validPath, doc);
        const contamination = isContaminatedCatalogTaxonomy(doc);
        if (scope === 'pending' && !current.needs_review && !contamination.contaminated) {
          totalAlreadyCompleteDocs += 1;
          continue;
        }

        eligibleEntries.push({ doc, current, contamination });
      }

      if (offset === 0) {
        skippedManualOverride = totalManualOverrideDocs;
        skippedAlreadyComplete = totalAlreadyCompleteDocs;
      }

      const totalTarget = eligibleEntries.length;
      const batchEntries = eligibleEntries.slice(offset, offset + limit);
      const processedInBatch = batchEntries.length;

      const candidatesForCascade: AutoClassifyCandidate[] = [];
      const convergedResults: Array<{
        candidate: AutoClassifyCandidate;
        result: Motor2ACascadeResult;
        convergedByEanOrSig: boolean;
      }> = [];

      for (const { doc, current, contamination } of batchEntries) {
        pendingFound += 1;
        const rawGpc = readStringField(doc, ['gpc_description', 'gpc_label', 'gpc']);
        const sanitizedGpcSignal = stripRetailerBreadcrumbForSignal(rawGpc) || null;
        const normalizedDesc =
          ingestReceiptItem({ descricao_raw: current.descricao }).descricao_normalizada_salva ||
          current.descricao;
        const identity = buildCanonicalIdentitySignature({
          ean: current.ean ?? doc.ean,
          gtin: doc.gtin,
          barcode: doc.barcode,
          normalizedDescription: normalizedDesc,
          rawDescription: current.descricao,
        });

        const candidate: AutoClassifyCandidate = {
          doc,
          current,
          id: doc.id,
          nome: readStringField(doc, ['nome', 'descricao_normalizada', 'descricao']) || current.descricao,
          descricao: current.descricao,
          descricao_original:
            readStringField(doc, ['descricao_original', 'descricaoOriginal', 'descricao_raw']) ||
            current.descricao_original ||
            null,
          normalizedDescription: normalizedDesc,
          ean: identity.canonicalEan ?? extractCanonicalEan(current.ean) ?? null,
          marca: readStringField(doc, ['marca', 'brand', 'fabricante']) || null,
          tamanho:
            readStringField(doc, [
              'tamanho',
              'size',
              'peso',
              'volume',
              'embalagem',
              'conteudo',
              'quantidade_embalagem',
            ]) || null,
          ncm: readStringField(doc, ['ncm_code', 'ncm']) || null,
          // GPC higienizado de trilhas varejistas: usado apenas como sinal semântico interno na entrada
          gpc: sanitizedGpcSignal,
          wasContaminated: contamination.contaminated,
          contaminationReasons: contamination.reasons,
          canonicalEan: identity.canonicalEan,
          compactSignature: identity.compactSignature,
          identityKey: identity.identityKey,
        };

        // Convergência imediata se já houver identidade limpa com o mesmo EAN válido (ou assinatura)
        const existingRef =
          (candidate.canonicalEan ? cleanReferenceByEan.get(candidate.canonicalEan) : undefined) ??
          (candidate.compactSignature
            ? cleanReferenceBySig.get(candidate.compactSignature)
            : undefined);

        if (existingRef) {
          const plausibility = isGlobalCatalogEntryCoherentWithReceiptItem({
            receiptDescription: candidate.normalizedDescription,
            catalogDescription: existingRef.descricao,
          });
          if (plausibility.coherent) {
            convergedResults.push({
              candidate,
              convergedByEanOrSig: true,
              result: {
                layer: existingRef.layer,
                resolved: true,
                needs_curation: false,
                manual_override: false,
                categoria_macro: existingRef.categoria_macro as Motor2ACascadeResult['categoria_macro'],
                subcategoria: existingRef.subcategoria,
                produto_generico: existingRef.produto_generico,
                product_type_key: existingRef.product_type_key,
                product_type_label: existingRef.produto_generico,
                onde_guardamos_efetivo:
                  existingRef.onde_guardamos_efetivo as Motor2ACascadeResult['onde_guardamos_efetivo'],
                taxonomy_source: existingRef.taxonomy_source,
                confidence: 0.96,
                descricao_normalizada: candidate.normalizedDescription,
                curation_suggestion: null,
                notes: [
                  `Identidade convergida via ${candidate.canonicalEan ? `EAN ${candidate.canonicalEan}` : 'assinatura normalizada'}.`,
                ],
              },
            });
            continue;
          }
        }

        candidatesForCascade.push(candidate);
      }

      // Coleta product_type_keys canônicos já existentes no catálogo global para o Gemini reutilizar
      const existingKeySet = new Set<string>();
      const sourceDocsForKeys =
        validPath === 'global_products_catalog'
          ? docs
          : await adapter.listCollectionDocs('global_products_catalog', 500).catch(() => []);
      for (const keyDoc of sourceDocsForKeys) {
        const rawKey = readStringField(keyDoc, ['product_type_key']).toLowerCase();
        if (rawKey && isValidCanonicalProductTypeKey(rawKey)) {
          existingKeySet.add(rawKey);
        }
      }
      const existingProductTypeKeys = Array.from(existingKeySet).sort((a, b) => a.localeCompare(b));

      // Carrega nós oficiais ativos e perfis dimensionais da `product_taxonomy`
      const taxonomyDimensionalByKey = new Map<string, { price_basis?: string; unit?: string }>();
      const activeTaxonomyNodes: ActiveTaxonomyWhitelistNode[] = [];
      const taxonomyDocsForDimensional = await adapter
        .listCollectionDocs('product_taxonomy', 1000)
        .catch(() => []);
      for (const taxDoc of taxonomyDocsForDimensional) {
        const key = readStringField(taxDoc, ['product_type_key']).toLowerCase() || taxDoc.id.toLowerCase();
        const rawDim = taxDoc.dimensional_profile;
        if (key && rawDim && typeof rawDim === 'object' && !Array.isArray(rawDim)) {
          taxonomyDimensionalByKey.set(key, rawDim as { price_basis?: string; unit?: string });
        }
        if (taxDoc.active === false) continue;
        const categoriaMacro = readStringField(taxDoc, ['categoria_macro']);
        const subcategoria = readStringField(taxDoc, ['subcategoria']);
        const produtoGenerico = readStringField(taxDoc, ['produto_generico', 'product_type_label']);
        const ondeGuardamos =
          readStringField(taxDoc, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
          'Despensa/Armário';
        if (key && categoriaMacro && subcategoria && produtoGenerico) {
          activeTaxonomyNodes.push({
            product_type_key: key,
            categoria_macro: categoriaMacro,
            subcategoria,
            produto_generico: produtoGenerico,
            product_type_label: readStringField(taxDoc, ['product_type_label']) || produtoGenerico,
            onde_guardamos_efetivo: ondeGuardamos,
            active: true,
          });
        }
      }

      // Executa classificação isolada por item com `gemini-3.5-flash-lite` em fila com
      // concorrência controlada (3 a 5 chamadas simultâneas via Promise.allSettled, padrão 4),
      // eliminando falhas "tudo ou nada" em lote.
      const hasInjectedMockAi = Boolean(deps?.curationAiSuggester || deps?.curationAiBatchSuggester);
      const cascadedBatch = await classifyBatchWithMotor2ACascade(candidatesForCascade, {
        subcategoriesByMacro,
        validLocations,
        existingProductTypeKeys,
        ...(activeTaxonomyNodes.length > 0
          ? { activeTaxonomyNodes, enforceActiveWhitelist: true }
          : {}),
        enableAi: useAiFallback,
        aiSuggester: deps?.curationAiSuggester,
        aiBatchSuggester: deps?.curationAiBatchSuggester,
        envSource: deps?.geminiEnv,
        concurrency: CURATION_GEMINI_DEFAULT_CONCURRENCY,
        maxAiCalls: scope === 'all' ? Math.min(500, Math.max(60, candidatesForCascade.length)) : Math.max(60, candidatesForCascade.length),
        aiDelayMs: hasInjectedMockAi ? 0 : 80,
      });

      // Passo de convergência intra-lote por EAN válido / assinatura normalizada:
      // garante que dois registros com o mesmo EAN válido ou assinatura normalizada
      // convirjam sempre para a mesma taxonomia canônica de 5 níveis.
      const batchResolvedByEan = new Map<string, { descricao: string; result: Motor2ACascadeResult }>();
      const batchResolvedBySig = new Map<string, { descricao: string; result: Motor2ACascadeResult }>();

      for (const entry of cascadedBatch) {
        if (!entry.result.resolved) continue;
        if (entry.item.canonicalEan && !batchResolvedByEan.has(entry.item.canonicalEan)) {
          batchResolvedByEan.set(entry.item.canonicalEan, {
            descricao: entry.item.normalizedDescription,
            result: entry.result,
          });
        }
        if (entry.item.compactSignature && !batchResolvedBySig.has(entry.item.compactSignature)) {
          batchResolvedBySig.set(entry.item.compactSignature, {
            descricao: entry.item.normalizedDescription,
            result: entry.result,
          });
        }
      }

      const finalBatch: Array<{
        candidate: AutoClassifyCandidate;
        result: Motor2ACascadeResult;
        convergedByEanOrSig: boolean;
      }> = [...convergedResults];

      for (const { item: candidate, result } of cascadedBatch) {
        const peerRef =
          (candidate.canonicalEan ? batchResolvedByEan.get(candidate.canonicalEan) : undefined) ??
          (candidate.compactSignature
            ? batchResolvedBySig.get(candidate.compactSignature)
            : undefined);

        if (
          peerRef &&
          peerRef.result !== result &&
          (peerRef.result.product_type_key !== result.product_type_key || !result.resolved)
        ) {
          const plausibility = isGlobalCatalogEntryCoherentWithReceiptItem({
            receiptDescription: candidate.normalizedDescription,
            catalogDescription: peerRef.descricao,
          });
          if (plausibility.coherent) {
            finalBatch.push({
              candidate,
              convergedByEanOrSig: true,
              result: {
                ...peerRef.result,
                product_type_label: peerRef.result.produto_generico,
                taxonomy_source: 'ean_converged_batch',
                notes: [
                  ...result.notes,
                  `Convergido no lote via ${candidate.canonicalEan ? `EAN ${candidate.canonicalEan}` : 'assinatura normalizada'}.`,
                ],
              },
            });
            continue;
          }
        }

        finalBatch.push({
          candidate,
          result: {
            ...result,
            product_type_label: result.produto_generico,
          },
          convergedByEanOrSig: false,
        });
      }

      const items: Array<{
        doc_id: string;
        descricao: string;
        action: 'classified' | 'dry_run_classified' | 'skipped_manual_override';
        classification_layer: Motor2AClassificationLayer;
        needs_curation: boolean;
        sanitized_from_contamination: boolean;
        ean_converged: boolean;
        categoria_macro: string;
        subcategoria: string;
        produto_generico: string;
        product_type_key: string;
        product_type_label: string;
        comodo: string;
        taxonomy_source: string;
        ai_error?: string;
      }> = [];
      const failedItems: Array<{ doc_id: string; descricao: string; error: string }> = [];
      const updatedCatalogIds: string[] = [];
      const pendingBatchWrites: Array<{ docId: string; patch: Record<string, unknown> }> = [];

      for (const { candidate, result: rawResult, convergedByEanOrSig } of finalBatch) {
        const { doc, current } = candidate;

        // Normalizador canônico obrigatório para toda saída da IA antes de persistir no Firestore
        // (preserva a chave exata quando o item convergiu por referência limpa de EAN em layer0_catalog_cache)
        let result: Motor2ACascadeResult = rawResult;
        if (rawResult.resolved && rawResult.layer === 'layer0_catalog_cache') {
          const canonicalLoc = canonicalizeHomeStorageLocation(rawResult.onde_guardamos_efetivo, {
            categoria_macro: rawResult.categoria_macro,
            descricao: candidate.descricao,
          });
          if (canonicalLoc) {
            result = {
              ...rawResult,
              onde_guardamos_efetivo: canonicalLoc,
            };
          }
        } else if (rawResult.resolved) {
          const normalizedOutput = normalizeCanonicalAiClassificationOutput(
            {
              categoria_macro: rawResult.categoria_macro,
              subcategoria: rawResult.subcategoria,
              produto_generico: rawResult.produto_generico,
              product_type_key: rawResult.product_type_key,
              product_type_label: rawResult.product_type_label,
              onde_guardamos_efetivo: rawResult.onde_guardamos_efetivo,
            },
            {
              subcategoriesByMacro,
              descricaoContext: candidate.descricao,
            },
          );

          if (normalizedOutput) {
            result = {
              ...rawResult,
              categoria_macro: normalizedOutput.categoria_macro,
              subcategoria: normalizedOutput.subcategoria,
              produto_generico: normalizedOutput.produto_generico,
              product_type_key: normalizedOutput.product_type_key,
              product_type_label: normalizedOutput.product_type_label,
              onde_guardamos_efetivo: normalizedOutput.onde_guardamos_efetivo,
            };
          } else {
            result = {
              ...rawResult,
              layer: 'layer3_human_curation',
              resolved: false,
              needs_curation: true,
              categoria_macro: '',
              subcategoria: '',
              produto_generico: '',
              product_type_key: '',
              product_type_label: '',
              onde_guardamos_efetivo: '',
              taxonomy_source: 'curation_fallback',
              ai_error:
                rawResult.ai_error ||
                'Saída da IA reprovada pelo normalizador canônico obrigatório.',
            };
          }
        }

        if (result.ai_error) {
          aiFallbackErrors += 1;
        }

        if (!dryRun) {
          let wasLocked = false;
          const buildAutoClassifyPatch = (
            existing: Record<string, unknown> | null,
          ): Record<string, unknown> => {
            if (existing?.manual_override === true) {
              wasLocked = true;
              return {};
            }
            const existingTax =
              existing?.taxonomy && typeof existing.taxonomy === 'object'
                ? (existing.taxonomy as Record<string, unknown>)
                : null;

            const existingAliases = Array.isArray(existing?.aliases)
              ? existing.aliases
                  .map((entry) => buildAlphanumericCompactSignature(String(entry)))
                  .filter((entry) => entry.length > 0)
              : [];
            const candidateAlias = buildAlphanumericCompactSignature(
              candidate.normalizedDescription || candidate.descricao,
            );
            const mergedAliases = Array.from(
              new Set([...existingAliases, ...(candidateAlias ? [candidateAlias] : [])]),
            );

            const validatedGtin =
              validateGs1Gtin(candidate.canonicalEan ?? existing?.gtin ?? existing?.ean).gtin_valido;

            const existingDesc =
              typeof existing?.descricao === 'string' ? existing.descricao.trim() : '';
            const safeReadableDesc = resolveReadableCatalogDescription([
              existingDesc,
              candidate.normalizedDescription,
              candidate.descricao,
              result.produto_generico,
            ]);

            const dimProfile = result.product_type_key
              ? taxonomyDimensionalByKey.get(result.product_type_key.trim().toLowerCase()) ?? null
              : null;
            const derivedDim = deriveDimensionalFieldsFromTaxonomy(dimProfile);
            const existingCommercialTitle =
              typeof existing?.commercial_name === 'string' ? existing.commercial_name.trim() : '';
            const existingUnitRaw = existing
              ? readStringField(existing, [
                  'unidade_comercial',
                  'unidade_fiscal',
                  'unidade_efetiva',
                  'unidade',
                  'unit',
                ])
              : '';
            const conceptualDim = resolveConceptualPriceBasis({
              rawUnit: existingUnitRaw || null,
              gtin:
                validatedGtin ??
                (existing ? readStringField(existing, ['gtin', 'ean', 'barcode']) : null),
              isWeighableBarcode: existing?.is_weighable_barcode === true,
              texts: [
                existingCommercialTitle,
                result.clean_display_name,
                safeReadableDesc,
                existingDesc,
                candidate.descricao,
                candidate.normalizedDescription,
              ],
              taxonomyDimensionalProfile: derivedDim
                ? { price_basis: derivedDim.price_basis, unit: derivedDim.unidade_efetiva }
                : dimProfile,
            });
            const existingUnitForClean = conceptualDim.unidade_efetiva;
            const existingPriceBasisForClean = conceptualDim.price_basis;
            const isWeighableDoc = conceptualDim.is_weighable;
            const sanitizedCleanName = sanitizeCleanDisplayName(result.clean_display_name, {
              unit: existingUnitForClean,
              priceBasis: existingPriceBasisForClean,
              ean: validatedGtin,
            });
            const normalizedTamanho = extractNormalizedPackageSize([
              existingCommercialTitle,
              sanitizedCleanName,
              safeReadableDesc,
              existingDesc,
              candidate.descricao,
              candidate.normalizedDescription,
            ]);
            const misclassifiedPerWeight = existing
              ? detectMisclassifiedPerWeightSku(
                  existing,
                  dimProfile
                    ? { product_type_key: result.product_type_key, dimensional_profile: dimProfile }
                    : null,
                )
              : null;

            const patch: Record<string, unknown> = {
              categoria_macro: result.categoria_macro,
              subcategoria: result.subcategoria,
              produto_generico: result.produto_generico,
              product_type_key: result.product_type_key,
              product_type_label: result.produto_generico,
              comodo: result.onde_guardamos_efetivo,
              onde_guardamos_efetivo: result.onde_guardamos_efetivo,
              canonical_identity_key: candidate.identityKey,
              ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
              ...(validatedGtin ? { gtin: validatedGtin, ean: validatedGtin } : {}),
              ...((!existingDesc || isNumericOnlyOrGtinText(existingDesc)) && safeReadableDesc
                ? { descricao: safeReadableDesc }
                : {}),
              ...(sanitizedCleanName ? { clean_display_name: sanitizedCleanName } : {}),
              ...(sanitizedCleanName && (isWeighableDoc || !existingCommercialTitle)
                ? { display_name: sanitizedCleanName }
                : {}),
              price_basis: conceptualDim.price_basis,
              unidade_efetiva: conceptualDim.unidade_efetiva,
              ...(misclassifiedPerWeight?.misclassified &&
              readStringField(existing ?? {}, ['ean_lookup_status']).toLowerCase() === 'not_applicable'
                ? { ean_lookup_status: validatedGtin ? 'found' : 'pending' }
                : {}),
              ...(normalizedTamanho ? { tamanho: normalizedTamanho } : {}),
              taxonomy_source: result.taxonomy_source,
              classification_layer: result.layer,
              needs_curation: result.needs_curation,
              manual_override: false,
              auto_classified_at: nowIso,
              updated_at: nowIso,
            };

            if (candidate.wasContaminated) {
              patch.sanitized_at = nowIso;
              patch.sanitized_reasons = candidate.contaminationReasons;
            }

            if (result.ai_model) {
              patch.auto_classified_ai_model = result.ai_model;
            }

            if (existingTax) {
              patch.taxonomy = {
                ...existingTax,
                categoria_macro: result.categoria_macro,
                subcategoria: result.subcategoria,
                produto_generico: result.produto_generico,
                product_type_key: result.product_type_key,
                product_type_label: result.produto_generico,
                onde_guardamos_efetivo: result.onde_guardamos_efetivo,
                manual_override: false,
              };
            }

            if (validPath === 'global_products_catalog') {
              return serializeCanonicalGlobalCatalogPatch(patch, {
                existing,
                docId: doc.id,
                nowIso,
                preserveManualOverride: true,
              });
            }

            return patch;
          };

          if (adapter.batchMergeDocuments) {
            const patch = buildAutoClassifyPatch(doc);
            if (!wasLocked && Object.keys(patch).length > 0) {
              pendingBatchWrites.push({ docId: doc.id, patch });
            }
          } else {
            await adapter.mergeDocumentInTransaction(validPath, doc.id, buildAutoClassifyPatch);
          }

          if (wasLocked) {
            skippedManualOverride += 1;
            continue;
          }

          if (validPath === 'global_products_catalog' && result.resolved) {
            updatedCatalogIds.push(doc.id);
          }
        }

        if (candidate.wasContaminated && result.resolved) {
          sanitizedContaminatedCount += 1;
        }
        if (convergedByEanOrSig) {
          eanConvergedCount += 1;
        }

        if (result.layer === 'layer1_gemini_ai') {
          aiClassifiedCount += 1;
          classifiedCount += 1;
        } else if (result.layer === 'layer2_deterministic_fallback') {
          deterministicFallbackCount += 1;
          classifiedCount += 1;
        } else if (result.layer === 'layer0_catalog_cache') {
          catalogCacheReusedCount += 1;
          classifiedCount += 1;
        } else {
          layer3PendingCurationCount += 1;
          failedItems.push({
            doc_id: doc.id,
            descricao: current.descricao,
            error:
              result.ai_error ||
              'Item não classificado em 5 níveis canônicos; mantido pendente de curadoria.',
          });
        }

        items.push({
          doc_id: doc.id,
          descricao: current.descricao,
          action: dryRun ? 'dry_run_classified' : 'classified',
          classification_layer: result.layer,
          needs_curation: result.needs_curation,
          sanitized_from_contamination: candidate.wasContaminated && result.resolved,
          ean_converged: convergedByEanOrSig,
          categoria_macro: result.categoria_macro,
          subcategoria: result.subcategoria,
          produto_generico: result.produto_generico,
          product_type_key: result.product_type_key,
          product_type_label: result.produto_generico,
          comodo: result.onde_guardamos_efetivo,
          taxonomy_source: result.taxonomy_source,
          ...(result.ai_error ? { ai_error: result.ai_error } : {}),
        });
      }

      if (!dryRun && adapter.batchMergeDocuments && pendingBatchWrites.length > 0) {
        await adapter.batchMergeDocuments(validPath, pendingBatchWrites);
      }

      // Propaga automaticamente alterações reais do catálogo global para `users/{uid}/itens_expandidos`
      // (nunca dispara quando `dry_run === true` ou quando o caller consolidará ao final com `skip_propagation: true`).
      let propagation: CatalogPropagationSummary | undefined;
      if (validPath === 'global_products_catalog' && !skipPropagation) {
        try {
          propagation = await propagateCatalogChangesAfterMotor2A({
            updatedCatalogIds,
            dryRun,
            store: propagationStore,
            referenceDate: nowIso,
          });
        } catch (propError) {
          propagation = {
            executed: false,
            skipped_dry_run: dryRun,
            mode: 'targeted',
            catalog_ids_requested: updatedCatalogIds.length,
            catalog_docs_loaded: 0,
            valid_catalog_docs: 0,
            users_scanned: 0,
            users_synced: 0,
            expanded_items_scanned: 0,
            expanded_items_updated: 0,
            user_overrides_preserved: 0,
            cycles_recalculated: 0,
            batches_committed: 0,
            operations_committed: 0,
            affected_product_type_keys: [],
            users: [],
            warnings: [classifySafeError(propError)],
            duration_ms: 0,
          };
        }
      }

      const failedInBatch = layer3PendingCurationCount;
      const sampleErrors: string[] = [];
      const seenErrorReasons = new Set<string>();
      for (const failed of failedItems) {
        const cleanError = failed.error.trim();
        if (!cleanError || seenErrorReasons.has(cleanError)) continue;
        seenErrorReasons.add(cleanError);
        const label = (failed.descricao || failed.doc_id).trim();
        sampleErrors.push(label ? `${label}: ${cleanError}` : cleanError);
        if (sampleErrors.length >= 5) break;
      }

      const nextOffset =
        scope === 'pending' && !dryRun
          ? offset + failedInBatch
          : offset + processedInBatch;
      const done = offset + processedInBatch >= totalTarget || processedInBatch === 0;
      const syncedUserIds = (propagation?.users ?? [])
        .filter((u) => u.expanded_items_updated > 0 || u.cycles_recalculated > 0)
        .map((u) => u.uid);

      // Dispara auto-enriquecimento comercial não-bloqueante para nós canônicos resolvidos neste lote
      if (!dryRun) {
        const batchSeeds = new Map<string, CanonicalNodeSeed>();
        for (const item of items) {
          const ptk = typeof item.product_type_key === 'string' ? item.product_type_key.trim().toLowerCase() : '';
          if (item.needs_curation || !ptk || !isValidCanonicalProductTypeKey(ptk)) continue;
          if (!batchSeeds.has(ptk)) {
            batchSeeds.set(ptk, {
              product_type_key: ptk,
              produto_generico: String(item.produto_generico ?? ''),
              product_type_label: String(item.product_type_label ?? item.produto_generico ?? ''),
              categoria_macro: String(item.categoria_macro ?? ''),
              subcategoria: String(item.subcategoria ?? ''),
              onde_guardamos_efetivo: String(item.comodo ?? ''),
            });
          }
        }
        if (batchSeeds.size > 0) {
          fireAsyncTaxonomyAutoEnrichment(Array.from(batchSeeds.values()));
        }
      }

      res.json({
        ok: true,
        processedInBatch,
        totalTarget,
        succeededInBatch: classifiedCount,
        failedInBatch,
        sampleErrors,
        updatedCatalogIds,
        nextOffset,
        done,
        stats: {
          classified_count: classifiedCount,
          succeeded_count: classifiedCount,
          failed_count: failedInBatch,
          failed_in_batch: failedInBatch,
          sample_errors: sampleErrors,
          ai_classified_count: aiClassifiedCount,
          deterministic_fallback_count: deterministicFallbackCount,
          manual_curation_count: failedInBatch,
          catalog_cache_reused_count: catalogCacheReusedCount,
          ai_fallback_errors: aiFallbackErrors,
          skipped_manual_override: skippedManualOverride,
          manual_override_total: totalManualOverrideDocs,
          skipped_already_complete: skippedAlreadyComplete,
          users_synced: propagation?.users_synced ?? 0,
          expanded_items_updated: propagation?.expanded_items_updated ?? 0,
          cycles_recalculated: propagation?.cycles_recalculated ?? 0,
          synced_user_ids: syncedUserIds,
        },
        summary: {
          scope,
          dry_run: dryRun,
          collection_path: validPath,
          ai_model: CURATION_GEMINI_MODEL,
          limit,
          offset,
          processed_in_batch: processedInBatch,
          total_target: totalTarget,
          failed_in_batch: failedInBatch,
          sample_errors: sampleErrors,
          next_offset: nextOffset,
          done,
          scanned: docs.length,
          pending_found: pendingFound,
          classified_count: classifiedCount,
          succeeded_count: classifiedCount,
          failed_count: failedInBatch,
          reclassified_count: classifiedCount,
          // Telemetria AI-First explícita
          ai_classified_count: aiClassifiedCount,
          deterministic_fallback_count: deterministicFallbackCount,
          manual_curation_count: failedInBatch,
          catalog_cache_reused_count: catalogCacheReusedCount,
          // Aliases mantidos para retrocompatibilidade de consumidores existentes
          layer1_classified_count: aiClassifiedCount,
          layer2_ai_classified_count: aiClassifiedCount,
          layer2_deterministic_fallback_count: deterministicFallbackCount,
          layer3_pending_curation_count: failedInBatch,
          sanitized_contaminated_count: sanitizedContaminatedCount,
          ean_converged_count: eanConvergedCount,
          ai_fallback_errors: aiFallbackErrors,
          failed_items: failedItems,
          skipped_manual_override: skippedManualOverride,
          skipped_already_complete: skippedAlreadyComplete,
          items,
          ...(propagation ? { propagation } : {}),
        },
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.post('/curation/suggest', async (req: Request, res: Response) => {
    const parsed = CurationSuggestPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Dados inválidos para solicitar sugestão de curadoria com IA.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'body',
            message: i.message,
          })),
        },
      });
      return;
    }

    const masterEntries: Array<{ categoria_macro: string; subcategoria: string }> = [];
    let validLocations: ReadonlyArray<string> = OFFICIAL_STORAGE_LOCATIONS;

    try {
      const masterDoc = await adapter.getCollectionDoc('master_taxonomy', 'config');
      if (masterDoc && Array.isArray(masterDoc.subcategorias_funcionais)) {
        for (const entry of masterDoc.subcategorias_funcionais) {
          if (entry && typeof entry === 'object') {
            const rec = entry as Record<string, unknown>;
            if (typeof rec.categoria_macro === 'string' && typeof rec.subcategoria === 'string') {
              masterEntries.push({
                categoria_macro: rec.categoria_macro,
                subcategoria: rec.subcategoria,
              });
            }
          }
        }
      }
      if (masterDoc && Array.isArray(masterDoc.locais_canonicos)) {
        const filtered = masterDoc.locais_canonicos
          .map(String)
          .filter((loc) => (OFFICIAL_STORAGE_LOCATIONS as ReadonlyArray<string>).includes(loc));
        if (filtered.length > 0) {
          validLocations = filtered;
        }
      }
    } catch {
      // Se master_taxonomy não estiver acessível, segue com o mapa canônico oficial de taxonomy.ts
    }

    if (parsed.data.subcategorias_por_categoria) {
      for (const [macro, subs] of Object.entries(parsed.data.subcategorias_por_categoria)) {
        for (const subRaw of subs) {
          const sub = String(subRaw).trim();
          if (sub.length > 0 && !isLegacyTaxonomyValue(sub)) {
            masterEntries.push({ categoria_macro: macro, subcategoria: sub });
          }
        }
      }
    }

    const subcategoriesByMacro = buildSubcategoriesByMacroMap(masterEntries);
    const suggestFn: CurationAiSuggestFn =
      deps?.curationAiSuggester ??
      ((inp) => suggestCurationWithGemini(inp, { envSource: deps?.geminiEnv }));

    const cleanId =
      parsed.data.id ??
      parsed.data.descricao ??
      parsed.data.nome ??
      'item_curadoria';

    // Curadoria soberana: nunca aciona Gemini para item protegido com `manual_override === true` salvo `force: true`
    if (parsed.data.id && parsed.data.force !== true) {
      const existingCatalogDoc = await adapter
        .getCollectionDoc('global_products_catalog', parsed.data.id)
        .catch(() => null);
      if (existingCatalogDoc && existingCatalogDoc.manual_override === true) {
        const existingMacro = readStringField(existingCatalogDoc, ['category_macro', 'categoria_macro']);
        const existingSub = readStringField(existingCatalogDoc, ['subcategory', 'subcategoria']);
        const existingKey = readStringField(existingCatalogDoc, ['product_type_key']);
        const existingLabel = readStringField(existingCatalogDoc, [
          'product_type_label',
          'produto_generico',
        ]);
        const existingStorage = readStringField(existingCatalogDoc, [
          'storage_location',
          'onde_guardamos_efetivo',
          'comodo',
        ]);
        const existingCleanName = readStringField(existingCatalogDoc, ['clean_display_name']);
        res.json({
          ok: true,
          skipped: true,
          manual_override_protected: true,
          suggestion: {
            categoria_macro: existingMacro,
            subcategoria: existingSub,
            produto_generico: existingLabel,
            product_type_key: existingKey,
            product_type_label: existingLabel,
            onde_guardamos_efetivo: existingStorage,
            ...(existingCleanName ? { clean_display_name: existingCleanName } : {}),
            out_of_scope: false,
            needs_review: false,
            confidence: 1,
            justificativa:
              'Item protegido por curadoria manual soberana (manual_override: true). Envie force: true para solicitar nova sugestão.',
            model: 'manual_override',
            source: 'manual_override',
          },
        });
        return;
      }
    }

    const existingKeySet = new Set<string>();
    const activeTaxonomyNodes: ActiveTaxonomyWhitelistNode[] = [];
    try {
      const [catalogDocs, taxonomyDocs] = await Promise.all([
        adapter.listCollectionDocs('global_products_catalog', 500).catch(() => []),
        adapter.listCollectionDocs('product_taxonomy', 1000).catch(() => []),
      ]);
      for (const catalogDoc of catalogDocs) {
        const rawKey = readStringField(catalogDoc, ['product_type_key']).toLowerCase();
        if (rawKey && isValidCanonicalProductTypeKey(rawKey)) {
          existingKeySet.add(rawKey);
        }
      }
      for (const taxDoc of taxonomyDocs) {
        if (taxDoc.active === false) continue;
        const key = readStringField(taxDoc, ['product_type_key']).toLowerCase() || taxDoc.id.toLowerCase();
        const categoriaMacro = readStringField(taxDoc, ['categoria_macro']);
        const subcategoria = readStringField(taxDoc, ['subcategoria']);
        const produtoGenerico = readStringField(taxDoc, ['produto_generico', 'product_type_label']);
        const ondeGuardamos =
          readStringField(taxDoc, ['onde_guardamos_efetivo', 'comodo', 'local_padrao']) ||
          'Despensa/Armário';
        if (key && categoriaMacro && subcategoria && produtoGenerico) {
          activeTaxonomyNodes.push({
            product_type_key: key,
            categoria_macro: categoriaMacro,
            subcategoria,
            produto_generico: produtoGenerico,
            product_type_label: readStringField(taxDoc, ['product_type_label']) || produtoGenerico,
            onde_guardamos_efetivo: ondeGuardamos,
            active: true,
          });
        }
      }
    } catch {
      // Segue normalmente se coleções auxiliares não estiverem acessíveis
    }

    const suggestInput: CurationSuggestInput = {
      id: cleanId,
      nome: parsed.data.nome ?? undefined,
      descricao: parsed.data.descricao ?? parsed.data.nome ?? undefined,
      descricao_original: parsed.data.descricao_original ?? null,
      ean: parsed.data.ean ?? null,
      marca: normalizeBrand(parsed.data.marca),
      tamanho: parsed.data.tamanho ?? null,
      ncm: parsed.data.ncm ?? null,
      gpc: parsed.data.gpc ?? null,
      // Valores legados nunca restringem a sugestão taxonômica
      categoria_macro: isLegacyTaxonomyValue(parsed.data.categoria_macro, {
        treatOutrosAsLegacy: true,
      })
        ? null
        : (parsed.data.categoria_macro ?? null),
      subcategoria: isLegacyTaxonomyValue(parsed.data.subcategoria)
        ? null
        : (parsed.data.subcategoria ?? null),
      product_type_key: isLegacyTaxonomyValue(parsed.data.product_type_key)
        ? null
        : (parsed.data.product_type_key ?? null),
      onde_guardamos_efetivo: isLegacyTaxonomyValue(parsed.data.onde_guardamos_efetivo)
        ? null
        : (parsed.data.onde_guardamos_efetivo ?? null),
      subcategoriesByMacro,
      validLocations,
      existingProductTypeKeys: Array.from(existingKeySet).sort((a, b) => a.localeCompare(b)),
      ...(activeTaxonomyNodes.length > 0
        ? { activeTaxonomyNodes, enforceActiveWhitelist: true }
        : {}),
    };

    try {
      const rawSuggestion = await suggestFn(suggestInput);
      if (rawSuggestion.source === 'motor_2a_fallback') {
        res.status(503).json({
          ok: false,
          error: {
            code: 'GEMINI_UNAVAILABLE',
            message: rawSuggestion.fallback_reason || 'Gemini IA indisponível no momento.',
          },
        });
        return;
      }

      if (rawSuggestion.out_of_scope === true) {
        res.json({
          ok: true,
          suggestion: rawSuggestion,
        });
        return;
      }

      // Se houver whitelist ativa em product_taxonomy, aplica validação estrita (nunca aceita chaves inventadas)
      if (activeTaxonomyNodes.length > 0) {
        const strictWhitelisted = validateGeminiSuggestionStrict(
          rawSuggestion as unknown as Record<string, unknown>,
          suggestInput,
          rawSuggestion.model || CURATION_GEMINI_MODEL,
        );
        const suggestion = strictWhitelisted ?? {
          categoria_macro: '',
          subcategoria: '',
          produto_generico: '',
          product_type_key: '',
          product_type_label: '',
          onde_guardamos_efetivo: '',
          ...(rawSuggestion.clean_display_name
            ? { clean_display_name: rawSuggestion.clean_display_name }
            : {}),
          out_of_scope: false,
          needs_review: true,
          confidence: rawSuggestion.confidence ?? 0,
          justificativa:
            rawSuggestion.justificativa ||
            'A IA não encontrou chave ativa correspondente em product_taxonomy; revise manualmente ou crie o nó oficial na aba Taxonomia Mestre.',
          model: rawSuggestion.model || CURATION_GEMINI_MODEL,
          source: 'gemini' as const,
        };
        res.json({
          ok: true,
          suggestion,
        });
        return;
      }

      // Garante saída canônica normalizada mesmo para sugestões individuais
      const normalized = normalizeCanonicalAiClassificationOutput(
        {
          categoria_macro: rawSuggestion.categoria_macro,
          subcategoria: rawSuggestion.subcategoria,
          produto_generico: rawSuggestion.produto_generico,
          product_type_key: rawSuggestion.product_type_key,
          product_type_label: rawSuggestion.product_type_label,
          onde_guardamos_efetivo: rawSuggestion.onde_guardamos_efetivo,
          justificativa: rawSuggestion.justificativa,
        },
        {
          subcategoriesByMacro,
          descricaoContext: suggestInput.descricao ?? suggestInput.nome ?? suggestInput.id,
        },
      );

      const suggestion = normalized
        ? {
            ...rawSuggestion,
            categoria_macro: normalized.categoria_macro,
            subcategoria: normalized.subcategoria,
            produto_generico: normalized.produto_generico,
            product_type_key: normalized.product_type_key,
            product_type_label: normalized.product_type_label,
            onde_guardamos_efetivo: normalized.onde_guardamos_efetivo,
            ...(normalized.justificativa ? { justificativa: normalized.justificativa } : {}),
          }
        : rawSuggestion;

      res.json({
        ok: true,
        suggestion,
      });
    } catch (error) {
      const statusCode =
        error instanceof CurationAiError && typeof error.statusCode === 'number' && error.statusCode >= 400
          ? error.statusCode
          : 503;
      const code =
        error instanceof CurationAiError && error.code ? error.code : 'GEMINI_UNAVAILABLE';
      const reason =
        error instanceof CurationAiError
          ? error.message
          : error instanceof Error && error.message.trim().length > 0
            ? error.message.trim()
            : 'Serviço de IA indisponível no momento.';

      res.status(statusCode).json({
        ok: false,
        error: {
          code,
          message: reason,
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1b. Sincronização Sob Demanda do Catálogo Global com Usuários
  // ---------------------------------------------------------------------------
  router.post('/catalog/sync-users', async (req: Request, res: Response) => {
    const parsed = CatalogSyncUsersPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para sincronização do catálogo com usuários.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'body',
            message: i.message,
          })),
        },
      });
      return;
    }

    const { catalog_ids, uid, dry_run, catalog_limit, user_limit } = parsed.data;
    try {
      let orphanAbsorption: AbsorbOrphanCatalogItemsResult | null = null;
      const isFullSync = !catalog_ids || catalog_ids.length === 0;
      if (!dry_run && isFullSync) {
        if (deps?.orphanAbsorptionExecutor) {
          orphanAbsorption = await deps.orphanAbsorptionExecutor();
        } else if (deps?.orphanAbsorptionStore) {
          orphanAbsorption = await absorbOrphanHistoricalItemsToCatalog(
            {
              dryRun: false,
              useAiClassification: true,
              reclassifyUnclassifiedExisting: true,
            },
            {
              store: deps.orphanAbsorptionStore,
              aiClassifier: deps.curationAiSuggester,
              envSource: deps.geminiEnv,
            },
          );
        } else if (!deps?.adapter && !deps?.propagationStore) {
          try {
            orphanAbsorption = await absorbOrphanHistoricalItemsToCatalog(
              {
                dryRun: false,
                useAiClassification: true,
                reclassifyUnclassifiedExisting: true,
              },
              {
                aiClassifier: deps?.curationAiSuggester,
                envSource: deps?.geminiEnv,
              },
            );
          } catch {
            // Falha isolada na absorção de órfãos não bloqueia a propagação do catálogo já existente
            orphanAbsorption = null;
          }
        }
      }

      const propagation = await propagateCatalogChangesToUsers({
        catalogIds: catalog_ids,
        uids: uid ? [uid] : undefined,
        dryRun: dry_run,
        catalogLimit: catalog_limit,
        userLimit: user_limit,
        store: propagationStore,
      });

      res.json({
        ok: true,
        orphan_absorption: orphanAbsorption,
        propagation,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1E. Backfill de `mapped_product_type_key` em `store_sku_index` (3 Camadas — Zero IA)
  // ---------------------------------------------------------------------------
  const registeredNetworkSlugs = getRegisteredNetworkSlugs() as [string, ...string[]];
  const StoreSkuTaxonomyBackfillPayloadSchema = z.object({
    dryRun: z.boolean().optional(),
    dry_run: z.boolean().optional(),
    reverifyExisting: z.boolean().optional(),
    reverify_existing: z.boolean().optional(),
    batchSize: z.coerce.number().int().min(1).max(400).optional(),
    batch_size: z.coerce.number().int().min(1).max(400).optional(),
    networks: z
      .array(z.enum(registeredNetworkSlugs))
      .min(1)
      .max(Math.max(10, registeredNetworkSlugs.length))
      .optional(),
  });

  router.post('/backfill-store-sku-taxonomy', async (req: Request, res: Response) => {
    const parsed = StoreSkuTaxonomyBackfillPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Payload inválido para backfill de store_sku_index.',
        },
      });
      return;
    }

    const dryRun = parsed.data.dryRun ?? parsed.data.dry_run ?? true;
    const reverifyExisting =
      parsed.data.reverifyExisting ?? parsed.data.reverify_existing ?? false;
    const batchSize = parsed.data.batchSize ?? parsed.data.batch_size ?? 400;

    try {
      const result = await runStoreSkuTaxonomyBackfill(
        {
          dryRun,
          reverifyExisting,
          batchSize,
          networks: parsed.data.networks as NonNullable<
            Parameters<typeof runStoreSkuTaxonomyBackfill>[0]
          >['networks'],
        },
        deps?.backfillStore ? { store: deps.backfillStore } : undefined,
      );

      res.json({
        ok: true,
        ...result,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1E-bis. Migração Declarativa da Taxonomia Canônica Fechada (~285 Nós)
  // ---------------------------------------------------------------------------
  const MigrateTaxonomy285PayloadSchema = z.object({
    dryRun: z.boolean().optional(),
    dry_run: z.boolean().optional(),
  });

  router.post('/migrate-taxonomy-285', async (req: Request, res: Response) => {
    const parsed = MigrateTaxonomy285PayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para migração da taxonomia 285.',
        },
      });
      return;
    }

    const dryRun = parsed.data.dryRun ?? parsed.data.dry_run ?? true;

    try {
      const result = await runTaxonomyMigration285(
        { dryRun },
        deps?.taxonomyMigration285Store
          ? { store: deps.taxonomyMigration285Store }
          : undefined,
      );
      res.json({
        ok: true,
        ...result,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1E-ter. Propagação em Cascata da Taxonomia (~285 Nós) para Catálogo Global e Usuários
  // ---------------------------------------------------------------------------
  const PropagateTaxonomyToUsersPayloadSchema = z.object({
    dryRun: z.boolean().optional(),
    dry_run: z.boolean().optional(),
    targetUserId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(SEGMENT_PATTERN, 'targetUserId deve conter apenas caracteres seguros.')
      .optional(),
    target_user_id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(SEGMENT_PATTERN, 'target_user_id deve conter apenas caracteres seguros.')
      .optional(),
    skipCatalogAudit: z.boolean().optional(),
    skip_catalog_audit: z.boolean().optional(),
    batchSize: z.number().int().min(1).max(400).optional(),
    batch_size: z.number().int().min(1).max(400).optional(),
  });

  router.post('/propagate-taxonomy-to-users', async (req: Request, res: Response) => {
    const parsed = PropagateTaxonomyToUsersPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para propagação da taxonomia aos usuários.',
        },
      });
      return;
    }

    const dryRun = parsed.data.dryRun ?? parsed.data.dry_run ?? true;
    const targetUserId = parsed.data.targetUserId ?? parsed.data.target_user_id ?? null;
    const skipCatalogAudit =
      parsed.data.skipCatalogAudit ?? parsed.data.skip_catalog_audit ?? false;
    const batchSize = parsed.data.batchSize ?? parsed.data.batch_size ?? 400;

    try {
      const result = await runTaxonomyCascadePropagation(
        {
          dryRun,
          targetUserId,
          skipCatalogAudit,
          batchSize,
        },
        deps?.taxonomyCascadePropagationStore || deps?.taxonomyCascadeRecalculateUser
          ? {
              store: deps?.taxonomyCascadePropagationStore,
              recalculateUser: deps?.taxonomyCascadeRecalculateUser,
            }
          : undefined,
      );

      res.json({
        ok: true,
        ...result,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 1F. De-Para Determinístico de Gôndolas (`store_category_trees` ↔ `product_taxonomy` — Zero IA)
  // ---------------------------------------------------------------------------
  const StoreAisleAutoDeParaPayloadSchema = z.object({
    dryRun: z.boolean().optional(),
    dry_run: z.boolean().optional(),
    networks: z
      .array(z.enum(registeredNetworkSlugs))
      .min(1)
      .max(Math.max(10, registeredNetworkSlugs.length))
      .optional(),
  });

  router.post('/store-trees/auto-map-aisles', async (req: Request, res: Response) => {
    const parsed = StoreAisleAutoDeParaPayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Payload inválido para o De-Para Determinístico de Gôndolas.',
        },
      });
      return;
    }

    const dryRun = parsed.data.dryRun ?? parsed.data.dry_run ?? true;

    try {
      const result = await runStoreAisleAutoDePara(
        {
          dryRun,
          networks: parsed.data.networks as NonNullable<
            Parameters<typeof runStoreAisleAutoDePara>[0]
          >['networks'],
        },
        deps?.aisleDeParaStore ? { store: deps.aisleDeParaStore } : undefined,
      );

      res.json({
        ok: true,
        ...result,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Enriquecimento & API Bluesoft Cosmos (Pesáveis -> Cache -> OFF -> Bluesoft)
  // ---------------------------------------------------------------------------
  router.get('/enrichment/status', (_req: Request, res: Response) => {
    const bluesoftConfigured = getConfiguredBluesoftToken(deps?.bluesoftToken) !== null;
    const geminiStatus = getGeminiServerStatus(deps?.geminiEnv);
    res.json({
      ok: true,
      bluesoft_configured: bluesoftConfigured,
      status_label: bluesoftConfigured ? 'Configurado no servidor' : 'Token não configurado',
      catalog_collection: 'global_products_catalog',
      max_batch_limit: MAX_BLUESOFT_BATCH_LIMIT,
      cache_entries: bluesoftCache.size,
      economy: { ...economyStats },
      gemini: geminiStatus,
    });
  });

  router.post('/enrichment/ping', async (_req: Request, res: Response) => {
    const token = getConfiguredBluesoftToken(deps?.bluesoftToken) ?? undefined;
    const ping = await pingBluesoftApi({
      token,
      fetchFn: deps?.bluesoftFetchFn,
    });
    const status = ping.ok
      ? 200
      : ping.status === 'token_not_configured'
        ? 503
        : ping.status === 'rate_limited'
          ? 429
          : 502;

    res.status(status).json(ping);
  });

  router.post('/enrichment/ean', async (req: Request, res: Response) => {
    const parsed = BluesoftSingleEanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Informe um EAN válido (8 a 14 dígitos numéricos).',
        },
      });
      return;
    }

    const validEan = normalizeAndValidateEan(parsed.data.ean);
    if (!validEan) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_EAN',
          message: 'EAN inválido. Informe um GTIN numérico de 8, 12, 13 ou 14 dígitos.',
        },
      });
      return;
    }

    // 1) Trava de pesáveis / balança (0 chamadas externas)
    const weighableCheck = isWeighableScaleCandidate({
      ean: validEan,
      descricao: parsed.data.descricao,
      unidade: parsed.data.unidade_raw,
    });
    if (weighableCheck.isWeighable) {
      economyStats.weighables_skipped += 1;
      res.json({
        ok: true,
        status: 'skipped_weighable',
        source: 'none',
        ean: validEan,
        persisted: false,
        message: weighableCheck.reason,
        economy: { ...economyStats },
      });
      return;
    }

    // 2) Cache persistido no catálogo antes de gastar cota
    if (!parsed.data.skip_cache && !bluesoftCache.has(validEan)) {
      try {
        const existingDoc = await adapter.getCollectionDoc('global_products_catalog', validEan);
        if (existingDoc && existingDoc.bluesoft_enriched === true) {
          economyStats.cache_or_off_saved += 1;
          res.json({
            ok: true,
            status: 'cache_hit',
            source: 'catalog_cache',
            ean: validEan,
            persisted: false,
            message:
              'EAN já enriquecido no global_products_catalog (cota Bluesoft preservada).',
            economy: { ...economyStats },
            product: {
              ean: validEan,
              descricao: readStringField(existingDoc, [
                'bluesoft_description',
                'display_name',
                'descricao',
              ]),
              marca: typeof existingDoc.marca === 'string' ? existingDoc.marca : null,
              ncm_code: typeof existingDoc.ncm_code === 'string' ? existingDoc.ncm_code : null,
              ncm_description:
                typeof existingDoc.ncm_description === 'string'
                  ? existingDoc.ncm_description
                  : null,
              peso_liquido_g:
                typeof existingDoc.peso_liquido_g === 'number'
                  ? existingDoc.peso_liquido_g
                  : null,
              embalagem_texto:
                typeof existingDoc.embalagem_texto === 'string'
                  ? existingDoc.embalagem_texto
                  : null,
              unidade_efetiva:
                typeof existingDoc.unidade_efetiva === 'string'
                  ? existingDoc.unidade_efetiva
                  : 'UN',
              trava_unidade_fixa_aplicada: existingDoc.trava_unidade_fixa_aplicada !== false,
              enriched_at:
                typeof existingDoc.bluesoft_enriched_at === 'string'
                  ? existingDoc.bluesoft_enriched_at
                  : null,
            },
          });
          return;
        }
      } catch {
        // Segue cascata se catálogo não estiver acessível no preview
      }
    }

    const token = getConfiguredBluesoftToken(deps?.bluesoftToken) ?? undefined;
    const lookup = await lookupBluesoftEan({
      ean: validEan,
      descricao: parsed.data.descricao,
      unidade: parsed.data.unidade_raw,
      token,
      fetchFn: deps?.bluesoftFetchFn,
      openFoodFactsFetchFn: deps?.openFoodFactsFetchFn ?? deps?.bluesoftFetchFn,
      useOpenFoodFacts: true,
      cache: bluesoftCache,
      skipCache: parsed.data.skip_cache,
    });

    if (lookup.status === 'skipped_weighable') {
      economyStats.weighables_skipped += 1;
    } else if (lookup.source === 'memory_cache' || lookup.source === 'open_food_facts') {
      economyStats.cache_or_off_saved += 1;
    } else if (lookup.source === 'bluesoft_api') {
      economyStats.bluesoft_calls += 1;
    }

    if (!lookup.ok || !lookup.product) {
      const httpStatus =
        lookup.status === 'token_not_configured'
          ? 503
          : lookup.status === 'not_found'
            ? 404
            : lookup.status === 'rate_limited'
              ? 429
              : 502;

      res.status(httpStatus).json({
        ok: false,
        status: lookup.status,
        ean: validEan,
        economy: { ...economyStats },
        error: {
          code: lookup.status.toUpperCase(),
          message: lookup.message,
        },
      });
      return;
    }

    let persisted = false;
    let persistWarning: string | undefined;
    let propagation: CatalogPropagationSummary | undefined;
    if (parsed.data.persist_to_catalog) {
      try {
        await adapter.mergeDocumentInTransaction(
          'global_products_catalog',
          validEan,
          (existing) =>
            serializeCanonicalGlobalCatalogPatch(
              buildCatalogEnrichmentPatch({
                existing,
                product: lookup.product!,
              }),
              {
                existing,
                docId: validEan,
                preserveManualOverride: true,
              },
            ),
        );
        persisted = true;
        try {
          propagation = await propagateCatalogChangesToUsers({
            catalogIds: [validEan],
            dryRun: false,
            store: propagationStore,
          });
        } catch {
          // Propagação secundária não bloqueia retorno do enriquecimento já gravado
        }
      } catch (error) {
        persistWarning = classifySafeError(error);
      }
    }

    res.json({
      ok: true,
      status: lookup.status,
      source: lookup.source,
      ean: validEan,
      persisted,
      persist_warning: persistWarning,
      message: lookup.message,
      economy: { ...economyStats },
      product: lookup.product,
      ...(propagation ? { propagation } : {}),
    });
  });

  router.post('/enrichment/batch', async (req: Request, res: Response) => {
    const parsed = BluesoftBatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Parâmetros inválidos para lote Bluesoft (limit entre 1 e ${MAX_BLUESOFT_BATCH_LIMIT}).`,
        },
      });
      return;
    }

    const token = getConfiguredBluesoftToken(deps?.bluesoftToken) ?? undefined;

    try {
      const scanLimit = Math.min(parsed.data.limit * 5, 200);
      const candidates = (await adapter.listCollectionDocs(
        'global_products_catalog',
        scanLimit,
      )) as CatalogCandidateDoc[];

      const updatedEnrichedIds: string[] = [];
      const summary = await runBluesoftBatchEnrichment({
        candidates,
        limit: parsed.data.limit,
        dryRun: parsed.data.dry_run,
        force: parsed.data.force,
        token,
        fetchFn: deps?.bluesoftFetchFn,
        openFoodFactsFetchFn: deps?.openFoodFactsFetchFn ?? deps?.bluesoftFetchFn,
        useOpenFoodFacts: true,
        cache: bluesoftCache,
        persistPatch: async (docId, patch) => {
          await adapter.mergeDocumentInTransaction('global_products_catalog', docId, (existing) =>
            serializeCanonicalGlobalCatalogPatch(patch, {
              existing,
              docId,
              preserveManualOverride: true,
            }),
          );
          updatedEnrichedIds.push(docId);
        },
      });

      let propagation: CatalogPropagationSummary | undefined;
      if (!parsed.data.dry_run && updatedEnrichedIds.length > 0) {
        try {
          propagation = await propagateCatalogChangesToUsers({
            catalogIds: updatedEnrichedIds,
            dryRun: false,
            store: propagationStore,
          });
        } catch {
          // Propagação secundária não bloqueia retorno do lote enriquecido
        }
      }

      economyStats.weighables_skipped += summary.skipped_weighable;
      economyStats.cache_or_off_saved += summary.cache_hits + summary.off_hits;
      economyStats.bluesoft_calls += summary.bluesoft_calls;

      res.json({
        ok: true,
        summary,
        economy: { ...economyStats },
        ...(propagation ? { propagation } : {}),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Taxonomia Mestre (`master_taxonomy`)
  // ---------------------------------------------------------------------------
  router.get('/master-taxonomy', async (_req: Request, res: Response) => {
    try {
      const configDoc = await adapter.getCollectionDoc('master_taxonomy', 'config');
      if (!configDoc) {
        const docs = await adapter.listCollectionDocs('master_taxonomy', 10);
        const fallbackDoc = docs[0] ?? null;
        if (!fallbackDoc) {
          const defaultPayload: MasterTaxonomyConfig = {
            locais_canonicos: [...DEFAULT_CANONICAL_LOCATIONS],
            subcategorias_funcionais: [],
            ncm_permitidos: [],
            ncm_bloqueados: [],
            updated_at: null,
            exists: false,
          };
          res.json({ ok: true, config: defaultPayload });
          return;
        }
        const locais = Array.isArray(fallbackDoc.locais_canonicos)
          ? fallbackDoc.locais_canonicos.map(String)
          : [...DEFAULT_CANONICAL_LOCATIONS];
        res.json({
          ok: true,
          config: {
            locais_canonicos: locais,
            subcategorias_funcionais: Array.isArray(fallbackDoc.subcategorias_funcionais)
              ? fallbackDoc.subcategorias_funcionais
              : [],
            ncm_permitidos: Array.isArray(fallbackDoc.ncm_permitidos)
              ? fallbackDoc.ncm_permitidos.map(String)
              : [],
            ncm_bloqueados: Array.isArray(fallbackDoc.ncm_bloqueados)
              ? fallbackDoc.ncm_bloqueados.map(String)
              : [],
            updated_at: typeof fallbackDoc.updated_at === 'string' ? fallbackDoc.updated_at : null,
            exists: true,
          },
        });
        return;
      }

      res.json({
        ok: true,
        config: {
          locais_canonicos: Array.isArray(configDoc.locais_canonicos)
            ? configDoc.locais_canonicos.map(String)
            : [...DEFAULT_CANONICAL_LOCATIONS],
          subcategorias_funcionais: Array.isArray(configDoc.subcategorias_funcionais)
            ? configDoc.subcategorias_funcionais
            : [],
          ncm_permitidos: Array.isArray(configDoc.ncm_permitidos)
            ? configDoc.ncm_permitidos.map(String)
            : [],
          ncm_bloqueados: Array.isArray(configDoc.ncm_bloqueados)
            ? configDoc.ncm_bloqueados.map(String)
            : [],
          updated_at: typeof configDoc.updated_at === 'string' ? configDoc.updated_at : null,
          exists: true,
        },
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.put('/master-taxonomy', async (req: Request, res: Response) => {
    const parsed = MasterTaxonomyPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ?? 'Dados inválidos para master_taxonomy.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'body',
            message: i.message,
          })),
        },
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const normalizedPayload = {
      locais_canonicos: Array.from(new Set(parsed.data.locais_canonicos)),
      subcategorias_funcionais: parsed.data.subcategorias_funcionais,
      ncm_permitidos: Array.from(new Set(parsed.data.ncm_permitidos)).sort(),
      ncm_bloqueados: Array.from(new Set(parsed.data.ncm_bloqueados)).sort(),
      updated_at: nowIso,
    };

    try {
      await adapter.mergeDocumentInTransaction('master_taxonomy', 'config', () => normalizedPayload);
      res.json({
        ok: true,
        config: {
          ...normalizedPayload,
          exists: true,
        },
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Perfis & Permissões RBAC (`app_roles_permissions` e `admin_users`)
  // ---------------------------------------------------------------------------
  router.get('/rbac/roles', async (_req: Request, res: Response) => {
    try {
      const docs = await adapter.listCollectionDocs('app_roles_permissions', 50);
      const docMap = new Map(docs.map((d) => [d.id, d]));

      const roles: RbacRoleConfig[] = DEFAULT_RBAC_ROLES.map((base) => {
        const stored = docMap.get(base.role);
        if (!stored) {
          return { ...base, updated_at: null };
        }
        const storedPerms =
          stored.permissions && typeof stored.permissions === 'object'
            ? (stored.permissions as Record<string, unknown>)
            : {};
        const mergedPerms: Record<string, boolean> = { ...base.permissions };
        for (const [k, v] of Object.entries(storedPerms)) {
          if (typeof v === 'boolean' && /^[a-zA-Z0-9_]+$/.test(k)) {
            mergedPerms[k] = v;
          }
        }
        return {
          role: base.role,
          label: typeof stored.label === 'string' && stored.label.trim() ? stored.label.trim() : base.label,
          description:
            typeof stored.description === 'string' ? stored.description : base.description,
          permissions: mergedPerms,
          updated_at: typeof stored.updated_at === 'string' ? stored.updated_at : null,
        };
      });

      res.json({ ok: true, roles });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.put('/rbac/roles/:role', async (req: Request, res: Response) => {
    const paramParsed = RbacRoleParamSchema.safeParse(req.params);
    if (!paramParsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_ROLE',
          message: `Perfil inválido. Use um dos perfis permitidos: ${RBAC_ROLES.join(', ')}.`,
        },
      });
      return;
    }

    const bodyParsed = RbacRoleUpdatePayloadSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Payload inválido para atualização de permissões do perfil.',
        },
      });
      return;
    }

    const { role } = paramParsed.data;
    const nowIso = new Date().toISOString();

    try {
      const updated = await adapter.mergeDocumentInTransaction(
        'app_roles_permissions',
        role,
        () => ({
          role,
          label: bodyParsed.data.label,
          description: bodyParsed.data.description,
          permissions: bodyParsed.data.permissions,
          updated_at: nowIso,
        }),
      );

      res.json({
        ok: true,
        role: {
          role,
          label: updated.label,
          description: updated.description,
          permissions: updated.permissions,
          updated_at: nowIso,
        },
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.get('/rbac/user-roles', async (_req: Request, res: Response) => {
    try {
      const primaryDocs = await adapter.listCollectionDocs('admin_users', 200);

      const toAssignment = (doc: Record<string, unknown> & { id: string }): UserRoleAssignment => {
        const rawRole = readStringField(doc, ['role', 'perfil']);
        const role: RbacRoleId = (RBAC_ROLES as ReadonlyArray<string>).includes(rawRole)
          ? (rawRole as RbacRoleId)
          : 'standard_user';
        return {
          uid: readStringField(doc, ['uid']) || doc.id,
          email: readStringField(doc, ['email', 'user_email']).toLowerCase(),
          role,
          display_name: readStringField(doc, ['display_name', 'displayName', 'nome']) || undefined,
          updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : null,
        };
      };

      const assignments: UserRoleAssignment[] = [];
      for (const doc of primaryDocs) {
        if (doc.active === false) continue;
        assignments.push(toAssignment(doc));
      }

      res.json({ ok: true, collection: 'admin_users', total: assignments.length, assignments });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.put('/rbac/user-roles', async (req: Request, res: Response) => {
    const parsed = UserRoleUpsertPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ?? 'Informe UID, e-mail válido e perfil RBAC.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'body',
            message: i.message,
          })),
        },
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const { uid, email, role, display_name } = parsed.data;
    const emailLower = email.toLowerCase();

    try {
      await adapter.mergeDocumentInTransaction('admin_users', uid, () => ({
        uid,
        email: emailLower,
        role,
        active: true,
        ...(display_name ? { display_name } : {}),
        updated_at: nowIso,
      }));

      res.json({
        ok: true,
        collection: 'admin_users',
        assignment: {
          uid,
          email: emailLower,
          role,
          display_name,
          updated_at: nowIso,
        },
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.delete('/rbac/user-roles/:uid', async (req: Request, res: Response) => {
    const uid = typeof req.params.uid === 'string' ? req.params.uid.trim() : '';
    if (!SEGMENT_PATTERN.test(uid)) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_UID', message: 'UID inválido.' },
      });
      return;
    }

    try {
      if (adapter.deleteCollectionDoc) {
        await adapter.deleteCollectionDoc('admin_users', uid);
      }
      res.json({ ok: true, collection: 'admin_users', deleted_uid: uid });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Auditoria Administrativa (`recompra_admin_compras` e `recompra_admin_itens`)
  // ---------------------------------------------------------------------------
  router.get('/audit', async (req: Request, res: Response) => {
    const parsed = AuditListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para fila de auditoria.',
        },
      });
      return;
    }

    const { queue, status, limit } = parsed.data;
    try {
      const docs = await adapter.listCollectionDocs(queue, limit);
      const mapped = docs.map((doc) => normalizeAuditQueueItem(queue, doc));
      const pendingCount = mapped.filter((item) => item.audit_status === 'pending').length;
      const resolvedCount = mapped.length - pendingCount;

      const items =
        status === 'pending'
          ? mapped.filter((item) => item.audit_status === 'pending')
          : status === 'resolved'
            ? mapped.filter((item) => item.audit_status !== 'pending')
            : mapped;

      res.json({
        ok: true,
        queue,
        total: mapped.length,
        pending_count: pendingCount,
        resolved_count: resolvedCount,
        items,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  router.patch('/audit/resolve', async (req: Request, res: Response) => {
    const parsed = AuditResolvePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Payload inválido para atualização de auditoria.',
        },
      });
      return;
    }

    const { collection, doc_id: docId, status, note } = parsed.data;
    const nowIso = new Date().toISOString();

    try {
      const updated = await adapter.mergeDocumentInTransaction(collection, docId, () => ({
        audit_status: status,
        reviewed: status !== 'pending',
        resolvido: status === 'resolved',
        ...(note !== undefined ? { audit_note: note } : {}),
        reviewed_at: status === 'pending' ? null : nowIso,
        updated_at: nowIso,
      }));

      res.json({
        ok: true,
        collection,
        doc_id: docId,
        item: normalizeAuditQueueItem(collection, updated),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Limpeza Paginada de Tabela do Database Explorer (WriteBatch <= 450)
  //    NUNCA afeta `admin_users` ou coleções de governança RBAC/taxonomia mestre.
  // ---------------------------------------------------------------------------
  router.post('/explorer/purge-table', async (req: Request, res: Response) => {
    const rawTable =
      req.body && typeof req.body === 'object'
        ? String((req.body as Record<string, unknown>).table ?? '').trim()
        : '';

    if (
      rawTable === 'admin_users' ||
      rawTable.includes('admin_users') ||
      PROTECTED_COLLECTION_NAMES.has(rawTable)
    ) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'PROTECTED_COLLECTION',
          message: 'A coleção admin_users é protegida e nunca pode ser excluída por esta ação.',
        },
      });
      return;
    }

    const parsed = ExplorerPurgeTablePayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_TABLE',
          message:
            parsed.error.issues[0]?.message ??
            'Tabela inválida ou não permitida para exclusão no Database Explorer.',
        },
      });
      return;
    }

    const { table, uid } = parsed.data;

    try {
      const targetPaths: string[] = [];

      if (table === 'catalog_master') {
        targetPaths.push('global_products_catalog');
      } else if (table === 'economizar_cache') {
        targetPaths.push('store_sku_index');
      } else {
        const subcollectionName =
          table === 'itens_expandidos'
            ? 'itens_expandidos'
            : table === 'compras_lidas'
              ? 'compras'
              : 'preferencias_itens';

        if (uid) {
          targetPaths.push(`users/${uid}/${subcollectionName}`);
        } else {
          const activeUids = adapter.discoverActiveUserIds
            ? await adapter.discoverActiveUserIds()
            : (await adapter.listCollectionDocs('users', 500)).map((u) => u.id);
          for (const discoveredUid of activeUids) {
            if (SEGMENT_PATTERN.test(discoveredUid)) {
              targetPaths.push(`users/${discoveredUid}/${subcollectionName}`);
            }
          }
        }
      }

      const uniqueValidatedPaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const rawPath of targetPaths) {
        const validPath = validateCollectionPath(rawPath);
        const segments = validPath.split('/');
        if (segments.some((seg) => PROTECTED_COLLECTION_NAMES.has(seg))) {
          res.status(400).json({
            ok: false,
            error: {
              code: 'PROTECTED_COLLECTION',
              message: 'Operação bloqueada: coleção protegida não pode ser excluída.',
            },
          });
          return;
        }
        if (!seenPaths.has(validPath)) {
          seenPaths.add(validPath);
          uniqueValidatedPaths.push(validPath);
        }
      }

      let deletedCount = 0;
      let batchesCommitted = 0;

      for (const collectionPath of uniqueValidatedPaths) {
        if (adapter.purgeCollectionInBatches) {
          const stats = await adapter.purgeCollectionInBatches(
            collectionPath,
            EXPLORER_PURGE_BATCH_SIZE,
          );
          deletedCount += stats.deletedCount;
          batchesCommitted += stats.batchesCommitted;
        } else if (adapter.deleteCollectionDoc) {
          // Fallback paginado para adapters de teste sem purgeCollectionInBatches
          let safetyRounds = 0;
          while (safetyRounds < 1000) {
            safetyRounds += 1;
            const page = await adapter.listCollectionDocs(
              collectionPath,
              EXPLORER_PURGE_BATCH_SIZE,
            );
            if (page.length === 0) break;
            for (const doc of page) {
              await adapter.deleteCollectionDoc(collectionPath, doc.id);
            }
            deletedCount += page.length;
            batchesCommitted += 1;
            if (page.length < EXPLORER_PURGE_BATCH_SIZE) break;
          }
        }
      }

      res.json({
        ok: true,
        table,
        deleted_count: deletedCount,
        batches_committed: batchesCommitted,
        affected_collections: uniqueValidatedPaths,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeError(error),
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 7. Reprocessamento Administrativo de NFC-e SP via API Infosimples
  //    Atualiza emitente/EAN/NCM/descontos em users/{uid}/compras/{compraId},
  //    propaga GTINs descobertos ao catálogo global e enfileira reconciliação
  //    Zero-Touch (unificação sku_* -> <gtin>, itens_expandidos e metricas_previsoes).
  // ---------------------------------------------------------------------------
  const ReprocessSefazNfcePayloadSchema = z.object({
    uid: z
      .string()
      .trim()
      .min(1, 'uid é obrigatório.')
      .max(128)
      .regex(SEGMENT_PATTERN, 'UID de usuário inválido.'),
    compra_id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(SEGMENT_PATTERN, 'compra_id inválido.')
      .optional(),
    only_incomplete: z.boolean().default(true),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    dry_run: z.boolean().default(false),
    drain_immediate: z.boolean().optional(),
  });

  router.post('/purchases/reprocess-sefaz-nfce', async (req: Request, res: Response) => {
    const startedAtMs = Date.now();
    const parsed = ReprocessSefazNfcePayloadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ??
            'Parâmetros inválidos para POST /api/admin/purchases/reprocess-sefaz-nfce.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.') || 'body',
            message: issue.message,
          })),
        },
      });
      return;
    }

    const {
      uid,
      compra_id: targetCompraId,
      only_incomplete: onlyIncomplete,
      limit,
      dry_run: dryRun,
      drain_immediate: drainImmediateRequested,
    } = parsed.data;
    const infosimplesEnvSource = deps?.infosimplesEnv ?? process.env;
    const infosimplesFetcher =
      deps?.fetchInfosimples ??
      ((key: string, opts?: FetchInfosimplesSefazSpOptions) =>
        fetchSefazSpNfceViaInfosimples(key, opts));

    if (
      !dryRun &&
      !deps?.fetchInfosimples &&
      !(infosimplesEnvSource.INFOSIMPLES_TOKEN ?? '').trim()
    ) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'INFOSIMPLES_NOT_CONFIGURED',
          message:
            'INFOSIMPLES_TOKEN não está configurado nas variáveis de ambiente do servidor.',
        },
      });
      return;
    }

    try {
      const purchasesCollectionPath = validateCollectionPath(`users/${uid}/compras`);
      let purchaseDocs: Array<Record<string, unknown> & { id: string }> = [];

      if (targetCompraId) {
        const single = await adapter.getCollectionDoc(purchasesCollectionPath, targetCompraId);
        if (!single) {
          res.status(404).json({
            ok: false,
            error: {
              code: 'PURCHASE_NOT_FOUND',
              message: `Compra ${targetCompraId} não encontrada em ${purchasesCollectionPath}.`,
            },
          });
          return;
        }
        purchaseDocs = [single];
      } else {
        purchaseDocs = await adapter.listCollectionDocs(
          purchasesCollectionPath,
          Math.max(limit * 5, 200),
        );
      }

      let skippedNonSpNfce = 0;
      let skippedComplete = 0;
      const eligible: Array<{
        doc: Record<string, unknown> & { id: string };
        accessKey44: string;
        reasons: string[];
      }> = [];

      for (const doc of purchaseDocs) {
        const assessment = assessPurchaseIncompletenessForInfosimples(doc);
        if (!assessment.isSpNfce || !assessment.accessKey44) {
          skippedNonSpNfce += 1;
          continue;
        }
        if (onlyIncomplete && !assessment.isIncompleteForReprocess) {
          skippedComplete += 1;
          continue;
        }
        eligible.push({
          doc,
          accessKey44: assessment.accessKey44,
          reasons: assessment.reasons,
        });
      }

      const batch = eligible.slice(0, limit);
      const nowIso = new Date().toISOString();

      // Carrega índice atual do global_products_catalog para associar e promover `sku_*` -> `<gtin>`
      const catalogDocs = dryRun
        ? []
        : await adapter.listCollectionDocs('global_products_catalog', 2000).catch(() => []);
      const catalogById = new Map<string, Record<string, unknown> & { id: string }>();
      const catalogIdByGtin = new Map<string, string>();
      const catalogIdByCompact = new Map<string, string>();
      const catalogIdByStoreAlias = new Map<string, string>();

      const indexCatalogDoc = (doc: Record<string, unknown> & { id: string }) => {
        catalogById.set(doc.id, doc);
        const gtin = extractStrictDeduplicationGtin(doc);
        if (gtin) {
          catalogIdByGtin.set(gtin, doc.id);
        }
        const compact = resolveCatalogCompactDescriptionKey(doc);
        if (compact && !catalogIdByCompact.has(compact)) {
          catalogIdByCompact.set(compact, doc.id);
        }
        const storeAliases = Array.isArray(doc.store_aliases) ? doc.store_aliases : [];
        for (const alias of storeAliases) {
          if (typeof alias === 'string' && alias.trim().length > 0) {
            catalogIdByStoreAlias.set(alias.trim().toLowerCase(), doc.id);
          }
        }
      };
      for (const doc of catalogDocs) {
        indexCatalogDoc(doc);
      }

      let receiptsProcessed = 0;
      let receiptsSucceeded = 0;
      let receiptsFailed = 0;
      let emittersUpdated = 0;
      let itemsEnriched = 0;
      let gtinsDiscovered = 0;
      let catalogDocsTouched = 0;
      const dirtyCatalogIds = new Set<string>();
      const details: Array<{
        compra_id: string;
        access_key: string;
        status: 'reprocessed' | 'dry_run_eligible' | 'failed';
        reasons: string[];
        emitter_before: string | null;
        emitter_after: string | null;
        items_enriched: number;
        items_created: number;
        gtins_discovered: number;
        error: string | null;
      }> = [];

      for (const target of batch) {
        const { doc, accessKey44, reasons } = target;
        const compraId = doc.id;
        const emitterBefore =
          readStringField(doc, [
            'estabelecimento',
            'nome_fantasia',
            'supermercado',
            'mercado',
            'store_name',
            'razao_social',
          ]) || null;

        if (dryRun) {
          details.push({
            compra_id: compraId,
            access_key: accessKey44,
            status: 'dry_run_eligible',
            reasons,
            emitter_before: emitterBefore,
            emitter_after: null,
            items_enriched: 0,
            items_created: 0,
            gtins_discovered: 0,
            error: null,
          });
          continue;
        }

        receiptsProcessed += 1;
        const infoRes = await infosimplesFetcher(accessKey44, {
          envSource: infosimplesEnvSource,
        });

        if (!infoRes.ok) {
          receiptsFailed += 1;
          details.push({
            compra_id: compraId,
            access_key: accessKey44,
            status: 'failed',
            reasons,
            emitter_before: emitterBefore,
            emitter_after: null,
            items_enriched: 0,
            items_created: 0,
            gtins_discovered: 0,
            error: infoRes.error ?? infoRes.codeMessage ?? 'Falha ao consultar API Infosimples.',
          });
          continue;
        }

        const itemsFieldName = Array.isArray(doc.itens)
          ? 'itens'
          : Array.isArray(doc.items)
            ? 'items'
            : 'itens';
        const existingItems = Array.isArray(doc[itemsFieldName])
          ? (doc[itemsFieldName] as unknown[]).filter(
              (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'),
            )
          : [];

        const beforeGtinByIdx = existingItems.map((it) => extractStrictDeduplicationGtin(it));
        const merged = mergeSefazDetailedItemsIntoPurchaseItems(existingItems, infoRes.items);

        let receiptGtinsDiscovered = 0;
        for (let i = 0; i < merged.items.length; i += 1) {
          const item = merged.items[i]!;
          const afterGtin = extractStrictDeduplicationGtin(item);
          const beforeGtin = beforeGtinByIdx[i] ?? null;
          if (afterGtin && !beforeGtin) {
            receiptGtinsDiscovered += 1;
          }
        }

        const purchasePatch: Record<string, unknown> = {
          [itemsFieldName]: merged.items,
          chave_acesso: accessKey44,
          sefaz_fiscal_source: 'infosimples',
          sefaz_details_reprocessed_at: nowIso,
          core_ingestion_signature: null,
          updated_at: nowIso,
        };

        let emitterAfter = emitterBefore;
        const emitter = infoRes.emitter;
        const resolvedCnpj =
          emitter?.cnpj ??
          normalizeCleanCnpj(
            readStringField(doc, ['cnpj_emissor', 'cnpjEmissor', 'cnpj', 'store_cnpj']),
          );
        if (emitter) {
          const friendlyResolution = resolveFriendlyEmitterName({
            currentName: emitterBefore,
            nomeFantasia: emitter.nomeFantasia,
            razaoSocial: emitter.razaoSocial ?? emitter.displayName,
          });
          if (
            friendlyResolution.shouldReplaceCurrent &&
            friendlyResolution.displayName &&
            !isGenericStorePlaceholder(friendlyResolution.displayName)
          ) {
            const normalizedMarket =
              normalizarSupermercado(friendlyResolution.displayName) ||
              friendlyResolution.displayName;
            purchasePatch.estabelecimento = normalizedMarket;
            purchasePatch.mercado = normalizedMarket;
            purchasePatch.supermercado = normalizedMarket;
            purchasePatch.rede = normalizedMarket;
            const rawOriginalEmitter =
              emitter.razaoSocial ?? emitter.nomeFantasia ?? emitter.displayName;
            if (rawOriginalEmitter && normalizedMarket !== rawOriginalEmitter) {
              purchasePatch.estabelecimento_original = rawOriginalEmitter;
            }
            emitterAfter = normalizedMarket;
            emittersUpdated += 1;
          }
          if (emitter.nomeFantasia) {
            purchasePatch.nome_fantasia = emitter.nomeFantasia;
          }
          if (emitter.razaoSocial) {
            purchasePatch.razao_social = emitter.razaoSocial;
          }
          if (emitter.cnpj) {
            purchasePatch.cnpj_emissor = emitter.cnpj;
          }
          if (emitter.endereco || emitter.municipio || emitter.uf) {
            const parts = [
              emitter.endereco,
              emitter.bairro,
              emitter.municipio && emitter.uf
                ? `${emitter.municipio}/${emitter.uf}`
                : emitter.municipio || emitter.uf,
            ].filter((part): part is string => Boolean(part));
            if (parts.length > 0) {
              purchasePatch.emitente_endereco = parts.join(' - ');
            }
          }
        }

        if (infoRes.receipt) {
          if (
            infoRes.receipt.dataEmissao &&
            !readStringField(doc, ['data_emissao', 'data', 'dataCompra', 'date'])
          ) {
            purchasePatch.data_emissao = infoRes.receipt.dataEmissao;
          }
          if (
            infoRes.receipt.valorTotal !== null &&
            (doc.valor_total === undefined || doc.valor_total === null)
          ) {
            purchasePatch.valor_total = infoRes.receipt.valorTotal;
          }
          if (infoRes.receipt.valorDescontos !== null) {
            purchasePatch.valor_descontos = infoRes.receipt.valorDescontos;
          }
        }

        await adapter.mergeDocumentInTransaction(purchasesCollectionPath, compraId, () => purchasePatch);

        // Atualiza `global_products_catalog` preservando `manual_override: true` e `gpc`,
        // garantindo que novos GTINs descobertos fiquem prontos para unificação Zero-Touch (`sku_*` -> `<gtin>`).
        for (const item of merged.items) {
          if (item.manual_override === true) continue;
          const descRaw = readStringField(item, [
            'descricaoOriginal',
            'descricao_original',
            'descricao_raw',
            'descricao',
            'nome',
          ]);
          const itemNcm = readStringField(item, ['ncm', 'NCM', 'codigo_ncm']) || null;
          if (!descRaw || isDiscardableCheckoutBagItem({ descricao: descRaw, ncm: itemNcm ?? undefined })) {
            continue;
          }

          const itemGtin = extractStrictDeduplicationGtin(item);
          const itemCest = readStringField(item, ['cest', 'CEST']) || null;
          const itemCfop = readStringField(item, ['cfop', 'CFOP']) || null;
          const itemCProd =
            readStringField(item, ['cProd', 'codigoProduto', 'codigo_loja', 'codigo_interno_loja']) ||
            null;
          const compactKey = normalizeCompactDescription(descRaw);
          const itemStoreAlias =
            resolvedCnpj && itemCProd ? buildStoreAlias(resolvedCnpj, itemCProd) : null;

          const refDocId =
            readStringField(item, ['catalog_product_id', 'sku_id', 'catalog_id']) || null;
          let matchedDocId: string | null = null;
          if (refDocId && catalogById.has(refDocId)) {
            matchedDocId = refDocId;
          } else if (itemGtin && catalogIdByGtin.has(itemGtin)) {
            matchedDocId = catalogIdByGtin.get(itemGtin) ?? null;
          } else if (compactKey && catalogIdByCompact.has(compactKey)) {
            matchedDocId = catalogIdByCompact.get(compactKey) ?? null;
          } else if (itemStoreAlias && catalogIdByStoreAlias.has(itemStoreAlias.toLowerCase())) {
            matchedDocId = catalogIdByStoreAlias.get(itemStoreAlias.toLowerCase()) ?? null;
          }
          const matchedDoc = matchedDocId ? catalogById.get(matchedDocId) ?? null : null;

          const fiscalPatchBase: Record<string, unknown> = {
            ...(itemNcm ? { ncm: itemNcm } : {}),
            ...(itemCest ? { cest: itemCest } : {}),
            ...(itemCfop ? { cfop: itemCfop } : {}),
            ...(itemCProd ? { cProd: itemCProd, codigo_interno_loja: itemCProd } : {}),
            ...(typeof item.vProd === 'number' && typeof item.preco_liquido === 'number'
              ? {
                  ultimo_v_prod: item.vProd,
                  ultimo_v_desc: typeof item.vDesc === 'number' ? item.vDesc : 0,
                  ultimo_preco_liquido: item.preco_liquido,
                  ...(typeof item.preco_unitario_liquido === 'number'
                    ? { ultimo_preco_unitario_liquido: item.preco_unitario_liquido }
                    : {}),
                  tem_desconto_sefaz: typeof item.vDesc === 'number' && item.vDesc > 0,
                }
              : {}),
            sefaz_details_reprocessed_at: nowIso,
            sefaz_access_key: accessKey44,
            updated_at: nowIso,
          };

          if (itemGtin) {
            dirtyCatalogIds.add(itemGtin);

            // 1) Se existe doc legado (`sku_*` / `desc_*`) diferente de `<gtin>`, anota o GTIN
            //    descoberto nele (respeitando `manual_override: true`) para que a deduplicação
            //    Zero-Touch unifique o par automaticamente e migre `itens_expandidos`.
            if (matchedDoc && matchedDoc.id !== itemGtin) {
              dirtyCatalogIds.add(matchedDoc.id);
              if (matchedDoc.manual_override !== true) {
                const existingAliases = Array.isArray(matchedDoc.store_aliases)
                  ? matchedDoc.store_aliases.filter((a): a is string => typeof a === 'string')
                  : [];
                const nextAliases =
                  itemStoreAlias && !existingAliases.includes(itemStoreAlias)
                    ? [...existingAliases, itemStoreAlias]
                    : existingAliases;
                const legacyPatch: Record<string, unknown> = {
                  ...fiscalPatchBase,
                  gtin: itemGtin,
                  ean: itemGtin,
                  gtin_source: 'sefaz',
                  ...(nextAliases.length > 0 ? { store_aliases: nextAliases } : {}),
                };
                const updatedLegacy = await adapter.mergeDocumentInTransaction(
                  'global_products_catalog',
                  matchedDoc.id,
                  (existing) => (existing?.manual_override === true ? {} : legacyPatch),
                );
                indexCatalogDoc(updatedLegacy);
                catalogDocsTouched += 1;
              }
            }

            // 2) Garante/atualiza o documento canônico `<gtin>` (preservando `manual_override: true` e `gpc`)
            const canonicalDoc = catalogById.get(itemGtin) ?? null;
            if (!canonicalDoc || canonicalDoc.manual_override !== true) {
              const existingCanonicalAliases = Array.isArray(canonicalDoc?.store_aliases)
                ? canonicalDoc.store_aliases.filter((a): a is string => typeof a === 'string')
                : [];
              const mergedStoreAliases =
                itemStoreAlias && !existingCanonicalAliases.includes(itemStoreAlias)
                  ? [...existingCanonicalAliases, itemStoreAlias]
                  : existingCanonicalAliases;

              // Herda taxonomia limpa, nome limpo e metadados de origem/status do `sku_*` anterior
              // (tanto na criação de `<gtin>` quanto para preencher lacunas em `<gtin>` existente, sem tocar em `gpc`)
              const inheritedFields: Record<string, unknown> = {};
              if (matchedDoc) {
                const inheritAllKeys = [
                  'categoria_macro',
                  'subcategoria',
                  'produto_generico',
                  'product_type_key',
                  'product_type_label',
                  'onde_guardamos_efetivo',
                  'comodo',
                  'clean_display_name',
                  'display_name',
                  'commercial_name',
                  'brand',
                  'marca',
                  'image_url',
                  'foto_url',
                  'tamanho',
                  'price_basis',
                  'unidade_efetiva',
                  'taxonomy_source',
                  'source',
                  'classification_layer',
                  'catalog_status',
                  'needs_curation',
                  'ean_lookup_status',
                  'ean_lookup_checked_at',
                  'enrichment_source',
                  'enrichment_updated_at',
                  'manual_commercial_override',
                ] as const;
                for (const key of inheritAllKeys) {
                  const donorVal = matchedDoc[key];
                  if (donorVal === undefined || donorVal === null || donorVal === '') continue;
                  const canonicalVal = canonicalDoc?.[key];
                  if (
                    !canonicalDoc ||
                    canonicalVal === undefined ||
                    canonicalVal === null ||
                    canonicalVal === ''
                  ) {
                    inheritedFields[key] = donorVal;
                  }
                }
              }

              const canonicalPatch: Record<string, unknown> = {
                ...inheritedFields,
                ...fiscalPatchBase,
                id: itemGtin,
                gtin: itemGtin,
                ean: itemGtin,
                gtin_source: 'sefaz',
                ...(!canonicalDoc
                  ? {
                      descricao: descRaw,
                      descricao_original: descRaw,
                      nome: descRaw,
                      compact_description_key: compactKey,
                      manual_override: false,
                      created_at: nowIso,
                    }
                  : {}),
                ...(mergedStoreAliases.length > 0 ? { store_aliases: mergedStoreAliases } : {}),
              };

              const updatedCanonical = await adapter.mergeDocumentInTransaction(
                'global_products_catalog',
                itemGtin,
                (existing) => (existing?.manual_override === true ? {} : canonicalPatch),
              );
              indexCatalogDoc(updatedCanonical);
              catalogDocsTouched += 1;
            }
          } else if (matchedDoc) {
            dirtyCatalogIds.add(matchedDoc.id);
            if (matchedDoc.manual_override !== true) {
              const updatedExisting = await adapter.mergeDocumentInTransaction(
                'global_products_catalog',
                matchedDoc.id,
                (existing) => (existing?.manual_override === true ? {} : fiscalPatchBase),
              );
              indexCatalogDoc(updatedExisting);
              catalogDocsTouched += 1;
            }
          }
        }

        receiptsSucceeded += 1;
        itemsEnriched += merged.enrichedCount + merged.createdFromSefazCount;
        gtinsDiscovered += receiptGtinsDiscovered;

        details.push({
          compra_id: compraId,
          access_key: accessKey44,
          status: 'reprocessed',
          reasons,
          emitter_before: emitterBefore,
          emitter_after: emitterAfter,
          items_enriched: merged.enrichedCount,
          items_created: merged.createdFromSefazCount,
          gtins_discovered: receiptGtinsDiscovered,
          error: null,
        });
      }

      // Emite job Zero-Touch na fila durável `pipeline_jobs` para o `uid` afetado e,
      // quando `drain_immediate` está habilitado, drena imediatamente o job direcionado
      // para eliminar a janela transitória de duplicados (`sku_*` vs `<gtin>`) na UI.
      let zeroTouchJobId: string | null = null;
      let zeroTouchDrained = false;
      let zeroTouchDrainResult: DrainZeroTouchQueueResult | null = null;
      let zeroTouchDrainError: string | null = null;
      const effectiveQueueStore: ZeroTouchQueueStore | null =
        deps?.zeroTouchQueueStore ?? (!deps?.adapter ? new FirestoreZeroTouchQueueStore() : null);

      const defaultDrainImmediate =
        !deps?.adapter ||
        Boolean(deps?.drainZeroTouchQueueFn) ||
        Boolean(deps?.zeroTouchRunnerDeps);
      const shouldDrainImmediate =
        drainImmediateRequested !== undefined ? drainImmediateRequested : defaultDrainImmediate;

      if (!dryRun && receiptsSucceeded > 0 && effectiveQueueStore) {
        const job = await effectiveQueueStore.enqueueOrCoalesceJob({
          uid,
          triggerSource: 'manual_trigger',
          dirtyCatalogIds: Array.from(dirtyCatalogIds),
          needsCommercialEnrich: dirtyCatalogIds.size > 0,
          needsDeduplication: dirtyCatalogIds.size > 0,
          needsPropagation: true,
          needsRecalculate: true,
          debounceMs: 0,
        });
        zeroTouchJobId = job.id;

        if (shouldDrainImmediate) {
          try {
            zeroTouchDrainResult = deps?.drainZeroTouchQueueFn
              ? await deps.drainZeroTouchQueueFn({ limit: 1, force: true, uid })
              : await drainZeroTouchQueue(
                  { limit: 1, force: true, uid },
                  {
                    ...(deps?.zeroTouchRunnerDeps ?? {}),
                    queueStore: effectiveQueueStore,
                  },
                );
            zeroTouchDrained = (zeroTouchDrainResult?.completed_count ?? 0) > 0;
          } catch (drainErr) {
            zeroTouchDrainError =
              drainErr instanceof Error ? drainErr.message : 'Erro ao drenar fila Zero-Touch.';
          }
        }
      }

      res.json({
        ok: true,
        uid,
        dry_run: dryRun,
        only_incomplete: onlyIncomplete,
        purchases_scanned: purchaseDocs.length,
        eligible_found: eligible.length,
        receipts_processed: receiptsProcessed,
        receipts_succeeded: receiptsSucceeded,
        receipts_failed: receiptsFailed,
        skipped_non_sp_nfce: skippedNonSpNfce,
        skipped_complete: skippedComplete,
        emitters_updated: emittersUpdated,
        items_enriched: itemsEnriched,
        gtins_discovered: gtinsDiscovered,
        catalog_docs_touched: catalogDocsTouched,
        dirty_catalog_ids: Array.from(dirtyCatalogIds),
        zero_touch_job_id: zeroTouchJobId,
        zero_touch_drained: zeroTouchDrained,
        zero_touch_drain_result: zeroTouchDrainResult,
        ...(zeroTouchDrainError ? { zero_touch_drain_error: zeroTouchDrainError } : {}),
        details,
        duration_ms: Date.now() - startedAtMs,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'REPROCESS_SEFAZ_NFCE_ERROR',
          message: classifySafeError(error),
        },
      });
    }
  });

  return router;
}
