import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  buildAlphanumericCompactSignature,
  buildStoreAlias,
  isNumericOnlyOrGtinText,
  matchesDeparaBrandAndMeasure,
  resolvePhysicalUnitLock,
  validateGs1Gtin,
} from './ingestion.ts';
import {
  buildExistingProductTypeKeysPromptSection,
  type CurationAiSuggestFn,
  type CurationSuggestInput,
} from './curationAiSuggester.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
  mergeCatalogProductPreservingOverride,
} from '../functions/ingestPurchase.ts';
import {
  createAdminOperationsRouter,
  EXPLORER_PURGE_BATCH_SIZE,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  deduplicateGlobalCatalogSkus,
  extractStrictDeduplicationGtin,
  normalizeCompactDescription,
  type CatalogDeduplicationStore,
  type CatalogReferenceDoc,
} from '../services/catalogDeduplicationService.ts';
import { createAdminTaxonomyCommercialRouter } from '../functions/taxonomyCommercialRoutes.ts';

function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res())),
          ),
      });
    });
  });
}

function createInMemoryAdminOpsAdapter(
  seed: Record<string, Array<Record<string, unknown> & { id: string }>>,
) {
  const collections = new Map<string, Map<string, Record<string, unknown> & { id: string }>>();
  for (const [path, docs] of Object.entries(seed)) {
    const map = new Map<string, Record<string, unknown> & { id: string }>();
    for (const doc of docs) {
      map.set(doc.id, structuredClone(doc));
    }
    collections.set(path, map);
  }

  const batchCommitSizes: number[] = [];

  const adapter: AdminOperationsAdapter = {
    async listCollectionDocs(collectionPath: string, limit: number) {
      const map = collections.get(collectionPath);
      if (!map) return [];
      return Array.from(map.values())
        .slice(0, limit)
        .map((d) => structuredClone(d));
    },
    async getCollectionDoc(collectionPath: string, docId: string) {
      const doc = collections.get(collectionPath)?.get(docId);
      return doc ? structuredClone(doc) : null;
    },
    async mergeDocumentInTransaction(collectionPath, docId, updater) {
      let map = collections.get(collectionPath);
      if (!map) {
        map = new Map();
        collections.set(collectionPath, map);
      }
      const existing = map.get(docId) ? structuredClone(map.get(docId)!) : null;
      const patch = updater(existing);
      const merged = { ...(existing ?? {}), ...patch, id: docId };
      map.set(docId, merged);
      return structuredClone(merged);
    },
    async deleteCollectionDoc(collectionPath: string, docId: string) {
      collections.get(collectionPath)?.delete(docId);
    },
    async discoverActiveUserIds() {
      const uids = new Set<string>();
      for (const path of collections.keys()) {
        if (path === 'users') {
          for (const id of collections.get(path)!.keys()) {
            uids.add(id);
          }
        }
        const parts = path.split('/');
        if (parts.length === 3 && parts[0] === 'users' && parts[1]) {
          uids.add(parts[1]);
        }
      }
      return Array.from(uids).sort();
    },
    async purgeCollectionInBatches(collectionPath: string, batchSize = EXPLORER_PURGE_BATCH_SIZE) {
      const map = collections.get(collectionPath);
      if (!map || map.size === 0) {
        return { deletedCount: 0, batchesCommitted: 0 };
      }
      const safeSize = Math.min(Math.max(1, batchSize), 450);
      let deletedCount = 0;
      let batchesCommitted = 0;
      while (map.size > 0) {
        const keys = Array.from(map.keys()).slice(0, safeSize);
        for (const key of keys) {
          map.delete(key);
        }
        batchCommitSizes.push(keys.length);
        deletedCount += keys.length;
        batchesCommitted += 1;
      }
      return { deletedCount, batchesCommitted };
    },
  };

  return { adapter, collections, batchCommitSizes };
}

test('GS1 string GTIN validation preserves leading zeros and routes scale/internal codes to codigo_interno_loja', () => {
  const validWithLeadingZero = validateGs1Gtin('0736532813725');
  assert.equal(validWithLeadingZero.valid, true);
  assert.equal(typeof validWithLeadingZero.gtin_valido, 'string');
  assert.equal(validWithLeadingZero.gtin_valido, '0736532813725');
  assert.equal(validWithLeadingZero.gtin_valido?.length, 13);
  assert.equal(validWithLeadingZero.codigo_interno_loja, null);
  assert.equal(validWithLeadingZero.is_weighable_barcode, false);

  // Invalid Mod-10 check digit
  const badCheckDigit = validateGs1Gtin('0736532813726');
  assert.equal(badCheckDigit.valid, false);
  assert.equal(badCheckDigit.gtin_valido, null);
  assert.equal(badCheckDigit.codigo_interno_loja, '0736532813726');

  // Scale barcode starting with 2 -> NEVER gtin_valido, goes to codigo_interno_loja
  const scaleCode = validateGs1Gtin('2000123004501');
  assert.equal(scaleCode.valid, false);
  assert.equal(scaleCode.gtin_valido, null);
  assert.equal(scaleCode.is_weighable_barcode, true);
  assert.equal(scaleCode.codigo_interno_loja, '2000123004501');

  // Short internal store code -> codigo_interno_loja
  const shortInternal = validateGs1Gtin('9876');
  assert.equal(shortInternal.valid, false);
  assert.equal(shortInternal.gtin_valido, null);
  assert.equal(shortInternal.codigo_interno_loja, '9876');

  // Float number is never accepted as GTIN
  const floatVal = validateGs1Gtin(736532813725.5);
  assert.equal(floatVal.valid, false);
  assert.equal(floatVal.gtin_valido, null);

  // Zero-padded internal codes (00000*) -> NEVER gtin_valido even with valid Mod-10, goes to codigo_interno_loja
  const zeroPaddedMod10 = validateGs1Gtin('0000000012348');
  assert.equal(zeroPaddedMod10.valid, false);
  assert.equal(zeroPaddedMod10.gtin_valido, null);
  assert.equal(zeroPaddedMod10.is_weighable_barcode, false);
  assert.equal(zeroPaddedMod10.codigo_interno_loja, '0000000012348');

  const zeroPaddedShort = validateGs1Gtin('00000123');
  assert.equal(zeroPaddedShort.valid, false);
  assert.equal(zeroPaddedShort.gtin_valido, null);
  assert.equal(zeroPaddedShort.is_weighable_barcode, false);
  assert.equal(zeroPaddedShort.codigo_interno_loja, '00000123');
});

