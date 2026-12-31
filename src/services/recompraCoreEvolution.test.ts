import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  buildCurationSystemInstruction,
  resolveCatalogDisplayName,
  sanitizeCleanDisplayName,
  validateGeminiSuggestionStrict,
} from '../engines/curationAiSuggester.ts';
import {
  classifyBatchWithMotor2ACascade,
  classifyItemWithMotor2ACascade,
} from '../engines/motor2aCascade.ts';
import { resolveConceptualPriceBasis } from '../engines/ingestion.ts';
import { buildSubcategoriesByMacroMap } from '../engines/taxonomy.ts';
import {
  detectMisclassifiedPerWeightSku,
  evaluateCatalogSkuHealth,
  isEanLookupInCooldown,
  isSkuEligibleForStage4EanLookup,
  isSkuWeighableOrBulk,
  normalizeBrand,
  stripImproperUnitSuffix,
} from '../engines/catalogSanitization.ts';
import {
  countEligibleMissingEanCatalogItems,
  enrichCatalogMissingEanBatch,
  type CatalogCommercialEnricherStore,
  type StoreCatalogCandidate,
} from './catalogCommercialEnricher.ts';
import {
  InMemoryPipelineOrchestratorStore,
  PROTECTED_RESET_COLLECTIONS,
  reprocessCatalogPreservingCuration,
  RESET_CONFIRMATION_PHRASE,
  resetCatalogAndSimulations,
  sanitizeMasterCatalog,
  type CatalogMaintenanceStore,
} from './masterPipelineOrchestrator.ts';
import { createAdminPipelineRouter } from '../functions/pipelineRoutes.ts';
import {
  detectSefazPageBlockOrCaptcha,
  extractSefazSpDetailedProductsHttp,
  type SefazFetchLike,
} from './sefazParser.ts';
import {
  executeIngestPurchase,
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';

async function invokeExpressJson(
  app: express.Express,
  method: 'GET' | 'POST',
  path: string,
  options?: { headers?: Record<string, string>; body?: Record<string, unknown> },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind test HTTP server.');
    }
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options?.headers ?? {}),
      },
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('Recompra Core Evolution — 1. clean_display_name & zero (kg) suffix', () => {
  it('instructs gemini-3.5-flash-lite to generate clean_display_name and NEVER appends (kg)/(L)/(un) suffixes', () => {
    const sys = buildCurationSystemInstruction();
    assert.ok(sys.includes('clean_display_name'));
    assert.ok(sys.includes('NUNCA anexe unidades internas de comparação'));

    assert.equal(
      sanitizeCleanDisplayName('Pão Francês', { unit: 'KG', priceBasis: 'PER_WEIGHT' }),
      'Pão Francês',
    );

    assert.equal(
      sanitizeCleanDisplayName('Pão Francês (kg)', { unit: 'KG', priceBasis: 'PER_WEIGHT' }),
      'Pão Francês',
    );

    assert.equal(
      sanitizeCleanDisplayName('Creme de Leite Itambé 200g (kg)', {
        unit: 'UN',
        priceBasis: 'PER_PACK',
      }),
      'Creme de Leite Itambé 200g',
    );

    assert.equal(
      sanitizeCleanDisplayName('Suco Integral 1L (L)', { unit: 'UN', priceBasis: 'PER_PACK' }),
      'Suco Integral 1L',
    );

    assert.equal(
      sanitizeCleanDisplayName('7891000100103', { ean: '7891000100103', unit: 'UN' }),
      '',
    );

    assert.equal(
      sanitizeCleanDisplayName('Mambo > Laticínios > Creme de Leite Itambé 200g', { unit: 'UN' }),
      'Creme de Leite Itambé 200g',
    );
  });

  it('resolves display name prioritizing clean_display_name for PER_WEIGHT and commercial_name for PER_UNIT', () => {
    assert.equal(
      resolveCatalogDisplayName({
        price_basis: 'PER_WEIGHT',
        unidade_efetiva: 'KG',
        commercial_name: 'Foto Errada Loja',
        clean_display_name: 'Pão Francês',
        descricao_original: 'PAO FRANC ULTRAPA KG',
      }),
      'Pão Francês',
    );

    assert.equal(
      resolveCatalogDisplayName({
        price_basis: 'PER_UNIT',
        unidade_efetiva: 'UN',
        commercial_name: 'Creme de Leite UHT Itambé 200g',
        clean_display_name: 'Creme de Leite Itambé 200g',
        descricao_original: 'CR LTE ITAMB 200G',
      }),
      'Creme de Leite UHT Itambé 200g',
    );

    assert.equal(
      resolveCatalogDisplayName({
        price_basis: 'PER_UNIT',
        unidade_efetiva: 'UN',
        clean_display_name: 'Creme de Leite Itambé 200g',
        descricao_original: 'CR LTE ITAMB 200G',
      }),
      'Creme de Leite Itambé 200g',
    );
  });

  it('propagates clean_display_name through validateGeminiSuggestionStrict and Motor 2A Layer 1 cascade', async () => {
    const subMap = buildSubcategoriesByMacroMap();
    const strict = validateGeminiSuggestionStrict(
      {
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Laticínios Culinários',
        produto_generico: 'Creme de Leite',
        product_type_key: 'laticinios_culinarios__creme_de_leite',
        product_type_label: 'Creme de Leite',
        onde_guardamos_efetivo: 'Despensa/Armário',
        clean_display_name: 'Creme de Leite Itambé 200g',
        justificativa: 'Abreviação expandida de cupom fiscal.',
      },
      {
        id: 'sku-cr-lte',
        descricao: 'CR LTE ITAMB 200G',
        subcategoriesByMacro: subMap,
      },
    );

    assert.equal(strict?.clean_display_name, 'Creme de Leite Itambé 200g');

    const batch = await classifyBatchWithMotor2ACascade(
      [{ id: 'sku-cr-lte', descricao: 'CR LTE ITAMB 200G', descricao_original: 'CR LTE ITAMB 200G' }],
      {
        subcategoriesByMacro: subMap,
        aiSuggester: async () => strict!,
      },
    );
    const matchedEntry = batch.find((entry) => entry.item.id === 'sku-cr-lte');
    assert.equal(matchedEntry?.result.clean_display_name, 'Creme de Leite Itambé 200g');
  });
});

