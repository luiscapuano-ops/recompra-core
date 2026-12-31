import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createCoreHttpRouter } from '../functions/http.ts';
import { InMemoryRecompraRepository } from '../jobs/firestoreRepo.ts';

export interface SmokeCheckResult {
  name: string;
  endpoint: string;
  status: number;
  ok: boolean;
  detail: string;
}

export interface SmokeSuiteResult {
  ok: boolean;
  baseUrl: string;
  ephemeralServer: boolean;
  checks: SmokeCheckResult[];
}

/**
 * Valida e normaliza a URL base de destino do smoke test, aceitando apenas http/https.
 */
export function parseSmokeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`SMOKE_BASE_URL inválida: "${trimmed}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RangeError(
      `SMOKE_BASE_URL deve usar protocolo http: ou https: (recebido: ${parsed.protocol}).`,
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Gera payload determinístico para `POST /api/v1/reprocess` sempre com `dry_run: true`,
 * garantindo que nenhuma alteração seja gravada no Firestore durante o smoke test.
 */
export function buildSmokeReprocessPayload() {
  return {
    dry_run: true as const,
    reference_date: '2026-11-28T12:00:00.000Z',
    purchases: [
      {
        id: 'smoke_nfce_001',
        cnpj_emissor: '12.345.678/0001-99',
        data_emissao: '2026-11-27T12:00:00.000Z',
        itens: [
          {
            descricao_raw: 'SEFAZ-SP DANFE NFC-e CNPJ 12.345.678/0001-99',
          },
          {
            descricao_raw: 'BATATA CHIPS RUFFLES 115G',
            unidade_raw: 'KG',
            quantidade: 0.115,
            valor_unitario: 12.99,
            valor_total: 12.99,
          },
          {
            descricao_raw: 'REFRIG COCA COLA ZERO ACUC 2L',
            unidade_raw: 'UN',
            quantidade: 1,
            valor_unitario: 10.5,
            valor_total: 10.5,
          },
        ],
      },
    ],
  };
}

async function runChecksAgainstBaseUrl(
  baseUrl: string,
  ephemeralServer: boolean,
  bearerToken?: string,
): Promise<SmokeSuiteResult> {
  const checks: SmokeCheckResult[] = [];
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
  };

  // 1. GET /api/v1/health
  {
    const endpoint = '/api/v1/health';
    const res = await fetch(`${baseUrl}${endpoint}`, {
      headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : undefined,
    });
    const body = (await res.json()) as {
      ok?: boolean;
      data?: { status?: string; firebase_project_id?: string; firestore_database_id?: string };
    };
    const passed =
      res.status === 200 &&
      body.ok === true &&
      body.data?.status === 'ready' &&
      body.data?.firebase_project_id === 'zinc-shard-226315' &&
      body.data?.firestore_database_id ===
        'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318';

    checks.push({
      name: 'Health & Readiness',
      endpoint: `GET ${endpoint}`,
      status: res.status,
      ok: passed,
      detail: passed
        ? `ready (${body.data?.firebase_project_id} / ${body.data?.firestore_database_id})`
        : `Resposta inesperada em ${endpoint}`,
    });
  }

  // 2. POST /api/v1/ingest-preview
  {
    const endpoint = '/api/v1/ingest-preview';
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        item: {
          descricao_raw: 'CR DENTAL COLGATE TOTAL 12 90G',
          unidade_raw: 'UN',
          quantidade: 1,
          valor_unitario: 14.9,
        },
        market_price: 12.9,
        market_pack_units: 1,
      }),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      data?: {
        taxonomy?: { taxonomy?: { product_type_key?: string } };
        symmetric_savings?: { savings_amount?: number };
      };
    };
    const passed =
      res.status === 200 &&
      body.ok === true &&
      body.data?.taxonomy?.taxonomy?.product_type_key === 'higiene_bucal__creme_dental' &&
      body.data?.symmetric_savings?.savings_amount === 2;

    checks.push({
      name: 'Ingest Preview (2A/2B)',
      endpoint: `POST ${endpoint}`,
      status: res.status,
      ok: passed,
      detail: passed
        ? 'higiene_bucal__creme_dental + economia simétrica R$ 2,00'
        : `Resposta inesperada em ${endpoint}`,
    });
  }

  // 3. POST /api/v1/urgency-evaluate
  {
    const endpoint = '/api/v1/urgency-evaluate';
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        preferences: [
          {
            product_type_key: 'bebidas.cafe',
            display_name: 'Café Torrado',
            days_until_next: 0,
            has_subsequent_purchase: false,
          },
          {
            product_type_key: 'outros.orfao',
            display_name: null,
            days_until_next: 1,
            has_subsequent_purchase: false,
          },
        ],
      }),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      data?: {
        clean_count?: number;
        discarded_orphans?: number;
        items?: Array<{ urgency_status?: string }>;
      };
    };
    const passed =
      res.status === 200 &&
      body.ok === true &&
      body.data?.clean_count === 1 &&
      body.data?.discarded_orphans === 1 &&
      body.data?.items?.[0]?.urgency_status === 'buy_now';

    checks.push({
      name: 'Urgency Evaluate & Basket Filter',
      endpoint: `POST ${endpoint}`,
      status: res.status,
      ok: passed,
      detail: passed
        ? '1 item válido (buy_now), 1 órfão descartado'
        : `Resposta inesperada em ${endpoint}`,
    });
  }

  // 4. POST /api/v1/reprocess (dry_run: true — sem escrita no Firestore)
  {
    const endpoint = '/api/v1/reprocess';
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify(buildSmokeReprocessPayload()),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      data?: {
        dry_run?: boolean;
        summary?: {
          noise_discarded?: number;
          items_processed?: number;
          items_persisted?: number;
        };
      };
    };
    const passed =
      res.status === 200 &&
      body.ok === true &&
      body.data?.dry_run === true &&
      body.data?.summary?.noise_discarded === 1 &&
      body.data?.summary?.items_processed === 2 &&
      body.data?.summary?.items_persisted === 0;

    checks.push({
      name: 'Reprocess Pipeline (dry_run)',
      endpoint: `POST ${endpoint}`,
      status: res.status,
      ok: passed,
      detail: passed
        ? 'dry_run=true, 2 itens processados, 1 ruído descartado, 0 gravações'
        : `Resposta inesperada em ${endpoint}`,
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    baseUrl,
    ephemeralServer,
    checks,
  };
}

/**
 * Executa a bateria de smoke tests da Etapa 4 contra `SMOKE_BASE_URL` ou,
 * quando não informada, sobe uma instância efêmera local com repositório em memória.
 */
export async function runEtapa4SmokeSuite(options?: {
  baseUrl?: string;
  bearerToken?: string;
}): Promise<SmokeSuiteResult> {
  const configuredBaseUrl = options?.baseUrl?.trim();

  if (configuredBaseUrl && configuredBaseUrl.length > 0) {
    const validBaseUrl = parseSmokeBaseUrl(configuredBaseUrl);
    return runChecksAgainstBaseUrl(validBaseUrl, false, options?.bearerToken);
  }

  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(
    '/api/v1',
    createCoreHttpRouter({
      getRepo: () => new InMemoryRecompraRepository(),
    }),
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  try {
    const address = server.address() as AddressInfo;
    const ephemeralUrl = `http://127.0.0.1:${address.port}`;
    return await runChecksAgainstBaseUrl(ephemeralUrl, true, options?.bearerToken);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function main(): Promise<void> {
  const rawBaseUrl = process.env.SMOKE_BASE_URL;
  const bearerToken = process.env.RECOMPRA_API_TOKEN || undefined;

  const result = await runEtapa4SmokeSuite({
    baseUrl: rawBaseUrl,
    bearerToken,
  });

  console.log(
    `Smoke Test Etapa 4 (${result.ephemeralServer ? 'servidor efêmero local' : result.baseUrl}):`,
  );
  for (const check of result.checks) {
    const mark = check.ok ? '✅' : '❌';
    console.log(`  ${mark} [${check.status}] ${check.endpoint} — ${check.detail}`);
  }

  if (!result.ok) {
    process.exit(1);
  }
  console.log('✅ Todos os smoke checks da Etapa 4 passaram sem gravar no Firestore.');
  process.exit(0);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  void main();
}