test('assinatura_compacta normalizes spacing/accents/underscores and blocks numeric-only descriptions', () => {
  const a = buildAlphanumericCompactSignature('Guioza Long Way 240g Carne Bovina');
  const b = buildAlphanumericCompactSignature('GUIOZA LONG WAY 240 G CARNE BOVINA');
  const c = buildAlphanumericCompactSignature('guioza_long_way_240_g_carne_bovina');
  assert.equal(a, 'guiozalongway240gcarnebovina');
  assert.equal(b, a);
  assert.equal(c, a);

  assert.equal(
    buildAlphanumericCompactSignature('Salada La Vita 150g'),
    buildAlphanumericCompactSignature('SALADA LA VITA 150 G'),
  );
  assert.equal(buildStoreAlias('12.345.678/0001-99', '9876'), '12345678000199_9876');

  assert.equal(isNumericOnlyOrGtinText('0736532813725'), true);
  assert.equal(isNumericOnlyOrGtinText('Guioza Long Way 240g'), false);

  // Guard prevents writing numeric-only GTIN into descricao
  const merged = mergeCatalogProductPreservingOverride(null, {
    id: '0736532813725',
    gtin: '0736532813725',
    descricao: '0736532813725',
    descricao_original: 'GUIOZA LONG WAY 240G CARNE BOVINA',
    produto_generico: 'Guioza',
  });
  assert.equal(isNumericOnlyOrGtinText(String(merged.record.descricao ?? '')), false);
  assert.equal(merged.record.gtin, '0736532813725');
});

test('Physical unit lock distinguishes packaged UN items from bulk KG items and De-Para checks brand + measure', () => {
  assert.equal(
    resolvePhysicalUnitLock({
      normalizedDescription: 'Guioza Long Way 240g Carne Bovina',
      rawUnit: 'KG',
      isWeighableBarcode: false,
      quantidade: 1,
    }),
    'UN',
  );
  assert.equal(
    resolvePhysicalUnitLock({
      normalizedDescription: 'Tomate Italiano',
      rawUnit: 'KG',
      isWeighableBarcode: true,
      quantidade: 0.65,
    }),
    'KG',
  );

  assert.equal(
    matchesDeparaBrandAndMeasure(
      { description: 'GUIOZA BOVINO LONG WAY 240 G', marca: 'Long Way' },
      { description: 'Guioza Long Way Carne Bovina 240g', marca: 'Long Way' },
    ),
    true,
  );
  assert.equal(
    matchesDeparaBrandAndMeasure(
      { description: 'GUIOZA BOVINO LONG WAY 500 G', marca: 'Long Way' },
      { description: 'Guioza Long Way Carne Bovina 240g', marca: 'Long Way' },
    ),
    false,
  );

  const promptSection = buildExistingProductTypeKeysPromptSection([
    'massas_orientais__guioza',
    'saladas__salada',
  ]);
  assert.match(promptSection, /massas_orientais__guioza/);
  assert.match(promptSection, /saladas__salada/);
});