describe('Recompra Core Evolution — 2. Stage 4 4-network enrichment optimizations', () => {
  it('uses clean_display_name + tamanho as primary query, blocks EAN collisions, and skips PER_WEIGHT bulk items', async () => {
    const docs: Array<Record<string, unknown> & { id: string }> = [
      {
        id: 'existing-itamb-owner',
        descricao: 'CR LTE ITAMB 200G',
        descricao_original: 'CR LTE ITAMB 200G',
        clean_display_name: 'Creme de Leite Itambé 200g',
        gtin: '7896051111016',
        ean: '7896051111016',
        gtin_source: 'sefaz',
        commercial_name: 'Creme de Leite Itambé 200g',
        brand: 'Itambé',
        image_url: 'https://cdn.example.com/itambe.jpg',
        enrichment_source: 'store_catalog',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Laticínios Culinários',
        produto_generico: 'Creme de Leite',
        product_type_key: 'laticinios_culinarios__creme_de_leite',
        price_basis: 'PER_UNIT',
        unidade_efetiva: 'UN',
      },
      {
        id: 'sku-no-ean-collision',
        descricao: 'CR LTE NESTLE 200G',
        descricao_original: 'CR LTE NESTLE 200G',
        clean_display_name: 'Creme de Leite Nestlé',
        tamanho: '200g',
        gtin: null,
        gtin_source: 'none',
        enrichment_source: 'none',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Laticínios Culinários',
        produto_generico: 'Creme de Leite',
        product_type_key: 'laticinios_culinarios__creme_de_leite',
        price_basis: 'PER_UNIT',
        unidade_efetiva: 'UN',
      },
      {
        id: 'sku-weighable-bread',
        descricao: 'PAO FRANC ULTRAPA KG',
        descricao_original: 'PAO FRANC ULTRAPA KG',
        clean_display_name: 'Pão Francês (kg)',
        gtin: null,
        gtin_source: 'none',
        enrichment_source: 'none',
        categoria_macro: 'Padaria e matinais',
        subcategoria: 'Pães Frescos',
        produto_generico: 'Pão Francês',
        product_type_key: 'paes_frescos__pao_frances',
        price_basis: 'PER_WEIGHT',
        unidade_efetiva: 'KG',
      },
    ];

    const patches = new Map<string, Record<string, unknown>>();
    const store: CatalogCommercialEnricherStore = {
      listCatalogDocs: async () => docs,
      getCatalogDoc: async (id) => docs.find((d) => d.id === id) ?? null,
      patchCatalogDoc: async (id, patch) => {
        patches.set(id, { ...(patches.get(id) ?? {}), ...patch });
      },
      listTaxonomyDocs: async () => [],
      listMarketPriceCacheDocs: async () => [],
      listDeparaDocs: async () => [],
    };

    const capturedQueries: string[][] = [];
    const storeSearchFn = async (params: {
      redeSlug: string;
      queries: string[];
    }): Promise<StoreCatalogCandidate[]> => {
      capturedQueries.push(params.queries);
      if (params.redeSlug === 'mambo') {
        return [
          {
            rede_slug: 'mambo',
            gtin: '7896051111016', // collides with existing-itamb-owner!
            name: 'Creme de Leite Nestlé 200g',
            brand: 'Nestlé',
            image_url: 'https://cdn.example.com/nestle.jpg',
            store_category_path: 'Laticínios > Creme de Leite',
            net_quantity_value: 200,
            net_quantity_unit: 'g',
            origin: 'live_api',
          },
        ];
      }
      return [];
    };

    const summary = await enrichCatalogMissingEanBatch(
      { limit: 10, retailOnly: true },
      {
        store,
        storeSearchFn,
        enableAiVerification: false,
        storeLookupConcurrency: 2,
        storeLookupJitterMs: 0,
      },
    );

    assert.equal(summary.weighable_skipped, 1);
    assert.equal(summary.eans_recovered, 0);
    assert.ok((summary.ean_collisions_blocked ?? 0) >= 1);
    assert.equal(capturedQueries[0]?.[0], 'Creme de Leite Nestlé 200g');
    assert.equal(patches.has('sku-weighable-bread'), false);

    const collisionOutcome = summary.outcomes.find((o) => o.catalog_id === 'sku-no-ean-collision');
    assert.equal(collisionOutcome?.ean_collision_blocked, true);
    assert.equal(collisionOutcome?.plausibility?.lock_triggered, 'ean_collision');
  });
});

