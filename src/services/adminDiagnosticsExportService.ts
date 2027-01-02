import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import {
  isRetailNetworkEnabled,
  RETAIL_NETWORK_REGISTRY,
} from '../config/retailNetworks.ts';
import {
  AMAZON_RECOMENDA_CONFIG_COLLECTION,
  AMAZON_RECOMENDA_STATUS_DOC_ID,
} from './amazonRecomendaService.ts';
import {
  EAN_ORACLE_STATUS_COLLECTION,
  EAN_ORACLE_STATUS_DOC_ID,
} from './eanOracleCascadeService.ts';
import {
  PIPELINE_AUTOMATION_DOC_ID,
  SYSTEM_SETTINGS_COLLECTION,
} from './masterPipelineOrchestrator.ts';
import {
  DEFAULT_PARETO_TARGET_PER_NETWORK,
  PARETO_WARMUP_CONFIG_COLLECTION,
  PARETO_WARMUP_CONFIG_DOC_ID,
} from './paretoCatalogWarmupService.ts';
import { STORE_CATEGORY_TREES_COLLECTION } from './storeCategoryTreeService.ts';
import {
  STORE_EAN_INDEX_STATUS_COLLECTION,
  STORE_EAN_INDEX_STATUS_DOC_ID,
  STORE_SKU_INDEX_COLLECTION,
} from './storeEanIndexService.ts';

export const DIAGNOSTICS_FRESH_TTL_HOURS = 36;
export const DIAGNOSTICS_FRESH_TTL_MS = DIAGNOSTICS_FRESH_TTL_HOURS * 3600 * 1000;
const DIAGNOSTICS_QUERY_TIMEOUT_MS = 5_000;

export interface DiagnosticNetworkSkuCounters {
  slug: string;
  name: string;
  platform: 'vtex' | 'gpa' | 'shopify';
  enabled: boolean;
  feature_flag_env: string | null;
  total_skus: number;
  skus_with_ean: number;
  mapped_taxonomy_skus: number;
  in_stock_skus: number;
  weighable_internal_ean_skus: number;
  fresh_skus: number;
  expired_skus: number;
  last_updated_at: string | null;
}

export interface DiagnosticCategoryTreeSummary {
  slug: string;
  status: string | null;
  total_paths: number | null;
  total_departments: number | null;
  updated_at: string | null;
  error_message: string | null;
}

export interface AdminDiagnosticsSnapshotData {
  paretoStatus: Record<string, unknown> | null;
  eanOracleStatus: Record<string, unknown> | null;
  storeEanIndexStatus: Record<string, unknown> | null;
  pipelineAutomationStatus: Record<string, unknown> | null;
  amazonRecomendaStatus: Record<string, unknown> | null;
  networkSkuCounters: DiagnosticNetworkSkuCounters[];
  categoryTrees: Record<string, DiagnosticCategoryTreeSummary>;
  collectionReadWarnings: string[];
}

export interface AdminDiagnosticsDataSource {
  loadSnapshot(now: Date): Promise<AdminDiagnosticsSnapshotData>;
}