test('XML + QR Code SKU unification: 1 physical SKU = 1 catalog doc across GTIN, alias, store_alias, and supermarket_depara', async () => {
  const aiCalls: CurationSuggestInput[] = [];
  const mockAi: CurationAiSuggestFn = async (input) => {
    aiCalls.push(input);
    const desc = `${input.descricao ?? ''} ${input.nome ?? ''}`.toLowerCase();
    if (desc.includes('guioza')) {
      return {
        categoria_macro: 'Congelados e pratos prontos',
        subcategoria: 'Pratos Prontos Congelados',
        produto_generico: 'Guioza',
        product_type_key: 'pratos_prontos_congelados__guioza',
        product_type_label: 'Guioza',
        onde_guardamos_efetivo: 'Freezer',
        justificativa: 'Guioza congelado.',
        source: 'gemini',
        model: 'gemini-3.5-flash-lite',
      };
    }
    if (desc.includes('tomate')) {
      return {
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes',
        produto_generico: 'Tomate',
        product_type_key: 'legumes__tomate',
        product_type_label: 'Tomate',
        onde_guardamos_efetivo: 'Geladeira',
        justificativa: 'Tomate in natura.',
        source: 'gemini',
        model: 'gemini-3.5-flash-lite',
      };
    }
    return {
      categoria_macro: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e Snacks',
      produto_generico: 'Biscoito de Arroz',
      product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
      product_type_label: 'Biscoito de Arroz',
      onde_guardamos_efetivo: 'Despensa/Armário',
      justificativa: 'Biscoito de arroz.',
      source: 'gemini',
      model: 'gemini-3.5-flash-lite',
    };
  };

  const store = new InMemoryIngestPurchaseStore({
    globalCatalog: {
      '7891000100103': {
        id: '7891000100103',
        gtin: '7891000100103',
        descricao: 'Leite Integral Italac 1L',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite',
        product_type_key: 'leites__leite',
        product_type_label: 'Leite',
        onde_guardamos_efetivo: 'Geladeira',
        aliases: ['leiteintegralitalac1l'],
      },
    },
    supermarketDepara: {
      dp_guioza_longway: {
        id: 'dp_guioza_longway',
        supermercado: 'St. Marche',
        descricao_cupom: 'Guioza Long Way Carne Bovina 240g',
        marca: 'Long Way',
        gtin: '0736532813725',
      },
    },
    purchasesByUser: {
      u_sku: {
        compra_xml_1: {
          id: 'compra_xml_1',
          chave_acesso: '35261212345678000199650010000012341000012345',
          estabelecimento: 'Mambo',
          cnpj_emissor: '12.345.678/0001-99',
          data_emissao: '2026-11-10T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'GUIOZA LONG WAY 240G CARNE BOVINA',
              gtin: '0736532813725',
              codigo_loja: '9876',
              unidade: 'KG',
              quantidade: 1,
              valorUnitario: 24.9,
            },
          ],
        },
        compra_qr_alias_2: {
          id: 'compra_qr_alias_2',
          chave_acesso: '35261212345678000199650010000012351000012346',
          estabelecimento: 'Pão de Açúcar',
          cnpj_emissor: '98.765.432/0001-11',
          data_emissao: '2026-11-15T12:00:00.000Z',
          itens: [
            {
              // QR Code WITHOUT GTIN, space difference "240 g" vs "240g"
              descricaoOriginal: 'Guioza Long Way 240 g Carne Bovina',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 25.5,
            },
          ],
        },
        compra_qr_store_alias_3: {
          id: 'compra_qr_store_alias_3',
          chave_acesso: '35261212345678000199650010000012361000012347',
          estabelecimento: 'Mambo',
          cnpj_emissor: '12.345.678/0001-99',
          data_emissao: '2026-11-20T12:00:00.000Z',
          itens: [
            {
              // QR Code WITHOUT GTIN, rearranged wording, same store CNPJ + codigo_loja
              descricaoOriginal: 'GUIOZA CARNE BOVINA LONG WAY 240G',
              codigo_loja: '9876',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 24.9,
            },
          ],
        },
        compra_qr_depara_4: {
          id: 'compra_qr_depara_4',
          chave_acesso: '35261212345678000199650010000012371000012348',
          estabelecimento: 'St. Marche',
          cnpj_emissor: '55.444.333/0001-22',
          data_emissao: '2026-11-25T12:00:00.000Z',
          itens: [
            {
              // QR Code WITHOUT GTIN, unseen alias, different store -> resolved via Passo C (supermarket_depara)
              descricaoOriginal: 'GUIOZA BOVINO LONG WAY 240 G',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 26.0,
            },
          ],
        },
        compra_pesavel_5: {
          id: 'compra_pesavel_5',
          chave_acesso: '35261212345678000199650010000012381000012349',
          estabelecimento: 'Mambo',
          cnpj_emissor: '12.345.678/0001-99',
          data_emissao: '2026-11-28T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'TOMATE ITALIANO',
              gtin: '2000123004501',
              unidade: 'KG',
              quantidade: 0.75,
              valorUnitario: 12.9,
            },
          ],
        },
      },
    },
  });

  // 1) XML Receipt (Passo D -> creates 1 doc with leading-zero GTIN ID and passes existing keys to Gemini)
  const r1 = await executeIngestPurchase(
    { uid: 'u_sku', compraId: 'compra_xml_1', source: 'xml' },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(r1.status, 200);
  assert.equal(aiCalls.length, 1);
  assert.ok(
    aiCalls[0]?.existingProductTypeKeys?.includes('leites__leite'),
    'Gemini must receive existing product_type_key list from global_products_catalog',
  );

  const guiozaDocAfter1 = store.globalCatalog.get('0736532813725');
  assert.ok(guiozaDocAfter1, 'Catalog doc ID must preserve leading-zero GTIN 0736532813725');
  assert.equal(guiozaDocAfter1.gtin, '0736532813725');
  assert.equal(isNumericOnlyOrGtinText(String(guiozaDocAfter1.descricao ?? '')), false);
  assert.ok(
    Array.isArray(guiozaDocAfter1.aliases) &&
      guiozaDocAfter1.aliases.includes('guiozalongway240gcarnebovina'),
  );
  assert.ok(
    Array.isArray(guiozaDocAfter1.store_aliases) &&
      guiozaDocAfter1.store_aliases.includes('12345678000199_9876'),
  );

  // Verify physical unit lock forced packaged 240g item to UN
  const savedPurchase1 = await store.getUserPurchase('u_sku', 'compra_xml_1');
  const savedItem1 = (savedPurchase1?.itens as Array<Record<string, unknown>>)[0];
  assert.equal(savedItem1?.unidade_efetiva, 'UN');
  assert.equal(savedItem1?.catalog_doc_id, '0736532813725');

  const catalogSizeAfter1 = store.globalCatalog.size;

  // 2) Duplicate fiscal key replay -> idempotent, 0 extra Gemini calls
  const replay = await executeIngestPurchase(
    {
      uid: 'u_sku',
      compraId: 'compra_xml_1_dup',
      source: 'xml',
      chave_acesso: '35261212345678000199650010000012341000012345',
      purchase: {
        estabelecimento: 'Mambo',
        itens: [{ descricaoOriginal: 'GUIOZA LONG WAY 240G CARNE BOVINA' }],
      },
    },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(replay.status, 200);
  if (replay.status === 200) {
    assert.equal(replay.body.idempotentReplay, true);
  }
  assert.equal(aiCalls.length, 1);

  // 3) QR Code Receipt WITHOUT GTIN matching via Passo B (aliases)
  const r2 = await executeIngestPurchase(
    { uid: 'u_sku', compraId: 'compra_qr_alias_2', source: 'nfce' },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(r2.status, 200);
  assert.equal(store.globalCatalog.size, catalogSizeAfter1, 'Must NOT duplicate catalog SKU on QR alias match');
  assert.equal(aiCalls.length, 1, 'Must NOT call Gemini again when resolved by Passo B alias');

  // 4) QR Code Receipt WITHOUT GTIN matching via Passo B (store_aliases)
  const r3 = await executeIngestPurchase(
    { uid: 'u_sku', compraId: 'compra_qr_store_alias_3', source: 'nfce' },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(r3.status, 200);
  assert.equal(store.globalCatalog.size, catalogSizeAfter1, 'Must NOT duplicate catalog SKU on store_alias match');
  assert.equal(aiCalls.length, 1, 'Must NOT call Gemini again when resolved by Passo B store_alias');
  const guiozaDocAfter3 = store.globalCatalog.get('0736532813725')!;
  assert.ok(
    Array.isArray(guiozaDocAfter3.aliases) &&
      guiozaDocAfter3.aliases.includes('guiozacarnebovinalongway240g'),
    'Must learn new compact alias on existing SKU doc',
  );

  // 5) QR Code Receipt WITHOUT GTIN matching via Passo C (supermarket_depara brand + weight)
  const r4 = await executeIngestPurchase(
    { uid: 'u_sku', compraId: 'compra_qr_depara_4', source: 'nfce' },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(r4.status, 200);
  assert.equal(store.globalCatalog.size, catalogSizeAfter1, 'Must NOT duplicate catalog SKU on Passo C depara match');
  assert.equal(aiCalls.length, 1, 'Must NOT call Gemini again when Passo C links to existing catalog GTIN');
  const guiozaDocAfter4 = store.globalCatalog.get('0736532813725')!;
  assert.ok(
    Array.isArray(guiozaDocAfter4.aliases) &&
      guiozaDocAfter4.aliases.includes('guiozabovinolongway240g'),
    'Must learn new alias discovered via Passo C depara',
  );

  // 6) Weighable scale barcode (starts with 2): stays KG, stored only in codigo_interno_loja, never GTIN
  const r5 = await executeIngestPurchase(
    { uid: 'u_sku', compraId: 'compra_pesavel_5', source: 'nfce' },
    store,
    { curationAiSuggester: mockAi, enableAiFallback: true },
  );
  assert.equal(r5.status, 200);
  assert.equal(store.globalCatalog.has('2000123004501'), false, 'Scale barcode must NEVER become catalog GTIN doc ID');
  const savedPurchase5 = await store.getUserPurchase('u_sku', 'compra_pesavel_5');
  const savedItem5 = (savedPurchase5?.itens as Array<Record<string, unknown>>)[0];
  assert.equal(savedItem5?.unidade_efetiva, 'KG');
  assert.equal(savedItem5?.codigo_interno_loja, '2000123004501');
  assert.equal(savedItem5?.gtin ?? null, null);
});

test('POST /api/admin/explorer/purge-table enforces auth, blocks admin_users, and deletes >500 docs via paginated WriteBatch', async () => {
  const manyCatalogDocs = Array.from({ length: 520 }, (_, i) => ({
    id: `sku_${String(i + 1).padStart(4, '0')}`,
    descricao: `Produto Teste ${i + 1}`,
  }));

  const { adapter, collections, batchCommitSizes } = createInMemoryAdminOpsAdapter({
    global_products_catalog: manyCatalogDocs,
    store_sku_index: [{ id: 'sku1', rede: 'Mambo', preco: 9.9 }],
    'users/u1/itens_expandidos': [{ id: 'ie1', product_type_key: 'leites__leite' }],
    'users/u2/itens_expandidos': [{ id: 'ie2', product_type_key: 'cafes__cafe' }],
    'users/u1/compras': [{ id: 'c1', estabelecimento: 'Mambo' }],
    'users/u1/preferencias_itens': [{ id: 'p1', product_type_key: 'leites__leite' }],
    admin_users: [{ id: 'admin_1', email: 'LuisCapuano@gmail.com', role: 'super_admin', active: true }],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      adapter,
      apiToken: 'super-secret-admin-token',
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. Rejects missing Bearer token (401)
    const unauthRes = await fetch(`${server.baseUrl}/api/admin/explorer/purge-table`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ table: 'catalog_master' }),
    });
    assert.equal(unauthRes.status, 401);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer super-secret-admin-token',
    };

    // 2. Explicitly blocks admin_users (400) and never touches admin_users documents
    const adminUsersRes = await fetch(`${server.baseUrl}/api/admin/explorer/purge-table`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ table: 'admin_users' }),
    });
    assert.equal(adminUsersRes.status, 400);
    assert.equal(collections.get('admin_users')?.size, 1);

    // 3. Purges 520 catalog_master docs in 2 paginated WriteBatches (450 + 70)
    const purgeCatalogRes = await fetch(`${server.baseUrl}/api/admin/explorer/purge-table`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ table: 'catalog_master' }),
    });
    assert.equal(purgeCatalogRes.status, 200);
    const catalogBody = (await purgeCatalogRes.json()) as {
      ok: boolean;
      deleted_count: number;
      batches_committed: number;
      affected_collections: string[];
    };
    assert.equal(catalogBody.ok, true);
    assert.equal(catalogBody.deleted_count, 520);
    assert.equal(catalogBody.batches_committed, 2);
    assert.deepEqual(batchCommitSizes.slice(0, 2), [450, 70]);
    assert.equal(collections.get('global_products_catalog')?.size, 0);

    // 4. User-scoped purge with explicit uid only deletes that user's subcollection
    const purgeU1Res = await fetch(`${server.baseUrl}/api/admin/explorer/purge-table`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ table: 'itens_expandidos', uid: 'u1' }),
    });
    assert.equal(purgeU1Res.status, 200);
    assert.equal(collections.get('users/u1/itens_expandidos')?.size, 0);
    assert.equal(collections.get('users/u2/itens_expandidos')?.size, 1);

    // 5. All-users purge clears remaining users + other data tables
    for (const table of [
      'itens_expandidos',
      'compras_lidas',
      'preferencias_usuario',
      'economizar_cache',
    ]) {
      const res = await fetch(`${server.baseUrl}/api/admin/explorer/purge-table`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ table }),
      });
      assert.equal(res.status, 200, `Expected 200 purging ${table}`);
    }

    assert.equal(collections.get('users/u2/itens_expandidos')?.size, 0);
    assert.equal(collections.get('users/u1/compras')?.size, 0);
    assert.equal(collections.get('users/u1/preferencias_itens')?.size, 0);
    assert.equal(collections.get('store_sku_index')?.size, 0);

    // admin_users MUST remain completely untouched after every purge
    assert.equal(collections.get('admin_users')?.size, 1);
  } finally {
    await server.close();
  }
});

