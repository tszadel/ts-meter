// token-meter : suivi en direct de la consommation de tokens dans Claude Code.
//
// - turn.step     : chaque réponse du modèle (conversation et sous-agents) porte
//                   son bloc `usage` ; on l'ajoute au journal JSONL et au cumul.
// - turn.start    : un nouveau prompt remet à zéro le « dernier échange ».
// - $.ui.status   : la ligne de statut du mod, sous le prompt.
// - $.ui.toast    : l'alerte quand un seuil est franchi.
// - /tokens       : rapport jour / semaine / mois ; « /tokens import » rattrape
//                   l'historique depuis les transcripts de ~/.claude/projects.
//
// Tout reste local : aucune requête réseau.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Counters, SessionMeter } from '../types'
import {
  baseName,
  buildReport,
  dedupe,
  entriesFromTranscript,
  fmtTokens,
  fmtUsd,
  parseLog,
  shortModel,
} from './log'
import type { LogEntry } from './log'
import { costOf, totalTokens } from './pricing'
import type { PricingConfig } from './pricing'

type $ = EngineInterface

// Changer l'étiquette quand la forme de SessionMeter change : l'ancienne
// valeur (gardée à travers un rechargement) est alors ignorée.
const zeroCounters = (): Counters => ({ input: 0, output: 0, read: 0, write: 0, usd: 0 })
const emptyMeter = (session = ''): SessionMeter => ({
  session,
  model: '',
  lastTurnId: '',
  last: zeroCounters(),
  total: { ...zeroCounters(), requests: 0 },
  alertedTokens: false,
  alertedUsd: false,
  hasEstimated: false,
  keys: [],
})
const meter = atom({ plugin: 'token-meter', key: 'meter' } as const, emptyMeter(), { shape: 'meter-1' })

/** Nombre de clés de dédoublonnage gardées dans l'état. */
const MAX_KEYS = 500
/** Taille d'une lecture de fichier par morceaux (la limite de $.fs.read est 4 Mio). */
const CHUNK = 4 * 1024 * 1024

// --- Réglages (menu /config ; un changement recharge le module) ----------
let alertTokens = 0
let alertUsd = 0
let logPathOption = ''

// --- Contexte résolu au démarrage (variables du module : refaites à chaque rechargement)
let claudeDir = ''
let logPath = ''
let isWindows = false
let pricing: PricingConfig | undefined
// Les écritures du journal passent l'une après l'autre, dans l'ordre.
let writes: Promise<void> = Promise.resolve()
// Relevés lancés et pas encore finis : /tokens les attend avant de lire.
const pending = new Set<Promise<void>>()

/** Trouve le dossier de config de Claude (~/.claude, ou CLAUDE_CONFIG_DIR). */
async function resolveClaudeDir($: $): Promise<string> {
  // Le transcript est <dossier>/projects/<projet>/<session>.jsonl : on remonte.
  const { transcriptPath, platform } = await $.session.info()
  isWindows = platform === 'windows'
  const parts = transcriptPath.split(/[\\/]/)
  if (transcriptPath !== '' && parts.length > 3 && parts.at(-3) === 'projects') {
    return transcriptPath.slice(0, transcriptPath.length - parts.slice(-3).join('/').length - 1)
  }
  const fromEnv = await $.env.get('CLAUDE_CONFIG_DIR')
  if (fromEnv) return fromEnv
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '.'
  return `${home}/.claude`
}

/** Charge les tarifs : le fichier de l'utilisateur s'il existe, sinon celui du mod. */
async function loadPricing($: $): Promise<PricingConfig> {
  const userFile = `${claudeDir}/token-usage-pricing.json`
  const path = (await $.fs.exists(userFile)) ? userFile : `${$.plugin.root}/config/pricing.json`
  return JSON.parse(await $.fs.read(path)) as PricingConfig
}

async function ensureContext($: $): Promise<void> {
  if (logPath !== '' && pricing !== undefined) return
  claudeDir = await resolveClaudeDir($)
  logPath = logPathOption !== '' ? logPathOption : `${claudeDir}/token-usage.jsonl`
  pricing = await loadPricing($)
}

