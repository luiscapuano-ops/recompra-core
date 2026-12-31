import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Barcode,
  Check,
  Code2,
  Copy,
  Download,
  FlaskConical,
  Globe,
  ImageOff,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { parseJsonResponseSafe } from '../../utils/safeApiFetch.ts';
import { exportRowsToMarkdown } from '../../utils/tableExport.ts';

type LookupMode = 'GTIN' | 'TEXT_SEARCH';
type SandboxProvider = 'BLUESOFT_COSMOS' | 'OPEN_FOOD_FACTS';
type EanFilterMode = 'all' | 'with_ean' | 'without_ean';

interface HttpDiagnostics {
  provider: SandboxProvider;
  endpoint: string;
  status: number;
  status_text: string;
  retry_after: string | null;
  rate_limit_remaining: string | null;
  raw_body: string;
  provider_message: string | null;
  diagnosis: string;
}

interface CatalogCandidate {
  id: string;
  gtin: string | null;
  raw_gtin: string | null;
  has_ean: boolean;
  ean_kind: 'valid_gtin' | 'scale_code' | 'none';
  recommended_mode: LookupMode;
  descricao: string;
  categoria_macro: string;
  subcategoria: string;
  produto_generico: string;
  already_tested: boolean;
  tested_count: number;
  last_tested_at: string | null;
}

interface SandboxRecord {
  id: string;
  api_call_id: string;
  provider: SandboxProvider;
  consumes_quota: boolean;
  source_catalog_id: string | null;
  source_description: string;
  lookup_mode: LookupMode;
  input_term: string;
  total_matches: number;
  gtin: string | null;
  http_status: number;
  description: string;
  brand_name: string | null;
  gpc_code: string | null;
  gpc_description: string | null;
  ncm_code: string | null;
  ncm_description: string | null;
  categories?: string | null;
  net_weight: number | string | null;
  gross_weight: number | string | null;
  commercial_unit: string | null;
  avg_price: number | null;
  min_price: number | null;
  max_price: number | null;
  thumbnail: string | null;
  raw_payload: Record<string, unknown>;
  fetched_at: string;
}

interface CandidatesApiResponse {
  ok: boolean;
  candidates: CatalogCandidate[];
  counts: {
    total: number;
    with_ean: number;
    without_ean: number;
    scale_codes: number;
    already_tested: number;
  };
  today_api_calls_count: number;
  daily_quota_limit: number;
  has_server_token: boolean;
  error?: { code?: string; message?: string };
}

interface SandboxItemsApiResponse {
  ok: boolean;
  total: number;
  today_api_calls_count: number;
  daily_quota_limit: number;
  has_server_token: boolean;
  items: SandboxRecord[];
  error?: { code?: string; message?: string };
}

interface ExtractOutcome {
  provider: SandboxProvider;
  source_catalog_id: string | null;
  source_description: string;
  lookup_mode: LookupMode;
  input_term: string;
  http_status: number;
  status_text: string;
  consumes_quota: boolean;
  saved_count: number;
  total_matches: number;
  ok: boolean;
  error_message?: string;
  http_diagnostics?: HttpDiagnostics;
}

interface ExtractApiResponse {
  ok: boolean;
  provider?: SandboxProvider;
  requested_items?: number;
  api_calls_executed?: number;
  quota_calls_consumed?: number;
  saved_records_count?: number;
  today_api_calls_count?: number;
  daily_quota_limit?: number;
  stopped_reason?: string;
  outcomes?: ExtractOutcome[];
  saved_records?: SandboxRecord[];
  error?: { code?: string; message?: string };
}

interface DeleteApiResponse {
  ok: boolean;
  deleted_count?: number;
  today_api_calls_count?: number;
  error?: { code?: string; message?: string };
}

interface FeedbackState {
  tone: 'success' | 'warning' | 'error';
  message: string;
  diagnostics?: HttpDiagnostics;
  inspectRecord?: SandboxRecord;
}

interface BluesoftSandboxTabProps {
  apiToken: string;
  onAuthFailure: (response: Response) => Promise<void> | void;
}

const DAILY_LIMIT_FALLBACK = 25;
const CANDIDATES_PAGE_SIZE = 25;
const QUICK_TEST_GTIN = '7891910000197';
const QUICK_TEST_DESCRIPTION = 'Açúcar Refinado União 1kg (Teste Rápido)';

function formatBrl(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(value);
}

