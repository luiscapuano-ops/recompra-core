export type ConsoleTabId =
  | 'control_panel'
  | 'funnel_taxonomy'
  | 'user_mirror'
  | 'marketing_pushes'
  | 'prediction_accuracy'
  | 'integrations_health'
  | 'prompt_registry'
  | 'explorer'
  | 'curation'
  | 'taxonomy'
  | 'health'
  | 'rbac'
  | 'operations'
  | 'bluesoft_sandbox';

export interface CatalogMasterRow {
  id: string;
  foto: string | null;
  image_url?: string | null;
  clean_display_name?: string | null;
  commercial_name?: string | null;
  brand?: string | null;
  catalog_status?: 'ready' | 'pending' | 'out_of_scope';
  gtin: string;
  gtin_source?: 'sefaz' | 'store_lookup' | 'none';
  enrichment_source?: 'store_catalog' | 'bluesoft_cosmos' | 'open_food_facts' | 'none';
  enrichment_updated_at?: string | null;
  enrichment_dismissed?: boolean;
  ean_lookup_status?: string | null;
  ean_lookup_checked_at?: string | null;
  price_basis?: string | null;
  unidade_efetiva?: string | null;
  manual_commercial_override?: boolean;
  descricao: string;
  descricao_original: string;
  marca: string;
  source: string;
  onde_guardamos_efetivo: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  ncm: string;
  gpc: string;
  tamanho: string;
  manual_override: boolean;
  needs_review: boolean;
  critical_anomaly: boolean;
  anomaly_reasons: string[];
  created_at: string | null;
  updated_at: string | null;
}

export interface NetworkPipelineRunHistoryItem {
  attempted_at: string;
  finished_at: string;
  duration_ms: number;
  status: 'OK' | 'PARCIAL' | 'ERRO';
  cause_code: string | null;
  http_status: number | null;
  skus_created: number;
  skus_updated: number;
  pages_scanned: number;
  warnings_count: number;
  summary_message: string | null;
}

export interface NetworkHealthRow {
  id: string;
  name: string;
  pipeline_slug?: string;
  cached_items: number;
  fresh_items: number;
  stale_items: number;
  last_updated_at: string | null;
  status: 'saudavel' | 'parcial' | 'vazio';
  last_pipeline_run?: NetworkPipelineRunHistoryItem | null;
  recent_pipeline_runs?: NetworkPipelineRunHistoryItem[];
}

export interface TaxonomyMacroNode {
  categoria_macro: string;
  sku_count: number;
  subcategorias: Array<{
    nome: string;
    sku_count: number;
  }>;
}

export interface TaxonomyLocationNode {
  comodo: string;
  sku_count: number;
}

export interface CheckoutAccuracySessionRow {
  id: string;
  uid: string | null;
  rede: string;
  status: string;
  closed_at: string | null;
  valor_final_cesta: number | null;
  valor_final_cesta_regular: number | null;
  economia_oferta_brl: number | null;
  economia_oferta_percent: number | null;
  valor_real_checkout: number | null;
  desvio_checkout_brl: number | null;
  desvio_checkout_percent: number | null;
}

export interface CheckoutAccuracyAuditSummary {
  total_sessions: number;
  sessions_with_quote: number;
  sessions_with_regular_comparison: number;
  sessions_with_real_checkout: number;
  total_quoted_cesta: number;
  total_regular_cesta: number;
  estimated_promo_savings_total: number;
  estimated_promo_savings_percent: number | null;
  avg_checkout_delta_brl: number | null;
  avg_checkout_delta_percent: number | null;
  avg_abs_error_percent: number | null;
  accuracy_score_percent: number | null;
  recent_sessions: CheckoutAccuracySessionRow[];
}

export interface AnalyticsFunnelSummary {
  active_users: number;
  registered_users: number;
  basal_v6_users: number;
  receipts_total: number;
  receipts_xml: number;
  receipts_qr: number;
  receipts_other: number;
  expanded_items_total: number;
  unique_skus_total: number;
  ready_skus_total: number;
  ready_including_weighables_total: number;
  eligible_packaged_skus_total: number;
  predictions_total: number;
  dedup_ratio: number;
}

export interface AnalyticsClassificationBreakdown {
  ai_classified: number;
  manual_override: number;
  pending_review: number;
  total: number;
}

export interface AnalyticsCommercialBreakdown {
  ean_and_photo: number;
  ean_only: number;
  missing_ean_industrial: number;
  weighable_na: number;
  weighable_with_photo: number;
  ean_source_sefaz: number;
  ean_source_store_lookup: number;
  total: number;
}

