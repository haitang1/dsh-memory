// dsh-memory: Codex-like persistent memory for DeepSeek Harness.
//
// Storage layout under $DSH_HOME/memories/ (default ~/.dsh/memories/):
//   memory_summary.md          distilled, versioned, bounded memory injected into every prompt
//   raw_memories.md            append-only dated entries written by the memory tools
//   rollout_summaries/<sid>.md per-session turn summaries produced by auto-summarization
//   journal.jsonl              mutation journal (add/update/delete) consumed by consolidation
//   state.json                 consolidation bookkeeping (version, journal cursor, rollout cursor)
//
// Injection: a systemPrompt.context provider re-reads memory_summary.md at every
// prompt assembly, so tool writes surface in the very next model step.
//
// Auto-summarization: on agent/turn-stopping (root agents only), the turn's new
// text is distilled with the default model into a rollout summary; when enough
// new summary blocks (or pending journal mutations) exist, the global summary
// is re-distilled (atomic write, version bump). Summarization is debounced and
// singleton per session, consolidation is singleton, and every LLM call has a
// timeout; background jobs never block a turn.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  SUMMARY_FILE,
  SUMMARY_HEADER,
  RAW_FILE,
  DEFAULT_MAX_BYTES,
  DEFAULT_CONSOLIDATE_EVERY,
  DEFAULT_CONSOLIDATE_MAX_BYTES,
  DEFAULT_KEEP_SUMMARY_VERSIONS,
  DEFAULT_RAW_ARCHIVE_MAX_BYTES,
  DEFAULT_SCOPE_MAX_BYTES,
  byteLength,
  truncateUtf8,
  truncateUtf8Markdown,
  validateMergedSummary,
  tokenizeQuery,
  makeSnippet,
  summaryVersion,
  ensureVersionLine,
  detectSecrets,
  finishError,
  findNearDuplicateGroups,
  hashText,
  redactSecrets,
  redactForStorage,
  validateContent,
  normalizeTags,
  journalToNetChanges,
  buildConsolidationInput,
  MemoryStore,
  findGitRoot,
  normalizeScopeArg,
  parseRaw,
  projectScopeKey,
  scopeFromSession,
  scopeKeyForCwd,
  serializeRaw,
  scopedStoreDir
} from './store.js'
import { buildBrowserSnapshot, renderMemoryHtml } from './browser.js'
import { installMemorySettingsWeb } from './web.js'
import { plainConfig, secretField, volatileField } from './volatile.js'

export const name = 'dsh-memory'

export { MEMORY_SETTINGS_ROUTE, memorySettingsRouteHandler } from './web.js'
import {
  AUTO_MEMORY_SKILL,
  budgetState,
  extractMessageText,
  formatCompactionSummary,
  formatSubagentResult,
  formatToolCall,
  formatToolResult,
  nextLockRetryDelay,
  nextRetryDelay,
  resolveSummarizeRoute,
  rolloutWindowState,
  summaryTargetBytes,
  summaryTargetChars,
  TOOL_DIGEST_MAX_CHARS,
  truncateToTokens
} from './automation.js'
export { AUTO_MEMORY_SKILL, estimateTokens, extractMessageText, formatCompactionSummary, formatSubagentResult, formatToolCall, formatToolResult, resolveSummarizeRoute, truncateToTokens } from './automation.js'

const MIN_TURN_BYTES = 200
const MAX_TURN_INPUT_BYTES = 40000
const DEFAULT_SUMMARIZE_DEBOUNCE_MS = 5 * 60 * 1000
const CONSOLIDATE_INTERVAL_MS = 10 * 60 * 1000
const LLM_TIMEOUT_MS = 60 * 1000
// Consolidation reads only the newest N rollout files (newest by mtime), and
// files are never deleted, so a deeper backlog is not lost — it is just not
// ingested until the window grows. The old cap of 16 silently left older
// sessions unread, so the window is now wide enough for a month of sessions and
// an overflow is reported instead of being invisible.
const MAX_ROLLOUT_FILES = 64
const DEFAULT_SUMMARY_MAX_TOKENS = 1500
const DEFAULT_CONSOLIDATE_MAX_TOKENS = 12288
const DEFAULT_LLM_RETRIES = 1
const DEFAULT_MAX_ACTIVE_SUMMARIES = 4

// Consolidation must be able to emit the whole bounded summary, so its token
// budget has a floor derived from the byte budget. Without it, a user-layer
// value inherited from an older release (consolidateMaxTokens: 3000) caps the
// merge below the size this plugin asks the model to produce, and every
// consolidation fails with 'LLM output reached max tokens' while the rest of
// the plugin still looks healthy. Larger configured values are honored; only
// sub-floor values are lifted.
const MIN_CONSOLIDATE_MAX_TOKENS = 4096
const CONSOLIDATE_BYTES_PER_TOKEN = 2
const MAX_CONSOLIDATE_MAX_TOKENS = 16384

/** Lowest safe output-token budget for a summary bounded at `maxBytes` bytes. */
function consolidateTokenFloor(maxBytes) {
  const needed = Math.ceil(maxBytes / CONSOLIDATE_BYTES_PER_TOKEN)
  return Math.min(MAX_CONSOLIDATE_MAX_TOKENS, Math.max(MIN_CONSOLIDATE_MAX_TOKENS, needed))
}

/** The memory configuration fields, as declared. See {@link Config}. */
const ConfigFields = {
  memoryDir: z.string().default(''),
  maxBytes: z.number().step(1).min(256).max(1048576).default(DEFAULT_MAX_BYTES),
  injectTokens: z.number().step(1).min(0).max(200000).default(0),
  consolidateMaxBytes: z.number().step(1).min(1024).max(1048576).default(DEFAULT_CONSOLIDATE_MAX_BYTES),
  keepSummaryVersions: z.number().step(1).min(0).max(100).default(DEFAULT_KEEP_SUMMARY_VERSIONS),
  rawArchiveMaxBytes: z.number().step(1).min(1024).max(10485760).default(DEFAULT_RAW_ARCHIVE_MAX_BYTES),
  autoSummarize: z.boolean().default(true),
  summarizeProvider: z.string().default(''),
  summarizeModel: z.string().default(''),
  summarizeDebounceMs: z.number().step(1).min(0).default(DEFAULT_SUMMARIZE_DEBOUNCE_MS),
  consolidateEvery: z.number().step(1).min(1).max(64).default(DEFAULT_CONSOLIDATE_EVERY),
  summaryMaxTokens: z.number().step(1).min(64).max(8192).default(DEFAULT_SUMMARY_MAX_TOKENS),
  consolidateMaxTokens: z.number().step(1).min(128).max(16384).default(DEFAULT_CONSOLIDATE_MAX_TOKENS),
  llmRetries: z.number().step(1).min(0).max(3).default(DEFAULT_LLM_RETRIES),
  maxActiveSummaries: z.number().step(1).min(1).max(32).default(DEFAULT_MAX_ACTIVE_SUMMARIES),
  scopedMemory: z.boolean().default(false),
  captureSubagents: z.boolean().default(true),
  scopeMaxBytes: z.number().step(1).min(0).max(1048576).default(DEFAULT_SCOPE_MAX_BYTES),
  redactSecrets: z.boolean().default(true),
  readOnlyScopes: z.array(z.string()).default([]),
  embeddingBaseURL: z.string().default(''),
  // A secret: the Host redacts it from every redacting read (its value never
  // needs to reach a settings card), and this plugin's own settings endpoint
  // redacts it too.
  embeddingApiKey: secretField(z.string().default('')),
  embeddingModel: z.string().default(''),
  seedFromAgentsMd: z.boolean().default(true)
}

/**
 * Config fields that only take effect when the plugin is re-applied: `memoryDir`
 * decides where the store is created and `seedFromAgentsMd` is consumed while
 * seeding, both at apply time. Leaving them out of the volatile set keeps a save
 * honest -- the Loader re-applies the plugin for these, while every other field is
 * committed live into the running config (see the settings wiring in `apply`).
 */
const STRUCTURAL_CONFIG_FIELDS = new Set(['memoryDir', 'seedFromAgentsMd'])

/**
 * The plugin config, with every live-editable field marked as such where the
 * schema library supports it.
 *
 * DSH 0.1.7 generates a settings form only for `meta.volatile` fields, and its
 * Loader commits such edits straight into the running config (see
 * {@link plainConfig} for the read side). The mark is feature-detected, so a
 * schema library without `Schema#volatile()` yields exactly the plain schema.
 */
export const Config = z.object(Object.fromEntries(
  Object.entries(ConfigFields).map(([key, field]) => [
    key,
    STRUCTURAL_CONFIG_FIELDS.has(key) ? field : volatileField(field)
  ])
))

function resolveConfig(config = {}) {
  const merged = { ...config }
  const maxBytes = Number.isFinite(merged.maxBytes) && merged.maxBytes > 0 ? merged.maxBytes : DEFAULT_MAX_BYTES
  const configuredConsolidateMaxTokens = Number.isFinite(merged.consolidateMaxTokens) && merged.consolidateMaxTokens > 0 ? merged.consolidateMaxTokens : DEFAULT_CONSOLIDATE_MAX_TOKENS
  const consolidateMaxTokens = Math.max(configuredConsolidateMaxTokens, consolidateTokenFloor(maxBytes))
  const configAlerts = consolidateMaxTokens === configuredConsolidateMaxTokens
    ? []
    : [{
        key: 'consolidateMaxTokens',
        configured: configuredConsolidateMaxTokens,
        effective: consolidateMaxTokens,
        reason: 'configured value is below the token budget needed to emit a maxBytes-sized summary; raise it in the Memory settings card or remove the user-layer override'
      }]
  return {
    memoryDir: typeof merged.memoryDir === 'string' ? merged.memoryDir : '',
    maxBytes,
    injectTokens: Number.isFinite(merged.injectTokens) && merged.injectTokens > 0 ? Math.trunc(merged.injectTokens) : 0,
    consolidateMaxBytes: Number.isFinite(merged.consolidateMaxBytes) && merged.consolidateMaxBytes > 0 ? merged.consolidateMaxBytes : DEFAULT_CONSOLIDATE_MAX_BYTES,
    keepSummaryVersions: Number.isFinite(merged.keepSummaryVersions) && merged.keepSummaryVersions >= 0 ? merged.keepSummaryVersions : DEFAULT_KEEP_SUMMARY_VERSIONS,
    rawArchiveMaxBytes: Number.isFinite(merged.rawArchiveMaxBytes) && merged.rawArchiveMaxBytes > 0 ? merged.rawArchiveMaxBytes : DEFAULT_RAW_ARCHIVE_MAX_BYTES,
    autoSummarize: merged.autoSummarize !== false,
    summarizeProvider: typeof merged.summarizeProvider === 'string' ? merged.summarizeProvider : '',
    summarizeModel: typeof merged.summarizeModel === 'string' ? merged.summarizeModel : '',
    summarizeDebounceMs: Number.isInteger(merged.summarizeDebounceMs) && merged.summarizeDebounceMs >= 0 ? merged.summarizeDebounceMs : DEFAULT_SUMMARIZE_DEBOUNCE_MS,
    consolidateEvery: Number.isFinite(merged.consolidateEvery) && merged.consolidateEvery > 0 ? merged.consolidateEvery : DEFAULT_CONSOLIDATE_EVERY,
    summaryMaxTokens: Number.isFinite(merged.summaryMaxTokens) && merged.summaryMaxTokens > 0 ? merged.summaryMaxTokens : DEFAULT_SUMMARY_MAX_TOKENS,
    consolidateMaxTokens,
    llmRetries: Number.isFinite(merged.llmRetries) && merged.llmRetries >= 0 ? merged.llmRetries : DEFAULT_LLM_RETRIES,
    maxActiveSummaries: Number.isFinite(merged.maxActiveSummaries) && merged.maxActiveSummaries > 0 ? merged.maxActiveSummaries : DEFAULT_MAX_ACTIVE_SUMMARIES,
    scopedMemory: merged.scopedMemory === true,
    captureSubagents: merged.captureSubagents !== false,
    scopeMaxBytes: Number.isFinite(merged.scopeMaxBytes) && merged.scopeMaxBytes >= 0 ? merged.scopeMaxBytes : DEFAULT_SCOPE_MAX_BYTES,
    redactSecrets: merged.redactSecrets !== false,
    readOnlyScopes: Array.isArray(merged.readOnlyScopes) ? merged.readOnlyScopes.filter((item) => typeof item === 'string').map((item) => item.trim().toLowerCase()).filter(Boolean) : [],
    embeddingBaseURL: typeof merged.embeddingBaseURL === 'string' ? merged.embeddingBaseURL.trim() : '',
    embeddingApiKey: typeof merged.embeddingApiKey === 'string' ? merged.embeddingApiKey.trim() : '',
    embeddingModel: typeof merged.embeddingModel === 'string' ? merged.embeddingModel.trim() : '',
    seedFromAgentsMd: merged.seedFromAgentsMd !== false,
    configAlerts
  }
}

