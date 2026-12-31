import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  getRetailNetworkMetadata,
  normalizeOptionalRetailNetworkSlug,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  buildAlphanumericCompactSignature,
  buildSupermarketDeparaDocId,
  normalizarSupermercado,
  slugifySupermercadoRede,
  validateGs1Gtin,
} from '../engines/ingestion.ts';
import {
  extractCanonicalEan,
  isValidCanonicalProductTypeKey,
} from '../engines/taxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  extractValidCatalogTaxonomy,
  type CanonicalCatalogTaxonomySnapshot,
} from './catalogPropagationService.ts';
import {
  detectRetailerSlugFromText,
  FirestoreStoreCategoryTreeStore,
  getRegisteredStoreCategoryProviders,
  incorporateStoreCategoryPathIntoTree,
  normalizeStoreCategoryPathString,
  type StoreCategoryProvider,
  type StoreCategoryTreeStore,
} from './storeCategoryTreeService.ts';
import {
  FirestoreProductTaxonomyStore,
  incorporateMappedStoreCategoryIntoTaxonomyNode,
  type ProductTaxonomyNodeDoc,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';

export const AUDIT_SHOPPING_SESSIONS_COLLECTION = 'audit_shopping_sessions';

export interface OfficialPartnerNetwork {
  redeNome: string;
  deparaRedeSlug: string;
  taxonomyNetworkSlug: string;
}

const DEPARA_SLUG_OVERRIDES: Record<string, string> = {
  paodeacucar: 'pao_de_acucar',
  stmarche: 'st_marche',
  naturaldaterra: 'natural_da_terra',
};

function buildOfficialPartnerForSlug(taxonomyNetworkSlug: string): OfficialPartnerNetwork | null {
  const meta = getRetailNetworkMetadata(taxonomyNetworkSlug);
  if (!meta) return null;
  return {
    redeNome: meta.name,
    deparaRedeSlug: DEPARA_SLUG_OVERRIDES[meta.slug] ?? slugifySupermercadoRede(meta.name) ?? meta.slug,
    taxonomyNetworkSlug: meta.slug,
  };
}

function getOfficialPartnerBySlugMap(): Record<string, OfficialPartnerNetwork> {
  const map: Record<string, OfficialPartnerNetwork> = {};
  for (const net of RETAIL_NETWORK_REGISTRY) {
    const partner = buildOfficialPartnerForSlug(net.slug);
    if (partner) map[net.slug] = partner;
  }
  return map;
}

export interface ConfirmedSessionOfferCandidate {
  sessionId: string;
  sessionUid: string | null;
  partner: OfficialPartnerNetwork;
  description: string;
  assinaturaCompacta: string;
  productTypeKey: string | null;
  catalogId: string | null;
  gtin: string | null;
  codigoInternoLoja: string | null;
  storeCategoryPath: string | null;
  hasStoreOfferSignature: boolean;
  isSubstitute: boolean;
}

export interface ShoppingSessionsFeedbackStore {
  listAuditShoppingSessions(options?: {
    uid?: string;
    limit?: number;
  }): Promise<Array<Record<string, unknown> & { id: string }>>;
  listGlobalCatalog(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  listSupermarketDepara(limit?: number): Promise<Array<Record<string, unknown> & { id: string }>>;
  upsertSupermarketDepara(docId: string, data: Record<string, unknown>): Promise<void>;
}

export interface SyncShoppingSessionsParams {
  uid?: string;
  limit?: number;
  dryRun?: boolean;
  nowIso?: string;
}

export interface SyncShoppingSessionsSummary {
  ok: true;
  dry_run: boolean;
  uid_filter: string | null;
  sessions_scanned: number;
  closed_sessions_processed: number;
  skipped_legacy_sessions: number;
  confirmed_items_scanned: number;
  substitutes_scanned: number;
  depara_upserted: number;
  depara_unchanged: number;
  skipped_orphans: number;
  skipped_non_partner: number;
  skipped_quality_gate: number;
  taxonomy_paths_incorporated: number;
  taxonomy_paths_already_present: number;
  taxonomy_manual_preserved: number;
  tree_paths_incorporated: number;
  duration_ms: number;
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: ReadonlyArray<string>): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readObj(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): Record<string, unknown> | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
  }
  return null;
}

