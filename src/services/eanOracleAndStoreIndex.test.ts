import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import express from 'express';
import { createAdminEanOracleAndIndexRouter } from '../functions/eanOracleAndIndexRoutes.ts';
import {
  enrichCatalogMissingEanBatch,
  type CatalogCommercialEnricherStore,
  type FetchLike,
  type StoreEanIndexLookupHit,
} from './catalogCommercialEnricher.ts';
import {
  ALLOWED_EAN_ORACLE_HOSTS,
  buildEanOracleSearchUrl,
  EAN_ORACLE_CASCADE_ORDER,
  EAN_ORACLE_PROVIDERS,
  evaluateOracleBrandAndMeasureMatch,
  evaluateOracleCandidateMasterDataGates,
  evaluateOracleCriticalModifierSymmetry,
  evaluateOracleIndustrializedEligibility,
  extractOracleNormalizedMeasure,
  runEanOracleCascadeBatch,
  type EanOracleStore,
  type EanOracleVtexCandidate,
} from './eanOracleCascadeService.ts';
import {
  getQuoteTaxonomyCandidates,
  type QuoteCandidatesDataSnapshot,
  type QuoteTaxonomyCandidatesStore,
} from './quoteTaxonomyCandidatesService.ts';
import { SUPPORTED_RETAILER_SLUGS } from './discoveryGraphService.ts';
import {
  buildStoreCategoryTaxonomyMatcher,
  buildStoreSkuIndexDocId,
  computeVtexSafePageWindow,
  extractGpaThreeTierPrices,
  extractVtexSubcategoryLeaves,
  extractVtexThreeTierPrices,
  InMemoryStoreSkuIndexStore,
  normalizeStoreSkuIndexRecord,
  parseStMarcheProductsBatchPage,
  resolveThreeTierPrices,
  STORE_EAN_INDEXED_NETWORKS,
  STORE_SKU_INDEX_COLLECTION,
  STORE_SKU_INDEXED_NETWORKS,
  syncSpStoreEanIndexAndBatchPrices,
  VTEX_MAX_SEARCH_WINDOW_ITEMS,
  type IndexedMarketOfferUpsert,
  type StoreEanIndexCheckpointDoc,
  type StoreEanIndexRecord,
  type StoreEanIndexStore,
  type StoreEanIndexedNetworkSlug,
  type StoreSkuIndexRecord,
} from './storeEanIndexService.ts';
import type { ProductTaxonomyNodeDoc } from './taxonomyCommercialEnricher.ts';

class InMemoryEanOracleStore implements EanOracleStore {
  readonly docs = new Map<string, Record<string, unknown> & { id: string }>();
  readonly patches = new Map<string, Record<string, unknown>>();
  readonly taxonomyDocs: ProductTaxonomyNodeDoc[];
  lastBatchStatus: Record<string, unknown> | null = null;

  constructor(
    catalogDocs: ReadonlyArray<Record<string, unknown> & { id: string }>,
    taxonomyDocs: ReadonlyArray<ProductTaxonomyNodeDoc> = [],
  ) {
    for (const d of catalogDocs) {
      this.docs.set(d.id, { ...d });
    }
    this.taxonomyDocs = [...taxonomyDocs];
  }

  async listCatalogDocs(): Promise<Array<Record<string, unknown> & { id: string }>> {
    return Array.from(this.docs.values()).map((d) => ({ ...d }));
  }

  async getCatalogDoc(docId: string): Promise<(Record<string, unknown> & { id: string }) | null> {
    const found = this.docs.get(docId);
    return found ? { ...found } : null;
  }

  async findExistingCatalogOwnerByEan(ean: string, excludeDocId?: string): Promise<string | null> {
    for (const [id, doc] of this.docs.entries()) {
      if (id === excludeDocId) continue;
      if (doc.ean === ean || doc.gtin === ean || id === ean) {
        return id;
      }
    }
    return null;
  }

  async patchCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    const prev = this.docs.get(docId) ?? { id: docId };
    const merged = { ...prev, ...patch, id: docId };
    this.docs.set(docId, merged);
    this.patches.set(docId, { ...(this.patches.get(docId) ?? {}), ...patch });
  }

  async listTaxonomyDocs(): Promise<ProductTaxonomyNodeDoc[]> {
    return this.taxonomyDocs;
  }

  async saveBatchStatus(status: Record<string, unknown>): Promise<void> {
    this.lastBatchStatus = { ...status };
  }

  async getBatchStatus(): Promise<Record<string, unknown> | null> {
    return this.lastBatchStatus;
  }
}

class InMemoryStoreEanIndexStore implements StoreEanIndexStore {
  readonly indexMap = new Map<string, StoreEanIndexRecord>();
  readonly marketOffersMap = new Map<string, IndexedMarketOfferUpsert>();
  readonly stMarcheDepara = new Map<
    string,
    { catalog_id: string | null; product_type_key: string | null }
  >();
  checkpoint: StoreEanIndexCheckpointDoc | null = null;

  async upsertIndexRecordsBatch(records: ReadonlyArray<StoreEanIndexRecord>): Promise<number> {
    for (const rec of records) {
      this.indexMap.set(`${rec.network}__${rec.ean}`, { ...rec });
    }
    return records.length;
  }

  async upsertMarketOffersBatch(offers: ReadonlyArray<IndexedMarketOfferUpsert>): Promise<number> {
    for (const off of offers) {
      this.marketOffersMap.set(off.docId, { ...off });
    }
    return offers.length;
  }

  async lookupByEan(
    ean: string,
  ): Promise<Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>> {
    const out: Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>> = {};
    for (const net of STORE_EAN_INDEXED_NETWORKS) {
      const hit = this.indexMap.get(`${net}__${ean}`);
      if (hit) out[net] = hit;
    }
    return out;
  }

  async lookupBatchByEans(
    eans: ReadonlyArray<string>,
  ): Promise<Map<string, Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>>> {
    const map = new Map<
      string,
      Partial<Record<StoreEanIndexedNetworkSlug, StoreEanIndexRecord>>
    >();
    for (const ean of eans) {
      const hits = await this.lookupByEan(ean);
      if (Object.keys(hits).length > 0) {
        map.set(ean, hits);
      }
    }
    return map;
  }

  async listAllEntries(): Promise<StoreEanIndexRecord[]> {
    return Array.from(this.indexMap.values());
  }

  async listStMarcheDeparaSkus(): Promise<
    Map<string, { catalog_id: string | null; product_type_key: string | null }>
  > {
    return this.stMarcheDepara;
  }

  async getCheckpoint(): Promise<StoreEanIndexCheckpointDoc | null> {
    return this.checkpoint;
  }

  async saveCheckpoint(checkpoint: StoreEanIndexCheckpointDoc): Promise<void> {
    this.checkpoint = checkpoint;
  }
}

class InMemoryQuoteSnapshotStore implements QuoteTaxonomyCandidatesStore {
  private readonly snapshot: QuoteCandidatesDataSnapshot;

  constructor(snapshot: QuoteCandidatesDataSnapshot) {
    this.snapshot = snapshot;
  }

  async loadSnapshot(): Promise<QuoteCandidatesDataSnapshot> {
    return this.snapshot;
  }
}

function buildTaxonomyNode(overrides: Partial<ProductTaxonomyNodeDoc> & { product_type_key: string }): ProductTaxonomyNodeDoc {
  const { product_type_key, ...rest } = overrides;
  return {
    id: product_type_key,
    produto_generico: 'Produto Teste',
    product_type_label: 'Produto Teste',
    categoria_macro: 'Mercearia',
    subcategoria: 'Geral',
    onde_guardamos_efetivo: 'Despensa',
    status: 'active',
    dimensional_profile: {
      price_basis: 'PER_PACK',
      unit: 'un',
      typical_net_quantity_base: 0.5,
      base_unit: 'kg',
    },
    ...rest,
    product_type_key,
  } as ProductTaxonomyNodeDoc;
}

