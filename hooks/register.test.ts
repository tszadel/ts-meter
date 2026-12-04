// Tests de token-meter : `claude plugin test <dossier du mod>`.
// Les hooks posés ici avec `on` tiennent le rôle du moteur (disque, horloge…).

import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { buildReport, entriesFromTranscript, parseLog } from './log'
import { costOf, findPrice } from './pricing'
import type { PricingConfig } from './pricing'

/** Égalité à 1e-9 près (les coûts sont des flottants). */
function near(actual: number, expected: number): void {
  expect(Math.abs(actual - expected) < 1e-9 ? expected : actual).toBe(expected)
}

// Extrait des tarifs réels (config/pricing.json, vérifiés le 2026-12-04).
const PRICING: PricingConfig = {
  fallback_model: 'claude-opus-5-5',
  models: {
    'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write_5m: 5, cache_write_1h: 8, fast: { input: 8, output: 40 } },
    'claude-opus-5': { input: 5, output: 25, cache_read: 0.5, cache_write_5m: 6.25, cache_write_1h: 10 },
    'claude-haiku-5-5': {
      input: 0.1, output: 0.5, cache_read: 0.01, cache_write_5m: 0.125, cache_write_1h: 0.2,
      long_context: { threshold_tokens: 100000, input: 0.5, output: 2.5, cache_read: 0.05, cache_write_5m: 0.625, cache_write_1h: 1 },
    },
  },
}

describe('tarifs', () => {
  test('le préfixe le plus long gagne, sans capter un modèle voisin', async () => {
    expect(findPrice(PRICING, 'claude-opus-5-5')?.key).toBe('claude-opus-5-5')
    expect(findPrice(PRICING, 'claude-opus-5')?.key).toBe('claude-opus-5')
    expect(findPrice(PRICING, 'claude-opus-5-20260101')?.key).toBe('claude-opus-5')
    expect(findPrice(PRICING, 'us.anthropic.claude-opus-5-5[1m]')?.key).toBe('claude-opus-5-5')
    expect(findPrice(PRICING, 'gpt-x')?.isFallback).toBe(true)
  })

  test('coût : cache 1 h et 5 min séparés', async () => {
    const c = costOf(PRICING, 'claude-opus-5-5', {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 2_000_000,
      ephemeral_1h_input_tokens: 1_000_000,
    })
    // 4 + 20 + 0.2 + 5 (5 min) + 8 (1 h)
    near(c.usd, 37.2)
  })

  test('Haiku 5.5 : tarif majoré au-delà de 100 k tokens de prompt', async () => {
    const small = costOf(PRICING, 'claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
    const big = costOf(PRICING, 'claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
    near(small.usd, 0.01)
    near(big.usd, 0.0500005)
  })
})

describe('transcripts', () => {
  test('même message id + requestId : compté une seule fois', async () => {
    const usage = { input_tokens: 2, output_tokens: 277, cache_read_input_tokens: 63486, cache_creation_input_tokens: 42438, cache_creation: { ephemeral_1h_input_tokens: 42438, ephemeral_5m_input_tokens: 0 } }
    const row = (block: string) =>
      JSON.stringify({ type: 'assistant', sessionId: 's1', cwd: '/home/me/app', timestamp: '2026-12-04T10:00:00.000Z', requestId: 'req_1', message: { id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: block }], usage } })
    const text = [row('thinking'), row('tool_use'), JSON.stringify({ type: 'user' })].join('\n')
    const seen = new Set<string>()
    const out = entriesFromTranscript(text, PRICING, seen)
    expect(out.length).toBe(1)
    expect(out[0]!.project).toBe('app')
    expect(out[0]!.dedup_key).toBe('msg_1:req_1')
    // Un second passage (réimport) n'ajoute rien.
    expect(entriesFromTranscript(text, PRICING, seen).length).toBe(0)
  })
})

describe('rapport', () => {
  test('jour, semaine, mois et top des sessions', async () => {
    const line = (session: string, ts: string, usd: number) =>
      JSON.stringify({ ts, session, project: 'app', cwd: '/app', model: 'claude-opus-5-5', agent: null, input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: usd, dedup_key: `${session}${ts}`, source: 'live' })
    const entries = parseLog([line('aaaa1111', '2026-12-04T09:00:00Z', 1), line('bbbb2222', '2026-11-20T09:00:00Z', 2)].join('\n') + '\n{tronquée')
    const text = buildReport(entries, new Date('2026-12-04T12:00:00Z'), '/tmp/log.jsonl')
    expect(text).toContain("Aujourd'hui : $1.000")
    expect(text).toContain('Ce mois-ci : $1.000')
    expect(text).toContain('1.    $1.000       30 tok  app  aaaa1111')
  })
})

