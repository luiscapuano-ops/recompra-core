import type { Request, Response } from 'express';
import { FIREBASE_DATABASE_ID, FIREBASE_PROJECT_ID, getDb } from '../config/firebase.ts';
import {
  CURATION_GEMINI_MODEL,
  getGeminiServerStatus,
  type GeminiServerStatusPublic,
} from '../engines/curationAiSuggester.ts';

export interface CleanHealthFirestoreResult {
  ok: boolean;
  project_id: string;
  database_id: string;
  latency_ms: number;
  message: string;
}

export interface CleanHealthGeminiResult {
  ok: boolean;
  configured: boolean;
  model: string;
  status_label: string;
}

export interface CleanHealthResponse {
  ok: boolean;
  status: 'ok' | 'degraded';
  timestamp: string;
  firestore: CleanHealthFirestoreResult;
  gemini: CleanHealthGeminiResult;
}

export interface CleanHealthDeps {
  checkFirestore?: () => Promise<CleanHealthFirestoreResult>;
  getGeminiStatus?: () => GeminiServerStatusPublic;
}

const FIRESTORE_HEALTH_TIMEOUT_MS = 4500;

/**
 * Aplica headers CORS completos para a rota pública de healthcheck (`GET` e `OPTIONS`).
 */
export function applyPublicHealthCorsHeaders(req: Request, res: Response): void {
  const origin = req.header('origin')?.trim();
  res.setHeader('Access-Control-Allow-Origin', origin && origin.length > 0 ? origin : '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function defaultCheckFirestoreHealth(): Promise<CleanHealthFirestoreResult> {
  const startedAt = Date.now();
  try {
    const db = getDb();
    await Promise.race([
      db.collection('global_products_catalog').limit(1).get(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error('Tempo limite excedido ao conectar ao Firestore.')),
          FIRESTORE_HEALTH_TIMEOUT_MS,
        );
      }),
    ]);

    return {
      ok: true,
      project_id: FIREBASE_PROJECT_ID,
      database_id: FIREBASE_DATABASE_ID,
      latency_ms: Math.max(0, Date.now() - startedAt),
      message: 'Conectado',
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Falha de conexão com o Firestore.';
    const safeMsg = rawMsg.length > 180 ? `${rawMsg.slice(0, 177)}...` : rawMsg;
    return {
      ok: false,
      project_id: FIREBASE_PROJECT_ID,
      database_id: FIREBASE_DATABASE_ID,
      latency_ms: Math.max(0, Date.now() - startedAt),
      message: safeMsg,
    };
  }
}

export function createCleanHealthOptionsHandler() {
  return (req: Request, res: Response): void => {
    applyPublicHealthCorsHeaders(req, res);
    res.status(204).end();
  };
}

/**
 * Healthcheck enxuto (`GET /api/health`) com CORS completo validando apenas
 * Firestore (`zinc-shard-226315`) e Gemini API (`gemini-3.5-flash-lite`).
 */
export function createCleanHealthHandler(deps?: CleanHealthDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    applyPublicHealthCorsHeaders(req, res);

    const checkFirestore = deps?.checkFirestore ?? defaultCheckFirestoreHealth;
    const getGeminiStatus = deps?.getGeminiStatus ?? (() => getGeminiServerStatus());

    const [firestore, geminiPublic] = await Promise.all([
      checkFirestore(),
      Promise.resolve(getGeminiStatus()),
    ]);

    const gemini: CleanHealthGeminiResult = {
      ok: geminiPublic.configured,
      configured: geminiPublic.configured,
      model: geminiPublic.model || CURATION_GEMINI_MODEL,
      status_label: geminiPublic.configured ? 'Configurado' : 'Chave ausente no servidor',
    };

    const allOk = firestore.ok && gemini.ok;
    const payload: CleanHealthResponse = {
      ok: allOk,
      status: allOk ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      firestore,
      gemini,
    };

    const softMode = req.query?.soft === '1' || req.query?.soft === 'true';
    res.status(allOk || softMode ? 200 : 503).json(payload);
  };
}