function createInMemoryDeduplicationStore(seed: {
  catalog: Array<Record<string, unknown> & { id: string }>;
  depara?: CatalogReferenceDoc[];
  shoppingList?: CatalogReferenceDoc[];
}) {
  const catalogMap = new Map<string, Record<string, unknown> & { id: string }>();
  for (const doc of seed.catalog) {
    catalogMap.set(doc.id, structuredClone(doc));
  }
  const deparaMap = new Map<string, CatalogReferenceDoc>();
  for (const doc of seed.depara ?? []) {
    deparaMap.set(doc.docPath, structuredClone(doc));
  }
  const shoppingListMap = new Map<string, CatalogReferenceDoc>();
  for (const doc of seed.shoppingList ?? []) {
    shoppingListMap.set(doc.docPath, structuredClone(doc));
  }

  let mutationCalls = 0;

  const store: CatalogDeduplicationStore = {
    async listCatalogDocs() {
      return Array.from(catalogMap.values()).map((doc) => structuredClone(doc));
    },
    async listDeparaReferenceDocs() {
      return Array.from(deparaMap.values()).map((doc) => structuredClone(doc));
    },
    async listShoppingListReferenceDocs() {
      return Array.from(shoppingListMap.values()).map((doc) => structuredClone(doc));
    },
    async applyDeduplicationMutations(mutations) {
      mutationCalls += 1;
      for (const upd of mutations.winnerUpdates) {
        const existing = catalogMap.get(upd.docId) ?? { id: upd.docId };
        catalogMap.set(upd.docId, { ...existing, ...structuredClone(upd.patch), id: upd.docId });
      }
      for (const refUpd of mutations.referenceUpdates) {
        if (deparaMap.has(refUpd.docPath)) {
          const cur = deparaMap.get(refUpd.docPath)!;
          deparaMap.set(refUpd.docPath, {
            ...cur,
            data: { ...cur.data, ...structuredClone(refUpd.patch) },
          });
        } else if (shoppingListMap.has(refUpd.docPath)) {
          const cur = shoppingListMap.get(refUpd.docPath)!;
          shoppingListMap.set(refUpd.docPath, {
            ...cur,
            data: { ...cur.data, ...structuredClone(refUpd.patch) },
          });
        }
      }
      for (const delId of mutations.deleteCatalogDocIds) {
        catalogMap.delete(delId);
      }
    },
  };

  return {
    store,
    catalogMap,
    deparaMap,
    shoppingListMap,
    getMutationCalls: () => mutationCalls,
  };
}

