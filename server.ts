import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { env, validateOperationalEnvConfig } from './src/config/env.ts';
import {
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  getCredentialMode,
} from './src/config/firebase.ts';
import { runFirebaseConnectionTest } from './src/scripts/testConnection.ts';
import { createCoreHttpRouter } from './src/functions/index.ts';
import { createAdminCollectionsRouter } from './src/functions/adminCollections.ts';
import { createAdminOperationsRouter } from './src/functions/adminOperations.ts';
import { createGovernanceConsoleRouter } from './src/functions/governanceConsole.ts';
import {
  createAdminTaxonomyCommercialRouter,
  createMobileTaxonomyCommercialRouter,
} from './src/functions/taxonomyCommercialRoutes.ts';
import {
  createCleanHealthHandler,
  createCleanHealthOptionsHandler,
} from './src/functions/health.ts';
import { createIntelligenceRouter } from './src/functions/intelligenceRoutes.ts';
import { createBluesoftSandboxRouter } from './src/functions/bluesoftSandboxRoutes.ts';
import {
  createAdminPipelineRouter,
  createCronPipelineRouter,
  createInternalPipelineRouter,
} from './src/functions/pipelineRoutes.ts';
import {
  createAdminNfInboxRouter,
  createCronNfInboxRouter,
  createInternalNfInboxRouter,
} from './src/functions/nfInboxRoutes.ts';
import { createAdminIntegrationsHealthRouter } from './src/functions/integrationsHealthRoutes.ts';
import { createAdminUserAppMirrorRouter } from './src/functions/userAppMirrorRoutes.ts';
import { createAdminUserFlagsRouter } from './src/functions/adminUserFlagsRoutes.ts';
import {
  createAdminPromptRegistryRouter,
  createPublicActivePromptsRouter,
} from './src/functions/promptRegistryRoutes.ts';
import { createAdminMarketingInsightsRouter } from './src/functions/marketingInsightsRoutes.ts';
import { createAdminPredictionAccuracyRouter } from './src/functions/predictionAccuracyRoutes.ts';
import {
  createAdminDiscoveryCatalogRouter,
  createPublicDiscoveryCatalogRouter,
} from './src/functions/discoveryCatalogRoutes.ts';
import { createDiscoveryGraphRouter } from './src/functions/discoveryGraphRoutes.ts';
import { createParseTextListRouter } from './src/functions/parseTextListRoutes.ts';
import { createQuoteRouter } from './src/functions/quoteRoutes.ts';
import { createUserOnboardingRouter } from './src/functions/userOnboardingRoutes.ts';
import { createUserNfceQrRouter } from './src/functions/userNfceQrRoutes.ts';
import { createUserIngestPurchaseRouter } from './src/functions/userIngestPurchaseRoutes.ts';
import {
  createAdminTierAndLifecycleRouter,
  createUserTierAndLifecycleRouter,
} from './src/functions/userTierAndLifecycleRoutes.ts';
import { createAdminUsageTelemetryRouter } from './src/functions/usageTelemetryRoutes.ts';
import { createAdminParetoWarmupRouter } from './src/functions/paretoWarmupRoutes.ts';
import { createAdminEanOracleAndIndexRouter } from './src/functions/eanOracleAndIndexRoutes.ts';
import {
  createAdminAmazonRecomendaRouter,
  createPublicAmazonRecomendaRouter,
  createPublicUnauthenticatedAmazonRecomendaRouter,
} from './src/functions/amazonRecomendaRoutes.ts';
import { createAdminDiagnosticsRouter } from './src/functions/adminDiagnosticsRoutes.ts';
import {
  createAdminSimilarityGraphRouter,
  createUserProductSimilarityRouter,
} from './src/functions/productSimilarityRoutes.ts';
import { startDailyPipelineScheduler } from './src/services/masterPipelineOrchestrator.ts';
import {
  FirestoreZeroTouchQueueStore,
  startZeroTouchQueuePoller,
} from './src/services/zeroTouchQueueService.ts';
import { createAdminSessionRouter } from './src/functions/adminSessionRoutes.ts';
import {
  createAttachAdminSessionMiddleware,
  validateSuperAdminRbacFailClosed,
  verifyAdminBearerOrSession,
} from './src/services/adminSessionAuthService.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = __dirname;

