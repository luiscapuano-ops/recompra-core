import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  db,
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  getCredentialMode,
  type CredentialMode,
} from '../config/firebase.ts';

export interface FirebaseConnectionResult {
  ok: boolean;
  projectId: string;
  databaseId: string;
  credentialMode: CredentialMode;
  latencyMs: number;
  catalogCollectionChecked: boolean;
  catalogHasDocuments: boolean;
  collections: string[];
  message: string;
  errorCode?: string;
  remediationHint?: string;
}

function classifyFirebaseError(error: unknown): {
  code: string;
  message: string;
  hint: string;
} {
  const err = error as { code?: number | string; message?: string } | undefined;
  const rawMessage = err?.message ?? 'Erro desconhecido ao conectar ao Firestore.';
  const rawCode = String(err?.code ?? 'UNKNOWN');

  if (
    rawCode === '7' ||
    rawMessage.includes('PERMISSION_DENIED') ||
    rawMessage.includes('Missing or insufficient permissions')
  ) {
    return {
      code: 'PERMISSION_DENIED',
      message: 'A credencial atual não possui permissão IAM para acessar o Firestore deste projeto.',
      hint: 'Conceda o papel roles/datastore.user (ou roles/datastore.viewer para leitura) à conta de serviço no IAM do projeto zinc-shard-226315, ou configure FIREBASE_SERVICE_ACCOUNT_KEY localmente.',
    };
  }

  if (
    rawMessage.includes('Could not load the default credentials') ||
    rawMessage.includes('Unable to detect a Project Id')
  ) {
    return {
      code: 'CREDENTIALS_NOT_FOUND',
      message: 'Nenhuma credencial ADC ou Service Account local foi encontrada.',
      hint: 'Execute "gcloud auth application-default login" ou defina FIREBASE_SERVICE_ACCOUNT_KEY no arquivo .env.',
    };
  }

  if (rawCode === '5' || rawMessage.includes('NOT_FOUND')) {
    return {
      code: 'DATABASE_NOT_FOUND',
      message: `A base Firestore "${FIREBASE_DATABASE_ID}" não foi encontrada no projeto ${FIREBASE_PROJECT_ID}.`,
      hint: `Verifique se a base "${FIREBASE_DATABASE_ID}" existe em ${FIREBASE_PROJECT_ID} e confirme FIREBASE_DATABASE_ID.`,
    };
  }

  if (
    rawCode === '9' ||
    rawMessage.includes('FAILED_PRECONDITION') ||
    rawMessage.includes('Datastore Mode')
  ) {
    return {
      code: 'FAILED_PRECONDITION',
      message: `A base Firestore "${FIREBASE_DATABASE_ID}" deste projeto está em Datastore Mode (incompatível com a API Firestore Native).`,
      hint: 'Defina FIREBASE_DATABASE_ID no .env com o ID de uma base Firestore em Native Mode.',
    };
  }

  return {
    code: rawCode,
    message: rawMessage.split('\n')[0] ?? rawMessage,
    hint: 'Verifique a conectividade de rede, o ID do projeto (zinc-shard-226315) e as credenciais configuradas.',
  };
}

export async function runFirebaseConnectionTest(): Promise<FirebaseConnectionResult> {
  const startedAt = Date.now();
  const credentialMode = getCredentialMode();

  try {
    const [catalogSnapshot, rootCollections] = await Promise.all([
      db.collection('global_products_catalog').limit(1).get(),
      db.listCollections(),
    ]);

    const latencyMs = Date.now() - startedAt;
    const collectionIds = rootCollections.map((col) => col.id).sort();

    return {
      ok: true,
      projectId: FIREBASE_PROJECT_ID,
      databaseId: FIREBASE_DATABASE_ID,
      credentialMode,
      latencyMs,
      catalogCollectionChecked: true,
      catalogHasDocuments: !catalogSnapshot.empty,
      collections: collectionIds,
      message: `✅ Conexão com Firestore (${FIREBASE_PROJECT_ID}) estabelecida com sucesso!`,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const classified = classifyFirebaseError(error);

    return {
      ok: false,
      projectId: FIREBASE_PROJECT_ID,
      databaseId: FIREBASE_DATABASE_ID,
      credentialMode,
      latencyMs,
      catalogCollectionChecked: false,
      catalogHasDocuments: false,
      collections: [],
      message: classified.message,
      errorCode: classified.code,
      remediationHint: classified.hint,
    };
  }
}

async function main(): Promise<void> {
  console.log(`Iniciando teste de conexão com o Firestore (${FIREBASE_PROJECT_ID})...`);
  const result = await runFirebaseConnectionTest();

  if (result.ok) {
    console.log(result.message);
    console.log(`• Projeto: ${result.projectId} (base: ${result.databaseId})`);
    console.log(`• Credencial: ${result.credentialMode === 'service-account' ? 'Service Account local' : 'Application Default Credentials (ADC)'}`);
    console.log(`• Latência: ${result.latencyMs}ms`);
    console.log(
      `• Coleção "global_products_catalog": ${result.catalogHasDocuments ? 'acessível com documentos' : 'acessível (nenhum documento encontrado)'}`,
    );
    console.log(
      `• Coleções raiz encontradas (${result.collections.length}): ${result.collections.length > 0 ? result.collections.join(', ') : 'nenhuma'}`,
    );
    process.exit(0);
  }

  console.error(`❌ Falha na conexão com Firestore (${result.projectId}) [${result.errorCode}]:`);
  console.error(`   ${result.message}`);
  if (result.remediationHint) {
    console.error(`   Dica: ${result.remediationHint}`);
  }
  process.exit(1);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  void main();
}
