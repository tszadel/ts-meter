// Format du journal JSONL, lecture des transcripts et rapport /tokens.
// Module pur : il reçoit du texte et rend des valeurs, sans toucher au disque.

import { costOf, totalTokens } from './pricing'
import type { PricingConfig, Usage } from './pricing'

/** Une ligne du journal ~/.claude/token-usage.jsonl : une réponse du modèle. */
export type LogEntry = {
  /** Horodatage ISO 8601 (UTC). */
  ts: string
  session: string
  /** Nom court du projet (dernier segment du dossier). */
  project: string
  /** Dossier complet du projet. */
  cwd: string
  model: string
  /** Id du sous-agent, null pour la conversation principale. */
  agent: string | null
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  /** Coût estimé en USD (tarifs de config/pricing.json au moment de l'écriture). */
  cost_usd: number
  /** Vrai si le modèle était inconnu des tarifs (tarif de repli appliqué). */
  price_estimated?: boolean
  /** Clé de dédoublonnage : message id + requestId, ou tour + étape pour le direct. */
  dedup_key: string
  /** « live » : relevé par le hook ; « transcript » : importé par /tokens import. */
  source: 'live' | 'transcript'
}

/** Dernier segment d'un chemin, quel que soit le séparateur. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(p => p !== '')
  return parts.at(-1) ?? path
}

/** Analyse le texte du journal ; ignore les lignes illisibles sans échouer. */
export function parseLog(text: string): LogEntry[] {
  const out: LogEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const e = JSON.parse(line) as LogEntry
      if (typeof e.ts === 'string' && typeof e.dedup_key === 'string') out.push(e)
    } catch {
      // Ligne tronquée (écriture interrompue) : on l'ignore.
    }
  }
  return out
}

/** Supprime les doublons par clé, en gardant la première occurrence. */
export function dedupe(entries: readonly LogEntry[]): LogEntry[] {
  const seen = new Set<string>()
  return entries.filter(e => (seen.has(e.dedup_key) ? false : (seen.add(e.dedup_key), true)))
}

// ---------------------------------------------------------------------------
// Transcripts (~/.claude/projects/<projet>/<session>.jsonl)
// ---------------------------------------------------------------------------

type TranscriptLine = {
  type?: string
  sessionId?: string
  cwd?: string
  timestamp?: string
  requestId?: string
  isSidechain?: boolean
  agentId?: string
  message?: {
    id?: string
    model?: string
    usage?: Usage & {
      speed?: string
      cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
    }
  }
}

/**
 * Extrait les réponses d'un transcript. Claude Code écrit une ligne par bloc
 * de contenu : le même message (même id + requestId) revient plusieurs fois
 * avec le même `usage`. On ne garde que la première occurrence de chaque paire.
 */
