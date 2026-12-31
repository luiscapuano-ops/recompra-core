import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FlaskConical,
  Play,
  RefreshCw,
  ShieldCheck,
  Store,
} from 'lucide-react';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';

interface EanOracleBatchMetrics {
  last_run_finished_at?: string;
  scanned_catalog_docs?: number;
  missing_ean_candidates?: number;
  eligible_missing_ean?: number;
  processed_in_batch?: number;
  enriched_count?: number;
  enriched_by_provider?: {
    angeloni?: number;
    supermuffato?: number;
    gigaatacado?: number;
  };
  collisions_flagged_to_curation?: number;
  skipped_ineligible?: number;
  skipped_breakdown?: {
    skipped_per_weight?: number;
    skipped_hortifruti?: number;
    skipped_no_measure?: number;
    skipped_no_brand?: number;
    skipped_out_of_scope?: number;
  };
}

interface NetworkIndexedCountersPayload {
  total_skus: number;
  skus_with_commercial_ean: number;
  weighable_internal_ean_skus: number;
  mapped_taxonomy_skus: number;
  in_stock_skus: number;
  last_updated_at: string | null;
}

interface ManagedNetworkStatusPayload {
  slug: string;
  name: string;
  platform: 'vtex' | 'gpa' | 'shopify';
  checkout_mode: string;
  checkout_mode_label: string;
  min_order_value: number | null;
  feature_flag_env: string | null;
  enabled: boolean;
  active_in_default_podium: boolean;
  supports_dry_run: boolean;
  sp_region: {
    cep: string;
    sales_channel: string | null;
    store_id: number | null;
    hub_name: string | null;
    sp_branch_seller_id: string | null;
  };
  indexed_counts: NetworkIndexedCountersPayload;
  last_run?: {
    finished_at?: string;
    status?: string;
    skus_upserted?: number;
    eans_upserted?: number;
  } | null;
}

interface StoreEanIndexStatusPayload {
  ok: boolean;
  active_sku_index_networks?: string[];
  networks?: ManagedNetworkStatusPayload[];
  checkpoint?: {
    updated_at?: string;
    last_summary?: {
      total_ean_records_upserted?: number;
      total_price_offers_upserted?: number;
      networks_executed?: string[];
    };
  } | null;
}

interface UnifiedNetworkSyncResponse {
  ok: boolean;
  mode?: 'dry_run' | 'isolated_live_sync';
  dry_run?: boolean;
  network?: string;
  sales_channel?: string;
  cep?: string;
  blocked_reason?: string | null;
  sp_validation?: {
    ok: boolean;
    cep: string;
    salesChannel: string;
    spBranchSellerId: string | null;
    spBranchSellerName: string | null;
    samplePrice: number | null;
    reason: string | null;
  } | null;
  skus_mapped?: number;
  weighable_internal_ean_skus?: number;
  taxonomy_anchored_skus?: number;
  written_docs?: number;
  total_sku_records_upserted?: number;
  total_ean_records_upserted?: number;
  total_price_offers_upserted?: number;
  networks_executed?: string[];
  category_tree_sync?: {
    ok: boolean;
    paths_count: number;
    error?: string;
  } | null;
  sample_skus?: Array<{
    store_sku_id: string;
    store_product_name: string;
    brand: string | null;
    gtin: string | null;
    is_internal_weighable_ean: boolean;
    measurement_unit: string | null;
    unit_multiplier: number | null;
    price: number | null;
    in_stock: boolean;
    store_category_path: string | null;
  }>;
}

interface EanOracleStatusPayload {
  ok: boolean;
  last_batch_status?: EanOracleBatchMetrics | null;
}

interface EanOracleRunResponse {
  ok: boolean;
  eligible_missing_ean?: number;
  processed_in_batch?: number;
  enriched_count?: number;
  collisions_flagged_to_curation?: number;
  skipped_ineligible?: number;
  enriched_by_provider?: {
    angeloni?: number;
    supermuffato?: number;
    gigaatacado?: number;
  };
}

interface StoreSkuTaxonomyBackfillResponse {
  ok: boolean;
  dryRun: boolean;
  total_scanned: number;
  already_mapped: number;
  skipped_manual_override: number;
  eligible_unmapped: number;
  filled_total: number;
  filled_by_layer: {
    layer1_catalog_gtin: number;
    layer2_category_tree: number;
    layer3_taxonomy_deterministic: number;
  };
  still_unmapped: number;
  coverage_before_pct: number;
  estimated_coverage_after_pct: number;
  written_docs: number;
  written_batches: number;
  uncovered_top_aisles: Array<{ network: string; aisle: string; count: number }>;
  uncovered_top_terms: Array<{ term: string; count: number }>;
}

interface StoreAisleAutoDeParaResponse {
  ok: boolean;
  dryRun: boolean;
  total_paths_scanned: number;
  mapped_leaf_total: number;
  mapped_group_total: number;
  preserved_manual_override: number;
  unmapped_total: number;
  mirrored_taxonomy_docs: number;
  skipped_locked_taxonomy_docs: number;
  written_tree_docs: number;
  written_taxonomy_docs: number;
  by_network: Array<{
    network: string;
    paths_scanned: number;
    mapped_leaf: number;
    mapped_group: number;
    preserved_manual_override: number;
    unmapped: number;
  }>;
  sample_leaves: Array<{
    network: string;
    raw_path: string;
    mapped_product_type_key: string;
    mapped_group_key: string | null;
    confidence: number;
  }>;
  sample_groups: Array<{
    network: string;
    raw_path: string;
    mapped_group_key: string;
    mapped_categoria_macro: string | null;
    confidence: number;
  }>;
}

