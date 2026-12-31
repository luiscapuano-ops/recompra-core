import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { isGenericStorePlaceholder } from '../engines/ingestion.ts';
import { evaluateStoreEanRecoveryPlausibility } from '../engines/skuPlausibility.ts';
import {
  buildMergedWinnerPatch,
  compareDuplicateWinnerPriority,
  deduplicateGlobalCatalogSkus,
  type CatalogDeduplicationStore,
} from './catalogDeduplicationService.ts';
import { parseSefazTabbedProductsHtml } from './sefazFiscalDetailsService.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  buildProgressiveRetailQueries,
  enrichCatalogMissingEanBatch,
  resolveRetailerImageUrl,
  type CatalogCommercialEnricherStore,
} from './catalogCommercialEnricher.ts';
import {
  createAdminOperationsRouter,
  type AdminOperationsAdapter,
} from '../functions/adminOperations.ts';
import type { ProductTaxonomyNodeDoc } from './taxonomyCommercialEnricher.ts';

class TestCommercialStore implements CatalogCommercialEnricherStore {
  readonly catalog = new Map<string, Record<string, unknown> & { id: string }>();
  readonly taxonomy: ProductTaxonomyNodeDoc[];
  readonly cacheDocs: Array<Record<string, unknown> & { id: string }>;
  readonly deparaDocs: Array<Record<string, unknown> & { id: string }>;
  readonly sandboxDocs: Array<Record<string, unknown> & { id: string }>;

  constructor(init?: {
    catalogDocs?: Array<Record<string, unknown> & { id: string }>;
    taxonomyDocs?: ProductTaxonomyNodeDoc[];
    cacheDocs?: Array<Record<string, unknown> & { id: string }>;
    deparaDocs?: Array<Record<string, unknown> & { id: string }>;
    sandboxDocs?: Array<Record<string, unknown> & { id: string }>;
  }) {
    for (const doc of init?.catalogDocs ?? []) {
      this.catalog.set(doc.id, structuredClone(doc));
    }
    this.taxonomy = structuredClone(init?.taxonomyDocs ?? []);
    this.cacheDocs = structuredClone(init?.cacheDocs ?? []);
    this.deparaDocs = structuredClone(init?.deparaDocs ?? []);
    this.sandboxDocs = structuredClone(init?.sandboxDocs ?? []);
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.catalog.values()).map((d) => structuredClone(d));
  }

  async getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null> {
    const found = this.catalog.get(docId);
    return found ? structuredClone(found) : null;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const prev = this.catalog.get(docId) ?? { id: docId };
    this.catalog.set(docId, { ...prev, ...structuredClone(patch), id: docId });
  }

  async listTaxonomyDocs(): Promise<ProductTaxonomyNodeDoc[]> {
    return structuredClone(this.taxonomy);
  }

  async listMarketPriceCacheDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return structuredClone(this.cacheDocs);
  }

  async listDeparaDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return structuredClone(this.deparaDocs);
  }

  async listSandboxDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return structuredClone(this.sandboxDocs);
  }
}

// =============================================================================
// 1. SEFAZ-SP: extração de cEAN com ":" nos labels e emitente real (farmácia)
// =============================================================================
test('parseSefazTabbedProductsHtml captura cEAN comercial com ":" no label e nome real do emitente em <span class="txtTopo">', () => {
  const html = `
    <html>
      <body>
        <span class="txtTopo">FARMACIA CENTRAL PAULISTA LTDA</span>
        <div>CNPJ: 12.345.678/0001-95</div>
        <div id="Prod">
          <table class="toggle box">
            <tr>
              <td class="fixo-prod-serv-numero">1</td>
              <td class="fixo-prod-serv-descricao">ANALGESICO TERMICO 500MG C/20</td>
              <td class="fixo-prod-serv-qtd">1</td>
              <td class="fixo-prod-serv-uc">UN</td>
              <td class="fixo-prod-serv-vb">18,90</td>
            </tr>
          </table>
          <table class="toggable box">
            <tr>
              <td><label>Código do Produto:</label><span>99881</span></td>
              <td><label>Código NCM:</label><span>30049099</span></td>
              <td><label>Código EAN Comercial:</label><span>7891000100103</span></td>
              <td><label>Unidade Comercial:</label><span>UN</span></td>
              <td><label>Quantidade Comercial:</label><span>1,0000</span></td>
              <td><label>Valor Unitário de Comercialização:</label><span>18,90</span></td>
              <td><label>Valor Total Bruto:</label><span>18,90</span></td>
            </tr>
          </table>
        </div>
      </body>
    </html>
  `;

  const parsed = parseSefazTabbedProductsHtml(html);
  assert.equal(parsed.sourceMode, 'tabbed_html');
  assert.equal(parsed.emitterName, 'FARMACIA CENTRAL PAULISTA LTDA');
  assert.equal(parsed.emitterCnpj, '12345678000195');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.cEAN, '7891000100103');
  assert.equal(parsed.items[0]?.ncm, '30049099');
  assert.equal(isGenericStorePlaceholder('Estabelecimento'), true);
  assert.equal(isGenericStorePlaceholder('FARMACIA CENTRAL PAULISTA LTDA'), false);
});