export function entriesFromTranscript(
  text: string,
  cfg: PricingConfig,
  seen: Set<string>,
): LogEntry[] {
  const out: LogEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue // filtre rapide avant JSON.parse
    let row: TranscriptLine
    try {
      row = JSON.parse(line) as TranscriptLine
    } catch {
      continue
    }
    const m = row.message
    const u = m?.usage
    if (row.type !== 'assistant' || m === undefined || u === undefined) continue
    if (m.model === undefined || m.model === '<synthetic>') continue

    const key = `${m.id ?? '?'}:${row.requestId ?? '?'}`
    if (seen.has(key)) continue
    seen.add(key)

    const usage: Usage = {
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
      ephemeral_1h_input_tokens: u.cache_creation?.ephemeral_1h_input_tokens,
      ephemeral_5m_input_tokens: u.cache_creation?.ephemeral_5m_input_tokens,
    }
    const cost = costOf(cfg, m.model, usage, u.speed === 'fast')
    const cwd = row.cwd ?? ''
    out.push({
      ts: row.timestamp ?? new Date(0).toISOString(),
      session: row.sessionId ?? '?',
      project: baseName(cwd),
      cwd,
      model: m.model,
      agent: row.isSidechain === true ? (row.agentId ?? 'subagent') : null,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cost_usd: cost.usd,
      ...(cost.isFallback ? { price_estimated: true } : {}),
      dedup_key: key,
      source: 'transcript',
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Mise en forme
// ---------------------------------------------------------------------------

/** 1234 → « 1.2k », 3456789 → « 3.46M ». */
export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}G`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

/** Montant en dollars, avec plus de décimales pour les petites sommes. */
export function fmtUsd(n: number): string {
  if (n === 0) return '$0'
  if (n < 0.01) return `$${n.toFixed(4)}`
  if (n < 10) return `$${n.toFixed(3)}`
  return `$${n.toFixed(2)}`
}

/** Nom court d'un modèle pour la barre de statut : « claude-opus-5-5 » → « opus-5-5 ». */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, '')
}

// ---------------------------------------------------------------------------
// Rapport /tokens
// ---------------------------------------------------------------------------

type Totals = { tokens: number; input: number; output: number; read: number; write: number; usd: number; n: number }

const zero = (): Totals => ({ tokens: 0, input: 0, output: 0, read: 0, write: 0, usd: 0, n: 0 })

function add(t: Totals, e: LogEntry): void {
  t.input += e.input_tokens
  t.output += e.output_tokens
  t.read += e.cache_read_input_tokens
  t.write += e.cache_creation_input_tokens
  t.tokens += totalTokens(e)
  t.usd += e.cost_usd
  t.n += 1
}

/** Début (heure locale) du jour, de la semaine (lundi) et du mois de `now`. */
export function periodStarts(now: Date): { day: number; week: number; month: number } {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const week = new Date(day)
  week.setDate(day.getDate() - ((day.getDay() + 6) % 7)) // lundi = 0
  const month = new Date(now.getFullYear(), now.getMonth(), 1)
  return { day: day.getTime(), week: week.getTime(), month: month.getTime() }
}

function table(title: string, groups: Map<string, Totals>, limit = 8, label = (key: string) => key): string[] {
  const rows = [...groups.entries()]
    .sort((a, b) => b[1].usd - a[1].usd || b[1].tokens - a[1].tokens)
    .map(([key, t]) => [label(key), t] as const)
  if (rows.length === 0) return []
  const lines = [`  ${title}`]
  for (const [name, t] of rows.slice(0, limit)) {
    lines.push(
      `    ${(name.length > 22 ? '…' + name.slice(-21) : name.padEnd(22))} ${fmtUsd(t.usd).padStart(9)}  ${fmtTokens(t.tokens).padStart(7)} tok` +
        `  (in ${fmtTokens(t.input)} · out ${fmtTokens(t.output)} · cache r ${fmtTokens(t.read)} / w ${fmtTokens(t.write)})`,
    )
  }
  if (rows.length > limit) lines.push(`    … et ${rows.length - limit} autre(s)`)
  return lines
}

function section(label: string, entries: readonly LogEntry[]): string[] {
  const all = zero()
  const byModel = new Map<string, Totals>()
  const byProject = new Map<string, Totals>()
  for (const e of entries) {
    add(all, e)
    const m = byModel.get(e.model) ?? zero()
    add(m, e)
    byModel.set(e.model, m)
    // Un projet est identifié par son dossier complet : deux dossiers « api »
    // de clients différents ne doivent pas être additionnés.
    const projectKey = e.cwd !== '' ? e.cwd : e.project
    const p = byProject.get(projectKey) ?? zero()
    add(p, e)
    byProject.set(projectKey, p)
  }
  // Libellé court (dernier segment) sauf s'il est partagé : alors le chemin complet.
  const shortCount = new Map<string, number>()
  for (const key of byProject.keys()) shortCount.set(baseName(key), (shortCount.get(baseName(key)) ?? 0) + 1)
  const projectLabel = (key: string) => ((shortCount.get(baseName(key)) ?? 0) > 1 ? key : baseName(key))
  if (all.n === 0) return [`${label} : aucune requête`, '']
  return [
    `${label} : ${fmtUsd(all.usd)} · ${fmtTokens(all.tokens)} tokens · ${all.n} requêtes`,
    ...table('par modèle', byModel),
    ...table('par projet', byProject, 8, projectLabel),
    '',
  ]
}

/** Le texte que /tokens affiche. */
export function buildReport(entries: readonly LogEntry[], now: Date, logPath: string): string {
  const starts = periodStarts(now)
  const at = (e: LogEntry) => Date.parse(e.ts)
  const day = entries.filter(e => at(e) >= starts.day)
  const week = entries.filter(e => at(e) >= starts.week)
  const month = entries.filter(e => at(e) >= starts.month)

  // Les 5 sessions les plus coûteuses du mois.
  const sessions = new Map<string, Totals & { project: string; last: string }>()
  for (const e of month) {
    const s = sessions.get(e.session) ?? { ...zero(), project: e.project, last: e.ts }
    add(s, e)
    if (e.ts > s.last) s.last = e.ts
    sessions.set(e.session, s)
  }
  const top = [...sessions.entries()].sort((a, b) => b[1].usd - a[1].usd).slice(0, 5)

  const hasEstimated = entries.some(e => e.price_estimated === true)
  return [
    `Consommation de tokens — coût estimé (tarifs publics, pas une facture)`,
    '',
    ...section("Aujourd'hui", day),
    ...section('Cette semaine (depuis lundi)', week),
    ...section('Ce mois-ci', month),
    'Top 5 des sessions du mois',
    ...(top.length === 0
      ? ['  aucune']
      : top.map(
          ([id, s], i) =>
            `  ${i + 1}. ${fmtUsd(s.usd).padStart(9)}  ${fmtTokens(s.tokens).padStart(7)} tok  ${s.project}  ${id.slice(0, 8)}  (dernière activité ${s.last.slice(0, 16).replace('T', ' ')} UTC)`,
        )),
    '',
    ...(hasEstimated ? ['* Certains modèles inconnus des tarifs ont été comptés au tarif de repli.'] : []),
    `Journal : ${logPath} (${entries.length} requêtes)`,
  ].join('\n')
}