function formatDateBr(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function formatWeightPair(
  netWeight: number | string | null,
  grossWeight: number | string | null,
): string {
  const net = netWeight !== null && netWeight !== '' ? String(netWeight) : '—';
  const gross = grossWeight !== null && grossWeight !== '' ? String(grossWeight) : '—';
  if (net === '—' && gross === '—') return '—';
  return `${net} / ${gross}`;
}

function SafeThumbnail({ src, alt }: { src: string | null; alt: string }) {
  const [failed, setFailed] = useState(false);

  if (!src || failed || !src.startsWith('https://')) {
    return (
      <div
        className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-slate-100 text-slate-400"
        title="Sem foto retornada"
      >
        <ImageOff className="h-4 w-4" aria-hidden="true" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-10 w-10 rounded-lg border border-slate-200 bg-white object-contain p-0.5"
    />
  );
}

export function BluesoftSandboxTab({ apiToken, onAuthFailure }: BluesoftSandboxTabProps) {
  // Provedor ativo: Bluesoft Cosmos (Oficial) vs Open Food Facts (Grátis / Sem Token)
  const [provider, setProvider] = useState<SandboxProvider>('BLUESOFT_COSMOS');

  // Token BLUESOFT_COSMOS_TOKEN gerenciado exclusivamente no backend (sem input no navegador)
  const [hasServerToken, setHasServerToken] = useState<boolean>(false);

  const [todayApiCalls, setTodayApiCalls] = useState<number>(0);
  const [dailyQuotaLimit, setDailyQuotaLimit] = useState<number>(DAILY_LIMIT_FALLBACK);

  // Bloco A — Candidatos de global_products_catalog (somente leitura)
  const [candidates, setCandidates] = useState<CatalogCandidate[]>([]);
  const [counts, setCounts] = useState({
    total: 0,
    with_ean: 0,
    without_ean: 0,
    scale_codes: 0,
    already_tested: 0,
  });
  const [loadingCandidates, setLoadingCandidates] = useState<boolean>(true);
  const [candidateFilter, setCandidateFilter] = useState<EanFilterMode>('all');
  const [candidateSearch, setCandidateSearch] = useState<string>('');
  const [hideAlreadyTested, setHideAlreadyTested] = useState<boolean>(false);
  const [maxResultsPerText, setMaxResultsPerText] = useState<number>(3);
  const [candidatePage, setCandidatePage] = useState<number>(1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  // Bloco B — Resultados salvos em bluesoft_cosmos_sandbox
  const [sandboxItems, setSandboxItems] = useState<SandboxRecord[]>([]);
  const [loadingItems, setLoadingItems] = useState<boolean>(true);
  const [resultFilter, setResultFilter] = useState<EanFilterMode>('all');
  const [resultSearch, setResultSearch] = useState<string>('');

  // Estados de execução e confirmação inline (sem window.alert/window.confirm)
  const [runningExtract, setRunningExtract] = useState<boolean>(false);
  const [runningSingleId, setRunningSingleId] = useState<string | null>(null);
  const [runningQuickTest, setRunningQuickTest] = useState<boolean>(false);
  const [confirmQuotaExceedBatch, setConfirmQuotaExceedBatch] = useState<CatalogCandidate[] | null>(
    null,
  );
  const [confirmClearSandbox, setConfirmClearSandbox] = useState<boolean>(false);
  const [clearingSandbox, setClearingSandbox] = useState<boolean>(false);

  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  // Modal de JSON bruto
  const [jsonModalRecord, setJsonModalRecord] = useState<SandboxRecord | null>(null);
  const [copiedJson, setCopiedJson] = useState<boolean>(false);

  const isBluesoft = provider === 'BLUESOFT_COSMOS';

  const buildHeaders = useCallback(
    (includeJsonContentType = false): Record<string, string> => {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (includeJsonContentType) {
        headers['Content-Type'] = 'application/json';
      }
      const trimmed = apiToken.trim();
      if (trimmed) {
        headers.Authorization = `Bearer ${trimmed}`;
      }
      return headers;
    },
    [apiToken],
  );

  const loadAll = useCallback(async () => {
    setLoadingCandidates(true);
    setLoadingItems(true);

    try {
      const headers = buildHeaders(false);
      const [candRes, itemsRes] = await Promise.all([
        fetch('/api/admin/bluesoft-sandbox/catalog-candidates', { headers }),
        fetch('/api/admin/bluesoft-sandbox/items', { headers }),
      ]);

      if (
        candRes.status === 401 ||
        candRes.status === 403 ||
        itemsRes.status === 401 ||
        itemsRes.status === 403
      ) {
        await onAuthFailure(candRes.status === 401 || candRes.status === 403 ? candRes : itemsRes);
        return;
      }

      const [candParsed, itemsParsed] = await Promise.all([
        parseJsonResponseSafe<CandidatesApiResponse>(
          candRes,
          '/api/admin/bluesoft-sandbox/catalog-candidates',
          'Não foi possível carregar os produtos do catálogo para o Sandbox Bluesoft.',
        ),
        parseJsonResponseSafe<SandboxItemsApiResponse>(
          itemsRes,
          '/api/admin/bluesoft-sandbox/items',
          'Não foi possível carregar os resultados salvos em bluesoft_cosmos_sandbox.',
        ),
      ]);

      if (candParsed.ok && candParsed.data.ok) {
        setCandidates(candParsed.data.candidates ?? []);
        setCounts(
          candParsed.data.counts ?? {
            total: 0,
            with_ean: 0,
            without_ean: 0,
            scale_codes: 0,
            already_tested: 0,
          },
        );
        setTodayApiCalls(candParsed.data.today_api_calls_count ?? 0);
        setDailyQuotaLimit(candParsed.data.daily_quota_limit ?? DAILY_LIMIT_FALLBACK);
        setHasServerToken(Boolean(candParsed.data.has_server_token));
      } else {
        setFeedback({
          tone: 'error',
          message: candParsed.ok
            ? (candParsed.data.error?.message ?? 'Erro ao carregar candidatos do catálogo.')
            : candParsed.errorMessage,
        });
      }

      if (itemsParsed.ok && itemsParsed.data.ok) {
        setSandboxItems(itemsParsed.data.items ?? []);
        setTodayApiCalls(itemsParsed.data.today_api_calls_count ?? 0);
        setDailyQuotaLimit(itemsParsed.data.daily_quota_limit ?? DAILY_LIMIT_FALLBACK);
        setHasServerToken(Boolean(itemsParsed.data.has_server_token));
      } else if (candParsed.ok) {
        setFeedback({
          tone: 'error',
          message: itemsParsed.ok
            ? (itemsParsed.data.error?.message ?? 'Erro ao carregar resultados do Sandbox.')
            : itemsParsed.errorMessage,
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Falha de comunicação ao carregar o Sandbox Bluesoft.',
      });
    } finally {
      setLoadingCandidates(false);
      setLoadingItems(false);
    }
  }, [buildHeaders, onAuthFailure]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Fechar modal com Escape
  useEffect(() => {
    if (!jsonModalRecord) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setJsonModalRecord(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [jsonModalRecord]);

  useEffect(() => {
    setCandidatePage(1);
  }, [candidateFilter, candidateSearch, hideAlreadyTested]);

  const filteredCandidates = useMemo(() => {
    const query = candidateSearch.trim().toLowerCase();
    return candidates.filter((c) => {
      if (candidateFilter === 'with_ean' && !c.has_ean) return false;
      if (candidateFilter === 'without_ean' && c.has_ean) return false;
      if (hideAlreadyTested && c.already_tested) return false;
      if (!query) return true;
      return (
        c.descricao.toLowerCase().includes(query) ||
        (c.gtin ?? '').toLowerCase().includes(query) ||
        (c.raw_gtin ?? '').toLowerCase().includes(query) ||
        c.categoria_macro.toLowerCase().includes(query) ||
        c.subcategoria.toLowerCase().includes(query)
      );
    });
  }, [candidates, candidateFilter, candidateSearch, hideAlreadyTested]);

  const totalCandidatePages = Math.max(
    1,
    Math.ceil(filteredCandidates.length / CANDIDATES_PAGE_SIZE),
  );
  const safeCandidatePage = Math.min(candidatePage, totalCandidatePages);
  const paginatedCandidates = useMemo(() => {
    const start = (safeCandidatePage - 1) * CANDIDATES_PAGE_SIZE;
    return filteredCandidates.slice(start, start + CANDIDATES_PAGE_SIZE);
  }, [filteredCandidates, safeCandidatePage]);

  const selectedCandidates = useMemo(
    () => candidates.filter((c) => selectedIds.has(c.id)),
    [candidates, selectedIds],
  );

  const filteredSandboxItems = useMemo(() => {
    const query = resultSearch.trim().toLowerCase();
    return sandboxItems.filter((item) => {
      if (resultFilter === 'with_ean' && item.lookup_mode !== 'GTIN') return false;
      if (resultFilter === 'without_ean' && item.lookup_mode !== 'TEXT_SEARCH') return false;
      if (!query) return true;
      return (
        item.source_description.toLowerCase().includes(query) ||
        item.description.toLowerCase().includes(query) ||
        item.input_term.toLowerCase().includes(query) ||
        (item.gtin ?? '').toLowerCase().includes(query) ||
        (item.brand_name ?? '').toLowerCase().includes(query) ||
        (item.ncm_code ?? '').toLowerCase().includes(query) ||
        (item.gpc_code ?? '').toLowerCase().includes(query) ||
        (item.gpc_description ?? '').toLowerCase().includes(query)
      );
    });
  }, [sandboxItems, resultFilter, resultSearch]);

  const sandboxCounts = useMemo(() => {
    let withEan = 0;
    let withoutEan = 0;
    for (const item of sandboxItems) {
      if (item.lookup_mode === 'GTIN') withEan += 1;
      else withoutEan += 1;
    }
    return { total: sandboxItems.length, withEan, withoutEan };
  }, [sandboxItems]);

  const hasAnyCosmosToken = hasServerToken;
  const remainingCredits = Math.max(0, dailyQuotaLimit - todayApiCalls);
  const quotaPercent = Math.min(
    100,
    Math.round((todayApiCalls / Math.max(1, dailyQuotaLimit)) * 100),
  );
  const projectedAfterSelection = todayApiCalls + selectedCandidates.length;
  const willExceedSelectionQuota =
    isBluesoft && selectedCandidates.length > 0 && projectedAfterSelection > dailyQuotaLimit;

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectVisiblePage = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const c of paginatedCandidates) {
        if (next.size >= dailyQuotaLimit) break;
        next.add(c.id);
      }
      return next;
    });
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
    setConfirmQuotaExceedBatch(null);
  };

  const dispatchExtractRequest = useCallback(
    async (
      itemsPayload: Array<{
        catalogId?: string;
        gtin?: string;
        description: string;
        mode: LookupMode;
      }>,
      opts?: { singleRowId?: string; quickTest?: boolean; clearSelectionIds?: string[] },
    ) => {
      if (itemsPayload.length === 0) return;

      if (provider === 'BLUESOFT_COSMOS' && !hasAnyCosmosToken) {
        setFeedback({
          tone: 'error',
          message:
            'Informe o token X-Cosmos-Token no campo acima (ou alterne para Open Food Facts gratuito) antes de consultar.',
        });
        return;
      }

      if (itemsPayload.length > 25) {
        setFeedback({
          tone: 'warning',
          message: 'Selecione no máximo 25 produtos por lote.',
        });
        return;
      }

      setRunningExtract(true);
      setRunningSingleId(opts?.singleRowId ?? null);
      setRunningQuickTest(Boolean(opts?.quickTest));
      setConfirmQuotaExceedBatch(null);
      setFeedback(null);

      try {
        const body = {
          provider,
          items: itemsPayload,
          maxResultsPerText,
        };

        const res = await fetch('/api/admin/bluesoft-sandbox/extract', {
          method: 'POST',
          headers: buildHeaders(true),
          body: JSON.stringify(body),
        });

        if (res.status === 401 || res.status === 403) {
          await onAuthFailure(res);
          return;
        }

        const parsed = await parseJsonResponseSafe<ExtractApiResponse>(
          res,
          '/api/admin/bluesoft-sandbox/extract',
          'Erro ao consultar a API externa pelo backend do Sandbox.',
        );

        if (!parsed.ok) {
          setFeedback({ tone: 'error', message: parsed.errorMessage });
          return;
        }

        const data = parsed.data;
        if (data.error?.message) {
          setFeedback({ tone: 'error', message: data.error.message });
          return;
        }

        if (typeof data.today_api_calls_count === 'number') {
          setTodayApiCalls(data.today_api_calls_count);
        }

        const outcomes = data.outcomes ?? [];
        const firstErrorOutcome = outcomes.find((o) => !o.ok);
        const firstSavedRecord = data.saved_records?.[0];
        const providerLabel =
          provider === 'OPEN_FOOD_FACTS' ? 'Open Food Facts' : 'Bluesoft Cosmos';
        const executed = data.api_calls_executed ?? 0;
        const saved = data.saved_records_count ?? 0;
        const consumed = data.quota_calls_consumed ?? 0;

        if (data.stopped_reason || firstErrorOutcome) {
          setFeedback({
            tone: firstErrorOutcome && firstErrorOutcome.http_status === 404 ? 'warning' : 'error',
            message:
              data.stopped_reason ??
              firstErrorOutcome?.error_message ??
              `A consulta na ${providerLabel} retornou HTTP ${firstErrorOutcome?.http_status ?? 'erro'}.`,
            diagnostics: firstErrorOutcome?.http_diagnostics,
            inspectRecord: firstSavedRecord,
          });
        } else {
          const quotaText =
            provider === 'OPEN_FOOD_FACTS'
              ? 'sem consumo de cota Bluesoft'
              : `${consumed} crédito(s) contabilizado(s) na cota diária`;
          setFeedback({
            tone: 'success',
            message: `${providerLabel}: ${executed} consulta(s) executada(s), ${saved} registro(s) salvo(s) em bluesoft_cosmos_sandbox (${quotaText}).`,
            inspectRecord: firstSavedRecord,
          });
        }

        if (opts?.clearSelectionIds && opts.clearSelectionIds.length > 0) {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of opts.clearSelectionIds!) next.delete(id);
            return next;
          });
        }

        await loadAll();
      } catch (err) {
        setFeedback({
          tone: 'error',
          message:
            err instanceof Error ? err.message : 'Falha de rede ao executar consulta no Sandbox.',
        });
      } finally {
        setRunningExtract(false);
        setRunningSingleId(null);
        setRunningQuickTest(false);
      }
    },
    [buildHeaders, hasAnyCosmosToken, loadAll, maxResultsPerText, onAuthFailure, provider],
  );

  const executeExtraction = useCallback(
    async (targetCandidates: CatalogCandidate[], singleRowId?: string) => {
      await dispatchExtractRequest(
        targetCandidates.map((c) => ({
          catalogId: c.id,
          gtin: c.gtin ?? undefined,
          description: c.descricao,
          mode: c.recommended_mode,
        })),
        {
          singleRowId,
          clearSelectionIds: targetCandidates.map((c) => c.id),
        },
      );
    },
    [dispatchExtractRequest],
  );

  const handleQuickTestUniao = () => {
    void dispatchExtractRequest(
      [
        {
          gtin: QUICK_TEST_GTIN,
          description: QUICK_TEST_DESCRIPTION,
          mode: 'GTIN',
        },
      ],
      { quickTest: true },
    );
  };

  const requestExtractionWithQuotaGuard = (
    targetCandidates: CatalogCandidate[],
    singleRowId?: string,
  ) => {
    if (targetCandidates.length === 0) return;
    if (isBluesoft && todayApiCalls + targetCandidates.length > dailyQuotaLimit) {
      setConfirmQuotaExceedBatch(targetCandidates);
      return;
    }
    void executeExtraction(targetCandidates, singleRowId);
  };

  const handleClearSandboxConfirmed = async () => {
    setClearingSandbox(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/bluesoft-sandbox/items', {
        method: 'DELETE',
        headers: buildHeaders(false),
      });
      if (res.status === 401 || res.status === 403) {
        await onAuthFailure(res);
        return;
      }
      const parsed = await parseJsonResponseSafe<DeleteApiResponse>(
        res,
        '/api/admin/bluesoft-sandbox/items',
        'Não foi possível limpar a coleção bluesoft_cosmos_sandbox.',
      );
      if (!parsed.ok || !parsed.data.ok) {
        setFeedback({
          tone: 'error',
          message: parsed.ok
            ? (parsed.data.error?.message ?? 'Erro ao limpar bluesoft_cosmos_sandbox.')
            : parsed.errorMessage,
        });
        return;
      }

      setConfirmClearSandbox(false);
      setFeedback({
        tone: 'success',
        message: `Tabela Sandbox limpa: ${parsed.data.deleted_count ?? 0} documento(s) removido(s) exclusivamente de bluesoft_cosmos_sandbox.`,
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Falha de comunicação ao limpar a coleção Sandbox.',
      });
    } finally {
      setClearingSandbox(false);
    }
  };

  const handleExportMarkdown = () => {
    const rows = filteredSandboxItems.map((item) => ({
      Provedor: item.provider === 'OPEN_FOOD_FACTS' ? 'Open Food Facts' : 'Bluesoft Cosmos',
      Modo: item.lookup_mode === 'GTIN' ? 'Com EAN (GTIN)' : 'Sem EAN (TEXT_SEARCH)',
      'Descrição no Nosso Catálogo': item.source_description,
      'Termo/EAN Consultado': item.input_term,
      'Total Matches': item.total_matches,
      'GTIN Retornado': item.gtin ?? '',
      'Descrição Oficial': item.description,
      Marca: item.brand_name ?? '',
      'Peso Líquido': item.net_weight ?? '',
      'Peso Bruto': item.gross_weight ?? '',
      'Unidade Comercial': item.commercial_unit ?? '',
      'NCM Código': item.ncm_code ?? '',
      'NCM Descrição': item.ncm_description ?? '',
      'GPC Código': item.gpc_code ?? '',
      'GPC / Categorias': item.gpc_description ?? item.categories ?? '',
      'Preço Médio': item.avg_price !== null ? formatBrl(item.avg_price) : '',
      'Preço Mín.': item.min_price !== null ? formatBrl(item.min_price) : '',
      'Preço Máx.': item.max_price !== null ? formatBrl(item.max_price) : '',
      'Status HTTP': item.http_status,
      Data: formatDateBr(item.fetched_at),
      'ID Origem Catálogo': item.source_catalog_id ?? '',
    }));

    const md = exportRowsToMarkdown({
      collectionName: 'bluesoft_cosmos_sandbox',
      rows,
      columns: [
        'Provedor',
        'Modo',
        'Descrição no Nosso Catálogo',
        'Termo/EAN Consultado',
        'Total Matches',
        'GTIN Retornado',
        'Descrição Oficial',
        'Marca',
        'Peso Líquido',
        'Peso Bruto',
        'Unidade Comercial',
        'NCM Código',
        'NCM Descrição',
        'GPC Código',
        'GPC / Categorias',
        'Preço Médio',
        'Preço Mín.',
        'Preço Máx.',
        'Status HTTP',
        'Data',
        'ID Origem Catálogo',
      ],
    });

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bluesoft_cosmos_sandbox_${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleCopyJson = async () => {
    if (!jsonModalRecord) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(jsonModalRecord.raw_payload, null, 2));
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // Clipboard indisponível no contexto
    }
  };

  return (
    <div className="space-y-6">
      {/* Banner de Isolamento + Seletor de Provedor + Teste Rápido + Token + Cota */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-emerald-200/80 bg-emerald-50/70 px-5 py-3">
          <div className="flex items-center gap-2.5 text-emerald-950">
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
            <p className="text-xs font-semibold">
              Sandbox isolado — nenhuma consulta desta aba altera o Catálogo ou a Taxonomia Mestre
            </p>
          </div>
          <span className="font-mono text-[11px] text-emerald-800">
            Coleção destino: bluesoft_cosmos_sandbox
          </span>
        </div>

        {/* Barra superior: Seletor de Provedor + Botão Teste Rápido 1 EAN */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/70 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs font-semibold text-slate-700">Provedor de Consulta:</span>
            <div className="inline-flex rounded-lg bg-slate-200/80 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  setProvider('BLUESOFT_COSMOS');
                  setConfirmQuotaExceedBatch(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  provider === 'BLUESOFT_COSMOS'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Bluesoft Cosmos (Oficial)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setProvider('OPEN_FOOD_FACTS');
                  setConfirmQuotaExceedBatch(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  provider === 'OPEN_FOOD_FACTS'
                    ? 'bg-white text-emerald-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Open Food Facts (Grátis / Sem Token)</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={handleQuickTestUniao}
            disabled={runningExtract}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {runningQuickTest ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Zap className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Testar 1 EAN (Açúcar União - 7891910000197)</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-5 p-5 lg:grid-cols-12 lg:items-end">
          {/* Descrição do provedor + X-Cosmos-Token */}
          <div className="space-y-3 lg:col-span-7">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-slate-900">
                {isBluesoft
                  ? 'Sandbox Bluesoft Cosmos (API Oficial .json)'
                  : 'Sandbox Open Food Facts (Fonte Gratuita Paralela)'}
              </h2>
              <p className="mt-1 text-xs text-slate-600">
                {isBluesoft ? (
                  <>
                    Todas as chamadas passam exclusivamente pelo backend em{' '}
                    <span className="font-mono text-[11px] text-slate-800">
                      https://cosmos.bluesoft.com.br/api/gtins/&#123;gtin&#125;.json
                    </span>{' '}
                    e{' '}
                    <span className="font-mono text-[11px] text-slate-800">
                      /products.json?query=...
                    </span>
                    .
                  </>
                ) : (
                  <>
                    Consulta gratuita via backend em{' '}
                    <span className="font-mono text-[11px] text-slate-800">
                      world.openfoodfacts.org/api/v2/product/&#123;gtin&#125;.json
                    </span>{' '}
                    e{' '}
                    <span className="font-mono text-[11px] text-slate-800">
                      br.openfoodfacts.org/cgi/search.pl
                    </span>{' '}
                    — sem token e sem consumir a cota diária da Bluesoft.
                  </>
                )}
              </p>
            </div>

            {isBluesoft ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700">
                  <KeyRound className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                  <span>
                    Autenticação Bluesoft gerenciada exclusivamente no servidor via{' '}
                    <code className="font-mono text-[11px] text-slate-900">BLUESOFT_COSMOS_TOKEN</code>.
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      hasServerToken
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {hasServerToken ? 'Token ativo no servidor' : 'Token ausente no ambiente'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  disabled={loadingCandidates || loadingItems}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${loadingCandidates || loadingItems ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Atualizar</span>
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3.5 py-2.5">
                <p className="text-xs text-emerald-950">
                  <strong>Open Food Facts ativo:</strong> nenhum token é necessário e as consultas
                  não descontam da franquia de 25/dia da Bluesoft Cosmos.
                </p>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  disabled={loadingCandidates || loadingItems}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-900 hover:bg-emerald-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${loadingCandidates || loadingItems ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Atualizar</span>
                </button>
              </div>
            )}
          </div>

          {/* Indicador proeminente de Cota Diária Bluesoft (X / 25) */}
          <div className="lg:col-span-5">
            <div
              className={`rounded-xl border p-4 ${
                !isBluesoft
                  ? 'border-emerald-200 bg-emerald-50/50'
                  : todayApiCalls >= dailyQuotaLimit
                    ? 'border-red-200 bg-red-50/70'
                    : todayApiCalls >= 20
                      ? 'border-amber-200 bg-amber-50/70'
                      : 'border-slate-200 bg-slate-50/80'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">
                  Consultas API hoje (Bluesoft)
                </span>
                <span
                  className={`font-mono text-lg font-bold tabular-nums ${
                    todayApiCalls >= dailyQuotaLimit
                      ? 'text-red-700'
                      : todayApiCalls >= 20
                        ? 'text-amber-800'
                        : 'text-slate-900'
                  }`}
                >
                  {todayApiCalls} / {dailyQuotaLimit}
                </span>
              </div>

              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className={`h-full transition-all duration-300 ${
                    todayApiCalls >= dailyQuotaLimit
                      ? 'bg-red-600'
                      : todayApiCalls >= 20
                        ? 'bg-amber-500'
                        : 'bg-slate-900'
                  }`}
                  style={{ width: `${quotaPercent}%` }}
                />
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                <span>
                  Restantes Bluesoft:{' '}
                  <strong className="font-mono tabular-nums text-slate-900">
                    {remainingCredits}
                  </strong>{' '}
                  crédito(s)
                </span>
                <span>Erros 401/403/415 e Open Food Facts não consomem cota</span>
              </div>

              {isBluesoft && (todayApiCalls >= 20 || willExceedSelectionQuota) && (
                <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-amber-300/80 bg-white/90 px-2.5 py-2 text-[11px] text-amber-900">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>
                    {todayApiCalls >= dailyQuotaLimit
                      ? 'Limite diário gratuito de 25 consultas Bluesoft já atingido hoje. Você pode alternar para Open Food Facts (Grátis).'
                      : willExceedSelectionQuota
                        ? `A seleção atual (${selectedCandidates.length} créditos) levará o uso Bluesoft para ${projectedAfterSelection} / ${dailyQuotaLimit}, excedendo o plano gratuito.`
                        : 'Atenção: você está próximo do limite gratuito de 25 consultas/dia da Bluesoft.'}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Banner de retorno + Diagnóstico Completo de Erro HTTP */}
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border px-4 py-3.5 text-xs ${
            feedback.tone === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
              : feedback.tone === 'warning'
                ? 'border-amber-200 bg-amber-50 text-amber-950'
                : 'border-red-200 bg-red-50 text-red-900'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5 min-w-0 flex-1">
              <p className="font-semibold break-words">{feedback.message}</p>

              {feedback.diagnostics && (
                <div className="mt-2 rounded-lg border border-current/15 bg-white/80 p-3 font-mono text-[11px] text-slate-800 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      <strong>Status:</strong> {feedback.diagnostics.status}{' '}
                      {feedback.diagnostics.status_text}
                    </span>
                    {feedback.diagnostics.rate_limit_remaining !== null && (
                      <span>
                        <strong>X-RateLimit-Remaining:</strong>{' '}
                        {feedback.diagnostics.rate_limit_remaining}
                      </span>
                    )}
                    {feedback.diagnostics.retry_after !== null && (
                      <span>
                        <strong>Retry-After:</strong> {feedback.diagnostics.retry_after}
                      </span>
                    )}
                  </div>
                  <p className="truncate text-slate-600" title={feedback.diagnostics.endpoint}>
                    <strong>Endpoint:</strong> {feedback.diagnostics.endpoint}
                  </p>
                  {feedback.diagnostics.raw_body && (
                    <p className="break-all text-slate-700">
                      <strong>Corpo retornado:</strong> {feedback.diagnostics.raw_body.slice(0, 500)}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {feedback.inspectRecord && (
                <button
                  type="button"
                  onClick={() => {
                    setCopiedJson(false);
                    setJsonModalRecord(feedback.inspectRecord!);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-current/25 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-900 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                >
                  <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Ver JSON Bruto</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="rounded p-1 text-current opacity-70 hover:opacity-100 cursor-pointer"
                aria-label="Fechar aviso"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmação inline quando o lote Bluesoft exceder 25 créditos/dia */}
      {confirmQuotaExceedBatch && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-5 py-3.5"
        >
          <div className="flex items-start gap-2.5 text-xs text-amber-950">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <p className="font-semibold">
                Esta execução ultrapassa o limite gratuito de {dailyQuotaLimit} consultas/dia da
                Bluesoft
              </p>
              <p className="mt-0.5 text-amber-900">
                Uso atual: <span className="font-mono font-semibold">{todayApiCalls}</span> +{' '}
                <span className="font-mono font-semibold">{confirmQuotaExceedBatch.length}</span>{' '}
                nova(s) consulta(s) ={' '}
                <span className="font-mono font-semibold">
                  {todayApiCalls + confirmQuotaExceedBatch.length} / {dailyQuotaLimit}
                </span>
                . A execução interromperá automaticamente caso a API retorne HTTP 429.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmQuotaExceedBatch(null)}
              className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => void executeExtraction(confirmQuotaExceedBatch)}
              disabled={runningExtract}
              className="rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50 cursor-pointer"
            >
              Continuar mesmo assim
            </button>
          </div>
        </div>
      )}

      {/* BLOCO A — Selecionar Produtos do Nosso Catálogo (global_products_catalog) */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Bloco A — Selecionar Produtos do Nosso Catálogo{' '}
              <span className="font-mono text-xs font-normal text-slate-500">
                (global_products_catalog · somente leitura)
              </span>
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              {isBluesoft ? (
                <>
                  Itens com EAN válido (8–14 dígitos, exceto balança prefixo 2) usam{' '}
                  <span className="font-mono">/gtins/&#123;gtin&#125;.json</span>; itens sem EAN
                  usam <span className="font-mono">/products.json?query=...</span>.
                </>
              ) : (
                <>
                  Consultando via <strong>Open Food Facts (Grátis)</strong>: EAN válido usa{' '}
                  <span className="font-mono">/api/v2/product/&#123;gtin&#125;.json</span> e itens
                  sem EAN usam <span className="font-mono">br.openfoodfacts.org/cgi/search.pl</span>
                  .
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <span>Máx. resultados texto:</span>
              <select
                value={maxResultsPerText}
                onChange={(e) => setMaxResultsPerText(Number(e.target.value))}
                className="bg-transparent font-mono font-semibold text-slate-900 focus:outline-none cursor-pointer"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              disabled={selectedCandidates.length === 0 || runningExtract}
              onClick={() => requestExtractionWithQuotaGuard(selectedCandidates)}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {runningExtract && !runningSingleId && !runningQuickTest ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {isBluesoft
                  ? `Consultar Selecionados (${selectedCandidates.length} ${selectedCandidates.length === 1 ? 'crédito' : 'créditos'})`
                  : `Consultar Selecionados (${selectedCandidates.length} · Grátis)`}
              </span>
            </button>
          </div>
        </div>

        {/* Barra de filtros do Bloco A */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex rounded-lg bg-slate-200/70 p-0.5 text-xs">
              {(
                [
                  { id: 'all', label: 'Todos', count: counts.total },
                  { id: 'with_ean', label: 'Com EAN', count: counts.with_ean },
                  { id: 'without_ean', label: 'Sem EAN', count: counts.without_ean },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCandidateFilter(opt.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    candidateFilter === opt.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <span>{opt.label}</span>
                  <span className="font-mono text-[11px] font-normal tabular-nums text-slate-500">
                    {opt.count}
                  </span>
                </button>
              ))}
            </div>

            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={hideAlreadyTested}
                onChange={(e) => setHideAlreadyTested(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Ocultar já testados ({counts.already_tested})</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={candidateSearch}
                onChange={(e) => setCandidateSearch(e.target.value)}
                placeholder="Buscar por nome, GTIN ou categoria..."
                className="w-64 rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>

            <button
              type="button"
              onClick={handleSelectVisiblePage}
              disabled={paginatedCandidates.length === 0}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Selecionar página
            </button>
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={handleClearSelection}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Limpar seleção
              </button>
            )}
          </div>
        </div>

        {/* Tabela Bloco A */}
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="w-10 px-4 py-2.5">Sel.</th>
                <th className="px-3 py-2.5">Modo</th>
                <th className="px-3 py-2.5">GTIN</th>
                <th className="px-3 py-2.5">Descrição Atual no Catálogo</th>
                <th className="px-3 py-2.5">Categoria Atual</th>
                <th className="px-3 py-2.5">Status Sandbox</th>
                <th className="px-4 py-2.5 text-right">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {loadingCandidates ? (
                <tr>
                  <td colSpan={7} className="px-5 py-10 text-center text-slate-500">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Carregando produtos do global_products_catalog...
                    </span>
                  </td>
                </tr>
              ) : paginatedCandidates.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-5 py-10 text-center text-slate-500">
                    Nenhum produto encontrado com os filtros aplicados.
                  </td>
                </tr>
              ) : (
                paginatedCandidates.map((cand) => {
                  const isSelected = selectedIds.has(cand.id);
                  const isRunningThis = runningExtract && runningSingleId === cand.id;
                  return (
                    <tr
                      key={cand.id}
                      className={`transition-colors ${
                        isSelected ? 'bg-slate-50/90' : 'hover:bg-slate-50/50'
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectId(cand.id)}
                          aria-label={`Selecionar ${cand.descricao}`}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900 cursor-pointer"
                        />
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex flex-col gap-0.5">
                          <span
                            className={`inline-flex w-fit items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold ${
                              cand.has_ean
                                ? 'bg-slate-900 text-white'
                                : 'bg-slate-100 text-slate-700 border border-slate-200'
                            }`}
                          >
                            {cand.has_ean ? (
                              <>
                                <Barcode className="h-3 w-3" aria-hidden="true" />
                                Com EAN
                              </>
                            ) : (
                              'Sem EAN'
                            )}
                          </span>
                          {cand.ean_kind === 'scale_code' && (
                            <span className="text-[10px] text-amber-700">
                              Balança (prefixo 2) → texto
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] tabular-nums text-slate-700 whitespace-nowrap">
                        {cand.gtin ?? (
                          <span className="text-slate-400">
                            {cand.raw_gtin ? `${cand.raw_gtin} (ign.)` : 'SEM GTIN'}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 max-w-md">
                        <p className="font-medium text-slate-900 truncate" title={cand.descricao}>
                          {cand.descricao}
                        </p>
                        <p className="font-mono text-[10px] text-slate-400 truncate">{cand.id}</p>
                      </td>
                      <td className="px-3 py-2.5 text-slate-600">
                        <div className="flex flex-col">
                          <span className="font-medium text-slate-800">
                            {cand.categoria_macro || '—'}
                          </span>
                          <span className="text-[11px] text-slate-500">
                            {[cand.subcategoria, cand.produto_generico]
                              .filter(Boolean)
                              .join(' · ') || '—'}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {cand.already_tested ? (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                            <Check className="h-3 w-3" aria-hidden="true" />
                            Já testado ({cand.tested_count})
                          </span>
                        ) : (
                          <span className="text-[11px] text-slate-400">Não testado</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={runningExtract}
                          onClick={() => requestExtractionWithQuotaGuard([cand], cand.id)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-800 hover:border-slate-900 hover:bg-slate-900 hover:text-white disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {isRunningThis ? (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          ) : (
                            <Play className="h-3 w-3" aria-hidden="true" />
                          )}
                          <span>{isBluesoft ? 'Consultar (1 crédito)' : 'Consultar (Grátis)'}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Paginação do Bloco A */}
        {filteredCandidates.length > CANDIDATES_PAGE_SIZE && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50/50 px-5 py-2.5 text-xs text-slate-600">
            <span className="tabular-nums">
              Exibindo {(safeCandidatePage - 1) * CANDIDATES_PAGE_SIZE + 1}–
              {Math.min(safeCandidatePage * CANDIDATES_PAGE_SIZE, filteredCandidates.length)} de{' '}
              {filteredCandidates.length} produto(s)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safeCandidatePage <= 1}
                onClick={() => setCandidatePage((p) => Math.max(1, p - 1))}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              >
                Anterior
              </button>
              <span className="font-mono text-[11px] tabular-nums">
                {safeCandidatePage} / {totalCandidatePages}
              </span>
              <button
                type="button"
                disabled={safeCandidatePage >= totalCandidatePages}
                onClick={() => setCandidatePage((p) => Math.min(totalCandidatePages, p + 1))}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              >
                Próxima
              </button>
            </div>
          </div>
        )}
      </section>

      {/* BLOCO B — Tabela Nova de Dados Retornados (bluesoft_cosmos_sandbox) */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Bloco B — Tabela Nova de Dados Retornados{' '}
              <span className="font-mono text-xs font-normal text-slate-500">
                (bluesoft_cosmos_sandbox)
              </span>
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Comparação lado a lado entre o nosso catálogo e os retornos da Bluesoft Cosmos e do
              Open Food Facts (foto, marca, pesos, NCM, GPC/categorias, preços e JSON bruto).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportMarkdown}
              disabled={filteredSandboxItems.length === 0}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Exportar Tabela (.md)</span>
            </button>

            {!confirmClearSandbox ? (
              <button
                type="button"
                onClick={() => setConfirmClearSandbox(true)}
                disabled={sandboxItems.length === 0 || clearingSandbox}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Limpar Tabela Sandbox</span>
              </button>
            ) : (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-2.5 py-1 text-xs">
                <span className="font-semibold text-red-900">
                  Apagar {sandboxItems.length} doc(s) só do Sandbox?
                </span>
                <button
                  type="button"
                  onClick={() => void handleClearSandboxConfirmed()}
                  disabled={clearingSandbox}
                  className="rounded bg-red-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-red-800 disabled:opacity-50 cursor-pointer"
                >
                  {clearingSandbox ? 'Limpando...' : 'Confirmar'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearSandbox(false)}
                  disabled={clearingSandbox}
                  className="rounded border border-red-200 bg-white px-2 py-1 text-[11px] font-semibold text-red-800 hover:bg-red-100 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Filtros Bloco B */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/60 px-5 py-3">
          <div className="inline-flex rounded-lg bg-slate-200/70 p-0.5 text-xs">
            {(
              [
                { id: 'all', label: 'Todos', count: sandboxCounts.total },
                { id: 'with_ean', label: 'Com EAN', count: sandboxCounts.withEan },
                { id: 'without_ean', label: 'Sem EAN', count: sandboxCounts.withoutEan },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setResultFilter(opt.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  resultFilter === opt.id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>{opt.label}</span>
                <span className="font-mono text-[11px] font-normal tabular-nums text-slate-500">
                  {opt.count}
                </span>
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={resultSearch}
              onChange={(e) => setResultSearch(e.target.value)}
              placeholder="Filtrar retornos (descrição, marca, NCM, GPC)..."
              className="w-72 rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
            />
          </div>
        </div>

        {/* Tabela comparativa Bloco B */}
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2.5">Fonte / Modo</th>
                <th className="px-3 py-2.5">Descrição no Nosso Catálogo</th>
                <th className="px-3 py-2.5">Termo / EAN Consultado</th>
                <th className="px-3 py-2.5">Foto</th>
                <th className="px-3 py-2.5">Descrição Oficial</th>
                <th className="px-3 py-2.5">Marca</th>
                <th className="px-3 py-2.5">Peso Líq. / Bruto</th>
                <th className="px-3 py-2.5">NCM</th>
                <th className="px-3 py-2.5">GPC / Categorias</th>
                <th className="px-3 py-2.5">Preço Médio</th>
                <th className="px-3 py-2.5">HTTP</th>
                <th className="px-3 py-2.5">Data</th>
                <th className="px-3 py-2.5 text-right">JSON</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {loadingItems ? (
                <tr>
                  <td colSpan={13} className="px-5 py-10 text-center text-slate-500">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Carregando resultados salvos em bluesoft_cosmos_sandbox...
                    </span>
                  </td>
                </tr>
              ) : filteredSandboxItems.length === 0 ? (
                <tr>
                  <td colSpan={13} className="px-5 py-10 text-center text-slate-500">
                    Nenhum retorno salvo ainda em{' '}
                    <span className="font-mono">bluesoft_cosmos_sandbox</span>. Use o botão de teste
                    rápido acima ou selecione produtos no Bloco A.
                  </td>
                </tr>
              ) : (
                filteredSandboxItems.map((rec) => {
                  const statusOk = rec.http_status >= 200 && rec.http_status < 300;
                  const statusWarn = rec.http_status === 404 || rec.http_status === 429;
                  const isOff = rec.provider === 'OPEN_FOOD_FACTS';
                  const gpcOrCategories = rec.gpc_description ?? rec.categories ?? null;

                  return (
                    <tr key={rec.id} className="align-top hover:bg-slate-50/60">
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <span
                            className={`inline-flex w-fit rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              isOff
                                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                : 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                            }`}
                          >
                            {isOff ? 'Open Food Facts' : 'Bluesoft Cosmos'}
                          </span>
                          <span
                            className={`inline-flex w-fit rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              rec.lookup_mode === 'GTIN'
                                ? 'bg-slate-900 text-white'
                                : 'border border-slate-200 bg-slate-100 text-slate-700'
                            }`}
                          >
                            {rec.lookup_mode === 'GTIN' ? 'Com EAN' : 'Sem EAN'}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-3 max-w-[200px]">
                        <p
                          className="font-medium text-slate-900 line-clamp-2"
                          title={rec.source_description}
                        >
                          {rec.source_description}
                        </p>
                        {rec.source_catalog_id && (
                          <p className="mt-0.5 font-mono text-[10px] text-slate-400 truncate">
                            {rec.source_catalog_id}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 max-w-[180px]">
                        <p className="font-mono text-[11px] text-slate-800 break-all">
                          {rec.input_term}
                        </p>
                        {rec.lookup_mode === 'TEXT_SEARCH' && (
                          <p className="mt-0.5 text-[10px] text-slate-500 tabular-nums">
                            {rec.total_matches} match(es) na API
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <SafeThumbnail src={rec.thumbnail} alt={rec.description} />
                      </td>
                      <td className="px-3 py-3 max-w-[240px]">
                        <p
                          className="font-medium text-slate-900 line-clamp-2"
                          title={rec.description}
                        >
                          {rec.description}
                        </p>
                        {rec.gtin && (
                          <p className="mt-0.5 font-mono text-[10px] text-slate-500 tabular-nums">
                            GTIN: {rec.gtin}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap text-slate-700">
                        {rec.brand_name ?? <span className="text-slate-400">—</span>}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <p className="font-mono text-[11px] tabular-nums text-slate-800">
                          {formatWeightPair(rec.net_weight, rec.gross_weight)}
                        </p>
                        {rec.commercial_unit && (
                          <p className="mt-0.5 text-[10px] text-slate-500 max-w-[130px] truncate" title={rec.commercial_unit}>
                            {rec.commercial_unit}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 max-w-[180px]">
                        {rec.ncm_code ? (
                          <>
                            <p className="font-mono text-[11px] font-semibold tabular-nums text-slate-900">
                              {rec.ncm_code}
                            </p>
                            {rec.ncm_description && (
                              <p
                                className="mt-0.5 text-[10px] text-slate-500 line-clamp-2"
                                title={rec.ncm_description}
                              >
                                {rec.ncm_description}
                              </p>
                            )}
                          </>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-3 max-w-[200px]">
                        {rec.gpc_code || gpcOrCategories ? (
                          <>
                            {rec.gpc_code && (
                              <p className="font-mono text-[11px] font-semibold tabular-nums text-slate-900">
                                {rec.gpc_code}
                              </p>
                            )}
                            {gpcOrCategories && (
                              <p
                                className="mt-0.5 text-[10px] text-slate-600 line-clamp-2"
                                title={gpcOrCategories}
                              >
                                {gpcOrCategories}
                              </p>
                            )}
                          </>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <p className="font-mono text-[11px] font-semibold tabular-nums text-slate-900">
                          {formatBrl(rec.avg_price)}
                        </p>
                        {(rec.min_price !== null || rec.max_price !== null) && (
                          <p className="mt-0.5 font-mono text-[10px] tabular-nums text-slate-500">
                            {formatBrl(rec.min_price)} – {formatBrl(rec.max_price)}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="flex flex-col gap-0.5">
                          <span
                            className={`inline-flex w-fit rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                              statusOk
                                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                : statusWarn
                                  ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                  : 'bg-red-50 text-red-700 border border-red-200'
                            }`}
                          >
                            {rec.http_status}
                          </span>
                          {!rec.consumes_quota && (
                            <span className="text-[9px] text-slate-400">0 crédito</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap font-mono text-[11px] tabular-nums text-slate-500">
                        {formatDateBr(rec.fetched_at)}
                      </td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => {
                            setCopiedJson(false);
                            setJsonModalRecord(rec);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Code2 className="h-3 w-3" aria-hidden="true" />
                          <span>Ver JSON Bruto</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Modal / Drawer de JSON Bruto */}
      {jsonModalRecord && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-end bg-slate-950/40 backdrop-blur-[1px]"
          onClick={() => setJsonModalRecord(null)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="sandbox-raw-json-title"
        >
          <div
            className="flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div className="min-w-0">
                <h4
                  id="sandbox-raw-json-title"
                  className="text-sm font-semibold text-slate-900 truncate"
                >
                  JSON Bruto —{' '}
                  {jsonModalRecord.provider === 'OPEN_FOOD_FACTS'
                    ? 'Open Food Facts'
                    : 'Bluesoft Cosmos'}
                </h4>
                <p className="mt-0.5 text-xs text-slate-600 truncate">
                  {jsonModalRecord.source_description}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500">
                  <span>Modo: {jsonModalRecord.lookup_mode}</span>
                  <span>·</span>
                  <span>Termo: {jsonModalRecord.input_term}</span>
                  <span>·</span>
                  <span>HTTP {jsonModalRecord.http_status}</span>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopyJson()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  {copiedJson ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                      <span>Copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Copiar JSON</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setJsonModalRecord(null)}
                  aria-label="Fechar modal"
                  className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-slate-950 p-5">
              <pre className="font-mono text-xs leading-relaxed text-slate-100 whitespace-pre-wrap break-words">
                {JSON.stringify(jsonModalRecord.raw_payload, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