test('normalizeCompactDescription and extractStrictDeduplicationGtin normalize spaced/glued descriptions and filter invalid/scale GTINs', () => {
  assert.equal(
    normalizeCompactDescription('GRANOLA PREMIUM G.SQUARE TRAD 200G'),
    'GRANOLAPREMIUMGSQUARETRAD200G',
  );
  assert.equal(
    normalizeCompactDescription('GRANOLAPREMIUMG.SQUARETRAD200G'),
    'GRANOLAPREMIUMGSQUARETRAD200G',
  );
  assert.equal(
    normalizeCompactDescription('  Café  Moído — Tradicional (500g)! '),
    'CAFEMOIDOTRADICIONAL500G',
  );
  assert.equal(normalizeCompactDescription('7891000100103'), '');

  // Valid GTINs (8 to 14 digits)
  assert.equal(extractStrictDeduplicationGtin({ gtin: '7891000100103' }), '7891000100103');
  assert.equal(extractStrictDeduplicationGtin({ gtin: '0736532813725' }), '0736532813725');
  assert.equal(extractStrictDeduplicationGtin({ ean: '78912345' }), '78912345');

  // Ignored: SEM GTIN, empty, all zeros, 13-digit scale barcode starting with 2
  assert.equal(extractStrictDeduplicationGtin({ gtin: 'SEM GTIN' }), null);
  assert.equal(extractStrictDeduplicationGtin({ gtin: '0000000000000' }), null);
  assert.equal(extractStrictDeduplicationGtin({ gtin: '2001234005678' }), null);
  assert.equal(extractStrictDeduplicationGtin({ id: '2001234005678', descricao: 'CARNE MOIDA PATINHO' }), null);
});

