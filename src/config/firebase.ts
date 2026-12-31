import fs from 'node:fs';
import path from 'node:path';
import {
  applicationDefault,
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
  type AppOptions,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { env } from './env.ts';

export type CredentialMode = 'service-account' | 'adc';

const ServiceAccountSchema = z.object({
  project_id: z.string().min(1, 'Campo project_id ausente na service account.'),
  client_email: z.string().email('Campo client_email inválido na service account.'),
  private_key: z.string().min(1, 'Campo private_key ausente na service account.'),
});

function loadLocalServiceAccount(keySource: string): ServiceAccount {
  let rawJson: string;

  if (keySource.startsWith('{')) {
    rawJson = keySource;
  } else {
    const resolvedPath = path.isAbsolute(keySource)
      ? keySource
      : path.resolve(process.cwd(), keySource);

    if (!fs.existsSync(resolvedPath)) {
      throw new Error(
        `Arquivo de Service Account não encontrado no caminho configurado em FIREBASE_SERVICE_ACCOUNT_KEY (${resolvedPath}).`,
      );
    }

    const stats = fs.statSync(resolvedPath);
    if (!stats.isFile()) {
      throw new Error(
        `O caminho configurado em FIREBASE_SERVICE_ACCOUNT_KEY não é um arquivo válido (${resolvedPath}).`,
      );
    }

    rawJson = fs.readFileSync(resolvedPath, 'utf-8');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_KEY não contém um JSON válido.');
  }

  const validated = ServiceAccountSchema.safeParse(parsedRaw);
  if (!validated.success) {
    const details = validated.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`Credencial de Service Account inválida: ${details}`);
  }

  return {
    projectId: validated.data.project_id,
    clientEmail: validated.data.client_email,
    privateKey: validated.data.private_key,
  };
}

let activeCredentialMode: CredentialMode = 'adc';
let initializedApp: App | null = null;
let initializedDb: Firestore | null = null;

function createFirebaseApp(): App {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    return getApp();
  }

  const options: AppOptions = {
    projectId: env.FIREBASE_PROJECT_ID,
  };

  if (env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    const serviceAccount = loadLocalServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_KEY);
    options.credential = cert(serviceAccount);
    activeCredentialMode = 'service-account';
  } else {
    options.credential = applicationDefault();
    activeCredentialMode = 'adc';
  }

  return initializeApp(options);
}

export function getFirebaseApp(): App {
  if (!initializedApp) {
    initializedApp = createFirebaseApp();
  }
  return initializedApp;
}

export function getDb(): Firestore {
  if (!initializedDb) {
    const app = getFirebaseApp();
    const firestoreInstance =
      env.FIREBASE_DATABASE_ID && env.FIREBASE_DATABASE_ID !== '(default)'
        ? getFirestore(app, env.FIREBASE_DATABASE_ID)
        : getFirestore(app);

    try {
      firestoreInstance.settings({ ignoreUndefinedProperties: true });
    } catch {
      // Firestore já foi configurado nesta instância do processo.
    }

    initializedDb = firestoreInstance;
  }

  return initializedDb;
}

export const FIREBASE_PROJECT_ID = env.FIREBASE_PROJECT_ID;
export const FIREBASE_DATABASE_ID = env.FIREBASE_DATABASE_ID;

export function getCredentialMode(): CredentialMode {
  getFirebaseApp();
  return activeCredentialMode;
}

export const firebaseApp: App = getFirebaseApp();
export const db: Firestore = getDb();