function dshHome() {
  const env = process.env.DSH_HOME
  return env && env.trim().length > 0 ? env.trim() : join(homedir(), '.dsh')
}

function isRootSession(session) {
  const header = session?.header
  return header !== undefined && header.parentSession === undefined && header.origin !== 'subagent'
}

/**
 * Read the raw session events of one turn through the supported seam.
 *
 * `agent.session.snapshotEvents()` is marked `@deprecated` on DSH 0.2.0-rc.2 —
 * "existing logic may remain unmigrated for now, but new calls are prohibited"
 * — so the forward path is a `sessionQuery` observation lease. Its `events` are
 * the immutable raw log; this must never be replaced by `deriveMessages()`,
 * which removes compaction-shadowed messages, i.e. exactly the content that has
 * not been distilled into memory yet.
 *
 * The deprecated call stays as the fallback so a composition without a usable
 * query backend (or an older DSH line) keeps distilling instead of going
 * silent.
 * @param agent - the agent whose session log is read.
 * @param fromSeq - last sequence already distilled for this session.
 * @param deps - `{ sessionQuery, logger }` from the plugin's apply() scope.
 * @returns raw session events, oldest first.
 */
async function readTurnEvents(agent, fromSeq, deps) {
  const query = deps !== undefined ? deps.sessionQuery : undefined
  if (query !== undefined && typeof query.observeSession === 'function') {
    try {
      const observation = await query.observeSession(agent.session.id, { projectionMode: 'none' })
      try {
        return observation.events
      } finally {
        if (typeof observation.dispose === 'function') observation.dispose()
      }
    } catch (error) {
      if (deps.logger !== undefined) deps.logger.warn('dsh-memory: sessionQuery observation failed; falling back to snapshotEvents: %o', error)
    }
  }
  return agent.session.snapshotEvents(fromSeq)
}

/**
 * Collect one turn's conversation text plus a bounded digest of the tool
 * activity that ran inside it.
 *
 * The digest matters because a coding agent's durable knowledge usually lives
 * in what it executed and observed (the command, the failing test, the fix),
 * not in the prose around it. Tool events are separate session events
 * (`tool/call` / `tool/result`), so reading only the message events silently
 * dropped every trace of it. The digest gets its own budget and is prefixed
 * with a marker, so trimming the conversation text cannot drop it.
 * @param agent - the agent whose session log is read.
 * @param fromSeq - last sequence already distilled for this session.
 * @param deps - `{ sessionQuery, logger }` from the plugin's apply() scope.
 * @returns the turn text and the highest sequence seen.
 */
