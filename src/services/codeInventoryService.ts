import fs from 'node:fs';
import path from 'node:path';

export const CODE_INVENTORY_APP_NAME = 'recompra-core';
export const CODE_INVENTORY_OPT_IN_ENV_VAR = 'ENABLE_ADMIN_CODE_INVENTORY';
export const CODE_INVENTORY_TOP_PRODUCTION_LIMIT = 15;

const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  'dist',
  '.git',
  '.next',
  'coverage',
]);

export interface CodeInventoryFileEntry {
  relativePath: string;
  folder: string;
  fileName: string;
  extension: '.ts' | '.tsx';
  kind: 'production' | 'test';
  lines: number;
  exports: string[];
  summary: string;
}

export interface CodeInventoryQuantitativeSummary {
  productionFiles: number;
  productionLines: number;
  testFiles: number;
  testLines: number;
  totalFiles: number;
  totalLines: number;
}

export interface CodeInventoryReport {
  appName: string;
  generatedAtIso: string;
  filename: string;
  geminiMdIncluded: boolean;
  geminiMdContent: string;
  summary: CodeInventoryQuantitativeSummary;
  topProductionFiles: CodeInventoryFileEntry[];
  filesByFolder: Record<string, CodeInventoryFileEntry[]>;
  markdown: string;
}

export interface GenerateCodeInventoryOptions {
  rootDir?: string;
  now?: Date;
  topLimit?: number;
}

function isPathInsideRoot(candidatePath: string, resolvedRoot: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate === resolvedRoot ||
    resolvedCandidate.startsWith(resolvedRoot + path.sep)
  );
}

function safeLstatInsideRoot(
  candidatePath: string,
  resolvedRoot: string,
): fs.Stats | null {
  if (!isPathInsideRoot(candidatePath, resolvedRoot)) {
    return null;
  }
  try {
    const stat = fs.lstatSync(candidatePath);
    if (stat.isSymbolicLink()) {
      return null;
    }
    return stat;
  } catch {
    return null;
  }
}

export function isCodeInventoryEnabled(
  envSource: NodeJS.ProcessEnv = process.env,
): boolean {
  const nodeEnv = (envSource.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    return (
      (envSource[CODE_INVENTORY_OPT_IN_ENV_VAR] ?? '').trim().toLowerCase() ===
      'true'
    );
  }
  return true;
}

export function hasCodeInventorySourceDir(rootDir: string = process.cwd()): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const srcDir = path.resolve(resolvedRoot, 'src');
  const stat = safeLstatInsideRoot(srcDir, resolvedRoot);
  return stat !== null && stat.isDirectory();
}

export function formatCodeInventoryFilename(now: Date = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return `${CODE_INVENTORY_APP_NAME}-raio-x-${yyyy}-${mm}-${dd}.md`;
}

export function isTestSourceFile(relativePosixPath: string): boolean {
  const segments = relativePosixPath.split('/');
  if (segments.some((seg) => seg === '__tests__')) {
    return true;
  }
  const baseName = segments[segments.length - 1] ?? '';
  return /\.test\.(?:ts|tsx)$/i.test(baseName) || /\.spec\.(?:ts|tsx)$/i.test(baseName);
}

export function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n/g, '\n');
  const withoutTrailingNewline = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  if (withoutTrailingNewline.length === 0) return 0;
  return withoutTrailingNewline.split('\n').length;
}

export function extractPrimaryExports(content: string, maxExports = 6): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  const add = (name: string | undefined) => {
    if (!name) return;
    const clean = name.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push(clean);
  };

  const declRegex =
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = declRegex.exec(content)) !== null) {
    add(match[1]);
    if (results.length >= maxExports) return results;
  }

  const namedListRegex = /^\s*export\s+(?:type\s+)?\{([^}]+)\}/gm;
  while ((match = namedListRegex.exec(content)) !== null) {
    const body = match[1] ?? '';
    for (const part of body.split(',')) {
      const cleaned = part.replace(/^type\s+/i, '').trim();
      const aliasParts = cleaned.split(/\s+as\s+/i);
      const exportedName = (aliasParts[1] ?? aliasParts[0] ?? '').trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportedName)) {
        add(exportedName);
        if (results.length >= maxExports) return results;
      }
    }
  }

  return results;
}

