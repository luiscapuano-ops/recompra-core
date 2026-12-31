import type { Firestore } from 'firebase-admin/firestore';
import { getDb } from '../config/firebase.ts';
import { CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES } from '../engines/canonicalTaxonomy.ts';
import { sanitizeFirestoreDocId } from '../jobs/firestoreRepo.ts';
import {
  CURATION_GEMINI_DEFAULT_CONCURRENCY,
  CURATION_GEMINI_MODEL,
  suggestCurationBatchWithGemini,
  validateGeminiSuggestionStrict,
  type ActiveTaxonomyWhitelistNode,
  type CurationAiBatchSuggestFn,
  type CurationSuggestInput,
} from '../engines/curationAiSuggester.ts';
import { stripDiacritics } from '../engines/ingestion.ts';
import {
  evaluateSupermarketScopeGate,
  validateSkuTaxonomyCoherence,
} from '../engines/catalogQualityGates.ts';
import {
  buildSubcategoriesByMacroMap,
  hasExplicitEnergyDrinkEvidence,
  hasExplicitProteinBeverageEvidence,
  OFFICIAL_STORAGE_LOCATIONS,
} from '../engines/taxonomy.ts';
import {
  FirestoreProductTaxonomyStore,
  getCommercialRulesCacheVersion,
  invalidateCommercialRulesCache,
  type ProductTaxonomyStore,
} from './taxonomyCommercialEnricher.ts';

export interface CatalogReclassificationDoc {
  id: string;
  nome?: string | null;
  descricao?: string | null;
  descricao_original?: string | null;
  clean_display_name?: string | null;
  ean?: string | null;
  marca?: string | null;
  tamanho?: string | null;
  ncm?: string | null;
  catalog_status?: string | null;
  needs_review?: boolean | null;
  needs_curation?: boolean | null;
  manual_override?: boolean | null;
  product_type_key?: string | null;
  categoria_macro?: string | null;
  subcategoria?: string | null;
  produto_generico?: string | null;
  onde_guardamos_efetivo?: string | null;
}

export interface CatalogReclassificationStore {
  listCatalogDocs(): Promise<CatalogReclassificationDoc[]>;
  updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void>;
}

export class FirestoreCatalogReclassificationStore implements CatalogReclassificationStore {
  private readonly db: Firestore;

  constructor(db?: Firestore) {
    this.db = db ?? getDb();
  }

  async listCatalogDocs(): Promise<CatalogReclassificationDoc[]> {
    const snap = await this.db.collection('global_products_catalog').get();
    return snap.docs.map((doc) => {
      const data = doc.data() as Record<string, unknown>;
      return {
        id: doc.id,
        nome: typeof data.nome === 'string' ? data.nome : null,
        descricao: typeof data.descricao === 'string' ? data.descricao : null,
        descricao_original:
          typeof data.descricao_original === 'string' ? data.descricao_original : null,
        clean_display_name:
          typeof data.clean_display_name === 'string' ? data.clean_display_name : null,
        ean: typeof data.ean === 'string' ? data.ean : typeof data.gtin === 'string' ? data.gtin : null,
        marca: typeof data.marca === 'string' ? data.marca : null,
        tamanho: typeof data.tamanho === 'string' ? data.tamanho : null,
        ncm: typeof data.ncm === 'string' ? data.ncm : null,
        catalog_status: typeof data.catalog_status === 'string' ? data.catalog_status : null,
        needs_review: data.needs_review === true,
        needs_curation: data.needs_curation === true,
        manual_override: data.manual_override === true,
        product_type_key: typeof data.product_type_key === 'string' ? data.product_type_key : null,
        categoria_macro: typeof data.categoria_macro === 'string' ? data.categoria_macro : null,
        subcategoria: typeof data.subcategoria === 'string' ? data.subcategoria : null,
        produto_generico: typeof data.produto_generico === 'string' ? data.produto_generico : null,
        onde_guardamos_efetivo:
          typeof data.onde_guardamos_efetivo === 'string' ? data.onde_guardamos_efetivo : null,
      };
    });
  }

  async updateCatalogDoc(docId: string, patch: Record<string, unknown>): Promise<void> {
    // Isolamento estrito de `gpc` e `manual_override`: nunca tocar esses campos
    const safePatch: Record<string, unknown> = { ...patch };
    delete safePatch.gpc;
    delete safePatch.manual_override;
    await this.db.collection('global_products_catalog').doc(docId).set(safePatch, { merge: true });
  }
}

export interface SeedPofExpandedTaxonomyResult {
  ok: true;
  dry_run: boolean;
  total_defined: number;
  inserted_keys: string[];
  already_present_keys: string[];
  total_active_nodes_after: number;
  cache_version: number;
  executed_at: string;
}

/**
 * Semeia de forma 100% idempotente os 67 nós canônicos da expansão POF IBGE × 4 Redes
 * na `product_taxonomy` ativa. Jamais sobrescreve nós existentes/curados.
 */
export async function seedPofExpandedTaxonomyNodes(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  dryRun?: boolean;
  nowIso?: string;
}): Promise<SeedPofExpandedTaxonomyResult> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const dryRun = options?.dryRun === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const existingNodes = await taxonomyStore.listTaxonomyNodes(2000);
  const existingKeys = new Set<string>(
    existingNodes
      .map((n) => (n.product_type_key || n.id).trim().toLowerCase())
      .filter(Boolean),
  );
  const existingActiveCount = existingNodes.filter((n) => n.active !== false).length;

  const insertedKeys: string[] = [];
  const alreadyPresentKeys: string[] = [];

  for (const seed of CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES) {
    const keyLower = seed.product_type_key.trim().toLowerCase();
    if (existingKeys.has(keyLower)) {
      alreadyPresentKeys.push(keyLower);
      continue;
    }

    const docId = sanitizeFirestoreDocId(keyLower);
    const payload: Record<string, unknown> = {
      product_type_key: keyLower,
      categoria_macro: seed.categoria_macro,
      subcategoria: seed.subcategoria,
      produto_generico: seed.produto_generico,
      product_type_label: seed.product_type_label,
      onde_guardamos_efetivo: seed.onde_guardamos_efetivo,
      default_basal_days: seed.default_basal_days,
      active: true,
      manual_override: false,
      manual_commercial_override: false,
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (!dryRun) {
      await taxonomyStore.saveTaxonomyNode(docId, payload);
    }
    existingKeys.add(keyLower);
    insertedKeys.push(keyLower);
  }

  const cacheVersion =
    !dryRun && insertedKeys.length > 0
      ? invalidateCommercialRulesCache()
      : getCommercialRulesCacheVersion();

  return {
    ok: true,
    dry_run: dryRun,
    total_defined: CANONICAL_POF_EXPANDED_67_TAXONOMY_NODES.length,
    inserted_keys: insertedKeys,
    already_present_keys: alreadyPresentKeys,
    total_active_nodes_after: existingActiveCount + insertedKeys.length,
    cache_version: cacheVersion,
    executed_at: nowIso,
  };
}