describe('Bloco 1 — Oráculo de EAN em Cascata (4 Travas de Master Data + Isolamento de Bastidores)', () => {
  it('Trava (a): bloqueia itens PER_WEIGHT, Hortifrúti, sem marca identificável ou sem medida de embalagem', () => {
    const weighableMeat = evaluateOracleIndustrializedEligibility({
      id: 'sku_carne_granel',
      descricao: 'Patinho Bovino Resfriado Kg',
      brand: 'Friboi',
      price_basis: 'PER_WEIGHT',
      unidade_efetiva: 'KG',
      categoria_macro: 'Carnes, Aves e Pescados',
      subcategoria: 'Carnes Bovinas',
      product_type_key: 'carnes_bovinas__patinho',
    });
    assert.equal(weighableMeat.eligible, false);
    assert.equal(weighableMeat.rejectionCode, 'weighable_or_hortifruti_blocked');

    const hortifrutiPack = evaluateOracleIndustrializedEligibility({
      id: 'sku_tomate_bandeja',
      descricao: 'Tomate Grape Bandeja 180g',
      brand: 'Trebeschi',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Hortifrúti',
      subcategoria: 'Legumes',
      product_type_key: 'legumes__tomate_grape',
    });
    assert.equal(hortifrutiPack.eligible, false);
    assert.equal(hortifrutiPack.rejectionCode, 'weighable_or_hortifruti_blocked');

    const missingBrand = evaluateOracleIndustrializedEligibility({
      id: 'sku_sem_marca',
      descricao: 'Café Torrado e Moído Tradicional 500g',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Mercearia',
      subcategoria: 'Cafés',
      product_type_key: 'cafes__cafe_torrado_e_moido',
    });
    assert.equal(missingBrand.eligible, false);
    assert.equal(missingBrand.rejectionCode, 'missing_identifiable_brand');

    const missingMeasure = evaluateOracleIndustrializedEligibility({
      id: 'sku_sem_medida',
      descricao: 'Café Torrado e Moído Tradicional Pacote',
      brand: 'Pilão',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Mercearia',
      subcategoria: 'Cafés',
      product_type_key: 'cafes__cafe_torrado_e_moido',
    });
    assert.equal(missingMeasure.eligible, false);
    assert.equal(missingMeasure.rejectionCode, 'missing_identifiable_measure');

    const validIndustrialized = evaluateOracleIndustrializedEligibility({
      id: 'sku_industrializado_ok',
      descricao: 'Café Torrado e Moído Tradicional 500g',
      brand: 'Pilão',
      price_basis: 'PER_PACK',
      unidade_efetiva: 'UN',
      categoria_macro: 'Mercearia',
      subcategoria: 'Cafés',
      product_type_key: 'cafes__cafe_torrado_e_moido',
    });
    assert.equal(validIndustrialized.eligible, true);
    assert.equal(validIndustrialized.resolvedMeasure?.valueBase, 500);
    assert.equal(validIndustrialized.resolvedMeasure?.baseUnit, 'g');
  });

  it('Trava (b): exige marca compatível e tolerância máxima estrita de ±5% na medida líquida normalizada (g/ml/un)', () => {
    const target500g = extractOracleNormalizedMeasure(['500g']);
    assert.ok(target500g);

    // +4% (520g vs 500g) -> dentro de ±5% -> aceito
    const within5Pct = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Pilão',
      targetMeasure: target500g,
      candidateBrand: 'PILAO',
      candidateTitle: 'Café Torrado e Moído Pilão 520g',
    });
    assert.equal(within5Pct.compatible, true);

    // +6% (530g vs 500g) -> acima de ±5% -> bloqueado
    const above5Pct = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Pilão',
      targetMeasure: target500g,
      candidateBrand: 'Pilão',
      candidateTitle: 'Café Torrado e Moído Pilão 530g',
    });
    assert.equal(above5Pct.compatible, false);
    assert.equal(above5Pct.rejectionCode, 'measure_out_of_tolerance');

    // Equivalência física de unidade base: 1L == 1000ml (0% diff) -> aceito
    const target1L = extractOracleNormalizedMeasure(['1L']);
    assert.ok(target1L);
    const sameVolume = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Piracanjuba',
      targetMeasure: target1L,
      candidateBrand: 'Piracanjuba',
      candidateTitle: 'Leite UHT Integral Piracanjuba 1000ml',
    });
    assert.equal(sameVolume.compatible, true);

    // Dimensões físicas distintas (500g vs 500ml) -> bloqueado
    const wrongDimension = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Pilão',
      targetMeasure: target500g,
      candidateBrand: 'Pilão',
      candidateTitle: 'Bebida Láctea Café Pilão 500ml',
    });
    assert.equal(wrongDimension.compatible, false);
    assert.equal(wrongDimension.rejectionCode, 'measure_out_of_tolerance');

    // Marca divergente (Piracanjuba vs Italac) -> bloqueado
    const wrongBrand = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Piracanjuba',
      targetMeasure: target1L,
      candidateBrand: 'Italac',
      candidateTitle: 'Leite UHT Integral Italac 1L',
    });
    assert.equal(wrongBrand.compatible, false);
    assert.equal(wrongBrand.rejectionCode, 'brand_mismatch');

    // Multipack 6x200g vs unitário 1,2kg -> bloqueado
    const targetSingle1200g = extractOracleNormalizedMeasure(['1,2kg']);
    assert.ok(targetSingle1200g);
    const multipackVsSingle = evaluateOracleBrandAndMeasureMatch({
      targetBrand: 'Danone',
      targetMeasure: targetSingle1200g,
      candidateBrand: 'Danone',
      candidateTitle: 'Iogurte Danone 6x200g',
    });
    assert.equal(multipackVsSingle.compatible, false);
  });

  it('Trava (c): impõe simetria bidirecional em todos os modificadores críticos (zero, diet, light, sem lactose/lacfree, desnatado, integral, descafeinado, sem açúcar, sem glúten)', () => {
    const cases: Array<{ a: string; b: string; expectedSymmetric: boolean }> = [
      {
        a: 'Refrigerante Guaraná Antarctica 2L',
        b: 'Refrigerante Guaraná Antarctica Zero 2L',
        expectedSymmetric: false,
      },
      {
        a: 'Geleia de Morango Queensberry 320g',
        b: 'Geleia de Morango Diet Queensberry 280g',
        expectedSymmetric: false,
      },
      {
        a: 'Requeijão Cremoso Vigor Tradicional 200g',
        b: 'Requeijão Cremoso Vigor Light 200g',
        expectedSymmetric: false,
      },
      {
        a: 'Leite UHT Integral Piracanjuba 1L',
        b: 'Leite UHT Integral Zero Lactose Piracanjuba 1L',
        expectedSymmetric: false,
      },
      {
        a: 'Leite UHT Sem Lactose Verde Campo 1L',
        b: 'Leite UHT Lacfree Verde Campo 1L',
        expectedSymmetric: true,
      },
      {
        a: 'Leite UHT Desnatado Molico 1L',
        b: 'Leite UHT Semidesnatado Molico 1L',
        expectedSymmetric: false,
      },
      {
        a: 'Arroz Branco Tio João 1kg',
        b: 'Arroz Integral Tio João 1kg',
        expectedSymmetric: false,
      },
      {
        a: 'Café Torrado e Moído Melitta 500g',
        b: 'Café Torrado e Moído Descafeinado Melitta 500g',
        expectedSymmetric: false,
      },
      {
        a: 'Suco de Laranja Natural One 900ml',
        b: 'Suco de Laranja Sem Adição de Açúcar Natural One 900ml',
        expectedSymmetric: false,
      },
      {
        a: 'Macarrão Penne Barilla 500g',
        b: 'Macarrão Penne Sem Glúten Barilla 500g',
        expectedSymmetric: false,
      },
      {
        a: 'Café Torrado e Moído Descafeinado Melitta 250g',
        b: 'Cafe Torrado e Moido Melitta Descafeinado Vacuo 250g',
        expectedSymmetric: true,
      },
    ];

    for (const tc of cases) {
      const res = evaluateOracleCriticalModifierSymmetry(tc.a, tc.b);
      assert.equal(
        res.symmetric,
        tc.expectedSymmetric,
        `Falha de simetria entre "${tc.a}" e "${tc.b}": assimetrias=${res.asymmetricModifiers.join(',')}`,
      );
    }

    // Rejeita candidato completo quando modificador crítico é assimétrico
    const cand: EanOracleVtexCandidate = {
      provider: 'angeloni',
      ean: '7891991010856',
      productId: '100',
      skuId: '1001',
      productName: 'Refrigerante Guaraná Antarctica Zero 2L',
      skuName: null,
      brand: 'Antarctica',
      categories: ['/Bebidas/Refrigerantes/'],
      measurementUnit: 'un',
      unitMultiplier: 1,
    };
    const gateEval = evaluateOracleCandidateMasterDataGates({
      targetDisplayDescription: 'Refrigerante Guaraná Antarctica 2L',
      targetExpandedDescription: 'Refrigerante Guaraná Antarctica 2L',
      targetBrand: 'Antarctica',
      targetMeasure: extractOracleNormalizedMeasure(['2L'])!,
      candidate: cand,
    });
    assert.equal(gateEval.accepted, false);
    assert.equal(gateEval.rejectionCode, 'critical_modifier_asymmetry');
    assert.ok(gateEval.asymmetricModifiers.includes('zero'));
  });

  it('Cascata (Angeloni → Super Muffato → Giga), normalização 100% ASCII, Trava (d) Antiduplicidade → Mesa de Curadoria e exclusão total das redes auxiliares da cotação', async () => {
    assert.deepEqual(EAN_ORACLE_CASCADE_ORDER, ['angeloni', 'supermuffato', 'gigaatacado']);
    for (const aux of EAN_ORACLE_CASCADE_ORDER) {
      assert.equal(
        (SUPPORTED_RETAILER_SLUGS as ReadonlyArray<string>).includes(aux),
        false,
        `Rede auxiliar ${aux} jamais pode constar nas redes de cotação!`,
      );
      assert.equal(
        (STORE_EAN_INDEXED_NETWORKS as ReadonlyArray<string>).includes(aux),
        false,
        `Rede auxiliar ${aux} jamais pode entrar em store_ean_index!`,
      );
    }

    // Verifica normalização ASCII sem acentos na URL do Oráculo
    const builtUrl = buildEanOracleSearchUrl(
      EAN_ORACLE_PROVIDERS[0]!,
      'Café Torrado & Moído Três Corações Seleção 500g (Vácuo)',
    );
    assert.ok(builtUrl);
    assert.equal(/[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/u.test(builtUrl.asciiQuery), false);
    assert.equal(/[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/u.test(builtUrl.url), false);
    assert.equal(ALLOWED_EAN_ORACLE_HOSTS.has('www.angeloni.com.br'), true);

    // Simula lote com 3 SKUs:
    // 1) sku_owner_existing: já possui EAN 7891000100103
    // 2) sku_find_on_giga: Angeloni retorna vazio, Muffato retorna vazio, Giga retorna EAN 7896005800027 válido -> enriquecido!
    // 3) sku_collision: Angeloni retorna EAN 7891000100103 (já pertencente a sku_owner_existing) -> Trava (d) bloqueia e sinaliza Mesa de Curadoria!
    const oracleStore = new InMemoryEanOracleStore([
      {
        id: 'sku_owner_existing',
        clean_display_name: 'Leite Condensado Moça 395g',
        brand: 'Moça',
        ean: '7891000100103',
        gtin: '7891000100103',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Doces e Sobremesas',
        product_type_key: 'doces_e_sobremesas__leite_condensado',
      },
      {
        id: 'sku_collision',
        clean_display_name: 'Leite Condensado Integral Moça Lata 395g',
        brand: 'Moça',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Doces e Sobremesas',
        product_type_key: 'doces_e_sobremesas__leite_condensado',
      },
      {
        id: 'sku_find_on_giga',
        clean_display_name: 'Café Torrado e Moído Tradicional Pilão 500g',
        brand: 'Pilão',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés',
        product_type_key: 'cafes__cafe_torrado_e_moido',
      },
    ]);

    const calledHostsOrderByQuery: Record<string, string[]> = {};
    const mockOracleFetch: FetchLike = async (input) => {
      const urlObj = new URL(String(input));
      const ft = urlObj.searchParams.get('ft') ?? '';
      // Garante 100% ASCII na query enviada na rede
      assert.equal(/[^\x00-\x7F]/.test(ft), false, `Query com acento vazou na URL: ${ft}`);

      const bucketKey = ft.toLowerCase().includes('pilao') ? 'pilao' : 'moca';
      calledHostsOrderByQuery[bucketKey] = calledHostsOrderByQuery[bucketKey] ?? [];
      calledHostsOrderByQuery[bucketKey]!.push(urlObj.hostname);

      if (bucketKey === 'moca' && urlObj.hostname === 'www.angeloni.com.br') {
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              {
                productId: '991',
                productName: 'Leite Condensado Integral Moça Lata 395g',
                brand: 'Moça',
                categories: ['/Mercearia/Doces/'],
                items: [
                  {
                    itemId: '9910',
                    nameComplete: 'Leite Condensado Integral Moça Lata 395g',
                    ean: '7891000100103',
                    measurementUnit: 'un',
                    unitMultiplier: 1,
                  },
                ],
              },
            ]),
        } as unknown as Response;
      }

      if (bucketKey === 'pilao' && urlObj.hostname === 'www.gigaatacado.com.br') {
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              {
                productId: '772',
                productName: 'Café Torrado e Moído Tradicional Pilão 500g',
                brand: 'Pilão',
                categories: ['/Mercearia/Cafés/'],
                items: [
                  {
                    itemId: '7720',
                    nameComplete: 'Café Torrado e Moído Tradicional Pilão 500g',
                    ean: '7896089011357',
                    measurementUnit: 'un',
                    unitMultiplier: 1,
                  },
                ],
              },
            ]),
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        text: async () => '[]',
      } as unknown as Response;
    };

    const summary = await runEanOracleCascadeBatch(
      { limit: 10, concurrency: 1 },
      { store: oracleStore, fetchFn: mockOracleFetch, jitterMs: 0 },
    );

    assert.equal(summary.enriched_count, 1);
    assert.equal(summary.enriched_by_provider.gigaatacado, 1);
    assert.equal(summary.collisions_flagged_to_curation, 1);

    // Verifica a ordem da cascata em sku_find_on_giga: Angeloni -> Super Muffato -> Giga Atacado
    assert.deepEqual(calledHostsOrderByQuery.pilao, [
      'www.angeloni.com.br',
      'www.supermuffato.com.br',
      'www.gigaatacado.com.br',
    ]);
    // E o short-circuit imediato no Angeloni quando houve match (colisão tratada sem consultar Muffato/Giga)
    assert.deepEqual(calledHostsOrderByQuery.moca, ['www.angeloni.com.br']);

    // SKU enriquecido pelo Giga recebeu o EAN sem poluir store_offers
    const enrichedDoc = await oracleStore.getCatalogDoc('sku_find_on_giga');
    assert.equal(enrichedDoc?.ean, '7896089011357');
    assert.equal(enrichedDoc?.gtin_source, 'ean_oracle_cascade');
    assert.equal(enrichedDoc?.ean_oracle_provider, 'gigaatacado');
    assert.equal(enrichedDoc?.store_offers, undefined);

    // Trava (d): SKU em colisão NUNCA recebeu o EAN duplicado e foi sinalizado para a Mesa de Curadoria
    const collidedDoc = await oracleStore.getCatalogDoc('sku_collision');
    assert.equal(collidedDoc?.ean, undefined);
    assert.equal(collidedDoc?.gtin, undefined);
    assert.equal(collidedDoc?.needs_curation, true);
    assert.equal(collidedDoc?.needs_review, true);
    assert.equal(collidedDoc?.ean_oracle_status, 'collision_flagged');
    const collisionInfo = collidedDoc?.ean_oracle_collision as Record<string, unknown>;
    assert.equal(collisionInfo.collided_ean, '7891000100103');
    assert.equal(collisionInfo.existing_owner_id, 'sku_owner_existing');
  });

  it('filtra itens inelegíveis sem consumir batchLimit, registra motivos agrupados de skip e extrai marca/medida por fallback de description/canonical_name', async () => {
    const oracleStore = new InMemoryEanOracleStore([
      // 4 itens inelegíveis ordenados no início da fila (00_.. a 03_..)
      {
        id: '00_pesavel_acougue',
        canonical_name: 'Alcatra Bovina Resfriada Kg',
        price_basis: 'PER_WEIGHT',
        unidade_efetiva: 'KG',
        categoria_macro: 'Carnes, Aves e Pescados',
        subcategoria: 'Carnes Bovinas',
      },
      {
        id: '01_hortifruti_tomate',
        canonical_name: 'Tomate Grape Trebeschi 180g',
        brand: 'Trebeschi',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Legumes',
      },
      {
        id: '02_sem_medida',
        canonical_name: 'Molho de Tomate Tradicional Heinz Sachê',
        brand: 'Heinz',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Molhos',
      },
      {
        id: '03_generico_sem_marca',
        description: 'Café Torrado e Moído Tradicional 500g',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Cafés',
        product_type_key: 'cafes__cafe_torrado_e_moido',
      },
      // 3 industrializados elegíveis SEM campos estruturados `brand`/`tamanho`, apenas em `description`/`canonical_name`
      {
        id: '04_azeite_fallback_texto',
        description: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Óleos e Azeites',
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
      },
      {
        id: '05_suco_marca_composta_fallback',
        canonical_name: 'Suco de Laranja Integral Natural One 900ml',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Bebidas',
        subcategoria: 'Sucos',
        product_type_key: 'sucos__suco_de_laranja',
      },
      {
        id: '06_arroz_fora_do_limite_2',
        canonical_name: 'Arroz Branco Tipo 1 Tio João 1kg',
        price_basis: 'PER_PACK',
        unidade_efetiva: 'UN',
        categoria_macro: 'Mercearia',
        subcategoria: 'Arroz',
        product_type_key: 'arroz__arroz_branco',
      },
    ]);

    const queriedUrls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      const urlObj = new URL(String(input));
      const ft = (urlObj.searchParams.get('ft') ?? '').toLowerCase();
      queriedUrls.push(`${urlObj.hostname}?ft=${ft}`);

      if (urlObj.hostname === 'www.angeloni.com.br' && ft.includes('andorinha')) {
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              // Candidato errado de marca (Gallo) -> Trava (b) deve rejeitar mesmo no modo fallback!
              {
                productId: '1',
                productName: 'Azeite de Oliva Extra Virgem Gallo 500ml',
                brand: 'Gallo',
                categories: ['/Mercearia/Azeites/'],
                items: [{ itemId: '10', ean: '5601012000100', measurementUnit: 'un' }],
              },
              // Candidato correto (Andorinha 500ml) -> Trava (b) aceita!
              {
                productId: '2',
                productName: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
                brand: 'Andorinha',
                categories: ['/Mercearia/Azeites/'],
                items: [{ itemId: '20', ean: '5601216120152', measurementUnit: 'un' }],
              },
            ]),
        } as unknown as Response;
      }

      if (urlObj.hostname === 'www.angeloni.com.br' && ft.includes('natural one')) {
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              // Candidato com modificador assimétrico (sem açúcar vs não especificado) ou marca errada é bloqueado, e Natural One 900ml é aceito
              {
                productId: '3',
                productName: 'Suco de Laranja Integral Natural One 900ml',
                brand: 'Natural One',
                categories: ['/Bebidas/Sucos/'],
                items: [{ itemId: '30', ean: '7898945172103', measurementUnit: 'un' }],
              },
            ]),
        } as unknown as Response;
      }

      return { ok: true, status: 200, text: async () => '[]' } as unknown as Response;
    };

    const summary = await runEanOracleCascadeBatch(
      { limit: 2, concurrency: 1 },
      { store: oracleStore, fetchFn: mockFetch, jitterMs: 0 },
    );

    // Os 4 inelegíveis no topo NÃO consumiram o batchLimit=2!
    assert.equal(summary.missing_ean_candidates, 7);
    assert.equal(summary.eligible_missing_ean, 3);
    assert.equal(summary.skipped_ineligible, 4);
    assert.deepEqual(summary.skipped_breakdown, {
      skipped_per_weight: 1,
      skipped_hortifruti: 1,
      skipped_no_measure: 1,
      skipped_no_brand: 1,
      skipped_out_of_scope: 0,
    });
    assert.equal(summary.processed_in_batch, 2);
    assert.equal(summary.enriched_count, 2);
    assert.equal(summary.remaining_missing_ean, 1);
    assert.equal(summary.next_offset, 2);

    // Nenhum item skipped disparou consulta HTTP externa
    assert.equal(
      queriedUrls.some(
        (u) => u.includes('alcatra') || u.includes('tomate') || u.includes('heinz') || u.includes('pilao'),
      ),
      false,
    );

    const azeiteEnriched = await oracleStore.getCatalogDoc('04_azeite_fallback_texto');
    assert.equal(azeiteEnriched?.ean, '5601216120152');
    assert.equal(azeiteEnriched?.ean_oracle_matched_brand, 'Andorinha');

    const sucoEnriched = await oracleStore.getCatalogDoc('05_suco_marca_composta_fallback');
    assert.equal(sucoEnriched?.ean, '7898945172103');
    assert.equal(sucoEnriched?.ean_oracle_matched_brand, 'Natural One');
  });
});