// --- Journal ---------------------------------------------------------------

/** Ajoute des lignes au journal. */
function appendLines($: $, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return writes
  const text = lines.map(l => l + '\n').join('')
  const job = async () => {
    if (!isWindows) {
      // $.fs n'a pas d'ajout en fin de fichier : `cat >>` (O_APPEND) reste sûr
      // même si plusieurs sessions écrivent en même temps.
      const r = await $.process.run(
        ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat >> "$1"', 'sh', logPath],
        { stdin: text, timeoutMs: 10_000 },
      )
      if (r.exitCode === 0) return
    }
    // Windows (ou échec de sh) : lecture puis écriture conditionnelle, réessayée
    // si une autre session a écrit entre les deux.
    for (let attempt = 0; attempt < 5; attempt++) {
      const exists = await $.fs.exists(logPath)
      const version = exists ? ((await $.fs.stat(logPath)).version ?? 0) : 0
      const before = exists ? await readWhole($, logPath) : ''
      const { isSet } = await $.fs.write(logPath, before + text, { ifVersion: version })
      if (isSet) return
    }
    throw new Error('écriture du journal impossible (conflits répétés)')
  }
  writes = writes.then(job, job)
  return writes
}

/** Décode du base64 en octets (atob est l'une des API web du module). */
function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Lit un fichier entier par morceaux de 4 Mio, en UTF-8 sans couper de caractère. */
async function readWhole($: $, path: string): Promise<string> {
  const { size } = await $.fs.stat(path)
  const decoder = new TextDecoder()
  let text = ''
  // On décode jusqu'au dernier saut de ligne de chaque morceau : l'octet 0x0A
  // n'apparaît jamais au milieu d'un caractère UTF-8, donc rien n'est coupé.
  let carry = new Uint8Array(0)
  for (let offset = 0; offset < size; offset += CHUNK) {
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length: CHUNK })
    const chunk = fromBase64(base64)
    const bytes = new Uint8Array(carry.length + chunk.length)
    bytes.set(carry)
    bytes.set(chunk, carry.length)
    const cut = bytes.lastIndexOf(0x0a) + 1
    text += decoder.decode(bytes.subarray(0, cut))
    carry = bytes.slice(cut)
  }
  return text + decoder.decode(carry)
}

async function readLog($: $): Promise<LogEntry[]> {
  if (!(await $.fs.exists(logPath))) return []
  return dedupe(parseLog(await readWhole($, logPath)))
}

// --- Ligne de statut et alertes ---------------------------------------------

function showStatus($: $, m: SessionMeter): void {
  if (m.total.requests === 0) {
    $.ui.status('tokens : en attente de la première réponse')
    return
  }
  const l = m.last
  const t = m.total
  const all = t.input + t.output + t.read + t.write
  $.ui.status(
    `${shortModel(m.model)} │ dernier : in ${fmtTokens(l.input)} · out ${fmtTokens(l.output)}` +
      ` · cache r ${fmtTokens(l.read)} / w ${fmtTokens(l.write)} (${fmtUsd(l.usd)})` +
      ` │ session : ${fmtTokens(all)} tok · ${fmtUsd(t.usd)}${m.hasEstimated ? '*' : ''} est.`,
  )
}

function checkAlerts($: $, m: SessionMeter): SessionMeter {
  const all = m.total.input + m.total.output + m.total.read + m.total.write
  let next = m
  if (alertTokens > 0 && !m.alertedTokens && all >= alertTokens) {
    $.ui.toast(`⚠ token-meter : la session dépasse ${fmtTokens(alertTokens)} tokens (${fmtTokens(all)})`, {
      timeoutMs: 15_000,
    })
    next = { ...next, alertedTokens: true }
  }
  if (alertUsd > 0 && !m.alertedUsd && m.total.usd >= alertUsd) {
    $.ui.toast(`⚠ token-meter : la session dépasse ${fmtUsd(alertUsd)} (≈ ${fmtUsd(m.total.usd)} estimés)`, {
      timeoutMs: 15_000,
    })
    next = { ...next, alertedUsd: true }
  }
  return next
}