const ALLOWED_INSPECT_FILES = new Map<string, string>([
  ['package.json', path.join(ROOT_DIR, 'package.json')],
  ['tsconfig.json', path.join(ROOT_DIR, 'tsconfig.json')],
  ['.env.example', path.join(ROOT_DIR, '.env.example')],
  ['src/config/env.ts', path.join(ROOT_DIR, 'src/config/env.ts')],
  ['src/config/firebase.ts', path.join(ROOT_DIR, 'src/config/firebase.ts')],
  ['src/scripts/testConnection.ts', path.join(ROOT_DIR, 'src/scripts/testConnection.ts')],
]);

interface ModuleDirectoryInfo {
  path: string;
  label: string;
  purpose: string;
  stage: string;
  exists: boolean;
  fileCount: number;
}

function getModuleDirectories(): ModuleDirectoryInfo[] {
  const definitions: Array<Omit<ModuleDirectoryInfo, 'exists' | 'fileCount'>> = [
    {
      path: 'src/config/',
      label: 'config',
      purpose: 'Validação de ambiente (Zod) e inicialização do Firebase Admin SDK.',
      stage: 'Etapa 1 — Ativo',
    },
    {
      path: 'src/scripts/',
      label: 'scripts',
      purpose: 'Utilitários operacionais e validação de conectividade com o Firestore.',
      stage: 'Etapa 1 — Ativo',
    },
    {
      path: 'src/types/',
      label: 'types',
      purpose: 'Contratos TypeScript e schemas Zod de domínio (compras, clientes, ciclos).',
      stage: 'Próximas etapas',
    },
    {
      path: 'src/engines/',
      label: 'engines',
      purpose: 'Motores puros de cálculo de recompra, janelas e regras de negócio.',
      stage: 'Próximas etapas',
    },
    {
      path: 'src/jobs/',
      label: 'jobs',
      purpose: 'Rotinas em lote e tarefas agendadas (Cloud Scheduler / Batch).',
      stage: 'Próximas etapas',
    },
    {
      path: 'src/functions/',
      label: 'functions',
      purpose: 'Entrypoints serverless HTTP e gatilhos para Cloud Functions v2 / Cloud Run.',
      stage: 'Próximas etapas',
    },
  ];

  return definitions.map((def) => {
    const absPath = path.join(ROOT_DIR, def.path);
    const exists = fs.existsSync(absPath) && fs.statSync(absPath).isDirectory();
    let fileCount = 0;

    if (exists) {
      const entries = fs.readdirSync(absPath);
      fileCount = entries.filter((entry) => !entry.startsWith('.')).length;
    }

    return {
      ...def,
      exists,
      fileCount,
    };
  });
}

