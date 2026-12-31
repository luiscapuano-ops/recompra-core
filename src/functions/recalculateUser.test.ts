import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createCoreHttpRouter } from './http.ts';
import {
  executeRecalculateUser,
  InMemoryRecalculateUserStore,
  type RecalculateUserSummary,
} from './recalculateUser.ts';
import {
  InMemoryCatalogPropagationStore,
  propagateCatalogChangesToUsers,
} from '../services/catalogPropagationService.ts';
import {
  createGovernanceConsoleRouter,
  type GovernanceConsoleStore,
} from './governanceConsole.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from './adminOperations.ts';
import { exportRowsToCsv, exportRowsToJson } from '../utils/tableExport.ts';
import {
  isBasalNodeBlockedByZeroRating,
  parseHouseholdBasalProfile,
} from '../services/householdBasalProfileService.ts';
import { isSyntheticDiscoveryProduct } from '../services/orphanCatalogAbsorptionService.ts';
import { assessPurchaseIncompletenessForInfosimples } from '../services/sefazFiscalDetailsService.ts';

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

class InMemoryGovernanceStore implements GovernanceConsoleStore {
  private readonly collections = new Map<
    string,
    Map<string, Record<string, unknown> & { id: string }>
  >();

  constructor(seed?: Record<string, Array<Record<string, unknown> & { id: string }>>) {
    for (const [path, docs] of Object.entries(seed ?? {})) {
      this.collections.set(path, new Map(docs.map((d) => [d.id, structuredClone(d)])));
    }
  }

  async discoverActiveUserIds(limit: number): Promise<string[]> {
    const uids = new Set<string>();
    for (const path of this.collections.keys()) {
      const m = /^users\/([^/]+)\/(itens_expandidos|compras)$/.exec(path);
      if (m?.[1]) uids.add(m[1]);
    }
    return Array.from(uids).sort().slice(0, limit);
  }

  async listCollection(
    collectionPath: string,
    limit: number,
  ): Promise<Array<Record<string, unknown> & { id: string }>> {
    const col = this.collections.get(collectionPath);
    if (!col) return [];
    return Array.from(col.values())
      .slice(0, limit)
      .map((d) => structuredClone(d));
  }

  async getDoc(
    collectionPath: string,
    docId: string,
  ): Promise<(Record<string, unknown> & { id: string }) | null> {
    const doc = this.collections.get(collectionPath)?.get(docId);
    return doc ? structuredClone(doc) : null;
  }

  async setDoc(
    collectionPath: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { id: string }> {
    let col = this.collections.get(collectionPath);
    if (!col) {
      col = new Map();
      this.collections.set(collectionPath, col);
    }
    const merged = { ...(col.get(docId) ?? {}), ...structuredClone(data), id: docId };
    col.set(docId, merged);
    return structuredClone(merged);
  }

  async deleteDoc(collectionPath: string, docId: string): Promise<void> {
    this.collections.get(collectionPath)?.delete(docId);
  }
}

test('POST & OPTIONS /api/core/recalculate-user: CORS, Bearer auth, rebuild completo, prefs preservadas, órfãos removidos e catálogo intacto', async () => {
  const token = 'test-recalculate-secret-token';
  const catalogSeed = [
    {
      id: '7891000100103',
      ean: '7891000100103',
      descricao: 'LEITE INTEGRAL PIRACANJUBA 1L',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Leites',
      produto_generico: 'Leite Integral',
      product_type_key: 'leites__leite_integral',
      product_type_label: 'Leite Integral',
      onde_guardamos_efetivo: 'Geladeira',
      manual_override: true,
    },
  ];

  const store = new InMemoryRecalculateUserStore({
    globalCatalog: catalogSeed,
    purchasesByUser: {
      uid_luiz: [
        {
          id: 'compra_01',
          estabelecimento: 'Mambo',
          data_emissao: '2026-10-01T10:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'LEITE INT PIRACANJUBA 1L',
              ean: '7891000100103',
              quantidade: 2,
              valorUnitario: 5.5,
            },
          ],
        },
        {
          id: 'compra_02',
          estabelecimento: 'Pão de Açúcar',
          data_emissao: '2026-10-15T10:00:00.000Z',
          itens: [
            {
              descricaoOriginal: 'LEITE INT PIRACANJUBA 1L',
              ean: '7891000100103',
              quantidade: 2,
              valorUnitario: 5.79,
            },
          ],
        },
      ],
    },
    preferencesByUser: {
      uid_luiz: [
        {
          id: 'leites__leite_integral',
          product_type_key: 'leites__leite_integral',
          custom_onde_guardamos_efetivo: 'Despensa/Armário',
          user_override: true,
        },
      ],
    },
    // Item e métrica órfãos de uma compra excluída (`compra_excluida_99`)
    expandedByUser: {
      uid_luiz: [
        { id: 'compra_excluida_99__0', compra_id: 'compra_excluida_99', product_type_key: 'paes__pao_frances' },
      ],
    },
    metricsByUser: {
      uid_luiz: [
        { id: 'paes__pao_frances', product_type_key: 'paes__pao_frances', average_cycle_days: 7 },
      ],
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/core',
    createCoreHttpRouter({
      apiToken: token,
      allowedOrigins: ['https://app.recompra.com.br'],
      getRecalculateUserStore: () => store,
    }),
  );

  await withServer(app, async (baseUrl) => {
    // 1. OPTIONS CORS preflight
    const optRes = await fetch(`${baseUrl}/api/core/recalculate-user`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.recompra.com.br' },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://app.recompra.com.br');

    // 2. Bearer auth 401
    const unauthRes = await fetch(`${baseUrl}/api/core/recalculate-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: 'uid_luiz' }),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Zod validation 400
    const badRes = await fetch(`${baseUrl}/api/core/recalculate-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ uid: '' }),
    });
    assert.equal(badRes.status, 400);

    // 4. Rebuild real
    const okRes = await fetch(`${baseUrl}/api/core/recalculate-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://app.recompra.com.br',
      },
      body: JSON.stringify({
        uid: 'uid_luiz',
        reference_date: '2026-10-20T10:00:00.000Z',
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('access-control-allow-origin'), 'https://app.recompra.com.br');

    const body = (await okRes.json()) as RecalculateUserSummary;
    assert.equal(body.ok, true);
    assert.equal(body.uid, 'uid_luiz');
    assert.equal(body.purchases_scanned, 2);
    assert.equal(body.expanded_items_rebuilt, 2);
    assert.equal(body.expanded_items_removed, 1);
    assert.equal(body.product_groups_recalculated, 1);
    assert.equal(body.stale_metrics_removed, 1);
    assert.equal(body.user_preferences_preserved, 2);

    // Verifica que item órfão e métrica órfã foram removidos
    const expanded = store.expandedByUser.get('uid_luiz')!;
    assert.equal(expanded.has('compra_excluida_99__0'), false);
    assert.equal(expanded.size, 2);
    const rebuiltItem = expanded.get('compra_01__0')!;
    assert.equal(rebuiltItem.product_type_key, 'leites__leite_integral');
    // Preferência do usuário venceu sobre o catálogo global (`Geladeira` -> `Despensa/Armário`)
    assert.equal(rebuiltItem.onde_guardamos_efetivo, 'Despensa/Armário');

    // Verifica ciclo recalculado via EMA suave (prior 12d + intervalo 14d => 13d)
    const metrics = store.metricsByUser.get('uid_luiz')!;
    assert.equal(metrics.has('paes__pao_frances'), false);
    const leiteMetric = metrics.get('leites__leite_integral')!;
    assert.equal(leiteMetric.average_cycle_days, 13);
    assert.equal(leiteMetric.purchase_count, 2);

    // Verifica que global_products_catalog permaneceu 100% intacto
    assert.deepEqual(
      Array.from(store.globalCatalog.values()),
      catalogSeed,
    );
  });
});

test('RBAC admin_users: CRUD completo e bloqueio 409 ao tentar remover/rebaixar o último super_admin ativo', async () => {
  const govStore = new InMemoryGovernanceStore({
    admin_users: [
      {
        id: 'luiscapuano_gmail.com',
        email: 'LuisCapuano@gmail.com',
        display_name: 'Luis Capuano',
        role: 'super_admin',
        active: true,
      },
    ],
  });

  const app = express();
  app.use(express.json());
  app.use('/api/admin', createGovernanceConsoleRouter({ store: govStore, apiToken: '' }));

  await withServer(app, async (baseUrl) => {
    // 1. Bloqueia rebaixamento do último super_admin
    const downgradeRes = await fetch(`${baseUrl}/api/admin/rbac/admin-users`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'LuisCapuano@gmail.com',
        display_name: 'Luis Capuano',
        role: 'curator',
        active: true,
      }),
    });
    assert.equal(downgradeRes.status, 409);

    // 2. Bloqueia remoção do último super_admin
    const delRes = await fetch(`${baseUrl}/api/admin/rbac/admin-users/luiscapuano_gmail.com`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 409);

    // 3. Adiciona novo curador e depois revoga
    const addRes = await fetch(`${baseUrl}/api/admin/rbac/admin-users`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'curador@recompra.app',
        display_name: 'Ana Curadora',
        role: 'curator',
        active: true,
      }),
    });
    assert.equal(addRes.status, 200);
    const added = (await addRes.json()) as { ok: boolean; user: { id: string; role: string } };
    assert.equal(added.ok, true);
    assert.equal(added.user.role, 'curator');

    const delCuratorRes = await fetch(
      `${baseUrl}/api/admin/rbac/admin-users/${encodeURIComponent(added.user.id)}`,
      { method: 'DELETE' },
    );
    assert.equal(delCuratorRes.status, 200);
  });
});

test('GET /api/admin/governance/overview: KPIs reais, 16 colunas do Catálogo Master, anomalias, 4 redes e descoberta de usuários', async () => {
  const govStore = new InMemoryGovernanceStore({
    global_products_catalog: [
      {
        id: '7891000100103',
        ean: '7891000100103',
        display_name: 'Leite Integral 1L',
        marca: 'Piracanjuba',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
        gpc: 'Laticínios > Leite UHT',
        ncm_code: '04012010',
        tamanho: '1L',
        manual_override: true,
      },
      {
        id: 'dirty_item_01',
        descricao: 'MAMBO > QUEIJO PRATO',
        categoria_macro: 'Alimentos',
        subcategoria: 'Outros',
        produto_generico: 'MAMBO > QUEIJO',
        product_type_key: 'alimentos.queijo',
        product_type_label: 'Mambo > Laticínios > Queijo',
        onde_guardamos_efetivo: '',
        manual_override: false,
      },
    ],
    store_sku_index: [
      {
        id: 'mambo_leite',
        network: 'mambo',
        market: 'Mambo',
        mapped_product_type_key: 'leites__leite_integral',
        in_stock: true,
        price: 5.49,
        updated_at: new Date().toISOString(),
      },
    ],
    'users/u_active_1/compras': [
      {
        id: 'c1',
        estabelecimento: 'Mambo',
        itens: [{ descricaoOriginal: 'LEITE INT 1L', ean: '7891000100103' }],
      },
    ],
    'users/u_active_1/itens_expandidos': [
      {
        id: 'c1__0',
        compra_id: 'c1',
        product_type_key: 'leites__leite_integral',
        produto_generico: 'Leite Integral',
      },
    ],
  });

  const app = express();
  app.use('/api/admin', createGovernanceConsoleRouter({ store: govStore, apiToken: '' }));

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/governance/overview`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      ok: boolean;
      anomalies: { critical: number; total: number; breakdown: Record<string, number> };
      kpis: { catalog_total: number; active_users_count: number; cache_4_redes_total: number };
      networks: Array<{ id: string; cached_items: number; status: string }>;
      taxonomy: { macros: Array<{ categoria_macro: string }> };
      datasets: { catalog_master: Array<Record<string, unknown>> };
    };

    assert.equal(data.ok, true);
    assert.equal(data.kpis.catalog_total, 2);
    assert.equal(data.kpis.active_users_count, 1);
    assert.equal(data.kpis.cache_4_redes_total, 1);
    assert.equal(data.anomalies.critical, 1);
    assert.equal(data.anomalies.total, 1);
    assert.equal(data.anomalies.breakdown.external_breadcrumbs, 1);
    assert.equal(data.networks.length, 4);
    assert.equal(data.networks.find((n) => n.id === 'mambo')?.status, 'saudavel');
    assert.equal(data.taxonomy.macros.length, 11);

    const firstRow = data.datasets.catalog_master[0]!;
    for (const col of [
      'foto',
      'gtin',
      'descricao',
      'marca',
      'source',
      'onde_guardamos_efetivo',
      'categoria_macro',
      'subcategoria',
      'produto_generico',
      'product_type_key',
      'product_type_label',
      'ncm',
      'gpc',
      'tamanho',
      'manual_override',
      'updated_at',
    ]) {
      assert.ok(col in firstRow, `Coluna ausente no Catálogo Master: ${col}`);
    }
  });
});

