import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Barcode,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  Eraser,
  FileJson,
  FileSpreadsheet,
  GitMerge,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  exportRowsToCsv,
  exportRowsToJson,
  exportRowsToXlsxBlob,
} from '../../utils/tableExport.ts';
import {
  DEFAULT_TABLE_SORT,
  inferDynamicColumnType,
  sortTableRows,
  toggleTableSort,
  type SortColumnType,
  type TableSortState,
} from '../../utils/tableSort.ts';
import {
  buildCanonicalProductTypeKey,
  buildSubcategoriesByMacroMap,
  OFFICIAL_CATEGORIA_MACRO_LIST,
  OFFICIAL_STORAGE_LOCATIONS,
} from '../../engines/taxonomy.ts';
import type {
  CatalogMasterRow,
  ExtraCollectionDescriptor,
  ExtraCollectionDocsResponse,
  GovernanceOverviewData,
  HealthApiResponse,
} from './types.ts';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import {
  extractBasalV6SummaryFromRow,
  HouseholdBasalProfileDetailCard,
} from './HouseholdBasalProfileSummary.tsx';
import { RecordDetailDrawer } from './RecordDetailDrawer.tsx';

type CatalogEditPriceBasis = 'PER_UNIT' | 'PER_WEIGHT' | 'PER_VOLUME' | 'PER_PACK';
type CatalogEditUnit = 'un' | 'kg' | 'L' | 'ml' | 'g';

interface CatalogItemEditDraft {
  doc_id: string;
  clean_display_name: string;
  commercial_name: string;
  descricao: string;
  brand: string;
  tamanho: string;
  price_basis: CatalogEditPriceBasis;
  unidade_efetiva: CatalogEditUnit;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  product_type_label: string;
  product_type_key: string;
  onde_guardamos_efetivo: string;
  labelEditedManually: boolean;
  keyEditedManually: boolean;
}

const VALID_PRICE_BASES: ReadonlyArray<CatalogEditPriceBasis> = [
  'PER_UNIT',
  'PER_WEIGHT',
  'PER_VOLUME',
  'PER_PACK',
];
const VALID_CATALOG_UNITS: ReadonlyArray<CatalogEditUnit> = ['un', 'kg', 'L', 'ml', 'g'];

function normalizePriceBasisForEdit(raw: unknown): CatalogEditPriceBasis {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (
    upper === 'PER_UNIT' ||
    upper === 'PER_WEIGHT' ||
    upper === 'PER_VOLUME' ||
    upper === 'PER_PACK'
  ) {
    return upper;
  }
  return 'PER_UNIT';
}

function normalizeUnitForEdit(raw: unknown): CatalogEditUnit {
  const lower = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (lower === 'kg') return 'kg';
  if (lower === 'l') return 'L';
  if (lower === 'ml') return 'ml';
  if (lower === 'g') return 'g';
  return 'un';
}

type BuiltinExplorerSubTab =
  | 'catalog_master'
  | 'itens_expandidos'
  | 'compras_lidas'
  | 'preferencias_usuario'
  | 'economizar_cache'
  | 'api_context';

type PurgeableTableId = Exclude<BuiltinExplorerSubTab, 'api_context'>;
type ExplorerSubTab = BuiltinExplorerSubTab | `extra:${string}`;

interface DatabaseExplorerTabProps {
  overview: GovernanceOverviewData | null;
  health: HealthApiResponse | null;
  loading: boolean;
  overviewError?: string | null;
  authError?: string | null;
  apiToken: string;
  initialSubTab?: BuiltinExplorerSubTab;
  onAuthFailure: (response: Response) => Promise<void>;
  onOpenTokenBar?: () => void;
  onRefresh: () => void;
  onOpenCurationItem: (item: CatalogMasterRow) => void;
}

const LEGACY_EMPTY_COLLECTIONS: ReadonlySet<string> = new Set([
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
]);

const BUILTIN_SUB_TABS: ReadonlyArray<{
  id: BuiltinExplorerSubTab;
  label: string;
  shortLabel: string;
}> = [
  {
    id: 'catalog_master',
    label: 'Catálogo Master (global_products_catalog)',
    shortLabel: 'Catálogo Master',
  },
  {
    id: 'itens_expandidos',
    label: 'Itens Recorrentes & Previsões (users/{uid}/itens_expandidos)',
    shortLabel: 'Itens Expandidos',
  },
  {
    id: 'compras_lidas',
    label: 'Cupons Fiscais e Itens Lidos (users/{uid}/compras)',
    shortLabel: 'Cupons Fiscais',
  },
  {
    id: 'preferencias_usuario',
    label: 'Preferências Manuais do Usuário (users/{uid}/preferencias_itens)',
    shortLabel: 'Preferências Manuais',
  },
  {
    id: 'economizar_cache',
    label: 'Índice de Redes (store_sku_index)',
    shortLabel: 'Índice de Redes',
  },
  {
    id: 'api_context',
    label: 'Saúde da API & Contexto',
    shortLabel: 'Saúde da API',
  },
];

const BUILTIN_COLUMN_TYPES: Record<PurgeableTableId, Record<string, SortColumnType>> = {
  catalog_master: {
    commercial_name: 'text',
    enrichment_source: 'text',
    foto: 'text',
    gtin: 'text',
    descricao: 'text',
    marca: 'text',
    source: 'text',
    onde_guardamos_efetivo: 'text',
    categoria_macro: 'text',
    subcategoria: 'text',
    produto_generico: 'text',
    product_type_key: 'text',
    product_type_label: 'text',
    ncm: 'text',
    gpc: 'text',
    tamanho: 'text',
    manual_override: 'boolean',
    created_at: 'date',
    updated_at: 'date',
  },
  itens_expandidos: {
    uid: 'text',
    produto_generico: 'text',
    product_type_key: 'text',
    categoria_macro: 'text',
    data_compra: 'date',
    quantidade_efetiva: 'number',
    average_cycle_days: 'number',
    next_purchase_date: 'date',
    urgency_status: 'text',
    created_at: 'date',
    updated_at: 'date',
  },
  compras_lidas: {
    uid: 'text',
    id: 'text',
    mercado: 'text',
    data_emissao: 'date',
    itens_count: 'number',
    valor_total: 'number',
    source: 'text',
    status: 'text',
    created_at: 'date',
    updated_at: 'date',
  },
  preferencias_usuario: {
    uid: 'text',
    product_type_key: 'text',
    display_name: 'text',
    categoria_macro: 'text',
    onde_guardamos_efetivo: 'text',
    custom_cycle_days: 'number',
    manual_override: 'boolean',
    created_at: 'date',
    updated_at: 'date',
  },
  economizar_cache: {
    rede: 'text',
    descricao: 'text',
    product_type_key: 'text',
    preco: 'number',
    preco_oferta: 'number',
    preco_regular: 'number',
    desconto_percent: 'number',
    net_quantity_base: 'number',
    base_peso: 'text',
    store_category_path: 'text',
    unidade: 'text',
    status_cache: 'text',
    created_at: 'date',
    updated_at: 'date',
  },
};

const EXTRA_PRIORITY_FIELDS: ReadonlyArray<string> = [
  'email',
  'display_name',
  'displayName',
  'nome',
  'name',
  'role',
  'status',
  'mercado',
  'supermercado',
  'rede',
  'total',
  'valor_total',
  'total_amount',
  'items_count',
  'itens_count',
  'product_type_key',
  'produto_generico',
  'descricao',
  'categoria_macro',
  'active',
  'closed',
];

function isExtraSubTab(tab: ExplorerSubTab): tab is `extra:${string}` {
  return tab.startsWith('extra:');
}

function isPurgeableBuiltinTab(tab: ExplorerSubTab): tab is PurgeableTableId {
  return tab !== 'api_context' && !isExtraSubTab(tab);
}