describe('Bloco 2 — Índice Determinístico store_ean_index nas Redes SP + Batch St. Marche + Resolução na Cotação sem IA', () => {
  it('respeita o limite de 2.500 produtos por query na paginação por subcategoria VTEX e extrai folhas de category/tree/3', () => {
    const firstWindow = computeVtexSafePageWindow(0, 50);
    assert.deepEqual(firstWindow, { from: 0, to: 49 });

    const lastAllowedWindow = computeVtexSafePageWindow(49, 50);
    assert.deepEqual(lastAllowedWindow, { from: 2450, to: VTEX_MAX_SEARCH_WINDOW_ITEMS - 1 });
    assert.equal(lastAllowedWindow!.to, 2499);

    const beyondCeiling = computeVtexSafePageWindow(50, 50);
    assert.equal(beyondCeiling, null);

    const leaves = extractVtexSubcategoryLeaves([
      {
        id: 10,
        name: 'Mercearia',
        children: [
          {
            id: 24,
            name: 'Azeites e Óleos',
            children: [
              { id: 108, name: 'Azeite de Oliva', children: [] },
              { id: 109, name: 'Óleo de Girassol', children: [] },
            ],
          },
        ],
      },
    ]);
    assert.deepEqual(leaves, [
      { idPath: '10/24/108', labelPath: 'Mercearia > Azeites e Óleos > Azeite de Oliva' },
      { idPath: '10/24/109', labelPath: 'Mercearia > Azeites e Óleos > Óleo de Girassol' },
    ]);
  });

  it('indexa Mambo, Natural da Terra e Pão de Açúcar em store_ean_index (zero IA) e atualiza St. Marche via /products.json?limit=250 sem forçar barcode vazio', async () => {
    const indexStore = new InMemoryStoreEanIndexStore();
    indexStore.stMarcheDepara.set('STM-SKU-900', {
      catalog_id: 'cat_azeite_andorinha',
      product_type_key: 'oleos_e_azeites__azeite_de_oliva',
    });

    const mockSpFetch: FetchLike = async (input, init) => {
      const urlStr = String(input);
      const urlObj = new URL(urlStr);

      // 1) Mambo & Natural da Terra (VTEX)
      if (urlObj.pathname.endsWith('/api/catalog_system/pub/category/tree/3')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                id: 1,
                name: 'Mercearia',
                children: [{ id: 2, name: 'Azeites', children: [{ id: 3, name: 'Extra Virgem', children: [] }] }],
              },
            ]),
        } as unknown as Response;
      }

      if (urlObj.pathname.endsWith('/api/catalog_system/pub/products/search')) {
        assert.equal(urlObj.searchParams.get('fq'), 'C:/1/2/3/');
        const toParam = Number(urlObj.searchParams.get('_to'));
        assert.ok(toParam < 2500, `_to=${toParam} violou o limite VTEX de 2.500!`);

        const isMambo = urlObj.hostname.includes('mambo');
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              {
                productId: isMambo ? 'MB-PROD-11' : 'NDT-PROD-22',
                productName: 'Azeite Extra Virgem Andorinha 500ml',
                brand: 'Andorinha',
                categories: ['/Mercearia/Azeites/'],
                items: [
                  {
                    itemId: isMambo ? 'MB-SKU-110' : 'NDT-SKU-220',
                    nameComplete: 'Azeite de Oliva Extra Virgem Andorinha Vidro 500ml',
                    ean: '5601216120152',
                    sellers: [
                      {
                        sellerDefault: true,
                        commertialOffer: {
                          Price: isMambo ? 42.9 : 44.5,
                          ListPrice: 49.9,
                          IsAvailable: true,
                        },
                      },
                    ],
                  },
                ],
              },
            ]),
        } as unknown as Response;
      }

      // 2) Pão de Açúcar (GPA category-page + _next/data JSON)
      if (urlStr === 'https://api.vendas.gpa.digital/pa/search/category-page') {
        assert.equal(init?.method, 'POST');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              totalPages: 1,
              products: [
                {
                  id: 463527,
                  sku: '1228723',
                  name: 'Azeite Extra Virgem Andorinha 500ml',
                  brand: 'ANDORINHA',
                  price: 41.99,
                  stock: true,
                  variableWeight: false,
                  productImages: ['/img/uploads/1/332/33045332.png'],
                  urlDetails: 'https://www.paodeacucar.com/produto/463527/azeite-andorinha-500ml',
                },
              ],
            }),
        } as unknown as Response;
      }

      if (urlStr === 'https://www.paodeacucar.com/') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            '<html><body><script id="__NEXT_DATA__" type="application/json">{"buildId":"testBuild123","props":{"pageProps":{}}}</script></body></html>',
        } as unknown as Response;
      }

      if (urlStr.startsWith('https://www.paodeacucar.com/_next/data/testBuild123/produto/463527/')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              pageProps: {
                product: {
                  id: 463527,
                  sku: '1228723',
                  ean: '5601216120152',
                  name: 'Azeite Extra Virgem Andorinha 500ml',
                },
              },
            }),
        } as unknown as Response;
      }

      // 3) St. Marche (/products.json?limit=250) com barcode vazio
      if (urlObj.hostname === 'www.marche.com.br' && urlObj.pathname === '/products.json') {
        assert.equal(urlObj.searchParams.get('limit'), '250');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              products: [
                {
                  id: 88001,
                  title: 'Azeite Português Extra Virgem Andorinha 500ml',
                  handle: 'azeite-andorinha-500ml',
                  vendor: 'Andorinha',
                  product_type: 'Mercearia',
                  images: [{ src: 'https://cdn.shopify.com/andorinha.png' }],
                  variants: [
                    {
                      id: 880011,
                      sku: 'STM-SKU-900',
                      barcode: '',
                      price: '45.90',
                      compare_at_price: '51.90',
                      available: true,
                    },
                  ],
                },
              ],
            }),
        } as unknown as Response;
      }

      throw new Error(`URL inesperada no teste de indexação SP: ${urlStr}`);
    };

    const syncSummary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'],
        maxSubcategoriesPerNetwork: 2,
        maxGpaDepartmentPages: 1,
        maxStMarchePages: 1,
        resetCursors: true,
      },
      { store: indexStore, fetchFn: mockSpFetch },
    );

    assert.equal(syncSummary.total_ean_records_upserted, 3);
    assert.equal(syncSummary.results_by_network.stmarche?.ean_records_upserted, 0);
    assert.equal(syncSummary.results_by_network.stmarche?.price_offers_upserted, 1);

    // Consulta determinística O(1) em `store_ean_index`
    const eanMatches = await indexStore.lookupByEan('5601216120152');
    assert.equal(eanMatches.mambo?.store_sku_id, 'MB-SKU-110');
    assert.equal(eanMatches.naturaldaterra?.store_sku_id, 'NDT-SKU-220');
    assert.equal(eanMatches.paodeacucar?.store_sku_id, '1228723');
    assert.equal(eanMatches.paodeacucar?.product_id, '463527');
    // St. Marche NUNCA tem registro forçado em `store_ean_index`
    assert.equal(
      Array.from(indexStore.indexMap.keys()).some((k) => k.startsWith('stmarche__')),
      false,
    );
    // Mas o preço do St. Marche foi atualizado no lote `/products.json?limit=250` pelo SKU interno!
    const stMarcheOffer = indexStore.marketOffersMap.get('stmarche__STM-SKU-900');
    assert.ok(stMarcheOffer);
    assert.equal(stMarcheOffer.effective_price, 45.9);
  });

  it('consulta store_ean_index primeiro na cotação (POST /api/quote/taxonomy-candidates) mantendo fallback para pesáveis, Hortifrúti e St. Marche', async () => {
    const snapshot: QuoteCandidatesDataSnapshot = {
      taxonomyNodes: [
        buildTaxonomyNode({
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          categoria_macro: 'Mercearia',
          subcategoria: 'Óleos e Azeites',
          dimensional_profile: {
            price_basis: 'PER_PACK',
            unit: 'un',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
        }),
        buildTaxonomyNode({
          product_type_key: 'frutas__banana_prata',
          produto_generico: 'Banana Prata',
          categoria_macro: 'Hortifrúti',
          subcategoria: 'Frutas',
          dimensional_profile: {
            price_basis: 'PER_WEIGHT',
            unit: 'kg',
            typical_net_quantity_base: 1,
            base_unit: 'kg',
          },
        }),
      ],
      catalogDocs: [
        {
          id: 'cat_azeite_andorinha',
          ean: '5601216120152',
          gtin: '5601216120152',
          clean_display_name: 'Azeite Extra Virgem Andorinha 500ml',
          brand: 'Andorinha',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          taxonomy_source: 'deterministic',
          tamanho: '500ml',
        },
        {
          id: 'cat_banana_prata',
          clean_display_name: 'Banana Prata Kg',
          product_type_key: 'frutas__banana_prata',
          catalog_status: 'ready',
          taxonomy_source: 'deterministic',
          price_basis: 'PER_WEIGHT',
          unidade_efetiva: 'KG',
        },
      ],
      similarityEdges: [],
      // `supermarket_depara` contém apenas St. Marche (para o industrializado) e Hortifrúti pesável
      deparaRecords: [
        {
          id: 'dp_stm_azeite',
          store: 'stmarche',
          catalog_id: 'cat_azeite_andorinha',
          ean: null,
          store_sku: 'STM-SKU-900',
          receipt_alias: 'AZEITE ANDORINHA 500ML',
          store_category_path: 'Mercearia',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        },
        {
          id: 'dp_ndt_banana',
          store: 'naturaldaterra',
          catalog_id: 'cat_banana_prata',
          ean: null,
          store_sku: 'NDT-BANANA-KG',
          receipt_alias: 'BANANA PRATA KG',
          store_category_path: 'Hortifrúti > Frutas',
          product_type_key: 'frutas__banana_prata',
        },
      ],
      // `store_ean_index` resolve Mambo, Natural da Terra e Pão de Açúcar deterministicamente pelo EAN
      storeEanIndexRecords: [
        {
          ean: '5601216120152',
          network: 'mambo',
          store_sku_id: 'MB-SKU-110',
          product_id: 'MB-PROD-11',
          store_product_name: 'Azeite Extra Virgem Andorinha 500ml',
          updated_at: '2026-12-18T10:00:00.000Z',
        },
        {
          ean: '5601216120152',
          network: 'naturaldaterra',
          store_sku_id: 'NDT-SKU-220',
          product_id: 'NDT-PROD-22',
          store_product_name: 'Azeite Extra Virgem Andorinha 500ml',
          updated_at: '2026-12-18T10:00:00.000Z',
        },
        {
          ean: '5601216120152',
          network: 'paodeacucar',
          store_sku_id: '1228723',
          product_id: '463527',
          store_product_name: 'Azeite Extra Virgem Andorinha 500ml',
          updated_at: '2026-12-18T10:00:00.000Z',
        },
      ],
      marketOffers: [
        {
          id: 'mambo__MB-SKU-110',
          store: 'mambo',
          product_id: 'MB-PROD-11',
          ean: null,
          product_type_key: null,
          available: true,
          effective_price: 42.9,
          regular_price: 49.9,
          discount_percent: 14.03,
          unit: 'UN',
          sku: 'MB-SKU-110',
          source_url: 'https://www.mambo.com.br/azeite/p',
          image_url: null,
          updated_at: '2026-12-18T10:00:00.000Z',
        },
        {
          id: 'paodeacucar__1228723',
          store: 'paodeacucar',
          product_id: '463527',
          ean: null,
          product_type_key: null,
          available: true,
          effective_price: 41.99,
          regular_price: 41.99,
          discount_percent: null,
          unit: 'UN',
          sku: '1228723',
          source_url: 'https://www.paodeacucar.com/produto/463527/azeite',
          image_url: null,
          updated_at: '2026-12-18T10:00:00.000Z',
        },
        {
          id: 'stmarche__STM-SKU-900',
          store: 'stmarche',
          product_id: null,
          ean: null,
          product_type_key: null,
          available: true,
          effective_price: 45.9,
          regular_price: 51.9,
          discount_percent: 11.56,
          unit: 'UN',
          sku: 'STM-SKU-900',
          source_url: 'https://www.marche.com.br/products/azeite-andorinha-500ml',
          image_url: null,
          updated_at: '2026-12-18T10:00:00.000Z',
        },
        {
          id: 'naturaldaterra__NDT-BANANA-KG',
          store: 'naturaldaterra',
          product_id: 'cat_banana_prata',
          ean: null,
          product_type_key: 'frutas__banana_prata',
          available: true,
          effective_price: 9.9,
          regular_price: 9.9,
          discount_percent: null,
          unit: 'KG',
          sku: 'NDT-BANANA-KG',
          source_url: null,
          image_url: null,
          updated_at: '2026-12-18T10:00:00.000Z',
        },
      ],
    };

    const quoteRes = await getQuoteTaxonomyCandidates(
      {
        cep: '04538-132',
        items: [
          { product_type_key: 'oleos_e_azeites__azeite_de_oliva', anchor_ean: '5601216120152' },
          { product_type_key: 'frutas__banana_prata' },
        ],
      },
      { store: new InMemoryQuoteSnapshotStore(snapshot) },
    );

    const azeiteCand = quoteRes.results_by_key['oleos_e_azeites__azeite_de_oliva']?.candidates[0];
    assert.ok(azeiteCand);
    // Resolvido deterministicamente pelo `store_ean_index` nas 3 redes indexadas + fallback SKU interno no St. Marche = presença nas 4 redes SP!
    assert.equal(azeiteCand.depara_by_store.mambo?.store_sku, 'MB-SKU-110');
    assert.equal(azeiteCand.depara_by_store.mambo?.matched_by, 'ean');
    assert.equal(azeiteCand.depara_by_store.naturaldaterra?.store_sku, 'NDT-SKU-220');
    assert.equal(azeiteCand.depara_by_store.paodeacucar?.store_sku, '1228723');
    assert.equal(azeiteCand.depara_by_store.stmarche?.store_sku, 'STM-SKU-900');
    assert.equal(azeiteCand.depara_by_store.stmarche?.matched_by, 'catalog_id');

    assert.equal(azeiteCand.store_offers.mambo?.effective_price, 42.9);
    assert.equal(azeiteCand.store_offers.paodeacucar?.effective_price, 41.99);
    assert.equal(azeiteCand.store_offers.stmarche?.effective_price, 45.9);
    assert.equal(azeiteCand.store_presence_count, 4);

    // Fallback intacto para Hortifrúti pesável sem EAN
    const bananaCand = quoteRes.results_by_key['frutas__banana_prata']?.candidates[0];
    assert.ok(bananaCand);
    assert.equal(bananaCand.ean, null);
    assert.equal(bananaCand.depara_by_store.naturaldaterra?.store_sku, 'NDT-BANANA-KG');
    assert.equal(bananaCand.store_offers.naturaldaterra?.effective_price, 9.9);
  });

  it('pula busca textual (catalog_live_search_text) e semantic_verify_store_candidate (Gemini) no enriquecimento quando store_ean_index resolve o EAN', async () => {
    const patchedDocs = new Map<string, Record<string, unknown>>();
    const mockEnricherStore: CatalogCommercialEnricherStore = {
      async listCatalogDocs() {
        return [
          {
            id: '5601216120152',
            ean: '5601216120152',
            gtin: '5601216120152',
            descricao_original: 'AZEITE ANDORINHA EV 500ML',
            clean_display_name: 'Azeite Extra Virgem Andorinha 500ml',
            product_type_key: 'oleos_e_azeites__azeite_de_oliva',
            categoria_macro: 'Mercearia',
            subcategoria: 'Óleos e Azeites',
            price_basis: 'PER_PACK',
            unidade_efetiva: 'UN',
          },
        ];
      },
      async getCatalogDoc(id) {
        const list = await this.listCatalogDocs();
        return list.find((d) => d.id === id) ?? null;
      },
      async patchCatalogDoc(id, patch) {
        patchedDocs.set(id, patch);
      },
      async listTaxonomyDocs() {
        return [
          buildTaxonomyNode({
            product_type_key: 'oleos_e_azeites__azeite_de_oliva',
            produto_generico: 'Azeite de Oliva',
            categoria_macro: 'Mercearia',
            subcategoria: 'Óleos e Azeites',
          }),
        ];
      },
      async listMarketPriceCacheDocs() {
        return [];
      },
      async listDeparaDocs() {
        return [];
      },
      async lookupStoreEanIndexByEans() {
        const map = new Map<
          string,
          Partial<Record<'mambo' | 'naturaldaterra' | 'paodeacucar', StoreEanIndexLookupHit>>
        >();
        map.set('5601216120152', {
          mambo: {
            ean: '5601216120152',
            network: 'mambo',
            store_sku_id: 'MB-SKU-110',
            product_id: 'MB-PROD-11',
            store_product_name: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
            updated_at: '2026-12-18T10:00:00.000Z',
          },
        });
        return map;
      },
    };

    const requestedUrls: string[] = [];
    let aiVerifyCalls = 0;

    const mockLiveFetch: FetchLike = async (input) => {
      const urlStr = String(input);
      requestedUrls.push(urlStr);
      // Garante que NENHUMA busca textual `ft=` foi disparada — apenas `fq=skuId:MB-SKU-110`!
      assert.equal(
        urlStr.includes('ft='),
        false,
        `Busca textual indevida disparada mesmo com hit em store_ean_index: ${urlStr}`,
      );
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              productId: 'MB-PROD-11',
              productName: 'Azeite de Oliva Extra Virgem Andorinha 500ml',
              brand: 'Andorinha',
              categories: ['/Mercearia/Azeites/'],
              items: [
                {
                  itemId: 'MB-SKU-110',
                  ean: '5601216120152',
                  images: [{ imageUrl: 'https://www.mambo.com.br/arquivos/ids/111/andorinha.jpg' }],
                  sellers: [
                    {
                      sellerDefault: true,
                      commertialOffer: { Price: 42.9, ListPrice: 49.9, IsAvailable: true },
                    },
                  ],
                },
              ],
            },
          ]),
      } as unknown as Response;
    };

    const batchRes = await enrichCatalogMissingEanBatch(
      { retailOnly: true, limit: 5 },
      {
        store: mockEnricherStore,
        fetchFn: mockLiveFetch,
        aiVerifyMatchFn: async () => {
          aiVerifyCalls += 1;
          return { same_product: true, reason: 'should_not_be_called', model: 'test' };
        },
      },
    );

    assert.equal(aiVerifyCalls, 0, 'semantic_verify_store_candidate (Gemini) jamais deve ser chamado quando resolvido por store_ean_index!');
    assert.equal(requestedUrls.length, 1);
    assert.equal(
      requestedUrls[0],
      'https://www.mambo.com.br/api/catalog_system/pub/products/search?fq=skuId:MB-SKU-110',
    );
    assert.equal(batchRes.enriched_commercial, 1);
    const patch = patchedDocs.get('5601216120152');
    assert.equal(patch?.brand, 'Andorinha');
    assert.equal(patch?.commercial_name, 'Azeite de Oliva Extra Virgem Andorinha 500ml');
  });
});