test('exportRowsToCsv e exportRowsToJson sanitizam fórmulas e geram saídas íntegras', () => {
  const rows = [
    { nome: '=HYPERLINK("http://evil")', preco: 9.9, nota: 'Produto; "especial"' },
  ];
  const csv = exportRowsToCsv({ collectionName: 'audit_test', rows });
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes("'=HYPERLINK"));
  assert.ok(csv.includes('""especial""'));

  const jsonStr = exportRowsToJson({ collectionName: 'audit_test', rows });
  const parsed = JSON.parse(jsonStr) as {
    collection: string;
    total: number;
    items: Array<Record<string, unknown>>;
  };
  assert.equal(parsed.collection, 'audit_test');
  assert.equal(parsed.total, 1);
  assert.equal(parsed.items[0]?.preco, 9.9);
});

test('POST /api/admin/curation/auto-classify: paginação por lotes (limit/offset) retorna processedInBatch, totalTarget, nextOffset, done e stats', async () => {
  const catalogDocs = new Map<string, Record<string, unknown> & { id: string }>([
    [
      'item_01',
      { id: 'item_01', descricao: 'BANANA NANICA KG', manual_override: false, needs_curation: true },
    ],
    [
      'item_02',
      { id: 'item_02', descricao: 'KIWI VERDE BANDEJA', manual_override: false, needs_curation: true },
    ],
    [
      'item_03',
      { id: 'item_03', descricao: 'PERA WILLIAMS KG', manual_override: false, needs_curation: true },
    ],
    [
      'item_04_manual',
      {
        id: 'item_04_manual',
        descricao: 'CAFE GOURMET',
        categoria_macro: 'Padaria e café da manhã',
        subcategoria: 'Café',
        produto_generico: 'Café',
        product_type_key: 'cafe__cafe',
        product_type_label: 'Café',
        onde_guardamos_efetivo: 'Despensa/Armário',
        manual_override: true,
      },
    ],
  ]);

  const adapter: AdminOperationsAdapter = {
    async listCollectionDocs(collectionPath, limit) {
      if (collectionPath !== 'global_products_catalog') return [];
      return Array.from(catalogDocs.values())
        .slice(0, limit)
        .map((d) => structuredClone(d));
    },
    async getCollectionDoc(collectionPath, docId) {
      if (collectionPath !== 'global_products_catalog') return null;
      const d = catalogDocs.get(docId);
      return d ? structuredClone(d) : null;
    },
    async mergeDocumentInTransaction(collectionPath, docId, updater) {
      assert.equal(collectionPath, 'global_products_catalog');
      const existing = catalogDocs.get(docId) ?? null;
      const patch = updater(existing ? structuredClone(existing) : null);
      const merged = { ...(existing ?? {}), ...patch, id: docId };
      catalogDocs.set(docId, merged);
      return structuredClone(merged);
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      adapter,
      apiToken: '',
      curationAiBatchSuggester: async (items) => {
        const resultsById = new Map();
        for (const item of items) {
          const generic = item.id === 'item_01' ? 'Banana' : item.id === 'item_02' ? 'Kiwi' : 'Pera';
          const key = `frutas__${generic.toLowerCase()}`;
          resultsById.set(item.id, {
            categoria_macro: 'Hortifrúti',
            subcategoria: 'Frutas',
            produto_generico: generic,
            product_type_key: key,
            product_type_label: generic,
            onde_guardamos_efetivo: 'Bancada/Fruteira',
            confidence: 0.96,
            source: 'gemini_ai',
            model: 'gemini-3.5-flash-lite',
            rationale: 'Mock AI batch test',
          });
        }
        return { resultsById, model: 'gemini-3.5-flash-lite' };
      },
    }),
  );

  await withServer(app, async (baseUrl) => {
    // 1. Escopo 'pending' com limit=2 (3 pendentes + 1 manual_override)
    const batch1Res = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'pending', dry_run: false, limit: 2, offset: 0 }),
    });
    assert.equal(batch1Res.status, 200);
    const batch1 = (await batch1Res.json()) as {
      ok: boolean;
      processedInBatch: number;
      totalTarget: number;
      nextOffset: number;
      done: boolean;
      stats: {
        ai_classified_count: number;
        manual_override_total: number;
      };
    };
    assert.equal(batch1.ok, true);
    assert.equal(batch1.processedInBatch, 2);
    assert.equal(batch1.totalTarget, 3);
    assert.equal(batch1.nextOffset, 0);
    assert.equal(batch1.done, false);
    assert.equal(batch1.stats.ai_classified_count, 2);
    assert.equal(batch1.stats.manual_override_total, 1);

    const batch2Res = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'pending',
        dry_run: false,
        limit: 2,
        offset: batch1.nextOffset,
      }),
    });
    assert.equal(batch2Res.status, 200);
    const batch2 = (await batch2Res.json()) as typeof batch1;
    assert.equal(batch2.processedInBatch, 1);
    assert.equal(batch2.totalTarget, 1);
    assert.equal(batch2.done, true);
    assert.equal(batch2.stats.ai_classified_count, 1);

    // 2. Escopo 'all' com limit=2 (itera todos os 3 não-manuais preservando item_04_manual)
    const all1Res = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', dry_run: false, limit: 2, offset: 0 }),
    });
    const all1 = (await all1Res.json()) as typeof batch1;
    assert.equal(all1.processedInBatch, 2);
    assert.equal(all1.totalTarget, 3);
    assert.equal(all1.nextOffset, 2);
    assert.equal(all1.done, false);

    const all2Res = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', dry_run: false, limit: 2, offset: all1.nextOffset }),
    });
    const all2 = (await all2Res.json()) as typeof batch1;
    assert.equal(all2.processedInBatch, 1);
    assert.equal(all2.totalTarget, 3);
    assert.equal(all2.nextOffset, 3);
    assert.equal(all2.done, true);
    assert.equal(catalogDocs.get('item_04_manual')?.manual_override, true);
  });
});

