import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Database,
  Download,
  Edit3,
  FileText,
  FolderTree,
  Layers,
  MapPin,
  Plus,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Store,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BasalNodeConfig,
  BasalRulerDimension,
  BrandSensitivity,
  CommercialDimensionalProfile,
  CommercialDimensionalUnit,
  CommercialPriceBasis,
  ConsumptionBaseUnit,
  CulinaryFormClass,
  GovernanceOverviewData,
  StoreCategoryTreeSummary,
  TaxonomyCommercialNodeRow,
  TaxonomyCommercialStateResponse,
} from './types.ts';

interface MasterTaxonomyTabProps {
  overview: GovernanceOverviewData | null;
  loading: boolean;
  apiToken: string;
  onAuthFailure: (response: Response) => Promise<void>;
  onRefresh: () => void;
  onOpenOperations?: () => void;
}

type NodeStatusFilter = 'all' | 'enriched' | 'pending' | 'manual' | 'inactive';

const OFFICIAL_MACRO_OPTIONS = [
  'Hortifrúti',
  'Carnes, aves e pescados',
  'Frios e laticínios',
  'Padaria e café da manhã',
  'Despensa e mercearia',
  'Bebidas',
  'Congelados e pratos prontos',
  'Limpeza e lavanderia',
  'Higiene e beleza',
  'Pet',
  'Casa e utilidades',
] as const;

const OFFICIAL_LOCATION_OPTIONS = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
] as const;

