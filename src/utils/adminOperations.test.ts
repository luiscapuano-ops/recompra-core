import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  buildCatalogEnrichmentPatch,
  isWeighableScaleCandidate,
  lookupBluesoftEan,
  normalizeAndValidateEan,
  parseBluesoftCosmosProduct,
  pingBluesoftApi,
  runBluesoftBatchEnrichment,
  type BluesoftEnrichedProduct,
  type BluesoftFetchLike,
  type CatalogCandidateDoc,
} from '../engines/bluesoftEnrichment.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import {
  buildGeminiClientOptions,
  callGeminiWithRetry,
  constrainAiCurationSuggestion,
  CURATION_GEMINI_MODEL,
  CurationAiError,
  formatGeminiSdkErrorReason,
  getGeminiServerStatus,
  isVertexAuthOrEndpointError,
  resolveGeminiServerConfig,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import {
  buildSubcategoriesByMacroMap,
  CANONICAL_SUBCATEGORIES_BY_MACRO,
  classifyItemToMasterTaxonomy,
  resolveSyncedCurationTaxonomy,
} from '../engines/taxonomy.ts';

describe('Admin & Execução — Parser e Serviço Bluesoft Cosmos (src/engines/bluesoftEnrichment.ts)', () => {
  it('valida EAN/GTIN estritamente e faz parse respeitando trava de unidade fixa da Etapa 2B (115g -> UN)', () => {
    assert.equal(normalizeAndValidateEan('789-1000-100103'), '7891000100103');
    assert.equal(normalizeAndValidateEan('0000000000000'), null);
    assert.equal(normalizeAndValidateEan('../7891000100103'), null);
    assert.equal(normalizeAndValidateEan('12345'), null);

    const parsed = parseBluesoftCosmosProduct(
      {
        gtin: 7892840812345,
        description: 'BATATA CHIPS RUFFLES ORIGINAL 115G',
        brand: { name: 'ELMA CHIPS' },
        ncm: { code: '20052000', description: 'Batatas preparadas' },
        gpc: { code: '10000175', description: 'Salgadinhos de batata' },
        net_weight: 115,
        gross_weight: 130,
        avg_price: 12.99,
      },
      '7892840812345',
      '2026-11-29T10:00:00.000Z',
    );

    assert.equal(parsed.ean, '7892840812345');
    assert.equal(parsed.marca, 'ELMA CHIPS');
    assert.equal(parsed.ncm_code, '20052000');
    assert.equal(parsed.peso_liquido_g, 115);
    assert.equal(parsed.embalagem_texto, '115G');
    // Trava anti-batata 115g da Etapa 2B: embalagem fechada é sempre UN
    assert.equal(parsed.unidade_efetiva, 'UN');
    assert.equal(parsed.is_weighable_kg, false);
    assert.equal(parsed.trava_unidade_fixa_aplicada, true);
  });

  it('usa cache em memória para economizar cota e trata ausência de token sem chamar fetch', async () => {
    let fetchCalls = 0;
    const mockFetch: BluesoftFetchLike = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          gtin: '7891000100103',
          description: 'LEITE CONDENSADO MOCA 395G',
          brand: { name: 'NESTLE' },
          ncm: { code: '04029900', description: 'Leite condensado' },
          net_weight: 395,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // Sem token: não chama upstream
    const noToken = await lookupBluesoftEan({
      ean: '7891000100103',
      token: '',
      fetchFn: mockFetch,
    });
    assert.equal(noToken.ok, false);
    assert.equal(noToken.status, 'token_not_configured');
    assert.equal(fetchCalls, 0);

    const cache = new Map<string, BluesoftEnrichedProduct>();

    // Primeira chamada vai à API
    const first = await lookupBluesoftEan({
      ean: '7891000100103',
      token: 'cosmos-secret-test',
      fetchFn: mockFetch,
      cache,
    });
    assert.equal(first.ok, true);
    assert.equal(first.source, 'bluesoft_api');
    assert.equal(fetchCalls, 1);

    // Segunda chamada usa cache em memória sem gastar cota
    const second = await lookupBluesoftEan({
      ean: '7891000100103',
      token: 'cosmos-secret-test',
      fetchFn: mockFetch,
      cache,
    });
    assert.equal(second.ok, true);
    assert.equal(second.status, 'cache_hit');
    assert.equal(second.source, 'memory_cache');
    assert.equal(fetchCalls, 1);
  });

  it('executa lote respeitando limite, pulando já enriquecidos e preservando manual_override', async () => {
    const persistedPatches = new Map<string, Record<string, unknown>>();
    const candidates: CatalogCandidateDoc[] = [
      { id: 'already_done', ean: '7891000100103', bluesoft_enriched: true },
      { id: 'no_ean', descricao: 'Produto sem codigo' },
      {
        id: 'curated_item',
        ean: '7894900011517',
        manual_override: true,
        categoria_macro: 'Bebidas',
        product_type_key: 'bebidas.refrigerante',
      },
      { id: 'third_item', ean: '7891910000197' },
    ];

    const mockFetch: BluesoftFetchLike = async (url) => {
      const target = String(url);
      if (target.includes('7894900011517')) {
        return new Response(
          JSON.stringify({
            gtin: '7894900011517',
            description: 'REFRIGERANTE COCA-COLA LATA 350ML',
            brand: { name: 'COCA-COLA' },
            ncm: { code: '22021000' },
            net_weight: 350,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ message: 'Too Many Requests' }), { status: 429 });
    };

    const summary = await runBluesoftBatchEnrichment({
      candidates,
      limit: 2,
      dryRun: false,
      token: 'cosmos-secret-test',
      fetchFn: mockFetch,
      persistPatch: async (docId, patch) => {
        persistedPatches.set(docId, patch);
      },
    });

    assert.equal(summary.skipped_already_enriched, 1);
    assert.equal(summary.skipped_invalid_ean, 1);
    assert.equal(summary.enriched_count, 1);
    assert.equal(summary.error_count, 1);
    assert.match(summary.stopped_reason ?? '', /429/);

    // Verifica que manual_override foi preservado no patch (sem sobrescrever taxonomia)
    const curatedPatch = persistedPatches.get('curated_item');
    assert.ok(curatedPatch);
    assert.equal(curatedPatch.marca, 'COCA-COLA');
    assert.equal(curatedPatch.bluesoft_enriched, true);
    assert.equal('categoria_macro' in curatedPatch, false);
    assert.equal('product_type_key' in curatedPatch, false);

    // Verifica helper puro buildCatalogEnrichmentPatch com item sem override
    const openPatch = buildCatalogEnrichmentPatch({
      existing: { id: 'open_item', manual_override: false },
      product: parseBluesoftCosmosProduct(
        { description: 'SABAO EM PO OMO 800G', brand: { name: 'OMO' }, net_weight: 800 },
        '7891150011111',
      ),
    });
    assert.equal(openPatch.marca, 'OMO');
    assert.equal(openPatch.unidade_efetiva, 'UN');
    assert.ok(typeof openPatch.categoria_macro === 'string');
  });
});

describe('Admin & Execução — Rotas HTTP /api/admin/* (src/functions/adminOperations.ts)', () => {
  it('protege curadoria, Bluesoft e auditoria com Bearer e executa fluxos transacionais', async () => {
    const dbStore = new Map<string, Map<string, Record<string, unknown> & { id: string }>>([
      [
        'global_products_catalog',
        new Map([
          [
            '7891000100103',
            {
              id: '7891000100103',
              ean: '7891000100103',
              descricao: 'LEITE CONDENSADO 395G',
              categoria_macro: '',
              manual_override: false,
            },
          ],
        ]),
      ],
      [
        'recompra_admin_compras',
        new Map([
          [
            'adm_compra_1',
            {
              id: 'adm_compra_1',
              mercado: 'Mercado Centro',
              motivo: 'Item com divergência de unidade',
            },
          ],
        ]),
      ],
      ['recompra_admin_itens', new Map()],
    ]);

    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath, limit) {
        const col = dbStore.get(collectionPath);
        return col ? Array.from(col.values()).slice(0, limit) : [];
      },
      async getCollectionDoc(collectionPath, docId) {
        return dbStore.get(collectionPath)?.get(docId) ?? null;
      },
      async mergeDocumentInTransaction(collectionPath, docId, updater) {
        let col = dbStore.get(collectionPath);
        if (!col) {
          col = new Map();
          dbStore.set(collectionPath, col);
        }
        const existing = col.get(docId) ?? null;
        const patch = updater(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        col.set(docId, merged);
        return merged;
      },
    };

    const mockBluesoftFetch: BluesoftFetchLike = async () =>
      new Response(
        JSON.stringify({
          gtin: '7891000100103',
          description: 'LEITE CONDENSADO MOCA 395G',
          brand: { name: 'NESTLE' },
          ncm: { code: '04029900' },
          net_weight: 395,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-ops-teste',
        bluesoftToken: 'cosmos-ops-token',
        bluesoftFetchFn: mockBluesoftFetch,
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authHeaders = { Authorization: 'Bearer token-ops-teste' };

      // 1) Sem token retorna 401
      const unauth = await fetch(`${baseUrl}/api/admin/curation/pending`);
      assert.equal(unauth.status, 401);

      // 2) Lista pendência de curadoria no catálogo global
      const pendingRes = await fetch(
        `${baseUrl}/api/admin/curation/pending?source=global_products_catalog`,
        { headers: authHeaders },
      );
      assert.equal(pendingRes.status, 200);
      const pendingBody = (await pendingRes.json()) as {
        ok: boolean;
        pending_count: number;
        items: Array<{ id: string; missing_fields: string[] }>;
      };
      assert.equal(pendingBody.ok, true);
      assert.equal(pendingBody.pending_count, 1);
      assert.ok(pendingBody.items[0]?.missing_fields.includes('categoria_macro'));

      // 2b) Bloqueia tentativa de salvar manual_override: true em "Outros" ou "curadoria.*" (HTTP 400)
      const rejectOutrosRes = await fetch(`${baseUrl}/api/admin/curation/item`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: '7891000100103',
          categoria_macro: 'Outros',
          subcategoria: 'Curadoria Pendente',
          produto_generico: 'Leite Condensado',
          product_type_key: 'curadoria.leite_condensado',
          product_type_label: 'Leite Condensado',
          comodo: 'Outro',
        }),
      });
      assert.equal(rejectOutrosRes.status, 400);

      // 3) Salva curadoria 5 níveis com manual_override: true no contrato Mobile
      const saveCurRes = await fetch(`${baseUrl}/api/admin/curation/item`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          collection_path: 'global_products_catalog',
          doc_id: '7891000100103',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites Condensados',
          produto_generico: 'Leite Condensado',
          product_type_key: 'leites_condensados__leite_condensado',
          product_type_label: 'Leite Condensado',
          comodo: 'Despensa',
        }),
      });
      assert.equal(saveCurRes.status, 200);
      const savedDoc = dbStore.get('global_products_catalog')?.get('7891000100103');
      assert.equal(savedDoc?.manual_override, true);
      assert.equal(savedDoc?.storage_location, 'Despensa/Armário');
      assert.equal(savedDoc?.category_macro, 'Frios e laticínios');

      // 4) Status + Enriquecimento unitário Bluesoft preservando manual_override
      const statusRes = await fetch(`${baseUrl}/api/admin/enrichment/status`, {
        headers: authHeaders,
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as { bluesoft_configured: boolean };
      assert.equal(statusBody.bluesoft_configured, true);

      const eanRes = await fetch(`${baseUrl}/api/admin/enrichment/ean`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          ean: '7891000100103',
          persist_to_catalog: true,
        }),
      });
      assert.equal(eanRes.status, 200);
      const eanBody = (await eanRes.json()) as {
        ok: boolean;
        persisted: boolean;
        product: { marca: string; unidade_efetiva: string };
      };
      assert.equal(eanBody.ok, true);
      assert.equal(eanBody.persisted, true);
      assert.equal(eanBody.product.marca, 'NESTLE');
      assert.equal(eanBody.product.unidade_efetiva, 'UN');

      // Confirma que a taxonomia curada permanece intacta após o enriquecimento
      const afterEnrich = dbStore.get('global_products_catalog')?.get('7891000100103');
      assert.equal(afterEnrich?.product_type_key, 'leites_condensados__leite_condensado');
      assert.equal(afterEnrich?.brand, 'NESTLE');
      assert.equal(afterEnrich?.manual_override, true);

      // 5) Auditoria administrativa: lista e marca como resolvido
      const auditRes = await fetch(
        `${baseUrl}/api/admin/audit?queue=recompra_admin_compras&status=pending`,
        { headers: authHeaders },
      );
      assert.equal(auditRes.status, 200);
      const auditBody = (await auditRes.json()) as { pending_count: number };
      assert.equal(auditBody.pending_count, 1);

      const resolveRes = await fetch(`${baseUrl}/api/admin/audit/resolve`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          collection: 'recompra_admin_compras',
          doc_id: 'adm_compra_1',
          status: 'resolved',
          note: 'Unidade conferida e validada.',
        }),
      });
      assert.equal(resolveRes.status, 200);
      const resolvedDoc = dbStore.get('recompra_admin_compras')?.get('adm_compra_1');
      assert.equal(resolvedDoc?.audit_status, 'resolved');
      assert.equal(resolvedDoc?.resolvido, true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('trava pesáveis/balança (0 chamadas), usa Open Food Facts gratuito antes da Bluesoft e valida Ping API', async () => {
    // 1) Pesáveis / balança -> 0 chamadas
    assert.equal(isWeighableScaleCandidate({ ean: '2000123456789' }).isWeighable, true);
    assert.equal(
      isWeighableScaleCandidate({ descricao: 'TOMATE ITALIANO', unidade: 'KG' }).isWeighable,
      true,
    );
    assert.equal(
      isWeighableScaleCandidate({
        ean: '7892840812345',
        descricao: 'BATATA CHIPS RUFFLES 115G',
        unidade: 'KG',
      }).isWeighable,
      false,
    );

    let offCalls = 0;
    let bluesoftCalls = 0;

    const mockOffFetch: BluesoftFetchLike = async () => {
      offCalls += 1;
      return new Response(
        JSON.stringify({
          status: 1,
          code: '7891000100103',
          product: {
            product_name_pt: 'Leite Condensado Moça 395g',
            brands: 'Nestlé',
            quantity: '395 g',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const mockBluesoftFetch: BluesoftFetchLike = async () => {
      bluesoftCalls += 1;
      return new Response(JSON.stringify({ gtin: '7891000100103', description: 'OK' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    // EAN de balança (prefixo 2) nunca chama OFF nem Bluesoft
    const weighableLookup = await lookupBluesoftEan({
      ean: '2000123456789',
      token: 'cosmos-token',
      useOpenFoodFacts: true,
      openFoodFactsFetchFn: mockOffFetch,
      fetchFn: mockBluesoftFetch,
    });
    assert.equal(weighableLookup.status, 'skipped_weighable');
    assert.equal(offCalls, 0);
    assert.equal(bluesoftCalls, 0);

    // EAN comum encontra no Open Food Facts gratuito com 0 chamadas Bluesoft
    const offLookup = await lookupBluesoftEan({
      ean: '7891000100103',
      token: 'cosmos-token',
      useOpenFoodFacts: true,
      openFoodFactsFetchFn: mockOffFetch,
      fetchFn: mockBluesoftFetch,
    });
    assert.equal(offLookup.ok, true);
    assert.equal(offLookup.source, 'open_food_facts');
    assert.equal(offLookup.product?.marca, 'Nestlé');
    assert.equal(offLookup.product?.unidade_efetiva, 'UN');
    assert.equal(offCalls, 1);
    assert.equal(bluesoftCalls, 0);

    // Ping API: sem token / 200 / 401
    const pingNoToken = await pingBluesoftApi({ token: '', fetchFn: mockBluesoftFetch });
    assert.equal(pingNoToken.ok, false);
    assert.equal(pingNoToken.status, 'token_not_configured');

    const pingOk = await pingBluesoftApi({ token: 'cosmos-token', fetchFn: mockBluesoftFetch });
    assert.equal(pingOk.ok, true);
    assert.equal(pingOk.status, 'online');
    assert.equal(bluesoftCalls, 1);

    const ping401 = await pingBluesoftApi({
      token: 'invalid',
      fetchFn: async () => new Response('Unauthorized', { status: 401 }),
    });
    assert.equal(ping401.ok, false);
    assert.equal(ping401.status, 'unauthorized');
  });

  it('auto-classifica pendentes com Motor 2A preservando manual_override, valida master_taxonomy, RBAC e auditoria legível', async () => {
    const dbStore = new Map<string, Map<string, Record<string, unknown> & { id: string }>>([
      [
        'global_products_catalog',
        new Map([
          [
            'item_pendente_limao',
            {
              id: 'item_pendente_limao',
              descricao: 'LIMAO TAHITI KG',
              categoria_macro: '',
              manual_override: false,
            },
          ],
          [
            'item_curado_override',
            {
              id: 'item_curado_override',
              descricao: 'SABAO EM PO OMO 800G',
              categoria_macro: 'Limpeza',
              subcategoria: 'Lavanderia Custom',
              produto_generico: 'Sabão Especial',
              product_type_key: 'limpeza.sabao_custom',
              product_type_label: 'Sabão Especial',
              comodo: 'Área de Serviço',
              manual_override: true,
              needs_curation: true,
            },
          ],
        ]),
      ],
      [
        'recompra_admin_compras',
        new Map([
          [
            'compra_gmail_1',
            {
              id: 'compra_gmail_1',
              origem: 'gmail_import',
              mercado: 'Pão de Açúcar Jardins',
              data_emissao: '2026-11-20T14:30:00.000Z',
              valor_total: 184.5,
            },
          ],
          [
            'compra_qr_2',
            {
              id: 'compra_qr_2',
              nfce_url: 'https://www.nfce.fazenda.sp.gov.br/qrcode?p=123',
              estabelecimento: 'Carrefour Express',
              data_compra: '2026-11-21',
              total_amount: 62.9,
            },
          ],
        ]),
      ],
    ]);

    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath, limit) {
        const col = dbStore.get(collectionPath);
        return col ? Array.from(col.values()).slice(0, limit) : [];
      },
      async getCollectionDoc(collectionPath, docId) {
        return dbStore.get(collectionPath)?.get(docId) ?? null;
      },
      async mergeDocumentInTransaction(collectionPath, docId, updater) {
        let col = dbStore.get(collectionPath);
        if (!col) {
          col = new Map();
          dbStore.set(collectionPath, col);
        }
        const existing = col.get(docId) ?? null;
        const patch = updater(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        col.set(docId, merged);
        return merged;
      },
      async deleteCollectionDoc(collectionPath, docId) {
        dbStore.get(collectionPath)?.delete(docId);
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-gov-teste',
        curationAiSuggester: async (input) => {
          if ((input.descricao ?? '').toUpperCase().includes('LIMAO')) {
            return {
              categoria_macro: 'Hortifrúti',
              subcategoria: 'Frutas Cítricas',
              produto_generico: 'Limão',
              product_type_key: 'frutas_citricas__limao',
              product_type_label: 'Limão',
              onde_guardamos_efetivo: 'Fruteira',
              model: 'gemini-3.5-flash-lite',
              source: 'gemini',
            };
          }
          return {
            categoria_macro: '',
            subcategoria: '',
            produto_generico: '',
            product_type_key: '',
            product_type_label: '',
            onde_guardamos_efetivo: '',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Authorization: 'Bearer token-gov-teste',
        'content-type': 'application/json',
      };

      // 1) Auto-classificação Motor 2A: classifica pendente e preserva manual_override
      const autoRes = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          source: 'global_products_catalog',
          dry_run: false,
          limit: 50,
        }),
      });
      assert.equal(autoRes.status, 200);
      const autoBody = (await autoRes.json()) as {
        ok: boolean;
        summary: { classified_count: number; skipped_manual_override: number };
      };
      assert.equal(autoBody.ok, true);
      assert.equal(autoBody.summary.classified_count, 1);
      assert.equal(autoBody.summary.skipped_manual_override, 1);

      const limaoAfter = dbStore.get('global_products_catalog')?.get('item_pendente_limao');
      assert.equal(limaoAfter?.category_macro, 'Hortifrúti');
      assert.equal(limaoAfter?.product_type_key, 'frutas_citricas__limao');
      assert.equal(limaoAfter?.manual_override, false);

      const overrideAfter = dbStore.get('global_products_catalog')?.get('item_curado_override');
      assert.equal(overrideAfter?.product_type_key, 'limpeza.sabao_custom');
      assert.equal(overrideAfter?.manual_override, true);

      // 2) Master Taxonomy: escrita bloqueada (coleção legada congelada -> HTTP 410)
      const frozenMasterRes = await fetch(`${baseUrl}/api/admin/master-taxonomy`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          locais_canonicos: ['Geladeira', 'Freezer', 'Despensa/Armário'],
          subcategorias_funcionais: [
            {
              categoria_macro: 'Laticínios e Frios',
              subcategoria: 'Leites',
              local_padrao: 'Geladeira',
            },
          ],
          ncm_permitidos: ['0402.99.00'],
          ncm_bloqueados: ['24022000'],
        }),
      });
      assert.equal(frozenMasterRes.status, 410);
      assert.equal(dbStore.get('master_taxonomy')?.get('config'), undefined);

      // 3) RBAC: escrita em app_roles_permissions bloqueada (HTTP 410); valida e-mail inválido e cria/lê/remove vínculo exclusivamente em admin_users
      const roleRes = await fetch(`${baseUrl}/api/admin/rbac/roles/curator`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          label: 'Curador Senior',
          description: 'Curadoria e taxonomia mestre',
          permissions: { curate_taxonomy: true, manage_rbac: false },
        }),
      });
      assert.equal(roleRes.status, 410);
      assert.equal(dbStore.get('app_roles_permissions')?.get('curator'), undefined);

      const badEmailRes = await fetch(`${baseUrl}/api/admin/rbac/user-roles`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          uid: 'uid_curador_1',
          email: 'nao-e-email',
          role: 'curator',
        }),
      });
      assert.equal(badEmailRes.status, 400);

      const assignRes = await fetch(`${baseUrl}/api/admin/rbac/user-roles`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          uid: 'uid_curador_1',
          email: 'curador@recompra.app',
          role: 'curator',
        }),
      });
      assert.equal(assignRes.status, 200);
      assert.equal(dbStore.get('admin_users')?.get('uid_curador_1')?.role, 'curator');
      assert.equal(dbStore.get('admin_users')?.get('uid_curador_1')?.active, true);

      const listRolesRes = await fetch(`${baseUrl}/api/admin/rbac/user-roles`, {
        headers: authHeaders,
      });
      assert.equal(listRolesRes.status, 200);
      const listRolesBody = (await listRolesRes.json()) as {
        ok: boolean;
        collection: string;
        assignments: Array<{ uid: string; email: string; role: string }>;
      };
      assert.equal(listRolesBody.collection, 'admin_users');
      assert.ok(listRolesBody.assignments.some((a) => a.uid === 'uid_curador_1' && a.role === 'curator'));

      const delRes = await fetch(`${baseUrl}/api/admin/rbac/user-roles/uid_curador_1`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      assert.equal(dbStore.get('admin_users')?.has('uid_curador_1'), false);

      // 4) Auditoria Admin: retorna origem (Gmail / QR Code), mercado, data e valor_total legíveis
      const auditRes = await fetch(
        `${baseUrl}/api/admin/audit?queue=recompra_admin_compras&status=all`,
        { headers: authHeaders },
      );
      assert.equal(auditRes.status, 200);
      const auditBody = (await auditRes.json()) as {
        ok: boolean;
        items: Array<{
          id: string;
          origem: string;
          mercado: string;
          valor_total: number | null;
        }>;
      };
      const gmailItem = auditBody.items.find((i) => i.id === 'compra_gmail_1');
      const qrItem = auditBody.items.find((i) => i.id === 'compra_qr_2');
      assert.equal(gmailItem?.origem, 'Gmail');
      assert.equal(gmailItem?.mercado, 'Pão de Açúcar Jardins');
      assert.equal(gmailItem?.valor_total, 184.5);
      assert.equal(qrItem?.origem, 'QR Code');
      assert.equal(qrItem?.mercado, 'Carrefour Express');
      assert.equal(qrItem?.valor_total, 62.9);

      // 5) Painel Executivo: resumo consolidado protegido por Bearer
      const execUnauth = await fetch(`${baseUrl}/api/admin/executive/summary`);
      assert.equal(execUnauth.status, 401);

      const execRes = await fetch(`${baseUrl}/api/admin/executive/summary`, {
        headers: authHeaders,
      });
      assert.equal(execRes.status, 200);
      const execBody = (await execRes.json()) as {
        ok: boolean;
        connected: boolean;
        portfolio: {
          total_catalog: number;
          classified_count: number;
          classified_percent: number;
          manual_override_count: number;
          master_taxonomy_configured: boolean;
        };
        receipts: {
          compras_read: number;
          itens_read: number;
        };
        forecasts: {
          metricas_previsoes: number;
          preferencias_itens: number;
          total_active: number;
        };
        apis: {
          market_cache_entries: number;
          cosmos_usage: {
            api_hits: number;
            cache_hits: number;
            catalog_cosmos_count: number;
          };
        };
        audit: { total_pending: number };
      };
      assert.equal(execBody.ok, true);
      assert.equal(execBody.connected, true);
      assert.equal(execBody.portfolio.total_catalog, 2);
      assert.equal(execBody.portfolio.manual_override_count, 1);
      assert.equal(execBody.portfolio.master_taxonomy_configured, false);
      assert.equal(typeof execBody.portfolio.classified_percent, 'number');
      assert.equal(execBody.receipts.compras_read, 0);
      assert.equal(typeof execBody.forecasts.total_active, 'number');
      assert.equal(typeof execBody.apis.cosmos_usage.api_hits, 'number');
      assert.equal(typeof execBody.apis.cosmos_usage.cache_hits, 'number');
      assert.equal(execBody.audit.total_pending, 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('valida mapa dependente de subcategorias, constrainAiCurationSuggestion e POST /api/admin/curation/suggest', async () => {
    // 1) Mapa dependente canônico + merge com master_taxonomy
    const mergedMap = buildSubcategoriesByMacroMap([
      {
        categoria_macro: 'Bebidas',
        subcategoria: 'Kombuchas Artesanais',
      },
    ]);
    assert.ok(CANONICAL_SUBCATEGORIES_BY_MACRO['Bebidas'].includes('Chás Prontos'));
    assert.ok(mergedMap['Bebidas'].includes('Kombuchas Artesanais'));
    assert.equal(mergedMap['Limpeza e lavanderia'].includes('Kombuchas Artesanais'), false);

    // 2) constrainAiCurationSuggestion: aprova sugestão válida, limpa local proibido e chave curadoria.*
    const validInput: CurationSuggestInput = {
      id: '7891234567890',
      nome: 'CHA MATE LEAO LIMAO 1.5L',
      descricao: 'CHA MATE LEAO LIMAO 1.5L',
      ean: '7891234567890',
      marca: 'LEAO',
      subcategoriesByMacro: mergedMap,
    };

    const constrained = constrainAiCurationSuggestion(
      {
        categoria_macro: 'Bebidas',
        subcategoria: 'Chás Prontos',
        produto_generico: 'Chá Pronto',
        product_type_key: 'curadoria.cha_mate',
        product_type_label: 'Chá Pronto',
        onde_guardamos_efetivo: 'Bebidas', // local proibido -> deve normalizar para local físico válido
        justificativa: 'Bebida pronta à base de chá mate.',
      },
      validInput,
    );

    assert.equal(constrained.categoria_macro, 'Bebidas');
    assert.equal(constrained.subcategoria, 'Chás Prontos');
    assert.equal(constrained.produto_generico, 'Chá Pronto');
    assert.equal(constrained.product_type_key, 'chas_prontos__cha_pronto');
    assert.notEqual(constrained.onde_guardamos_efetivo, 'Bebidas');
    assert.ok(
      ['Geladeira', 'Despensa', 'Despensa/Armário', 'Adega / Bar'].includes(
        constrained.onde_guardamos_efetivo,
      ),
    );

    // Normaliza macro inválida e subcategoria incompatível via fallback determinístico do Motor 2A (sem lançar erro)
    const fallbackFromBadMacro = constrainAiCurationSuggestion(
      {
        categoria_macro: 'Eletrônicos',
        subcategoria: 'Cabos',
        produto_generico: 'Cabo USB',
        product_type_key: 'eletronicos.cabo',
        product_type_label: 'Cabo USB',
        onde_guardamos_efetivo: 'Outro',
      },
      validInput,
    );
    assert.equal(fallbackFromBadMacro.categoria_macro, 'Bebidas');
    assert.equal(fallbackFromBadMacro.subcategoria, 'Chás Prontos');
    assert.equal(fallbackFromBadMacro.source, 'motor_2a_fallback');

    const normalizedBadSub = constrainAiCurationSuggestion(
      {
        categoria_macro: 'Bebidas',
        subcategoria: 'Roupas e Lavanderia',
        produto_generico: 'Chá Pronto',
        product_type_key: 'bebidas.cha_pronto',
        product_type_label: 'Chá Pronto',
        onde_guardamos_efetivo: 'Geladeira',
      },
      validInput,
    );
    assert.equal(normalizedBadSub.categoria_macro, 'Bebidas');
    assert.ok(mergedMap['Bebidas'].includes(normalizedBadSub.subcategoria));
    assert.equal(normalizedBadSub.subcategoria, 'Chás Prontos');

    // 3) Rota HTTP POST /api/admin/curation/suggest com Bearer, validação Zod, merge master_taxonomy e erro estruturado
    const dbStore = new Map<string, Map<string, Record<string, unknown> & { id: string }>>([
      [
        'master_taxonomy',
        new Map([
          [
            'config',
            {
              id: 'config',
              locais_canonicos: ['Geladeira', 'Despensa/Armário'],
              subcategorias_funcionais: [
                {
                  categoria_macro: 'Bebidas',
                  subcategoria: 'Kombuchas Artesanais',
                  local_padrao: 'Geladeira',
                },
              ],
            },
          ],
        ]),
      ],
    ]);

    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath, limit) {
        const col = dbStore.get(collectionPath);
        return col ? Array.from(col.values()).slice(0, limit) : [];
      },
      async getCollectionDoc(collectionPath, docId) {
        return dbStore.get(collectionPath)?.get(docId) ?? null;
      },
      async mergeDocumentInTransaction(collectionPath, docId, updater) {
        let col = dbStore.get(collectionPath);
        if (!col) {
          col = new Map();
          dbStore.set(collectionPath, col);
        }
        const existing = col.get(docId) ?? null;
        const patch = updater(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        col.set(docId, merged);
        return merged;
      },
    };

    const receivedInputs: CurationSuggestInput[] = [];
    let shouldFailMissingKey = false;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-ai-teste',
        curationAiSuggester: async (input) => {
          receivedInputs.push(input);
          if (shouldFailMissingKey) {
            throw new CurationAiError(
              'GEMINI_API_KEY_MISSING',
              'GEMINI_API_KEY não configurada.',
              503,
            );
          }
          return {
            categoria_macro: 'Bebidas',
            subcategoria: 'Kombuchas Artesanais',
            produto_generico: 'Kombucha',
            product_type_key: 'kombuchas_artesanais__kombucha',
            product_type_label: 'Kombucha',
            onde_guardamos_efetivo: 'Geladeira',
            justificativa: 'Bebida fermentada refrigerada.',
            model: 'gemini-3.5-flash-lite',
          };
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Authorization: 'Bearer token-ai-teste',
        'content-type': 'application/json',
      };

      // Sem Bearer -> 401
      const unauthRes = await fetch(`${baseUrl}/api/admin/curation/suggest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'item_1', nome: 'KOMBUCHA GENGIBRE 350ML' }),
      });
      assert.equal(unauthRes.status, 401);

      // Payload inválido (id vazio) -> 400
      const badRes = await fetch(`${baseUrl}/api/admin/curation/suggest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: '' }),
      });
      assert.equal(badRes.status, 400);

      // Fluxo feliz: recebe subcategoria customizada via payload (sem depender da coleção legada master_taxonomy) e retorna 5 níveis + cômodo
      const okRes = await fetch(`${baseUrl}/api/admin/curation/suggest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'item_kombucha_1',
          nome: 'KOMBUCHA GENGIBRE 350ML',
          ean: '7898900000111',
          marca: 'K-VIVA',
          subcategorias_por_categoria: {
            Bebidas: ['Kombuchas Artesanais'],
          },
        }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        suggestion: {
          categoria_macro: string;
          subcategoria: string;
          produto_generico: string;
          product_type_key: string;
          product_type_label: string;
          onde_guardamos_efetivo: string;
        };
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.suggestion.categoria_macro, 'Bebidas');
      assert.equal(okBody.suggestion.subcategoria, 'Kombuchas Artesanais');
      assert.equal(okBody.suggestion.product_type_key, 'kombuchas_artesanais__kombucha');
      assert.equal(okBody.suggestion.onde_guardamos_efetivo, 'Geladeira');
      assert.ok(receivedInputs[0]?.subcategoriesByMacro['Bebidas'].includes('Kombuchas Artesanais'));

      // Quando a IA falha/expira, retorna erro real (HTTP 503) sem mascarar com regras legadas
      shouldFailMissingKey = true;
      const failedRes = await fetch(`${baseUrl}/api/admin/curation/suggest`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: 'item_cha_1', nome: 'CHA MATE LEAO LIMAO 1.5L' }),
      });
      assert.equal(failedRes.status, 503);
      const failedBody = (await failedRes.json()) as {
        ok: boolean;
        error?: { code: string; message: string };
      };
      assert.equal(failedBody.ok, false);
      assert.ok((failedBody.error?.message ?? '').length > 0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('blinda Salada Prática La Vita 150g com subcategoria legada "Curadoria Pendente (legado)" contra falhas na IA e na entrada', async () => {
    // 1) Motor 2A classifica diretamente na Taxonomia Mestre Mobile sem valores legados
    const motor2a = classifyItemToMasterTaxonomy({
      id: 'salada_lavita_150g',
      nome: 'Salada Prática La Vita 150g',
      descricao: 'Salada Prática La Vita 150g',
    });
    assert.equal(motor2a.categoria_macro, 'Hortifrúti');
    assert.equal(motor2a.subcategoria, 'Verduras e Folhosas');
    assert.equal(motor2a.produto_generico, 'Salada Pronta');
    assert.equal(motor2a.product_type_key, 'verduras_e_folhosas__salada_pronta');
    assert.equal(motor2a.onde_guardamos_efetivo, 'Geladeira');

    // 2) Normalização flexível (case/acento-insensível) e fallback quando Gemini devolve valores legados/inválidos
    const baseMap = buildSubcategoriesByMacroMap([
      { categoria_macro: 'Outros', subcategoria: 'Curadoria Pendente (legado)' },
    ]);
    assert.equal('Outros' in baseMap, false);

    const saladaInput: CurationSuggestInput = {
      id: 'salada_lavita_150g',
      nome: 'Salada Prática La Vita 150g',
      descricao: 'Salada Prática La Vita 150g',
      categoria_macro: 'Outros',
      subcategoria: 'Curadoria Pendente (legado)',
      product_type_key: 'curadoria.salada_pratica',
      subcategoriesByMacro: baseMap,
    };

    const flexMatched = constrainAiCurationSuggestion(
      {
        categoria_macro: 'hortifruti',
        subcategoria: 'verduras',
        produto_generico: 'Salada Pronta',
        product_type_key: 'verduras_e_folhosas__salada_pronta',
        product_type_label: 'Salada Pronta',
        onde_guardamos_efetivo: 'geladeira',
      },
      saladaInput,
    );
    assert.equal(flexMatched.categoria_macro, 'Hortifrúti');
    assert.equal(flexMatched.subcategoria, 'Verduras e Folhosas');
    assert.equal(flexMatched.product_type_key, 'verduras_e_folhosas__salada_pronta');
    assert.equal(flexMatched.onde_guardamos_efetivo, 'Geladeira');
    assert.equal(flexMatched.source, 'gemini');

    const legacyAiFallback = constrainAiCurationSuggestion(
      {
        categoria_macro: 'Outros',
        subcategoria: 'Curadoria Pendente (legado)',
        produto_generico: '',
        product_type_key: 'curadoria.salada',
        product_type_label: 'Curadoria Pendente',
        onde_guardamos_efetivo: '',
      },
      saladaInput,
    );
    assert.equal(legacyAiFallback.categoria_macro, 'Hortifrúti');
    assert.equal(legacyAiFallback.subcategoria, 'Verduras e Folhosas');
    assert.equal(legacyAiFallback.product_type_key, 'verduras_e_folhosas__salada_pronta');
    assert.equal(legacyAiFallback.onde_guardamos_efetivo, 'Geladeira');
    assert.equal(legacyAiFallback.source, 'motor_2a_fallback');

    // 3) Endpoint HTTP POST /api/admin/curation/suggest nunca falha com 400/500 mesmo com valores legados e falha/timeout da IA
    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs() {
        return [];
      },
      async getCollectionDoc() {
        return null;
      },
      async mergeDocumentInTransaction(_col, docId) {
        return { id: docId };
      },
    };

    const capturedInputs: CurationSuggestInput[] = [];
    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-salada-teste',
        curationAiSuggester: async (input) => {
          capturedInputs.push(input);
          throw new Error('GEMINI_REQUEST_TIMEOUT');
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/curation/suggest`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-salada-teste',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          id: 'salada_lavita_150g',
          nome: 'Salada Prática La Vita 150g',
          descricao: 'Salada Prática La Vita 150g',
          categoria_macro: 'Outros',
          subcategoria: 'Curadoria Pendente (legado)',
          product_type_key: 'curadoria.salada_pratica',
          onde_guardamos_efetivo: 'Outro',
          subcategorias_por_categoria: {
            Outros: ['Curadoria Pendente (legado)', 'Diversos'],
            Hortifruti: ['Verduras e Folhosas', 'Frutas'],
          },
        }),
      });

      assert.equal(res.status, 503);
      const body = (await res.json()) as {
        ok: boolean;
        error?: {
          code: string;
          message: string;
        };
      };

      assert.equal(body.ok, false);
      assert.match(body.error?.message ?? '', /GEMINI_REQUEST_TIMEOUT/);

      // Confirma que valores legados foram ignorados na entrada enviada ao suggester
      assert.equal(capturedInputs[0]?.categoria_macro, null);
      assert.equal(capturedInputs[0]?.subcategoria, null);
      assert.equal(capturedInputs[0]?.product_type_key, null);
      assert.equal('Outros' in (capturedInputs[0]?.subcategoriesByMacro ?? {}), false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('compatibiliza automaticamente chaves AQ.* (Vertex Express) e AIza* (Gemini API) com status mascarado', async () => {
    assert.equal(CURATION_GEMINI_MODEL, 'gemini-3.5-flash-lite');

    // 1) Chave AQ.* via GEMINI_API_KEY inicializa em modo Vertex Express (`vertexai: true`)
    const aqEnv = { GEMINI_API_KEY: 'AQ.Ab8RN6xyz1234567890vQ_A' };
    const aqCfg = resolveGeminiServerConfig(aqEnv);
    assert.equal(aqCfg.configured, true);
    assert.equal(aqCfg.envVar, 'GEMINI_API_KEY');
    assert.equal(aqCfg.mode, 'vertex_express');
    assert.equal(aqCfg.keySuffix, 'vQ_A');
    assert.equal(aqCfg.statusLabel, 'GEMINI_API_KEY ativa · Vertex Express (AQ.*) · final ...vQ_A');

    const aqOpts = buildGeminiClientOptions(aqEnv);
    assert.equal(aqOpts?.vertexai, true);
    assert.equal(aqOpts?.apiKey, 'AQ.Ab8RN6xyz1234567890vQ_A');
    assert.equal(aqOpts?.httpOptions.headers['User-Agent'], 'aistudio-build');

    // Fallback explícito para cliente padrão `{ apiKey }` quando Vertex retornar erro de auth/endpoint
    const aqFallbackOpts = buildGeminiClientOptions(aqEnv, { forceStandardApi: true });
    assert.equal('vertexai' in (aqFallbackOpts ?? {}), false);
    assert.equal(aqFallbackOpts?.apiKey, 'AQ.Ab8RN6xyz1234567890vQ_A');

    // Detecção de erro de autenticação/endpoint (faz fallback) vs 429/503 (não faz fallback)
    assert.equal(isVertexAuthOrEndpointError(Object.assign(new Error('UNAUTHENTICATED'), { status: 401 })), true);
    assert.equal(isVertexAuthOrEndpointError(Object.assign(new Error('PERMISSION_DENIED'), { status: 403 })), true);
    assert.equal(isVertexAuthOrEndpointError(Object.assign(new Error('NOT_FOUND'), { status: 404 })), true);
    assert.equal(isVertexAuthOrEndpointError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 })), false);
    assert.equal(isVertexAuthOrEndpointError(Object.assign(new Error('UNAVAILABLE'), { status: 503 })), false);

    // 2) Chave AIza* via GEMINI_API_KEY inicializa no modo Gemini API padrão (sem vertexai)
    const geminiApiEnv = { GEMINI_API_KEY: 'AIzaSyTestStandardKey9876' };
    const geminiApiOpts = buildGeminiClientOptions(geminiApiEnv);
    assert.equal('vertexai' in (geminiApiOpts ?? {}), false);
    assert.equal(geminiApiOpts?.apiKey, 'AIzaSyTestStandardKey9876');
    const geminiApiStatus = getGeminiServerStatus(geminiApiEnv);
    assert.equal(geminiApiStatus.mode, 'gemini_api');
    assert.equal(geminiApiStatus.status_label, 'GEMINI_API_KEY ativa · Gemini API · final ...9876');
    assert.equal('apiKey' in geminiApiStatus, false);

    // 3) Fallback exclusivamente para GOOGLE_API_KEY quando GEMINI_API_KEY está vazia
    const fallbackEnv = { GEMINI_API_KEY: '', GOOGLE_API_KEY: 'AQ.FallbackKey_1234' };
    const fallbackStatus = getGeminiServerStatus(fallbackEnv);
    assert.equal(fallbackStatus.configured, true);
    assert.equal(fallbackStatus.env_var, 'GOOGLE_API_KEY');
    assert.equal(fallbackStatus.mode, 'vertex_express');
    assert.equal(fallbackStatus.status_label, 'GOOGLE_API_KEY ativa · Vertex Express (AQ.*) · final ...1234');

    // 4) Sem chave configurada
    const emptyStatus = getGeminiServerStatus({});
    assert.equal(emptyStatus.configured, false);
    assert.equal(emptyStatus.mode, 'unconfigured');

    // 5) Retry exponencial curto (até 2 tentativas extras) para 429/503 e sem retry para 400
    const recordedDelays: number[] = [];
    let attemptCount = 0;
    const retryResult = await callGeminiWithRetry(
      async () => {
        attemptCount += 1;
        if (attemptCount === 1) {
          const err = new Error('RESOURCE_EXHAUSTED') as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        if (attemptCount === 2) {
          const err = new Error('UNAVAILABLE') as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        return 'ok-after-retries';
      },
      {
        maxRetries: 2,
        baseDelayMs: 100,
        delayFn: async (ms) => {
          recordedDelays.push(ms);
        },
      },
    );
    assert.equal(retryResult, 'ok-after-retries');
    assert.equal(attemptCount, 3);
    assert.deepEqual(recordedDelays, [100, 200]);

    let nonRetryAttempts = 0;
    await assert.rejects(
      () =>
        callGeminiWithRetry(
          async () => {
            nonRetryAttempts += 1;
            const err = new Error('INVALID_ARGUMENT') as Error & { status?: number };
            err.status = 400;
            throw err;
          },
          {
            maxRetries: 2,
            baseDelayMs: 50,
            delayFn: async () => {},
          },
        ),
      /INVALID_ARGUMENT/,
    );
    assert.equal(nonRetryAttempts, 1);

    // 5b) Formatação do erro real do SDK inclui status e message reais (sem mascarar com texto genérico)
    const sdk404 = Object.assign(
      new Error('{"error":{"code":404,"message":"models/gemini-3.5-flash-lite is not found for API version v1beta","status":"NOT_FOUND"}}'),
      { status: 404 },
    );
    assert.equal(
      formatGeminiSdkErrorReason(sdk404),
      'Gemini falhou [404]: models/gemini-3.5-flash-lite is not found for API version v1beta',
    );
    const sdk400 = Object.assign(new Error('API key not valid. Please pass a valid API key.'), {
      status: 400,
    });
    assert.equal(
      formatGeminiSdkErrorReason(sdk400),
      'Gemini falhou [400]: API key not valid. Please pass a valid API key.',
    );

    // 6) Endpoint GET /api/admin/enrichment/status retorna apenas status mascarado (nunca a chave bruta)
    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs() {
        return [];
      },
      async getCollectionDoc() {
        return null;
      },
      async mergeDocumentInTransaction(_col, docId) {
        return { id: docId };
      },
    };
    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-enrichment-gemini',
        geminiEnv: aqEnv,
      }),
    );
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/enrichment/status`, {
        headers: { Authorization: 'Bearer token-enrichment-gemini' },
      });
      assert.equal(res.status, 200);
      const rawBody = await res.text();
      assert.equal(rawBody.includes('AQ.Ab8RN6xyz1234567890vQ_A'), false);
      const body = JSON.parse(rawBody) as {
        ok: boolean;
        gemini: {
          configured: boolean;
          mode: string;
          model: string;
          key_suffix: string;
          status_label: string;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.gemini.configured, true);
      assert.equal(body.gemini.mode, 'vertex_express');
      assert.equal(body.gemini.model, 'gemini-3.5-flash-lite');
      assert.equal(body.gemini.key_suffix, 'vQ_A');
      assert.equal(
        body.gemini.status_label,
        'GEMINI_API_KEY ativa · Vertex Express (AQ.*) · final ...vQ_A',
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('POST /api/admin/curation/auto-classify calcula totalTarget estritamente sobre elegíveis e retorna failedInBatch e sampleErrors reais', async () => {
    const store = new Map<string, Record<string, unknown> & { id: string }>([
      [
        'item_pending_1',
        { id: 'item_pending_1', descricao: 'ITEM ENIGMATICO ALPHA', needs_curation: true },
      ],
      [
        'item_pending_2',
        { id: 'item_pending_2', descricao: 'ITEM ENIGMATICO BETA', needs_curation: true },
      ],
      [
        'item_pending_3',
        { id: 'item_pending_3', descricao: 'ITEM ENIGMATICO GAMMA', needs_curation: true },
      ],
      [
        'item_manual_locked',
        {
          id: 'item_manual_locked',
          descricao: 'CAFE EM GRAOS 500G',
          manual_override: true,
          needs_curation: false,
          categoria_macro: 'Bebidas',
          subcategoria: 'Cafés e chás',
          produto_generico: 'Café',
          product_type_key: 'cafes_e_chas__cafe',
          comodo: 'Despensa/Armário',
        },
      ],
      [
        'item_clean_complete',
        {
          id: 'item_clean_complete',
          descricao: 'ARROZ TIPO 1 5KG',
          manual_override: false,
          needs_curation: false,
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Arroz',
          product_type_key: 'graos_e_cereais__arroz',
          product_type_label: 'Arroz',
          comodo: 'Despensa/Armário',
          onde_guardamos_efetivo: 'Despensa/Armário',
        },
      ],
    ]);

    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs(col) {
        if (col !== 'global_products_catalog') return [];
        return Array.from(store.values());
      },
      async getCollectionDoc(col, docId) {
        if (col !== 'global_products_catalog') return null;
        return store.get(docId) ?? null;
      },
      async mergeDocumentInTransaction(col, docId, updater) {
        const existing = store.get(docId) ?? null;
        const patch = updater(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        if (col === 'global_products_catalog') {
          store.set(docId, merged);
        }
        return merged;
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-batch-errors',
        curationAiSuggester: async () => {
          throw new CurationAiError(
            'GEMINI_AUTH_ERROR',
            'Gemini falhou [401]: API key not valid for Vertex Express.',
            502,
          );
        },
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;

      // Lote 1: 3 elegíveis (excluindo manual_override e item já completo), limit 2
      const res1 = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token-batch-errors',
        },
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: false,
          limit: 2,
          offset: 0,
        }),
      });
      assert.equal(res1.status, 200);
      const batch1 = (await res1.json()) as {
        ok: boolean;
        totalTarget: number;
        processedInBatch: number;
        failedInBatch: number;
        sampleErrors: string[];
        nextOffset: number;
        done: boolean;
      };
      assert.equal(batch1.ok, true);
      assert.equal(batch1.totalTarget, 3);
      assert.equal(batch1.processedInBatch, 2);
      assert.equal(batch1.failedInBatch, 2);
      assert.equal(batch1.nextOffset, 2);
      assert.equal(batch1.done, false);
      assert.ok(batch1.sampleErrors.length >= 1);
      assert.match(batch1.sampleErrors[0] ?? '', /Gemini falhou \[401\]/);

      // Lote 2: offset 2, continua exatamente sobre os 3 elegíveis e finaliza sem inflar contagem
      const res2 = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer token-batch-errors',
        },
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: false,
          limit: 2,
          offset: batch1.nextOffset,
        }),
      });
      assert.equal(res2.status, 200);
      const batch2 = (await res2.json()) as {
        ok: boolean;
        totalTarget: number;
        processedInBatch: number;
        failedInBatch: number;
        sampleErrors: string[];
        nextOffset: number;
        done: boolean;
      };
      assert.equal(batch2.ok, true);
      assert.equal(batch2.totalTarget, 3);
      assert.equal(batch2.processedInBatch, 1);
      assert.equal(batch2.failedInBatch, 1);
      assert.equal(batch2.done, true);
      assert.equal(batch1.processedInBatch + batch2.processedInBatch, 3);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('sincroniza categoria_macro e subcategoria no formulário de curadoria sem sufixo (legado) nem Outros', () => {
    const subMap = buildSubcategoriesByMacroMap();

    // Caso 1: item legado com Outros + Matinais (legado) + matinais__granola
    const syncedGranola = resolveSyncedCurationTaxonomy({
      categoria_macro: 'Outros',
      subcategoria: 'Matinais (legado)',
      produto_generico: 'Granola',
      product_type_key: 'matinais__granola',
      subcategoriesByMacro: subMap,
    });
    assert.equal(syncedGranola.categoria_macro, 'Despensa e mercearia');
    assert.equal(syncedGranola.subcategoria, 'Matinais');
    assert.equal(syncedGranola.produto_generico, 'Granola');
    assert.equal(syncedGranola.product_type_key, 'matinais__granola');
    assert.equal(syncedGranola.product_type_label, 'Granola');
    assert.equal(syncedGranola.subcategoria.includes('(legado)'), false);

    // Caso 2: item apenas com product_type_key válida e macro em Outros / sub vazia
    const syncedFromKeyOnly = resolveSyncedCurationTaxonomy({
      categoria_macro: 'Outros',
      subcategoria: '',
      produto_generico: '',
      product_type_key: 'matinais__granola',
      subcategoriesByMacro: subMap,
    });
    assert.equal(syncedFromKeyOnly.categoria_macro, 'Despensa e mercearia');
    assert.equal(syncedFromKeyOnly.subcategoria, 'Matinais');
    assert.equal(syncedFromKeyOnly.produto_generico, 'Granola');
    assert.equal(syncedFromKeyOnly.product_type_key, 'matinais__granola');

    // Caso 3: item já coerente em Padaria e café da manhã > Matinais mantém sua macro
    const syncedPadaria = resolveSyncedCurationTaxonomy({
      categoria_macro: 'Padaria e café da manhã',
      subcategoria: 'Matinais',
      produto_generico: 'Granola',
      product_type_key: 'matinais__granola',
      subcategoriesByMacro: subMap,
    });
    assert.equal(syncedPadaria.categoria_macro, 'Padaria e café da manhã');
    assert.equal(syncedPadaria.subcategoria, 'Matinais');

    // Caso 4: item verdadeiramente pendente com valores legados não preenche Outros nem curadoria.*
    const syncedPending = resolveSyncedCurationTaxonomy({
      categoria_macro: 'Outros',
      subcategoria: 'Curadoria Pendente (legado)',
      produto_generico: 'Curadoria Pendente',
      product_type_key: 'curadoria.item_desconhecido',
      subcategoriesByMacro: subMap,
    });
    assert.equal(syncedPending.categoria_macro, '');
    assert.equal(syncedPending.subcategoria, '');
    assert.equal(syncedPending.produto_generico, '');
    assert.equal(syncedPending.product_type_key, '');
  });

  it('Bloco 1: bloqueia escritas em master_taxonomy e app_roles_permissions (HTTP 410) e remove leituras legadas em GET /api/admin/executive/summary', async () => {
    const listedCollections: string[] = [];
    const writtenCollections: string[] = [];

    const mockAdapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath) {
        listedCollections.push(collectionPath);
        if (collectionPath === 'global_products_catalog') {
          return [{ id: 'cat_1', product_type_key: 'leites__leite_integral', manual_override: false }];
        }
        if (collectionPath === 'users') {
          return [{ id: 'u1' }];
        }
        if (collectionPath === 'users/u1/compras') {
          return [{ id: 'c1' }];
        }
        return [];
      },
      async getCollectionDoc() {
        return null;
      },
      async mergeDocumentInTransaction(collectionPath, docId, updater) {
        writtenCollections.push(collectionPath);
        return { ...updater(null), id: docId };
      },
      async deleteCollectionDoc() {
        return;
      },
      async countCollectionDocs() {
        return 10;
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-bloco1-test',
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authHeaders = {
        Authorization: 'Bearer token-bloco1-test',
        'content-type': 'application/json',
      };

      const masterRes = await fetch(`${baseUrl}/api/admin/master-taxonomy`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ locais_canonicos: ['Geladeira'] }),
      });
      assert.equal(masterRes.status, 410);
      const masterBody = (await masterRes.json()) as { ok: boolean; error?: { code?: string } };
      assert.equal(masterBody.ok, false);
      assert.equal(masterBody.error?.code, 'LEGACY_COLLECTION_FROZEN');

      const rbacRes = await fetch(`${baseUrl}/api/admin/rbac/roles/curator`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ label: 'Curador', description: 'desc', permissions: {} }),
      });
      assert.equal(rbacRes.status, 410);
      const rbacBody = (await rbacRes.json()) as { ok: boolean; error?: { code?: string } };
      assert.equal(rbacBody.ok, false);
      assert.equal(rbacBody.error?.code, 'LEGACY_COLLECTION_FROZEN');
      assert.deepEqual(writtenCollections, []);

      const execRes = await fetch(`${baseUrl}/api/admin/executive/summary`, {
        headers: authHeaders,
      });
      assert.equal(execRes.status, 200);
      const execBody = (await execRes.json()) as {
        ok: boolean;
        portfolio: { master_taxonomy_configured: boolean };
        receipts: { compras_read: number };
        audit: { total_pending: number };
      };
      assert.equal(execBody.ok, true);
      assert.equal(execBody.portfolio.master_taxonomy_configured, false);
      assert.equal(execBody.receipts.compras_read, 1);
      assert.equal(execBody.audit.total_pending, 0);
      assert.equal(listedCollections.includes('recompra_admin_compras'), false);
      assert.equal(listedCollections.includes('recompra_admin_itens'), false);
      assert.equal(listedCollections.includes('master_taxonomy'), false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});