describe('Bloco 3 — Endpoints Administrativos RBAC (/api/admin/catalog/ean-oracle/* e /api/admin/store-ean-index/*)', () => {
  it('protege mutações com Bearer + super_admin RBAC (401 sem token, 403 viewer, 200 super_admin)', async () => {
    const oracleStore = new InMemoryEanOracleStore([]);
    const indexStore = new InMemoryStoreEanIndexStore();
    await indexStore.upsertIndexRecordsBatch([
      {
        ean: '5601216120152',
        network: 'mambo',
        store_sku_id: 'MB-SKU-110',
        product_id: 'MB-PROD-11',
        store_product_name: 'Azeite Extra Virgem Andorinha 500ml',
        updated_at: '2026-12-18T10:00:00.000Z',
      },
    ]);

    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminEanOracleAndIndexRouter({
        apiToken: 'secret-test-admin-token',
        listAdminUsers: async () => [
          { email: 'admin@recompra.app', role: 'super_admin', active: true },
          { email: 'viewer@recompra.app', role: 'viewer', active: true },
        ],
        eanOracleDeps: { store: oracleStore, jitterMs: 0 },
        storeEanIndexDeps: {
          store: indexStore,
          fetchFn: async () =>
            ({
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ products: [] }),
            }) as unknown as Response,
        },
      }),
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1) Sem token -> 401
      const unauthRes = await fetch(`${base}/api/admin/catalog/ean-oracle/run-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      });
      assert.equal(unauthRes.status, 401);

      // 2) Com token válido mas role=viewer -> 403
      const viewerRes = await fetch(`${base}/api/admin/store-ean-index/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret-test-admin-token',
          'x-admin-email': 'viewer@recompra.app',
        },
        body: JSON.stringify({ networks: ['stmarche'], max_stmarche_pages: 1 }),
      });
      assert.equal(viewerRes.status, 403);

      // 3) Com token válido e role=super_admin -> 200 nos dois jobs + lookup por EAN
      const oracleOk = await fetch(`${base}/api/admin/catalog/ean-oracle/run-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret-test-admin-token',
          'x-admin-email': 'admin@recompra.app',
        },
        body: JSON.stringify({ limit: 5 }),
      });
      assert.equal(oracleOk.status, 200);
      const oracleJson = (await oracleOk.json()) as { ok: boolean };
      assert.equal(oracleJson.ok, true);

      const syncOk = await fetch(`${base}/api/admin/store-ean-index/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer secret-test-admin-token',
          'x-admin-email': 'admin@recompra.app',
        },
        body: JSON.stringify({ networks: ['stmarche'], max_stmarche_pages: 1 }),
      });
      assert.equal(syncOk.status, 200);

      const lookupOk = await fetch(`${base}/api/admin/store-ean-index/lookup/5601216120152`, {
        headers: {
          Authorization: 'Bearer secret-test-admin-token',
          'x-admin-email': 'admin@recompra.app',
        },
      });
      assert.equal(lookupOk.status, 200);
      const lookupJson = (await lookupOk.json()) as {
        ok: boolean;
        matched_count: number;
        matches_by_network: Record<string, StoreEanIndexRecord>;
      };
      assert.equal(lookupJson.ok, true);
      assert.equal(lookupJson.matched_count, 1);
      assert.equal(lookupJson.matches_by_network.mambo?.store_sku_id, 'MB-SKU-110');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Bloco 4 — Fase 2: store_sku_index unificado nas 4 redes (incluindo St. Marche) e leitura nativa em /api/quote/taxonomy-candidates', () => {
  it('normaliza schema canônico de store_sku_index com doc ID ${network}__${store_sku_id}, rejeita pseudo-EAN zero-padded e deriva mapped_product_type_key deterministicamente', () => {
    assert.equal(STORE_SKU_INDEX_COLLECTION, 'store_sku_index');
    assert.deepEqual(STORE_SKU_INDEXED_NETWORKS, [
      'mambo',
      'naturaldaterra',
      'paodeacucar',
      'stmarche',
    ]);
    assert.equal(buildStoreSkuIndexDocId('stmarche', 'STM-900'), 'stmarche__STM-900');

    const matcher = buildStoreCategoryTaxonomyMatcher([
      {
        product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        active: true,
        mapped_store_categories: {
          stmarche: ['Mercearia > Azeites'],
          mambo: ['Mercearia > Azeites e Óleos'],
        },
      },
    ]);

    const stMarcheRec = normalizeStoreSkuIndexRecord(
      {
        network: 'stmarche',
        store_sku_id: 'STM-900',
        product_id: '88001',
        gtin: '0000000012345', // pseudo-EAN zero-padded => gtin: null
        store_product_name: 'Azeite Extra Virgem 500ml',
        store_category_path: 'Mercearia > Azeites',
        measurement_unit: 'un',
        unit_multiplier: 1,
        price: 45.9,
        in_stock: true,
        image_url: 'https://cdn.shopify.com/azeite.png',
        product_url: 'https://www.marche.com.br/products/azeite-500ml',
        updated_at: '2026-12-19T10:00:00.000Z',
      },
      { taxonomyMatcher: matcher },
    );

    assert.ok(stMarcheRec);
    assert.equal(stMarcheRec.network, 'stmarche');
    assert.equal(stMarcheRec.store_sku_id, 'STM-900');
    assert.equal(stMarcheRec.product_id, '88001');
    assert.equal(stMarcheRec.gtin, null);
    assert.equal(stMarcheRec.mapped_product_type_key, 'oleos_e_azeites__azeite_de_oliva');
    assert.equal(stMarcheRec.price, 45.9);
    assert.equal(stMarcheRec.in_stock, true);
  });

  it('grava as 4 redes (incluindo St. Marche via /products.json e /search/suggest.json com gtin: null) exclusivamente em store_sku_index sem escrever em store_ean_index', async () => {
    const legacyStore = new InMemoryStoreEanIndexStore();
    const skuStore = new InMemoryStoreSkuIndexStore();

    const mockFetch: FetchLike = async (input) => {
      const urlStr = String(input);
      const urlObj = new URL(urlStr);

      if (urlObj.pathname.endsWith('/api/catalog_system/pub/category/tree/3')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              { id: 1, name: 'Mercearia', children: [{ id: 2, name: 'Azeites', children: [] }] },
            ]),
        } as unknown as Response;
      }

      if (urlObj.pathname.endsWith('/api/catalog_system/pub/products/search')) {
        const isMambo = urlObj.hostname.includes('mambo');
        return {
          ok: true,
          status: 206,
          text: async () =>
            JSON.stringify([
              {
                productId: isMambo ? 'MB-P1' : 'NDT-P1',
                productName: 'Azeite Extra Virgem 500ml',
                categories: ['/Mercearia/Azeites/'],
                items: [
                  {
                    itemId: isMambo ? 'MB-SKU-1' : 'NDT-SKU-1',
                    nameComplete: 'Azeite Extra Virgem 500ml',
                    ean: '5601216120152',
                    measurementUnit: 'un',
                    unitMultiplier: 1,
                    sellers: [
                      {
                        sellerDefault: true,
                        commertialOffer: { Price: isMambo ? 42.9 : 44.5, IsAvailable: true },
                      },
                    ],
                  },
                ],
              },
            ]),
        } as unknown as Response;
      }

      if (urlStr === 'https://api.vendas.gpa.digital/pa/search/category-page') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              totalPages: 1,
              products: [
                {
                  id: 463527,
                  sku: 'GPA-SKU-1',
                  ean: '5601216120152',
                  name: 'Azeite Extra Virgem 500ml',
                  price: 41.99,
                  stock: true,
                  categories: ['Mercearia', 'Azeites'],
                  urlDetails: 'https://www.paodeacucar.com/produto/463527/azeite-500ml',
                },
              ],
            }),
        } as unknown as Response;
      }

      if (urlObj.hostname === 'www.marche.com.br' && urlObj.pathname === '/products.json') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              products: [
                {
                  id: 88001,
                  title: 'Azeite Português Extra Virgem 500ml',
                  handle: 'azeite-portugues-500ml',
                  product_type: 'Mercearia > Azeites',
                  images: [{ src: 'https://cdn.shopify.com/stm-azeite.png' }],
                  variants: [
                    {
                      id: 880011,
                      sku: 'STM-SKU-900',
                      barcode: '',
                      price: '45.90',
                      available: true,
                    },
                  ],
                },
              ],
            }),
        } as unknown as Response;
      }

      if (urlObj.hostname === 'www.marche.com.br' && urlObj.pathname === '/search/suggest.json') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              resources: {
                results: {
                  products: [
                    {
                      id: 88002,
                      title: 'Azeite Trufado 250ml',
                      handle: 'azeite-trufado-250ml',
                      type: 'Mercearia > Azeites',
                      price: '69.90',
                      available: true,
                      url: '/products/azeite-trufado-250ml',
                      variants: [{ id: 880021, sku: 'STM-SUG-901', barcode: '', price: '69.90', available: true }],
                    },
                  ],
                },
              },
            }),
        } as unknown as Response;
      }

      throw new Error(`URL inesperada: ${urlStr}`);
    };

    const summary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['mambo', 'naturaldaterra', 'paodeacucar', 'stmarche'],
        maxSubcategoriesPerNetwork: 1,
        maxGpaDepartmentPages: 1,
        maxStMarchePages: 1,
        stMarcheSuggestQueries: ['azeite'],
        resetCursors: true,
      },
      {
        store: legacyStore,
        skuStore,
        taxonomyNodes: [
          {
            product_type_key: 'oleos_e_azeites__azeite_de_oliva',
            active: true,
            mapped_store_categories: {
              mambo: ['Mercearia > Azeites'],
              naturaldaterra: ['Mercearia > Azeites'],
              paodeacucar: ['Mercearia > Azeites'],
              stmarche: ['Mercearia > Azeites'],
            },
          },
        ],
        fetchFn: mockFetch,
      },
    );

    assert.equal(legacyStore.indexMap.size, 0, 'Novas gravações não vão para store_ean_index legado');
    assert.equal(summary.total_sku_records_upserted, 5);
    assert.equal(summary.results_by_network.stmarche?.sku_records_upserted, 2);
    assert.equal(summary.results_by_network.stmarche?.ean_records_upserted, 0);

    assert.equal(skuStore.docs.has('mambo__MB-SKU-1'), true);
    assert.equal(skuStore.docs.has('naturaldaterra__NDT-SKU-1'), true);
    assert.equal(skuStore.docs.has('paodeacucar__GPA-SKU-1'), true);
    assert.equal(skuStore.docs.has('stmarche__STM-SKU-900'), true);
    assert.equal(skuStore.docs.has('stmarche__STM-SUG-901'), true);

    const stmMain = await skuStore.getByNetworkAndSku('stmarche', 'STM-SKU-900');
    assert.ok(stmMain);
    assert.equal(stmMain.gtin, null);
    assert.equal(stmMain.mapped_product_type_key, 'oleos_e_azeites__azeite_de_oliva');
    assert.equal(stmMain.price, 45.9);

    const stmSuggest = await skuStore.getByNetworkAndSku('stmarche', 'STM-SUG-901');
    assert.ok(stmSuggest);
    assert.equal(stmSuggest.gtin, null);
    assert.equal(stmSuggest.mapped_product_type_key, 'oleos_e_azeites__azeite_de_oliva');
    assert.equal(stmSuggest.price, 69.9);
  });

  it('POST /api/quote/taxonomy-candidates lê candidatos nativos de store_sku_index (incluindo St. Marche com gtin: null) preservando o contrato JSON exato', async () => {
    const storeSkuIndexRecords: StoreSkuIndexRecord[] = [
      {
        network: 'mambo',
        store_sku_id: 'MB-SKU-110',
        product_id: 'MB-PROD-11',
        gtin: '5601216120152',
        store_product_name: 'Azeite Extra Virgem 500ml',
        store_category_path: 'Mercearia > Azeites',
        measurement_unit: 'un',
        unit_multiplier: 1,
        price: 42.9,
        in_stock: true,
        image_url: 'https://www.mambo.com.br/azeite.jpg',
        product_url: 'https://www.mambo.com.br/azeite/p',
        mapped_product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        updated_at: '2026-12-19T10:00:00.000Z',
      },
      {
        network: 'stmarche',
        store_sku_id: 'STM-SKU-900',
        product_id: '88001',
        gtin: null,
        store_product_name: 'Azeite Extra Virgem Português 500ml',
        store_category_path: 'Mercearia > Azeites',
        measurement_unit: 'un',
        unit_multiplier: 1,
        price: 45.9,
        in_stock: true,
        image_url: 'https://cdn.shopify.com/stm-azeite.png',
        product_url: 'https://www.marche.com.br/products/azeite-500ml',
        mapped_product_type_key: 'oleos_e_azeites__azeite_de_oliva',
        updated_at: '2026-12-19T10:05:00.000Z',
      },
    ];

    const snapshot: QuoteCandidatesDataSnapshot = {
      taxonomyNodes: [
        buildTaxonomyNode({
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          categoria_macro: 'Mercearia',
          subcategoria: 'Óleos e Azeites',
          dimensional_profile: {
            price_basis: 'PER_PACK',
            unit: 'un',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
        }),
      ],
      catalogDocs: [
        {
          id: 'cat_azeite_andorinha',
          ean: '5601216120152',
          gtin: '5601216120152',
          clean_display_name: 'Azeite Extra Virgem 500ml',
          brand: 'Andorinha',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          taxonomy_source: 'deterministic',
          tamanho: '500ml',
        },
      ],
      similarityEdges: [],
      deparaRecords: [],
      marketOffers: [],
      storeEanIndexRecords: [
        {
          ean: '5601216120152',
          network: 'paodeacucar',
          store_sku_id: 'GPA-LEG-1',
          product_id: 'GPA-P1',
          store_product_name: 'Azeite Extra Virgem 500ml',
          updated_at: '2026-12-18T10:00:00.000Z',
        },
      ],
      storeSkuIndexRecords,
    };

    const res = await getQuoteTaxonomyCandidates(
      {
        cep: '04538-132',
        items: [{ product_type_key: 'oleos_e_azeites__azeite_de_oliva', anchor_ean: '5601216120152' }],
      },
      { store: new InMemoryQuoteSnapshotStore(snapshot) },
    );

    assert.equal(res.ok, true);
    assert.equal(res.cep, '04538132');
    const group = res.results_by_key['oleos_e_azeites__azeite_de_oliva'];
    assert.ok(group);
    assert.equal(group.resolution_status, 'exact');
    assert.equal(group.candidates.length, 2);

    // Candidato 1: SKU do catálogo hidratado via store_sku_index (Mambo com preço) + compatibilidade store_ean_index legado (Pão de Açúcar)
    const anchorCand = group.candidates[0]!;
    assert.equal(anchorCand.relation_type, 'anchor_match');
    assert.equal(anchorCand.depara_by_store.mambo?.store_sku, 'MB-SKU-110');
    assert.equal(anchorCand.store_offers.mambo?.effective_price, 42.9);
    assert.equal(anchorCand.depara_by_store.paodeacucar?.store_sku, 'GPA-LEG-1');

    // Candidato 2: SKU nativo do St. Marche vindo de store_sku_index (gtin: null, sem precisar de global_products_catalog ou supermarket_depara)
    const stMarcheCand = group.candidates[1]!;
    assert.equal(stMarcheCand.product_id, 'stmarche__STM-SKU-900');
    assert.equal(stMarcheCand.ean, null);
    assert.equal(stMarcheCand.product_type_key, 'oleos_e_azeites__azeite_de_oliva');
    assert.equal(stMarcheCand.net_quantity_base, 0.5);
    assert.equal(stMarcheCand.net_quantity_unit, 'l');
    assert.equal(stMarcheCand.depara_by_store.stmarche?.store_sku, 'STM-SKU-900');
    assert.equal(stMarcheCand.store_offers.stmarche?.effective_price, 45.9);
    assert.equal(stMarcheCand.store_offers.stmarche?.available, true);
    assert.equal(stMarcheCand.store_presence_count, 1);

    // Contrato JSON exato das chaves do candidato
    assert.deepEqual(Object.keys(stMarcheCand).sort(), [
      'brand',
      'clean_display_name',
      'depara_by_store',
      'ean',
      'graph_centrality',
      'net_quantity_base',
      'net_quantity_unit',
      'pack_units',
      'product_id',
      'product_type_key',
      'relation_type',
      'similarity_score',
      'store_offers',
      'store_presence_count',
    ]);
  });
});