test('deduplicateGlobalCatalogSkus groups by GTIN and compact_description_key, preserves sovereign manual/SEFAZ fields, blocks conflicting GTIN merges, rewrites refs, and is idempotent', async () => {
  const { store, catalogMap, deparaMap, shoppingListMap, getMutationCalls } =
    createInMemoryDeduplicationStore({
      catalog: [
        // Group 1: Compact description match (spaced + SEFAZ GTIN vs glued without GTIN)
        {
          id: 'sku_granola_glued',
          descricao: 'GRANOLAPREMIUMG.SQUARETRAD200G',
          gtin: 'SEM GTIN',
          gtin_source: 'none',
          marca: 'G.Square',
          aliases: ['granolapremiumgsquaretrad200g'],
        },
        {
          id: '7898912345678',
          descricao: 'GRANOLA PREMIUM G.SQUARE TRAD 200G',
          gtin: '7898912345678',
          gtin_source: 'sefaz',
          product_type_key: 'cereais_e_granolas__granola',
          commercial_name: 'Granola Premium G.Square Tradicional 200g',
        },

        // Group 2: Same valid GTIN where manual_override doc MUST win and preserve curated fields
        {
          id: 'sku_qjo_manual',
          descricao: 'QJO PARM RAL PRESIDENT 50G',
          gtin: '7891095001122',
          gtin_source: 'store_lookup',
          manual_override: true,
          commercial_name: 'Queijo Parmesão Ralado Président 50g (Curado)',
          product_type_key: 'queijos__queijo_parmesao',
        },
        {
          id: '7891095001122',
          descricao: 'QUEIJO PARMESAO RALADO PRESIDENT 50G',
          gtin: '7891095001122',
          gtin_source: 'sefaz',
          commercial_name: 'Nome Automatico Da Loja',
          brand: 'Président',
          image_url: 'https://cdn.example.com/president-50g.jpg',
        },

        // Group 3: Compact description match (no GTINs — readable spaced description + completeness wins)
        {
          id: 'sku_patinho_glued',
          descricao: 'CARNEMOIDA PATINHO',
          gtin: '2001234005678', // scale barcode -> ignored
        },
        {
          id: 'sku_patinho_spaced',
          descricao: 'CARNE MOIDA PATINHO',
          gtin: 'SEM GTIN',
          product_type_key: 'carnes_bovinas__carne_moida',
          categoria_macro: 'Carnes, aves e peixes',
        },

        // Non-merge guard: IDENTICAL compact_description_key but CONFLICTING valid GTINs
        {
          id: '7891111111111',
          descricao: 'GATORADE ZERO UVA 500ML',
          gtin: '7891111111111',
          gtin_source: 'sefaz',
        },
        {
          id: '7892222222222',
          descricao: 'GATORADEZEROUVA500ML',
          gtin: '7892222222222',
          gtin_source: 'sefaz',
        },
      ],
      depara: [
        {
          docPath: 'supermarket_depara/dp_granola_1',
          id: 'dp_granola_1',
          data: { catalog_id: 'sku_granola_glued', supermercado: 'Mambo' },
        },
        {
          docPath: 'supermarket_depara/dp_qjo_1',
          id: 'dp_qjo_1',
          data: { catalog_id: '7891095001122', supermercado: 'Pão de Açúcar' },
        },
      ],
      shoppingList: [
        {
          docPath: 'users/u1/shopping_list/list_1',
          id: 'list_1',
          data: {
            catalog_id: 'sku_granola_glued',
            items: [
              { catalog_id: 'sku_patinho_glued', qty: 1 },
              { catalog_id: '7891111111111', qty: 2 },
            ],
          },
        },
      ],
    });

  // 1) Dry-run default does NOT mutate anything
  const preview = await deduplicateGlobalCatalogSkus({ dryRun: true }, { store });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.totalScanned, 8);
  assert.equal(preview.duplicateGroupsCount, 3);
  assert.equal(preview.mergedCount, 3);
  assert.equal(preview.updatedDeparaRefs, 2);
  assert.equal(preview.updatedShoppingListRefs, 1);
  assert.equal(getMutationCalls(), 0);
  assert.equal(catalogMap.size, 8);

  // Verify conflicting GTINs were NOT grouped together
  const allPlannedIds = preview.groups.flatMap((g) => [g.winnerId, ...g.absorbed.map((a) => a.id)]);
  assert.equal(allPlannedIds.includes('7891111111111'), false);
  assert.equal(allPlannedIds.includes('7892222222222'), false);

  // 2) Execute merge (dryRun: false)
  const executed = await deduplicateGlobalCatalogSkus(
    { dryRun: false },
    { store, nowFn: () => new Date('2026-12-05T12:00:00.000Z') },
  );
  assert.equal(executed.ok, true);
  assert.equal(executed.dryRun, false);
  assert.equal(executed.duplicateGroupsCount, 3);
  assert.equal(executed.mergedCount, 3);
  assert.equal(executed.updatedDeparaRefs, 2);
  assert.equal(executed.updatedShoppingListRefs, 1);
  assert.equal(getMutationCalls(), 1);
  assert.equal(catalogMap.size, 5);

  // Granola: SEFAZ GTIN doc won, absorbed glued doc's brand & merged_from_ids
  assert.equal(catalogMap.has('sku_granola_glued'), false);
  const granolaWinner = catalogMap.get('7898912345678')!;
  assert.equal(granolaWinner.gtin, '7898912345678');
  assert.equal(granolaWinner.gtin_source, 'sefaz');
  assert.equal(granolaWinner.marca, 'G.Square');
  assert.equal(granolaWinner.compact_description_key, 'GRANOLAPREMIUMGSQUARETRAD200G');
  assert.deepEqual(granolaWinner.merged_from_ids, ['sku_granola_glued']);

  // Queijo Parmesão: manual_override doc won, kept curated commercial_name, filled missing brand/image_url
  assert.equal(catalogMap.has('7891095001122'), false);
  const qjoWinner = catalogMap.get('sku_qjo_manual')!;
  assert.equal(qjoWinner.manual_override, true);
  assert.equal(qjoWinner.commercial_name, 'Queijo Parmesão Ralado Président 50g (Curado)');
  assert.equal(qjoWinner.brand, 'Président');
  assert.equal(qjoWinner.image_url, 'https://cdn.example.com/president-50g.jpg');
  assert.deepEqual(qjoWinner.merged_from_ids, ['7891095001122']);

  // Patinho: spaced + richer doc won over glued doc
  assert.equal(catalogMap.has('sku_patinho_glued'), false);
  const patinhoWinner = catalogMap.get('sku_patinho_spaced')!;
  assert.equal(patinhoWinner.compact_description_key, 'CARNEMOIDAPATINHO');
  assert.deepEqual(patinhoWinner.merged_from_ids, ['sku_patinho_glued']);

  // Conflicting GTIN docs both remain intact
  assert.equal(catalogMap.has('7891111111111'), true);
  assert.equal(catalogMap.has('7892222222222'), true);

  // References in supermarket_depara and shopping_list rewritten to winners
  assert.equal(deparaMap.get('supermarket_depara/dp_granola_1')?.data.catalog_id, '7898912345678');
  assert.equal(deparaMap.get('supermarket_depara/dp_qjo_1')?.data.catalog_id, 'sku_qjo_manual');
  const updatedList = shoppingListMap.get('users/u1/shopping_list/list_1')?.data;
  assert.equal(updatedList?.catalog_id, '7898912345678');
  assert.deepEqual(updatedList?.items, [
    { catalog_id: 'sku_patinho_spaced', qty: 1 },
    { catalog_id: '7891111111111', qty: 2 },
  ]);

  // 3) Idempotency: second run finds 0 duplicate groups and does not mutate
  const secondRun = await deduplicateGlobalCatalogSkus({ dryRun: false }, { store });
  assert.equal(secondRun.duplicateGroupsCount, 0);
  assert.equal(secondRun.mergedCount, 0);
  assert.equal(secondRun.updatedDeparaRefs, 0);
  assert.equal(secondRun.updatedShoppingListRefs, 0);
  assert.equal(getMutationCalls(), 1);
});

