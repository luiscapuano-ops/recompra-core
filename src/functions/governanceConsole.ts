import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { FieldPath, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import {
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  getDb,
  getFirebaseApp,
} from '../config/firebase.ts';
import { getActiveNetworks, RETAIL_NETWORK_REGISTRY } from '../config/retailNetworks.ts';
import {
  buildSubcategoriesByMacroMap,
  containsRetailerBreadcrumb,
  extractCanonicalEan,
  isContaminatedCatalogTaxonomy,
  isExactOfficialCategoriaMacro,
  isLegacyTaxonomyValue,
  isValidCanonicalProductTypeKey,
  looksLikeRawReceiptCode,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_STORAGE_LOCATIONS,
  sanitizeCanonicalGenericName,
} from '../engines/taxonomy.ts';
import {
  evaluateCatalogSkuHealth,
  normalizeBrand,
  stripImproperUnitSuffix,
  type TaxonomyNodeHealthRef,
} from '../engines/catalogSanitization.ts';
import {
  CURATION_GEMINI_MODEL,
  getGeminiServerStatus,
} from '../engines/curationAiSuggester.ts';
import {
  buildSupermarketDeparaDocId,
  normalizarSupermercado,
} from '../engines/ingestion.ts';
import { extractUserUidFromSubcollectionDocPath } from '../services/catalogPropagationService.ts';
import { summarizeCheckoutAccuracyAudit } from '../services/priceBenchmarksService.ts';
import {
  parseHouseholdBasalProfile,
  selectBestHouseholdProfileDocument,
} from '../services/householdBasalProfileService.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import { readCanonicalGlobalCatalogDoc } from '../engines/globalCatalogSchema.ts';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';

export const ADMIN_USER_ROLES = ['super_admin', 'curator', 'viewer'] as const;
export type AdminUserRole = (typeof ADMIN_USER_ROLES)[number];

export interface AdminUserRecord {
  id: string;
  email: string;
  display_name: string;
  role: AdminUserRole;
  active: boolean;
  updated_at: string | null;
  seeded?: boolean;
}

export interface GovernancePermissionMatrixRow {
  role: AdminUserRole;
  label: string;
  description: string;
  permissions: {
    manage_rbac: boolean;
    curate_catalog: boolean;
    run_ai_batch: boolean;
    recalculate_users: boolean;
    export_explorer: boolean;
    view_diagnostics: boolean;
  };
}

export const GOVERNANCE_PERMISSION_MATRIX: ReadonlyArray<GovernancePermissionMatrixRow> = [
  {
    role: 'super_admin',
    label: 'Super Admin',
    description: 'Controle integral sobre governança, RBAC, curadoria, motor de IA e recálculo.',
    permissions: {
      manage_rbac: true,
      curate_catalog: true,
      run_ai_batch: true,
      recalculate_users: true,
      export_explorer: true,
      view_diagnostics: true,
    },
  },
  {
    role: 'curator',
    label: 'Curador',
    description: 'Curadoria de taxonomia em 5 níveis, execução assistida de IA e exportação.',
    permissions: {
      manage_rbac: false,
      curate_catalog: true,
      run_ai_batch: true,
      recalculate_users: false,
      export_explorer: true,
      view_diagnostics: true,
    },
  },
  {
    role: 'viewer',
    label: 'Auditor (Somente Leitura)',
    description: 'Consulta ao Database Explorer, auditoria de integridade e exportação local.',
    permissions: {
      manage_rbac: false,
      curate_catalog: false,
      run_ai_batch: false,
      recalculate_users: false,
      export_explorer: true,
      view_diagnostics: true,
    },
  },
];

export const FOUR_NETWORKS = [
  { id: 'mambo', name: 'Mambo', matchers: ['mambo'] },
  { id: 'pao_de_acucar', name: 'Pão de Açúcar', matchers: ['pao de acucar', 'pão de açúcar', 'pda', 'paodeacucar'] },
  { id: 'st_marche', name: 'St. Marche', matchers: ['st marche', 'st. marche', 'stmarche', 'marche'] },
  { id: 'natural_da_terra', name: 'Natural da Terra', matchers: ['natural da terra', 'naturaldaterra', 'hortifruti natural'] },
] as const;

export interface ManagedOverviewNetwork {
  id: string;
  pipeline_slug: string;
  name: string;
  matchers: string[];
}

const LEGACY_OVERVIEW_ID_BY_SLUG: Record<string, string> = {
  mambo: 'mambo',
  paodeacucar: 'pao_de_acucar',
  stmarche: 'st_marche',
  naturaldaterra: 'natural_da_terra',
};

const CANONICAL_OVERVIEW_ORDER = new Map<string, number>([
  ['mambo', 0],
  ['paodeacucar', 1],
  ['stmarche', 2],
  ['naturaldaterra', 3],
]);

export function getManagedOverviewNetworks(envSource?: NodeJS.ProcessEnv): ManagedOverviewNetwork[] {
  const active = getActiveNetworks({ envSource });
  return [...active]
    .sort((a, b) => {
      const idxA = CANONICAL_OVERVIEW_ORDER.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
      const idxB = CANONICAL_OVERVIEW_ORDER.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
      if (idxA !== idxB) return idxA - idxB;
      return a.name.localeCompare(b.name, 'pt-BR');
    })
    .map((net) => {
      const legacyEntry = FOUR_NETWORKS.find(
        (fn) => fn.id === (LEGACY_OVERVIEW_ID_BY_SLUG[net.slug] ?? net.slug),
      );
      return {
        id: LEGACY_OVERVIEW_ID_BY_SLUG[net.slug] ?? net.slug,
        pipeline_slug: net.slug,
        name: net.name,
        matchers: [
          ...new Set([
            net.slug,
            net.name,
            ...net.aliases,
            ...(legacyEntry ? legacyEntry.matchers : []),
          ]),
        ],
      };
    });
}

export const STORE_SKU_FRESH_TTL_HOURS = 36;
export const STORE_SKU_FRESH_TTL_MS = STORE_SKU_FRESH_TTL_HOURS * 3600 * 1000;

export interface StoreSkuIndexStats {
  total: number;
  byNetwork: Record<string, number>;
  freshByNetwork?: Record<string, number>;
  lastUpdatedByNetwork?: Record<string, string | null>;
}

const DEFAULT_PRIMARY_ADMIN_EMAIL = 'LuisCapuano@gmail.com';
const SAFE_ID_PATTERN = /^[a-zA-Z0-9._:@-]{1,128}$/;
const SAFE_COLLECTION_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const SAFE_USER_SUBCOLLECTION_DOC_PATH_PATTERN =
  /^users\/[a-zA-Z0-9._:@-]{1,128}\/[a-zA-Z0-9._-]{1,128}\/[a-zA-Z0-9._:@-]{1,128}$/;

export const COVERED_ROOT_COLLECTIONS: ReadonlySet<string> = new Set([
  'global_products_catalog',
  'store_sku_index',
]);

export const COVERED_USER_SUBCOLLECTIONS: ReadonlySet<string> = new Set([
  'itens_expandidos',
  'compras',
  'preferencias_itens',
]);

export type ExtraCollectionScope = 'root' | 'user_subcollection';

export interface ExtraCollectionDescriptor {
  id: string;
  label: string;
  scope: ExtraCollectionScope;
  collectionName: string;
  count: number;
}

export interface ExtraCollectionDocsQuery {
  collectionName: string;
  scope: ExtraCollectionScope;
  limit: number;
  startAfterId?: string;
  uid?: string;
}

export interface ExtraCollectionDocsPage {
  docs: Array<Record<string, unknown> & { id: string }>;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface UsersAndListsMetrics {
  registeredUsersTotal: number;
  closedListsTotal: number;
  activeListsTotal: number;
}

export const ExtraCollectionDocsQuerySchema = z.object({
  collectionName: z
    .string()
    .trim()
    .min(1, 'Informe o nome da coleção.')
    .max(128)
    .regex(SAFE_COLLECTION_NAME_PATTERN, 'Nome de coleção inválido.'),
  scope: z.enum(['root', 'user_subcollection']).default('root'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  startAfterId: z.string().trim().min(1).max(320).optional(),
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SAFE_ID_PATTERN, 'UID inválido.')
    .optional(),
});

export const AdminUserUpsertSchema = z.object({
  email: z.string().trim().email('Informe um e-mail válido.').max(180),
  display_name: z.string().trim().max(120).optional().default(''),
  role: z.enum(ADMIN_USER_ROLES),
  active: z.boolean().optional().default(true),
});

export interface GovernanceConsoleStore {
  discoverActiveUserIds(limit: number): Promise<string[]>;
  listCollection(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>>;
  getDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null>;
  setDoc(
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }>;
  deleteDoc(collectionPath: string, docId: string): Promise<void>;
  getUsersAndListsMetrics?(activeUserIds: string[]): Promise<UsersAndListsMetrics>;
  getStoreSkuIndexStats?(freshCutoffIso?: string): Promise<StoreSkuIndexStats>;
  listExtraCollections?(): Promise<ExtraCollectionDescriptor[]>;
  listExtraCollectionDocs?(params: ExtraCollectionDocsQuery): Promise<ExtraCollectionDocsPage>;
}

export interface GovernanceConsoleRouterDeps {
  store?: GovernanceConsoleStore;
  apiToken?: string;
  geminiEnv?: NodeJS.ProcessEnv;
}

function getConfiguredToken(override?: string): string | null {
  const raw = override !== undefined ? override : (process.env.RECOMPRA_API_TOKEN ?? '');
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function verifyBearerIfConfigured(req: Request, override?: string): boolean {
  if (hasVerifiedSuperAdminSession(req)) return true;
  const expected = getConfiguredToken(override);
  if (!expected) return true;
  const auth = req.header('authorization')?.trim() ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return false;
  const provided = auth.slice(7).trim();
  if (!provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function readStr(doc: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (!doc) return '';
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function readNum(doc: Record<string, unknown> | null | undefined, keys: string[]): number | null {
  if (!doc) return null;
  for (const key of keys) {
    const val = doc[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string') {
      const n = Number(val.replace(',', '.').trim());
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function toIsoDate(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        return (rec.toDate as () => Date)().toISOString();
      } catch {
        return null;
      }
    }
    if (typeof rec._seconds === 'number') return new Date(rec._seconds * 1000).toISOString();
    if (typeof rec.seconds === 'number') return new Date(rec.seconds * 1000).toISOString();
  }
  return null;
}

export function serializeFirestoreValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 8) return '[Nested]';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (value instanceof Uint8Array) {
    return '<binary>';
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeFirestoreValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.toDate === 'function') {
      try {
        return (rec.toDate as () => Date)().toISOString();
      } catch {
        return null;
      }
    }
    if (
      typeof rec._seconds === 'number' &&
      (typeof rec._nanoseconds === 'number' || Object.keys(rec).length <= 2)
    ) {
      return new Date(rec._seconds * 1000).toISOString();
    }
    if (typeof rec.latitude === 'number' && typeof rec.longitude === 'number') {
      return { latitude: rec.latitude, longitude: rec.longitude };
    }
    if (typeof rec.path === 'string' && rec.firestore !== undefined) {
      return rec.path;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        out[k] = serializeFirestoreValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function resolveDocCreatedAt(
  doc: Record<string, unknown>,
  createTimeIso?: string | null,
): string | null {
  return (
    toIsoDate(doc.created_at ?? doc.createdAt ?? doc.criado_em ?? doc.created) ??
    toIsoDate(createTimeIso) ??
    null
  );
}

export function resolveDocUpdatedAt(
  doc: Record<string, unknown>,
  updateTimeIso?: string | null,
  fallbackKeys: ReadonlyArray<string> = [],
): string | null {
  const direct = toIsoDate(doc.updated_at ?? doc.updatedAt ?? doc.atualizado_em);
  if (direct) return direct;
  for (const key of fallbackKeys) {
    const candidate = toIsoDate(doc[key]);
    if (candidate) return candidate;
  }
  return toIsoDate(updateTimeIso) ?? null;
}

function serializeSnapshotDoc(
  doc: QueryDocumentSnapshot | { id: string; data: () => unknown; createTime?: { toDate: () => Date }; updateTime?: { toDate: () => Date } },
  extraFields?: Record<string, unknown>,
): Record<string, unknown> & { id: string } {
  const raw = (doc.data() as Record<string, unknown> | undefined) ?? {};
  const serialized = serializeFirestoreValue(raw) as Record<string, unknown>;
  const createTimeIso = doc.createTime ? toIsoDate(doc.createTime) : null;
  const updateTimeIso = doc.updateTime ? toIsoDate(doc.updateTime) : null;
  const createdAt = resolveDocCreatedAt(serialized, createTimeIso);
  const updatedAt = resolveDocUpdatedAt(serialized, updateTimeIso);

  return {
    ...serialized,
    ...(extraFields ?? {}),
    id: doc.id,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

const KNOWN_EXTRA_COLLECTION_LABELS: Record<string, string> = {
  users: 'users',
  household_profile: 'household_profile',
  shopping_list: 'shopping_list',
  shopping_lists: 'shopping_lists',
  metricas_previsoes: 'metricas_previsoes',
  admin_users: 'admin_users',
  product_taxonomy: 'product_taxonomy',
  store_category_trees: 'store_category_trees',
  config: 'config',
  discovery_catalog: 'discovery_catalog',
  pipeline_runs: 'pipeline_runs',
  pipeline_jobs: 'pipeline_jobs',
  feedback: 'feedback',
};

const CLOSED_LIST_COLLECTION_PATTERN =
  /sess|fechad|closed_?list|shopping_?audit|auditoria_?compra|economizar_?sess|cart_?sess|shopping_?hist|historico_?list|checkout/i;

const CLOSED_LIST_EXCLUDED_COLLECTIONS = new Set([
  'global_products_catalog',
  'store_sku_index',
  'product_taxonomy',
  'store_category_trees',
  'config',
  'admin_users',
  'pipeline_runs',
  'pipeline_jobs',
  'recompra_admin_compras',
  'recompra_admin_itens',
]);

function formatExtraCollectionLabel(collectionName: string, scope: ExtraCollectionScope): string {
  const known = KNOWN_EXTRA_COLLECTION_LABELS[collectionName];
  if (known) return known;
  return scope === 'user_subcollection' ? collectionName : collectionName;
}

function isClosedListDoc(docId: string, data: Record<string, unknown>): boolean {
  if (docId.startsWith('sess_')) return true;
  if (data.closed === true || data.fechada === true || data.finalizada === true) return true;
  const status = readStr(data, ['status', 'estado', 'state']).toLowerCase();
  if (
    status === 'closed' ||
    status === 'fechada' ||
    status === 'finalizada' ||
    status === 'completed' ||
    status === 'concluida' ||
    status === 'concluída' ||
    status === 'archived' ||
    status === 'audited'
  ) {
    return true;
  }
  if (data.closed_at || data.closedAt || data.fechada_em || data.finished_at || data.finishedAt) {
    return true;
  }
  return false;
}

function normalizeForMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function detectFourNetworkName(raw: string): string | null {
  const norm = normalizeForMatch(raw);
  if (!norm) return null;
  for (const net of FOUR_NETWORKS) {
    if (net.matchers.some((m) => norm.includes(normalizeForMatch(m)))) {
      return net.name;
    }
  }
  for (const reg of RETAIL_NETWORK_REGISTRY) {
    const candidates = [reg.slug, reg.name, ...reg.aliases];
    if (candidates.some((m) => norm === normalizeForMatch(m) || norm.includes(normalizeForMatch(m)))) {
      return reg.name;
    }
  }
  return null;
}

function sanitizeImageUrl(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const FIRESTORE_OP_TIMEOUT_MS = 8000;
const EXTRA_STRUCTURE_CACHE_TTL_MS = 60_000;
const OVERVIEW_CACHE_TTL_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao consultar ${label} no Firestore.`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function classifyFirestoreFailure(error: unknown): {
  status: number;
  code: string;
  detail: string;
} {
  const err = error as { code?: number | string; message?: string } | undefined;
  const rawMessage =
    typeof err?.message === 'string' && err.message.trim().length > 0
      ? err.message.trim()
      : error instanceof Error
        ? error.message.trim()
        : 'Falha de comunicação com o Firestore.';
  const safeDetail = rawMessage.length > 220 ? `${rawMessage.slice(0, 217)}...` : rawMessage;
  const codeStr = String(err?.code ?? '').toUpperCase();

  if (codeStr === '8' || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(safeDetail)) {
    return {
      status: 429,
      code: 'FIRESTORE_QUOTA_EXCEEDED',
      detail: `Cota do Firestore excedida (${FIREBASE_PROJECT_ID}): ${safeDetail}`,
    };
  }
  if (codeStr === '7' || /PERMISSION_DENIED/i.test(safeDetail)) {
    return {
      status: 500,
      code: 'FIRESTORE_PERMISSION_DENIED',
      detail: `Permissão negada no Firestore (${FIREBASE_PROJECT_ID}): ${safeDetail}`,
    };
  }
  if (codeStr === '4' || /DEADLINE_EXCEEDED|Tempo limite/i.test(safeDetail)) {
    return {
      status: 408,
      code: 'FIRESTORE_TIMEOUT',
      detail: safeDetail,
    };
  }
  return {
    status: 500,
    code: 'FIRESTORE_UNAVAILABLE',
    detail: `Firestore indisponível (${FIREBASE_PROJECT_ID}): ${safeDetail}`,
  };
}

export class FirestoreGovernanceConsoleStore implements GovernanceConsoleStore {
  private readonly db: Firestore;
  private structureCache: {
    expiresAt: number;
    value: {
      rootCollections: string[];
      userSubcollections: string[];
      userRefIds: string[];
    };
  } | null = null;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async discoverActiveUserIds(limit: number): Promise<string[]> {
    const uidSet = new Set<string>();
    const rootRefs = await withTimeout(
      this.db.collection('users').listDocuments(),
      4500,
      'users',
    ).catch(() => []);

    for (const ref of rootRefs) {
      if (ref.id) uidSet.add(ref.id);
    }

    // Fallback leve e limitado apenas se `users.listDocuments()` vier vazio
    if (uidSet.size === 0) {
      const comprasSnap = await withTimeout(
        this.db.collectionGroup('compras').select().limit(100).get(),
        4500,
        'collectionGroup(compras)',
      ).catch(() => null);
      if (comprasSnap) {
        for (const doc of comprasSnap.docs) {
          const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
          if (uid) uidSet.add(uid);
        }
      }
    }

    return Array.from(uidSet)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, limit);
  }

  async listCollection(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await withTimeout(
      this.db.collection(collectionPath).limit(limit).get(),
      FIRESTORE_OP_TIMEOUT_MS,
      collectionPath,
    );
    return snap.docs.map((doc) => serializeSnapshotDoc(doc));
  }

  async getDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null> {
    const snap = await withTimeout(
      this.db.collection(collectionPath).doc(docId).get(),
      FIRESTORE_OP_TIMEOUT_MS,
      `${collectionPath}/${docId}`,
    );
    if (!snap.exists) return null;
    return serializeSnapshotDoc(snap);
  }

  async setDoc(
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }> {
    await this.db.collection(collectionPath).doc(docId).set(data, { merge: true });
    this.structureCache = null;
    return { ...data, id: docId };
  }

  async deleteDoc(collectionPath: string, docId: string): Promise<void> {
    await this.db.collection(collectionPath).doc(docId).delete();
    this.structureCache = null;
  }

  private async discoverExtraCollectionStructure(forceRefresh = false): Promise<{
    rootCollections: string[];
    userSubcollections: string[];
    userRefIds: string[];
  }> {
    const now = Date.now();
    if (!forceRefresh && this.structureCache && this.structureCache.expiresAt > now) {
      return this.structureCache.value;
    }

    // Não engole falha de `listCollections()` para que erros reais (ex.: RESOURCE_EXHAUSTED) cheguem à UI
    const rootCols = await withTimeout(
      this.db.listCollections(),
      4500,
      'listCollections()',
    );
    const userDocRefs = await withTimeout(
      this.db.collection('users').listDocuments(),
      4500,
      'users.listDocuments()',
    ).catch(() => []);

    const rootCollections = rootCols
      .map((col) => col.id)
      .filter((name) => SAFE_COLLECTION_NAME_PATTERN.test(name));

    const userRefIds = userDocRefs.map((ref) => ref.id).filter(Boolean);
    const subColSet = new Set<string>();

    // Inspeciona subcoleções reais em até 25 documentos de users (reduz amplificação de leitura)
    const refsToInspect = userDocRefs.slice(0, 25);
    const batchSize = 10;
    for (let i = 0; i < refsToInspect.length; i += batchSize) {
      const slice = refsToInspect.slice(i, i + batchSize);
      const nestedLists = await Promise.all(
        slice.map((ref) =>
          withTimeout(ref.listCollections(), 4000, `users/${ref.id}.listCollections()`).catch(
            () => [],
          ),
        ),
      );
      for (const cols of nestedLists) {
        for (const col of cols) {
          if (SAFE_COLLECTION_NAME_PATTERN.test(col.id)) {
            subColSet.add(col.id);
          }
        }
      }
    }

    const value = {
      rootCollections,
      userSubcollections: Array.from(subColSet),
      userRefIds,
    };
    this.structureCache = {
      expiresAt: now + EXTRA_STRUCTURE_CACHE_TTL_MS,
      value,
    };
    return value;
  }

  private async countCollectionSafe(
    collectionName: string,
    scope: ExtraCollectionScope,
    userRefIds: ReadonlyArray<string>,
  ): Promise<number> {
    if (scope === 'root') {
      try {
        const agg = await withTimeout(
          this.db.collection(collectionName).count().get(),
          5000,
          `${collectionName}.count()`,
        );
        return agg.data().count;
      } catch {
        return 0;
      }
    }

    try {
      const agg = await withTimeout(
        this.db.collectionGroup(collectionName).count().get(),
        5000,
        `collectionGroup(${collectionName}).count()`,
      );
      return agg.data().count;
    } catch {
      let total = 0;
      for (const uid of userRefIds.slice(0, 20)) {
        try {
          const agg = await withTimeout(
            this.db.collection('users').doc(uid).collection(collectionName).count().get(),
            3000,
            `users/${uid}/${collectionName}.count()`,
          );
          total += agg.data().count;
        } catch {
          // ignore individual user subcollection read errors
        }
      }
      return total;
    }
  }

  async listExtraCollections(): Promise<ExtraCollectionDescriptor[]> {
    const { rootCollections, userSubcollections, userRefIds } =
      await this.discoverExtraCollectionStructure();

    const candidates: Array<{ collectionName: string; scope: ExtraCollectionScope }> = [];

    for (const name of rootCollections) {
      if (!COVERED_ROOT_COLLECTIONS.has(name)) {
        candidates.push({ collectionName: name, scope: 'root' });
      }
    }

    for (const name of userSubcollections) {
      if (!COVERED_USER_SUBCOLLECTIONS.has(name)) {
        candidates.push({ collectionName: name, scope: 'user_subcollection' });
      }
    }

    const descriptors = await Promise.all(
      candidates.map(async (item): Promise<ExtraCollectionDescriptor> => {
        const count = await this.countCollectionSafe(
          item.collectionName,
          item.scope,
          userRefIds,
        );
        return {
          id: `${item.scope}:${item.collectionName}`,
          label: formatExtraCollectionLabel(item.collectionName, item.scope),
          scope: item.scope,
          collectionName: item.collectionName,
          count,
        };
      }),
    );

    const priorityOrder = (d: ExtraCollectionDescriptor): number => {
      if (d.collectionName === 'users' && d.scope === 'root') return 0;
      if (d.collectionName === 'shopping_list') return 1;
      if (CLOSED_LIST_COLLECTION_PATTERN.test(d.collectionName)) return 2;
      if (d.collectionName === 'metricas_previsoes') return 3;
      if (d.scope === 'user_subcollection') return 4;
      return 5;
    };

    return descriptors.sort((a, b) => {
      const diff = priorityOrder(a) - priorityOrder(b);
      if (diff !== 0) return diff;
      return a.collectionName.localeCompare(b.collectionName);
    });
  }

  async getStoreSkuIndexStats(freshCutoffIso?: string): Promise<StoreSkuIndexStats> {
    const col = this.db.collection('store_sku_index');
    const cutoffIso =
      typeof freshCutoffIso === 'string' && freshCutoffIso.trim().length > 0
        ? freshCutoffIso.trim()
        : new Date(Date.now() - STORE_SKU_FRESH_TTL_MS).toISOString();
    const networkSlugs: Array<{ slug: string; networkName: string }> = getManagedOverviewNetworks().map(
      (net) => ({
        slug: net.pipeline_slug,
        networkName: net.name,
      }),
    );
    const [totalAgg, perNetAggs, perNetFreshAggs, perNetLatestSnaps] = await Promise.all([
      withTimeout(col.count().get(), 5000, 'store_sku_index.count()').catch(() => null),
      Promise.all(
        networkSlugs.map(({ slug }) =>
          withTimeout(
            col.where('network', '==', slug).count().get(),
            5000,
            `store_sku_index(${slug}).count()`,
          ).catch(() => null),
        ),
      ),
      Promise.all(
        networkSlugs.map(({ slug }) =>
          withTimeout(
            col.where('network', '==', slug).where('updated_at', '>=', cutoffIso).count().get(),
            5000,
            `store_sku_index(${slug}).fresh.count()`,
          ).catch(() => null),
        ),
      ),
      Promise.all(
        networkSlugs.map(({ slug }) =>
          withTimeout(
            col.where('network', '==', slug).orderBy('updated_at', 'desc').limit(1).get(),
            5000,
            `store_sku_index(${slug}).latest`,
          ).catch(() => null),
        ),
      ),
    ]);
    const byNetwork: Record<string, number> = {};
    const freshByNetwork: Record<string, number> = {};
    const lastUpdatedByNetwork: Record<string, string | null> = {};
    let sumByNet = 0;
    networkSlugs.forEach(({ networkName }, idx) => {
      const count = perNetAggs[idx]?.data()?.count ?? 0;
      byNetwork[networkName] = count;
      sumByNet += count;

      const freshCount = perNetFreshAggs[idx]?.data()?.count;
      if (typeof freshCount === 'number' && Number.isFinite(freshCount)) {
        freshByNetwork[networkName] = Math.max(0, Math.min(count, freshCount));
      }

      const latestDoc = perNetLatestSnaps[idx]?.docs?.[0];
      if (latestDoc) {
        const serialized = serializeSnapshotDoc(latestDoc);
        lastUpdatedByNetwork[networkName] = resolveDocUpdatedAt(serialized, null, [
          'last_seen_at',
          'cached_at',
          'fetched_at',
          'timestamp',
        ]);
      } else {
        lastUpdatedByNetwork[networkName] = null;
      }
    });
    const total = totalAgg?.data()?.count ?? sumByNet;
    return { total, byNetwork, freshByNetwork, lastUpdatedByNetwork };
  }

  async getUsersAndListsMetrics(activeUserIds: string[]): Promise<UsersAndListsMetrics> {
    const registeredUidSet = new Set<string>(activeUserIds);

    const [structure, authUsers] = await Promise.all([
      this.discoverExtraCollectionStructure().catch(() => ({
        rootCollections: [] as string[],
        userSubcollections: [] as string[],
        userRefIds: [] as string[],
      })),
      (async () => {
        const uids: string[] = [];
        try {
          const auth = getAuth(getFirebaseApp());
          const page = await withTimeout(auth.listUsers(1000), 4000, 'firebaseAuth.listUsers');
          for (const user of page.users) {
            if (user.uid) uids.push(user.uid);
          }
        } catch {
          // Firebase Auth pode não estar habilitado/acessível no ambiente; usa Firestore users
        }
        return uids;
      })(),
    ]);

    for (const uid of structure.userRefIds) registeredUidSet.add(uid);
    for (const uid of authUsers) registeredUidSet.add(uid);

    const closedListPaths = new Set<string>();
    let extraClosedCount = 0;
    const activeListKeys = new Set<string>();

    const inspectShoppingListDocs = (
      docs: ReadonlyArray<QueryDocumentSnapshot>,
      defaultScope: ExtraCollectionScope,
    ) => {
      for (const doc of docs) {
        const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
        if (isClosedListDoc(doc.id, data)) {
          closedListPaths.add(doc.ref.path);
          continue;
        }
        const isContainerList =
          Array.isArray(data.items) ||
          Array.isArray(data.itens) ||
          typeof data.status === 'string' ||
          defaultScope === 'root';
        if (isContainerList) {
          activeListKeys.add(doc.ref.path);
        } else {
          const uid = extractUserUidFromSubcollectionDocPath(doc.ref.path);
          activeListKeys.add(uid ? `active_user_list:${uid}` : doc.ref.path);
        }
      }
    };

    // 1. Inspeciona apenas coleções relevantes de listas e sessões fechadas (evita varrer coleções não relacionadas)
    const tasks: Array<Promise<void>> = [];

    for (const subName of structure.userSubcollections) {
      if (subName === 'shopping_list' || subName === 'shopping_lists') {
        tasks.push(
          (async () => {
            try {
              const snap = await withTimeout(
                this.db.collectionGroup(subName).limit(200).get(),
                5000,
                `collectionGroup(${subName})`,
              );
              inspectShoppingListDocs(snap.docs, 'user_subcollection');
            } catch {
              for (const uid of structure.userRefIds.slice(0, 20)) {
                const snap = await withTimeout(
                  this.db.collection('users').doc(uid).collection(subName).limit(50).get(),
                  3000,
                  `users/${uid}/${subName}`,
                ).catch(() => null);
                if (snap) inspectShoppingListDocs(snap.docs, 'user_subcollection');
              }
            }
          })(),
        );
      } else if (
        CLOSED_LIST_COLLECTION_PATTERN.test(subName) &&
        !CLOSED_LIST_EXCLUDED_COLLECTIONS.has(subName)
      ) {
        tasks.push(
          (async () => {
            const count = await this.countCollectionSafe(
              subName,
              'user_subcollection',
              structure.userRefIds,
            );
            extraClosedCount += count;
          })(),
        );
      }
    }

    for (const rootName of structure.rootCollections) {
      if (CLOSED_LIST_EXCLUDED_COLLECTIONS.has(rootName)) continue;

      if (rootName === 'shopping_list' || rootName === 'shopping_lists') {
        tasks.push(
          (async () => {
            const snap = await withTimeout(
              this.db.collection(rootName).limit(200).get(),
              5000,
              rootName,
            ).catch(() => null);
            if (snap) inspectShoppingListDocs(snap.docs, 'root');
          })(),
        );
      } else if (CLOSED_LIST_COLLECTION_PATTERN.test(rootName)) {
        tasks.push(
          (async () => {
            const count = await this.countCollectionSafe(rootName, 'root', structure.userRefIds);
            extraClosedCount += count;
          })(),
        );
      }
    }

    await Promise.all(tasks);

    return {
      registeredUsersTotal: registeredUidSet.size,
      closedListsTotal: closedListPaths.size + extraClosedCount,
      activeListsTotal: activeListKeys.size,
    };
  }

  async listExtraCollectionDocs(
    params: ExtraCollectionDocsQuery,
  ): Promise<ExtraCollectionDocsPage> {
    const { collectionName, scope, limit, startAfterId, uid } = params;

    if (scope === 'root') {
      let query = this.db
        .collection(collectionName)
        .orderBy(FieldPath.documentId())
        .limit(limit + 1);
      if (startAfterId && SAFE_ID_PATTERN.test(startAfterId)) {
        query = query.startAfter(startAfterId);
      }
      const snap = await query.get();
      let hasMore = snap.docs.length > limit;
      const slice = snap.docs.slice(0, limit);
      let docs = slice.map((doc) => serializeSnapshotDoc(doc));
      let nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.id : null;

      // Caso a coleção `users` possua apenas subcoleções (sem documento raiz gravado),
      // descobre os UIDs via listDocuments() para não deixar a aba "8. users" vazia.
      if (collectionName === 'users' && docs.length === 0 && !startAfterId) {
        const refs = await withTimeout(
          this.db.collection('users').listDocuments(),
          5000,
          'users.listDocuments()',
        ).catch(() => []);
        const sortedIds = refs.map((r) => r.id).sort((a, b) => a.localeCompare(b));
        hasMore = sortedIds.length > limit;
        const pageIds = sortedIds.slice(0, limit);
        docs = pageIds.map((uid) => ({
          id: uid,
          created_at: null,
          updated_at: null,
        }));
        nextCursor = hasMore && pageIds.length > 0 ? pageIds[pageIds.length - 1]! : null;
      }

      // Enriquecimento automático da aba "8. users" com subcoleção/campo `household_profile` (Basal v6)
      if (collectionName === 'users' && docs.length > 0) {
        docs = await Promise.all(
          docs.map(async (userDoc) => {
            const subSnap = await withTimeout(
              this.db.collection('users').doc(userDoc.id).collection('household_profile').limit(5).get(),
              3000,
              `users/${userDoc.id}/household_profile`,
            ).catch(() => null);

            const candidates: Array<Record<string, unknown> | null> = [];
            if (subSnap && !subSnap.empty) {
              for (const subDoc of subSnap.docs) {
                candidates.push(serializeSnapshotDoc(subDoc));
              }
            }
            const embeddedRaw =
              (userDoc.household_profile as Record<string, unknown> | undefined) ??
              (userDoc.householdProfile as Record<string, unknown> | undefined);
            if (embeddedRaw && typeof embeddedRaw === 'object' && !Array.isArray(embeddedRaw)) {
              candidates.push(embeddedRaw);
            }

            const bestProfile = selectBestHouseholdProfileDocument(candidates);
            if (!bestProfile) return userDoc;

            const parsedProfile = parseHouseholdBasalProfile(bestProfile);
            return {
              ...userDoc,
              household_profile: bestProfile,
              ...(parsedProfile ? { household_profile_v6_summary: parsedProfile.summary } : {}),
            };
          }),
        );
      }

      return { docs, nextCursor, hasMore };
    }

    // scope === 'user_subcollection'
    if (uid) {
      let query = this.db
        .collection('users')
        .doc(uid)
        .collection(collectionName)
        .orderBy(FieldPath.documentId())
        .limit(limit + 1);
      if (startAfterId && SAFE_ID_PATTERN.test(startAfterId)) {
        query = query.startAfter(startAfterId);
      }
      const snap = await query.get();
      const hasMore = snap.docs.length > limit;
      const slice = snap.docs.slice(0, limit);
      const docs = slice.map((doc) => serializeSnapshotDoc(doc, { uid }));
      const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.id : null;
      return { docs, nextCursor, hasMore };
    }

    // Sem UID específico: usa collectionGroup paginado por documentId (caminho completo)
    try {
      let query = this.db
        .collectionGroup(collectionName)
        .orderBy(FieldPath.documentId())
        .limit(limit + 1);
      if (startAfterId && SAFE_USER_SUBCOLLECTION_DOC_PATH_PATTERN.test(startAfterId)) {
        query = query.startAfter(this.db.doc(startAfterId));
      }
      const snap = await query.get();
      const hasMore = snap.docs.length > limit;
      const slice = snap.docs.slice(0, limit);
      const docs = slice.map((doc) => {
        const extractedUid = extractUserUidFromSubcollectionDocPath(doc.ref.path) ?? '';
        return serializeSnapshotDoc(doc, { uid: extractedUid });
      });
      const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.ref.path : null;
      return { docs, nextCursor, hasMore };
    } catch {
      // Fallback seguro iterando usuários conhecidos caso collectionGroup falhe
      const userIds = await this.discoverActiveUserIds(60);
      const collected: Array<{ path: string; row: Record<string, unknown> & { id: string } }> = [];
      for (const userId of userIds) {
        const snap = await this.db
          .collection('users')
          .doc(userId)
          .collection(collectionName)
          .limit(limit)
          .get()
          .catch(() => null);
        if (!snap) continue;
        for (const doc of snap.docs) {
          collected.push({
            path: doc.ref.path,
            row: serializeSnapshotDoc(doc, { uid: userId }),
          });
        }
      }
      collected.sort((a, b) => a.path.localeCompare(b.path));
      const filtered = startAfterId
        ? collected.filter((item) => item.path > startAfterId)
        : collected;
      const hasMore = filtered.length > limit;
      const slice = filtered.slice(0, limit);
      return {
        docs: slice.map((item) => item.row),
        nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1]!.path : null,
        hasMore,
      };
    }
  }
}

function normalizeAdminUserDoc(doc: Record<string, unknown> & { id: string }): AdminUserRecord {
  const rawRole = readStr(doc, ['role', 'perfil']);
  const role: AdminUserRole = (ADMIN_USER_ROLES as ReadonlyArray<string>).includes(rawRole)
    ? (rawRole as AdminUserRole)
    : 'viewer';
  return {
    id: doc.id,
    email: readStr(doc, ['email', 'user_email']) || doc.id,
    display_name: readStr(doc, ['display_name', 'displayName', 'nome', 'name']),
    role,
    active: doc.active !== false,
    updated_at: toIsoDate(doc.updated_at ?? doc.created_at),
  };
}

function getEffectiveAdminUsers(
  rawDocs: ReadonlyArray<Record<string, unknown> & { id: string }>,
): AdminUserRecord[] {
  const mapped = rawDocs.map(normalizeAdminUserDoc);
  if (mapped.length > 0) {
    return mapped.sort((a, b) => {
      const order: Record<AdminUserRole, number> = { super_admin: 0, curator: 1, viewer: 2 };
      const diff = order[a.role] - order[b.role];
      return diff !== 0 ? diff : a.email.localeCompare(b.email);
    });
  }
  return [
    {
      id: sanitizeFirestoreDocId(DEFAULT_PRIMARY_ADMIN_EMAIL.toLowerCase()),
      email: DEFAULT_PRIMARY_ADMIN_EMAIL,
      display_name: 'Administrador Principal',
      role: 'super_admin',
      active: true,
      updated_at: null,
      seeded: true,
    },
  ];
}

export function createGovernanceConsoleRouter(deps?: GovernanceConsoleRouterDeps): Router {
  const router = express.Router();
  const isLiveStore = !deps?.store;
  const store = deps?.store ?? new FirestoreGovernanceConsoleStore();
  let overviewCache: { expiresAt: number; payload: Record<string, unknown> } | null = null;

  const requireAdminAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!verifyBearerIfConfigured(req, deps?.apiToken)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Token Bearer (RECOMPRA_API_TOKEN) ausente ou inválido.',
        },
      });
      return;
    }
    next();
  };

  const requireSuperAdminRbac = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const rawDocs = await store.listCollection('admin_users', 200).catch(() => []);
      const adminUsers = getEffectiveAdminUsers(rawDocs);
      const requestedEmail = req.header('x-admin-email')?.trim().toLowerCase() ?? '';

      if (requestedEmail) {
        const matched = adminUsers.find(
          (u) => u.email.toLowerCase() === requestedEmail && u.active,
        );
        if (!matched || matched.role !== 'super_admin') {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Acesso restrito a administradores com perfil super_admin.',
            },
          });
          return;
        }
      } else {
        const hasActiveSuperAdmin = adminUsers.some((u) => u.role === 'super_admin' && u.active);
        if (!hasActiveSuperAdmin) {
          res.status(403).json({
            ok: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Nenhum perfil super_admin ativo encontrado na política RBAC.',
            },
          });
          return;
        }
      }

      next();
    } catch (error) {
      const classified = classifyFirestoreFailure(error);
      res.status(classified.status).json({
        ok: false,
        error: {
          code: 'RBAC_UNAVAILABLE',
          message: `Não foi possível validar o perfil RBAC no Firestore. ${classified.detail}`,
        },
      });
    }
  };

  router.use(requireAdminAuth);

  // ---------------------------------------------------------------------------
  // 0. Descoberta Somente-Leitura de Coleções Extras do Firestore (RBAC super_admin)
  // ---------------------------------------------------------------------------
  router.get(
    '/firestore/extra-collections',
    requireSuperAdminRbac,
    async (_req: Request, res: Response) => {
      try {
        const collections = store.listExtraCollections
          ? await store.listExtraCollections()
          : [];
        res.json({
          ok: true,
          collections,
        });
      } catch (error) {
        const classified = classifyFirestoreFailure(error);
        res.status(classified.status).json({
          ok: false,
          error: {
            code: classified.code,
            message: `Não foi possível listar as coleções extras do Firestore. ${classified.detail}`,
          },
        });
      }
    },
  );

  router.get(
    '/firestore/extra-collection-docs',
    requireSuperAdminRbac,
    async (req: Request, res: Response) => {
      const parsed = ExtraCollectionDocsQuerySchema.safeParse({
        collectionName: req.query.collectionName,
        scope: req.query.scope,
        limit: req.query.limit,
        startAfterId:
          typeof req.query.startAfterId === 'string' && req.query.startAfterId.trim().length > 0
            ? req.query.startAfterId.trim()
            : undefined,
        uid:
          typeof req.query.uid === 'string' && req.query.uid.trim().length > 0
            ? req.query.uid.trim()
            : undefined,
      });

      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message:
              parsed.error.issues[0]?.message ??
              'Parâmetros inválidos para consulta da coleção.',
          },
        });
        return;
      }

      try {
        const page: ExtraCollectionDocsPage = store.listExtraCollectionDocs
          ? await store.listExtraCollectionDocs(parsed.data)
          : { docs: [], nextCursor: null, hasMore: false };

        const enrichedDocs =
          parsed.data.collectionName === 'users' && parsed.data.scope === 'root'
            ? page.docs.map((doc) => {
                if (doc.household_profile_v6_summary) return doc;
                const candidate =
                  (doc.household_profile as Record<string, unknown> | undefined) ??
                  (doc.householdProfile as Record<string, unknown> | undefined) ??
                  null;
                const parsedProfile = parseHouseholdBasalProfile(candidate);
                return parsedProfile
                  ? { ...doc, household_profile_v6_summary: parsedProfile.summary }
                  : doc;
              })
            : parsed.data.collectionName === 'household_profile'
              ? page.docs.map((doc) => {
                  if (doc.household_profile_v6_summary) return doc;
                  const parsedProfile = parseHouseholdBasalProfile(doc);
                  return parsedProfile
                    ? { ...doc, household_profile_v6_summary: parsedProfile.summary }
                    : doc;
                })
              : page.docs;

        res.json({
          ok: true,
          collectionName: parsed.data.collectionName,
          scope: parsed.data.scope,
          limit: parsed.data.limit,
          count: enrichedDocs.length,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
          docs: enrichedDocs,
        });
      } catch (error) {
        const classified = classifyFirestoreFailure(error);
        res.status(classified.status).json({
          ok: false,
          error: {
            code: classified.code,
            message: `Não foi possível consultar os documentos da coleção solicitada. ${classified.detail}`,
          },
        });
      }
    },
  );

  // ---------------------------------------------------------------------------
  // 1. RBAC Persistido na coleção `admin_users` (super_admin, curator, viewer)
  // ---------------------------------------------------------------------------
  router.get('/rbac/admin-users', async (_req: Request, res: Response) => {
    try {
      const rawDocs = await store.listCollection('admin_users', 200);
      const users = getEffectiveAdminUsers(rawDocs);
      const activeSuperAdmins = users.filter((u) => u.role === 'super_admin' && u.active).length;

      res.json({
        ok: true,
        collection: 'admin_users',
        total: users.length,
        active_super_admins: activeSuperAdmins,
        matrix: GOVERNANCE_PERMISSION_MATRIX,
        users,
      });
    } catch (error) {
      const classified = classifyFirestoreFailure(error);
      res.status(classified.status).json({
        ok: false,
        error: {
          code: classified.code,
          message: `Não foi possível consultar a coleção admin_users no Firestore. ${classified.detail}`,
        },
      });
    }
  });

  router.put('/rbac/admin-users', async (req: Request, res: Response) => {
    const parsed = AdminUserUpsertSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Dados inválidos para usuário administrativo.',
        },
      });
      return;
    }

    const emailLower = parsed.data.email.toLowerCase();
    const docId = sanitizeFirestoreDocId(emailLower);
    const nowIso = new Date().toISOString();

    try {
      const existingDocs = await store.listCollection('admin_users', 200);
      const currentUsers = getEffectiveAdminUsers(existingDocs);
      const existingTarget = currentUsers.find(
        (u) => u.id === docId || u.email.toLowerCase() === emailLower,
      );

      // Bloqueia rebaixamento ou desativação do último super_admin ativo
      const isCurrentlyActiveSuperAdmin =
        existingTarget?.role === 'super_admin' && existingTarget.active;
      const willRemainActiveSuperAdmin =
        parsed.data.role === 'super_admin' && parsed.data.active !== false;

      if (isCurrentlyActiveSuperAdmin && !willRemainActiveSuperAdmin) {
        const otherActiveSuperAdmins = currentUsers.filter(
          (u) =>
            u.role === 'super_admin' &&
            u.active &&
            u.id !== existingTarget.id &&
            u.email.toLowerCase() !== emailLower,
        );
        if (otherActiveSuperAdmins.length === 0) {
          res.status(409).json({
            ok: false,
            error: {
              code: 'LAST_SUPER_ADMIN_PROTECTED',
              message:
                'Operação bloqueada: não é permitido rebaixar ou desativar o último Super Admin ativo.',
            },
          });
          return;
        }
      }

      const targetId = existingTarget?.id ?? docId;
      const saved = await store.setDoc('admin_users', targetId, {
        email: emailLower,
        display_name: parsed.data.display_name || emailLower.split('@')[0] || 'Usuário Admin',
        role: parsed.data.role,
        active: parsed.data.active,
        updated_at: nowIso,
      });

      res.json({
        ok: true,
        user: normalizeAdminUserDoc(saved),
      });
    } catch (error) {
      const failure = classifyFirestoreFailure(error);
      res.status(failure.status).json({
        ok: false,
        error: {
          code: failure.code,
          message: `Não foi possível salvar o usuário em admin_users: ${failure.detail}`,
        },
      });
    }
  });

  router.delete('/rbac/admin-users/:id', async (req: Request, res: Response) => {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!SAFE_ID_PATTERN.test(id)) {
      res.status(400).json({
        ok: false,
        error: { code: 'INVALID_ID', message: 'Identificador de usuário administrativo inválido.' },
      });
      return;
    }

    try {
      const existingDocs = await store.listCollection('admin_users', 200);
      const currentUsers = getEffectiveAdminUsers(existingDocs);
      const target = currentUsers.find((u) => u.id === id);

      if (target && target.role === 'super_admin' && target.active) {
        const otherActiveSuperAdmins = currentUsers.filter(
          (u) => u.role === 'super_admin' && u.active && u.id !== target.id,
        );
        if (otherActiveSuperAdmins.length === 0) {
          res.status(409).json({
            ok: false,
            error: {
              code: 'LAST_SUPER_ADMIN_PROTECTED',
              message: 'Operação bloqueada: não é permitido remover o último Super Admin ativo.',
            },
          });
          return;
        }
      }

      await store.deleteDoc('admin_users', id);
      res.json({ ok: true, deleted_id: id });
    } catch (error) {
      const failure = classifyFirestoreFailure(error);
      res.status(failure.status).json({
        ok: false,
        error: {
          code: failure.code,
          message: `Não foi possível revogar o acesso em admin_users: ${failure.detail}`,
        },
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Console de Governança & Database Explorer (visão consolidada real)
  // ---------------------------------------------------------------------------
  router.get('/governance/overview', async (req: Request, res: Response) => {
    const forceRefresh = req.query.force === '1' || req.query.refresh === '1';
    if (isLiveStore && !forceRefresh && overviewCache && overviewCache.expiresAt > Date.now()) {
      res.json(overviewCache.payload);
      return;
    }

    const safeList = async (
      path: string,
      limit = 500,
    ): Promise<{
      ok: boolean;
      docs: Array<Record<string, unknown> & { id: string }>;
      error?: unknown;
    }> => {
      try {
        const docs = await store.listCollection(path, limit);
        return { ok: true, docs };
      } catch (error) {
        return { ok: false, docs: [], error };
      }
    };

    const nowMs = Date.now();
    const freshCutoffIso = new Date(nowMs - STORE_SKU_FRESH_TTL_MS).toISOString();

    const [
      catalogRes,
      storeSkuRes,
      storeSkuStats,
      adminUsersRes,
      auditSessionsRes,
      productTaxonomyRes,
      pipelineJobsRes,
      pipelineSettingsDoc,
      storeIndexCheckpointDoc,
      rootUsersRes,
    ] = await Promise.all([
      safeList('global_products_catalog', 2000),
      safeList('store_sku_index', 1500),
      store.getStoreSkuIndexStats
        ? store.getStoreSkuIndexStats(freshCutoffIso).catch(() => null)
        : Promise.resolve(null),
      safeList('admin_users', 100),
      Promise.resolve({ ok: true, docs: [] as Array<Record<string, unknown> & { id: string }> }),
      safeList('product_taxonomy', 800),
      safeList('pipeline_jobs', 100),
      store.getDoc('config', 'pipeline_automation').catch(() => null),
      store.getDoc('config', 'store_ean_index_status').catch(() => null),
      safeList('users', 100),
    ]);

    const activeTaxonomyByKey = new Map<string, TaxonomyNodeHealthRef>();
    for (const nodeDoc of productTaxonomyRes.docs) {
      if (nodeDoc.active === false) continue;
      const ptk = readStr(nodeDoc, ['product_type_key']).toLowerCase() || nodeDoc.id.toLowerCase();
      if (!ptk) continue;
      const rawDim =
        nodeDoc.dimensional_profile && typeof nodeDoc.dimensional_profile === 'object'
          ? (nodeDoc.dimensional_profile as Record<string, unknown>)
          : null;
      activeTaxonomyByKey.set(ptk, {
        product_type_key: ptk,
        categoria_macro: readStr(nodeDoc, ['categoria_macro']) || null,
        subcategoria: readStr(nodeDoc, ['subcategoria']) || null,
        produto_generico: readStr(nodeDoc, ['produto_generico']) || null,
        onde_guardamos_efetivo: readStr(nodeDoc, ['onde_guardamos_efetivo']) || null,
        dimensional_profile: rawDim
          ? {
              unit: typeof rawDim.unit === 'string' ? rawDim.unit : null,
              price_basis: typeof rawDim.price_basis === 'string' ? rawDim.price_basis : null,
            }
          : null,
      });
    }

    const firestoreOk = catalogRes.ok || storeSkuRes.ok || adminUsersRes.ok;
    if (!firestoreOk) {
      const primaryErr =
        catalogRes.error ??
        adminUsersRes.error ??
        storeSkuRes.error;
      const classified = classifyFirestoreFailure(primaryErr);
      res.status(classified.status).json({
        ok: false,
        project_id: FIREBASE_PROJECT_ID,
        database_id: FIREBASE_DATABASE_ID,
        error: {
          code: classified.code,
          message: classified.detail,
        },
      });
      return;
    }

    const activeUserIds = await store.discoverActiveUserIds(40).catch(() => []);
    const geminiStatus = getGeminiServerStatus(deps?.geminiEnv);

    // Carrega subcoleções reais de todos os usuários descobertos + métricas de usuários/listas
    const [userBatches, usersAndListsMetrics] = await Promise.all([
      Promise.all(
        activeUserIds.map(async (uid) => {
          const [expanded, compras, prefs, metricas, userAuditSessions] = await Promise.all([
            safeList(`users/${uid}/itens_expandidos`, 400),
            safeList(`users/${uid}/compras`, 200),
            safeList(`users/${uid}/preferencias_itens`, 300),
            safeList(`users/${uid}/metricas_previsoes`, 300),
            safeList(`users/${uid}/audit_shopping_sessions`, 100),
          ]);
          return {
            uid,
            expanded: expanded.docs,
            compras: compras.docs,
            prefs: prefs.docs,
            metricas: metricas.docs,
            auditSessions: userAuditSessions.docs,
          };
        }),
      ),
      store.getUsersAndListsMetrics
        ? store.getUsersAndListsMetrics(activeUserIds).catch(() => ({
            registeredUsersTotal: activeUserIds.length,
            closedListsTotal: 0,
            activeListsTotal: 0,
          }))
        : Promise.resolve({
            registeredUsersTotal: activeUserIds.length,
            closedListsTotal: 0,
            activeListsTotal: 0,
          }),
    ]);

    const mergedAuditSessions = new Map<string, Record<string, unknown> & { id: string }>();
    for (const doc of auditSessionsRes.docs) {
      mergedAuditSessions.set(doc.id, doc);
    }
    for (const batch of userBatches) {
      for (const doc of batch.auditSessions) {
        if (!mergedAuditSessions.has(doc.id)) {
          mergedAuditSessions.set(doc.id, {
            ...doc,
            uid: typeof doc.uid === 'string' && doc.uid.trim() ? doc.uid : batch.uid,
          });
        }
      }
    }
    const checkoutAudit = summarizeCheckoutAccuracyAudit(Array.from(mergedAuditSessions.values()));

    // 1. Catálogo Master (16 colunas) + Contadores de integridade e taxonomia
    let missingCanonicalKey = 0;
    let externalBreadcrumbs = 0;
    let missingLocation = 0;
    let invalidMacro = 0;
    let pendingReviewCount = 0;
    let criticalAnomalies = 0;
    let manualOverrideCount = 0;

    const macroCounts: Record<string, number> = {};
    const subCounts: Record<string, number> = {};
    const locationCounts: Record<string, number> = {};

    for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) {
      macroCounts[macro] = 0;
    }
    for (const loc of OFFICIAL_STORAGE_LOCATIONS) {
      locationCounts[loc] = 0;
    }

    const catalogMasterRows = catalogRes.docs.map((doc) => {
      const canonical = readCanonicalGlobalCatalogDoc(doc, doc.id);
      const productTypeKey = canonical.product_type_key;
      const taxNode = productTypeKey
        ? activeTaxonomyByKey.get(productTypeKey.toLowerCase()) ?? null
        : null;

      const categoriaMacro = canonical.category_macro || taxNode?.categoria_macro || '';
      const subcategoria = canonical.subcategory || taxNode?.subcategoria || '';
      const produtoGenerico = taxNode?.produto_generico || canonical.produto_generico || '';
      const productTypeLabel =
        taxNode?.produto_generico || canonical.product_type_label || produtoGenerico;
      const ondeGuardamos = canonical.storage_location || taxNode?.onde_guardamos_efetivo || '';

      const descricao = canonical.clean_display_name || doc.id;
      const descricaoOriginal =
        readStr(doc, ['descricao_raw', 'descricaoOriginal', 'descricao_original', 'descricao', 'nome']) ||
        descricao;
      const cleanDisplayName = canonical.clean_display_name
        ? stripImproperUnitSuffix(canonical.clean_display_name) || canonical.clean_display_name
        : null;
      const gtin = canonical.gtin;
      const brand = normalizeBrand(canonical.brand ?? '');
      const marca = brand ?? '';
      const source = canonical.source || 'catalogo';
      const ncm = [readStr(doc, ['ncm_code', 'ncm']), readStr(doc, ['ncm_description'])]
        .filter(Boolean)
        .join(' - ');
      const gpc = [readStr(doc, ['gpc_code', 'gpc']), readStr(doc, ['gpc_description', 'gpc_label'])]
        .filter(Boolean)
        .join(' - ');
      const tamanho =
        canonical.net_quantity ||
        (canonical.unit_multiplier && canonical.measurement_unit
          ? `${canonical.unit_multiplier}${canonical.measurement_unit}`
          : '');
      const foto = sanitizeImageUrl(canonical.image_url ?? '');
      const commercialName = readStr(doc, ['commercial_name']) || cleanDisplayName;
      const rawGtinSource = readStr(doc, ['gtin_source']).toLowerCase();
      const gtinSource: 'sefaz' | 'store_lookup' | 'none' =
        rawGtinSource === 'sefaz' || rawGtinSource === 'store_lookup' || rawGtinSource === 'none'
          ? rawGtinSource
          : gtin
            ? 'sefaz'
            : 'none';
      const rawEnrichmentSource = readStr(doc, ['enrichment_source']).toLowerCase();
      const enrichmentSource: 'store_catalog' | 'bluesoft_cosmos' | 'open_food_facts' | 'none' =
        rawEnrichmentSource === 'store_catalog' ||
        rawEnrichmentSource === 'bluesoft_cosmos' ||
        rawEnrichmentSource === 'open_food_facts' ||
        rawEnrichmentSource === 'none'
          ? rawEnrichmentSource
          : foto
            ? 'store_catalog'
            : 'none';
      const enrichmentUpdatedAt =
        typeof doc.enrichment_updated_at === 'string' && doc.enrichment_updated_at.trim()
          ? doc.enrichment_updated_at.trim()
          : null;
      const eanLookupStatus = readStr(doc, ['ean_lookup_status']) || null;
      const eanLookupCheckedAt =
        typeof doc.ean_lookup_checked_at === 'string' && doc.ean_lookup_checked_at.trim()
          ? doc.ean_lookup_checked_at.trim()
          : null;
      const unidadeEfetiva =
        canonical.measurement_unit ||
        taxNode?.dimensional_profile?.unit ||
        readStr(doc, ['unidade_efetiva', 'unidade', 'unit']) ||
        null;
      const priceBasis =
        readStr(doc, ['price_basis']) ||
        taxNode?.dimensional_profile?.price_basis ||
        (!gtin && unidadeEfetiva && /^(kg|g|gr)$/i.test(unidadeEfetiva.trim())
          ? 'PER_WEIGHT'
          : null);
      const manualCommercialOverride = doc.manual_commercial_override === true;
      const manualOverride = canonical.manual_override;
      const createdAt = canonical.created_at || resolveDocCreatedAt(doc);
      const updatedAt =
        canonical.updated_at || resolveDocUpdatedAt(doc, null, ['curated_at', 'auto_classified_at']);

      const hydratedForAudit: Record<string, unknown> = {
        ...doc,
        gtin,
        clean_display_name: cleanDisplayName ?? canonical.clean_display_name,
        brand,
        marca,
        product_type_key: productTypeKey,
        category_macro: categoriaMacro,
        categoria_macro: categoriaMacro,
        subcategory: subcategoria,
        subcategoria,
        storage_location: ondeGuardamos,
        onde_guardamos_efetivo: ondeGuardamos,
        comodo: ondeGuardamos,
        produto_generico: produtoGenerico,
        product_type_label: productTypeLabel,
        image_url: foto,
        measurement_unit: unidadeEfetiva,
        unidade_efetiva: unidadeEfetiva,
        price_basis: priceBasis,
        net_quantity: canonical.net_quantity,
        manual_override: manualOverride,
        needs_curation: canonical.needs_curation,
        source,
      };

      const health = evaluateCatalogSkuHealth(hydratedForAudit, activeTaxonomyByKey);
      const contamination = isContaminatedCatalogTaxonomy(hydratedForAudit);
      const hasValidKey = Boolean(productTypeKey && isValidCanonicalProductTypeKey(productTypeKey));
      const hasBreadcrumb =
        containsRetailerBreadcrumb(productTypeLabel) ||
        containsRetailerBreadcrumb(subcategoria) ||
        containsRetailerBreadcrumb(produtoGenerico) ||
        /[>»]/.test(productTypeLabel);
      const hasValidMacro = isExactOfficialCategoriaMacro(categoriaMacro);
      const hasValidLoc = Boolean(ondeGuardamos && ondeGuardamos.toLowerCase() !== 'outro');
      const hasRawCode =
        looksLikeRawReceiptCode(productTypeLabel) ||
        looksLikeRawReceiptCode(produtoGenerico) ||
        !sanitizeCanonicalGenericName(produtoGenerico);

      const anomalyReasons: string[] = [];
      if (!hasValidKey) {
        missingCanonicalKey += 1;
        anomalyReasons.push('Chave canônica inválida');
      }
      if (hasBreadcrumb) {
        externalBreadcrumbs += 1;
        anomalyReasons.push('Breadcrumb externo (>)');
      }
      if (!hasValidMacro) {
        invalidMacro += 1;
        anomalyReasons.push('Categoria macro fora do padrão');
      }
      if (!hasValidLoc) {
        missingLocation += 1;
        anomalyReasons.push('Sem cômodo definido');
      }
      if (hasRawCode) {
        anomalyReasons.push('Nome genérico bruto/ausente');
      }
      if (isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })) {
        anomalyReasons.push('Subcategoria legada/ausente');
      }

      const isCritical = !hasValidKey || hasBreadcrumb || !hasValidMacro;
      const needsReview =
        anomalyReasons.length > 0 ||
        canonical.needs_curation === true ||
        (!manualOverride && contamination.contaminated);

      if (manualOverride) manualOverrideCount += 1;
      if (needsReview) pendingReviewCount += 1;
      if (isCritical && !manualOverride) criticalAnomalies += 1;

      if (hasValidMacro) {
        macroCounts[categoriaMacro] = (macroCounts[categoriaMacro] ?? 0) + 1;
        if (subcategoria && !isLegacyTaxonomyValue(subcategoria, { treatOutrosAsLegacy: true })) {
          const subKey = `${categoriaMacro}::${subcategoria}`;
          subCounts[subKey] = (subCounts[subKey] ?? 0) + 1;
        }
      }
      if (hasValidLoc) {
        locationCounts[ondeGuardamos] = (locationCounts[ondeGuardamos] ?? 0) + 1;
      }

      return {
        id: doc.id,
        foto,
        image_url: foto,
        clean_display_name: cleanDisplayName,
        commercial_name: commercialName,
        brand,
        catalog_status: health.catalog_status,
        gtin: gtin ?? '',
        gtin_source: gtinSource,
        enrichment_source: enrichmentSource,
        enrichment_updated_at: enrichmentUpdatedAt,
        enrichment_dismissed: doc.enrichment_dismissed === true,
        ean_lookup_status: eanLookupStatus,
        ean_lookup_checked_at: eanLookupCheckedAt,
        price_basis: priceBasis,
        unidade_efetiva: unidadeEfetiva,
        manual_commercial_override: manualCommercialOverride,
        descricao,
        descricao_original: descricaoOriginal,
        marca,
        source,
        onde_guardamos_efetivo: ondeGuardamos,
        categoria_macro: categoriaMacro,
        subcategoria,
        produto_generico: produtoGenerico,
        product_type_key: productTypeKey,
        product_type_label: productTypeLabel,
        ncm,
        gpc,
        tamanho,
        manual_override: manualOverride,
        needs_review: needsReview,
        critical_anomaly: isCritical && !manualOverride,
        anomaly_reasons: anomalyReasons,
        created_at: createdAt,
        updated_at: updatedAt,
      };
    });

    // 2. Itens Expandidos, Cupons Lidos e Preferências Manuais (agregados de todos os usuários descobertos)
    const itensExpandidosRows: Array<Record<string, unknown>> = [];
    const comprasLidasRows: Array<Record<string, unknown>> = [];
    const preferenciasUsuarioRows: Array<Record<string, unknown>> = [];
    const deparaMap = new Map<string, Record<string, unknown>>();
    let totalItensLidosEmCupons = 0;

    for (const userBucket of userBatches) {
      const metricByKey = new Map<string, Record<string, unknown>>();
      for (const m of userBucket.metricas) {
        const key = readStr(m, ['product_type_key']) || m.id;
        metricByKey.set(key, m);
      }

      for (const item of userBucket.expanded) {
        const ptk = readStr(item, ['product_type_key']);
        const metric = ptk ? metricByKey.get(ptk) : undefined;
        itensExpandidosRows.push({
          id: item.id,
          uid: userBucket.uid,
          compra_id: readStr(item, ['compra_id']),
          data_compra: toIsoDate(item.data_compra ?? item.data_emissao),
          mercado: readStr(item, ['mercado', 'estabelecimento']),
          descricao_original: readStr(item, [
            'descricao_original',
            'descricaoOriginal',
            'descricao_raw',
            'descricao',
          ]),
          produto_generico: readStr(item, ['produto_generico']),
          product_type_key: ptk,
          categoria_macro: readStr(item, ['categoria_macro']),
          subcategoria: readStr(item, ['subcategoria']),
          onde_guardamos_efetivo: readStr(item, ['onde_guardamos_efetivo', 'comodo']),
          quantidade_efetiva: readNum(item, ['quantidade_efetiva', 'quantidade']),
          unidade_efetiva: readStr(item, ['unidade_efetiva', 'unidade']),
          preco_unitario_efetivo: readNum(item, ['preco_unitario_efetivo', 'valor_unitario']),
          average_cycle_days: readNum(metric ?? item, ['average_cycle_days']),
          days_until_next: readNum(metric ?? item, ['days_until_next']),
          next_purchase_date: toIsoDate((metric ?? item).next_purchase_date),
          urgency_status: readStr(metric ?? item, ['urgency_status']),
          created_at: resolveDocCreatedAt(item),
          updated_at: resolveDocUpdatedAt(item),
        });
      }

      for (const compra of userBucket.compras) {
        const rawItems = Array.isArray(compra.itens)
          ? compra.itens
          : Array.isArray(compra.items)
            ? compra.items
            : [];
        totalItensLidosEmCupons += rawItems.length;
        const rawMercado =
          readStr(compra, [
            'estabelecimento',
            'mercado',
            'supermercado',
            'rede',
            'store_name',
            'emitente',
          ]) || 'Mercado não identificado';
        const mercado = normalizarSupermercado(rawMercado) || rawMercado;
        const compraCreatedAt = resolveDocCreatedAt(compra);
        const compraUpdatedAt = resolveDocUpdatedAt(compra, null, ['core_ingested_at']);

        comprasLidasRows.push({
          id: compra.id,
          uid: userBucket.uid,
          mercado,
          data_emissao: toIsoDate(compra.data_emissao ?? compra.data_compra ?? compra.created_at),
          valor_total: readNum(compra, ['valor_total', 'valorTotal', 'total_amount', 'total']),
          itens_count: rawItems.length,
          source: readStr(compra, ['core_ingestion_source', 'source', 'origem']) || 'nfce',
          status: readStr(compra, ['core_ingestion_status', 'status']) || 'registrada',
          created_at: compraCreatedAt,
          updated_at: compraUpdatedAt,
        });

        for (const rawEntry of rawItems) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const r = rawEntry as Record<string, unknown>;
          const rawDesc = readStr(r, ['descricaoOriginal', 'descricao_raw', 'descricao', 'nome']);
          if (!rawDesc) continue;
          const deparaKey = buildSupermarketDeparaDocId(mercado, rawDesc);
          if (!deparaMap.has(deparaKey)) {
            deparaMap.set(deparaKey, {
              id: sanitizeFirestoreDocId(deparaKey).slice(0, 120),
              supermercado: mercado,
              descricao_cupom: rawDesc,
              catalog_id: readStr(r, ['catalog_id', 'catalog_doc_id', 'catalogId']),
              gtin: extractCanonicalEan(r.ean) ?? extractCanonicalEan(r.gtin) ?? '',
              produto_generico: readStr(r, ['produto_generico']),
              product_type_key: readStr(r, ['product_type_key']),
              categoria_macro: readStr(r, ['categoria_macro']),
              subcategoria: readStr(r, ['subcategoria']),
              onde_guardamos_efetivo: readStr(r, ['onde_guardamos_efetivo', 'comodo']),
              gpc: readStr(r, ['gpc']),
              created_at: compraCreatedAt,
              updated_at: compraUpdatedAt,
            });
          }
        }
      }

      for (const pref of userBucket.prefs) {
        preferenciasUsuarioRows.push({
          id: pref.id,
          uid: userBucket.uid,
          product_type_key: readStr(pref, ['product_type_key']) || pref.id,
          display_name: readStr(pref, [
            'display_name',
            'descricao_generica_customizada',
            'product_type_label',
            'produto_generico',
          ]),
          categoria_macro: readStr(pref, ['custom_categoria_macro', 'categoria_macro']),
          subcategoria: readStr(pref, ['custom_subcategoria', 'subcategoria']),
          onde_guardamos_efetivo: readStr(pref, [
            'custom_onde_guardamos_efetivo',
            'onde_guardamos_efetivo',
            'comodo',
          ]),
          custom_cycle_days: readNum(pref, ['custom_cycle_days', 'average_cycle_days']),
          manual_override: pref.manual_override === true || pref.user_override === true,
          created_at: resolveDocCreatedAt(pref),
          updated_at: resolveDocUpdatedAt(pref),
        });
      }
    }

    // Complementa De-Para com itens do catálogo que possuam trilha de supermercado em GPC/source
    for (const row of catalogMasterRows) {
      if (row.gpc && containsRetailerBreadcrumb(row.gpc)) {
        const rawMarketFromGpc = row.gpc.split(/[>»]/)[0]?.trim() || 'Varejo';
        const marketFromGpc = normalizarSupermercado(rawMarketFromGpc) || rawMarketFromGpc;
        const key = buildSupermarketDeparaDocId(marketFromGpc, row.descricao_original);
        if (!deparaMap.has(key)) {
          deparaMap.set(key, {
            id: key,
            supermercado: marketFromGpc,
            descricao_cupom: row.descricao_original,
            catalog_id: row.id,
            gtin: row.gtin,
            produto_generico: row.produto_generico,
            product_type_key: row.product_type_key,
            categoria_macro: row.categoria_macro,
            subcategoria: row.subcategoria,
            onde_guardamos_efetivo: row.onde_guardamos_efetivo,
            gpc: row.gpc,
            created_at: row.created_at,
            updated_at: row.updated_at,
          });
        }
      }
    }

    const supermarketDeparaRows = Array.from(deparaMap.values()).slice(0, 400);

    // 3. Cache das Redes Ativas (`store_sku_index`) — TTL 36h + contagem server-side exata
    const activeManagedNetworks = getManagedOverviewNetworks();
    const networkStatsMap = new Map<
      string,
      {
        id: string;
        pipeline_slug: string;
        name: string;
        cached_items: number;
        fresh_items: number;
        stale_items: number;
        last_updated_at: string | null;
        status: 'saudavel' | 'parcial' | 'vazio';
      }
    >();

    for (const net of activeManagedNetworks) {
      networkStatsMap.set(net.name, {
        id: net.id,
        pipeline_slug: net.pipeline_slug,
        name: net.name,
        cached_items: 0,
        fresh_items: 0,
        stale_items: 0,
        last_updated_at: null,
        status: 'vazio',
      });
    }

    const economizarCacheRows = storeSkuRes.docs.map((doc) => {
      const rawMarket =
        readStr(doc, ['network', 'market', 'mercado', 'rede', 'store', 'supermercado']) || doc.id;
      const detectedNetwork = detectFourNetworkName(rawMarket) ?? rawMarket;
      const createdAt = resolveDocCreatedAt(doc);
      const lastSeenAt = toIsoDate(doc.last_seen_at ?? doc.lastSeenAt);
      const baseUpdatedAt = resolveDocUpdatedAt(doc, null, ['cached_at', 'fetched_at', 'timestamp']);
      const updatedAt =
        lastSeenAt && (!baseUpdatedAt || Date.parse(lastSeenAt) > Date.parse(baseUpdatedAt))
          ? lastSeenAt
          : baseUpdatedAt;
      const updatedMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
      const isFresh = Number.isFinite(updatedMs) && nowMs - updatedMs <= STORE_SKU_FRESH_TTL_MS;
      const price = readNum(doc, ['price', 'effective_price', 'preco']) ?? 0;
      const rawRegular = readNum(doc, ['regular_price', 'preco_regular', 'list_price']);
      const regularPrice = rawRegular !== null && rawRegular >= price ? rawRegular : price;
      const rawPromo = readNum(doc, ['promo_price']);
      const promoPrice =
        rawPromo !== null && rawPromo > 0 && rawPromo < regularPrice
          ? rawPromo
          : regularPrice > price && price > 0
            ? price
            : null;
      const rawLoyalty = readNum(doc, ['loyalty_price']);
      const loyaltyPrice =
        rawLoyalty !== null && rawLoyalty > 0 && price > 0 && rawLoyalty < price
          ? rawLoyalty
          : null;
      const descontoPercent =
        regularPrice > price && regularPrice > 0
          ? Math.round(((regularPrice - price) / regularPrice) * 1000) / 10
          : 0;
      const unitMultiplier = readNum(doc, ['unit_multiplier']);
      const measurementUnit = readStr(doc, ['measurement_unit', 'unit', 'unidade']) || 'un';
      const basePeso =
        unitMultiplier && unitMultiplier > 0 && measurementUnit
          ? `${unitMultiplier} ${measurementUnit}`
          : measurementUnit;
      const inStock = doc.in_stock !== false;
      const statusCache = !inStock ? 'Indisponível' : isFresh ? 'Fresco' : 'Expirado';
      const productTypeKey = readStr(doc, ['mapped_product_type_key', 'product_type_key']);
      const descricao =
        readStr(doc, ['store_product_name', 'descricao', 'nome']) || doc.id;
      const storeCategoryPath = readStr(doc, ['store_category_path']) || null;
      const gtin = readStr(doc, ['gtin']) || null;
      const storeSkuId = readStr(doc, ['store_sku_id']) || null;

      const netEntry = networkStatsMap.get(detectedNetwork);
      if (netEntry) {
        netEntry.cached_items += 1;
        if (isFresh) netEntry.fresh_items += 1;
        else netEntry.stale_items += 1;
        if (
          updatedAt &&
          (!netEntry.last_updated_at || Date.parse(updatedAt) > Date.parse(netEntry.last_updated_at))
        ) {
          netEntry.last_updated_at = updatedAt;
        }
      }

      return {
        id: doc.id,
        rede: detectedNetwork,
        network: rawMarket,
        store_sku_id: storeSkuId,
        gtin,
        product_type_key: productTypeKey,
        descricao,
        preco: price,
        effective_price: price,
        preco_oferta: price,
        regular_price: regularPrice,
        preco_regular: regularPrice,
        promo_price: promoPrice,
        loyalty_price: loyaltyPrice,
        desconto_percent: descontoPercent,
        price_basis: /^(kg|g|gr)$/i.test(measurementUnit) ? 'PER_WEIGHT' : 'PER_UNIT',
        net_quantity_base: unitMultiplier,
        base_peso: basePeso,
        store_category_path: storeCategoryPath,
        unidade: measurementUnit,
        in_stock: inStock,
        image_url: sanitizeImageUrl(readStr(doc, ['image_url'])),
        product_url: readStr(doc, ['product_url']) || null,
        status_cache: statusCache,
        created_at: createdAt,
        updated_at: updatedAt,
      };
    });

    if (storeSkuStats) {
      for (const [networkName, exactCount] of Object.entries(storeSkuStats.byNetwork)) {
        const netEntry = networkStatsMap.get(networkName);
        if (!netEntry) continue;
        const resolvedTotal = Math.max(exactCount, netEntry.cached_items);
        const serverFresh = storeSkuStats.freshByNetwork?.[networkName];
        if (typeof serverFresh === 'number' && Number.isFinite(serverFresh)) {
          const clampedFresh = Math.max(0, Math.min(resolvedTotal, Math.trunc(serverFresh)));
          netEntry.cached_items = resolvedTotal;
          netEntry.fresh_items = clampedFresh;
          netEntry.stale_items = Math.max(0, resolvedTotal - clampedFresh);
        } else if (exactCount > netEntry.cached_items) {
          const sampleTotal = netEntry.cached_items;
          const extra = exactCount - sampleTotal;
          const freshRatio = sampleTotal > 0 ? netEntry.fresh_items / sampleTotal : 0;
          const extraFresh = Math.round(extra * freshRatio);
          netEntry.cached_items = exactCount;
          netEntry.fresh_items += extraFresh;
          netEntry.stale_items = Math.max(0, exactCount - netEntry.fresh_items);
        }
        const serverLastUpdated = storeSkuStats.lastUpdatedByNetwork?.[networkName];
        if (
          serverLastUpdated &&
          (!netEntry.last_updated_at ||
            Date.parse(serverLastUpdated) > Date.parse(netEntry.last_updated_at))
        ) {
          netEntry.last_updated_at = serverLastUpdated;
        }
      }
    }

    const cache4RedesTotal = storeSkuStats?.total ?? economizarCacheRows.length;

    const rawLastRunByNetwork =
      storeIndexCheckpointDoc &&
      typeof storeIndexCheckpointDoc.last_run_by_network === 'object' &&
      storeIndexCheckpointDoc.last_run_by_network !== null
        ? (storeIndexCheckpointDoc.last_run_by_network as Record<string, unknown>)
        : {};
    const rawRecentRunsByNetwork =
      storeIndexCheckpointDoc &&
      typeof storeIndexCheckpointDoc.recent_runs_by_network === 'object' &&
      storeIndexCheckpointDoc.recent_runs_by_network !== null
        ? (storeIndexCheckpointDoc.recent_runs_by_network as Record<string, unknown>)
        : {};

    const networksHealth = Array.from(networkStatsMap.values()).map((n) => {
      const pipelineSlug = n.pipeline_slug || n.id;
      const lastRunRaw = rawLastRunByNetwork[pipelineSlug];
      const recentRunsRaw = rawRecentRunsByNetwork[pipelineSlug];
      return {
        ...n,
        pipeline_slug: pipelineSlug,
        last_pipeline_run:
          lastRunRaw && typeof lastRunRaw === 'object' && !Array.isArray(lastRunRaw)
            ? (lastRunRaw as Record<string, unknown>)
            : null,
        recent_pipeline_runs: Array.isArray(recentRunsRaw)
          ? (recentRunsRaw as Array<Record<string, unknown>>).slice(0, 5)
          : [],
        status:
          n.cached_items === 0
            ? ('vazio' as const)
            : n.fresh_items > 0
              ? ('saudavel' as const)
              : ('parcial' as const),
      };
    });

    // 4. Taxonomia oficial (`product_taxonomy` + mapa canônico de `taxonomy.ts`) + contagens de SKUs
    const taxonomySubcategoryEntries: Array<{ categoria_macro: string; subcategoria: string }> = [];
    for (const nodeDoc of productTaxonomyRes.docs) {
      if (nodeDoc.active === false) continue;
      const macro = readStr(nodeDoc, ['categoria_macro']);
      const sub = readStr(nodeDoc, ['subcategoria']);
      if (macro && sub) {
        taxonomySubcategoryEntries.push({ categoria_macro: macro, subcategoria: sub });
      }
    }
    const subcategoriesByMacro = buildSubcategoriesByMacroMap(taxonomySubcategoryEntries);

    const taxonomyTree = OFFICIAL_CATEGORIA_MACRO_LIST.map((macro) => {
      const subs = subcategoriesByMacro[macro] ?? [];
      return {
        categoria_macro: macro,
        sku_count: macroCounts[macro] ?? 0,
        subcategorias: subs.map((sub) => ({
          nome: sub,
          sku_count: subCounts[`${macro}::${sub}`] ?? 0,
        })),
      };
    });

    const storageLocationsTree = OFFICIAL_STORAGE_LOCATIONS.map((loc) => ({
      comodo: loc,
      sku_count: locationCounts[loc] ?? 0,
    }));

    // 5. Sessão RBAC e política de acesso
    const adminUsers = getEffectiveAdminUsers(adminUsersRes.docs);
    const primaryAdmin =
      adminUsers.find((u) => u.role === 'super_admin' && u.active) ?? adminUsers[0];
    const tokenConfigured = getConfiguredToken(deps?.apiToken) !== null;

    const totalCatalog = catalogMasterRows.length;
    const classifiedCount = Math.max(0, totalCatalog - pendingReviewCount);
    const classifiedPercent =
      totalCatalog > 0 ? Math.round((classifiedCount / totalCatalog) * 100) : 0;

    // 6. Bloco Analytics Executivo (derivado dos dados já carregados em cache — zero varreduras extras)
    let receiptsXml = 0;
    let receiptsQr = 0;
    let receiptsOther = 0;
    let totalPredictionsCount = 0;
    const basalV6UidSet = new Set<string>();

    for (const userDoc of rootUsersRes.docs) {
      const candidate =
        (userDoc.household_profile as Record<string, unknown> | undefined) ??
        (userDoc.householdProfile as Record<string, unknown> | undefined) ??
        null;
      if (parseHouseholdBasalProfile(candidate)) {
        basalV6UidSet.add(userDoc.id);
      }
    }

    const importedByMacro: Record<string, number> = {};
    const importedByLocation: Record<string, number> = {};
    for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) importedByMacro[macro] = 0;
    for (const loc of OFFICIAL_STORAGE_LOCATIONS) importedByLocation[loc] = 0;
    let unassignedMacroItems = 0;
    let unassignedLocationItems = 0;

    for (const userBucket of userBatches) {
      totalPredictionsCount += userBucket.metricas.length;
      for (const metric of userBucket.metricas) {
        const origin = readStr(metric, ['prediction_source', 'cycle_origin', 'source']).toLowerCase();
        if (origin.includes('basal')) {
          basalV6UidSet.add(userBucket.uid);
        }
      }
      for (const compra of userBucket.compras) {
        const rawSource = readStr(compra, [
          'core_ingestion_source',
          'ingestion_source',
          'source',
          'origem',
          'tipo_importacao',
        ]).toLowerCase();
        const hasXmlSignal =
          rawSource.includes('xml') ||
          rawSource.includes('gmail') ||
          rawSource.includes('email') ||
          Boolean(compra.xml_raw || compra.nfe_xml);
        const hasQrSignal =
          !hasXmlSignal &&
          (rawSource.includes('qr') ||
            rawSource.includes('nfce') ||
            rawSource.includes('sefaz') ||
            rawSource.includes('mobile') ||
            rawSource.includes('scan') ||
            Boolean(compra.url_qrcode || compra.qr_url || compra.qrcode_url));
        if (hasXmlSignal) receiptsXml += 1;
        else if (hasQrSignal) receiptsQr += 1;
        else receiptsOther += 1;
      }
      for (const item of userBucket.expanded) {
        const macro = readStr(item, ['categoria_macro']);
        if (macro && isExactOfficialCategoriaMacro(macro)) {
          importedByMacro[macro] = (importedByMacro[macro] ?? 0) + 1;
        } else {
          unassignedMacroItems += 1;
        }
        const loc = readStr(item, ['onde_guardamos_efetivo', 'comodo']);
        if (loc && Object.prototype.hasOwnProperty.call(importedByLocation, loc)) {
          importedByLocation[loc] = (importedByLocation[loc] ?? 0) + 1;
        } else {
          unassignedLocationItems += 1;
        }
      }
    }

    // Classificação & Cobertura Comercial sobre catalogMasterRows
    let aiClassifiedCount = 0;
    let pendingClassificationCount = 0;
    let eanAndPhotoCount = 0;
    let eanOnlyCount = 0;
    let missingEanIndustrialCount = 0;
    let weighableNaCount = 0;
    let weighableWithPhotoCount = 0;
    let eanSourceSefazCount = 0;
    let eanSourceStoreLookupCount = 0;
    let readySkusTotal = 0;
    let readyIncludingWeighablesTotal = 0;

    for (const row of catalogMasterRows) {
      if (!row.manual_override) {
        if (row.needs_review) pendingClassificationCount += 1;
        else aiClassifiedCount += 1;
      }

      const hasValidTaxonomy = !row.needs_review;
      const hasEan = Boolean(row.gtin && row.gtin.trim().length > 0);
      const hasPhoto = Boolean(row.foto && row.foto.trim().length > 0);
      const isWeighable =
        row.price_basis === 'PER_WEIGHT' ||
        row.ean_lookup_status === 'not_applicable' ||
        (!hasEan &&
          typeof row.unidade_efetiva === 'string' &&
          /^(kg|g|gr)$/i.test(row.unidade_efetiva.trim()));

      if (hasEan) {
        if (row.gtin_source === 'store_lookup') eanSourceStoreLookupCount += 1;
        else eanSourceSefazCount += 1;
      }

      if (isWeighable) {
        weighableNaCount += 1;
        if (hasPhoto) weighableWithPhotoCount += 1;
        if (hasValidTaxonomy) readyIncludingWeighablesTotal += 1;
      } else {
        if (hasEan && hasPhoto) {
          eanAndPhotoCount += 1;
          if (hasValidTaxonomy) {
            readySkusTotal += 1;
            readyIncludingWeighablesTotal += 1;
          }
        } else if (hasEan) {
          eanOnlyCount += 1;
        } else {
          missingEanIndustrialCount += 1;
        }
      }
    }

    // Cobertura dos 125 nós ativos da `product_taxonomy` por Macro, Cômodo e 4 Redes
    const activeNodesByMacro: Record<string, number> = {};
    const activeNodesByLocation: Record<string, number> = {};
    for (const macro of OFFICIAL_CATEGORIA_MACRO_LIST) activeNodesByMacro[macro] = 0;
    for (const loc of OFFICIAL_STORAGE_LOCATIONS) activeNodesByLocation[loc] = 0;

    const mappedNodesByNetwork: Record<string, number> = {};
    const mappedPathsByNetwork: Record<string, number> = {};
    for (const net of activeManagedNetworks) {
      mappedNodesByNetwork[net.id] = 0;
      mappedPathsByNetwork[net.id] = 0;
    }

    let totalActiveTaxonomyNodes = 0;
    let nodesWithDimensional = 0;
    let nodesWithBasalDays = 0;
    let nodesMappedAnyNetwork = 0;
    let nodesMappedAll4Networks = 0;

    for (const nodeDoc of productTaxonomyRes.docs) {
      if (nodeDoc.active === false) continue;
      totalActiveTaxonomyNodes += 1;

      const nodeMacro = readStr(nodeDoc, ['categoria_macro']);
      if (nodeMacro && Object.prototype.hasOwnProperty.call(activeNodesByMacro, nodeMacro)) {
        activeNodesByMacro[nodeMacro] = (activeNodesByMacro[nodeMacro] ?? 0) + 1;
      }
      const nodeLoc = readStr(nodeDoc, ['onde_guardamos_efetivo']);
      if (nodeLoc && Object.prototype.hasOwnProperty.call(activeNodesByLocation, nodeLoc)) {
        activeNodesByLocation[nodeLoc] = (activeNodesByLocation[nodeLoc] ?? 0) + 1;
      }

      const rawDim =
        nodeDoc.dimensional_profile && typeof nodeDoc.dimensional_profile === 'object'
          ? (nodeDoc.dimensional_profile as Record<string, unknown>)
          : null;
      if (rawDim && typeof rawDim.price_basis === 'string' && rawDim.price_basis.trim()) {
        nodesWithDimensional += 1;
      }

      const rawBasal = readNum(nodeDoc, ['default_basal_days']);
      if (rawBasal !== null && rawBasal > 0) {
        nodesWithBasalDays += 1;
      }

      const mappedRecord =
        nodeDoc.mapped_store_categories && typeof nodeDoc.mapped_store_categories === 'object'
          ? (nodeDoc.mapped_store_categories as Record<string, unknown>)
          : {};
      let mappedNetworkCount = 0;
      for (const net of activeManagedNetworks) {
        const rawList = mappedRecord[net.pipeline_slug] ?? mappedRecord[net.id];
        const paths = Array.isArray(rawList)
          ? rawList.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : [];
        if (paths.length > 0) {
          mappedNetworkCount += 1;
          mappedNodesByNetwork[net.id] = (mappedNodesByNetwork[net.id] ?? 0) + 1;
          mappedPathsByNetwork[net.id] = (mappedPathsByNetwork[net.id] ?? 0) + paths.length;
        }
      }
      if (mappedNetworkCount > 0) nodesMappedAnyNetwork += 1;
      if (activeManagedNetworks.length > 0 && mappedNetworkCount === activeManagedNetworks.length) {
        nodesMappedAll4Networks += 1;
      }
    }

    // Pulso da Fila Zero-Touch (`pipeline_jobs`) e Rotina Diária (`config/pipeline_automation` com fallback legado)
    let queuePending = 0;
    let queueProcessing = 0;
    let queueCompleted = 0;
    let queueFailed = 0;
    let lastJobCompletedAt: string | null = null;
    let lastJobAt: string | null = null;

    const normalizedJobs = pipelineJobsRes.docs.map((jobDoc) => {
      const status = readStr(jobDoc, ['status']).toLowerCase() || 'pending';
      if (status === 'pending') queuePending += 1;
      else if (status === 'processing' || status === 'running') queueProcessing += 1;
      else if (status === 'completed' || status === 'done' || status === 'ok') queueCompleted += 1;
      else if (status === 'failed' || status === 'error') queueFailed += 1;

      const updatedAt = resolveDocUpdatedAt(jobDoc, null, ['completed_at', 'finished_at', 'started_at']);
      const completedAt = toIsoDate(jobDoc.completed_at ?? jobDoc.finished_at);
      if (updatedAt && (!lastJobAt || Date.parse(updatedAt) > Date.parse(lastJobAt))) {
        lastJobAt = updatedAt;
      }
      if (
        (status === 'completed' || status === 'done' || status === 'ok') &&
        (completedAt ?? updatedAt)
      ) {
        const refTs = completedAt ?? updatedAt!;
        if (!lastJobCompletedAt || Date.parse(refTs) > Date.parse(lastJobCompletedAt)) {
          lastJobCompletedAt = refTs;
        }
      }

      return {
        ...jobDoc,
        status,
        created_at: resolveDocCreatedAt(jobDoc),
        updated_at: updatedAt,
      };
    });

    normalizedJobs.sort((a, b) => {
      const ta = a.updated_at ? Date.parse(a.updated_at) : 0;
      const tb = b.updated_at ? Date.parse(b.updated_at) : 0;
      return tb - ta;
    });

    const dailyPipelinePulse = {
      daily_auto_enabled: pipelineSettingsDoc ? pipelineSettingsDoc.daily_auto_enabled !== false : true,
      daily_run_hour_brt:
        pipelineSettingsDoc && typeof pipelineSettingsDoc.daily_run_hour_brt === 'number'
          ? pipelineSettingsDoc.daily_run_hour_brt
          : 4,
      last_daily_run_date:
        pipelineSettingsDoc && typeof pipelineSettingsDoc.last_daily_run_date === 'string'
          ? pipelineSettingsDoc.last_daily_run_date
          : null,
      last_daily_run_at: pipelineSettingsDoc
        ? toIsoDate(pipelineSettingsDoc.last_daily_run_at)
        : null,
      last_full_run_at: pipelineSettingsDoc
        ? toIsoDate(pipelineSettingsDoc.last_full_run_at)
        : null,
      last_nfe_realtime_at: pipelineSettingsDoc
        ? toIsoDate(pipelineSettingsDoc.last_nfe_realtime_at)
        : null,
    };

    const eligiblePackagedSkusTotal = Math.max(0, totalCatalog - weighableNaCount);
    const dedupRatio =
      totalCatalog > 0
        ? Math.round((itensExpandidosRows.length / totalCatalog) * 10) / 10
        : 0;

    const responsePayload = {
      ok: true,
      generated_at: new Date().toISOString(),
      project_id: FIREBASE_PROJECT_ID,
      database_id: FIREBASE_DATABASE_ID,
      session: {
        email: primaryAdmin?.email ?? DEFAULT_PRIMARY_ADMIN_EMAIL,
        display_name: primaryAdmin?.display_name ?? 'Super Admin',
        role: primaryAdmin?.role ?? 'super_admin',
        role_label: 'Super Admin (super_admin)',
        policy_label: tokenConfigured ? 'Bearer Restrito · RBAC Ativo' : 'RBAC Ativo · Nuvem',
      },
      anomalies: {
        critical: criticalAnomalies,
        total: pendingReviewCount,
        breakdown: {
          missing_canonical_key: missingCanonicalKey,
          external_breadcrumbs: externalBreadcrumbs,
          invalid_macro: invalidMacro,
          missing_location: missingLocation,
        },
      },
      kpis: {
        catalog_total: totalCatalog,
        catalog_classified: classifiedCount,
        catalog_classified_percent: classifiedPercent,
        catalog_manual_override: manualOverrideCount,
        catalog_pending: pendingReviewCount,
        compras_total: comprasLidasRows.length,
        itens_lidos_total: totalItensLidosEmCupons,
        itens_expandidos_total: itensExpandidosRows.length,
        preferencias_total: preferenciasUsuarioRows.length,
        active_users_count: activeUserIds.length,
        active_user_ids: activeUserIds,
        cache_4_redes_total: cache4RedesTotal,
        registered_users_total: usersAndListsMetrics.registeredUsersTotal,
        closed_lists_total: usersAndListsMetrics.closedListsTotal,
        active_lists_total: usersAndListsMetrics.activeListsTotal,
        firestore_ok: firestoreOk,
        gemini_ok: geminiStatus.configured,
        gemini_model: geminiStatus.model || CURATION_GEMINI_MODEL,
        gemini_status_label: geminiStatus.status_label,
      },
      networks: networksHealth,
      checkout_audit: checkoutAudit,
      analytics: {
        funnel: {
          active_users: activeUserIds.length,
          registered_users: usersAndListsMetrics.registeredUsersTotal,
          basal_v6_users: basalV6UidSet.size,
          receipts_total: comprasLidasRows.length,
          receipts_xml: receiptsXml,
          receipts_qr: receiptsQr,
          receipts_other: receiptsOther,
          expanded_items_total: itensExpandidosRows.length,
          unique_skus_total: totalCatalog,
          ready_skus_total: readySkusTotal,
          ready_including_weighables_total: readyIncludingWeighablesTotal,
          eligible_packaged_skus_total: eligiblePackagedSkusTotal,
          predictions_total: totalPredictionsCount,
          dedup_ratio: dedupRatio,
        },
        classification_breakdown: {
          ai_classified: aiClassifiedCount,
          manual_override: manualOverrideCount,
          pending_review: pendingClassificationCount,
          total: totalCatalog,
        },
        commercial_breakdown: {
          ean_and_photo: eanAndPhotoCount,
          ean_only: eanOnlyCount,
          missing_ean_industrial: missingEanIndustrialCount,
          weighable_na: weighableNaCount,
          weighable_with_photo: weighableWithPhotoCount,
          ean_source_sefaz: eanSourceSefazCount,
          ean_source_store_lookup: eanSourceStoreLookupCount,
          total: totalCatalog,
        },
        taxonomy_125: {
          total_active_nodes: totalActiveTaxonomyNodes,
          nodes_with_dimensional: nodesWithDimensional,
          nodes_with_basal_days: nodesWithBasalDays,
          nodes_mapped_any_network: nodesMappedAnyNetwork,
          nodes_mapped_all_4_networks: nodesMappedAll4Networks,
          unassigned_macro_items: unassignedMacroItems,
          unassigned_location_items: unassignedLocationItems,
          by_macro: OFFICIAL_CATEGORIA_MACRO_LIST.map((macro) => ({
            categoria_macro: macro,
            active_nodes: activeNodesByMacro[macro] ?? 0,
            sku_count: macroCounts[macro] ?? 0,
            imported_items_count: importedByMacro[macro] ?? 0,
          })),
          by_location: OFFICIAL_STORAGE_LOCATIONS.map((loc) => ({
            comodo: loc,
            active_nodes: activeNodesByLocation[loc] ?? 0,
            sku_count: locationCounts[loc] ?? 0,
            imported_items_count: importedByLocation[loc] ?? 0,
          })),
          by_network: networksHealth.map((net) => {
            const mappedNodes = mappedNodesByNetwork[net.id] ?? 0;
            const mappedPercent =
              totalActiveTaxonomyNodes > 0
                ? Math.round((mappedNodes / totalActiveTaxonomyNodes) * 100)
                : 0;
            return {
              id: net.id,
              name: net.name,
              mapped_nodes: mappedNodes,
              mapped_percent: mappedPercent,
              total_paths: mappedPathsByNetwork[net.id] ?? 0,
              cached_items: net.cached_items,
              fresh_items: net.fresh_items,
              stale_items: net.stale_items,
              status: net.status,
              last_updated_at: net.last_updated_at,
            };
          }),
        },
        operations_pulse: {
          zero_touch_queue: {
            total_jobs: normalizedJobs.length,
            pending: queuePending,
            processing: queueProcessing,
            completed: queueCompleted,
            failed: queueFailed,
            last_completed_at: lastJobCompletedAt,
            last_job_at: lastJobAt,
            recent_jobs: normalizedJobs.slice(0, 12),
          },
          daily_pipeline: dailyPipelinePulse,
        },
      },
      taxonomy: {
        macros: taxonomyTree,
        locations: storageLocationsTree,
      },
      datasets: {
        catalog_master: catalogMasterRows,
        supermarket_depara: supermarketDeparaRows,
        itens_expandidos: itensExpandidosRows,
        compras_lidas: comprasLidasRows,
        preferencias_usuario: preferenciasUsuarioRows,
        economizar_cache: economizarCacheRows,
      },
    };

    if (isLiveStore && firestoreOk) {
      overviewCache = {
        expiresAt: Date.now() + OVERVIEW_CACHE_TTL_MS,
        payload: responsePayload,
      };
    }

    res.json(responsePayload);
  });

  return router;
}