// =============================================================================
// 2. INGESTÃO: sobrescreve placeholder "Estabelecimento", grava gtin_source: "sefaz"
//    e reconcilia desc_* legado sem criar duplicata sku_*
// =============================================================================
test('executeIngestPurchase sobrescreve placeholder "Estabelecimento", grava cEAN SEFAZ como gtin_source:"sefaz" e reconcilia desc_* legado', async () => {
  const store = new InMemoryIngestPurchaseStore({
    productTaxonomy: {
      cuidados_pessoais__protetor_labial: {
        active: true,
        product_type_key: 'cuidados_pessoais__protetor_labial',
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Cuidados Pessoais',
        produto_generico: 'Protetor Labial',
        onde_guardamos_efetivo: 'Banheiro',
      },
    },
    globalCatalog: {
      // Documento legado desc_* gravado previamente pelo Mobile sem aliases/compact_description_key
      desc_legacy_item_sem_ean: {
        descricao: 'CURATIVO ADESIVO FLEX 20UN',
        descricao_original: 'CURATIVO ADESIVO FLEX 20UN',
        categoria_macro: 'Outros',
        source: 'mobile_import',
      },
    },
    purchasesByUser: {
      user_pharm: {
        compra_pharm_1: {
          uid: 'user_pharm',
          estabelecimento: 'Estabelecimento',
          chave_acesso: '35260412345678000195650010000012341000012345',
          url_sefaz:
            'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=35260412345678000195650010000012341000012345|2|1|1|ABC',
          data: '2026-04-10T10:00:00.000Z',
          itens: [
            {
              descricao: 'PROTETOR LABIAL FPS30 4G',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 24.9,
            },
            {
              descricao: 'CURATIVO ADESIVO FLEX 20UN',
              quantidade: 1,
              unidade: 'UN',
              valorUnitario: 12.5,
            },
          ],
        },
      },
    },
  });

  const result = await executeIngestPurchase(
    { uid: 'user_pharm', compraId: 'compra_pharm_1', source: 'mobile_import' },
    store,
    {
      enableAiFallback: true,
      extractSefazHeadless: async () => {
        const items = [
          {
            itemIndex: 1,
            xProd: 'PROTETOR LABIAL FPS30 4G',
            cProd: '101',
            gtin: '7891000100103',
            cEAN: '7891000100103',
            cEANTrib: '7891000100103',
            ncm: '33041000',
            cest: null,
            cfop: '5102',
            qCom: 1,
            uCom: 'UN',
            vUnCom: 24.9,
            vProd: 24.9,
            vDesc: 0,
            vNet: 24.9,
            vUnNet: 24.9,
            discardedAsCheckoutBag: false,
          },
          {
            itemIndex: 2,
            xProd: 'CURATIVO ADESIVO FLEX 20UN',
            cProd: '102',
            gtin: null,
            cEAN: null,
            cEANTrib: null,
            ncm: '30051090',
            cest: null,
            cfop: '5102',
            qCom: 1,
            uCom: 'UN',
            vUnCom: 12.5,
            vProd: 12.5,
            vDesc: 0,
            vNet: 12.5,
            vUnNet: 12.5,
            discardedAsCheckoutBag: false,
          },
        ];
        return {
          ok: true,
          fallbackUsed: false,
          unavailableBrowser: false,
          reason: null,
          accessKey: '35260412345678000195650010000012341000012345',
          portal: 'sefaz_sp' as const,
          sourceMode: 'tabbed_html' as const,
          navigatedToTabs: true,
          emitterName: 'FARMACIA MODELO PAULISTA S.A.',
          emitterCnpj: '12345678000195',
          items,
          allItems: items,
          discardedBagsCount: 0,
          blockedRequestsCount: 0,
          stepsTrace: [],
        };
      },
      curationAiSuggester: async (input) => ({
        categoria_macro: 'Higiene e beleza',
        subcategoria: 'Cuidados Pessoais',
        produto_generico: 'Protetor Labial',
        product_type_key: 'cuidados_pessoais__protetor_labial',
        product_type_label: 'Protetor Labial',
        onde_guardamos_efetivo: 'Banheiro',
        clean_display_name:
          (input.descricao ?? '').includes('PROTETOR')
            ? 'Protetor Labial FPS 30 4g'
            : 'Curativo Adesivo Flex 20un',
        model: 'gemini-3.5-flash-lite',
        confidence: 0.95,
      }),
      enrichReceiptCatalogCommercial: async () => {},
    },
  );

  assert.equal(result.status, 200);

  // 1) Nome real da farmácia sobrescreveu o placeholder "Estabelecimento" + cnpj_emissor persistido
  const savedPurchase = await store.getUserPurchase('user_pharm', 'compra_pharm_1');
  assert.equal(savedPurchase?.estabelecimento, 'FARMACIA MODELO PAULISTA S.A.');
  assert.equal(savedPurchase?.cnpj_emissor, '12345678000195');

  // 2) Item com cEAN vindo da SEFAZ gravado sob ID do GTIN com gtin_source: "sefaz"
  const eanCatalogDoc = await store.getCatalogProduct('7891000100103');
  assert.ok(eanCatalogDoc);
  assert.equal(eanCatalogDoc.gtin, '7891000100103');
  assert.equal(eanCatalogDoc.gtin_source, 'sefaz');
  assert.equal(eanCatalogDoc.clean_display_name, 'Protetor Labial FPS 30 4g');

  // 3) Item legado desc_* reconciliado in-place (sem criar paralelo sku_*)
  const catalogIds = Array.from(store.globalCatalog.keys());
  assert.equal(catalogIds.length, 2);
  assert.ok(catalogIds.includes('desc_legacy_item_sem_ean'));
  const reconciledLegacy = store.globalCatalog.get('desc_legacy_item_sem_ean');
  assert.equal(reconciledLegacy?.categoria_macro, 'Higiene e beleza');
  assert.equal(reconciledLegacy?.clean_display_name, 'Curativo Adesivo Flex 20un');
});