// --- Relevé d'une réponse ---------------------------------------------------

async function record(
  $: $,
  step: { turnId: string; index: number; agentId?: string },
  usage: TurnUsage,
): Promise<void> {
  await ensureContext($)
  const session = await $.session.id()
  const key = `live:${session}:${step.agentId ?? 'main'}:${step.turnId}:${step.index}`
  const cost = costOf(pricing!, usage.model, usage)

  let isNew = false
  const m = await update($, meter, prev => {
    const cur = prev.session === session ? prev : emptyMeter(session)
    // Dédoublonnage : une même étape ne compte qu'une fois.
    if (cur.keys.includes(key)) {
      isNew = false
      return cur
    }
    isNew = true
    const add = (c: Counters): Counters => ({
      input: c.input + usage.input_tokens,
      output: c.output + usage.output_tokens,
      read: c.read + usage.cache_read_input_tokens,
      write: c.write + usage.cache_creation_input_tokens,
      usd: c.usd + cost.usd,
    })
    return {
      ...cur,
      model: step.agentId === undefined ? usage.model : cur.model || usage.model,
      last: add(cur.last),
      total: { ...add(cur.total), requests: cur.total.requests + 1 },
      hasEstimated: cur.hasEstimated || cost.isFallback,
      keys: [...cur.keys, key].slice(-MAX_KEYS),
    }
  })
  if (!isNew) return

  const alerted = checkAlerts($, m)
  if (alerted !== m) await update($, meter, prev => ({ ...prev, alertedTokens: alerted.alertedTokens, alertedUsd: alerted.alertedUsd }))
  showStatus($, alerted)

  const cwd = await $.session.cwd()
  const entry: LogEntry = {
    ts: new Date(await $.clock.now()).toISOString(),
    session,
    project: baseName(cwd),
    cwd,
    model: usage.model,
    agent: step.agentId ?? null,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    cost_usd: Number(cost.usd.toFixed(6)),
    ...(cost.isFallback ? { price_estimated: true } : {}),
    dedup_key: key,
    source: 'live',
  }
  await appendLines($, [JSON.stringify(entry)])
}

/** Reprend le cumul d'une session depuis le journal (reprise, /clear, rechargement). */
async function restore($: $): Promise<SessionMeter> {
  const session = await $.session.id()
  const cur = await read($, meter)
  if (cur.session === session) return cur
  const mine = (await readLog($)).filter(e => e.session === session)
  const m = emptyMeter(session)
  for (const e of mine) {
    m.total.input += e.input_tokens
    m.total.output += e.output_tokens
    m.total.read += e.cache_read_input_tokens
    m.total.write += e.cache_creation_input_tokens
    m.total.usd += e.cost_usd
    m.total.requests += 1
    m.model = e.model
    m.hasEstimated ||= e.price_estimated === true
  }
  m.keys = mine.map(e => e.dedup_key).slice(-MAX_KEYS)
  // Un seuil déjà franchi avant la reprise n'alerte pas une deuxième fois.
  const all = m.total.input + m.total.output + m.total.read + m.total.write
  m.alertedTokens = alertTokens > 0 && all >= alertTokens
  m.alertedUsd = alertUsd > 0 && m.total.usd >= alertUsd
  await update($, meter, () => m)
  return m
}

// --- Import des transcripts ---------------------------------------------------

