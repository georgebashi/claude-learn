// A port of Hermes Agent's background review (agent/background_review.py,
// agent/turn_finalizer.py, tools/skill_manager_*.py, agent/curator.py).
// Copyright (c) 2025 Nous Research, MIT License (see LICENSE).
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Counters } from '../types'
import { COMBINED_REVIEW_PROMPT, MEMORY_REVIEW_PROMPT, SKILL_REVIEW_PROMPT } from './prompts'

// Hermes' defaults.
const SKILL_NUDGE_INTERVAL = 10 // model requests
const MEMORY_NUDGE_INTERVAL = 10 // user turns
const REVIEW_MAX_ITERATIONS = 16
const REVIEW_MAX_INPUT_TOKENS_CAP = 600_000
const REVIEW_INPUT_CONTEXT_FRACTION = 0.75
const MAX_DESCRIPTION = 1024
const MAX_SKILL_CHARS = 100_000
const MAX_FILE_BYTES = 1_048_576
const DAY = 86_400_000
const CURATOR_INTERVAL = 7 * DAY
const STALE_AFTER = 14 * DAY
const ARCHIVE_AFTER = 30 * DAY

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SUPPORT = /^(references|templates|scripts|assets)\/[^/].*$/
const READ_ONLY = new Set(['skills_list', 'skill_view', 'Read', 'Grep', 'Glob'])

type Row = {
  created_by?: 'agent' | null
  created_at?: string
  last_viewed_at?: string
  last_patched_at?: string
  patch_count?: number
  pinned?: boolean
  locked?: boolean
  state?: 'active' | 'stale' | 'archived'
}
type Sidecar = { skills: Record<string, Row>; curator: { last_run_at?: string; paused?: boolean } }
type Snap = { path: string; sha256: string }
type Entry = { id: string; at: string; actor: string; action: string; skill: string; before: Snap[]; after: Snap[]; note?: string }
type Op = {
  action?: string; name?: string; content?: string; old_string?: string; new_string?: string
  replace_all?: boolean; file_path?: string; file_content?: string
}
type Paths = { config: string; skills: string; state: string; claudeJson: string }

const counters = atom({ plugin: 'learn', key: 'counters' } as const, { iters: 0, turns: 0 } as Counters, { shape: 'counters-1' })
const forkId = atom({ plugin: 'learn', key: 'fork' } as const, null as string | null, { shape: 'fork-1' })

// One review's own bookkeeping; a reload drops it with the marks, which only makes the guards stricter.
let spawning: Promise<unknown> | undefined
const reviews = new Set<string>() // every fork of ours, so a stopped one's last events still count as its own
let interactive = false
let reviewsMemory = false
let marks = new Set<string>()
let actions: string[] = []
let inputTokens = 0
let inputBudget = 120_000

const now = () => new Date().toISOString()
const text = (o: unknown) => ({ result: JSON.stringify(o) })
const refusal = (error: string, extra: object = {}) => ({ success: false, error, ...extra })
const message = (x: unknown) => (x instanceof Error ? x.message : String(x))

async function paths($: EngineInterface): Promise<Paths> {
  const home = (await $.env.get('HOME')) ?? ''
  const own = (await $.env.get('LEARN_CONFIG_DIR')) || (await $.env.get('CLAUDE_CONFIG_DIR'))
  const config = own || `${home}/.claude`
  return { config, skills: `${config}/skills`, state: `${config}/learn`, claudeJson: own ? `${own}/.claude.json` : `${home}/.claude.json` }
}