describe('Bloco 5 — Proteção anti-WAF nos coletores em lote (jitter humano 1200–2800 ms, concorrência 1 e recuo imediato 403/429)', () => {
  it('aplica jitter humano entre 1200 ms e 2800 ms em requisições consecutivas do GPA e mantém concorrência estrita 1 inclusive nos detalhes', async () => {
    const indexStore = new InMemoryStoreEanIndexStore();
    const skuStore = new InMemoryStoreSkuIndexStore();
    const recordedSleeps: number[] = [];
    let activeFetches = 0;
    let maxConcurrentFetches = 0;
    let randomIdx = 0;
    const randomSequence = [0.0, 0.35, 0.72, 0.99, 0.5];

    const mockGpaFetch: FetchLike = async (input, init) => {
      activeFetches += 1;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        const urlStr = String(input);
        if (urlStr === 'https://api.vendas.gpa.digital/pa/search/category-page') {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { page?: number };
          const page = parsedBody.page ?? 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                totalPages: 2,
                products: [
                  {
                    id: 1000 + page,
                    sku: `GPA-${page}`,
                    name: `Produto GPA Página ${page}`,
                    price: 19.9,
                    stock: true,
                    variableWeight: false,
                    urlDetails: `https://www.paodeacucar.com/produto/${1000 + page}/produto-${page}`,
                  },
                ],
              }),
          } as unknown as Response;
        }
        if (urlStr === 'https://www.paodeacucar.com/') {
          return {
            ok: true,
            status: 200,
            text: async () =>
              '<script id="__NEXT_DATA__">{"buildId":"buildWafTest","props":{"pageProps":{}}}</script>',
          } as unknown as Response;
        }
        if (urlStr.includes('/_next/data/buildWafTest/produto/')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                pageProps: { product: { id: 1001, sku: 'GPA-1', ean: '5601216120152', name: 'Produto GPA' } },
              }),
          } as unknown as Response;
        }
        throw new Error(`URL inesperada: ${urlStr}`);
      } finally {
        activeFetches -= 1;
      }
    };

    const summary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['paodeacucar'],
        maxGpaDepartmentPages: 2,
        maxGpaDetailLookups: 5,
        resetCursors: true,
      },
      {
        store: indexStore,
        skuStore,
        fetchFn: mockGpaFetch,
        gpaDetailConcurrency: 4, // deve ser ignorado — concorrência estrita 1
        batchMinJitterMs: 1_200,
        batchMaxJitterMs: 2_800,
        jitterRandomFn: () => {
          const v = randomSequence[randomIdx % randomSequence.length]!;
          randomIdx += 1;
          return v;
        },
        jitterSleepFn: async (ms) => {
          recordedSleeps.push(ms);
        },
      },
    );

    assert.equal(maxConcurrentFetches, 1, 'Concorrência por rede deve ser estritamente 1');
    assert.equal(summary.results_by_network.paodeacucar?.status, 'ok');
    assert.equal(summary.results_by_network.paodeacucar?.waf_backoff_http_status, null);
    // 5 requisições consecutivas (p1, home buildId, detail1, p2, detail2) => 4 pausas de jitter humano
    assert.equal(recordedSleeps.length, 4);
    for (const ms of recordedSleeps) {
      assert.ok(ms >= 1_200 && ms <= 2_800, `Jitter fora da faixa [1200, 2800]: ${ms}`);
      assert.notEqual(ms, 250, 'Não deve usar pausa fixa de 250 ms');
    }
  });

  it('recua imediatamente (0 retries) em HTTP 403/429, salva cursor imediato em config/store_ean_index_status e marca paused_waf_backoff em GPA, VTEX e St. Marche', async () => {
    const savedCheckpoints: StoreEanIndexCheckpointDoc[] = [];
    const baseStore = new InMemoryStoreEanIndexStore();
    const origSave = baseStore.saveCheckpoint.bind(baseStore);
    baseStore.saveCheckpoint = async (cp) => {
      savedCheckpoints.push(structuredClone(cp));
      await origSave(cp);
    };

    const skuStore = new InMemoryStoreSkuIndexStore();
    const requestedUrls: string[] = [];

    const mockWafFetch: FetchLike = async (input, init) => {
      const urlStr = String(input);
      requestedUrls.push(urlStr);
      const urlObj = new URL(urlStr);

      // 1) GPA: página 1 OK (com EAN direto), página 2 -> HTTP 403 (deve parar imediatamente sem pular para próximo departamento!)
      if (urlStr === 'https://api.vendas.gpa.digital/pa/search/category-page') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { page?: number };
        if (body.page === 1) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                totalPages: 5,
                products: [
                  {
                    id: 5001,
                    sku: 'GPA-OK-1',
                    ean: '5601216120152',
                    name: 'Azeite GPA P1',
                    price: 39.9,
                    stock: true,
                    urlDetails: 'https://www.paodeacucar.com/produto/5001/azeite-p1',
                  },
                ],
              }),
          } as unknown as Response;
        }
        return {
          ok: false,
          status: 403,
          text: async () => 'Access Denied - WAF',
        } as unknown as Response;
      }

      // 2) Mambo (VTEX): tree com 2 folhas -> folha 0 OK, folha 1 -> HTTP 429 (0 retries!)
      if (urlObj.hostname === 'www.mambo.com.br' && urlObj.pathname.endsWith('/category/tree/3')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              { id: 10, name: 'Mercearia', children: [{ id: 101, name: 'Arroz', children: [] }, { id: 102, name: 'Feijao', children: [] }] },
            ]),
        } as unknown as Response;
      }
      if (urlObj.hostname === 'www.mambo.com.br' && urlObj.pathname.endsWith('/products/search')) {
        if (urlObj.searchParams.get('fq') === 'C:/10/101/') {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify([
                {
                  productId: 'MB-1',
                  productName: 'Arroz Mambo 1kg',
                  items: [
                    {
                      itemId: 'MB-SKU-1',
                      ean: '5601216120152',
                      sellers: [{ sellerDefault: true, commertialOffer: { Price: 10.5, IsAvailable: true } }],
                    },
                  ],
                },
              ]),
          } as unknown as Response;
        }
        return {
          ok: false,
          status: 429,
          text: async () => 'Too Many Requests',
        } as unknown as Response;
      }

      // 3) St. Marche: page=1 -> HTTP 403 (0 retries e não deve chamar /search/suggest.json!)
      if (urlObj.hostname === 'www.marche.com.br' && urlObj.pathname === '/products.json') {
        return {
          ok: false,
          status: 403,
          text: async () => 'Forbidden',
        } as unknown as Response;
      }

      throw new Error(`Requisição inesperada (retry ou chamada após WAF backoff): ${urlStr}`);
    };

    const summary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['paodeacucar', 'mambo', 'stmarche'],
        maxGpaDepartmentPages: 5,
        maxSubcategoriesPerNetwork: 2,
        maxStMarchePages: 3,
        stMarcheSuggestQueries: ['azeite'],
        resetCursors: true,
      },
      { store: baseStore, skuStore, fetchFn: mockWafFetch },
    );

    // GPA: 2 chamadas totais (p.1 OK + p.2 403 = 0 retries), cursor salvo na p.2 (index 1)
    const gpaMetrics = summary.results_by_network.paodeacucar;
    assert.equal(gpaMetrics?.status, 'paused_waf_backoff');
    assert.equal(gpaMetrics?.waf_backoff_http_status, 403);
    assert.equal(gpaMetrics?.next_cursor, 1);
    assert.equal(gpaMetrics?.completed_cycle, false);
    assert.equal(
      requestedUrls.filter((u) => u.includes('api.vendas.gpa.digital')).length,
      2,
      'GPA deve parar imediatamente no 1º HTTP 403 com 0 retries',
    );

    // Mambo: tree + folha 0 OK + folha 1 429 = 3 chamadas (0 retries), cursor salvo na folha 1
    const mamboMetrics = summary.results_by_network.mambo;
    assert.equal(mamboMetrics?.status, 'paused_waf_backoff');
    assert.equal(mamboMetrics?.waf_backoff_http_status, 429);
    assert.equal(mamboMetrics?.next_cursor, 1);
    assert.equal(mamboMetrics?.completed_cycle, false);
    assert.equal(
      requestedUrls.filter((u) => u.includes('mambo.com.br')).length,
      3,
      'Mambo deve parar imediatamente no 1º HTTP 429 com 0 retries',
    );

    // St. Marche: 1 chamada em /products.json page=1 (403) e 0 chamadas em /search/suggest.json
    const smMetrics = summary.results_by_network.stmarche;
    assert.equal(smMetrics?.status, 'paused_waf_backoff');
    assert.equal(smMetrics?.waf_backoff_http_status, 403);
    assert.equal(smMetrics?.next_cursor, 1);
    assert.equal(smMetrics?.completed_cycle, false);
    assert.equal(
      requestedUrls.filter((u) => u.includes('marche.com.br')).length,
      1,
      'St. Marche deve parar imediatamente no 1º HTTP 403 sem chamar suggestQueries',
    );

    // Checkpoint salvo imediatamente a cada rede pausada (3 imediatos + 1 final = 4)
    assert.equal(savedCheckpoints.length, 4);
    assert.equal(savedCheckpoints[0]?.cursors_by_network.paodeacucar, 1);
    assert.equal(savedCheckpoints[0]?.status_by_network?.paodeacucar?.status, 'paused_waf_backoff');
    assert.equal(savedCheckpoints[0]?.status_by_network?.paodeacucar?.http_status, 403);
    assert.equal(savedCheckpoints[1]?.cursors_by_network.mambo, 1);
    assert.equal(savedCheckpoints[1]?.status_by_network?.mambo?.status, 'paused_waf_backoff');
    assert.equal(savedCheckpoints[1]?.status_by_network?.mambo?.http_status, 429);
    assert.equal(savedCheckpoints[2]?.cursors_by_network.stmarche, 1);
    assert.equal(savedCheckpoints[2]?.status_by_network?.stmarche?.status, 'paused_waf_backoff');
    assert.equal(savedCheckpoints[2]?.status_by_network?.stmarche?.http_status, 403);
  });

  it('separa 3 camadas de preço (regular, promo aberta e clube/fidelidade) em GPA, VTEX e St. Marche e preserva disponibilidade por variante', () => {
    // 1. Invariante base: `price` é o menor preço aberto SEM clube
    const onlyClub = resolveThreeTierPrices({
      price: 19.9,
      regularPrice: 19.9,
      promoPrice: null,
      loyaltyPrice: 15.9,
    });
    assert.deepEqual(onlyClub, {
      price: 19.9,
      regular_price: 19.9,
      promo_price: null,
      loyalty_price: 15.9,
    });

    // 2. GPA com preço cheio + promoção aberta + preço público Cliente Mais
    const gpaThreeTiers = extractGpaThreeTierPrices({
      price: 14.9,
      priceFrom: 18.9,
      salesPrice: 14.9,
      customerPlusPrice: 12.49,
      promotions: [
        { name: 'Leve 3 Pague 2', minQuantity: 3, price: 9.9 }, // ignorado por ser multi-unidade
      ],
    });
    assert.deepEqual(gpaThreeTiers, {
      price: 14.9,
      regular_price: 18.9,
      promo_price: 14.9,
      loyalty_price: 12.49,
    });

    // 3. GPA quando `rec.price` vem colapsado ao Cliente Mais (sem oferta aberta)
    const gpaCollapsedClub = extractGpaThreeTierPrices({
      price: 11.9,
      priceFrom: 15.9,
      seals: [{ name: 'Cliente Mais' }],
    });
    assert.deepEqual(gpaCollapsedClub, {
      price: 15.9,
      regular_price: 15.9,
      promo_price: null,
      loyalty_price: 11.9,
    });

    // 4. VTEX com ListPrice, Price promocional aberto e teaser de clube de 10%
    const vtexTiered = extractVtexThreeTierPrices({
      ListPrice: 25.0,
      Price: 20.0,
      Teasers: [
        {
          Name: 'Clube Mambo 10% OFF',
          Conditions: { MinimumQuantity: 1 },
          Effects: { Parameters: [{ Name: 'PercentualDiscount', Value: '10' }] },
        },
        {
          Name: 'Clube Mambo Leve 3 Pague 2',
          Conditions: { MinimumQuantity: 3 },
          Effects: { Parameters: [{ Name: 'PercentualDiscount', Value: '33' }] },
        },
      ],
    });
    assert.deepEqual(vtexTiered, {
      price: 20.0,
      regular_price: 25.0,
      promo_price: 20.0,
      loyalty_price: 18.0,
    });

    // 5. St. Marche respeita estritamente `variant.available === false` e separa `compare_at_price`
    const parsedStm = parseStMarcheProductsBatchPage({
      nowIso: '2026-12-21T04:00:00.000Z',
      payload: {
        products: [
          {
            id: 901,
            title: 'Café Torrado St. Marche 250g',
            handle: 'cafe-torrado-250g',
            product_type: 'Mercearia',
            variants: [
              {
                id: 9011,
                sku: 'STM-CAFE-OUT',
                price: '18.90',
                compare_at_price: '24.90',
                available: false,
              },
              {
                id: 9012,
                sku: 'STM-CAFE-IN',
                price: '19.50',
                compare_at_price: '24.90',
                available: true,
              },
            ],
          },
        ],
      },
    });
    const outSku = parsedStm.skuRecords.find((r) => r.store_sku_id === 'STM-CAFE-OUT');
    const inSku = parsedStm.skuRecords.find((r) => r.store_sku_id === 'STM-CAFE-IN');
    assert.equal(outSku?.in_stock, false, 'variant.available=false deve gravar in_stock=false');
    assert.equal(outSku?.price, 18.9);
    assert.equal(outSku?.regular_price, 24.9);
    assert.equal(outSku?.promo_price, 18.9);
    assert.equal(outSku?.loyalty_price, null);
    assert.equal(inSku?.in_stock, true);
  });

  it('contabiliza price_offers_upserted reais de store_sku_index mesmo quando upsertMarketOffersBatch é no-op e expõe 3 camadas em /api/quote/taxonomy-candidates', async () => {
    const skuStore = new InMemoryStoreSkuIndexStore();
    const noopOfferStore = new InMemoryStoreEanIndexStore();
    noopOfferStore.upsertMarketOffersBatch = async () => 0; // Simula FirestoreStoreEanIndexStore pós-Fase 5B

    const mockFetch: FetchLike = async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('api.vendas.gpa.digital/pa/search/category-page')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              totalPages: 1,
              products: [
                {
                  id: 7701,
                  sku: 'GPA-7701',
                  name: 'Azeite Extra Virgem Andorinha 500ml',
                  ean: '5601216120152',
                  price: 44.9,
                  priceFrom: 54.9,
                  customerPlusPrice: 39.9,
                  stock: true,
                  categories: ['Mercearia', 'Azeites'],
                },
              ],
            }),
        } as unknown as Response;
      }
      throw new Error(`URL inesperada: ${urlStr}`);
    };

    const syncSummary = await syncSpStoreEanIndexAndBatchPrices(
      {
        networks: ['paodeacucar'],
        maxGpaDepartmentPages: 1,
        maxGpaDetailLookups: 0,
        resetCursors: true,
      },
      {
        store: noopOfferStore,
        skuStore,
        fetchFn: mockFetch,
      },
    );

    assert.equal(syncSummary.total_price_offers_upserted, 1);
    assert.equal(syncSummary.results_by_network.paodeacucar?.price_offers_upserted, 1);

    const savedSku = await skuStore.getByNetworkAndSku('paodeacucar', 'GPA-7701');
    assert.ok(savedSku);
    assert.equal(savedSku.price, 44.9);
    assert.equal(savedSku.regular_price, 54.9);
    assert.equal(savedSku.promo_price, 44.9);
    assert.equal(savedSku.loyalty_price, 39.9);

    // Expõe as 3 camadas no contrato de cotação (`POST /api/quote/taxonomy-candidates`)
    const snapshot: QuoteCandidatesDataSnapshot = {
      taxonomyNodes: [
        buildTaxonomyNode({
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          produto_generico: 'Azeite de Oliva',
          categoria_macro: 'Mercearia',
          subcategoria: 'Óleos e Azeites',
          dimensional_profile: {
            price_basis: 'PER_PACK',
            unit: 'un',
            typical_net_quantity_base: 0.5,
            base_unit: 'l',
          },
        }),
      ],
      catalogDocs: [
        {
          id: 'cat_azeite_7701',
          ean: '5601216120152',
          gtin: '5601216120152',
          clean_display_name: 'Azeite Extra Virgem Andorinha 500ml',
          brand: 'Andorinha',
          product_type_key: 'oleos_e_azeites__azeite_de_oliva',
          catalog_status: 'ready',
          taxonomy_source: 'deterministic',
          tamanho: '500ml',
        },
      ],
      similarityEdges: [],
      deparaRecords: [],
      marketOffers: [],
      storeSkuIndexRecords: [savedSku],
    };

    const quoteStore: QuoteTaxonomyCandidatesStore = {
      loadSnapshot: async () => snapshot,
    };

    const quoteRes = await getQuoteTaxonomyCandidates(
      {
        cep: '04101-000',
        items: [{ product_type_key: 'oleos_e_azeites__azeite_de_oliva', anchor_ean: '5601216120152' }],
      },
      { store: quoteStore },
    );

    const pdaOffer =
      quoteRes.results_by_key['oleos_e_azeites__azeite_de_oliva']?.candidates[0]?.store_offers
        .paodeacucar;
    assert.ok(pdaOffer);
    assert.equal(pdaOffer.effective_price, 44.9);
    assert.equal(pdaOffer.regular_price, 54.9);
    assert.equal(pdaOffer.promo_price, 44.9);
    assert.equal(pdaOffer.loyalty_price, 39.9);
    assert.equal(pdaOffer.discount_percent, 18.21);
  });
});