describe('Recompra Core Evolution — 3. Pipeline maintenance operations & RBAC routes', () => {
  const stubStageExecutors = () => ({
    1: async () => ({
      ok: true as const,
      synced_at: '2026-01-01T00:00:00.000Z',
      total_networks: 4,
      succeeded: 4,
      cached_fallback: 0,
      failed: 0,
      browser_fallback_needed: 0,
      total_paths: 120,
      results: [],
    }),
    2: async () => ({
      ok: true as const,
      dryRun: false,
      totalScanned: 3,
      duplicateGroupsCount: 0,
      mergedCount: 0,
      updatedDeparaRefs: 0,
      updatedShoppingListRefs: 0,
      groups: [],
    }),
    3: async () => ({
      processedInBatch: 88,
      totalTarget: 88,
      nextOffset: 88,
      done: true,
      model: 'gemini-3.5-flash-lite',
      force: false,
      stats: {
        enriched: 0,
        mappedDepartments: 0,
        skippedIdempotent: 88,
        preservedManual: 0,
        failed: 0,
      },
      queueSummary: {
        totalNodes: 88,
        alreadyEnriched: 88,
        preservedManual: 0,
      },
      sampleErrors: [],
    }),
    4: async () => ({
      ok: true as const,
      total_scanned: 3,
      total_eligible: 0,
      total_processed: 0,
      eans_recovered: 0,
      enriched_commercial: 0,
      store_catalog_enriched: 0,
      open_food_facts_enriched: 0,
      weighable_skipped: 0,
      manual_preserved: 0,
      already_complete_skipped: 3,
      no_match_count: 0,
      remaining_eligible: 0,
      outcomes: [],
    }),
    5: async () => ({
      audit: {
        ok: true as const,
        mode: 'audit_existing' as const,
        total_audited: 3,
        kept_count: 3,
        cleared_count: 0,
        manual_skipped: 0,
        cleared_items: [],
      },
      sessions: {
        ok: true as const,
        dry_run: false,
        uid_filter: null,
        sessions_scanned: 0,
        closed_sessions_processed: 0,
        skipped_legacy_sessions: 0,
        confirmed_items_scanned: 0,
        substitutes_scanned: 0,
        depara_upserted: 0,
        depara_unchanged: 0,
        skipped_orphans: 0,
        skipped_non_partner: 0,
        skipped_quality_gate: 0,
        taxonomy_paths_incorporated: 0,
        taxonomy_paths_already_present: 0,
        taxonomy_manual_preserved: 0,
        tree_paths_incorporated: 0,
        duration_ms: 1,
      },
    }),
  });

  it('reprocessCatalogPreservingCuration preserves manual_override, manual_commercial_override, and SEFAZ EANs', async () => {
    const catalogDocs: Array<Record<string, unknown> & { id: string }> = [
      {
        id: 'manual-both',
        manual_override: true,
        manual_commercial_override: true,
        gtin: '7891000100103',
        gtin_source: 'sefaz',
        commercial_name: 'Nome Curado',
        categoria_macro: 'Despensa e mercearia',
      },
      {
        id: 'auto-with-sefaz-ean',
        manual_override: false,
        manual_commercial_override: false,
        gtin: '7896051111016',
        gtin_source: 'sefaz',
        commercial_name: 'Auto Nome',
        categoria_macro: 'Frios e laticínios',
      },
      {
        id: 'auto-with-store-ean',
        manual_override: false,
        manual_commercial_override: false,
        gtin: '7891910000197',
        gtin_source: 'store_lookup',
        commercial_name: 'Auto Loja',
        categoria_macro: 'Despensa e mercearia',
      },
    ];

    const patchedById = new Map<string, Record<string, unknown>>();
    const maintenanceStore: CatalogMaintenanceStore = {
      listCatalogDocs: async () => catalogDocs,
      batchPatchCatalogDocs: async (updates) => {
        for (const u of updates) {
          patchedById.set(u.id, u.patch);
        }
        return updates.length;
      },
      purgeCollection: async () => 0,
    };

    const result = await reprocessCatalogPreservingCuration(
      { eanBatchLimit: 10 },
      {
        pipelineStore: new InMemoryPipelineOrchestratorStore(),
        maintenanceStore,
        stageExecutors: stubStageExecutors(),
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.cleanup.manual_taxonomy_preserved, 1);
    assert.equal(result.cleanup.manual_commercial_preserved, 1);
    assert.equal(result.cleanup.sefaz_eans_preserved, 2);
    assert.equal(result.cleanup.taxonomy_cleared, 2);
    assert.equal(result.cleanup.commercial_cleared, 2);
    assert.equal(result.cleanup.store_lookup_eans_cleared, 1);
    assert.equal(patchedById.has('manual-both'), false);
    assert.equal(patchedById.get('auto-with-sefaz-ean')?.gtin, undefined);
    assert.equal(patchedById.get('auto-with-store-ean')?.gtin, null);
    assert.equal(result.run.status, 'ok');
  });

  it('resetCatalogAndSimulations enforces confirmation phrase and never purges protected RBAC or product_taxonomy collections', async () => {
    const purged: string[] = [];
    const maintenanceStore: CatalogMaintenanceStore = {
      listCatalogDocs: async () => [],
      batchPatchCatalogDocs: async () => 0,
      purgeCollection: async (col) => {
        purged.push(col);
        return 2;
      },
    };

    await assert.rejects(
      () => resetCatalogAndSimulations({ confirmation: 'errado' }, { maintenanceStore }),
      /Confirmação explícita obrigatória/i,
    );
    assert.equal(purged.length, 0);

    const res = await resetCatalogAndSimulations(
      { confirmation: RESET_CONFIRMATION_PHRASE },
      { maintenanceStore },
    );

    assert.equal(res.ok, true);
    assert.equal(res.total_deleted, purged.length * 2);
    for (const protectedCol of PROTECTED_RESET_COLLECTIONS) {
      assert.ok(!purged.includes(protectedCol));
      assert.ok(res.protected_collections_preserved.includes(protectedCol));
    }
    assert.ok(purged.includes('global_products_catalog'));
    assert.ok(purged.includes('audit_shopping_sessions'));
  });

  it('protects maintenance HTTP routes with Bearer + super_admin RBAC and explicit confirmation', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminPipelineRouter({
        apiToken: 'test-secret-token',
        listAdminUsers: async () => [
          { email: 'admin@recompra.app', role: 'super_admin', active: true },
          { email: 'curator@recompra.app', role: 'curator', active: true },
        ],
        pipelineStore: new InMemoryPipelineOrchestratorStore(),
        maintenanceStore: {
          listCatalogDocs: async () => [],
          batchPatchCatalogDocs: async () => 0,
          purgeCollection: async () => 1,
        },
        stageExecutors: stubStageExecutors(),
      }),
    );

    // 401 without Bearer
    const unauth = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/reset-catalog-and-simulations', {
      body: { confirmation: RESET_CONFIRMATION_PHRASE },
    });
    assert.equal(unauth.status, 401);

    // 403 for non-super_admin
    const forbidden = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/reprocess-preserving-curation', {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'curator@recompra.app',
      },
      body: {},
    });
    assert.equal(forbidden.status, 403);

    // 400 when confirmation phrase is missing/wrong
    const badConfirm = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/reset-catalog-and-simulations', {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: { confirmation: 'NAO_CONFIRMEI' },
    });
    assert.equal(badConfirm.status, 400);

    // 200 for super_admin with valid confirmation
    const okReset = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/reset-catalog-and-simulations', {
      headers: {
        Authorization: 'Bearer test-secret-token',
        'x-admin-email': 'admin@recompra.app',
      },
      body: { confirmation: RESET_CONFIRMATION_PHRASE },
    });
    assert.equal(okReset.status, 200);
    assert.equal(okReset.body.ok, true);
  });
});

describe('Recompra Core Evolution — 4. Pure HTTP SEFAZ-SP postback & graceful Step 1 DANFE fallback', () => {
  const validKey = '35261147508411030730651230003808101162734274';
  const validUrl = `https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${validKey}|2|1|1|abc`;

  it('detects CAPTCHA and HTTP 403/429 WAF blocks on Step 1 with graceful fallback and pt-BR headers', async () => {
    assert.equal(
      detectSefazPageBlockOrCaptcha('<div class="g-recaptcha">Não sou um robô</div>', 200).category,
      'captcha',
    );
    assert.equal(
      detectSefazPageBlockOrCaptcha('<html>Access Denied</html>', 403).category,
      'blocked',
    );

    let capturedAcceptLanguage = '';
    const captchaFetch: SefazFetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAcceptLanguage = headers['Accept-Language'] ?? '';
      return {
        status: 200,
        ok: true,
        url: String(url),
        headers: new Headers(),
        text: async () => '<html><body><div class="g-recaptcha"></div><p>Não sou um robô</p></body></html>',
      };
    };

    const captchaRes = await extractSefazSpDetailedProductsHttp(
      { accessKey: validKey, qrUrl: validUrl },
      {
        logger: { warn: () => undefined, info: () => undefined },
        fetchFn: captchaFetch,
      },
    );

    assert.equal(captchaRes.ok, false);
    assert.equal(captchaRes.fallbackUsed, true);
    assert.equal(captchaRes.unavailableBrowser, false);
    assert.equal(captchaRes.failureCategory, 'captcha');
    assert.ok(capturedAcceptLanguage.includes('pt-BR'));

    const blockedFetch: SefazFetchLike = async (url) => ({
      status: 403,
      ok: false,
      url: String(url),
      headers: new Headers(),
      text: async () => '<html><body>Acesso Negado pelo firewall</body></html>',
    });

    const blockedRes = await extractSefazSpDetailedProductsHttp(
      { accessKey: validKey, qrUrl: validUrl },
      {
        logger: { warn: () => undefined, info: () => undefined },
        fetchFn: blockedFetch,
      },
    );
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.fallbackUsed, true);
    assert.equal(blockedRes.failureCategory, 'blocked');
    assert.equal(blockedRes.httpStatus, 403);
  });

  it('falls back to Step 1 simple DANFE HTML when Step 2 postback hits CAPTCHA or HTTP 403', async () => {
    const step2CaptchaFetch: SefazFetchLike = async (url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return {
          status: 200,
          ok: true,
          url: String(url),
          headers: new Headers({ 'set-cookie': 'ASP.NET_SessionId=sid_fallback_1; path=/' }),
          text: async () => `
            <html><body>
              <form method="post" action="ConsultaQRCode.aspx">
                <input type="hidden" name="__VIEWSTATE" value="VS_STEP1" />
                <input type="hidden" name="__EVENTVALIDATION" value="EV_STEP1" />
                <input type="submit" name="btnVisualizarAbas" value="Visualizar em Abas" />
              </form>
              <table>
                <tr id="Item + 1">
                  <td><span class="txtTit">CR LTE ITAMB 200G</span><span class="RCod">(Código: 5511)</span><span class="Rqtd">Qtde.:2</span><span class="RUN">UN: UN</span><span class="RvlUnit">Vl. Unit.: 4,50</span></td>
                  <td><span class="valor">9,00</span></td>
                </tr>
              </table>
            </body></html>
          `,
        };
      }
      return {
        status: 200,
        ok: true,
        url: String(url),
        headers: new Headers(),
        text: async () => '<html><body><div class="g-recaptcha">Não sou um robô</div></body></html>',
      };
    };

    const res = await extractSefazSpDetailedProductsHttp(
      { accessKey: validKey, qrUrl: validUrl },
      {
        logger: { warn: () => undefined, info: () => undefined },
        fetchFn: step2CaptchaFetch,
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.sourceMode, 'danfe_resumido_fallback');
    assert.equal(res.failureCategory, 'captcha');
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]?.xProd, 'CR LTE ITAMB 200G');
    assert.equal(res.items[0]?.cProd, '5511');
  });

  it('enforces controlled overall timeout via AbortController and falls back gracefully without throwing', async () => {
    const slowFetch: SefazFetchLike = async (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
      });

    const timeoutRes = await extractSefazSpDetailedProductsHttp(
      { accessKey: validKey, qrUrl: validUrl, timeoutMs: 500 },
      {
        logger: { warn: () => undefined, info: () => undefined },
        fetchFn: slowFetch,
      },
    );

    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.fallbackUsed, true);
    assert.equal(timeoutRes.unavailableBrowser, false);
    assert.equal(timeoutRes.failureCategory, 'timeout');
  });
});

