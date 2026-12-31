import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import {
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  getDb,
} from '../config/firebase.ts';
import { RECOMPRA_COLLECTIONS } from '../jobs/firestoreRepo.ts';
import { serializeCanonicalGlobalCatalogPatch } from '../engines/globalCatalogSchema.ts';
import { hasVerifiedSuperAdminSession } from '../services/adminSessionAuthService.ts';

export interface CollectionDescriptor {
  name: string;
  label: string;
  description: string;
}

export const LEGACY_EMPTY_ROOT_COLLECTIONS: ReadonlySet<string> = new Set([
  'store_ean_index',
  'market_price_cache',
  'supermarket_depara',
  'economizar_cache',
  'product_similarity_edges',
  'ean_mappings',
  'depara_amazon_xlsm',
  'recompra_admin_compras',
  'recompra_admin_itens',
  'processed_imports',
  'products',
  'shopping_list',
  'audit_shopping_sessions',
  'system_settings',
  'master_taxonomy',
  'app_roles_permissions',
]);

export const KNOWN_RECOMPRA_COLLECTIONS: ReadonlyArray<CollectionDescriptor> = [
  {
    name: 'users',
    label: 'users',
    description: 'Usuários do Recompra e suas subcoleções operacionais.',
  },
  {
    name: 'global_products_catalog',
    label: 'global_products_catalog',
    description: 'Catálogo global de produtos (schema canônico de 22 campos).',
  },
  {
    name: 'product_taxonomy',
    label: 'product_taxonomy',
    description: 'Taxonomia fechada de nós comerciais e regras basais.',
  },
  {
    name: 'store_sku_index',
    label: 'store_sku_index',
    description: 'Índice determinístico de ofertas e SKUs das redes parceiras ativas.',
  },
  {
    name: 'store_category_trees',
    label: 'store_category_trees',
    description: 'Árvores de gôndolas e de-para determinístico das redes.',
  },
  {
    name: 'amazon_recomenda_categories',
    label: 'amazon_recomenda_categories',
    description: 'Categorias e opções curadas do baralho Recompra Recomenda (Amazon Brasil).',
  },
  {
    name: 'config',
    label: 'config',
    description: 'Configurações administrativas e checkpoints operacionais.',
  },
  {
    name: 'admin_users',
    label: 'admin_users',
    description: 'Usuários e papéis RBAC do Console Administrativo.',
  },
  {
    name: RECOMPRA_COLLECTIONS.pipelineRuns,
    label: 'pipeline_runs',
    description: 'Histórico de execuções e chaves de idempotência.',
  },
  {
    name: 'usage_batches',
    label: 'usage_batches',
    description: 'Lotes de telemetria de uso enviados pelo aplicativo Mobile.',
  },
  {
    name: 'api_telemetry_daily',
    label: 'api_telemetry_daily',
    description: 'Contadores diários agregados de consumo de APIs e provedores.',
  },
  {
    name: 'bluesoft_cosmos_sandbox',
    label: 'bluesoft_cosmos_sandbox',
    description: 'Sandbox de enriquecimento e auditoria de respostas da API Bluesoft Cosmos.',
  },
  {
    name: 'discovery_catalog',
    label: 'discovery_catalog',
    description: 'Catálogo de itens e referências de descoberta de produtos.',
  },
  {
    name: 'pipeline_jobs',
    label: 'pipeline_jobs',
    description: 'Jobs assíncronos e estado operacional de pipelines do Core.',
  },
  {
    name: 'inbound_email_receipts',
    label: 'inbound_email_receipts',
    description: 'Cupons fiscais e recibos recebidos por ingestão de e-mail.',
  },
  {
    name: 'ai_prompt_registry',
    label: 'ai_prompt_registry',
    description: 'Registro versionado de prompts e configurações de modelos de IA.',
  },
  {
    name: 'marketing_campaigns',
    label: 'marketing_campaigns',
    description: 'Campanhas de marketing e comunicações operacionais.',
  },
];

const KNOWN_COLLECTION_MAP = new Map<string, CollectionDescriptor>(
  KNOWN_RECOMPRA_COLLECTIONS.map((item) => [item.name, item]),
);

const PREFERRED_USER_SUBCOLLECTIONS: ReadonlyArray<string> = [
  'compras',
  'itens_expandidos',
  'metricas_previsoes',
  'preferencias_itens',
  'shopping_list',
  'feedback',
];

