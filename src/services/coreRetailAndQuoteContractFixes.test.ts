import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import {
  executeWithConfiguredGeminiClient,
  resetVertexRejectedKeysForTests,
} from '../engines/curationAiSuggester.ts';
import { createQuoteRouter } from '../functions/quoteRoutes.ts';
import { createMobileTaxonomyCommercialRouter } from '../functions/taxonomyCommercialRoutes.ts';
import {
  buildLiveRetailSearchRequests,
  normalizeRetailSearchQueryAscii,
  searchLiveRetailerApi,
  type FetchLike,
} from './catalogCommercialEnricher.ts';
import type {
  QuoteCandidatesDataSnapshot,
  QuoteTaxonomyCandidatesStore,
} from './quoteTaxonomyCandidatesService.ts';
import type { StoreCategoryTreeDoc, StoreCategoryTreeStore } from './storeCategoryTreeService.ts';
import type {
  MobileCommercialRuleEntry,
  ProductTaxonomyNodeDoc,
  ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';

class InMemoryQuoteCandidatesStoreFixture implements QuoteTaxonomyCandidatesStore {
  private readonly snapshot: QuoteCandidatesDataSnapshot;

  constructor(snapshot: QuoteCandidatesDataSnapshot) {
    this.snapshot = snapshot;
  }

  async loadSnapshot(): Promise<QuoteCandidatesDataSnapshot> {
    return this.snapshot;
  }
}

class InMemoryTaxonomyStoreFixture implements ProductTaxonomyStore {
  private readonly nodes = new Map<string, ProductTaxonomyNodeDoc>();

  constructor(seed: ReadonlyArray<ProductTaxonomyNodeDoc>) {
    for (const node of seed) {
      this.nodes.set(node.id, { ...node });
    }
  }

  async listTaxonomyNodes(): Promise<ProductTaxonomyNodeDoc[]> {
    return Array.from(this.nodes.values());
  }

  async getTaxonomyNode(docId: string): Promise<ProductTaxonomyNodeDoc | null> {
    return this.nodes.get(docId) ?? null;
  }

  async saveTaxonomyNode(docId: string, data: Record<string, unknown>): Promise<void> {
    const prev = this.nodes.get(docId);
    this.nodes.set(docId, {
      ...(prev ?? {
        id: docId,
        product_type_key: docId,
        produto_generico: docId,
        product_type_label: docId,
        categoria_macro: 'Despensa & Mercearia',
        subcategoria: 'Óleos e Azeites',
        onde_guardamos_efetivo: 'Despensa/Armário',
      }),
      ...(data as Partial<ProductTaxonomyNodeDoc>),
    });
  }

  async listCatalogSummary(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return [];
  }
}

class InMemoryStoreTreeFixture implements StoreCategoryTreeStore {
  private readonly trees: StoreCategoryTreeDoc[];

  constructor(trees: ReadonlyArray<StoreCategoryTreeDoc>) {
    this.trees = [...trees];
  }

  async getTree(redeSlug: string): Promise<StoreCategoryTreeDoc | null> {
    return this.trees.find((t) => t.rede_slug === redeSlug) ?? null;
  }

  async listTrees(): Promise<StoreCategoryTreeDoc[]> {
    return [...this.trees];
  }

  async saveTree(): Promise<void> {}
}

describe('Bloco 1 — Endpoints das 4 redes (Pão de Açúcar, St. Marche, Mambo, Natural da Terra) e normalização ASCII', () => {
  it('normaliza 100% das queries textuais para ASCII sem acentos nem caracteres que causam HTTP 400 em VTEX', () => {
    assert.equal(
      normalizeRetailSearchQueryAscii('Pão de Açúcar Integral & Maçã Gala (100% Orgânica) / 500g?'),
      'Pao de Acucar Integral Maca Gala 100 Organica 500g',
    );
    assert.equal(
      normalizeRetailSearchQueryAscii('Água Sanitária / Alvejante c/ Cloro 2L'),
      'Agua Sanitaria Alvejante c Cloro 2L',
    );

    for (const slug of ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'] as const) {
      const specs = buildLiveRetailSearchRequests({
        redeSlug: slug,
        textQueries: ['Feijão Carioca Orgânico 1kg', 'Maçã Fuji / Gala (Kg)'],
      });
      assert.ok(specs.length >= 2);
      for (const spec of specs) {
        assert.ok(
          !/[\u0080-\uffff]/.test(spec.url),
          `URL de ${slug} jamais pode conter caracteres não-ASCII: ${spec.url}`,
        );
      }
    }
  });

  it('consulta Pão de Açúcar via POST https://api.vendas.gpa.digital/pa/search/search (storeId=461) e extrai preço + productImages', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedPayload: Record<string, unknown> = {};

    const mockFetch: FetchLike = async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = (init?.method ?? 'GET').toUpperCase();
      capturedPayload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      return {
        ok: true,
        status: 200,
        json: async () => ({
          totalProducts: 1,
          products: [
            {
              id: 247824,
              sku: '247824',
              name: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
              brand: 'Andorinha',
              price: 42.9,
              priceFrom: 47.9,
              stock: 15,
              productImages: ['/img/uploads/1/824/247824.jpg'],
              urlDetails: '/produto/247824/azeite-andorinha-500ml',
            },
          ],
        }),
        text: async () =>
          JSON.stringify({
            totalProducts: 1,
            products: [
              {
                id: 247824,
                sku: '247824',
                name: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
                brand: 'Andorinha',
                price: 42.9,
                priceFrom: 47.9,
                stock: 15,
                productImages: ['/img/uploads/1/824/247824.jpg'],
                urlDetails: '/produto/247824/azeite-andorinha-500ml',
              },
            ],
          }),
      };
    };

    const res = await searchLiveRetailerApi({
      redeSlug: 'paodeacucar',
      query: 'Azeite de Oliva Extra Virgem 500ml',
      fetchFn: mockFetch,
    });

    assert.equal(capturedUrl, 'https://api.vendas.gpa.digital/pa/search/search');
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedPayload.storeId, 461);
    assert.equal(capturedPayload.department, 'ecom');
    assert.equal(res.hadTransientError, false);
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0]?.effective_price, 42.9);
    assert.equal(res.candidates[0]?.regular_price, 47.9);
    assert.equal(res.candidates[0]?.available, true);
    assert.equal(
      res.candidates[0]?.image_url,
      'https://static.paodeacucar.com/img/uploads/1/824/247824.jpg',
    );
    assert.equal(
      res.candidates[0]?.source_url,
      'https://www.paodeacucar.com/produto/247824/azeite-andorinha-500ml',
    );
  });

  it('consulta St. Marche via Shopify Predictive Search em https://www.marche.com.br/search/suggest.json e extrai produtos e preços', async () => {
    let capturedUrl = '';

    const mockFetch: FetchLike = async (url) => {
      capturedUrl = String(url);
      const payload = {
        resources: {
          results: {
            products: [
              {
                id: 998877,
                title: 'Leite Integral Fazenda Bela Vista 1L',
                vendor: 'Fazenda Bela Vista',
                price: '8.49',
                compare_at_price_max: '9.29',
                available: true,
                image: '//www.marche.com.br/cdn/shop/products/leite-1l.jpg',
                url: '/products/leite-integral-1l?_pos=1',
              },
            ],
          },
        },
      };
      return {
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    };

    const res = await searchLiveRetailerApi({
      redeSlug: 'stmarche',
      query: 'Leite Integral São Paulo 1L',
      fetchFn: mockFetch,
    });

    assert.ok(
      capturedUrl.startsWith('https://www.marche.com.br/search/suggest.json?q=Leite%20Integral%20Sao%20Paulo%201L'),
      `Deve usar www.marche.com.br com query ASCII: ${capturedUrl}`,
    );
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0]?.effective_price, 8.49);
    assert.equal(res.candidates[0]?.regular_price, 9.29);
    assert.equal(res.candidates[0]?.available, true);
    assert.equal(
      res.candidates[0]?.image_url,
      'https://www.marche.com.br/cdn/shop/products/leite-1l.jpg',
    );
    assert.equal(
      res.candidates[0]?.source_url,
      'https://www.marche.com.br/products/leite-integral-1l?_pos=1',
    );
  });

  it('consulta Mambo e Natural da Terra com query ASCII segura e extrai commertialOffer VTEX', async () => {
    const seenUrls: string[] = [];
    const mockVtexFetch: FetchLike = async (url) => {
      seenUrls.push(String(url));
      const payload = [
        {
          productId: '501',
          productName: 'Pão de Forma Tradicional Pullman 480g',
          brand: 'Pullman',
          linkText: 'pao-de-forma-pullman-480g',
          categories: ['/Padaria/Pães/'],
          items: [
            {
              itemId: '5010',
              ean: '7891234567895',
              images: [{ imageUrl: 'https://mambo.vteximg.com.br/arquivos/ids/5010/pao.jpg' }],
              sellers: [
                {
                  commertialOffer: {
                    Price: 9.99,
                    ListPrice: 11.49,
                    AvailableQuantity: 20,
                  },
                },
              ],
            },
          ],
        },
      ];
      return {
        ok: true,
        status: 206,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    };

    const mamboRes = await searchLiveRetailerApi({
      redeSlug: 'mambo',
      query: 'Pão de Forma Tradicional (480g)',
      fetchFn: mockVtexFetch,
    });
    const ndtRes = await searchLiveRetailerApi({
      redeSlug: 'naturaldaterra',
      query: 'Maçã Gala Orgânica / Kg',
      fetchFn: mockVtexFetch,
    });

    assert.equal(
      seenUrls[0],
      'https://www.mambo.com.br/api/catalog_system/pub/products/search?ft=Pao%20de%20Forma%20Tradicional%20480g&_from=0&_to=4',
    );
    assert.equal(
      seenUrls[1],
      'https://www.naturaldaterra.com.br/api/catalog_system/pub/products/search?ft=Maca%20Gala%20Organica%20Kg&_from=0&_to=4',
    );
    assert.equal(mamboRes.candidates[0]?.effective_price, 9.99);
    assert.equal(mamboRes.candidates[0]?.regular_price, 11.49);
    assert.equal(ndtRes.candidates.length, 1);
  });
});

