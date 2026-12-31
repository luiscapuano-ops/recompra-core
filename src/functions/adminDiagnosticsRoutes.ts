import express, { type Request, type Response, type Router } from 'express';
import {
  getConfiguredApiToken,
  hasVerifiedSuperAdminSession,
  timingSafeSecretEquals,
  validateSuperAdminRbacFailClosed,
  verifyAdminBearerOrSession,
  type ListAdminUsersFn,
} from '../services/adminSessionAuthService.ts';
import {
  generateAdminDiagnosticMarkdownExport,
  type AdminDiagnosticsDataSource,
} from '../services/adminDiagnosticsExportService.ts';
import {
  formatCodeInventoryFilename,
  generateCodeInventoryMarkdown,
  hasCodeInventorySourceDir,
  isCodeInventoryEnabled,
} from '../services/codeInventoryService.ts';

export interface AdminDiagnosticsRoutesDeps {
  apiToken?: string;
  envSource?: NodeJS.ProcessEnv;
  dataSource?: AdminDiagnosticsDataSource;
  nowFn?: () => Date;
  rootDir?: string;
  listAdminUsers?: ListAdminUsersFn;
}

function isAuthorizedAdminDiagnosticRequest(
  req: Request,
  deps?: AdminDiagnosticsRoutesDeps,
): boolean {
  if (hasVerifiedSuperAdminSession(req, { apiToken: deps?.apiToken, envSource: deps?.envSource })) {
    return true;
  }

  const expectedToken = getConfiguredApiToken(deps?.apiToken, deps?.envSource);
  if (!expectedToken) {
    // Em ambiente local sem RECOMPRA_API_TOKEN definido, segue padrão dos demais routers /api/admin/*
    return true;
  }

  const authHeader = req.header('authorization')?.trim() ?? '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return false;
  }
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  return timingSafeSecretEquals(provided, expectedToken);
}

async function guardSuperAdminCodeInventoryRequest(
  req: Request,
  res: Response,
  deps?: AdminDiagnosticsRoutesDeps,
): Promise<{ ok: true; rootDir: string; now: Date } | { ok: false }> {
  const isHead = req.method.toUpperCase() === 'HEAD';
  const envSource = deps?.envSource ?? process.env;
  const sendNotFound = (): void => {
    if (isHead) {
      res.status(404).end();
      return;
    }
    res.status(404).json({
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'Recurso não encontrado.',
      },
    });
  };

  // Bloqueio em produção salvo opt-in explícito por env (`ENABLE_ADMIN_CODE_INVENTORY=true`)
  if (!isCodeInventoryEnabled(envSource)) {
    sendNotFound();
    return { ok: false };
  }

  // Autenticação fail-closed + RBAC estrito de Super Admin no servidor
  if (!verifyAdminBearerOrSession(req, { apiToken: deps?.apiToken, envSource })) {
    if (isHead) {
      res.status(401).end();
      return { ok: false };
    }
    res.status(401).json({
      ok: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Autenticação administrativa de Super Admin obrigatória.',
      },
    });
    return { ok: false };
  }

  const rbac = await validateSuperAdminRbacFailClosed(req, deps?.listAdminUsers, { envSource });
  if (!rbac.ok) {
    if (isHead) {
      res.status(rbac.status).end();
      return { ok: false };
    }
    res.status(rbac.status).json({
      ok: false,
      error: {
        code: rbac.code,
        message: rbac.message,
      },
    });
    return { ok: false };
  }

  const rootDir = deps?.rootDir ?? process.cwd();
  if (!hasCodeInventorySourceDir(rootDir)) {
    sendNotFound();
    return { ok: false };
  }

  const now = deps?.nowFn ? deps.nowFn() : new Date();
  return { ok: true, rootDir, now };
}

/**
 * Rotas administrativas de diagnóstico somente leitura:
 * - `GET /api/admin/diagnostics/export-md`
 * - `HEAD /api/admin/code-inventory` (somente Super Admin)
 * - `GET /api/admin/code-inventory` (somente Super Admin)
 */
export function createAdminDiagnosticsRouter(deps?: AdminDiagnosticsRoutesDeps): Router {
  const router = express.Router();

  router.get('/diagnostics/export-md', async (req: Request, res: Response) => {
    if (!isAuthorizedAdminDiagnosticRequest(req, deps)) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Autenticação administrativa (sessão RBAC ou Bearer token) obrigatória.',
        },
      });
      return;
    }

    try {
      const result = await generateAdminDiagnosticMarkdownExport({
        dataSource: deps?.dataSource,
        nowFn: deps?.nowFn,
        envSource: deps?.envSource,
      });

      res.status(200);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(result.markdown);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'DIAGNOSTICS_EXPORT_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Falha inesperada ao gerar diagnóstico em Markdown.',
        },
      });
    }
  });

  router.head('/code-inventory', async (req: Request, res: Response) => {
    const guard = await guardSuperAdminCodeInventoryRequest(req, res, deps);
    if (!guard.ok) return;

    const filename = formatCodeInventoryFilename(guard.now);
    res.status(200);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end();
  });

  router.get('/code-inventory', async (req: Request, res: Response) => {
    const guard = await guardSuperAdminCodeInventoryRequest(req, res, deps);
    if (!guard.ok) return;

    try {
      const report = generateCodeInventoryMarkdown({
        rootDir: guard.rootDir,
        now: guard.now,
      });

      res.status(200);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${report.filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(report.markdown);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: {
          code: 'CODE_INVENTORY_FAILED',
          message:
            err instanceof Error
              ? err.message
              : 'Falha inesperada ao gerar Raio-X do código.',
        },
      });
    }
  });

  return router;
}