export const CURATED_OVERRIDE_FIELDS: ReadonlySet<string> = new Set([
  'categoria_macro',
  'subcategoria',
  'produto_generico',
  'product_type_key',
  'product_type_label',
  'onde_guardamos_efetivo',
  'display_name',
]);

const FORBIDDEN_FIELD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'id',
]);

const SEGMENT_PATTERN = /^[a-zA-Z0-9._:@-]{1,128}$/;

export interface AdminDocumentRecord {
  id: string;
  manual_override?: boolean;
  [key: string]: unknown;
}

export interface AdminUserSummary {
  uid: string;
  email?: string;
  displayName?: string;
  role?: string;
  exists: boolean;
}

export interface AdminCollectionsAdapter {
  listRootCollections(): Promise<string[]>;
  listUsers(limit: number): Promise<AdminUserSummary[]>;
  listDocumentSubcollections(collectionPath: string, docId: string): Promise<string[]>;
  listDocuments(
    collectionPath: string,
    limit: number,
  ): Promise<AdminDocumentRecord[]>;
  getDocument(
    collectionPath: string,
    docId: string,
  ): Promise<AdminDocumentRecord | null>;
  patchDocument(
    collectionPath: string,
    docId: string,
    updates: Record<string, unknown>,
  ): Promise<AdminDocumentRecord>;
}

export interface AdminCollectionsRouterDeps {
  adapter?: AdminCollectionsAdapter;
  apiToken?: string;
}

/**
 * Valida caminho de coleção ou subcoleção do Firestore (1, 3 ou 5 segmentos:
 * `colecao`, `colecao/docId/subcolecao` ou `colecao/docId/subcolecao/docId2/sub2`),
 * bloqueando traversal (`..`) e formatos inválidos.
 */
export function validateCollectionPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^\/+|\/+$/g, '');
  if (trimmed.length === 0 || trimmed.includes('..')) {
    throw new RangeError('Caminho de coleção inválido.');
  }

  const segments = trimmed.split('/');
  if (segments.length !== 1 && segments.length !== 3 && segments.length !== 5) {
    throw new RangeError(
      'Informe uma coleção raiz (ex.: users) ou subcoleção válida (ex.: users/uid_1/compras).',
    );
  }

  for (const segment of segments) {
    if (!SEGMENT_PATTERN.test(segment)) {
      throw new RangeError(`Segmento de caminho inválido: "${segment}".`);
    }
  }

  return segments.join('/');
}

const PrimitiveFieldValueSchema = z.union([
  z.string().max(1000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const ListDocumentsQuerySchema = z.object({
  collection: z.string().trim().min(1).max(380),
  search: z.string().trim().max(160).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const ListUsersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const UserUidParamSchema = z.object({
  uid: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'UID de usuário inválido.'),
});

export const PatchDocumentPayloadSchema = z.object({
  collection: z.string().trim().min(1).max(380),
  doc_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SEGMENT_PATTERN, 'doc_id inválido.'),
  updates: z
    .record(z.string().min(1).max(64), PrimitiveFieldValueSchema)
    .refine((obj) => Object.keys(obj).length > 0, {
      message: 'Informe ao menos um campo para atualização.',
    }),
  set_manual_override: z.boolean().optional(),
  confirm_override_edit: z.boolean().optional(),
});

export interface PreparedDocumentPatch {
  ok: true;
  sanitizedUpdates: Record<string, unknown>;
  touchesCuratedFields: boolean;
  resultingManualOverride: boolean;
}

export interface RejectedDocumentPatch {
  ok: false;
  status: number;
  code: string;
  message: string;
}

/**
 * Valida campos editáveis e aplica a proteção de `manual_override === true`
 * antes de gravar qualquer alteração parcial no Firestore.
 */
export function validateAndPrepareDocumentPatch(params: {
  existing: AdminDocumentRecord | null;
  updates: Record<string, string | number | boolean | null>;
  setManualOverride?: boolean;
  confirmOverrideEdit?: boolean;
}): PreparedDocumentPatch | RejectedDocumentPatch {
  if (!params.existing) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_FOUND',
      message: 'Documento não encontrado na coleção selecionada.',
    };
  }

  const sanitizedUpdates: Record<string, unknown> = {};
  let touchesCuratedFields = false;

  for (const [key, value] of Object.entries(params.updates)) {
    if (FORBIDDEN_FIELD_KEYS.has(key) || !/^[a-zA-Z0-9_]+$/.test(key)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_FIELD_KEY',
        message: `Campo não permitido para edição: "${key}".`,
      };
    }

    if (CURATED_OVERRIDE_FIELDS.has(key)) {
      touchesCuratedFields = true;
    }

    sanitizedUpdates[key] = typeof value === 'string' ? value.trim() : value;
  }

  const alreadyLocked = params.existing.manual_override === true;

  if (alreadyLocked && touchesCuratedFields && params.confirmOverrideEdit !== true) {
    return {
      ok: false,
      status: 409,
      code: 'MANUAL_OVERRIDE_LOCKED',
      message:
        'Este documento possui curadoria soberana (manual_override: true). Confirme explicitamente a alteração para editar campos curados.',
    };
  }

  const resultingManualOverride =
    params.setManualOverride !== undefined
      ? params.setManualOverride
      : alreadyLocked || touchesCuratedFields;

  sanitizedUpdates.manual_override = resultingManualOverride;
  sanitizedUpdates.updated_at = new Date().toISOString();

  return {
    ok: true,
    sanitizedUpdates,
    touchesCuratedFields,
    resultingManualOverride,
  };
}