async function extractTurnText(agent, fromSeq, deps) {
  let text = ''
  let digest = ''
  let lastSeq = fromSeq
  for (const event of await readTurnEvents(agent, fromSeq, deps)) {
    const seq = event.seq
    if (seq <= fromSeq) continue
    if (seq > lastSeq) lastSeq = seq
    if (event.type === 'tool/call') {
      const line = formatToolCall(event.data)
      if (line.length > 0) digest += `${line}\n`
      continue
    }
    if (event.type === 'tool/result') {
      const line = formatToolResult(event.data)
      if (line.length > 0) digest += `${line}\n`
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    text += extractMessageText(event.data)
  }
  let tail = ''
  if (digest.trim().length > 0) {
    const digestBudget = Math.min(TOOL_DIGEST_MAX_CHARS, Math.floor(MAX_TURN_INPUT_BYTES / 2))
    const bounded = truncateUtf8(digest.trimEnd(), digestBudget)
    tail = `\n[tool activity]\n${bounded}\n`
  }
  const textBudget = Math.max(0, MAX_TURN_INPUT_BYTES - byteLength(tail))
  if (byteLength(text) > textBudget) text = truncateUtf8(text, textBudget)
  return { text: text + tail, lastSeq }
}

function journalChangeText(change) {
  const op = String(change.op || 'add')
  const id = String(change.id || 'unknown')
  const entry = change.entry
  if (op === 'delete') {
    return `- [${change.seq}] DELETED ${id}: ${String(entry && entry.content !== undefined ? entry.content : '')}`
  }
  const verb = op === 'update' ? 'UPDATED' : 'ADDED'
  const tags = Array.isArray(entry && entry.tags) && entry.tags.length > 0 ? ` (tags: ${entry.tags.join(', ')})` : ''
  return `- [${change.seq}] ${verb} ${id}: ${String(entry && entry.content !== undefined ? entry.content : '')}${tags}`
}

/**
 * Attach the effective token budget to a truncation failure. The raw message
 * ('LLM output reached max tokens') names neither the key nor its value, which
 * is what makes an inherited user-layer override so hard to diagnose: the
 * plugin keeps loading and serving tools while every merge quietly fails.
 */
function budgetHint(error, resolved, kind) {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes('max tokens')) return error
  const key = kind === 'consolidate' ? 'consolidateMaxTokens' : 'summaryMaxTokens'
  return new Error(`${message} (${key}=${resolved[key]}; raise it in the Memory settings card or remove the user-layer override)`, { cause: error })
}

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(plainConfig(config))
  const configuredDir = resolved.memoryDir.trim().length > 0 ? resolved.memoryDir.trim() : join(dshHome(), 'memories')
  const store = new MemoryStore(configuredDir)
  store.rawArchiveMaxBytes = resolved.rawArchiveMaxBytes
  const scopedStores = new Map()
  const runtimes = new Map()
  let globalRuntimeReady = null

  function storeForScope(scopeKey) {
    if (scopeKey === 'global') return store
    let scoped = scopedStores.get(scopeKey)
    if (scoped === undefined) {
      scoped = new MemoryStore(scopedStoreDir(configuredDir, scopeKey))
      scoped.rawArchiveMaxBytes = store.rawArchiveMaxBytes
      scoped.writeBlocked = store.writeBlocked
      scoped.lockOwner = store.lockOwner
      scopedStores.set(scopeKey, scoped)
    }
    return scoped
  }

  function syncScopedLockState() {
    for (const scoped of scopedStores.values()) {
      scoped.writeBlocked = store.writeBlocked
      scoped.lockOwner = store.lockOwner
    }
  }

  const lifecycle = new AbortController()
  const disposers = []
  const lastSummarized = new Map()
  const summarizing = new Set()
  const state = { lastConsolidatedAt: 0, version: 0, journalCursor: 0, rolloutConsumed: {} }
  const stateRef = { state }

  // Startup diagnostics land in the memory dir so registration failures are
  // observable without a tool call (diagnostics.json). Serialized through the
  // store lock so concurrent patches never overwrite each other.
  const writeStartupDiagnostics = (patch) => {
    if (lifecycle.signal.aborted) return
    store.withLock(async () => {
      const previous = await store.readText('diagnostics.json').catch(() => '')
      let merged = {}
      try {
        merged = previous.trim().length > 0 ? JSON.parse(previous) : {}
      } catch {
        merged = {}
      }
      Object.assign(merged, patch)
      merged.at = Date.now()
      await store.writeAtomic('diagnostics.json', JSON.stringify(merged, null, 2) + '\n')
    }).catch((error) => ctx.logger.warn('dsh-memory: diagnostics write failed: %o', error))
  }
  const globalRuntime = { key: 'global', store, state, consolidating: false, ready: null }
  runtimes.set('global', globalRuntime)

  function runtimeForScope(scopeKey) {
    if (scopeKey === 'global') return globalRuntime
    let runtime = runtimes.get(scopeKey)
    if (runtime === undefined) {
      runtime = {
        key: scopeKey,
        store: storeForScope(scopeKey),
        state: { lastConsolidatedAt: 0, version: 0, journalCursor: 0, rolloutConsumed: {} },
        consolidating: false,
        ready: null
      }
      runtimes.set(scopeKey, runtime)
    }
    return runtime
  }

  function ensureRuntime(runtime) {
    if (runtime.key === 'global') return globalRuntimeReady !== null ? globalRuntimeReady : store.chain
    if (runtime.ready !== null) return runtime.ready
    runtime.ready = runtime.store.chain.then(async () => {
      Object.assign(runtime.state, await runtime.store.readState())
      await runtime.store.ensureJournalBackfill()
      await runtime.store.seedSummary('', resolved.scopeMaxBytes)
    })
    return runtime.ready
  }

  async function routeScope(args, exec) {
    const explicit = normalizeScopeArg(args && args.scope)
    if (explicit === 'global') return { key: 'global', store, runtime: globalRuntime }
    if (!resolved.scopedMemory) {
      // Scoped memory is off: degrade explicit workspace/project requests to
      // the global store instead of failing, so agents following the tools'
      // "workspace (default)" wording never hit a hard error.
      return { key: 'global', store, runtime: globalRuntime }
    }
    const session = exec && exec.agent && exec.agent.session
    if (explicit === 'project') {
      const cwd = session && session.header && session.header.cwd
      if (typeof cwd !== 'string' || cwd.trim().length === 0) throw new Error('memory: project scope requires a session cwd')
      const gitRoot = await findGitRoot(cwd)
      if (gitRoot === undefined) throw new Error('memory: no git repository found for project scope')
      const key = projectScopeKey(gitRoot)
      const runtime = runtimeForScope(key)
      return { key, store: runtime.store, runtime }
    }
    const key = scopeFromSession(session)
    if (key === 'global') return { key: 'global', store, runtime: globalRuntime }
    const runtime = runtimeForScope(key)
    return { key, store: runtime.store, runtime }
  }

  function assembleScopeKey(context) {
    const scope = context && context.scope
    const session = scope && (scope.session || (scope.agent && scope.agent.session))
    return scopeFromSession(session)
  }

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.settings
    // Re-derive everything that follows from the config. Volatile boxes mutate in
    // place, so `plainConfig` re-read is what makes a 0.1.7 settings save visible.
    const applyResolvedConfig = (rawConfig) => {
      Object.assign(resolved, resolveConfig(plainConfig(rawConfig)))
      store.rawArchiveMaxBytes = resolved.rawArchiveMaxBytes
      for (const scoped of scopedStores.values()) scoped.rawArchiveMaxBytes = resolved.rawArchiveMaxBytes
      // A lifted budget is a real (if recoverable) misconfiguration: surface it
      // where a human will see it instead of letting the merge look healthy.
      if (resolved.configAlerts.length > 0) {
        ctx.logger.warn('dsh-memory: %s', resolved.configAlerts.map((alert) => `${alert.key}=${alert.configured} is below the safe minimum; using ${alert.effective}`).join('; '))
      }
      writeStartupDiagnostics({ at: Date.now(), configAlerts: resolved.configAlerts })
    }
    // DSH 0.1.7-rc.1 replaced the settings provider (SettingsProvider ->
    // SettingsForms): there is no `register()` seam at all, a plugin's settings
    // namespace is its loader-row id -- this bundle's cordis.patch.yml row is
    // `dsh-memory` -- and that row's `config` IS the settings document. The
    // 0.1.5 line (bare-string `settings.register('memory', …)`) is no longer
    // supported, so this is the only branch.
    //
    // `resolved` already came from this row's config at apply time, but the
    // Loader commits later volatile edits straight into the running config's
    // boxes instead of re-applying the plugin, so mirror each commit back into
    // `resolved` (otherwise a saved setting would silently do nothing until the
    // next restart).
    applyResolvedConfig(config)
    if (ctx.on !== undefined) {
      disposers.push(ctx.on('loader/volatile-update', () => applyResolvedConfig(config)))
    }
    installMemorySettingsWeb(settingsCtx, settings, () => plainConfig(Config({})))
  })

  // The systemPrompt service may be registered after this bundle boots (a plugin
  // re-applied into a running host, or a composition where the service loads
  // later). A boot-time ctx.get('systemPrompt') then returns undefined and the
  // memory injection is dropped silently: no error, no diagnostics, every prompt
  // simply loses `# DSH memory`. That is the same failure mode the llm service
  // had on DSH 0.1.2-rc.1 (fixed in v0.2.10), so wait for the service the way
  // first-party plugins do (`inject(['systemPrompt'])`).
  // Last prompt-injection observation: the size actually injected and whether a
  // budget bound cut it. Without this a deployment can only see that the file
  // grew; it cannot see that curation has fallen behind the budget.
  const injectionStats = { bytes: 0, truncated: false, at: 0 }
  let injectionErrorLogged = false
  ctx.inject(['systemPrompt'], (promptCtx) => {
    const systemPrompt = promptCtx.systemPrompt
    if (systemPrompt === undefined) return
    disposers.push(systemPrompt.context({
      name: 'dsh-memory',
      order: 2000,
      // Memory text is user data, not a prompt template. The host interpolates
      // context text by default and only accepts `{{name}}` references whose
      // name matches /^[a-z][a-z0-9_]*$/, so a summary that happens to quote
      // template syntax (`docker ps --format '{{.Names}}'`, Vue `{{ config.x }}`,
      // Go templates, Helm `{{ .Values }}`, ...) throws
      // `malformed prompt variable reference "{{.Names}}" in context "dsh-memory"`
      // and aborts prompt assembly for the whole turn. `interpolate: false`
      // tells the host to splice this contribution in literally; hosts that
      // predate the option ignore the unknown field.
      interpolate: false,
      text: (context) => {
        try {
          // The byte budget bounds the file; the optional token budget bounds
          // what one prompt pays for, so a deployment can raise maxBytes for a
          // large-context model and still cap the injection in token terms (a
          // byte cap prices CJK text very differently from Latin text).
          const bound = (output) => resolved.injectTokens > 0
            ? truncateToTokens(output, resolved.injectTokens)
            : output
          const globalText = readFileSync(store.path(SUMMARY_FILE), 'utf8')
          // Single exit point: redact, record what the prompt actually paid for,
          // and remember whether a bound cut the text. `cut` is supplied by the
          // branch because the workspace split caps the global part by design —
          // that is not the "summary outgrew its budget" signal.
          const deliver = (output, cut) => {
            const text = resolved.redactSecrets ? redactSecrets(output) : output
            injectionStats.bytes = byteLength(text)
            injectionStats.truncated = cut
            injectionStats.at = Date.now()
            return text
          }
          if (!resolved.scopedMemory) {
            const capped = truncateUtf8(globalText, resolved.maxBytes)
            const output = bound(capped)
            return deliver(output, byteLength(output) < byteLength(globalText))
          }
          const globalBudget = Math.max(0, resolved.maxBytes - resolved.scopeMaxBytes)
          const globalCapped = truncateUtf8(globalText, globalBudget)
          const globalPart = bound(globalCapped)
          const scopeKey = assembleScopeKey(context)
          if (scopeKey === 'global') {
            return deliver(globalPart, byteLength(globalPart) < byteLength(globalCapped))
          }
          let scopedText = ''
          try {
            scopedText = readFileSync(storeForScope(scopeKey).path(SUMMARY_FILE), 'utf8')
          } catch {
            return deliver(globalPart, byteLength(globalPart) < byteLength(globalCapped))
          }
          if (scopedText.trim().length === 0 || !/^##\s+\S/m.test(scopedText)) {
            return deliver(globalPart, byteLength(globalPart) < byteLength(globalCapped))
          }
          const preBound = `${globalPart}\n\n## Workspace memory\n\n${truncateUtf8(scopedText, resolved.scopeMaxBytes)}`
          const output = bound(preBound)
          return deliver(output, byteLength(output) < byteLength(preBound))
        } catch (error) {
          // The provider contract is "empty text on failure", so an injection
          // that throws would otherwise vanish without a trace -- the exact
          // silent loss this registration exists to make observable. Log the
          // first failure only, so a persistent read error cannot flood logs.
          if (!injectionErrorLogged) {
            injectionErrorLogged = true
            ctx.logger.warn('dsh-memory: memory injection skipped (cannot read memory_summary.md): %o', error)
          }
          return ''
        }
      }
    }))
  })

  const telemetry = { errorCount: 0, lastError: null, summarizeSkipCounts: {}, lastSummarizeSkip: null }
  function recordError(kind, error) {
    telemetry.errorCount += 1
    telemetry.lastError = { kind, message: String(error && error.message !== undefined ? error.message : error), at: Date.now() }
  }
  function recordSummarizeSkip(reason, agent) {
    telemetry.summarizeSkipCounts[reason] = (telemetry.summarizeSkipCounts[reason] ?? 0) + 1
    telemetry.lastSummarizeSkip = {
      reason,
      at: Date.now(),
      sessionId: agent !== undefined && agent.session !== undefined ? agent.session.id : undefined
    }
  }
  // Consolidation-side telemetry: set when curated output was pruned to fit the
  // budget, when it still had to be byte-truncated, or when the rollout window
  // overflows. All are merged into diagnostics.json by maybeConsolidate.
  const consolidationTelemetry = { truncatedAt: 0, prunedAt: 0, windowOverflow: null, lastPrune: null }
  const runtimeStats = {
    get activeSummaries() { return summarizing.size },
    get consolidating() { return runtimes.size > 0 && [...runtimes.values()].some((runtime) => runtime.consolidating) },
    get llmCalls() { return llmStats.calls },
    get llmMs() { return llmStats.ms },
    get llmFailures() { return llmStats.failures },
    get errorCount() { return telemetry.errorCount },
    get lastError() { return telemetry.lastError },
    get summarizeSkipCounts() { return { ...telemetry.summarizeSkipCounts } },
    get lastSummarizeSkip() { return telemetry.lastSummarizeSkip },
    get injectedBytes() { return injectionStats.bytes },
    get injectionTruncated() { return injectionStats.truncated },
    get injectionAt() { return injectionStats.at },
    get lastConsolidationTruncatedAt() { return consolidationTelemetry.truncatedAt },
    get lastConsolidationPrunedAt() { return consolidationTelemetry.prunedAt },
    get lastPrune() { return consolidationTelemetry.lastPrune }
  }
  const requestConsolidation = (runtime) => {
    if (lifecycle.signal.aborted) return
    Promise.resolve().then(async () => {
      await ensureRuntime(runtime)
      await maybeConsolidate(runtime)
    }).catch((error) => {
      recordError('consolidation-request', error)
      ctx.logger.warn('dsh-memory: consolidation request failed: %o', error)
    })
  }
  // Wait for the tools service: the loader may activate this plugin before
  // the tool registry is mounted, in which case a plain ctx.get would skip
  // registration entirely and leave the memory_* tools absent.
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.tools
    const registered = []
    const toolErrors = []
    let definitions
    try {
      definitions = toolDefinitions(store, resolved, requestConsolidation, runtimeStats, stateRef, routeScope, ensureRuntime, runtimes)
    } catch (error) {
      recordError('tool-definitions', error)
      toolsCtx.logger.error('dsh-memory: toolDefinitions failed: %o', error)
      definitions = []
    }
    for (const definition of definitions) {
      try {
        disposers.push(tools.register(definition))
        registered.push(definition.name)
      } catch (error) {
        toolErrors.push({ name: definition.name, error: String(error && error.message !== undefined ? error.message : error) })
        toolsCtx.logger.warn('dsh-memory: failed to register tool %s: %o', definition.name, error)
      }
    }
    writeStartupDiagnostics({
      at: Date.now(),
      toolsService: true,
      toolsRegistered: registered,
      toolErrors
    })
  })

  // Runtime skill: tells agents to proactively recognize and store key facts
  // and to query memory when a task depends on history. Waits for the skills
  // service like the tools registration above.
  ctx.inject(['skills'], (skillsCtx) => {
    try {
      disposers.push(skillsCtx.skills.register(AUTO_MEMORY_SKILL))
      // diagnostics.json merges patches, so a stale skillError from an earlier
      // boot survives unless the success path clears it (undefined drops out
      // of JSON.stringify).
      writeStartupDiagnostics({ at: Date.now(), skillRegistered: true, skillError: undefined })
    } catch (error) {
      writeStartupDiagnostics({ at: Date.now(), skillRegistered: false, skillError: String(error && error.message !== undefined ? error.message : error) })
      skillsCtx.logger.warn('dsh-memory: failed to register auto-memory skill: %o', error)
    }
  })

  // The llm service may be registered by the harness after this bundle boots:
  // a plain ctx.get('llm') returns undefined on DSH 0.1.2-rc.1, silently
  // disabling every automatic summarization with 'disabled' skips. Wait for
  // the service instead, like the tools/skills registrations above.
  let llm
  ctx.inject(['llm'], (llmCtx) => {
    llm = llmCtx.llm
  })
  // Supported per-turn read path on DSH 0.2.x (snapshotEvents is deprecated
  // there). Absent on older lines or compositions without a query backend, in
  // which case readTurnEvents falls back to the session's own event snapshot.
  let sessionQuery
  ctx.inject(['sessionQuery'], (queryCtx) => {
    sessionQuery = queryCtx.sessionQuery
  })
  const agentDefaultModel = ctx.get('agentDefaultModel')

  async function resolveRoute() {
    return resolveSummarizeRoute(resolved, { agentDefaultModel, settings: ctx.get('settings') })
  }

  const llmStats = { calls: 0, ms: 0, failures: 0 }

  async function llmText({ kind, provider, model, messages, system, maxTokens, sessionId, reasoningEffort }) {
    const attempts = Math.max(0, Math.trunc(resolved.llmRetries)) + 1
    let lastError
    let effort = reasoningEffort
    for (let attempt = 0; attempt < attempts + (reasoningEffort !== undefined ? 1 : 0); attempt += 1) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), LLM_TIMEOUT_MS)
      const started = Date.now()
      try {
        const assembler = new BlockAssembler()
        const streamOptions = { provider, model, messages, system, maxTokens, signal: ac.signal }
        if (sessionId !== undefined) streamOptions.sessionId = sessionId
        if (effort !== undefined) streamOptions.reasoningEffort = effort
        for await (const chunk of llm.stream(streamOptions)) {
          assembler.push(chunk)
        }
        const terminalError = finishError(assembler.finish)
        if (terminalError !== undefined) throw terminalError
        const blocks = assembler.blocks()
        const output = blocks.filter((block) => block.type === 'text').map((block) => block.text).join(' ').trim()
        const elapsed = Date.now() - started
        llmStats.calls += 1
        llmStats.ms += elapsed
        ctx.logger.info('dsh-memory: llm %s ok (provider=%s, model=%s, ms=%d, attempt=%d, usage=%s)', kind, provider, model, elapsed, attempt + 1, JSON.stringify(assembler.usage ?? {}))
        return { text: output, usage: assembler.usage ?? null, ms: elapsed }
      } catch (error) {
        lastError = error
        const unsupportedEffort = effort !== undefined && error !== null && typeof error === 'object' &&
          (error.code === 'UNSUPPORTED_REASONING_EFFORT' || String(error.message).includes('UNSUPPORTED_REASONING_EFFORT'))
        if (unsupportedEffort) {
          // The routed model exposes no reasoning control (e.g. a third-party
          // summarizeProvider); retry the plain call instead of failing.
          effort = undefined
          ctx.logger.info('dsh-memory: llm %s retrying without reasoningEffort (provider=%s, model=%s)', kind, provider, model)
          continue
        }
        const nonRetryable = error && error.message !== undefined && /max tokens|unexpectedly requested a tool|unsupported finish reason/.test(error.message)
        const canRetry = !nonRetryable && attempt + 1 < attempts + (reasoningEffort !== undefined ? 1 : 0)
        if (canRetry) {
          ctx.logger.warn('dsh-memory: llm %s retrying after failure (provider=%s, model=%s, attempt=%d): %o', kind, provider, model, attempt + 1, error)
          continue
        }
        llmStats.failures += 1
        recordError('llm', error)
        ctx.logger.warn('dsh-memory: llm %s failed (provider=%s, model=%s, ms=%d, attempt=%d): %o', kind, provider, model, Date.now() - started, attempt + 1, error)
        throw error
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastError
  }

  async function runSummarize(agent, text, lastSeq) {
    if (lifecycle.signal.aborted) return
    const route = await resolveRoute()
    if (route === undefined) {
      ctx.logger.warn('dsh-memory: no model route for summarization; skipping (configure summarizeProvider/summarizeModel)')
      recordSummarizeSkip('no-route', agent)
      return
    }
    try {
      // Route rollouts to the session's workspace/project scope only when
      // scopedMemory is enabled; otherwise they must feed the global summary
      // (otherwise the injected global memory never sees any rollout).
      const runtime = runtimeForScope(resolved.scopedMemory ? scopeFromSession(agent.session) : 'global')
      await ensureRuntime(runtime)
      const messages = [createUserMessage({
        content: [{ type: 'text', text: `Distill the following conversation excerpt into durable memory-worthy facts.\n\n${text}` }],
        // Producer-named source, matching first-party ephemeral calls
        // (e.g. dsh-session-title-llm). The old generic `{kind:'plugin',plugin}`
        // pair is the v3 vocabulary: v4 names the producer instead, and the
        // generic `plugin` kind no longer exists in the message-source map.
        source: { kind: name }
      })]
      const result = await llmText({
        kind: 'summarize',
        provider: route.provider,
        model: route.model,
        messages,
        system: 'You are the memory curator of a coding-agent harness. Extract durable, factual memory: user preferences, project facts, decisions, naming conventions, errors and their fixes. Output concise bullet points in the language of the input. Skip transient chatter, greetings, and restatements of this instruction.',
        maxTokens: resolved.summaryMaxTokens,
        reasoningEffort: 'off',
        sessionId: agent.session.id
      })
      const summary = result.text
      if (summary.length === 0) return
      await runtime.store.withLock(async () => {
        // Redact before persisting: an API key captured in a tool result must not
        // reach rollout_summaries/ just because it survived distillation.
        await runtime.store.appendRolloutSummary(agent.session.id, redactForStorage(summary, resolved.redactSecrets))
      })
      lastSummarized.set(agent.session.id, { at: Date.now(), seq: lastSeq })
      pruneLastSummarized()
      clearPendingTimer(agent.session.id)
      await maybeConsolidate(runtime)
    } catch (error) {
      recordError('summarize', budgetHint(error, resolved, 'summarize'))
      ctx.logger.warn('dsh-memory: turn summarization failed: %o', budgetHint(error, resolved, 'summarize'))
    }
  }

  async function maybeConsolidate(runtime) {
    if (runtime.consolidating) return
    runtime.consolidating = true
    try {
      await consolidateNow(runtime)
    } finally {
      runtime.consolidating = false
      // Post-restart verification reads diagnostics.json: merge the live
      // counters in on every consolidation so it reports the pipeline's real
      // state (calls, failures, skip reasons, summary version) and not just the
      // boot-time tool inventory.
      writeStartupDiagnostics({
        llmStats: { calls: llmStats.calls, ms: llmStats.ms, failures: llmStats.failures },
        summarizeSkips: telemetry.summarizeSkipCounts,
        lastSummarizeSkip: telemetry.lastSummarizeSkip,
        summaryVersion: state.version,
        injectedBytes: injectionStats.bytes,
        injectionTruncated: injectionStats.truncated,
        lastConsolidationTruncatedAt: consolidationTelemetry.truncatedAt,
        lastConsolidationPrunedAt: consolidationTelemetry.prunedAt,
        lastPrune: consolidationTelemetry.lastPrune,
        rolloutWindowOverflow: consolidationTelemetry.windowOverflow,
        errorCount: telemetry.errorCount,
        lastError: telemetry.lastError
      })
    }
  }

  /**
   * Second consolidation pass, used only when the merged summary still exceeds
   * the target size. A prompt-level "keep it small" instruction alone is not
   * reliable (0.5.2 measured three merges pinned at the byte cap), so the
   * curator is asked once more to rewrite the summary down to `targetBytes`;
   * the result is validated and re-bounded before it can replace the merge.
   * @returns `{ text, truncated }`, or undefined to keep the merged summary.
   */
  async function pruneSummary(route, text, targetBytes, summaryBudget, nextVersion) {
    try {
      const targetChars = summaryTargetChars(summaryBudget)
      const messages = [createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: name }
      })]
      const result = await llmText({
        kind: 'prune',
        provider: route.provider,
        model: route.model,
        messages,
        system: `You are the memory curator of a coding-agent harness. The memory summary below is too large for its injection budget. Rewrite it as one compact markdown memory file of at most ${targetChars} characters (hard limit; about ${targetBytes} bytes, against an injection budget of ${summaryBudget} bytes; the current text is ${text.length} characters). Keep the exact first line \`# DSH memory\`, keep a version line \`v${nextVersion}\` on its own line, and keep the \`## \` section structure. Preserve the user profile, preferences, durable project facts, decisions, and fixes; merge near-duplicate bullets, shorten wording, and drop the least durable facts first (transient status, one-off commands, superseded values, duplicated environment details). Output markdown only.`,
        maxTokens: resolved.consolidateMaxTokens,
        reasoningEffort: 'off'
      })
      const raw = result.text
      if (raw.length === 0) return undefined
      const check = validateMergedSummary(raw)
      if (!check.ok) {
        recordError('prune', new Error(`malformed output: ${check.reason}`))
        ctx.logger.warn('dsh-memory: rejected malformed prune output (%s); keeping the merged summary', check.reason)
        return undefined
      }
      const candidate = ensureVersionLine(check.text, nextVersion)
      const bounded = truncateUtf8Markdown(candidate, summaryBudget)
      const finalCheck = validateMergedSummary(bounded)
      if (!finalCheck.ok || summaryVersion(bounded) !== nextVersion) {
        recordError('prune', new Error(`bounded output invalid: ${finalCheck.reason}`))
        ctx.logger.warn('dsh-memory: bounded prune output failed validation (%s); keeping the merged summary', finalCheck.reason)
        return undefined
      }
      return { text: bounded, truncated: byteLength(bounded) < byteLength(candidate) }
    } catch (error) {
      recordError('prune', budgetHint(error, resolved, 'consolidate'))
      ctx.logger.warn('dsh-memory: prune pass failed: %o', budgetHint(error, resolved, 'consolidate'))
      return undefined
    }
  }

  async function consolidateNow(runtime) {
    if (llm === undefined || lifecycle.signal.aborted) return
    const target = runtime.store
    const targetState = runtime.state
    const now = Date.now()
    if (targetState.lastConsolidatedAt > 0 && now - targetState.lastConsolidatedAt < CONSOLIDATE_INTERVAL_MS) return

    const snapshot = await target.withLock(async () => {
      const rollouts = await target.latestRolloutBlocks(MAX_ROLLOUT_FILES)
      const { events, maxSeq } = await target.readJournal(targetState.journalCursor)
      const netChanges = journalToNetChanges(events)
      const consumed = { ...targetState.rolloutConsumed }
      const newBlocks = []
      for (const item of rollouts) {
        const blocks = Array.isArray(item.blocks) ? item.blocks : []
        const start = Number.isFinite(consumed[item.file])
          ? Math.min(Math.max(0, Math.trunc(consumed[item.file])), blocks.length)
          : 0
        for (let index = start; index < blocks.length; index += 1) {
          const block = blocks[index]
          newBlocks.push({ file: item.file, header: block.header, text: block.text })
        }
        consumed[item.file] = blocks.length
      }
      for (const file of Object.keys(consumed)) {
        if (!rollouts.some((item) => item.file === file)) delete consumed[file]
      }
      return { newBlocks, consumed, netChanges, maxSeq }
    })

    // A consolidation is due when enough new rollout blocks exist, or when any
    // tool mutation (add/update/delete) is pending even if summaries lag.
    const hasPendingJournal = snapshot.netChanges.length > 0
    if (snapshot.newBlocks.length < resolved.consolidateEvery && !hasPendingJournal) return

    // Files outside the window are not ingested; make that visible instead of
    // silently leaving old sessions unread (files are never deleted, so an
    // overflow means "not yet curated", not "lost").
    const rolloutFiles = await target.rolloutFileCount()
    const window = rolloutWindowState(rolloutFiles, MAX_ROLLOUT_FILES)
    consolidationTelemetry.windowOverflow = { ...window, at: Date.now() }
    if (window.overflow) {
      ctx.logger.warn('dsh-memory: rollout window overflow: %d files > %d; older sessions wait for a consolidation that reads them', window.files, window.limit)
    }

    const route = await resolveRoute()
    if (route === undefined) return
    try {
      const current = (await target.readSummary()).trim()
      const nextVersion = summaryVersion(current) + 1
      const newestFirst = snapshot.newBlocks.reverse()
      const rollouts = newestFirst.map((block) => `[${block.file}] ${block.header}\n${block.text}`)
      const journal = snapshot.netChanges.map(journalChangeText)
      const input = buildConsolidationInput({
        current,
        rollouts,
        journal,
        maxBytes: resolved.consolidateMaxBytes
      })
      const summaryBudget = runtime.key === 'global' ? resolved.maxBytes : Math.min(resolved.maxBytes, resolved.scopeMaxBytes)
      // Ask the curator to stay under the injection budget with headroom; a
      // summary written right at the byte cap would be truncated on the very
      // next prompt.
      const targetBytes = summaryTargetBytes(summaryBudget)
      // Models cannot count bytes; the prompt asks for a character budget derived
      // from the byte target (CJK ≈ 3 bytes/char, the worst case).
      const targetChars = summaryTargetChars(summaryBudget)
      const messages = [createUserMessage({
        content: [{ type: 'text', text: input }],
        source: { kind: name }
      })]
      const result = await llmText({
        kind: 'consolidate',
        provider: route.provider,
        model: route.model,
        messages,
        system: `You are the memory curator of a coding-agent harness. Merge the existing memory summary with the new rollout summaries and raw memory changes into one distilled, deduplicated memory file. Keep the user profile, preferences, and reusable project knowledge; apply raw memory changes exactly (new facts enter, updated facts replace old ones, deleted facts disappear); drop superseded or transient facts. Deduplicate ruthlessly: fold near-identical facts (the same path, port, model, or preference stated twice) into one entry, keep the most specific and most recent wording, and never restate the same fact in two sections. When two facts conflict, keep the newer one and state it once. Keep sections stable and named, and prefer one fact per bullet. Output markdown only, starting with the exact line \`# DSH memory\`, a short preamble, then a version line \`vN\` on its own line, then \`## \`-sectioned content. Use the language of the existing content. Keep the merged summary under ${targetChars} characters (about ${targetBytes} bytes, against an injection budget of ${summaryBudget} bytes); prune the least durable facts first.`,
        maxTokens: resolved.consolidateMaxTokens,
        reasoningEffort: 'off'
      })
      const rawMerged = result.text
      if (rawMerged.length === 0) return
      const check = validateMergedSummary(rawMerged)
      if (!check.ok) {
        recordError('consolidate', new Error(`malformed output: ${check.reason}`))
        ctx.logger.warn('dsh-memory: rejected malformed consolidation output (%s); keeping previous summary', check.reason)
        return
      }
      const merged = ensureVersionLine(check.text, nextVersion)
      let finalSummary = truncateUtf8Markdown(merged, summaryBudget)
      // A prompt-level size target is not reliable on its own (0.5.2 landed at
      // the byte cap three merges in a row), so one extra prune pass is spent
      // when the merge still does not fit the target.
      let truncated = byteLength(finalSummary) < byteLength(merged)
      if (byteLength(finalSummary) > targetBytes) {
        const beforeBytes = byteLength(finalSummary)
        const pruned = await pruneSummary(route, finalSummary, targetBytes, summaryBudget, nextVersion)
        if (pruned !== undefined) {
          consolidationTelemetry.prunedAt = Date.now()
          consolidationTelemetry.lastPrune = {
            beforeBytes,
            afterBytes: byteLength(pruned.text),
            targetBytes,
            targetChars,
            at: consolidationTelemetry.prunedAt
          }
          finalSummary = pruned.text
          truncated = pruned.truncated
        }
      }
      if (truncated) {
        consolidationTelemetry.truncatedAt = Date.now()
        ctx.logger.warn('dsh-memory: consolidation output was byte-truncated to the %d-byte budget; curation fell behind, raise maxBytes or let it prune more', summaryBudget)
      }
      const finalCheck = validateMergedSummary(finalSummary)
      if (!finalCheck.ok || summaryVersion(finalSummary) !== nextVersion) {
        recordError('consolidate', new Error(`bounded output invalid: ${finalCheck.reason}`))
        ctx.logger.warn('dsh-memory: bounded consolidation output failed validation (%s); keeping previous summary', finalCheck.reason)
        return
      }
      await target.withLock(async () => {
        await target.archiveCurrentSummary(resolved.keepSummaryVersions)
        targetState.lastConsolidatedAt = Date.now()
        targetState.version = nextVersion
        targetState.journalCursor = Math.max(targetState.journalCursor, snapshot.maxSeq)
        targetState.rolloutConsumed = snapshot.consumed
        // Redact before persisting, mirroring the rollout write path.
        await target.writeAtomic(SUMMARY_FILE, redactForStorage(finalSummary, resolved.redactSecrets) + '\n')
        await target.writeState(targetState)
      })
    } catch (error) {
      recordError('consolidate', budgetHint(error, resolved, 'consolidate'))
      ctx.logger.warn('dsh-memory: consolidation failed: %o', budgetHint(error, resolved, 'consolidate'))
    }
  }

  async function summarizeTurn(agent, prev) {
    const { text, lastSeq } = await extractTurnText(agent, prev !== undefined ? prev.seq : 0, { sessionQuery, logger: ctx.logger })
    if (byteLength(text) < MIN_TURN_BYTES) {
      recordSummarizeSkip('too-short', agent)
      return
    }
    await runSummarize(agent, text, lastSeq)
  }

  // Deferred summarization timers, keyed by session id (one pending timer per
  // session). They keep the host event loop alive, so they are unref'd where the
  // runtime supports it and always cleared on dispose.
  const pendingTimers = new Map()

  function clearPendingTimer(sessionId) {
    const entry = pendingTimers.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    pendingTimers.delete(sessionId)
  }

  function setPendingTimer(sessionId, delay, callback) {
    clearPendingTimer(sessionId)
    if (lifecycle.signal.aborted || pendingTimers.size >= 64) return false
    const timer = setTimeout(() => {
      pendingTimers.delete(sessionId)
      if (lifecycle.signal.aborted) return
      try {
        Promise.resolve(callback()).catch((error) => ctx.logger.warn('dsh-memory: deferred summarization failed: %o', error))
      } catch (error) {
        ctx.logger.warn('dsh-memory: deferred summarization failed: %o', error)
      }
    }, Math.max(0, delay))
    if (typeof timer.unref === 'function') timer.unref()
    pendingTimers.set(sessionId, { timer })
    return true
  }

  /**
   * Retry a summarization that lost a race (queue full, already running for the
   * session, or another process holding the store lock). The previous behaviour
   * dropped the turn outright; now it is retried with widening delays and only
   * reported as `retry-exhausted` after `nextRetryDelay` runs out.
   */
  function scheduleSummarizeRetry(agent, reason, attempt) {
    const sessionId = agent.session.id
    const delay = nextRetryDelay(attempt)
    if (delay === null) {
      recordSummarizeSkip('retry-exhausted', agent)
      ctx.logger.warn('dsh-memory: summarization retries exhausted for session %s (last reason: %s)', sessionId, reason)
      return
    }
    const baselineAt = lastSummarized.get(sessionId)?.at ?? 0
    const scheduled = setPendingTimer(sessionId, delay, async () => {
      if (!resolved.autoSummarize || llm === undefined) return
      if ((lastSummarized.get(sessionId)?.at ?? 0) > baselineAt) return // a later run already distilled it
      if (!store.lockOwner && !(await recoverLock())) return scheduleSummarizeRetry(agent, 'no-lock', attempt + 1)
      if (summarizing.has(sessionId)) return scheduleSummarizeRetry(agent, 'already-running', attempt + 1)
      if (summarizing.size >= resolved.maxActiveSummaries) return scheduleSummarizeRetry(agent, 'queue-full', attempt + 1)
      const prev = lastSummarized.get(sessionId)
      summarizing.add(sessionId)
      const job = summarizeTurn(agent, prev)
      job.finally(() => summarizing.delete(sessionId))
        .catch((error) => ctx.logger.warn('dsh-memory: retried summarization failed: %o', error))
    })
    if (!scheduled) recordSummarizeSkip('retry-queue-full', agent)
  }

  /**
   * The debounce window batches rapid turns, but silently dropping the *last*
   * turn of a session loses it for good (a session can simply end). Re-run once
   * the window closes, unless a later turn already distilled that content.
   */
  function scheduleDebouncedSummarize(agent, prev) {
    const sessionId = agent.session.id
    const wait = Math.max(0, prev.at + resolved.summarizeDebounceMs - Date.now()) + 250
    const scheduled = setPendingTimer(sessionId, wait, async () => {
      const latest = lastSummarized.get(sessionId)
      if (latest === undefined || latest.at !== prev.at) return // a later turn covered it
      if (!store.lockOwner && !(await recoverLock())) return scheduleSummarizeRetry(agent, 'no-lock', 1)
      if (summarizing.has(sessionId)) return scheduleSummarizeRetry(agent, 'already-running', 1)
      if (summarizing.size >= resolved.maxActiveSummaries) return scheduleSummarizeRetry(agent, 'queue-full', 1)
      summarizing.add(sessionId)
      const job = summarizeTurn(agent, prev)
      job.finally(() => summarizing.delete(sessionId))
        .catch((error) => ctx.logger.warn('dsh-memory: deferred summarization failed: %o', error))
    })
    if (!scheduled) recordSummarizeSkip('retry-queue-full', agent)
  }

  function scheduleSummarize(agent) {
    if (!resolved.autoSummarize || llm === undefined || lifecycle.signal.aborted) {
      recordSummarizeSkip('disabled', agent)
      return
    }
    if (!isRootSession(agent.session)) {
      recordSummarizeSkip('subagent', agent)
      return
    }
    const sessionId = agent.session.id
    const now = Date.now()
    const prev = lastSummarized.get(sessionId)
    if (prev !== undefined && now - prev.at < resolved.summarizeDebounceMs) {
      recordSummarizeSkip('debounced', agent)
      scheduleDebouncedSummarize(agent, prev)
      return
    }
    // Run summarization independently of store.chain: store.chain is the file
    // operation lock, and chaining the whole LLM job onto it would deadlock
    // when the job later awaits store.withLock on that same chain.
    if (!store.lockOwner) {
      // A read-only instance may still take over a stale lock; only report the
      // skip when the re-acquisition attempt loses too.
      recoverLock().then((acquired) => {
        if (lifecycle.signal.aborted) return
        if (acquired) {
          scheduleSummarize(agent)
          return
        }
        recordSummarizeSkip('no-lock', agent)
        scheduleSummarizeRetry(agent, 'no-lock', 1)
      }).catch(() => {
        recordSummarizeSkip('no-lock', agent)
        scheduleSummarizeRetry(agent, 'no-lock', 1)
      })
      return
    }
    if (summarizing.has(sessionId)) {
      recordSummarizeSkip('already-running', agent)
      scheduleSummarizeRetry(agent, 'already-running', 1)
      return
    }
    if (summarizing.size >= resolved.maxActiveSummaries) {
      ctx.logger.warn('dsh-memory: summarization queue full (%d active); deferring turn for session %s', summarizing.size, sessionId)
      recordSummarizeSkip('queue-full', agent)
      scheduleSummarizeRetry(agent, 'queue-full', 1)
      return
    }
    // Reading the turn through the sessionQuery observation lease is async, so
    // the queue slot is claimed first; the too-short skip is reported from the
    // job instead of before it.
    summarizing.add(sessionId)
    const job = summarizeTurn(agent, prev)
    job.finally(() => summarizing.delete(sessionId))
      .catch((error) => ctx.logger.warn('dsh-memory: summarization job failed: %o', error))
  }

  function pruneLastSummarized() {
    const retentionMs = Math.max(DEFAULT_SUMMARIZE_DEBOUNCE_MS, resolved.summarizeDebounceMs)
    const cutoff = Date.now() - 2 * retentionMs
    for (const [id, value] of lastSummarized) {
      if (value.at < cutoff) lastSummarized.delete(id)
    }
    while (lastSummarized.size > 64) {
      const oldest = lastSummarized.keys().next().value
      lastSummarized.delete(oldest)
    }
  }

  // Subagent results. Distillation is driven by `agent/turn-stopping`, which
  // only runs for root sessions, so delegated work — usually the densest
  // durable content of a session — never reached memory. dsh-subagent
  // dispatches `subagent/*` with a scope carrier keyed to the *delegating
  // parent agent*, so a listener registered on that agent's own scoped context
  // (`agent.ctx`) receives exactly its children, with no global run-to-parent
  // bookkeeping. Capturing is a bounded file append, not another LLM call: the
  // periodic consolidation already distills rollout blocks.
  const capturedSubagents = new WeakSet()
  const subagentDigests = new Map()
  // Last captured compaction seq per session, so a replayed event is not filed twice.
  const compactionDigests = new Map()

  function rememberSubagentDigest(childId, text) {
    subagentDigests.set(childId, text)
    while (subagentDigests.size > 64) subagentDigests.delete(subagentDigests.keys().next().value)
  }

  /**
   * Append one bounded excerpt to a session's rollout file.
   *
   * Shared by the two capture paths (subagent results, compaction summaries):
   * both are plain rollout blocks that the periodic consolidation distills, so
   * neither costs an extra LLM call. Returns whether the block was written, so
   * a non-owning instance can report `no-lock` through its caller.
   */
  async function appendRolloutExcerpt(session, body) {
    const runtime = runtimeForScope(resolved.scopedMemory ? scopeFromSession(session) : 'global')
    await ensureRuntime(runtime)
    if (!runtime.store.lockOwner && !(await recoverLock())) return false
    await runtime.store.withLock(async () => {
      await runtime.store.appendRolloutSummary(session.id, redactForStorage(body, resolved.redactSecrets))
    })
    return true
  }

  async function captureSubagentResult(parent, info) {
    if (!resolved.captureSubagents) return
    if (parent === undefined || parent.session === undefined) return
    const body = formatSubagentResult(info)
    if (body.length === 0) {
      recordSummarizeSkip('subagent-empty', parent)
      return
    }
    const childId = String(info !== null && typeof info === 'object' && info.id !== undefined ? info.id : 'unknown')
    // A continuable child settles once per residency epoch; the same final
    // answer must not be filed twice.
    if (subagentDigests.get(childId) === body) {
      recordSummarizeSkip('subagent-duplicate', parent)
      return
    }
    try {
      if (!await appendRolloutExcerpt(parent.session, body)) {
        recordSummarizeSkip('no-lock', parent)
        return
      }
      rememberSubagentDigest(childId, body)
    } catch (error) {
      recordError('subagent', error)
      ctx.logger.warn('dsh-memory: subagent capture failed: %o', error)
    }
  }

  /**
   * Fold a `compaction/summary` session event into the session's rollout.
   *
   * Compaction shadows a span of the model surface; the event names exactly
   * which sequences it replaced and carries the decision-focused recap the
   * summarize route wrote. Filing that recap costs one file append and covers
   * the case the turn loop cannot see: a long turn compacted mid-flight, and a
   * session resumed onto a surface whose opening content was just dropped.
   */
  async function captureCompactionSummary(session, event) {
    if (session === undefined || session.id === undefined) return
    const body = formatCompactionSummary(event.data)
    if (body.length === 0) return
    const seq = Number.isFinite(event.seq) ? event.seq : -1
    if (compactionDigests.get(session.id) === seq) return
    try {
      if (!await appendRolloutExcerpt(session, body)) return
      compactionDigests.set(session.id, seq)
      while (compactionDigests.size > 64) compactionDigests.delete(compactionDigests.keys().next().value)
    } catch (error) {
      recordError('compaction', error)
      ctx.logger.warn('dsh-memory: compaction capture failed: %o', error)
    }
  }

  function attachSubagentCapture(agent) {
    if (!resolved.captureSubagents) return
    if (agent === null || typeof agent !== 'object' || capturedSubagents.has(agent)) return
    const agentCtx = agent.ctx
    if (agentCtx === undefined || typeof agentCtx.on !== 'function') return
    capturedSubagents.add(agent)
    // The agent's own scope owns the listener, so its disposal follows the
    // agent's teardown instead of the plugin's disposer list.
    agentCtx.on('subagent/end', (info) => {
      captureSubagentResult(agent, info).catch((error) => {
        recordError('subagent', error)
      })
    })
  }

  if (ctx.on !== undefined) {
    disposers.push(ctx.on('agent/turn-stopping', ({ agent }) => {
      attachSubagentCapture(agent)
      scheduleSummarize(agent)
    }))
    // Agents already live when this plugin loaded never emit `agent/created`
    // again, so the turn-stopping path above covers them as well.
    disposers.push(ctx.on('agent/created', ({ agent }) => {
      attachSubagentCapture(agent)
    }))
    // Compaction replaces a span of the model surface with its own recap. That
    // recap is distillation input like any rollout block, and this is the only
    // signal for content that leaves the surface mid-turn, so it rides the
    // auto-summarization switch rather than adding another config key.
    if (typeof ctx.on === 'function') {
      disposers.push(ctx.on('session/event', (session, event) => {
        if (!resolved.autoSummarize) return
        if (event === null || typeof event !== 'object' || event.type !== 'compaction/summary') return
        captureCompactionSummary(session, event).catch((error) => {
          recordError('compaction', error)
        })
      }))
    }
  }

  // Seed the summary once, load state, and backfill pre-journal raw entries
  // (background; never blocks startup). This is owner-only work: it runs either
  // when the startup lock attempt wins, or after a late re-acquisition takes
  // over a stale lock (see recoverLock).
  let releaseLock = null
  let ownerInitialized = false
  let ownerInitPromise = null
  const initializeAsOwner = () => {
    if (ownerInitialized) return Promise.resolve()
    if (ownerInitPromise !== null) return ownerInitPromise
    ownerInitPromise = (async () => {
      syncScopedLockState()
      Object.assign(state, await store.readState())
      const backfill = await store.ensureJournalBackfill()
      if (backfill.backfilled > 0) ctx.logger.info('dsh-memory: backfilled %d pre-journal raw entries', backfill.backfilled)
      if (resolved.seedFromAgentsMd) {
        const agentsMd = join(dshHome(), 'AGENTS.md')
        const seed = await readFile(agentsMd, 'utf8').catch(() => '')
        const seeded = await store.seedSummary(seed, resolved.maxBytes)
        const summary = await store.readSummary()
        // Initialize resync baselines for both fresh seeds and pre-fingerprint stores.
        if (seeded.seeded || state.agentsMdFingerprint === undefined || state.seededSummaryFingerprint === undefined) {
          state.agentsMdFingerprint = hashText(seed)
          state.seededSummaryFingerprint = hashText(summary)
          await store.writeState(state)
        }
      } else {
        await store.seedSummary('', resolved.maxBytes)
      }
      ownerInitialized = true
    })().finally(() => {
      ownerInitPromise = null
    })
    return ownerInitPromise
  }

  // The lock is attempted once per host process, so a predecessor that exits
  // just before this host boots would leave the plugin read-only forever: the
  // leftover lock is younger than the 60s stale window at startup, and nothing
  // retried once the host settled. Re-attempt on a bounded schedule until the
  // stale window has certainly elapsed, then finish the owner-only
  // initialization the read-only startup skipped.
  let lockRecovery = null
  const recoverLock = () => {
    if (lockRecovery === null) {
      lockRecovery = (async () => {
        if (lifecycle.signal.aborted) return false
        if (!store.lockOwner) {
          const result = await store.ensureLock()
          if (!result || result.owner !== true) return false
          if (typeof result.release === 'function') releaseLock = result.release
          ctx.logger.info('dsh-memory: took over the memory-dir lock from a stale holder')
        }
        syncScopedLockState()
        await initializeAsOwner()
        if (resolved.autoSummarize) requestConsolidation(globalRuntime)
        return true
      })().catch((error) => {
        recordError('lock-recovery', error)
        ctx.logger.warn('dsh-memory: lock recovery failed: %o', error)
        return false
      }).finally(() => {
        lockRecovery = null
      })
    }
    return lockRecovery
  }
  const lockRetryTimers = []
  const scheduleLockRecovery = (attempt) => {
    if (lifecycle.signal.aborted || store.lockOwner) return
    const delay = nextLockRetryDelay(attempt)
    if (delay === null) {
      ctx.logger.warn('dsh-memory: memory dir is still locked; staying read-only without further automatic retries')
      return
    }
    const timer = setTimeout(() => {
      recoverLock().then((acquired) => {
        if (!acquired) scheduleLockRecovery(attempt + 1)
      }).catch(() => scheduleLockRecovery(attempt + 1))
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    lockRetryTimers.push(timer)
  }

  store.chain = store.chain.then(async () => {
    if (lifecycle.signal.aborted) return
    const lock = await store.acquireLock()
    if (!lock.owner) {
      ctx.logger.warn('dsh-memory: memory dir locked by another process (%s); read-only until the stale window passes', lock.holder || 'unknown holder')
      scheduleLockRecovery(0)
      return
    }
    releaseLock = lock.release
    await initializeAsOwner()
  }).catch((error) => {
    recordError('startup', error)
    ctx.logger.warn('dsh-memory: seed failed: %o', error)
  })
  globalRuntimeReady = store.chain

  // Idle/startup drain. Consolidation used to run only when a turn was distilled
  // or a memory tool mutated the store, so a backlog left by the previous
  // process (or written by the standalone MCP server) could sit for days.
  // Both paths stay off when autoSummarize is disabled, skip non-owner
  // instances, and are cheap when nothing is due (consolidateNow returns before
  // any LLM call unless new rollout blocks or journal changes are pending).
  let idleTimer = null
  if (resolved.autoSummarize) {
    globalRuntimeReady.then(() => {
      if (lifecycle.signal.aborted || !store.lockOwner) return
      requestConsolidation(globalRuntime)
    }).catch(() => {})
    idleTimer = setInterval(() => {
      if (lifecycle.signal.aborted) return
      if (!store.lockOwner) {
        // Keep trying to take over a stale lock; recoverLock() also finishes the
        // owner-only initialization and requests the first consolidation.
        recoverLock().catch(() => false)
        return
      }
      requestConsolidation(globalRuntime)
      for (const runtime of runtimes.values()) requestConsolidation(runtime)
    }, CONSOLIDATE_INTERVAL_MS)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  ctx.effect(() => () => {
    lifecycle.abort(new Error('dsh-memory disposed'))
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // ignore individual disposal errors
      }
    }
    if (idleTimer !== null) clearInterval(idleTimer)
    for (const timer of lockRetryTimers) clearTimeout(timer)
    for (const entry of pendingTimers.values()) clearTimeout(entry.timer)
    pendingTimers.clear()
    lastSummarized.clear()
    summarizing.clear()
    if (releaseLock !== null) releaseLock().catch(() => {})
  })

  ctx.logger.info('dsh-memory ready (dir=%s, maxBytes=%d, consolidateMaxBytes=%d, keepSummaryVersions=%d, rawArchiveMaxBytes=%d, summaryMaxTokens=%d, consolidateMaxTokens=%d, llmRetries=%d, maxActiveSummaries=%d, scopedMemory=%s, captureSubagents=%s, injectTokens=%d, scopeMaxBytes=%d, redactSecrets=%s, autoSummarize=%s)', configuredDir, resolved.maxBytes, resolved.consolidateMaxBytes, resolved.keepSummaryVersions, resolved.rawArchiveMaxBytes, resolved.summaryMaxTokens, resolved.consolidateMaxTokens, resolved.llmRetries, resolved.maxActiveSummaries, String(resolved.scopedMemory), String(resolved.captureSubagents), resolved.injectTokens, resolved.scopeMaxBytes, String(resolved.redactSecrets), String(resolved.autoSummarize))
}