function formatIsoShort(iso: unknown): string {
  if (typeof iso !== 'string' || !iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatMoney(val: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatDynamicCell(value: unknown, columnType: SortColumnType): string {
  if (value === null || value === undefined || value === '') return '—';
  if (columnType === 'date') {
    return formatIsoShort(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toLocaleString('pt-BR') : '—';
  }
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return `${value.length} ${value.length === 1 ? 'item' : 'itens'}`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    return `{${keys.length} ${keys.length === 1 ? 'campo' : 'campos'}}`;
  }
  return String(value);
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ProductThumb({ url, alt }: { url: string | null; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) {
    return (
      <div
        className="flex h-8 w-8 items-center justify-center rounded border border-slate-200 bg-slate-50 text-slate-400"
        title="Sem imagem cadastrada"
      >
        <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-8 w-8 rounded border border-slate-200 bg-white object-contain"
    />
  );
}

interface SortableThProps {
  label: string;
  sortKey: string;
  sort: TableSortState;
  onSort: (key: string) => void;
  align?: 'left' | 'right';
  className?: string;
}

function SortableTh({
  label,
  sortKey,
  sort,
  onSort,
  align = 'left',
  className = 'px-3 py-2.5',
}: SortableThProps) {
  const isActive = sort.key === sortKey;
  const ariaSort = isActive
    ? sort.direction === 'asc'
      ? 'ascending'
      : 'descending'
    : 'none';

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      className={`${className} whitespace-nowrap select-none ${
        align === 'right' ? 'text-right' : 'text-left'
      }`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 font-semibold transition-colors cursor-pointer ${
          align === 'right' ? 'flex-row-reverse' : ''
        } ${isActive ? 'text-slate-900' : 'text-slate-600 hover:text-slate-900'}`}
        title={`Ordenar por ${label}`}
      >
        <span>{label}</span>
        {isActive ? (
          sort.direction === 'asc' ? (
            <ArrowUp className="h-3 w-3 shrink-0 text-slate-900" aria-hidden="true" />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0 text-slate-900" aria-hidden="true" />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
        )}
      </button>
    </th>
  );
}

function buildDynamicColumns(
  docs: ReadonlyArray<Record<string, unknown>>,
  scope: 'root' | 'user_subcollection',
): string[] {
  const discoveredKeys = new Set<string>();
  for (const doc of docs) {
    for (const key of Object.keys(doc)) {
      if (
        key !== 'id' &&
        key !== 'uid' &&
        key !== 'created_at' &&
        key !== 'updated_at' &&
        key !== 'createdAt' &&
        key !== 'updatedAt'
      ) {
        discoveredKeys.add(key);
      }
    }
  }

  const orderedMiddle: string[] = [];
  for (const preferred of EXTRA_PRIORITY_FIELDS) {
    if (discoveredKeys.has(preferred)) {
      orderedMiddle.push(preferred);
      discoveredKeys.delete(preferred);
    }
  }
  const remaining = Array.from(discoveredKeys).sort((a, b) => a.localeCompare(b));
  for (const key of remaining) {
    orderedMiddle.push(key);
  }

  const columns: string[] = [];
  if (scope === 'user_subcollection') {
    columns.push('uid');
  }
  columns.push('id');
  for (const col of orderedMiddle.slice(0, 6)) {
    columns.push(col);
  }
  columns.push('created_at', 'updated_at');
  return columns;
}

export function DatabaseExplorerTab({
  overview,
  health,
  loading,
  overviewError = null,
  authError = null,
  apiToken,
  initialSubTab = 'catalog_master',
  onAuthFailure,
  onOpenTokenBar,
  onRefresh,
  onOpenCurationItem,
}: DatabaseExplorerTabProps) {
  const [subTab, setSubTab] = useState<ExplorerSubTab>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);
  const [search, setSearch] = useState<string>('');
  const [selectedUid, setSelectedUid] = useState<string>('all');
  const [sort, setSort] = useState<TableSortState>(DEFAULT_TABLE_SORT);
  const [exporting, setExporting] = useState<string | null>(null);
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState<boolean>(false);
  const [purging, setPurging] = useState<boolean>(false);
  const [purgeFeedback, setPurgeFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [inspectedRecord, setInspectedRecord] = useState<{
    record: Record<string, unknown>;
    title?: string;
    subtitle?: string;
    catalogRow?: CatalogMasterRow;
  } | null>(null);

  // Lote de recuperação de EAN via redes varejistas + Open Food Facts no Catálogo Master
  const [missingEanEligibleCount, setMissingEanEligibleCount] = useState<number | null>(null);
  const [enrichingMissingEan, setEnrichingMissingEan] = useState<boolean>(false);
  const [auditingFalsePositives, setAuditingFalsePositives] = useState<boolean>(false);
  const [deduplicatingSkus, setDeduplicatingSkus] = useState<boolean>(false);
  const [dedupPreview, setDedupPreview] = useState<{
    dryRun: boolean;
    totalScanned: number;
    duplicateGroupsCount: number;
    mergedCount: number;
    groups: Array<{
      key: string;
      winnerId: string;
      winnerDescription: string;
      absorbed: Array<{ id: string; description: string; gtin: string | null }>;
    }>;
  } | null>(null);
  const [rowActionBusyId, setRowActionBusyId] = useState<string | null>(null);
  const [rowActionMode, setRowActionMode] = useState<'clear' | 'clear_and_revalidate' | null>(null);
  const [rowCommercialOverrides, setRowCommercialOverrides] = useState<
    Record<string, Partial<CatalogMasterRow>>
  >({});
  const [missingEanFeedback, setMissingEanFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Coleções extras descobertas automaticamente no Firestore (somente leitura)
  const [extraCollections, setExtraCollections] = useState<ExtraCollectionDescriptor[]>([]);
  const [showEmptyCollections, setShowEmptyCollections] = useState<boolean>(false);
  const [extraLoadingList, setExtraLoadingList] = useState<boolean>(false);
  const [extraListError, setExtraListError] = useState<string | null>(null);
  const [extraDocs, setExtraDocs] = useState<Array<Record<string, unknown>>>([]);
  const [extraDocsLoading, setExtraDocsLoading] = useState<boolean>(false);
  const [extraDocsLoadingMore, setExtraDocsLoadingMore] = useState<boolean>(false);
  const [extraDocsError, setExtraDocsError] = useState<string | null>(null);
  const [extraHasMore, setExtraHasMore] = useState<boolean>(false);
  const [extraNextCursor, setExtraNextCursor] = useState<string | null>(null);

  // Modal somente leitura "Ver JSON" para inspeção de objetos aninhados
  const [jsonModalRow, setJsonModalRow] = useState<Record<string, unknown> | null>(null);
  const [copiedJson, setCopiedJson] = useState<boolean>(false);

  // Modal de edição completa do Catálogo Master (somente super_admin)
  const [editingCatalogRow, setEditingCatalogRow] = useState<CatalogMasterRow | null>(null);
  const [editDraft, setEditDraft] = useState<CatalogItemEditDraft | null>(null);
  const [savingEdit, setSavingEdit] = useState<boolean>(false);
  const [editError, setEditError] = useState<string | null>(null);

  const kpis = overview?.kpis;
  const activeUids = kpis?.active_user_ids ?? [];
  const adminEmail = overview?.session.email ?? '';
  const isSuperAdmin = overview?.session.role === 'super_admin';

  const subcategoriesByMacro = useMemo(() => {
    const entries: Array<{ categoria_macro: string; subcategoria: string }> = [];
    for (const macroNode of overview?.taxonomy.macros ?? []) {
      for (const sub of macroNode.subcategorias) {
        entries.push({ categoria_macro: macroNode.categoria_macro, subcategoria: sub.nome });
      }
    }
    return buildSubcategoriesByMacroMap(entries);
  }, [overview]);

  const storageLocations = useMemo<string[]>(() => {
    const locs = (overview?.taxonomy.locations ?? []).map((l) => l.comodo);
    return locs.length > 0 ? locs : [...OFFICIAL_STORAGE_LOCATIONS];
  }, [overview]);

  const buildAdminHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const trimmedToken = apiToken.trim();
    if (trimmedToken) {
      headers.Authorization = `Bearer ${trimmedToken}`;
    }
    if (adminEmail) {
      headers['x-admin-email'] = adminEmail;
    }
    return headers;
  }, [adminEmail, apiToken]);

  const fetchMissingEanSummary = useCallback(async () => {
    try {
      const response = await fetch('/api/admin/catalog/missing-ean-summary', {
        headers: buildAdminHeaders(),
      });
      if (!response.ok) return;
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        total_eligible?: number;
      }>(
        response,
        '/api/admin/catalog/missing-ean-summary',
        'Não foi possível consultar itens sem EAN.',
      );
      if (parsed.ok && parsed.data.ok && typeof parsed.data.total_eligible === 'number') {
        setMissingEanEligibleCount(parsed.data.total_eligible);
      }
    } catch {
      // Silencioso: fallback para contagem calculada no cliente
    }
  }, [buildAdminHeaders]);

  useEffect(() => {
    if (subTab === 'catalog_master') {
      void fetchMissingEanSummary();
    }
  }, [fetchMissingEanSummary, overview?.generated_at, subTab]);

  const handleEnrichMissingEanBatch = useCallback(async () => {
    if (enrichingMissingEan) return;
    setEnrichingMissingEan(true);
    setMissingEanFeedback(null);
    try {
      const response = await fetch('/api/admin/catalog/enrich-missing-ean', {
        method: 'POST',
        headers: {
          ...buildAdminHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ force: false, limit: 25 }),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        total_processed?: number;
        eans_recovered?: number;
        enriched_commercial?: number;
        open_food_facts_enriched?: number;
        store_catalog_enriched?: number;
        weighable_skipped?: number;
        manual_preserved?: number;
        remaining_eligible?: number;
        error?: { message?: string };
      }>(
        response,
        '/api/admin/catalog/enrich-missing-ean',
        'Não foi possível executar o lote de recuperação de EAN.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setMissingEanFeedback({
          kind: 'error',
          message: parsed.ok
            ? parsed.data.error?.message ??
              'Não foi possível executar o lote de recuperação de EAN.'
            : parsed.errorMessage,
        });
        return;
      }
      const d = parsed.data;
      if (typeof d.remaining_eligible === 'number') {
        setMissingEanEligibleCount(d.remaining_eligible);
      }
      setMissingEanFeedback({
        kind: 'success',
        message: `Lote concluído: ${d.total_processed ?? 0} processados · ${d.eans_recovered ?? 0} EANs recuperados nas redes · ${d.enriched_commercial ?? 0} fotos/nomes enriquecidos (OFF: ${d.open_food_facts_enriched ?? 0}, Vitrine Rede: ${d.store_catalog_enriched ?? 0}) · ${d.weighable_skipped ?? 0} pesáveis ignorados · ${d.manual_preserved ?? 0} manuais preservados.`,
      });
      onRefresh();
      void fetchMissingEanSummary();
    } catch {
      setMissingEanFeedback({
        kind: 'error',
        message: 'Falha de comunicação ao consultar itens sem EAN nas redes e Open Food Facts.',
      });
    } finally {
      setEnrichingMissingEan(false);
    }
  }, [buildAdminHeaders, enrichingMissingEan, fetchMissingEanSummary, onAuthFailure, onRefresh]);

  useEffect(() => {
    setRowCommercialOverrides({});
  }, [overview?.generated_at]);

  const handleAuditFalsePositives = useCallback(async () => {
    if (auditingFalsePositives) return;
    setAuditingFalsePositives(true);
    setMissingEanFeedback(null);
    try {
      const response = await fetch('/api/admin/catalog/reset-commercial-enrichment', {
        method: 'POST',
        headers: {
          ...buildAdminHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'audit_existing' }),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        total_audited?: number;
        kept_count?: number;
        cleared_count?: number;
        manual_skipped?: number;
        contradiction_flagged_count?: number;
        error?: { message?: string };
      }>(
        response,
        '/api/admin/catalog/reset-commercial-enrichment',
        'Não foi possível auditar falsos positivos do catálogo.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setMissingEanFeedback({
          kind: 'error',
          message: parsed.ok
            ? parsed.data.error?.message ?? 'Não foi possível auditar falsos positivos do catálogo.'
            : parsed.errorMessage,
        });
        return;
      }
      const d = parsed.data;
      const contradictions = d.contradiction_flagged_count ?? 0;
      setMissingEanFeedback({
        kind: 'success',
        message: `Auditoria de falsos positivos concluída: ${d.total_audited ?? 0} auditados · ${d.kept_count ?? 0} mantidos · ${d.cleared_count ?? 0} limpos · ${contradictions} contradições enviadas à curadoria · ${d.manual_skipped ?? 0} manuais preservados.`,
      });
      onRefresh();
      void fetchMissingEanSummary();
    } catch {
      setMissingEanFeedback({
        kind: 'error',
        message: 'Falha de comunicação ao auditar falsos positivos.',
      });
    } finally {
      setAuditingFalsePositives(false);
    }
  }, [
    auditingFalsePositives,
    buildAdminHeaders,
    fetchMissingEanSummary,
    onAuthFailure,
    onRefresh,
  ]);

  const openFullEditModal = useCallback(
    (row: CatalogMasterRow) => {
      const merged = rowCommercialOverrides[row.id]
        ? { ...row, ...rowCommercialOverrides[row.id] }
        : row;
      const macroVal =
        OFFICIAL_CATEGORIA_MACRO_LIST.find(
          (m) => m.toLowerCase() === (merged.categoria_macro ?? '').trim().toLowerCase(),
        ) ??
        merged.categoria_macro ??
        '';
      const subVal = merged.subcategoria ?? '';
      const genVal = merged.produto_generico ?? '';
      const labelVal = merged.product_type_label || genVal;
      const keyVal =
        merged.product_type_key ||
        (subVal && genVal ? buildCanonicalProductTypeKey(subVal, genVal) : '');
      const cleanName =
        merged.clean_display_name || merged.commercial_name || merged.descricao || '';
      const commercialName = merged.commercial_name || cleanName;
      const brandVal = merged.brand || merged.marca || '';
      const locationVal =
        storageLocations.find(
          (loc) => loc.toLowerCase() === (merged.onde_guardamos_efetivo ?? '').trim().toLowerCase(),
        ) ??
        merged.onde_guardamos_efetivo ??
        '';

      setEditingCatalogRow(merged);
      setEditDraft({
        doc_id: merged.id,
        clean_display_name: cleanName,
        commercial_name: commercialName,
        descricao: merged.descricao || merged.descricao_original || cleanName,
        brand: brandVal,
        tamanho: merged.tamanho || '',
        price_basis: normalizePriceBasisForEdit(merged.price_basis),
        unidade_efetiva: normalizeUnitForEdit(merged.unidade_efetiva),
        categoria_macro: macroVal,
        subcategoria: subVal,
        produto_generico: genVal,
        product_type_label: labelVal,
        product_type_key: keyVal,
        onde_guardamos_efetivo: locationVal,
        labelEditedManually: Boolean(labelVal && genVal && labelVal !== genVal),
        keyEditedManually: false,
      });
      setEditError(null);
    },
    [rowCommercialOverrides, storageLocations],
  );

  const handleSaveFullEdit = useCallback(async () => {
    if (!editDraft || savingEdit) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const response = await fetch('/api/admin/catalog/item', {
        method: 'PATCH',
        headers: {
          ...buildAdminHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          doc_id: editDraft.doc_id,
          clean_display_name: editDraft.clean_display_name.trim(),
          commercial_name: editDraft.commercial_name.trim(),
          descricao: editDraft.descricao.trim(),
          brand: editDraft.brand.trim(),
          tamanho: editDraft.tamanho.trim(),
          price_basis: editDraft.price_basis,
          unidade_efetiva: editDraft.unidade_efetiva,
          categoria_macro: editDraft.categoria_macro.trim(),
          subcategoria: editDraft.subcategoria.trim(),
          produto_generico: editDraft.produto_generico.trim(),
          product_type_label: editDraft.product_type_label.trim(),
          product_type_key: editDraft.product_type_key.trim().toLowerCase(),
          onde_guardamos_efetivo: editDraft.onde_guardamos_efetivo.trim(),
        }),
      });

      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        setEditError(
          response.status === 403
            ? 'Apenas administradores com perfil super_admin podem editar itens diretamente.'
            : 'Sessão/token expirado. Reautentique-se para salvar.',
        );
        return;
      }

      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        item?: Record<string, unknown>;
        error?: { message?: string };
      }>(
        response,
        '/api/admin/catalog/item',
        'Não foi possível salvar as alterações do item no Catálogo Master.',
      );

      if (!parsed.ok || !parsed.data.ok || !parsed.data.item) {
        setEditError(
          parsed.ok
            ? parsed.data.error?.message ??
                'Não foi possível salvar as alterações do item no Catálogo Master.'
            : parsed.errorMessage,
        );
        return;
      }

      const saved = parsed.data.item;
      const updatedPatch: Partial<CatalogMasterRow> = {
        clean_display_name:
          typeof saved.clean_display_name === 'string'
            ? saved.clean_display_name
            : editDraft.clean_display_name.trim(),
        commercial_name:
          typeof saved.commercial_name === 'string'
            ? saved.commercial_name
            : editDraft.commercial_name.trim(),
        descricao:
          typeof saved.descricao === 'string' ? saved.descricao : editDraft.descricao.trim(),
        brand: typeof saved.brand === 'string' ? saved.brand : null,
        marca: typeof saved.marca === 'string' ? saved.marca : '',
        tamanho: typeof saved.tamanho === 'string' ? saved.tamanho : '',
        price_basis:
          typeof saved.price_basis === 'string' ? saved.price_basis : editDraft.price_basis,
        unidade_efetiva:
          typeof saved.unidade_efetiva === 'string'
            ? saved.unidade_efetiva
            : editDraft.unidade_efetiva,
        categoria_macro:
          typeof saved.categoria_macro === 'string'
            ? saved.categoria_macro
            : editDraft.categoria_macro.trim(),
        subcategoria:
          typeof saved.subcategoria === 'string'
            ? saved.subcategoria
            : editDraft.subcategoria.trim(),
        produto_generico:
          typeof saved.produto_generico === 'string'
            ? saved.produto_generico
            : editDraft.produto_generico.trim(),
        product_type_label:
          typeof saved.product_type_label === 'string'
            ? saved.product_type_label
            : editDraft.product_type_label.trim(),
        product_type_key:
          typeof saved.product_type_key === 'string'
            ? saved.product_type_key
            : editDraft.product_type_key.trim().toLowerCase(),
        onde_guardamos_efetivo:
          typeof saved.onde_guardamos_efetivo === 'string'
            ? saved.onde_guardamos_efetivo
            : editDraft.onde_guardamos_efetivo.trim(),
        manual_override: true,
        manual_commercial_override: true,
        needs_review: false,
        catalog_status: 'ready',
        updated_at: typeof saved.updated_at === 'string' ? saved.updated_at : new Date().toISOString(),
      };

      setRowCommercialOverrides((prev) => ({
        ...prev,
        [editDraft.doc_id]: {
          ...prev[editDraft.doc_id],
          ...updatedPatch,
        },
      }));

      setInspectedRecord((prev) => {
        if (!prev || prev.catalogRow?.id !== editDraft.doc_id) return prev;
        const nextRow: CatalogMasterRow = {
          ...prev.catalogRow,
          ...updatedPatch,
        };
        return {
          ...prev,
          title: updatedPatch.clean_display_name || prev.title,
          record: {
            ...prev.record,
            ...saved,
          },
          catalogRow: nextRow,
        };
      });

      setMissingEanFeedback({
        kind: 'success',
        message: `Item "${editDraft.clean_display_name.trim()}" salvo com trava manual de curadoria e comercial.`,
      });
      setEditingCatalogRow(null);
      setEditDraft(null);
      onRefresh();
    } catch {
      setEditError('Falha de comunicação ao salvar alterações do item.');
    } finally {
      setSavingEdit(false);
    }
  }, [buildAdminHeaders, editDraft, onAuthFailure, onRefresh, savingEdit]);

  const handleDeduplicateSkus = useCallback(
    async (dryRun: boolean) => {
      if (deduplicatingSkus) return;
      setDeduplicatingSkus(true);
      setMissingEanFeedback(null);
      try {
        const response = await fetch('/api/admin/catalog/deduplicate-skus', {
          method: 'POST',
          headers: {
            ...buildAdminHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dryRun }),
        });
        if (response.status === 401 || response.status === 403) {
          await onAuthFailure(response);
          return;
        }
        const parsed = await parseJsonResponseSafe<{
          ok?: boolean;
          dryRun?: boolean;
          totalScanned?: number;
          duplicateGroupsCount?: number;
          mergedCount?: number;
          updatedDeparaRefs?: number;
          updatedShoppingListRefs?: number;
          groups?: Array<{
            key: string;
            winnerId: string;
            winnerDescription: string;
            absorbed: Array<{ id: string; description: string; gtin: string | null }>;
          }>;
          error?: { message?: string };
        }>(
          response,
          '/api/admin/catalog/deduplicate-skus',
          'Não foi possível analisar ou unificar SKUs duplicados.',
        );
        if (!parsed.ok || !parsed.data.ok) {
          setMissingEanFeedback({
            kind: 'error',
            message: parsed.ok
              ? parsed.data.error?.message ??
                'Não foi possível analisar ou unificar SKUs duplicados.'
              : parsed.errorMessage,
          });
          return;
        }
        const d = parsed.data;
        const groups = Array.isArray(d.groups) ? d.groups : [];
        if (dryRun) {
          setDedupPreview({
            dryRun: true,
            totalScanned: d.totalScanned ?? 0,
            duplicateGroupsCount: d.duplicateGroupsCount ?? 0,
            mergedCount: d.mergedCount ?? 0,
            groups,
          });
          if ((d.duplicateGroupsCount ?? 0) === 0) {
            setMissingEanFeedback({
              kind: 'success',
              message: `Nenhum SKU duplicado encontrado (${d.totalScanned ?? 0} registros verificados).`,
            });
          }
        } else {
          setDedupPreview(null);
          setMissingEanFeedback({
            kind: 'success',
            message: `Unificação concluída: ${d.duplicateGroupsCount ?? 0} grupos fundidos · ${d.mergedCount ?? 0} duplicatas removidas · referências atualizadas (De-Para: ${d.updatedDeparaRefs ?? 0}, Listas: ${d.updatedShoppingListRefs ?? 0}).`,
          });
          onRefresh();
          void fetchMissingEanSummary();
        }
      } catch {
        setMissingEanFeedback({
          kind: 'error',
          message: 'Falha de comunicação ao unificar SKUs duplicados.',
        });
      } finally {
        setDeduplicatingSkus(false);
      }
    },
    [buildAdminHeaders, deduplicatingSkus, fetchMissingEanSummary, onAuthFailure, onRefresh],
  );

  const handleRowCommercialAction = useCallback(
    async (row: CatalogMasterRow, mode: 'clear' | 'clear_and_revalidate') => {
      if (rowActionBusyId) return;
      setRowActionBusyId(row.id);
      setRowActionMode(mode);
      setMissingEanFeedback(null);
      try {
        const response = await fetch('/api/admin/catalog/reset-commercial-enrichment', {
          method: 'POST',
          headers: {
            ...buildAdminHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ skuId: row.id, mode }),
        });
        if (response.status === 401 || response.status === 403) {
          await onAuthFailure(response);
          return;
        }
        const parsed = await parseJsonResponseSafe<{
          ok?: boolean;
          gtin_erased?: boolean;
          gtin_preserved_sefaz?: boolean;
          outcome?: { status?: string } | null;
          updated_doc?: Record<string, unknown>;
          error?: { message?: string };
        }>(
          response,
          '/api/admin/catalog/reset-commercial-enrichment',
          'Não foi possível atualizar o enriquecimento comercial do item.',
        );
        if (!parsed.ok || !parsed.data.ok) {
          setMissingEanFeedback({
            kind: 'error',
            message: parsed.ok
              ? parsed.data.error?.message ??
                'Não foi possível atualizar o enriquecimento comercial do item.'
              : parsed.errorMessage,
          });
          return;
        }

        const updatedDoc = parsed.data.updated_doc;
        const nextGtin =
          updatedDoc && typeof updatedDoc.gtin === 'string' && updatedDoc.gtin.trim()
            ? updatedDoc.gtin.trim()
            : updatedDoc && typeof updatedDoc.ean === 'string' && updatedDoc.ean.trim()
              ? updatedDoc.ean.trim()
              : parsed.data.gtin_erased
                ? ''
                : row.gtin;
        const nextImg =
          updatedDoc && typeof updatedDoc.image_url === 'string' && updatedDoc.image_url.trim()
            ? updatedDoc.image_url.trim()
            : updatedDoc && typeof updatedDoc.foto_url === 'string' && updatedDoc.foto_url.trim()
              ? updatedDoc.foto_url.trim()
              : null;
        const nextGtinSource: 'sefaz' | 'store_lookup' | 'none' =
          updatedDoc &&
          (updatedDoc.gtin_source === 'sefaz' ||
            updatedDoc.gtin_source === 'store_lookup' ||
            updatedDoc.gtin_source === 'none')
            ? updatedDoc.gtin_source
            : parsed.data.gtin_preserved_sefaz
              ? 'sefaz'
              : 'none';
        const nextEnrichSource: 'store_catalog' | 'bluesoft_cosmos' | 'open_food_facts' | 'none' =
          updatedDoc &&
          (updatedDoc.enrichment_source === 'store_catalog' ||
            updatedDoc.enrichment_source === 'bluesoft_cosmos' ||
            updatedDoc.enrichment_source === 'open_food_facts' ||
            updatedDoc.enrichment_source === 'none')
            ? updatedDoc.enrichment_source
            : 'none';

        setRowCommercialOverrides((prev) => ({
          ...prev,
          [row.id]: {
            gtin: nextGtin,
            foto: nextImg,
            image_url: nextImg,
            commercial_name:
              updatedDoc &&
              typeof updatedDoc.commercial_name === 'string' &&
              updatedDoc.commercial_name.trim()
                ? updatedDoc.commercial_name.trim()
                : null,
            brand:
              updatedDoc && typeof updatedDoc.brand === 'string' && updatedDoc.brand.trim()
                ? updatedDoc.brand.trim()
                : null,
            marca:
              updatedDoc && typeof updatedDoc.marca === 'string' && updatedDoc.marca.trim()
                ? updatedDoc.marca.trim()
                : updatedDoc?.marca === null
                  ? ''
                  : row.marca,
            gtin_source: nextGtinSource,
            enrichment_source: nextEnrichSource,
            enrichment_dismissed: updatedDoc
              ? updatedDoc.enrichment_dismissed === true
              : mode === 'clear',
          },
        }));

        const label = row.descricao_original || row.descricao;
        setMissingEanFeedback({
          kind: 'success',
          message:
            mode === 'clear'
              ? parsed.data.gtin_preserved_sefaz
                ? `Enriquecimento limpo em "${label}" (EAN SEFAZ preservado; marcado como dispensado).`
                : `Enriquecimento e EAN de loja limpos em "${label}" (marcado como dispensado).`
              : parsed.data.outcome?.status === 'enriched'
                ? `"${label}" revalidado com sucesso sob as regras rígidas de plausibilidade.`
                : `"${label}" limpo e reavaliado: nenhum candidato aprovado sob as regras rígidas.`,
        });
        void fetchMissingEanSummary();
      } catch {
        setMissingEanFeedback({
          kind: 'error',
          message: 'Falha de comunicação ao atualizar o item.',
        });
      } finally {
        setRowActionBusyId(null);
        setRowActionMode(null);
      }
    },
    [buildAdminHeaders, fetchMissingEanSummary, onAuthFailure, rowActionBusyId],
  );

  const fetchExtraCollections = useCallback(async () => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    setExtraLoadingList(true);
    setExtraListError(null);
    try {
      const response = await fetch('/api/admin/firestore/extra-collections', {
        headers: buildAdminHeaders(),
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const parsed = await parseJsonResponseSafe<{
        ok?: boolean;
        collections?: ExtraCollectionDescriptor[];
        error?: { message?: string } | string;
      }>(
        response,
        '/api/admin/firestore/extra-collections',
        'Não foi possível listar as coleções extras do Firestore.',
      );
      if (!parsed.ok) {
        setExtraListError(parsed.errorMessage);
        return;
      }
      const data = parsed.data;
      if (data.ok && Array.isArray(data.collections)) {
        setExtraCollections(data.collections);
      } else {
        const msg =
          typeof data.error === 'string'
            ? data.error
            : data.error?.message ?? 'Resposta inesperada ao listar coleções extras do Firestore.';
        setExtraListError(msg);
      }
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      setExtraListError(
        isAbort
          ? 'Erro HTTP 504 (Timeout): tempo limite excedido ao listar coleções extras do Firestore.'
          : 'Falha de conexão ao descobrir coleções extras do Firestore.',
      );
    } finally {
      window.clearTimeout(timeout);
      setExtraLoadingList(false);
    }
  }, [buildAdminHeaders, onAuthFailure]);

  // Só dispara descoberta de coleções extras depois que o overview carregar (evita duplicação no boot e tempestade quando 401/503)
  useEffect(() => {
    if (!overview?.generated_at || authError || overviewError) {
      return;
    }
    void fetchExtraCollections();
  }, [authError, fetchExtraCollections, overview?.generated_at, overviewError]);

  const activeExtraCollection = useMemo<ExtraCollectionDescriptor | null>(() => {
    if (!isExtraSubTab(subTab)) return null;
    const extraId = subTab.slice('extra:'.length);
    return extraCollections.find((col) => col.id === extraId) ?? null;
  }, [extraCollections, subTab]);

  const fetchExtraCollectionDocs = useCallback(
    async (
      col: ExtraCollectionDescriptor,
      options?: { append?: boolean; startAfterId?: string | null; uidFilter?: string },
    ) => {
      const isAppend = options?.append === true;
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      if (isAppend) {
        setExtraDocsLoadingMore(true);
      } else {
        setExtraDocsLoading(true);
        setExtraDocsError(null);
      }

      try {
        const params = new URLSearchParams({
          collectionName: col.collectionName,
          scope: col.scope,
          limit: '50',
        });
        if (options?.startAfterId) {
          params.set('startAfterId', options.startAfterId);
        }
        const effectiveUid = options?.uidFilter ?? selectedUid;
        if (col.scope === 'user_subcollection' && effectiveUid !== 'all') {
          params.set('uid', effectiveUid);
        }

        const requestUrl = `/api/admin/firestore/extra-collection-docs?${params.toString()}`;
        const response = await fetch(requestUrl, {
          headers: buildAdminHeaders(),
          signal: controller.signal,
        });

        if (response.status === 401 || response.status === 403) {
          await onAuthFailure(response);
          return;
        }

        const parsed = await parseJsonResponseSafe<ExtraCollectionDocsResponse>(
          response,
          requestUrl,
          'Não foi possível consultar os documentos desta coleção.',
        );

        if (!parsed.ok || !parsed.data.ok) {
          setExtraDocsError(
            parsed.ok
              ? `Erro HTTP ${response.status}: ${
                  parsed.data.error?.message ?? 'Não foi possível consultar os documentos desta coleção.'
                }`
              : parsed.errorMessage,
          );
          if (!isAppend) {
            setExtraDocs([]);
            setExtraHasMore(false);
            setExtraNextCursor(null);
          }
          return;
        }

        const data = parsed.data;
        setExtraDocs((prev) => (isAppend ? [...prev, ...data.docs] : data.docs));
        setExtraHasMore(Boolean(data.hasMore));
        setExtraNextCursor(data.nextCursor ?? null);
      } catch (err: unknown) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        setExtraDocsError(
          isAbort
            ? 'Erro HTTP 504 (Timeout): tempo limite excedido ao consultar documentos da coleção.'
            : 'Falha de conexão ao consultar os documentos da coleção.',
        );
        if (!isAppend) {
          setExtraDocs([]);
          setExtraHasMore(false);
          setExtraNextCursor(null);
        }
      } finally {
        window.clearTimeout(timeout);
        if (isAppend) {
          setExtraDocsLoadingMore(false);
        } else {
          setExtraDocsLoading(false);
        }
      }
    },
    [buildAdminHeaders, onAuthFailure, selectedUid],
  );

  useEffect(() => {
    if (!activeExtraCollection) {
      return;
    }
    void fetchExtraCollectionDocs(activeExtraCollection, {
      append: false,
      uidFilter: selectedUid,
    });
  }, [activeExtraCollection, fetchExtraCollectionDocs, selectedUid]);

  const currentRawRows = useMemo<Array<Record<string, unknown>>>(() => {
    if (isExtraSubTab(subTab)) {
      return extraDocs;
    }
    if (!overview) return [];
    switch (subTab) {
      case 'catalog_master':
        return overview.datasets.catalog_master as unknown as Array<Record<string, unknown>>;
      case 'itens_expandidos':
        return overview.datasets.itens_expandidos;
      case 'compras_lidas':
        return overview.datasets.compras_lidas;
      case 'preferencias_usuario':
        return overview.datasets.preferencias_usuario;
      case 'economizar_cache':
        return overview.datasets.economizar_cache;
      case 'api_context':
        return [];
    }
  }, [extraDocs, overview, subTab]);

  const builtinTabCounts = useMemo<Partial<Record<BuiltinExplorerSubTab, number>>>(() => {
    if (!overview) return {};
    return {
      catalog_master: overview.datasets.catalog_master.length,
      itens_expandidos: overview.datasets.itens_expandidos.length,
      compras_lidas: overview.datasets.compras_lidas.length,
      preferencias_usuario: overview.datasets.preferencias_usuario.length,
      economizar_cache: overview.kpis.cache_4_redes_total ?? overview.datasets.economizar_cache.length,
    };
  }, [overview]);

  const visibleBuiltinTabs = useMemo(() => {
    if (showEmptyCollections || !overview) return BUILTIN_SUB_TABS;
    return BUILTIN_SUB_TABS.filter((tab) => {
      if (tab.id === 'catalog_master' || tab.id === 'api_context') return true;
      return (builtinTabCounts[tab.id] ?? 0) > 0;
    });
  }, [builtinTabCounts, overview, showEmptyCollections]);

  const visibleExtraCollections = useMemo(() => {
    if (showEmptyCollections) return extraCollections;
    return extraCollections.filter(
      (col) => col.count > 0 && !LEGACY_EMPTY_COLLECTIONS.has(col.collectionName),
    );
  }, [extraCollections, showEmptyCollections]);

  const hiddenEmptyCount = useMemo(() => {
    const emptyExtra = extraCollections.filter((col) => col.count === 0).length;
    const emptyBuiltin = overview
      ? BUILTIN_SUB_TABS.filter(
          (tab) =>
            tab.id !== 'catalog_master' &&
            tab.id !== 'api_context' &&
            (builtinTabCounts[tab.id] ?? 0) === 0,
        ).length
      : 0;
    return emptyExtra + emptyBuiltin;
  }, [builtinTabCounts, extraCollections, overview]);

  const isUserScopedSubTab =
    subTab === 'itens_expandidos' ||
    subTab === 'compras_lidas' ||
    subTab === 'preferencias_usuario' ||
    activeExtraCollection?.scope === 'user_subcollection';

  const extraColumns = useMemo<string[]>(() => {
    if (!activeExtraCollection) return [];
    return buildDynamicColumns(extraDocs, activeExtraCollection.scope);
  }, [activeExtraCollection, extraDocs]);

  const extraColumnTypes = useMemo<Record<string, SortColumnType>>(() => {
    if (!activeExtraCollection) return {};
    const types: Record<string, SortColumnType> = {};
    for (const col of extraColumns) {
      types[col] = inferDynamicColumnType(col, extraDocs);
    }
    return types;
  }, [activeExtraCollection, extraColumns, extraDocs]);

  const isRootUsersExtraTab =
    activeExtraCollection?.collectionName === 'users' && activeExtraCollection.scope === 'root';

  const usersBasalStats = useMemo(() => {
    if (!isRootUsersExtraTab) return null;
    let withBasalV6 = 0;
    let totalBasalItems = 0;
    for (const row of extraDocs) {
      const summary = extractBasalV6SummaryFromRow(row);
      if (summary) {
        withBasalV6 += 1;
        totalBasalItems += summary.basal_cart_count;
      }
    }
    return {
      totalUsers: extraDocs.length,
      withBasalV6,
      avgBasalItems: withBasalV6 > 0 ? Math.round(totalBasalItems / withBasalV6) : 0,
    };
  }, [extraDocs, isRootUsersExtraTab]);

  const jsonModalBasalSummary = useMemo(
    () => (jsonModalRow ? extractBasalV6SummaryFromRow(jsonModalRow) : null),
    [jsonModalRow],
  );

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return currentRawRows.filter((row) => {
      if (
        !isExtraSubTab(subTab) &&
        isUserScopedSubTab &&
        selectedUid !== 'all' &&
        String(row.uid ?? '') !== selectedUid
      ) {
        return false;
      }
      if (!q) return true;
      return JSON.stringify(row).toLowerCase().includes(q);
    });
  }, [currentRawRows, isUserScopedSubTab, search, selectedUid, subTab]);

  const sortedRows = useMemo(() => {
    if (subTab === 'api_context') return [];
    let colType: SortColumnType = 'text';
    if (isExtraSubTab(subTab)) {
      colType = extraColumnTypes[sort.key] ?? inferDynamicColumnType(sort.key, filteredRows);
    } else if (isPurgeableBuiltinTab(subTab)) {
      colType = BUILTIN_COLUMN_TYPES[subTab][sort.key] ?? 'text';
    }
    return sortTableRows(filteredRows, sort, colType);
  }, [extraColumnTypes, filteredRows, sort, subTab]);

  const handleSort = (key: string) => {
    setSort((prev) => toggleTableSort(prev, key));
  };

  const handleSelectSubTab = (nextTab: ExplorerSubTab) => {
    setSubTab(nextTab);
    setSearch('');
    setSort(DEFAULT_TABLE_SORT);
    setConfirmPurgeOpen(false);
    setPurgeFeedback(null);
    setJsonModalRow(null);
  };

  const handleRefreshAll = () => {
    onRefresh();
    if (overview?.generated_at && activeExtraCollection) {
      void fetchExtraCollectionDocs(activeExtraCollection, {
        append: false,
        uidFilter: selectedUid,
      });
    }
  };

  const exportFileSlug = activeExtraCollection
    ? activeExtraCollection.collectionName
    : subTab;

  const handleExportXlsx = async () => {
    setExporting('xlsx');
    try {
      const blob = await exportRowsToXlsxBlob({
        collectionName: exportFileSlug,
        rows: sortedRows,
      });
      triggerDownload(
        blob,
        `recompra-${exportFileSlug}-${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
    } finally {
      setExporting(null);
    }
  };

  const handleExportCsv = () => {
    const csv = exportRowsToCsv({
      collectionName: exportFileSlug,
      rows: sortedRows,
    });
    triggerDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `recompra-${exportFileSlug}-${new Date().toISOString().slice(0, 10)}.csv`,
    );
  };

  const handleExportJson = () => {
    const json = exportRowsToJson({
      collectionName: exportFileSlug,
      rows: sortedRows,
    });
    triggerDownload(
      new Blob([json], { type: 'application/json;charset=utf-8' }),
      `recompra-${exportFileSlug}-${new Date().toISOString().slice(0, 10)}.json`,
    );
  };

  const handleConfirmPurge = async () => {
    if (!isPurgeableBuiltinTab(subTab) || purging) return;
    setPurging(true);
    setPurgeFeedback(null);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...buildAdminHeaders(),
      };

      const payload: { table: PurgeableTableId; uid?: string } = {
        table: subTab,
      };
      if (isUserScopedSubTab && selectedUid !== 'all') {
        payload.uid = selectedUid;
      }

      const response = await fetch('/api/admin/explorer/purge-table', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (response.status === 401 || response.status === 403) {
        setConfirmPurgeOpen(false);
        await onAuthFailure(response);
        return;
      }

      const data = (await response.json()) as {
        ok?: boolean;
        deleted_count?: number;
        error?: { message?: string };
      };

      if (!response.ok || !data.ok) {
        setConfirmPurgeOpen(false);
        setPurgeFeedback({
          kind: 'error',
          message: data.error?.message ?? 'Não foi possível excluir os registros da tabela.',
        });
        return;
      }

      const removed = typeof data.deleted_count === 'number' ? data.deleted_count : 0;
      setConfirmPurgeOpen(false);
      setPurgeFeedback({
        kind: 'success',
        message:
          removed === 1
            ? '1 registro removido com sucesso.'
            : `${removed} registros removidos com sucesso.`,
      });
      onRefresh();
    } catch {
      setConfirmPurgeOpen(false);
      setPurgeFeedback({
        kind: 'error',
        message: 'Falha de conexão ao excluir registros da tabela.',
      });
    } finally {
      setPurging(false);
    }
  };

  const handleCopyJsonModal = async () => {
    if (!jsonModalRow) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(jsonModalRow, null, 2));
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // Clipboard indisponível no contexto do navegador
    }
  };

  const activeTabTitle = activeExtraCollection
    ? activeExtraCollection.scope === 'user_subcollection'
      ? `${activeExtraCollection.label} (users/{uid}/${activeExtraCollection.collectionName}) · Somente leitura`
      : `${activeExtraCollection.label} (${activeExtraCollection.collectionName}) · Somente leitura`
    : (BUILTIN_SUB_TABS.find((t) => t.id === subTab)?.label ?? BUILTIN_SUB_TABS[0]!.label);

  const activeBuiltinShortLabel =
    BUILTIN_SUB_TABS.find((t) => t.id === subTab)?.shortLabel ?? '';

  const registeredUsersTotal = kpis?.registered_users_total ?? 0;
  const closedListsTotal = kpis?.closed_lists_total ?? 0;
  const activeListsTotal = kpis?.active_lists_total ?? 0;

  return (
    <section className="space-y-6">
      {/* Faixa de 6 KPIs reais do Firestore */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Catálogo Global</p>
          <p className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {kpis ? kpis.catalog_total : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
            {kpis
              ? `${kpis.catalog_classified_percent}% classificados · ${kpis.catalog_manual_override} manuais`
              : 'Carregando...'}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Cupons / Itens Lidos</p>
          <p className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {kpis ? `${kpis.compras_total} / ${kpis.itens_lidos_total}` : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
            {kpis
              ? `${kpis.active_users_count} ${kpis.active_users_count === 1 ? 'usuário ativo' : 'usuários ativos'}`
              : 'Descoberta nuvem'}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Expandidos / Preferências</p>
          <p className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {kpis ? `${kpis.itens_expandidos_total} / ${kpis.preferencias_total}` : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">Subcoleções reais</p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Índice de Redes</p>
          <p className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {kpis ? kpis.cache_4_redes_total : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">store_sku_index (redes ativas)</p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Usuários / Listas Fechadas</p>
          <p className="mt-1.5 font-display text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
            {kpis ? `${registeredUsersTotal} / ${closedListsTotal}` : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
            {kpis
              ? `${registeredUsersTotal} cadastrados · ${closedListsTotal} fechadas${
                  activeListsTotal > 0 ? ` · ${activeListsTotal} ativas` : ''
                }`
              : 'Carregando...'}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-3.5">
          <p className="text-xs font-medium text-slate-500">Status IA / Firestore</p>
          <div className="mt-2 flex items-center gap-1.5 text-xs font-semibold">
            {health?.ok ?? (kpis?.firestore_ok && kpis?.gemini_ok) ? (
              <>
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                <span className="text-emerald-700">Operacional</span>
              </>
            ) : (
              <>
                <AlertCircle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
                <span className="text-amber-700">Atenção</span>
              </>
            )}
          </div>
          <p
            className={`mt-1 truncate font-mono text-[11px] ${
              health && !health.firestore.ok ? 'text-red-700' : 'text-slate-500'
            }`}
            title={
              health && !health.firestore.ok
                ? `Firestore: ${health.firestore.message}`
                : (health?.gemini.model ?? kpis?.gemini_model ?? 'gemini-3.5-flash-lite')
            }
          >
            {health && !health.firestore.ok
              ? `Firestore: ${health.firestore.message}`
              : (health?.gemini.model ?? kpis?.gemini_model ?? 'gemini-3.5-flash-lite')}
          </p>
        </div>
      </div>

      {/* Container principal do Explorer */}
      <div className="rounded-xl border border-slate-200 bg-white">
        {/* Sub-abas de inspeção + coleções extras descobertas automaticamente (vazias ocultas por padrão) */}
        <div className="border-b border-slate-200 px-4 pt-3 flex items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Coleções do Database Explorer"
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0"
          >
            {visibleBuiltinTabs.map((tab, idx) => {
              const active = subTab === tab.id;
              const tabCount = builtinTabCounts[tab.id];
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleSelectSubTab(tab.id)}
                  className={`border-b-2 px-3 py-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'border-slate-900 text-slate-900 font-semibold'
                      : 'border-transparent text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <span className="font-mono text-[11px] text-slate-400 mr-1.5">{idx + 1}.</span>
                  {tab.shortLabel}
                  {typeof tabCount === 'number' && (
                    <span className="ml-1.5 font-mono text-[10px] text-slate-400 tabular-nums">
                      ({tabCount})
                    </span>
                  )}
                </button>
              );
            })}

            {visibleExtraCollections.map((col, idx) => {
              const tabId: ExplorerSubTab = `extra:${col.id}`;
              const active = subTab === tabId;
              const num = visibleBuiltinTabs.length + idx + 1;
              return (
                <button
                  key={col.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleSelectSubTab(tabId)}
                  title={
                    col.scope === 'user_subcollection'
                      ? `Subcoleção users/{uid}/${col.collectionName} (somente leitura)`
                      : `Coleção raiz ${col.collectionName} (somente leitura)`
                  }
                  className={`border-b-2 px-3 py-2.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'border-slate-900 text-slate-900 font-semibold'
                      : 'border-transparent text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <span className="font-mono text-[11px] text-slate-400 mr-1.5">{num}.</span>
                  <span>{col.label}</span>
                  <span className="ml-1.5 font-mono text-[10px] text-slate-400 tabular-nums">
                    ({col.count})
                  </span>
                </button>
              );
            })}
          </div>

          {hiddenEmptyCount > 0 && (
            <button
              type="button"
              onClick={() => setShowEmptyCollections((prev) => !prev)}
              className="mb-1 shrink-0 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer whitespace-nowrap"
              title="Exibir ou ocultar coleções com 0 documentos na barra de abas"
            >
              {showEmptyCollections
                ? 'Ocultar vazias'
                : `Mostrar vazias (${hiddenEmptyCount})`}
            </button>
          )}
        </div>

        {/* Barra padronizada: título + busca + filtro usuário + exportação local + atualizar (+ deletar tudo apenas abas 1-6) */}
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 truncate">{activeTabTitle}</h2>
            {subTab !== 'api_context' && (
              <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                Exibindo {sortedRows.length} de {currentRawRows.length} registros em nuvem
                {activeExtraCollection && extraHasMore ? ' · mais páginas disponíveis' : ''}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {subTab !== 'api_context' && (
              <>
                <div className="relative min-w-[220px] flex-1 sm:flex-none">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Busca rápida na tabela..."
                    aria-label="Busca rápida na tabela"
                    className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                  />
                </div>

                {isUserScopedSubTab && activeUids.length > 0 && (
                  <select
                    value={selectedUid}
                    onChange={(e) => setSelectedUid(e.target.value)}
                    aria-label="Filtrar por usuário"
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-slate-900 focus:outline-none"
                  >
                    <option value="all">Todos os usuários ({activeUids.length})</option>
                    {activeUids.map((uid) => (
                      <option key={uid} value={uid}>
                        {uid}
                      </option>
                    ))}
                  </select>
                )}

                {subTab === 'catalog_master' && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleEnrichMissingEanBatch()}
                      disabled={enrichingMissingEan || auditingFalsePositives || loading}
                      title="Recupera EANs ausentes via redes varejistas e enriquece nome comercial, marca e foto (Open Food Facts + Vitrine Rede), ignorando pesáveis e edições manuais"
                      className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
                    >
                      <Barcode
                        className={`h-3.5 w-3.5 ${enrichingMissingEan ? 'animate-pulse' : ''}`}
                        aria-hidden="true"
                      />
                      <span>
                        {enrichingMissingEan
                          ? 'Consultando Sem EAN...'
                          : `Consultar Itens Sem EAN (${missingEanEligibleCount ?? '—'})`}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleAuditFalsePositives()}
                      disabled={
                        auditingFalsePositives || enrichingMissingEan || deduplicatingSkus || loading
                      }
                      title="Reavalia todos os itens enriquecidos via loja (EAN Loja / Vitrine Rede) com as Regras A–F e limpa automaticamente os falsos positivos"
                      className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50/70 px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100/80 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <ShieldCheck
                        className={`h-3.5 w-3.5 ${auditingFalsePositives ? 'animate-pulse' : ''}`}
                        aria-hidden="true"
                      />
                      <span>
                        {auditingFalsePositives
                          ? 'Auditando Falsos Positivos...'
                          : 'Auditar Falsos Positivos'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleDeduplicateSkus(true)}
                      disabled={
                        deduplicatingSkus || auditingFalsePositives || enrichingMissingEan || loading
                      }
                      title="Localiza SKUs duplicados por GTIN válido ou chave compacta de descrição (prévia dry-run antes de confirmar fusão)"
                      className="inline-flex items-center gap-1.5 rounded-md border border-indigo-300 bg-indigo-50/70 px-3 py-1.5 text-xs font-semibold text-indigo-950 hover:bg-indigo-100/80 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <GitMerge
                        className={`h-3.5 w-3.5 ${deduplicatingSkus ? 'animate-pulse' : ''}`}
                        aria-hidden="true"
                      />
                      <span>
                        {deduplicatingSkus ? 'Analisando Duplicatas...' : 'Unificar SKUs Duplicados'}
                      </span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => void handleExportXlsx()}
                  disabled={exporting !== null || sortedRows.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  <span>{exporting === 'xlsx' ? 'Gerando...' : 'Baixar .xlsx Local'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleExportCsv}
                  disabled={sortedRows.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  <span>CSV Completo</span>
                </button>

                <button
                  type="button"
                  onClick={handleExportJson}
                  disabled={sortedRows.length === 0}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <FileJson className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  <span>JSON Completo</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={handleRefreshAll}
              disabled={loading || purging || extraDocsLoading || extraLoadingList}
              aria-label="Atualizar dados da nuvem"
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading || extraDocsLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Atualizar</span>
            </button>

            {isPurgeableBuiltinTab(subTab) && (
              <button
                type="button"
                onClick={() => {
                  setPurgeFeedback(null);
                  setConfirmPurgeOpen(true);
                }}
                disabled={loading || purging}
                aria-label={`Deletar tudo em ${activeBuiltinShortLabel}`}
                className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Deletar tudo</span>
              </button>
            )}
          </div>
        </div>

        {purgeFeedback && (
          <div
            role={purgeFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`border-b px-5 py-2.5 text-xs font-medium ${
              purgeFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {purgeFeedback.message}
          </div>
        )}

        {subTab === 'catalog_master' && missingEanFeedback && (
          <div
            role={missingEanFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`flex items-center justify-between gap-3 border-b px-5 py-2.5 text-xs font-medium tabular-nums ${
              missingEanFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-emerald-200 bg-emerald-50 text-emerald-900'
            }`}
          >
            <span>{missingEanFeedback.message}</span>
            <button
              type="button"
              onClick={() => setMissingEanFeedback(null)}
              className="shrink-0 underline-offset-2 hover:underline cursor-pointer"
            >
              Fechar
            </button>
          </div>
        )}

        {subTab === 'catalog_master' && dedupPreview && dedupPreview.dryRun && (
          <div
            role="status"
            className="space-y-2.5 border-b border-indigo-200 bg-indigo-50/70 px-5 py-3 text-xs text-indigo-950 tabular-nums"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="font-semibold">
                  Prévia de Unificação de SKUs Duplicados ({dedupPreview.duplicateGroupsCount}{' '}
                  {dedupPreview.duplicateGroupsCount === 1 ? 'grupo' : 'grupos'})
                </p>
                <p className="text-indigo-900">
                  Analisados: <strong>{dedupPreview.totalScanned}</strong> · Grupos duplicados:{' '}
                  <strong>{dedupPreview.duplicateGroupsCount}</strong> · Duplicatas a absorver e
                  excluir: <strong>{dedupPreview.mergedCount}</strong>
                </p>
              </div>
              <div className="flex items-center gap-2">
                {dedupPreview.duplicateGroupsCount > 0 && (
                  <button
                    type="button"
                    disabled={deduplicatingSkus}
                    onClick={() => void handleDeduplicateSkus(false)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-800 disabled:opacity-50 cursor-pointer"
                  >
                    <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{deduplicatingSkus ? 'Fundindo...' : 'Confirmar Fusão'}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={deduplicatingSkus}
                  onClick={() => setDedupPreview(null)}
                  className="rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-900 hover:bg-indigo-50 disabled:opacity-50 cursor-pointer"
                >
                  Fechar
                </button>
              </div>
            </div>

            {dedupPreview.groups.length > 0 && (
              <ul className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-indigo-200/80 bg-white/95 p-2.5">
                {dedupPreview.groups.slice(0, 50).map((group) => (
                  <li
                    key={group.key}
                    className="flex flex-col gap-0.5 border-b border-slate-100 pb-1.5 last:border-b-0 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-900">
                        Vencedor
                      </span>
                      <span className="font-semibold text-slate-900">{group.winnerDescription}</span>
                      <span className="font-mono text-[10px] text-slate-400">
                        ({group.winnerId})
                      </span>
                    </div>
                    <div className="pl-2 text-[11px] text-slate-600">
                      Absorve ({group.absorbed.length}):{' '}
                      {group.absorbed
                        .map((item) => `${item.description}${item.gtin ? ` [${item.gtin}]` : ''}`)
                        .join(' · ')}
                    </div>
                  </li>
                ))}
                {dedupPreview.groups.length > 50 && (
                  <li className="pt-1 text-[11px] text-slate-500">
                    + {dedupPreview.groups.length - 50} grupos adicionais incluídos na fusão.
                  </li>
                )}
              </ul>
            )}
          </div>
        )}

        {extraListError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-900"
          >
            <span>Descoberta de coleções extras: {extraListError}</span>
            <button
              type="button"
              onClick={() => void fetchExtraCollections()}
              className="rounded border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer"
            >
              Tentar novamente
            </button>
          </div>
        )}

        {/* Conteúdo da sub-aba ativa */}
        {loading && !overview && !overviewError && !authError && !isExtraSubTab(subTab) ? (
          <div className="px-6 py-14 text-center text-sm text-slate-500">
            Consultando coleções em nuvem do Firestore...
          </div>
        ) : !overview && (authError || overviewError) && !isExtraSubTab(subTab) && subTab !== 'api_context' ? (
          <div role="alert" className="px-6 py-12 text-center">
            <div className="mx-auto max-w-xl rounded-lg border border-red-200 bg-red-50 px-5 py-5 text-left space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 text-red-600 shrink-0" aria-hidden="true" />
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-semibold text-red-900">
                    Falha ao carregar coleções em nuvem do Firestore
                  </p>
                  <p className="font-mono text-xs text-red-800 break-words">
                    {authError ?? overviewError}
                  </p>
                  {health && !health.firestore.ok && (
                    <p className="font-mono text-[11px] text-red-700 break-words">
                      Diagnóstico /api/health (Firestore): {health.firestore.message}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleRefreshAll}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Tentar novamente</span>
                </button>
                {authError && onOpenTokenBar && (
                  <button
                    type="button"
                    onClick={onOpenTokenBar}
                    className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-800 hover:bg-red-100 cursor-pointer"
                  >
                    <span>Informar Token Bearer</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : subTab === 'api_context' ? (
          <div className="divide-y divide-slate-100 p-6 space-y-6">
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">Contexto GCP & Firestore</h3>
                <dl className="divide-y divide-slate-100 text-xs">
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Projeto GCP</dt>
                    <dd className="font-mono text-slate-900">
                      {overview?.project_id ?? 'zinc-shard-226315'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Database ID</dt>
                    <dd className="font-mono text-slate-900 truncate max-w-[260px]">
                      {overview?.database_id ??
                        'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2 gap-3">
                    <dt className="text-slate-500 shrink-0">Status Firestore</dt>
                    <dd
                      className={`font-mono text-right break-words ${
                        health?.firestore.ok ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {health ? health.firestore.message : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Latência Firestore</dt>
                    <dd className="font-mono tabular-nums text-slate-900">
                      {health ? `${health.firestore.latency_ms} ms` : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Usuários Cadastrados / Ativos</dt>
                    <dd className="font-mono tabular-nums text-slate-900">
                      {registeredUsersTotal} / {activeUids.length}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Coleções Extras Descobertas</dt>
                    <dd className="font-mono tabular-nums text-slate-900">
                      {extraCollections.length}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-slate-900">
                  Motor de IA & Endpoints Ativos
                </h3>
                <dl className="divide-y divide-slate-100 text-xs">
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Classificador Único</dt>
                    <dd className="font-mono text-slate-900">
                      {health?.gemini.model ?? 'gemini-3.5-flash-lite'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Status Gemini</dt>
                    <dd
                      className={
                        health?.gemini.ok
                          ? 'font-medium text-emerald-700'
                          : 'font-medium text-red-700'
                      }
                    >
                      {health?.gemini.ok ? 'Ativo' : 'Indisponível'}
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Ingestão QR Code</dt>
                    <dd className="font-mono text-slate-800">POST /api/core/ingest-purchase</dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Recálculo por Usuário</dt>
                    <dd className="font-mono text-slate-800">POST /api/core/recalculate-user</dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Descoberta Firestore (RBAC)</dt>
                    <dd className="font-mono text-slate-800">
                      GET /api/admin/firestore/extra-collections
                    </dd>
                  </div>
                  <div className="flex justify-between py-2">
                    <dt className="text-slate-500">Healthcheck Público</dt>
                    <dd className="font-mono text-slate-800">GET /api/health</dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>
        ) : isExtraSubTab(subTab) ? (
          /* Sub-abas 8+ descobertas automaticamente no Firestore (somente leitura + Ver JSON) */
          extraDocsLoading ? (
            <div className="px-6 py-14 text-center text-sm text-slate-500">
              Carregando documentos de {activeExtraCollection?.collectionName ?? 'coleção'}...
            </div>
          ) : extraDocsError ? (
            <div className="px-6 py-14 text-center text-sm text-red-700">{extraDocsError}</div>
          ) : sortedRows.length === 0 ? (
            <div className="px-6 py-14 text-center text-sm text-slate-500">
              Nenhum documento encontrado nesta coleção para os filtros aplicados.
            </div>
          ) : (
            <div>
              {isRootUsersExtraTab && usersBasalStats && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-4 py-2.5 text-xs text-slate-600 tabular-nums">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-semibold text-slate-900">
                      Diagnóstico Basal v6 (users/{'{uid}'}/household_profile)
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      <strong className="text-slate-900">{usersBasalStats.withBasalV6}</strong> de{' '}
                      <strong className="text-slate-900">{usersBasalStats.totalUsers}</strong>{' '}
                      usuários com perfil basal
                    </span>
                    {usersBasalStats.withBasalV6 > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          média de{' '}
                          <strong className="text-slate-900">{usersBasalStats.avgBasalItems}</strong>{' '}
                          itens na cesta basal
                        </span>
                      </>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Clique em Inspecionar para ver detalhes completos e JSON
                  </span>
                </div>
              )}

              <div className="overflow-x-auto">
                {isRootUsersExtraTab ? (
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                        <SortableTh
                          label="UID / Usuário"
                          sortKey="id"
                          sort={sort}
                          onSort={handleSort}
                          className="py-2.5 pl-4 pr-3"
                        />
                        <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                          Composição da Casa
                        </th>
                        <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                          Cadência &amp; Cozinha
                        </th>
                        <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                          Regras Alimentares
                        </th>
                        <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                          Perfil Preço / Marca
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                          Cesta Basal
                        </th>
                        <SortableTh
                          label="Atualizado em"
                          sortKey="updated_at"
                          sort={sort}
                          onSort={handleSort}
                          align="right"
                        />
                        <th className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {sortedRows.map((row, rowIdx) => {
                        const summary = extractBasalV6SummaryFromRow(row);
                        const userEmail =
                          typeof row.email === 'string' && row.email.trim()
                            ? row.email.trim()
                            : '';
                        const userName =
                          typeof row.displayName === 'string' && row.displayName.trim()
                            ? row.displayName.trim()
                            : typeof row.display_name === 'string' && row.display_name.trim()
                              ? row.display_name.trim()
                              : typeof row.nome === 'string' && row.nome.trim()
                                ? row.nome.trim()
                                : '';

                        return (
                          <tr
                            key={`${String(row.id ?? rowIdx)}-${rowIdx}`}
                            className="hover:bg-slate-50"
                          >
                            <td className="py-2.5 pl-4 pr-3 max-w-[210px]">
                              <p
                                className="truncate font-mono text-[11px] font-medium text-slate-900"
                                title={String(row.id ?? '—')}
                              >
                                {String(row.id ?? '—')}
                              </p>
                              {(userName || userEmail) && (
                                <p
                                  className="truncate text-[11px] text-slate-500"
                                  title={[userName, userEmail].filter(Boolean).join(' · ')}
                                >
                                  {[userName, userEmail].filter(Boolean).join(' · ')}
                                </p>
                              )}
                            </td>

                            <td className="px-3 py-2.5 max-w-[240px]">
                              {summary ? (
                                <div>
                                  <p
                                    className="truncate font-medium text-slate-900 tabular-nums"
                                    title={summary.composition.label}
                                  >
                                    {summary.composition.label}
                                  </p>
                                  <p className="text-[11px] text-slate-500 tabular-nums">
                                    Basal {summary.onboarding_version}
                                    {summary.zero_blocked_dimensions.length > 0
                                      ? ` · ${summary.zero_blocked_dimensions.length} bloqueio(s) nota 0`
                                      : ''}
                                  </p>
                                </div>
                              ) : (
                                <span className="text-slate-400">Sem diagnóstico v6</span>
                              )}
                            </td>

                            <td className="px-3 py-2.5 max-w-[230px]">
                              {summary ? (
                                <div>
                                  <p className="truncate font-medium text-slate-800">
                                    {summary.shopping_frequency || '—'}
                                  </p>
                                  <p
                                    className="truncate text-[11px] text-slate-500"
                                    title={summary.kitchen_usage || ''}
                                  >
                                    {summary.kitchen_usage || '—'}
                                  </p>
                                </div>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>

                            <td className="px-3 py-2.5 max-w-[180px] text-slate-700">
                              {summary ? (
                                <span
                                  className="block truncate"
                                  title={
                                    summary.dietary_rules.length > 0
                                      ? summary.dietary_rules.join(' · ')
                                      : 'Nenhuma'
                                  }
                                >
                                  {summary.dietary_rules.length > 0
                                    ? summary.dietary_rules.join(' · ')
                                    : 'Nenhuma'}
                                </span>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>

                            <td className="px-3 py-2.5 whitespace-nowrap text-slate-800">
                              {summary?.brand_price_preference ? (
                                <span className="font-medium">{summary.brand_price_preference}</span>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>

                            <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums whitespace-nowrap">
                              {summary ? (
                                <span className="font-semibold text-slate-900">
                                  {summary.basal_cart_count}{' '}
                                  {summary.basal_cart_count === 1 ? 'item' : 'itens'}
                                </span>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>

                            <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                              {formatIsoShort(summary?.completed_at ?? row.updated_at)}
                            </td>

                            <td className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => {
                                  setCopiedJson(false);
                                  setJsonModalRow(row);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                              >
                                <Code2 className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                <span>Inspecionar</span>
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                        {extraColumns.map((col, idx) => {
                          const colType = extraColumnTypes[col] ?? 'text';
                          const label =
                            col === 'created_at'
                              ? 'Criado em'
                              : col === 'updated_at'
                                ? 'Atualizado em'
                                : col === 'id'
                                  ? 'Doc ID'
                                  : col === 'uid'
                                    ? 'UID'
                                    : col;
                          const align = colType === 'number' || colType === 'date' ? 'right' : 'left';
                          return (
                            <SortableTh
                              key={col}
                              label={label}
                              sortKey={col}
                              sort={sort}
                              onSort={handleSort}
                              align={align}
                              className={idx === 0 ? 'py-2.5 pl-4 pr-3' : 'px-3 py-2.5'}
                            />
                          );
                        })}
                        <th className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {sortedRows.map((row, rowIdx) => (
                        <tr
                          key={`${String(row.uid ?? '')}-${String(row.id ?? rowIdx)}-${rowIdx}`}
                          className="hover:bg-slate-50"
                        >
                          {extraColumns.map((col, colIdx) => {
                            const colType = extraColumnTypes[col] ?? 'text';
                            const rawVal = row[col];
                            const formatted = formatDynamicCell(rawVal, colType);
                            const isMono =
                              col === 'id' ||
                              col === 'uid' ||
                              colType === 'date' ||
                              colType === 'number';
                            const isRight = colType === 'number' || colType === 'date';

                            return (
                              <td
                                key={col}
                                className={`${colIdx === 0 ? 'py-2.5 pl-4 pr-3' : 'px-3 py-2.5'} ${
                                  isRight ? 'text-right' : 'text-left'
                                } ${
                                  isMono ? 'font-mono text-[11px] tabular-nums' : ''
                                } ${
                                  col === 'id'
                                    ? 'text-slate-800 font-medium max-w-[200px] truncate'
                                    : col === 'created_at' || col === 'updated_at'
                                      ? 'text-slate-500 whitespace-nowrap'
                                      : 'text-slate-700 max-w-[220px] truncate'
                                }`}
                                title={formatted}
                              >
                                {formatted}
                              </td>
                            );
                          })}
                          <td className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => {
                                setCopiedJson(false);
                                setJsonModalRow(row);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                            >
                              <Code2 className="h-3 w-3 text-slate-500" aria-hidden="true" />
                              <span>Ver JSON</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              {extraHasMore && extraNextCursor && activeExtraCollection && (
                <div className="flex items-center justify-center border-t border-slate-200 px-5 py-3">
                  <button
                    type="button"
                    onClick={() =>
                      void fetchExtraCollectionDocs(activeExtraCollection, {
                        append: true,
                        startAfterId: extraNextCursor,
                        uidFilter: selectedUid,
                      })
                    }
                    disabled={extraDocsLoadingMore}
                    className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    {extraDocsLoadingMore ? 'Carregando mais...' : 'Carregar mais (50 registros)'}
                  </button>
                </div>
              )}
            </div>
          )
        ) : sortedRows.length === 0 ? (
          <div className="px-6 py-14 text-center text-sm text-slate-500">
            Nenhum registro encontrado para os filtros aplicados.
          </div>
        ) : subTab === 'catalog_master' ? (
          /* 1. Catálogo Master com todas as colunas + Criado em e Atualizado em ordenáveis */
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <SortableTh
                    label="Produto"
                    sortKey="clean_display_name"
                    sort={sort}
                    onSort={handleSort}
                    className="py-2.5 pl-4 pr-3"
                  />
                  <SortableTh
                    label="Saúde & Vitrine"
                    sortKey="catalog_status"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh label="GTIN" sortKey="gtin" sort={sort} onSort={handleSort} />
                  <SortableTh label="Descrição Original" sortKey="descricao_original" sort={sort} onSort={handleSort} />
                  <SortableTh label="Marca" sortKey="marca" sort={sort} onSort={handleSort} />
                  <SortableTh label="Source" sortKey="source" sort={sort} onSort={handleSort} />
                  <SortableTh
                    label="Onde Guardamos"
                    sortKey="onde_guardamos_efetivo"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Categoria Macro"
                    sortKey="categoria_macro"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Subcategoria"
                    sortKey="subcategoria"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Produto Genérico"
                    sortKey="produto_generico"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="product_type_key"
                    sortKey="product_type_key"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="product_type_label"
                    sortKey="product_type_label"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh label="NCM" sortKey="ncm" sort={sort} onSort={handleSort} />
                  <SortableTh label="GPC (Isolado)" sortKey="gpc" sort={sort} onSort={handleSort} />
                  <SortableTh label="Tamanho" sortKey="tamanho" sort={sort} onSort={handleSort} />
                  <SortableTh
                    label="manual_override"
                    sortKey="manual_override"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Criado em"
                    sortKey="created_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Atualizado em"
                    sortKey="updated_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                    className="py-2.5 pl-3 pr-4"
                  />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(sortedRows as unknown as CatalogMasterRow[]).map((rawRow) => {
                  const row = rowCommercialOverrides[rawRow.id]
                    ? { ...rawRow, ...rowCommercialOverrides[rawRow.id] }
                    : rawRow;
                  const thumbUrl = row.image_url || row.foto || null;
                  const primaryName =
                    row.clean_display_name || row.commercial_name || row.descricao || row.id;
                  const brandDisplay = row.brand || row.marca || null;
                  const isReady =
                    row.catalog_status ? row.catalog_status === 'ready' : !row.needs_review;
                  const gtinSource = row.gtin_source ?? (row.gtin ? 'sefaz' : 'none');
                  const enrichSource = row.enrichment_source ?? 'none';
                  const hasCommercialEnrichment =
                    gtinSource === 'store_lookup' ||
                    enrichSource === 'store_catalog' ||
                    enrichSource === 'bluesoft_cosmos' ||
                    enrichSource === 'open_food_facts' ||
                    Boolean(row.commercial_name || thumbUrl);

                  return (
                    <tr
                      key={row.id}
                      onClick={() =>
                        setInspectedRecord({
                          record: row as unknown as Record<string, unknown>,
                          title: primaryName,
                          subtitle: 'global_products_catalog',
                          catalogRow: row,
                        })
                      }
                      title="Clique para inspecionar todos os dados completos deste SKU"
                      className="hover:bg-slate-50 cursor-pointer transition-colors"
                    >
                      <td className="py-2 pl-4 pr-3">
                        <div className="flex items-center gap-2.5 min-w-[200px] max-w-[280px]">
                          <ProductThumb url={thumbUrl} alt={primaryName} />
                          <div className="min-w-0">
                            <p className="truncate font-medium text-slate-900">{primaryName}</p>
                            <p className="truncate text-[11px] text-slate-500">
                              {brandDisplay ?? <span className="text-slate-400">—</span>}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1">
                          <div className="flex flex-wrap items-center gap-1">
                            {isReady ? (
                              <span className="inline-flex items-center rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">
                                Pronto
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                Pendente
                              </span>
                            )}

                            {gtinSource === 'store_lookup' ? (
                              <span className="inline-flex items-center rounded border border-emerald-200 bg-emerald-50/60 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                                EAN Loja
                              </span>
                            ) : gtinSource === 'sefaz' && row.gtin ? (
                              <span className="inline-flex items-center rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-700">
                                EAN SEFAZ
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-500">
                                {row.price_basis === 'PER_WEIGHT' || row.unidade_efetiva === 'KG'
                                  ? 'Granel'
                                  : 'Sem EAN'}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
                            {enrichSource === 'store_catalog' ? (
                              <span className="text-indigo-600 font-medium">Vitrine Rede</span>
                            ) : enrichSource === 'bluesoft_cosmos' ? (
                              <span className="text-violet-600 font-medium">Bluesoft</span>
                            ) : enrichSource === 'open_food_facts' ? (
                              <span className="text-sky-600 font-medium">Open Food Facts</span>
                            ) : row.enrichment_dismissed ? (
                              <span>Vitrine dispensada</span>
                            ) : (
                              <span>{thumbUrl ? 'Com foto' : 'Sem foto (opcional)'}</span>
                            )}
                          </div>

                          {(hasCommercialEnrichment || row.enrichment_dismissed) && (
                            <div
                              className="mt-0.5 flex items-center gap-1"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {hasCommercialEnrichment && (
                                <button
                                  type="button"
                                  disabled={rowActionBusyId !== null}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleRowCommercialAction(row, 'clear');
                                  }}
                                  title="Limpar foto, marca, nome comercial e EAN de loja (preserva EAN da SEFAZ)"
                                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-50 cursor-pointer"
                                >
                                  <Eraser className="h-2.5 w-2.5" aria-hidden="true" />
                                  <span>
                                    {rowActionBusyId === row.id && rowActionMode === 'clear'
                                      ? 'Limpando...'
                                      : 'Limpar'}
                                  </span>
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={rowActionBusyId !== null}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRowCommercialAction(row, 'clear_and_revalidate');
                                }}
                                title="Limpar enriquecimento anterior e revalidar imediatamente com as Regras A–F"
                                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:border-slate-400 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 cursor-pointer"
                              >
                                <RotateCcw
                                  className={`h-2.5 w-2.5 ${
                                    rowActionBusyId === row.id &&
                                    rowActionMode === 'clear_and_revalidate'
                                      ? 'animate-spin'
                                      : ''
                                  }`}
                                  aria-hidden="true"
                                />
                                <span>
                                  {rowActionBusyId === row.id &&
                                  rowActionMode === 'clear_and_revalidate'
                                    ? 'Validando...'
                                    : 'Revalidar'}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap tabular-nums">
                        {row.gtin || '—'}
                      </td>
                      <td className="px-3 py-2 text-slate-600 max-w-[260px] truncate">
                        {row.descricao_original || row.descricao}
                      </td>
                      <td className="px-3 py-2 text-slate-600 whitespace-nowrap">
                        {brandDisplay ?? <span className="text-slate-400">—</span>}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {row.source || '—'}
                      </td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">
                        {row.onde_guardamos_efetivo || (
                          <span className="text-amber-700">Ausente</span>
                        )}
                      </td>
                    <td className="px-3 py-2 text-slate-800 whitespace-nowrap">
                      {row.categoria_macro || <span className="text-amber-700">Pendente</span>}
                    </td>
                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">
                      {row.subcategoria || '—'}
                    </td>
                    <td className="px-3 py-2 font-medium text-slate-800 whitespace-nowrap">
                      {row.produto_generico || '—'}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                      {row.product_type_key || <span className="text-red-700">inválida</span>}
                    </td>
                    <td className="px-3 py-2 text-slate-700 whitespace-nowrap">
                      {row.product_type_label || '—'}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-500 max-w-[160px] truncate">
                      {row.ncm || '—'}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-slate-500 max-w-[220px] truncate">
                      {row.gpc || '—'}
                    </td>
                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">
                      {row.tamanho || '—'}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap font-medium">
                      {row.manual_override ? (
                        <span className="text-emerald-700">true</span>
                      ) : (
                        <span className="text-slate-400">false</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.created_at)}
                    </td>
                    <td className="py-2 pl-3 pr-4 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.updated_at)}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : subTab === 'itens_expandidos' ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <SortableTh
                    label="UID"
                    sortKey="uid"
                    sort={sort}
                    onSort={handleSort}
                    className="py-2.5 pl-4 pr-3"
                  />
                  <SortableTh
                    label="Produto Genérico"
                    sortKey="produto_generico"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="product_type_key"
                    sortKey="product_type_key"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Categoria / Cômodo"
                    sortKey="categoria_macro"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Última Compra"
                    sortKey="data_compra"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Qtd"
                    sortKey="quantidade_efetiva"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Ciclo (d)"
                    sortKey="average_cycle_days"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Próx. Compra"
                    sortKey="next_purchase_date"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Urgência"
                    sortKey="urgency_status"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Criado em"
                    sortKey="created_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Atualizado em"
                    sortKey="updated_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                    className="py-2.5 pl-3 pr-4"
                  />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRows.map((row, idx) => (
                  <tr
                    key={`${String(row.uid)}-${String(row.id)}-${idx}`}
                    onClick={() =>
                      setInspectedRecord({
                        record: row,
                        title: String(row.produto_generico || row.descricao_original || row.id),
                        subtitle: `users/${String(row.uid ?? '{uid}')}/itens_expandidos`,
                      })
                    }
                    title="Clique para inspecionar todos os dados deste item expandido"
                    className="hover:bg-slate-50 cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 pl-4 pr-3 font-mono text-[11px] text-slate-500 max-w-[140px] truncate">
                      {String(row.uid ?? '—')}
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="font-medium text-slate-900">
                        {String(row.produto_generico || row.descricao_original || '—')}
                      </p>
                      {Boolean(row.descricao_original) && (
                        <p className="text-[11px] text-slate-400 truncate max-w-[240px]">
                          {String(row.descricao_original)}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                      {String(row.product_type_key || '—')}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">
                      {String(row.categoria_macro || '—')} ·{' '}
                      {String(row.onde_guardamos_efetivo || '—')}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.data_compra)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {row.quantidade_efetiva !== null && row.quantidade_efetiva !== undefined
                        ? `${String(row.quantidade_efetiva)} ${String(row.unidade_efetiva || '')}`
                        : '—'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {row.average_cycle_days !== null && row.average_cycle_days !== undefined
                        ? String(row.average_cycle_days)
                        : '—'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-slate-600 whitespace-nowrap">
                      {formatIsoShort(row.next_purchase_date)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-medium text-slate-700 whitespace-nowrap">
                      {String(row.urgency_status || '—')}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.created_at)}
                    </td>
                    <td className="py-2.5 pl-3 pr-4 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.updated_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : subTab === 'compras_lidas' ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <SortableTh
                    label="UID"
                    sortKey="uid"
                    sort={sort}
                    onSort={handleSort}
                    className="py-2.5 pl-4 pr-3"
                  />
                  <SortableTh label="Compra ID" sortKey="id" sort={sort} onSort={handleSort} />
                  <SortableTh
                    label="Estabelecimento"
                    sortKey="mercado"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Data Emissão"
                    sortKey="data_emissao"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Itens"
                    sortKey="itens_count"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Valor Total"
                    sortKey="valor_total"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh label="Origem" sortKey="source" sort={sort} onSort={handleSort} />
                  <SortableTh
                    label="Status"
                    sortKey="status"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Criado em"
                    sortKey="created_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Atualizado em"
                    sortKey="updated_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                    className="py-2.5 pl-3 pr-4"
                  />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRows.map((row, idx) => (
                  <tr
                    key={`${String(row.uid)}-${String(row.id)}-${idx}`}
                    onClick={() =>
                      setInspectedRecord({
                        record: row,
                        title: `${String(row.mercado ?? 'Cupom')} · ${String(row.id ?? '')}`,
                        subtitle: `users/${String(row.uid ?? '{uid}')}/compras`,
                      })
                    }
                    title="Clique para inspecionar todos os dados deste cupom fiscal"
                    className="hover:bg-slate-50 cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 pl-4 pr-3 font-mono text-[11px] text-slate-500 max-w-[140px] truncate">
                      {String(row.uid ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                      {String(row.id ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {String(row.mercado ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.data_emissao)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-800">
                      {String(row.itens_count ?? 0)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {formatMoney(row.valor_total)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {String(row.source ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 text-right text-slate-700 whitespace-nowrap">
                      {String(row.status ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.created_at)}
                    </td>
                    <td className="py-2.5 pl-3 pr-4 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.updated_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : subTab === 'preferencias_usuario' ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <SortableTh
                    label="UID"
                    sortKey="uid"
                    sort={sort}
                    onSort={handleSort}
                    className="py-2.5 pl-4 pr-3"
                  />
                  <SortableTh
                    label="product_type_key"
                    sortKey="product_type_key"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Nome Personalizado"
                    sortKey="display_name"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Categoria / Subcategoria"
                    sortKey="categoria_macro"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Onde Guardamos"
                    sortKey="onde_guardamos_efetivo"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Ciclo Custom (d)"
                    sortKey="custom_cycle_days"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Override"
                    sortKey="manual_override"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Criado em"
                    sortKey="created_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Atualizado em"
                    sortKey="updated_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                    className="py-2.5 pl-3 pr-4"
                  />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRows.map((row, idx) => (
                  <tr
                    key={`${String(row.uid)}-${String(row.id)}-${idx}`}
                    onClick={() =>
                      setInspectedRecord({
                        record: row,
                        title: String(row.display_name || row.product_type_key || row.id),
                        subtitle: `users/${String(row.uid ?? '{uid}')}/preferencias_itens`,
                      })
                    }
                    title="Clique para inspecionar todos os dados desta preferência"
                    className="hover:bg-slate-50 cursor-pointer transition-colors"
                  >
                    <td className="py-2.5 pl-4 pr-3 font-mono text-[11px] text-slate-500 max-w-[140px] truncate">
                      {String(row.uid ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-800 whitespace-nowrap">
                      {String(row.product_type_key ?? '—')}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {String(row.display_name || '—')}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">
                      {row.categoria_macro
                        ? `${String(row.categoria_macro)} · ${String(row.subcategoria || '—')}`
                        : '—'}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                      {String(row.onde_guardamos_efetivo || '—')}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                      {row.custom_cycle_days !== null && row.custom_cycle_days !== undefined
                        ? String(row.custom_cycle_days)
                        : '—'}
                    </td>
                    <td className="px-3 py-2.5 font-medium">
                      {row.manual_override ? (
                        <span className="text-emerald-700">Ativo</span>
                      ) : (
                        <span className="text-slate-400">Padrão</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.created_at)}
                    </td>
                    <td className="py-2.5 pl-3 pr-4 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatIsoShort(row.updated_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          /* 6. Cache 4 Redes (`store_sku_index` — contrato StoreOffer 2 preços) */
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <SortableTh
                    label="Rede"
                    sortKey="rede"
                    sort={sort}
                    onSort={handleSort}
                    className="py-2.5 pl-4 pr-3"
                  />
                  <SortableTh
                    label="Descrição"
                    sortKey="descricao"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="product_type_key"
                    sortKey="product_type_key"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Preço Oferta"
                    sortKey="preco_oferta"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Preço Cheio"
                    sortKey="preco_regular"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Desconto %"
                    sortKey="desconto_percent"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Base / Peso"
                    sortKey="net_quantity_base"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Status Cache"
                    sortKey="status_cache"
                    sort={sort}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Criado em"
                    sortKey="created_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                  />
                  <SortableTh
                    label="Atualizado em"
                    sortKey="updated_at"
                    sort={sort}
                    onSort={handleSort}
                    align="right"
                    className="py-2.5 pl-3 pr-4"
                  />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRows.map((row, idx) => {
                  const ofertaPrice = row.preco_oferta ?? row.effective_price ?? row.preco;
                  const regularPrice = row.preco_regular ?? row.regular_price ?? ofertaPrice;
                  const descontoPct =
                    typeof row.desconto_percent === 'number' &&
                    Number.isFinite(row.desconto_percent)
                      ? row.desconto_percent
                      : null;
                  const storeCatPath =
                    typeof row.store_category_path === 'string' &&
                    row.store_category_path.trim().length > 0
                      ? row.store_category_path.trim()
                      : '';
                  const basePesoText =
                    typeof row.base_peso === 'string' && row.base_peso.trim().length > 0
                      ? row.base_peso
                      : String(row.unidade || '—');

                  return (
                    <tr
                      key={`${String(row.id)}-${idx}`}
                      onClick={() =>
                        setInspectedRecord({
                          record: row,
                          title: `${String(row.rede ?? 'Rede')} · ${String(row.descricao ?? row.id)}`,
                          subtitle: 'store_sku_index',
                        })
                      }
                      title="Clique para inspecionar todos os dados desta oferta em cache"
                      className="hover:bg-slate-50 cursor-pointer transition-colors"
                    >
                      <td className="py-2.5 pl-4 pr-3 font-medium text-slate-900 whitespace-nowrap">
                        {String(row.rede ?? '—')}
                      </td>
                      <td className="px-3 py-2.5 text-slate-800 max-w-[260px]">
                        <p className="truncate">{String(row.descricao ?? '—')}</p>
                        {storeCatPath && (
                          <p
                            className="truncate font-mono text-[10px] text-slate-400"
                            title={storeCatPath}
                          >
                            {storeCatPath}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {String(row.product_type_key || '—')}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                        {formatMoney(ofertaPrice)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatMoney(regularPrice)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums whitespace-nowrap">
                        {descontoPct !== null && descontoPct > 0 ? (
                          <span className="font-semibold text-emerald-700">
                            -{descontoPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%
                          </span>
                        ) : descontoPct === 0 ? (
                          <span className="text-slate-400">0%</span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                        {basePesoText}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={
                            String(row.status_cache).startsWith('Fresco')
                              ? 'text-emerald-700 font-medium'
                              : 'text-amber-700 font-medium'
                          }
                        >
                          {String(row.status_cache ?? '—')}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                        {formatIsoShort(row.created_at)}
                      </td>
                      <td className="py-2.5 pl-3 pr-4 text-right font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                        {formatIsoShort(row.updated_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal de confirmação de limpeza (exclusivo das abas 1 a 6) */}
      {confirmPurgeOpen && isPurgeableBuiltinTab(subTab) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="explorer-purge-confirm-title"
        >
          <div className="w-full max-w-xs rounded-xl border border-slate-200 bg-white p-5 shadow-lg">
            <h3
              id="explorer-purge-confirm-title"
              className="text-center text-base font-semibold text-slate-900"
            >
              Tem certeza?
            </h3>
            <div className="mt-5 flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => void handleConfirmPurge()}
                disabled={purging}
                className="min-w-[84px] rounded-md bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {purging ? 'Excluindo...' : 'Sim'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmPurgeOpen(false)}
                disabled={purging}
                className="min-w-[84px] rounded-md border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Não
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal somente leitura "Ver JSON" para documentos de coleções extras */}
      {jsonModalRow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="explorer-json-modal-title"
          onClick={() => setJsonModalRow(null)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="min-w-0">
                <h3
                  id="explorer-json-modal-title"
                  className="text-sm font-semibold text-slate-900 truncate"
                >
                  Documento JSON · {String(jsonModalRow.id ?? 'registro')}
                </h3>
                {activeExtraCollection && (
                  <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                    {activeExtraCollection.scope === 'user_subcollection'
                      ? `users/${String(jsonModalRow.uid ?? '{uid}')}/${activeExtraCollection.collectionName}`
                      : activeExtraCollection.collectionName}{' '}
                    · somente leitura
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopyJsonModal()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  {copiedJson ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                      <span>Copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                      <span>Copiar JSON</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setJsonModalRow(null)}
                  aria-label="Fechar visualização JSON"
                  className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
            {jsonModalBasalSummary && (
              <HouseholdBasalProfileDetailCard summary={jsonModalBasalSummary} />
            )}
            <div className="overflow-auto bg-slate-950 p-4 text-xs text-slate-100 rounded-b-xl">
              <pre className="font-mono whitespace-pre-wrap break-words leading-relaxed">
                {JSON.stringify(jsonModalRow, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
      <RecordDetailDrawer
        record={inspectedRecord?.record ?? null}
        title={inspectedRecord?.title}
        subtitle={inspectedRecord?.subtitle}
        onClose={() => setInspectedRecord(null)}
        secondaryAction={
          subTab === 'catalog_master' && isSuperAdmin && inspectedRecord?.catalogRow
            ? {
                label: 'Editar item',
                onClick: () => openFullEditModal(inspectedRecord.catalogRow!),
              }
            : undefined
        }
        primaryAction={
          inspectedRecord?.catalogRow
            ? {
                label: 'Abrir na Curadoria',
                onClick: () => onOpenCurationItem(inspectedRecord.catalogRow!),
              }
            : undefined
        }
      />

      {/* Modal de edição completa do Catálogo Master (super_admin) */}
      {editingCatalogRow && editDraft && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/55 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="catalog-full-edit-modal-title"
          onClick={() => {
            if (!savingEdit) {
              setEditingCatalogRow(null);
              setEditDraft(null);
            }
          }}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-slate-200 bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
              <div className="min-w-0">
                <h3
                  id="catalog-full-edit-modal-title"
                  className="text-sm font-bold text-slate-900 truncate"
                >
                  Editar item do Catálogo Master
                </h3>
                <p className="mt-0.5 font-mono text-[11px] text-slate-500 truncate">
                  ID: {editingCatalogRow.id} · Salva com manual_override e manual_commercial_override
                </p>
              </div>
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => {
                  setEditingCatalogRow(null);
                  setEditDraft(null);
                }}
                aria-label="Fechar edição completa"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveFullEdit();
              }}
              className="flex-1 overflow-y-auto px-6 py-5 space-y-5"
            >
              {editError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
                >
                  {editError}
                </div>
              )}

              {/* Seção 1: Identificação Comercial & Exibição */}
              <div className="space-y-3">
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Identificação Comercial & Exibição
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="edit-clean-display-name"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Nome Limpo de Exibição (clean_display_name)
                    </label>
                    <input
                      id="edit-clean-display-name"
                      type="text"
                      required
                      value={editDraft.clean_display_name}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev ? { ...prev, clean_display_name: e.target.value } : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="edit-commercial-name"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Nome Comercial (commercial_name)
                    </label>
                    <input
                      id="edit-commercial-name"
                      type="text"
                      value={editDraft.commercial_name}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev ? { ...prev, commercial_name: e.target.value } : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="edit-descricao"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Descrição Canônica (descricao)
                    </label>
                    <input
                      id="edit-descricao"
                      type="text"
                      required
                      value={editDraft.descricao}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev ? { ...prev, descricao: e.target.value } : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="edit-brand"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Marca (brand / marca)
                    </label>
                    <input
                      id="edit-brand"
                      type="text"
                      value={editDraft.brand}
                      onChange={(e) =>
                        setEditDraft((prev) => (prev ? { ...prev, brand: e.target.value } : prev))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="edit-tamanho"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Tamanho / Conteúdo Líquido (tamanho)
                    </label>
                    <input
                      id="edit-tamanho"
                      type="text"
                      placeholder="Ex.: 450g, 500ml, 1L, 12un"
                      value={editDraft.tamanho}
                      onChange={(e) =>
                        setEditDraft((prev) => (prev ? { ...prev, tamanho: e.target.value } : prev))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Seção 2: Base de Preço & Unidade Efetiva */}
              <div className="space-y-3 border-t border-slate-100 pt-4">
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Unidade & Precificação
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="edit-price-basis"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Base de Preço (price_basis)
                    </label>
                    <select
                      id="edit-price-basis"
                      value={editDraft.price_basis}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                price_basis: normalizePriceBasisForEdit(e.target.value),
                              }
                            : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      {VALID_PRICE_BASES.map((pb) => (
                        <option key={pb} value={pb}>
                          {pb}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="edit-unidade-efetiva"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Unidade Efetiva (unidade_efetiva)
                    </label>
                    <select
                      id="edit-unidade-efetiva"
                      value={editDraft.unidade_efetiva}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                unidade_efetiva: normalizeUnitForEdit(e.target.value),
                              }
                            : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      {VALID_CATALOG_UNITS.map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {/* Seção 3: Taxonomia Mestre (5 níveis + cômodo) */}
              <div className="space-y-3 border-t border-slate-100 pt-4">
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Taxonomia Mestre (5 Níveis & Cômodo)
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="edit-categoria-macro"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Categoria Macro
                    </label>
                    <select
                      id="edit-categoria-macro"
                      required
                      value={editDraft.categoria_macro}
                      onChange={(e) => {
                        const nextMacro = e.target.value;
                        const allowedSubs =
                          subcategoriesByMacro[nextMacro as keyof typeof subcategoriesByMacro] ?? [];
                        setEditDraft((prev) => {
                          if (!prev) return prev;
                          const nextSub = allowedSubs.includes(prev.subcategoria)
                            ? prev.subcategoria
                            : (allowedSubs[0] ?? prev.subcategoria);
                          return {
                            ...prev,
                            categoria_macro: nextMacro,
                            subcategoria: nextSub,
                            product_type_key: prev.keyEditedManually
                              ? prev.product_type_key
                              : nextSub && prev.produto_generico
                                ? buildCanonicalProductTypeKey(nextSub, prev.produto_generico)
                                : prev.product_type_key,
                          };
                        });
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      <option value="">Selecione...</option>
                      {OFFICIAL_CATEGORIA_MACRO_LIST.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="edit-subcategoria"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Subcategoria
                    </label>
                    <input
                      id="edit-subcategoria"
                      type="text"
                      required
                      list="catalog-edit-subcategories"
                      value={editDraft.subcategoria}
                      onChange={(e) => {
                        const nextSub = e.target.value;
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                subcategoria: nextSub,
                                product_type_key: prev.keyEditedManually
                                  ? prev.product_type_key
                                  : nextSub.trim() && prev.produto_generico.trim()
                                    ? buildCanonicalProductTypeKey(
                                        nextSub.trim(),
                                        prev.produto_generico.trim(),
                                      )
                                    : prev.product_type_key,
                              }
                            : prev,
                        );
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                    <datalist id="catalog-edit-subcategories">
                      {(
                        subcategoriesByMacro[
                          editDraft.categoria_macro as keyof typeof subcategoriesByMacro
                        ] ?? []
                      ).map((sub) => (
                        <option key={sub} value={sub} />
                      ))}
                    </datalist>
                  </div>

                  <div>
                    <label
                      htmlFor="edit-produto-generico"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Produto Genérico (produto_generico)
                    </label>
                    <input
                      id="edit-produto-generico"
                      type="text"
                      required
                      value={editDraft.produto_generico}
                      onChange={(e) => {
                        const nextGen = e.target.value;
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                produto_generico: nextGen,
                                product_type_label: prev.labelEditedManually
                                  ? prev.product_type_label
                                  : nextGen,
                                product_type_key: prev.keyEditedManually
                                  ? prev.product_type_key
                                  : prev.subcategoria.trim() && nextGen.trim()
                                    ? buildCanonicalProductTypeKey(
                                        prev.subcategoria.trim(),
                                        nextGen.trim(),
                                      )
                                    : prev.product_type_key,
                              }
                            : prev,
                        );
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="edit-product-type-label"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Rótulo do Tipo (product_type_label)
                    </label>
                    <input
                      id="edit-product-type-label"
                      type="text"
                      required
                      value={editDraft.product_type_label}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                product_type_label: e.target.value,
                                labelEditedManually: true,
                              }
                            : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="edit-product-type-key"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Chave Canônica (product_type_key)
                    </label>
                    <input
                      id="edit-product-type-key"
                      type="text"
                      required
                      value={editDraft.product_type_key}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                product_type_key: e.target.value,
                                keyEditedManually: true,
                              }
                            : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="edit-onde-guardamos"
                      className="block text-xs font-medium text-slate-700 mb-1"
                    >
                      Onde Guardamos (onde_guardamos_efetivo)
                    </label>
                    <select
                      id="edit-onde-guardamos"
                      required
                      value={editDraft.onde_guardamos_efetivo}
                      onChange={(e) =>
                        setEditDraft((prev) =>
                          prev ? { ...prev, onde_guardamos_efetivo: e.target.value } : prev,
                        )
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      <option value="">Selecione...</option>
                      {storageLocations.map((loc) => (
                        <option key={loc} value={loc}>
                          {loc}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2.5 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  disabled={savingEdit}
                  onClick={() => {
                    setEditingCatalogRow(null);
                    setEditDraft(null);
                  }}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {savingEdit ? 'Salvando...' : 'Salvar Alterações'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