describe('Recompra Core Evolution — 5. Hardened mobile_import whitelist & clean_display_name', () => {
  it('blocks stale non-override catalog keys and invented AI keys outside active product_taxonomy while preserving manual_override and generating clean_display_name', async () => {
    const store = new InMemoryIngestPurchaseStore({
      productTaxonomy: {
        laticinios__creme_de_leite: {
          product_type_key: 'laticinios__creme_de_leite',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios',
          produto_generico: 'Creme de Leite',
          onde_guardamos_efetivo: 'Despensa/Armário',
          active: true,
        },
        paes__pao_frances: {
          product_type_key: 'paes__pao_frances',
          categoria_macro: 'Padaria e café da manhã',
          subcategoria: 'Pães',
          produto_generico: 'Pão Francês',
          onde_guardamos_efetivo: 'Bancada/Fruteira',
          active: true,
        },
      },
      globalCatalog: {
        // Item 1: SKU existente SEM manual_override com chave inventada fora da whitelist (deve ser reclassificado)
        '7896051111016': {
          id: '7896051111016',
          gtin: '7896051111016',
          ean: '7896051111016',
          descricao: 'CR LTE ITAMB 200G',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Laticínios',
          produto_generico: 'Creme Inventado',
          product_type_key: 'laticinios__chave_inventada_antiga',
          onde_guardamos_efetivo: 'Despensa/Armário',
          manual_override: false,
        },
        // Item 2: SKU existente COM chave válida na whitelist mas SEM clean_display_name
        PAOFRANCULTRAPAKG: {
          id: 'PAOFRANCULTRAPAKG',
          descricao: 'PAO FRANC ULTRAPA KG',
          aliases: ['PAOFRANCULTRAPAKG'],
          categoria_macro: 'Padaria e café da manhã',
          subcategoria: 'Pães',
          produto_generico: 'Pão Francês',
          product_type_key: 'paes__pao_frances',
          onde_guardamos_efetivo: 'Bancada/Fruteira',
          manual_override: false,
        },
        // Item 3: SKU existente COM manual_override === true (trava soberana preservada)
        '7891000100103': {
          id: '7891000100103',
          gtin: '7891000100103',
          ean: '7891000100103',
          descricao: 'LT COND MOCA 395G',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Doces e Sobremesas',
          produto_generico: 'Leite Condensado',
          product_type_key: 'doces_e_sobremesas__leite_condensado',
          onde_guardamos_efetivo: 'Despensa/Armário',
          clean_display_name: 'Leite Condensado Moça 395g',
          manual_override: true,
        },
      },
      purchasesByUser: {
        'uid-mobile-1': {
          'compra-mobile-wl-1': {
            estabelecimento: 'Pão de Açúcar',
            data_emissao: '2026-12-09T10:00:00.000Z',
            itens: [
              {
                descricaoOriginal: 'CR LTE ITAMB 200G',
                ean: '7896051111016',
                quantidade: 2,
                unidade: 'UN',
                valorUnitario: 4.49,
                valorTotal: 8.98,
              },
              {
                descricaoOriginal: 'PAO FRANC ULTRAPA KG',
                quantidade: 0.45,
                unidade: 'KG',
                valorUnitario: 18.9,
                valorTotal: 8.5,
              },
              {
                descricaoOriginal: 'LT COND MOCA 395G',
                ean: '7891000100103',
                quantidade: 1,
                unidade: 'UN',
                valorUnitario: 7.99,
                valorTotal: 7.99,
              },
              {
                descricaoOriginal: 'ITEM EXOTICO INVENTADO 500G',
                quantidade: 1,
                unidade: 'UN',
                valorUnitario: 19.9,
                valorTotal: 19.9,
              },
            ],
          },
        },
      },
    });

    const result = await executeIngestPurchase(
      {
        uid: 'uid-mobile-1',
        compraId: 'compra-mobile-wl-1',
        source: 'mobile_import',
      },
      store,
      {
        curationAiSuggester: async (input) => {
          if ((input.descricao ?? '').includes('CR LTE ITAMB')) {
            return {
              categoria_macro: 'Frios e laticínios',
              subcategoria: 'Laticínios',
              produto_generico: 'Creme de Leite',
              product_type_key: 'laticinios__creme_de_leite',
              product_type_label: 'Creme de Leite',
              onde_guardamos_efetivo: 'Despensa/Armário',
              clean_display_name: 'Creme de Leite Itambé 200g',
              model: 'gemini-3.5-flash-lite',
              source: 'gemini',
            };
          }
          // Tenta devolver uma chave inventada fora da whitelist para o item exótico
          return {
            categoria_macro: 'Despensa e mercearia',
            subcategoria: 'Grãos e Cereais',
            produto_generico: 'Item Exótico',
            product_type_key: 'graos_e_cereais__item_exotico_inventado',
            product_type_label: 'Item Exótico',
            onde_guardamos_efetivo: 'Despensa/Armário',
            clean_display_name: 'Item Exótico 500g',
            model: 'gemini-3.5-flash-lite',
            source: 'gemini',
          };
        },
        cleanDisplayNameGenerator: async (inp) => {
          if (inp.descricao.includes('PAO FRANC')) {
            return 'Pão Francês (kg)';
          }
          return '';
        },
        autoEnrichCanonicalNodes: () => undefined,
        enrichReceiptCatalogCommercial: () => undefined,
      },
    );

    assert.equal(result.status, 200);
    const savedPurchase = await store.getUserPurchase('uid-mobile-1', 'compra-mobile-wl-1');
    const savedItems = (savedPurchase?.itens ?? []) as Array<Record<string, unknown>>;
    assert.equal(savedItems.length, 4);

    // 1. SKU com chave antiga fora da whitelist foi reclassificado para a whitelist oficial + clean_display_name
    const creme = savedItems.find((i) => i.descricao_original === 'CR LTE ITAMB 200G');
    assert.equal(creme?.product_type_key, 'laticinios__creme_de_leite');
    assert.equal(creme?.clean_display_name, 'Creme de Leite Itambé 200g');
    assert.equal(creme?.needs_curation, false);

    // 2. SKU adotado do catálogo sem clean_display_name ganhou nome limpo via gerador (sem sufixo "(kg)")
    const pao = savedItems.find((i) => i.descricao_original === 'PAO FRANC ULTRAPA KG');
    assert.equal(pao?.product_type_key, 'paes__pao_frances');
    assert.equal(pao?.clean_display_name, 'Pão Francês');
    assert.equal(pao?.needs_curation, false);

    // 3. SKU com manual_override === true foi preservado intacto
    const moca = savedItems.find((i) => i.descricao_original === 'LT COND MOCA 395G');
    assert.equal(moca?.product_type_key, 'doces_e_sobremesas__leite_condensado');
    assert.equal(moca?.taxonomy_source, 'catalog_manual_override');
    assert.equal(moca?.clean_display_name, 'Leite Condensado Moça 395g');

    // 4. Item cuja IA tentou inventar chave fora da whitelist foi bloqueado (needs_curation: true, key vazia)
    //    mas preservou clean_display_name gerado
    const exotico = savedItems.find((i) => i.descricao_original === 'ITEM EXOTICO INVENTADO 500G');
    assert.equal(exotico?.product_type_key, '');
    assert.equal(exotico?.needs_curation, true);
    assert.equal(exotico?.clean_display_name, 'Item Exótico 500g');
  });
});