test('Recorrência e previsão em recalculateUser: 1 compra (Ocasional), >=2 datas distintas (Recorrente), mesma data permanece Ocasional, urgências e overrides em preferencias_itens', async () => {
  const store = new InMemoryRecalculateUserStore({
    productTaxonomy: [
      {
        id: 'cafe__cafe',
        product_type_key: 'cafe__cafe',
        default_basal_days: 15,
        active: true,
      },
    ],
    globalCatalog: [
      {
        id: 'cat_leite',
        ean: '7891000100001',
        descricao: 'LEITE INTEGRAL 1L',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
      },
      {
        id: 'cat_azeite',
        ean: '7891000100002',
        descricao: 'AZEITE EXTRA VIRGEM 500ML',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos e Azeites',
        produto_generico: 'Azeite de Oliva',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        product_type_label: 'Azeite de Oliva',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: 'cat_agua',
        ean: '7891000100003',
        descricao: 'AGUA MINERAL 500ML',
        categoria_macro: 'Bebidas',
        subcategoria: 'Águas',
        produto_generico: 'Água Mineral',
        product_type_key: 'aguas__agua_mineral',
        product_type_label: 'Água Mineral',
        onde_guardamos_efetivo: 'Geladeira',
      },
      {
        id: 'cat_chocolate',
        ean: '7891000100004',
        descricao: 'CHOCOLATE AMARGO 70%',
        categoria_macro: 'Doces e snacks',
        subcategoria: 'Chocolates',
        produto_generico: 'Chocolate Amargo',
        product_type_key: 'chocolates__chocolate_amargo',
        product_type_label: 'Chocolate Amargo',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: 'cat_cafe',
        ean: '7891000100005',
        descricao: 'CAFE EM GRAOS 500G',
        categoria_macro: 'Padaria e café da manhã',
        subcategoria: 'Café',
        produto_generico: 'Café',
        product_type_key: 'cafe__cafe',
        product_type_label: 'Café',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: 'cat_sabao',
        ean: '7891000100006',
        descricao: 'SABAO LIQUIDO 3L',
        categoria_macro: 'Limpeza',
        subcategoria: 'Roupas',
        produto_generico: 'Sabão Líquido',
        product_type_key: 'roupas__sabao_liquido',
        product_type_label: 'Sabão Líquido',
        onde_guardamos_efetivo: 'Lavanderia',
      },
    ],
    purchasesByUser: {
      uid_rec: [
        // Leite: 2 compras em datas distintas (01/10 e 11/10 -> ciclo 10d -> próxima 21/10 -> ref 20/10 = +1d => soon)
        {
          id: 'c1',
          data_emissao: '2026-10-01T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7891000100001', quantidade: 1 },
            // Sabão: 2 compras (01/10 e 09/10 -> ciclo 8d -> próxima 17/10 -> ref 20/10 = -3d => buy_now)
            { descricaoOriginal: 'SABAO LIQUIDO 3L', ean: '7891000100006', quantidade: 1 },
            // Chocolate: 2 compras (01/10 e 15/10), mas override explícito isRecurring: false em preferencias_itens
            { descricaoOriginal: 'CHOCOLATE AMARGO 70%', ean: '7891000100004', quantidade: 1 },
          ],
        },
        {
          id: 'c2',
          data_emissao: '2026-10-09T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'SABAO LIQUIDO 3L', ean: '7891000100006', quantidade: 1 },
          ],
        },
        {
          id: 'c3',
          data_emissao: '2026-10-11T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7891000100001', quantidade: 1 },
            // Azeite: 1 única compra sem override -> Ocasional
            { descricaoOriginal: 'AZEITE EXTRA VIRGEM 500ML', ean: '7891000100002', quantidade: 1 },
            // Café: 1 única compra, mas override explícito recorrente: true -> Recorrente (fallback 15d -> próxima 26/10 -> +6d => not_needed)
            { descricaoOriginal: 'CAFE EM GRAOS 500G', ean: '7891000100005', quantidade: 1 },
          ],
        },
        // Água: 2 compras na MESMA data (15/10) -> Recorrente com fallback 15d (próxima 30/10 -> +10d => not_needed)
        {
          id: 'c4',
          data_emissao: '2026-10-15T09:00:00.000Z',
          itens: [
            { descricaoOriginal: 'AGUA MINERAL 500ML', ean: '7891000100003', quantidade: 2 },
            { descricaoOriginal: 'CHOCOLATE AMARGO 70%', ean: '7891000100004', quantidade: 1 },
          ],
        },
        {
          id: 'c5',
          data_emissao: '2026-10-15T18:00:00.000Z',
          itens: [
            { descricaoOriginal: 'AGUA MINERAL 500ML', ean: '7891000100003', quantidade: 2 },
          ],
        },
      ],
    },
    preferencesByUser: {
      uid_rec: [
        {
          id: 'chocolates__chocolate_amargo',
          product_type_key: 'chocolates__chocolate_amargo',
          isRecurring: false,
        },
        {
          id: 'cafe__cafe',
          product_type_key: 'cafe__cafe',
          recorrente: true,
        },
      ],
    },
  });

  await executeRecalculateUser(
    { uid: 'uid_rec', reference_date: '2026-10-20T12:00:00.000Z' },
    store,
  );

  const expanded = store.expandedByUser.get('uid_rec')!;

  // 1. Azeite (1 compra sem override) -> Ocasional com campos de previsão nulos
  const azeite = expanded.get('c3__1')!;
  assert.equal(azeite.isRecurring, false);
  assert.equal(azeite.recorrente, false);
  assert.equal(azeite.recurrence_label, 'Ocasional');
  assert.equal(azeite.estimated_cycle_days, null);
  assert.equal(azeite.ciclo_medio_dias, null);
  assert.equal(azeite.next_purchase_date, null);
  assert.equal(azeite.proxima_compra, null);
  assert.equal(azeite.days_until_next_purchase, null);
  assert.equal(azeite.dias_para_proxima_compra, null);
  assert.equal(azeite.urgency_status, 'not_needed');

  // 2. Leite (2 compras, 01/10 e 11/10, prior Geladeira 12d) -> EMA suave = 11d, +2d => soon
  const leite = expanded.get('c3__0')!;
  assert.equal(leite.isRecurring, true);
  assert.equal(leite.recorrente, true);
  assert.equal(leite.estimated_cycle_days, 11);
  assert.equal(leite.ciclo_medio_dias, 11);
  assert.equal(leite.next_purchase_date, '2026-10-22T12:00:00.000Z');
  assert.equal(leite.proxima_compra, '2026-10-22T12:00:00.000Z');
  assert.equal(leite.days_until_next_purchase, 2);
  assert.equal(leite.dias_para_proxima_compra, 2);
  assert.equal(leite.urgency_status, 'soon');

  // 3. Sabão (2 compras, 01/10 e 09/10, prior Lavanderia 38d com trava 2.5x) -> Recorrente via EMA
  const sabao = expanded.get('c2__0')!;
  assert.equal(sabao.isRecurring, true);
  assert.equal(sabao.recorrente, true);
  assert.ok(typeof sabao.estimated_cycle_days === 'number' && sabao.estimated_cycle_days < 38);
  assert.equal(sabao.ciclo_medio_dias, sabao.estimated_cycle_days);

  // 4. Água (2 compras na MESMA data 15/10 -> distinctDatesCount === 1) -> Ocasional (nunca falso Recorrente)
  const agua = expanded.get('c5__0')!;
  assert.equal(agua.isRecurring, false);
  assert.equal(agua.recorrente, false);
  assert.equal(agua.distinct_dates_count, 1);
  assert.equal(agua.estimated_cycle_days, null);
  assert.equal(agua.ciclo_medio_dias, null);
  assert.equal(agua.next_purchase_date, null);
  assert.equal(agua.urgency_status, 'not_needed');

  // 5. Chocolate (2 compras, mas override isRecurring: false) -> Ocasional
  const chocolate = expanded.get('c4__1')!;
  assert.equal(chocolate.isRecurring, false);
  assert.equal(chocolate.recorrente, false);
  assert.equal(chocolate.estimated_cycle_days, null);
  assert.equal(chocolate.next_purchase_date, null);
  assert.equal(chocolate.urgency_status, 'not_needed');

  // 6. Café (1 compra, mas override recorrente: true) -> Recorrente (fallback 15d -> +6d <= H=7d => soon)
  const cafe = expanded.get('c3__2')!;
  assert.equal(cafe.isRecurring, true);
  assert.equal(cafe.recorrente, true);
  assert.equal(cafe.estimated_cycle_days, 15);
  assert.equal(cafe.ciclo_medio_dias, 15);
  assert.equal(cafe.next_purchase_date, '2026-10-26T12:00:00.000Z');
  assert.equal(cafe.days_until_next_purchase, 6);
  assert.equal(cafe.urgency_status, 'soon');
});

