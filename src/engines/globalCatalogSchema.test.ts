import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GLOBAL_CATALOG_CANONICAL_FIELDS,
  GLOBAL_CATALOG_CANONICAL_FIELD_SET,
  LEGACY_DUPLICATE_CATALOG_FIELDS,
  normalizeCatalogTimestampIso,
  readCanonicalGlobalCatalogDoc,
  serializeCanonicalGlobalCatalogPatch,
  serializeCanonicalGlobalCatalogWrite,
} from './globalCatalogSchema.ts';
import { buildCurationPendingItem } from '../functions/adminOperations.ts';
import { extractValidCatalogTaxonomy } from '../services/catalogPropagationService.ts';

function assertOnlyCanonicalKeys(doc: Record<string, unknown>, context: string): void {
  const keys = Object.keys(doc);
  for (const key of keys) {
    assert.ok(
      GLOBAL_CATALOG_CANONICAL_FIELD_SET.has(key),
      `${context}: campo fora do schema canônico detectado -> "${key}"`,
    );
    assert.ok(
      !LEGACY_DUPLICATE_CATALOG_FIELDS.has(key),
      `${context}: campo legado duplicado PT/EN não pode ser gravado -> "${key}"`,
    );
  }
  assert.equal('updatedAt' in doc, false, `${context}: não deve gravar updatedAt`);
  assert.equal('serverUpdatedAt' in doc, false, `${context}: não deve gravar serverUpdatedAt`);
  assert.equal(typeof doc.updated_at, 'string', `${context}: deve gravar updated_at ISO-8601`);
}

test('Fase 4 — serializeCanonicalGlobalCatalogWrite emite exatamente os 22 campos canônicos sem duplicações PT/EN nem updatedAt', () => {
  const nowIso = '2026-12-19T12:00:00.000Z';
  const written = serializeCanonicalGlobalCatalogWrite(
    {
      ean: '7891000100103',
      gtin: '7891000100103',
      nome: 'LEITE INTEGRAL NINHO 1L',
      nome_limpo: 'Leite Integral Ninho 1L',
      descricao: 'Leite Integral Ninho 1L',
      marca: 'Nestlé',
      categoria: 'Laticínios',
      categoria_macro: 'Laticínios e frios',
      subcategoria: 'Leites',
      onde_guardamos_efetivo: 'Despensa',
      comodo: 'Despensa',
      product_type_key: 'laticinios__leite_uht',
      tamanho: '1L',
      unidade_efetiva: 'UN',
      foto_url: 'https://cdn.example.com/leite-ninho-1l.jpg',
      imagem_url: 'https://cdn.example.com/leite-ninho-1l.jpg',
      imagem: 'https://cdn.example.com/leite-ninho-1l.jpg',
      taxonomy_source: 'store_sku_index_deterministic',
      updatedAt: '2026-01-01T00:00:00.000Z',
      serverUpdatedAt: '2026-01-01T00:00:00.000Z',
      dietary_tags: ['sem_gluten'],
      medical_tags: ['lactose'],
    },
    { docId: '7891000100103', nowIso },
  );

  const record = written as unknown as Record<string, unknown>;
  assertOnlyCanonicalKeys(record, 'serializeCanonicalGlobalCatalogWrite');
  assert.equal(Object.keys(record).length, GLOBAL_CATALOG_CANONICAL_FIELDS.length);
  assert.equal(written.gtin, '7891000100103');
  assert.equal(written.doc_key_type, 'gtin');
  assert.equal(written.clean_display_name, 'Leite Integral Ninho 1L');
  assert.equal(written.brand, 'Nestlé');
  assert.equal(written.product_type_key, 'laticinios__leite_uht');
  assert.equal(written.category_macro, 'Laticínios e frios');
  assert.equal(written.subcategory, 'Leites');
  assert.equal(written.storage_location, 'Despensa');
  assert.equal(written.net_quantity, '1L');
  assert.equal(written.measurement_unit, 'un');
  assert.equal(written.unit_multiplier, 1);
  assert.equal(written.image_url, 'https://cdn.example.com/leite-ninho-1l.jpg');
  assert.deepEqual(written.dietary_tags, ['sem_gluten']);
  assert.deepEqual(written.medical_tags, ['lactose']);
  assert.equal(written.source, 'store_sku_index_deterministic');
  assert.equal(written.created_at, nowIso);
  assert.equal(written.updated_at, nowIso);
});

