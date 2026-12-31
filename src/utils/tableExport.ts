import writeXlsxFile, { type Row, type SheetData } from 'write-excel-file/universal';
import { sanitizeSpreadsheetCell } from '../engines/ingestion.ts';

const PRIORITY_COLUMNS: ReadonlyArray<string> = [
  'id',
  'rede',
  'descricao',
  'product_type_key',
  'display_name',
  'categoria_macro',
  'subcategoria',
  'produto_generico',
  'product_type_label',
  'onde_guardamos_efetivo',
  'preco_oferta',
  'preco_regular',
  'desconto_percent',
  'base_peso',
  'price_basis',
  'net_quantity_base',
  'store_category_path',
  'manual_override',
  'urgency_status',
  'days_until_next',
  'unidade_efetiva',
  'quantidade_normalizada',
  'preco_unitario_efetivo',
  'historical_price',
  'data_emissao',
  'created_at',
  'updated_at',
];

export interface MarkdownExportParams {
  collectionName: string;
  rows: ReadonlyArray<Record<string, unknown>>;
  columns?: string[];
  projectId?: string;
  databaseId?: string;
}

export interface XlsxExportParams {
  collectionName: string;
  rows: ReadonlyArray<Record<string, unknown>>;
  columns?: string[];
}

/**
 * Extrai colunas visíveis de forma determinística priorizando os campos centrais
 * da taxonomia, precificação e recompra.
 */
export function extractTableColumns(
  rows: ReadonlyArray<Record<string, unknown>>,
): string[] {
  const discovered = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        discovered.add(key);
      }
    }
  }

  const ordered: string[] = [];
  for (const preferred of PRIORITY_COLUMNS) {
    if (discovered.has(preferred)) {
      ordered.push(preferred);
      discovered.delete(preferred);
    }
  }

  const remaining = Array.from(discovered).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...remaining];
}