test('propagateCatalogChangesToUsers persiste recorrência e previsão em users/{uid}/itens_expandidos e respeita override do usuário', async () => {
  const store = new InMemoryCatalogPropagationStore({
    catalog: [
      {
        id: '7890000111111',
        ean: '7890000111111',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Banana',
        product_type_key: 'frutas__banana',
        product_type_label: 'Banana',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
      {
        id: '7890000222222',
        ean: '7890000222222',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Kiwi',
        product_type_key: 'frutas__kiwi',
        product_type_label: 'Kiwi',
        onde_guardamos_efetivo: 'Geladeira',
      },
    ],
    expandedItemsByUser: {
      uid_prop: [
        // 2 compras de Banana em datas distintas (01/11 e 08/11 -> ciclo 7d -> próxima 15/11 -> ref 16/11 = -1d => buy_now)
        {
          id: 'exp_banana_1',
          catalog_id: '7890000111111',
          ean: '7890000111111',
          data_compra: '2026-11-01T10:00:00.000Z',
          categoria_macro: 'Outros',
          product_type_key: 'outros.banana',
        },
        {
          id: 'exp_banana_2',
          catalog_id: '7890000111111',
          ean: '7890000111111',
          data_compra: '2026-11-08T10:00:00.000Z',
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Banana',
          product_type_key: 'frutas__banana',
          product_type_label: 'Banana',
          onde_guardamos_efetivo: 'Bancada/Fruteira',
        },
        // 1 compra de Kiwi sem override -> Ocasional
        {
          id: 'exp_kiwi_1',
          catalog_id: '7890000222222',
          ean: '7890000222222',
          data_compra: '2026-11-10T10:00:00.000Z',
          categoria_macro: 'Outros',
          product_type_key: 'outros.kiwi',
        },
      ],
    },
    preferencesByUser: {
      uid_prop: [
        // Simula preferência anteriormente inferida automaticamente como false (quando havia só 1 compra)
        // Com a 2ª compra agora unificada em frutas__banana, deve auto-promover para recorrente!
        {
          id: 'frutas__banana',
          product_type_key: 'frutas__banana',
          isRecurring: false,
          recorrente: false,
          recurrence_source: 'auto_purchase_count',
        },
      ],
    },
  });

  await propagateCatalogChangesToUsers({
    catalogIds: ['7890000111111', '7890000222222'],
    referenceDate: '2026-11-16T10:00:00.000Z',
    store,
  });

  const userItems = store.expandedItemsByUser.get('uid_prop')!;
  const banana1 = userItems.get('exp_banana_1')!;
  const banana2 = userItems.get('exp_banana_2')!;
  const kiwi1 = userItems.get('exp_kiwi_1')!;

  // Ambos os itens de Banana (o migrado e o irmão já canônico) receberam recorrência e previsão (EMA prior 6d + 7d = 6d)
  for (const item of [banana1, banana2]) {
    assert.equal(item.isRecurring, true);
    assert.equal(item.recorrente, true);
    assert.equal(item.estimated_cycle_days, 6);
    assert.equal(item.ciclo_medio_dias, 6);
    assert.equal(item.next_purchase_date, '2026-11-14T10:00:00.000Z');
    assert.equal(item.proxima_compra, '2026-11-14T10:00:00.000Z');
    assert.equal(item.days_until_next_purchase, -2);
    assert.equal(item.dias_para_proxima_compra, -2);
    assert.equal(item.urgency_status, 'buy_now');
  }

  // Kiwi (1 compra) -> Ocasional com previsão nula
  assert.equal(kiwi1.isRecurring, false);
  assert.equal(kiwi1.recorrente, false);
  assert.equal(kiwi1.estimated_cycle_days, null);
  assert.equal(kiwi1.ciclo_medio_dias, null);
  assert.equal(kiwi1.next_purchase_date, null);
  assert.equal(kiwi1.proxima_compra, null);
  assert.equal(kiwi1.days_until_next_purchase, null);
  assert.equal(kiwi1.urgency_status, 'not_needed');
});

test('executeRecalculateUser integra Perfil Basal v6 (origem basal_v6, prioridade >=2 compras reais e bloqueio nota 0 salvo compra em NF)', async () => {
  const store = new InMemoryRecalculateUserStore({
    globalCatalog: [
      {
        id: '7891000100103',
        ean: '7891000100103',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
      },
      {
        id: '7891000200209',
        ean: '7891000200209',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Arroz Branco',
        product_type_key: 'graos_e_cereais__arroz_branco',
        product_type_label: 'Arroz Branco',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000300305',
        ean: '7891000300305',
        categoria_macro: 'Bebidas',
        subcategoria: 'Vinhos e Espumantes',
        produto_generico: 'Vinho Tinto',
        product_type_key: 'vinhos_e_espumantes__vinho_tinto',
        product_type_label: 'Vinho Tinto',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    purchasesByUser: {
      uid_basal: [
        // Leite Integral: 2 compras reais (01/11 e 10/11 -> ciclo real = 9 dias, deve prevalecer sobre basal de 14 dias!)
        {
          id: 'nf_1',
          data_emissao: '2026-11-01T12:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            {
              descricaoOriginal: 'LEITE INTEGRAL PIRACANJUBA 1L',
              ean: '7891000100103',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 5.5,
            },
          ],
        },
        {
          id: 'nf_2',
          data_emissao: '2026-11-10T12:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            {
              descricaoOriginal: 'LEITE INTEGRAL PIRACANJUBA 1L',
              ean: '7891000100103',
              quantidade: 2,
              unidade: 'UN',
              valorUnitario: 5.6,
            },
            // Arroz Branco: apenas 1 compra real (< 2) -> deve manter previsão basal_v6 ancorada nesta compra
            {
              descricaoOriginal: 'ARROZ BRANCO CAMIL 5KG',
              ean: '7891000200209',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 29.9,
            },
            // Vinho Tinto: recebeu nota 0 no diagnóstico, MAS o usuário comprou explicitamente em nota fiscal -> permitido como histórico real
            {
              descricaoOriginal: 'VINHO TINTO CASILLERO 750ML',
              ean: '7891000300305',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 54.9,
            },
          ],
        },
      ],
    },
    householdProfilesByUser: {
      uid_basal: {
        onboardingVersion: 'v6',
        completedAt: '2026-11-05T12:00:00.000Z',
        answers: {
          adultMen: 1,
          adultWomen: 1,
          children: 1,
          babies: 0,
          dogs: 1,
          cats: 0,
          shoppingFrequency: 'Toda semana',
          kitchenUsage: 'Cozinho quase todo dia',
          breakfast: 3,
          homeOffice: 2,
          fitness: 1,
          sweets: 1,
          coffee: 3,
          water: 2,
          soda: 0, // Nota 0 -> bloqueia refrigerante na sugestão basal
          juice: 2,
          beer: 0, // Nota 0 -> bloqueia cerveja na sugestão basal
          wine: 0, // Nota 0 -> bloqueia vinho basal (mas compra real em NF prevalece)
          dietRule1: 'Sem lactose',
          dietRule2: 'Nenhuma',
          brandPricePreference: 'Melhor custo-benefício',
        },
        elasticQuotas: {
          Geladeira: 9,
          Freezer: 3,
          'Bancada/Fruteira': 4,
          'Despensa/Armário': 7,
          'Área de serviço': 5,
          Banheiro: 4,
        },
        basalCartItems: [
          // Já possui 2 compras reais (ciclo real 9d) -> deve priorizar real_history
          {
            product_type_key: 'leites__leite_integral',
            produto_generico: 'Leite Integral',
            categoria_macro: 'Laticínios',
            subcategoria: 'Leites',
            onde_guardamos_efetivo: 'Geladeira',
            adjustedCycleDays: 14,
            dose: 4,
            unit: 'UN',
          },
          // Possui 1 compra real (< 2) -> mantém basal_v6 (ciclo 21d, dose 1) ancorado na compra de 10/11
          {
            product_type_key: 'graos_e_cereais__arroz_branco',
            produto_generico: 'Arroz Branco',
            categoria_macro: 'Mercearia',
            subcategoria: 'Grãos e Cereais',
            onde_guardamos_efetivo: 'Despensa/Armário',
            adjustedCycleDays: 21,
            dose: 1,
            unit: 'UN',
          },
          // 0 compras reais -> inicializa basal_v6 (ciclo 10d, dose 2) ancorado no completedAt 05/11
          {
            product_type_key: 'cafe__cafe_em_po',
            produto_generico: 'Café em Pó',
            categoria_macro: 'Bebidas',
            subcategoria: 'Café',
            onde_guardamos_efetivo: 'Despensa/Armário',
            adjustedCycleDays: 10,
            dose: 2,
            unit: 'UN',
          },
          // Nota 0 (beer = 0) e sem nota fiscal -> deve ser bloqueado na sugestão basal automática
          {
            product_type_key: 'cervejas__cerveja_lager_puro_malte',
            produto_generico: 'Cerveja Lager Puro Malte',
            categoria_macro: 'Bebidas',
            subcategoria: 'Cervejas',
            onde_guardamos_efetivo: 'Geladeira',
            adjustedCycleDays: 14,
            dose: 6,
            unit: 'UN',
          },
          // Nota 0 (soda = 0) e sem nota fiscal -> deve ser bloqueado
          {
            product_type_key: 'refrigerantes__refrigerante_cola',
            produto_generico: 'Refrigerante Cola',
            categoria_macro: 'Bebidas',
            subcategoria: 'Refrigerantes',
            onde_guardamos_efetivo: 'Geladeira',
            adjustedCycleDays: 14,
            dose: 2,
            unit: 'UN',
          },
          // Nota 0 (wine = 0), mas comprado explicitamente em nf_2 -> bloqueado no basal, porém mantido pela compra real!
          {
            product_type_key: 'vinhos_e_espumantes__vinho_tinto',
            produto_generico: 'Vinho Tinto',
            categoria_macro: 'Bebidas',
            subcategoria: 'Vinhos e Espumantes',
            onde_guardamos_efetivo: 'Despensa/Armário',
            adjustedCycleDays: 28,
            dose: 1,
            unit: 'UN',
          },
        ],
      },
    },
  });

  const summary = await executeRecalculateUser(
    { uid: 'uid_basal', reference_date: '2026-11-16T12:00:00.000Z' },
    store,
  );

  assert.equal(summary.basal_v6_profile_found, true);
  assert.equal(summary.basal_metrics_initialized, 2); // arroz_branco (1 compra) + cafe_em_po (0 compras)
  assert.equal(summary.real_cycle_prioritized_count, 1); // leite_integral (>=2 compras reais)
  assert.equal(summary.basal_blocked_zero_count, 3); // cerveja, refrigerante e vinho (nota 0 no basal)

  const metrics = store.metricsByUser.get('uid_basal')!;

  // 1. Leite Integral (>= 2 compras reais): prioriza ciclo real EMA (11d) sobre basal
  const leiteMetric = metrics.get('leites__leite_integral')!;
  assert.equal(leiteMetric.origem, 'real_history');
  assert.equal(leiteMetric.previsao_origem, 'real_history');
  assert.equal(leiteMetric.estimated_cycle_days, 11);
  assert.equal(leiteMetric.purchase_count, 2);

  // 2. Café em Pó (0 compras reais): inicializado do basal v6 com dose=2 acoplada ao ciclo físico
  const cafeMetric = metrics.get('cafe__cafe_em_po')!;
  assert.equal(cafeMetric.origem, 'basal_v6');
  assert.equal(cafeMetric.previsao_origem, 'basal_v6');
  assert.ok(typeof cafeMetric.estimated_cycle_days === 'number' && (cafeMetric.estimated_cycle_days as number) >= 10);
  assert.equal(cafeMetric.basal_dose, 2);
  assert.equal(cafeMetric.basal_horizon_weeks, 8);
  assert.ok(typeof cafeMetric.next_purchase_date === 'string');

  // 3. Arroz Branco (1 compra real < 2): mantém previsão basal_v6 ancorada na compra de 10/11
  const arrozMetric = metrics.get('graos_e_cereais__arroz_branco')!;
  assert.equal(arrozMetric.origem, 'basal_v6');
  assert.ok(typeof arrozMetric.estimated_cycle_days === 'number' && (arrozMetric.estimated_cycle_days as number) >= 7);
  assert.equal(arrozMetric.basal_dose, 1);
  assert.equal(arrozMetric.purchase_count, 1);
  assert.ok(typeof arrozMetric.next_purchase_date === 'string');

  // 4. Cerveja e Refrigerante (nota 0 e sem compra real): BLOQUEADOS na sugestão basal automática
  assert.equal(metrics.has('cervejas__cerveja_lager_puro_malte'), false);
  assert.equal(metrics.has('refrigerantes__refrigerante_cola'), false);

  // 5. Vinho Tinto (nota 0 no basal, mas comprado explicitamente em NF real): existe pela NF real (não como basal_v6)
  const vinhoMetric = metrics.get('vinhos_e_espumantes__vinho_tinto')!;
  assert.ok(vinhoMetric);
  assert.equal(vinhoMetric.origem, 'real_history');
  assert.equal(vinhoMetric.purchase_count, 1);
});