test('Fase 4 — serializeCanonicalGlobalCatalogWrite rejeita pseudo-EAN zero-padded e balança 2*, preservando manual_override e created_at', () => {
  const existingLegacy = {
    nome: 'Banana Nanica',
    categoria_macro: 'Hortifrúti',
    subcategoria: 'Frutas',
    product_type_key: 'hortifruti__banana_nanica',
    onde_guardamos_efetivo: 'Fruteira',
    manual_override: true,
    createdAt: '2025-10-01T08:00:00.000Z',
    updatedAt: '2025-10-02T08:00:00.000Z',
  };

  const written = serializeCanonicalGlobalCatalogWrite(
    {
      ean: '0000000012345',
      gtin: '2000123004501',
      categoria_macro: 'Mercearia',
      subcategoria: 'Outros',
      product_type_key: 'mercearia__outro',
      comodo: 'Despensa',
    },
    { existing: existingLegacy, docId: 'sku_banana_nanica', nowIso: '2026-12-19T15:00:00.000Z' },
  );

  assertOnlyCanonicalKeys(written as unknown as Record<string, unknown>, 'manual_override_write');
  assert.equal(written.gtin, null);
  assert.equal(written.doc_key_type, 'generic');
  assert.equal(written.manual_override, true);
  assert.equal(written.needs_curation, false);
  assert.equal(written.product_type_key, 'hortifruti__banana_nanica');
  assert.equal(written.category_macro, 'Hortifrúti');
  assert.equal(written.storage_location, 'Fruteira');
  assert.equal(written.is_perishable, true);
  assert.equal(written.created_at, '2025-10-01T08:00:00.000Z');
  assert.equal(written.updated_at, '2025-10-02T08:00:00.000Z');
});

test('Fase 4 — serializeCanonicalGlobalCatalogPatch converte patches legados de curadoria/enriquecimento para chaves estritamente canônicas', () => {
  const patch = serializeCanonicalGlobalCatalogPatch(
    {
      ean: '7891024135006',
      marca: 'Colgate',
      nome: 'Creme Dental Colgate Total 12 90g',
      categoria_macro: 'Higiene e beleza',
      subcategoria: 'Higiene bucal',
      product_type_key: 'higiene__creme_dental',
      onde_guardamos_efetivo: 'Banheiro',
      comodo: 'Banheiro',
      tamanho: '90g',
      unidade_efetiva: 'g',
      foto_url: 'https://cdn.example.com/colgate.jpg',
      taxonomy_source: 'manual_override',
      manual_override: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
      serverUpdatedAt: '2026-01-01T00:00:00.000Z',
    },
    { docId: '7891024135006', nowIso: '2026-12-19T18:30:00.000Z', preserveManualOverride: false },
  );

  assertOnlyCanonicalKeys(patch as unknown as Record<string, unknown>, 'canonical_patch');
  assert.equal(patch.gtin, '7891024135006');
  assert.equal(patch.doc_key_type, 'gtin');
  assert.equal(patch.brand, 'Colgate');
  assert.equal(patch.clean_display_name, 'Creme Dental Colgate Total 12 90g');
  assert.equal(patch.category_macro, 'Higiene e beleza');
  assert.equal(patch.subcategory, 'Higiene bucal');
  assert.equal(patch.storage_location, 'Banheiro');
  assert.equal(patch.net_quantity, '90g');
  assert.equal(patch.measurement_unit, 'g');
  assert.equal(patch.image_url, 'https://cdn.example.com/colgate.jpg');
  assert.equal(patch.manual_override, true);
  assert.equal(patch.needs_curation, false);
  assert.equal(patch.updated_at, '2026-12-19T18:30:00.000Z');
});