describe('Bloco 2 — Proteção contra HTTP 403 Vertex AI (aiplatform.googleapis.com) no Gemini', () => {
  it('força vertexai=false para chave Gemini API padrão mesmo se GOOGLE_GENAI_USE_VERTEXAI=true estiver no ambiente', async () => {
    resetVertexRejectedKeysForTests();
    const prevFlag = process.env.GOOGLE_GENAI_USE_VERTEXAI;
    process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';

    try {
      let observedVertexFlag: boolean | undefined;
      const result = await executeWithConfiguredGeminiClient(
        async (client) => {
          observedVertexFlag = (client as unknown as { vertexai?: boolean }).vertexai;
          return 'ok-standard';
        },
        {
          envSource: {
            GEMINI_API_KEY: 'AIzaSyTestStandardKey1234567890',
            GOOGLE_GENAI_USE_VERTEXAI: 'true',
          },
        },
      );

      assert.equal(result.configured, true);
      if (result.configured) {
        assert.equal(result.value, 'ok-standard');
        assert.equal(result.usedStandardFallback, false);
      }
      assert.equal(observedVertexFlag, false);
    } finally {
      if (prevFlag === undefined) {
        delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
      } else {
        process.env.GOOGLE_GENAI_USE_VERTEXAI = prevFlag;
      }
      resetVertexRejectedKeysForTests();
    }
  });

  it('faz fallback automático e memorizado para Gemini API padrão quando chave AQ.* recebe 403 PERMISSION_DENIED no aiplatform.googleapis.com', async () => {
    resetVertexRejectedKeysForTests();
    const envSource: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: 'AQ.Ab8RN6TestVertexExpressKey9999',
    };

    const clientModesSeen: boolean[] = [];
    const firstCall = await executeWithConfiguredGeminiClient(
      async (client) => {
        const isVertex = Boolean((client as unknown as { vertexai?: boolean }).vertexai);
        clientModesSeen.push(isVertex);
        if (isVertex) {
          throw new Error(
            'ApiError: {"error":{"code":403,"message":"Permission denied on resource project aiplatform.googleapis.com","status":"PERMISSION_DENIED"}}',
          );
        }
        return { isMatch: true };
      },
      { envSource },
    );

    assert.equal(firstCall.configured, true);
    if (firstCall.configured) {
      assert.deepEqual(firstCall.value, { isMatch: true });
      assert.equal(firstCall.usedStandardFallback, true);
    }
    assert.deepEqual(clientModesSeen, [true, false]);

    // Segunda chamada com a mesma chave AQ.* vai direto para Gemini API padrão (sem novo 403)
    const secondModesSeen: boolean[] = [];
    const secondCall = await executeWithConfiguredGeminiClient(
      async (client) => {
        secondModesSeen.push(Boolean((client as unknown as { vertexai?: boolean }).vertexai));
        return { isMatch: true };
      },
      { envSource },
    );

    assert.equal(secondCall.configured, true);
    assert.deepEqual(secondModesSeen, [false]);
    resetVertexRejectedKeysForTests();
  });
});