// =============================================================================
// 3. DEDUPLICAÇÃO: sku_* vence desc_* (Outros/mobile_import) e preserva clean_display_name
// =============================================================================
test('compareDuplicateWinnerPriority e buildMergedWinnerPatch priorizam sku_* limpo sobre desc_* mobile_import e nunca descartam clean_display_name', async () => {
  const descLegacy = {
    id: 'desc_curativo_flex_20un',
    descricao: 'CURATIVO ADESIVO FLEX 20UN',
    descricao_original: 'CURATIVO ADESIVO FLEX 20UN',
    categoria_macro: 'Outros',
    source: 'mobile_import',
  };
  const skuCore = {
    id: 'sku_curativo_flex_20un',
    descricao: 'CURATIVO ADESIVO FLEX 20UN',
    descricao_original: 'CURATIVO ADESIVO FLEX 20UN',
    clean_display_name: 'Curativo Adesivo Flex 20un',
    source: 'curation_fallback',
  };

  // sku_* vence desc_* mesmo quando "desc_..." < "sku_..." lexicograficamente
  assert.ok(compareDuplicateWinnerPriority(skuCore, descLegacy) < 0);

  // Mesmo se um doc com Outros tiver manual_commercial_override, merge preserva clean_display_name e substitui Outros por taxonomia canônica válida
  const contaminatedWinner = {
    id: 'desc_winner_manual_comm',
    descricao: 'SABONETE LIQUIDO 250ML',
    categoria_macro: 'Outros',
    manual_commercial_override: true,
    commercial_name: 'Sabonete Líquido 250ml',
  };
  const cleanDonor = {
    id: 'sku_clean_donor',
    descricao: 'SABONETE LIQUIDO 250ML',
    clean_display_name: 'Sabonete Líquido 250ml',
    categoria_macro: 'Higiene e beleza',
    subcategoria: 'Banho',
    produto_generico: 'Sabonete Líquido',
    product_type_key: 'banho__sabonete_liquido',
    onde_guardamos_efetivo: 'Banheiro',
  };

  const patch = buildMergedWinnerPatch({
    winner: contaminatedWinner,
    absorbed: [cleanDonor],
    nowIso: '2026-04-10T12:00:00.000Z',
  });
  assert.equal(patch.clean_display_name, 'Sabonete Líquido 250ml');
  assert.equal(patch.categoria_macro, 'Higiene e beleza');
  assert.equal(patch.product_type_key, 'banho__sabonete_liquido');

  // Execução completa de deduplicateGlobalCatalogSkus escolhe sku_* e apaga desc_*
  const catalogDocs = new Map<string, Record<string, unknown> & { id: string }>([
    [descLegacy.id, structuredClone(descLegacy)],
    [skuCore.id, structuredClone(skuCore)],
  ]);
  const dedupStore: CatalogDeduplicationStore = {
    listCatalogDocs: async () => Array.from(catalogDocs.values()).map((d) => structuredClone(d)),
    listDeparaReferenceDocs: async () => [],
    listShoppingListReferenceDocs: async () => [],
    applyDeduplicationMutations: async ({ winnerUpdates, deleteCatalogDocIds }) => {
      for (const upd of winnerUpdates) {
        const cur = catalogDocs.get(upd.docId) ?? { id: upd.docId };
        catalogDocs.set(upd.docId, { ...cur, ...upd.patch, id: upd.docId });
      }
      for (const delId of deleteCatalogDocIds) {
        catalogDocs.delete(delId);
      }
    },
  };

  const dedupResult = await deduplicateGlobalCatalogSkus({ dryRun: false }, { store: dedupStore });
  assert.equal(dedupResult.duplicateGroupsCount, 1);
  assert.equal(dedupResult.groups[0]?.winnerId, 'sku_curativo_flex_20un');
  assert.equal(catalogDocs.has('desc_curativo_flex_20un'), false);
  assert.equal(
    catalogDocs.get('sku_curativo_flex_20un')?.clean_display_name,
    'Curativo Adesivo Flex 20un',
  );
});

