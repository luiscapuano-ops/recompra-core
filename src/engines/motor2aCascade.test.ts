import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { ThinkingLevel } from '@google/genai';
import {
  buildSubcategoriesByMacroMap,
  canonicalizeHomeStorageLocation,
  classifyItemToMasterTaxonomy,
  containsRetailerBreadcrumb,
  hasExplicitAlcoholFreeEvidence,
  isAlcoholFreeTaxonomyKey,
  isContaminatedCatalogTaxonomy,
  isExactOfficialCategoriaMacro,
  looksLikeRawReceiptCode,
  normalizeCanonicalAiClassificationOutput,
  OFFICIAL_STORAGE_LOCATIONS,
  resolveProductTaxonomy,
  stripHallucinatedAlcoholFreeTokens,
} from './taxonomy.ts';
import { buildCanonicalIdentitySignature } from './ingestion.ts';
import {
  classifyBatchWithMotor2ACascade,
  classifyItemWithMotor2ACascade,
} from './motor2aCascade.ts';
import {
  buildCompositeClassificationContext,
  buildCurationSystemInstruction,
  buildGeminiThinkingConfig,
  constrainAiCurationSuggestion,
  CURATION_GEMINI_DEFAULT_CONCURRENCY,
  CURATION_GEMINI_MODEL,
  isNumericOrGtinDescription,
  sanitizeCleanDisplayName,
  suggestCurationBatchWithGemini,
  suggestCurationWithGemini,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchSuggestFn,
  type CurationAiSuggestFn,
} from './curationAiSuggester.ts';
import { DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION } from '../services/promptRegistryService.ts';
import {
  classifyItemToOfficialTaxonomy,
  createOfficialTaxonomyClassificationContext,
} from '../services/orphanCatalogAbsorptionService.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import { createCoreHttpRouter } from '../functions/http.ts';
import { InMemoryIngestPurchaseStore } from '../functions/ingestPurchase.ts';