describe('Blocos 3 e 4 — Contrato GET /api/taxonomy/commercial-rules (rulesByKey) e POST /api/quote/taxonomy-candidates', () => {
  it('responde HTTP 200 com rulesByKey completo em /api/taxonomy/commercial-rules e POST /api/quote/taxonomy-candidates montados nos prefixos /api, /api/core e /api/v1', async () => {
    const taxonomyStore = new InMemoryTaxonomyStoreFixture([
      {
        id: 'oleos_e_azeites__azeite_de_oliva',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        produto_generico: 'Azeite de Oliva',
        product_type_label: 'Azeite de Oliva',
        categoria_macro: 'Despensa & Mercearia',
        subcategoria: 'Óleos e Azeites',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: true,
        brand_sensitivity: 'high',
        culinary_form_class: 'liquid_rtd',
        reference_price_median: 42.9,
        p25_price: 38.5,
        p75_price: 49.9,
        per_capita_daily_consumption: 0.0033,
        consumption_base_unit: 'l',
        search_aliases: ['azeite extra virgem', 'azeite portugues'],
        mapped_store_categories: {
          paodeacucar: ['Alimentos > Básico da despensa > Azeites e óleos'],
          mambo: ['Mercearia > Azeites e Óleos'],
          naturaldaterra: ['Mercearia > Azeites'],
          stmarche: ['Mercearia > Azeites'],
        },
        dimensional_profile: {
          price_basis: 'PER_VOLUME',
          unit: 'L',
          typical_net_quantity_base: 0.5,
          base_unit: 'l',
        },
      },
      {
        id: 'no_obsoleto__inativo',
        product_type_key: 'no_obsoleto__inativo',
        produto_generico: 'Item Inativo',
        product_type_label: 'Item Inativo',
        categoria_macro: 'Despensa & Mercearia',
        subcategoria: 'Outros',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: false,
      },
    ]);

    const treeStore = new InMemoryStoreTreeFixture([
      {
        id: 'paodeacucar',
        rede_slug: 'paodeacucar',
        rede_nome: 'Pão de Açúcar',
        platform: 'gpa_api',
        source_url: 'https://api.vendas.gpa.digital/pa/search/search',
        status: 'ok',
        total_paths: 120,
        total_departments: 10,
        paths: ['Alimentos > Básico da despensa > Azeites e óleos'],
        tree: [],
        error_message: null,
        last_sync_attempt_at: '2026-12-18T00:00:00.000Z',
        created_at: '2026-12-18T00:00:00.000Z',
        updated_at: '2026-12-18T00:00:00.000Z',
      },
    ]);

    const quoteStore = new InMemoryQuoteCandidatesStoreFixture({
      taxonomyNodes: [
        {
          id: 'oleos_e_azeites__azeite_de_oliva',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          product_type_label: 'Azeite de Oliva',
          categoria_macro: 'Despensa & Mercearia',
          subcategoria: 'Óleos e Azeites',
          onde_guardamos_efetivo: 'Despensa/Armário',
          active: true,
          brand_sensitivity: 'high',
          culinary_form_class: 'liquid_rtd',
          reference_price_median: 42.9,
          per_capita_daily_consumption: 0.0033,
          consumption_base_unit: 'l',
          dimensional_profile: {
            price_basis: 'PER_VOLUME',
            unit: 'L',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
        },
      ],
      catalogDocs: [
        {
          id: '5601234567890',
          ean: '5601234567890',
          nome: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
          marca: 'Andorinha',
          tamanho: '500 ml',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          store_lookup: {
            paodeacucar: {
              matched: true,
              sku: '247824',
              store_product_name: 'Azeite Andorinha 500ml',
              effective_price: 42.9,
              regular_price: 47.9,
              available: true,
              checked_at: '2026-12-18T01:00:00.000Z',
            },
          },
        },
      ],
      similarityEdges: [],
      deparaRecords: [
        {
          id: 'depara-pda-5601234567890',
          store: 'paodeacucar',
          catalog_id: '5601234567890',
          ean: '5601234567890',
          store_sku: '247824',
          receipt_alias: 'AZEITE ANDORINHA EV 500ML',
          store_category_path: 'Alimentos > Básico da despensa > Azeites e óleos',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        },
      ],
      marketOffers: [
        {
          id: 'offer-pda-5601234567890',
          store: 'paodeacucar',
          product_id: '5601234567890',
          ean: '5601234567890',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          available: true,
          effective_price: 42.9,
          regular_price: 47.9,
          discount_percent: 10.4,
          unit: 'un',
          sku: '247824',
          source_url: 'https://www.paodeacucar.com/produto/247824/azeite-andorinha-500ml',
          image_url: 'https://static.paodeacucar.com/img/uploads/1/824/247824.jpg',
          updated_at: '2026-12-18T01:00:00.000Z',
        },
      ],
    });

    const apiToken = 'test-mobile-core-token';
    const app = express();
    app.use(express.json());

    const mobileTaxRouter = createMobileTaxonomyCommercialRouter({
      apiToken,
      taxonomyStore,
      treeStore,
    });
    app.use('/api/taxonomy', mobileTaxRouter);
    app.use('/api/core/taxonomy', mobileTaxRouter);
    app.use('/api/v1/taxonomy', mobileTaxRouter);

    const quoteRouter = createQuoteRouter({
      apiToken,
      store: quoteStore,
    });
    app.use('/api/quote', quoteRouter);
    app.use('/api/core/quote', quoteRouter);
    app.use('/api/v1/quote', quoteRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1) Valida GET /api/taxonomy/commercial-rules (e alias /api/core/taxonomy/commercial-rules)
      for (const prefix of ['/api', '/api/core', '/api/v1']) {
        const rulesRes = await fetch(`${baseUrl}${prefix}/taxonomy/commercial-rules`, {
          headers: { Authorization: `Bearer ${apiToken}` },
        });
        assert.equal(rulesRes.status, 200);
        const rulesBody = (await rulesRes.json()) as {
          ok: boolean;
          total_nodes: number;
          rulesByKey: Record<string, MobileCommercialRuleEntry>;
          networks: Record<string, unknown>;
          department_map_by_network: Record<string, Record<string, string[]>>;
          taxonomy: unknown[];
        };

        assert.equal(rulesBody.ok, true);
        assert.equal(rulesBody.total_nodes, 1);
        assert.equal('no_obsoleto__inativo' in rulesBody.rulesByKey, false);

        const oliveRule = rulesBody.rulesByKey['oleos_e_azeites__azeite_de_oliva'];
        assert.ok(oliveRule, 'rulesByKey deve conter oleos_e_azeites__azeite_de_oliva');
        assert.equal(oliveRule.product_type_key, 'oleos_e_azeites__azeite_de_oliva');
        assert.equal(oliveRule.canonical_name, 'Azeite de Oliva');
        assert.deepEqual(oliveRule.search_aliases, ['azeite extra virgem', 'azeite portugues']);
        assert.ok(oliveRule.negative_keywords.includes('corporal'));
        assert.ok(oliveRule.negative_keywords.includes('kit'));
        assert.ok(oliveRule.excluded_terms.includes('corporal'));
        assert.equal(oliveRule.brand_sensitivity, 'high');
        assert.equal(oliveRule.culinary_form_class, 'liquid_rtd');
        assert.equal(oliveRule.reference_price_median, 42.9);
        assert.equal(oliveRule.dimensional_profile.typical_net_quantity_base, 0.5);
        assert.equal(oliveRule.dimensional_profile.base_unit, 'l');
        assert.equal(oliveRule.dimensional_profile.expected_price_basis, 'PER_VOLUME');
        assert.ok(rulesBody.networks.paodeacucar);
        assert.ok(rulesBody.department_map_by_network.paodeacucar);
        assert.equal(rulesBody.taxonomy.length, 1);
      }

      // 2) Valida POST /api/quote/taxonomy-candidates nos 3 prefixos (/api, /api/core, /api/v1)
      for (const prefix of ['/api', '/api/core', '/api/v1']) {
        const quoteRes = await fetch(`${baseUrl}${prefix}/quote/taxonomy-candidates`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiToken}`,
          },
          body: JSON.stringify({
            cep: '04543-011',
            items: [
              {
                product_type_key: 'oleos_e_azeites__azeite_de_oliva',
                anchor_ean: '5601234567890',
              },
            ],
          }),
        });
        assert.equal(quoteRes.status, 200);
        const quoteBody = (await quoteRes.json()) as {
          ok: boolean;
          results_by_key: Record<
            string,
            {
              resolution_status: string;
              canonical_pack_spec: { typical_net_quantity_base: number; base_unit: string };
              candidates: Array<{
                ean: string;
                store_offers: Record<string, { effective_price: number | null }>;
                depara_by_store: Record<string, { store_sku: string | null }>;
              }>;
            }
          >;
        };
        assert.equal(quoteBody.ok, true);
        const oliveCandidates = quoteBody.results_by_key['oleos_e_azeites__azeite_de_oliva'];
        assert.ok(oliveCandidates);
        assert.equal(oliveCandidates.resolution_status, 'exact');
        assert.equal(oliveCandidates.canonical_pack_spec.typical_net_quantity_base, 0.5);
        assert.equal(oliveCandidates.canonical_pack_spec.base_unit, 'l');
        assert.equal(oliveCandidates.candidates.length, 1);
        assert.equal(
          oliveCandidates.candidates[0]?.store_offers.paodeacucar?.effective_price,
          42.9,
        );
        assert.equal(
          oliveCandidates.candidates[0]?.depara_by_store.paodeacucar?.store_sku,
          '247824',
        );
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
