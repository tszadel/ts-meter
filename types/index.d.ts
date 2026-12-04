// Contrat des valeurs que token-meter garde dans $.state (elles survivent à un
// rechargement à chaud du code, pas à la fin de la session).

/** Quatre compteurs et un coût estimé. */
export type Counters = {
  input: number
  output: number
  read: number
  write: number
  usd: number
}

/** L'état du compteur pour la session en cours. */
export type SessionMeter = {
  /** Id de la session que ces chiffres comptent. */
  session: string
  /** Dernier modèle ayant répondu. */
  model: string
  /** Tour (prompt) en cours ou dernier tour : ce que la barre appelle « dernier échange ». */
  lastTurnId: string
  last: Counters
  /** Cumul de la session, sous-agents compris. */
  total: Counters & { requests: number }
  /** Alertes déjà levées dans cette session (une seule fois chacune). */
  alertedTokens: boolean
  alertedUsd: boolean
  /** Vrai si un modèle inconnu a été compté au tarif de repli. */
  hasEstimated: boolean
  /** Dernières clés de dédoublonnage vues (bornées). */
  keys: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'token-meter': { meter: Shaped<SessionMeter> }
  }
}