export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function escapeMarkdownCell(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function sanitizeSheetName(collectionName: string): string {
  const cleaned = collectionName
    .replace(/[[\]:*?/\\]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 31);
  return cleaned.length > 0 ? cleaned : 'Dados';
}

/**
 * Converte linhas de uma coleção/tabela em documento Markdown (GFM) pronto para download.
 */
export function exportRowsToMarkdown(params: MarkdownExportParams): string {
  const projectId = params.projectId ?? 'zinc-shard-226315';
  const databaseId = params.databaseId ?? 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318';
  const columns =
    params.columns && params.columns.length > 0
      ? params.columns
      : extractTableColumns(params.rows);

  const lines: string[] = [
    `# Exportação Firestore — \`${params.collectionName}\``,
    '',
    `- **Projeto:** \`${projectId}\``,
    `- **Base Firestore:** \`${databaseId}\``,
    `- **Registros exibidos:** ${params.rows.length}`,
    '',
  ];

  if (params.rows.length === 0 || columns.length === 0) {
    lines.push('_Nenhum documento encontrado para os filtros aplicados._', '');
    return lines.join('\n');
  }

  lines.push(`| ${columns.map((col) => escapeMarkdownCell(col)).join(' | ')} |`);
  lines.push(`| ${columns.map(() => '---').join(' | ')} |`);

  for (const row of params.rows) {
    const cells = columns.map((col) => escapeMarkdownCell(formatCellValue(row[col])));
    lines.push(`| ${cells.join(' | ')} |`);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Converte linhas de uma coleção/tabela em arquivo `.xlsx` (Blob OOXML),
 * sanitizando todas as células textuais contra injeção de fórmulas em planilhas.
 */
export async function exportRowsToXlsxBlob(params: XlsxExportParams): Promise<Blob> {
  const columns =
    params.columns && params.columns.length > 0
      ? params.columns
      : extractTableColumns(params.rows);

  const effectiveColumns = columns.length > 0 ? columns : ['id'];

  const headerRow: Row = effectiveColumns.map((col) => ({
    value: sanitizeSpreadsheetCell(col),
    fontWeight: 'bold' as const,
  }));

  const dataRows: Row[] = params.rows.map((row) =>
    effectiveColumns.map((col) => {
      const raw = row[col];
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return { type: Number, value: raw };
      }
      if (typeof raw === 'boolean') {
        return { type: Boolean, value: raw };
      }
      const text = formatCellValue(raw);
      return {
        type: String,
        value: sanitizeSpreadsheetCell(text),
      };
    }),
  );

  const sheetData: SheetData = [headerRow, ...dataRows];
  const columnWidths = effectiveColumns.map((col) => ({
    width: Math.min(Math.max(col.length + 6, 16), 44),
  }));

  return writeXlsxFile(sheetData, {
    sheet: sanitizeSheetName(params.collectionName),
    columns: columnWidths,
  }).toBlob();
}

function escapeCsvCell(raw: string): string {
  const safe = sanitizeSpreadsheetCell(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Converte linhas em CSV UTF-8 (com BOM para Excel PT-BR) sanitizando células contra injeção de fórmulas.
 */
export function exportRowsToCsv(params: XlsxExportParams): string {
  const columns =
    params.columns && params.columns.length > 0
      ? params.columns
      : extractTableColumns(params.rows);
  const effectiveColumns = columns.length > 0 ? columns : ['id'];

  const lines: string[] = [effectiveColumns.map((col) => escapeCsvCell(col)).join(',')];
  for (const row of params.rows) {
    lines.push(
      effectiveColumns.map((col) => escapeCsvCell(formatCellValue(row[col]))).join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * Serializa o dataset completo em JSON formatado para download local.
 */
export function exportRowsToJson(params: {
  collectionName: string;
  rows: ReadonlyArray<Record<string, unknown>>;
}): string {
  return JSON.stringify(
    {
      collection: params.collectionName,
      exported_at: new Date().toISOString(),
      total: params.rows.length,
      items: params.rows,
    },
    null,
    2,
  );
}

/**
 * Gera a documentação técnica consolidada do `recompra-core` em Markdown.
 */
export function buildProjectDocumentationMarkdown(params?: {
  projectId?: string;
  databaseId?: string;
}): string {
  const projectId = params?.projectId ?? 'zinc-shard-226315';
  const databaseId = params?.databaseId ?? 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318';

  return [
    '# recompra-core — Documentação Técnica Operacional',
    '',
    '## 1. Visão Geral da Arquitetura',
    '- **Serviço:** `recompra-core` (Node.js >= 18 / Node 22 ESM com TypeScript estrito `strict: true`).',
    '- **Infraestrutura-alvo:** Google Cloud Run / Cloud Functions v2 (container multi-stage com usuário não-root `USER node`).',
    `- **Projeto Firebase / GCP:** \`${projectId}\``,
    `- **Base Firestore Native:** \`${databaseId}\``,
    '- **Credenciais:** Application Default Credentials (ADC) em produção no Google Cloud e `FIREBASE_SERVICE_ACCOUNT_KEY` opcional para desenvolvimento local.',
    '',
    '## 2. Motores Puros e Pipeline (Etapas 2A, 2B e 3)',
    '- **`src/engines/ingestion.ts`**: remove cabeçalhos/rodapés SEFAZ-SP, URLs, chaves de acesso de 44 dígitos e CNPJs; expande abreviações fiscais (`QJO`, `CERV`, `REFRIG`, `BISC`, `CR DENTAL`); detecta unidades e multipacks; sanitiza células contra injeção de fórmulas (`=`, `+`, `-`, `@`, tab/CR).',
    '- **`src/engines/taxonomy.ts`**: resolve a hierarquia de 5 níveis (`categoria_macro` -> `subcategoria` -> `produto_generico` -> `product_type_key` / `product_type_label` -> `SKU/EAN`) e cômodo (`onde_guardamos_efetivo`), seguindo precedência estrita (`manual_override` > catálogo/GTIN/GPC > núcleo semântico > curadoria) e bloqueando vínculos cruzados antigos.',
    '- **`src/engines/unitPricing.ts`**: trava anti-batata 115g (`isTrueWeighableKg` / `calculateNormalizedQuantity`) e regra Anti-Veja de comparação simétrica de packs (`calculateSymmetricSavings`).',
    '- **`src/engines/repurchase.ts`**: Motor de Previsão 3.0 (`evaluateUrgencyStatus` com expiração de `quero_comprar` após compra posterior ou `daysUntilNext > 5`) e limpeza de cesta recorrente (`filterCleanRecurringBasket`).',
    '- **`src/engines/marketCache.ts`**: cache de preços de 12h com fallback silencioso em erros/429 e expansão bidirecional de sinônimos comerciais.',
    '- **`src/jobs/reprocessPipeline.ts` e `src/jobs/firestoreRepo.ts`**: pipeline idempotente (`idempotency_key` e `dry_run`) com transações no Firestore.',
    '',
    '## 3. Coleções Principais no Firestore',
    '- `global_products_catalog`: catálogo global de produtos (schema canônico de 22 campos).',
    '- `store_sku_index`: índice determinístico de SKUs, preços e estoque das 4 redes.',
    '- `product_taxonomy`: taxonomia comercial fechada de nós canônicos.',
    '- `users/{uid}/compras`, `users/{uid}/itens_expandidos`, `users/{uid}/preferencias_itens`: histórico fiscal, itens expandidos e cesta recorrente por usuário.',
    '- `pipeline_runs`: auditoria e trava de idempotência das execuções do pipeline.',
    '',
    '## 4. Rotas HTTP (`/api/v1/*` e `/api/admin/*`)',
    '- `GET /api/v1/health`: readiness do serviço, projeto e base Firestore ativa.',
    '- `POST /api/v1/ingest-preview`: pré-visualização stateless de higienização, taxonomia, unidade e economia simétrica (validado com `zod`).',
    '- `POST /api/v1/urgency-evaluate`: limpeza da cesta recorrente e cálculo de urgência.',
    '- `POST /api/v1/reprocess`: executa o pipeline idempotente (`dry_run: true` para simulação sem escrita; escrita protegida por `RECOMPRA_API_TOKEN`).',
    '- `GET /api/admin/collections`, `GET /api/admin/users`, `GET /api/admin/users/:uid/subcollections` e `GET /api/admin/collections/documents`: descoberta automática de coleções raiz, usuários (`users/{uid}`) e subcoleções reais do Firestore.',
    '- `PATCH /api/admin/collections/document`: edição pontual validada via `zod` respeitando e sinalizando `manual_override`.',
    '',
    '## 5. Segurança, `RECOMPRA_API_TOKEN` e `manual_override`',
    '- **Curadoria soberana (`manual_override === true`)**: documentos marcados como `manual_override: true` têm seus campos taxonômicos (`categoria_macro`, `subcategoria`, `produto_generico`, `product_type_key`, `product_type_label`, `onde_guardamos_efetivo`, `display_name`) protegidos contra sobrescrita pelo pipeline e exigem confirmação explícita (`confirm_override_edit: true`) em edições administrativas.',
    '- **Proteção de acesso e escrita (`RECOMPRA_API_TOKEN`)**: quando configurado via Secret Manager no Cloud Run, todas as rotas `/api/admin/*` e operações de escrita (`POST /api/v1/reprocess` com `dry_run: false`) exigem `Authorization: Bearer <token>` validado em tempo constante.',
    '- **Privilégio mínimo no IAM**: conceda apenas `roles/datastore.user` (ou `roles/datastore.viewer` para leitura) à conta de serviço no IAM de `zinc-shard-226315`.',
    '',
  ].join('\n');
}