function normalizeConceptualText(texts: ReadonlyArray<string | null | undefined>): string {
  const joined = texts
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join(' ');
  return stripDiacritics(joined)
    .toUpperCase()
    .replace(/[^A-Z0-9%/+.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD =
  /\b(?:SUCO|NECTAR|REFRESCO|POLPA|GELEIA|COMPOTA|DOCE|BALA|CHICLETE|CHOCOLATE|BOMBOM|IOGURTE|BEBIDA|REFRIGERANTE|CHA|INFUSAO|BISCOITO|BOLACHA|WAFER|BOLO|TORTA|SORVETE|PICOLE|ACAI|SABONETE|SHAMPOO|CONDICIONADOR|CREME|LOCAO|DESODORANTE|DETERGENTE|AMACIANTE|DESINFETANTE|AROMATIZANTE|VELA|OLEO|AZEITE|VINAGRE|MOLHO|TEMPERO|CHIPS|SALGADINHO|FARINHA|FLOCOS|DESIDRATAD[OA]|SECO|SECA|PASSA|PASSAS|CONSERVA|LATA|VIDRO|CALDA|XAROPE|LICOR|VODKA|GIN|CERVEJA|VINHO|ESPUMANTE|DRINK|ENERGETIC[OA]|ISOTONIC[OA]|PROTEIN|WHEY|PASTA|PATE|LASANHA|PIZZA|CONGELAD[OA]|EMPANAD[OA]|NUGGETS|SOPAO|SOPA|CALDO|PURE|RAVIOLI|NHOQUE|GNOCCHI|TORRADA|GRANOLA|BARRA|BARRINHA|CEREAL|AVEIA|MIX|SALADA\s+DE\s+FRUTAS|PAO|COOKIES?)\b/;

interface ConceptualSpecificRule {
  readonly targetKey: string;
  /** Quando preenchido, permite reclassificação a partir destas chaves genéricas/irmãs (ou itens pendentes). */
  readonly upgradeFromKeys?: ReadonlySet<string>;
  readonly matches: (upper: string, rawTexts: ReadonlyArray<string | null | undefined>) => boolean;
}

const CONCEPTUAL_SPECIFIC_POF_RULES: ReadonlyArray<ConceptualSpecificRule> = [
  // =========================================================================
  // Separação estrita em 3 vias: Bebida Proteica ≠ Isotônico ≠ Energético
  // =========================================================================
  {
    targetKey: 'bebidas_proteicas__bebida_proteica',
    upgradeFromKeys: new Set(['isotonicos__isotonico', 'energeticos__energetico']),
    matches: (_upper, rawTexts) => hasExplicitProteinBeverageEvidence(rawTexts),
  },
  {
    targetKey: 'energeticos__energetico',
    upgradeFromKeys: new Set([
      'isotonicos__isotonico',
      'bebidas_proteicas__bebida_proteica',
      'refrigerantes__refrigerante',
    ]),
    matches: (_upper, rawTexts) =>
      hasExplicitEnergyDrinkEvidence(rawTexts) && !hasExplicitProteinBeverageEvidence(rawTexts),
  },

  // =========================================================================
  // Molhos e Temperos específicos (nunca em tempero_condimento)
  // =========================================================================
  {
    targetKey: 'molhos_e_temperos__maionese',
    upgradeFromKeys: new Set([
      'molhos_e_temperos__tempero_condimento',
      'molhos_e_temperos__molho_de_tomate',
      'molhos_e_temperos__mostarda',
      'molhos_e_temperos__ketchup',
    ]),
    matches: (u) => /\bMAIONESE\b/.test(u) && !/\b(?:SALADA|SANDUICHE|PAT[E]|BISCOITO|SALGADINHO)\b/.test(u),
  },
  {
    targetKey: 'molhos_e_temperos__molho_de_soja',
    upgradeFromKeys: new Set(['molhos_e_temperos__tempero_condimento']),
    matches: (u) => /\b(?:SHOYU|SHOYO|MOLHO\s+(?:DE\s+)?SOJA)\b/.test(u),
  },

  // =========================================================================
  // Grãos e Cereais específicos (Feijão Preto ≠ Feijão Carioca)
  // =========================================================================
  {
    targetKey: 'graos_e_cereais__feijao_preto',
    upgradeFromKeys: new Set(['graos_e_cereais__feijao_carioca', 'graos_e_cereais__feijao']),
    matches: (u) =>
      /\bFEIJAO\s+PRETO\b/.test(u) && !/\b(?:FEIJOADA|MARMITA|CONGELAD[OA]|PRATO|CALDO|SOPA)\b/.test(u),
  },
  {
    targetKey: 'graos_e_cereais__grao_de_bico',
    upgradeFromKeys: new Set(['graos_e_cereais__feijao_carioca', 'graos_e_cereais__lentilha']),
    matches: (u) =>
      /\bGRAO\s+DE\s+BICO\b/.test(u) &&
      !/\b(?:HOMUS|HUMMUS|SNACK|BISCOITO|FARINHA|MACARRAO|MASSA|SALGADINHO|HAMBURGUER|FALAFEL)\b/.test(u),
  },
  {
    targetKey: 'graos_e_cereais__milho_pipoca',
    upgradeFromKeys: new Set(['biscoitos_e_snacks__salgadinho', 'graos_e_cereais__milho']),
    matches: (u) => /\b(?:MILHO\s+(?:DE|PARA|P\/)\s+PIPOCA|PIPOCA\s+(?:DE\s+)?MICRO[\s-]*ONDAS)\b/.test(u),
  },

  // =========================================================================
  // Manteigas e Margarinas (Margarina ≠ Manteiga)
  // =========================================================================
  {
    targetKey: 'manteigas_e_margarinas__margarina',
    upgradeFromKeys: new Set(['manteigas_e_margarinas__manteiga']),
    matches: (u) => /\b(?:MARGARINA|CREME\s+VEGETAL)\b/.test(u) && !/\bMANTEIGA\b/.test(u),
  },

  // =========================================================================
  // Queijos específicos (Prato, Cottage/Burrata, Processado)
  // =========================================================================
  {
    targetKey: 'queijos__queijo_prato',
    upgradeFromKeys: new Set([
      'queijos__queijo_mussarela',
      'queijos__queijo_minas_frescal',
      'queijos__queijo_parmesao',
    ]),
    matches: (u) => /\b(?:QUEIJO|QJO)\s+PRATO\b/.test(u) && !/\b(?:PAO|SANDUICHE|PIZZA|LASANHA)\b/.test(u),
  },
  {
    targetKey: 'queijos__queijo_cottage_burrata',
    upgradeFromKeys: new Set([
      'queijos__queijo_minas_frescal',
      'queijos__queijo_mussarela',
      'queijos_cremosos__creme_de_ricota',
      'queijos_cremosos__cream_cheese',
    ]),
    matches: (u) => /\b(?:COTTAGE|BURRATA)\b/.test(u),
  },
  {
    targetKey: 'queijos__queijo_processado',
    upgradeFromKeys: new Set(['queijos__queijo_mussarela', 'queijos_cremosos__requeijao']),
    matches: (u) => /\bQUEIJO\s+(?:PROCESSADO|FUNDIDO)\b/.test(u),
  },

  // =========================================================================
  // Açúcares e Adoçantes (Adoçante & Mel ≠ Açúcar)
  // =========================================================================
  {
    targetKey: 'acucares_e_adocantes__adocante',
    upgradeFromKeys: new Set(['acucares_e_adocantes__acucar']),
    matches: (u) =>
      /\b(?:ADOCANTE|SUCRALOSE|STEVIA|ESTEVIA|XYLITOL|XILITOL|ERITRITOL|SACARINA|CICLAMATO)\b/.test(
        u,
      ) && !/\b(?:REFRIGERANTE|SUCO|IOGURTE|CHOCOLATE|BISCOITO|BOLO|GELATINA|CHICLETE|BALA)\b/.test(u),
  },
  {
    targetKey: 'acucares_e_adocantes__mel',
    upgradeFromKeys: new Set(['acucares_e_adocantes__acucar']),
    matches: (u) =>
      /^(?:MEL\b|FAVO\s+DE\s+MEL\b)|\bMEL\s+(?:SILVESTRE|ORGANICO|PURO|DE\s+ABELHA|DE\s+LARANJEIRA|DE\s+EUCALIPTO|FLORADA|BISNAGA|POTE)\b/.test(
        u,
      ) &&
      !/\b(?:PAO\s+DE\s+MEL|BISCOITO|BOLACHA|CEREAL|GRANOLA|BARRA|IOGURTE|MOSTARDA|CHA|SHAMPOO|SABONETE|BALA|TORRADA|AMENDOIM|CASTANHA|AVEIA|BOLO)\b/.test(
        u,
      ),
  },

  // =========================================================================
  // Biscoitos e Snacks específicos (Batata Chips, Wafer, Recheado, Torrada, Amendoim/Castanhas, Doce)
  // =========================================================================
  {
    targetKey: 'biscoitos_e_snacks__batata_chips',
    upgradeFromKeys: new Set([
      'biscoitos_e_snacks__batata_palha',
      'biscoitos_e_snacks__salgadinho',
      'biscoitos_e_snacks__biscoito_salgado',
    ]),
    matches: (u) =>
      /\b(?:BATATA\s+(?:CHIPS|FRITA\s+(?:LISA|ONDULADA|ORIGINAL|CLASSICA|COM\s+SAL)|ONDULADA)|CHIPS\s+DE\s+BATATA)\b/.test(
        u,
      ) && !/\b(?:PALHA|CONGELAD[OA]|PALITO)\b/.test(u),
  },
  {
    targetKey: 'biscoitos_e_snacks__wafer',
    upgradeFromKeys: new Set([
      'biscoitos_e_snacks__biscoito_salgado',
      'biscoitos_e_snacks__cookie',
      'biscoitos_e_snacks__biscoito_doce',
    ]),
    matches: (u) => /\bWAFER\b/.test(u) && !/\b(?:BOMBOM|BARRA\s+DE\s+PROTEINA|PROTEIN)\b/.test(u),
  },
  {
    targetKey: 'biscoitos_e_snacks__biscoito_recheado',
    upgradeFromKeys: new Set([
      'biscoitos_e_snacks__cookie',
      'biscoitos_e_snacks__biscoito_salgado',
      'biscoitos_e_snacks__biscoito_doce',
    ]),
    matches: (u) => /\b(?:BISCOITO|BOLACHA)\s+RECHEAD[OA]\b/.test(u),
  },
  {
    targetKey: 'biscoitos_e_snacks__torrada',
    upgradeFromKeys: new Set(['biscoitos_e_snacks__biscoito_salgado', 'paes__pao_de_forma']),
    matches: (u) =>
      /\b(?:TORRADA|TORRADAS|MINI\s+TORRADA)\b/.test(u) &&
      !/\b(?:CAFE|AMENDOIM|CASTANHA|AVEIA|FARINHA|CEBOLA|ALHO)\b/.test(u),
  },
  {
    targetKey: 'biscoitos_e_snacks__amendoim_e_castanhas',
    upgradeFromKeys: new Set(['biscoitos_e_snacks__biscoito_salgado', 'biscoitos_e_snacks__salgadinho']),
    matches: (u) =>
      /\b(?:AMENDOIM\s+(?:JAPONES|TORRADO|SALGADO|CROCANTE|DESCASCADO|SEM\s+PELE)|CASTANHA\s+DE\s+(?:CAJU|PARA)|MIX\s+DE\s+(?:CASTANHAS|NUTS)|PISTACHE|AMENDOA\s+TORRADA|NOZES\s+SEM\s+CASCA)\b/.test(
        u,
      ) &&
      !/\b(?:PASTA|CREME|PACOCA|CHOCOLATE|BEBIDA|LEITE|SORVETE|IOGURTE|GRANOLA|BARRA|BOLO|BISCOITO|OLEO|FARINHA)\b/.test(
        u,
      ),
  },
  {
    targetKey: 'biscoitos_e_snacks__biscoito_doce',
    upgradeFromKeys: new Set(['biscoitos_e_snacks__biscoito_salgado']),
    matches: (u) =>
      /\b(?:BISCOITO|BOLACHA)\s+(?:DOCE|MAISENA|MAIZENA|MARIA|AMANTEIGAD[OA]|DE\s+LEITE|LEITE|CHAMPANHE|ROSQUINHA|MACA\s+E\s+CANELA|AVEIA\s+E\s+MEL|COCO)\b/.test(
        u,
      ) && !/\b(?:RECHEAD[OA]|WAFER|COOKIE|SALGAD[OA]|AGUA\s+E\s+SAL|CREAM\s+CRACKER)\b/.test(u),
  },

  // =========================================================================
  // Bebidas específicas (Bebida Vegetal, Suco Pronto ≠ Suco Integral, Achocolatado Pronto, Destilados)
  // =========================================================================
  {
    targetKey: 'bebidas_vegetais__bebida_vegetal',
    upgradeFromKeys: new Set(['leites__leite_integral', 'leites__leite_desnatado', 'sucos__suco_integral']),
    matches: (u) =>
      /\b(?:BEBIDA\s+(?:VEGETAL|A\s+BASE\s+DE\s+(?:SOJA|AVEIA|AMENDOA|AMENDOAS|CASTANHA|ARROZ|COCO)|DE\s+(?:AVEIA|AMENDOA|AMENDOAS|CASTANHA|ARROZ|SOJA))|LEITE\s+(?:DE\s+(?:AVEIA|AMENDOA|AMENDOAS|CASTANHA|ARROZ|SOJA)|VEGETAL))\b/.test(
        u,
      ) && !/\b(?:PROTEIN|PROTEINA|WHEY)\b/.test(u),
  },
  {
    targetKey: 'sucos__suco_pronto',
    upgradeFromKeys: new Set(['sucos__suco_integral']),
    matches: (u) =>
      /\b(?:NECTAR\s+DE|NECTAR\s+(?:UVA|LARANJA|PESSEGO|MANGA|MACA|GOIABA|MARACUJA|CAJU|ABACAXI)|REFRESCO\s+PRONTO|SUCO\s+(?:PRONTO|DE\s+CAIXINHA))\b/.test(
        u,
      ) && !/\b(?:INTEGRAL|100%\s*(?:SUCO|FRUTA)|EM\s+PO|CONCENTRADO|POLPA)\b/.test(u),
  },
  {
    targetKey: 'achocolatados__achocolatado_pronto',
    upgradeFromKeys: new Set(['leites__leite_integral']),
    matches: (u) =>
      /\b(?:ACHOCOLATADO\s+(?:PRONTO|LIQUIDO|UHT)|BEBIDA\s+LACTEA\s+(?:SABOR\s+)?CHOCOLATE|BEBIDA\s+LACTEA\s+ACHOCOLATAD[OA])\b/.test(
        u,
      ) && !/\b(?:EM\s+PO|PROTEIN|PROTEINA|WHEY)\b/.test(u),
  },
  {
    targetKey: 'achocolatados__achocolatado_em_po',
    matches: (u) => /\b(?:ACHOCOLATADO\s+EM\s+PO|CHOCOLATE\s+EM\s+PO\s+SOLUVEL)\b/.test(u),
  },
  {
    targetKey: 'destilados_e_drinks__destilado',
    matches: (u) =>
      /\b(?:VODKA|WHISKY|WHISKEY|UISQUE|CACHACA|AGUARDENTE|TEQUILA|RUM\s+|GIN\s+(?:DRY|LONDON|BOTANICO|SECO|CLASSICO|TRADICIONAL)|LICOR\s+DE)\b/.test(
        u,
      ) && !/\b(?:TONICA|LATA\s+269|LATA\s+350|READY\s+TO\s+DRINK|DRINK\s+PRONTO|MISTA|BOMBOM|CHOCOLATE|PANETTONE)\b/.test(u),
  },
  {
    targetKey: 'destilados_e_drinks__bebida_mista_pronta',
    matches: (u) =>
      /\b(?:BEBIDA\s+(?:ALCOOLICA\s+)?MISTA|DRINK\s+PRONTO|GIN\s+TONICA\s+LATA|CAIPIRINHA\s+PRONTA|SPRITZ\s+LATA)\b/.test(
        u,
      ),
  },

  // =========================================================================
  // Frios e Laticínios (Leite em Pó, Mortadela, Salame, Bacon, Linguiça)
  // =========================================================================
  {
    targetKey: 'leites__leite_em_po',
    upgradeFromKeys: new Set(['leites__leite_integral', 'leites__leite_desnatado', 'leites__leite_semidesnatado']),
    matches: (u) => /\bLEITE\s+(?:EM\s+PO|INSTANTANEO\s+EM\s+PO)\b/.test(u),
  },
  {
    targetKey: 'frios_embutidos_e_pates__mortadela',
    upgradeFromKeys: new Set(['frios_embutidos_e_pates__presunto']),
    matches: (u) => /\bMORTADELA\b/.test(u),
  },
  {
    targetKey: 'frios_embutidos_e_pates__salame',
    upgradeFromKeys: new Set(['frios_embutidos_e_pates__presunto']),
    matches: (u) => /\b(?:SALAME|SALAMINHO)\b/.test(u),
  },
  {
    targetKey: 'frios_embutidos_e_pates__bacon',
    matches: (u) =>
      /\bBACON\b/.test(u) &&
      !/\b(?:SALGADINHO|CHIPS|BATATA|TEMPERO|MOLHO|FAROFA|BISCOITO|SANDUICHE|PIZZA|LASANHA|HAMBURGUER|CREAM\s+CHEESE|REQUEIJAO)\b/.test(
        u,
      ),
  },
  {
    targetKey: 'frios_embutidos_e_pates__linguica',
    matches: (u) => /\bLINGUICA\b/.test(u) && !/\b(?:PIZZA|LASANHA|ESCONDIDINHO|FAROFA|SOPA)\b/.test(u),
  },

  // =========================================================================
  // Despensa: Geleias, Sobremesas em Pó, Ingredientes Culinários, Conservas, Farinhas
  // =========================================================================
  {
    targetKey: 'geleias_e_doces_pastosos__geleia',
    matches: (u) => /\bGELEIA\b/.test(u) && !/\b(?:CAPILAR|CABELO|BANHO|REAL|BISCOITO|BOLO|IOGURTE)\b/.test(u),
  },
  {
    targetKey: 'geleias_e_doces_pastosos__creme_de_avela',
    matches: (u) => /\bCREME\s+DE\s+AVELA\b/.test(u) && !/\b(?:BISCOITO|WAFER|BOLO|SORVETE)\b/.test(u),
  },
  {
    targetKey: 'geleias_e_doces_pastosos__doce_de_leite',
    matches: (u) =>
      /\bDOCE\s+DE\s+LEITE\b/.test(u) &&
      !/\b(?:BISCOITO|BOLACHA|BOLO|TORTA|SORVETE|BALA|CHOCOLATE|BOMBOM|WAFER|ALFAJOR|PAO|IOGURTE)\b/.test(
        u,
      ),
  },
  {
    targetKey: 'sobremesas_em_po__gelatina',
    matches: (u) => /\bGELATINA\b/.test(u) && !/\b(?:CAPILAR|CABELO|BALA|GOMA|CAPSULA)\b/.test(u),
  },
  {
    targetKey: 'ingredientes_culinarios__fermento_em_po',
    matches: (u) => /\bFERMENTO\s+(?:EM\s+PO|QUIMICO|BIOLOGICO)\b/.test(u),
  },
  {
    targetKey: 'ingredientes_culinarios__leite_de_coco',
    matches: (u) => /\bLEITE\s+DE\s+COCO\b/.test(u),
  },
  {
    targetKey: 'ingredientes_culinarios__coco_ralado',
    matches: (u) => /\b(?:COCO\s+RALADO|FLOCOS\s+DE\s+COCO)\b/.test(u),
  },
  {
    targetKey: 'conservas_vegetais__milho_verde',
    matches: (u) =>
      /\bMILHO\s+VERDE\b/.test(u) && !/\b(?:CREME|SOPA|SALGADINHO|CHIPS|FUBA|FARINHA|PIPOCA|BOLO|CONGELAD[OA])\b/.test(u),
  },
  {
    targetKey: 'conservas_vegetais__ervilha',
    matches: (u) =>
      /\bERVILHA\b/.test(u) && !/\b(?:CONGELAD[OA]|SOPA|CREME|SECA|PARTIDA|SNACK|WASABI|PROTEINA)\b/.test(u),
  },
  {
    targetKey: 'conservas_vegetais__palmito',
    matches: (u) => /\bPALMITO\b/.test(u) && !/\b(?:TORTA|EMPADA|PASTEL|LASANHA|PIZZA|CREME|SOPA)\b/.test(u),
  },
  {
    targetKey: 'conservas_vegetais__azeitona',
    matches: (u) => /\bAZEITONA\b/.test(u) && !/\b(?:PAO|PIZZA|PATE|AZEITE|OLEO|MOLHO|TAPENADE)\b/.test(u),
  },
  {
    targetKey: 'conservas_vegetais__tomate_seco',
    matches: (u) => /\bTOMATE\s+SECO\b/.test(u) && !/\b(?:PIZZA|PATE|MOLHO|PAO|BISCOITO|QUEIJO|CREAM\s+CHEESE)\b/.test(u),
  },
  {
    targetKey: 'farinhas_e_massas_secas__polvilho',
    matches: (u) => /\bPOLVILHO\s+(?:DOCE|AZEDO)\b/.test(u) && !/\b(?:BISCOITO|ROSCA|PAO)\b/.test(u),
  },
  {
    targetKey: 'farinhas_e_massas_secas__farofa',
    matches: (u) => /\bFAROFA\b/.test(u),
  },
  {
    targetKey: 'farinhas_e_massas_secas__tapioca',
    matches: (u) =>
      /\b(?:GOMA\s+(?:DE\s+|PARA\s+)?TAPIOCA|MASSA\s+(?:DE\s+|PARA\s+)?TAPIOCA|TAPIOCA\s+(?:HIDRATADA|PRONTA|GRANULADA))\b/.test(
        u,
      ),
  },

  // =========================================================================
  // Padaria, Congelados, Carnes/Pescados
  // =========================================================================
  {
    targetKey: 'padaria__bolo',
    matches: (u) =>
      /\b(?:BOLO|BOLINHO)\b/.test(u) &&
      !/\b(?:MISTURA\s+(?:PARA|P\/)\s+BOLO|FERMENTO|FORMA|COBERTURA|RECHEIO|VELA|PRATO)\b/.test(u),
  },
  {
    targetKey: 'congelados__pizza_congelada',
    matches: (u) => /\bPIZZA\b/.test(u) && !/\b(?:MASSA\s+DE\s+PIZZA|MOLHO|TEMPERO|CORTADOR|FORMA)\b/.test(u),
  },
  {
    targetKey: 'congelados__empanado_de_frango',
    matches: (u) =>
      /\b(?:EMPANADO\s+DE\s+FRANGO|NUGGETS|TIRINHAS\s+DE\s+FRANGO\s+EMPANAD|STEAK\s+DE\s+FRANGO|FRANGO\s+EMPANADO)\b/.test(
        u,
      ) && !/\b(?:VEGETAL|PLANT\s+BASED|SOJA|VEGAN[OA])\b/.test(u),
  },
  {
    targetKey: 'congelados__batata_congelada',
    matches: (u) =>
      /\bBATATA\b/.test(u) &&
      /\b(?:CONGELAD[OA]|PRE[\s-]*FRITA|PALITO|RUSTICA\s+CONGEL|AIRFRYER|NOISETTE|SMILE)\b/.test(u),
  },
  {
    targetKey: 'congelados__legumes_congelados',
    matches: (u) =>
      /\b(?:LEGUMES\s+CONGELAD|BROCOLIS\s+CONGELAD|ERVILHA\s+CONGELAD|COUVE[\s-]*FLOR\s+CONGELAD|SELETA\s+DE\s+LEGUMES\s+CONGELAD|JARDINEIRA\s+CONGELAD|MANDIOCA\s+CONGELAD)\b/.test(
        u,
      ),
  },
  {
    targetKey: 'frutas_e_polpas_congeladas__polpa_de_fruta',
    matches: (u) => /\bPOLPA\s+(?:DE\s+)?[A-Z]+\b/.test(u) && !/\b(?:TOMATE|SUCO\s+COM\s+POLPA)\b/.test(u),
  },
  {
    targetKey: 'plant_based__proteina_vegetal_congelada',
    matches: (u) =>
      /\b(?:PLANT\s+BASED|HAMBURGUER\s+VEGETAL|ALMONDEGA\s+VEGETAL|NUGGETS\s+VEGETAL|EMPANADO\s+VEGETAL|CARNE\s+VEGETAL|FRANGO\s+VEGETAL|QUIBE\s+VEGETAL|PROTEINA\s+VEGETAL\s+CONGELAD)\b/.test(
        u,
      ),
  },
  {
    targetKey: 'pescados_e_frutos_do_mar__peixe_fresco',
    matches: (u) =>
      /\b(?:FILE\s+DE\s+(?:TILAPIA|SALMAO|MERLUZA|PESCADA|SAINT\s+PETER|ROBALO|LINGUADO|PANGA|TRUTA)|LOMBO\s+DE\s+(?:SALMAO|BACALHAU|ATUM)|POSTA\s+DE\s+(?:SALMAO|CACAO|BACALHAU|PEIXE))\b/.test(
        u,
      ) && !/\b(?:CONSERVA|LATA|RALADO|EM\s+OLEO|EM\s+AGUA|PATE)\b/.test(u),
  },
  {
    targetKey: 'carnes_suinas__lombo_suino',
    matches: (u) =>
      /\b(?:LOMBO\s+SUINO|COPA\s+LOMBO|FILE\s+MIGNON\s+SUINO|BISTECA\s+SUINA|PERNIL\s+SUINO|COSTELINHA\s+SUINA)\b/.test(
        u,
      ),
  },

  // =========================================================================
  // Hortifrúti in natura — Frutas (6) & Legumes (8)
  // =========================================================================
  {
    targetKey: 'frutas__abacaxi',
    matches: (u) => /\bABACAXI\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'frutas__melancia',
    matches: (u) => /\bMELANCIA\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'frutas__melao',
    matches: (u) => /\bMELAO\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'frutas__uva',
    matches: (u) =>
      /\b(?:UVA|UVAS)\b/.test(u) &&
      !/\b(?:PASSA|PASSAS|VINHO|ESPUMANTE|FRISANTE|VINAGRE)\b/.test(u) &&
      !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'frutas__manga',
    matches: (u) =>
      /\bMANGA\b/.test(u) &&
      !/\b(?:CAMISA|BLUSA|ROUPA)\b/.test(u) &&
      !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'frutas__maracuja',
    matches: (u) => /\bMARACUJA\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__batata_doce',
    matches: (u) => /\bBATATA\s+DOCE\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__beterraba',
    matches: (u) => /\bBETERRABA\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__pepino',
    matches: (u) => /\bPEPINO\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__berinjela',
    matches: (u) => /\bBERINJELA\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__chuchu',
    matches: (u) => /\bCHUCHU\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__repolho',
    matches: (u) => /\bREPOLHO\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__mandioca',
    matches: (u) =>
      /\b(?:MANDIOCA|AIPIM|MACAXEIRA)\b/.test(u) &&
      !/\b(?:FARINHA|POLVILHO|FAROFA|TAPIOCA|BOLO)\b/.test(u) &&
      !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
  {
    targetKey: 'legumes__mandioquinha',
    matches: (u) => /\b(?:MANDIOQUINHA|BATATA\s+BAROA)\b/.test(u) && !PROCESSED_OR_FLAVORED_FRUIT_VEG_GUARD.test(u),
  },
];

/**
 * Resolve de forma 100% conceitual se um produto corresponde inequivocamente a um dos
 * novos nós específicos da `product_taxonomy` ativa.
 */
export function matchSpecificExpandedTaxonomyNode(
  doc: Pick<CatalogReclassificationDoc, 'nome' | 'descricao' | 'descricao_original' | 'clean_display_name' | 'product_type_key'>,
  activeNodesByKey: ReadonlyMap<string, ActiveTaxonomyWhitelistNode>,
  options?: { onlyWhenUpgradingGeneric?: boolean },
): ActiveTaxonomyWhitelistNode | null {
  const rawTexts = [doc.descricao_original, doc.descricao, doc.nome, doc.clean_display_name];
  const upper = normalizeConceptualText(rawTexts);
  if (!upper) return null;

  const currentKey = (doc.product_type_key ?? '').trim().toLowerCase();

  for (const rule of CONCEPTUAL_SPECIFIC_POF_RULES) {
    const activeNode = activeNodesByKey.get(rule.targetKey);
    if (!activeNode) continue;

    if (options?.onlyWhenUpgradingGeneric) {
      if (!currentKey || currentKey === rule.targetKey) continue;
      if (!rule.upgradeFromKeys || !rule.upgradeFromKeys.has(currentKey)) continue;
    }

    if (rule.matches(upper, rawTexts)) {
      return activeNode;
    }
  }

  return null;
}

export interface ReclassifyCatalogWithExpandedTaxonomyResult {
  ok: true;
  dry_run: boolean;
  total_scanned: number;
  skipped_manual_override: number;
  pending_candidates: number;
  generic_upgrade_candidates: number;
  reclassified_deterministic_pending: number;
  reclassified_deterministic_generic: number;
  reclassified_by_gemini: number;
  still_pending_after_gemini: number;
  total_updated: number;
  ai_errors: number;
  sample_updates: Array<{
    id: string;
    nome: string;
    from_key: string;
    to_key: string;
    reason: 'deterministic_pending' | 'deterministic_generic_upgrade' | 'gemini_layer1';
  }>;
  executed_at: string;
}

function isCatalogDocPending(
  doc: CatalogReclassificationDoc,
  activeNodesByKey: ReadonlyMap<string, ActiveTaxonomyWhitelistNode>,
): boolean {
  const currentKey = (doc.product_type_key ?? '').trim().toLowerCase();
  if (doc.catalog_status === 'pending') return true;
  if (doc.needs_review === true || doc.needs_curation === true) return true;
  if (!currentKey || currentKey === 'pendente' || currentKey === 'a_definir') return true;
  if (!activeNodesByKey.has(currentKey)) return true;
  return false;
}

/**
 * Reclassifica de forma idempotente os registros em `global_products_catalog`:
 * 1) Pendentes (`catalog_status == "pending"`, `needs_review == true` ou sem chave ativa válida),
 * 2) Registros que caíram em chaves genéricas/irmãs quando agora correspondem a um nó
 *    canônico específico recém-adicionado.
 *
 * Preserva estritamente `manual_override: true` (nunca altera) e o campo `gpc` (isolamento total).
 */
export async function reclassifyCatalogWithExpandedTaxonomy(options?: {
  taxonomyStore?: ProductTaxonomyStore;
  catalogStore?: CatalogReclassificationStore;
  aiBatchSuggester?: CurationAiBatchSuggestFn;
  enableGemini?: boolean;
  concurrency?: number;
  maxGeminiItems?: number;
  dryRun?: boolean;
  nowIso?: string;
  envSource?: NodeJS.ProcessEnv;
}): Promise<ReclassifyCatalogWithExpandedTaxonomyResult> {
  const taxonomyStore = options?.taxonomyStore ?? new FirestoreProductTaxonomyStore();
  const catalogStore = options?.catalogStore ?? new FirestoreCatalogReclassificationStore();
  const dryRun = options?.dryRun === true;
  const enableGemini = options?.enableGemini !== false;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? CURATION_GEMINI_DEFAULT_CONCURRENCY));
  const maxGeminiItems = Math.max(1, options?.maxGeminiItems ?? 1000);
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const rawTaxonomyNodes = await taxonomyStore.listTaxonomyNodes(2000);
  const activeTaxonomyNodes: ActiveTaxonomyWhitelistNode[] = [];
  const activeNodesByKey = new Map<string, ActiveTaxonomyWhitelistNode>();
  for (const node of rawTaxonomyNodes) {
    if (node.active === false) continue;
    const key = (node.product_type_key || node.id).trim().toLowerCase();
    if (!key || !node.categoria_macro || !node.subcategoria || !node.produto_generico) continue;
    const whitelistNode: ActiveTaxonomyWhitelistNode = {
      product_type_key: key,
      categoria_macro: node.categoria_macro,
      subcategoria: node.subcategoria,
      produto_generico: node.produto_generico,
      product_type_label: node.product_type_label || node.produto_generico,
      onde_guardamos_efetivo: node.onde_guardamos_efetivo || 'Despensa/Armário',
      active: true,
    };
    activeTaxonomyNodes.push(whitelistNode);
    activeNodesByKey.set(key, whitelistNode);
  }

  const catalogDocs = await catalogStore.listCatalogDocs();
  const subcategoriesByMacro = buildSubcategoriesByMacroMap();

  let skippedManualOverride = 0;
  let pendingCandidates = 0;
  let genericUpgradeCandidates = 0;
  let reclassifiedDeterministicPending = 0;
  let reclassifiedDeterministicGeneric = 0;
  let reclassifiedByGemini = 0;
  let stillPendingAfterGemini = 0;
  let aiErrors = 0;

  const sampleUpdates: ReclassifyCatalogWithExpandedTaxonomyResult['sample_updates'] = [];
  const geminiQueue: Array<{ doc: CatalogReclassificationDoc; input: CurationSuggestInput }> = [];

  for (const doc of catalogDocs) {
    // Regra absoluta: nunca tocar em documentos com manual_override: true
    if (doc.manual_override === true) {
      skippedManualOverride += 1;
      continue;
    }

    // Portão 1: ignora ou bloqueia itens fora do escopo de supermercado
    const docRecord = doc as unknown as Record<string, unknown>;
    if (
      docRecord.catalog_status === 'out_of_scope' ||
      docRecord.excluded_from_supermarket === true
    ) {
      continue;
    }
    const scopeCheck = evaluateSupermarketScopeGate({
      ncm: doc.ncm ?? null,
      description: doc.descricao_original ?? doc.descricao ?? doc.nome ?? null,
      cleanDisplayName: doc.clean_display_name ?? null,
      categoriaMacro: doc.categoria_macro ?? null,
      subcategoria: doc.subcategoria ?? null,
      productTypeKey: doc.product_type_key ?? null,
    });
    if (!scopeCheck.in_scope) {
      if (!dryRun) {
        await catalogStore.updateCatalogDoc(doc.id, {
          catalog_status: 'out_of_scope',
          excluded_from_supermarket: true,
          needs_review: false,
          needs_curation: false,
          updated_at: nowIso,
        });
      }
      continue;
    }

    const fromKey = (doc.product_type_key ?? '').trim().toLowerCase();
    const displayLabel = (doc.clean_display_name || doc.nome || doc.descricao || doc.id).trim();
    const pending = isCatalogDocPending(doc, activeNodesByKey);

    if (pending) {
      pendingCandidates += 1;
      const deterministicMatch = matchSpecificExpandedTaxonomyNode(doc, activeNodesByKey, {
        onlyWhenUpgradingGeneric: false,
      });

      if (
        deterministicMatch &&
        validateSkuTaxonomyCoherence({
          description: doc.descricao_original ?? doc.descricao ?? doc.nome ?? null,
          ncm: doc.ncm ?? null,
          productTypeKey: deterministicMatch.product_type_key,
          categoriaMacro: deterministicMatch.categoria_macro,
          subcategoria: deterministicMatch.subcategoria,
        }).coherent
      ) {
        const patch: Record<string, unknown> = {
          categoria_macro: deterministicMatch.categoria_macro,
          subcategoria: deterministicMatch.subcategoria,
          produto_generico: deterministicMatch.produto_generico,
          product_type_key: deterministicMatch.product_type_key,
          product_type_label:
            deterministicMatch.product_type_label || deterministicMatch.produto_generico,
          onde_guardamos_efetivo: deterministicMatch.onde_guardamos_efetivo,
          catalog_status: 'ready',
          needs_review: false,
          needs_curation: false,
          taxonomy_source: 'pof_expanded_deterministic',
          updated_at: nowIso,
        };
        if (!dryRun) {
          await catalogStore.updateCatalogDoc(doc.id, patch);
        }
        reclassifiedDeterministicPending += 1;
        if (sampleUpdates.length < 40) {
          sampleUpdates.push({
            id: doc.id,
            nome: displayLabel,
            from_key: fromKey || '(pending)',
            to_key: deterministicMatch.product_type_key,
            reason: 'deterministic_pending',
          });
        }
        continue;
      }

      if (enableGemini && geminiQueue.length < maxGeminiItems) {
        // IMPORTANTE: não passar `gpc` para escrita nem alterar `gpc` (isolamento estrito)
        geminiQueue.push({
          doc,
          input: {
            id: doc.id,
            nome: doc.nome ?? doc.descricao ?? doc.id,
            descricao: doc.descricao ?? doc.descricao_original ?? doc.nome ?? doc.id,
            descricao_original: doc.descricao_original ?? null,
            ean: doc.ean ?? null,
            marca: doc.marca ?? null,
            tamanho: doc.tamanho ?? null,
            ncm: doc.ncm ?? null,
            subcategoriesByMacro,
            validLocations: OFFICIAL_STORAGE_LOCATIONS,
            activeTaxonomyNodes,
            enforceActiveWhitelist: true,
          },
        });
      } else {
        stillPendingAfterGemini += 1;
      }
      continue;
    }

    // Já classificado — verificar se caiu em chave genérica/irmã e agora possui nó específico melhor
    const upgradeMatch = matchSpecificExpandedTaxonomyNode(doc, activeNodesByKey, {
      onlyWhenUpgradingGeneric: true,
    });
    if (upgradeMatch && upgradeMatch.product_type_key !== fromKey) {
      genericUpgradeCandidates += 1;
      const patch: Record<string, unknown> = {
        categoria_macro: upgradeMatch.categoria_macro,
        subcategoria: upgradeMatch.subcategoria,
        produto_generico: upgradeMatch.produto_generico,
        product_type_key: upgradeMatch.product_type_key,
        product_type_label: upgradeMatch.product_type_label || upgradeMatch.produto_generico,
        onde_guardamos_efetivo: upgradeMatch.onde_guardamos_efetivo,
        catalog_status: 'ready',
        needs_review: false,
        needs_curation: false,
        taxonomy_source: 'pof_expanded_generic_upgrade',
        updated_at: nowIso,
      };
      if (!dryRun) {
        await catalogStore.updateCatalogDoc(doc.id, patch);
      }
      reclassifiedDeterministicGeneric += 1;
      if (sampleUpdates.length < 40) {
        sampleUpdates.push({
          id: doc.id,
          nome: displayLabel,
          from_key: fromKey,
          to_key: upgradeMatch.product_type_key,
          reason: 'deterministic_generic_upgrade',
        });
      }
    }
  }

  if (enableGemini && geminiQueue.length > 0) {
    const batchFn: CurationAiBatchSuggestFn =
      options?.aiBatchSuggester ??
      ((inputs) =>
        suggestCurationBatchWithGemini(inputs, {
          concurrency,
          envSource: options?.envSource,
        }));

    const batchResult = await batchFn(geminiQueue.map((entry) => entry.input));

    aiErrors += batchResult.failedCount ?? batchResult.errorsById?.size ?? 0;

    for (const entry of geminiQueue) {
      const suggestion = batchResult.resultsById.get(entry.doc.id) ?? null;
      if (!suggestion || !suggestion.product_type_key) {
        stillPendingAfterGemini += 1;
        continue;
      }

      const strict = validateGeminiSuggestionStrict(
        suggestion as unknown as Record<string, unknown>,
        entry.input,
        suggestion.model || CURATION_GEMINI_MODEL,
      );
      if (
        !strict ||
        !strict.product_type_key ||
        !activeNodesByKey.has(strict.product_type_key) ||
        !validateSkuTaxonomyCoherence({
          description:
            entry.doc.descricao_original ?? entry.doc.descricao ?? entry.doc.nome ?? null,
          ncm: entry.doc.ncm ?? null,
          productTypeKey: strict.product_type_key,
          categoriaMacro: strict.categoria_macro,
          subcategoria: strict.subcategoria,
        }).coherent
      ) {
        stillPendingAfterGemini += 1;
        continue;
      }

      const patch: Record<string, unknown> = {
        categoria_macro: strict.categoria_macro,
        subcategoria: strict.subcategoria,
        produto_generico: strict.produto_generico,
        product_type_key: strict.product_type_key,
        product_type_label: strict.product_type_label,
        onde_guardamos_efetivo: strict.onde_guardamos_efetivo,
        catalog_status: 'ready',
        needs_review: false,
        needs_curation: false,
        taxonomy_source: 'gemini_layer1',
        updated_at: nowIso,
      };
      if (!entry.doc.clean_display_name && strict.clean_display_name) {
        patch.clean_display_name = strict.clean_display_name;
      }

      if (!dryRun) {
        await catalogStore.updateCatalogDoc(entry.doc.id, patch);
      }
      reclassifiedByGemini += 1;
      if (sampleUpdates.length < 40) {
        sampleUpdates.push({
          id: entry.doc.id,
          nome: (entry.doc.clean_display_name || entry.doc.nome || entry.doc.descricao || entry.doc.id).trim(),
          from_key: (entry.doc.product_type_key ?? '').trim().toLowerCase() || '(pending)',
          to_key: strict.product_type_key,
          reason: 'gemini_layer1',
        });
      }
    }
  }

  return {
    ok: true,
    dry_run: dryRun,
    total_scanned: catalogDocs.length,
    skipped_manual_override: skippedManualOverride,
    pending_candidates: pendingCandidates,
    generic_upgrade_candidates: genericUpgradeCandidates,
    reclassified_deterministic_pending: reclassifiedDeterministicPending,
    reclassified_deterministic_generic: reclassifiedDeterministicGeneric,
    reclassified_by_gemini: reclassifiedByGemini,
    still_pending_after_gemini: stillPendingAfterGemini,
    total_updated:
      reclassifiedDeterministicPending + reclassifiedDeterministicGeneric + reclassifiedByGemini,
    ai_errors: aiErrors,
    sample_updates: sampleUpdates,
    executed_at: nowIso,
  };
}