async function real($: EngineInterface, path: string): Promise<string | undefined> {
  return (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
}

// --- sidecar (what skillUsage lacks) and ledger ---

async function loadSidecar($: EngineInterface): Promise<Sidecar> {
  const { state } = await paths($)
  if (!(await $.fs.exists(`${state}/usage.json`))) return { skills: {}, curator: {} }
  const raw = JSON.parse(await $.fs.read(`${state}/usage.json`)) as Partial<Sidecar>
  return { skills: raw.skills ?? {}, curator: raw.curator ?? {} }
}

async function editSidecar($: EngineInterface, change: (s: Sidecar) => void): Promise<void> {
  const { state } = await paths($)
  const file = `${state}/usage.json`
  for (let i = 0; i < 8; i++) {
    const version = (await $.fs.stat(file).catch(() => undefined))?.version ?? 0
    const sidecar = await loadSidecar($)
    change(sidecar)
    if ((await $.fs.write(file, JSON.stringify(sidecar, null, 2) + '\n', { ifVersion: version })).isSet) return
  }
  throw new Error('usage.json stayed busy')
}

async function digest(data: string): Promise<string> {
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return [...new Uint8Array(sum)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function storeBlob($: EngineInterface, data: string): Promise<string> {
  const { state } = await paths($)
  const sha = await digest(data)
  if (!(await $.fs.exists(`${state}/blobs/${sha}`))) await $.fs.write(`${state}/blobs/${sha}`, data)
  return sha
}

async function snapshot($: EngineInterface, files: Map<string, string | null>): Promise<Snap[]> {
  const out: Snap[] = []
  for (const [path, body] of files) if (body !== null) out.push({ path, sha256: await storeBlob($, body) })
  return out
}

// One file an entry, so two sessions never rewrite each other's rows.
async function appendLedger($: EngineInterface, entry: Omit<Entry, 'id' | 'at'>): Promise<string> {
  const { state } = await paths($)
  const at = now()
  const id = `${at.replace(/[-:.TZ]/g, '')}-${crypto.randomUUID().slice(0, 6)}`
  await $.fs.write(`${state}/ledger/${id}.json`, JSON.stringify({ id, at, ...entry }, null, 2))
  return id
}

async function readLedger($: EngineInterface): Promise<Entry[]> {
  const { state } = await paths($)
  const names = (await $.fs.list(`${state}/ledger`).catch(() => [])).map(f => f.name).filter(n => n.endsWith('.json')).sort()
  return Promise.all(names.slice(-20).map(async n => JSON.parse(await $.fs.read(`${state}/ledger/${n}`)) as Entry))
}

// Writes every file or puts back what stood there.
async function commit($: EngineInterface, before: Map<string, string | null>, after: Map<string, string | null>): Promise<void> {
  const done: string[] = []
  try {
    for (const [path, body] of after) {
      done.push(path)
      if (body !== null) await $.fs.write(path, body)
      else if (await $.fs.exists(path)) await $.fs.remove(path)
    }
  } catch (x) {
    for (const path of done) {
      const old = before.get(path) ?? null
      if (old !== null) await $.fs.write(path, old)
      else if (await $.fs.exists(path)) await $.fs.remove(path)
    }
    throw x
  }
}

async function rollback($: EngineInterface, id: string): Promise<string> {
  const { state } = await paths($)
  if (!/^[0-9]+-[0-9a-f]+$/.test(id)) return `No ledger entry '${id}'.`
  const file = `${state}/ledger/${id}.json`
  if (!(await $.fs.exists(file))) return `No ledger entry '${id}'.`
  const entry = JSON.parse(await $.fs.read(file)) as Entry
  const target = new Map<string, string | null>()
  for (const s of entry.after) target.set(s.path, null)
  for (const s of entry.before) {
    const body = await $.fs.read(`${state}/blobs/${s.sha256}`).catch(() => undefined)
    if (body === undefined || (await digest(body)) !== s.sha256) return `Missing or corrupt blob for ${s.path}; nothing was changed.`
    target.set(s.path, body)
  }
  const current = new Map<string, string | null>()
  for (const path of target.keys()) current.set(path, (await $.fs.exists(path)) ? await $.fs.read(path) : null)
  const safety = await appendLedger($, {
    actor: 'user', action: 'rollback', skill: entry.skill, note: `of ${id}`,
    before: await snapshot($, current), after: await snapshot($, target),
  })
  await commit($, current, target)
  await editSidecar($, s => {
    const row = s.skills[entry.skill]
    if (row && entry.action === 'archive') { row.state = 'active'; row.last_patched_at = now() }
  })
  return `Rolled back ${entry.action} of '${entry.skill}'. Undo with /learn rollback ${safety}`
}

// --- skills on disk ---

async function roots($: EngineInterface): Promise<string[]> {
  return [(await paths($)).skills, `${await $.session.cwd()}/.claude/skills`]
}

async function findSkill($: EngineInterface, name: string): Promise<string | undefined> {
  if (!NAME.test(name)) return undefined
  for (const root of await roots($)) if (await $.fs.exists(`${root}/${name}/SKILL.md`)) return `${root}/${name}`
  return undefined
}

function frontmatter(body: string): { name?: string; description?: string; error?: string } {
  const src = body.replace(/^\uFEFF/, '')
  if (!src.trim()) return { error: 'Content cannot be empty.' }
  if (!src.startsWith('---')) return { error: 'SKILL.md must start with YAML frontmatter (---). See existing skills for format.' }
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(src)
  if (!m) return { error: "SKILL.md frontmatter is not closed. Ensure you have a closing '---' line." }
  const field = (key: string): string | undefined => {
    const f = new RegExp(`^${key}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(m[1] ?? '')
    if (!f) return undefined
    return (f[1] ?? '').replace(/^[>|][+-]?\s*/, '').replace(/\s*\r?\n\s+/g, ' ').trim().replace(/^(["'])([\s\S]*)\1$/, '$2')
  }
  const name = field('name')
  const description = field('description')
  if (!name) return { error: "Frontmatter must include 'name' field." }
  if (!description) return { error: "Frontmatter must include 'description' field." }
  if (!(m[2] ?? '').trim()) return { error: 'SKILL.md must have content after the frontmatter (instructions, procedures, etc.).' }
  return { name, description }
}

async function skillFiles($: EngineInterface, dir: string, sub = '', depth = 0): Promise<string[]> {
  if (depth > 6) return []
  const out: string[] = []
  for (const f of await $.fs.list(sub ? `${dir}/${sub}` : dir)) {
    const rel = sub ? `${sub}/${f.name}` : f.name
    if (f.kind === 'file') out.push(rel)
    else if (f.kind === 'dir' && f.name !== '.git' && f.name !== 'node_modules') out.push(...(await skillFiles($, dir, rel, depth + 1)))
  }
  return out
}

async function skillsList($: EngineInterface): Promise<object> {
  const skills: object[] = []
  const seen = new Set<string>()
  for (const root of await roots($)) {
    for (const f of await $.fs.list(root).catch(() => [])) {
      if (seen.has(f.name) || !(await $.fs.exists(`${root}/${f.name}/SKILL.md`))) continue
      seen.add(f.name)
      skills.push({ name: f.name, description: frontmatter(await $.fs.read(`${root}/${f.name}/SKILL.md`)).description ?? '' })
    }
  }
  return { success: true, skills, count: skills.length }
}

async function skillView($: EngineInterface, name: string, filePath: string | undefined, isReview: boolean): Promise<object> {
  const dir = await findSkill($, name)
  if (!dir) return refusal(`Skill '${name}' not found among your user and project skills. Use skills_list. Plugin and built-in skills are read-only.`)
  if (filePath && (!SUPPORT.test(filePath) || filePath.split('/').includes('..'))) return refusal("file_path must be under references/, templates/, scripts/ or assets/, with no '..'.")
  const path = `${dir}/${filePath ?? 'SKILL.md'}`
  if (!(await $.fs.exists(path))) return refusal(`File not found: ${filePath}`, { linked_files: await skillFiles($, dir) })
  const content = await $.fs.read(path)
  if (isReview) marks.add((await real($, path)) ?? path)
  await editSidecar($, s => { (s.skills[name] ??= {}).last_viewed_at = now() }).catch(() => undefined)
  return filePath
    ? { success: true, name, file_path: filePath, content }
    : { success: true, name, path: dir, content, linked_files: (await skillFiles($, dir)).filter(f => f !== 'SKILL.md') }
}

// The batch runs against an overlay and touches the disk only once every op holds.
async function skillManage($: EngineInterface, ops: Op[], isReview: boolean): Promise<object> {
  if (!Array.isArray(ops) || ops.length === 0) return refusal('operations must be a non-empty array.')
  const { skills } = await paths($)
  const sidecar = await loadSidecar($)
  const before = new Map<string, string | null>()
  const after = new Map<string, string | null>()
  const dirs = new Map<string, string>()
  const results: { action: string; name: string; file_path?: string; message: string }[] = []

  for (const op of ops) {
    const name = op.name ?? ''
    const action = op.action ?? ''
    const fail = (why: string, extra: object = {}) => refusal(`${action || 'op'} '${name}': ${why} No operation was applied.`, extra)
    if (!NAME.test(name)) return fail('name must be lowercase letters, digits, hyphens or underscores, max 64 chars.')
    if (action === 'delete') return fail('deleting skills is not available here. The curator archives unused agent-created skills.')
    let dir = dirs.get(name) ?? (await findSkill($, name))
    if (action === 'create') {
      if (dir) return fail('a skill with this name already exists; patch it instead.')
      if (await $.fs.exists(`${skills}/${name}`)) return fail('a file or folder with this name already exists.')
      dir = `${skills}/${name}`
    }
    if (!dir) return fail('not found among your user and project skills. Plugin, built-in and synced skills are read-only.')
    if (sidecar.skills[name]?.locked) return fail('the user locked this skill. Do not retry or recreate it; put the suggested change in your summary.', { _locked: true })
    dirs.set(name, dir)

    const rel = action === 'create' ? 'SKILL.md' : op.file_path || 'SKILL.md'
    if (rel !== 'SKILL.md' && (!SUPPORT.test(rel) || rel.split('/').includes('..'))) return fail("file_path must be under references/, templates/, scripts/ or assets/, with no '..'.")
    if ((action === 'write_file' || action === 'remove_file') && rel === 'SKILL.md') return fail('this action is for supporting files; use patch for SKILL.md.')
    const path = `${dir}/${rel}`
    const realDir = await real($, dir)
    const realPath = await real($, path)
    if (realPath && realDir && !realPath.startsWith(`${realDir}/`)) return fail(`${rel} is a link that leads outside the skill.`)
    if (!before.has(path)) before.set(path, (await $.fs.exists(path)) ? await $.fs.read(path) : null)
    const old = after.has(path) ? after.get(path)! : before.get(path)!
    if (old !== null && !after.has(path) && isReview && !marks.has(realPath ?? path)) {
      return fail(`the current ${rel} content has not been loaded in this review turn. Call skill_view(name) for SKILL.md, or skill_view(name, file_path=...) for a supporting file, then retry the write using the content just returned.`, { _read_before_write_required: true })
    }

    let body: string | null
    if (action === 'create') body = op.content ?? ''
    else if (action === 'patch' && op.content !== undefined && op.old_string === undefined) {
      if (rel !== 'SKILL.md') return fail('content rewrites SKILL.md only; use write_file for a supporting file.')
      body = op.content
    } else if (action === 'patch') {
      if (old === null) return fail(`file not found: ${rel}.`)
      if (!op.old_string) return fail('patch needs old_string.')
      if (op.new_string === undefined) return fail('patch needs new_string (empty deletes the match).')
      const count = old.split(op.old_string).length - 1
      if (count === 0) return fail('old_string was not found.', { file_preview: old.slice(0, 500) })
      if (count > 1 && !op.replace_all) return fail(`old_string matches ${count} times; add context or set replace_all.`)
      body = old.split(op.old_string).join(op.new_string)
    } else if (action === 'write_file') {
      if (op.file_content === undefined) return fail('write_file needs file_content.')
      body = op.file_content
      if (new TextEncoder().encode(body).length > MAX_FILE_BYTES) return fail('file content is over 1 MiB.')
    } else if (action === 'remove_file') {
      if (old === null) return fail(`file not found: ${rel}.`)
      body = null
    } else return fail('unknown action; use create, patch, write_file or remove_file.')

    if (rel === 'SKILL.md' && body !== null) {
      const meta = frontmatter(body)
      if (meta.error) return fail(meta.error)
      if (body.length > MAX_SKILL_CHARS) return fail(`SKILL.md is over ${MAX_SKILL_CHARS} characters; move depth into references/.`)
      if (meta.description!.length > MAX_DESCRIPTION && meta.description !== frontmatter(old ?? '').description) return fail(`description is over ${MAX_DESCRIPTION} characters.`)
    }
    after.set(path, body)
    const verb = { create: 'created', patch: 'patched', write_file: 'written', remove_file: 'removed' }[action]
    results.push({ action, name, ...(rel === 'SKILL.md' ? {} : { file_path: rel }), message: `Skill '${name}' ${verb}${rel === 'SKILL.md' ? '' : ` (${rel})`}` })
  }

  for (const [path, body] of before) {
    const disk = (await $.fs.exists(path)) ? await $.fs.read(path) : null
    if (disk !== body) return refusal(`${path} changed while this ran. Read it again and retry. No operation was applied.`)
  }
  const ids: string[] = []
  for (const [name, dir] of dirs) {
    const mine = (m: Map<string, string | null>) => new Map([...m].filter(([p]) => p.startsWith(`${dir}/`)))
    ids.push(await appendLedger($, {
      actor: isReview ? 'review' : 'agent', action: results.filter(r => r.name === name).map(r => r.action).join('+'), skill: name,
      before: await snapshot($, mine(before)), after: await snapshot($, mine(after)),
    }))
  }
  await commit($, before, after)
  await editSidecar($, s => {
    for (const r of results) {
      const row = (s.skills[r.name] ??= {})
      if (r.action === 'create') s.skills[r.name] = { created_by: isReview ? 'agent' : null, created_at: now(), state: 'active' }
      else { row.last_patched_at = now(); row.patch_count = (row.patch_count ?? 0) + 1 }
    }
  })
  if (isReview) actions.push(...results.map(r => r.message))
  return { success: true, operations_applied: results.length, results, ledger: ids }
}

// --- curator: the deterministic pass; Hermes ships its LLM consolidation off by default ---

async function curate($: EngineInterface, isDryRun: boolean): Promise<string> {
  const { claudeJson, skills, state } = await paths($)
  let usage: Record<string, { lastUsedAt?: unknown }>
  try {
    usage = JSON.parse(await $.fs.read(claudeJson)).skillUsage
    if (!usage || typeof usage !== 'object' || !Object.values(usage).some(u => typeof u?.lastUsedAt === 'number')) throw new Error('no usable skillUsage')
  } catch (x) {
    return `Curator did nothing: could not read skillUsage from ${claudeJson} (${message(x)}).`
  }
  const sidecar = await loadSidecar($)
  const time = (iso?: string) => (iso ? Date.parse(iso) : 0) || 0
  const lines: string[] = []
  for (const [name, row] of Object.entries(sidecar.skills)) {
    if (row.created_by !== 'agent' || row.pinned || row.locked || row.state === 'archived') continue
    const dir = `${skills}/${name}`
    if (!NAME.test(name) || !(await $.fs.exists(`${dir}/SKILL.md`))) continue
    const used = usage[name]?.lastUsedAt
    if (used !== undefined && typeof used !== 'number') continue
    const anchor = Math.max(used ?? 0, time(row.last_viewed_at), time(row.last_patched_at)) || time(row.created_at)
    if (!anchor) continue
    const age = Date.now() - anchor
    const next = age >= ARCHIVE_AFTER ? 'archived' : age >= STALE_AFTER ? 'stale' : 'active'
    if (next === (row.state ?? 'active')) continue
    lines.push(`${name}: ${row.state ?? 'active'} -> ${next} (${Math.floor(age / DAY)} days idle)`)
    if (isDryRun) continue
    if (next === 'archived') {
      if ((await $.fs.stat(dir)).isLink) { lines.push(`${name}: left in place, it is a link`); continue }
      const files = new Map<string, string | null>()
      for (const rel of await skillFiles($, dir)) files.set(`${dir}/${rel}`, await $.fs.read(`${dir}/${rel}`))
      const id = await appendLedger($, { actor: 'curator', action: 'archive', skill: name, before: await snapshot($, files), after: [] })
      const moved = await $.process.run(['mkdir', '-p', `${state}/archive`])
      const kept = moved.exitCode === 0 ? await $.process.run(['mv', dir, `${state}/archive/${name}-${id}`]) : moved
      if (kept.exitCode !== 0) { lines.push(`${name}: could not be archived, left in place`); continue }
      lines.push(`${name}: restore with /learn rollback ${id}`)
    }
    await editSidecar($, s => { (s.skills[name] ??= {}).state = next })
  }
  return lines.length ? lines.join('\n') : 'Curator: nothing to change.'
}

async function maybeCurate($: EngineInterface): Promise<void> {
  const { curator } = await loadSidecar($)
  if (curator.paused) return
  const last = curator.last_run_at ? Date.parse(curator.last_run_at) : 0
  if (last && Date.now() - last < CURATOR_INTERVAL) return
  await editSidecar($, s => { s.curator.last_run_at = now() })
  if (!last) return // the first sight seeds the clock and defers one interval
  const report = await curate($, false)
  if (!report.startsWith('Curator:')) $.ui.log(`🧹 Skill curator\n${report}`)
}

// --- the review fork ---

async function spawnReview($: EngineInterface, memory: boolean, skills: boolean, focus = ''): Promise<string | undefined> {
  if (spawning || (await read($, forkId))) return 'a review is already running'
  let prompt = memory && skills ? COMBINED_REVIEW_PROMPT : memory ? MEMORY_REVIEW_PROMPT : SKILL_REVIEW_PROMPT
  if (focus) prompt += `\n\nThe user explicitly requested this review with the following focus — prioritize it over the general instructions above:\n${focus}`
  prompt += `\n\nYou can only call ${memory ? 'memory and skill ' : 'skill '}management tools. Other tools will be denied at runtime — do not attempt them.`
  reviewsMemory = memory
  marks = new Set()
  actions = []
  inputTokens = 0
  const { window } = (await $.session.usage()).context
  inputBudget = window > 0 ? Math.min(REVIEW_MAX_INPUT_TOKENS_CAP, Math.floor(window * REVIEW_INPUT_CONTEXT_FRACTION)) : 120_000
  const start = async () => {
    const started = await $.agent.spawn({ subagentType: 'fork', description: 'Self-improvement review', prompt })
    if (started.agentId) {
      reviews.add(started.agentId)
      await update($, forkId, () => started.agentId ?? null)
    }
    return started.deny
  }
  const run = start()
  spawning = run
  try {
    return await run
  } finally {
    spawning = undefined
  }
}

async function isReviewLoop($: EngineInterface, agentId: string | undefined): Promise<boolean> {
  if (agentId === undefined) return false
  await spawning?.catch(() => undefined) // its first call can beat the spawn's answer
  return reviews.has(agentId) || (await read($, forkId)) === agentId
}

async function stopReview($: EngineInterface): Promise<void> {
  await spawning?.catch(() => undefined)
  const id = await read($, forkId)
  if (!id) return
  reviews.add(id)
  await $.tool.call({ tool: 'TaskStop', task_id: id }).catch(() => undefined)
  await update($, forkId, now => (now === id ? null : now))
}

async function isMemoryFile($: EngineInterface, path: unknown): Promise<boolean> {
  if (typeof path !== 'string' || path.split('/').includes('..') || !path.endsWith('.md')) return false
  const transcript = (await $.session.info()).transcriptPath
  const cut = transcript.lastIndexOf('/projects/')
  if (cut < 0) return false
  const dir = transcript.slice(0, cut + '/projects/'.length)
  if (!path.startsWith(dir)) return false
  const [project, folder, ...rest] = path.slice(dir.length).split('/')
  if (folder !== 'memory' || rest.length !== 1) return false
  // A worktree shares its repository's folder, so accept the transcript's project or one it extends.
  const own = transcript.slice(dir.length).split('/')[0] ?? ''
  if (!project || !(own === project || own.startsWith(`${project}-`))) return false
  const link = await $.fs.stat(path).catch(() => undefined)
  return !link?.isLink
}

const USAGE = '/learn status | ledger | rollback <id> | lock|unlock|pin|unpin|adopt|disown <skill> | curator run|dry-run|pause|resume'

async function learnCommand($: EngineInterface, args: string): Promise<string> {
  const [verb = 'status', arg = ''] = args.trim().split(/\s+/)
  if (verb === 'status' || verb === '') {
    const c = await read($, counters)
    const s = await loadSidecar($)
    const own = Object.entries(s.skills).filter(([, r]) => r.created_by === 'agent').map(([n, r]) => `${n} (${r.state ?? 'active'})`)
    return `Skill review: ${c.iters}/${SKILL_NUDGE_INTERVAL} model requests. Memory review: ${c.turns}/${MEMORY_NUDGE_INTERVAL} turns.\nReview running: ${(await read($, forkId)) ? 'yes' : 'no'}. Agent-created skills: ${own.join(', ') || 'none'}.\nCurator: ${s.curator.paused ? 'paused' : 'on'}, last run ${s.curator.last_run_at ?? 'never'}.\n${USAGE}`
  }
  if (verb === 'ledger') return (await readLedger($)).reverse().map(e => `${e.id}  ${e.actor} ${e.action} ${e.skill}${e.note ? ` ${e.note}` : ''}`).join('\n') || 'The ledger is empty.'
  if (verb === 'rollback') return rollback($, arg)
  if (verb === 'curator') {
    if (arg === 'run' || arg === 'dry-run') return curate($, arg === 'dry-run')
    if (arg !== 'pause' && arg !== 'resume') return USAGE
    await editSidecar($, s => { s.curator.paused = arg === 'pause' })
    return `Curator ${arg}d.`
  }
  const edits: Record<string, (r: Row) => void> = {
    lock: r => { r.locked = true }, unlock: r => { r.locked = false },
    pin: r => { r.pinned = true }, unpin: r => { r.pinned = false },
    adopt: r => { r.created_by = 'agent'; r.created_at ??= now(); r.last_viewed_at = now() }, disown: r => { r.created_by = null },
  }
  const edit = edits[verb]
  if (!edit) return USAGE
  if (!(await findSkill($, arg))) return `No user or project skill named '${arg}'.`
  await editSidecar($, s => edit((s.skills[arg] ??= {})))
  return `${verb}: ${arg}`
}

const op = (action: string, properties: object, required: string[]) => ({
  type: 'object', additionalProperties: false,
  properties: { name: { type: 'string' }, action: { type: 'string', enum: [action] }, ...properties },
  required: ['name', 'action', ...required],
})
const str = (description: string) => ({ type: 'string', description })
const FILE = str("Path relative to the skill's own directory, e.g. 'references/api.md'; first segment references/, templates/, scripts/ or assets/.")

const TOOLS = [
  {
    name: 'skills_list', mcp: false, isReadOnly: true as const, isConcurrencySafe: true as const,
    description: 'List the user and project skills that skill_manage can edit (name + description). For maintaining skills; to use one, call the Skill tool.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'skill_view', mcp: false, isReadOnly: true as const, isConcurrencySafe: true as const,
    description: "Load a skill's SKILL.md, or one of its linked files, in order to edit it. The first call returns SKILL.md plus 'linked_files'; call again with file_path to read one. To use a skill, call the Skill tool.",
    inputSchema: { type: 'object', properties: { name: str('The skill name (see skills_list).'), file_path: str('Optional: a linked file within the skill. Omit for SKILL.md.') }, required: ['name'] },
  },
  {
    name: 'skill_manage', mcp: false,
    description: "Create or update skills: your procedural memory for recurring tasks. The operations apply atomically: any failure leaves every skill untouched. Ops: create, patch (targeted old_string/new_string fix, preferred), write_file/remove_file (supporting files). Description: 'Use when <trigger>. <behavior>.' Write lessons, not logs: imperative rule + why, no PR numbers/dates/incident narration, one rule per lesson, references/ named by topic (extend before adding).",
    inputSchema: {
      type: 'object', required: ['operations'],
      properties: { operations: { type: 'array', description: 'Ordered ops (a single edit is a list of one); each names its target skill.', items: { anyOf: [
        op('create', { content: str('Full SKILL.md text (YAML frontmatter + markdown body).') }, ['content']),
        op('patch', { old_string: str('Exact text to find.'), new_string: str('Replacement; empty string deletes the match.'), replace_all: { type: 'boolean' }, file_path: FILE }, ['old_string', 'new_string']),
        op('patch', { content: str('Full SKILL.md rewrite (last resort; read it with skill_view first).') }, ['content']),
        op('write_file', { file_path: FILE, file_content: str('Full text of the supporting file.') }, ['file_path', 'file_content']),
        op('remove_file', { file_path: FILE }, ['file_path']),
      ] } } },
    },
  },
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    await $.command.register({ name: 'refine', description: 'Review this conversation now and save lessons to memory/skills', argumentHint: '[focus instructions]' })
    await $.command.register({ name: 'learn', description: 'Self-improvement loop: status, ledger, rollback, lock, curator', argumentHint: '[status|ledger|rollback|lock|pin|adopt|curator]' })
    if (interactive) void maybeCurate($).catch(x => $.ui.log(`learn: curator failed: ${message(x)}`, { to: 'debug' }))
    return next(e)
  })

  on('command.run', { command: 'refine' }, async ($, e) => {
    const why = await spawnReview($, true, true, e.args.trim())
    return { text: why ? `No review started: ${why}.` : 'Reviewing this conversation in the background.' }
  })
  on('command.run', { command: 'learn' }, async ($, e) => ({ text: await learnCommand($, e.args).catch(x => `Failed: ${message(x)}`) }))

  on('tool.list', async ($, e, next) => {
    const listed = await next(e)
    return listed.value ? { value: [...listed.value, ...TOOLS] } : listed
  })

  on('tool.run', async ($, e, next) => {
    const input = e as unknown as { tool: string; agentId?: string; name?: string; file_path?: string; operations?: Op[] }
    if (!TOOLS.some(t => t.name === input.tool)) return next(e)
    const isReview = await isReviewLoop($, input.agentId)
    try {
      if (input.tool === 'skills_list') return text(await skillsList($))
      if (input.tool === 'skill_view') return text(await skillView($, input.name ?? '', input.file_path, isReview))
      return text(await skillManage($, input.operations ?? [], isReview))
    } catch (x) {
      return text(refusal(message(x)))
    }
  })

  on('tool.call', async ($, e, next) => {
    const input = e as unknown as { tool: string; agentId?: string; file_path?: string }
    const isWrite = input.tool === 'Write' || input.tool === 'Edit'
    if (await isReviewLoop($, input.agentId)) {
      const isMemory = reviewsMemory && isWrite && (await isMemoryFile($, input.file_path))
      if (!READ_ONLY.has(input.tool) && input.tool !== 'skill_manage' && !isMemory) {
        return { deny: `Background review denied non-whitelisted tool: ${input.tool}. Allowed here: skill_view/skills_list/Read/Grep/Glob to read, skill_manage to change skills${reviewsMemory ? ', and Write/Edit on files in the memory directory' : ''}. Do not retry ${input.tool}.` }
      }
      const ran = await next(e)
      const isDone = ran.deny === undefined && ran.isError !== true
      if (isDone && isMemory) actions.push('Memory updated')
      if (isDone && input.tool === 'Read' && input.file_path) marks.add((await real($, input.file_path)) ?? input.file_path)
      return ran
    }
    if (input.agentId === undefined) {
      if (input.tool === 'skill_manage') await update($, counters, c => ({ ...c, iters: 0 }))
      else if (isWrite && (await isMemoryFile($, input.file_path))) await update($, counters, c => ({ ...c, turns: 0 }))
    }
    return next(e)
  }).catch(async ($, e, next) => {
    // Fail closed for agents, whose loop could be the review's; the person's own turn goes on.
    if (next.called || (e as { agentId?: string }).agentId === undefined) return next(e)
    return { deny: "learn: the review guard failed, so this agent's call was refused." }
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await stopReview($)
      await update($, counters, c => ({ ...c, turns: c.turns + 1 }))
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) await update($, counters, c => ({ ...c, iters: c.iters + 1 }))
    else if (await isReviewLoop($, e.agentId)) {
      if (e.index >= REVIEW_MAX_ITERATIONS || inputTokens >= inputBudget) await stopReview($)
      const step = yield* next(e)
      inputTokens += step.usage?.input_tokens ?? 0
      return step
    }
    return yield* next(e)
  })

  on('agent.report', async ($, e, next) => ((await isReviewLoop($, e.agentId)) ? { consumed: 'background review' } : next(e)))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) {
      if (await isReviewLoop($, e.agentId)) {
        if (actions.length) $.ui.log(`💾 Self-improvement review: ${[...new Set(actions)].join(' · ')}`)
        actions = []
        await update($, forkId, id => (id === e.agentId ? null : id))
      }
      return done
    }
    const c = await read($, counters)
    const isSkillsDue = c.iters >= SKILL_NUDGE_INTERVAL
    const isMemoryDue = c.turns >= MEMORY_NUDGE_INTERVAL
    if (e.isAborted || !(isSkillsDue || isMemoryDue)) return done
    await update($, counters, x => ({ iters: isSkillsDue ? 0 : x.iters, turns: isMemoryDue ? 0 : x.turns }))
    // A one-shot run exits under the review, so Hermes skips it there too.
    const isOn = interactive || (await $.env.get('LEARN_HEADLESS')) === '1'
    if (isOn && e.reason === 'answer' && e.answer) {
      const why = await spawnReview($, isMemoryDue, isSkillsDue)
      if (why) $.ui.log(`learn: no review: ${why}`, { to: 'debug' })
    }
    return done
  })
}