export interface AnalyticsTaxonomyMacroDistribution {
  categoria_macro: string;
  active_nodes: number;
  sku_count: number;
  imported_items_count: number;
}

export interface AnalyticsTaxonomyLocationDistribution {
  comodo: string;
  active_nodes: number;
  sku_count: number;
  imported_items_count: number;
}

export interface AnalyticsTaxonomyNetworkCoverage {
  id: string;
  name: string;
  mapped_nodes: number;
  mapped_percent: number;
  total_paths: number;
  cached_items: number;
  fresh_items: number;
  stale_items: number;
  status: 'saudavel' | 'parcial' | 'vazio';
  last_updated_at: string | null;
}

export interface AnalyticsTaxonomy125Summary {
  total_active_nodes: number;
  nodes_with_dimensional: number;
  nodes_with_basal_days: number;
  nodes_mapped_any_network: number;
  nodes_mapped_all_4_networks: number;
  unassigned_macro_items: number;
  unassigned_location_items: number;
  by_macro: AnalyticsTaxonomyMacroDistribution[];
  by_location: AnalyticsTaxonomyLocationDistribution[];
  by_network: AnalyticsTaxonomyNetworkCoverage[];
}

export interface ZeroTouchQueuePulse {
  total_jobs: number;
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  last_completed_at: string | null;
  last_job_at: string | null;
  recent_jobs: Array<Record<string, unknown>>;
}

export interface DailyPipelinePulse {
  daily_auto_enabled: boolean;
  daily_run_hour_brt: number;
  last_daily_run_date: string | null;
  last_daily_run_at: string | null;
  last_full_run_at: string | null;
  last_nfe_realtime_at: string | null;
}

export interface GovernanceAnalyticsSummary {
  funnel: AnalyticsFunnelSummary;
  classification_breakdown: AnalyticsClassificationBreakdown;
  commercial_breakdown: AnalyticsCommercialBreakdown;
  taxonomy_125: AnalyticsTaxonomy125Summary;
  operations_pulse: {
    zero_touch_queue: ZeroTouchQueuePulse;
    daily_pipeline: DailyPipelinePulse;
  };
}

export interface GovernanceOverviewData {
  ok: boolean;
  generated_at: string;
  project_id: string;
  database_id: string;
  session: {
    email: string;
    display_name: string;
    role: string;
    role_label: string;
    policy_label: string;
  };
  anomalies: {
    critical: number;
    total: number;
    breakdown: {
      missing_canonical_key: number;
      external_breadcrumbs: number;
      invalid_macro: number;
      missing_location: number;
    };
  };
  kpis: {
    catalog_total: number;
    catalog_classified: number;
    catalog_classified_percent: number;
    catalog_manual_override: number;
    catalog_pending: number;
    compras_total: number;
    itens_lidos_total: number;
    itens_expandidos_total: number;
    preferencias_total: number;
    active_users_count: number;
    active_user_ids: string[];
    cache_4_redes_total: number;
    registered_users_total: number;
    closed_lists_total: number;
    active_lists_total: number;
    firestore_ok: boolean;
    gemini_ok: boolean;
    gemini_model: string;
    gemini_status_label: string;
  };
  networks: NetworkHealthRow[];
  checkout_audit?: CheckoutAccuracyAuditSummary;
  analytics?: GovernanceAnalyticsSummary;
  taxonomy: {
    macros: TaxonomyMacroNode[];
    locations: TaxonomyLocationNode[];
  };
  datasets: {
    catalog_master: CatalogMasterRow[];
    supermarket_depara: Array<Record<string, unknown>>;
    itens_expandidos: Array<Record<string, unknown>>;
    compras_lidas: Array<Record<string, unknown>>;
    preferencias_usuario: Array<Record<string, unknown>>;
    economizar_cache: Array<Record<string, unknown>>;
  };
}

export interface HealthApiResponse {
  ok: boolean;
  status: 'ok' | 'degraded';
  timestamp: string;
  firestore: {
    ok: boolean;
    project_id: string;
    database_id: string;
    latency_ms: number;
    message: string;
  };
  gemini: {
    ok: boolean;
    configured: boolean;
    model: string;
    status_label: string;
  };
}

export type ExtraCollectionScope = 'root' | 'user_subcollection';

export interface ExtraCollectionDescriptor {
  id: string;
  label: string;
  scope: ExtraCollectionScope;
  collectionName: string;
  count: number;
}