export function toolDefinitions(store, resolved, requestConsolidation, runtimeStats, stateRef, routeScope, ensureRuntime, runtimes) {
  const textOutput = (text) => [{ type: 'text', text }]
  const isReadOnlyScope = (key) => {
    const normalized = String(key).toLowerCase()
    return resolved.readOnlyScopes.includes('*') || resolved.readOnlyScopes.includes(normalized)
  }
  const assertWritableScope = (route) => {
    if (isReadOnlyScope(route.key)) throw new Error(`memory: scope ${route.key} is read-only`)
  }
  return [
    defineTool({
      name: 'memory_read',
      description: 'Read a memory summary (global or current workspace) bounded to the configured budget. Use it to recall user preferences, project facts, and reusable knowledge before answering.',
      parameters: {
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { type: 'string', required: true },
            version: { type: 'number', required: true },
            rawCount: { type: 'number', required: true },
            archivedCount: { type: 'number', required: true },
            truncated: { type: 'boolean', required: true },
            scope: { type: 'string', required: true }
          }
        },
        render: (_args, value) => textOutput(String(value.summary).length > 0 ? `Current memory summary (${value.scope}):\n\n${value.summary}` : `No memory summary yet (${value.scope}).`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_read: aborted')
        const route = await routeScope(args, exec)
        await ensureRuntime(route.runtime)
        const target = route.store
        const text = await target.readSummary()
        const budget = route.key === 'global' ? resolved.maxBytes : Math.min(resolved.maxBytes, resolved.scopeMaxBytes)
        const truncated = byteLength(text) > budget
        const archived = await target.archivedRawStats()
        return {
          summary: truncateUtf8(text, budget),
          version: summaryVersion(text),
          rawCount: (await target.readRawEntries()).length,
          archivedCount: archived.count,
          truncated,
          scope: route.key
        }
      }
    }),
    defineTool({
      name: 'memory_add',
      description: 'Store one durable fact in long-term memory (user preferences, project facts, decisions, conventions, errors and fixes). The fact becomes part of the global memory summary injected into future prompts.',
      parameters: {
        content: { type: 'string', required: true, description: 'The fact or preference to remember, one concise statement.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for later search, e.g. ["project", "preference"].' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
        importance: { type: 'number', description: 'Importance 0-3 (default 1); higher entries rank slightly higher in search.' },
        allowDuplicate: { type: 'boolean', description: 'Store even when a whitespace/case-normalized duplicate already exists (default false).' },
        allowSecret: { type: 'boolean', description: 'Store content that looks like a credential (default false; obvious keys/tokens are rejected).' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            ts: { type: 'string', required: true },
            duplicate: { type: 'boolean', required: true }
          }
        },
        render: (_args, value) => textOutput(value.duplicate ? `Duplicate of memory entry ${value.id} (${value.ts}); no new entry stored.` : `Saved memory entry ${value.id} at ${value.ts}.`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_add: aborted')
        const route = await routeScope(args, exec)
        assertWritableScope(route)
        await ensureRuntime(route.runtime)
        const content = validateContent(args && args.content !== undefined ? args.content : '')
        if (resolved.redactSecrets && args && args.allowSecret !== true) {
          const secrets = detectSecrets(content)
          if (secrets.length > 0) throw new Error(`memory_add: content looks like a credential (${secrets.map((item) => item.type).join(', ')}); pass allowSecret: true to store it`)
        }
        const tags = normalizeTags(args && args.tags)
        const importance = Number.isFinite(args && args.importance) ? Math.min(3, Math.max(0, Math.trunc(args.importance))) : 1
        const allowDuplicate = args && args.allowDuplicate === true
        const result = await route.store.withLock(async () => {
          if (!allowDuplicate) {
            const existing = await route.store.findDuplicate(content)
            if (existing !== undefined) return { id: existing.id, ts: existing.ts, duplicate: true }
          }
          const entry = await route.store.appendRawEntry({ content, tags, importance })
          await route.store.appendJournal({ op: 'add', id: entry.id, ts: entry.ts, entry })
          return { id: entry.id, ts: entry.ts, duplicate: false }
        })
        if (!result.duplicate) requestConsolidation(route.runtime)
        return result
      }
    }),
    defineTool({
      name: 'memory_update',
      description: 'Replace the content or tags of one raw memory entry by its id (ids come from memory_add or memory_search).',
      parameters: {
        id: { type: 'string', required: true, description: 'Entry id, e.g. mem-1a2b3c4d.' },
        content: { type: 'string', description: 'New content; omit to keep the current content.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'New tags; omit to keep the current tags.' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
        importance: { type: 'number', description: 'New importance 0-3; omit to keep the current value.' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            content: { type: 'string', required: true }
          }
        },
        render: (_args, value) => textOutput(`Updated memory entry ${value.id}.`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_update: aborted')
        const route = await routeScope(args, exec)
        assertWritableScope(route)
        const id = String(args && args.id !== undefined ? args.id : '').trim()
        if (id.length === 0) throw new Error('memory_update: id is required')
        const patch = {}
        if (args.content !== undefined) patch.content = validateContent(args.content)
        if (args.tags !== undefined) patch.tags = normalizeTags(args.tags)
        if (args.importance !== undefined) patch.importance = Math.min(3, Math.max(0, Math.trunc(args.importance)))
        const result = await route.store.withLock(async () => {
          const entry = await route.store.updateRawEntry(id, patch)
          await route.store.appendJournal({ op: 'update', id: entry.id, ts: entry.ts, entry })
          return { id: entry.id, content: entry.content }
        })
        requestConsolidation(route.runtime)
        return result
      }
    }),
    defineTool({
      name: 'memory_delete',
      description: 'Delete one raw memory entry by its id. Use it to remove stale or wrong facts.',
      parameters: {
        id: { type: 'string', required: true, description: 'Entry id to delete, e.g. mem-1a2b3c4d.' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true }
          }
        },
        render: (_args, value) => textOutput(`Deleted memory entry ${value.id}.`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_delete: aborted')
        const route = await routeScope(args, exec)
        assertWritableScope(route)
        const id = String(args && args.id !== undefined ? args.id : '').trim()
        if (id.length === 0) throw new Error('memory_delete: id is required')
        const result = await route.store.withLock(async () => {
          const entry = await route.store.deleteRawEntry(id)
          await route.store.appendJournal({ op: 'delete', id: entry.id, ts: entry.ts, entry })
          return { id }
        })
        requestConsolidation(route.runtime)
        return result
      }
    }),
    defineTool({
      name: 'memory_search',
      description: 'Search raw memory entries with ranked multi-keyword matching and optional tag filtering. Returns matching entries with ids, scores, and snippets so you can update or delete them.',
      parameters: {
        query: { type: 'string', required: true, description: 'Keywords to match against entry content and tags. Space-separated terms.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tag filter: only entries carrying at least one of these tags match.' },
        mode: { type: 'string', description: "Match mode: 'all' requires every query term to match (default), 'any' requires at least one." },
        fuzzy: { type: 'boolean', description: 'Allow zero-dependency typo/CJK fuzzy matching for missing query terms (default true).' },
        vector: { type: 'boolean', description: 'Also rank with local hashed-embedding cosine similarity (default false).' },
        limit: { type: 'number', description: 'Maximum number of matches, default 10.' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            matches: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  ts: { type: 'string', required: true },
                  score: { type: 'number', required: true },
                  snippet: { type: 'string', required: true },
                  tags: { type: 'array', items: { type: 'string' } }
                }
              }
            },
            scope: { type: 'string', required: true }
          }
        },
        render: (_args, value) => {
          const lines = value.matches.length === 0
            ? [`No matching memory entries (${value.scope}).`]
            : value.matches.map((match) => `- [${match.id}] (${match.ts}, score ${match.score}) ${match.snippet}`)
          return textOutput(lines.join('\n'))
        }
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_search: aborted')
        const route = await routeScope(args, exec)
        const query = String(args && args.query !== undefined ? args.query : '').trim()
        if (query.length === 0) throw new Error('memory_search: query must be a non-empty string')
        const limit = Number.isFinite(args && args.limit) ? Math.min(Math.max(1, Math.trunc(args.limit)), 50) : 10
        const mode = String(args && args.mode !== undefined ? args.mode : 'all').toLowerCase()
        if (mode !== 'all' && mode !== 'any') throw new Error("memory_search: mode must be 'all' or 'any'")
        const tags = Array.isArray(args && args.tags)
          ? args.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean).slice(0, 16)
          : []
        const fuzzy = args && args.fuzzy !== false
        const vector = args && args.vector === true
        const embedding = resolved.embeddingBaseURL.length > 0 && resolved.embeddingModel.length > 0
          ? { baseURL: resolved.embeddingBaseURL, apiKey: resolved.embeddingApiKey, model: resolved.embeddingModel }
          : undefined
        const hits = await route.store.searchRaw(query, { limit, tags, mode, fuzzy, vector, embedding })
        const terms = tokenizeQuery(query)
        return {
          scope: route.key,
          matches: hits.map(({ entry, score }) => ({
            id: entry.id,
            ts: entry.ts,
            score,
            snippet: makeSnippet(entry.content, terms),
            tags: entry.tags
          }))
        }
      }
    }),
    defineTool({
      name: 'memory_merge',
      description: 'Merge two or more active raw entries in one scope. keepId defaults to ids[0]; the longest normalized content, union of tags, and highest importance win. Other ids are deleted.',
      parameters: {
        ids: { type: 'array', items: { type: 'string' }, required: true, description: 'Entry ids to merge (at least two).' },
        keepId: { type: 'string', description: 'Which id survives; defaults to ids[0].' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            mergedIds: { type: 'array', items: { type: 'string' }, required: true },
            content: { type: 'string', required: true }
          }
        },
        render: (_args, value) => textOutput(`Merged ${value.mergedIds.length} entries into ${value.id}.`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_merge: aborted')
        const route = await routeScope(args, exec)
        assertWritableScope(route)
        await ensureRuntime(route.runtime)
        const ids = Array.isArray(args && args.ids) ? args.ids.map((id) => String(id).trim()).filter(Boolean) : []
        if (ids.length < 2) throw new Error('memory_merge: at least two entry ids are required')
        const keepId = String(args && args.keepId !== undefined ? args.keepId : ids[0]).trim()
        const result = await route.store.withLock(async () => {
          const { kept, removed } = await route.store.mergeRawEntries(ids, keepId)
          await route.store.appendJournal({ op: 'update', id: kept.id, ts: kept.ts, entry: kept })
          for (const entry of removed) await route.store.appendJournal({ op: 'delete', id: entry.id, ts: entry.ts, entry })
          return { id: kept.id, mergedIds: [kept.id, ...removed.map((entry) => entry.id)], content: kept.content }
        })
        requestConsolidation(route.runtime)
        return result
      }
    }),
    defineTool({
      name: 'memory_review',
      description: 'List memory entries for review: oldest first, optionally filtered to entries older than olderThanDays. Use memory_update/memory_delete after reviewing; nothing is deleted automatically.',
      parameters: {
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
        limit: { type: 'number', description: 'Maximum candidates, default 20 (max 100).' },
        olderThanDays: { type: 'number', description: 'Only include entries older than this many days.' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope: { type: 'string', required: true },
            candidates: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  ts: { type: 'string', required: true },
                  content: { type: 'string', required: true },
                  tags: { type: 'array', items: { type: 'string' } },
                  importance: { type: 'number', required: true }
                }
              }
            },
            nearDuplicates: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ids: { type: 'array', items: { type: 'string' }, required: true }
                }
              }
            }
          }
        },
        render: (_args, value) => {
          const lines = value.candidates.length === 0
            ? [`No memory entries need review (${value.scope}).`]
            : value.candidates.map((entry) => `- [${entry.id}] (${entry.ts}, importance ${entry.importance}) ${entry.content}`)
          for (const group of value.nearDuplicates) lines.push(`near-duplicate group: ${group.ids.join(', ')}`)
          return textOutput(lines.join('\n'))
        }
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_review: aborted')
        const route = await routeScope(args, exec)
        await ensureRuntime(route.runtime)
        const limit = Number.isFinite(args && args.limit) ? Math.min(Math.max(1, Math.trunc(args.limit)), 100) : 20
        const olderThanDays = Number.isFinite(args && args.olderThanDays) ? Math.max(0, args.olderThanDays) : 0
        const entries = (await route.store.readRawEntries()).concat(await route.store.readArchivedEntries())
        const cutoff = olderThanDays > 0 ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000 : undefined
        const candidates = entries
          .filter((entry) => {
            if (cutoff === undefined) return true
            const parsed = Date.parse(`${String(entry.ts).replace(' ', 'T')}Z`)
            return Number.isFinite(parsed) && parsed < cutoff
          })
          .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
          .slice(0, limit)
          .map(({ id, ts, content, tags, importance }) => ({ id, ts, content, tags, importance: Number.isFinite(importance) ? importance : 1 }))
        return { scope: route.key, candidates, nearDuplicates: findNearDuplicateGroups(entries) }
      }
    }),
    defineTool({
      name: 'memory_export',
      description: 'Export the selected memory scope to a Codex-compatible directory: writes memory_summary.md and raw_memories.md (active + archived raw entries). Existing files are kept unless overwrite is true.',
      parameters: {
        targetDir: { type: 'string', required: true, description: 'Destination directory (created when missing).' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
        overwrite: { type: 'boolean', description: 'Overwrite existing target files (default false).' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            targetDir: { type: 'string', required: true },
            scope: { type: 'string', required: true },
            entries: { type: 'number', required: true },
            summaryBytes: { type: 'number', required: true }
          }
        },
        render: (_args, value) => textOutput(`Exported memory scope ${value.scope} to ${value.targetDir} (${value.entries} raw entries, summary ${value.summaryBytes} bytes).`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_export: aborted')
        const route = await routeScope(args, exec)
        await ensureRuntime(route.runtime)
        const rawTarget = String(args && args.targetDir !== undefined ? args.targetDir : '').trim()
        if (rawTarget.length === 0) throw new Error('memory_export: targetDir is required')
        const targetDir = resolve(rawTarget)
        const summaryPath = join(targetDir, SUMMARY_FILE)
        const rawPath = join(targetDir, RAW_FILE)
        const overwrite = args && args.overwrite === true
        if (!overwrite && (existsSync(summaryPath) || existsSync(rawPath))) {
          throw new Error('memory_export: target files already exist; pass overwrite: true')
        }
        await mkdir(targetDir, { recursive: true })
        const summary = await route.store.readSummary()
        const active = await route.store.readRawEntries()
        const archived = await route.store.readArchivedEntries()
        const entries = active.concat(archived)
        await writeFile(summaryPath, summary.length > 0 ? summary : '', 'utf8')
        await writeFile(rawPath, serializeRaw(entries), 'utf8')
        return { targetDir, scope: route.key, entries: entries.length, summaryBytes: byteLength(summary) }
      }
    }),
    defineTool({
      name: 'memory_import',
      description: 'Import Codex-compatible raw_memories.md entries into the selected scope. Entries receive new ids; with merge: false the target raw file is replaced first.',
      parameters: {
        sourceDir: { type: 'string', required: true, description: 'Directory containing raw_memories.md.' },
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." },
        merge: { type: 'boolean', description: 'Append to existing entries (default true). false replaces the target raw file.' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope: { type: 'string', required: true },
            imported: { type: 'number', required: true }
          }
        },
        render: (_args, value) => textOutput(`Imported ${value.imported} raw memory entries into scope ${value.scope}.`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_import: aborted')
        const route = await routeScope(args, exec)
        assertWritableScope(route)
        await ensureRuntime(route.runtime)
        const rawSource = String(args && args.sourceDir !== undefined ? args.sourceDir : '').trim()
        if (rawSource.length === 0) throw new Error('memory_import: sourceDir is required')
        const sourceDir = resolve(rawSource)
        const text = await readFile(join(sourceDir, RAW_FILE), 'utf8').catch((error) => {
          if (error && error.code === 'ENOENT') throw new Error('memory_import: raw_memories.md not found in sourceDir')
          throw error
        })
        const parsed = parseRaw(text)
        if (parsed.length === 0) throw new Error('memory_import: source contains no memory entries')
        const entries = parsed.map((entry) => ({ content: validateContent(entry.content), tags: normalizeTags(entry.tags) }))
        const replace = args && args.merge === false
        let imported = 0
        await route.store.withLock(async () => {
          if (replace) await route.store.writeAtomic(RAW_FILE, serializeRaw([]))
          for (const entry of entries) {
            const saved = await route.store.appendRawEntry(entry)
            await route.store.appendJournal({ op: 'add', id: saved.id, ts: saved.ts, entry: saved })
            imported += 1
          }
        })
        requestConsolidation(route.runtime)
        return { scope: route.key, imported }
      }
    }),
    defineTool({
      name: 'memory_stats',
      description: 'Report memory store health: summary size and version, raw entry count and size, rollout files, journal cursor, last consolidation time, and active background work.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            memoryDir: { type: 'string', required: true },
            summaryBytes: { type: 'number', required: true },
            summaryVersion: { type: 'number', required: true },
            summaryOverBudget: { type: 'boolean', required: true },
            summaryBudgetRatio: { type: 'number' },
            summaryHighWater: { type: 'boolean' },
            injectedBytes: { type: 'number' },
            injectionTruncated: { type: 'boolean' },
            lastConsolidationTruncatedAt: { type: 'number' },
            lastConsolidationPrunedAt: { type: 'number' },
            lastPrune: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    beforeBytes: { type: 'number', required: true },
                    afterBytes: { type: 'number', required: true },
                    targetBytes: { type: 'number', required: true },
                    targetChars: { type: 'number', required: true },
                    at: { type: 'number', required: true }
                  }
                },
                { type: 'null' }
              ]
            },
            rolloutWindow: {
              type: 'object',
              additionalProperties: false,
              properties: {
                files: { type: 'number', required: true },
                limit: { type: 'number', required: true },
                overflow: { type: 'boolean', required: true }
              }
            },
            rawCount: { type: 'number', required: true },
            rawBytes: { type: 'number', required: true },
            rolloutFiles: { type: 'number', required: true },
            journalEvents: { type: 'number', required: true },
            journalCursor: { type: 'number', required: true },
            lastConsolidatedAt: { type: 'number', required: true },
            activeSummaries: { type: 'number', required: true },
            consolidating: { type: 'boolean', required: true },
            summaryHistoryFiles: { type: 'number', required: true },
            keepSummaryVersions: { type: 'number', required: true },
            archivedRawCount: { type: 'number', required: true },
            archivedRawBytes: { type: 'number', required: true },
            rawArchiveMaxBytes: { type: 'number', required: true },
            llmCalls: { type: 'number', required: true },
            llmMs: { type: 'number', required: true },
            llmFailures: { type: 'number', required: true },
            maxActiveSummaries: { type: 'number', required: true },
            lockOwner: { type: 'boolean', required: true },
            scopeCount: { type: 'number', required: true },
            errorCount: { type: 'number', required: true },
            summarizeDebounceMs: { type: 'number', required: true },
            summaryMaxTokens: { type: 'number', required: true },
            consolidateMaxTokens: { type: 'number', required: true },
            configAlerts: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  key: { type: 'string', required: true },
                  configured: { type: 'number', required: true },
                  effective: { type: 'number', required: true },
                  reason: { type: 'string', required: true }
                }
              }
            },
            summarizeSkipCounts: {
              type: 'object',
              required: true,
              additionalProperties: true
            },
            lastSummarizeSkip: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    reason: { type: 'string', required: true },
                    at: { type: 'number', required: true },
                    sessionId: { type: 'string' }
                  }
                },
                { type: 'null' }
              ],
              required: true
            },
            lastError: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    kind: { type: 'string' },
                    message: { type: 'string' },
                    at: { type: 'number' }
                  }
                },
                { type: 'null' }
              ],
              required: true
            },
            scopes: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  key: { type: 'string', required: true },
                  rawCount: { type: 'number', required: true },
                  summaryVersion: { type: 'number', required: true },
                  journalCursor: { type: 'number', required: true },
                  consolidating: { type: 'boolean', required: true },
                  readOnly: { type: 'boolean', required: true }
                }
              }
            }
          }
        },
        render: (_args, value) => textOutput([
          `memory dir: ${value.memoryDir}`,
          `summary: ${value.summaryBytes} bytes, v${value.summaryVersion}${value.summaryOverBudget ? ' (over budget)' : ''}${value.summaryHighWater ? ` (high water ${Math.round((value.summaryBudgetRatio ?? 0) * 100)}%)` : ''}`,
          `injection: ${value.injectedBytes ?? 0} bytes${value.injectionTruncated ? ' (budget-truncated)' : ''}`,
          `raw entries: ${value.rawCount} (${value.rawBytes} bytes)`,
          `rollout files: ${value.rolloutFiles}${value.rolloutWindow !== undefined ? ` (window ${value.rolloutWindow.limit}${value.rolloutWindow.overflow ? ', OVERFLOW' : ''})` : ''}`,
          `journal events: ${value.journalEvents} (cursor ${value.journalCursor})`,
          `last consolidation: ${value.lastConsolidatedAt > 0 ? new Date(value.lastConsolidatedAt).toISOString() : 'never'}${value.lastPrune ? `, prune ${value.lastPrune.beforeBytes}->${value.lastPrune.afterBytes} B (target ${value.lastPrune.targetBytes} B / ${value.lastPrune.targetChars} chars)` : ''}${value.lastConsolidationPrunedAt > 0 ? `, pruned @ ${new Date(value.lastConsolidationPrunedAt).toISOString()}` : ''}${value.lastConsolidationTruncatedAt > 0 ? `, truncated @ ${new Date(value.lastConsolidationTruncatedAt).toISOString()}` : ''}`,
          `active summaries: ${value.activeSummaries}, consolidating: ${value.consolidating}`,
          `summary history: ${value.summaryHistoryFiles} files (keep ${value.keepSummaryVersions})`,
          `archived raw entries: ${value.archivedRawCount} (${value.archivedRawBytes} bytes, archive budget ${value.rawArchiveMaxBytes})`,
          `llm calls: ${value.llmCalls} (${value.llmMs} ms, ${value.llmFailures} failures)`,
          `summary queue: ${value.activeSummaries}/${value.maxActiveSummaries}, lock owner: ${value.lockOwner}`,
          `scopes (${value.scopeCount}): ${value.scopes.map((item) => `${item.key}(raw ${item.rawCount}, v${item.summaryVersion}, cursor ${item.journalCursor}${item.readOnly ? ', read-only' : ''}${item.consolidating ? ', consolidating' : ''})`).join('; ') || 'none'}`,
          `errors: ${value.errorCount}${value.lastError && value.lastError.kind ? `, last ${value.lastError.kind}: ${value.lastError.message}` : ''}`,
          `summarize: debounce ${value.summarizeDebounceMs} ms, skips ${JSON.stringify(value.summarizeSkipCounts)}${value.lastSummarizeSkip ? `, last ${value.lastSummarizeSkip.reason} @ ${new Date(value.lastSummarizeSkip.at).toISOString()}` : ''}`
        ].join('\n'))
      },
      async execute(_args, exec) {
        if (exec.signal.aborted) throw new Error('memory_stats: aborted')
        const [summary, raw, persisted, journal, summaryBytes, rawBytes, rolloutFiles, summaryHistory, archivedRaw] = await Promise.all([
          store.readSummary(),
          store.readRawEntries(),
          store.readState(),
          store.readJournal(0),
          store.fileBytes(SUMMARY_FILE),
          store.fileBytes(RAW_FILE),
          store.rolloutFileCount(),
          store.listSummaryHistory(),
          store.archivedRawStats()
        ])
        const scopeEntries = []
        for (const runtime of runtimes.values()) {
          await ensureRuntime(runtime)
          const [scopedSummary, scopedState, scopedRaw] = await Promise.all([
            runtime.store.readSummary(),
            runtime.store.readState(),
            runtime.store.readRawEntries()
          ])
          scopeEntries.push({
            key: runtime.key,
            rawCount: scopedRaw.length,
            summaryVersion: summaryVersion(scopedSummary),
            journalCursor: scopedState.journalCursor,
            consolidating: runtime.consolidating,
            readOnly: isReadOnlyScope(runtime.key)
          })
        }
        scopeEntries.sort((a, b) => (a.key === 'global' ? -1 : b.key === 'global' ? 1 : a.key.localeCompare(b.key)))
        const budget = budgetState(summaryBytes, resolved.maxBytes)
        const window = rolloutWindowState(rolloutFiles, MAX_ROLLOUT_FILES)
        return {
          memoryDir: store.dir,
          summaryBytes,
          summaryVersion: summaryVersion(summary),
          summaryOverBudget: budget.overBudget,
          summaryBudgetRatio: budget.ratio,
          summaryHighWater: budget.highWater,
          injectedBytes: runtimeStats.injectedBytes,
          injectionTruncated: runtimeStats.injectionTruncated,
          lastConsolidationTruncatedAt: runtimeStats.lastConsolidationTruncatedAt,
          lastConsolidationPrunedAt: runtimeStats.lastConsolidationPrunedAt,
          lastPrune: runtimeStats.lastPrune,
          rolloutWindow: window,
          rawCount: raw.length,
          rawBytes,
          rolloutFiles,
          journalEvents: journal.events.length,
          journalCursor: persisted.journalCursor,
          lastConsolidatedAt: persisted.lastConsolidatedAt,
          activeSummaries: runtimeStats.activeSummaries,
          consolidating: runtimeStats.consolidating,
          summaryHistoryFiles: summaryHistory.length,
          keepSummaryVersions: resolved.keepSummaryVersions,
          archivedRawCount: archivedRaw.count,
          archivedRawBytes: archivedRaw.bytes,
          rawArchiveMaxBytes: resolved.rawArchiveMaxBytes,
          llmCalls: runtimeStats.llmCalls,
          llmMs: runtimeStats.llmMs,
          llmFailures: runtimeStats.llmFailures,
          maxActiveSummaries: resolved.maxActiveSummaries,
          lockOwner: store.lockOwner !== false,
          scopeCount: scopeEntries.length,
          errorCount: runtimeStats.errorCount,
          lastError: runtimeStats.lastError !== null ? { kind: runtimeStats.lastError.kind, message: runtimeStats.lastError.message, at: runtimeStats.lastError.at } : null,
          summarizeDebounceMs: resolved.summarizeDebounceMs,
          summaryMaxTokens: resolved.summaryMaxTokens,
          consolidateMaxTokens: resolved.consolidateMaxTokens,
          configAlerts: resolved.configAlerts ?? [],
          summarizeSkipCounts: runtimeStats.summarizeSkipCounts,
          lastSummarizeSkip: runtimeStats.lastSummarizeSkip !== null
            ? { reason: runtimeStats.lastSummarizeSkip.reason, at: runtimeStats.lastSummarizeSkip.at, ...runtimeStats.lastSummarizeSkip.sessionId === undefined ? {} : { sessionId: runtimeStats.lastSummarizeSkip.sessionId } }
            : null,
          scopes: scopeEntries
        }
      }
    }),
    defineTool({
      name: 'memory_browse',
      description: 'Write a self-contained interactive HTML browser (scope switcher, entry filter, summary and version history) for every known memory scope.',
      parameters: {
        targetDir: { type: 'string', required: true, description: 'Destination directory for memory-browser.html.' },
        overwrite: { type: 'boolean', description: 'Overwrite an existing memory-browser.html (default false).' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: { type: 'string', required: true },
            scopeCount: { type: 'number', required: true },
            entryCount: { type: 'number', required: true }
          }
        },
        render: (_args, value) => textOutput(`Wrote memory browser to ${value.file} (${value.scopeCount} scopes, ${value.entryCount} raw entries).`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_browse: aborted')
        const rawTarget = String(args && args.targetDir !== undefined ? args.targetDir : '').trim()
        if (rawTarget.length === 0) throw new Error('memory_browse: targetDir is required')
        const targetDir = resolve(rawTarget)
        const file = join(targetDir, 'memory-browser.html')
        if (existsSync(file) && args && args.overwrite !== true) throw new Error('memory_browse: memory-browser.html already exists; pass overwrite: true')
        const scopes = []
        for (const runtime of runtimes.values()) {
          await ensureRuntime(runtime)
          const summary = await runtime.store.readSummary()
          const raw = (await runtime.store.readRawEntries()).concat(await runtime.store.readArchivedEntries())
          const history = await runtime.store.listSummaryHistory()
          scopes.push({
            key: runtime.key,
            summary,
            raw: raw.map(({ id, ts, content, tags, importance }) => ({ id, ts, content, tags, importance: Number.isFinite(importance) ? importance : 1 })),
            history: history.map(({ version, file: name, mtime, bytes }) => ({ version, file: name, mtime, bytes }))
          })
        }
        const snapshot = buildBrowserSnapshot({ memoryDir: store.dir, generatedAt: new Date().toISOString(), scopes })
        await mkdir(targetDir, { recursive: true })
        await writeFile(file, renderMemoryHtml(snapshot), 'utf8')
        const entryCount = scopes.reduce((sum, scope) => sum + scope.raw.length, 0)
        return { file, scopeCount: scopes.length, entryCount }
      }
    }),
    defineTool({
      name: 'memory_history',
      description: 'List retained summary versions for the selected scope (newest first). Use memory_rollback with a version to restore one.',
      parameters: {
        scope: { type: 'string', description: "Memory scope: 'global', 'workspace' (default), or 'project' (nearest git root of the session cwd)." }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope: { type: 'string', required: true },
            versions: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  version: { type: 'number', required: true },
                  file: { type: 'string', required: true },
                  mtime: { type: 'number', required: true },
                  bytes: { type: 'number', required: true }
                }
              }
            }
          }
        },
        render: (_args, value) => {
          const lines = value.versions.length === 0
            ? [`No retained summary versions (${value.scope}).`]
            : value.versions.map((item) => `- v${item.version} ${item.file} (${item.bytes} bytes, ${new Date(item.mtime).toISOString()})`)
          return textOutput(lines.join('\n'))
        }
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_history: aborted')
        const route = await routeScope(args, exec)
        await ensureRuntime(route.runtime)
        const history = await route.store.listSummaryHistory()
        return {
          scope: route.key,
          versions: history.map(({ version, file, mtime, bytes }) => ({ version, file, mtime, bytes }))
        }
      }
    }),
    defineTool({
      name: 'memory_rollback',
      description: 'Restore the global memory summary to a previously retained version. Versions are archived before every consolidation and rollback, so the operation is reversible.',
      parameters: {
        version: { type: 'number', required: true, description: 'Summary version to restore, e.g. 2.' }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            restoredVersion: { type: 'number', required: true },
            sourceFile: { type: 'string', required: true },
            bytes: { type: 'number', required: true }
          }
        },
        render: (_args, value) => textOutput(`Restored memory summary v${value.restoredVersion} from ${value.sourceFile} (${value.bytes} bytes).`)
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('memory_rollback: aborted')
        assertWritableScope({ key: 'global' })
        const version = Number.isFinite(args && args.version) ? Math.trunc(args.version) : 0
        if (version < 1) throw new Error('memory_rollback: version must be a positive integer')
        const match = await store.latestSummaryHistory(version)
        if (match === null) throw new Error(`memory_rollback: no retained summary version ${version}`)
        return store.withLock(async () => {
          await store.archiveCurrentSummary(resolved.keepSummaryVersions)
          const bounded = truncateUtf8Markdown(match.text, resolved.maxBytes)
          const restoredVersion = summaryVersion(bounded)
          if (!bounded.startsWith(SUMMARY_HEADER) || restoredVersion < 1) throw new Error('memory_rollback: retained summary is invalid')
          await store.writeAtomic(SUMMARY_FILE, bounded.trimEnd() + '\n')
          stateRef.state.version = restoredVersion
          await store.writeState(stateRef.state)
          return { restoredVersion: stateRef.state.version, sourceFile: match.file, bytes: byteLength(bounded) }
        })
      }
    }),
    defineTool({
      name: 'memory_sync',
      description: 'Re-import AGENTS.md into the memory summary when the source changed. Imports only if the current summary is still the untouched seeded version; if both changed, reports a conflict instead of overwriting edits.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
            conflict: { type: 'boolean', required: true },
            version: { type: 'number', required: true },
            summaryVersion: { type: 'number', required: true }
          }
        },
        render: (_args, value) => textOutput(`memory_sync: ${value.status} (conflict=${value.conflict}, summary v${value.summaryVersion})`)
      },
      async execute(_args, exec) {
        if (exec.signal.aborted) throw new Error('memory_sync: aborted')
        assertWritableScope({ key: 'global' })
        if (!resolved.seedFromAgentsMd) throw new Error('memory_sync: seedFromAgentsMd is disabled')
        const agentsMd = join(dshHome(), 'AGENTS.md')
        const seed = await readFile(agentsMd, 'utf8').catch(() => '')
        const sourceFingerprint = hashText(seed)
        const summary = await store.readSummary()
        const summaryFingerprint = hashText(summary)
        const baselineSource = stateRef.state.agentsMdFingerprint
        const baselineSummary = stateRef.state.seededSummaryFingerprint
        const currentVersion = summaryVersion(summary)
        if (baselineSource === undefined || baselineSummary === undefined) {
          return store.withLock(async () => {
            stateRef.state.agentsMdFingerprint = sourceFingerprint
            stateRef.state.seededSummaryFingerprint = summaryFingerprint
            await store.writeState(stateRef.state)
            return { status: 'baseline-initialized', conflict: false, version: currentVersion, summaryVersion: currentVersion }
          })
        }
        if (sourceFingerprint === baselineSource) {
          return { status: 'up-to-date', conflict: false, version: currentVersion, summaryVersion: currentVersion }
        }
        if (summaryFingerprint !== baselineSummary) {
          return { status: 'conflict', conflict: true, version: currentVersion, summaryVersion: currentVersion }
        }
        const nextVersion = currentVersion + 1
        return store.withLock(async () => {
          await store.writeSeedSummary(seed, resolved.maxBytes, nextVersion)
          const newSummary = await store.readSummary()
          stateRef.state.agentsMdFingerprint = sourceFingerprint
          stateRef.state.seededSummaryFingerprint = hashText(newSummary)
          await store.writeState(stateRef.state)
          return { status: 'imported', conflict: false, version: nextVersion, summaryVersion: nextVersion }
        })
      }
    })
  ]
}
