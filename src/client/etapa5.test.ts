import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createRecompraCoreClient,
  RecompraCoreClientError,
} from './recompraCoreClient.ts';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const VALID_META = {
  request_id: 'req-test-001',
  timestamp: '2026-11-28T15:30:00.000Z',
  stage: 'etapa-3',
};

describe('Etapa 5 — Cliente HTTP Tipado (src/client/recompraCoreClient.ts)', () => {
  it('consome /api/v1/health, /ingest-preview, /urgency-evaluate e /reprocess com Bearer token', async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') ?? undefined;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, auth, body });

      if (url.endsWith('/api/v1/health')) {
        return jsonResponse({
          ok: true,
          meta: VALID_META,
          data: {
            service: 'recompra-core',
            status: 'ready',
            firebase_project_id: 'zinc-shard-226315',
            firestore_database_id: 'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318',
          },
        });
      }

      if (url.endsWith('/api/v1/ingest-preview')) {
        return jsonResponse({
          ok: true,
          meta: VALID_META,
          data: {
            ingestion: {
              descricao_original: 'QJO MUSS 200G',
              descricao_higienizada: 'QJO MUSS 200G',
              descricao_normalizada_salva: 'QUEIJO MUSSARELA 200G',
              descricao_planilha_segura: 'QUEIJO MUSSARELA 200G',
              chave_compacta_descricao: 'queijo_mussarela_200g',
              chave_store_scoped: 'store_global::queijo_mussarela_200g',
              embalagem: { unidade: 'GR', quantidade: 1, multipack: { is_multipack: false, pack_quantity: 1 } },
              abreviacoes_expandidas: ['QJO', 'MUSS'],
              descartado_como_ruido: false,
            },
            taxonomy: {
              taxonomy: {
                categoria_macro: 'Laticínios e Frios',
                subcategoria: 'Queijos',
                produto_generico: 'Queijo',
                product_type_key: 'laticinios.queijo_mussarela',
                product_type_label: 'Queijo Mussarela',
                sku_ean: {},
                onde_guardamos_efetivo: 'Geladeira',
                manual_override: false,
              },
              source: 'semantic_core',
              confidence: 0.9,
              blocked_cross_links: [],
              needs_curation: false,
              notes: [],
            },
            unit_pricing: {
              unidade_efetiva: 'UN',
              quantidade_normalizada: 1,
              is_weighable_kg: false,
              trava_anti_fracao_aplicada: false,
            },
            search_synonyms: ['queijo mussarela', 'mussarela'],
          },
        });
      }

      if (url.endsWith('/api/v1/urgency-evaluate')) {
        return jsonResponse({
          ok: true,
          meta: VALID_META,
          data: {
            total_received: 2,
            clean_count: 1,
            discarded_orphans: 1,
            items: [
              {
                product_type_key: 'bebidas.cafe',
                display_name: 'Café',
                urgency_status: 'buy_now',
              },
            ],
          },
        });
      }

      if (url.endsWith('/api/v1/reprocess')) {
        return jsonResponse({
          ok: true,
          meta: VALID_META,
          data: {
            run_id: 'run-123',
            idempotency_key: 'cron_2026_11_28',
            idempotent_replay: false,
            dry_run: true,
            reference_date: '2026-11-28T15:30:00.000Z',
            summary: {
              purchases_read: 1,
              items_processed: 2,
              noise_discarded: 0,
              items_persisted: 0,
              preferences_updated: 0,
              overrides_preserved: 0,
              cross_links_blocked: 0,
              clean_basket_count: 2,
              orphan_preferences_discarded: 0,
              market_cache_fallbacks: 0,
            },
            processed_items: [],
            recurring_basket: [],
          },
        });
      }

      return jsonResponse({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
    };

    const client = createRecompraCoreClient({
      baseUrl: 'https://recompra-core.run.app/',
      apiToken: 'token-secreto-123',
      fetchImpl: mockFetch,
    });

    const health = await client.health();
    assert.equal(health.status, 'ready');
    assert.equal(health.firebase_project_id, 'zinc-shard-226315');

    const preview = await client.ingestPreview({ item: { descricao_raw: 'QJO MUSS 200G' } });
    assert.equal(preview.taxonomy.taxonomy.product_type_key, 'laticinios.queijo_mussarela');

    const urgency = await client.urgencyEvaluate({
      preferences: [{ product_type_key: 'bebidas.cafe', display_name: 'Café', days_until_next: 0 }],
    });
    assert.equal(urgency.clean_count, 1);
    assert.equal(urgency.items[0]?.urgency_status, 'buy_now');

    const reprocess = await client.reprocess({
      dry_run: true,
      idempotency_key: 'cron_2026_11_28',
    });
    assert.equal(reprocess.run_id, 'run-123');
    assert.equal(reprocess.dry_run, true);

    assert.equal(calls.length, 4);
    assert.equal(calls[3]?.auth, 'Bearer token-secreto-123');
    assert.equal(calls[3]?.url, 'https://recompra-core.run.app/api/v1/reprocess');
  });

  it('lança RecompraCoreClientError com código TIMEOUT quando excede timeoutMs', async () => {
    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const client = createRecompraCoreClient({
      baseUrl: 'https://recompra-core.run.app',
      timeoutMs: 25,
      fetchImpl: slowFetch,
    });

    await assert.rejects(
      () => client.health(),
      (err: unknown) => {
        assert.ok(err instanceof RecompraCoreClientError);
        assert.equal(err.code, 'TIMEOUT');
        return true;
      },
    );
  });

  it('propaga erros padronizados da API (400/401) e rejeita envelopes inválidos', async () => {
    const errorClient = createRecompraCoreClient({
      fetchImpl: async () =>
        jsonResponse(
          {
            ok: false,
            error: {
              code: 'UNAUTHORIZED',
              message: 'Token Bearer obrigatório.',
            },
            meta: VALID_META,
          },
          401,
        ),
    });

    await assert.rejects(
      () => errorClient.reprocess({ dry_run: false }),
      (err: unknown) => {
        assert.ok(err instanceof RecompraCoreClientError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'UNAUTHORIZED');
        assert.equal(err.requestId, 'req-test-001');
        return true;
      },
    );

    const malformedClient = createRecompraCoreClient({
      fetchImpl: async () => jsonResponse({ inesperado: true }, 200),
    });

    await assert.rejects(
      () => malformedClient.health(),
      (err: unknown) => {
        assert.ok(err instanceof RecompraCoreClientError);
        assert.equal(err.code, 'INVALID_RESPONSE');
        return true;
      },
    );
  });
});
