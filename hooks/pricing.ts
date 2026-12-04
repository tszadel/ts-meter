// Calcul du coût estimé d'une requête à partir des tarifs de config/pricing.json.
// Module pur : aucune entrée/sortie, testable seul.

/** Tarifs d'un modèle, en USD par million de tokens. */
export type Rates = {
  input: number
  output: number
  cache_read: number
  cache_write_5m: number
  cache_write_1h: number
}

export type ModelPrice = Rates & {
  /** Tarif « fast mode » (entrée et sortie ; les multiplicateurs de cache s'y appliquent). */
  fast?: { input: number; output: number }
  /** Tarif majoré au-delà d'une longueur de prompt (Haiku 5.5 au-delà de 100 k tokens). */
  long_context?: Rates & { threshold_tokens: number }
}

export type PricingConfig = {
  models: Record<string, ModelPrice>
  /** Modèle dont on applique le tarif quand l'id est inconnu (signalé comme estimation). */
  fallback_model?: string
  verified_on?: string
  source?: string
}

/** Les compteurs d'une réponse, avec les noms de l'API. */
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** Part des écritures de cache faites pour 1 heure, quand l'API la précise. */
  ephemeral_1h_input_tokens?: number
  /** Part des écritures de cache faites pour 5 minutes, quand l'API la précise. */
  ephemeral_5m_input_tokens?: number
}

export type Cost = {
  usd: number
  /** La clé de tarif retenue (préfixe), ou undefined si aucune. */
  priceKey?: string
  /** Vrai quand le modèle est inconnu et qu'on a pris le tarif de repli. */
  isFallback: boolean
}

/**
 * Ramène un identifiant de modèle à sa forme « API Anthropic » :
 * minuscules, sans préfixe de fournisseur (anthropic., us., global.),
 * sans suffixe de contexte ([1m]) ni de version Vertex (@2025…).
 */
export function normalizeModel(model: string): string {
  return model
    .toLowerCase()
    .trim()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/@.*$/, '')
    .replace(/^(?:(?:global|us|eu|apac)\.)?anthropic\./, '')
}

/** Trouve le tarif dont la clé est le plus long préfixe de l'id du modèle. */
export function findPrice(
  cfg: PricingConfig,
  model: string,
): { key: string; price: ModelPrice; isFallback: boolean } | undefined {
  const id = normalizeModel(model)
  let best: string | undefined
  for (const key of Object.keys(cfg.models)) {
    // Le préfixe doit s'arrêter sur une frontière : « claude-opus-5 » ne doit
    // pas capter « claude-opus-5-5 » (géré par « le plus long gagne ») ni
    // « claude-opus-50 » (géré par le test de frontière ci-dessous).
    const isPrefix = id === key || id.startsWith(key + '-') || id.startsWith(key + '[')
    if (isPrefix && (best === undefined || key.length > best.length)) best = key
  }
  if (best !== undefined) return { key: best, price: cfg.models[best]!, isFallback: false }
  const fb = cfg.fallback_model
  if (fb !== undefined && cfg.models[fb] !== undefined) {
    return { key: fb, price: cfg.models[fb]!, isFallback: true }
  }
  return undefined
}

/** Total des tokens d'une réponse (ce que l'alerte en tokens compte). */
export function totalTokens(u: Usage): number {
  return u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
}

/**
 * Coût estimé d'une réponse.
 * - écritures de cache : la part 1 h au tarif 1 h, le reste au tarif 5 min
 *   (comme /cost quand l'API ne précise pas la durée) ;
 * - tarif majoré si la longueur du prompt (entrée + cache) dépasse le seuil ;
 * - `isFast` : tarif fast mode pour l'entrée et la sortie, multiplicateurs de cache conservés.
 */
export function costOf(cfg: PricingConfig, model: string, u: Usage, isFast = false): Cost {
  const found = findPrice(cfg, model)
  if (found === undefined) return { usd: 0, isFallback: true }
  const { price } = found

  const prompt = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
  const lc = price.long_context
  let rates: Rates = lc !== undefined && prompt > lc.threshold_tokens ? lc : price

  if (isFast && price.fast !== undefined) {
    // Le fast mode multiplie le prix de base ; on garde le même rapport pour le cache.
    const k = price.fast.input / price.input
    rates = {
      input: price.fast.input,
      output: price.fast.output,
      cache_read: rates.cache_read * k,
      cache_write_5m: rates.cache_write_5m * k,
      cache_write_1h: rates.cache_write_1h * k,
    }
  }

  const write1h = Math.min(u.ephemeral_1h_input_tokens ?? 0, u.cache_creation_input_tokens)
  const write5m = u.cache_creation_input_tokens - write1h

  const usd =
    (u.input_tokens * rates.input +
      u.output_tokens * rates.output +
      u.cache_read_input_tokens * rates.cache_read +
      write5m * rates.cache_write_5m +
      write1h * rates.cache_write_1h) /
    1_000_000

  return { usd, priceKey: found.key, isFallback: found.isFallback }
}