export interface ExtraCollectionDocsResponse {
  ok: boolean;
  collectionName: string;
  scope: ExtraCollectionScope;
  limit: number;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  docs: Array<Record<string, unknown>>;
  error?: { code?: string; message?: string };
}

export type CommercialPriceBasis = 'PER_PACK' | 'PER_WEIGHT' | 'PER_VOLUME';
export type CommercialDimensionalUnit = 'un' | 'kg' | 'L';
export type ConsumptionBaseUnit = 'kg' | 'l' | 'un';
export type BrandSensitivity = 'high' | 'medium' | 'low';
export type CulinaryFormClass =
  | 'fresh_in_natura'
  | 'liquid_rtd'
  | 'dry_powder_granule'
  | 'paste_creamy'
  | 'solid_cut_sliced'
  | 'frozen_prepared'
  | 'capsule_pod'
  | 'non_food';

export interface CommercialDimensionalProfile {
  price_basis: CommercialPriceBasis;
  unit: CommercialDimensionalUnit;
  typical_unit_weight_kg?: number;
  typical_net_quantity_base?: number;
  base_unit?: ConsumptionBaseUnit;
}

export interface StoreCategoryTreeSummary {
  id: string;
  rede_slug: string;
  rede_nome: string;
  platform: 'vtex' | 'gpa_api' | 'shopify' | 'custom';
  source_url: string;
  status: 'ok' | 'partial_cached' | 'error' | 'not_synced';
  sync_source?:
    | 'server_api'
    | 'browser_import'
    | 'official_fallback'
    | 'cached'
    | 'internal_history'
    | 'none';
  api_paths_count?: number;
  internal_history_paths_count?: number;
  total_paths: number;
  total_departments: number;
  paths: string[];
  error_message: string | null;
  last_sync_attempt_at: string | null;
  updated_at: string | null;
  browser_fallback_endpoints?: string[];
  browser_fallback_paginated_groups?: string[][];
}

export type BasalRulerDimension =
  | 'none'
  | 'breakfast'
  | 'homeOffice'
  | 'fitness'
  | 'sweets'
  | 'coffee'
  | 'water'
  | 'soda'
  | 'juice'
  | 'beer'
  | 'wine'
  | 'cats'
  | 'dogs'
  | 'babies'
  | 'children'
  | 'adult_women';

export interface BasalNodeConfig {
  enabled: boolean;
  ruler_dimension: BasalRulerDimension;
  min_rating: number;
  default_dose: number;
  default_unit: 'UN' | 'KG' | 'L';
}

export interface TaxonomyCommercialNodeRow {
  id: string;
  product_type_key: string;
  produto_generico: string;
  product_type_label: string;
  categoria_macro: string;
  subcategoria: string;
  onde_guardamos_efetivo: string;
  default_basal_days?: number;
  per_capita_daily_consumption?: number;
  consumption_base_unit?: ConsumptionBaseUnit;
  brand_sensitivity?: BrandSensitivity;
  culinary_form_class?: CulinaryFormClass;
  reference_price_median?: number | null;
  p25_price?: number | null;
  p75_price?: number | null;
  basal_config?: BasalNodeConfig | null;
  has_persisted_basal_days?: boolean;
  active?: boolean;
  mapped_store_categories?: Record<string, string[]>;
  search_aliases?: string[];
  dimensional_profile?: CommercialDimensionalProfile;
  manual_commercial_override?: boolean;
  commercial_enriched_at?: string | null;
  commercial_enrichment_model?: string | null;
  sku_count: number;
  observed_gpc_paths: Record<string, string[]>;
  persisted_in_product_taxonomy: boolean;
  updated_at?: string | null;
}

export interface TaxonomyCommercialStateResponse {
  ok: boolean;
  networks: Array<{ slug: string; name: string; platform: string }>;
  store_trees: StoreCategoryTreeSummary[];
  nodes: TaxonomyCommercialNodeRow[];
  stats: {
    total_nodes: number;
    active_nodes?: number;
    inactive_nodes?: number;
    missing_basal_days_nodes?: number;
    missing_seed_nodes_count?: number;
    enriched_nodes: number;
    mapped_nodes?: number;
    pending_mapping_nodes?: number;
    total_mapped_paths?: number;
    pending_nodes: number;
    manual_override_nodes: number;
    synced_networks: number;
    total_networks: number;
    missing_ean_eligible_count?: number;
    missing_ean_only_count?: number;
  };
  error?: { code?: string; message?: string };
}