function normalizeCompare(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readPositiveNumber(
  obj: Record<string, unknown> | null | undefined,
  keys: ReadonlyArray<string>,
): number | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val.replace(',', '.').trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

const VALID_PRICE_BASES = new Set(['PER_PACK', 'PER_WEIGHT', 'PER_VOLUME']);

/**
 * Verifica se a oferta/item carrega a assinatura completa do contrato `StoreOffer` de 2 preços
 * (`effective_price`/`preco_oferta`, `regular_price`/`preco_regular`, `price_basis` e `store_category_path`).
 */
export function hasCompleteStoreOfferSignature(
  primary: Record<string, unknown>,
  fallbackEntry?: Record<string, unknown> | null,
): boolean {
  const effectivePrice =
    readPositiveNumber(primary, ['effective_price', 'preco_oferta']) ??
    readPositiveNumber(fallbackEntry, ['effective_price', 'preco_oferta']);
  const regularPrice =
    readPositiveNumber(primary, ['regular_price', 'preco_regular', 'list_price', 'listPrice']) ??
    readPositiveNumber(fallbackEntry, ['regular_price', 'preco_regular', 'list_price', 'listPrice']);
  const rawPriceBasis = (
    readStr(primary, ['price_basis', 'priceBasis']) ||
    readStr(fallbackEntry, ['price_basis', 'priceBasis'])
  ).toUpperCase();
  const hasPriceBasis = VALID_PRICE_BASES.has(rawPriceBasis);
  const rawCatPath =
    readStr(primary, [
      'store_category_path',
      'storeCategoryPath',
      'category_path',
      'category_breadcrumb',
      'breadcrumb',
      'department_path',
    ]) ||
    readStr(fallbackEntry, [
      'store_category_path',
      'storeCategoryPath',
      'category_path',
      'category_breadcrumb',
      'breadcrumb',
      'department_path',
    ]);

  return Boolean(effectivePrice !== null && regularPrice !== null && hasPriceBasis && rawCatPath);
}

/**
 * Verifica se a sessão fechada já pertence ao contrato completo `StoreOffer`
 * (excluindo sessões legadas anteriores à adoção do contrato de 2 preços + trilha departamental).
 */
export function hasStoreOfferSessionContract(
  sessionDoc: Record<string, unknown>,
  candidates: ReadonlyArray<ConfirmedSessionOfferCandidate>,
): boolean {
  if (candidates.some((c) => c.hasStoreOfferSignature)) {
    return true;
  }

  const contractVersion = readPositiveNumber(sessionDoc, [
    'store_offer_contract_version',
    'storeOfferContractVersion',
    'contract_version',
    'contractVersion',
    'schema_version',
    'schemaVersion',
  ]);
  const hasExplicitFlag =
    sessionDoc.store_offer_v2 === true ||
    sessionDoc.storeOfferV2 === true ||
    sessionDoc.store_offer_contract === true ||
    (contractVersion !== null && contractVersion >= 2);

  if (hasExplicitFlag) {
    return true;
  }

  const hasRegularBasketTotal =
    readPositiveNumber(sessionDoc, [
      'valorFinalCestaRegular',
      'valor_final_cesta_regular',
      'quoted_regular_total',
    ]) !== null;

  return hasRegularBasketTotal && candidates.some((c) => Boolean(c.storeCategoryPath));
}

const CATEGORY_STOP_WORDS = new Set([
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'para',
  'com',
  'sem',
  'por',
  'e',
  'ou',
  'a',
  'o',
  'as',
  'os',
  'no',
  'na',
  'nos',
  'nas',
  'outros',
  'geral',
  'produtos',
  'itens',
]);

function extractSemanticCategoryTokens(raw: string): Set<string> {
  const norm = normalizeCompare(raw).replace(/>/g, ' ');
  const tokens = new Set<string>();
  for (const part of norm.split(' ')) {
    if (part.length < 3 || CATEGORY_STOP_WORDS.has(part)) continue;
    // Normaliza plural simples em português (ex.: cafes -> cafe, frutas -> fruta)
    const stem = part.length > 4 && part.endsWith('s') ? part.slice(0, -1) : part;
    tokens.add(stem);
  }
  return tokens;
}

function splitNormalizedSegments(rawPath: string): string[] {
  return normalizeCompare(rawPath)
    .split('>')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Trava de qualidade departamental: valida se `store_category_path` da oferta é compatível
 * com `mapped_store_categories` do `product_type_key` na `product_taxonomy`, bloqueando
 * substitutos ruidosos de corredores incompatíveis.
 */
export function isStoreCategoryPathCompatibleWithMappedCategories(params: {
  storeCategoryPath: string | null;
  networkSlug: string;
  taxonomyNode: ProductTaxonomyNodeDoc | null;
}): boolean {
  const { storeCategoryPath, networkSlug, taxonomyNode } = params;
  if (!storeCategoryPath || !taxonomyNode) {
    return false;
  }

  const candSegments = splitNormalizedSegments(storeCategoryPath);
  if (candSegments.length === 0) return false;
  const candNorm = candSegments.join(' > ');
  const candLeaf = candSegments[candSegments.length - 1]!;

  const mappedByNet = taxonomyNode.mapped_store_categories ?? {};
  const networkMappedPaths = mappedByNet[networkSlug] ?? [];

  if (networkMappedPaths.length > 0) {
    for (const mapped of networkMappedPaths) {
      const mappedSegments = splitNormalizedSegments(mapped);
      if (mappedSegments.length === 0) continue;
      const mappedNorm = mappedSegments.join(' > ');
      const mappedLeaf = mappedSegments[mappedSegments.length - 1]!;

      // Match exato ou sub-corredor / ancestral direto
      if (
        candNorm === mappedNorm ||
        candNorm.startsWith(`${mappedNorm} >`) ||
        mappedNorm.startsWith(`${candNorm} >`)
      ) {
        return true;
      }

      // Mesmo corredor folha específico (2+ níveis) com departamento equivalente
      if (candSegments.length >= 2 && mappedSegments.length >= 2 && candLeaf === mappedLeaf) {
        return true;
      }

      // Mesmo departamento de topo + sobreposição semântica no corredor folha (ex.: "Laticínios > Leites UHT" vs "Laticínios > Leites")
      if (
        candSegments.length >= 2 &&
        mappedSegments.length >= 2 &&
        candSegments[0] === mappedSegments[0]
      ) {
        const candLeafTokens = extractSemanticCategoryTokens(candLeaf);
        const mappedLeafTokens = extractSemanticCategoryTokens(mappedLeaf);
        for (const tok of candLeafTokens) {
          if (mappedLeafTokens.has(tok)) {
            return true;
          }
        }
      }

      // Departamento único (ex.: Shopify St. Marche "Hortifrúti" vs "Hortifrúti > Frutas")
      if (mappedSegments.length === 1 && candSegments[0] === mappedSegments[0]) {
        return true;
      }
    }
    return false;
  }

  // Rede ainda sem caminho mapeado na taxonomia: exige alinhamento semântico com os
  // `mapped_store_categories` das demais redes ou com subcategoria/produto canônico do nó
  const otherNetworkPaths = Object.entries(mappedByNet)
    .filter(([slug]) => slug !== networkSlug)
    .flatMap(([, paths]) => paths);

  if (otherNetworkPaths.length === 0) {
    return false;
  }

  const referenceTokens = new Set<string>();
  for (const path of otherNetworkPaths) {
    const segs = splitNormalizedSegments(path);
    const leafOrAll = segs.length >= 2 ? segs.slice(1).join(' ') : segs.join(' ');
    for (const tok of extractSemanticCategoryTokens(leafOrAll)) {
      referenceTokens.add(tok);
    }
  }
  for (const extra of [taxonomyNode.subcategoria, taxonomyNode.produto_generico]) {
    if (extra) {
      for (const tok of extractSemanticCategoryTokens(extra)) {
        referenceTokens.add(tok);
      }
    }
  }

  const candidateFocus = candSegments.length >= 2 ? candSegments.slice(1).join(' ') : candSegments[0]!;
  const candTokens = extractSemanticCategoryTokens(candidateFocus);
  for (const tok of candTokens) {
    if (referenceTokens.has(tok)) {
      return true;
    }
  }

  return false;
}

/**
 * Normaliza qualquer variação de nome/slug de rede para uma das 4 redes parceiras oficiais.
 * Retorna `null` se não pertencer às 4 redes parceiras (Mambo, Pão de Açúcar, St. Marche, Natural da Terra).
 */
export function resolveOfficialPartnerNetwork(
  rawMarket: unknown,
  providers: ReadonlyArray<StoreCategoryProvider> = getRegisteredStoreCategoryProviders({
    includeOptional: true,
  }),
): OfficialPartnerNetwork | null {
  if (typeof rawMarket !== 'string') return null;
  const trimmed = rawMarket.trim();
  if (!trimmed) return null;

  const partnersBySlug = getOfficialPartnerBySlugMap();
  const directCanonical = normalizeOptionalRetailNetworkSlug(trimmed);
  if (directCanonical && partnersBySlug[directCanonical]) {
    return partnersBySlug[directCanonical]!;
  }

  const normalizedName = normalizarSupermercado(trimmed);
  const normalizedCanonical = normalizeOptionalRetailNetworkSlug(normalizedName);
  if (normalizedCanonical && partnersBySlug[normalizedCanonical]) {
    return partnersBySlug[normalizedCanonical]!;
  }

  const detectedSlug =
    detectRetailerSlugFromText(normalizedName, providers) ??
    detectRetailerSlugFromText(trimmed, providers);
  const detectedCanonical = detectedSlug
    ? normalizeOptionalRetailNetworkSlug(detectedSlug) ?? detectedSlug
    : null;
  if (detectedCanonical && partnersBySlug[detectedCanonical]) {
    return partnersBySlug[detectedCanonical]!;
  }

  const deparaSlug = slugifySupermercadoRede(normalizedName);
  const deparaCanonical = normalizeOptionalRetailNetworkSlug(deparaSlug);
  if (deparaCanonical && partnersBySlug[deparaCanonical]) {
    return partnersBySlug[deparaCanonical]!;
  }

  return null;
}

const OPEN_OR_CANCELLED_SESSION_STATUSES = new Set([
  'open',
  'aberta',
  'active',
  'ativa',
  'draft',
  'rascunho',
  'in_progress',
  'em_andamento',
  'cancelled',
  'cancelada',
  'abandoned',
  'abandonada',
]);

const CLOSED_SESSION_STATUSES = new Set([
  'closed',
  'fechada',
  'finalizada',
  'completed',
  'concluida',
  'concluída',
  'audited',
  'auditada',
  'archived',
  'confirmed',
  'confirmada',
  'checkout_completed',
]);

export function isClosedAuditShoppingSession(
  docId: string,
  doc: Record<string, unknown>,
): boolean {
  const status = readStr(doc, ['status', 'estado', 'state']).toLowerCase();
  if (status && OPEN_OR_CANCELLED_SESSION_STATUSES.has(status)) {
    return false;
  }
  if (
    doc.closed === true ||
    doc.fechada === true ||
    doc.finalizada === true ||
    doc.completed === true
  ) {
    return true;
  }
  if (status && CLOSED_SESSION_STATUSES.has(status)) {
    return true;
  }
  if (
    doc.closed_at ||
    doc.closedAt ||
    doc.fechada_em ||
    doc.finished_at ||
    doc.finishedAt ||
    doc.completed_at ||
    doc.completedAt ||
    doc.checkout_at
  ) {
    return true;
  }
  if (docId.startsWith('sess_')) {
    return true;
  }
  return false;
}

const REJECTED_ITEM_STATUSES = new Set([
  'cancelled',
  'cancelado',
  'removed',
  'removido',
  'rejected',
  'rejeitado',
  'skipped',
  'pulado',
  'unconfirmed',
  'pending',
  'pendente',
  'not_found',
  'missing',
]);

function isConfirmedItemEntry(
  item: Record<string, unknown>,
  substituteObj: Record<string, unknown> | null,
): boolean {
  const status = readStr(item, ['status', 'estado', 'confirmation_status', 'action']).toLowerCase();
  if (status && REJECTED_ITEM_STATUSES.has(status)) {
    return false;
  }
  if (substituteObj) {
    const subStatus = readStr(substituteObj, ['status', 'estado']).toLowerCase();
    if (subStatus && REJECTED_ITEM_STATUSES.has(subStatus)) {
      return false;
    }
    if (substituteObj.confirmed === false || substituteObj.selected === false) {
      return false;
    }
    return true;
  }
  if (
    item.confirmed === false ||
    item.selected === false ||
    item.purchased === false ||
    item.checked === false ||
    item.comprado === false
  ) {
    return false;
  }
  return true;
}

/**
 * Extrai itens e substitutos confirmados de uma sessão fechada em `audit_shopping_sessions`.
 */
export function extractConfirmedSessionOffers(
  sessionId: string,
  sessionDoc: Record<string, unknown>,
  providers: ReadonlyArray<StoreCategoryProvider> = getRegisteredStoreCategoryProviders(),
): {
  candidates: ConfirmedSessionOfferCandidate[];
  skippedNonPartner: number;
} {
  const sessionUid = readStr(sessionDoc, ['uid', 'user_id', 'userId']) || null;
  const sessionMarketRaw = readStr(sessionDoc, [
    'rede',
    'supermercado',
    'mercado',
    'market',
    'store',
    'store_name',
    'storeName',
    'selected_market',
    'selectedMarket',
    'winning_market',
    'winningMarket',
    'best_market',
    'rede_slug',
  ]);

  const arrayKeys = [
    'confirmed_items',
    'itens_confirmados',
    'items',
    'itens',
    'cart_items',
    'selected_offers',
    'products',
    'produtos',
    'substitutions',
    'substituicoes',
  ] as const;

  const rawEntries: Array<{ entry: Record<string, unknown>; fromSubstitutionsList: boolean }> = [];
  for (const key of arrayKeys) {
    const val = sessionDoc[key];
    if (!Array.isArray(val)) continue;
    for (const el of val) {
      if (el && typeof el === 'object' && !Array.isArray(el)) {
        rawEntries.push({
          entry: el as Record<string, unknown>,
          fromSubstitutionsList: key === 'substitutions' || key === 'substituicoes',
        });
      }
    }
  }

  const candidates: ConfirmedSessionOfferCandidate[] = [];
  const seenKeys = new Set<string>();
  let skippedNonPartner = 0;

  for (const { entry, fromSubstitutionsList } of rawEntries) {
    const substituteObj = readObj(entry, [
      'confirmed_substitute',
      'chosen_substitute',
      'substitute',
      'substituto',
      'selected_offer',
      'confirmed_offer',
      'chosen_offer',
      'matched_offer',
      'offer',
    ]);

    if (!isConfirmedItemEntry(entry, substituteObj)) {
      continue;
    }

    const primary = substituteObj ?? entry;
    const isSubstitute =
      fromSubstitutionsList ||
      entry.substituted === true ||
      entry.is_substitute === true ||
      Boolean(
        readObj(entry, ['confirmed_substitute', 'chosen_substitute', 'substitute', 'substituto']),
      );

    const rawMarket =
      readStr(primary, [
        'rede',
        'supermercado',
        'mercado',
        'market',
        'store',
        'store_name',
        'storeName',
        'rede_slug',
      ]) ||
      readStr(entry, [
        'rede',
        'supermercado',
        'mercado',
        'market',
        'store',
        'store_name',
        'storeName',
        'rede_slug',
      ]) ||
      sessionMarketRaw;

    const partner = resolveOfficialPartnerNetwork(rawMarket, providers);
    if (!partner) {
      if (rawMarket) skippedNonPartner += 1;
      continue;
    }

    const description =
      readStr(primary, [
        'descricao_cupom',
        'descricao_oferta',
        'store_product_name',
        'offer_title',
        'product_name',
        'productName',
        'descricao',
        'description',
        'title',
        'nome',
        'name',
      ]) ||
      readStr(entry, [
        'descricao_cupom',
        'descricao_oferta',
        'store_product_name',
        'offer_title',
        'product_name',
        'productName',
        'descricao',
        'description',
        'title',
        'nome',
        'name',
      ]);

    const assinaturaCompacta = buildAlphanumericCompactSignature(description);
    if (!description || !assinaturaCompacta) {
      continue;
    }

    const rawPtk =
      readStr(primary, ['product_type_key', 'productTypeKey']) ||
      readStr(entry, ['product_type_key', 'productTypeKey', 'original_product_type_key']);
    const productTypeKey =
      rawPtk && isValidCanonicalProductTypeKey(rawPtk) ? rawPtk.trim().toLowerCase() : null;

    const catalogId =
      readStr(primary, ['catalog_id', 'catalogId', 'global_product_id']) ||
      readStr(entry, ['catalog_id', 'catalogId', 'global_product_id']) ||
      null;

    const gtin =
      validateGs1Gtin(primary.gtin ?? primary.ean ?? primary.barcode).gtin_valido ??
      validateGs1Gtin(entry.gtin ?? entry.ean ?? entry.barcode).gtin_valido ??
      null;

    const codigoInternoLoja =
      readStr(primary, ['codigo_interno_loja', 'store_sku', 'sku_loja', 'sku', 'codigo_loja']) ||
      readStr(entry, ['codigo_interno_loja', 'store_sku', 'sku_loja', 'sku', 'codigo_loja']) ||
      null;

    const provider = providers.find((p) => p.slug === partner.taxonomyNetworkSlug);
    const rawCategoryPath =
      readStr(primary, [
        'store_category_path',
        'storeCategoryPath',
        'category_path',
        'category_breadcrumb',
        'breadcrumb',
        'department_path',
      ]) ||
      readStr(entry, [
        'store_category_path',
        'storeCategoryPath',
        'category_path',
        'category_breadcrumb',
        'breadcrumb',
        'department_path',
      ]);
    const storeCategoryPath = rawCategoryPath
      ? normalizeStoreCategoryPathString(rawCategoryPath, provider) || null
      : null;

    const dedupeKey = `${partner.deparaRedeSlug}::${assinaturaCompacta}::${productTypeKey ?? ''}::${storeCategoryPath ?? ''}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const hasStoreOfferSignature = hasCompleteStoreOfferSignature(primary, entry);

    candidates.push({
      sessionId,
      sessionUid,
      partner,
      description,
      assinaturaCompacta,
      productTypeKey,
      catalogId,
      gtin,
      codigoInternoLoja,
      storeCategoryPath,
      hasStoreOfferSignature,
      isSubstitute,
    });
  }

  return { candidates, skippedNonPartner };
}

export class FirestoreShoppingSessionsFeedbackStore implements ShoppingSessionsFeedbackStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listAuditShoppingSessions(options?: {
    uid?: string;
    limit?: number;
  }): Promise<Array<Record<string, unknown> & { id: string }>> {
    const maxDocs = Math.max(1, Math.min(2000, options?.limit ?? 500));
    const uidFilter = options?.uid?.trim() || '';
    const merged = new Map<string, Record<string, unknown> & { id: string }>();

    try {
      const snap = await this.db
        .collection(AUDIT_SHOPPING_SESSIONS_COLLECTION)
        .limit(maxDocs)
        .get();
      for (const doc of snap.docs) {
        const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
        if (uidFilter) {
          const docUid = readStr(data, ['uid', 'user_id', 'userId']);
          if (docUid && docUid !== uidFilter) continue;
        }
        merged.set(doc.id, { ...data, id: doc.id });
      }
    } catch {
      // coleção raiz pode ainda não existir
    }

    if (uidFilter) {
      const safeUid = sanitizeFirestoreDocId(uidFilter);
      try {
        const userSnap = await this.db
          .collection(`users/${safeUid}/${AUDIT_SHOPPING_SESSIONS_COLLECTION}`)
          .limit(maxDocs)
          .get();
        for (const doc of userSnap.docs) {
          const data = (doc.data() as Record<string, unknown> | undefined) ?? {};
          if (!merged.has(doc.id)) {
            merged.set(doc.id, { ...data, uid: readStr(data, ['uid']) || uidFilter, id: doc.id });
          }
        }
      } catch {
        // subcoleção por usuário é opcional
      }
    }

    return Array.from(merged.values()).slice(0, maxDocs);
  }

  async listGlobalCatalog(
    limit = 3000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const snap = await this.db.collection('global_products_catalog').limit(limit).get();
    return snap.docs.map((doc) => ({
      id: doc.id,
      ...((doc.data() as Record<string, unknown> | undefined) ?? {}),
    }));
  }

  async listSupermarketDepara(
    _limit = 5000,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    // Coleção `supermarket_depara` aposentada e removida no Firestore (Fase A)
    return [];
  }

  async upsertSupermarketDepara(_docId: string, _data: Record<string, unknown>): Promise<void> {
    // Coleção `supermarket_depara` aposentada (Fase A): no-op para não recriar documentos legados
  }
}

interface CatalogResolutionEntry {
  docId: string;
  ean: string | null;
  manualOverride: boolean;
  snapshot: CanonicalCatalogTaxonomySnapshot | null;
}

function buildCatalogLookup(docs: ReadonlyArray<Record<string, unknown> & { id: string }>) {
  const byCatalogId = new Map<string, CatalogResolutionEntry>();
  const byGtin = new Map<string, CatalogResolutionEntry>();
  const byAlias = new Map<string, CatalogResolutionEntry>();
  const byProductTypeKey = new Map<string, CatalogResolutionEntry>();

  for (const doc of docs) {
    const snapshot = extractValidCatalogTaxonomy(doc);
    const ean =
      validateGs1Gtin(doc.gtin).gtin_valido ??
      validateGs1Gtin(doc.ean).gtin_valido ??
      extractCanonicalEan(doc.gtin) ??
      extractCanonicalEan(doc.ean) ??
      null;
    const entry: CatalogResolutionEntry = {
      docId: doc.id,
      ean,
      manualOverride: doc.manual_override === true,
      snapshot,
    };

    byCatalogId.set(doc.id, entry);
    byCatalogId.set(sanitizeFirestoreDocId(doc.id), entry);
    if (ean && !byGtin.has(ean)) {
      byGtin.set(ean, entry);
    }

    const aliases = Array.isArray(doc.aliases) ? doc.aliases : [];
    for (const rawAlias of aliases) {
      if (typeof rawAlias === 'string' && rawAlias.trim().length > 0) {
        const clean = rawAlias.trim().toLowerCase();
        if (!byAlias.has(clean)) byAlias.set(clean, entry);
      }
    }
    const sig = readStr(doc, ['assinatura_compacta']).toLowerCase();
    if (sig && !byAlias.has(sig)) byAlias.set(sig, entry);

    const ptk = snapshot?.product_type_key || readStr(doc, ['product_type_key']).toLowerCase();
    if (ptk && isValidCanonicalProductTypeKey(ptk)) {
      const prev = byProductTypeKey.get(ptk);
      if (!prev || (!prev.manualOverride && entry.manualOverride) || (!prev.snapshot && entry.snapshot)) {
        byProductTypeKey.set(ptk, entry);
      }
    }
  }

  return { byCatalogId, byGtin, byAlias, byProductTypeKey };
}

function isDeparaEntryAlreadyUpToDate(
  existing: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
): boolean {
  if (!existing) return false;
  const compareKeys = [
    'supermercado',
    'rede',
    'rede_slug',
    'assinatura_compacta',
    'catalog_id',
    'categoria_macro',
    'subcategoria',
    'produto_generico',
    'product_type_key',
    'onde_guardamos_efetivo',
  ];
  for (const key of compareKeys) {
    const desiredVal = desired[key];
    if (desiredVal === undefined) continue;
    if (existing[key] !== desiredVal) {
      return false;
    }
  }
  if (desired.gtin && existing.gtin !== desired.gtin) return false;
  if (desired.store_category_path && existing.store_category_path !== desired.store_category_path) {
    return false;
  }
  return true;
}

/**
 * Serviço idempotente de retroalimentação automática a partir das sessões fechadas em
 * `audit_shopping_sessions`:
 * 1) Consolida itens e substitutos confirmados nas 4 redes parceiras em `supermarket_depara`
 *    (`{rede_slug}__{assinatura_compacta}`) vinculados a `product_type_key` / `catalog_id`
 *    válidos (sem criar órfãos e respeitando a normalização oficial das 4 redes);
 * 2) Incorpora trilhas departamentais (`store_category_path`) ausentes em
 *    `product_taxonomy/{product_type_key}.mapped_store_categories` (respeitando `manual_override`)
 *    e em `store_category_trees/{rede_slug}`.
 */
export async function syncClosedShoppingSessionsFeedback(
  params: SyncShoppingSessionsParams = {},
  deps?: {
    store?: ShoppingSessionsFeedbackStore;
    taxonomyStore?: ProductTaxonomyStore;
    treeStore?: StoreCategoryTreeStore;
    providers?: ReadonlyArray<StoreCategoryProvider>;
  },
): Promise<SyncShoppingSessionsSummary> {
  const startedAt = Date.now();
  const dryRun = params.dryRun === true;
  const uidFilter = params.uid?.trim() || null;
  const nowIso = params.nowIso ?? new Date().toISOString();

  const store = deps?.store ?? new FirestoreShoppingSessionsFeedbackStore();
  const taxonomyStore = deps?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const treeStore = deps?.treeStore ?? new FirestoreStoreCategoryTreeStore();
  const providers = deps?.providers ?? getRegisteredStoreCategoryProviders();

  const [sessions, catalogDocs, deparaDocs, taxonomyNodes] = await Promise.all([
    store.listAuditShoppingSessions({
      uid: uidFilter ?? undefined,
      limit: params.limit ?? 500,
    }),
    store.listGlobalCatalog(3000).catch(() => []),
    store.listSupermarketDepara(5000).catch(() => []),
    taxonomyStore.listTaxonomyNodes(1500).catch(() => []),
  ]);

  const catalogLookup = buildCatalogLookup(catalogDocs);
  const deparaById = new Map<string, Record<string, unknown>>(
    deparaDocs.map((doc) => [doc.id, doc]),
  );
  const taxonomyByKey = new Map<string, ProductTaxonomyNodeDoc>(
    taxonomyNodes.map((node) => [(node.product_type_key || node.id).toLowerCase(), node]),
  );

  let closedSessionsProcessed = 0;
  let skippedLegacySessions = 0;
  let confirmedItemsScanned = 0;
  let substitutesScanned = 0;
  let deparaUpserted = 0;
  let deparaUnchanged = 0;
  let skippedOrphans = 0;
  let skippedNonPartner = 0;
  let skippedQualityGate = 0;
  let taxonomyPathsIncorporated = 0;
  let taxonomyPathsAlreadyPresent = 0;
  let taxonomyManualPreserved = 0;
  let treePathsIncorporated = 0;

  for (const session of sessions) {
    if (!isClosedAuditShoppingSession(session.id, session)) {
      continue;
    }

    const extracted = extractConfirmedSessionOffers(session.id, session, providers);
    skippedNonPartner += extracted.skippedNonPartner;

    // Trava de qualidade (Sessão): ignora sessões legadas anteriores à assinatura completa
    // do contrato `StoreOffer` para impedir poluição de `supermarket_depara`.
    if (!hasStoreOfferSessionContract(session, extracted.candidates)) {
      skippedLegacySessions += 1;
      continue;
    }
    closedSessionsProcessed += 1;

    for (const candidate of extracted.candidates) {
      confirmedItemsScanned += 1;
      if (candidate.isSubstitute) {
        substitutesScanned += 1;
      }

      // Trava de qualidade (Item): exige assinatura StoreOffer e trilha departamental preenchida
      if (!candidate.hasStoreOfferSignature || !candidate.storeCategoryPath) {
        skippedQualityGate += 1;
        continue;
      }

      // Resolve catalog_id + product_type_key reais (bloqueio estrito contra órfãos)
      const matchedCatalog =
        (candidate.catalogId
          ? catalogLookup.byCatalogId.get(candidate.catalogId) ??
            catalogLookup.byCatalogId.get(sanitizeFirestoreDocId(candidate.catalogId))
          : undefined) ??
        (candidate.gtin ? catalogLookup.byGtin.get(candidate.gtin) : undefined) ??
        catalogLookup.byAlias.get(candidate.assinaturaCompacta) ??
        (candidate.productTypeKey
          ? catalogLookup.byProductTypeKey.get(candidate.productTypeKey)
          : undefined) ??
        null;

      const resolvedProductTypeKey =
        candidate.productTypeKey ??
        matchedCatalog?.snapshot?.product_type_key ??
        null;

      const existingTaxNode = resolvedProductTypeKey
        ? taxonomyByKey.get(resolvedProductTypeKey) ?? null
        : null;

      // Sem vínculo real em `global_products_catalog` ou `product_taxonomy` -> evita criar órfão
      if (!matchedCatalog && !existingTaxNode) {
        skippedOrphans += 1;
        continue;
      }

      // Trava de qualidade (Compatibilidade Departamental): impede substitutos ruidosos cujo
      // `store_category_path` não seja compatível com `mapped_store_categories` do `product_type_key`
      if (
        !isStoreCategoryPathCompatibleWithMappedCategories({
          storeCategoryPath: candidate.storeCategoryPath,
          networkSlug: candidate.partner.taxonomyNetworkSlug,
          taxonomyNode: existingTaxNode,
        })
      ) {
        skippedQualityGate += 1;
        continue;
      }

      const canonicalSnap = matchedCatalog?.snapshot ?? null;
      const effectiveMacro =
        canonicalSnap?.categoria_macro || existingTaxNode?.categoria_macro || '';
      const effectiveSub =
        canonicalSnap?.subcategoria || existingTaxNode?.subcategoria || '';
      const effectiveGeneric =
        canonicalSnap?.produto_generico || existingTaxNode?.produto_generico || '';
      const effectiveLabel =
        canonicalSnap?.product_type_label ||
        existingTaxNode?.product_type_label ||
        effectiveGeneric;
      const effectiveLoc =
        canonicalSnap?.onde_guardamos_efetivo || existingTaxNode?.onde_guardamos_efetivo || '';
      const effectiveGtin = candidate.gtin ?? matchedCatalog?.ean ?? null;

      // 1) Consolidação idempotente em `supermarket_depara` (`{rede_slug}__{assinatura_compacta}`)
      const deparaDocId = buildSupermarketDeparaDocId(
        candidate.partner.redeNome,
        candidate.description,
      );
      const existingDepara = deparaById.get(deparaDocId);

      const deparaPayload: Record<string, unknown> = {
        supermercado: candidate.partner.redeNome,
        rede: candidate.partner.redeNome,
        rede_slug: candidate.partner.deparaRedeSlug,
        assinatura_compacta: candidate.assinaturaCompacta,
        descricao_cupom:
          readStr(existingDepara, ['descricao_cupom']) || candidate.description,
        descricao: candidate.description,
        ...(matchedCatalog ? { catalog_id: matchedCatalog.docId } : {}),
        ...(effectiveGtin ? { gtin: effectiveGtin, ean: effectiveGtin } : {}),
        ...(candidate.codigoInternoLoja
          ? {
              codigo_interno_loja: candidate.codigoInternoLoja,
              store_alias: `${candidate.partner.deparaRedeSlug}:${candidate.codigoInternoLoja.toLowerCase()}`,
            }
          : {}),
        ...(candidate.storeCategoryPath
          ? { store_category_path: candidate.storeCategoryPath }
          : {}),
        ...(effectiveMacro ? { categoria_macro: effectiveMacro } : {}),
        ...(effectiveSub ? { subcategoria: effectiveSub } : {}),
        ...(effectiveGeneric ? { produto_generico: effectiveGeneric } : {}),
        ...(resolvedProductTypeKey ? { product_type_key: resolvedProductTypeKey } : {}),
        ...(effectiveLabel ? { product_type_label: effectiveLabel } : {}),
        ...(effectiveLoc
          ? { onde_guardamos_efetivo: effectiveLoc, comodo: effectiveLoc }
          : {}),
        feedback_source: 'audit_shopping_sessions',
        last_session_id: candidate.sessionId,
        ...(candidate.isSubstitute ? { confirmed_substitute: true } : {}),
        created_at: readStr(existingDepara, ['created_at']) || nowIso,
        updated_at: nowIso,
      };

      if (isDeparaEntryAlreadyUpToDate(existingDepara, deparaPayload)) {
        deparaUnchanged += 1;
      } else {
        if (!dryRun) {
          await store.upsertSupermarketDepara(deparaDocId, deparaPayload);
        }
        deparaById.set(deparaDocId, { ...(existingDepara ?? {}), ...deparaPayload });
        deparaUpserted += 1;
      }

      // 2) Incorporação automática de `store_category_path` em `mapped_store_categories`
      //    (respeitando `manual_override` / `manual_commercial_override`)
      if (candidate.storeCategoryPath && resolvedProductTypeKey) {
        if (dryRun) {
          const node = existingTaxNode;
          const locked =
            node?.manual_override === true ||
            node?.manual_commercial_override === true ||
            node?.manual_commercial_fields?.mapped_store_categories === true;
          if (locked) {
            taxonomyManualPreserved += 1;
          } else {
            const currentPaths =
              node?.mapped_store_categories?.[candidate.partner.taxonomyNetworkSlug] ?? [];
            const targetNorm = normalizeCompare(candidate.storeCategoryPath);
            if (currentPaths.some((p) => normalizeCompare(p) === targetNorm)) {
              taxonomyPathsAlreadyPresent += 1;
            } else {
              taxonomyPathsIncorporated += 1;
            }
          }
        } else {
          const inc = await incorporateMappedStoreCategoryIntoTaxonomyNode(
            {
              productTypeKey: resolvedProductTypeKey,
              networkSlug: candidate.partner.taxonomyNetworkSlug,
              storeCategoryPath: candidate.storeCategoryPath,
              nodeMetadata: {
                product_type_key: resolvedProductTypeKey,
                produto_generico: effectiveGeneric || resolvedProductTypeKey,
                product_type_label: effectiveLabel || effectiveGeneric || resolvedProductTypeKey,
                categoria_macro: effectiveMacro,
                subcategoria: effectiveSub,
                onde_guardamos_efetivo: effectiveLoc,
              },
            },
            { taxonomyStore, providers, nowIso },
          );

          if (inc.reason === 'incorporated') {
            taxonomyPathsIncorporated += 1;
            // Atualiza cache local da execução para idempotência intra-lote
            const prevNode = taxonomyByKey.get(resolvedProductTypeKey);
            const prevMapped = prevNode?.mapped_store_categories ?? {};
            const prevList = prevMapped[candidate.partner.taxonomyNetworkSlug] ?? [];
            taxonomyByKey.set(resolvedProductTypeKey, {
              ...(prevNode ?? {
                id: sanitizeFirestoreDocId(resolvedProductTypeKey),
                product_type_key: resolvedProductTypeKey,
                produto_generico: effectiveGeneric || resolvedProductTypeKey,
                product_type_label: effectiveLabel || effectiveGeneric || resolvedProductTypeKey,
                categoria_macro: effectiveMacro,
                subcategoria: effectiveSub,
                onde_guardamos_efetivo: effectiveLoc,
              }),
              mapped_store_categories: {
                ...prevMapped,
                [candidate.partner.taxonomyNetworkSlug]: [
                  ...prevList,
                  inc.canonicalPath ?? candidate.storeCategoryPath,
                ],
              },
            });

            // Mantém `store_category_trees/{rede_slug}` também atualizado
            const treeRes = await incorporateStoreCategoryPathIntoTree(
              {
                redeOrMarket: candidate.partner.taxonomyNetworkSlug,
                storeCategoryPath: candidate.storeCategoryPath,
              },
              { store: treeStore, providers },
            ).catch(() => ({ incorporated: false }));
            if (treeRes.incorporated) {
              treePathsIncorporated += 1;
            }
          } else if (inc.reason === 'already_present') {
            taxonomyPathsAlreadyPresent += 1;
          } else if (inc.reason === 'manual_override') {
            taxonomyManualPreserved += 1;
          }
        }
      }
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    uid_filter: uidFilter,
    sessions_scanned: sessions.length,
    closed_sessions_processed: closedSessionsProcessed,
    skipped_legacy_sessions: skippedLegacySessions,
    confirmed_items_scanned: confirmedItemsScanned,
    substitutes_scanned: substitutesScanned,
    depara_upserted: deparaUpserted,
    depara_unchanged: deparaUnchanged,
    skipped_orphans: skippedOrphans,
    skipped_non_partner: skippedNonPartner,
    skipped_quality_gate: skippedQualityGate,
    taxonomy_paths_incorporated: taxonomyPathsIncorporated,
    taxonomy_paths_already_present: taxonomyPathsAlreadyPresent,
    taxonomy_manual_preserved: taxonomyManualPreserved,
    tree_paths_incorporated: treePathsIncorporated,
    duration_ms: Math.max(0, Date.now() - startedAt),
  };
}