function getConfiguredApiToken(explicitToken?: string): string | null {
  const raw = explicitToken ?? process.env.RECOMPRA_API_TOKEN;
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

function serializeFirestoreValue(value: unknown, depth = 0): unknown {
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
    return value.map((item) => serializeFirestoreValue(item, depth + 1));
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
        out[k] = serializeFirestoreValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function serializeDocumentData(
  docId: string,
  rawData: Record<string, unknown>,
  meta?: { createTime?: { toDate: () => Date }; updateTime?: { toDate: () => Date } },
): AdminDocumentRecord {
  const serialized = serializeFirestoreValue(rawData) as Record<string, unknown>;
  const createdFallback = meta?.createTime ? meta.createTime.toDate().toISOString() : null;
  const updatedFallback = meta?.updateTime ? meta.updateTime.toDate().toISOString() : null;
  const createdAt =
    serialized.created_at ?? serialized.createdAt ?? serialized.criado_em ?? createdFallback;
  const updatedAt =
    serialized.updated_at ??
    serialized.updatedAt ??
    serialized.serverUpdatedAt ??
    serialized.atualizado_em ??
    updatedFallback;

  return {
    ...serialized,
    id: docId,
    created_at: createdAt ?? null,
    updated_at: updatedAt ?? null,
  };
}

function sortSubcollectionNames(names: ReadonlyArray<string>): string[] {
  const rank = new Map<string, number>(
    PREFERRED_USER_SUBCOLLECTIONS.map((name, idx) => [name, idx]),
  );
  return [...names].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });
}

function filterDocumentsBySearch(
  docs: ReadonlyArray<AdminDocumentRecord>,
  search?: string,
): AdminDocumentRecord[] {
  if (!search || search.trim().length === 0) {
    return [...docs];
  }
  const needle = search
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  return docs.filter((doc) => {
    const serialized = JSON.stringify(doc)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return serialized.includes(needle);
  });
}