async function importTranscripts($: $): Promise<string> {
  const existing = await readLog($)
  // Les sessions déjà suivies en direct ne sont pas réimportées (sinon double compte).
  const liveSessions = new Set(existing.filter(e => e.source === 'live').map(e => e.session))
  // La session en cours est suivie en direct, même si sa première ligne n'est pas encore écrite.
  liveSessions.add(await $.session.id())
  const seen = new Set(existing.filter(e => e.source === 'transcript').map(e => e.dedup_key))

  const projectsDir = `${claudeDir}/projects`
  if (!(await $.fs.exists(projectsDir))) return `Aucun dossier ${projectsDir}.`

  const files: { path: string; session: string }[] = []
  for (const project of await $.fs.list(projectsDir)) {
    if (project.kind !== 'dir') continue
    const dir = `${projectsDir}/${project.name}`
    for (const item of await $.fs.list(dir)) {
      if (item.kind === 'file' && item.name.endsWith('.jsonl')) {
        files.push({ path: `${dir}/${item.name}`, session: item.name.slice(0, -'.jsonl'.length) })
      } else if (item.kind === 'dir') {
        // Transcripts des sous-agents : <session>/subagents/*.jsonl
        const sub = `${dir}/${item.name}/subagents`
        if (!(await $.fs.exists(sub))) continue
        for (const f of await $.fs.list(sub)) {
          if (f.kind === 'file' && f.name.endsWith('.jsonl')) files.push({ path: `${sub}/${f.name}`, session: item.name })
        }
      }
    }
  }

  const fresh: LogEntry[] = []
  let skipped = 0
  for (const f of files) {
    if (liveSessions.has(f.session)) {
      skipped++
      continue
    }
    fresh.push(...entriesFromTranscript(await readWhole($, f.path), pricing!, seen))
  }
  fresh.sort((a, b) => a.ts.localeCompare(b.ts))
  // Par paquets, pour garder des écritures de taille raisonnable.
  for (let i = 0; i < fresh.length; i += 2000) {
    await appendLines($, fresh.slice(i, i + 2000).map(e => JSON.stringify(e)))
  }
  const usd = fresh.reduce((s, e) => s + e.cost_usd, 0)
  return (
    `Import : ${fresh.length} requête(s) ajoutée(s) depuis ${files.length - skipped} transcript(s)` +
    ` (≈ ${fmtUsd(usd)}, ${fmtTokens(fresh.reduce((s, e) => s + totalTokens(e), 0))} tokens).` +
    (skipped > 0 ? ` ${skipped} transcript(s) ignoré(s) : sessions déjà suivies en direct.` : '')
  )
}

export const register: Register = (on, options) => {
  alertTokens = Number(options.alert_tokens ?? 0)
  alertUsd = Number(options.alert_usd ?? 0)
  logPathOption = String(options.log_path ?? '').trim()

  // --- Hooks ----------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    try {
      await ensureContext($)
      await $.command.register({
        name: 'tokens',
        description: 'Consommation de tokens : jour, semaine, mois, par modèle et projet, top 5 sessions',
        argumentHint: '[import]',
      })
      showStatus($, await restore($))
    } catch (err) {
      $.ui.status(`token-meter : démarrage en erreur (${String(err).slice(0, 80)})`)
    }
    return next(e)
  })

  // Un nouveau prompt dans la conversation principale : nouvel « échange ».
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const session = await $.session.id()
      await update($, meter, prev =>
        prev.session === session ? { ...prev, lastTurnId: e.turnId, last: zeroCounters() } : prev,
      )
    }
    return next(e)
  })

  // Chaque requête au modèle : on laisse passer le flux tel quel, puis on relève
  // le `usage` de la réponse complète. Le relevé ne retarde pas la suite du tour.
  on('turn.step', async function* ($, e, next) {
    const response = yield* next(e)
    if (response.usage !== null) {
      const job = record($, e, response.usage).catch(err =>
        $.ui.status(`token-meter : relevé en erreur (${String(err).slice(0, 80)})`),
      )
      pending.add(job)
      void job.finally(() => pending.delete(job))
    }
    return response
  })

  on('command.run', { command: 'tokens' }, async ($, e) => {
    try {
      await ensureContext($)
      // Attendre les relevés et écritures en cours avant de lire le journal
      // (pour le rapport comme pour l'import, qui s'appuie sur les sessions déjà suivies).
      await Promise.allSettled([...pending])
      await writes
      if (e.args.trim() === 'import') return { text: await importTranscripts($) }
      return { text: buildReport(await readLog($), new Date(await $.clock.now()), logPath) }
    } catch (err) {
      return { text: `token-meter : ${String(err)}` }
    }
  })
}