async function createServer(): Promise<void> {
  const operationalEnvReport = validateOperationalEnvConfig(process.env);
  if (!operationalEnvReport.ok) {
    throw new Error(
      `[recompra-core] Configuração operacional inválida na subida: ${operationalEnvReport.errors.join(' | ')}`,
    );
  }
  for (const warning of operationalEnvReport.warnings) {
    console.warn(`[recompra-core][env-check] ${warning}`);
  }

  const app = express();
  app.disable('x-powered-by');
  app.use('/api/users/ingest-purchase', express.json({ limit: '12mb' }));
  app.use('/api/admin/amazon-recomenda/sync', express.json({ limit: '2mb' }));
  app.use(express.json({ limit: '256kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const attachAdminSession = createAttachAdminSessionMiddleware();

  app.use('/api/etapa1', attachAdminSession, async (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if ((process.env.ENABLE_ETAPA1_DIAGNOSTICS ?? '').trim().toLowerCase() !== 'true') {
      res.status(404).json({
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'Endpoint de diagnóstico Etapa 1 desativado.',
        },
      });
      return;
    }
    if (!verifyAdminBearerOrSession(req)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação administrativa obrigatória.',
        },
      });
      return;
    }
    const rbac = await validateSuperAdminRbacFailClosed(req);
    if (!rbac.ok) {
      res.status(rbac.status).json({
        ok: false,
        error: { code: rbac.code, message: rbac.message },
      });
      return;
    }
    next();
  });

  app.get('/api/etapa1/overview', (_req: Request, res: Response) => {
    try {
      const pkgRaw = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf-8');
      const pkg = JSON.parse(pkgRaw) as {
        name?: string;
        version?: string;
        engines?: { node?: string };
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };

      let credentialMode: 'service-account' | 'adc' = 'adc';
      try {
        credentialMode = getCredentialMode();
      } catch {
        credentialMode = env.FIREBASE_SERVICE_ACCOUNT_KEY ? 'service-account' : 'adc';
      }

      res.json({
        project: {
          name: pkg.name ?? 'recompra-core',
          version: pkg.version ?? '0.1.0',
          nodeVersion: process.version,
          requiredNode: pkg.engines?.node ?? '>=18.0.0',
          architecture: 'Serverless (Cloud Functions v2 / Cloud Run)',
          firebaseProjectId: FIREBASE_PROJECT_ID,
          firestoreDatabaseId: FIREBASE_DATABASE_ID,
          credentialMode,
          typescriptStrict: true,
        },
        scripts: {
          build: pkg.scripts?.build ?? 'vite build',
          start: pkg.scripts?.start ?? 'node server.ts',
          dev: pkg.scripts?.dev ?? 'tsx server.ts',
          'test:firebase': pkg.scripts?.['test:firebase'] ?? 'tsx src/scripts/testConnection.ts',
          lint: pkg.scripts?.lint ?? 'tsc --noEmit',
        },
        coreDependencies: {
          production: [
            { name: 'firebase-admin', version: pkg.dependencies?.['firebase-admin'] ?? '—' },
            { name: 'dotenv', version: pkg.dependencies?.dotenv ?? '—' },
            { name: 'zod', version: pkg.dependencies?.zod ?? '—' },
          ],
          development: [
            { name: 'typescript', version: pkg.devDependencies?.typescript ?? '—' },
            { name: '@types/node', version: pkg.devDependencies?.['@types/node'] ?? '—' },
            { name: 'tsx', version: pkg.devDependencies?.tsx ?? '—' },
          ],
        },
        directories: getModuleDirectories(),
        files: Array.from(ALLOWED_INSPECT_FILES.keys()),
      });
    } catch {
      res.status(500).json({ error: 'Não foi possível ler os metadados da Etapa 1.' });
    }
  });

  app.get('/api/etapa1/file', (req: Request, res: Response) => {
    const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
    const resolvedFile = ALLOWED_INSPECT_FILES.get(requestedPath);

    if (!resolvedFile) {
      res.status(404).json({ error: 'Arquivo não encontrado na lista da Etapa 1.' });
      return;
    }

    try {
      const content = fs.readFileSync(resolvedFile, 'utf-8');
      res.json({
        path: requestedPath,
        content,
        lineCount: content.split('\n').length,
      });
    } catch {
      res.status(500).json({ error: 'Erro ao ler o arquivo solicitado.' });
    }
  });

  app.post('/api/etapa1/test-firebase', async (_req: Request, res: Response) => {
    const result = await runFirebaseConnectionTest();
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.use('/api', (_req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.options('/api/health', createCleanHealthOptionsHandler());
  app.get('/api/health', createCleanHealthHandler());

  const sharedZeroTouchQueueStore = new FirestoreZeroTouchQueueStore();

  const coreHttpRouter = createCoreHttpRouter({
    getZeroTouchQueueStore: () => sharedZeroTouchQueueStore,
  });
  app.use('/api/core', coreHttpRouter);
  app.use('/api/v1', coreHttpRouter);
  app.use('/api/admin/auth', createAdminSessionRouter());
  app.use('/api/admin', attachAdminSession);
  app.use('/api/cron', attachAdminSession);
  app.use('/api/admin', createAdminCollectionsRouter());
  app.use('/api/admin', createAdminOperationsRouter());
  app.use('/api/admin', createGovernanceConsoleRouter());
  app.use('/api/admin', createAdminTaxonomyCommercialRouter());
  app.use('/api/admin', createAdminPipelineRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }));
  app.use('/api/admin', createAdminNfInboxRouter());
  app.use('/api/admin', createAdminIntegrationsHealthRouter());
  app.use('/api/admin', createAdminUserAppMirrorRouter());
  app.use('/api/admin', createAdminUserFlagsRouter());
  app.use('/api/admin', createAdminPromptRegistryRouter());
  app.use('/api/admin', createAdminMarketingInsightsRouter());
  app.use('/api/admin', createAdminPredictionAccuracyRouter());
  app.use('/api/admin', createAdminDiscoveryCatalogRouter());
  app.use('/api/admin', createAdminUsageTelemetryRouter());
  app.use('/api/admin', createAdminTierAndLifecycleRouter());
  app.use(
    '/api/admin',
    createAdminParetoWarmupRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }),
  );
  app.use('/api/admin', createAdminEanOracleAndIndexRouter());
  app.use('/api/admin', createAdminAmazonRecomendaRouter());
  app.use('/api/admin', createAdminDiagnosticsRouter());
  app.use(
    '/api/admin',
    createAdminSimilarityGraphRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }),
  );
  app.use('/api/admin', createBluesoftSandboxRouter());
  app.use('/api/prompts', createPublicActivePromptsRouter());
  app.use('/api/products', createUserProductSimilarityRouter());
  app.use('/api/discovery', createDiscoveryGraphRouter());
  const parseTextListRouter = createParseTextListRouter();
  app.use('/api/parse-text-list', parseTextListRouter);
  app.use('/api/core/parse-text-list', parseTextListRouter);
  app.use('/api/v1/parse-text-list', parseTextListRouter);
  const quoteRouter = createQuoteRouter();
  app.use('/api/quote', quoteRouter);
  app.use('/api/core/quote', quoteRouter);
  app.use('/api/v1/quote', quoteRouter);
  app.use('/api/users', createUserOnboardingRouter());
  app.use('/api/users', createUserTierAndLifecycleRouter());
  app.use('/api/users', createUserNfceQrRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }));
  app.use(
    '/api/users',
    createUserIngestPurchaseRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }),
  );
  app.use('/api', createPublicDiscoveryCatalogRouter());
  const publicAmazonRecomendaRouter = createPublicAmazonRecomendaRouter();
  app.use('/api/amazon-recomenda', publicAmazonRecomendaRouter);
  app.use('/api/core/amazon-recomenda', publicAmazonRecomendaRouter);
  app.use('/api/v1/amazon-recomenda', publicAmazonRecomendaRouter);
  const publicUnauthAmazonRecomendaRouter = createPublicUnauthenticatedAmazonRecomendaRouter();
  app.use('/api/recomenda/amazon', publicUnauthAmazonRecomendaRouter);
  app.use('/api/amazon/recommendations', publicUnauthAmazonRecomendaRouter);
  app.use('/api/recomenda/deck', publicUnauthAmazonRecomendaRouter);
  app.use('/api/cron', createCronPipelineRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }));
  app.use('/api/cron', createCronNfInboxRouter());
  app.use(
    '/api/internal/pipeline',
    createInternalPipelineRouter({ zeroTouchQueueStore: sharedZeroTouchQueueStore }),
  );
  app.use('/api/internal/pipeline', createInternalNfInboxRouter());
  const mobileTaxonomyRouter = createMobileTaxonomyCommercialRouter();
  app.use('/api/taxonomy', mobileTaxonomyRouter);
  app.use('/api/core/taxonomy', mobileTaxonomyRouter);
  app.use('/api/v1/taxonomy', mobileTaxonomyRouter);
  app.use('/api/intelligence', createIntelligenceRouter());

  const retiredMarketCacheHandler = (_req: Request, res: Response): void => {
    res.status(410).json({
      ok: false,
      error: {
        code: 'GONE',
        message: 'Rota aposentada: /api/market-cache/offers foi substituída pelo fluxo unificado de cotação.',
      },
    });
  };
  app.all(['/api/market-cache/offers', '/api/core/market-cache/offers'], retiredMarketCacheHandler);

  // Handler final específico para qualquer /api/* inexistente ANTES do Vite/SPA (nunca retorna HTML)
  const apiNotFoundHandler = (req: Request, res: Response): void => {
    res.status(404).json({
      ok: false,
      error: 'API route not found',
      path: req.originalUrl,
      details: {
        code: 'API_ROUTE_NOT_FOUND',
        message: `Rota de API não encontrada: ${req.method} ${req.originalUrl}`,
      },
    });
  };
  app.all('/api/*', apiNotFoundHandler);
  app.use('/api', apiNotFoundHandler);

  // Garante que erros de parsing JSON ou payload excedido em /api/* retornem JSON com status HTTP real
  app.use(
    (
      err: unknown,
      req: Request,
      res: Response,
      next: express.NextFunction,
    ) => {
      if (!req.originalUrl.startsWith('/api')) {
        next(err);
        return;
      }
      const typedErr = err as { status?: unknown; statusCode?: unknown; type?: unknown; message?: unknown };
      const status =
        typeof typedErr.status === 'number' && typedErr.status >= 400 && typedErr.status < 600
          ? typedErr.status
          : typeof typedErr.statusCode === 'number' &&
              typedErr.statusCode >= 400 &&
              typedErr.statusCode < 600
            ? typedErr.statusCode
            : 500;
      const message =
        typedErr.type === 'entity.too.large'
          ? 'Payload da requisição excedeu o limite máximo suportado pelo servidor.'
          : typeof typedErr.message === 'string' && typedErr.message.trim().length > 0
            ? typedErr.message.trim()
            : 'Erro interno ao processar requisição da API.';
      res.status(status).json({
        ok: false,
        error: {
          code: status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 400 ? 'INVALID_JSON_BODY' : 'INTERNAL_ERROR',
          message,
        },
      });
    },
  );

  const resolveListenPort = (): number => {
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (!arg) continue;
      if (arg === '--port' && argv[i + 1]) {
        const parsed = Number(argv[i + 1]);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
          return parsed;
        }
      } else if (arg.startsWith('--port=')) {
        const parsed = Number(arg.slice('--port='.length));
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
          return parsed;
        }
      }
    }
    return env.PORT;
  };

  let viteServerPromise: Promise<import('vite').ViteDevServer> | null = null;
  let viteServerInstance: import('vite').ViteDevServer | null = null;

  if (env.NODE_ENV !== 'production') {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    viteServerPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            ...(disableHmr ? { hmr: false, ws: false } : {}),
          },
          appType: 'spa',
        }),
      )
      .then((vite) => {
        viteServerInstance = vite;
        return vite;
      });
    viteServerPromise.catch((err) => {
      console.error(
        '[recompra-core] Erro ao inicializar middleware Vite:',
        err instanceof Error ? err.message : String(err),
      );
    });

    app.use((req: Request, res: Response, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        apiNotFoundHandler(req, res);
        return;
      }
      if (viteServerInstance) {
        viteServerInstance.middlewares(req, res, next);
        return;
      }
      if (!viteServerPromise) {
        res.status(503).send('Vite dev server unavailable');
        return;
      }
      void viteServerPromise
        .then((vite) => {
          vite.middlewares(req, res, next);
        })
        .catch((err) => {
          next(err);
        });
    });
  } else {
    const distDir = path.join(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        apiNotFoundHandler(req, res);
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let dailyScheduler: { stop: () => void } | null = null;
  let queuePoller: { stop: () => void } | null = null;
  if (env.NODE_ENV !== 'test') {
    dailyScheduler = startDailyPipelineScheduler({ zeroTouchQueueStore: sharedZeroTouchQueueStore });
    queuePoller = startZeroTouchQueuePoller({ queueStore: sharedZeroTouchQueueStore });
  }

  const listenPort = resolveListenPort();
  const httpServer = app.listen(listenPort, '0.0.0.0', () => {
    console.log(`recompra-core ativo na porta ${listenPort} (Firebase: ${FIREBASE_PROJECT_ID})`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    dailyScheduler?.stop();
    queuePoller?.stop();
    void Promise.allSettled([
      viteServerInstance ? viteServerInstance.close() : Promise.resolve(),
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      }),
    ]).finally(() => {
      console.log(`[recompra-core] Encerrado com sinal ${signal}.`);
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2_000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

createServer().catch((err) => {
  console.error('[recompra-core] Falha fatal ao iniciar servidor:', err);
  process.exit(1);
});