function readOptionalString(data: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = data[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function createFirestoreAdminAdapter(): AdminCollectionsAdapter {
  return {
    async listRootCollections(): Promise<string[]> {
      const db = getDb();
      const cols = await db.listCollections();
      return cols.map((c) => c.id).sort((a, b) => a.localeCompare(b));
    },

    async listUsers(limit: number): Promise<AdminUserSummary[]> {
      const db = getDb();
      const uidSet = new Set<string>();

      const extractUidFromPath = (docPath: string): string | null => {
        const parts = docPath.split('/');
        if (parts.length >= 4 && parts[0] === 'users' && parts[1]) {
          return parts[1];
        }
        return null;
      };

      const [expandedSnap, comprasSnap, rootRefs] = await Promise.all([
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
          .collection('users')
          .listDocuments()
          .catch(() => []),
      ]);

      if (expandedSnap) {
        for (const doc of expandedSnap.docs) {
          const uid = extractUidFromPath(doc.ref.path);
          if (uid) uidSet.add(uid);
        }
      }
      if (comprasSnap) {
        for (const doc of comprasSnap.docs) {
          const uid = extractUidFromPath(doc.ref.path);
          if (uid) uidSet.add(uid);
        }
      }
      for (const ref of rootRefs) {
        if (ref.id) uidSet.add(ref.id);
      }

      const sortedUids = Array.from(uidSet)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, limit);

      if (sortedUids.length === 0) {
        return [];
      }

      const docRefs = sortedUids.map((uid) => db.collection('users').doc(uid));
      const snaps = await db.getAll(...docRefs);
      return snaps.map((snap) => {
        const data = snap.exists ? ((snap.data() as Record<string, unknown>) ?? {}) : {};
        return {
          uid: snap.id,
          email: readOptionalString(data, ['email', 'userEmail', 'correo']),
          displayName: readOptionalString(data, ['displayName', 'display_name', 'name', 'nome']),
          role: readOptionalString(data, ['role', 'perfil']),
          exists: snap.exists,
        };
      });
    },

    async listDocumentSubcollections(collectionPath: string, docId: string): Promise<string[]> {
      const db = getDb();
      const cols = await db.collection(collectionPath).doc(docId).listCollections();
      return sortSubcollectionNames(cols.map((c) => c.id));
    },

    async listDocuments(
      collectionPath: string,
      limit: number,
    ): Promise<AdminDocumentRecord[]> {
      const db = getDb();
      const snap = await db.collection(collectionPath).limit(limit).get();
      return snap.docs.map((doc) =>
        serializeDocumentData(doc.id, (doc.data() as Record<string, unknown>) ?? {}, {
          createTime: doc.createTime,
          updateTime: doc.updateTime,
        }),
      );
    },

    async getDocument(
      collectionPath: string,
      docId: string,
    ): Promise<AdminDocumentRecord | null> {
      const db = getDb();
      const snap = await db.collection(collectionPath).doc(docId).get();
      if (!snap.exists) {
        return null;
      }
      return serializeDocumentData(snap.id, (snap.data() as Record<string, unknown>) ?? {}, {
        createTime: snap.createTime,
        updateTime: snap.updateTime,
      });
    },

    async patchDocument(
      collectionPath: string,
      docId: string,
      updates: Record<string, unknown>,
    ): Promise<AdminDocumentRecord> {
      const db = getDb();
      const docRef = db.collection(collectionPath).doc(docId);

      return db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existing = snap.exists ? ((snap.data() as Record<string, unknown>) ?? {}) : {};
        tx.set(docRef, updates, { merge: true });
        return serializeDocumentData(docId, {
          ...existing,
          ...updates,
        });
      });
    },
  };
}

function classifySafeConnectionReason(error: unknown): string {
  const err = error as { code?: number | string; message?: string } | undefined;
  const msg = err?.message ?? '';
  const code = String(err?.code ?? '');
  if (code === '8' || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(msg)) {
    return `Cota do Firestore excedida: ${msg.slice(0, 180)}`;
  }
  if (code === '7' || msg.includes('PERMISSION_DENIED')) {
    return 'Permissão IAM ausente para ler/editar o Firestore neste ambiente (PERMISSION_DENIED).';
  }
  if (msg.includes('Could not load the default credentials')) {
    return 'Credenciais ADC ou Service Account não configuradas neste ambiente.';
  }
  return msg.trim()
    ? `Firestore indisponível: ${msg.trim().slice(0, 180)}`
    : 'Firestore indisponível neste ambiente de preview.';
}

/**
 * Router administrativo dedicado para descoberta de coleções/subcoleções,
 * inspeção e edição controlada no Firestore (`zinc-shard-226315` /
 * `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`).
 */