const SECRET_SCRUB_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, replacement: 'Basic [REDACTED]' },
  {
    pattern:
      /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|cron[_-]?secret|vtex[_-]?segment|cookie)\s*[:=]\s*)([^\s,;'"|]+)/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /([?&](?:token|key|api_key|apikey|secret|sig|signature|auth)=)([^&\s|]+)/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
];

/**
 * Higieniza qualquer string livre vinda de erros/resumos antes de emitir no Markdown,
 * removendo possíveis tokens, cookies, chaves privadas e caracteres que quebrariam tabelas.
 */
export function scrubDiagnosticText(raw: unknown, maxLength = 240): string {
  if (raw === null || raw === undefined) return '';
  let text = typeof raw === 'string' ? raw : String(raw);
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const { pattern, replacement } of SECRET_SCRUB_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\|/g, '/');
  if (text.length > maxLength) {
    return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readNum(obj: Record<string, unknown> | null | undefined, key: string): number | null {
  if (!obj) return null;
  const val = obj[key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

function readStr(obj: Record<string, unknown> | null | undefined, key: string): string | null {
  if (!obj) return null;
  const val = obj[key];
  if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  return null;
}

function readBool(obj: Record<string, unknown> | null | undefined, key: string): boolean | null {
  if (!obj) return null;
  const val = obj[key];
  if (typeof val === 'boolean') return val;
  return null;
}

function readStringArray(obj: Record<string, unknown> | null | undefined, key: string): string[] {
  if (!obj) return [];
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  return val
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function formatInt(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('pt-BR');
}

function formatPct(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return '0%';
  const pct = (part / total) * 100;
  return `${pct.toFixed(1).replace('.', ',')}%`;
}

function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1).replace('.', ',')}s`;
}

function formatDatePartsBrt(date: Date): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
} {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const rawHour = byType.get('hour') ?? '00';
  return {
    year: byType.get('year') ?? '1970',
    month: byType.get('month') ?? '01',
    day: byType.get('day') ?? '01',
    hour: rawHour === '24' ? '00' : rawHour,
    minute: byType.get('minute') ?? '00',
    second: byType.get('second') ?? '00',
  };
}

export function formatAdminDiagnosticFilename(now: Date = new Date()): string {
  const p = formatDatePartsBrt(now);
  return `recompra-core-diagnostico-${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}.md`;
}

function formatTimestampBrt(isoOrDate: string | Date | null | undefined): string {
  if (!isoOrDate) return '—';
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (!Number.isFinite(d.getTime())) {
    return typeof isoOrDate === 'string' ? scrubDiagnosticText(isoOrDate, 64) : '—';
  }
  const p = formatDatePartsBrt(d);
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second} BRT`;
}

async function withSoftTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<{ value: T; timedOut: boolean; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      promise.then((val) => ({ ok: true as const, val })),
      new Promise<{ ok: false; reason: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs);
      }),
    ]);
    if (result.ok) {
      return { value: result.val, timedOut: false };
    }
    return { value: fallback, timedOut: true, error: `timeout (${timeoutMs}ms)` };
  } catch (err) {
    return {
      value: fallback,
      timedOut: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class FirestoreAdminDiagnosticsDataSource implements AdminDiagnosticsDataSource {
  private readonly dbFactory: () => Firestore;
  private readonly envSource: NodeJS.ProcessEnv;

  constructor(options?: { db?: Firestore; envSource?: NodeJS.ProcessEnv }) {
    const explicitDb = options?.db;
    this.dbFactory = explicitDb ? () => explicitDb : () => getDb();
    this.envSource = options?.envSource ?? process.env;
  }

  private async safeReadDoc(
    collection: string,
    docId: string,
    warnings: string[],
  ): Promise<Record<string, unknown> | null> {
    const db = this.dbFactory();
    const res = await withSoftTimeout(
      db
        .collection(collection)
        .doc(docId)
        .get()
        .then((snap) => (snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null)),
      DIAGNOSTICS_QUERY_TIMEOUT_MS,
      null,
    );
    if (res.error) {
      warnings.push(`Falha ao ler ${collection}/${docId}: ${scrubDiagnosticText(res.error, 120)}`);
    }
    return res.value;
  }

  private async loadNetworkSkuCounters(
    freshCutoffIso: string,
    warnings: string[],
  ): Promise<DiagnosticNetworkSkuCounters[]> {
    const db = this.dbFactory();
    const col = db.collection(STORE_SKU_INDEX_COLLECTION);

    return Promise.all(
      RETAIL_NETWORK_REGISTRY.map(async (net) => {
        const enabled = isRetailNetworkEnabled(net, this.envSource);
        const [
          totalRes,
          eanRes,
          mappedRes,
          inStockRes,
          weighableRes,
          freshRes,
          latestRes,
        ] = await Promise.all([
          withSoftTimeout(
            col.where('network', '==', net.slug).count().get().then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .where('gtin', '>', '')
              .count()
              .get()
              .then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .where('mapped_product_type_key', '>', '')
              .count()
              .get()
              .then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .where('in_stock', '==', true)
              .count()
              .get()
              .then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .where('is_internal_weighable_ean', '==', true)
              .count()
              .get()
              .then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .where('updated_at', '>=', freshCutoffIso)
              .count()
              .get()
              .then((s) => s.data().count),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            0,
          ),
          withSoftTimeout(
            col
              .where('network', '==', net.slug)
              .orderBy('updated_at', 'desc')
              .limit(1)
              .get()
              .then((s) => {
                const doc = s.docs[0]?.data() as Record<string, unknown> | undefined;
                return typeof doc?.updated_at === 'string' && doc.updated_at.trim().length > 0
                  ? doc.updated_at.trim()
                  : null;
              }),
            DIAGNOSTICS_QUERY_TIMEOUT_MS,
            null,
          ),
        ]);

        for (const [label, r] of [
          ['total', totalRes],
          ['ean', eanRes],
          ['mapped', mappedRes],
          ['in_stock', inStockRes],
          ['weighable', weighableRes],
          ['fresh', freshRes],
        ] as const) {
          if (r.error) {
            warnings.push(
              `Agregação ${STORE_SKU_INDEX_COLLECTION}(${net.slug}.${label}): ${scrubDiagnosticText(r.error, 120)}`,
            );
          }
        }

        const totalSkus = Math.max(0, totalRes.value);
        const freshSkus = Math.max(0, Math.min(totalSkus, freshRes.value));
        const expiredSkus = Math.max(0, totalSkus - freshSkus);

        return {
          slug: net.slug,
          name: net.name,
          platform: net.platform,
          enabled,
          feature_flag_env: net.featureFlagEnvVar ?? null,
          total_skus: totalSkus,
          skus_with_ean: Math.max(0, eanRes.value),
          mapped_taxonomy_skus: Math.max(0, mappedRes.value),
          in_stock_skus: Math.max(0, inStockRes.value),
          weighable_internal_ean_skus: Math.max(0, weighableRes.value),
          fresh_skus: freshSkus,
          expired_skus: expiredSkus,
          last_updated_at: latestRes.value,
        };
      }),
    );
  }

  private async loadCategoryTreeSummaries(
    warnings: string[],
  ): Promise<Record<string, DiagnosticCategoryTreeSummary>> {
    const entries = await Promise.all(
      RETAIL_NETWORK_REGISTRY.map(async (net) => {
        const doc = await this.safeReadDoc(STORE_CATEGORY_TREES_COLLECTION, net.slug, warnings);
        const rawPaths = doc?.paths;
        const totalPaths =
          readNum(doc, 'total_paths') ?? (Array.isArray(rawPaths) ? rawPaths.length : null);
        const totalDepts = readNum(doc, 'total_departments');
        const summary: DiagnosticCategoryTreeSummary = {
          slug: net.slug,
          status: readStr(doc, 'status'),
          total_paths: totalPaths,
          total_departments: totalDepts,
          updated_at: readStr(doc, 'updated_at') ?? readStr(doc, 'synced_at'),
          error_message: readStr(doc, 'error_message') ?? readStr(doc, 'last_error'),
        };
        return [net.slug, summary] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  async loadSnapshot(now: Date = new Date()): Promise<AdminDiagnosticsSnapshotData> {
    const warnings: string[] = [];
    const freshCutoffIso = new Date(now.getTime() - DIAGNOSTICS_FRESH_TTL_MS).toISOString();

    const [
      paretoStatus,
      eanOracleStatus,
      storeEanIndexStatus,
      pipelineAutomationStatus,
      amazonRecomendaStatus,
      networkSkuCounters,
      categoryTrees,
    ] = await Promise.all([
      this.safeReadDoc(PARETO_WARMUP_CONFIG_COLLECTION, PARETO_WARMUP_CONFIG_DOC_ID, warnings),
      this.safeReadDoc(EAN_ORACLE_STATUS_COLLECTION, EAN_ORACLE_STATUS_DOC_ID, warnings),
      this.safeReadDoc(STORE_EAN_INDEX_STATUS_COLLECTION, STORE_EAN_INDEX_STATUS_DOC_ID, warnings),
      this.safeReadDoc(SYSTEM_SETTINGS_COLLECTION, PIPELINE_AUTOMATION_DOC_ID, warnings),
      this.safeReadDoc(AMAZON_RECOMENDA_CONFIG_COLLECTION, AMAZON_RECOMENDA_STATUS_DOC_ID, warnings),
      this.loadNetworkSkuCounters(freshCutoffIso, warnings),
      this.loadCategoryTreeSummaries(warnings),
    ]);

    return {
      paretoStatus,
      eanOracleStatus,
      storeEanIndexStatus,
      pipelineAutomationStatus,
      amazonRecomendaStatus,
      networkSkuCounters,
      categoryTrees,
      collectionReadWarnings: warnings,
    };
  }
}

export function renderAdminDiagnosticMarkdown(
  snapshot: AdminDiagnosticsSnapshotData,
  now: Date = new Date(),
): string {
  const lines: string[] = [];
  const networks = snapshot.networkSkuCounters;
  const activeCount = networks.filter((n) => n.enabled).length;

  lines.push('# Diagnóstico Operacional — Recompra Core');
  lines.push('');
  lines.push(`- **Gerado em (BRT):** ${formatTimestampBrt(now)}`);
  lines.push(`- **Gerado em (UTC):** \`${now.toISOString()}\``);
  lines.push(`- **Redes registradas:** ${networks.length} (${activeCount} ativas)`);
  lines.push(
    `- **Flags de rede:** ${networks
      .filter((n) => n.feature_flag_env)
      .map((n) => `\`${n.feature_flag_env}=${n.enabled ? 'true' : 'false'}\` (${n.name})`)
      .join(', ') || 'nenhuma flag condicional cadastrada'}`,
  );
  lines.push('');

  // ---------------------------------------------------------------------------
  // 1. Pré-Aquecimento Pareto
  // ---------------------------------------------------------------------------
  lines.push(`## 1. Pré-Aquecimento Pareto (${networks.length} Redes)`);
  lines.push('');
  const pareto = snapshot.paretoStatus;
  if (!pareto) {
    lines.push('_Documento `config/pareto_warmup_status` não encontrado._');
    lines.push('');
  } else {
    const targetPerNet = readNum(pareto, 'target_per_network') ?? DEFAULT_PARETO_TARGET_PER_NETWORK;
    const totalCollected = readNum(pareto, 'total_skus_collected') ?? 0;
    const totalTarget = readNum(pareto, 'total_target') ?? targetPerNet * Math.max(1, activeCount);
    const totalNewEans = readNum(pareto, 'total_new_eans_added') ?? 0;
    const totalIndexed = readNum(pareto, 'total_store_sku_indexed') ?? 0;
    const totalOffersCached = readNum(pareto, 'total_offers_cached') ?? 0;
    const status = readStr(pareto, 'status') ?? 'idle';
    const lastRunAt = readStr(pareto, 'last_run_at');
    const lastPausedReason = readStr(pareto, 'last_paused_reason');
    const proxyToday = readNum(pareto, 'proxy_calls_today') ?? 0;
    const proxyCap = readNum(pareto, 'proxy_daily_cap') ?? 0;

    lines.push(
      `- **Status global:** \`${scrubDiagnosticText(status, 40)}\` | **Total:** ${formatInt(totalCollected)}/${formatInt(totalTarget)} (${formatPct(totalCollected, totalTarget)}) | **Novos EANs:** ${formatInt(totalNewEans)} | **Indexados (\`store_sku_index\`):** ${formatInt(totalIndexed)} | **Cache ofertas:** ${formatInt(totalOffersCached)}`,
    );
    lines.push(
      `- **Última execução:** ${formatTimestampBrt(lastRunAt)} | **Proxy hoje:** ${formatInt(proxyToday)}/${formatInt(proxyCap)}${lastPausedReason ? ` | **Motivo pausa:** ${scrubDiagnosticText(lastPausedReason, 120)}` : ''}`,
    );
    lines.push('');
    lines.push(
      '| Rede | Progresso | Novos EANs | Indexados | Cache Ofertas | Deptos Concluídos | Cursor (depto/pág) | Última Execução | Último Erro |',
    );
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |');

    const paretoNetworks = asRecord(pareto.networks) ?? {};
    const paretoCursors = asRecord(pareto.network_cursors) ?? {};

    for (const net of networks) {
      const progress = asRecord(paretoNetworks[net.slug]);
      const netCursor = asRecord(paretoCursors[net.slug]);
      const collected = readNum(progress, 'skus_collected') ?? 0;
      const target = readNum(progress, 'target') ?? targetPerNet;
      const newEans = readNum(progress, 'new_eans_added') ?? 0;
      const indexed = readNum(progress, 'store_sku_indexed') ?? 0;
      const offers = readNum(progress, 'offers_cached') ?? 0;
      const deptsDone = readStringArray(progress, 'departments_completed').length;
      const deptIdx = readNum(netCursor, 'department_index');
      const pageNum = readNum(netCursor, 'page');
      const cursorLabel =
        deptIdx !== null && pageNum !== null ? `d:${deptIdx} / p:${pageNum}` : '—';
      const netLastRun = formatTimestampBrt(readStr(progress, 'last_run_at'));
      const netLastError = scrubDiagnosticText(readStr(progress, 'last_error'), 100) || '—';

      lines.push(
        `| ${net.name} (\`${net.slug}\`) | ${formatInt(collected)}/${formatInt(target)} (${formatPct(collected, target)}) | ${formatInt(newEans)} | ${formatInt(indexed)} | ${formatInt(offers)} | ${deptsDone} | ${cursorLabel} | ${netLastRun} | ${netLastError} |`,
      );
    }
    lines.push('');
  }

  // ---------------------------------------------------------------------------
  // 2. Oráculo de EAN
  // ---------------------------------------------------------------------------
  lines.push('## 2. Oráculo de EAN (Cascata Zero-IA)');
  lines.push('');
  const oracle = snapshot.eanOracleStatus;
  if (!oracle) {
    lines.push('_Documento `config/ean_oracle_cascade_status` não encontrado._');
    lines.push('');
  } else {
    const startedAt = readStr(oracle, 'last_run_started_at') ?? readStr(oracle, 'started_at');
    const finishedAt =
      readStr(oracle, 'last_run_finished_at') ??
      readStr(oracle, 'finished_at') ??
      readStr(oracle, 'updated_at');
    const scanned = readNum(oracle, 'scanned_catalog_docs');
    const missingCandidates = readNum(oracle, 'missing_ean_candidates');
    const eligible = readNum(oracle, 'eligible_missing_ean');
    const processed = readNum(oracle, 'processed_in_batch');
    const enriched = readNum(oracle, 'enriched_count');
    const remaining = readNum(oracle, 'remaining_missing_ean');
    const skippedTotal = readNum(oracle, 'skipped_ineligible');
    const collisions = readNum(oracle, 'collisions_flagged_to_curation');
    const unmatched = readNum(oracle, 'unmatched_count');
    const errorCount = readNum(oracle, 'error_count');

    const byProvider = asRecord(oracle.enriched_by_provider);
    const angeloni = readNum(byProvider, 'angeloni') ?? 0;
    const supermuffato = readNum(byProvider, 'supermuffato') ?? 0;
    const gigaatacado = readNum(byProvider, 'gigaatacado') ?? 0;

    const skippedBreakdown = asRecord(oracle.skipped_breakdown);
    const skippedPerWeight = readNum(skippedBreakdown, 'skipped_per_weight') ?? 0;
    const skippedHortifruti = readNum(skippedBreakdown, 'skipped_hortifruti') ?? 0;
    const skippedNoMeasure = readNum(skippedBreakdown, 'skipped_no_measure') ?? 0;
    const skippedNoBrand = readNum(skippedBreakdown, 'skipped_no_brand') ?? 0;
    const skippedOutOfScope = readNum(skippedBreakdown, 'skipped_out_of_scope') ?? 0;

    const providerTelemetry = asRecord(oracle.provider_telemetry);
    const rejectionCounts = asRecord(oracle.rejection_counts);

    lines.push(
      `- **Último lote:** início ${formatTimestampBrt(startedAt)} · término ${formatTimestampBrt(finishedAt)}`,
    );
    lines.push(
      `- **Processamento:** varridos ${formatInt(scanned)} | sem EAN ${formatInt(missingCandidates)} | elegíveis ${formatInt(eligible)} | processados no lote ${formatInt(processed)} | **enriquecidos ${formatInt(enriched)}** | restantes ${formatInt(remaining)}`,
    );
    lines.push(
      `- **Totais por fonte:** Angeloni = ${formatInt(angeloni)} | Super Muffato = ${formatInt(supermuffato)} | Giga Atacado = ${formatInt(gigaatacado)}`,
    );
    lines.push(
      `- **Ignorados (inelegíveis):** ${formatInt(skippedTotal)} (pesável/granel: ${formatInt(skippedPerWeight)}, hortifrúti: ${formatInt(skippedHortifruti)}, sem medida: ${formatInt(skippedNoMeasure)}, sem marca: ${formatInt(skippedNoBrand)}, fora de escopo/bundle: ${formatInt(skippedOutOfScope)})`,
    );
    lines.push(
      `- **Colisões → Curadoria:** ${formatInt(collisions)} | **Sem match:** ${formatInt(unmatched)} | **Erros:** ${formatInt(errorCount)}`,
    );
    if (providerTelemetry) {
      const fmtProv = (key: string, label: string) => {
        const rec = asRecord(providerTelemetry[key]);
        const cands = readNum(rec, 'candidates_returned') ?? 0;
        const h403 = readNum(rec, 'http_403_429') ?? 0;
        const tout = readNum(rec, 'timeouts') ?? 0;
        const other = readNum(rec, 'http_other_errors') ?? 0;
        return `${label} (cand: ${formatInt(cands)}, 403/429: ${formatInt(h403)}, timeout: ${formatInt(tout)}, outros erros: ${formatInt(other)})`;
      };
      lines.push(
        `- **Telemetria por provedor:** ${fmtProv('angeloni', 'Angeloni')} | ${fmtProv('supermuffato', 'Super Muffato')} | ${fmtProv('gigaatacado', 'Giga Atacado')}`,
      );
    }
    if (rejectionCounts) {
      const entries = Object.entries(rejectionCounts)
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v > 0)
        .sort((a, b) => (b[1] as number) - (a[1] as number))
        .slice(0, 6)
        .map(([code, count]) => `\`${code}\`: ${formatInt(count as number)}`);
      if (entries.length > 0) {
        lines.push(`- **Principais rejeições de candidatos:** ${entries.join(' | ')}`);
      }
    }
    lines.push('');
  }

  // ---------------------------------------------------------------------------
  // 3. Índice store_sku_index
  // ---------------------------------------------------------------------------
  lines.push(
    `## 3. Índice \`store_sku_index\` (${networks.length} Redes · TTL Frescor ${DIAGNOSTICS_FRESH_TTL_HOURS}h)`,
  );
  lines.push('');

  const idxStatus = snapshot.storeEanIndexStatus;
  const cursorsByNet = asRecord(idxStatus?.cursors_by_network) ?? {};
  const totalLeavesByNet = asRecord(idxStatus?.total_leaves_by_network) ?? {};
  const leafStrategyByNet = asRecord(idxStatus?.vtex_leaf_strategy_by_network) ?? {};
  const checkpointStatusByNet = asRecord(idxStatus?.status_by_network) ?? {};

  lines.push(
    '| Rede | Estado | Total SKUs | Com EAN | Taxonomia | Em Estoque | Pesáveis (EAN interno) | Cache Fresco / Expirado | Cursor / Folhas | Última Atualização |',
  );
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |');

  let sumTotal = 0;
  let sumEan = 0;
  let sumTax = 0;
  let sumStock = 0;
  let sumWeighable = 0;
  let sumFresh = 0;
  let sumExpired = 0;

  for (const net of networks) {
    sumTotal += net.total_skus;
    sumEan += net.skus_with_ean;
    sumTax += net.mapped_taxonomy_skus;
    sumStock += net.in_stock_skus;
    sumWeighable += net.weighable_internal_ean_skus;
    sumFresh += net.fresh_skus;
    sumExpired += net.expired_skus;

    const cpEntry = asRecord(checkpointStatusByNet[net.slug]);
    const cpStatus = readStr(cpEntry, 'status');
    const stateLabel = !net.enabled
      ? 'desativada'
      : cpStatus && cpStatus !== 'ok'
        ? scrubDiagnosticText(cpStatus, 40)
        : 'ativa';

    const cursorPos = readNum(cursorsByNet, net.slug);
    const totalLeaves =
      readNum(totalLeavesByNet, net.slug) ?? snapshot.categoryTrees[net.slug]?.total_paths ?? null;
    const leafStrategy = readStr(leafStrategyByNet, net.slug);
    const cursorLabel =
      cursorPos !== null
        ? totalLeaves !== null && totalLeaves > 0
          ? `${formatInt(cursorPos)}/${formatInt(totalLeaves)}${leafStrategy ? ` (\`${scrubDiagnosticText(leafStrategy, 30)}\`)` : ''}`
          : `${formatInt(cursorPos)}`
        : '—';

    const freshLabel = `${formatInt(net.fresh_skus)} / ${formatInt(net.expired_skus)} (${formatPct(net.fresh_skus, net.total_skus)})`;

    lines.push(
      `| ${net.name} (\`${net.slug}\`) | ${stateLabel} | ${formatInt(net.total_skus)} | ${formatInt(net.skus_with_ean)} | ${formatInt(net.mapped_taxonomy_skus)} | ${formatInt(net.in_stock_skus)} | ${formatInt(net.weighable_internal_ean_skus)} | ${freshLabel} | ${cursorLabel} | ${formatTimestampBrt(net.last_updated_at)} |`,
    );
  }

  lines.push(
    `| **TOTAL** | — | **${formatInt(sumTotal)}** | **${formatInt(sumEan)}** | **${formatInt(sumTax)}** | **${formatInt(sumStock)}** | **${formatInt(sumWeighable)}** | **${formatInt(sumFresh)} / ${formatInt(sumExpired)} (${formatPct(sumFresh, sumTotal)})** | — | — |`,
  );
  lines.push('');

  // ---------------------------------------------------------------------------
  // 4. Últimas Coletas, Mecânicas Diárias e Erros Recentes
  // ---------------------------------------------------------------------------
  lines.push('## 4. Últimas Coletas, Mecânicas Diárias e Erros Recentes');
  lines.push('');

  lines.push('### 4.1. Última Coleta por Rede (`config/store_ean_index_status`)');
  lines.push('');
  const lastRunByNet = asRecord(idxStatus?.last_run_by_network) ?? {};
  const lastSummary = asRecord(idxStatus?.last_summary);
  const resultsByNet = asRecord(lastSummary?.results_by_network) ?? {};

  lines.push(
    '| Rede | Horário | Duração | Status | SKUs (Criados/Atualizados/Pulados/Varridos) | Páginas HTTP | Warnings | Causa / HTTP | Resumo |',
  );
  lines.push('| --- | --- | ---: | --- | --- | ---: | ---: | --- | --- |');

  const recentErrors: string[] = [];

  for (const net of networks) {
    const runEntry = asRecord(lastRunByNet[net.slug]);
    const summaryEntry = asRecord(resultsByNet[net.slug]);

    const finishedAt = readStr(runEntry, 'finished_at') ?? readStr(runEntry, 'attempted_at');
    const duration = formatDurationMs(readNum(runEntry, 'duration_ms'));
    const status = readStr(runEntry, 'status') ?? readStr(summaryEntry, 'status') ?? '—';
    const created = readNum(runEntry, 'skus_created') ?? readNum(summaryEntry, 'sku_records_created');
    const updated = readNum(runEntry, 'skus_updated') ?? readNum(summaryEntry, 'sku_records_updated');
    const skipped = readNum(runEntry, 'skus_skipped') ?? readNum(summaryEntry, 'sku_records_skipped');
    const scanned = readNum(summaryEntry, 'products_scanned');
    const skusTotal =
      created !== null || updated !== null || skipped !== null
        ? `${formatInt((created ?? 0) + (updated ?? 0))} (${formatInt(created ?? 0)}+ / ${formatInt(updated ?? 0)}~${skipped !== null ? ` / ${formatInt(skipped)} pulados` : ''}${scanned !== null ? ` · ${formatInt(scanned)} varridos` : ''})`
        : scanned !== null
          ? `${formatInt(scanned)} varridos`
          : '—';
    const pages =
      readNum(runEntry, 'pages_scanned') ??
      readNum(summaryEntry, 'pages_scanned') ??
      readNum(summaryEntry, 'categories_or_pages_scanned');
    const warningsCount =
      readNum(runEntry, 'warnings_count') ??
      (Array.isArray(summaryEntry?.warnings) ? summaryEntry.warnings.length : null);
    const causeCode = readStr(runEntry, 'cause_code') ?? readStr(summaryEntry, 'last_cause_code');
    const httpStatus = readNum(runEntry, 'http_status') ?? readNum(summaryEntry, 'last_http_status');
    const causeLabel =
      causeCode || httpStatus !== null
        ? `${causeCode ? scrubDiagnosticText(causeCode, 40) : '—'}${httpStatus !== null ? ` (HTTP ${httpStatus})` : ''}`
        : '—';
    const summaryMsg = scrubDiagnosticText(readStr(runEntry, 'summary_message'), 110) || '—';

    lines.push(
      `| ${net.name} (\`${net.slug}\`) | ${formatTimestampBrt(finishedAt)} | ${duration} | ${scrubDiagnosticText(status, 24)} | ${skusTotal} | ${formatInt(pages)} | ${formatInt(warningsCount)} | ${causeLabel} | ${summaryMsg} |`,
    );

    const netErrors = readStringArray(summaryEntry, 'errors');
    for (const err of netErrors.slice(0, 5)) {
      recentErrors.push(`[store_sku_index:${net.slug}] ${scrubDiagnosticText(err, 180)}`);
    }
    const netWarnings = readStringArray(summaryEntry, 'warnings');
    for (const warn of netWarnings.slice(0, 3)) {
      recentErrors.push(`[store_sku_index:${net.slug}][warn] ${scrubDiagnosticText(warn, 180)}`);
    }
  }
  lines.push('');

  // Nightly rotation state
  const nightlyRotation = asRecord(idxStatus?.nightly_rotation);
  if (nightlyRotation) {
    const cycleDate = readStr(nightlyRotation, 'cycle_date_brt') ?? '—';
    const lastProc = readStr(nightlyRotation, 'last_network_processed') ?? '—';
    const completedToday = readStringArray(nightlyRotation, 'completed_networks_today');
    const wafPausedToday = readStringArray(nightlyRotation, 'waf_paused_networks_today');
    const failedToday = readStringArray(nightlyRotation, 'failed_networks_today');
    lines.push(
      `- **Rotação noturna (\`${scrubDiagnosticText(cycleDate, 20)}\`):** última rede \`${scrubDiagnosticText(lastProc, 32)}\` | concluídas hoje: ${completedToday.length > 0 ? completedToday.join(', ') : 'nenhuma'} | pausadas WAF: ${wafPausedToday.length > 0 ? wafPausedToday.join(', ') : 'nenhuma'} | falhas hoje: ${failedToday.length > 0 ? failedToday.join(', ') : 'nenhuma'}`,
    );
    for (const wafNet of wafPausedToday) {
      recentErrors.push(`[nightly_rotation] Rede pausada por WAF backoff hoje: ${wafNet}`);
    }
    for (const failNet of failedToday) {
      recentErrors.push(`[nightly_rotation] Rede com falha na rotação de hoje: ${failNet}`);
    }
    lines.push('');
  }

  // Daily pipeline automation + Category trees
  lines.push('### 4.2. Mecânica Diária & Árvores de Categorias');
  lines.push('');
  const automation = snapshot.pipelineAutomationStatus;
  if (!automation) {
    lines.push('_Documento `config/pipeline_automation` não encontrado._');
  } else {
    const autoEnabled = readBool(automation, 'daily_auto_enabled');
    const runHour = readNum(automation, 'daily_run_hour_brt');
    const lastDailyDate = readStr(automation, 'last_daily_run_date') ?? '—';
    const lastDailyAt = formatTimestampBrt(readStr(automation, 'last_daily_run_at'));
    const lastFullAt = formatTimestampBrt(readStr(automation, 'last_full_run_at'));
    const lastNfeAt = formatTimestampBrt(readStr(automation, 'last_nfe_realtime_at'));
    lines.push(
      `- **Pipeline diário:** ${autoEnabled === false ? 'desativado' : 'ativo'} (${runHour !== null ? `${String(runHour).padStart(2, '0')}:00 BRT` : '04:00 BRT'}) | último dia: \`${scrubDiagnosticText(lastDailyDate, 20)}\` (${lastDailyAt}) | última esteira completa: ${lastFullAt} | último NF-e realtime: ${lastNfeAt}`,
    );
  }

  lines.push('');
  lines.push('| Rede (`store_category_trees`) | Status | Caminhos | Departamentos | Última Sincronização | Erro |');
  lines.push('| --- | --- | ---: | ---: | --- | --- |');
  for (const net of networks) {
    const tree = snapshot.categoryTrees[net.slug];
    const treeErr = scrubDiagnosticText(tree?.error_message, 120) || '—';
    if (tree?.error_message) {
      recentErrors.push(`[store_category_trees:${net.slug}] ${scrubDiagnosticText(tree.error_message, 180)}`);
    }
    lines.push(
      `| ${net.name} (\`${net.slug}\`) | ${scrubDiagnosticText(tree?.status, 30) || '—'} | ${formatInt(tree?.total_paths)} | ${formatInt(tree?.total_departments)} | ${formatTimestampBrt(tree?.updated_at)} | ${treeErr} |`,
    );
  }
  lines.push('');

  // Collect Pareto network errors as well
  const paretoNetsForErr = asRecord(pareto?.networks) ?? {};
  for (const net of networks) {
    const netProg = asRecord(paretoNetsForErr[net.slug]);
    const pErr = readStr(netProg, 'last_error');
    if (pErr) {
      recentErrors.push(`[pareto:${net.slug}] ${scrubDiagnosticText(pErr, 180)}`);
    }
  }
  for (const readWarn of snapshot.collectionReadWarnings) {
    recentErrors.push(`[leitura_diagnostico] ${scrubDiagnosticText(readWarn, 180)}`);
  }

  lines.push('### 4.3. Erros e Alertas Recentes');
  lines.push('');
  if (recentErrors.length === 0) {
    lines.push('- Nenhum erro ou alerta recente registrado nos documentos de status.');
  } else {
    for (const item of recentErrors.slice(0, 30)) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('');

  // ---------------------------------------------------------------------------
  // 5. Amazon Recomenda
  // ---------------------------------------------------------------------------
  lines.push('## 5. Recompra Recomenda — Amazon Brasil');
  lines.push('');
  const amazon = snapshot.amazonRecomendaStatus;
  if (!amazon) {
    lines.push('_Documento `config/amazon_recomenda_status` ainda não sincronizado._');
  } else {
    lines.push(
      `- **Versão do schema:** \`${scrubDiagnosticText(readStr(amazon, 'schema_version') ?? '—', 20)}\` | **Fonte:** \`${scrubDiagnosticText(readStr(amazon, 'source') ?? '—', 60)}\``,
    );
    lines.push(
      `- **Associate tag:** \`${scrubDiagnosticText(readStr(amazon, 'associate_tag') ?? '—', 60)}\` | **CEP referência:** \`${scrubDiagnosticText(readStr(amazon, 'cep_referencia') ?? '—', 20)}\``,
    );
    lines.push(
      `- **Gerado em (\`generated_at\`):** ${formatTimestampBrt(readStr(amazon, 'generated_at'))} | **Sincronizado em (\`synced_at\`):** ${formatTimestampBrt(readStr(amazon, 'synced_at'))}`,
    );
    lines.push(
      `- **Totais:** ${formatInt(readNum(amazon, 'categories_count'))} categorias | ${formatInt(readNum(amazon, 'options_count'))} opções | **${formatInt(readNum(amazon, 'active_options_count'))} opções ativas**`,
    );
  }
  lines.push('');

  return `${lines.join('\n').trimEnd()}\n`;
}

export async function generateAdminDiagnosticMarkdownExport(options?: {
  dataSource?: AdminDiagnosticsDataSource;
  nowFn?: () => Date;
  envSource?: NodeJS.ProcessEnv;
}): Promise<{
  filename: string;
  generatedAtIso: string;
  markdown: string;
  snapshot: AdminDiagnosticsSnapshotData;
}> {
  const now = options?.nowFn ? options.nowFn() : new Date();
  const dataSource =
    options?.dataSource ?? new FirestoreAdminDiagnosticsDataSource({ envSource: options?.envSource });
  const snapshot = await dataSource.loadSnapshot(now);
  const markdown = renderAdminDiagnosticMarkdown(snapshot, now);
  const filename = formatAdminDiagnosticFilename(now);

  return {
    filename,
    generatedAtIso: now.toISOString(),
    markdown,
    snapshot,
  };
}
