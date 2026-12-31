import 'dotenv/config';
import { z } from 'zod';

const DEFAULT_FIREBASE_PROJECT_ID = 'zinc-shard-226315';
export const DEFAULT_FIREBASE_DATABASE_ID =
  'ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318';

const optionalTrimmedString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  FIREBASE_PROJECT_ID: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : DEFAULT_FIREBASE_PROJECT_ID))
    .pipe(
      z
        .string()
        .regex(
          /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
          'FIREBASE_PROJECT_ID deve ser um ID de projeto GCP válido (ex.: zinc-shard-226315).',
        ),
    ),
  FIREBASE_DATABASE_ID: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : DEFAULT_FIREBASE_DATABASE_ID)),
  FIREBASE_SERVICE_ACCOUNT_KEY: optionalTrimmedString,
  RECOMPRA_API_TOKEN: optionalTrimmedString,
  ADMIN_SESSION_SECRET: optionalTrimmedString,
  RECOMPRA_ALLOWED_ORIGINS: optionalTrimmedString,
  CORS_ALLOWED_ORIGINS: optionalTrimmedString,
  BLUESOFT_COSMOS_TOKEN: optionalTrimmedString,
  CRON_SECRET: optionalTrimmedString,
  PIPELINE_INTERNAL_TOKEN: optionalTrimmedString,
  INTERNAL_PIPELINE_TOKEN: optionalTrimmedString,
  INFOSIMPLES_TOKEN: optionalTrimmedString,
  NF_INBOX_EMAIL: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : 'nf.recompra@gmail.com')),
  NF_INBOX_CLIENT_ID: optionalTrimmedString,
  NF_INBOX_CLIENT_SECRET: optionalTrimmedString,
  NF_INBOX_REFRESH_TOKEN: optionalTrimmedString,
  NF_INBOX_POLL_MAX_MESSAGES: z
    .union([z.string(), z.number()])
    .optional()
    .transform((value) => {
      if (value === undefined || value === '') return 15;
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 1 ? Math.min(50, Math.trunc(parsed)) : 15;
    }),
});

export type EnvConfig = z.infer<typeof envSchema>;

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const details = parsedEnv.error.issues
    .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
    .join('; ');
  throw new Error(`Falha na validação das variáveis de ambiente do recompra-core: ${details}`);
}

export const env: EnvConfig = parsedEnv.data;

/**
 * Resolve a lista unificada de origens CORS permitidas.
 * Prioriza `RECOMPRA_ALLOWED_ORIGINS` (padrão oficial Cloud Run) e mantém fallback
 * retrocompatível para `CORS_ALLOWED_ORIGINS`.
 */
export function resolveAllowedCorsOrigins(
  envSource: NodeJS.ProcessEnv = process.env,
): string[] {
  const primary = (envSource.RECOMPRA_ALLOWED_ORIGINS ?? '').trim();
  const legacy = (envSource.CORS_ALLOWED_ORIGINS ?? '').trim();
  const combined = [primary, legacy].filter((s) => s.length > 0).join(',');
  if (!combined) return [];
  const unique = new Set<string>();
  for (const part of combined.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique);
}

/**
 * Resolve o token interno unificado para jobs de pipeline (`PIPELINE_INTERNAL_TOKEN`,
 * com fallback para `CRON_SECRET`).
 */
export function resolvePipelineInternalToken(
  envSource: NodeJS.ProcessEnv = process.env,
): string | null {
  const canonical = (envSource.PIPELINE_INTERNAL_TOKEN ?? '').trim();
  if (canonical.length > 0) return canonical;
  const cronFallback = (envSource.CRON_SECRET ?? '').trim();
  if (cronFallback.length > 0) return cronFallback;
  return null;
}

export interface OperationalEnvValidationReport {
  ok: boolean;
  node_env: string;
  database_id: string;
  api_token_configured: boolean;
  pipeline_token_configured: boolean;
  cors_origins_count: number;
  errors: string[];
  warnings: string[];
}

/**
 * Valida variáveis operacionais críticas na subida do servidor (Cloud Run / dev),
 * impedindo uso acidental do banco `(default)` e sinalizando desalinhamentos de
 * `PIPELINE_INTERNAL_TOKEN` ou `RECOMPRA_ALLOWED_ORIGINS`.
 */
export function validateOperationalEnvConfig(
  envSource: NodeJS.ProcessEnv = process.env,
): OperationalEnvValidationReport {
  const nodeEnv = (envSource.NODE_ENV ?? env.NODE_ENV ?? 'development').trim().toLowerCase();
  const databaseId = (envSource.FIREBASE_DATABASE_ID ?? env.FIREBASE_DATABASE_ID ?? DEFAULT_FIREBASE_DATABASE_ID).trim();
  const apiToken = (envSource.RECOMPRA_API_TOKEN ?? '').trim();
  const pipelineToken = resolvePipelineInternalToken(envSource);
  const corsOrigins = resolveAllowedCorsOrigins(envSource);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!databaseId || databaseId === '(default)') {
    errors.push(
      `FIREBASE_DATABASE_ID inválido ("${databaseId || 'vazio'}"). O banco ativo obrigatório é "${DEFAULT_FIREBASE_DATABASE_ID}" (nunca "(default)").`,
    );
  }

  if ((envSource.INTERNAL_PIPELINE_TOKEN ?? '').trim().length > 0 && !(envSource.PIPELINE_INTERNAL_TOKEN ?? '').trim()) {
    warnings.push(
      'Variável legada INTERNAL_PIPELINE_TOKEN detectada sem PIPELINE_INTERNAL_TOKEN. Renomeie para PIPELINE_INTERNAL_TOKEN.',
    );
  }

  if ((envSource.CORS_ALLOWED_ORIGINS ?? '').trim().length > 0 && !(envSource.RECOMPRA_ALLOWED_ORIGINS ?? '').trim()) {
    warnings.push(
      'Variável legada CORS_ALLOWED_ORIGINS detectada sem RECOMPRA_ALLOWED_ORIGINS. Prefira RECOMPRA_ALLOWED_ORIGINS.',
    );
  }

  if (nodeEnv === 'production') {
    if (!apiToken) {
      warnings.push(
        'RECOMPRA_API_TOKEN não configurado em produção — rotas protegidas por token operarão apenas via sessão RBAC/Firebase autenticada.',
      );
    }
    if (!pipelineToken) {
      warnings.push(
        'PIPELINE_INTERNAL_TOKEN / CRON_SECRET não configurado em produção — disparos de Cloud Scheduler em /api/internal/pipeline/* e /api/cron/* exigem token.',
      );
    }
    if (corsOrigins.length === 0) {
      warnings.push(
        'RECOMPRA_ALLOWED_ORIGINS vazio em produção — defina explicitamente as origens permitidas do Recompra Mobile e Console Admin.',
      );
    }
  }

  return {
    ok: errors.length === 0,
    node_env: nodeEnv,
    database_id: databaseId,
    api_token_configured: apiToken.length > 0,
    pipeline_token_configured: Boolean(pipelineToken),
    cors_origins_count: corsOrigins.length,
    errors,
    warnings,
  };
}
