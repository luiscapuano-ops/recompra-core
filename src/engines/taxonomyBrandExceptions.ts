/**
 * Registro único, mínimo e documentado de exceções comerciais do classificador determinístico.
 *
 * Política (aprovada): 100% conceitual por padrão, com exceção estrita APENAS onde:
 * (A) o nome comercial substitui o tipo do produto em títulos reais de supermercado, ou
 * (B) uma marca/expressão cria homônimo crítico com outra categoria.
 */
export const DOCUMENTED_BRAND_TYPE_AND_HOMONYM_EXCEPTIONS = {
  /** Marcas que substituem "petit suisse" em títulos de supermercado */
  petitSuisseBrandAsType: ['danoninho', 'chambinho', 'batavinho'] as const,
  /** Linhas plant-based que substituem "proteína vegetal" em títulos de congelados */
  plantBasedProteinBrandAsType: [
    'fazenda futuro',
    'futuro burger',
    'seara incrivel',
    'incrivel vegetal',
    'plantplus',
    'superbom vegetal',
    'amazonika',
  ] as const,
  /** Homônimo crítico: esponja "Scotch-Brite" contendo "scotch" (whisky) */
  spongeHomonymNotWhisky: ['scotch-brite', 'scotch brite'] as const,
  /** Homônimos críticos de lenços de limpeza/faciais que não são lenço de bebê */
  nonBabyWipeHomonyms: ['lysoform', 'neutrogena'] as const,
  /** Homônimo crítico de confeitaria/café contendo "gato" (não é petisco pet) */
  humanConfectioneryNotPetHomonyms: ['lingua de gato', 'kopenhagen', 'supercoffee'] as const,
  /** Cerveja frequente em combos "Cerveja + Linguiça" (bloqueio em linguiça isolada) */
  beerComboHomonymsForSausage: ['brahma'] as const,
} as const;