export function createAdminCollectionsRouter(deps?: AdminCollectionsRouterDeps): Router {
  const router = express.Router();
  const adapter = deps?.adapter ?? createFirestoreAdminAdapter();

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

  router.get('/collections', async (req: Request, res: Response) => {
    const apiTokenConfigured = getConfiguredApiToken(deps?.apiToken) !== null;
    const includeLegacy =
      String(req.query.include_legacy ?? '').trim().toLowerCase() === 'true';

    try {
      const rawLiveCollections = await adapter.listRootCollections();
      const hiddenLegacyCollections = rawLiveCollections.filter((name) =>
        LEGACY_EMPTY_ROOT_COLLECTIONS.has(name),
      );
      const liveCollections = includeLegacy
        ? rawLiveCollections
        : rawLiveCollections.filter((name) => !LEGACY_EMPTY_ROOT_COLLECTIONS.has(name));
      const discoveredMeta: CollectionDescriptor[] = liveCollections.map((name) => {
        const known = KNOWN_COLLECTION_MAP.get(name);
        return (
          known ?? {
            name,
            label: name,
            description: 'Coleção raiz encontrada no Firestore.',
          }
        );
      });

      const mergedNames = Array.from(
        new Set([
          ...liveCollections,
          ...KNOWN_RECOMPRA_COLLECTIONS.map((c) => c.name),
        ]),
      );

      res.json({
        ok: true,
        connected: true,
        project_id: FIREBASE_PROJECT_ID,
        database_id: FIREBASE_DATABASE_ID,
        api_token_configured: apiTokenConfigured,
        include_legacy: includeLegacy,
        hidden_legacy_collections_count: includeLegacy ? 0 : hiddenLegacyCollections.length,
        known_collections: KNOWN_RECOMPRA_COLLECTIONS,
        discovered_collections: liveCollections,
        discovered_collection_details: discoveredMeta,
        all_collections: mergedNames,
      });
    } catch (error) {
      res.json({
        ok: true,
        connected: false,
        reason: classifySafeConnectionReason(error),
        project_id: FIREBASE_PROJECT_ID,
        database_id: FIREBASE_DATABASE_ID,
        api_token_configured: apiTokenConfigured,
        known_collections: KNOWN_RECOMPRA_COLLECTIONS,
        discovered_collections: [],
        discovered_collection_details: [],
        all_collections: KNOWN_RECOMPRA_COLLECTIONS.map((c) => c.name),
      });
    }
  });

  router.get('/users', async (req: Request, res: Response) => {
    const parsed = ListUsersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para listagem de usuários.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'query',
            message: i.message,
          })),
        },
      });
      return;
    }

    try {
      const users = await adapter.listUsers(parsed.data.limit);
      res.json({
        ok: true,
        connected: true,
        total: users.length,
        users,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        connected: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeConnectionReason(error),
        },
      });
    }
  });

  router.get('/users/:uid/subcollections', async (req: Request, res: Response) => {
    const parsed = UserUidParamSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_UID',
          message: 'UID de usuário inválido.',
        },
      });
      return;
    }

    const { uid } = parsed.data;
    try {
      const subIds = await adapter.listDocumentSubcollections('users', uid);
      res.json({
        ok: true,
        connected: true,
        uid,
        subcollections: subIds.map((id) => ({
          id,
          label: id,
          path: `users/${uid}/${id}`,
        })),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        connected: false,
        uid,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeConnectionReason(error),
        },
      });
    }
  });

  router.get('/collections/documents', async (req: Request, res: Response) => {
    const parsed = ListDocumentsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Parâmetros inválidos para consulta de coleção.',
          details: parsed.error.issues.map((i) => ({
            path: i.path.join('.') || 'query',
            message: i.message,
          })),
        },
      });
      return;
    }

    let validPath: string;
    try {
      validPath = validateCollectionPath(parsed.data.collection);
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

    try {
      const docs = await adapter.listDocuments(validPath, parsed.data.limit);
      const filtered = filterDocumentsBySearch(docs, parsed.data.search);
      res.json({
        ok: true,
        connected: true,
        collection: validPath,
        total_fetched: docs.length,
        total_matched: filtered.length,
        documents: filtered,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        connected: false,
        collection: validPath,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeConnectionReason(error),
        },
      });
    }
  });

  router.patch('/collections/document', async (req: Request, res: Response) => {
    const parsed = PatchDocumentPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Payload inválido para edição de documento.',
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
      validPath = validateCollectionPath(parsed.data.collection);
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

    try {
      const existing = await adapter.getDocument(validPath, parsed.data.doc_id);
      const prepared = validateAndPrepareDocumentPatch({
        existing,
        updates: parsed.data.updates,
        setManualOverride: parsed.data.set_manual_override,
        confirmOverrideEdit: parsed.data.confirm_override_edit,
      });

      if (!prepared.ok) {
        res.status(prepared.status).json({
          ok: false,
          error: {
            code: prepared.code,
            message: prepared.message,
          },
        });
        return;
      }

      const effectiveUpdates =
        validPath === 'global_products_catalog'
          ? (serializeCanonicalGlobalCatalogPatch(prepared.sanitizedUpdates, {
              existing,
              docId: parsed.data.doc_id,
              preserveManualOverride: false,
            }) as Record<string, unknown>)
          : prepared.sanitizedUpdates;

      const updated = await adapter.patchDocument(
        validPath,
        parsed.data.doc_id,
        effectiveUpdates,
      );

      res.json({
        ok: true,
        collection: validPath,
        doc_id: parsed.data.doc_id,
        manual_override: prepared.resultingManualOverride,
        document: updated,
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        error: {
          code: 'FIRESTORE_UNAVAILABLE',
          message: classifySafeConnectionReason(error),
        },
      });
    }
  });

  return router;
}