// =============================================================================
// 4. ENRIQUECIMENTO COMERCIAL: destrava busca ao vivo após cache rejeitado,
//    URL relativa GPA, equivalência g<->ml, visual-only sem GTIN, cache sandbox,
//    busca textual OFF, cooldown de erro transitório e onlyMissingCommercial
// =============================================================================
test('Plausibilidade aceita equivalência 1:1 g<->ml em bebidas/laticínios e resolve URLs relativas GPA + queries progressivas', () => {
  assert.equal(
    resolveRetailerImageUrl('paodeacucar', '/img/uploads/1/500/foto.jpg'),
    'https://static.paodeacucar.com/img/uploads/1/500/foto.jpg',
  );
  assert.equal(
    resolveRetailerImageUrl('stmarche', '//cdn.shopify.com/s/files/prod.jpg'),
    'https://cdn.shopify.com/s/files/prod.jpg',
  );

  const queries = buildProgressiveRetailQueries([
    'Bebida Proteica Sabor Baunilha MarcaExemplo 250g',
  ]);
  assert.equal(queries.length, 3);
  assert.equal(queries[0], 'Bebida Proteica Sabor Baunilha MarcaExemplo 250g');
  assert.ok(queries[2] && !/\b250g\b/i.test(queries[2]));

  const plausibility = evaluateStoreEanRecoveryPlausibility({
    itemDescription: 'BEB PROT MARCAEXEMPLO BAUN 250G',
    cleanDisplayName: 'Bebida Proteica MarcaExemplo Baunilha 250g',
    itemUnit: 'UN',
    categoriaMacro: 'Frios e Laticínios',
    subcategoria: 'Bebidas Lácteas',
    productTypeKey: 'laticinios.bebida_proteica',
    canonicalName: 'Bebida Proteica',
    dimensionalProfile: { price_basis: 'PER_VOLUME', unit: 'L' },
    requireCandidateGtin: true,
    candidate: {
      redeSlug: 'mambo',
      gtin: '7891000100103',
      name: 'Bebida Proteica MarcaExemplo Baunilha 250ml',
      brand: 'MarcaExemplo',
    },
  });

  assert.equal(plausibility.plausible, true);
  assert.ok((plausibility.confidence ?? 0) >= 0.85);
});