describe('Motor 2A — Arquitetura AI-First (Passo 0 Cache -> Camada 1 gemini-3.5-flash-lite -> Camada 2 Fallback Offline -> Camada 3 Curadoria)', () => {
  it('Camada 2 (Fallback determinístico offline): classifica itens limpos nas 11 macros Mobile com chave subcategoria_slug__produto_generico_slug e deixa sem match pendente vazio (sem Outros / sem curadoria.*)', () => {
    const layer1Cases: Array<{
      raw: string;
      ncm?: string;
      expectedMacro: string;
      expectedKey: string;
      expectedGeneric: string;
    }> = [
      {
        raw: 'IOGURTE NATURAL INTEGRAL 170G',
        expectedMacro: 'Frios e laticínios',
        expectedKey: 'iogurtes__iogurte',
        expectedGeneric: 'Iogurte',
      },
      {
        raw: 'GRANOLA TRADICIONAL 250G',
        expectedMacro: 'Padaria e café da manhã',
        expectedKey: 'matinais__granola',
        expectedGeneric: 'Granola',
      },
      {
        raw: 'LIMPADOR MULTIUSO VEJA 500ML',
        expectedMacro: 'Limpeza e lavanderia',
        expectedKey: 'limpadores_multiuso__limpador_multiuso',
        expectedGeneric: 'Limpador Multiuso',
      },
      {
        raw: 'VINHO TINTO CABERNET 750ML',
        expectedMacro: 'Bebidas',
        expectedKey: 'vinhos_e_espumantes__vinho_tinto',
        expectedGeneric: 'Vinho Tinto',
      },
      {
        raw: 'LEITE DESNATADO PARMALAT 1L',
        expectedMacro: 'Frios e laticínios',
        expectedKey: 'leites__leite',
        expectedGeneric: 'Leite',
      },
      {
        raw: 'CREME DE LEITE ITAMBE 200G',
        expectedMacro: 'Frios e laticínios',
        expectedKey: 'laticinios_culinarios__creme_de_leite',
        expectedGeneric: 'Creme de Leite',
      },
      {
        raw: 'QUEIJO GORGONZOLA TIROL KG',
        expectedMacro: 'Frios e laticínios',
        expectedKey: 'queijos__queijo',
        expectedGeneric: 'Queijo',
      },
      {
        raw: 'PAO DE QUEIJO FORNO DE MINAS 400G',
        expectedMacro: 'Congelados e pratos prontos',
        expectedKey: 'refeicoes_prontas_e_salgados__pao_de_queijo',
        expectedGeneric: 'Pão de Queijo',
      },
      {
        raw: 'REFRIGERANTE COCA COLA ZERO 220ML',
        expectedMacro: 'Bebidas',
        expectedKey: 'refrigerantes__refrigerante',
        expectedGeneric: 'Refrigerante',
      },
      {
        raw: 'LIMAO TAHITI KG',
        expectedMacro: 'Hortifrúti',
        expectedKey: 'frutas_citricas__limao_taiti',
        expectedGeneric: 'Limão Taiti',
      },
      {
        raw: 'DESODORANTE AEROSOL DOVE 250ML',
        expectedMacro: 'Higiene e beleza',
        expectedKey: 'desodorantes__desodorante',
        expectedGeneric: 'Desodorante',
      },
      {
        raw: 'CAMARAO CINZA LIMPO 400G',
        expectedMacro: 'Carnes, aves e pescados',
        expectedKey: 'pescados_e_frutos_do_mar__camarao',
        expectedGeneric: 'Camarão',
      },
      {
        raw: 'FARINHA DE TRIGO DONA BENTA 1KG',
        expectedMacro: 'Despensa e mercearia',
        expectedKey: 'farinhas_e_massas_secas__farinha',
        expectedGeneric: 'Farinha',
      },
      {
        raw: 'CAFE EM PO PILAO 500G',
        expectedMacro: 'Bebidas',
        expectedKey: 'cafes__cafe',
        expectedGeneric: 'Café',
      },
      {
        raw: 'HAMBURGER SADIA 672G',
        expectedMacro: 'Congelados e pratos prontos',
        expectedKey: 'refeicoes_prontas_e_salgados__hamburguer',
        expectedGeneric: 'Hambúrguer',
      },
      {
        raw: 'CHOCOLATE LACTA AO LEITE 90G',
        expectedMacro: 'Despensa e mercearia',
        expectedKey: 'chocolates_e_doces__chocolate',
        expectedGeneric: 'Chocolate',
      },
      {
        raw: 'PRODUTO IMPORTADO REF 9876',
        ncm: '22042100',
        expectedMacro: 'Bebidas',
        expectedKey: 'vinhos_e_espumantes__vinho_tinto',
        expectedGeneric: 'Vinho Tinto',
      },
    ];

    for (const c of layer1Cases) {
      const res = classifyItemToMasterTaxonomy({
        id: c.raw,
        descricao: c.raw,
        ncm: c.ncm ?? null,
      });

      assert.equal(res.resolved_definitively, true, `Camada 1 deveria resolver "${c.raw}"`);
      assert.equal(res.needs_curation, false, `Camada 1 não deveria marcar curadoria em "${c.raw}"`);
      assert.equal(res.categoria_macro, c.expectedMacro, `categoria_macro divergente em "${c.raw}"`);
      assert.equal(res.produto_generico, c.expectedGeneric, `produto_generico divergente em "${c.raw}"`);
      assert.equal(res.product_type_label, res.produto_generico, `label === generic em "${c.raw}"`);
      assert.equal(res.product_type_key, c.expectedKey, `product_type_key divergente em "${c.raw}"`);
      assert.equal(res.product_type_key.includes('__'), true);
      assert.equal(res.product_type_key.startsWith('curadoria.'), false);
      assert.equal(res.product_type_key.startsWith('outros.'), false);
      assert.notEqual(res.onde_guardamos_efetivo, 'Outro');
      assert.notEqual(res.onde_guardamos_efetivo, '');
    }

    // Regra estrita da Camada 1: item sem sinal semântico/NCM fica pendente vazio (NUNCA Outros / curadoria.*)
    const unresolved = classifyItemToMasterTaxonomy({
      id: 'item_x99',
      descricao: 'PRODUTO CODIGO ZZZ 9988',
    });
    assert.equal(unresolved.resolved_definitively, false);
    assert.equal(unresolved.needs_curation, true);
    assert.equal(unresolved.categoria_macro, '');
    assert.equal(unresolved.subcategoria, '');
    assert.equal(unresolved.produto_generico, '');
    assert.equal(unresolved.product_type_key, '');
    assert.equal(unresolved.onde_guardamos_efetivo, '');
  });

  it('AI-First: envia itens diretamente ao gemini-3.5-flash-lite (Camada 1) evitando falsos positivos/genéricos, aciona Fallback determinístico (Camada 2) só em falha da IA e usa Camada 3 se ambos não fecharem', async () => {
    assert.deepEqual(buildGeminiThinkingConfig(CURATION_GEMINI_MODEL), {
      thinkingLevel: ThinkingLevel.MINIMAL,
    });

    const aiReceived: Array<{ id: string; descricao: string | null | undefined }> = [];
    const mockAi: CurationAiSuggestFn = async (input) => {
      aiReceived.push({ id: input.id, descricao: input.descricao });
      if (input.id === 'item_biscoito_arroz') {
        return {
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Biscoitos e Snacks',
          produto_generico: 'Biscoito de Arroz',
          product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
          product_type_label: 'Biscoito de Arroz',
          onde_guardamos_efetivo: 'Despensa',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (input.id === 'item_pera') {
        return {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Pera',
          product_type_key: 'frutas__pera',
          product_type_label: 'Pera',
          onde_guardamos_efetivo: 'Fruteira',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (input.id === 'item_kiwi') {
        return {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Kiwi',
          product_type_key: 'frutas__kiwi',
          product_type_label: 'Kiwi',
          onde_guardamos_efetivo: 'Fruteira',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (input.id === 'item_ketchup') {
        return {
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Molhos e Temperos',
          produto_generico: 'Ketchup',
          product_type_key: 'molhos_e_temperos__ketchup',
          product_type_label: 'Ketchup',
          onde_guardamos_efetivo: 'Despensa',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (input.id === 'item_glued_fiscal') {
        return {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Leites',
          produto_generico: 'Leite',
          product_type_key: 'leites__leite',
          product_type_label: 'Leite',
          onde_guardamos_efetivo: 'Despensa',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (input.id === 'item_ai_pendente') {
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
      }
      throw new Error('GEMINI_RATE_LIMIT_429');
    };

    const batch = await classifyBatchWithMotor2ACascade(
      [
        { id: 'item_biscoito_arroz', descricao: 'BISCOITO DE ARROZ INTEGRAL CAMIL 150G' },
        { id: 'item_pera', descricao: 'PERA WILLIAMS IMPORTADA KG' },
        { id: 'item_kiwi', descricao: 'KIWI VERDE KG' },
        { id: 'item_ketchup', descricao: 'KETCHUP HEINZ TRADICIONAL 397G' },
        { id: 'item_glued_fiscal', descricao: 'LEITELVPARMALAT1LDESNATADO' },
        { id: 'item_leite_fallback_l2', descricao: 'LEITE INTEGRAL PARMALAT 1L' },
        { id: 'item_ai_pendente', descricao: 'CODIGO AMBIGUO 4433' },
        { id: 'item_ai_erro_l3', descricao: 'ITEM DESCONHECIDO XYZ 777' },
      ],
      {
        aiSuggester: mockAi,
        concurrency: 2,
      },
    );

    // Todos os itens vão primeiro para a Camada 1 (IA gemini-3.5-flash-lite)
    assert.equal(aiReceived.length, 8);

    // Itens 0..3: nomes específicos preservados pela IA (sem falso positivo "Arroz" nem genéricos "Fruta Fresca"/"Condimento")
    assert.equal(batch[0]?.result.layer, 'layer1_gemini_ai');
    assert.equal(batch[0]?.result.produto_generico, 'Biscoito de Arroz');
    assert.equal(batch[0]?.result.product_type_key, 'biscoitos_e_snacks__biscoito_de_arroz');

    assert.equal(batch[1]?.result.layer, 'layer1_gemini_ai');
    assert.equal(batch[1]?.result.produto_generico, 'Pera');
    assert.equal(batch[1]?.result.product_type_key, 'frutas__pera');

    assert.equal(batch[2]?.result.layer, 'layer1_gemini_ai');
    assert.equal(batch[2]?.result.produto_generico, 'Kiwi');
    assert.equal(batch[2]?.result.product_type_key, 'frutas__kiwi');

    assert.equal(batch[3]?.result.layer, 'layer1_gemini_ai');
    assert.equal(batch[3]?.result.produto_generico, 'Ketchup');
    assert.equal(batch[3]?.result.product_type_key, 'molhos_e_temperos__ketchup');

    // Item 4: string fiscal colada NÃO foi fatiada; foi enviada intacta ao Gemini (Camada 1)
    const gluedCall = aiReceived.find((c) => c.id === 'item_glued_fiscal');
    assert.equal(gluedCall?.descricao, 'LEITELVPARMALAT1LDESNATADO');
    assert.equal(batch[4]?.result.layer, 'layer1_gemini_ai');
    assert.equal(batch[4]?.result.product_type_key, 'leites__leite');
    assert.equal(batch[4]?.result.needs_curation, false);

    // Item 5: Gemini lançou 429 -> sem regras legadas de palavras-chave, vai direto para Camada 3 (Curadoria)
    assert.equal(batch[5]?.result.layer, 'layer3_human_curation');
    assert.equal(batch[5]?.result.resolved, false);
    assert.equal(batch[5]?.result.needs_curation, true);
    assert.equal(batch[5]?.result.categoria_macro, '');
    assert.equal(batch[5]?.result.product_type_key, '');
    assert.equal(batch[5]?.result.ai_error, 'GEMINI_RATE_LIMIT_429');

    // Item 6: IA respondeu vazio -> Camada 3 pendente vazio (NUNCA Outros / curadoria.*)
    assert.equal(batch[6]?.result.layer, 'layer3_human_curation');
    assert.equal(batch[6]?.result.needs_curation, true);
    assert.equal(batch[6]?.result.categoria_macro, '');
    assert.equal(batch[6]?.result.product_type_key, '');

    // Item 7: IA lançou 429 -> Camada 3 vazia preservando erro real da IA
    assert.equal(batch[7]?.result.layer, 'layer3_human_curation');
    assert.equal(batch[7]?.result.needs_curation, true);
    assert.equal(batch[7]?.result.categoria_macro, '');
    assert.equal(batch[7]?.result.product_type_key, '');
    assert.equal(batch[7]?.result.ai_error, 'GEMINI_RATE_LIMIT_429');

    // Chamada unitária direta (Camada 1 IA)
    const single = await classifyItemWithMotor2ACascade(
      { id: 'item_biscoito_arroz', descricao: 'BISCOITO DE ARROZ INTEGRAL CAMIL 150G' },
      { aiSuggester: mockAi },
    );
    assert.equal(single.layer, 'layer1_gemini_ai');
    assert.equal(single.product_type_key, 'biscoitos_e_snacks__biscoito_de_arroz');
  });

  it('Prioriza descrição comercial do global_products_catalog quando EAN já está cadastrado, chama Gemini apenas sem match e preserva manual_override: true', async () => {
    const aiCalledDescriptions: string[] = [];

    const dbStore = new Map<string, Map<string, Record<string, unknown> & { id: string }>>([
      [
        'global_products_catalog',
        new Map([
          [
            'doc_l1_leite',
            {
              id: 'doc_l1_leite',
              descricao: 'LEITE DESNATADO PARMALAT 1L',
              categoria_macro: 'Outros',
              subcategoria: 'Curadoria Pendente',
              product_type_key: 'curadoria.leite_desnatado',
              manual_override: false,
            },
          ],
          [
            'doc_l2_kombucha',
            {
              id: 'doc_l2_kombucha',
              descricao: 'TAOO ORGANICA BOTANICAL 350ML',
              categoria_macro: '',
              manual_override: false,
            },
          ],
          [
            'doc_l3_criptico',
            {
              id: 'doc_l3_criptico',
              descricao: 'ITEM CODIGO DESCONHECIDO 999',
              categoria_macro: '',
              manual_override: false,
            },
          ],
          [
            'doc_manual_locked',
            {
              id: 'doc_manual_locked',
              descricao: 'TAOO ORGANICA BOTANICAL 350ML',
              categoria_macro: 'Bebidas',
              subcategoria: 'Sucos e Néctares',
              produto_generico: 'Bebida Artesanal',
              product_type_key: 'sucos_e_nectares__bebida_artesanal',
              product_type_label: 'Bebida Artesanal',
              onde_guardamos_efetivo: 'Geladeira',
              manual_override: true,
              needs_curation: true,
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

    const mockAiSuggester: CurationAiSuggestFn = async (input) => {
      aiCalledDescriptions.push(String(input.descricao ?? ''));
      if ((input.descricao ?? '').includes('LEITE')) {
        // Simula falha transitória da IA para validar queda controlada na Camada 2 (Fallback determinístico)
        throw new Error('GEMINI_503_UNAVAILABLE');
      }
      if ((input.descricao ?? '').includes('TAOO')) {
        return {
          categoria_macro: 'Bebidas',
          subcategoria: 'Chás Prontos',
          produto_generico: 'Kombucha',
          product_type_key: 'chas_prontos__kombucha',
          product_type_label: 'Kombucha',
          onde_guardamos_efetivo: 'Geladeira',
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
    };

    // EAN 7891000100103 já cadastrado no catálogo com descrição comercial limpa -> deve ser priorizado sem chamar Gemini!
    const ingestStore = new InMemoryIngestPurchaseStore({
      globalCatalog: {
        '7891000100103': {
          id: '7891000100103',
          ean: '7891000100103',
          display_name: 'Granola Tradicional Mãe Terra 250g',
          gpc: 'Mambo > Padaria e café da manhã > Matinais',
          categoria_macro: 'Padaria e café da manhã',
          subcategoria: 'Matinais',
          produto_generico: 'Granola',
          product_type_key: 'matinais__granola',
          product_type_label: 'Granola',
          onde_guardamos_efetivo: 'Despensa',
          manual_override: false,
        },
      },
      purchasesByUser: {
        uid_cascata_1: {
          compra_cascata_1: {
            data_emissao: '2026-11-29T12:00:00.000Z',
            estabelecimento: 'St Marche',
            itens: [
              // Item 0: descrição críptica no cupom, mas EAN já existe no catálogo -> usa descrição comercial do catálogo SEM chamar Gemini
              {
                descricaoOriginal: 'GRANMAETERRA250G',
                ean: '7891000100103',
                quantidade: 1,
                valorUnitario: 14.9,
              },
              // Item 1: sem catálogo -> envia descrição original intacta ao Gemini
              {
                descricaoOriginal: 'TAOO ORGANICA BOTANICAL 350ML',
                quantidade: 2,
                valorUnitario: 11.9,
              },
              // Item 2: sem catálogo e IA não resolve -> fica pendente vazio (sem Outros / curadoria.*)
              {
                descricaoOriginal: 'ITEM CODIGO DESCONHECIDO 999',
                quantidade: 1,
                valorUnitario: 5.0,
              },
            ],
          },
        },
      },
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-cascata-test',
        curationAiSuggester: mockAiSuggester,
      }),
    );
    app.use(
      '/api/v1',
      createCoreHttpRouter({
        getIngestPurchaseStore: () => ingestStore,
        apiToken: 'token-cascata-test',
        curationAiSuggester: mockAiSuggester,
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: 'Bearer token-cascata-test',
        'content-type': 'application/json',
      };

      // 1) POST /api/admin/curation/auto-classify
      const autoRes = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ source: 'global_products_catalog', dry_run: false, limit: 50 }),
      });
      assert.equal(autoRes.status, 200);
      const autoBody = (await autoRes.json()) as {
        ok: boolean;
        summary: {
          classified_count: number;
          ai_classified_count: number;
          deterministic_fallback_count: number;
          manual_curation_count: number;
          skipped_manual_override: number;
        };
      };

      assert.equal(autoBody.ok, true);
      assert.equal(autoBody.summary.ai_classified_count, 1);
      assert.equal(autoBody.summary.deterministic_fallback_count, 0);
      assert.equal(autoBody.summary.manual_curation_count, 2);
      assert.equal(autoBody.summary.classified_count, 1);
      assert.equal(autoBody.summary.skipped_manual_override, 1);

      const savedFailedAi = dbStore.get('global_products_catalog')?.get('doc_l1_leite');
      assert.equal(savedFailedAi?.categoria_macro, '');
      assert.equal(savedFailedAi?.product_type_key, '');
      assert.equal(savedFailedAi?.classification_layer, 'layer3_human_curation');
      assert.equal(savedFailedAi?.needs_curation, true);
      assert.equal(savedFailedAi?.manual_override, false);

      const savedAi = dbStore.get('global_products_catalog')?.get('doc_l2_kombucha');
      assert.equal(savedAi?.categoria_macro, 'Bebidas');
      assert.equal(savedAi?.subcategoria, 'Chás Prontos');
      assert.equal(savedAi?.product_type_key, 'chas_prontos__kombucha');
      assert.equal(savedAi?.needs_curation, false);
      assert.equal(savedAi?.classification_layer, 'layer1_gemini_ai');

      const savedL3 = dbStore.get('global_products_catalog')?.get('doc_l3_criptico');
      assert.equal(savedL3?.categoria_macro, '');
      assert.equal(savedL3?.product_type_key, '');
      assert.equal(savedL3?.needs_curation, true);

      const locked = dbStore.get('global_products_catalog')?.get('doc_manual_locked');
      assert.equal(locked?.product_type_key, 'sucos_e_nectares__bebida_artesanal');
      assert.equal(locked?.manual_override, true);

      // Limpa registro de chamadas à IA antes do teste de ingest-purchase
      aiCalledDescriptions.length = 0;

      // 2) POST /api/v1/ingest-purchase priorizando Passo 0 (catálogo por EAN) e Camada 1 IA nos novos
      const ingestRes = await fetch(`${baseUrl}/api/v1/ingest-purchase`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ uid: 'uid_cascata_1', compraId: 'compra_cascata_1', source: 'nfce' }),
      });
      assert.equal(ingestRes.status, 200);
      const ingestBody = (await ingestRes.json()) as {
        ok: boolean;
        classifiedItemsCount: number;
        pendingCurationCount: number;
      };
      assert.equal(ingestBody.ok, true);
      assert.equal(ingestBody.classifiedItemsCount, 3);
      assert.equal(ingestBody.pendingCurationCount, 1);

      // Passo 0: EAN cadastrado no catálogo NÃO chamou o Gemini
      assert.equal(
        aiCalledDescriptions.some((d) => d.includes('GRANMAETERRA') || d.includes('Granola')),
        false,
      );
      // Item novo sem catálogo enviou descrição original intacta ao Gemini (Camada 1)
      assert.equal(aiCalledDescriptions.includes('TAOO ORGANICA BOTANICAL 350ML'), true);

      const updatedPurchase = await ingestStore.getUserPurchase('uid_cascata_1', 'compra_cascata_1');
      const items = (updatedPurchase?.itens as Array<Record<string, unknown>>) ?? [];
      assert.equal(items[0]?.categoria_macro, 'Padaria e café da manhã');
      assert.equal(items[0]?.subcategoria, 'Matinais');
      assert.equal(items[0]?.produto_generico, 'Granola');
      assert.equal(items[0]?.product_type_key, 'matinais__granola');
      assert.equal(items[0]?.gpc, 'Mambo > Padaria e café da manhã > Matinais');
      assert.equal(items[0]?.needs_curation, false);

      assert.equal(items[1]?.product_type_key, 'chas_prontos__kombucha');
      assert.equal(items[1]?.classification_layer, 'layer1_gemini_ai');
      assert.equal(items[1]?.needs_curation, false);

      assert.equal(items[2]?.categoria_macro, '');
      assert.equal(items[2]?.product_type_key, '');
      assert.equal(items[2]?.classification_layer, 'layer3_human_curation');
      assert.equal(items[2]?.needs_curation, true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('isola trilhas de varejista (Mambo >, Pão de Açúcar >) no GPC, iguala product_type_label a produto_generico e converge marcas/sabores/tamanhos', () => {
    // 1) GPC com trilha de varejista serve APENAS como sinal semântico interno e nunca vaza
    const fromMamboGpc = resolveProductTaxonomy({
      item: { descricao_raw: 'ITEM CODIGO 112233' },
      catalog_reference: {
        source: 'gpc',
        gpc_label: 'Mambo > Frios e laticínios > Iogurtes > Iogurte Natural',
      },
    });
    assert.equal(fromMamboGpc.taxonomy.categoria_macro, 'Frios e laticínios');
    assert.equal(fromMamboGpc.taxonomy.produto_generico, 'Iogurte');
    assert.equal(fromMamboGpc.taxonomy.product_type_label, 'Iogurte');
    assert.equal(fromMamboGpc.taxonomy.product_type_key, 'iogurtes__iogurte');
    assert.equal(containsRetailerBreadcrumb(fromMamboGpc.taxonomy.produto_generico), false);
    assert.equal(fromMamboGpc.taxonomy.product_type_key.includes('mambo'), false);

    // 2) Breadcrumb sem match semântico fica pendente vazio (JAMAIS vira Outros ou outros.mambo_*)
    const unknownMamboGpc = classifyItemToMasterTaxonomy({
      id: 'item_mambo_unk',
      descricao: 'PRODUTO CODIGO ZZZ 4455',
      gpc: 'Mambo > Departamento Especial > Importados Exclusivos',
    });
    assert.equal(unknownMamboGpc.needs_curation, true);
    assert.equal(unknownMamboGpc.categoria_macro, '');
    assert.equal(unknownMamboGpc.produto_generico, '');
    assert.equal(unknownMamboGpc.product_type_key, '');

    // 3) Catálogo contaminado existente com "Pão de Açúcar > ..." é rejeitado e resolvido pelo núcleo semântico
    const contaminatedCatalogRef = resolveProductTaxonomy({
      item: { descricao_raw: 'DETERGENTE YPE NEUTRO 500ML' },
      catalog_reference: {
        source: 'catalog',
        categoria_macro: 'Outros',
        produto_generico: 'Pão de Açúcar > Limpeza > Detergentes',
        product_type_label: 'Pão de Açúcar > Limpeza > Detergentes',
        product_type_key: 'outros.pao_de_acucar_limpeza_detergentes',
      },
    });
    assert.equal(contaminatedCatalogRef.taxonomy.categoria_macro, 'Limpeza e lavanderia');
    assert.equal(contaminatedCatalogRef.taxonomy.produto_generico, 'Detergente');
    assert.equal(contaminatedCatalogRef.taxonomy.product_type_label, 'Detergente');
    assert.equal(contaminatedCatalogRef.taxonomy.product_type_key, 'lava_loucas__detergente');

    // 4) Convergência canônica entre marcas, sabores e tamanhos no contrato Mobile
    const convergenceGroups: Array<{
      variants: string[];
      expectedGeneric: string;
      expectedKey: string;
    }> = [
      {
        variants: [
          'IOGURTE GREGO VIGOR MORANGO 100G',
          'IOGURTE DANONE NATURAL INTEGRAL 170G',
          'ATILATTE IOGURTE DESNATADO 500G',
        ],
        expectedGeneric: 'Iogurte',
        expectedKey: 'iogurtes__iogurte',
      },
      {
        variants: [
          'LEITE DESNATADO PARMALAT 1L',
          'LEITE INTEGRAL PIRACANJUBA 1L',
          'LEITE UHT SEMI DESNATADO ITALAC 1000ML',
        ],
        expectedGeneric: 'Leite',
        expectedKey: 'leites__leite',
      },
      {
        variants: [
          'QUEIJO PARMESAO RALADO VIGOR 50G',
          'QUEIJO PARMESAO FAIXA AZUL CUNHA 200G',
          'PARMESAO RALADO PRESIDENT 100G',
        ],
        expectedGeneric: 'Queijo Parmesão',
        expectedKey: 'queijos__queijo_parmesao',
      },
      {
        variants: [
          'CREME DE RICOTA TIROLEZ 200G',
          'CREME DE RICOTA LIGHT VERDE CAMPO 180G',
        ],
        expectedGeneric: 'Creme de Ricota',
        expectedKey: 'queijos_cremosos__creme_de_ricota',
      },
      {
        variants: [
          'YOPRO BEBIDA PROTEICA CHOCOLATE 250ML 18G PROT',
          'PIRACANJUBA PRO WHEY BAUNILHA 250ML 23G PROTEINAS',
        ],
        expectedGeneric: 'Bebida Proteica',
        expectedKey: 'bebidas_proteicas__bebida_proteica',
      },
      {
        variants: [
          'CERVEJA HEINEKEN LONG NECK 330ML',
          'CERVEJA STELLA ARTOIS LATA 350ML',
        ],
        expectedGeneric: 'Cerveja Lager / Puro Malte',
        expectedKey: 'cervejas__cerveja_lager_puro_malte',
      },
      {
        variants: [
          'DETERGENTE LIQUIDO YPE LIMAO 500ML',
          'LAVA LOUCAS LIMPOL NEUTRO 500ML',
        ],
        expectedGeneric: 'Detergente',
        expectedKey: 'lava_loucas__detergente',
      },
    ];

    for (const group of convergenceGroups) {
      for (const variant of group.variants) {
        const res = classifyItemToMasterTaxonomy({ id: variant, descricao: variant });
        assert.equal(res.produto_generico, group.expectedGeneric, `produto_generico em "${variant}"`);
        assert.equal(res.product_type_label, res.produto_generico, `label === generic em "${variant}"`);
        assert.equal(res.product_type_key, group.expectedKey, `product_type_key em "${variant}"`);
      }
    }

    // 5) Convergência de identidade canônica por EAN GS1 válido
    const idA = buildCanonicalIdentitySignature({
      ean: '7891000100103',
      rawDescription: 'LEITE CONDENSADO MOCA 395G',
    });
    const idB = buildCanonicalIdentitySignature({
      gtin: '7891000100103',
      rawDescription: 'LEITE CONDENSADO MOCA LATA 395G',
    });
    assert.equal(idA.canonicalEan, '7891000100103');
    assert.equal(idA.identityKey, idB.identityKey);
  });

  it('saneia automaticamente global_products_catalog contaminado (>, outros.mambo_, Outros, chaves legadas), converge mesmo EAN e respeita dry_run e manual_override', async () => {
    const validEan = '7891000100103';
    const dbStore = new Map<string, Map<string, Record<string, unknown> & { id: string }>>([
      [
        'global_products_catalog',
        new Map([
          [
            'doc_mambo_iogurte',
            {
              id: 'doc_mambo_iogurte',
              descricao: 'IOGURTE GREGO VIGOR TRADICIONAL 100G',
              gpc: 'Mambo > Frios e laticínios > Iogurtes',
              categoria_macro: 'Outros',
              subcategoria: 'Mambo > Laticínios',
              produto_generico: 'Mambo > Laticínios > Iogurtes',
              product_type_key: 'outros.mambo_laticinios_iogurtes',
              product_type_label: 'Mambo > Laticínios > Iogurtes',
              comodo: 'Outro',
              manual_override: false,
            },
          ],
          [
            'doc_pda_parmesao',
            {
              id: 'doc_pda_parmesao',
              descricao: 'QUEIJO PARMESAO RALADO PRESIDENT 100G',
              gpc: 'Pão de Açúcar > Queijos > Parmesão',
              categoria_macro: 'Outros',
              subcategoria: 'Diversos',
              produto_generico: 'Pão de Açúcar > Queijos > Parmesão',
              product_type_key: 'outros.pao_de_acucar_queijos',
              product_type_label: 'Pão de Açúcar > Queijos > Parmesão',
              comodo: 'Outro',
              manual_override: false,
            },
          ],
          [
            'doc_ean_clean',
            {
              id: 'doc_ean_clean',
              ean: validEan,
              descricao: 'LEITE CONDENSADO MOCA 395G',
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Cremes e Manteigas',
              produto_generico: 'Leite Condensado',
              product_type_key: 'cremes_e_manteigas__leite_condensado',
              product_type_label: 'Leite Condensado',
              comodo: 'Despensa',
              manual_override: false,
            },
          ],
          [
            'doc_ean_contaminated_dup',
            {
              id: 'doc_ean_contaminated_dup',
              ean: validEan,
              descricao: 'LEITE CONDENSADO MOCA LATA 395G',
              categoria_macro: 'Outros',
              subcategoria: 'Mambo > Mercearia',
              produto_generico: 'Mambo > Mercearia > Doces',
              product_type_key: 'outros.mambo_mercearia_doces',
              product_type_label: 'Mambo > Mercearia > Doces',
              comodo: 'Outro',
              manual_override: false,
            },
          ],
          [
            'doc_manual_override_untouched',
            {
              id: 'doc_manual_override_untouched',
              descricao: 'ITEM CURADO ESPECIAL',
              categoria_macro: 'Despensa e mercearia',
              subcategoria: 'Conservas',
              produto_generico: 'Item Curado',
              product_type_key: 'conservas__item_curado',
              product_type_label: 'Item Curado',
              comodo: 'Despensa',
              manual_override: true,
            },
          ],
        ]),
      ],
    ]);

    assert.equal(
      isContaminatedCatalogTaxonomy(dbStore.get('global_products_catalog')!.get('doc_mambo_iogurte')!)
        .contaminated,
      true,
    );
    assert.equal(
      isContaminatedCatalogTaxonomy(dbStore.get('global_products_catalog')!.get('doc_ean_clean')!)
        .contaminated,
      false,
    );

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

    const mockSanitizationAi: CurationAiSuggestFn = async (input) => {
      const desc = String(input.descricao ?? '').toUpperCase();
      if (desc.includes('IOGURTE')) {
        return {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          produto_generico: 'Iogurte',
          product_type_key: 'iogurtes__iogurte',
          product_type_label: 'Iogurte',
          onde_guardamos_efetivo: 'Geladeira',
          model: CURATION_GEMINI_MODEL,
          source: 'gemini',
        };
      }
      if (desc.includes('PARMESAO') || desc.includes('QUEIJO')) {
        return {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Queijos',
          produto_generico: 'Queijo Parmesão',
          product_type_key: 'queijos__queijo_parmesao',
          product_type_label: 'Queijo Parmesão',
          onde_guardamos_efetivo: 'Geladeira',
          model: CURATION_GEMINI_MODEL,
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
        model: CURATION_GEMINI_MODEL,
        source: 'gemini',
      };
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter: mockAdapter,
        apiToken: 'token-saneamento-teste',
        curationAiSuggester: mockSanitizationAi,
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const headers = {
        Authorization: 'Bearer token-saneamento-teste',
        'content-type': 'application/json',
      };

      // 1) dry_run: true detecta contaminação e reporta saneamento SEM gravar no banco
      const dryRes = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'global_products_catalog',
          dry_run: true,
          use_ai_fallback: true,
          limit: 50,
        }),
      });
      assert.equal(dryRes.status, 200);
      const dryBody = (await dryRes.json()) as {
        ok: boolean;
        summary: {
          sanitized_contaminated_count: number;
          ean_converged_count: number;
          skipped_manual_override: number;
          skipped_already_complete: number;
        };
      };
      assert.equal(dryBody.ok, true);
      assert.equal(dryBody.summary.sanitized_contaminated_count, 3);
      assert.equal(dryBody.summary.ean_converged_count, 1);
      assert.equal(dryBody.summary.skipped_manual_override, 1);
      assert.equal(dryBody.summary.skipped_already_complete, 1);

      // Garante zero escrita em dry_run
      assert.equal(
        dbStore.get('global_products_catalog')?.get('doc_mambo_iogurte')?.product_type_key,
        'outros.mambo_laticinios_iogurtes',
      );

      // 2) Execução real saneia os contaminados, converge EAN e preserva manual_override: true e gpc isolado
      const liveRes = await fetch(`${baseUrl}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'global_products_catalog',
          dry_run: false,
          use_ai_fallback: true,
          limit: 50,
        }),
      });
      assert.equal(liveRes.status, 200);

      const mamboAfter = dbStore.get('global_products_catalog')?.get('doc_mambo_iogurte');
      assert.equal(mamboAfter?.categoria_macro, 'Frios e laticínios');
      assert.equal(mamboAfter?.produto_generico, 'Iogurte');
      assert.equal(mamboAfter?.product_type_label, 'Iogurte');
      assert.equal(mamboAfter?.product_type_key, 'iogurtes__iogurte');
      assert.equal(mamboAfter?.gpc, 'Mambo > Frios e laticínios > Iogurtes');
      assert.equal(mamboAfter?.comodo, 'Geladeira');
      assert.equal(mamboAfter?.needs_curation, false);

      const pdaAfter = dbStore.get('global_products_catalog')?.get('doc_pda_parmesao');
      assert.equal(pdaAfter?.categoria_macro, 'Frios e laticínios');
      assert.equal(pdaAfter?.produto_generico, 'Queijo Parmesão');
      assert.equal(pdaAfter?.product_type_label, 'Queijo Parmesão');
      assert.equal(pdaAfter?.product_type_key, 'queijos__queijo_parmesao');
      assert.equal(pdaAfter?.comodo, 'Geladeira');

      const dupEanAfter = dbStore.get('global_products_catalog')?.get('doc_ean_contaminated_dup');
      assert.equal(dupEanAfter?.categoria_macro, 'Frios e laticínios');
      assert.equal(dupEanAfter?.produto_generico, 'Leite Condensado');
      assert.equal(dupEanAfter?.product_type_label, 'Leite Condensado');
      assert.equal(dupEanAfter?.product_type_key, 'cremes_e_manteigas__leite_condensado');
      assert.equal(dupEanAfter?.canonical_identity_key, `ean:${validEan}`);

      const manualLocked = dbStore.get('global_products_catalog')?.get('doc_manual_override_untouched');
      assert.equal(manualLocked?.product_type_key, 'conservas__item_curado');
      assert.equal(manualLocked?.manual_override, true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('nunca marca registros legados/sujos como completos (Hortifruti sem acento, alimentos.*, código de cupom bruto) e suporta scope pending vs all preservando manual_override e gpc', async () => {
    // 1) Validador estrutural estrito
    assert.equal(isExactOfficialCategoriaMacro('Hortifrúti'), true);
    assert.equal(isExactOfficialCategoriaMacro('Hortifruti'), false);
    assert.equal(isExactOfficialCategoriaMacro('Alimentos'), false);
    assert.equal(isExactOfficialCategoriaMacro('Outros'), false);

    assert.equal(looksLikeRawReceiptCode('LEITELVPARMALAT1L'), true);
    assert.equal(looksLikeRawReceiptCode('CR LTE ITAMB 200G'), true);
    assert.equal(looksLikeRawReceiptCode('7891000100103'), true);
    assert.equal(looksLikeRawReceiptCode('Leite UHT'), false);
    assert.equal(looksLikeRawReceiptCode('Iogurte'), false);

    // Hortifruti sem acento deve ser marcado como inválido/pendente
    const accentlessMacroCheck = isContaminatedCatalogTaxonomy({
      descricao: 'Banana Prata KG',
      categoria_macro: 'Hortifruti',
      subcategoria: 'Frutas',
      produto_generico: 'Banana',
      product_type_key: 'frutas__banana',
      product_type_label: 'Banana',
      comodo: 'Fruteira',
    });
    assert.equal(accentlessMacroCheck.contaminated, true);
    assert.equal(accentlessMacroCheck.reasons.includes('legacy_categoria_macro'), true);

    // Chave legada com ponto (alimentos.*) e macro legada (Alimentos)
    const legacyDotKeyCheck = isContaminatedCatalogTaxonomy({
      descricao: 'Arroz Branco Tio João 1kg',
      categoria_macro: 'Alimentos',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Arroz',
      product_type_key: 'alimentos.arroz',
      product_type_label: 'Arroz',
      comodo: 'Despensa',
    });
    assert.equal(legacyDotKeyCheck.contaminated, true);
    assert.equal(legacyDotKeyCheck.reasons.includes('legacy_product_type_key_format'), true);
    assert.equal(legacyDotKeyCheck.reasons.includes('legacy_categoria_macro'), true);

    // product_type_label igual a código de cupom bruto
    const rawCodeLabelCheck = isContaminatedCatalogTaxonomy({
      descricao: 'CR LTE ITAMB 200G',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Laticínios Culinários',
      produto_generico: 'CR LTE ITAMB 200G',
      product_type_key: 'laticinios_culinarios__creme_de_leite',
      product_type_label: 'CR LTE ITAMB 200G',
      comodo: 'Despensa',
    });
    assert.equal(rawCodeLabelCheck.contaminated, true);
    assert.equal(rawCodeLabelCheck.reasons.includes('raw_receipt_code_in_product_type_label'), true);

    // 2) Teste ponta a ponta de POST /api/admin/curation/auto-classify com scope='pending' vs scope='all'
    const catalog = new Map<string, Record<string, unknown>>([
      [
        'doc_hortifruti_sem_acento',
        {
          id: 'doc_hortifruti_sem_acento',
          descricao: 'Banana Prata KG',
          gpc: 'Mambo > Hortifruti > Frutas',
          categoria_macro: 'Hortifruti',
          subcategoria: 'Frutas',
          produto_generico: 'Banana',
          product_type_key: 'frutas__banana',
          product_type_label: 'Banana',
          comodo: 'Fruteira',
          manual_override: false,
        },
      ],
      [
        'doc_legacy_dot_key',
        {
          id: 'doc_legacy_dot_key',
          descricao: 'Arroz Branco Tio João 1kg',
          gpc: 'Pão de Açúcar > Mercearia > Arroz',
          categoria_macro: 'Alimentos',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Arroz',
          product_type_key: 'alimentos.arroz',
          product_type_label: 'Arroz',
          comodo: 'Despensa',
          manual_override: false,
        },
      ],
      [
        'doc_raw_receipt_label',
        {
          id: 'doc_raw_receipt_label',
          descricao: 'CR LTE ITAMB 200G',
          gpc: 'Carrefour > Laticínios',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios Culinários',
          produto_generico: 'CR LTE ITAMB 200G',
          product_type_key: 'laticinios_culinarios__creme_de_leite',
          product_type_label: 'CR LTE ITAMB 200G',
          comodo: 'Despensa',
          manual_override: false,
        },
      ],
      [
        'doc_already_clean',
        {
          id: 'doc_already_clean',
          descricao: 'Iogurte Natural Integral 170g',
          gpc: 'Mambo > Frios e laticínios > Iogurtes',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          produto_generico: 'Iogurte',
          product_type_key: 'iogurtes__iogurte',
          product_type_label: 'Iogurte',
          comodo: 'Geladeira',
          manual_override: false,
          needs_curation: false,
        },
      ],
      [
        'doc_sovereign_override',
        {
          id: 'doc_sovereign_override',
          descricao: 'Azeite Especial Curado 500ml',
          gpc: 'Mambo > Mercearia > Azeites',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Óleos e Azeites',
          produto_generico: 'Azeite Curado',
          product_type_key: 'oleos_e_azeites__azeite_curado',
          product_type_label: 'Azeite Curado',
          comodo: 'Despensa',
          manual_override: true,
          needs_curation: false,
        },
      ],
    ]);

    const adapter: AdminOperationsAdapter = {
      async listCollectionDocs(colPath) {
        if (colPath !== 'global_products_catalog') return [];
        return Array.from(catalog.entries()).map(([id, data]) => ({ ...data, id }));
      },
      async getCollectionDoc(colPath, docId) {
        if (colPath !== 'global_products_catalog') return null;
        const found = catalog.get(docId);
        return found ? { ...found, id: docId } : null;
      },
      async mergeDocumentInTransaction(colPath, docId, computePatch) {
        if (colPath !== 'global_products_catalog') return { id: docId };
        const existing = catalog.get(docId) ?? null;
        const patch = computePatch(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        catalog.set(docId, merged);
        return merged;
      },
    };

    const mockAi: CurationAiSuggestFn = async (input) => {
      const desc = (input.descricao ?? '').toUpperCase();
      if (desc.includes('BANANA')) {
        return {
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          produto_generico: 'Banana',
          product_type_key: 'frutas__banana',
          product_type_label: 'Banana',
          onde_guardamos_efetivo: 'Fruteira',
          justificativa: 'Fruta fresca classificada via IA.',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (desc.includes('ARROZ')) {
        return {
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos e Cereais',
          produto_generico: 'Arroz',
          product_type_key: 'graos_e_cereais__arroz',
          product_type_label: 'Arroz',
          onde_guardamos_efetivo: 'Despensa',
          justificativa: 'Grão básico classificado via IA.',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      if (desc.includes('IOGURTE')) {
        return {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          produto_generico: 'Iogurte',
          product_type_key: 'iogurtes__iogurte',
          product_type_label: 'Iogurte',
          onde_guardamos_efetivo: 'Geladeira',
          justificativa: 'Laticínio refrigerado classificado via IA.',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        };
      }
      return {
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Laticínios Culinários',
        produto_generico: 'Creme de Leite',
        product_type_key: 'laticinios_culinarios__creme_de_leite',
        product_type_label: 'Creme de Leite',
        onde_guardamos_efetivo: 'Despensa',
        justificativa: `Classificado via IA (${input.descricao}).`,
        model: 'gemini-3.5-flash-lite',
        source: 'gemini',
      };
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter,
        apiToken: 'token-scope-test',
        curationAiSuggester: mockAi,
      }),
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const headers = {
        Authorization: 'Bearer token-scope-test',
        'content-type': 'application/json',
      };

      // Modo 1: scope='pending' (padrão) — pega os 3 legados/inválidos via IA, pula o limpo e preserva manual_override
      const pendingRes = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: false,
          use_ai_fallback: true,
          limit: 50,
        }),
      });
      assert.equal(pendingRes.status, 200);
      const pendingBody = (await pendingRes.json()) as {
        ok: boolean;
        summary: {
          scope: string;
          reclassified_count: number;
          classified_count: number;
          ai_classified_count: number;
          deterministic_fallback_count: number;
          manual_curation_count: number;
          skipped_manual_override: number;
          skipped_already_complete: number;
        };
      };
      assert.equal(pendingBody.ok, true);
      assert.equal(pendingBody.summary.scope, 'pending');
      assert.equal(pendingBody.summary.reclassified_count, 3);
      assert.equal(pendingBody.summary.ai_classified_count, 3);
      assert.equal(pendingBody.summary.deterministic_fallback_count, 0);
      assert.equal(pendingBody.summary.skipped_already_complete, 1);
      assert.equal(pendingBody.summary.skipped_manual_override, 1);

      // Verifica saneamento gravado e GPC preservado
      assert.equal(catalog.get('doc_hortifruti_sem_acento')?.categoria_macro, 'Hortifrúti');
      assert.equal(catalog.get('doc_hortifruti_sem_acento')?.classification_layer, 'layer1_gemini_ai');
      assert.equal(catalog.get('doc_hortifruti_sem_acento')?.gpc, 'Mambo > Hortifruti > Frutas');
      assert.equal(catalog.get('doc_legacy_dot_key')?.categoria_macro, 'Despensa e mercearia');
      assert.equal(catalog.get('doc_legacy_dot_key')?.product_type_key, 'graos_e_cereais__arroz');
      assert.equal(catalog.get('doc_legacy_dot_key')?.gpc, 'Pão de Açúcar > Mercearia > Arroz');
      assert.equal(catalog.get('doc_raw_receipt_label')?.product_type_label, 'Creme de Leite');
      assert.equal(catalog.get('doc_raw_receipt_label')?.gpc, 'Carrefour > Laticínios');

      // Modo 2: scope='all' — reprocessa TODOS os 4 itens sem manual_override direto pela IA, preservando manual_override: true intacto
      const allRes = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'all',
          dry_run: false,
          use_ai_fallback: true,
          limit: 50,
        }),
      });
      assert.equal(allRes.status, 200);
      const allBody = (await allRes.json()) as {
        ok: boolean;
        summary: {
          scope: string;
          reclassified_count: number;
          ai_classified_count: number;
          deterministic_fallback_count: number;
          skipped_manual_override: number;
          skipped_already_complete: number;
        };
      };
      assert.equal(allBody.ok, true);
      assert.equal(allBody.summary.scope, 'all');
      assert.equal(allBody.summary.reclassified_count, 4);
      assert.equal(allBody.summary.ai_classified_count, 4);
      assert.equal(allBody.summary.deterministic_fallback_count, 0);
      assert.equal(allBody.summary.skipped_already_complete, 0);
      assert.equal(allBody.summary.skipped_manual_override, 1);

      // Garante que manual_override: true permaneceu intocado
      assert.equal(
        catalog.get('doc_sovereign_override')?.product_type_key,
        'oleos_e_azeites__azeite_curado',
      );
      assert.equal(catalog.get('doc_sovereign_override')?.manual_override, true);
      assert.equal(catalog.get('doc_sovereign_override')?.gpc, 'Mambo > Mercearia > Azeites');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('isola cada item no processamento em lote com Promise.allSettled e concorrência controlada (3-5), sem falhas "tudo ou nada"', async () => {
    assert.equal(CURATION_GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.ok(CURATION_GEMINI_DEFAULT_CONCURRENCY >= 3 && CURATION_GEMINI_DEFAULT_CONCURRENCY <= 5);

    const callBatchSizes: number[] = [];
    let inFlight = 0;
    let peakConcurrency = 0;

    const mockIsolatedBatch: CurationAiBatchSuggestFn = async (inputs) => {
      callBatchSizes.push(inputs.length);
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;

      const inp = inputs[0]!;
      // Simula erro transitório isolado apenas nos itens 3 e 7 — nunca pode derrubar os demais
      if (inp.id === 'item_3' || inp.id === 'item_7') {
        throw new Error(`Gemini falhou [503]: UNAVAILABLE on ${inp.id}`);
      }

      const map = new Map<
        string,
        {
          categoria_macro: 'Despensa e mercearia';
          subcategoria: 'Biscoitos e Snacks';
          produto_generico: string;
          product_type_key: string;
          product_type_label: string;
          onde_guardamos_efetivo: 'Despensa';
          model: string;
          source: 'gemini';
        }
      >();
      map.set(inp.id, {
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Biscoitos e Snacks',
        produto_generico: 'Biscoito de Arroz',
        product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
        product_type_label: 'Biscoito de Arroz',
        onde_guardamos_efetivo: 'Despensa',
        model: CURATION_GEMINI_MODEL,
        source: 'gemini',
      });
      return {
        resultsById: map,
        model: CURATION_GEMINI_MODEL,
      };
    };

    const items = Array.from({ length: 10 }, (_, i) => ({
      id: `item_${i}`,
      descricao: `BISCOITO DE ARROZ INTEGRAL ${i + 1}`,
    }));

    const out = await classifyBatchWithMotor2ACascade(items, {
      aiBatchSuggester: mockIsolatedBatch,
      concurrency: 4,
    });

    // Nunca agrupa múltiplos produtos em um único array JSON: sempre 1 item por chamada
    assert.deepEqual(
      callBatchSizes,
      Array.from({ length: 10 }, () => 1),
    );
    assert.ok(peakConcurrency >= 2 && peakConcurrency <= 4);
    assert.equal(out.length, 10);

    const aiCount = out.filter((r) => r.result.layer === 'layer1_gemini_ai').length;
    const manualCount = out.filter((r) => r.result.layer === 'layer3_human_curation').length;

    assert.equal(aiCount, 8); // 8 itens bem-sucedidos isoladamente
    assert.equal(manualCount, 2); // apenas item_3 e item_7 falharam
    assert.equal(out[0]?.result.produto_generico, 'Biscoito de Arroz');
    // Sinônimo "Despensa" padronizado automaticamente para "Despensa/Armário"
    assert.equal(out[0]?.result.onde_guardamos_efetivo, 'Despensa/Armário');
    assert.match(out[3]?.result.ai_error ?? '', /503.*item_3/);
    assert.match(out[7]?.result.ai_error ?? '', /503.*item_7/);

    // Valida também suggestCurationBatchWithGemini com Promise.allSettled e contadores independentes
    const subMap = buildSubcategoriesByMacroMap();
    const directBatch = await suggestCurationBatchWithGemini(
      items.slice(0, 5).map((it) => ({
        id: it.id,
        descricao: it.descricao,
        subcategoriesByMacro: subMap,
      })),
      {
        concurrency: 3,
        singleClassifier: async (inp) => {
          if (inp.id === 'item_2') {
            throw new Error('JSON malformado no item_2');
          }
          return {
            categoria_macro: 'Hortifrúti',
            subcategoria: 'Frutas',
            produto_generico: 'Pera',
            product_type_key: 'frutas__pera',
            product_type_label: 'Pera',
            onde_guardamos_efetivo: 'Fruteira',
            model: CURATION_GEMINI_MODEL,
            source: 'gemini',
          };
        },
      },
    );
    assert.equal(directBatch.succeededCount, 4);
    assert.equal(directBatch.failedCount, 1);
    assert.equal(directBatch.resultsById.get('item_0')?.onde_guardamos_efetivo, 'Bancada/Fruteira');
    assert.equal(directBatch.resultsById.get('item_2'), null);
    assert.match(directBatch.errorsById?.get('item_2') ?? '', /JSON malformado/);
  });

  it('Fase C: fonte única do prompt core_curation_classify, portão out_of_scope antes da IA e rejeição de needs_review / baixa confiança', async () => {
    // 1. Fonte única sem divergência entre curationAiSuggester e promptRegistryService
    const sysInstruction = buildCurationSystemInstruction();
    assert.equal(sysInstruction, DEFAULT_CORE_CURATION_SYSTEM_INSTRUCTION);
    assert.match(sysInstruction, /out_of_scope/i);
    assert.match(sysInstruction, /needs_review/i);
    assert.match(sysInstruction, /Freezer/i);

    const subMap = buildSubcategoriesByMacroMap();

    // 2. Itens não-supermercado são bloqueados deterministicamente com 0 chamadas Gemini (mesmo sem GEMINI_API_KEY)
    for (const nonMarketDesc of [
      'CAMISA FAN MASCULINA AZUL',
      'FITA DE CETIM 15MM VERMELHA',
      'PAPEL PARA IMPRESSAO DE FOTO GLOSSY A4',
    ]) {
      const res = await suggestCurationWithGemini(
        {
          id: `non_market_${nonMarketDesc.slice(0, 8)}`,
          descricao: nonMarketDesc,
          subcategoriesByMacro: subMap,
        },
        { envSource: {} },
      );
      assert.equal(res.out_of_scope, true, `Esperava out_of_scope=true para "${nonMarketDesc}"`);
      assert.equal(res.needs_review, false);
      assert.equal(res.source, 'deterministic_scope_gate');
      assert.equal(res.product_type_key, '');
    }

    // 3. validateGeminiSuggestionStrict nunca commita saída com out_of_scope, needs_review ou confidence < 0.65
    const baseInput = {
      id: 'sku_brie_test',
      descricao: 'QUEIJO BRIE FRANCES 125G',
      subcategoriesByMacro: subMap,
      activeTaxonomyNodes: [
        {
          product_type_key: 'queijos__queijo_prato',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Queijos',
          produto_generico: 'Queijo Prato',
          onde_guardamos_efetivo: 'Geladeira',
          active: true,
        },
      ],
      enforceActiveWhitelist: true,
    };

    assert.equal(
      validateGeminiSuggestionStrict(
        {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Queijos',
          produto_generico: 'Queijo Prato',
          product_type_key: 'queijos__queijo_prato',
          product_type_label: 'Queijo Prato',
          onde_guardamos_efetivo: 'Geladeira',
          out_of_scope: false,
          needs_review: true,
          confidence: 0.4,
        },
        baseInput,
      ),
      null,
    );

    assert.equal(
      validateGeminiSuggestionStrict(
        {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Queijos',
          produto_generico: 'Queijo Prato',
          product_type_key: 'queijos__queijo_prato',
          product_type_label: 'Queijo Prato',
          onde_guardamos_efetivo: 'Geladeira',
          out_of_scope: false,
          needs_review: false,
          confidence: 0.5,
        },
        baseInput,
      ),
      null,
    );

    assert.equal(
      validateGeminiSuggestionStrict(
        {
          categoria_macro: '',
          subcategoria: '',
          produto_generico: '',
          product_type_key: '',
          product_type_label: '',
          onde_guardamos_efetivo: '',
          out_of_scope: true,
          needs_review: false,
          confidence: 0.99,
        },
        baseInput,
      ),
      null,
    );
  });

  it('monta contexto composto automático priorizando marca, GPC higienizado e tamanho quando descrição é numérica/GTIN ou vazia, sem contaminar o campo gpc', async () => {
    const subMap = buildSubcategoriesByMacroMap();

    assert.equal(isNumericOrGtinDescription('7891000100103', '7891000100103'), true);
    assert.equal(isNumericOrGtinDescription('   ', null), true);
    assert.equal(isNumericOrGtinDescription('00495821', null), true);
    assert.equal(isNumericOrGtinDescription('EAN 7891000100103', '7891000100103'), true);
    assert.equal(isNumericOrGtinDescription('IOGURTE GREGO VIGOR 100G', '7891000100103'), false);

    // 1) Descrição igual ao GTIN -> prioriza GPC higienizado + marca + tamanho como descrição semântica principal
    const ctxNumeric = buildCompositeClassificationContext({
      id: '7891000100103',
      descricao: '7891000100103',
      descricao_original: '7891000100103',
      ean: '7891000100103',
      marca: 'Vigor',
      gpc: 'Mambo > Frios e laticínios > Iogurtes Gregos',
      tamanho: '100g',
      subcategoriesByMacro: subMap,
    });
    assert.equal(ctxNumeric.usedMetadataFallback, true);
    assert.equal(ctxNumeric.gpcHint, 'Frios e laticínios Iogurtes Gregos');
    assert.equal(ctxNumeric.primaryDescription.includes('Mambo'), false);
    assert.equal(ctxNumeric.primaryDescription.includes('Iogurtes Gregos'), true);
    assert.equal(ctxNumeric.primaryDescription.includes('Vigor'), true);
    assert.equal(ctxNumeric.primaryDescription.includes('100g'), true);
    assert.match(ctxNumeric.promptText, /Marca: Vigor/);
    assert.match(ctxNumeric.promptText, /Tamanho\/Embalagem: 100g/);
    assert.match(ctxNumeric.promptText, /GPC \(pista semântica auxiliar na entrada/);

    // 2) Descrição textual normal -> combina descricao_original + marca + gpc + tamanho
    const ctxText = buildCompositeClassificationContext({
      id: 'doc_ketchup',
      descricao: 'KETCHUP TRADICIONAL HEINZ',
      descricao_original: 'KETCHUP HEINZ TRAD 397G',
      marca: 'Heinz',
      gpc: 'Pão de Açúcar > Mercearia > Molhos > Ketchup',
      tamanho: '397g',
      subcategoriesByMacro: subMap,
    });
    assert.equal(ctxText.usedMetadataFallback, false);
    assert.equal(ctxText.primaryDescription, 'KETCHUP TRADICIONAL HEINZ');
    assert.match(ctxText.promptText, /Descrição original do cupom: KETCHUP HEINZ TRAD 397G/);
    assert.match(ctxText.promptText, /Marca: Heinz/);
    assert.match(ctxText.promptText, /Tamanho\/Embalagem: 397g/);

    // 3) Integração HTTP em POST /api/admin/curation/auto-classify:
    //    envia metadados compostos, preserva gpc isolado e contabiliza falhas isoladamente sem abortar o lote
    const catalog = new Map<string, Record<string, unknown> & { id: string }>([
      [
        'doc_gtin_only',
        {
          id: 'doc_gtin_only',
          ean: '7891999000111',
          descricao: '7891999000111',
          marca: 'Vigor',
          tamanho: '100g',
          gpc: 'Mambo > Laticínios > Iogurtes Gregos',
          manual_override: false,
        },
      ],
      [
        'doc_error_isolated',
        {
          id: 'doc_error_isolated',
          descricao: 'ITEM COM ERRO SIMULADO',
          manual_override: false,
        },
      ],
    ]);

    const capturedInputs: Array<{ id: string; marca?: string | null; tamanho?: string | null; gpc?: string | null }> = [];
    const adapter: AdminOperationsAdapter = {
      async listCollectionDocs(collectionPath) {
        return collectionPath === 'global_products_catalog' ? Array.from(catalog.values()) : [];
      },
      async getCollectionDoc(collectionPath, docId) {
        return collectionPath === 'global_products_catalog' ? (catalog.get(docId) ?? null) : null;
      },
      async mergeDocumentInTransaction(collectionPath, docId, updater) {
        const existing = catalog.get(docId) ?? null;
        const patch = updater(existing);
        const merged = { ...(existing ?? {}), ...patch, id: docId };
        if (collectionPath === 'global_products_catalog') {
          catalog.set(docId, merged);
        }
        return merged;
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminOperationsRouter({
        adapter,
        apiToken: 'token-composite-test',
        curationAiSuggester: async (inp) => {
          capturedInputs.push({
            id: inp.id,
            marca: inp.marca,
            tamanho: inp.tamanho,
            gpc: inp.gpc,
          });
          if (inp.id === 'doc_error_isolated') {
            throw new Error('Gemini falhou [503]: erro isolado');
          }
          return {
            categoria_macro: 'Frios e laticínios',
            subcategoria: 'Iogurtes',
            produto_generico: 'Iogurte Grego',
            product_type_key: 'iogurtes__iogurte_grego',
            product_type_label: 'Iogurte Grego',
            onde_guardamos_efetivo: 'Geladeira',
            model: CURATION_GEMINI_MODEL,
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
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-composite-test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          source: 'global_products_catalog',
          scope: 'pending',
          dry_run: false,
          limit: 15,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        stats: { succeeded_count: number; failed_count: number; ai_fallback_errors: number };
        summary: {
          ai_model: string;
          succeeded_count: number;
          failed_count: number;
          failed_items: Array<{ doc_id: string; error: string }>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.summary.ai_model, 'gemini-3.5-flash-lite');
      assert.equal(body.stats.succeeded_count, 1);
      assert.equal(body.stats.failed_count, 1);
      assert.equal(body.stats.ai_fallback_errors, 1);
      assert.equal(body.summary.failed_items.length, 1);
      assert.equal(body.summary.failed_items[0]?.doc_id, 'doc_error_isolated');

      // Metadados compostos chegaram à IA
      const gtinCall = capturedInputs.find((c) => c.id === 'doc_gtin_only');
      assert.equal(gtinCall?.marca, 'Vigor');
      assert.equal(gtinCall?.tamanho, '100g');
      assert.equal(gtinCall?.gpc, 'Laticínios Iogurtes Gregos');

      // Firestore salvo com chave canônica normalizada e gpc original 100% preservado/isolado
      const savedGtin = catalog.get('doc_gtin_only');
      assert.equal(savedGtin?.product_type_key, 'iogurtes__iogurte_grego');
      assert.equal(savedGtin?.gpc, 'Mambo > Laticínios > Iogurtes Gregos');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('aplica o normalizador canônico obrigatório em 100% das saídas da IA (11 macros, snake_case__, locais unificados)', () => {
    const subMap = buildSubcategoriesByMacroMap();

    // Lista oficial única sem sinônimos duplicados
    assert.deepEqual(OFFICIAL_STORAGE_LOCATIONS, [
      'Geladeira',
      'Freezer',
      'Despensa/Armário',
      'Bancada/Fruteira',
      'Área de serviço',
      'Banheiro',
    ]);

    // Unificação de sinônimos de local doméstico
    assert.equal(canonicalizeHomeStorageLocation('Despensa'), 'Despensa/Armário');
    assert.equal(canonicalizeHomeStorageLocation('Despensa / Armário'), 'Despensa/Armário');
    assert.equal(canonicalizeHomeStorageLocation('Armário da Cozinha'), 'Despensa/Armário');
    assert.equal(canonicalizeHomeStorageLocation('Adega / Bar'), 'Despensa/Armário');
    assert.equal(canonicalizeHomeStorageLocation('Fruteira'), 'Bancada/Fruteira');
    assert.equal(canonicalizeHomeStorageLocation('Área de Serviço'), 'Área de serviço');
    assert.equal(canonicalizeHomeStorageLocation('Espaço Pet'), 'Área de serviço');

    // 1) Normaliza "Hortifruti" sem acento -> "Hortifrúti", regenera chave com ponto e unifica "Fruteira" -> "Bancada/Fruteira"
    const normFruit = normalizeCanonicalAiClassificationOutput(
      {
        categoria_macro: 'Hortifruti',
        subcategoria: 'Frutas',
        produto_generico: 'Pera',
        product_type_key: 'hortifruti.pera fresca',
        product_type_label: 'Pera',
        onde_guardamos_efetivo: 'Fruteira',
      },
      { subcategoriesByMacro: subMap },
    );
    assert.ok(normFruit);
    assert.equal(normFruit.categoria_macro, 'Hortifrúti');
    assert.equal(normFruit.subcategoria, 'Frutas');
    assert.equal(normFruit.produto_generico, 'Pera');
    assert.equal(normFruit.product_type_label, 'Pera');
    assert.equal(normFruit.product_type_key, 'frutas__pera');
    assert.equal(normFruit.onde_guardamos_efetivo, 'Bancada/Fruteira');

    // 2) Normaliza "Alimentos" legado -> "Despensa e mercearia", regenera chave legada "alimentos.*" e unifica "Despensa" -> "Despensa/Armário"
    const normSnack = normalizeCanonicalAiClassificationOutput(
      {
        categoria_macro: 'Alimentos',
        subcategoria: 'Biscoitos e Snacks',
        produto_generico: 'Biscoito de Arroz',
        product_type_key: 'alimentos.biscoito_de_arroz',
        product_type_label: 'Biscoito de Arroz',
        onde_guardamos_efetivo: 'Despensa',
      },
      { subcategoriesByMacro: subMap },
    );
    assert.ok(normSnack);
    assert.equal(normSnack.categoria_macro, 'Despensa e mercearia');
    assert.equal(normSnack.product_type_key, 'biscoitos_e_snacks__biscoito_de_arroz');
    assert.equal(normSnack.onde_guardamos_efetivo, 'Despensa/Armário');

    // 3) Rejeita categoria "Outros" ou breadcrumbs de varejista no nome genérico
    assert.equal(
      normalizeCanonicalAiClassificationOutput(
        {
          categoria_macro: 'Outros',
          subcategoria: 'Diversos',
          produto_generico: 'Item',
          product_type_key: 'outros.item',
          onde_guardamos_efetivo: 'Despensa',
        },
        { subcategoriesByMacro: subMap },
      ),
      null,
    );
    assert.equal(
      normalizeCanonicalAiClassificationOutput(
        {
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Iogurtes',
          produto_generico: 'Mambo > Laticínios > Iogurte',
          product_type_key: 'iogurtes__iogurte',
          onde_guardamos_efetivo: 'Geladeira',
        },
        { subcategoriesByMacro: subMap },
      ),
      null,
    );
  });
});

describe('Trava conceitual anti-falso-positivo *_sem_alcool e higienização de clean_display_name', () => {
  const activeBeerTaxonomy: ActiveTaxonomyWhitelistNode[] = [
    {
      product_type_key: 'cervejas__cerveja_lager_puro_malte',
      categoria_macro: 'Bebidas',
      subcategoria: 'Cervejas',
      produto_generico: 'Cerveja Lager / Puro Malte',
      product_type_label: 'Cerveja Lager / Puro Malte',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      product_type_key: 'cervejas__cerveja_artesanal_ipa',
      categoria_macro: 'Bebidas',
      subcategoria: 'Cervejas',
      produto_generico: 'Cerveja Artesanal / IPA / Especiais',
      product_type_label: 'Cerveja Artesanal / IPA / Especiais',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
    {
      product_type_key: 'cervejas__cerveja_sem_alcool',
      categoria_macro: 'Bebidas',
      subcategoria: 'Cervejas',
      produto_generico: 'Cerveja Sem Álcool',
      product_type_label: 'Cerveja Sem Álcool',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
    },
  ];

  it('distingue evidência explícita de ausência de álcool vs atributos nutricionais/calóricos', () => {
    assert.equal(isAlcoholFreeTaxonomyKey('cervejas__cerveja_sem_alcool'), true);
    assert.equal(isAlcoholFreeTaxonomyKey('vinhos_e_espumantes__vinho_sem_alcool'), true);
    assert.equal(isAlcoholFreeTaxonomyKey('cervejas__cerveja_lager_puro_malte'), false);

    // Atributos nutricionais/calóricos JAMAIS indicam ausência de álcool
    const nutritionalDescriptions = [
      'CERV PURO MALTE ULTIMATE S GLUTEN LT 350ML',
      'CERVEJA LAGER SEM GLUTEN LN 330ML',
      'CERVEJA LOW CARB LT 350ML',
      'CERVEJA PILSEN ZERO ACUCAR 350ML',
      'CERVEJA LIGHT ULTRA 350ML',
      'VINHO TINTO SECO LOW CARB 750ML',
    ];
    for (const desc of nutritionalDescriptions) {
      assert.equal(
        hasExplicitAlcoholFreeEvidence([desc]),
        false,
        `Não deve detectar ausência de álcool em "${desc}"`,
      );
    }

    // Evidências explícitas de ausência de álcool DEVEM ser reconhecidas
    const explicitAlcoholFreeDescriptions = [
      'CERVEJA LAGER 0.0 LT 350ML',
      'CERVEJA PILSEN 0,0% LN 330ML',
      'CERVEJA SEM ALCOOL LATA 350ML',
      'CERVEJA ZERO ALCOOL 350ML',
      'CERV PURO MALTE S/ ALC 350ML',
      'CERVEJA NAO ALCOOLICA 330ML',
      'VINHO TINTO DESALCOOLIZADO 750ML',
    ];
    for (const desc of explicitAlcoholFreeDescriptions) {
      assert.equal(
        hasExplicitAlcoholFreeEvidence([desc]),
        true,
        `Deve detectar ausência de álcool explícita em "${desc}"`,
      );
    }

    // Remoção de "0.0" / "Sem Álcool" alucinados no clean_display_name
    assert.equal(
      stripHallucinatedAlcoholFreeTokens('Cerveja Lager 0.0 Sem Glúten Lata 350ml', [
        'CERV LAGER ULTIMATE S GLUTEN LT 350ML',
      ]),
      'Cerveja Lager Sem Glúten Lata 350ml',
    );
    assert.equal(
      sanitizeCleanDisplayName('Cerveja Low Carb Sem Álcool 350ml', {
        sourceTexts: ['CERV LOW CARB LT 350ML'],
      }),
      'Cerveja Low Carb 350ml',
    );
    // Preserva quando a descrição traz evidência explícita
    assert.equal(
      sanitizeCleanDisplayName('Cerveja Lager 0.0 Sem Álcool Lata 350ml', {
        sourceTexts: ['CERV LAGER 0.0 LT 350ML'],
      }),
      'Cerveja Lager 0.0 Sem Álcool Lata 350ml',
    );
  });

  it('bloqueia falso positivo *_sem_alcool e "0.0" alucinado na Camada 1 (gemini_layer1), pós-validador e fallback determinístico', async () => {
    const subMap = buildSubcategoriesByMacroMap();

    // 1. gemini_layer1: IA alucina cervejas__cerveja_sem_alcool + "0.0" para cerveja sem glúten / low carb
    const hallucinatingAi: CurationAiSuggestFn = async () => ({
      categoria_macro: 'Bebidas',
      subcategoria: 'Cervejas',
      produto_generico: 'Cerveja Sem Álcool',
      product_type_key: 'cervejas__cerveja_sem_alcool',
      product_type_label: 'Cerveja Sem Álcool',
      onde_guardamos_efetivo: 'Geladeira',
      clean_display_name: 'Cerveja Ultimate 0.0 Sem Glúten Lata 350ml',
      model: CURATION_GEMINI_MODEL,
      source: 'gemini',
    });

    const guardedLayer1 = await classifyItemWithMotor2ACascade(
      {
        id: 'sku_cerv_gluten_test',
        descricao: 'CERV LAGER ULTIMATE S GLUTEN LT 350ML',
        descricao_original: 'CERV LAGER ULTIMATE S GLUTEN LT 350ML',
      },
      {
        subcategoriesByMacro: subMap,
        activeTaxonomyNodes: activeBeerTaxonomy,
        enforceActiveWhitelist: true,
        aiSuggester: hallucinatingAi,
      },
    );

    assert.equal(guardedLayer1.resolved, true);
    assert.equal(guardedLayer1.taxonomy_source, 'gemini_layer1');
    assert.equal(guardedLayer1.product_type_key, 'cervejas__cerveja_lager_puro_malte');
    assert.equal(guardedLayer1.produto_generico, 'Cerveja Lager / Puro Malte');
    assert.equal(guardedLayer1.clean_display_name, 'Cerveja Ultimate Sem Glúten Lata 350ml');

    // 2. Cerveja IPA sem glúten / low carb redireciona para cerveja_artesanal_ipa
    const strictIpa = validateGeminiSuggestionStrict(
      {
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        produto_generico: 'Cerveja Sem Álcool',
        product_type_key: 'cervejas__cerveja_sem_alcool',
        onde_guardamos_efetivo: 'Geladeira',
        clean_display_name: 'Cerveja IPA Sem Álcool Low Carb 355ml',
      },
      {
        id: 'sku_ipa_lowcarb',
        descricao: 'CERV SESSION IPA LOW CARB 355ML',
        descricao_original: 'CERV SESSION IPA LOW CARB 355ML',
        subcategoriesByMacro: subMap,
        activeTaxonomyNodes: activeBeerTaxonomy,
        enforceActiveWhitelist: true,
      },
    );
    assert.ok(strictIpa);
    assert.equal(strictIpa.product_type_key, 'cervejas__cerveja_artesanal_ipa');
    assert.equal(strictIpa.clean_display_name, 'Cerveja IPA Low Carb 355ml');

    // 3. Cerveja 0.0 explícita DEVE virar cervejas__cerveja_sem_alcool e preservar "0.0"
    const validAlcoholFreeLayer1 = await classifyItemWithMotor2ACascade(
      {
        id: 'sku_cerv_00_test',
        descricao: 'CERV PURO MALTE 0.0 LT 350ML',
        descricao_original: 'CERV PURO MALTE 0.0 LT 350ML',
      },
      {
        subcategoriesByMacro: subMap,
        activeTaxonomyNodes: activeBeerTaxonomy,
        enforceActiveWhitelist: true,
        aiSuggester: async () => ({
          categoria_macro: 'Bebidas',
          subcategoria: 'Cervejas',
          produto_generico: 'Cerveja Sem Álcool',
          product_type_key: 'cervejas__cerveja_sem_alcool',
          product_type_label: 'Cerveja Sem Álcool',
          onde_guardamos_efetivo: 'Geladeira',
          clean_display_name: 'Cerveja Puro Malte 0.0 Lata 350ml',
          model: CURATION_GEMINI_MODEL,
          source: 'gemini',
        }),
      },
    );
    assert.equal(validAlcoholFreeLayer1.product_type_key, 'cervejas__cerveja_sem_alcool');
    assert.equal(validAlcoholFreeLayer1.clean_display_name, 'Cerveja Puro Malte 0.0 Lata 350ml');

    // 4. constrainAiCurationSuggestion também bloqueia falso positivo em cerveja zero açúcar
    const constrained = constrainAiCurationSuggestion(
      {
        categoria_macro: 'Bebidas',
        subcategoria: 'Cervejas',
        produto_generico: 'Cerveja Sem Álcool',
        product_type_key: 'cervejas__cerveja_sem_alcool',
        onde_guardamos_efetivo: 'Geladeira',
        clean_display_name: 'Cerveja Ultra 0.0 Zero Açúcar 350ml',
      },
      {
        id: 'sku_cerv_zero_acucar',
        descricao: 'CERV ULTRA ZERO ACUCAR LT 350ML',
        descricao_original: 'CERV ULTRA ZERO ACUCAR LT 350ML',
        subcategoriesByMacro: subMap,
      },
    );
    assert.equal(constrained.product_type_key, 'cervejas__cerveja_lager_puro_malte');
    assert.equal(constrained.clean_display_name, 'Cerveja Ultra Zero Açúcar 350ml');

    // 5. Fallback determinístico offline não classifica ZERO ACUCAR / S GLUTEN como sem_alcool, mas classifica 0.0 / S/ ALC
    const detZeroSugar = resolveProductTaxonomy({
      item: { descricao_raw: 'CERVEJA LAGER ZERO ACUCAR LT 350ML' },
    });
    assert.equal(detZeroSugar.taxonomy.product_type_key, 'cervejas__cerveja_lager_puro_malte');

    const detAlcoholFree = resolveProductTaxonomy({
      item: { descricao_raw: 'CERVEJA LAGER 0,0% S/ ALC LT 350ML' },
    });
    assert.equal(detAlcoholFree.taxonomy.product_type_key, 'cervejas__cerveja_sem_alcool');
  });

  it('bloqueia falso positivo *_sem_alcool em gemini_orphan_absorption e verifica diretriz no prompt do classificador', async () => {
    const orphanContext = createOfficialTaxonomyClassificationContext(
      activeBeerTaxonomy.map((node) => ({
        ...node,
        product_type_label: node.product_type_label ?? node.produto_generico,
        active: true,
        dimensional_profile: { price_basis: 'PER_VOLUME', unit: 'L' },
      })),
      {
        useAiClassification: true,
        aiClassifier: async () => ({
          categoria_macro: 'Bebidas',
          subcategoria: 'Cervejas',
          produto_generico: 'Cerveja Sem Álcool',
          product_type_key: 'cervejas__cerveja_sem_alcool',
          product_type_label: 'Cerveja Sem Álcool',
          onde_guardamos_efetivo: 'Geladeira',
          clean_display_name: 'Cerveja Light 0.0 Sem Glúten 350ml',
          model: CURATION_GEMINI_MODEL,
          source: 'gemini',
        }),
      },
    );

    const orphanBlocked = await classifyItemToOfficialTaxonomy(
      {
        gtin: null,
        compactKey: 'cervlightsgluten350ml',
        descricaoOriginal: 'CERV LIGHT S GLUTEN 350ML',
      },
      orphanContext,
    );
    assert.equal(orphanBlocked.product_type_key, 'cervejas__cerveja_lager_puro_malte');
    assert.equal(orphanBlocked.clean_display_name, 'Cerveja Light Sem Glúten 350ml');

    const orphanAllowed = await classifyItemToOfficialTaxonomy(
      {
        gtin: null,
        compactKey: 'cerv00semalc350ml',
        descricaoOriginal: 'CERV LAGER 0.0 SEM ALCOOL 350ML',
      },
      orphanContext,
    );
    assert.equal(orphanAllowed.product_type_key, 'cervejas__cerveja_sem_alcool');
    assert.equal(orphanAllowed.clean_display_name, 'Cerveja Light 0.0 Sem Glúten 350ml');

    const systemPrompt = buildCurationSystemInstruction();
    assert.match(systemPrompt, /S GLUTEN.*SEM GLUTEN.*LOW CARB.*ZERO ACUCAR/i);
    assert.doesNotMatch(systemPrompt, /`ZERO`\s*\/\s*`0\.0`/);
  });

  it('exige whitelist estrita em buildLayer1AiResult mesmo com enforceActiveWhitelist=false e rejeita chaves não-canônicas quando activeTaxonomyNodes está vazia/omitida', async () => {
    const whitelist: ActiveTaxonomyWhitelistNode[] = [
      {
        product_type_key: 'biscoitos_e_snacks__biscoito_de_arroz',
        produto_generico: 'Biscoito de Arroz',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Biscoitos e Snacks',
        onde_guardamos_efetivo: 'Despensa/Armário',
        active: true,
      },
    ];

    // 1. Mesmo com enforceActiveWhitelist: false, rejeita chave fora de activeTaxonomyNodes
    const bypassedAttempt = await classifyItemWithMotor2ACascade(
      { id: 'item_outside_whitelist', descricao: 'CHIP DE BATATA DOCE 80G' },
      {
        enableAi: true,
        activeTaxonomyNodes: whitelist,
        enforceActiveWhitelist: false,
        aiSuggester: async () => ({
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Biscoitos e Snacks',
          produto_generico: 'Batata Doce Chips',
          product_type_key: 'biscoitos_e_snacks__batata_doce_chips',
          product_type_label: 'Batata Doce Chips',
          onde_guardamos_efetivo: 'Despensa/Armário',
          source: 'gemini',
          model: CURATION_GEMINI_MODEL,
        }),
      },
    );
    assert.equal(bypassedAttempt.resolved, false);
    assert.equal(bypassedAttempt.layer, 'layer3_human_curation');

    // 2. Sem activeTaxonomyNodes (omitida ou []), rejeita chave não-canônica/ad-hoc em vez de aceitar livremente
    for (const invalidKey of [
      'alimentos.biscoito_de_arroz',
      'curadoria.biscoito_de_arroz',
      'mercearia_geral__biscoito_inventado',
      'chave_sem_separador',
      '',
    ]) {
      const rejected = await classifyItemWithMotor2ACascade(
        { id: `item_${invalidKey || 'empty'}`, descricao: 'ITEM DE TESTE GENERICO 100G' },
        {
          enableAi: true,
          activeTaxonomyNodes: [],
          aiSuggester: async () => ({
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Biscoitos e Snacks',
            produto_generico: 'Biscoito Inventado',
            product_type_key: invalidKey,
            product_type_label: 'Biscoito Inventado',
            onde_guardamos_efetivo: 'Despensa/Armário',
            source: 'gemini',
            model: CURATION_GEMINI_MODEL,
          }),
        },
      );
      assert.equal(rejected.resolved, false, `Deveria rejeitar product_type_key="${invalidKey}"`);
      assert.equal(rejected.layer, 'layer3_human_curation');
    }
  });
});