export function extractTopCommentSummary(content: string): string | null {
  const trimmed = content.trimStart();
  if (trimmed.startsWith('/**') || trimmed.startsWith('/*')) {
    const endIdx = trimmed.indexOf('*/');
    if (endIdx > 2) {
      const rawBlock = trimmed.slice(2, endIdx);
      const lines = rawBlock
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*\*+\s?/, '').trim())
        .filter((line) => line.length > 0 && !line.startsWith('@') && !/^[-=]{3,}$/.test(line));
      if (lines.length > 0) {
        return truncateSummary(lines[0]!);
      }
    }
  }

  const singleLineComments: string[] = [];
  for (const line of trimmed.split(/\r?\n/).slice(0, 8)) {
    const t = line.trim();
    if (t.startsWith('//')) {
      const body = t.replace(/^\/\/+\s?/, '').trim();
      if (body.length > 0 && !/^[-=]{3,}$/.test(body)) {
        singleLineComments.push(body);
      }
    } else if (t.length > 0) {
      break;
    }
  }
  if (singleLineComments.length > 0) {
    return truncateSummary(singleLineComments[0]!);
  }

  return null;
}

function truncateSummary(text: string, maxLen = 110): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1).trimEnd()}…`;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function inferLayerLabel(folder: string): string {
  if (folder === 'src') return 'raiz-src';
  const parts = folder.split('/');
  return parts.length >= 2 ? parts.slice(1).join('/') : folder;
}

function collectSourceFiles(resolvedRoot: string): CodeInventoryFileEntry[] {
  const srcRoot = path.resolve(resolvedRoot, 'src');
  const srcStat = safeLstatInsideRoot(srcRoot, resolvedRoot);
  if (!srcStat || !srcStat.isDirectory()) {
    throw new Error('Diretório src/ não encontrado na raiz do projeto.');
  }

  const entries: CodeInventoryFileEntry[] = [];

  const walk = (currentDir: string): void => {
    let dirItems: fs.Dirent[];
    try {
      dirItems = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (item.isSymbolicLink()) {
        continue;
      }
      if (IGNORED_DIRECTORY_NAMES.has(item.name)) {
        continue;
      }

      const fullPath = path.resolve(currentDir, item.name);
      const stat = safeLstatInsideRoot(fullPath, resolvedRoot);
      if (!stat) {
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }

      if (!stat.isFile()) {
        continue;
      }

      const ext = path.extname(item.name).toLowerCase();
      if (ext !== '.ts' && ext !== '.tsx') {
        continue;
      }

      let content: string;
      try {
        content = fs.readFileSync(fullPath, 'utf-8');
      } catch {
        continue;
      }

      const relativePosixPath = path
        .relative(resolvedRoot, fullPath)
        .split(path.sep)
        .join('/');
      const folderPosix = path.posix.dirname(relativePosixPath);
      const kind: 'production' | 'test' = isTestSourceFile(relativePosixPath)
        ? 'test'
        : 'production';
      const lines = countFileLines(content);
      const exportsList = extractPrimaryExports(content, 6);
      const commentSummary = extractTopCommentSummary(content);
      const fallbackSummary =
        exportsList.length > 0
          ? `Exports: ${exportsList.slice(0, 4).join(', ')}`
          : 'Módulo interno sem exports nomeados';

      entries.push({
        relativePath: relativePosixPath,
        folder: folderPosix,
        fileName: item.name,
        extension: ext as '.ts' | '.tsx',
        kind,
        lines,
        exports: exportsList,
        summary: commentSummary ?? fallbackSummary,
      });
    }
  };

  walk(srcRoot);
  return entries;
}

function readRootGeminiMd(resolvedRoot: string): { exists: boolean; content: string } {
  const geminiPath = path.resolve(resolvedRoot, 'GEMINI.md');
  const stat = safeLstatInsideRoot(geminiPath, resolvedRoot);
  if (!stat || !stat.isFile()) {
    return { exists: false, content: '' };
  }
  try {
    return { exists: true, content: fs.readFileSync(geminiPath, 'utf-8').trim() };
  } catch {
    return { exists: false, content: '' };
  }
}

export function generateCodeInventoryMarkdown(
  options?: GenerateCodeInventoryOptions,
): CodeInventoryReport {
  const resolvedRoot = path.resolve(options?.rootDir ?? process.cwd());
  const now = options?.now ?? new Date();
  const topLimit =
    typeof options?.topLimit === 'number' &&
    Number.isFinite(options.topLimit) &&
    options.topLimit >= 1
      ? Math.floor(options.topLimit)
      : CODE_INVENTORY_TOP_PRODUCTION_LIMIT;

  const generatedAtIso = now.toISOString();
  const filename = formatCodeInventoryFilename(now);
  const geminiMd = readRootGeminiMd(resolvedRoot);
  const allEntries = collectSourceFiles(resolvedRoot);

  const productionEntries = allEntries.filter((e) => e.kind === 'production');
  const testEntries = allEntries.filter((e) => e.kind === 'test');

  const productionLines = productionEntries.reduce((acc, e) => acc + e.lines, 0);
  const testLines = testEntries.reduce((acc, e) => acc + e.lines, 0);

  const summary: CodeInventoryQuantitativeSummary = {
    productionFiles: productionEntries.length,
    productionLines,
    testFiles: testEntries.length,
    testLines,
    totalFiles: allEntries.length,
    totalLines: productionLines + testLines,
  };

  const topProductionFiles = [...productionEntries]
    .sort((a, b) => {
      if (b.lines !== a.lines) return b.lines - a.lines;
      return a.relativePath.localeCompare(b.relativePath);
    })
    .slice(0, topLimit);

  const filesByFolder: Record<string, CodeInventoryFileEntry[]> = {};
  const folderNames = Array.from(new Set(allEntries.map((e) => e.folder))).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const folder of folderNames) {
    filesByFolder[folder] = allEntries
      .filter((e) => e.folder === folder)
      .sort((a, b) => {
        if (b.lines !== a.lines) return b.lines - a.lines;
        return a.fileName.localeCompare(b.fileName);
      });
  }

  const md: string[] = [];
  md.push(`# Raio-X de Código — ${CODE_INVENTORY_APP_NAME}`);
  md.push('');
  md.push(`- **Aplicação:** \`${CODE_INVENTORY_APP_NAME}\``);
  md.push(`- **Gerado em (UTC):** \`${generatedAtIso}\``);
  md.push(`- **Arquivo:** \`${filename}\``);
  md.push('');

  md.push('---');
  md.push('');
  md.push('## Diretrizes do Repositório (`GEMINI.md`)');
  md.push('');
  if (geminiMd.exists && geminiMd.content.length > 0) {
    md.push(geminiMd.content);
  } else {
    md.push('_Arquivo `GEMINI.md` não encontrado na raiz do projeto._');
  }
  md.push('');

  md.push('---');
  md.push('');
  md.push('## Resumo Quantitativo (`src/`)');
  md.push('');
  md.push('| Categoria | Arquivos | Linhas |');
  md.push('| --- | ---: | ---: |');
  md.push(
    `| Produção (\`src/**/*.{ts,tsx}\`, sem \`*.test.*\` / \`__tests__\`) | ${summary.productionFiles} | ${summary.productionLines} |`,
  );
  md.push(`| Testes (\`*.test.*\`, \`*.spec.*\`, \`__tests__\`) | ${summary.testFiles} | ${summary.testLines} |`);
  md.push(`| **Total** | **${summary.totalFiles}** | **${summary.totalLines}** |`);
  md.push('');

  md.push(`## Top ${topLimit} Maiores Arquivos de Produção`);
  md.push('');
  if (topProductionFiles.length === 0) {
    md.push('_Nenhum arquivo de produção encontrado em `src/`._');
  } else {
    md.push('| # | Arquivo | Linhas | Pasta / Camada | Resumo |');
    md.push('| ---: | --- | ---: | --- | --- |');
    topProductionFiles.forEach((entry, idx) => {
      md.push(
        `| ${idx + 1} | \`${escapeMarkdownCell(entry.relativePath)}\` | ${entry.lines} | \`${escapeMarkdownCell(inferLayerLabel(entry.folder))}\` | ${escapeMarkdownCell(entry.summary)} |`,
      );
    });
  }
  md.push('');

  md.push('## Inventário Completo de `src/` por Pasta');
  md.push('');
  for (const folder of folderNames) {
    const folderFiles = filesByFolder[folder] ?? [];
    const folderLines = folderFiles.reduce((acc, f) => acc + f.lines, 0);
    md.push(`### \`${folder}/\` (${folderFiles.length} arquivos · ${folderLines} linhas)`);
    md.push('');
    md.push('| Arquivo | Tipo | Linhas | Principais Exports |');
    md.push('| --- | --- | ---: | --- |');
    for (const file of folderFiles) {
      const tipo = file.kind === 'test' ? 'Teste' : 'Produção';
      const exportsCell =
        file.exports.length > 0
          ? file.exports.map((ex) => `\`${escapeMarkdownCell(ex)}\``).join(', ')
          : '—';
      md.push(
        `| \`${escapeMarkdownCell(file.fileName)}\` | ${tipo} | ${file.lines} | ${exportsCell} |`,
      );
    }
    md.push('');
  }

  return {
    appName: CODE_INVENTORY_APP_NAME,
    generatedAtIso,
    filename,
    geminiMdIncluded: geminiMd.exists,
    geminiMdContent: geminiMd.content,
    summary,
    topProductionFiles,
    filesByFolder,
    markdown: md.join('\n'),
  };
}
