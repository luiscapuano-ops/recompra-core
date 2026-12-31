import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Check, Code2, Copy, ListTree, Pencil, X } from 'lucide-react';
import {
  extractBasalV6SummaryFromRow,
  HouseholdBasalProfileDetailCard,
} from './HouseholdBasalProfileSummary.tsx';

export interface RecordDetailDrawerProps {
  record: Record<string, unknown> | null;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  primaryAction?: {
    label: string;
    onClick: () => void;
  };
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
}

function formatFieldLabel(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function renderFieldValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Sim (true)' : 'Não (false)';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toLocaleString('pt-BR') : String(value);
  }
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : '—';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[] (vazio)';
    if (value.every((item) => typeof item === 'string' || typeof item === 'number')) {
      return value.join(' · ');
    }
    return JSON.stringify(value, null, 2);
  }
  return JSON.stringify(value, null, 2);
}

export function RecordDetailDrawer({
  record,
  title,
  subtitle,
  onClose,
  primaryAction,
  secondaryAction,
}: RecordDetailDrawerProps) {
  const [viewMode, setViewMode] = useState<'fields' | 'json'>('fields');
  const [copied, setCopied] = useState<boolean>(false);
  const [imageError, setImageError] = useState<boolean>(false);

  useEffect(() => {
    setImageError(false);
    setCopied(false);
  }, [record]);

  useEffect(() => {
    if (!record) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [record, onClose]);

  const entries = useMemo(() => {
    if (!record) return [];
    return Object.entries(record).sort(([a], [b]) => {
      const priority = [
        'id',
        'uid',
        'clean_display_name',
        'commercial_name',
        'descricao',
        'descricao_original',
        'brand',
        'marca',
        'gtin',
        'gtin_source',
        'categoria_macro',
        'subcategoria',
        'produto_generico',
        'product_type_key',
        'onde_guardamos_efetivo',
        'price_basis',
        'catalog_status',
        'status',
        'manual_override',
        'needs_review',
        'gpc',
        'ncm',
        'created_at',
        'updated_at',
      ];
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }, [record]);

  const basalSummary = useMemo(() => {
    if (!record) return null;
    return extractBasalV6SummaryFromRow(record);
  }, [record]);

  if (!record) return null;

  const resolvedTitle =
    title ||
    (typeof record.clean_display_name === 'string' && record.clean_display_name.trim()) ||
    (typeof record.commercial_name === 'string' && record.commercial_name.trim()) ||
    (typeof record.descricao === 'string' && record.descricao.trim()) ||
    (typeof record.rede === 'string' && record.rede.trim()) ||
    (typeof record.id === 'string' && record.id.trim()) ||
    'Detalhes do Registro';

  const imageUrl =
    (typeof record.image_url === 'string' && record.image_url.trim()) ||
    (typeof record.foto === 'string' && record.foto.trim()) ||
    (typeof record.foto_url === 'string' && record.foto_url.trim()) ||
    null;

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(record, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard indisponível no ambiente
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40"
      role="dialog"
      aria-modal="true"
      aria-labelledby="record-detail-drawer-title"
      onClick={onClose}
    >
      <aside
        className="flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Cabeçalho */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div className="flex items-start gap-3.5 min-w-0">
            {imageUrl && !imageError && (
              <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                <img
                  src={imageUrl}
                  alt={resolvedTitle}
                  referrerPolicy="no-referrer"
                  onError={() => setImageError(true)}
                  className="h-full w-full object-contain p-1"
                />
              </div>
            )}
            <div className="min-w-0">
              <h3
                id="record-detail-drawer-title"
                className="font-display text-base font-bold text-slate-900 truncate"
              >
                {resolvedTitle}
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 font-mono truncate">
                {subtitle ? `${subtitle} · ` : ''}
                ID: {String(record.id ?? '—')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar detalhes do registro"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Barra de controles: Campos Estruturados vs JSON + Ações */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-6 py-2.5">
          <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/70 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('fields')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                viewMode === 'fields'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <ListTree className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Campos ({entries.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('json')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                viewMode === 'json'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>JSON Completo</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {secondaryAction && (
              <button
                type="button"
                onClick={() => secondaryAction.onClick()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Pencil className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
                <span>{secondaryAction.label}</span>
              </button>
            )}
            {primaryAction && (
              <button
                type="button"
                onClick={() => {
                  primaryAction.onClick();
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
              >
                <span>{primaryAction.label}</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopyJson()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap"
            >
              {copied ? (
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
          </div>
        </div>

        {basalSummary && <HouseholdBasalProfileDetailCard summary={basalSummary} />}

        {/* Corpo */}
        <div className="flex-1 overflow-y-auto">
          {viewMode === 'fields' ? (
            <dl className="divide-y divide-slate-100">
              {entries.map(([key, value]) => {
                const isComplex =
                  value !== null &&
                  typeof value === 'object' &&
                  !(
                    Array.isArray(value) &&
                    value.every((i) => typeof i === 'string' || typeof i === 'number')
                  );
                const formatted = renderFieldValue(value);
                return (
                  <div
                    key={key}
                    className="grid grid-cols-1 gap-1 px-6 py-3 sm:grid-cols-[200px_1fr] sm:gap-4 hover:bg-slate-50/70"
                  >
                    <dt className="text-xs font-medium text-slate-500 break-words">
                      <span className="text-slate-700 font-semibold">{formatFieldLabel(key)}</span>
                      <span className="block font-mono text-[10px] text-slate-400">{key}</span>
                    </dt>
                    <dd className="text-xs text-slate-900 min-w-0 break-words tabular-nums">
                      {isComplex ? (
                        <pre className="overflow-x-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-slate-100 leading-relaxed">
                          {formatted}
                        </pre>
                      ) : typeof value === 'string' && /^https?:\/\//i.test(value) ? (
                        <a
                          href={value}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-[11px] text-emerald-700 underline underline-offset-2 break-all hover:text-emerald-900"
                        >
                          {value}
                        </a>
                      ) : (
                        <span
                          className={
                            typeof value === 'boolean'
                              ? value
                                ? 'font-semibold text-emerald-700'
                                : 'text-slate-500'
                              : key.includes('key') ||
                                  key.includes('id') ||
                                  key === 'gtin' ||
                                  key === 'ncm' ||
                                  key === 'gpc' ||
                                  key.endsWith('_at')
                                ? 'font-mono text-[11px] text-slate-800'
                                : 'text-slate-900'
                          }
                        >
                          {formatted}
                        </span>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          ) : (
            <div className="h-full bg-slate-950 p-5 text-xs text-slate-100">
              <pre className="font-mono whitespace-pre-wrap break-words leading-relaxed">
                {JSON.stringify(record, null, 2)}
              </pre>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