test('executeRecalculateUser conecta users/{uid}/feedback e item_preferences (quero_comprar, ainda_tenho, acabou_antes, agora_nao, nao_tenho_interesse, excludedFromHouse, customCycleDays manual e isSpot)', async () => {
  const store = new InMemoryRecalculateUserStore({
    productTaxonomy: [
      {
        id: 'leites__leite_integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        default_basal_days: 10,
      },
      {
        id: 'cafe__cafe_em_po',
        product_type_key: 'cafe__cafe_em_po',
        product_type_label: 'Café em Pó',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Café',
        default_basal_days: 20,
      },
      {
        id: 'graos_e_cereais__arroz_branco',
        product_type_key: 'graos_e_cereais__arroz_branco',
        product_type_label: 'Arroz Branco',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        default_basal_days: 30,
      },
      {
        id: 'massas__macarrao_espaguete',
        product_type_key: 'massas__macarrao_espaguete',
        product_type_label: 'Macarrão Espaguete',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Massas',
        default_basal_days: 21,
      },
      {
        id: 'biscoitos__biscoito_agua_e_sal',
        product_type_key: 'biscoitos__biscoito_agua_e_sal',
        product_type_label: 'Biscoito Água e Sal',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Biscoitos',
        default_basal_days: 20,
      },
      {
        id: 'oleos__azeite_de_oliva',
        product_type_key: 'oleos__azeite_de_oliva',
        product_type_label: 'Azeite de Oliva',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos',
        default_basal_days: 45,
      },
    ],
    globalCatalog: [
      {
        id: '7891000100103',
        ean: '7891000100103',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Leites',
        produto_generico: 'Leite Integral',
        product_type_key: 'leites__leite_integral',
        product_type_label: 'Leite Integral',
        onde_guardamos_efetivo: 'Geladeira',
      },
      {
        id: '7891000200209',
        ean: '7891000200209',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Arroz Branco',
        product_type_key: 'graos_e_cereais__arroz_branco',
        product_type_label: 'Arroz Branco',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000300305',
        ean: '7891000300305',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Massas',
        produto_generico: 'Macarrão Espaguete',
        product_type_key: 'massas__macarrao_espaguete',
        product_type_label: 'Macarrão Espaguete',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
      {
        id: '7891000400401',
        ean: '7891000400401',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Óleos',
        produto_generico: 'Azeite de Oliva',
        product_type_key: 'oleos__azeite_de_oliva',
        product_type_label: 'Azeite de Oliva',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    purchasesByUser: {
      uid_signals: [
        {
          id: 'nf_s0',
          data_emissao: '2026-09-29T12:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            { descricaoOriginal: 'AZEITE DE OLIVA 500ML', ean: '7891000400401', quantidade: 1, unidade: 'UN', valorUnitario: 39 },
          ],
        },
        {
          id: 'nf_s1',
          data_emissao: '2026-10-20T12:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            { descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7891000100103', quantidade: 1, unidade: 'UN', valorUnitario: 5.5 },
            { descricaoOriginal: 'ARROZ BRANCO 5KG', ean: '7891000200209', quantidade: 1, unidade: 'UN', valorUnitario: 28 },
            { descricaoOriginal: 'MACARRAO ESPAGUETE 500G', ean: '7891000300305', quantidade: 1, unidade: 'UN', valorUnitario: 6 },
            { descricaoOriginal: 'AZEITE DE OLIVA 500ML', ean: '7891000400401', quantidade: 1, unidade: 'UN', valorUnitario: 39 },
          ],
        },
        {
          id: 'nf_s2',
          data_emissao: '2026-11-10T12:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            { descricaoOriginal: 'LEITE INTEGRAL 1L', ean: '7891000100103', quantidade: 1, unidade: 'UN', valorUnitario: 5.5 },
            { descricaoOriginal: 'ARROZ BRANCO 5KG', ean: '7891000200209', quantidade: 1, unidade: 'UN', valorUnitario: 28 },
            { descricaoOriginal: 'MACARRAO ESPAGUETE 500G', ean: '7891000300305', quantidade: 1, unidade: 'UN', valorUnitario: 6 },
            { descricaoOriginal: 'AZEITE DE OLIVA 500ML', ean: '7891000400401', quantidade: 1, unidade: 'UN', valorUnitario: 39 },
          ],
        },
      ],
    },
    householdProfilesByUser: {
      uid_signals: {
        onboardingVersion: 'v6',
        completedAt: '2026-11-10T12:00:00.000Z',
        answers: { adultMen: 1, adultWomen: 1, children: 0, babies: 0, dogs: 0, cats: 0, coffee: 3 },
        basalCartItems: [
          {
            product_type_key: 'cafe__cafe_em_po',
            produto_generico: 'Café em Pó',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Café',
            onde_guardamos_efetivo: 'Despensa/Armário',
            adjustedCycleDays: 20,
            dose: 1,
            unit: 'UN',
          },
          {
            product_type_key: 'biscoitos__biscoito_agua_e_sal',
            produto_generico: 'Biscoito Água e Sal',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Biscoitos',
            onde_guardamos_efetivo: 'Despensa/Armário',
            adjustedCycleDays: 20,
            dose: 1,
            unit: 'UN',
          },
        ],
      },
    },
    itemPreferencesByUser: {
      uid_signals: [
        // Custom cycle manual com itemKey normalizado pelo nome da taxonomia
        {
          id: 'pref_leite_integral',
          itemKey: 'leite integral',
          isManualFrequency: true,
          customCycleDays: 12,
        },
        // isSpot marca Macarrão como não-recorrente
        {
          id: 'pref_macarrao_espaguete',
          itemKey: 'macarrao espaguete',
          isSpot: true,
        },
        // customCycleDays com isManualFrequency: false NÃO deve sobrescrever o ciclo real de 21d do Azeite
        {
          id: 'pref_azeite_de_oliva',
          itemKey: 'azeite de oliva',
          isManualFrequency: false,
          customCycleDays: 7,
        },
      ],
    },
    feedbackEventsByUser: {
      uid_signals: [
        // Feedback 'quero_comprar' recente em Café em Pó (basal_v6) -> deve elevar para buy_now
        {
          id: 'fb_cafe_quero',
          itemKey: 'cafe em po',
          acao: 'quero_comprar',
          timestamp: '2026-11-14T12:00:00.000Z',
        },
        // Feedback 'nao_tenho_interesse' em Biscoito (basal_v6) -> deve suprimir métrica basal
        {
          id: 'fb_biscoito_nao',
          itemKey: 'biscoito agua e sal',
          acao: 'nao_tenho_interesse',
          timestamp: '2026-11-12T12:00:00.000Z',
        },
        // Feedback 'nao_tenho_interesse' em Arroz (real_history) posterior à última NF -> inativa
        {
          id: 'fb_arroz_nao',
          itemKey: 'arroz branco',
          acao: 'nao_tenho_interesse',
          timestamp: '2026-11-13T12:00:00.000Z',
        },
        // Feedback antigo 'quero_comprar' em Azeite ANTES da compra de 10/11 -> superado pela nova NF!
        {
          id: 'fb_azeite_old',
          itemKey: 'azeite de oliva',
          acao: 'quero_comprar',
          timestamp: '2026-11-05T12:00:00.000Z',
        },
      ],
    },
  });

  const summary = await executeRecalculateUser(
    { uid: 'uid_signals', reference_date: '2026-11-16T12:00:00.000Z' },
    store,
  );

  assert.equal(summary.item_preferences_loaded, 3);
  assert.equal(summary.feedback_events_loaded, 4);
  assert.ok((summary.feedback_reflected_count ?? 0) >= 1);

  const metrics = store.metricsByUser.get('uid_signals')!;

  // 1. Leite Integral: customCycleDays=12 manual aplicado sobre histórico real de 21d
  const leite = metrics.get('leites__leite_integral')!;
  assert.equal(leite.estimated_cycle_days, 12);

  // 2. Café em Pó (basal_v6): 'quero_comprar' é 100% neutro na previsão (não força buy_now nem active_feedback_type)
  const cafe = metrics.get('cafe__cafe_em_po')!;
  assert.equal(cafe.origem, 'basal_v6');
  assert.notEqual(cafe.urgency_status, 'buy_now');
  assert.equal(cafe.active_feedback_type, undefined);

  // 3. Biscoito Água e Sal (basal_v6): suprimido por 'nao_tenho_interesse'
  assert.equal(metrics.has('biscoitos__biscoito_agua_e_sal'), false);

  // 4. Arroz Branco (real_history): inativado por 'nao_tenho_interesse' posterior à compra (com campos limpos)
  const arroz = metrics.get('graos_e_cereais__arroz_branco')!;
  assert.equal(arroz.urgency_status, 'inactive');
  assert.equal(arroz.isRecurring, false);
  assert.equal(arroz.estimated_cycle_days, null);
  assert.equal(arroz.days_until_next_purchase, null);
  assert.equal(arroz.next_purchase_date, null);
  assert.equal(arroz.repurchase_probability, 0);

  // 5. Macarrão Espaguete: marcado como isSpot -> não-recorrente
  const macarrao = metrics.get('massas__macarrao_espaguete')!;
  assert.equal(macarrao.isRecurring, false);

  // 6. Azeite de Oliva: customCycleDays com isManualFrequency=false foi ignorado (ciclo EMA a partir do basal 45d)
  // e o feedback 'quero_comprar' de 05/11 é neutro/superado pela NF de 10/11
  const azeite = metrics.get('oleos__azeite_de_oliva')!;
  assert.ok(typeof azeite.estimated_cycle_days === 'number' && (azeite.estimated_cycle_days as number) >= 21 && (azeite.estimated_cycle_days as number) <= 45);
  assert.equal(azeite.urgency_status, 'not_needed');
});