test('executeIngestPurchase reuses existing SKU by compact_description_key without duplicating and isolates conflicting valid GTINs', async () => {
  const store = new InMemoryIngestPurchaseStore({
    globalCatalog: {
      '7898912345678': {
        id: '7898912345678',
        gtin: '7898912345678',
        gtin_source: 'sefaz',
        descricao: 'GRANOLA PREMIUM G.SQUARE TRAD 200G',
        compact_description_key: 'GRANOLAPREMIUMGSQUARETRAD200G',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Cereais e Granolas',
        produto_generico: 'Granola',
        product_type_key: 'cereais_e_granolas__granola',
        product_type_label: 'Granola',
        onde_guardamos_efetivo: 'Despensa/Armário',
        aliases: [],
      },
    },
    purchasesByUser: {
      u_dedup: {
        compra_glued_no_gtin: {
          id: 'compra_glued_no_gtin',
          chave_acesso: '35261212345678000199650010000099911000012345',
          estabelecimento: 'Mambo',
          cnpj_emissor: '12.345.678/0001-99',
          data_emissao: '2026-12-01T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'GRANOLAPREMIUMG.SQUARETRAD200G',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 19.9,
            },
          ],
        },
        compra_glued_conflicting_gtin: {
          id: 'compra_glued_conflicting_gtin',
          chave_acesso: '35261212345678000199650010000099921000012346',
          estabelecimento: 'Mambo',
          cnpj_emissor: '12.345.678/0001-99',
          data_emissao: '2026-12-02T12:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'GRANOLAPREMIUMG.SQUARETRAD200G',
              gtin: '7891000100103',
              unidade: 'UN',
              quantidade: 1,
              valorUnitario: 21.5,
            },
          ],
        },
      },
    },
  });

  // 1) No-GTIN glued description reuses existing doc via compact_description_key
  const res1 = await executeIngestPurchase(
    { uid: 'u_dedup', compraId: 'compra_glued_no_gtin', source: 'nfce' },
    store,
    { enableAiFallback: false },
  );
  assert.equal(res1.status, 200);
  assert.equal(store.globalCatalog.size, 1, 'Must reuse existing SKU by compact_description_key');
  const saved1 = await store.getUserPurchase('u_dedup', 'compra_glued_no_gtin');
  const item1 = (saved1?.itens as Array<Record<string, unknown>>)[0];
  assert.equal(item1?.catalog_doc_id, '7898912345678');

  // 2) Different valid GTIN with same compact description MUST NOT collide with 7898912345678
  const res2 = await executeIngestPurchase(
    { uid: 'u_dedup', compraId: 'compra_glued_conflicting_gtin', source: 'xml' },
    store,
    { enableAiFallback: false },
  );
  assert.equal(res2.status, 200);
  assert.equal(store.globalCatalog.size, 2, 'Conflicting valid GTIN must create its own catalog doc');
  const newDoc = store.globalCatalog.get('7891000100103');
  assert.ok(newDoc);
  assert.equal(newDoc.compact_description_key, 'GRANOLAPREMIUMGSQUARETRAD200G');
});