describe('Catalog Master Normalization, Health Decoupling & Stage 4 Cooldown', () => {
  it('normalizes placeholder brands to null and keeps real consumer brands clean', () => {
    for (const placeholder of [
      '',
      '   ',
      '-',
      '—',
      'N/A',
      'n/a',
      'Não identificada',
      'nao identificada',
      'Sem marca',
      'Desconhecida',
      'Indefinida',
      'Genérico',
      'generico',
      'Genérico Hortifrúti',
      'generico padaria',
      null,
      undefined,
    ]) {
      assert.equal(normalizeBrand(placeholder), null, `Expected null for ${String(placeholder)}`);
    }

    assert.equal(normalizeBrand('Marca Exemplo Ltda.'), 'Marca Exemplo');
    assert.equal(normalizeBrand('Fabricante Alpha S/A'), 'Fabricante Alpha');
    assert.equal(stripImproperUnitSuffix('Produto Teste 500g (kg)'), 'Produto Teste 500g');
    assert.equal(stripImproperUnitSuffix('Bebida Teste 1L (L) (un)'), 'Bebida Teste 1L');
  });

  it('marks valid SKUs without storefront photo or commercial_name as catalog_status "ready"', () => {
    const activeTax = new Map([
      [
        'graos__arroz_branco',
        {
          product_type_key: 'graos__arroz_branco',
          categoria_macro: 'Despensa e mercearia',
          subcategoria: 'Grãos',
          produto_generico: 'Arroz Branco',
          onde_guardamos_efetivo: 'Despensa/Armário',
          dimensional_profile: { unit: 'un', price_basis: 'PER_PACK' },
        },
      ],
    ]);

    const readyEval = evaluateCatalogSkuHealth(
      {
        product_type_key: 'graos__arroz_branco',
        clean_display_name: 'Arroz Branco Tipo 1 5kg',
        unidade_efetiva: 'UN',
        price_basis: 'PER_PACK',
        image_url: null,
        commercial_name: null,
        enrichment_source: 'none',
      },
      activeTax,
    );
    assert.equal(readyEval.catalog_status, 'ready');
    assert.equal(readyEval.reasons.length, 0);

    const pendingBadSuffix = evaluateCatalogSkuHealth(
      {
        product_type_key: 'graos__arroz_branco',
        clean_display_name: 'Arroz Branco 5kg (kg)',
        unidade_efetiva: 'UN',
        price_basis: 'PER_PACK',
      },
      activeTax,
    );
    assert.equal(pendingBadSuffix.catalog_status, 'pending');

    const pendingUnknownKey = evaluateCatalogSkuHealth(
      {
        product_type_key: 'inexistente__chave',
        clean_display_name: 'Produto Qualquer 200g',
        unidade_efetiva: 'UN',
        price_basis: 'PER_PACK',
      },
      activeTax,
    );
    assert.equal(pendingUnknownKey.catalog_status, 'pending');
  });

  it('excludes weighable/bulk SKUs (from SKU or taxonomy) and applies 30-day not_found cooldown in Stage 4', () => {
    const now = new Date('2026-12-09T12:00:00.000Z');
    const taxonomyNodes = [
      {
        id: 'frutas__maca',
        product_type_key: 'frutas__maca',
        product_type_label: 'Maçã',
        categoria_macro: 'Hortifrúti',
        subcategoria: 'Frutas',
        produto_generico: 'Maçã',
        onde_guardamos_efetivo: 'Bancada/Fruteira',
        dimensional_profile: { unit: 'kg' as const, price_basis: 'PER_WEIGHT' as const },
      },
      {
        id: 'graos__feijao',
        product_type_key: 'graos__feijao',
        product_type_label: 'Feijão',
        categoria_macro: 'Despensa e mercearia',
        subcategoria: 'Grãos',
        produto_generico: 'Feijão',
        onde_guardamos_efetivo: 'Despensa/Armário',
        dimensional_profile: { unit: 'un' as const, price_basis: 'PER_PACK' as const },
      },
    ];

    const weighableByTax = {
      id: 'sku-granel-tax',
      descricao: 'Maçã Gala',
      product_type_key: 'frutas__maca',
    };
    assert.equal(isSkuWeighableOrBulk(weighableByTax, taxonomyNodes[0]), true);
    assert.equal(
      isSkuEligibleForStage4EanLookup(weighableByTax, taxonomyNodes[0], { now }).eligible,
      false,
    );

    const recentNotFound = {
      id: 'sku-not-found-recent',
      descricao: 'Feijão Carioca 1kg',
      product_type_key: 'graos__feijao',
      unidade_efetiva: 'UN',
      price_basis: 'PER_PACK',
      ean_lookup_status: 'not_found',
      ean_lookup_checked_at: '2026-11-25T12:00:00.000Z', // 14 days ago (< 30d cooldown)
    };
    assert.equal(isEanLookupInCooldown(recentNotFound, now), true);
    assert.equal(
      isSkuEligibleForStage4EanLookup(recentNotFound, taxonomyNodes[1], { now }).eligible,
      false,
    );

    const expiredNotFound = {
      id: 'sku-not-found-expired',
      descricao: 'Feijão Preto 1kg',
      product_type_key: 'graos__feijao',
      unidade_efetiva: 'UN',
      price_basis: 'PER_PACK',
      ean_lookup_status: 'not_found',
      ean_lookup_checked_at: '2026-10-01T12:00:00.000Z', // > 30d ago
    };
    assert.equal(isEanLookupInCooldown(expiredNotFound, now), false);
    assert.equal(
      isSkuEligibleForStage4EanLookup(expiredNotFound, taxonomyNodes[1], { now }).eligible,
      true,
    );

    const counts = countEligibleMissingEanCatalogItems(
      [weighableByTax, recentNotFound, expiredNotFound],
      taxonomyNodes,
      now,
    );
    assert.equal(counts.weighable_count, 1);
    assert.equal(counts.not_found_cooldown_count, 1);
    assert.equal(counts.missing_ean_eligible, 1);
  });

  it('runs sanitizeMasterCatalog idempotently, preserves manual_override & gpc, and enforces Bearer+RBAC on endpoint', async () => {
    const docsMap = new Map<string, Record<string, unknown> & { id: string }>([
      [
        'sku-1',
        {
          id: 'sku-1',
          descricao: 'BEBIDA INTEGRAL 1L',
          descricao_original: 'BEBIDA INTEGRAL 1L',
          clean_display_name: 'Bebida Integral Alfa 1L (kg)',
          brand: 'Não identificada',
          marca: 'Genérico Bebidas',
          product_type_key: 'bebidas__suco_integral',
          unidade_efetiva: 'UN',
          price_basis: 'PER_PACK',
          gpc: '10000201 - Sucos',
          manual_override: true,
        },
      ],
      [
        'sku-2',
        {
          id: 'sku-2',
          descricao: 'MACA FRESCA KG',
          descricao_original: 'MACA FRESCA KG',
          clean_display_name: '',
          brand: '-',
          marca: 'Sem marca',
          product_type_key: 'frutas__maca',
          unidade_efetiva: 'KG',
          price_basis: 'PER_WEIGHT',
          manual_override: false,
        },
      ],
    ]);

    const maintenanceStore: CatalogMaintenanceStore = {
      async listCatalogDocs() {
        return Array.from(docsMap.values()).map((d) => ({ ...d }));
      },
      async batchPatchCatalogDocs(updates) {
        for (const u of updates) {
          const cur = docsMap.get(u.id);
          if (cur) docsMap.set(u.id, { ...cur, ...u.patch });
        }
        return updates.length;
      },
      async purgeCollection() {
        return 0;
      },
    };

    const catalogCommercialStore: CatalogCommercialEnricherStore = {
      async listCatalogDocs() {
        return Array.from(docsMap.values());
      },
      async getCatalogDoc(id) {
        return docsMap.get(id) ?? null;
      },
      async listTaxonomyDocs() {
        return [
          {
            id: 'bebidas__suco_integral',
            product_type_key: 'bebidas__suco_integral',
            product_type_label: 'Suco Integral',
            categoria_macro: 'Bebidas',
            subcategoria: 'Sucos',
            produto_generico: 'Suco Integral',
            onde_guardamos_efetivo: 'Despensa/Armário',
            dimensional_profile: { unit: 'un', price_basis: 'PER_PACK' as const },
          },
          {
            id: 'frutas__maca',
            product_type_key: 'frutas__maca',
            product_type_label: 'Maçã',
            categoria_macro: 'Hortifrúti',
            subcategoria: 'Frutas',
            produto_generico: 'Maçã',
            onde_guardamos_efetivo: 'Bancada/Fruteira',
            dimensional_profile: { unit: 'kg', price_basis: 'PER_WEIGHT' as const },
          },
        ];
      },
      async patchCatalogDoc(id, patch) {
        const cur = docsMap.get(id);
        if (cur) docsMap.set(id, { ...cur, ...patch });
      },
      async listMarketPriceCacheDocs() {
        return [];
      },
      async listDeparaDocs() {
        return [];
      },
    };

    const aiSanitizeMock = async (
      inputs: ReadonlyArray<{ id: string }>,
    ) => {
      const out = new Map<string, { id: string; clean_display_name: string; brand: string | null }>();
      for (const item of inputs) {
        if (item.id === 'sku-1') {
          out.set('sku-1', {
            id: 'sku-1',
            clean_display_name: 'Bebida Integral Alfa 1L',
            brand: 'Alfa',
          });
        }
        if (item.id === 'sku-2') {
          out.set('sku-2', {
            id: 'sku-2',
            clean_display_name: 'Maçã Fresca',
            brand: null,
          });
        }
      }
      return out;
    };

    const firstRun = await sanitizeMasterCatalog(
      { useAi: true },
      {
        maintenanceStore,
        catalogCommercialStore,
        aiSanitizeNamesAndBrandsFn: aiSanitizeMock,
      },
    );

    assert.equal(firstRun.ok, true);
    assert.equal(firstRun.updated_count, 2);
    assert.equal(firstRun.suffixes_cleaned, 1);
    assert.equal(firstRun.brands_cleaned, 2);
    assert.equal(firstRun.brands_extracted, 1);
    assert.equal(firstRun.ai_names_generated, 1);
    assert.equal(firstRun.weighable_marked_na, 1);
    assert.equal(firstRun.ready_count, 2);
    assert.equal(firstRun.pending_count, 0);
    assert.equal(firstRun.manual_preserved, 1);

    const sku1 = docsMap.get('sku-1')!;
    assert.equal(sku1.clean_display_name, 'Bebida Integral Alfa 1L');
    assert.equal(sku1.brand, 'Alfa');
    assert.equal(sku1.catalog_status, 'ready');
    assert.equal(sku1.product_type_key, 'bebidas__suco_integral');
    assert.equal(sku1.manual_override, true);
    assert.equal(sku1.gpc, '10000201 - Sucos');

    const sku2 = docsMap.get('sku-2')!;
    assert.equal(sku2.clean_display_name, 'Maçã Fresca');
    assert.equal(sku2.brand, null);
    assert.equal(sku2.marca, null);
    assert.equal(sku2.catalog_status, 'ready');
    assert.equal(sku2.ean_lookup_status, 'not_applicable');

    // Segunda execução deve ser 100% idempotente (0 updates)
    const secondRun = await sanitizeMasterCatalog(
      { useAi: true },
      {
        maintenanceStore,
        catalogCommercialStore,
        aiSanitizeNamesAndBrandsFn: aiSanitizeMock,
      },
    );
    assert.equal(secondRun.updated_count, 0);
    assert.equal(secondRun.ready_count, 2);

    // Endpoint HTTP protegido por Bearer + RBAC super_admin
    const app = express();
    app.use(express.json());
    app.use(
      '/api/admin',
      createAdminPipelineRouter({
        apiToken: 'secret-token-sanitize',
        listAdminUsers: async () => [
          { email: 'admin@recompra.app', role: 'super_admin', active: true },
          { email: 'viewer@recompra.app', role: 'viewer', active: true },
        ],
        maintenanceStore,
        catalogCommercialStore,
        aiSanitizeNamesAndBrandsFn: aiSanitizeMock,
      }),
    );

    const unauth = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/sanitize-catalog', {
      body: {},
    });
    assert.equal(unauth.status, 401);

    const forbidden = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/sanitize-catalog', {
      headers: {
        Authorization: 'Bearer secret-token-sanitize',
        'x-admin-email': 'viewer@recompra.app',
      },
      body: {},
    });
    assert.equal(forbidden.status, 403);

    const allowed = await invokeExpressJson(app, 'POST', '/api/admin/pipeline/sanitize-catalog', {
      headers: {
        Authorization: 'Bearer secret-token-sanitize',
        'x-admin-email': 'admin@recompra.app',
      },
      body: { dryRun: true },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.ok, true);
    assert.equal(allowed.body.ready_count, 2);
  });
});