interface EanOracleAndStoreIndexPanelProps {
  apiToken?: string;
  adminEmail?: string;
  isSuperAdmin: boolean;
  section?: 'all' | 'networks_and_oracle' | 'aisle_and_backfill';
  onAuthFailure?: (response: Response) => void;
  onCompleted?: () => void;
}

function formatPlatformAndRegionMeta(net: ManagedNetworkStatusPayload): string {
  const platformLabel =
    net.platform === 'vtex' ? 'VTEX' : net.platform === 'gpa' ? 'GPA API' : 'Shopify';
  const regionParts: string[] = [platformLabel, net.checkout_mode_label];
  if (net.sp_region.sales_channel) {
    regionParts.push(`sc=${net.sp_region.sales_channel}`);
  } else if (net.sp_region.store_id) {
    regionParts.push(`loja ${net.sp_region.store_id}`);
  } else if (net.sp_region.hub_name) {
    regionParts.push(`Hub ${net.sp_region.hub_name}`);
  }
  if (net.sp_region.cep) {
    regionParts.push(`CEP ${net.sp_region.cep}`);
  }
  return regionParts.join(' · ');
}

export function EanOracleAndStoreIndexPanel({
  apiToken,
  adminEmail,
  isSuperAdmin,
  section = 'all',
  onAuthFailure,
  onCompleted,
}: EanOracleAndStoreIndexPanelProps) {
  const [oracleStatus, setOracleStatus] = useState<EanOracleBatchMetrics | null>(null);
  const [indexCheckpoint, setIndexCheckpoint] = useState<StoreEanIndexStatusPayload['checkpoint']>(null);
  const [managedNetworks, setManagedNetworks] = useState<ManagedNetworkStatusPayload[]>([]);
  const [runningOracle, setRunningOracle] = useState(false);
  const [runningAllActive, setRunningAllActive] = useState(false);
  const [allActiveProgress, setAllActiveProgress] = useState<{
    current: number;
    total: number;
    networkName: string;
  } | null>(null);
  const [runningNetworkAction, setRunningNetworkAction] = useState<{
    slug: string;
    mode: 'dry' | 'sync';
  } | null>(null);
  const [networkReport, setNetworkReport] = useState<{
    networkName: string;
    data: UnifiedNetworkSyncResponse;
  } | null>(null);
  const [selectedAisleNetwork, setSelectedAisleNetwork] = useState<string>('all');
  const [selectedBackfillNetwork, setSelectedBackfillNetwork] = useState<string>('all');
  const [reverifyExistingBackfill, setReverifyExistingBackfill] = useState<boolean>(false);
  const [runningBackfillMode, setRunningBackfillMode] = useState<'dry' | 'apply' | null>(null);
  const [backfillReport, setBackfillReport] = useState<StoreSkuTaxonomyBackfillResponse | null>(null);
  const [runningAisleDeParaMode, setRunningAisleDeParaMode] = useState<'dry' | 'apply' | null>(null);
  const [aisleDeParaReport, setAisleDeParaReport] = useState<StoreAisleAutoDeParaResponse | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);

  const buildHeaders = useCallback(
    (jsonBody = false): Record<string, string> => ({
      Accept: 'application/json',
      ...(jsonBody ? { 'Content-Type': 'application/json' } : {}),
      ...(apiToken ? { Authorization: `Bearer ${apiToken.trim()}` } : {}),
      ...(adminEmail ? { 'x-admin-email': adminEmail } : {}),
    }),
    [adminEmail, apiToken],
  );

  const loadStatuses = useCallback(async () => {
    try {
      const [oRes, iRes] = await Promise.all([
        fetch('/api/admin/catalog/ean-oracle/status', {
          credentials: 'same-origin',
          headers: buildHeaders(),
        }),
        fetch('/api/admin/store-ean-index/status', {
          credentials: 'same-origin',
          headers: buildHeaders(),
        }),
      ]);
      if (oRes.status === 401 || oRes.status === 403) {
        onAuthFailure?.(oRes);
        return;
      }
      const [oParsed, iParsed] = await Promise.all([
        parseJsonResponseSafe<EanOracleStatusPayload>(
          oRes,
          '/api/admin/catalog/ean-oracle/status',
          'Falha ao ler status do Oráculo de EAN.',
        ),
        parseJsonResponseSafe<StoreEanIndexStatusPayload>(
          iRes,
          '/api/admin/store-ean-index/status',
          'Falha ao ler status do store_sku_index.',
        ),
      ]);
      if (oParsed.ok) {
        setOracleStatus(oParsed.data.last_batch_status ?? null);
      }
      if (iParsed.ok) {
        setIndexCheckpoint(iParsed.data.checkpoint ?? null);
        setManagedNetworks(Array.isArray(iParsed.data.networks) ? iParsed.data.networks : []);
      }
    } catch {
      // Silencioso no carregamento inicial
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void loadStatuses();
  }, [loadStatuses]);

  const activeNetworks = useMemo(
    () => managedNetworks.filter((net) => net.enabled),
    [managedNetworks],
  );

  const networkNameBySlug = useMemo(
    () => new Map(managedNetworks.map((net) => [net.slug, net.name])),
    [managedNetworks],
  );

  const handleRunOracleBatch = useCallback(async () => {
    if (!isSuperAdmin || runningOracle) return;
    setRunningOracle(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/catalog/ean-oracle/run-batch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: buildHeaders(true),
        body: JSON.stringify({ limit: 40, concurrency: 2 }),
      });
      if (res.status === 401 || res.status === 403) {
        onAuthFailure?.(res);
        setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
        return;
      }
      const parsed = await parseJsonResponseSafe<EanOracleRunResponse>(
        res,
        '/api/admin/catalog/ean-oracle/run-batch',
        'Erro ao executar lote do Oráculo de EAN.',
      );
      if (!parsed.ok) {
        setFeedback({ kind: 'error', message: parsed.errorMessage });
        return;
      }
      const d = parsed.data;
      setFeedback({
        kind: 'ok',
        message: `Oráculo concluído: +${d.enriched_count ?? 0} EANs gravados em ${d.processed_in_batch ?? 0} elegíveis consultados (${d.skipped_ineligible ?? 0} inelegíveis filtrados fora do limite, ${d.collisions_flagged_to_curation ?? 0} colisões enviadas à Curadoria).`,
      });
      await loadStatuses();
      onCompleted?.();
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Falha de rede no Oráculo de EAN.',
      });
    } finally {
      setRunningOracle(false);
    }
  }, [buildHeaders, isSuperAdmin, loadStatuses, onAuthFailure, onCompleted, runningOracle]);

  const handleRunAllActiveIndexSync = useCallback(async () => {
    if (!isSuperAdmin || runningAllActive || runningNetworkAction !== null) return;
    if (activeNetworks.length === 0) {
      setFeedback({ kind: 'error', message: 'Nenhuma rede ativa encontrada para sincronizar.' });
      return;
    }

    setRunningAllActive(true);
    setFeedback(null);

    let succeededCount = 0;
    let totalEansUpserted = 0;
    let totalRecordsUpdated = 0;
    const failedNetworks: string[] = [];
    let authAborted = false;

    try {
      const total = activeNetworks.length;
      for (let idx = 0; idx < total; idx += 1) {
        const net = activeNetworks[idx]!;
        setAllActiveProgress({
          current: idx + 1,
          total,
          networkName: net.name,
        });

        const payload = {
          networks: [net.slug],
          dry_run: false,
          allow_isolated_test: !net.enabled || net.supports_dry_run,
          sync_category_tree: true,
          max_subcategories_per_network: 8,
          max_pages_per_subcategory: 4,
          vtex_page_size: 50,
          max_gpa_department_pages: 2,
          max_gpa_detail_lookups: 40,
          max_stmarche_pages: 4,
        };

        try {
          const res = await fetch('/api/admin/store-ean-index/sync', {
            method: 'POST',
            credentials: 'same-origin',
            headers: buildHeaders(true),
            body: JSON.stringify(payload),
          });
          if (res.status === 401 || res.status === 403) {
            onAuthFailure?.(res);
            setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
            authAborted = true;
            break;
          }
          const parsed = await parseJsonResponseSafe<UnifiedNetworkSyncResponse>(
            res,
            '/api/admin/store-ean-index/sync',
            `Erro ao sincronizar ${net.name}.`,
          );
          if (!parsed.ok) {
            failedNetworks.push(`${net.name} (${parsed.errorMessage})`);
            continue;
          }
          const d = parsed.data;
          if (!d.ok) {
            failedNetworks.push(
              `${net.name} (${d.blocked_reason ?? 'sincronização não concluída'})`,
            );
            continue;
          }
          succeededCount += 1;
          totalEansUpserted += d.total_ean_records_upserted ?? 0;
          totalRecordsUpdated +=
            d.written_docs ??
            d.total_sku_records_upserted ??
            d.total_price_offers_upserted ??
            0;
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'falha de rede';
          failedNetworks.push(`${net.name} (${reason})`);
        }
      }

      if (!authAborted) {
        if (failedNetworks.length === 0) {
          setFeedback({
            kind: 'ok',
            message: `Índice SP atualizado em ${succeededCount}/${activeNetworks.length} rede(s) ativa(s) em sequência (zero IA): +${totalEansUpserted} EANs e +${totalRecordsUpdated} registros atualizados.`,
          });
        } else if (succeededCount > 0) {
          setFeedback({
            kind: 'error',
            message: `Sincronização parcial (${succeededCount}/${activeNetworks.length} redes OK, +${totalRecordsUpdated} registros). Falhas: ${failedNetworks.join('; ')}.`,
          });
        } else {
          setFeedback({
            kind: 'error',
            message: `Nenhuma rede ativa foi sincronizada. Falhas: ${failedNetworks.join('; ')}.`,
          });
        }

        await loadStatuses();
        if (succeededCount > 0) {
          onCompleted?.();
        }
      }
    } finally {
      setAllActiveProgress(null);
      setRunningAllActive(false);
    }
  }, [
    activeNetworks,
    buildHeaders,
    isSuperAdmin,
    loadStatuses,
    onAuthFailure,
    onCompleted,
    runningAllActive,
    runningNetworkAction,
  ]);

  const handleRunSingleNetworkSync = useCallback(
    async (net: ManagedNetworkStatusPayload, dryRun: boolean) => {
      if (!isSuperAdmin || runningAllActive || runningNetworkAction !== null) return;
      setRunningNetworkAction({ slug: net.slug, mode: dryRun ? 'dry' : 'sync' });
      setFeedback(null);
      try {
        const payload = dryRun
          ? {
              networks: [net.slug],
              dry_run: true,
              allow_isolated_test: true,
              max_pages_per_subcategory: 2,
              vtex_page_size: 50,
            }
          : {
              networks: [net.slug],
              dry_run: false,
              allow_isolated_test: !net.enabled || net.supports_dry_run,
              sync_category_tree: true,
              max_subcategories_per_network: 8,
              max_pages_per_subcategory: 4,
              vtex_page_size: 50,
              max_gpa_department_pages: 2,
              max_gpa_detail_lookups: 40,
              max_stmarche_pages: 4,
            };

        const res = await fetch('/api/admin/store-ean-index/sync', {
          method: 'POST',
          credentials: 'same-origin',
          headers: buildHeaders(true),
          body: JSON.stringify(payload),
        });
        if (res.status === 401 || res.status === 403) {
          onAuthFailure?.(res);
          setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
          return;
        }
        const parsed = await parseJsonResponseSafe<UnifiedNetworkSyncResponse>(
          res,
          '/api/admin/store-ean-index/sync',
          dryRun
            ? `Erro ao executar Dry-Run de ${net.name}.`
            : `Erro ao sincronizar ${net.name}.`,
        );
        if (!parsed.ok) {
          setFeedback({ kind: 'error', message: parsed.errorMessage });
          return;
        }
        const d = parsed.data;
        setNetworkReport({ networkName: net.name, data: d });
        if (!d.ok) {
          setFeedback({
            kind: 'error',
            message: d.blocked_reason ?? `Validação/sincronização de ${net.name} não foi concluída.`,
          });
          return;
        }
        if (dryRun) {
          setFeedback({
            kind: 'ok',
            message: `Dry-Run ${net.name} concluído (0 gravações): ${d.skus_mapped ?? 0} SKUs lidos (${d.weighable_internal_ean_skus ?? 0} pesáveis com EAN interno).`,
          });
        } else {
          const written = d.written_docs ?? d.total_sku_records_upserted ?? d.total_ean_records_upserted ?? 0;
          setFeedback({
            kind: 'ok',
            message: `Sincronização de ${net.name} concluída: +${written} registros atualizados em store_sku_index.`,
          });
          await loadStatuses();
          onCompleted?.();
        }
      } catch (err) {
        setFeedback({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : `Falha de rede ao processar ${net.name}.`,
        });
      } finally {
        setRunningNetworkAction(null);
      }
    },
    [
      buildHeaders,
      isSuperAdmin,
      loadStatuses,
      onAuthFailure,
      onCompleted,
      runningAllActive,
      runningNetworkAction,
    ],
  );

  const handleRunTaxonomyBackfill = useCallback(
    async (dryRun: boolean) => {
      if (!isSuperAdmin || runningBackfillMode !== null) return;
      setRunningBackfillMode(dryRun ? 'dry' : 'apply');
      setFeedback(null);
      try {
        const res = await fetch('/api/admin/backfill-store-sku-taxonomy', {
          method: 'POST',
          credentials: 'same-origin',
          headers: buildHeaders(true),
          body: JSON.stringify({
            dryRun,
            reverifyExisting: reverifyExistingBackfill,
            ...(selectedBackfillNetwork !== 'all' ? { networks: [selectedBackfillNetwork] } : {}),
          }),
        });
        if (res.status === 401 || res.status === 403) {
          onAuthFailure?.(res);
          setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
          return;
        }
        const parsed = await parseJsonResponseSafe<StoreSkuTaxonomyBackfillResponse>(
          res,
          '/api/admin/backfill-store-sku-taxonomy',
          'Erro ao executar backfill de taxonomia em store_sku_index.',
        );
        if (!parsed.ok) {
          setFeedback({ kind: 'error', message: parsed.errorMessage });
          return;
        }
        const d = parsed.data;
        setBackfillReport(d);
        const scopeLabel =
          selectedBackfillNetwork === 'all'
            ? 'todas as redes'
            : networkNameBySlug.get(selectedBackfillNetwork) ?? selectedBackfillNetwork;
        setFeedback({
          kind: 'ok',
          message: dryRun
            ? `Simulação (${scopeLabel}, 0 gravações): ${d.filled_total} SKUs elegíveis preenchíveis (${d.coverage_before_pct}% → ${d.estimated_coverage_after_pct}%).`
            : `Backfill aplicado (${scopeLabel}): ${d.written_docs} SKUs atualizados em ${d.written_batches} lote(s) (${d.coverage_before_pct}% → ${d.estimated_coverage_after_pct}%).`,
        });
        if (!dryRun) {
          await loadStatuses();
          onCompleted?.();
        }
      } catch (err) {
        setFeedback({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Falha de rede no backfill de taxonomia em store_sku_index.',
        });
      } finally {
        setRunningBackfillMode(null);
      }
    },
    [
      buildHeaders,
      isSuperAdmin,
      loadStatuses,
      networkNameBySlug,
      onAuthFailure,
      onCompleted,
      runningBackfillMode,
      selectedBackfillNetwork,
    ],
  );

  const handleRunAisleAutoDePara = useCallback(
    async (dryRun: boolean) => {
      if (!isSuperAdmin || runningAisleDeParaMode !== null) return;
      setRunningAisleDeParaMode(dryRun ? 'dry' : 'apply');
      setFeedback(null);
      try {
        const res = await fetch('/api/admin/store-trees/auto-map-aisles', {
          method: 'POST',
          credentials: 'same-origin',
          headers: buildHeaders(true),
          body: JSON.stringify({
            dryRun,
            ...(selectedAisleNetwork !== 'all' ? { networks: [selectedAisleNetwork] } : {}),
          }),
        });
        if (res.status === 401 || res.status === 403) {
          onAuthFailure?.(res);
          setFeedback({ kind: 'error', message: 'Ação restrita ao perfil super_admin.' });
          return;
        }
        const parsed = await parseJsonResponseSafe<StoreAisleAutoDeParaResponse>(
          res,
          '/api/admin/store-trees/auto-map-aisles',
          'Erro ao executar De-Para Determinístico de Gôndolas.',
        );
        if (!parsed.ok) {
          setFeedback({ kind: 'error', message: parsed.errorMessage });
          return;
        }
        const d = parsed.data;
        setAisleDeParaReport(d);
        const scopeLabel =
          selectedAisleNetwork === 'all'
            ? 'todas as redes'
            : networkNameBySlug.get(selectedAisleNetwork) ?? selectedAisleNetwork;
        setFeedback({
          kind: 'ok',
          message: dryRun
            ? `Simulação do De-Para (${scopeLabel}, 0 gravações): ${d.mapped_leaf_total} folhas + ${d.mapped_group_total} grupos mapeados em ${d.total_paths_scanned} corredores (${d.preserved_manual_override} manuais preservados).`
            : `De-Para ativado (${scopeLabel}): ${d.written_tree_docs} árvores atualizadas (${d.mapped_leaf_total} folhas + ${d.mapped_group_total} grupos) e ${d.written_taxonomy_docs} nós espelhados em product_taxonomy.`,
        });
        if (!dryRun) {
          await loadStatuses();
          onCompleted?.();
        }
      } catch (err) {
        setFeedback({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Falha de rede no De-Para Determinístico de Gôndolas.',
        });
      } finally {
        setRunningAisleDeParaMode(null);
      }
    },
    [
      buildHeaders,
      isSuperAdmin,
      loadStatuses,
      networkNameBySlug,
      onAuthFailure,
      onCompleted,
      runningAisleDeParaMode,
      selectedAisleNetwork,
    ],
  );

  const showNetworksAndOracle = section === 'all' || section === 'networks_and_oracle';
  const showAisleAndBackfill = section === 'all' || section === 'aisle_and_backfill';

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-slate-600" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-slate-900">
            {section === 'aisle_and_backfill'
              ? 'De-Para de Gôndolas & Backfill Unificado (Zero IA)'
              : section === 'networks_and_oracle'
                ? 'Esteira de Redes Ativas & Oráculo de EAN'
                : 'Oráculo de EAN em Cascata & Índice Determinístico SP (store_sku_index)'}
          </h2>
        </div>
        <button
          type="button"
          onClick={() => void loadStatuses()}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
        >
          <RefreshCw className="h-3 w-3" aria-hidden="true" />
          <span>Atualizar</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`flex items-center gap-2 border-b border-slate-200 px-5 py-2.5 text-xs ${
            feedback.kind === 'ok' ? 'text-emerald-700 bg-emerald-50/50' : 'text-red-700 bg-red-50/50'
          }`}
        >
          {feedback.kind === 'ok' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {showNetworksAndOracle && (
      <>
      {/* 1. Oráculo de EAN */}
      <div className="p-5 space-y-3 border-b border-slate-200">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-3xl">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-800">
              1. Oráculo de EAN (Bastidores — Não Entra na Cotação)
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Cascata Angeloni → Super Muffato → Giga Atacado com query ASCII e 4 Travas de Master Data
              (bloqueio pesáveis/Hortifrúti, marca + medida ±5%, simetria de modificadores e antiduplicidade).
            </p>
          </div>
          <button
            type="button"
            disabled={!isSuperAdmin || runningOracle}
            onClick={() => void handleRunOracleBatch()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            <span>{runningOracle ? 'Executando...' : 'Rodar Lote Oráculo'}</span>
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600 tabular-nums">
          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Último lote: +{oracleStatus?.enriched_count ?? 0} EANs ({oracleStatus?.processed_in_batch ?? 0} consultados / {oracleStatus?.eligible_missing_ean ?? 0} elegíveis)
          </span>
          <span>·</span>
          <span>
            Angeloni: {oracleStatus?.enriched_by_provider?.angeloni ?? 0} | Muffato:{' '}
            {oracleStatus?.enriched_by_provider?.supermuffato ?? 0} | Giga:{' '}
            {oracleStatus?.enriched_by_provider?.gigaatacado ?? 0}
          </span>
          <span>·</span>
          <span>
            Pulados: {oracleStatus?.skipped_ineligible ?? 0} | Colisões → Curadoria:{' '}
            {oracleStatus?.collisions_flagged_to_curation ?? 0}
          </span>
        </div>
      </div>

      {/* 2. Índice store_sku_index unificado e dinâmico por rede */}
      <div className="p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-3xl">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-800">
              2. Índice store_sku_index (Redes SP — Zero IA)
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              {activeNetworks.length} rede(s) ativa(s) de {managedNetworks.length} cadastrada(s) no registro:{' '}
              {activeNetworks.length > 0
                ? activeNetworks.map((n) => n.name).join(', ')
                : 'carregando registro de redes...'}
              . Execute todas as ativas em lote ou dispare ações individuais por rede abaixo.
            </p>
          </div>
          <button
            type="button"
            disabled={
              !isSuperAdmin ||
              runningAllActive ||
              runningNetworkAction !== null ||
              activeNetworks.length === 0
            }
            onClick={() => void handleRunAllActiveIndexSync()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-3 w-3" aria-hidden="true" />
            <span>
              {allActiveProgress
                ? `Sincronizando ${allActiveProgress.current}/${allActiveProgress.total}: ${allActiveProgress.networkName}...`
                : runningAllActive
                  ? 'Sincronizando ativas...'
                  : `Sincronizar Ativas (${activeNetworks.length})`}
            </span>
          </button>
        </div>

        {allActiveProgress && (
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-600" aria-hidden="true" />
            <span>
              Sincronizando {allActiveProgress.current}/{allActiveProgress.total}:{' '}
              <strong className="text-slate-900">{allActiveProgress.networkName}</strong>...
            </span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600 tabular-nums">
          <span className="font-medium text-emerald-700">
            Último lote consolidado: +{indexCheckpoint?.last_summary?.total_ean_records_upserted ?? 0} EANs indexados
          </span>
          <span>·</span>
          <span>
            Preços atualizados: +{indexCheckpoint?.last_summary?.total_price_offers_upserted ?? 0}
          </span>
        </div>

        {managedNetworks.length > 0 && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[repeat(auto-fit,minmax(240px,1fr))]">
            {managedNetworks.map((net) => {
              const isRunningDry =
                runningNetworkAction?.slug === net.slug && runningNetworkAction.mode === 'dry';
              const isRunningSync =
                runningNetworkAction?.slug === net.slug && runningNetworkAction.mode === 'sync';
              const busyAny = runningAllActive || runningNetworkAction !== null;

              return (
                <div
                  key={net.slug}
                  className={`flex flex-col justify-between gap-3 rounded-lg border p-3.5 ${
                    net.enabled
                      ? 'border-slate-200 bg-slate-50/50'
                      : 'border-dashed border-slate-200 bg-slate-50/30'
                  }`}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <Store className="h-3.5 w-3.5 shrink-0 text-slate-600" aria-hidden="true" />
                          <span className="truncate text-xs font-semibold text-slate-900">
                            {net.name}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[10px] text-slate-500">
                          {formatPlatformAndRegionMeta(net)}
                        </p>
                      </div>

                      {net.feature_flag_env ? (
                        <span
                          title={`${net.feature_flag_env}=${net.enabled ? 'true' : 'false'}`}
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            net.enabled
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {net.enabled ? 'Flag ativa' : 'Flag off'}
                        </span>
                      ) : (
                        <span className="shrink-0 text-[10px] font-semibold text-emerald-700">
                          Ativa
                        </span>
                      )}
                    </div>

                    {net.feature_flag_env && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
                        <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-700 border border-slate-200">
                          {net.feature_flag_env}: {net.enabled ? 'ativa' : 'desativada'}
                        </code>
                        {!net.active_in_default_podium && (
                          <span className="text-slate-500">· Fora do Pódio padrão</span>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-slate-200/80 pt-2 text-[11px] text-slate-600 tabular-nums">
                      <span>
                        SKUs:{' '}
                        <strong className="text-slate-900">
                          {net.indexed_counts.total_skus.toLocaleString('pt-BR')}
                        </strong>
                      </span>
                      <span>
                        EANs:{' '}
                        <strong className="text-emerald-700">
                          {net.indexed_counts.skus_with_commercial_ean.toLocaleString('pt-BR')}
                        </strong>
                      </span>
                      <span>
                        Taxonomia:{' '}
                        <strong className="text-slate-900">
                          {net.indexed_counts.mapped_taxonomy_skus.toLocaleString('pt-BR')}
                        </strong>
                      </span>
                      <span>
                        Estoque:{' '}
                        <strong className="text-slate-900">
                          {net.indexed_counts.in_stock_skus.toLocaleString('pt-BR')}
                        </strong>
                      </span>
                      {(net.indexed_counts.weighable_internal_ean_skus > 0 || net.supports_dry_run) && (
                        <span className="col-span-2 text-[10px] text-slate-500">
                          Pesáveis (EAN interno):{' '}
                          <strong className="text-slate-800">
                            {net.indexed_counts.weighable_internal_ean_skus.toLocaleString('pt-BR')}
                          </strong>
                          {net.min_order_value !== null
                            ? ` · Mín. R$ ${net.min_order_value.toFixed(2).replace('.', ',')}`
                            : ''}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-200/80 pt-2">
                    {net.supports_dry_run && (
                      <button
                        type="button"
                        disabled={!isSuperAdmin || busyAny}
                        onClick={() => void handleRunSingleNetworkSync(net, true)}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                      >
                        <FlaskConical className="h-3 w-3" aria-hidden="true" />
                        <span>{isRunningDry ? 'Testando...' : 'Dry-Run'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!isSuperAdmin || busyAny}
                      onClick={() => void handleRunSingleNetworkSync(net, false)}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-900 hover:text-white hover:border-slate-900 disabled:opacity-50 cursor-pointer transition-colors"
                    >
                      <Play className="h-3 w-3" aria-hidden="true" />
                      <span>{isRunningSync ? 'Sincronizando...' : 'Sincronizar'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {networkReport && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2 text-[11px] text-slate-700 tabular-nums">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="font-semibold text-slate-900">
                  {networkReport.data.dry_run
                    ? `Resultado Dry-Run — ${networkReport.networkName} (0 gravações)`
                    : `Resultado Sincronização — ${networkReport.networkName}`}
                </span>
                {networkReport.data.sp_validation && (
                  <span>
                    Região SP:{' '}
                    <strong
                      className={
                        networkReport.data.sp_validation.ok ? 'text-emerald-700' : 'text-red-700'
                      }
                    >
                      {networkReport.data.sp_validation.ok
                        ? `${networkReport.data.sp_validation.spBranchSellerId ?? 'ok'} · sc=${networkReport.data.sp_validation.salesChannel}`
                        : 'falhou'}
                    </strong>
                  </span>
                )}
                {networkReport.data.dry_run ? (
                  <>
                    <span>
                      SKUs lidos: <strong>{networkReport.data.skus_mapped ?? 0}</strong>
                    </span>
                    <span>
                      Pesáveis (EAN interno):{' '}
                      <strong>{networkReport.data.weighable_internal_ean_skus ?? 0}</strong>
                    </span>
                  </>
                ) : (
                  <>
                    <span>
                      Registros atualizados:{' '}
                      <strong className="text-emerald-700">
                        +
                        {networkReport.data.written_docs ??
                          networkReport.data.total_sku_records_upserted ??
                          networkReport.data.total_ean_records_upserted ??
                          0}
                      </strong>
                    </span>
                    {networkReport.data.category_tree_sync && (
                      <span>
                        Árvore: <strong>{networkReport.data.category_tree_sync.paths_count}</strong> corredores
                      </span>
                    )}
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setNetworkReport(null)}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                Fechar
              </button>
            </div>

            {networkReport.data.sample_skus && networkReport.data.sample_skus.length > 0 && (
              <div className="border-t border-slate-200 pt-2 space-y-1">
                <div className="font-semibold text-slate-800">
                  Amostra Dry-Run ({networkReport.data.sample_skus.length} SKUs)
                </div>
                <div className="space-y-0.5 text-slate-600 max-h-28 overflow-y-auto pr-1">
                  {networkReport.data.sample_skus.map((sku) => (
                    <div key={sku.store_sku_id} className="flex items-center justify-between gap-2">
                      <span className="truncate">
                        [{sku.store_sku_id}] {sku.store_product_name}
                      </span>
                      <span className="font-mono text-[10px] text-slate-700 shrink-0">
                        {sku.price !== null ? `R$ ${sku.price.toFixed(2)}` : 'sem preço'} ·{' '}
                        {sku.is_internal_weighable_ean
                          ? `pesável (${sku.unit_multiplier ?? '-'} ${sku.measurement_unit ?? ''})`
                          : sku.gtin
                            ? `EAN ${sku.gtin}`
                            : 'sem EAN'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      </>
      )}

      {showAisleAndBackfill && (
      <>
      {/* 3. De-Para de Gôndolas */}
      <div className={`${showNetworksAndOracle ? 'border-t border-slate-200 ' : ''}p-5 space-y-3`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-800">
              3. De-Para de Gôndolas (store_category_trees ↔ product_taxonomy — Zero IA)
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Mapeia corredores das redes em dois níveis: <strong>Folha</strong> (1:1 para Camada 2 + espelho em{' '}
              <code className="text-[11px] text-slate-700">mapped_store_categories</code>) e{' '}
              <strong>Corredor/Grupo</strong> (escopo para Camada 3 e modo Procurar por Corredor no Mobile),
              preservando <code className="text-[11px] text-slate-700">manual_override</code>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Filtrar rede para De-Para de Gôndolas"
              value={selectedAisleNetwork}
              onChange={(e) => {
                setSelectedAisleNetwork(e.target.value);
                setAisleDeParaReport(null);
              }}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="all">Todas as redes ativas</option>
              {managedNetworks.map((net) => (
                <option key={net.slug} value={net.slug}>
                  {net.name}
                  {!net.enabled ? ' (flag off)' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!isSuperAdmin || runningAisleDeParaMode !== null}
              onClick={() => void handleRunAisleAutoDePara(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              <span>
                {runningAisleDeParaMode === 'dry' ? 'Simulando...' : 'Simular De-Para (Dry Run)'}
              </span>
            </button>
            <button
              type="button"
              disabled={
                !isSuperAdmin ||
                runningAisleDeParaMode !== null ||
                !aisleDeParaReport ||
                !aisleDeParaReport.dryRun ||
                aisleDeParaReport.mapped_leaf_total + aisleDeParaReport.mapped_group_total === 0
              }
              onClick={() => void handleRunAisleAutoDePara(false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {runningAisleDeParaMode === 'apply' ? 'Ativando...' : 'Ativar De-Para de Gôndolas'}
              </span>
            </button>
          </div>
        </div>

        {aisleDeParaReport && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2 text-[11px] text-slate-700 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-semibold text-slate-900">
                {aisleDeParaReport.dryRun ? 'Prévia De-Para (Dry Run)' : 'De-Para Ativado no Firestore'}
              </span>
              <span>
                Corredores: <strong>{aisleDeParaReport.total_paths_scanned}</strong>
              </span>
              <span>
                Nível Folha: <strong className="text-emerald-700">{aisleDeParaReport.mapped_leaf_total}</strong>
              </span>
              <span>
                Nível Grupo: <strong className="text-slate-900">{aisleDeParaReport.mapped_group_total}</strong>
              </span>
              <span>
                Ignorados/Amplos: <strong>{aisleDeParaReport.unmapped_total}</strong>
              </span>
              {aisleDeParaReport.preserved_manual_override > 0 && (
                <span>
                  Manuais preservados: <strong>{aisleDeParaReport.preserved_manual_override}</strong>
                </span>
              )}
              <span>
                Espelho taxonomia: <strong>{aisleDeParaReport.mirrored_taxonomy_docs}</strong> nós
              </span>
            </div>

            {aisleDeParaReport.by_network.length > 0 && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600">
                {aisleDeParaReport.by_network.map((net) => (
                  <span key={net.network}>
                    <strong>{networkNameBySlug.get(net.network) ?? net.network}</strong>:{' '}
                    {net.mapped_leaf} folhas / {net.mapped_group} grupos ({net.paths_scanned} total)
                  </span>
                ))}
              </div>
            )}

            {(aisleDeParaReport.sample_leaves.length > 0 || aisleDeParaReport.sample_groups.length > 0) && (
              <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-2 md:grid-cols-2">
                {aisleDeParaReport.sample_leaves.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-800 mb-1">
                      Amostra Nível Folha ({aisleDeParaReport.sample_leaves.length})
                    </div>
                    <div className="space-y-0.5 text-slate-600 max-h-24 overflow-y-auto pr-1">
                      {aisleDeParaReport.sample_leaves.slice(0, 8).map((row) => (
                        <div key={`${row.network}::${row.raw_path}`} className="flex items-center justify-between gap-2">
                          <span className="truncate">
                            [{row.network}] {row.raw_path}
                          </span>
                          <span className="font-mono text-[10px] text-emerald-700 shrink-0">
                            {row.mapped_product_type_key}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {aisleDeParaReport.sample_groups.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-800 mb-1">
                      Amostra Nível Corredor/Grupo ({aisleDeParaReport.sample_groups.length})
                    </div>
                    <div className="space-y-0.5 text-slate-600 max-h-24 overflow-y-auto pr-1">
                      {aisleDeParaReport.sample_groups.slice(0, 8).map((row) => (
                        <div key={`${row.network}::${row.raw_path}`} className="flex items-center justify-between gap-2">
                          <span className="truncate">
                            [{row.network}] {row.raw_path}
                          </span>
                          <span className="font-mono text-[10px] text-slate-800 shrink-0">
                            grupo:{row.mapped_group_key}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. Backfill de Taxonomia */}
      <div className="border-t border-slate-200 p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-800">
              4. Backfill de Taxonomia em store_sku_index (3 Camadas — Zero IA)
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Preenche <code className="text-[11px] text-slate-700">mapped_product_type_key</code> em cascata
              determinística: Camada 1 (GTIN no catálogo) → Camada 2 (de-para em{' '}
              <code className="text-[11px] text-slate-700">store_category_trees</code>) → Camada 3 (matching
              canônico em <code className="text-[11px] text-slate-700">product_taxonomy</code>), preservando{' '}
              <code className="text-[11px] text-slate-700">manual_override</code>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Filtrar rede para Backfill de Taxonomia"
              value={selectedBackfillNetwork}
              onChange={(e) => {
                setSelectedBackfillNetwork(e.target.value);
                setBackfillReport(null);
              }}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="all">Todas as redes ativas</option>
              {managedNetworks.map((net) => (
                <option key={net.slug} value={net.slug}>
                  {net.name}
                  {!net.enabled ? ' (flag off)' : ''}
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reverifyExistingBackfill}
                onChange={(e) => {
                  setReverifyExistingBackfill(e.target.checked);
                  setBackfillReport(null);
                }}
                className="rounded border-slate-300 accent-slate-900"
              />
              <span>Reverificar já mapeados</span>
            </label>
            <button
              type="button"
              disabled={!isSuperAdmin || runningBackfillMode !== null}
              onClick={() => void handleRunTaxonomyBackfill(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              <span>
                {runningBackfillMode === 'dry' ? 'Simulando...' : 'Simular Backfill (Dry Run)'}
              </span>
            </button>
            <button
              type="button"
              disabled={
                !isSuperAdmin ||
                runningBackfillMode !== null ||
                !backfillReport ||
                !backfillReport.dryRun ||
                backfillReport.filled_total === 0
              }
              onClick={() => void handleRunTaxonomyBackfill(false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {runningBackfillMode === 'apply' ? 'Aplicando...' : 'Executar Backfill'}
              </span>
            </button>
          </div>
        </div>

        {backfillReport && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5 text-[11px] text-slate-700 tabular-nums">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-semibold text-slate-900">
                {backfillReport.dryRun ? 'Prévia (Dry Run)' : 'Aplicado no Firestore'}
              </span>
              <span>
                Cobertura:{' '}
                <strong className="text-slate-900">{backfillReport.coverage_before_pct}%</strong> →{' '}
                <strong className="text-emerald-700">
                  {backfillReport.estimated_coverage_after_pct}%
                </strong>
              </span>
              <span>
                Varredura: <strong>{backfillReport.total_scanned}</strong> SKUs
              </span>
              <span>
                Já mapeados: <strong>{backfillReport.already_mapped}</strong>
              </span>
              <span>
                Preenchidos: <strong className="text-emerald-700">+{backfillReport.filled_total}</strong>
              </span>
              <span>
                Sem cobertura: <strong>{backfillReport.still_unmapped}</strong>
              </span>
              {backfillReport.skipped_manual_override > 0 && (
                <span>
                  Protegidos (manual): <strong>{backfillReport.skipped_manual_override}</strong>
                </span>
              )}
              {!backfillReport.dryRun && (
                <span>
                  Gravados: <strong>{backfillReport.written_docs}</strong> ({backfillReport.written_batches}{' '}
                  lotes)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-600">
              <span>
                Camada 1 (GTIN Catálogo):{' '}
                <strong className="text-slate-900">
                  {backfillReport.filled_by_layer.layer1_catalog_gtin}
                </strong>
              </span>
              <span>·</span>
              <span>
                Camada 2 (Árvore Gôndola):{' '}
                <strong className="text-slate-900">
                  {backfillReport.filled_by_layer.layer2_category_tree}
                </strong>
              </span>
              <span>·</span>
              <span>
                Camada 3 (Taxonomia Determinística):{' '}
                <strong className="text-slate-900">
                  {backfillReport.filled_by_layer.layer3_taxonomy_deterministic}
                </strong>
              </span>
            </div>

            {(backfillReport.uncovered_top_aisles.length > 0 ||
              backfillReport.uncovered_top_terms.length > 0) && (
              <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-2 md:grid-cols-2">
                {backfillReport.uncovered_top_aisles.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-800 mb-1">
                      Top corredores sem cobertura ({backfillReport.uncovered_top_aisles.length})
                    </div>
                    <div className="space-y-0.5 text-slate-600 max-h-28 overflow-y-auto pr-1">
                      {backfillReport.uncovered_top_aisles.map((row) => (
                        <div
                          key={`${row.network}::${row.aisle}`}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="truncate">
                            [{row.network}] {row.aisle}
                          </span>
                          <span className="font-medium text-slate-800 shrink-0">{row.count}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {backfillReport.uncovered_top_terms.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-800 mb-1">
                      Top termos sem cobertura ({backfillReport.uncovered_top_terms.length})
                    </div>
                    <div className="space-y-0.5 text-slate-600 max-h-28 overflow-y-auto pr-1">
                      {backfillReport.uncovered_top_terms.map((row) => (
                        <div
                          key={row.term}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="truncate">{row.term}</span>
                          <span className="font-medium text-slate-800 shrink-0">{row.count}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      </>
      )}
    </div>
  );
}