test('Fase 4 — leitura retrocompatível lê documentos legados PT/EN (updatedAt/serverUpdatedAt/Firestore Timestamp) e documentos canônicos novos de forma equivalente', () => {
  const legacyDoc = {
    id: '7891000100103',
    ean: '7891000100103',
    nome: 'AZEITE EXTRA VIRGEM ANDORINHA 500ML',
    nome_limpo: 'Azeite Extra Virgem Andorinha 500ml',
    marca: 'Andorinha',
    categoria: 'Mercearia',
    subcategoria: 'Azeites e óleos',
    product_type_key: 'azeites_e_oleos__azeite_extra_virgem',
    comodo: 'Despensa',
    tamanho: '500ml',
    unidade_efetiva: 'ml',
    imagem_url: 'https://cdn.example.com/andorinha.jpg',
    origem: 'nfce',
    serverUpdatedAt: { seconds: 1735689600 },
    createdAt: '2024-06-01T10:00:00.000Z',
  };

  const legacyRead = readCanonicalGlobalCatalogDoc(legacyDoc, legacyDoc.id);
  assert.equal(legacyRead.gtin, '7891000100103');
  assert.equal(legacyRead.doc_key_type, 'gtin');
  assert.equal(legacyRead.clean_display_name, 'Azeite Extra Virgem Andorinha 500ml');
  assert.equal(legacyRead.brand, 'Andorinha');
  assert.equal(legacyRead.category_macro, 'Mercearia');
  assert.equal(legacyRead.subcategory, 'Azeites e óleos');
  assert.equal(legacyRead.storage_location, 'Despensa');
  assert.equal(legacyRead.net_quantity, '500ml');
  assert.equal(legacyRead.measurement_unit, 'ml');
  assert.equal(legacyRead.image_url, 'https://cdn.example.com/andorinha.jpg');
  assert.equal(legacyRead.source, 'nfce');
  assert.equal(legacyRead.created_at, '2024-06-01T10:00:00.000Z');
  assert.equal(legacyRead.updated_at, normalizeCatalogTimestampIso({ seconds: 1735689600 }));

  // Documento canônico enxuto (22 campos) lido pelos consumidores do Core (Curadoria e Propagação)
  const canonicalDoc = serializeCanonicalGlobalCatalogWrite(legacyDoc, {
    docId: legacyDoc.id,
    nowIso: '2026-12-19T20:00:00.000Z',
  });
  const docWithId = {
    id: legacyDoc.id,
    ...(canonicalDoc as unknown as Record<string, unknown>),
  };

  const curationItem = buildCurationPendingItem('global_products_catalog', docWithId);
  assert.equal(curationItem.categoria_macro, 'Mercearia');
  assert.equal(curationItem.subcategoria, 'Azeites e óleos');
  assert.equal(curationItem.product_type_key, 'azeites_e_oleos__azeite_extra_virgem');
  assert.equal(curationItem.comodo, 'Despensa');
  assert.equal(curationItem.ean, '7891000100103');
  assert.equal(curationItem.brand, 'Andorinha');
  assert.equal(curationItem.image_url, 'https://cdn.example.com/andorinha.jpg');
  assert.equal(curationItem.tamanho, '500ml');
  assert.equal(curationItem.updated_at, '2026-12-19T20:00:00.000Z');

  const propagationSnapshot = extractValidCatalogTaxonomy(docWithId);
  assert.ok(propagationSnapshot, 'Propagação deve extrair taxonomia válida de documento canônico 22-campos');
  assert.equal(propagationSnapshot?.categoria_macro, 'Despensa e mercearia');
  assert.equal(propagationSnapshot?.subcategoria, 'Azeites e óleos');
  assert.equal(propagationSnapshot?.product_type_key, 'azeites_e_oleos__azeite_extra_virgem');
  assert.equal(propagationSnapshot?.onde_guardamos_efetivo, 'Despensa');
  assert.equal(propagationSnapshot?.ean, '7891000100103');
  assert.equal(propagationSnapshot?.size_text, '500ml');
});
