import { FieldPath } from 'firebase-admin/firestore';
import {
  db,
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
} from '../src/config/firebase.ts';

interface IndexDocRow {
  id: string;
  storeId: string;
  title: string;
  titleNorm: string;
  mappedKey: string | null;
  categoryPath: string | null;
  price: number | null;
  inStock: boolean;
  updatedAt: string | null;
  lastSeenAt: string | null;
  scrapedAt: string | null;
  createdAt: string | null;
  docUpdateTime: string | null;
}

interface TaxonomyNodeRow {
  id: string;
  key: string;
  active: boolean;
  quotable: boolean;
  label: string;
  categoria: string | null;
}

function toIsoDateString(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof val === 'object' && val !== null) {
    const maybeTs = val as { toDate?: () => Date; _seconds?: number; seconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      const d = maybeTs.toDate();
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const secs = maybeTs._seconds ?? maybeTs.seconds;
    if (typeof secs === 'number') {
      return new Date(secs * 1000).toISOString();
    }
  }
  return null;
}

function dayBucket(iso: string | null): string {
  if (!iso) return 'SEM_DATA';
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1]!;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'DATA_INVALIDA';
  return d.toISOString().slice(0, 10);
}

function stripAccents(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function normalizeText(value: string): string {
  return stripAccents(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readString(raw: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function readValidPrice(raw: Record<string, unknown>): number | null {
  for (const key of ['price', 'totalPrice', 'effective_price', 'promo_price', 'regular_price']) {
    const val = raw[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return null;
}

function resolveStoreId(docId: string, raw: Record<string, unknown>): string {
  const fromField = readString(raw, ['network', 'store_id', 'storeId', 'rede']);
  if (fromField) return fromField.toLowerCase();
  const idx = docId.indexOf('__');
  if (idx > 0) return docId.slice(0, idx).toLowerCase();
  return 'unknown';
}

function hasAnyTerm(titleNorm: string, terms: ReadonlyArray<string>): boolean {
  const padded = ` ${titleNorm} `;
  for (const rawTerm of terms) {
    const t = normalizeText(rawTerm);
    if (!t) continue;
    if (t.includes(' ')) {
      if (padded.includes(` ${t} `)) return true;
    } else if (t.length <= 4) {
      if (padded.includes(` ${t} `)) return true;
    } else {
      // Para termos mais longos como "incrive" (incrível) ou "cabernet", aceita prefixo de palavra
      if (padded.includes(` ${t}`)) return true;
    }
  }
  return false;
}

const PROCESSED_TOMATO_TERMS = [
  'pelado',
  'pelati',
  'molho',
  'extrato',
  'passata',
  'polpa',
  'concentrado',
  'lata',
  'enlatado',
  'seco',
  'desidratado',
  'pomodoro',
  'sugo',
  'ketchup',
  'catchup',
  'sopa',
  'creme de tomate',
  'biscoito',
  'salgadinho',
  'batata',
  'chips',
  'tempero',
  'caldo',
  'macarrao',
  'massa',
  'pizza',
  'lasanha',
  'sardinha',
  'atum',
  'cavalinha',
  'queijo',
  'pate',
  'bruschetta',
  'antepasto',
  'gelei',
  'suco',
];

const CANNED_OR_SAUCE_TOMATO_TERMS = [
  'pelado',
  'pelati',
  'molho',
  'extrato',
  'passata',
  'polpa',
  'concentrado',
  'enlatado',
  'lata',
  'seco',
  'pomodoro',
  'sugo',
];

const STOPWORDS_PREFIX = new Set([
  'a',
  'o',
  'as',
  'os',
  'de',
  'da',
  'do',
  'das',
  'dos',
  'e',
  'em',
  'com',
  'sem',
  'para',
  'por',
  'no',
  'na',
  'kit',
  'pack',
  'combo',
  'c',
  's',
]);

async function loadAllStoreSkuIndexReadOnly(): Promise<IndexDocRow[]> {
  const PAGE_SIZE = 2500;
  const rows: IndexDocRow[] = [];
  let lastDocId: string | null = null;

  while (true) {
    let query = db
      .collection('store_sku_index')
      .select(
        'network',
        'store_id',
        'storeId',
        'store_product_name',
        'title',
        'name',
        'mapped_product_type_key',
        'store_category_path',
        'categoryPath',
        'price',
        'totalPrice',
        'effective_price',
        'regular_price',
        'promo_price',
        'in_stock',
        'updated_at',
        'updatedAt',
        'last_seen_at',
        'lastSeenAt',
        'scraped_at',
        'scrapedAt',
        'created_at',
        'createdAt',
      )
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);

    if (lastDocId) {
      query = query.startAfter(lastDocId);
    }

    const snap = await query.get();
    if (snap.empty) break;

    for (const doc of snap.docs) {
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const storeId = resolveStoreId(doc.id, data);
      const title = readString(data, ['store_product_name', 'title', 'name']) ?? '';
      const rawKey = readString(data, ['mapped_product_type_key']);
      const mappedKey =
        rawKey && rawKey.toLowerCase() !== 'unmapped' && rawKey.toLowerCase() !== 'null'
          ? rawKey.toLowerCase()
          : null;
      const categoryPath = readString(data, ['store_category_path', 'categoryPath']);
      const price = readValidPrice(data);
      const inStock = data.in_stock !== false;

      rows.push({
        id: doc.id,
        storeId,
        title,
        titleNorm: normalizeText(title),
        mappedKey,
        categoryPath,
        price,
        inStock,
        updatedAt: toIsoDateString(data.updated_at ?? data.updatedAt),
        lastSeenAt: toIsoDateString(data.last_seen_at ?? data.lastSeenAt),
        scrapedAt: toIsoDateString(data.scraped_at ?? data.scrapedAt),
        createdAt: toIsoDateString(data.created_at ?? data.createdAt),
        docUpdateTime: doc.updateTime ? doc.updateTime.toDate().toISOString() : null,
      });
    }

    lastDocId = snap.docs[snap.docs.length - 1]!.id;
    if (snap.docs.length < PAGE_SIZE) break;
  }

  return rows;
}

async function loadActiveTaxonomyKeysReadOnly(): Promise<TaxonomyNodeRow[]> {
  const snap = await db
    .collection('product_taxonomy')
    .select(
      'product_type_key',
      'active',
      'quotable',
      'produto_generico',
      'product_type_label',
      'categoria',
      'category',
      'macro_category',
    )
    .get();
  return snap.docs.map((d) => {
    const data = (d.data() ?? {}) as Record<string, unknown>;
    return {
      id: d.id,
      key: (readString(data, ['product_type_key']) ?? d.id).toLowerCase(),
      active: data.active !== false,
      quotable: data.quotable !== false,
      label: readString(data, ['product_type_label', 'produto_generico']) ?? d.id,
      categoria: readString(data, ['categoria', 'category', 'macro_category']),
    };
  });
}

function pct(part: number, total: number): string {
  if (total === 0) return '0.0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

function pickExamples(
  docs: IndexDocRow[],
  maxCount = 3,
): Array<{ title: string; mapped_product_type_key: string | null; categoryPath: string | null }> {
  // Prioriza exemplos unmapped ou variados para facilitar diagnóstico
  const sorted = [...docs].sort((a, b) => {
    const aUnmapped = a.mappedKey === null ? 0 : 1;
    const bUnmapped = b.mappedKey === null ? 0 : 1;
    if (aUnmapped !== bUnmapped) return aUnmapped - bUnmapped;
    return a.title.localeCompare(b.title);
  });
  return sorted.slice(0, maxCount).map((d) => ({
    title: d.title,
    mapped_product_type_key: d.mappedKey,
    categoryPath: d.categoryPath,
  }));
}

async function main(): Promise<void> {
  const isAudit2 = process.argv.includes('--audit2');
  const startedAt = Date.now();
  console.log(
    `[AUDIT READ-ONLY${isAudit2 ? ' #2' : ''}] Projeto=${FIREBASE_PROJECT_ID} | Database=${FIREBASE_DATABASE_ID}`,
  );
  console.log('[AUDIT READ-ONLY] Lendo store_sku_index e product_taxonomy (somente leitura)...');

  const [rows, taxonomyList] = await Promise.all([
    loadAllStoreSkuIndexReadOnly(),
    loadActiveTaxonomyKeysReadOnly(),
  ]);

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `[AUDIT READ-ONLY] Carregados ${rows.length.toLocaleString('pt-BR')} docs em store_sku_index e ${taxonomyList.length} nós em product_taxonomy (${elapsedMs} ms).\n`,
  );

  if (isAudit2) {
    await runAudit2UnknownErrors(rows, taxonomyList);
    return;
  }

  // Chaves oficiais relevantes na taxonomia para referência
  const relevantTaxKeys = {
    vinho: taxonomyList.filter((t) => t.active && t.key.includes('vinho')).map((t) => t.key),
    proteina_vegetal: taxonomyList
      .filter(
        (t) =>
          t.active &&
          (t.key.includes('vegetal') || t.key.includes('plant') || t.key.includes('soja')),
      )
      .map((t) => t.key),
    cerveja: taxonomyList.filter((t) => t.active && t.key.includes('cerveja')).map((t) => t.key),
    tomate: taxonomyList.filter((t) => t.active && t.key.includes('tomate')).map((t) => t.key),
    petit_suisse: taxonomyList
      .filter(
        (t) =>
          t.active &&
          (t.key.includes('petit') ||
            t.key.includes('danoninho') ||
            t.key.includes('iogurte') ||
            t.key.includes('sobremesa')),
      )
      .map((t) => t.key),
  };

  console.log('=== CHAVES ATIVAS EM product_taxonomy PARA REFERÊNCIA ===');
  console.log(JSON.stringify(relevantTaxKeys, null, 2));
  console.log('');

  // Agrupamento por loja
  const storesOrder = Array.from(new Set(rows.map((r) => r.storeId))).sort();
  const rowsByStore = new Map<string, IndexDocRow[]>();
  for (const s of storesOrder) rowsByStore.set(s, []);
  for (const r of rows) rowsByStore.get(r.storeId)!.push(r);

  // =========================================================================
  // 1. RESUMO GERAL POR LOJA
  // =========================================================================
  const storeSummaries = storesOrder.map((storeId) => {
    const list = rowsByStore.get(storeId)!;
    const total = list.length;
    const mapped = list.filter((d) => d.mappedKey !== null).length;
    const unmapped = total - mapped;
    const validPrice = list.filter((d) => d.price !== null && d.price > 0).length;
    const inStock = list.filter((d) => d.inStock).length;
    return {
      store_id: storeId,
      total,
      mapped,
      mapped_pct: pct(mapped, total),
      unmapped,
      unmapped_pct: pct(unmapped, total),
      valid_price: validPrice,
      valid_price_pct: pct(validPrice, total),
      in_stock: inStock,
    };
  });

  const grandTotal = rows.length;
  const grandMapped = rows.filter((d) => d.mappedKey !== null).length;
  const grandUnmapped = grandTotal - grandMapped;
  const grandValidPrice = rows.filter((d) => d.price !== null && d.price > 0).length;
  const grandInStock = rows.filter((d) => d.inStock).length;

  console.log('=== 1. RESUMO GERAL POR LOJA (store_sku_index) ===');
  console.table([
    ...storeSummaries,
    {
      store_id: 'TOTAL',
      total: grandTotal,
      mapped: grandMapped,
      mapped_pct: pct(grandMapped, grandTotal),
      unmapped: grandUnmapped,
      unmapped_pct: pct(grandUnmapped, grandTotal),
      valid_price: grandValidPrice,
      valid_price_pct: pct(grandValidPrice, grandTotal),
      in_stock: grandInStock,
    },
  ]);

  // =========================================================================
  // 2 & 3. RAIO-X DAS 5 CATEGORIAS PROBLEMÁTICAS + DIAGNÓSTICO POR LOJA
  // =========================================================================
  interface ThemeConfig {
    id: string;
    label: string;
    keyMatcher: (key: string) => boolean;
    titleTerms: string[];
    extraFilter?: (row: IndexDocRow) => boolean;
  }

  const themes: ThemeConfig[] = [
    {
      id: 'vinho_tinto',
      label: 'Vinho Tinto',
      keyMatcher: (k) => k === 'vinhos_e_espumantes__vinho_tinto' || k.includes('vinho_tinto'),
      titleTerms: ['vinho', 'tinto', 'cabernet', 'malbec', 'merlot'],
    },
    {
      id: 'proteina_vegetal_congelada',
      label: 'Proteína Vegetal Congelada',
      keyMatcher: (k) =>
        k.includes('proteina_vegetal') ||
        k.includes('hamburguer_vegetal') ||
        k.includes('carne_vegetal'),
      titleTerms: [
        'futuro',
        'fazenda futuro',
        'incrive',
        'vegetal',
        'plant',
        'hamburguer vegetal',
        'carne vegetal',
      ],
      // Exclui falsos positivos óbvios de "vegetal" (bebida vegetal, óleo vegetal, gordura vegetal, creme vegetal, caldo vegetal)
      extraFilter: (r) => {
        const t = r.titleNorm;
        const isStrongPlantProtein = hasAnyTerm(t, [
          'fazenda futuro',
          'futuro burger',
          'futuro frango',
          'futuro carne',
          'carne moida futuro',
          'linguica futuro',
          'almondega futuro',
          'incrive',
          'hamburguer vegetal',
          'carne vegetal',
          'frango vegetal',
          'plant based',
          'notburger',
          'notchicken',
          'notmeat',
          'proteina vegetal',
          'proteina de ervilha',
          'proteina texturizada',
          'kibe vegetal',
          'nuggets vegetal',
          'empanado vegetal',
          'almondega vegetal',
        ]);
        if (isStrongPlantProtein) return true;
        // Se só casou "vegetal", "plant" ou "futuro", exclui óleo/bebida/creme/gordura/margarina/sabonete/caldo
        if (
          /\b(oleo|bebida|leite|creme|gordura|margarina|sabonete|shampoo|caldo|sopa|carvao|bucha|esponja|esmalte|tinta|hidratante|desodorante|amaciante|detergente)\b/.test(
            t,
          )
        ) {
          return false;
        }
        return true;
      },
    },
    {
      id: 'cerveja',
      label: 'Cerveja',
      keyMatcher: (k) => k.startsWith('cervejas__') || k.includes('cerveja'),
      titleTerms: ['cerveja', 'ipa', 'pilsen', 'lager', 'baden'],
    },
    {
      id: 'tomate',
      label: 'Tomate (in natura vs. enlatado/molho/extrato)',
      keyMatcher: (k) => k === 'legumes__tomate' || k === 'hortifruti__tomate' || k.endsWith('__tomate'),
      titleTerms: ['tomate'],
    },
    {
      id: 'petit_suisse',
      label: 'Petit Suisse / Danoninho',
      keyMatcher: (k) => k.includes('petit_suisse') || k.includes('danoninho'),
      titleTerms: ['danoninho', 'petit suisse', 'petit-suisse', 'chambinho'],
    },
  ];

  const diagnosticMatrix: Array<Record<string, unknown>> = [];
  const detailedReport: Record<string, unknown> = {};

  for (const theme of themes) {
    const perStoreDetails: Record<string, unknown> = {};

    for (const storeId of storesOrder) {
      const storeDocs = rowsByStore.get(storeId)!;
      const mappedDocs = storeDocs.filter((d) => d.mappedKey !== null && theme.keyMatcher(d.mappedKey));

      const rawTitleMatches = storeDocs.filter((d) => hasAnyTerm(d.titleNorm, theme.titleTerms));
      const titleMatches = theme.extraFilter
        ? rawTitleMatches.filter(theme.extraFilter)
        : rawTitleMatches;

      // Distribuição das chaves atribuídas aos docs que casaram por texto livre
      const keyDist: Record<string, number> = {};
      for (const d of titleMatches) {
        const k = d.mappedKey ?? 'UNMAPPED';
        keyDist[k] = (keyDist[k] ?? 0) + 1;
      }
      const topKeys = Object.entries(keyDist)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);

      // Especial para tomate: checar contaminação de tomate processado/enlatado/molho dentro da chave in natura
      let tomateContamination: IndexDocRow[] = [];
      let tomateProcessedTotal = 0;
      let tomateFreshEstimate = 0;
      if (theme.id === 'tomate') {
        tomateContamination = mappedDocs.filter((d) =>
          hasAnyTerm(d.titleNorm, PROCESSED_TOMATO_TERMS),
        );
        const cannedOrSauceHits = titleMatches.filter((d) =>
          hasAnyTerm(d.titleNorm, CANNED_OR_SAUCE_TOMATO_TERMS),
        );
        tomateProcessedTotal = cannedOrSauceHits.length;
        tomateFreshEstimate = titleMatches.filter(
          (d) => !hasAnyTerm(d.titleNorm, PROCESSED_TOMATO_TERMS),
        ).length;
      }

      // Classificação diagnóstica
      let status: 'AUSENCIA_RASPAGEM' | 'FALHA_CLASSIFICACAO' | 'OK' = 'OK';
      let reason = '';

      if (theme.id === 'tomate') {
        if (titleMatches.length < 3) {
          status = 'AUSENCIA_RASPAGEM';
          reason = `Apenas ${titleMatches.length} doc(s) com "tomate" no índice`;
        } else if (tomateContamination.length > 0) {
          status = 'FALHA_CLASSIFICACAO';
          reason = `${tomateContamination.length}/${mappedDocs.length} docs em legumes__tomate são enlatado/molho/extrato/processados`;
        } else if (mappedDocs.length === 0 && tomateFreshEstimate >= 2) {
          status = 'FALHA_CLASSIFICACAO';
          reason = `${tomateFreshEstimate} prováveis tomates in natura sem mapeamento para legumes__tomate`;
        } else {
          status = 'OK';
          reason = `${mappedDocs.length} mapeados in natura sem contaminação detectada`;
        }
      } else {
        const unmappedTitleMatches = titleMatches.filter((d) => d.mappedKey === null).length;
        const mappedToTargetAmongTitle = titleMatches.filter(
          (d) => d.mappedKey !== null && theme.keyMatcher(d.mappedKey),
        ).length;

        if (titleMatches.length <= 2 && mappedDocs.length <= 2) {
          status = 'AUSENCIA_RASPAGEM';
          reason = `Somente ${titleMatches.length} doc(s) por texto livre e ${mappedDocs.length} mapeado(s)`;
        } else if (
          mappedDocs.length === 0 ||
          (titleMatches.length >= 5 && mappedToTargetAmongTitle / titleMatches.length < 0.35) ||
          (unmappedTitleMatches > mappedDocs.length && mappedDocs.length < 5)
        ) {
          status = 'FALHA_CLASSIFICACAO';
          reason = `${titleMatches.length} docs no índice por título, mas apenas ${mappedDocs.length} na chave esperada (${unmappedTitleMatches} unmapped)`;
        } else {
          status = 'OK';
          reason = `${mappedDocs.length} mapeados (${titleMatches.length} por texto livre)`;
        }
      }

      const examples =
        theme.id === 'tomate' && tomateContamination.length > 0
          ? pickExamples(tomateContamination, 3)
          : pickExamples(titleMatches, 3);

      diagnosticMatrix.push({
        tema: theme.id,
        loja: storeId,
        mapped_docs: mappedDocs.length,
        title_hits: titleMatches.length,
        ...(theme.id === 'tomate'
          ? {
              tomate_contam_em_in_natura: tomateContamination.length,
              tomate_molho_lata_hits: tomateProcessedTotal,
            }
          : {}),
        diagnostico: status,
        detalhe: reason,
      });

      perStoreDetails[storeId] = {
        mapped_docs: mappedDocs.length,
        title_hits: titleMatches.length,
        raw_title_hits_before_noise_filter:
          theme.extraFilter ? rawTitleMatches.length : undefined,
        ...(theme.id === 'tomate'
          ? {
              tomate_fresh_est: tomateFreshEstimate,
              tomate_canned_or_sauce_hits: tomateProcessedTotal,
              tomate_contaminated_in_fresh_key: tomateContamination.length,
              contaminated_examples: pickExamples(tomateContamination, 5),
            }
          : {}),
        diagnostico: status,
        detalhe: reason,
        top_assigned_keys_for_title_hits: Object.fromEntries(topKeys),
        examples,
      };
    }

    detailedReport[theme.id] = perStoreDetails;
  }

  console.log('=== 2 & 3. DIAGNÓSTICO POR TEMA × LOJA ===');
  console.table(diagnosticMatrix);

  console.log('\n=== DETALHAMENTO & EXEMPLOS REAIS POR TEMA × LOJA ===');
  console.log(JSON.stringify(detailedReport, null, 2));

  // =========================================================================
  // 4. TOP 30 TERMOS / PREFIXOS ENTRE ITENS UNMAPPED (COM CONTAGEM POR LOJA)
  // =========================================================================
  const unmappedDocs = rows.filter((d) => d.mappedKey === null && d.titleNorm.length > 0);

  const firstWordMap = new Map<string, { total: number; byStore: Record<string, number> }>();
  const twoWordMap = new Map<string, { total: number; byStore: Record<string, number> }>();

  for (const d of unmappedDocs) {
    const tokens = d.titleNorm.split(' ').filter((t) => t.length >= 2 && !/^\d+$/.test(t));
    if (tokens.length === 0) continue;

    // 1ª palavra significativa
    const w1 = tokens.find((t) => !STOPWORDS_PREFIX.has(t)) ?? tokens[0]!;
    const entry1 = firstWordMap.get(w1) ?? { total: 0, byStore: {} };
    entry1.total += 1;
    entry1.byStore[d.storeId] = (entry1.byStore[d.storeId] ?? 0) + 1;
    firstWordMap.set(w1, entry1);

    // Prefixo de 2 palavras (1ª + 2ª palavra do título normalizado)
    if (tokens.length >= 2) {
      const p2 = `${tokens[0]} ${tokens[1]}`;
      const entry2 = twoWordMap.get(p2) ?? { total: 0, byStore: {} };
      entry2.total += 1;
      entry2.byStore[d.storeId] = (entry2.byStore[d.storeId] ?? 0) + 1;
      twoWordMap.set(p2, entry2);
    }
  }

  const top30FirstWords = Array.from(firstWordMap.entries())
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 30)
    .map(([term, stats]) => {
      const row: Record<string, unknown> = { termo: term, total: stats.total };
      for (const s of storesOrder) row[s] = stats.byStore[s] ?? 0;
      return row;
    });

  const top20TwoWords = Array.from(twoWordMap.entries())
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 20)
    .map(([prefix, stats]) => {
      const row: Record<string, unknown> = { prefixo_2_palavras: prefix, total: stats.total };
      for (const s of storesOrder) row[s] = stats.byStore[s] ?? 0;
      return row;
    });

  console.log(`\n=== 4A. TOP 30 PRIMEIRA PALAVRA ENTRE ITENS UNMAPPED (total unmapped=${unmappedDocs.length}) ===`);
  console.table(top30FirstWords);

  console.log('\n=== 4B. TOP 20 PREFIXOS (2 PALAVRAS) ENTRE ITENS UNMAPPED ===');
  console.table(top20TwoWords);
}

const STORE_ROOT_PREFIXES = new Set([
  'mambo',
  'pao de acucar',
  'paodeacucar',
  'natural da terra',
  'naturaldaterra',
  'st marche',
  'stmarche',
  'home',
  'inicio',
  'departamentos',
  'todos os departamentos',
  'produtos',
  'categorias',
  'ofertas',
  'especiais',
]);

function extractDeptParts(categoryPath: string | null): string[] {
  if (!categoryPath) return [];
  const sep = categoryPath.includes('>') ? '>' : categoryPath.includes('/') ? '/' : '>';
  const parts = categoryPath
    .split(sep)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  let idx = 0;
  while (idx < parts.length && STORE_ROOT_PREFIXES.has(normalizeText(parts[idx]!))) {
    idx += 1;
  }
  return parts.slice(idx);
}

function extractCleanRawDepartment(categoryPath: string | null): string | null {
  const parts = extractDeptParts(categoryPath);
  if (parts.length === 0) return null;
  return parts[0]!.trim();
}

type MacroDept =
  | 'HORTIFRUTI'
  | 'ACOUGUE_PEIXARIA'
  | 'FRIOS_LATICINIOS'
  | 'PADARIA'
  | 'CONGELADOS'
  | 'BEBIDAS'
  | 'MERCEARIA'
  | 'LIMPEZA'
  | 'HIGIENE_BELEZA'
  | 'BAZAR_UTILIDADES'
  | 'PET_SHOP'
  | 'BEBE_INFANTIL'
  | 'SUPLEMENTOS_SAUDAVEIS'
  | 'FLORES_JARDIM'
  | 'GENERICO_ALIMENTOS'
  | 'OUTROS';

const FOOD_MACROS = new Set<MacroDept>([
  'HORTIFRUTI',
  'ACOUGUE_PEIXARIA',
  'FRIOS_LATICINIOS',
  'PADARIA',
  'CONGELADOS',
  'BEBIDAS',
  'MERCEARIA',
  'SUPLEMENTOS_SAUDAVEIS',
  'GENERICO_ALIMENTOS',
]);

function mapSegmentToMacro(segment: string): MacroDept | null {
  const n = normalizeText(segment);
  if (!n) return null;

  if (n === 'alimentos' || n === 'alimento' || n === 'supermercado') {
    return 'GENERICO_ALIMENTOS';
  }
  if (/\b(pet|pets|petshop|pet shop|caes|gatos|animais)\b/.test(n)) return 'PET_SHOP';
  if (/\b(limpeza|lavanderia|roupas|sacos de lixo|alvejantes|desinfetantes|detergentes)\b/.test(n)) {
    return 'LIMPEZA';
  }
  if (
    /\b(higiene|beleza|perfumaria|cuidados pessoais|saude e beleza|farmacia|cosmeticos|banho|cuidados diarios|cabelo|bucal|sabonete|absorvente)\b/.test(
      n,
    )
  ) {
    return 'HIGIENE_BELEZA';
  }
  if (/\b(bebe|bebes|infantil|fraldas|crianca|mundo bebe|bebe e crianca)\b/.test(n)) {
    return 'BEBE_INFANTIL';
  }
  if (
    /\b(bazar|utilidades|casa|cozinha|eletro|papelaria|decoracao|festas|cama|mesa|ferramentas|automotivo|descartaveis|lazer|churrasco e lazer)\b/.test(
      n,
    )
  ) {
    return 'BAZAR_UTILIDADES';
  }
  if (/\b(flores|plantas|jardinagem|jardim)\b/.test(n)) return 'FLORES_JARDIM';
  if (
    /\b(hortifruti|horti|frutas|verduras|legumes|feira|sacolao|saladas|temperos frescos|higienizados)\b/.test(
      n,
    )
  ) {
    return 'HORTIFRUTI';
  }
  if (
    /\b(acougue|carnes|aves|peixaria|peixes|pescados|frutos do mar|suinos|bovinos|churrasco)\b/.test(
      n,
    )
  ) {
    return 'ACOUGUE_PEIXARIA';
  }
  if (/\b(frios|laticinios|queijos|iogurtes|embutidos|manteiga|ovos|leites e derivados)\b/.test(n)) {
    return 'FRIOS_LATICINIOS';
  }
  if (/\b(padaria|confeitaria|paes|bolos|rotisserie|rotisseria|lanches)\b/.test(n)) {
    return 'PADARIA';
  }
  if (/\b(congelados|sorvetes|sobremesas congeladas)\b/.test(n)) return 'CONGELADOS';
  if (
    /\b(bebidas|adega|vinhos|cervejas|destilados|sucos|refrigerantes|aguas|espumantes|chopp)\b/.test(
      n,
    )
  ) {
    return 'BEBIDAS';
  }
  if (
    /\b(suplementos|saudaveis|saudabilidade|diet|light|zero|sem gluten|sem lactose|naturais|emporio|funcionais|fitness)\b/.test(
      n,
    )
  ) {
    return 'SUPLEMENTOS_SAUDAVEIS';
  }
  if (
    /\b(mercearia|matinais|doces|biscoitos|snacks|massas|molhos|graos|conservas|enlatados|temperos|bomboniere|chocolates|cafes|chas|azeites|oleos|basicos|cafe da manha|despensa|sobremesas)\b/.test(
      n,
    )
  ) {
    return 'MERCEARIA';
  }
  return null;
}

function mapCategoryPathToMacro(categoryPath: string | null): MacroDept | null {
  const parts = extractDeptParts(categoryPath);
  if (parts.length === 0) return null;
  const firstNorm = normalizeText(parts[0]!);

  // Departamentos guarda-chuva do Natural da Terra: resolve pelo 2º segmento
  if (
    firstNorm === 'nao alimentar' ||
    firstNorm === 'organicos' ||
    firstNorm === 'prontinhos' ||
    firstNorm === 'novos produtos' ||
    firstNorm === 'nossa marca'
  ) {
    if (parts.length >= 2) {
      const sub = mapSegmentToMacro(parts[1]!);
      if (sub) return sub;
    }
    if (firstNorm === 'organicos') return 'SUPLEMENTOS_SAUDAVEIS';
    if (firstNorm === 'prontinhos') return 'GENERICO_ALIMENTOS';
    if (firstNorm === 'novos produtos' || firstNorm === 'nossa marca') return 'GENERICO_ALIMENTOS';
    return 'BAZAR_UTILIDADES';
  }

  return mapSegmentToMacro(parts[0]!) ?? 'OUTROS';
}

function isRealCrossDeptDivergence(majority: MacroDept, candidate: MacroDept): boolean {
  if (candidate === majority) return false;
  if (candidate === 'GENERICO_ALIMENTOS' && FOOD_MACROS.has(majority)) return false;
  if (majority === 'GENERICO_ALIMENTOS' && FOOD_MACROS.has(candidate)) return false;
  // Bebê/Infantil compartilha legitimamente produtos com Higiene/Beleza (shampoo, sabonete, creme dental, lenço)
  if (
    (majority === 'HIGIENE_BELEZA' && candidate === 'BEBE_INFANTIL') ||
    (majority === 'BEBE_INFANTIL' && candidate === 'HIGIENE_BELEZA')
  ) {
    return false;
  }
  // Descartáveis do Pão de Açúcar (BAZAR_UTILIDADES) abriga papel higiênico/absorvente/saco de lixo/guardanapo
  // e Suplementos/Saudáveis abriga versões fit/orgânicas de mercearia/bebidas/frios/hortifruti
  if (
    (candidate === 'SUPLEMENTOS_SAUDAVEIS' &&
      (majority === 'MERCEARIA' ||
        majority === 'BEBIDAS' ||
        majority === 'FRIOS_LATICINIOS' ||
        majority === 'HORTIFRUTI')) ||
    (majority === 'SUPLEMENTOS_SAUDAVEIS' &&
      (candidate === 'MERCEARIA' ||
        candidate === 'BEBIDAS' ||
        candidate === 'FRIOS_LATICINIOS' ||
        candidate === 'HORTIFRUTI'))
  ) {
    return false;
  }
  return true;
}

function isSevereDomainClash(majority: MacroDept, candidate: MacroDept): boolean {
  const nonFood = new Set<MacroDept>([
    'LIMPEZA',
    'HIGIENE_BELEZA',
    'BAZAR_UTILIDADES',
    'PET_SHOP',
    'FLORES_JARDIM',
  ]);
  const majNonFood = nonFood.has(majority);
  const candNonFood = nonFood.has(candidate);
  // Comida <-> Não-comida é sempre severo
  if (majNonFood !== candNonFood) return true;
  // Entre dois não-comidas diferentes (ex.: Limpeza <-> Pet Shop ou Bazar <-> Higiene)
  if (majNonFood && candNonFood && majority !== candidate) return true;
  // Hortifruti <-> Mercearia/Bebidas/Congelados/Frios/Acougue/Padaria
  if (majority === 'HORTIFRUTI' || candidate === 'HORTIFRUTI') return true;
  // Bebidas <-> Mercearia/Acougue/Frios/Congelados/Padaria
  if (majority === 'BEBIDAS' || candidate === 'BEBIDAS') return true;
  // Acougue <-> Mercearia/Frios/Padaria
  if (majority === 'ACOUGUE_PEIXARIA' && (candidate === 'MERCEARIA' || candidate === 'PADARIA')) {
    return true;
  }
  return false;
}

async function runAudit2UnknownErrors(
  rows: IndexDocRow[],
  taxonomyList: TaxonomyNodeRow[],
): Promise<void> {
  const storesOrder = Array.from(new Set(rows.map((r) => r.storeId))).sort();

  // Diagnóstico auxiliar: departamentos brutos por loja para validar normalização
  console.log('=== 0. DEPARTAMENTOS BRUTOS POR LOJA (TOP 15 POR LOJA) ===');
  for (const storeId of storesOrder) {
    const deptCounts = new Map<string, { count: number; macro: string }>();
    let nullCount = 0;
    for (const r of rows) {
      if (r.storeId !== storeId) continue;
      const raw = extractCleanRawDepartment(r.categoryPath);
      if (!raw) {
        nullCount += 1;
        continue;
      }
      const macro = mapCategoryPathToMacro(r.categoryPath) ?? 'NULL';
      const cur = deptCounts.get(raw) ?? { count: 0, macro };
      cur.count += 1;
      deptCounts.set(raw, cur);
    }
    const topDepts = Array.from(deptCounts.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 15)
      .map(([raw, info]) => ({ raw_dept: raw, macro: info.macro, docs: info.count }));
    console.log(`\n[Loja: ${storeId}] sem_categoryPath=${nullCount}`);
    console.table(topDepts);
  }

  // =========================================================================
  // 1. CONTAMINAÇÃO CRUZADA DE CATEGORIA (ANOMALIA DE DEPARTAMENTO)
  // =========================================================================
  const docsByKey = new Map<string, IndexDocRow[]>();
  for (const r of rows) {
    if (!r.mappedKey) continue;
    const list = docsByKey.get(r.mappedKey) ?? [];
    list.push(r);
    docsByKey.set(r.mappedKey, list);
  }

  interface CrossDeptFinding {
    key: string;
    totalSkus: number;
    withSpecificDept: number;
    majorityMacro: MacroDept;
    majoritySharePct: number;
    divergentCount: number;
    severeDivergentCount: number;
    divergentPct: number;
    divergentMacroBreakdown: Record<string, number>;
    score: number;
    examples: Array<{
      store_id: string;
      title: string;
      mapped_product_type_key: string;
      categoryPath: string | null;
      macro: string;
      severe: boolean;
    }>;
  }

  const findings: CrossDeptFinding[] = [];

  for (const [key, list] of docsByKey.entries()) {
    if (list.length < 10) continue;

    // Determina macro-departamento majoritário usando docs com departamento específico (exclui null e GENERICO_ALIMENTOS)
    const macroCounts = new Map<MacroDept, number>();
    const specificDocs: Array<{ row: IndexDocRow; macro: MacroDept }> = [];

    for (const r of list) {
      const macro = mapCategoryPathToMacro(r.categoryPath);
      if (!macro) continue;
      if (macro !== 'GENERICO_ALIMENTOS') {
        macroCounts.set(macro, (macroCounts.get(macro) ?? 0) + 1);
      }
      specificDocs.push({ row: r, macro });
    }

    const totalSpecific = Array.from(macroCounts.values()).reduce((a, b) => a + b, 0);
    if (totalSpecific < 6) continue;

    const sortedMacros = Array.from(macroCounts.entries()).sort((a, b) => b[1] - a[1]);
    const [majorityMacro, majorityCount] = sortedMacros[0]!;
    const majorityShare = majorityCount / totalSpecific;

    // Se a chave é naturalmente super-espalhada (< 45% num macro), ainda analisamos,
    // mas guardamos o share para transparência.
    const divergentDocs: Array<{ row: IndexDocRow; macro: MacroDept; severe: boolean }> = [];
    const divBreakdown: Record<string, number> = {};

    for (const item of specificDocs) {
      if (!isRealCrossDeptDivergence(majorityMacro, item.macro)) continue;
      const severe = isSevereDomainClash(majorityMacro, item.macro);
      divergentDocs.push({ ...item, severe });
      divBreakdown[item.macro] = (divBreakdown[item.macro] ?? 0) + 1;
    }

    if (divergentDocs.length === 0) continue;

    const severeCount = divergentDocs.filter((d) => d.severe).length;
    const divergentPct = (divergentDocs.length / totalSpecific) * 100;

    // Prioriza casos onde a maioria é clara (>= 50%) e há divergência forte/volumosa
    const clarityBoost = majorityShare >= 0.55 ? 1.5 : majorityShare >= 0.4 ? 1.0 : 0.6;
    const score = (severeCount * 2.5 + divergentDocs.length) * clarityBoost;

    // Seleciona até 5 exemplos variados priorizando severos e lojas diferentes
    const sortedExamples = [...divergentDocs].sort((a, b) => {
      if (a.severe !== b.severe) return a.severe ? -1 : 1;
      if (a.macro !== b.macro) return a.macro.localeCompare(b.macro);
      return a.row.title.localeCompare(b.row.title);
    });

    const pickedExamples: CrossDeptFinding['examples'] = [];
    const seenStoreMacro = new Set<string>();
    for (const ex of sortedExamples) {
      if (pickedExamples.length >= 5) break;
      const sig = `${ex.row.storeId}|${ex.macro}`;
      if (pickedExamples.length < 3 && seenStoreMacro.has(sig) && sortedExamples.length > 5) {
        continue;
      }
      seenStoreMacro.add(sig);
      pickedExamples.push({
        store_id: ex.row.storeId,
        title: ex.row.title,
        mapped_product_type_key: key,
        categoryPath: ex.row.categoryPath,
        macro: ex.macro,
        severe: ex.severe,
      });
    }
    if (pickedExamples.length < 5) {
      for (const ex of sortedExamples) {
        if (pickedExamples.length >= 5) break;
        if (pickedExamples.some((p) => p.title === ex.row.title && p.store_id === ex.row.storeId)) {
          continue;
        }
        pickedExamples.push({
          store_id: ex.row.storeId,
          title: ex.row.title,
          mapped_product_type_key: key,
          categoryPath: ex.row.categoryPath,
          macro: ex.macro,
          severe: ex.severe,
        });
      }
    }

    findings.push({
      key,
      totalSkus: list.length,
      withSpecificDept: totalSpecific,
      majorityMacro,
      majoritySharePct: Number((majorityShare * 100).toFixed(1)),
      divergentCount: divergentDocs.length,
      severeDivergentCount: severeCount,
      divergentPct: Number(divergentPct.toFixed(1)),
      divergentMacroBreakdown: divBreakdown,
      score: Number(score.toFixed(1)),
      examples: pickedExamples,
    });
  }

  findings.sort((a, b) => b.score - a.score);
  const top40CrossDept = findings.slice(0, 40);

  console.log('\n=== 1A. TOP 40 ANOMALIAS DE CONTAMINAÇÃO CRUZADA DE DEPARTAMENTO (SCORE) ===');
  console.table(
    top40CrossDept.map((f, i) => ({
      rank: i + 1,
      key: f.key,
      total_skus: f.totalSkus,
      com_dept: f.withSpecificDept,
      dept_majoritario: `${f.majorityMacro} (${f.majoritySharePct}%)`,
      divergentes: f.divergentCount,
      severos: f.severeDivergentCount,
      diverg_pct: `${f.divergentPct}%`,
      depts_divergentes: Object.entries(f.divergentMacroBreakdown)
        .sort((a, b) => b[1] - a[1])
        .map(([m, c]) => `${m}:${c}`)
        .join(', '),
    })),
  );

  console.log('\n=== 1B. EXEMPLOS REAIS DOS TOP 35 CASOS DE CONTAMINAÇÃO CRUZADA ===');
  console.log(
    JSON.stringify(
      top40CrossDept.slice(0, 35).map((f, i) => ({
        rank: i + 1,
        key: f.key,
        total_skus: f.totalSkus,
        majority_macro: f.majorityMacro,
        majority_share_pct: f.majoritySharePct,
        divergent_count: f.divergentCount,
        severe_count: f.severeDivergentCount,
        divergent_pct: f.divergentPct,
        divergent_breakdown: f.divergentMacroBreakdown,
        examples: f.examples,
      })),
      null,
      2,
    ),
  );

  // =========================================================================
  // 2. NÓS DA product_taxonomy VAZIOS (0 SKUs) OU QUASE MORTOS (< 3 SKUs)
  // =========================================================================
  const taxKeySet = new Set(taxonomyList.map((t) => t.key));
  const orphanKeysInIndex: Array<{ key: string; count: number }> = [];
  for (const [k, list] of docsByKey.entries()) {
    if (!taxKeySet.has(k)) {
      orphanKeysInIndex.push({ key: k, count: list.length });
    }
  }
  orphanKeysInIndex.sort((a, b) => b.count - a.count);

  const taxStats = taxonomyList.map((node) => {
    const docs = docsByKey.get(node.key) ?? [];
    const byStore: Record<string, number> = {};
    for (const s of storesOrder) byStore[s] = 0;
    let validPriceInStock = 0;
    for (const d of docs) {
      byStore[d.storeId] = (byStore[d.storeId] ?? 0) + 1;
      if (d.price !== null && d.price > 0 && d.inStock) validPriceInStock += 1;
    }
    return {
      key: node.key,
      label: node.label,
      categoria: node.categoria ?? '-',
      active: node.active,
      quotable: node.quotable,
      total_skus: docs.length,
      valid_in_stock: validPriceInStock,
      ...byStore,
    };
  });

  const activeZeroSkus = taxStats
    .filter((t) => t.active && t.total_skus === 0)
    .sort((a, b) => a.key.localeCompare(b.key));
  const activeLowSkus = taxStats
    .filter((t) => t.active && t.total_skus > 0 && t.total_skus < 3)
    .sort((a, b) => a.total_skus - b.total_skus || a.key.localeCompare(b.key));
  const inactiveNodes = taxStats.filter((t) => !t.active);
  const inactiveZeroSkus = inactiveNodes
    .filter((t) => t.total_skus === 0)
    .sort((a, b) => a.key.localeCompare(b.key));
  const inactiveWithSkus = inactiveNodes
    .filter((t) => t.total_skus > 0)
    .sort((a, b) => b.total_skus - a.total_skus);

  console.log('\n=== 2. NÓS DA product_taxonomy VAZIOS OU MORTOS ===');
  console.log(
    JSON.stringify(
      {
        total_taxonomy_docs: taxonomyList.length,
        active_total: taxStats.filter((t) => t.active).length,
        active_quotable_total: taxStats.filter((t) => t.active && t.quotable).length,
        active_zero_skus: activeZeroSkus.length,
        active_1_to_2_skus: activeLowSkus.length,
        inactive_total: inactiveNodes.length,
        inactive_zero_skus: inactiveZeroSkus.length,
        inactive_with_skus_still_mapped: inactiveWithSkus.length,
        orphan_keys_in_index_not_in_taxonomy: orphanKeysInIndex.length,
      },
      null,
      2,
    ),
  );

  console.log(`\n--- 2A. ATIVOS COM 0 SKUs (${activeZeroSkus.length}) ---`);
  console.table(activeZeroSkus);

  console.log(`\n--- 2B. ATIVOS COM 1 OU 2 SKUs (${activeLowSkus.length}) ---`);
  console.table(activeLowSkus);

  console.log(`\n--- 2C. INATIVOS COM 0 SKUs (${inactiveZeroSkus.length}) ---`);
  console.table(
    inactiveZeroSkus.map((t) => ({
      key: t.key,
      label: t.label,
      active: t.active,
      quotable: t.quotable,
      total_skus: t.total_skus,
    })),
  );

  if (inactiveWithSkus.length > 0) {
    console.log(`\n--- 2D. INATIVOS QUE AINDA TÊM SKUs MAPEADOS (${inactiveWithSkus.length}) ---`);
    console.table(inactiveWithSkus);
  }
  if (orphanKeysInIndex.length > 0) {
    console.log(`\n--- 2E. CHAVES NO store_sku_index QUE NÃO EXISTEM EM product_taxonomy (${orphanKeysInIndex.length}) ---`);
    console.table(orphanKeysInIndex.slice(0, 30));
  }

  // =========================================================================
  // 3. ANOMALIA DE naturaldaterra (71% SEM PREÇO / SEM ESTOQUE)
  // =========================================================================
  const ndtRows = rows.filter((r) => r.storeId === 'naturaldaterra');
  const ndtZeroPrice = ndtRows.filter((r) => r.price === null || r.price <= 0);
  const ndtOutOfStock = ndtRows.filter((r) => !r.inStock);
  const ndtProblem = ndtRows.filter((r) => r.price === null || r.price <= 0 || !r.inStock);
  const ndtHealthy = ndtRows.filter((r) => r.price !== null && r.price > 0 && r.inStock);

  const crossStatus = {
    total_naturaldaterra: ndtRows.length,
    healthy_price_gt0_and_in_stock: ndtHealthy.length,
    price_gt0_and_out_of_stock: ndtRows.filter(
      (r) => r.price !== null && r.price > 0 && !r.inStock,
    ).length,
    price_0_or_null_and_in_stock: ndtRows.filter(
      (r) => (r.price === null || r.price <= 0) && r.inStock,
    ).length,
    price_0_or_null_and_out_of_stock: ndtRows.filter(
      (r) => (r.price === null || r.price <= 0) && !r.inStock,
    ).length,
    total_zero_price: ndtZeroPrice.length,
    total_out_of_stock: ndtOutOfStock.length,
    total_problem_union: ndtProblem.length,
  };

  console.log('\n=== 3. ANOMALIA DE naturaldaterra (MATRIZ PREÇO × ESTOQUE) ===');
  console.log(JSON.stringify(crossStatus, null, 2));

  // Amostra bruta de 2 docs reais do naturaldaterra (1 saudável + 1 problemático) para inspecionar todos os campos
  const sampleIds = [ndtHealthy[0]?.id, ndtZeroPrice[0]?.id, ndtZeroPrice[Math.floor(ndtZeroPrice.length / 2)]?.id].filter(
    (id): id is string => Boolean(id),
  );
  if (sampleIds.length > 0) {
    const sampleSnaps = await Promise.all(
      sampleIds.map((id) => db.collection('store_sku_index').doc(id).get()),
    );
    console.log('\n--- 3A. AMOSTRA DE CAMPOS REAIS (naturaldaterra: 1 saudável vs 2 preço 0) ---');
    console.log(
      JSON.stringify(
        sampleSnaps.map((s) => ({
          id: s.id,
          updateTime: s.updateTime?.toDate().toISOString() ?? null,
          createTime: s.createTime?.toDate().toISOString() ?? null,
          fields: s.data(),
        })),
        null,
        2,
      ),
    );
  }

  // Agrupamento por data (updatedAt, lastSeenAt, scrapedAt, createdAt, docUpdateTime) comparando Problemáticos vs Saudáveis
  function summarizeByDay(
    extractor: (r: IndexDocRow) => string | null,
  ): Array<Record<string, unknown>> {
    const map = new Map<
      string,
      { total: number; zeroPrice: number; outOfStock: number; healthy: number }
    >();
    for (const r of ndtRows) {
      const day = dayBucket(extractor(r));
      const cur = map.get(day) ?? { total: 0, zeroPrice: 0, outOfStock: 0, healthy: 0 };
      cur.total += 1;
      const isZero = r.price === null || r.price <= 0;
      if (isZero) cur.zeroPrice += 1;
      if (!r.inStock) cur.outOfStock += 1;
      if (!isZero && r.inStock) cur.healthy += 1;
      map.set(day, cur);
    }
    return Array.from(map.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, c]) => ({
        data: date,
        total: c.total,
        saudaveis: c.healthy,
        preco_zero: c.zeroPrice,
        sem_estoque: c.outOfStock,
        pct_preco_zero: pct(c.zeroPrice, c.total),
      }));
  }

  console.log('\n--- 3B. naturaldaterra POR DATA DE updated_at / updatedAt ---');
  console.table(summarizeByDay((r) => r.updatedAt));

  console.log('\n--- 3C. naturaldaterra POR DATA DE last_seen_at / lastSeenAt ---');
  console.table(summarizeByDay((r) => r.lastSeenAt));

  console.log('\n--- 3D. naturaldaterra POR DATA DE scraped_at / scrapedAt ---');
  console.table(summarizeByDay((r) => r.scrapedAt));

  console.log('\n--- 3E. naturaldaterra POR DATA DE created_at / createdAt ---');
  console.table(summarizeByDay((r) => r.createdAt));

  console.log('\n--- 3F. naturaldaterra POR DATA DE Firestore doc.updateTime ---');
  console.table(summarizeByDay((r) => r.docUpdateTime));

  // Agrupamento por departamento em naturaldaterra
  const ndtDeptMap = new Map<
    string,
    { total: number; healthy: number; zeroPrice: number; outOfStock: number; problem: number }
  >();
  for (const r of ndtRows) {
    const dept = extractCleanRawDepartment(r.categoryPath) ?? '(SEM_DEPARTAMENTO)';
    const cur = ndtDeptMap.get(dept) ?? {
      total: 0,
      healthy: 0,
      zeroPrice: 0,
      outOfStock: 0,
      problem: 0,
    };
    cur.total += 1;
    const isZero = r.price === null || r.price <= 0;
    if (isZero) cur.zeroPrice += 1;
    if (!r.inStock) cur.outOfStock += 1;
    if (isZero || !r.inStock) {
      cur.problem += 1;
    } else {
      cur.healthy += 1;
    }
    ndtDeptMap.set(dept, cur);
  }

  const ndtDeptTable = Array.from(ndtDeptMap.entries())
    .sort((a, b) => b[1].zeroPrice - a[1].zeroPrice)
    .map(([dept, c]) => ({
      departamento: dept,
      total: c.total,
      saudaveis: c.healthy,
      preco_zero: c.zeroPrice,
      sem_estoque: c.outOfStock,
      pct_preco_zero: pct(c.zeroPrice, c.total),
      pct_sem_estoque: pct(c.outOfStock, c.total),
    }));

  console.log('\n--- 3G. naturaldaterra POR DEPARTAMENTO ---');
  console.table(ndtDeptTable);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[AUDIT READ-ONLY] Erro:', err);
    process.exit(1);
  });