test('POST /api/admin/catalog/deduplicate-skus enforces Bearer + super_admin RBAC and supports dryRun preview + execute merge', async () => {
  const { store, catalogMap } = createInMemoryDeduplicationStore({
    catalog: [
      {
        id: 'sku_guioza_1',
        descricao: 'GUIOZA LONG WAY 240G',
        gtin: '0736532813725',
        gtin_source: 'sefaz',
      },
      {
        id: 'sku_guioza_2',
        descricao: 'GUIOZALONGWAY240G',
        gtin: 'SEM GTIN',
      },
    ],
    depara: [
      {
        docPath: 'supermarket_depara/dp_1',
        id: 'dp_1',
        data: { catalog_id: 'sku_guioza_2' },
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminTaxonomyCommercialRouter({
      apiToken: 'admin-static-token',
      catalogDeduplicationStore: store,
      listAdminUsers: async () => [
        { email: 'admin@recompra.app', role: 'super_admin', active: true },
        { email: 'viewer@recompra.app', role: 'viewer', active: true },
      ],
      verifyFirebaseIdToken: async (token) => {
        if (token === 'fb-viewer-token') return { uid: 'u_viewer', email: 'viewer@recompra.app' };
        if (token === 'fb-admin-token') return { uid: 'u_admin', email: 'admin@recompra.app' };
        return null;
      },
    }),
  );

  const server = await startTestServer(app);
  try {
    // 1. 401 without Bearer
    const unauth = await fetch(`${server.baseUrl}/api/admin/catalog/deduplicate-skus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(unauth.status, 401);

    // 2. 403 for non-super_admin viewer
    const viewerRes = await fetch(`${server.baseUrl}/api/admin/catalog/deduplicate-skus`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-static-token',
        'x-admin-email': 'viewer@recompra.app',
      },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(viewerRes.status, 403);

    // 3. 200 default dryRun: true (preview without mutation)
    const dryRes = await fetch(`${server.baseUrl}/api/admin/catalog/deduplicate-skus`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-static-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({}),
    });
    assert.equal(dryRes.status, 200);
    const dryBody = (await dryRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      duplicateGroupsCount: number;
      mergedCount: number;
      updatedDeparaRefs: number;
      groups: Array<{ winnerId: string; absorbed: Array<{ id: string }> }>;
    };
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.duplicateGroupsCount, 1);
    assert.equal(dryBody.mergedCount, 1);
    assert.equal(dryBody.updatedDeparaRefs, 1);
    assert.equal(dryBody.groups[0]?.winnerId, 'sku_guioza_1');
    assert.equal(catalogMap.size, 2);

    // 4. 200 dryRun: false executes merge
    const execRes = await fetch(`${server.baseUrl}/api/admin/catalog/deduplicate-skus`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-static-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(execRes.status, 200);
    const execBody = (await execRes.json()) as {
      ok: boolean;
      dryRun: boolean;
      duplicateGroupsCount: number;
      mergedCount: number;
    };
    assert.equal(execBody.ok, true);
    assert.equal(execBody.dryRun, false);
    assert.equal(execBody.duplicateGroupsCount, 1);
    assert.equal(execBody.mergedCount, 1);
    assert.equal(catalogMap.size, 1);

    // 5. Second execution is idempotent (0 duplicates)
    const idempotentRes = await fetch(`${server.baseUrl}/api/admin/catalog/deduplicate-skus`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer admin-static-token',
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(idempotentRes.status, 200);
    const idempotentBody = (await idempotentRes.json()) as {
      duplicateGroupsCount: number;
      mergedCount: number;
    };
    assert.equal(idempotentBody.duplicateGroupsCount, 0);
    assert.equal(idempotentBody.mergedCount, 0);
  } finally {
    await server.close();
  }
});