test('enrichCatalogMissingEanBatch destrava busca ao vivo após rejeição do cache local, aplica visual-only sem GTIN, reaproveita Sandbox e faz fallback textual OFF + cooldown inteligente', async () => {
  const store = new TestCommercialStore({
    catalogDocs: [
      // SKU 1: cache local tem candidato errado (rejeitado), mas busca ao vivo recupera GTIN + foto
      {
        id: 'sku_cache_rejeitado',
        descricao: 'LIMP MULT MARCAALPHA LIMAO 950ML',
        descricao_original: 'LIMP MULT MARCAALPHA LIMAO 950ML',
        clean_display_name: 'Limpador Multiuso MarcaAlpha Limão 950ml',
        categoria_macro: 'Limpeza',
        subcategoria: 'Limpeza Geral',
        unidade_efetiva: 'UN',
        gtin: null,
        issuer_network_slug: 'mambo',
      },
      // SKU 2: rede retorna match exato de alta confiança sem barcode (ex.: Shopify) -> salva foto/nome mantendo gtin: null
      {
        id: 'sku_visual_sem_gtin',
        descricao: 'LAVA LOUCAS MARCABETA NEUTRO 500ML',
        descricao_original: 'LAVA LOUCAS MARCABETA NEUTRO 500ML',
        clean_display_name: 'Lava-Louças MarcaBeta Neutro 500ml',
        categoria_macro: 'Limpeza',
        subcategoria: 'Cozinha',
        unidade_efetiva: 'UN',
        gtin: null,
        issuer_network_slug: 'stmarche',
      },
      // SKU 3: reaproveita registro já coletado no bluesoft_cosmos_sandbox (custo zero de cota)
      {
        id: 'sku_sandbox_cache',
        descricao: 'FERMENTO EM PO MARCAGAMA 100G',
        descricao_original: 'FERMENTO EM PO MARCAGAMA 100G',
        clean_display_name: 'Fermento em Pó MarcaGama 100g',
        categoria_macro: 'Mercearia',
        subcategoria: 'Fermentos',
        unidade_efetiva: 'UN',
        gtin: null,
      },
      // SKU 4: alimento sem EAN que cai no fallback textual Open Food Facts
      {
        id: 'sku_off_text',
        descricao: 'AVEIA EM FLOCOS MARCADELTA 200G',
        descricao_original: 'AVEIA EM FLOCOS MARCADELTA 200G',
        clean_display_name: 'Aveia em Flocos MarcaDelta 200g',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cereais',
        unidade_efetiva: 'UN',
        gtin: null,
      },
      // SKU 5: já completo (GTIN + commercial_name + brand + image_url) -> pulado por onlyMissingCommercial
      {
        id: '7894900011517',
        descricao: 'REFRIGERANTE COLA 2L',
        gtin: '7894900011517',
        ean: '7894900011517',
        commercial_name: 'Refrigerante Cola 2L',
        brand: 'MarcaCompleta',
        image_url: 'https://cdn.example.com/refri.jpg',
        categoria_macro: 'Bebidas',
        unidade_efetiva: 'UN',
      },
    ],
    // Cache local com candidato irrelevante para sku_cache_rejeitado (medida diferente -> rejeitado!)
    cacheDocs: [
      {
        id: 'cache_bad_1',
        rede_slug: 'mambo',
        name: 'Limpador Multiuso MarcaAlpha Limão 200ml',
        brand: 'MarcaAlpha',
        gtin: '7896005200012',
      },
    ],
    sandboxDocs: [
      {
        id: 'sandbox_fermento',
        provider: 'BLUESOFT_COSMOS',
        gtin: '7891000315507',
        description: 'Fermento em Pó Químico MarcaGama 100g',
        brand_name: 'MarcaGama',
        thumbnail: 'https://cdn-cosmos.bluesoft.com.br/products/7891000315507',
      },
    ],
  });

  let liveCallsForSkippedComplete = 0;

  const summary = await enrichCatalogMissingEanBatch(
    { force: false, onlyMissingCommercial: true, limit: 20 },
    {
      store,
      enableLiveStoreLookup: true,
      enableAiVerification: false,
      openFoodFactsDelayMs: 0,
      storeLookupJitterMs: 0,
      storeSearchFn: async ({ redeSlug, queries, gtin }) => {
        if (gtin === '7894900011517') {
          liveCallsForSkippedComplete += 1;
          return [];
        }
        const q = (queries[0] ?? '').toUpperCase();
        if (redeSlug === 'mambo' && q.includes('MARCAALPHA')) {
          return [
            {
              rede_slug: 'mambo',
              gtin: '7891035800214',
              name: 'Limpador Multiuso MarcaAlpha Limão 950ml',
              brand: 'MarcaAlpha',
              image_url: 'https://www.mambo.com.br/images/limpador.jpg',
              store_category_path: 'Limpeza > Limpeza Geral',
              origin: 'live_api',
            },
          ];
        }
        if (redeSlug === 'stmarche' && q.includes('MARCABETA')) {
          return [
            {
              rede_slug: 'stmarche',
              gtin: null,
              name: 'Lava-Louças MarcaBeta Neutro 500ml',
              brand: 'MarcaBeta',
              image_url: 'https://marche.com.br/cdn/lava-loucas.jpg',
              store_category_path: 'Limpeza > Cozinha',
              origin: 'live_api',
            },
          ];
        }
        return [];
      },
      fetchFn: async (url) => {
        const urlStr = String(url);
        if (urlStr.includes('br.openfoodfacts.org/cgi/search.pl') && urlStr.includes('MarcaDelta')) {
          return new Response(
            JSON.stringify({
              products: [
                {
                  code: '7896004006253',
                  product_name_pt: 'Aveia em Flocos MarcaDelta 200g',
                  brands: 'MarcaDelta',
                  quantity: '200g',
                  image_front_url: 'https://images.openfoodfacts.org/aveia-200g.jpg',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ products: [] }), { status: 200 });
      },
    },
  );

  // SKU 5 completo foi pulado sem nenhuma chamada
  assert.equal(liveCallsForSkippedComplete, 0);
  assert.equal(summary.already_complete_skipped, 1);

  // SKU 1 destravou busca ao vivo após cache rejeitado e recuperou GTIN + foto
  const sku1 = store.catalog.get('sku_cache_rejeitado');
  assert.equal(sku1?.gtin, '7891035800214');
  assert.equal(sku1?.image_url, 'https://www.mambo.com.br/images/limpador.jpg');

  // SKU 2 recebeu foto/título/marca sem GTIN mantendo gtin: null e gtin_source: "none"
  const sku2 = store.catalog.get('sku_visual_sem_gtin');
  assert.equal(sku2?.gtin, null);
  assert.equal(sku2?.gtin_source, 'none');
  assert.equal(sku2?.image_url, 'https://marche.com.br/cdn/lava-loucas.jpg');
  assert.equal(sku2?.brand, 'MarcaBeta');

  // SKU 3 reaproveitou cache local do Sandbox
  const sku3 = store.catalog.get('sku_sandbox_cache');
  assert.equal(sku3?.gtin, '7891000315507');
  assert.equal(sku3?.enrichment_source, 'bluesoft_cosmos');

  // SKU 4 recuperou GTIN + foto via busca textual Open Food Facts
  const sku4 = store.catalog.get('sku_off_text');
  assert.equal(sku4?.gtin, '7896004006253');
  assert.equal(sku4?.enrichment_source, 'open_food_facts');
  assert.equal(sku4?.image_url, 'https://images.openfoodfacts.org/aveia-200g.jpg');

  // Erro transitório mantém ean_lookup_status: 'pending' em vez de cooldown de 30 dias ('not_found')
  const transientStore = new TestCommercialStore({
    catalogDocs: [
      {
        id: 'sku_transient_err',
        descricao: 'SABAO EM PO MARCAZETA 1KG',
        clean_display_name: 'Sabão em Pó MarcaZeta 1kg',
        categoria_macro: 'Limpeza',
        unidade_efetiva: 'UN',
        gtin: null,
      },
    ],
  });
  await enrichCatalogMissingEanBatch(
    { force: false, limit: 5 },
    {
      store: transientStore,
      enableLiveStoreLookup: true,
      enableAiVerification: false,
      openFoodFactsDelayMs: 0,
      storeLookupJitterMs: 0,
      fetchFn: async () => new Response('Service Unavailable', { status: 503 }),
    },
  );
  assert.equal(transientStore.catalog.get('sku_transient_err')?.ean_lookup_status, 'pending');
});

// =============================================================================
// 5. ADMIN BATCH: skip_propagation + batchMergeDocuments (WriteBatch) + manual_override
// =============================================================================
test('POST /api/admin/curation/auto-classify com skip_propagation:true usa batchMergeDocuments, respeita manual_override e retorna updatedCatalogIds sem disparar propagação', async () => {
  const docs = new Map<string, Record<string, unknown> & { id: string }>([
    [
      'sku_batch_1',
      {
        id: 'sku_batch_1',
        descricao: 'ARROZ BRANCO TIPO 1 5KG',
        descricao_original: 'ARROZ BRANCO TIPO 1 5KG',
        unidade_comercial: 'UN',
      },
    ],
    [
      'sku_batch_locked',
      {
        id: 'sku_batch_locked',
        descricao: 'CAFE TORRADO 500G',
        manual_override: true,
        categoria_macro: 'Bebidas',
        product_type_key: 'cafe_e_cha__cafe',
      },
    ],
  ]);

  let batchMergeCalls = 0;
  let txMergeCalls = 0;
  let propagationReads = 0;

  const adapter: AdminOperationsAdapter = {
    listCollectionDocs: async (path) => {
      if (path === 'product_taxonomy') {
        return [
          {
            id: 'graos_e_cereais__arroz',
            active: true,
            product_type_key: 'graos_e_cereais__arroz',
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Grãos e Cereais',
            produto_generico: 'Arroz',
            onde_guardamos_efetivo: 'Despensa/Armário',
          },
        ];
      }
      return Array.from(docs.values()).map((d) => structuredClone(d));
    },
    getCollectionDoc: async (_path, docId) => {
      const d = docs.get(docId);
      return d ? structuredClone(d) : null;
    },
    mergeDocumentInTransaction: async (_path, docId, updater) => {
      txMergeCalls += 1;
      const cur = docs.get(docId) ?? null;
      const patch = updater(cur);
      const merged = { ...(cur ?? {}), ...patch, id: docId };
      docs.set(docId, merged);
      return merged;
    },
    batchMergeDocuments: async (_path, writes) => {
      batchMergeCalls += 1;
      for (const w of writes) {
        const cur = docs.get(w.docId) ?? { id: w.docId };
        docs.set(w.docId, { ...cur, ...w.patch, id: w.docId });
      }
      return { committedCount: writes.length, batchesCommitted: 1 };
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminOperationsRouter({
      adapter,
      apiToken: 'test-token',
      curationAiSuggester: async () => ({
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos e Cereais',
        produto_generico: 'Arroz',
        product_type_key: 'graos_e_cereais__arroz',
        product_type_label: 'Arroz',
        onde_guardamos_efetivo: 'Despensa/Armário',
        clean_display_name: 'Arroz Branco Tipo 1 5kg',
        model: 'gemini-3.5-flash-lite',
        confidence: 0.96,
      }),
      propagationStore: {
        listCatalogDocs: async () => {
          propagationReads += 1;
          return [];
        },
        listUserIds: async () => {
          propagationReads += 1;
          return [];
        },
        listUserExpandedItems: async () => [],
        listUserPreferences: async () => [],
        commitBatchWrites: async () => ({
          batchesCommitted: 0,
          operationsCommitted: 0,
        }),
      },
    }),
  );

  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/curation/auto-classify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        source: 'global_products_catalog',
        scope: 'pending',
        dry_run: false,
        limit: 15,
        offset: 0,
        skip_propagation: true,
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      updatedCatalogIds?: string[];
      stats?: { users_synced?: number };
    };
    assert.equal(body.ok, true);
    assert.deepEqual(body.updatedCatalogIds, ['sku_batch_1']);
    assert.equal(batchMergeCalls, 1);
    assert.equal(txMergeCalls, 0);
    assert.equal(propagationReads, 0);
    assert.equal(docs.get('sku_batch_locked')?.product_type_key, 'cafe_e_cha__cafe');
  } finally {
    server.close();
  }
});