describe('Conceptual Price Basis Rule (PER_PACK vs PER_WEIGHT vs PER_VOLUME) & GTIN Enrichment Unlock', () => {
  it('only assigns PER_WEIGHT to KG bulk or prefix-2 scale barcodes, and forces PER_PACK/PER_VOLUME for UN or valid non-scale GS1 GTIN', () => {
    const bulkTaxProfile = { price_basis: 'PER_WEIGHT', unit: 'kg' };

    // 1. Unidade comercial KG sem GTIN -> PER_WEIGHT
    const bulkKg = resolveConceptualPriceBasis({
      rawUnit: 'KG',
      gtin: null,
      texts: ['Item de Hortifruti Granel'],
      taxonomyDimensionalProfile: bulkTaxProfile,
    });
    assert.equal(bulkKg.price_basis, 'PER_WEIGHT');
    assert.equal(bulkKg.unidade_efetiva, 'KG');
    assert.equal(bulkKg.is_weighable, true);

    // 2. Código de balança iniciado em 2 -> PER_WEIGHT mesmo com texto ou UN
    const scaleItem = resolveConceptualPriceBasis({
      rawUnit: 'UN',
      gtin: '2012345001501',
      texts: ['Item Pesado na Balanca 150g'],
      taxonomyDimensionalProfile: { price_basis: 'PER_PACK', unit: 'un' },
    });
    assert.equal(scaleItem.price_basis, 'PER_WEIGHT');
    assert.equal(scaleItem.unidade_efetiva, 'KG');
    assert.equal(scaleItem.is_scale_barcode, true);

    // 3. Unidade comercial UN com gramatura fixa (150g / 170g / 200g) -> obrigatoriamente PER_PACK mesmo com taxonomia PER_WEIGHT
    const closedPackUn = resolveConceptualPriceBasis({
      rawUnit: 'UN',
      gtin: null,
      texts: ['Produto Embalado Fechado 170g'],
      taxonomyDimensionalProfile: bulkTaxProfile,
    });
    assert.equal(closedPackUn.price_basis, 'PER_PACK');
    assert.equal(closedPackUn.unidade_efetiva, 'UN');
    assert.equal(closedPackUn.is_weighable, false);

    // 4. GTIN GS1 válido (8, 12, 13 ou 14 dígitos não iniciado em 2) -> obrigatoriamente PER_PACK mesmo com taxonomia PER_WEIGHT
    for (const validGtin of ['78912342', '012345678905', '7891000100103', '17891000100100']) {
      const closedByGtin = resolveConceptualPriceBasis({
        rawUnit: 'KG',
        gtin: validGtin,
        texts: ['Produto Industrializado 150g'],
        taxonomyDimensionalProfile: bulkTaxProfile,
      });
      assert.equal(closedByGtin.price_basis, 'PER_PACK', `GTIN ${validGtin} deve ser PER_PACK`);
      assert.equal(closedByGtin.unidade_efetiva, 'UN');
      assert.equal(closedByGtin.is_weighable, false);
    }

    // 5. Unidade líquida (ml / L) com UN ou GTIN GS1 válido -> PER_VOLUME
    const liquidPack = resolveConceptualPriceBasis({
      rawUnit: 'UN',
      gtin: '7891000100103',
      texts: ['Bebida Embalada 500ml'],
      taxonomyDimensionalProfile: bulkTaxProfile,
    });
    assert.equal(liquidPack.price_basis, 'PER_VOLUME');
    assert.equal(liquidPack.unidade_efetiva, 'UN');
    assert.equal(liquidPack.is_weighable, false);
  });

  it('prevents taxonomy PER_WEIGHT from leaking onto UN or valid-GTIN items in Motor2A cascade and invoice ingestion', async () => {
    const activeNodes = [
      {
        product_type_key: 'frios_laticinios__item_fatiado',
        categoria_macro: 'Frios e laticínios',
        subcategoria: 'Frios e embutidos',
        produto_generico: 'Frio Fatiado',
        onde_guardamos_efetivo: 'Geladeira',
        active: true,
        dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
      },
    ];

    const cascadeRes = await classifyItemWithMotor2ACascade(
      {
        id: 'item-embalado-un',
        descricao: 'PRODUTO EMBALADO 150G',
        descricao_original: 'PRODUTO EMBALADO 150G',
        ean: '7891000100103',
        unidade_comercial: 'UN',
      },
      {
        activeTaxonomyNodes: activeNodes,
        enforceActiveWhitelist: true,
        aiSuggester: async () => ({
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Frios e embutidos',
          produto_generico: 'Frio Fatiado',
          product_type_key: 'frios_laticinios__item_fatiado',
          product_type_label: 'Frio Fatiado',
          onde_guardamos_efetivo: 'Geladeira',
          clean_display_name: 'Produto Embalado 150g',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        }),
      },
    );
    assert.equal(cascadeRes.resolved, true);
    assert.equal(cascadeRes.price_basis, 'PER_PACK');
    assert.equal(cascadeRes.unidade_efetiva, 'UN');

    // Ingestão completa (NFC-e / XML) com nó de taxonomia PER_WEIGHT -> SKU com UN + GTIN GS1 válido vira PER_PACK
    const ingestStore = new InMemoryIngestPurchaseStore({
      productTaxonomy: {
        frios_laticinios__item_fatiado: {
          product_type_key: 'frios_laticinios__item_fatiado',
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Frios e embutidos',
          produto_generico: 'Frio Fatiado',
          onde_guardamos_efetivo: 'Geladeira',
          active: true,
          dimensional_profile: { price_basis: 'PER_WEIGHT', unit: 'kg' },
        },
      },
      purchasesByUser: {
        'user-conceptual-dim': {
          'compra-conceptual-1': {
            estabelecimento: 'Mambo',
            cnpj: '11222333000181',
            data_emissao: '2026-12-09T10:00:00.000Z',
            itens: [
              {
                descricaoOriginal: 'ITEM FECHADO 170G',
                ean: '7891000100103',
                unidade: 'UN',
                quantidade: 1,
                valorUnitario: 12.9,
                valorTotal: 12.9,
              },
              {
                descricaoOriginal: 'ITEM GRANEL BALANCA',
                ean: '2012345003200',
                unidade: 'KG',
                quantidade: 0.32,
                valorUnitario: 45.0,
                valorTotal: 14.4,
              },
            ],
          },
        },
      },
    });

    await executeIngestPurchase(
      {
        uid: 'user-conceptual-dim',
        compraId: 'compra-conceptual-1',
        source: 'nfce',
      },
      ingestStore,
      {
        curationAiSuggester: async () => ({
          categoria_macro: 'Frios e laticínios',
          subcategoria: 'Frios e embutidos',
          produto_generico: 'Frio Fatiado',
          product_type_key: 'frios_laticinios__item_fatiado',
          product_type_label: 'Frio Fatiado',
          onde_guardamos_efetivo: 'Geladeira',
          clean_display_name: 'Item Fechado 170g',
          model: 'gemini-3.5-flash-lite',
          source: 'gemini',
        }),
        autoEnrichCanonicalNodes: () => undefined,
        enrichReceiptCatalogCommercial: () => undefined,
      },
    );

    const packagedCatalogDoc = await ingestStore.getCatalogProduct('7891000100103');
    assert.ok(packagedCatalogDoc, 'SKU embalado com GTIN válido deve existir no catálogo');
    assert.equal(packagedCatalogDoc?.price_basis, 'PER_PACK');
    assert.equal(packagedCatalogDoc?.unidade_efetiva, 'UN');

    const scaleCatalogDoc = await ingestStore.getCatalogProduct('sku_itemgranelbalanca');
    assert.ok(scaleCatalogDoc, 'Item de balança prefixo 2 deve existir no catálogo');
    assert.equal(scaleCatalogDoc?.price_basis, 'PER_WEIGHT');
    assert.equal(scaleCatalogDoc?.unidade_efetiva, 'KG');
  });

  it('auto-sanitizes misclassified non-manual PER_WEIGHT docs with valid GS1 GTIN, preserves manual_override & gpc, and unlocks 4-network image enrichment', async () => {
    const now = new Date('2026-12-09T12:00:00.000Z');
    const docs = new Map<string, Record<string, unknown> & { id: string }>([
      [
        '7891000100103',
        {
          id: '7891000100103',
          gtin: '7891000100103',
          ean: '7891000100103',
          descricao: 'ITEM EMBALADO 150G',
          clean_display_name: 'Item Embalado 150g',
          product_type_key: 'frios_laticinios__item_fatiado',
          unidade_comercial: 'UN',
          unidade_efetiva: 'KG',
          price_basis: 'PER_WEIGHT',
          ean_lookup_status: 'not_applicable',
          gpc: 'GPC_ISOLATED_KEEP',
          manual_override: false,
        },
      ],
      [
        '7891000100110',
        {
          id: '7891000100110',
          gtin: '7891000100110',
          ean: '7891000100110',
          descricao: 'ITEM MANUAL TRAVADO 200G',
          clean_display_name: 'Item Manual Travado 200g',
          product_type_key: 'frios_laticinios__item_fatiado',
          unidade_efetiva: 'KG',
          price_basis: 'PER_WEIGHT',
          gpc: 'GPC_MANUAL_KEEP',
          manual_override: true,
        },
      ],
      [
        'sku-balanca-2',
        {
          id: 'sku-balanca-2',
          codigo_interno_loja: '2099999002501',
          is_weighable_barcode: true,
          descricao: 'ITEM BALANCA GRANEL',
          clean_display_name: 'Item Balança Granel',
          product_type_key: 'frios_laticinios__item_fatiado',
          unidade_efetiva: 'KG',
          price_basis: 'PER_WEIGHT',
          manual_override: false,
        },
      ],
    ]);

    const taxNode = {
      id: 'frios_laticinios__item_fatiado',
      product_type_key: 'frios_laticinios__item_fatiado',
      product_type_label: 'Frio Fatiado',
      categoria_macro: 'Frios e laticínios',
      subcategoria: 'Frios e embutidos',
      produto_generico: 'Frio Fatiado',
      onde_guardamos_efetivo: 'Geladeira',
      active: true,
      dimensional_profile: { price_basis: 'PER_WEIGHT' as const, unit: 'kg' as const },
    };

    const detection = detectMisclassifiedPerWeightSku(docs.get('7891000100103')!, taxNode);
    assert.equal(detection.misclassified, true);
    assert.equal(detection.corrected_price_basis, 'PER_PACK');
    assert.equal(detection.corrected_unit, 'UN');
    assert.equal(detection.unlock_enrichment, true);

    assert.equal(detectMisclassifiedPerWeightSku(docs.get('7891000100110')!, taxNode).misclassified, false);
    assert.equal(detectMisclassifiedPerWeightSku(docs.get('sku-balanca-2')!, taxNode).misclassified, false);

    const maintenanceStore: CatalogMaintenanceStore = {
      async listCatalogDocs() {
        return Array.from(docs.values()).map((d) => ({ ...d }));
      },
      async batchPatchCatalogDocs(updates) {
        for (const u of updates) {
          const prev = docs.get(u.id);
          if (prev) docs.set(u.id, { ...prev, ...u.patch });
        }
        return updates.length;
      },
      async purgeCollection() {
        return 0;
      },
    };

    const commercialStore: CatalogCommercialEnricherStore = {
      async listCatalogDocs() {
        return Array.from(docs.values()).map((d) => ({ ...d }));
      },
      async getCatalogDoc(id) {
        return docs.get(id) ?? null;
      },
      async listTaxonomyDocs() {
        return [taxNode];
      },
      async listMarketPriceCacheDocs() {
        return [];
      },
      async listDeparaDocs() {
        return [];
      },
      async patchCatalogDoc(id, patch) {
        const prev = docs.get(id);
        if (prev) docs.set(id, { ...prev, ...patch });
      },
    };

    const lookedUpGtins: string[] = [];
    const sanitizeRes = await sanitizeMasterCatalog(
      { dryRun: false, useAi: false, enrichUnlockedGtins: true },
      {
        maintenanceStore,
        catalogCommercialStore: commercialStore,
        catalogCommercialDeps: {
          store: commercialStore,
          enableLiveStoreLookup: false,
          storeSearchFn: async ({ redeSlug, gtin }): Promise<StoreCatalogCandidate[]> => {
            if (gtin) lookedUpGtins.push(`${redeSlug}:${gtin}`);
            if (redeSlug === 'mambo' && gtin === '7891000100103') {
              return [
                {
                  rede_slug: 'mambo',
                  gtin: '7891000100103',
                  sku: 'MB-103',
                  name: 'Item Embalado Tradicional 150g',
                  brand: 'Marca Exemplo',
                  image_url: 'https://cdn.mambo.com.br/img/item-150g.jpg',
                  store_category_path: null,
                  origin: 'live_api',
                },
              ];
            }
            return [];
          },
          bluesoftLookupFn: async () => ({
            found: false,
            commercial_name: null,
            brand: null,
            image_url: null,
            quantity: null,
          }),
          openFoodFactsDelayMs: 0,
        },
        nowFn: () => now,
      },
    );

    assert.equal(sanitizeRes.ok, true);
    assert.equal(sanitizeRes.per_weight_fixed, 1);
    assert.equal(sanitizeRes.enrichment_unlocked, 1);

    const fixedDoc = docs.get('7891000100103')!;
    assert.equal(fixedDoc.price_basis, 'PER_PACK');
    assert.equal(fixedDoc.unidade_efetiva, 'UN');
    assert.equal(fixedDoc.ean_lookup_status, 'found');
    assert.equal(fixedDoc.gpc, 'GPC_ISOLATED_KEEP');
    assert.equal(fixedDoc.image_url, 'https://cdn.mambo.com.br/img/item-150g.jpg');
    assert.equal(fixedDoc.commercial_name, 'Item Embalado Tradicional 150g');
    assert.ok(lookedUpGtins.includes('mambo:7891000100103'));

    // Trava manual_override: true e campo gpc 100% preservados
    const manualDoc = docs.get('7891000100110')!;
    assert.equal(manualDoc.price_basis, 'PER_WEIGHT');
    assert.equal(manualDoc.unidade_efetiva, 'KG');
    assert.equal(manualDoc.gpc, 'GPC_MANUAL_KEEP');
    assert.equal(manualDoc.image_url, undefined);

    // Código de balança prefixo 2 permanece PER_WEIGHT
    const scaleDoc = docs.get('sku-balanca-2')!;
    assert.equal(scaleDoc.price_basis, 'PER_WEIGHT');
    assert.equal(scaleDoc.unidade_efetiva, 'KG');
  });
});


