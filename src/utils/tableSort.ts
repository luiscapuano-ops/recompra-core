export type SortDirection = 'asc' | 'desc';

export type SortColumnType = 'date' | 'number' | 'text' | 'boolean';

export interface TableSortState {
  key: string;
  direction: SortDirection;
}

export const DEFAULT_TABLE_SORT: TableSortState = {
  key: 'updated_at',
  direction: 'desc',
};

function isEmptySortValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length === 0 || trimmed === '—' || trimmed === '-';
  }
  if (typeof value === 'number') {
    return !Number.isFinite(value);
  }
  return false;
}

export function parseSortableTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed === '—' || trimmed === '-') return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseSortableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value
      .trim()
      .replace(/^R\$\s*/i, '')
      .replace(/\s+/g, '');
    if (!cleaned || cleaned === '—' || cleaned === '-') return null;
    // Suporta formato pt-BR (ex.: "1.234,56") ou formato padrão ("1234.56")
    const normalized =
      cleaned.includes(',') && cleaned.includes('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.includes(',')
          ? cleaned.replace(',', '.')
          : cleaned;
    const n = Number(normalized);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Ordena linhas de tabela respeitando o tipo real do dado:
 * - `date`: ordena pelo timestamp ISO/epoch real (nunca por string DD/MM/AA)
 * - `number`: ordena numericamente
 * - `boolean`: ordena booleano
 * - `text`: ordena via `localeCompare('pt-BR', { sensitivity: 'base' })`
 * - Valores vazios (`null`, `undefined`, `''`, `'—'`) ficam SEMPRE ao final.
 */
export function sortTableRows<T extends Record<string, unknown>>(
  rows: ReadonlyArray<T>,
  sort: TableSortState,
  columnType: SortColumnType,
  accessor?: (row: T) => unknown,
): T[] {
  const dirMultiplier = sort.direction === 'asc' ? 1 : -1;

  const indexed = rows.map((row, index) => ({
    row,
    index,
    raw: accessor ? accessor(row) : row[sort.key],
  }));

  indexed.sort((a, b) => {
    const aEmpty = isEmptySortValue(a.raw);
    const bEmpty = isEmptySortValue(b.raw);
    if (aEmpty && bEmpty) return a.index - b.index;
    if (aEmpty) return 1;
    if (bEmpty) return -1;

    if (columnType === 'date') {
      const aMs = parseSortableTimestampMs(a.raw);
      const bMs = parseSortableTimestampMs(b.raw);
      if (aMs === null && bMs === null) return a.index - b.index;
      if (aMs === null) return 1;
      if (bMs === null) return -1;
      if (aMs !== bMs) return (aMs - bMs) * dirMultiplier;
      return a.index - b.index;
    }

    if (columnType === 'number') {
      const aNum = parseSortableNumber(a.raw);
      const bNum = parseSortableNumber(b.raw);
      if (aNum === null && bNum === null) return a.index - b.index;
      if (aNum === null) return 1;
      if (bNum === null) return -1;
      if (aNum !== bNum) return (aNum - bNum) * dirMultiplier;
      return a.index - b.index;
    }

    if (columnType === 'boolean') {
      const aBool = a.raw === true ? 1 : a.raw === false ? 0 : null;
      const bBool = b.raw === true ? 1 : b.raw === false ? 0 : null;
      if (aBool === null && bBool === null) return a.index - b.index;
      if (aBool === null) return 1;
      if (bBool === null) return -1;
      if (aBool !== bBool) return (aBool - bBool) * dirMultiplier;
      return a.index - b.index;
    }

    const aStr = typeof a.raw === 'string' ? a.raw : JSON.stringify(a.raw) ?? String(a.raw);
    const bStr = typeof b.raw === 'string' ? b.raw : JSON.stringify(b.raw) ?? String(b.raw);
    const cmp = aStr.localeCompare(bStr, 'pt-BR', { sensitivity: 'base', numeric: true });
    if (cmp !== 0) return cmp * dirMultiplier;
    return a.index - b.index;
  });

  return indexed.map((entry) => entry.row);
}

/**
 * Alterna a direção de ordenação ao clicar no cabeçalho de uma coluna.
 */
export function toggleTableSort(current: TableSortState, nextKey: string): TableSortState {
  if (current.key === nextKey) {
    return {
      key: nextKey,
      direction: current.direction === 'asc' ? 'desc' : 'asc',
    };
  }
  return {
    key: nextKey,
    direction: 'asc',
  };
}

/**
 * Infere automaticamente o tipo de ordenação para colunas dinâmicas (sub-abas extras).
 */
export function inferDynamicColumnType(
  key: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): SortColumnType {
  const lower = key.toLowerCase();
  if (
    lower === 'created_at' ||
    lower === 'updated_at' ||
    lower.endsWith('_at') ||
    lower.endsWith('at') && /(created|updated|closed|finished|started|synced|date)at$/i.test(key) ||
    lower.includes('data_') ||
    lower.includes('date') ||
    lower.endsWith('_em')
  ) {
    return 'date';
  }

  let numberCount = 0;
  let booleanCount = 0;
  let dateStringCount = 0;
  let nonEmptyCount = 0;

  for (const row of rows) {
    const val = row[key];
    if (isEmptySortValue(val)) continue;
    nonEmptyCount += 1;
    if (typeof val === 'number' && Number.isFinite(val)) {
      numberCount += 1;
    } else if (typeof val === 'boolean') {
      booleanCount += 1;
    } else if (
      typeof val === 'string' &&
      /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2})/.test(val.trim()) &&
      parseSortableTimestampMs(val) !== null
    ) {
      dateStringCount += 1;
    }
    if (nonEmptyCount >= 25) break;
  }

  if (nonEmptyCount === 0) return 'text';
  if (dateStringCount === nonEmptyCount) return 'date';
  if (numberCount === nonEmptyCount) return 'number';
  if (booleanCount === nonEmptyCount) return 'boolean';
  return 'text';
}