test('isBasalNodeBlockedByZeroRating bloqueia estritamente gatos=0, cachorros=0, bebes=0 e dimensões opt-in com nota 0', () => {
  const profileNoPetsNoBabiesNoBreakfast = parseHouseholdBasalProfile({
    onboardingVersion: 'v6',
    completedAt: '2026-11-01T12:00:00.000Z',
    answers: {
      homensAdultos: 1,
      mulheresAdultas: 1,
      criancas: 0,
      bebes: 0,
      cachorros: 0,
      gatos: 0,
      cafeDaManha: 0,
      aguaMineral: 0,
      docesSobremesas: 0,
      trabalhoEstudoCasa: 2,
      treinoFitness: 1,
      perfilMarcaPreco: 'Equilíbrio',
    },
  });
  assert.ok(profileNoPetsNoBabiesNoBreakfast);
  assert.equal(profileNoPetsNoBabiesNoBreakfast.summary.composition.cats, 0);
  assert.equal(profileNoPetsNoBabiesNoBreakfast.summary.composition.dogs, 0);
  assert.equal(profileNoPetsNoBabiesNoBreakfast.summary.composition.babies, 0);
  assert.equal(profileNoPetsNoBabiesNoBreakfast.summary.ruler_ratings.homeOffice, 2);
  assert.equal(profileNoPetsNoBabiesNoBreakfast.summary.ruler_ratings.fitness, 1);

  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'pet_shop__areia_higienica_gatos',
        produto_generico: 'Areia Higiênica para Gatos',
        categoria_macro: 'Pet Shop',
        subcategoria: 'Gatos',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    true,
  );
  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'pet_shop__racao_seca_caes',
        produto_generico: 'Ração Seca para Cães',
        categoria_macro: 'Pet Shop',
        subcategoria: 'Cães',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    true,
  );
  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'bebes__fralda_descartavel',
        produto_generico: 'Fralda Descartável',
        categoria_macro: 'Bebês',
        subcategoria: 'Fraldas',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    true,
  );
  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'paes__pao_de_forma_integral',
        produto_generico: 'Pão de Forma Integral',
        categoria_macro: 'Padaria',
        subcategoria: 'Pães',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    true,
  );
  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'aguas__agua_mineral_sem_gas',
        produto_generico: 'Água Mineral sem Gás',
        categoria_macro: 'Bebidas',
        subcategoria: 'Águas',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    true,
  );
  // Item regular fora das dimensões zeradas continua permitido
  assert.equal(
    isBasalNodeBlockedByZeroRating(
      {
        product_type_key: 'graos_e_cereais__arroz_branco',
        produto_generico: 'Arroz Branco',
        categoria_macro: 'Mercearia',
        subcategoria: 'Grãos e Cereais',
        ruler_rating: null,
        explicitly_blocked: false,
      },
      profileNoPetsNoBabiesNoBreakfast,
    ).blocked,
    false,
  );
});