function slugifyCanonicalSegment(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

const PRICE_BASIS_LABELS: Record<CommercialPriceBasis, string> = {
  PER_PACK: 'Por Embalagem (PER_PACK)',
  PER_WEIGHT: 'Por Peso (PER_WEIGHT)',
  PER_VOLUME: 'Por Volume (PER_VOLUME)',
};

const BASAL_RULER_DIMENSION_OPTIONS: ReadonlyArray<{
  value: BasalRulerDimension;
  label: string;
}> = [
  { value: 'none', label: 'Nenhuma (item essencial geral)' },
  { value: 'breakfast', label: 'Café da manhã (régua 0–3)' },
  { value: 'homeOffice', label: 'Home office / trabalho em casa (régua 0–3)' },
  { value: 'fitness', label: 'Treino / fitness (régua 0–3)' },
  { value: 'sweets', label: 'Doces e sobremesas (régua 0–3)' },
  { value: 'coffee', label: 'Café (régua 0–3)' },
  { value: 'water', label: 'Água mineral (régua 0–3)' },
  { value: 'soda', label: 'Refrigerante (régua 0–3)' },
  { value: 'juice', label: 'Suco natural / integral (régua 0–3)' },
  { value: 'beer', label: 'Cerveja (régua 0–3)' },
  { value: 'wine', label: 'Vinho (régua 0–3)' },
  { value: 'cats', label: 'Composição: Gatos (> 0)' },
  { value: 'dogs', label: 'Composição: Cachorros (> 0)' },
  { value: 'babies', label: 'Composição: Bebês (> 0)' },
  { value: 'children', label: 'Composição: Crianças escolares (> 0)' },
  { value: 'adult_women', label: 'Composição: Mulheres adultas (> 0)' },
];

function formatIsoShort(iso: string | null | undefined): string {
  if (!iso) return '—';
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

const BRAND_SENSITIVITY_LABELS: Record<BrandSensitivity, string> = {
  high: 'Alta (fidelidade forte)',
  medium: 'Média (custo-benefício)',
  low: 'Baixa (commodity)',
};

const CULINARY_FORM_LABELS: Record<CulinaryFormClass, string> = {
  fresh_in_natura: 'Fresco in natura',
  liquid_rtd: 'Líquido / pronto',
  dry_powder_granule: 'Seco / pó / grão',
  paste_creamy: 'Pastoso / cremoso',
  solid_cut_sliced: 'Sólido / fatiado / corte',
  frozen_prepared: 'Congelado / preparado',
  capsule_pod: 'Cápsula / sachê',
  non_food: 'Não alimentar',
};

function formatDimensionalSummary(profile?: CommercialDimensionalProfile): string {
  if (!profile) return 'Pendente';
  const netSuffix =
    typeof profile.typical_net_quantity_base === 'number'
      ? ` · emb ~${profile.typical_net_quantity_base} ${profile.base_unit ?? profile.unit}`
      : typeof profile.typical_unit_weight_kg === 'number'
        ? ` · ~${profile.typical_unit_weight_kg} kg/un`
        : '';
  return `${profile.price_basis} (${profile.unit})${netSuffix}`;
}

export function MasterTaxonomyTab({
  overview,
  loading,
  apiToken,
  onAuthFailure,
  onRefresh,
  onOpenOperations,
}: MasterTaxonomyTabProps) {
  const [search, setSearch] = useState<string>('');
  const [selectedMacro, setSelectedMacro] = useState<string>('all');
  const [nodeFilter, setNodeFilter] = useState<NodeStatusFilter>('all');

  // Estado da camada comercial multi-rede (`store_category_trees` + `product_taxonomy`)
  const [commercialState, setCommercialState] =
    useState<TaxonomyCommercialStateResponse | null>(null);
  const [loadingCommercial, setLoadingCommercial] = useState<boolean>(false);
  const [commercialError, setCommercialError] = useState<string | null>(null);

  // Exportação & Documentação (somente leitura)
  const [downloadingCriteria, setDownloadingCriteria] = useState<boolean>(false);
  const [exportFeedback, setExportFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Modal de edição manual de nó (`product_taxonomy`)
  const [editingNode, setEditingNode] = useState<TaxonomyCommercialNodeRow | null>(null);
  const [draftMapped, setDraftMapped] = useState<Record<string, string[]>>({});
  const [draftNewPathByNet, setDraftNewPathByNet] = useState<Record<string, string>>({});
  const [draftAliases, setDraftAliases] = useState<string[]>([]);
  const [draftNewAlias, setDraftNewAlias] = useState<string>('');
  const [draftPriceBasis, setDraftPriceBasis] = useState<CommercialPriceBasis>('PER_PACK');
  const [draftUnit, setDraftUnit] = useState<CommercialDimensionalUnit>('un');
  const [draftTypicalWeight, setDraftTypicalWeight] = useState<string>('');
  const [draftTypicalNetQty, setDraftTypicalNetQty] = useState<string>('1');
  const [draftPerCapitaDaily, setDraftPerCapitaDaily] = useState<string>('');
  const [draftConsumptionBaseUnit, setDraftConsumptionBaseUnit] =
    useState<ConsumptionBaseUnit>('kg');
  const [draftBrandSensitivity, setDraftBrandSensitivity] = useState<BrandSensitivity>('medium');
  const [draftCulinaryFormClass, setDraftCulinaryFormClass] =
    useState<CulinaryFormClass>('dry_powder_granule');
  const [draftBasalDays, setDraftBasalDays] = useState<string>('14');
  const [draftNodeActive, setDraftNodeActive] = useState<boolean>(true);
  const [draftBasalEnabled, setDraftBasalEnabled] = useState<boolean>(true);
  const [draftBasalDimension, setDraftBasalDimension] = useState<BasalRulerDimension>('none');
  const [draftBasalMinRating, setDraftBasalMinRating] = useState<number>(1);
  const [draftBasalDose, setDraftBasalDose] = useState<string>('1');
  const [draftBasalUnit, setDraftBasalUnit] = useState<'UN' | 'KG' | 'L'>('UN');
  const [savingNode, setSavingNode] = useState<boolean>(false);
  const [saveNodeError, setSaveNodeError] = useState<string | null>(null);
  const [saveNodeSuccess, setSaveNodeSuccess] = useState<string | null>(null);

  // Seed idempotente dos 37 nós + ciclos basais
  const [seedingCanonical, setSeedingCanonical] = useState<boolean>(false);
  const [seedFeedback, setSeedFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Modal guiado em 3 etapas de criação/ativação de novo nó canônico Basal v6
  const [createModalOpen, setCreateModalOpen] = useState<boolean>(false);
  const [createStep, setCreateStep] = useState<1 | 2 | 3>(1);
  const [newMacro, setNewMacro] = useState<string>(OFFICIAL_MACRO_OPTIONS[4]);
  const [newSubcategory, setNewSubcategory] = useState<string>('');
  const [newGenericName, setNewGenericName] = useState<string>('');
  const [newKeyOverride, setNewKeyOverride] = useState<string>('');
  const [newKeyTouched, setNewKeyTouched] = useState<boolean>(false);
  const [newStorageLocation, setNewStorageLocation] = useState<string>('Despensa/Armário');
  const [newBasalDays, setNewBasalDays] = useState<string>('14');
  const [newBasalEnabled, setNewBasalEnabled] = useState<boolean>(true);
  const [newBasalDimension, setNewBasalDimension] = useState<BasalRulerDimension>('none');
  const [newBasalMinRating, setNewBasalMinRating] = useState<number>(1);
  const [newBasalDose, setNewBasalDose] = useState<string>('1');
  const [newBasalUnit, setNewBasalUnit] = useState<'UN' | 'KG' | 'L'>('UN');
  const [newPriceBasis, setNewPriceBasis] = useState<CommercialPriceBasis>('PER_PACK');
  const [newDimUnit, setNewDimUnit] = useState<CommercialDimensionalUnit>('un');
  const [newAliases, setNewAliases] = useState<string[]>([]);
  const [newAliasDraft, setNewAliasDraft] = useState<string>('');
  const [newAutoEnrichNetworks, setNewAutoEnrichNetworks] = useState<boolean>(true);
  const [newNodeActive, setNewNodeActive] = useState<boolean>(true);
  const [suggestingAi, setSuggestingAi] = useState<boolean>(false);
  const [suggestHint, setSuggestHint] = useState<string | null>(null);
  const [creatingNode, setCreatingNode] = useState<boolean>(false);
  const [createNodeError, setCreateNodeError] = useState<string | null>(null);
  const [createNodeSuccess, setCreateNodeSuccess] = useState<string | null>(null);

  const isSuperAdmin = (overview?.session.role ?? 'super_admin') === 'super_admin';
  const adminEmail = overview?.session.email ?? '';

  const buildHeaders = useCallback(
    (json = false): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (json) headers['Content-Type'] = 'application/json';
      const trimmedToken = apiToken.trim();
      if (trimmedToken) headers.Authorization = `Bearer ${trimmedToken}`;
      if (adminEmail) headers['x-admin-email'] = adminEmail;
      return headers;
    },
    [adminEmail, apiToken],
  );

  const fetchCommercialState = useCallback(async () => {
    setLoadingCommercial(true);
    setCommercialError(null);
    try {
      const response = await fetch('/api/admin/taxonomy/commercial-state', {
        headers: buildHeaders(false),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const data = (await response.json()) as TaxonomyCommercialStateResponse;
      if (!response.ok || !data.ok) {
        setCommercialError(
          data.error?.message ?? 'Não foi possível carregar os dados comerciais da taxonomia.',
        );
        return;
      }
      setCommercialState(data);
    } catch {
      setCommercialError('Falha de conexão ao carregar a camada comercial da Taxonomia Mestre.');
    } finally {
      setLoadingCommercial(false);
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void fetchCommercialState();
  }, [fetchCommercialState, overview?.generated_at]);

  useEffect(() => {
    if (!editingNode && !createModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setEditingNode(null);
        setCreateModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingNode, createModalOpen]);

  const handleDownloadCriteriaMarkdown = async () => {
    if (downloadingCriteria || !isSuperAdmin) return;
    setDownloadingCriteria(true);
    setExportFeedback(null);
    try {
      const response = await fetch('/api/admin/taxonomy/criteria-markdown', {
        method: 'GET',
        headers: buildHeaders(false),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('application/json')) {
        setExportFeedback({
          kind: 'error',
          message: `Erro HTTP ${response.status} ao exportar critérios e prompt da IA.`,
        });
        return;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        filename?: string;
        markdown?: string;
        total_nodes?: number;
        error?: { message?: string };
      };
      if (!response.ok || !data.ok || typeof data.markdown !== 'string') {
        setExportFeedback({
          kind: 'error',
          message:
            data.error?.message ??
            `Erro HTTP ${response.status} ao gerar o documento de critérios da IA.`,
        });
        return;
      }

      const filename = data.filename || 'recompra-criterios-taxonomia-ia.md';
      const blob = new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        URL.revokeObjectURL(url);
      }

      setExportFeedback({
        kind: 'success',
        message: `Arquivo ${filename} exportado com sucesso (${data.total_nodes ?? 0} nós canônicos ativos e prompts de IA).`,
      });
    } catch {
      setExportFeedback({
        kind: 'error',
        message: 'Falha de conexão ao baixar os critérios e prompts de IA da Taxonomia Mestre.',
      });
    } finally {
      setDownloadingCriteria(false);
    }
  };

  const networks = commercialState?.networks ?? [];

  const storeTrees: StoreCategoryTreeSummary[] = commercialState?.store_trees ?? [];
  const storeTreesBySlug = useMemo(
    () => new Map(storeTrees.map((t) => [t.rede_slug, t])),
    [storeTrees],
  );

  const openNodeEditor = (node: TaxonomyCommercialNodeRow) => {
    const initialMapped: Record<string, string[]> = {};
    const initialNewPath: Record<string, string> = {};
    for (const net of networks) {
      initialMapped[net.slug] = [...(node.mapped_store_categories?.[net.slug] ?? [])];
      initialNewPath[net.slug] = '';
    }
    setEditingNode(node);
    setDraftMapped(initialMapped);
    setDraftNewPathByNet(initialNewPath);
    setDraftAliases([...(node.search_aliases ?? [])]);
    setDraftNewAlias('');
    setDraftPriceBasis(node.dimensional_profile?.price_basis ?? 'PER_PACK');
    setDraftUnit(node.dimensional_profile?.unit ?? 'un');
    setDraftTypicalWeight(
      typeof node.dimensional_profile?.typical_unit_weight_kg === 'number'
        ? String(node.dimensional_profile.typical_unit_weight_kg)
        : '',
    );
    setDraftTypicalNetQty(
      typeof node.dimensional_profile?.typical_net_quantity_base === 'number'
        ? String(node.dimensional_profile.typical_net_quantity_base)
        : '',
    );
    setDraftPerCapitaDaily(
      typeof node.per_capita_daily_consumption === 'number'
        ? String(node.per_capita_daily_consumption)
        : '',
    );
    setDraftConsumptionBaseUnit(
      node.consumption_base_unit ??
        node.dimensional_profile?.base_unit ??
        (node.dimensional_profile?.unit === 'L'
          ? 'l'
          : node.dimensional_profile?.unit === 'kg'
            ? 'kg'
            : 'un'),
    );
    setDraftBrandSensitivity(node.brand_sensitivity ?? 'medium');
    setDraftCulinaryFormClass(node.culinary_form_class ?? 'dry_powder_granule');
    setDraftBasalDays(
      typeof node.default_basal_days === 'number' ? String(node.default_basal_days) : '14',
    );
    setDraftNodeActive(node.active !== false);
    setDraftBasalEnabled(node.basal_config?.enabled !== false);
    setDraftBasalDimension(node.basal_config?.ruler_dimension ?? 'none');
    setDraftBasalMinRating(node.basal_config?.min_rating ?? 1);
    setDraftBasalDose(String(node.basal_config?.default_dose ?? 1));
    setDraftBasalUnit(node.basal_config?.default_unit ?? 'UN');
    setSaveNodeError(null);
    setSaveNodeSuccess(null);
  };

  const openCreateNodeModal = () => {
    setCreateStep(1);
    setNewMacro(selectedMacro !== 'all' ? selectedMacro : OFFICIAL_MACRO_OPTIONS[4]);
    setNewSubcategory('');
    setNewGenericName('');
    setNewKeyOverride('');
    setNewKeyTouched(false);
    setNewStorageLocation('Despensa/Armário');
    setNewBasalDays('14');
    setNewBasalEnabled(true);
    setNewBasalDimension('none');
    setNewBasalMinRating(1);
    setNewBasalDose('1');
    setNewBasalUnit('UN');
    setNewPriceBasis('PER_PACK');
    setNewDimUnit('un');
    setNewAliases([]);
    setNewAliasDraft('');
    setNewAutoEnrichNetworks(true);
    setNewNodeActive(true);
    setSuggestHint(null);
    setCreateNodeError(null);
    setCreateNodeSuccess(null);
    setCreateModalOpen(true);
  };

  const derivedNewKey = useMemo(() => {
    if (newKeyTouched && newKeyOverride.trim().length > 0) {
      return newKeyOverride.trim().toLowerCase();
    }
    const subSlug = slugifyCanonicalSegment(newSubcategory);
    const genSlug = slugifyCanonicalSegment(newGenericName);
    if (!subSlug || !genSlug) return '';
    return `${subSlug}__${genSlug}`;
  }, [newGenericName, newKeyOverride, newKeyTouched, newSubcategory]);

  const handleSeedCanonicalNodes = async () => {
    if (seedingCanonical || !isSuperAdmin) return;
    setSeedingCanonical(true);
    setSeedFeedback(null);
    try {
      const response = await fetch('/api/admin/taxonomy/seed-canonical-nodes', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ dryRun: false }),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        inserted_nodes_count?: number;
        basal_days_backfilled_count?: number;
        total_nodes_after?: number;
        error?: { message?: string };
      };
      if (!response.ok || !data.ok) {
        setSeedFeedback({
          kind: 'error',
          message:
            data.error?.message ??
            `Erro HTTP ${response.status} ao sincronizar os 37 nós e ciclos basais.`,
        });
        return;
      }
      setSeedFeedback({
        kind: 'success',
        message: `Whitelist consolidada: ${data.inserted_nodes_count ?? 0} novos nós inseridos, ${data.basal_days_backfilled_count ?? 0} ciclos basais preenchidos (${data.total_nodes_after ?? 0} nós totais, travas manuais preservadas).`,
      });
      await fetchCommercialState();
      onRefresh();
    } catch {
      setSeedFeedback({
        kind: 'error',
        message: 'Falha de conexão ao sincronizar os 37 nós e ciclos basais.',
      });
    } finally {
      setSeedingCanonical(false);
    }
  };

  const handleSuggestNewNodeWithAi = async () => {
    if (suggestingAi || !newSubcategory.trim() || !newGenericName.trim()) {
      setCreateNodeError('Preencha subcategoria e produto genérico antes de pedir sugestão à IA.');
      return;
    }
    setSuggestingAi(true);
    setCreateNodeError(null);
    setSuggestHint(null);
    try {
      const response = await fetch('/api/admin/taxonomy/nodes/suggest', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          categoria_macro: newMacro,
          subcategoria: newSubcategory.trim(),
          produto_generico: newGenericName.trim(),
        }),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        suggestion?: {
          onde_guardamos_efetivo?: string;
          default_basal_days?: number;
          dimensional_profile?: CommercialDimensionalProfile;
          search_aliases?: string[];
          basal_config?: BasalNodeConfig;
          source?: string;
        };
        error?: { message?: string };
      };
      if (!response.ok || !data.ok || !data.suggestion) {
        setCreateNodeError(data.error?.message ?? 'Não foi possível gerar sugestão automática.');
        return;
      }
      const s = data.suggestion;
      if (s.onde_guardamos_efetivo) setNewStorageLocation(s.onde_guardamos_efetivo);
      if (typeof s.default_basal_days === 'number') setNewBasalDays(String(s.default_basal_days));
      if (s.dimensional_profile) {
        setNewPriceBasis(s.dimensional_profile.price_basis);
        setNewDimUnit(s.dimensional_profile.unit);
      }
      if (Array.isArray(s.search_aliases)) {
        setNewAliases(s.search_aliases);
      }
      if (s.basal_config) {
        setNewBasalEnabled(s.basal_config.enabled);
        setNewBasalDimension(s.basal_config.ruler_dimension);
        setNewBasalMinRating(s.basal_config.min_rating);
        setNewBasalDose(String(s.basal_config.default_dose));
        setNewBasalUnit(s.basal_config.default_unit);
      }
      setSuggestHint(
        s.source === 'gemini'
          ? 'Metadados sugeridos via gemini-3.5-flash-lite. Revise nas etapas 2 e 3 antes de salvar.'
          : 'Metadados preenchidos pelo motor determinístico conceitual. Revise antes de salvar.',
      );
      setCreateStep(2);
    } catch {
      setCreateNodeError('Falha de conexão ao solicitar sugestão de metadados.');
    } finally {
      setSuggestingAi(false);
    }
  };

  const handleCreateNode = async () => {
    if (creatingNode || !isSuperAdmin) return;
    setCreateNodeError(null);
    setCreateNodeSuccess(null);

    const parsedDays = Number.parseInt(newBasalDays.trim(), 10);
    if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 365) {
      setCreateNodeError('Informe um ciclo basal inteiro entre 1 e 365 dias.');
      return;
    }
    if (!newSubcategory.trim() || !newGenericName.trim()) {
      setCreateNodeError('Preencha subcategoria e produto genérico para criar o nó canônico.');
      return;
    }

    const parsedDose = Number(newBasalDose.trim().replace(',', '.'));
    const basalConfig: BasalNodeConfig = {
      enabled: newBasalEnabled,
      ruler_dimension: newBasalDimension,
      min_rating: newBasalDimension === 'none' ? 0 : newBasalMinRating,
      default_dose: Number.isFinite(parsedDose) && parsedDose >= 0.1 ? parsedDose : 1,
      default_unit: newBasalUnit,
    };

    setCreatingNode(true);
    try {
      const response = await fetch('/api/admin/taxonomy/nodes', {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({
          categoria_macro: newMacro,
          subcategoria: newSubcategory.trim(),
          produto_generico: newGenericName.trim(),
          ...(derivedNewKey ? { product_type_key: derivedNewKey } : {}),
          onde_guardamos_efetivo: newStorageLocation,
          default_basal_days: parsedDays,
          basal_config: basalConfig,
          dimensional_profile: {
            price_basis: newPriceBasis,
            unit: newDimUnit,
          },
          ...(newAliases.length > 0 ? { search_aliases: newAliases } : {}),
          auto_enrich_networks: newAutoEnrichNetworks,
          active: newNodeActive,
          reactivate_if_exists: true,
        }),
      });
      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        action?: 'created' | 'reactivated';
        auto_enrich_triggered?: boolean;
        node?: { product_type_key?: string };
        error?: { message?: string };
      };
      if (!response.ok || !data.ok) {
        setCreateNodeError(
          data.error?.message ?? `Erro HTTP ${response.status} ao criar nó canônico.`,
        );
        return;
      }

      const keyLabel = data.node?.product_type_key ?? derivedNewKey;
      const enrichSuffix = data.auto_enrich_triggered
        ? ' Enriquecimento das redes parceiras disparado automaticamente.'
        : '';
      setCreateNodeSuccess(
        data.action === 'reactivated'
          ? `Nó "${keyLabel}" reativado em product_taxonomy.${enrichSuffix}`
          : `Nó "${keyLabel}" criado em product_taxonomy (${parsedDays}d).${enrichSuffix}`,
      );
      setNewSubcategory('');
      setNewGenericName('');
      setNewKeyOverride('');
      setNewKeyTouched(false);
      setNewAliases([]);
      setCreateStep(1);
      await fetchCommercialState();
      onRefresh();
    } catch {
      setCreateNodeError('Falha de conexão ao criar nó canônico em product_taxonomy.');
    } finally {
      setCreatingNode(false);
    }
  };

  const handleAddMappedPath = (slug: string, explicitPath?: string) => {
    const raw = (explicitPath ?? draftNewPathByNet[slug] ?? '').trim();
    if (!raw) return;
    setDraftMapped((prev) => {
      const current = prev[slug] ?? [];
      if (current.some((p) => p.toLowerCase() === raw.toLowerCase())) return prev;
      return { ...prev, [slug]: [...current, raw] };
    });
    if (!explicitPath) {
      setDraftNewPathByNet((prev) => ({ ...prev, [slug]: '' }));
    }
  };

  const handleRemoveMappedPath = (slug: string, pathToRemove: string) => {
    setDraftMapped((prev) => ({
      ...prev,
      [slug]: (prev[slug] ?? []).filter((p) => p !== pathToRemove),
    }));
  };

  const handleAddAlias = () => {
    const raw = draftNewAlias.trim();
    if (!raw) return;
    if (!draftAliases.some((a) => a.toLowerCase() === raw.toLowerCase())) {
      setDraftAliases((prev) => [...prev, raw]);
    }
    setDraftNewAlias('');
  };

  const handleRemoveAlias = (alias: string) => {
    setDraftAliases((prev) => prev.filter((a) => a !== alias));
  };

  const handleSaveNode = async () => {
    if (!editingNode || savingNode || !isSuperAdmin) return;
    setSavingNode(true);
    setSaveNodeError(null);
    setSaveNodeSuccess(null);

    const parsedWeight =
      draftTypicalWeight.trim().length > 0
        ? Number(draftTypicalWeight.trim().replace(',', '.'))
        : undefined;

    if (
      parsedWeight !== undefined &&
      (!Number.isFinite(parsedWeight) || parsedWeight < 0.005 || parsedWeight > 100)
    ) {
      setSaveNodeError('Informe um peso típico válido entre 0,005 kg e 100 kg (ou deixe em branco).');
      setSavingNode(false);
      return;
    }

    const parsedTypicalNetQty =
      draftTypicalNetQty.trim().length > 0
        ? Number(draftTypicalNetQty.trim().replace(',', '.'))
        : undefined;
    if (
      parsedTypicalNetQty !== undefined &&
      (!Number.isFinite(parsedTypicalNetQty) || parsedTypicalNetQty < 0.001 || parsedTypicalNetQty > 500)
    ) {
      setSaveNodeError('Informe uma quantidade líquida típica entre 0,001 e 500 na unidade base.');
      setSavingNode(false);
      return;
    }

    const parsedPerCapitaDaily =
      draftPerCapitaDaily.trim().length > 0
        ? Number(draftPerCapitaDaily.trim().replace(',', '.'))
        : undefined;
    if (
      parsedPerCapitaDaily !== undefined &&
      (!Number.isFinite(parsedPerCapitaDaily) ||
        parsedPerCapitaDaily < 0.0001 ||
        parsedPerCapitaDaily > 100)
    ) {
      setSaveNodeError('Informe um consumo per capita diário válido entre 0,0001 e 100.');
      setSavingNode(false);
      return;
    }

    const parsedBasalDays = Number.parseInt(draftBasalDays.trim(), 10);
    if (!Number.isInteger(parsedBasalDays) || parsedBasalDays < 1 || parsedBasalDays > 365) {
      setSaveNodeError('Informe um ciclo basal padrão inteiro entre 1 e 365 dias.');
      setSavingNode(false);
      return;
    }

    try {
      const dimensional_profile: CommercialDimensionalProfile = {
        price_basis: draftPriceBasis,
        unit: draftUnit,
        ...(parsedWeight !== undefined ? { typical_unit_weight_kg: parsedWeight } : {}),
        ...(parsedTypicalNetQty !== undefined
          ? { typical_net_quantity_base: parsedTypicalNetQty }
          : {}),
        base_unit: draftConsumptionBaseUnit,
      };

      const parsedDraftDose = Number(draftBasalDose.trim().replace(',', '.'));
      const basal_config: BasalNodeConfig = {
        enabled: draftBasalEnabled,
        ruler_dimension: draftBasalDimension,
        min_rating: draftBasalDimension === 'none' ? 0 : draftBasalMinRating,
        default_dose: Number.isFinite(parsedDraftDose) && parsedDraftDose >= 0.1 ? parsedDraftDose : 1,
        default_unit: draftBasalUnit,
      };

      const response = await fetch(
        `/api/admin/taxonomy/nodes/${encodeURIComponent(editingNode.id)}`,
        {
          method: 'PUT',
          headers: buildHeaders(true),
          body: JSON.stringify({
            product_type_key: editingNode.product_type_key,
            produto_generico: editingNode.produto_generico,
            categoria_macro: editingNode.categoria_macro,
            subcategoria: editingNode.subcategoria,
            onde_guardamos_efetivo: editingNode.onde_guardamos_efetivo,
            default_basal_days: parsedBasalDays,
            ...(parsedPerCapitaDaily !== undefined
              ? { per_capita_daily_consumption: parsedPerCapitaDaily }
              : {}),
            consumption_base_unit: draftConsumptionBaseUnit,
            brand_sensitivity: draftBrandSensitivity,
            culinary_form_class: draftCulinaryFormClass,
            basal_config,
            active: draftNodeActive,
            mapped_store_categories: draftMapped,
            search_aliases: draftAliases,
            dimensional_profile,
          }),
        },
      );

      if (response.status === 401 || response.status === 403) {
        await onAuthFailure(response);
        return;
      }

      const data = (await response.json()) as {
        ok?: boolean;
        error?: { message?: string };
      };
      if (!response.ok || !data.ok) {
        setSaveNodeError(
          data.error?.message ?? `Erro HTTP ${response.status} ao salvar regras comerciais.`,
        );
        return;
      }

      setSaveNodeSuccess('Regras comerciais salvas com proteção manual.');
      await fetchCommercialState();
      onRefresh();
    } catch {
      setSaveNodeError('Falha de conexão ao salvar as alterações na Taxonomia Mestre.');
    } finally {
      setSavingNode(false);
    }
  };

  const macros = overview?.taxonomy.macros ?? [];
  const locations = overview?.taxonomy.locations ?? [];
  const allCommercialNodes = commercialState?.nodes ?? [];

  const totalSubcategories = useMemo(
    () => macros.reduce((acc, m) => acc + m.subcategorias.length, 0),
    [macros],
  );

  const totalMappedSkus = useMemo(
    () => macros.reduce((acc, m) => acc + m.sku_count, 0),
    [macros],
  );

  const totalLocatedSkus = useMemo(
    () => locations.reduce((acc, l) => acc + l.sku_count, 0),
    [locations],
  );

  const filteredCommercialNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allCommercialNodes.filter((node) => {
      if (selectedMacro !== 'all' && node.categoria_macro !== selectedMacro) {
        return false;
      }
      const isEnriched = Boolean(node.dimensional_profile) || Boolean(node.commercial_enriched_at);
      if (nodeFilter === 'enriched' && !isEnriched) return false;
      if (nodeFilter === 'pending' && isEnriched) return false;
      if (nodeFilter === 'manual' && !node.manual_commercial_override) return false;
      if (nodeFilter === 'inactive' && node.active !== false) return false;

      if (!q) return true;
      const hay = [
        node.produto_generico,
        node.product_type_key,
        node.categoria_macro,
        node.subcategoria,
        node.onde_guardamos_efetivo,
        ...(node.search_aliases ?? []),
        ...Object.values(node.mapped_store_categories ?? {}).flat(),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [allCommercialNodes, nodeFilter, search, selectedMacro]);

  const subcategoriesForNewMacro = useMemo(() => {
    const set = new Set<string>();
    const fromOverview = macros.find((m) => m.categoria_macro === newMacro)?.subcategorias ?? [];
    for (const s of fromOverview) {
      if (s.nome) set.add(s.nome);
    }
    for (const n of allCommercialNodes) {
      if (n.categoria_macro === newMacro && n.subcategoria) {
        set.add(n.subcategoria);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [allCommercialNodes, macros, newMacro]);

  const duplicateOrSimilarNodes = useMemo(() => {
    const targetKey = derivedNewKey.trim().toLowerCase();
    const targetName = slugifyCanonicalSegment(newGenericName);
    if (!targetKey && targetName.length < 3) return [];
    return allCommercialNodes
      .filter((node) => {
        const keyLower = node.product_type_key.toLowerCase();
        const nameSlug = slugifyCanonicalSegment(node.produto_generico);
        if (targetKey && keyLower === targetKey) return true;
        if (targetName.length >= 3 && (nameSlug === targetName || nameSlug.includes(targetName) || targetName.includes(nameSlug))) {
          return true;
        }
        return false;
      })
      .slice(0, 4);
  }, [allCommercialNodes, derivedNewKey, newGenericName]);

  const filteredMacros = useMemo(() => {
    const q = search.trim().toLowerCase();
    return macros
      .filter((macroNode) => selectedMacro === 'all' || macroNode.categoria_macro === selectedMacro)
      .map((macroNode) => {
        if (!q) return macroNode;
        const macroMatch = macroNode.categoria_macro.toLowerCase().includes(q);
        const matchedSubs = macroNode.subcategorias.filter((sub) =>
          sub.nome.toLowerCase().includes(q),
        );
        if (macroMatch) return macroNode;
        if (matchedSubs.length > 0) {
          return { ...macroNode, subcategorias: matchedSubs };
        }
        return null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [macros, search, selectedMacro]);

  const filteredLocations = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return locations;
    return locations.filter((loc) => loc.comodo.toLowerCase().includes(q));
  }, [locations, search]);

  return (
    <section className="space-y-6">
      {/* Cabeçalho + KPIs da Taxonomia */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            Taxonomia Mestre & Inteligência Comercial
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Árvore oficial das 11 categorias macro, mapeamento departamental multi-rede
            (<code className="font-mono text-xs text-slate-700">store_category_trees</code>),
            sinônimos de gôndola e perfil dimensional em{' '}
            <code className="font-mono text-xs text-slate-700">product_taxonomy</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-6 text-xs">
          <div>
            <span className="text-slate-500">Categorias / Sub</span>
            <p className="font-display text-lg font-bold tabular-nums text-slate-900">
              {macros.length} / {totalSubcategories}
            </p>
          </div>
          <div className="h-7 w-px bg-slate-200" aria-hidden="true" />
          <div>
            <span className="text-slate-500">Nós Canônicos</span>
            <p className="font-display text-lg font-bold tabular-nums text-slate-900">
              {commercialState ? commercialState.stats.total_nodes : '—'}
            </p>
          </div>
          <div className="h-7 w-px bg-slate-200" aria-hidden="true" />
          <div>
            <span className="text-slate-500">Mapeados Redes / Links</span>
            <p className="font-display text-lg font-bold tabular-nums text-slate-900">
              {commercialState
                ? `${commercialState.stats.mapped_nodes ?? 0} / ${commercialState.stats.total_mapped_paths ?? 0}`
                : '—'}
            </p>
          </div>
          <div className="h-7 w-px bg-slate-200" aria-hidden="true" />
          <div>
            <span className="text-slate-500">Enriquecidos / Manuais</span>
            <p className="font-display text-lg font-bold tabular-nums text-slate-900">
              {commercialState
                ? `${commercialState.stats.enriched_nodes} / ${commercialState.stats.manual_override_nodes}`
                : '—'}
            </p>
          </div>
          <div className="h-7 w-px bg-slate-200" aria-hidden="true" />
          <div>
            <span className="text-slate-500">SKUs categorizados</span>
            <p className="font-display text-lg font-bold tabular-nums text-slate-900">
              {totalMappedSkus}
            </p>
          </div>
        </div>
      </div>

      {/* Card Resumo do Pipeline Orquestrado -> redireciona para Operações & Diagnóstico */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-slate-900 px-5 py-4 text-white">
        <div className="flex items-start gap-3 min-w-0">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/10">
            <SlidersHorizontal className="h-4 w-4 text-white" aria-hidden="true" />
          </div>
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold">
              Esteira Hierárquica do Catálogo (Etapas 1 → 5) centralizada em Operações & Diagnóstico
            </h2>
            <p className="text-xs text-slate-300">
              Sincronização das árvores das redes (Etapa 1), unificação de SKUs duplicados (Etapa
              2), enriquecimento IA da taxonomia ({commercialState ? `${commercialState.stats.pending_nodes} pendentes` : '—'} · Etapa 3), recuperação de EANs ({commercialState?.stats.missing_ean_eligible_count ?? '—'} elegíveis · Etapa 4) e auditoria/sessões (Etapa 5) rodam em ordem hierárquica, em tempo real na entrada de NF-e e na rotina diária.
            </p>
          </div>
        </div>

        {onOpenOperations && (
          <button
            type="button"
            onClick={onOpenOperations}
            className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-slate-900 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            <span>Abrir Esteira de Operações (1 → 5)</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Cobertura das Árvores das Redes (`store_category_trees`) & Exportação/Documentação */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Store className="h-4 w-4 text-slate-600" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-slate-900">
                Árvores de Categorias das Redes (store_category_trees)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              Visão de cobertura das {networks.length} redes parceiras · Endpoint Mobile:{' '}
              <code className="font-mono text-[11px] text-slate-700">
                GET /api/taxonomy/commercial-rules
              </code>
            </p>
          </div>

          {/* Exportação & Documentação (somente leitura) */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 mr-1">
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              Exportação & Documentação:
            </span>
            <button
              type="button"
              onClick={() => void handleDownloadCriteriaMarkdown()}
              disabled={!isSuperAdmin || downloadingCriteria}
              title={
                isSuperAdmin
                  ? 'Baixar recompra-criterios-taxonomia-ia.md com os prompts ativos de IA (gemini-3.5-flash-lite), regras comerciais e catálogo completo dos nós canônicos'
                  : 'Requer perfil super_admin'
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <Download
                className={`h-3.5 w-3.5 ${downloadingCriteria ? 'animate-pulse' : ''}`}
                aria-hidden="true"
              />
              <span>
                {downloadingCriteria
                  ? 'Gerando Markdown...'
                  : 'Baixar Critérios & Prompt IA (.md)'}
              </span>
            </button>
          </div>
        </div>

        {/* Grade dinâmica das redes parceiras em store_category_trees */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
          {networks.map((net) => {
            const tree = storeTreesBySlug.get(net.slug);
            const status = tree?.status ?? 'not_synced';
            const totalPaths = tree?.total_paths ?? 0;
            const totalDepts = tree?.total_departments ?? 0;

            return (
              <div
                key={net.slug}
                className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900">{net.name}</span>
                  <span className="font-mono text-[10px] uppercase text-slate-500">
                    {net.platform === 'gpa_api'
                      ? 'GPA API'
                      : net.platform === 'shopify'
                        ? 'Shopify'
                        : net.platform}
                  </span>
                </div>

                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                  <p className="font-display text-lg font-bold tabular-nums text-slate-900">
                    {totalPaths}{' '}
                    <span className="font-sans text-[11px] font-normal text-slate-500">
                      caminhos
                    </span>
                  </p>
                  {status === 'ok' ? (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                      {tree?.sync_source === 'browser_import' ? 'Via navegador' : 'Sincronizado'}
                    </span>
                  ) : status === 'partial_cached' ? (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700">
                      <AlertCircle className="h-3 w-3" aria-hidden="true" />
                      {tree?.sync_source === 'internal_history'
                        ? 'Catálogo interno'
                        : 'Cache ativo'}
                    </span>
                  ) : status === 'error' ? (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700">
                      <AlertCircle className="h-3 w-3" aria-hidden="true" />
                      Bloqueio/Timeout
                    </span>
                  ) : (
                    <span className="text-[11px] text-slate-400">Não sincronizado</span>
                  )}
                </div>

                <p className="mt-1 text-[11px] text-slate-500 tabular-nums truncate">
                  {totalDepts > 0 ? `${totalDepts} deptos · ` : ''}
                  {tree?.internal_history_paths_count && tree.internal_history_paths_count > 0
                    ? `${tree.internal_history_paths_count} histórico · `
                    : ''}
                  Atualizado: {formatIsoShort(tree?.updated_at)}
                </p>
                {tree?.error_message && (
                  <p
                    className="mt-1 truncate text-[11px] text-amber-700"
                    title={tree.error_message}
                  >
                    {tree.error_message}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {/* Feedback da exportação Markdown */}
        {exportFeedback && (
          <div
            role={exportFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
              exportFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-800'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {exportFeedback.message}
          </div>
        )}
      </div>

      {/* Barra de busca e filtros compartilhados */}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="relative flex-1 min-w-[240px]">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar produto genérico, sinônimo, caminho departamental, categoria ou cômodo..."
            aria-label="Buscar na taxonomia mestre"
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
          />
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-600">
          <span className="font-medium">Categoria:</span>
          <select
            value={selectedMacro}
            onChange={(e) => setSelectedMacro(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none"
          >
            <option value="all">Todas as 11 categorias macro</option>
            {macros.map((m) => (
              <option key={m.categoria_macro} value={m.categoria_macro}>
                {m.categoria_macro} ({m.sku_count})
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-2 text-xs text-slate-600">
          <span className="font-medium">Status Comercial:</span>
          <select
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value as NodeStatusFilter)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none"
          >
            <option value="all">Todos ({allCommercialNodes.length})</option>
            <option value="enriched">
              Enriquecidos ({commercialState?.stats.enriched_nodes ?? 0})
            </option>
            <option value="pending">
              Pendentes ({commercialState?.stats.pending_nodes ?? 0})
            </option>
            <option value="manual">
              Manual ({commercialState?.stats.manual_override_nodes ?? 0})
            </option>
            <option value="inactive">
              Inativos ({commercialState?.stats.inactive_nodes ?? 0})
            </option>
          </select>
        </label>
      </div>

      {/* Tabela de Nós da Taxonomia Mestre (`product_taxonomy`) com edição manual */}
      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Whitelist Canônica & Regras Comerciais (`product_taxonomy`)
              </h2>
              <p className="text-xs text-slate-500 tabular-nums">
                Exibindo {filteredCommercialNodes.length} de {allCommercialNodes.length} nós
                {typeof commercialState?.stats.active_nodes === 'number'
                  ? ` (${commercialState.stats.active_nodes} ativos na IA)`
                  : ''}{' '}
                · Clique em qualquer linha para editar ciclo basal, status, caminhos e perfil
                dimensional.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isSuperAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => void handleSeedCanonicalNodes()}
                  disabled={seedingCanonical}
                  title="Insere os 37 nós canônicos novos faltantes e preenche default_basal_days nos nós pré-existentes sem sobrescrever edições manuais"
                  className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <Database
                    className={`h-3.5 w-3.5 text-slate-600 ${seedingCanonical ? 'animate-pulse' : ''}`}
                    aria-hidden="true"
                  />
                  <span>
                    {seedingCanonical
                      ? 'Sincronizando...'
                      : `Sincronizar 37 Nós + Ciclos${
                          (commercialState?.stats.missing_seed_nodes_count ?? 0) > 0 ||
                          (commercialState?.stats.missing_basal_days_nodes ?? 0) > 0
                            ? ` (${commercialState?.stats.missing_seed_nodes_count ?? 0} novos · ${commercialState?.stats.missing_basal_days_nodes ?? 0} ciclos)`
                            : ''
                        }`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={openCreateNodeModal}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Novo Nó Canônico</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void fetchCommercialState()}
              disabled={loadingCommercial}
              className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingCommercial ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Atualizar</span>
            </button>
          </div>
        </div>

        {seedFeedback && (
          <div
            role={seedFeedback.kind === 'error' ? 'alert' : 'status'}
            className={`border-b px-5 py-2.5 text-xs font-medium ${
              seedFeedback.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-700'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {seedFeedback.message}
          </div>
        )}

        {commercialError && (
          <div className="border-b border-red-200 bg-red-50 px-5 py-2.5 text-xs text-red-700">
            {commercialError}
          </div>
        )}

        {loadingCommercial && allCommercialNodes.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-500">
            Carregando nós de <code className="font-mono">product_taxonomy</code>...
          </div>
        ) : filteredCommercialNodes.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-500">
            Nenhum nó canônico encontrado para os filtros aplicados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                  <th className="py-2.5 pl-5 pr-3 whitespace-nowrap">Produto Genérico / Chave</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Categoria · Subcategoria</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Onde Guardamos</th>
                  <th className="px-3 py-2.5 whitespace-nowrap text-right">Consumo Per Capita / Ciclo 2p</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Perfil Dimensional & Cotação</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Sinônimos de Gôndola</th>
                  <th className="px-3 py-2.5 whitespace-nowrap text-right">Caminhos Redes</th>
                  <th className="px-3 py-2.5 whitespace-nowrap">Origem / Status</th>
                  <th className="py-2.5 pl-3 pr-5 text-right whitespace-nowrap">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredCommercialNodes.map((node) => {
                  const mappedTotal = Object.values(node.mapped_store_categories ?? {}).reduce(
                    (acc, arr) => acc + arr.length,
                    0,
                  );
                  const networksCovered = Object.values(
                    node.mapped_store_categories ?? {},
                  ).filter((arr) => arr.length > 0).length;
                  const isInactive = node.active === false;

                  return (
                    <tr
                      key={node.id}
                      onClick={() => openNodeEditor(node)}
                      className={`hover:bg-slate-50 cursor-pointer transition-colors ${
                        isInactive ? 'opacity-65 bg-slate-50/40' : ''
                      }`}
                    >
                      <td className="py-2.5 pl-5 pr-3">
                        <p className="font-medium text-slate-900">
                          {node.produto_generico}
                          {isInactive && (
                            <span className="ml-1.5 text-[11px] font-normal text-slate-500">
                              (Inativo)
                            </span>
                          )}
                        </p>
                        <p className="font-mono text-[11px] text-slate-500">
                          {node.product_type_key}
                          {node.sku_count > 0 ? ` · ${node.sku_count} SKUs` : ''}
                        </p>
                      </td>
                      <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                        {node.categoria_macro || '—'} · {node.subcategoria || '—'}
                      </td>
                      <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">
                        {node.onde_guardamos_efetivo || '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-slate-800 whitespace-nowrap">
                        <div>
                          {typeof node.per_capita_daily_consumption === 'number'
                            ? `${node.per_capita_daily_consumption} ${node.consumption_base_unit ?? 'un'}/d`
                            : '—'}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          2p:{' '}
                          {typeof node.default_basal_days === 'number'
                            ? `~${node.default_basal_days} d`
                            : '—'}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-slate-700 whitespace-nowrap">
                        <div className="font-mono">
                          {formatDimensionalSummary(node.dimensional_profile)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Marca: {node.brand_sensitivity ?? 'medium'} · Forma:{' '}
                          {node.culinary_form_class ?? '—'}
                          {typeof node.reference_price_median === 'number'
                            ? ` · R$ ${node.reference_price_median.toFixed(2)}`
                            : ''}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-slate-600 max-w-[220px] truncate">
                        {node.search_aliases && node.search_aliases.length > 0
                          ? node.search_aliases.join(', ')
                          : '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-slate-700 whitespace-nowrap">
                        {mappedTotal > 0
                          ? `${mappedTotal} (${networksCovered}/${networks.length} redes)`
                          : '0'}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {isInactive ? (
                          <span className="font-medium text-slate-500">Inativo</span>
                        ) : node.manual_commercial_override ? (
                          <span className="font-semibold text-emerald-700">Manual</span>
                        ) : node.commercial_enriched_at ? (
                          <span className="font-medium text-slate-700">IA</span>
                        ) : (
                          <span className="text-amber-700">Pendente</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-3 pr-5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openNodeEditor(node);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          <Edit3 className="h-3 w-3 text-slate-500" aria-hidden="true" />
                          <span>Editar</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Árvore Oficial — 11 Categorias Macro + Cômodos Padrão */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-8">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <FolderTree className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <h2>Árvore Oficial — 11 Categorias Macro</h2>
            </div>
            <span className="text-xs text-slate-500 tabular-nums">
              Exibindo {filteredMacros.length} de {macros.length} grupos
            </span>
          </div>

          {loading && macros.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              Carregando árvore taxonômica do Firestore...
            </div>
          ) : filteredMacros.length === 0 ? (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              Nenhuma categoria ou subcategoria encontrada para o filtro informado.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {filteredMacros.map((macroNode) => {
                const sharePct =
                  totalMappedSkus > 0
                    ? Math.round((macroNode.sku_count / totalMappedSkus) * 100)
                    : 0;

                return (
                  <article
                    key={macroNode.categoria_macro}
                    className="flex flex-col rounded-xl border border-slate-200 bg-white"
                  >
                    <header className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
                      <div className="min-w-0">
                        <h3 className="truncate font-display text-sm font-bold text-slate-900">
                          {macroNode.categoria_macro}
                        </h3>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          {macroNode.subcategorias.length} subcategorias · {sharePct}% do catálogo
                        </p>
                      </div>
                      <span className="shrink-0 rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-slate-800">
                        {macroNode.sku_count} SKUs
                      </span>
                    </header>

                    <div className="divide-y divide-slate-100 px-4 py-1">
                      {macroNode.subcategorias.length === 0 ? (
                        <p className="py-3 text-xs text-slate-400">
                          Nenhuma subcategoria registrada.
                        </p>
                      ) : (
                        macroNode.subcategorias.map((sub) => (
                          <div
                            key={`${macroNode.categoria_macro}::${sub.nome}`}
                            className="flex items-center justify-between gap-3 py-2 text-xs"
                          >
                            <span className="truncate text-slate-700">{sub.nome}</span>
                            <span
                              className={`shrink-0 font-mono tabular-nums ${
                                sub.sku_count > 0
                                  ? 'font-semibold text-slate-900'
                                  : 'text-slate-400'
                              }`}
                            >
                              {sub.sku_count}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        <aside className="space-y-4 lg:col-span-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <MapPin className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <h2>Cômodos Padrão (Onde Guardamos)</h2>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-100 px-4 py-3 text-xs text-slate-500">
              Locais canônicos usados na curadoria e na organização doméstica dos itens expandidos.
            </div>
            <div className="divide-y divide-slate-100">
              {filteredLocations.length === 0 ? (
                <p className="p-4 text-xs text-slate-400">Nenhum cômodo corresponde à busca.</p>
              ) : (
                filteredLocations.map((loc) => {
                  const pct =
                    totalLocatedSkus > 0 ? Math.round((loc.sku_count / totalLocatedSkus) * 100) : 0;
                  return (
                    <div key={loc.comodo} className="space-y-1.5 px-4 py-3">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-900">{loc.comodo}</span>
                        <span className="font-mono tabular-nums text-slate-700">
                          {loc.sku_count} SKUs ({pct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded bg-slate-100">
                        <div
                          className="h-full bg-slate-800 transition-all"
                          style={{ width: `${Math.min(100, pct)}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs space-y-2">
            <h3 className="font-semibold text-slate-900">Contrato Canônico</h3>
            <p className="text-slate-600 leading-relaxed">
              Cada item do catálogo deve pertencer a exatamente uma das 11 categorias macro
              oficiais, possuir chave canônica no formato{' '}
              <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-800">
                subcategoria_slug__produto_generico_slug
              </code>{' '}
              e manter o campo{' '}
              <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-800">
                gpc
              </code>{' '}
              isolado da taxonomia interna.
            </p>
          </div>
        </aside>
      </div>

      {/* Modal de edição manual de Regras Comerciais por Nó (`product_taxonomy`) */}
      {editingNode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="taxonomy-commercial-editor-title"
          onClick={() => setEditingNode(null)}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
              <div className="min-w-0">
                <h3
                  id="taxonomy-commercial-editor-title"
                  className="font-display text-base font-bold text-slate-900 truncate"
                >
                  {editingNode.produto_generico}
                </h3>
                <p className="mt-0.5 font-mono text-xs text-slate-500">
                  {editingNode.product_type_key} · {editingNode.categoria_macro || '—'} &gt;{' '}
                  {editingNode.subcategoria || '—'} · {editingNode.onde_guardamos_efetivo || '—'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingNode(null)}
                aria-label="Fechar editor"
                className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="overflow-y-auto px-6 py-5 space-y-6">
              {/* 0. Ciclo Basal Padrão & Status na Whitelist da IA */}
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-4">
                <div className="flex items-center gap-2">
                  <CalendarClock className="h-4 w-4 text-slate-600" aria-hidden="true" />
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                    Ciclo Basal & Whitelist da IA (`default_basal_days` / `active`)
                  </h4>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:items-end">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Ciclo Basal Padrão (dias · 1 a 365)
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={365}
                      step={1}
                      value={draftBasalDays}
                      onChange={(e) => setDraftBasalDays(e.target.value)}
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                    />
                  </label>

                  <label className="flex items-center gap-2.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draftNodeActive}
                      onChange={(e) => setDraftNodeActive(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                    <span className="font-medium">
                      Nó ativo na whitelist oficial do Gemini (`gemini-3.5-flash-lite`)
                    </span>
                  </label>
                </div>

                {/* Configuração Basal v6 (sem JSON bruto) */}
                <div className="mt-3 rounded-md border border-slate-200 bg-white p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-700">
                      Regras no Diagnóstico Basal v6 (`basal_config`)
                    </span>
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draftBasalEnabled}
                        onChange={(e) => setDraftBasalEnabled(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900"
                      />
                      Elegível no Basal v6
                    </label>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                    <label className="space-y-1 text-xs sm:col-span-2">
                      <span className="font-medium text-slate-600">Dimensão da Régua (0–3)</span>
                      <select
                        value={draftBasalDimension}
                        onChange={(e) =>
                          setDraftBasalDimension(e.target.value as BasalRulerDimension)
                        }
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                      >
                        {BASAL_RULER_DIMENSION_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-600">Nota mínima</span>
                      <select
                        value={draftBasalMinRating}
                        disabled={draftBasalDimension === 'none'}
                        onChange={(e) => setDraftBasalMinRating(Number(e.target.value))}
                        className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-900 disabled:bg-slate-100"
                      >
                        <option value={0}>0 (sempre)</option>
                        <option value={1}>1 / 3</option>
                        <option value={2}>2 / 3</option>
                        <option value={3}>3 / 3</option>
                      </select>
                    </label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-600">Dose</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={draftBasalDose}
                          onChange={(e) => setDraftBasalDose(e.target.value)}
                          className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs text-slate-900"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-600">Unid.</span>
                        <select
                          value={draftBasalUnit}
                          onChange={(e) =>
                            setDraftBasalUnit(e.target.value as 'UN' | 'KG' | 'L')
                          }
                          className="w-full rounded-md border border-slate-300 bg-white px-1.5 py-1.5 text-xs text-slate-900"
                        >
                          <option value="UN">UN</option>
                          <option value="KG">KG</option>
                          <option value="L">L</option>
                        </select>
                      </label>
                    </div>
                  </div>
                </div>
              </div>

              {/* 1. Perfil Dimensional, Consumo Físico Per Capita & Metadados de Cotação */}
              <div className="space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  1. Consumo Per Capita Diário, Embalagem Típica & Motor de Cotação
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Consumo Per Capita / Dia (`per_capita_daily_consumption`)
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={draftPerCapitaDaily}
                      onChange={(e) => setDraftPerCapitaDaily(e.target.value)}
                      placeholder="Ex.: 0.0033"
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Unidade Base Física (`consumption_base_unit`)
                    </span>
                    <select
                      value={draftConsumptionBaseUnit}
                      onChange={(e) =>
                        setDraftConsumptionBaseUnit(e.target.value as ConsumptionBaseUnit)
                      }
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      <option value="kg">kg (Quilograma)</option>
                      <option value="l">l (Litro)</option>
                      <option value="un">un (Unidade)</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Embalagem Típica Base (`typical_net_quantity_base`)
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={draftTypicalNetQty}
                      onChange={(e) => setDraftTypicalNetQty(e.target.value)}
                      placeholder="Ex.: 0.5"
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">Base de Preço (price_basis)</span>
                    <select
                      value={draftPriceBasis}
                      onChange={(e) => {
                        const next = e.target.value as CommercialPriceBasis;
                        setDraftPriceBasis(next);
                        if (next === 'PER_WEIGHT') {
                          setDraftUnit('kg');
                          setDraftConsumptionBaseUnit('kg');
                        } else if (next === 'PER_VOLUME') {
                          setDraftUnit('L');
                          setDraftConsumptionBaseUnit('l');
                        } else {
                          setDraftUnit('un');
                        }
                      }}
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      {(['PER_PACK', 'PER_WEIGHT', 'PER_VOLUME'] as const).map((basis) => (
                        <option key={basis} value={basis}>
                          {PRICE_BASIS_LABELS[basis]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">Unidade Padrão (unit)</span>
                    <select
                      value={draftUnit}
                      onChange={(e) => setDraftUnit(e.target.value as CommercialDimensionalUnit)}
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      <option value="un">un (Unidade / Embalagem)</option>
                      <option value="kg">kg (Quilograma)</option>
                      <option value="L">L (Litro)</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Peso Típico por Unid. (kg, opcional)
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={draftTypicalWeight}
                      onChange={(e) => setDraftTypicalWeight(e.target.value)}
                      placeholder="Ex.: 0.500"
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Sensibilidade a Marca (`brand_sensitivity`)
                    </span>
                    <select
                      value={draftBrandSensitivity}
                      onChange={(e) =>
                        setDraftBrandSensitivity(e.target.value as BrandSensitivity)
                      }
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      {(['high', 'medium', 'low'] as const).map((sens) => (
                        <option key={sens} value={sens}>
                          {BRAND_SENSITIVITY_LABELS[sens]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Forma Culinária (`culinary_form_class`)
                    </span>
                    <select
                      value={draftCulinaryFormClass}
                      onChange={(e) =>
                        setDraftCulinaryFormClass(e.target.value as CulinaryFormClass)
                      }
                      className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                    >
                      {(Object.keys(CULINARY_FORM_LABELS) as CulinaryFormClass[]).map((fc) => (
                        <option key={fc} value={fc}>
                          {CULINARY_FORM_LABELS[fc]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="space-y-1 text-xs">
                    <span className="font-medium text-slate-700">
                      Preço de Referência (`reference_price_median`)
                    </span>
                    <div className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2 font-mono text-xs text-slate-700">
                      {typeof editingNode.reference_price_median === 'number'
                        ? `R$ ${editingNode.reference_price_median.toFixed(2)} (P25 R$ ${(editingNode.p25_price ?? editingNode.reference_price_median).toFixed(2)} · P75 R$ ${(editingNode.p75_price ?? editingNode.reference_price_median).toFixed(2)})`
                        : 'Sem amostra no cache'}
                    </div>
                  </div>
                </div>
              </div>

              {/* 2. Sinônimos de Gôndola (`search_aliases`) */}
              <div className="space-y-3 border-t border-slate-100 pt-5">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  2. Sinônimos de Gôndola (search_aliases)
                </h4>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={draftNewAlias}
                    onChange={(e) => setDraftNewAlias(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddAlias();
                      }
                    }}
                    placeholder="Adicionar termo comercial usado em buscas (ex.: lava roupas liquido)..."
                    className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddAlias}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Adicionar</span>
                  </button>
                </div>

                {draftAliases.length === 0 ? (
                  <p className="text-xs text-slate-400">Nenhum sinônimo de gôndola cadastrado.</p>
                ) : (
                  <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                    {draftAliases.map((alias) => (
                      <div
                        key={alias}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <span className="text-slate-800">{alias}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveAlias(alias)}
                          aria-label={`Remover sinônimo ${alias}`}
                          className="text-slate-400 hover:text-red-600 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 3. Caminhos Departamentais Mapeados por Rede (`mapped_store_categories`) */}
              <div className="space-y-4 border-t border-slate-100 pt-5">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  3. Caminhos Departamentais Mapeados por Rede (mapped_store_categories)
                </h4>

                <div className="space-y-4">
                  {networks.map((net) => {
                    const currentPaths = draftMapped[net.slug] ?? [];
                    const treePaths = storeTreesBySlug.get(net.slug)?.paths ?? [];
                    const gpcHints = editingNode.observed_gpc_paths[net.slug] ?? [];
                    const datalistId = `store-paths-${net.slug}`;

                    return (
                      <div
                        key={net.slug}
                        className="rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 space-y-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-900">{net.name}</span>
                          <span className="font-mono text-[11px] text-slate-500">
                            {currentPaths.length} mapeados · {treePaths.length} na árvore
                          </span>
                        </div>

                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            list={datalistId}
                            value={draftNewPathByNet[net.slug] ?? ''}
                            onChange={(e) =>
                              setDraftNewPathByNet((prev) => ({
                                ...prev,
                                [net.slug]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddMappedPath(net.slug);
                              }
                            }}
                            placeholder={`Selecionar ou digitar caminho de ${net.name} (ex.: Hortifrúti > Frutas)...`}
                            className="flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                          />
                          <datalist id={datalistId}>
                            {treePaths.slice(0, 300).map((p) => (
                              <option key={p} value={p} />
                            ))}
                          </datalist>
                          <button
                            type="button"
                            onClick={() => handleAddMappedPath(net.slug)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Incluir</span>
                          </button>
                        </div>

                        {gpcHints.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                            <span>GPC observado:</span>
                            {gpcHints.map((hint) => (
                              <button
                                key={hint}
                                type="button"
                                onClick={() => handleAddMappedPath(net.slug, hint)}
                                className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:border-slate-400 cursor-pointer"
                                title="Clique para incluir este caminho observado em GPC (Isolado)"
                              >
                                + {hint}
                              </button>
                            ))}
                          </div>
                        )}

                        {currentPaths.length === 0 ? (
                          <p className="text-[11px] text-slate-400">
                            Nenhum caminho departamental mapeado para {net.name}.
                          </p>
                        ) : (
                          <div className="divide-y divide-slate-200/70 rounded border border-slate-200 bg-white">
                            {currentPaths.map((p) => (
                              <div
                                key={p}
                                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                              >
                                <span className="truncate text-slate-800">{p}</span>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveMappedPath(net.slug, p)}
                                  aria-label={`Remover caminho ${p}`}
                                  className="text-slate-400 hover:text-red-600 cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {saveNodeError && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700"
                >
                  {saveNodeError}
                </div>
              )}

              {saveNodeSuccess && (
                <div
                  role="status"
                  className="rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800"
                >
                  {saveNodeSuccess}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-6 py-3.5">
              <p className="text-[11px] text-slate-500">
                Alterações salvas aqui marcam proteção manual e não são sobrescritas pela IA.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingNode(null)}
                  className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Fechar
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveNode()}
                  disabled={!isSuperAdmin || savingNode}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{savingNode ? 'Salvando...' : 'Salvar Regras Comerciais'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal guiado em 3 etapas de criação / ativação de novo nó canônico Basal v6 */}
      {createModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="taxonomy-create-node-title"
          onClick={() => setCreateModalOpen(false)}
        >
          <div
            className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
              <div className="min-w-0">
                <h3
                  id="taxonomy-create-node-title"
                  className="font-display text-base font-bold text-slate-900"
                >
                  Novo Produto / Nó Basal v6 (`product_taxonomy`)
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Fluxo guiado em 3 etapas com validação de duplicidade, sugestão por IA e
                  mapeamento automático nas redes parceiras — sem editar JSON bruto.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreateModalOpen(false)}
                aria-label="Fechar modal de criação"
                className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Indicador de etapas */}
            <div className="grid grid-cols-3 border-b border-slate-200 bg-slate-50 text-xs">
              {(
                [
                  [1, '1. Identidade & Duplicidade'],
                  [2, '2. Basal v6 & Cômodo'],
                  [3, '3. Dimensional & Redes'],
                ] as const
              ).map(([stepNum, label]) => (
                <button
                  key={stepNum}
                  type="button"
                  onClick={() => setCreateStep(stepNum)}
                  className={`px-4 py-2.5 text-left font-medium transition-colors ${
                    createStep === stepNum
                      ? 'border-b-2 border-slate-900 bg-white text-slate-900'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="overflow-y-auto px-6 py-5 space-y-4">
              {createStep === 1 && (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">
                        Categoria Macro (11 oficiais)
                      </span>
                      <select
                        value={newMacro}
                        onChange={(e) => setNewMacro(e.target.value)}
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                      >
                        {OFFICIAL_MACRO_OPTIONS.map((macroOption) => (
                          <option key={macroOption} value={macroOption}>
                            {macroOption}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">Subcategoria</span>
                      <input
                        type="text"
                        list="new-node-subcategories"
                        value={newSubcategory}
                        onChange={(e) => setNewSubcategory(e.target.value)}
                        placeholder="Ex.: Grãos e Cereais"
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                      />
                      <datalist id="new-node-subcategories">
                        {subcategoriesForNewMacro.map((sub) => (
                          <option key={sub} value={sub} />
                        ))}
                      </datalist>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">Produto Genérico</span>
                      <input
                        type="text"
                        value={newGenericName}
                        onChange={(e) => setNewGenericName(e.target.value)}
                        placeholder="Ex.: Aveia em Flocos"
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">
                        Chave Canônica (`product_type_key`)
                      </span>
                      <input
                        type="text"
                        value={newKeyTouched ? newKeyOverride : derivedNewKey}
                        onChange={(e) => {
                          setNewKeyTouched(true);
                          setNewKeyOverride(e.target.value);
                        }}
                        placeholder="subcategoria__produto_generico"
                        className="w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:bg-white focus:outline-none"
                      />
                    </label>
                  </div>

                  {/* Alerta em tempo real de duplicidade / similaridade */}
                  {duplicateOrSimilarNodes.length > 0 && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                      <div className="font-semibold">
                        Atenção: encontramos nó(s) idêntico(s) ou parecidos na taxonomia atual:
                      </div>
                      <ul className="mt-1.5 space-y-1">
                        {duplicateOrSimilarNodes.map((dup) => (
                          <li key={dup.id} className="flex items-center justify-between gap-2">
                            <span>
                              <strong>{dup.produto_generico}</strong>{' '}
                              <span className="font-mono text-[11px] text-amber-800">
                                ({dup.product_type_key})
                              </span>
                              {dup.active === false ? ' · Inativo (será reativado)' : ' · Ativo'}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setCreateModalOpen(false);
                                openNodeEditor(dup);
                              }}
                              className="shrink-0 font-semibold underline hover:text-amber-950"
                            >
                              Abrir existente
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50/60 px-3.5 py-2.5">
                    <div className="text-xs text-emerald-900">
                      <span className="font-semibold">Assistente de Metadados:</span> preenche
                      cômodo, ciclo basal, régua 0–3, perfil dimensional e sinônimos.
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSuggestNewNodeWithAi()}
                      disabled={suggestingAi || !newSubcategory.trim() || !newGenericName.trim()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
                    >
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{suggestingAi ? 'Sugerindo...' : 'Sugerir com IA'}</span>
                    </button>
                  </div>
                </>
              )}

              {createStep === 2 && (
                <>
                  {suggestHint && (
                    <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                      {suggestHint}
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">
                        Onde Guardamos (`onde_guardamos_efetivo`)
                      </span>
                      <select
                        value={newStorageLocation}
                        onChange={(e) => setNewStorageLocation(e.target.value)}
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none"
                      >
                        {OFFICIAL_LOCATION_OPTIONS.map((loc) => (
                          <option key={loc} value={loc}>
                            {loc}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">
                        Ciclo Basal Padrão (dias · 1 a 365)
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={365}
                        step={1}
                        value={newBasalDays}
                        onChange={(e) => setNewBasalDays(e.target.value)}
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none"
                      />
                    </label>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                    <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newBasalEnabled}
                        onChange={(e) => setNewBasalEnabled(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900"
                      />
                      Incluir automaticamente na cesta do Diagnóstico Basal v6
                    </label>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-700">
                          Sinal da Régua 0–3 / Composição
                        </span>
                        <select
                          value={newBasalDimension}
                          onChange={(e) =>
                            setNewBasalDimension(e.target.value as BasalRulerDimension)
                          }
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900"
                        >
                          {BASAL_RULER_DIMENSION_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-700">
                          Nota mínima para aparecer (se houver régua)
                        </span>
                        <select
                          value={newBasalMinRating}
                          disabled={newBasalDimension === 'none'}
                          onChange={(e) => setNewBasalMinRating(Number(e.target.value))}
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900 disabled:bg-slate-100"
                        >
                          <option value={0}>0 (sempre elegível)</option>
                          <option value={1}>1 / 3 (bloqueia nota 0)</option>
                          <option value={2}>2 / 3 (consumo moderado/alto)</option>
                          <option value={3}>3 / 3 (consumo frequente)</option>
                        </select>
                      </label>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-700">Dose padrão sugerida</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={newBasalDose}
                          onChange={(e) => setNewBasalDose(e.target.value)}
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-xs text-slate-900"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="font-medium text-slate-700">Unidade basal</span>
                        <select
                          value={newBasalUnit}
                          onChange={(e) =>
                            setNewBasalUnit(e.target.value as 'UN' | 'KG' | 'L')
                          }
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900"
                        >
                          <option value="UN">UN (Unidade)</option>
                          <option value="KG">KG (Quilograma)</option>
                          <option value="L">L (Litro)</option>
                        </select>
                      </label>
                    </div>
                  </div>
                </>
              )}

              {createStep === 3 && (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">Base de Preço</span>
                      <select
                        value={newPriceBasis}
                        onChange={(e) => {
                          const next = e.target.value as CommercialPriceBasis;
                          setNewPriceBasis(next);
                          if (next === 'PER_WEIGHT') setNewDimUnit('kg');
                          else if (next === 'PER_VOLUME') setNewDimUnit('L');
                          else setNewDimUnit('un');
                        }}
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900"
                      >
                        {(['PER_PACK', 'PER_WEIGHT', 'PER_VOLUME'] as const).map((basis) => (
                          <option key={basis} value={basis}>
                            {PRICE_BASIS_LABELS[basis]}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-slate-700">Unidade Dimensional</span>
                      <select
                        value={newDimUnit}
                        onChange={(e) =>
                          setNewDimUnit(e.target.value as CommercialDimensionalUnit)
                        }
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-2 text-xs text-slate-900"
                      >
                        <option value="un">un (Embalagem / Unidade)</option>
                        <option value="kg">kg (Quilograma)</option>
                        <option value="L">L (Litro)</option>
                      </select>
                    </label>
                  </div>

                  {/* Sinônimos de Gôndola */}
                  <div className="space-y-2">
                    <span className="block text-xs font-medium text-slate-700">
                      Sinônimos de Gôndola (`search_aliases`)
                    </span>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={newAliasDraft}
                        onChange={(e) => setNewAliasDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            const v = newAliasDraft.trim();
                            if (v && !newAliases.includes(v)) {
                              setNewAliases((prev) => [...prev, v]);
                            }
                            setNewAliasDraft('');
                          }
                        }}
                        placeholder="Digite um termo de busca sem marca e pressione Enter..."
                        className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const v = newAliasDraft.trim();
                          if (v && !newAliases.includes(v)) {
                            setNewAliases((prev) => [...prev, v]);
                          }
                          setNewAliasDraft('');
                        }}
                        className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Adicionar
                      </button>
                    </div>
                    {newAliases.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {newAliases.map((alias) => (
                          <span
                            key={alias}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] text-slate-800"
                          >
                            {alias}
                            <button
                              type="button"
                              onClick={() =>
                                setNewAliases((prev) => prev.filter((item) => item !== alias))
                              }
                              className="text-slate-500 hover:text-red-600"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 pt-1">
                    <label className="flex items-center gap-2.5 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newAutoEnrichNetworks}
                        onChange={(e) => setNewAutoEnrichNetworks(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900"
                      />
                      <span className="font-medium">
                        Mapear automaticamente nas redes parceiras ativas após salvar (
                        {networks.length > 0
                          ? networks.map((n) => n.name).join(', ')
                          : 'redes cadastradas'}
                        )
                      </span>
                    </label>

                    <label className="flex items-center gap-2.5 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newNodeActive}
                        onChange={(e) => setNewNodeActive(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-slate-900"
                      />
                      <span className="font-medium">
                        Ativar imediatamente na whitelist oficial da IA (e reativar caso já exista
                        inativo)
                      </span>
                    </label>
                  </div>
                </>
              )}

              {createNodeError && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700"
                >
                  {createNodeError}
                </div>
              )}

              {createNodeSuccess && (
                <div
                  role="status"
                  className="rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800"
                >
                  {createNodeSuccess}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-6 py-3.5">
              <button
                type="button"
                onClick={() => setCreateModalOpen(false)}
                className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Fechar
              </button>
              <div className="flex items-center gap-2">
                {createStep > 1 && (
                  <button
                    type="button"
                    onClick={() => setCreateStep((s) => (s === 3 ? 2 : 1))}
                    className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Voltar
                  </button>
                )}
                {createStep < 3 ? (
                  <button
                    type="button"
                    onClick={() => setCreateStep((s) => (s === 1 ? 2 : 3))}
                    className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
                  >
                    <span>Próxima etapa</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleCreateNode()}
                    disabled={!isSuperAdmin || creatingNode}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{creatingNode ? 'Criando...' : 'Criar, Ativar e Mapear'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