describe('projets homonymes', () => {
  test('deux dossiers de même nom restent séparés dans le rapport', async () => {
    const line = (cwd: string, usd: number) =>
      JSON.stringify({ ts: '2026-12-04T09:00:00Z', session: cwd, project: 'api', cwd, model: 'claude-opus-5-5', agent: null, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: usd, dedup_key: cwd, source: 'live' })
    const text = buildReport(parseLog([line('/work/client-a/api', 1), line('/work/client-b/api', 2)].join('\n')), new Date('2026-12-04T12:00:00Z'), '/tmp/log.jsonl')
    expect(text).toContain('/work/client-a/api')
    expect(text).toContain('/work/client-b/api')
  })
})

// --- Le mod chargé : relevé en direct, statut, alerte, /tokens -------------

/** Un petit disque en mémoire derrière $.fs et $.process (pour `cat >>`). */
function fakeDisk(on: On, files: Map<string, string>): void {
  on('session.info', () => ({ value: { transcriptPath: '/home/me/.claude/projects/-app/s1.jsonl', platform: 'linux' as const, isWorkspaceRemote: false } }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/home/me/app' }))
  on('command.register', () => ({ value: { command: 'tokens' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) || e.path.endsWith('config/pricing.json') }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('pricing.json')) return { value: JSON.stringify(PRICING) }
    const bytes = new TextEncoder().encode(files.get(e.path) ?? '')
    const part = bytes.subarray(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? bytes.length))
    let bin = ''
    for (const b of part) bin += String.fromCharCode(b)
    return { value: { base64: btoa(bin) } }
  })
  on('fs.stat', (_, e) => ({
    value: { kind: 'file' as const, size: new TextEncoder().encode(files.get(e.path) ?? '').length, mtimeMs: 0, isLink: false, version: 1 },
  }))
  on('process.run', (_, e) => {
    const path = e.argv.at(-1)!
    files.set(path, (files.get(path) ?? '') + (e.init?.stdin ?? ''))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

test('chaque réponse est journalisée, comptée, et le seuil alerte une fois', { options: { alert_tokens: 1000, alert_usd: 0, log_path: '' } }, async ($, on) => {
  const files = new Map<string, string>()
  fakeDisk(on, files)
  mock.clock(on, { now: Date.parse('2026-12-04T10:00:00Z') })
  const statuses: (string | undefined)[] = []
  const toasts: string[] = []
  on('ui.status', (_, e) => { statuses.push(e.text); return { value: undefined } })
  on('ui.toast', (_, e) => { toasts.push(e.text); return { value: undefined } })

  const usage = { model: 'claude-opus-5-5', input_tokens: 100, output_tokens: 500, cache_read_input_tokens: 300, cache_creation_input_tokens: 200 }
  // Le « moteur » : la réponse de chaque requête, avec son usage.
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage }
  })

  await $.session.start({ cwd: '/home/me/app', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'salut', turnId: 't1' })
  for (const index of [0, 1]) {
    const s = $.turn.step({ turnId: 't1', index, model: 'claude-opus-5-5', messageCount: 1 })
    for await (const _ of s) void _
    await s.result
  }

  const report = await $.command.run({ command: 'tokens', args: '', origin: { kind: 'composer' }, presentation: { layout: 'main', columns: 120 } } as never)
  const log = parseLog(files.get('/home/me/.claude/token-usage.jsonl') ?? '')

  expect(log.length).toBe(2)
  expect(log[0]!.session).toBe('s1')
  expect(log[0]!.project).toBe('app')
  near(log[0]!.cost_usd, 0.01146) // (100×4 + 500×20 + 300×0.2 + 200×5) / 1e6
  expect(new Set(log.map(e => e.dedup_key)).size).toBe(2)
  expect(toasts.length).toBe(1)
  expect(statuses.at(-1)).toContain('session : 2.2k tok · $0.023')
  expect(report.text).toContain("Aujourd'hui : $0.023")
})