test('isSyntheticDiscoveryProduct bloqueia placeholders basais de users/{uid}/products e preserva itens reais com NF/EAN', () => {
  assert.equal(
    isSyntheticDiscoveryProduct('user_products', 'basal_arroz_branco', {
      nome: 'Arroz Branco',
      isBasalEstimate: true,
      historico_nfce_confirmado: false,
      total_compras_ocorrencias: 0,
      precoEstimado: 0,
    }),
    true,
  );
  assert.equal(
    isSyntheticDiscoveryProduct('user_products', 'prod_generic_placeholder', {
      nome: 'Detergente Líquido',
      historico_nfce_confirmado: false,
      total_compras_ocorrencias: 0,
      precoEstimado: 0,
    }),
    true,
  );
  // Item real confirmado em compra com EAN/marca NÃO é bloqueado
  assert.equal(
    isSyntheticDiscoveryProduct('user_products', '7891000100103', {
      ean: '7891000100103',
      nome: 'Leite Integral 1L',
      marca: 'Marca Exemplo',
      historico_nfce_confirmado: true,
      total_compras_ocorrencias: 2,
      precoEstimado: 5.89,
    }),
    false,
  );
});

test('assessPurchaseIncompletenessForInfosimples extrai chave de 44 dígitos também do doc ID compra_qr_<chave44>', () => {
  const validSpNfceKey = '35261226563652050303650020000777189759172520';
  const assessment = assessPurchaseIncompletenessForInfosimples(
    {
      estabelecimento: 'Estabelecimento',
      itens: [
        { descricaoOriginal: 'ITEM A', quantidade: 1 },
        { descricaoOriginal: 'ITEM B', quantidade: 2 },
      ],
    },
    undefined,
    `compra_qr_${validSpNfceKey}`,
  );
  assert.equal(assessment.accessKey44, validSpNfceKey);
  assert.equal(assessment.isSpNfce, true);
  assert.equal(assessment.needsInfosimplesInIngestion, true);
  assert.equal(assessment.isIncompleteForReprocess, true);
  assert.ok(assessment.reasons.includes('emitente_generico_ou_ausente'));
  assert.ok(assessment.reasons.includes('itens_industrializados_sem_ean'));
});

test('executeRecalculateUser: ignora feedback sem timestamp, expira quero_comprar >7d, alinha Ocasional fresco e protege house_trip_horizon_days contra compras pequenas', async () => {
  const store = new InMemoryRecalculateUserStore({
    globalCatalog: [
      {
        id: 'cat_homus',
        ean: '7890001110001',
        descricao: 'HOMUS TRADICIONAL 200G',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Frios, Embutidos e Patês',
        produto_generico: 'Homus',
        product_type_key: 'frios_embutidos_e_pates__homus',
        product_type_label: 'Homus',
        onde_guardamos_efetivo: 'Geladeira',
      },
      {
        id: 'cat_mamao',
        ean: '7890001110002',
        descricao: 'MAMAO PAPAIA UN',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Mamão',
        product_type_key: 'frutas__mamao',
        product_type_label: 'Mamão',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
      },
      {
        id: 'cat_adocante',
        ean: '7890001110003',
        descricao: 'ADOCANTE LIQUIDO 100ML',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Açúcares e Adoçantes',
        produto_generico: 'Adoçante',
        product_type_key: 'acucares_e_adocantes__adocante',
        product_type_label: 'Adoçante',
        onde_guardamos_efetivo: 'Despensa/Armário',
      },
    ],
    householdProfilesByUser: {
      uid_audit: {
        onboardingVersion: 'v6',
        completedAt: '2026-10-01T12:00:00.000Z',
        shoppingFrequency: 'A cada 15 dias',
        composition: { adultsTotal: 2, children: 0, babies: 0, dogs: 0, cats: 0 },
        basalCartItems: [],
      },
    },
    purchasesByUser: {
      uid_audit: [
        // Item de 2023 (passive_memory / Ocasional)
        {
          id: 'nf_2023',
          data_emissao: '2023-07-10T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'HOMUS TRADICIONAL 200G', ean: '7890001110001', quantidade: 1, valorUnitario: 15 },
            { descricaoOriginal: 'MAMAO PAPAIA UN', ean: '7890001110002', quantidade: 1, valorUnitario: 8 },
          ],
        },
        // 3 compras pequenas de conveniência (< 6 itens) espaçadas a cada 3d (não podem derrubar H para 3d)
        {
          id: 'nf_small_1',
          data_emissao: '2026-12-01T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ADOCANTE LIQUIDO 100ML', ean: '7890001110003', quantidade: 1, valorUnitario: 12 },
          ],
        },
        {
          id: 'nf_small_2',
          data_emissao: '2026-12-04T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ADOCANTE LIQUIDO 100ML', ean: '7890001110003', quantidade: 1, valorUnitario: 12 },
          ],
        },
        {
          id: 'nf_small_3',
          data_emissao: '2026-12-07T12:00:00.000Z',
          itens: [
            { descricaoOriginal: 'ADOCANTE LIQUIDO 100ML', ean: '7890001110003', quantidade: 1, valorUnitario: 12 },
          ],
        },
      ],
    },
    feedbackEventsByUser: {
      uid_audit: [
        // Feedback SEM timestamp -> NÃO pode fabricar `referenceMs` e ressuscitar item de 2023
        {
          id: 'fb_undated_homus',
          product_type_key: 'frios_embutidos_e_pates__homus',
          acao: 'quero_comprar',
        },
        // Feedback `quero_comprar` fresco (2d atrás) em item Ocasional de 2023 -> honra buy_now com data coerente
        {
          id: 'fb_fresh_mamao',
          product_type_key: 'frutas__mamao',
          acao: 'quero_comprar',
          timestamp: '2026-12-19T15:00:00.000Z',
        },
        // Feedback `quero_comprar` expirado (12d atrás) em item recorrente -> não pode vazar active_feedback_type
        {
          id: 'fb_expired_adocante',
          product_type_key: 'acucares_e_adocantes__adocante',
          acao: 'quero_comprar',
          timestamp: '2026-12-09T10:00:00.000Z',
        },
      ],
    },
  });

  const summary = await executeRecalculateUser(
    { uid: 'uid_audit', reference_date: '2026-12-21T12:00:00.000Z' },
    store,
  );
  assert.equal(summary.ok, true);
  // Compras pequenas (< 6 itens) caem no perfil quinzenal (14d), nunca em 3d
  assert.equal(summary.house_trip_horizon_days, 14);

  const metrics = store.metricsByUser.get('uid_audit')!;

  const homus = metrics.get('frios_embutidos_e_pates__homus')!;
  assert.equal(homus.urgency_status, 'inactive');
  assert.equal(homus.active_feedback_type, undefined);
  assert.equal(homus.repurchase_probability, 0);

  // `quero_comprar` é 100% neutro na previsão: item passivo de 2023 permanece inactive
  const mamao = metrics.get('frutas__mamao')!;
  assert.equal(mamao.urgency_status, 'inactive');
  assert.equal(mamao.days_until_next_purchase, null);
  assert.equal(mamao.next_purchase_date, null);
  assert.equal(mamao.active_feedback_type, undefined);

  const adocante = metrics.get('acucares_e_adocantes__adocante')!;
  assert.equal(adocante.active_feedback_type, undefined);
  assert.equal(adocante.house_trip_horizon_days, 14);
});

test('Bloco D (recalculateUser): isola bazar durável em utilidades_domesticas__bazar_nao_recorrente fora de metricas_previsoes, reconcilia órfão alimentar via Camada 3 e bloqueia órfão irresolvível', async () => {
  const store = new InMemoryRecalculateUserStore({
    productTaxonomy: [
      {
        id: 'cafes_e_chas__cha_em_sache_infusao',
        product_type_key: 'cafes_e_chas__cha_em_sache_infusao',
        active: true,
        quotable: true,
        produto_generico: 'Chá em Sachê / Infusão',
        product_type_label: 'Chá em Sachê / Infusão',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés e Chás',
        onde_guardamos_efetivo: 'Despensa/Armário',
        culinary_form_class: 'dry_powder_granule',
        allowed_measure_families: ['mass', 'unit'],
        search_aliases: ['cha de boldo', 'cha boldo', 'cha em sache', 'infusao sache'],
      },
      {
        id: 'utilidades_domesticas__bazar_nao_recorrente',
        product_type_key: 'utilidades_domesticas__bazar_nao_recorrente',
        active: true,
        quotable: false,
        non_recurring: true,
        produto_generico: 'Bazar / Utilidades Duráveis',
        product_type_label: 'Bazar / Utilidades Duráveis',
        categoria_macro: 'Casa e utilidades',
        subcategoria: 'Utilidades Domésticas',
        onde_guardamos_efetivo: 'Despensa/Armário',
        culinary_form_class: 'non_food',
        allowed_measure_families: ['unit'],
        // Mesmo que contenha termo amplo, quotable=false impede participação na Camada 3
        search_aliases: ['jarra', 'copo', 'garrafa vidro', 'cha'],
      },
    ],
    purchasesByUser: {
      uid_bazar_orphans: [
        {
          id: 'compra_bazar_1',
          data_emissao: '2026-12-15T10:00:00.000Z',
          estabelecimento: 'Pão de Açúcar',
          itens: [
            {
              descricaoOriginal: 'JARRA AMERICANO VIDRO 1,2L',
              ncm: '70134900',
              product_type_key: 'jarra_americano_nadi',
              quantidade: 1,
              valorUnitario: 39.9,
              valorTotal: 39.9,
            },
            {
              descricaoOriginal: 'GARRAFA VIDRO COLOR 1L',
              product_type_key: 'garrafa_vidro_color',
              quantidade: 1,
              valorUnitario: 24.9,
              valorTotal: 24.9,
            },
            {
              descricaoOriginal: 'COPO AVULSO AMERICANO 190ML',
              product_type_key: 'copo_avulso_american',
              quantidade: 4,
              valorUnitario: 4.5,
              valorTotal: 18.0,
            },
            {
              descricaoOriginal: 'CHA DE BOLDO EM SACHE 10G',
              product_type_key: 'cha_leao_fuze_boldo',
              quantidade: 1,
              valorUnitario: 7.9,
              valorTotal: 7.9,
            },
            {
              descricaoOriginal: 'ITEM EXOTICO INCLASSIFICAVEL XYZ 99',
              product_type_key: 'chave_legada_inexistente_xyz',
              quantidade: 1,
              valorUnitario: 15.0,
              valorTotal: 15.0,
            },
          ],
        },
      ],
    },
  });

  const summary = await executeRecalculateUser(
    { uid: 'uid_bazar_orphans', reference_date: '2026-12-20T12:00:00.000Z' },
    store,
  );
  assert.equal(summary.ok, true);

  const expanded = store.expandedByUser.get('uid_bazar_orphans')!;
  const metrics = store.metricsByUser.get('uid_bazar_orphans')!;

  const expandedList = Array.from(expanded.values());
  const jarra = expandedList.find((d) => String(d.descricao_original).includes('JARRA'))!;
  const garrafa = expandedList.find((d) => String(d.descricao_original).includes('GARRAFA'))!;
  const copo = expandedList.find((d) => String(d.descricao_original).includes('COPO AVULSO'))!;
  const cha = expandedList.find((d) => String(d.descricao_original).includes('BOLDO'))!;
  const exotico = expandedList.find((d) => String(d.descricao_original).includes('EXOTICO'))!;

  // 1. Itens duráveis de bazar convergem para utilidades_domesticas__bazar_nao_recorrente (quotable=false, non_recurring=true)
  for (const bazarItem of [jarra, garrafa, copo]) {
    assert.equal(bazarItem.product_type_key, 'utilidades_domesticas__bazar_nao_recorrente');
    assert.equal(bazarItem.quotable, false);
    assert.equal(bazarItem.non_recurring, true);
    assert.equal(bazarItem.needs_curation, false);
  }
  assert.equal(metrics.has('utilidades_domesticas__bazar_nao_recorrente'), false);
  assert.equal(metrics.has('jarra_americano_nadi'), false);
  assert.equal(metrics.has('garrafa_vidro_color'), false);
  assert.equal(metrics.has('copo_avulso_american'), false);

  // 2. Chave órfã alimentar reconciliada via Camada 3 para o nó oficial cotável
  assert.equal(cha.product_type_key, 'cafes_e_chas__cha_em_sache_infusao');
  assert.equal(cha.quotable, true);
  assert.equal(metrics.has('cafes_e_chas__cha_em_sache_infusao'), true);
  assert.equal(metrics.has('cha_leao_fuze_boldo'), false);

  // 3. Chave órfã irresolvível mantida no histórico com quotable=false e excluída de metricas_previsoes
  assert.equal(exotico.quotable, false);
  assert.equal(exotico.needs_curation, true);
  assert.equal(metrics.has('chave_legada_inexistente_xyz'), false);
});




