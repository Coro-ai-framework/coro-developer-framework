// ── Runner Local HTTP Server ──────────────────────────────────────────────────
//
// A lightweight Express server that runs on the developer's machine. It serves
// the dashboard at `/dashboard/` and exposes a REST API for CLI commands and
// the dashboard to dispatch jobs, check status, stream logs, and edit
// configuration. State is backed by either the cloud (hybrid mode) or local
// SQLite (local mode) — the server is identical in both cases.

import express, { Request, Response } from 'express'
import http from 'http'
import path from 'path'
import os from 'os'
import fs from 'fs'
import { spawn } from 'child_process'
import { Logger } from 'pino'
import type { Dispatcher } from '../jobs/dispatcher'
import type { StateBackend } from '../state/backend'
import type { PluginRegistry } from '../plugins/registry'
import type { RunnerContext } from '../jobs/runner'
import type { PluginRuntime } from '../plugins/types'
import { reloadRunnerState, type ReloadResult } from './config-reload'
import {
  loadLocalConfig,
  loadLocalConfigRaw,
  saveLocalConfig,
  validateLocalConfig,
  defaultConfigPath,
  detectMode,
  resolveIntelligenceDir,
  resolveDecisionConfig,
  resolveUpstreamConfig,
  resolveWorkingDir as resolveLocalWorkingDir,
  type LocalConfig,
} from '../config/local-config'
import { describeTicketingPresets, resolveTicketingPolicy } from '../config/ticketing'
import type { PhaseExecutorRuntime, PluginMcpServerConfig } from '@coro-ai/plugin-sdk'
import { z } from 'zod'
import { createJobInput, type CreateJobRequest } from '../jobs/creation'
import { ensureReviewEngine, getReviewRuntime, syncReviewEngine } from '../reviews/engine'
import { parsePrUrl } from '../reviews/id'
import { describePrReadError } from '../reviews/pr-read-error'
import type { ScmPluginRuntime } from '../plugins/types'
import { resolvePrimaryRepoCheckout } from '../jobs/workspace-layout'
import { computeJobDiff, emptyJobDiff, resolveDiffBase } from '../jobs/job-diff'
import { ArtifactPathEscapeError, resolveJobArtifactPath } from '../jobs/artifact-content'
import { detectEditors, openInEditor, revealFolder } from './open-editor'
import { assertJobPluginRequirements, PluginPreflightError } from '../jobs/plugin-preflight'
import { incrementCoachModeRunCount } from '../config/coach-mode'
import { registerIntakeRoutes } from '../intake/routes'
import { intakeTurnActive } from '../intake/session-store'
import { listPendingIntakePermissions } from '../intake/permissions'
import { WorklistService } from './worklist'
import { toJobListView } from './job-list-view'
import { JobType, WORKFLOWS_DIR, type Job, type CampaignChild, type Insight, type InsightLayer, type InsightStatus } from '@coro-ai/cloud-protocol'
import { REVIEW_MARKER_PREFIX, STATUS_AWAITING_DEVELOPER_INPUT, reviewMarker, type PrReview, type ReviewVerdict } from '@coro-ai/cloud-protocol'
import { isStoppedStatus } from '../jobs/helpers'
import {
  assertRetrospectiveTiersAvailable,
  buildRetrospectiveJobInput,
  findActiveRetrospective,
  normalizeRetrospectiveTiers,
  summarizeRetrospective,
  type RetrospectiveRequest,
} from '../jobs/retrospective'
import { resolveDashboardDist } from '../dashboard-dist'
import { formatSseFrame } from './sse'
import { resolveLogReplayStart } from './log-tail'
import { listBuiltinPluginMetadata, BUILTIN_PLUGIN_IDS_BY_KIND } from '../plugins/builtin'
import {
  isRedacted,
  mergePluginConfig,
  redactPluginConfig,
  redactSecret,
} from '../plugins/redaction'
import { discoverWorkflows } from '../workflow-discovery'
import { loadWorkflowConfigFromRoots } from '../workflow-parser'
import { buildIntelligenceCatalogue } from '../intelligence-catalogue'
import { inferKind, validateArtefact } from '../intelligence-validator'
import { LAYER_FILES, getBaseLayerRoot } from '@coro-ai/intelligence-base'
import { resolveGuardrails } from '../guardrails'

export interface RunnerServerOptions {
  port: number
  dispatcher: Dispatcher
  stateBackend: StateBackend
  logger: Logger
  mode?: 'hybrid' | 'local'
  /**
   * The runner's process-wide tenant. Used to scope tenant-aware
   * read endpoints (e.g. `GET /proposals`) without requiring callers
   * to know the synthesised solo-tenant id.
   */
  tenantId?: string
  /**
   * Active plugin registry — populated at bootstrap. The server's
   * `/plugins` endpoint introspects it so the dashboard can render
   * plugin lists, manifests, and config schemas without hardcoding
   * provider names.
   */
  plugins?: PluginRegistry
  /**
   * Live `RunnerContext` reference. Required for the hot-reload path
   * triggered after `PUT /config` / `POST /plugins/install`: the
   * server mutates `ctx.settings` / `ctx.gitClient` / `ctx.plugins`
   * field-by-field on the same reference so the Dispatcher (which
   * holds `ctx` privately) picks up the new values for the next job
   * without a runner restart. Optional purely for back-compat with
   * tests that exercise the server in isolation.
   */
  runnerCtx?: RunnerContext
}

// Secret redaction round-trip lives in `plugins/redaction.ts` so the save
// path and the probe path can never drift apart again — they previously used
// different placeholders, which made "Test connection" probe with a mask.

/**
 * Drop `undefined`-valued keys from a partial-update payload before
 * merging it into the existing config. JS spread-merge would otherwise
 * overwrite `existing.foo = 'bar'` with `undefined` when the dashboard
 * sends `{ foo: undefined }` (e.g. when a path field was left blank
 * and the user only meant to update a sibling field).
 */
function omitUndefined<T extends Record<string, unknown>>(obj: T | undefined): Partial<T> {
  if (!obj) return {}
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v
  }
  return out
}

/**
 * Strip nested objects whose required fields are missing/empty.
 *
 * The dashboard sends `{ intelligence: { dir: undefined }, paths: { workingDir: undefined } }`
 * when those fields are blank. If we wrote that as-is, the next read would
 * fail zod validation and every `/config` call afterwards would 500.
 *
 * Rule: an optional sub-object should be dropped entirely if it has no
 * meaningful content. The top-level shape stays a `LocalConfig`.
 */
function pruneEmptyConfigSections(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config }

  // Intelligence: keep the block if ANY field carries a value. Drop
  // only-undefined / only-empty-string entries so the file we write is
  // round-trippable, but never throw away a `gitRemote` just because
  // `dir` is left to default.
  const intelligence = out.intelligence as { dir?: unknown; gitRemote?: unknown } | undefined
  if (intelligence) {
    const cleaned: Record<string, string> = {}
    if (typeof intelligence.dir === 'string' && intelligence.dir.length > 0) {
      cleaned['dir'] = intelligence.dir
    }
    if (typeof intelligence.gitRemote === 'string' && intelligence.gitRemote.length > 0) {
      cleaned['gitRemote'] = intelligence.gitRemote
    }
    if (Object.keys(cleaned).length === 0) delete out.intelligence
    else out.intelligence = cleaned
  }

  const paths = out.paths as { workingDir?: unknown } | undefined
  if (paths) {
    const hasWorkingDir = typeof paths.workingDir === 'string' && paths.workingDir.length > 0
    if (!hasWorkingDir) delete out.paths
  }

  const git = out.git as
    | { provider?: unknown; username?: unknown; token?: unknown; workspace?: unknown }
    | undefined
  if (git) {
    const hasProvider = typeof git.provider === 'string' && git.provider.length > 0
    const hasUsername = typeof git.username === 'string' && git.username.length > 0
    const hasToken = typeof git.token === 'string' && git.token.length > 0
    if (!hasProvider || !hasUsername || !hasToken) delete out.git
  }

  const cloud = out.cloud as { url?: unknown; token?: unknown } | undefined
  if (cloud) {
    const hasUrl = typeof cloud.url === 'string' && cloud.url.length > 0
    const hasToken = typeof cloud.token === 'string' && cloud.token.length > 0
    if (!hasUrl || !hasToken) delete out.cloud
  }

  // Upstream: `repoUrl` is what switches the feature on, so a block
  // without one is dead weight — and keeping a stale fork owner or cap
  // around would make the settings form look configured when it is not.
  const upstream = out.upstream as { repoUrl?: unknown } | undefined
  if (upstream) {
    const hasRepoUrl = typeof upstream.repoUrl === 'string' && upstream.repoUrl.length > 0
    if (!hasRepoUrl) delete out.upstream
  }

  // Decision layer: `mode` is the switch. A block that is off (or has no
  // mode) and no API key is dead weight — drop it so a blank form does
  // not persist `{ decision: { mode: 'off' } }`.
  const decision = out.decision as { mode?: unknown; apiKey?: unknown } | undefined
  if (decision) {
    const mode = typeof decision.mode === 'string' ? decision.mode : ''
    const hasKey = typeof decision.apiKey === 'string' && decision.apiKey.length > 0
    if ((!mode || mode === 'off') && !hasKey) delete out.decision
  }

  // Tracker block: keep only the section relevant to the chosen provider
  // so we never persist stale Jira creds after the user switches to Linear
  // (and vice-versa). When provider is `none` or unset we drop the whole
  // block — the factory falls back to inference, which is what the user
  // expects when they intentionally clear the form.
  const tracker = out.tracker as
    | {
        provider?: unknown
        jira?: { baseUrl?: unknown; username?: unknown; apiToken?: unknown } | undefined
        linear?: { apiKey?: unknown; teamKey?: unknown } | undefined
      }
    | undefined
  if (tracker) {
    const provider = typeof tracker.provider === 'string' ? tracker.provider : ''
    const cleaned: Record<string, unknown> = {}
    if (provider) cleaned['provider'] = provider

    if (provider === 'jira' && tracker.jira) {
      const jira: Record<string, string> = {}
      if (typeof tracker.jira.baseUrl === 'string' && tracker.jira.baseUrl.length > 0) jira['baseUrl'] = tracker.jira.baseUrl
      if (typeof tracker.jira.username === 'string' && tracker.jira.username.length > 0) jira['username'] = tracker.jira.username
      if (typeof tracker.jira.apiToken === 'string' && tracker.jira.apiToken.length > 0) jira['apiToken'] = tracker.jira.apiToken
      if (Object.keys(jira).length > 0) cleaned['jira'] = jira
    }

    if (provider === 'linear' && tracker.linear) {
      const linear: Record<string, string> = {}
      if (typeof tracker.linear.apiKey === 'string' && tracker.linear.apiKey.length > 0) linear['apiKey'] = tracker.linear.apiKey
      if (typeof tracker.linear.teamKey === 'string' && tracker.linear.teamKey.length > 0) linear['teamKey'] = tracker.linear.teamKey
      if (Object.keys(linear).length > 0) cleaned['linear'] = linear
    }

    if (Object.keys(cleaned).length === 0 || provider === 'none') {
      delete out.tracker
    } else {
      out.tracker = cleaned
    }
  }

  // Plugins block: drop installed entries with no config and `enabled !== false`
  // is harmless to persist. We always drop entries that have neither config
  // keys nor an explicit enabled flag so the file stays tidy.
  const plugins = out.plugins as
    | { defaults?: { scm?: unknown; tracker?: unknown }; installed?: Record<string, { enabled?: unknown; config?: unknown }> }
    | undefined
  if (plugins) {
    const cleaned: { defaults?: Record<string, string>; installed: Record<string, { enabled?: boolean; config: Record<string, unknown> }> } = {
      installed: {},
    }
    if (plugins.defaults) {
      const d: Record<string, string> = {}
      if (typeof plugins.defaults.scm === 'string' && plugins.defaults.scm.length > 0) d['scm'] = plugins.defaults.scm
      if (typeof plugins.defaults.tracker === 'string' && plugins.defaults.tracker.length > 0) d['tracker'] = plugins.defaults.tracker
      if (Object.keys(d).length > 0) cleaned.defaults = d
    }
    for (const [id, raw] of Object.entries(plugins.installed ?? {})) {
      if (!raw || typeof raw !== 'object') continue
      const cfg = (raw.config && typeof raw.config === 'object' ? raw.config : {}) as Record<string, unknown>
      const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : undefined
      const hasConfig = Object.keys(cfg).length > 0
      if (!hasConfig && enabled === undefined) continue
      cleaned.installed[id] = {
        ...(enabled !== undefined ? { enabled } : {}),
        config: cfg,
      }
    }
    if (Object.keys(cleaned.installed).length === 0 && !cleaned.defaults) {
      delete out.plugins
    } else {
      out.plugins = cleaned
    }
  }

  return out
}

/**
 * Hydrate a campaign job's `campaignChildren[]` with a small summary of
 * each dispatched child Job. Inline so the dashboard's campaign view can
 * render phase / status / token totals / PR links without N additional
 * round-trips. Children that have not been dispatched yet (`jobId`
 * missing) or whose Job has been pruned are returned with `summary: null`.
 *
 * Keep this projection narrow — `Job` carries logs, work-item history,
 * insights, etc. that the campaign overview doesn't need. Returning the
 * full child Job here would dwarf the parent's payload.
 */
async function enrichCampaignChildren(stateBackend: StateBackend, job: Job): Promise<Job & {
  campaignChildren: (CampaignChild & {
    summary: {
      jobId: string
      type: string
      status: string
      phase: string
      workflowPath: string
      tokenUsage: Job['tokenUsage']
      prMappings: Job['prMappings']
      createdAt: string
      updatedAt: string
      awaitingEvent?: string
      rateLimitInfo?: Job['rateLimitInfo']
    } | null
  })[]
}> {
  const children = job.campaignChildren ?? []
  const enriched = await Promise.all(children.map(async child => {
    if (!child.jobId) return { ...child, summary: null }
    try {
      const childJob = await stateBackend.getJob(child.jobId)
      if (!childJob) return { ...child, summary: null }
      return {
        ...child,
        summary: {
          jobId: childJob.id,
          type: childJob.type,
          status: childJob.status,
          phase: childJob.phase,
          workflowPath: childJob.workflowPath,
          tokenUsage: childJob.tokenUsage,
          prMappings: childJob.prMappings,
          createdAt: childJob.createdAt,
          updatedAt: childJob.updatedAt,
          awaitingEvent: childJob.awaitingEvent,
          rateLimitInfo: childJob.rateLimitInfo,
        },
      }
    } catch {
      return { ...child, summary: null }
    }
  }))
  return { ...job, campaignChildren: enriched } as Job & {
    campaignChildren: (CampaignChild & {
      summary: {
        jobId: string
        type: string
        status: string
        phase: string
        workflowPath: string
        tokenUsage: Job['tokenUsage']
        prMappings: Job['prMappings']
        createdAt: string
        updatedAt: string
        awaitingEvent?: string
        rateLimitInfo?: Job['rateLimitInfo']
      } | null
    })[]
  }
}

/** Best-effort MIME type inference for the artefact-content endpoint. */
function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.md':   return 'text/markdown; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.txt':  return 'text/plain; charset=utf-8'
    case '.html': return 'text/html; charset=utf-8'
    case '.yml':
    case '.yaml': return 'text/yaml; charset=utf-8'
    default:      return 'text/plain; charset=utf-8'
  }
}

/**
 * Whitelist of artefact file extensions a developer may rewrite from the
 * dashboard. Restricted to text-like formats so we can't accidentally let
 * the artefact editor stomp on binary assets or scripts the agent shipped.
 */
const EDITABLE_ARTIFACT_EXTENSIONS = new Set(['.md', '.txt', '.yml', '.yaml', '.json'])

function isEditableArtifactPath(filePath: string): boolean {
  return EDITABLE_ARTIFACT_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

/**
 * Hard cap on developer-uploaded artefact bodies. Generous compared to
 * typical spec / plan markdown (~10–50 KB) but blocks abuse.
 */
const MAX_ARTIFACT_EDIT_BYTES = 2 * 1024 * 1024

/**
 * Create and start the runner's local HTTP server.
 * CLI commands (`coro job`, `coro status`, etc.) talk to this.
 */
export function createRunnerServer(opts: RunnerServerOptions): http.Server {
  const { port, dispatcher, stateBackend, logger, mode = 'hybrid', tenantId, plugins, runnerCtx } = opts
  const app = express()
  // Plan-mode snapshots include the full activity transcript. A long
  // investigation plus a generated run card is routinely >100kb — the
  // Express default — and a 413 used to be swallowed by the dashboard
  // autosave, leaving the conversation unlinked from the job it started.
  app.use(express.json({ limit: '5mb' }))

  // ── Plugin HTTP-route helpers (boot + late-mount) ───────────────────────
  //
  // Both the boot-time route registration loop (further below in this
  // file) and the hot-reload late-mount path (used after a new plugin
  // slot is added via `PUT /config` / `POST /plugins/install`) share
  // these helpers. Keeping them as named locals here means a
  // late-mounted plugin sees identical `saveLocalConfig` /
  // `savePluginConfig` semantics — including the auto-elect-default-LLM
  // logic — as one that was registered at boot.
  const pluginSaveLocalConfig = (patch: Record<string, unknown>): void => {
    const existing = loadLocalConfig() ?? ({} as LocalConfig)
    saveLocalConfig({ ...existing, ...patch } as LocalConfig)
  }
  /** Returns whether the plugin's config actually changed. */
  const pluginSavePluginConfig = (
    pluginId: string,
    configPatch: Record<string, unknown>,
  ): boolean => {
    const existing = loadLocalConfig() ?? ({} as LocalConfig)
    const existingPlugins = existing.plugins ?? { installed: {} }
    const existingInstalled = existingPlugins.installed ?? {}
    const existingEntry = existingInstalled[pluginId] ?? { enabled: true, config: {} }
    const existingConfig = (existingEntry.config ?? {}) as Record<string, unknown>
    const nextEntry = {
      ...existingEntry,
      enabled: existingEntry.enabled ?? true,
      config: { ...existingConfig, ...configPatch },
    }
    const changed =
      !existingInstalled[pluginId] || JSON.stringify(nextEntry.config) !== JSON.stringify(existingConfig)
    // Auto-elect this plugin as the default LLM provider when it is an
    // executor and the user has not yet picked one. Mirrors the
    // first-run wizard so claude-login produces a usable default in
    // one step.
    const runtime = (runnerCtx?.plugins ?? plugins)?.byId(pluginId)
    const isExecutor = runtime?.manifest.kind === 'executor'
    const existingLlm = (existing.llm ?? {}) as { defaultProvider?: string; aliases?: unknown }
    const nextLlm = isExecutor && !existingLlm.defaultProvider
      ? { ...existingLlm, defaultProvider: pluginId }
      : existingLlm
    saveLocalConfig({
      ...existing,
      llm: nextLlm,
      plugins: {
        ...existingPlugins,
        installed: { ...existingInstalled, [pluginId]: nextEntry },
      },
    } as LocalConfig)
    return changed
  }

  // ── Hot reload of in-memory runner state ────────────────────────────────
  //
  // Built once here so both `PUT /config` and `POST /plugins/install`
  // can call the same function. The closure captures `app` so newly
  // instantiated plugins can mount their HTTP routes against the live
  // express stack at runtime. See `runner/config-reload.ts` for the
  // rebuild semantics.
  const lateMountPlugin = (runtime: PluginRuntime): void => {
    if (typeof runtime.registerHttpRoutes !== 'function') return
    try {
      runtime.registerHttpRoutes({
        app,
        logger,
        saveLocalConfig: pluginSaveLocalConfig,
        savePluginConfig: async (pluginId, configPatch) => {
          // A plugin's own sign-in route (e.g. GitHub's browser sign-in)
          // rotates credentials here. Without a reload the running plugin
          // keeps its old client, so the new account only takes effect after
          // a restart.
          if (pluginSavePluginConfig(pluginId, configPatch)) await reloadInMemoryState()
        },
        redactSecret,
      })
    } catch (err) {
      logger.error({ err, plugin: runtime.manifest.id }, 'Late-mount plugin HTTP routes failed')
    }
  }

  /**
   * Reload runner state from `~/.coro/config.json` and surface the
   * outcome to the dashboard. Wrapped in a single helper so both
   * config-write endpoints share the same try/log/return path.
   * Never throws — failures are downgraded to a warn-log + an empty
   * `ReloadResult`-shaped object so a misbehaving plugin can't 500
   * the unrelated save endpoint.
   */
  const reloadInMemoryState = async (): Promise<ReloadResult | null> => {
    if (!runnerCtx) return null
    try {
      return await reloadRunnerState({ ctx: runnerCtx, lateMountPlugin, logger })
    } catch (err) {
      logger.warn({ err }, 'Hot reload of runner state failed — restart may be required')
      return { updated: [], added: [], failed: [{ id: '*', error: (err as Error).message }] }
    }
  }

  // ── Health ──────────────────────────────────────────────────────────────

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', mode, version: '0.1.0' })
  })

  // ── System helpers ──────────────────────────────────────────────────────
  //
  // Open a path in the OS-native file manager (Finder / Explorer /
  // xdg-open). The dashboard uses this for the "reveal" buttons on
  // configured paths in Settings → Paths. Path is resolved against
  // `~` and validated against an allowlist of safe roots so the
  // browser cannot ask the runner to reveal arbitrary filesystem
  // locations (e.g. `/etc`).
  app.post('/system/reveal', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { path?: unknown; create?: unknown }
      if (typeof body.path !== 'string' || body.path.trim().length === 0) {
        res.status(400).json({ ok: false, error: '`path` is required' })
        return
      }

      const expanded = body.path.startsWith('~')
        ? path.join(os.homedir(), body.path.slice(1))
        : body.path
      const resolved = path.resolve(expanded)

      // Allowlist: must sit under the user's home directory or under
      // the resolved intelligence/working dirs. Prevents drive-by
      // requests for `/etc`, `/var/db/...`, etc.
      const config = loadLocalConfig()
      const allowedRoots = [
        os.homedir(),
        resolveIntelligenceDir(config),
        resolveLocalWorkingDir(config),
        defaultConfigPath(),
      ]
      const ok = allowedRoots.some(root => {
        const r = path.resolve(root)
        return resolved === r || resolved.startsWith(r + path.sep)
      })
      if (!ok) {
        res.status(400).json({ ok: false, error: 'Path is outside allowed roots' })
        return
      }

      // Auto-create the directory on demand. The defaults (e.g.
      // `~/.coro/working`) won't exist on a fresh install until the
      // first job runs — without this, "Open folder" would 404.
      if (body.create !== false) {
        try {
          fs.mkdirSync(resolved, { recursive: true })
        } catch {
          // Continue; the open command will surface the real error if
          // the path truly doesn't exist.
        }
      }

      if (!fs.existsSync(resolved)) {
        res.status(404).json({ ok: false, error: `Path does not exist: ${resolved}` })
        return
      }

      // Spawn the platform-native opener. We detach + ignore stdio so
      // the child is fully decoupled from the runner process — the
      // file manager keeps running after the request returns.
      let cmd: string
      let args: string[]
      if (process.platform === 'darwin') {
        cmd = 'open'
        args = [resolved]
      } else if (process.platform === 'win32') {
        cmd = 'explorer.exe'
        // explorer returns exit code 1 on success — we don't wait for it.
        args = [resolved]
      } else {
        cmd = 'xdg-open'
        args = [resolved]
      }
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      child.on('error', err => logger.warn({ err, cmd, resolved }, 'Failed to spawn file manager'))
      child.unref()

      res.json({ ok: true, path: resolved })
    } catch (err) {
      logger.warn({ err }, 'POST /system/reveal failed')
      res.status(500).json({ ok: false, error: (err as Error).message })
    }
  })

  // ── Plugins ─────────────────────────────────────────────────────────────
  //
  // Provider-neutral introspection endpoint the dashboard uses to render
  // plugin lists, defaults, and config forms. Returns a JSON-friendly
  // view of every installed plugin's manifest + its current install
  // entry from `PluginsConfig`. Secrets in `installed[id].config` are
  // not redacted here because the runner never persists raw plugin
  // config back through this endpoint — `PUT /config` (legacy) is the
  // write path for v1; the plugin-aware writer arrives in P9.

  // ── Intelligence ─────────────────────────────────────────────────────────
  //
  // Inventory of every artefact the runner can see across the layered
  // intelligence stack. Drives the dashboard's Intelligence page so the
  // user can answer "what do I have, where did it come from, and what
  // would I edit to override it" without grepping the filesystem.
  //
  // Read-only in this phase. Edits land in a later milestone.
  app.get('/intelligence/layers', async (_req: Request, res: Response) => {
    try {
      const config = loadLocalConfig()
      const tenantRoot = resolveIntelligenceDir(config)
      const baseRoot = getBaseLayerRoot()
      const catalogue = await buildIntelligenceCatalogue(
        [
          { layer: 'tenant', root: tenantRoot },
          { layer: 'base', root: baseRoot },
        ],
        logger,
      )
      res.json(catalogue)
    } catch (err) {
      logger.error({ err }, 'GET /intelligence/layers failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Intelligence file inspector ─────────────────────────────────────────
  //
  // Returns the raw contents of a single intelligence file along with the
  // next-lower layer's copy (when one exists) so the dashboard can render
  // a Source view and a Diff view without a second round-trip.
  //
  // Path traversal is rejected up front: only relative paths under one of
  // the four well-known artefact roots (.claude/commands/coro/,
  // .claude/agents/, .claude/skills/, .claude/memory/) are accepted, and any
  // path containing `..` is rejected.
  const ALLOWED_PREFIXES = [
    `${WORKFLOWS_DIR}/`,
    `${LAYER_FILES.agentsDir}/`,
    `${LAYER_FILES.skillsDir}/`,
    `${LAYER_FILES.memoryDir}/`,
  ]

  type ValidatedTarget =
    | { ok: true; layer: 'base' | 'tenant' | 'repo'; pathParam: string; root: string }
    | { ok: false; status: number; error: string }

  function validateTarget(req: Request, opts: { writable?: boolean } = {}): ValidatedTarget {
    const layerParam = String(req.query.layer ?? (req.body && req.body.layer) ?? '')
    const pathParam = String(req.query.path ?? (req.body && req.body.path) ?? '')

    if (layerParam !== 'base' && layerParam !== 'tenant' && layerParam !== 'repo') {
      return { ok: false, status: 400, error: 'layer must be one of base|tenant|repo' }
    }
    if (opts.writable && layerParam === 'base') {
      return { ok: false, status: 403, error: 'base layer is read-only; choose tenant or repo' }
    }
    if (!pathParam) {
      return { ok: false, status: 400, error: 'path is required' }
    }
    if (pathParam.includes('..') || pathParam.startsWith('/')) {
      return { ok: false, status: 400, error: 'path must be relative and may not contain ..' }
    }
    if (!ALLOWED_PREFIXES.some(p => pathParam.startsWith(p))) {
      return {
        ok: false,
        status: 400,
        error: `path must start with one of: ${ALLOWED_PREFIXES.join(', ')}`,
      }
    }

    const config = loadLocalConfig()
    let root: string
    if (layerParam === 'base') root = getBaseLayerRoot()
    else if (layerParam === 'tenant') root = resolveIntelligenceDir(config)
    else {
      // Repo overlay isn't wired in solo mode yet (tracked separately).
      return { ok: false, status: 409, error: 'repo overlay is not currently mounted' }
    }
    return { ok: true, layer: layerParam, pathParam, root }
  }

  app.get('/intelligence/file', async (req: Request, res: Response): Promise<void> => {
    const v = validateTarget(req)
    if (!v.ok) {
      res.status(v.status).json({ error: v.error })
      return
    }
    const { layer: layerParam, pathParam } = v

    try {
      const config = loadLocalConfig()
      const tenantRoot = resolveIntelligenceDir(config)
      const baseRoot = getBaseLayerRoot()

      // Layer order matters for "lower layer" lookup: lower-priority comes
      // after higher-priority. Repo not yet wired (no working repo here).
      const layerStack: { layer: 'tenant' | 'base'; root: string }[] = [
        { layer: 'tenant', root: tenantRoot },
        { layer: 'base', root: baseRoot },
      ]

      async function readAt(layer: string): Promise<string | null> {
        const entry = layerStack.find(l => l.layer === layer)
        if (!entry) return null
        try {
          return await fs.promises.readFile(path.join(entry.root, pathParam), 'utf-8')
        } catch {
          return null
        }
      }

      const content = await readAt(layerParam)
      if (content === null) {
        res.status(404).json({ error: `File not found in ${layerParam} layer` })
        return
      }

      // Walk lower-priority layers in order; first hit wins.
      let lowerContent: string | null = null
      let lowerLayerResolved: string | null = null
      const startIdx = layerStack.findIndex(l => l.layer === layerParam)
      for (const l of layerStack.slice(startIdx + 1)) {
        const c = await readAt(l.layer)
        if (c !== null) {
          lowerContent = c
          lowerLayerResolved = l.layer
          break
        }
      }

      res.json({
        layer: layerParam,
        path: pathParam,
        content,
        lowerLayer: lowerLayerResolved,
        lowerContent,
      })
    } catch (err) {
      logger.error({ err }, 'GET /intelligence/file failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // Write (create or replace) an intelligence file in a writable layer.
  // Body: { layer, path, content }. Refuses base. Creates parent dirs.
  app.put('/intelligence/file', async (req: Request, res: Response): Promise<void> => {
    const v = validateTarget(req, { writable: true })
    if (!v.ok) {
      res.status(v.status).json({ error: v.error })
      return
    }
    const content = req.body?.content
    if (typeof content !== 'string') {
      res.status(400).json({ error: 'content must be a string' })
      return
    }
    // Validate per-kind so we never write a workflow that the runner
    // can't parse, etc. Callers can opt out via ?force=1 (the dashboard
    // doesn't do that today; the CLI may, with a warning).
    const force = req.query.force === '1' || req.query.force === 'true'
    const kind = inferKind(v.pathParam)
    if (kind && !force) {
      const result = validateArtefact(kind, v.pathParam, content)
      if (!result.ok) {
        res.status(422).json({
          error: 'validation failed',
          errors: result.errors,
          warnings: result.warnings,
        })
        return
      }
    }
    try {
      const target = path.join(v.root, v.pathParam)
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      await fs.promises.writeFile(target, content, 'utf-8')
      logger.info({ layer: v.layer, path: v.pathParam, bytes: content.length }, 'Intelligence file written')
      res.json({ layer: v.layer, path: v.pathParam, bytes: content.length })
    } catch (err) {
      logger.error({ err }, 'PUT /intelligence/file failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // Dry-run validation. Lets the dashboard show errors live before save.
  app.post('/intelligence/preflight', (req: Request, res: Response): void => {
    const pathParam = String(req.body?.path ?? '')
    const content = req.body?.content
    if (!pathParam) {
      res.status(400).json({ error: 'path is required' })
      return
    }
    if (typeof content !== 'string') {
      res.status(400).json({ error: 'content must be a string' })
      return
    }
    const kind = inferKind(pathParam)
    if (!kind) {
      res.status(400).json({
        error: `path must start with one of: ${ALLOWED_PREFIXES.join(', ')}`,
      })
      return
    }
    const result = validateArtefact(kind, pathParam, content)
    res.json({ kind, ...result })
  })

  // Delete an overlay file (revert to lower layer). Refuses base.
  app.delete('/intelligence/file', async (req: Request, res: Response): Promise<void> => {
    const v = validateTarget(req, { writable: true })
    if (!v.ok) {
      res.status(v.status).json({ error: v.error })
      return
    }
    try {
      const target = path.join(v.root, v.pathParam)
      try {
        await fs.promises.unlink(target)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          res.status(404).json({ error: `File not found in ${v.layer} layer` })
          return
        }
        throw err
      }
      // Best-effort: clean up empty parent directories under the layer root,
      // but never the layer root itself.
      let dir = path.dirname(target)
      while (dir.startsWith(v.root) && dir !== v.root) {
        try {
          await fs.promises.rmdir(dir)
        } catch {
          break
        }
        dir = path.dirname(dir)
      }
      logger.info({ layer: v.layer, path: v.pathParam }, 'Intelligence file deleted')
      res.json({ layer: v.layer, path: v.pathParam, deleted: true })
    } catch (err) {
      logger.error({ err }, 'DELETE /intelligence/file failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Workflows ───────────────────────────────────────────────────────────
  //
  // Enumerate every workflow (a `.claude/commands/coro/<id>.md` with
  // phases) the runner can dispatch against, walking the layered
  // intelligence stack (tenant overlay first, then the base layer that
  // ships with @coro-ai/intelligence-base). The dashboard's new-run page
  // uses this to populate its workflow picker, so dropping a new
  // `.claude/commands/coro/<my-flow>.md` into the tenant overlay surfaces
  // it without any code change.
  //
  // Optional `?kind=job|campaign|internal` filters the result. Without
  // a filter every discovered workflow is returned — the dashboard
  // typically asks for `kind=job`.
  app.get('/workflows', async (req: Request, res: Response) => {
    try {
      const config = loadLocalConfig()
      const tenantRoot = resolveIntelligenceDir(config)
      const baseRoot = getBaseLayerRoot()
      // Order = priority: tenant overrides base. Repo overlay is not
      // available outside a job context, so it is intentionally absent
      // here \u2014 the new-run page only shows base/tenant workflows.
      const all = await discoverWorkflows(
        [
          { layer: 'tenant', root: tenantRoot },
          { layer: 'base', root: baseRoot },
        ],
        logger,
      )
      const kindFilter = typeof req.query['kind'] === 'string' ? req.query['kind'] : undefined
      const workflows = kindFilter ? all.filter(w => w.kind === kindFilter) : all
      res.json({ workflows })
    } catch (err) {
      logger.error({ err }, 'GET /workflows failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  app.get('/plugins', async (_req: Request, res: Response) => {
    try {
      const config = loadLocalConfig()
      const { resolvePluginsConfig } = await import('../config/local-config')
      const resolved = resolvePluginsConfig(config)

      const dropinIds = listDropinPluginIds()
      const builtinMetadata = await listBuiltinPluginMetadata(logger)
      const builtinById = new Map(builtinMetadata.map(entry => [entry.manifest.id, entry]))

      const runtimes = plugins?.all() ?? []
      const runtimesById = new Map(runtimes.map(runtime => [runtime.manifest.id, runtime]))
      const pluginIds = new Set<string>([
        ...builtinById.keys(),
        ...runtimesById.keys(),
      ])

      const manifests = Array.from(pluginIds).map(id => {
        const runtime = runtimesById.get(id)
        const builtin = builtinById.get(id)
        const m = runtime?.manifest ?? builtin?.manifest
        if (!m) return null
        // zod 4 exposes .toJSONSchema() / z.toJSONSchema(); older zod
        // versions don't. We swallow the throw so the dashboard at
        // least gets the manifest header even when JSON-schema
        // serialisation is unavailable.
        let configSchemaJson: unknown = null
        try {
          // Available in zod 4. Older zod versions don't ship this helper —
          // swallow so the dashboard still gets the manifest header.
          const toJSONSchema = (z as unknown as { toJSONSchema?: (s: unknown) => unknown }).toJSONSchema
          if (typeof toJSONSchema === 'function') {
            configSchemaJson = toJSONSchema(m.configSchema)
          }
        } catch {
          configSchemaJson = null
        }
        // Surface plugin-provided MCP server descriptors (S1 of the
        // MCP-first pivot) so operators can see exactly which upstream
        // servers will be attached to job sessions. Secrets in
        // env / headers are redacted — the dashboard only needs the
        // shape, not the credentials.
        let mcpServer: unknown = null
        if (runtime && typeof runtime.mcpServer === 'function') {
          try {
            const desc = runtime.mcpServer()
            if (desc) mcpServer = redactPluginMcpServer(desc)
          } catch (err) {
            logger.warn({ err, pluginId: m.id }, 'Plugin mcpServer() threw during /plugins enumeration')
          }
        }

        const configured = resolved.installed[m.id]?.enabled ?? false
        const active = runtimesById.has(m.id)

        return {
          manifest: {
            id: m.id,
            kind: m.kind,
            version: m.version,
            displayName: m.displayName,
            hostCompatibility: m.hostCompatibility,
            capabilities: m.capabilities ?? {},
            ...(m.webhook ? {
              webhook: {
                pathSuffix: m.webhook.pathSuffix,
                algorithm: m.webhook.algorithm,
                header: m.webhook.header,
                format: m.webhook.format,
              },
            } : {}),
            ...(m.ui ? { ui: m.ui } : {}),
            // Readiness needs to tell "this plugin has nothing to fill in"
            // apart from "this plugin has not been filled in yet", and the
            // auth descriptors are the only generic signal for that.
            authMethods: m.auth?.methods ?? [],
            configSchema: configSchemaJson,
          },
          installed: configured,
          configured,
          active,
          available: true,
          // Tells the dashboard whether the user can call `DELETE
          // /plugins/:id` on this entry. Built-in plugins ship with
          // the runner and can't be removed at runtime.
          source: builtinById.has(m.id) ? ('builtin' as const) : ('dropin' as const),
          activationHint:
            builtin?.activationHint
            ?? (dropinIds.has(m.id)
              ? 'Drop-in plugin detected on disk. Add it to the plugins config to enable it for jobs.'
              : undefined),
          mcpServer,
        }
      }).filter((entry): entry is NonNullable<typeof entry> => entry !== null)

      res.json({
        plugins: manifests,
        defaults: resolved.defaults ?? {},
        // Cloud webhook registration URL helper for the dashboard's
        // "copy this URL into <provider>" action. Empty when running
        // in pure local mode.
        webhookBaseUrl:
          mode === 'hybrid' && config?.cloud?.url
            ? `${config.cloud.url.replace(/\/$/, '')}/webhook`
            : null,
      })
    } catch (err) {
      logger.error({ err }, 'GET /plugins failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // GET /config/plugins/catalog — provider-agnostic onboarding catalog
  // (manifests + auth descriptors + serialised config schemas).
  app.get('/config/plugins/catalog', async (_req: Request, res: Response) => {
    try {
      const config = loadLocalConfig()
      const { resolvePluginsConfig } = await import('../config/local-config')
      const resolved = resolvePluginsConfig(config)
      const { buildPluginCatalog } = await import('../plugins/plugin-catalog')
      const catalog = await buildPluginCatalog({
        logger,
        pluginsConfig: resolved,
        runtimes: plugins?.all() ?? [],
      })
      res.json({ plugins: catalog })
    } catch (err) {
      logger.error({ err }, 'GET /config/plugins/catalog failed')
      res.status(500).json({
        error: 'catalog_unavailable',
        message: (err as Error).message,
      })
    }
  })

  // GET /config/mcp/discovered — count + ids for Claude Code MCP inheritance.
  app.get('/config/mcp/discovered', async (_req: Request, res: Response) => {
    try {
      const { discoverClaudeCodeMcpServers } = await import('../config/local-config')
      const { servers } = discoverClaudeCodeMcpServers()
      const ids = Object.keys(servers)
      res.json({ count: ids.length, ids })
    } catch (err) {
      logger.error({ err }, 'GET /config/mcp/discovered failed')
      res.status(500).json({
        error: 'mcp_discovery_failed',
        message: (err as Error).message,
      })
    }
  })

  // POST /config/plugins/:id/auth/detect — local credential discovery.
  app.post('/config/plugins/:id/auth/detect', async (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const pluginId = typeof rawId === 'string' ? rawId : rawId?.[0]
      if (!pluginId) {
        res.status(400).json({ error: 'plugin id is required' })
        return
      }
      // Configured runtime first, then the setup-only shell registered at
      // boot, then a transient instance for drop-ins that are neither.
      let probeRuntime = plugins?.byId(pluginId) ?? plugins?.setupRuntime(pluginId)
      if (!probeRuntime) {
        const config = loadLocalConfig()
        const { resolvePluginsConfig } = await import('../config/local-config')
        const resolved = resolvePluginsConfig(config)
        const { createTransientPluginRuntime } = await import('../plugins/plugin-probe')
        probeRuntime = await createTransientPluginRuntime({
          pluginId,
          config: {},
          logger,
          pluginsConfig: resolved,
          settings: runnerCtx?.settings,
          // Detection runs before any config exists; a schema rejection
          // must not become a 500 on the wizard's first render.
          tolerateInitFailure: true,
        }) ?? undefined
      }
      if (!probeRuntime || typeof probeRuntime.detectCredentials !== 'function') {
        res.json({ candidates: [] })
        return
      }
      const raw = await probeRuntime.detectCredentials()
      const { storeDetectCandidates } = await import('../plugins/detect-cache')
      storeDetectCandidates(pluginId, raw)
      res.json({
        candidates: raw.map(c => ({
          id: c.id,
          sourceLabel: c.sourceLabel,
          accountHint: c.accountHint,
          preview: c.preview,
        })),
      })
    } catch (err) {
      logger.warn({ err }, 'POST /config/plugins/:id/auth/detect failed')
      res.status(500).json({
        error: 'detect_failed',
        message: (err as Error).message,
      })
    }
  })

  // POST /config/plugins/:id/auth/detect/apply — persist a cached candidate.
  app.post('/config/plugins/:id/auth/detect/apply', async (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const pluginId = typeof rawId === 'string' ? rawId : rawId?.[0]
      const body = (req.body ?? {}) as {
        candidateId?: string
        overrides?: Record<string, unknown>
      }
      if (!pluginId || !body.candidateId) {
        res.status(400).json({ error: 'plugin id and candidateId are required' })
        return
      }
      const { takeDetectCandidate } = await import('../plugins/detect-cache')
      const candidate = takeDetectCandidate(pluginId, body.candidateId)
      if (!candidate) {
        res.status(410).json({ ok: false, message: 'Credential candidate expired or not found.' })
        return
      }
      const mergedConfig = {
        ...candidate.config,
        ...(body.overrides ?? {}),
      }
      pluginSavePluginConfig(pluginId, mergedConfig)
      // Promote the plugin out of the setup-only tier now that it has real
      // config, otherwise the registry keeps serving the uninitialised shell
      // and the next job can't resolve it until a restart.
      await reloadInMemoryState()
      const existing = loadLocalConfig()
      const onDisk = (existing?.plugins?.installed?.[pluginId]?.config ?? {}) as Record<string, unknown>
      const { probePluginConnection } = await import('../plugins/plugin-probe')
      const { resolvePluginsConfig } = await import('../config/local-config')
      const resolved = resolvePluginsConfig(existing)
      const result = await probePluginConnection({
        pluginId,
        draftConfig: mergedConfig,
        onDiskConfig: onDisk,
        logger,
        pluginsConfig: resolved,
        settings: runnerCtx?.settings,
        // `byId` is configured-only, so a setup-only shell can never be
        // probed with an uninitialised client.
        existingRuntime: plugins?.byId(pluginId) ?? null,
      })
      res.json(result)
    } catch (err) {
      logger.warn({ err }, 'POST /config/plugins/:id/auth/detect/apply failed')
      res.json({ ok: false, message: (err as Error).message })
    }
  })

  // POST /test/plugin/:id — generic plugin credential probe.
  app.post('/test/plugin/:id', async (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const pluginId = typeof rawId === 'string' ? rawId : rawId?.[0]
      if (!pluginId) {
        res.status(400).json({ ok: false, message: 'plugin id is required' })
        return
      }
      const body = (req.body ?? {}) as { config?: Record<string, unknown> }
      const existing = loadLocalConfig()
      const onDisk = (existing?.plugins?.installed?.[pluginId]?.config ?? {}) as Record<string, unknown>
      const { resolvePluginsConfig } = await import('../config/local-config')
      const resolved = resolvePluginsConfig(existing)
      const { probePluginConnection } = await import('../plugins/plugin-probe')
      const result = await probePluginConnection({
        pluginId,
        draftConfig: body.config ?? {},
        onDiskConfig: onDisk,
        logger,
        pluginsConfig: resolved,
        settings: runnerCtx?.settings,
        existingRuntime: plugins?.byId(pluginId) ?? null,
      })
      res.json(result)
    } catch (err) {
      logger.warn({ err }, 'POST /test/plugin/:id failed')
      res.json({ ok: false, message: (err as Error).message })
    }
  })

  // POST /plugins/install — drop-in install via npm spec. Wraps the
  // CLI flow (`coro plugin install …`) in an HTTP endpoint so the
  // dashboard's "Install plugin" form can spawn the same install
  // pipeline without shelling out client-side. The handler triggers a
  // hot reload immediately so the registry picks up the new drop-in
  // without a runner restart; the `restartHint` field is only set
  // when the slot isn't configured yet and the reload couldn't load it.
  app.post('/plugins/install', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { spec?: unknown; id?: unknown }
      if (typeof body.spec !== 'string' || body.spec.length === 0) {
        res.status(400).json({ error: '`spec` (npm package spec) is required' })
        return
      }
      const explicitId = typeof body.id === 'string' && body.id.length > 0 ? body.id : undefined
      const result = await installDropinPlugin({ spec: body.spec, id: explicitId, logger })

      // Try a hot reload so the registry picks up the new drop-in
      // immediately. The plugin only loads if a `plugins.installed.<id>`
      // slot exists in config — for first-time installs the dashboard
      // typically follows up with a `PUT /config` to add the slot, and
      // that PUT triggers its own reload. We still attempt one here so
      // a slot that was pre-configured (or carries no required config)
      // is live without a manual save.
      const reload = await reloadInMemoryState()
      const loaded =
        reload?.added.includes(result.manifest.id) ||
        reload?.updated.includes(result.manifest.id) ||
        false

      res.json({
        ok: true,
        installedAt: result.pluginDir,
        manifest: result.manifest,
        ...(reload ? { reload } : {}),
        ...(loaded
          ? {}
          : {
              restartHint:
                'Plugin installed on disk. Configure it in Settings to enable it; the registry picks up the new plugin as soon as you save credentials.',
            }),
      })
    } catch (err) {
      logger.error({ err }, 'POST /plugins/install failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  app.delete('/plugins/:id', async (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const id = typeof rawId === 'string' ? rawId : Array.isArray(rawId) ? rawId[0] : undefined
      if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
        res.status(400).json({ error: 'Invalid plugin id' })
        return
      }
      const removed = await uninstallDropinPlugin({ id, logger })
      if (!removed) {
        res.status(404).json({ error: `No drop-in plugin installed under id "${id}"` })
        return
      }
      res.json({
        ok: true,
        removedAt: removed,
        restartHint:
          'Plugin removed from disk. Restart the runner so the in-memory ' +
          'registry stops attaching it to new job sessions.',
      })
    } catch (err) {
      logger.error({ err }, 'DELETE /plugins/:id failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // GET /plugins/:id/models — proxies the executor plugin's static
  // model catalogue to the dashboard so the aliases editor can offer a
  // dropdown without hard-coding model ids per provider. Returns 404
  // for unknown plugin ids and 400 for non-executor plugins.
  app.get('/plugins/:id/models', (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const id = typeof rawId === 'string' ? rawId : Array.isArray(rawId) ? rawId[0] : undefined
      if (!id) {
        res.status(400).json({ error: 'Plugin id is required' })
        return
      }
      const runtime = plugins?.all().find(r => r.manifest.id === id)
      if (!runtime) {
        res.status(404).json({ error: `Plugin "${id}" is not registered` })
        return
      }
      if (runtime.manifest.kind !== 'executor') {
        res.status(400).json({ error: `Plugin "${id}" is not an executor plugin` })
        return
      }
      const exec = runtime as unknown as { listModels?: () => ReadonlyArray<{ id: string; displayName?: string; capabilities?: Record<string, boolean> }> }
      if (typeof exec.listModels !== 'function') {
        res.json({ models: [] })
        return
      }
      res.json({ models: exec.listModels() })
    } catch (err) {
      logger.error({ err }, 'GET /plugins/:id/models failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // POST /plugins/:id/healthcheck — proxies the plugin's
  // `healthcheck()` so the dashboard can verify a provider is
  // configured without dispatching a real job. Generic across plugin
  // kinds; the dashboard's "Test connection" buttons + the Home
  // readiness banner both use this.
  //
  // Optional body: `{ config?: Record<string, unknown> }`. When
  // supplied, the runner spins up an ephemeral re-init with the
  // merged (on-disk + draft) config so the FTUE wizard can verify a
  // credential before the user saves. Redacted `...` values fall back
  // to whatever is on disk so partial drafts still test cleanly.
  app.post('/plugins/:id/healthcheck', async (req: Request, res: Response) => {
    try {
      const rawId = req.params['id']
      const id = typeof rawId === 'string' ? rawId : Array.isArray(rawId) ? rawId[0] : undefined
      if (!id) {
        res.status(400).json({ error: 'Plugin id is required' })
        return
      }
      const runtime = plugins?.all().find(r => r.manifest.id === id)
      if (!runtime) {
        res.status(404).json({ error: `Plugin "${id}" is not registered` })
        return
      }

      const body = (req.body ?? {}) as { config?: Record<string, unknown> }
      if (body.config && typeof body.config === 'object') {
        // Caller wants to test a draft config. Reinitialise the plugin
        // with the merged config (drops back to on-disk for redacted
        // secrets), run healthcheck, then restore the persisted state
        // so we don't leave the registry in a weird mid-draft mode.
        const existing = loadLocalConfig()
        const onDisk = (existing?.plugins?.installed?.[id]?.config ?? {}) as Record<string, unknown>
        const merged: Record<string, unknown> = { ...onDisk }
        for (const [k, v] of Object.entries(body.config)) {
          if (typeof v === 'string' && isRedacted(v)) continue
          merged[k] = v
        }
        const pluginDeps = { logger, fetch: fetch.bind(globalThis) }
        try {
          await runtime.init(merged, pluginDeps)
          const health = await runtime.healthcheck()
          res.json(health)
        } finally {
          // Best-effort restore. If the on-disk config is malformed
          // the plugin keeps the draft state until the next runner
          // restart — the dashboard surfaces this via the standard
          // save flow.
          try {
            await runtime.init(onDisk, pluginDeps)
          } catch (restoreErr) {
            logger.warn(
              { err: restoreErr, plugin: id },
              'Failed to restore plugin config after draft healthcheck',
            )
          }
        }
        return
      }

      const health = await runtime.healthcheck()
      res.json(health)
    } catch (err) {
      logger.error({ err }, 'POST /plugins/:id/healthcheck failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Job dispatch ────────────────────────────────────────────────────────

  app.post('/jobs', async (req: Request, res: Response) => {
    try {
      const body = req.body as Partial<CreateJobRequest>
      if (typeof body?.workflowPath !== 'string' || !body.workflowPath.trim()) {
        res.status(400).json({ error: 'workflowPath is required' })
        return
      }

      const input = createJobInput(body as CreateJobRequest)
      // Clone gate only: a new repo job cannot start without SCM.
      // Tracker is optional. Do not re-run this on resume (`runJob`).
      if (plugins) {
        assertJobPluginRequirements(input, plugins)
      }
      const job = await dispatcher.dispatch(input)
      try {
        incrementCoachModeRunCount()
      } catch (coachErr) {
        logger.warn({ err: coachErr }, 'Failed to increment coach mode run count — non-fatal')
      }
      res.status(201).json({
        jobId: job.id,
        type: job.type,
        status: job.status,
        streamUrl: `/jobs/${job.id}/stream`,
      })
    } catch (err) {
      if (err instanceof PluginPreflightError) {
        res.status(409).json({ error: 'plugin_required', missingKind: err.missingKind, message: err.message })
        return
      }
      logger.error({ err }, 'Generic job dispatch failed')
      res.status(400).json({ error: (err as Error).message })
    }
  })

  const worklist = new WorklistService(stateBackend, {
    streaming: intakeTurnActive,
    pendingPermissions: id => listPendingIntakePermissions(id).length,
  })
  registerIntakeRoutes(app, {
    stateBackend, logger, plugins, runnerCtx, runControl: dispatcher, mode,
    onConversationRenamed: () => worklist.invalidate(),
  })

  // ── Job CRUD ────────────────────────────────────────────────────────────

  /**
   * Read-time backfill for `Job.workflowPhases`. The dashboard's full-
   * pipeline strip (with not-yet-started "ghost" phases) renders from
   * this snapshot; jobs created before the field existed have it
   * missing, and jobs whose workflow file gained / lost a phase
   * mid-life have it out of date. We resynthesise from the resolved
   * workflow config and persist on first read so the next refetch is
   * cheap. The dispatch-time backfill in `runJob` covers running jobs;
   * this covers parked / mid-LLM-call jobs that haven't ticked since
   * the field was introduced.
   */
  async function enrichWorkflowPhasesIfMissing(job: Job): Promise<Job> {
    if (!job.workflowPath) return job
    try {
      const resolved = await loadWorkflowConfigFromRoots(
        job.workflowPath,
        [getBaseLayerRoot()],
        logger,
      )
      if (!resolved) return job
      const expected = resolved.config.phases.map(p => ({
        name: p.name,
        status: p.status,
        agent: p.agent ?? null,
        ...(p.interactiveCheckpoint ? { interactiveCheckpoint: true } : {}),
      }))
      const current = job.workflowPhases ?? []
      const sameOrder
        = current.length === expected.length
        && current.every((p, i) => p.name === expected[i]?.name)
      // Also re-emit when any new per-phase field (e.g. `agent`) is
      // missing on the persisted entries — older jobs predate those
      // fields and would otherwise never be backfilled.
      const missingAgent = current.some(p => !('agent' in p))
      if (sameOrder && !missingAgent) return job
      await stateBackend.updateJob(job.id, { workflowPhases: expected })
      return { ...job, workflowPhases: expected }
    } catch (err) {
      logger.warn({ err, jobId: job.id }, 'Workflow-phase backfill skipped')
      return job
    }
  }

  // The dashboard sidebar polls this. `no-cache` makes the browser revalidate
  // with the ETag Express derives from the body, so an unchanged list costs a
  // 304 rather than a payload.
  app.get('/worklist', async (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-cache')
      const values = req.query.pinned
      const pinned = typeof values === 'string' ? [values] : Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : []
      res.json(await worklist.get(new Set(pinned)))
    } catch (err) {
      logger.error({ err }, 'GET /worklist failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  app.get('/jobs', async (req: Request, res: Response) => {
    try {
      const parentId = typeof req.query.campaignParentId === 'string' && req.query.campaignParentId.length > 0
        ? req.query.campaignParentId
        : null
      if (parentId) {
        // Filter to children of a single campaign. The state backend has
        // a tailored query (Postgres uses an indexed lookup; SQLite/Redis
        // scan + filter) so the dashboard's campaign view doesn't have to
        // rehydrate every job in the system.
        const children = await stateBackend.listChildJobs(parentId)
        res.json(children)
        return
      }
      const jobs = await stateBackend.listJobs()
      res.set('Cache-Control', 'no-cache')
      res.json(req.query.view === 'summary' ? jobs.map(toJobListView) : jobs)
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  app.get('/jobs/:jobId', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      let job = await stateBackend.getJob(jobId)
      if (!job) { res.status(404).json({ error: 'Job not found' }); return }
      // Opportunistic backfill of `workflowPhases` for legacy jobs (or
      // jobs whose snapshot fell out of sync with the workflow file).
      // Mirrors the dispatch-time backfill in `runJob`, but fires from
      // a plain HTTP read so the dashboard ghost-phase strip lights up
      // for jobs currently parked / mid-LLM-call without waiting for a
      // phase boundary.
      job = await enrichWorkflowPhasesIfMissing(job)
      // For campaign parent jobs, enrich each registered child's entry
      // with a cheap summary of the dispatched child Job (phase, status,
      // tokens, PRs). Saves the dashboard a fan-out when rendering the
      // campaign detail page. Non-campaign jobs return unchanged.
      if (Array.isArray(job.campaignChildren) && job.campaignChildren.length > 0) {
        const enriched = await enrichCampaignChildren(stateBackend, job)
        res.json(enriched)
        return
      }
      res.json(job)
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Retrospectives ──────────────────────────────────────────────────────
  //
  // A retrospective is an ordinary Job (type `retrospective`), so status,
  // phases, log streaming, and approval all reuse the `/jobs/*` surface.
  // These two endpoints exist only to own the dispatch shape — see
  // `jobs/retrospective.ts` for why the flags matter — and to serve the
  // history list with findings already parsed out of the artefacts.

  app.post('/retrospectives', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as RetrospectiveRequest

      const active = findActiveRetrospective(await stateBackend.listJobs())
      if (active) {
        res.status(409).json({
          error: 'retrospective_in_progress',
          message: `Retrospective ${active.id} is still running (${active.status}). Finish or cancel it first.`,
          jobId: active.id,
        })
        return
      }

      assertRetrospectiveTiersAvailable(
        normalizeRetrospectiveTiers(body.tiers),
        Boolean(runnerCtx?.settings.upstream),
      )

      const job = await dispatcher.dispatch(buildRetrospectiveJobInput(body))
      res.status(201).json({
        jobId: job.id,
        status: job.status,
        streamUrl: `/jobs/${job.id}/stream`,
      })
    } catch (err) {
      logger.error({ err }, 'Retrospective dispatch failed')
      res.status(400).json({ error: (err as Error).message })
    }
  })

  const reviewNotRunning = 'The review engine is not running. Turn reviews on under Settings → PR reviews.'

  /** An error a review route turns into a status code instead of a 500. */
  class ReviewHttpError extends Error {
    constructor(readonly status: number, message: string) {
      super(message)
    }
  }

  /**
   * Express 4 does not catch a rejected async handler, and an unhandled
   * rejection takes the runner down. Every review route goes through this.
   */
  function reviewRoute(handler: (req: Request, res: Response) => Promise<void>) {
    return (req: Request, res: Response) => {
      handler(req, res).catch(err => {
        if (res.headersSent) return
        if (err instanceof ReviewHttpError) { res.status(err.status).json({ error: err.message }); return }
        logger.error({ err, path: req.path }, 'Review request failed')
        res.status(500).json({ error: (err as Error).message })
      })
    }
  }

  /** The review record plus what only the runtime knows: the next timer and a parked draft. */
  async function reviewWithSchedule(review: PrReview) {
    const due = getReviewRuntime()?.coordinator.nextRoundAt(review.id)
    const latest = review.rounds[review.rounds.length - 1]
    const job = review.status === 'running' && latest?.jobId && !latest.endedAt
      ? await stateBackend.getJob(latest.jobId)
      : null
    return {
      ...review,
      ...(due ? { nextRoundAt: new Date(due).toISOString() } : {}),
      ...(job?.status === STATUS_AWAITING_DEVELOPER_INPUT ? { awaitingApproval: { jobId: job.id, since: job.updatedAt ?? job.createdAt } } : {}),
    }
  }

  async function ensureReviewRuntime() {
    const current = getReviewRuntime()
    if (current) return current
    if (!runnerCtx) return null
    const config = loadLocalConfig()
    if (!config?.reviews?.enabled) return null
    return ensureReviewEngine(runnerCtx, dispatcher, config)
  }

  /** Writes go through the coordinator's lock when it is up; with no engine, nothing else writes. */
  async function updateReview(id: string, fn: (review: PrReview) => Promise<PrReview | null> | PrReview | null) {
    const runtime = getReviewRuntime()
    if (runtime) return runtime.coordinator.update(id, fn)
    const review = await stateBackend.reviews.get(id)
    if (!review) return null
    const next = await fn(review)
    if (!next) return null
    next.updatedAt = new Date().toISOString()
    await stateBackend.reviews.save(next)
    return next
  }

  app.get('/reviews', reviewRoute(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined
    const rows = await stateBackend.reviews.list(status ? { status: status as never } : undefined)
    res.json(await Promise.all(rows.map(reviewWithSchedule)))
  }))

  app.get('/reviews/status', reviewRoute(async (_req, res) => {
    const runtime = getReviewRuntime()
    if (runtime) { res.json(runtime.status()); return }
    const config = loadLocalConfig()
    res.json({
      enabled: config?.reviews?.enabled === true,
      running: false,
      scms: config?.reviews?.scms ?? [],
      eventSource: config?.reviews?.eventSource,
      identity: config?.reviews?.identity,
    })
  }))

  app.post('/reviews/inbox/poll', reviewRoute(async (_req, res) => {
    const runtime = await ensureReviewRuntime()
    if (!runtime) throw new ReviewHttpError(409, reviewNotRunning)
    try {
      await runtime.pollInbox()
    } catch (err) {
      throw new ReviewHttpError(409, (err as Error).message)
    }
    res.json(runtime.status())
  }))

  app.get('/reviews/:id', reviewRoute(async (req, res) => {
    const review = await stateBackend.reviews.get(String(req.params.id))
    if (!review) throw new ReviewHttpError(404, 'Review not found')
    res.json(await reviewWithSchedule(review))
  }))

  app.post('/reviews', reviewRoute(async (req, res) => {
    const runtime = await ensureReviewRuntime()
    if (!runtime) throw new ReviewHttpError(409, 'Reviews are off. Turn them on under Settings → PR reviews and save.')
    const prUrl = typeof req.body?.prUrl === 'string' ? req.body.prUrl.trim() : ''
    const ref = parsePrUrl(prUrl)
    if (!ref) throw new ReviewHttpError(400, 'Paste a pull request URL, such as https://github.com/org/repo/pull/1, or owner/repo#1.')
    const scm = runnerCtx?.plugins.byId(ref.pluginId) as ScmPluginRuntime | undefined
    if (!scm) throw new ReviewHttpError(409, `No ${ref.pluginId} connection is configured. Add one under Settings → Integrations.`)
    let data: Record<string, unknown> = { url: ref.url }
    if (scm.getPrDetails) {
      try {
        const details = await scm.getPrDetails(ref)
        data = {
          url: details.url || ref.url,
          title: details.title,
          author: details.author,
          draft: details.draft,
          headSha: details.headSha,
          baseSha: details.baseSha,
        }
      } catch (err) {
        throw new ReviewHttpError(400, describePrReadError(err, ref, scm.manifest.displayName ?? ref.pluginId))
      }
    }
    const review = await runtime.coordinator.ingest({
      kind: 'manual',
      prRef: ref,
      at: new Date().toISOString(),
      data,
      source: 'manual',
    })
    if (!review) throw new ReviewHttpError(400, 'Could not start a review for that pull request.')
    // Started from a plan-mode review card: link it to that conversation here,
    // so the link survives the developer switching away before the dashboard
    // could record it. Never creates a conversation that does not exist.
    const investigationId = typeof req.body?.investigationId === 'string' ? req.body.investigationId.trim() : ''
    if (investigationId) {
      try {
        if (await stateBackend.getInvestigation(investigationId)) {
          await stateBackend.upsertInvestigation({ id: investigationId, reviewIds: [review.id] })
        }
      } catch (err) {
        logger.warn({ err, investigationId, reviewId: review.id }, 'Could not link the review to its conversation')
      }
    }
    res.status(201).json(await reviewWithSchedule(review))
  }))

  type ReviewControl = 'pause' | 'resume' | 'stop' | 'skip' | 'rerun'
  for (const action of ['pause', 'resume', 'stop', 'skip', 'rerun'] as ReviewControl[]) {
    app.post(`/reviews/:id/${action}`, reviewRoute(async (req, res) => {
      const id = String(req.params.id)
      const runtime = action === 'rerun' || action === 'resume' ? await ensureReviewRuntime() : getReviewRuntime()
      if (!runtime) {
        if (action === 'rerun' || action === 'resume') {
          if (!await stateBackend.reviews.get(id)) throw new ReviewHttpError(404, 'Review not found')
          throw new ReviewHttpError(409, reviewNotRunning)
        }
        // With no engine there is no live round to cancel; record the intent so a later start honours it.
        const review = await updateReview(id, current => {
          current.status = action === 'skip' ? 'skipped' : 'paused'
          current.pauseReason = action === 'skip' ? undefined : 'user'
          if (action === 'skip') current.pendingEvents = []
          return current
        })
        if (!review) throw new ReviewHttpError(404, 'Review not found')
        res.json(review)
        return
      }
      const coordinator = runtime.coordinator
      const review = action === 'pause' ? await coordinator.pause(id)
        : action === 'resume' ? await coordinator.resume(id)
          : action === 'stop' ? await coordinator.stop(id)
            : action === 'skip' ? await coordinator.skip(id)
              : await coordinator.requestRound(id)
      if (!review) throw new ReviewHttpError(404, 'Review not found')
      res.json(await reviewWithSchedule(review))
    }))
  }

  app.patch('/reviews/:id/findings/:findingId', reviewRoute(async (req, res) => {
    const status = req.body?.status
    if (!['open', 'addressed', 'declined', 'withdrawn'].includes(status)) {
      throw new ReviewHttpError(400, 'status must be open, addressed, declined, or withdrawn')
    }
    const findingId = String(req.params.findingId)
    const review = await updateReview(String(req.params.id), current => {
      const finding = current.ledger.findings.find(item => item.id === findingId)
      if (!finding) return null
      finding.status = status
      finding.lastTouchedRound = current.totals.rounds
      return current
    })
    if (!review) throw new ReviewHttpError(404, 'Review or finding not found')
    res.json(await reviewWithSchedule(review))
  }))

  app.delete('/reviews/:id', reviewRoute(async (req, res) => {
    const id = String(req.params.id)
    const runtime = getReviewRuntime()
    if (runtime) {
      if (!await runtime.coordinator.remove(id)) throw new ReviewHttpError(404, 'Review not found')
    } else {
      if (!await stateBackend.reviews.get(id)) throw new ReviewHttpError(404, 'Review not found')
      await stateBackend.reviews.delete(id)
    }
    res.status(204).end()
  }))

  app.post('/reviews/:id/verdict', reviewRoute(async (req, res) => {
    const action = req.body?.action === 'discard' ? 'discard' : req.body?.action === 'edit' ? 'edit' : 'submit'
    const review = await updateReview(String(req.params.id), async current => {
      const pending = current.pendingVerdict
      if (!pending) throw new ReviewHttpError(404, 'No pending verdict')
      const body = typeof req.body?.body === 'string' ? req.body.body : pending.body
      const event = req.body?.event === 'approve' || req.body?.event === 'request_changes' || req.body?.event === 'comment'
        ? req.body.event as ReviewVerdict
        : pending.verdict
      if (action === 'edit') {
        current.pendingVerdict = { ...pending, body, verdict: event }
        return current
      }
      if (action === 'submit') {
        const scm = runnerCtx?.plugins.byId(current.prRef.pluginId) as ScmPluginRuntime | undefined
        const marked = body.includes(REVIEW_MARKER_PREFIX) ? body : `${body}\n\n${reviewMarker(current.id)}`
        if (!scm?.submitReview && !(scm?.submitPendingReview && pending.pendingReviewId)) {
          throw new ReviewHttpError(409, 'This SCM connection cannot submit reviews.')
        }
        try {
          if (scm.submitPendingReview && pending.pendingReviewId) {
            await scm.submitPendingReview(current.prRef, pending.pendingReviewId, event, marked)
          } else {
            await scm.submitReview!(current.prRef, {
              event,
              body: marked,
              comments: pending.heldComments ?? [],
              commitSha: current.pr.headSha || undefined,
            })
          }
        } catch (err) {
          throw new ReviewHttpError(502, `The SCM refused the verdict: ${(err as Error).message}`)
        }
        const latest = current.rounds[current.rounds.length - 1]
        if (latest) latest.verdict = event
      }
      current.pendingVerdict = undefined
      current.ledger.pendingReviewId = undefined
      if (current.status === 'awaiting-verdict') current.status = current.pr.state === 'open' ? 'idle' : 'done'
      return current
    })
    if (!review) throw new ReviewHttpError(404, 'Review not found')
    res.json(await reviewWithSchedule(review))
  }))

  app.get('/reviews-settings', reviewRoute(async (_req, res) => {
    const config = loadLocalConfig()
    res.json(config?.reviews ?? { enabled: false })
  }))

  app.put('/reviews-settings', reviewRoute(async (req, res) => {
    const existing = loadLocalConfig() ?? ({} as LocalConfig)
    const next = { ...existing, reviews: req.body } as LocalConfig
    const validated = validateLocalConfig(next)
    if (!validated.success) {
      throw new ReviewHttpError(400, validated.issues.map(issue => issue.message).join('; '))
    }
    saveLocalConfig(validated.config)
    try {
      const runtime = runnerCtx ? await syncReviewEngine(runnerCtx, dispatcher, validated.config) : null
      res.json({ ...(validated.config.reviews ?? {}), running: runtime !== null })
    } catch (err) {
      logger.error({ err }, 'Review engine failed to start')
      res.json({ ...(validated.config.reviews ?? {}), running: false, error: (err as Error).message })
    }
  }))

  app.get('/retrospectives', async (_req: Request, res: Response) => {
    try {
      const jobs = await stateBackend.listJobsByType(JobType.Retrospective)
      const summaries = jobs
        .slice()
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map(summarizeRetrospective)
      res.json(summaries)
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // Findings for one run. Lets the approval checkpoint render the report
  // without teaching the dashboard how to parse the raw artefact payload —
  // `summarizeRetrospective` stays the only reader of that shape.
  app.get('/retrospectives/:jobId', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const job = await stateBackend.getJob(jobId)
      if (!job) {
        res.status(404).json({ error: `Job ${jobId} not found` })
        return
      }
      if (job.type !== JobType.Retrospective) {
        res.status(400).json({ error: `Job ${jobId} is not a retrospective (type "${job.type}")` })
        return
      }
      res.json(summarizeRetrospective(job))
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Campaign child mutations ────────────────────────────────────────────
  //
  // Live-control endpoints forwarded to the dispatcher's coordinator. Each
  // mutates `campaignChildren[]` on the parent (skip / reset / cancel),
  // re-runs the coordinator sweep, and optionally interrupts the underlying
  // child Job. They are POSTs (not PATCHes) because the dispatcher may
  // dispatch new children as a side effect — the result is not idempotent
  // in the request-replay sense.

  app.post('/jobs/:jobId/children/:name/skip', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      await dispatcher.campaignSkipChild(jobId, name, reason)
      res.json({ ok: true, action: 'skip', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  app.post('/jobs/:jobId/children/:name/rerun', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      await dispatcher.campaignRerunChild(jobId, name, reason)
      res.json({ ok: true, action: 'rerun', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  app.post('/jobs/:jobId/children/:name/cancel', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      await dispatcher.campaignCancelChild(jobId, name, reason)
      res.json({ ok: true, action: 'cancel', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // Abandon = unified Skip-or-Cancel (the dashboard's single button). Idempotent
  // on already-terminated children: a double-click returns 200 with a no-op
  // payload instead of a 4xx. Legacy `/skip` and `/cancel` routes remain for
  // MCP back-compat; the dashboard only calls /abandon.
  app.post('/jobs/:jobId/children/:name/abandon', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      await dispatcher.campaignAbandonChild(jobId, name, reason)
      res.json({ ok: true, action: 'abandon', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // Resume = re-enter the existing failed/escalated child Job at its last
  // phase. Optional `note` becomes a framed developer-input message via
  // the dispatcher's sendMessage path.
  app.post('/jobs/:jobId/children/:name/resume', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      const note = typeof req.body?.note === 'string' ? req.body.note : undefined
      await dispatcher.campaignResumeChild(jobId, name, note)
      res.json({ ok: true, action: 'resume', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // Start = manually dispatch a ready child, bypassing the parallelism
  // cap / halt-on-failure pause. Safe because `ready` already means
  // dependencies are satisfied. Rejects non-ready children with a 400.
  app.post('/jobs/:jobId/children/:name/start', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
      await dispatcher.campaignStartChild(jobId, name)
      res.json({ ok: true, action: 'start', child: name })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // ── Artefact content ────────────────────────────────────────────────────
  // Read-only endpoint that returns the text content of an artefact whose
  // `data.path` points at a file inside the job's working directory. Used by
  // the dashboard to render `plan-md`, `report-md`, `implementation-plan-md`,
  // `analysis-contract`, etc. in a modal.
  //
  // Security: the resolved path MUST stay inside `{workingDir}/{jobId}/`.

  app.get('/jobs/:jobId/artifacts/:artifactId/content', async (req: Request, res: Response) => {
    const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
    const artifactId = Array.isArray(req.params.artifactId) ? req.params.artifactId[0] : req.params.artifactId

    try {
      const job = await stateBackend.getJob(jobId)
      if (!job) {
        res.status(404).json({ error: `Job not found: ${jobId}` })
        return
      }

      const artifact = (job.artifacts ?? []).find(a => a.id === artifactId)
      if (!artifact) {
        res.status(404).json({ error: `Artifact not found: ${artifactId}` })
        return
      }

      const rawPath = (artifact.data as Record<string, unknown> | undefined)?.['path']
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        res.status(400).json({ error: 'Artifact has no `data.path` to read' })
        return
      }

      const config = loadLocalConfig()
      const workingDir = resolveLocalWorkingDir(config)
      let resolved: string
      try {
        resolved = resolveJobArtifactPath(workingDir, jobId, rawPath)
      } catch (err) {
        if (err instanceof ArtifactPathEscapeError) {
          logger.warn({ jobId, artifactId, rawPath }, 'Artifact path escape attempt blocked')
          res.status(400).json({ error: err.message })
          return
        }
        throw err
      }

      const content = await fs.promises.readFile(resolved, 'utf-8')
      res.setHeader('Content-Type', mimeForPath(resolved))
      res.send(content)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      res.status(404).json({ error: `Could not read artifact content: ${msg}` })
    }
  })

  // ── Job code diff (PR preview) ──────────────────────────────────────────
  // Returns the changes the agent has made in the cloned target repo,
  // relative to the base branch. Powers the dashboard "Changes" tab and the
  // pre-PR preview gate so developers can see exactly what is being built
  // before any PR is opened on the SCM.
  //
  // Read-only: it never mutates the checkout. The repo dir is resolved from
  // the job's workspace layout and confined to `{workingDir}/{jobId}/`.
  app.get('/jobs/:jobId/diff', async (req: Request, res: Response) => {
    const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId

    try {
      const job = await stateBackend.getJob(jobId)
      if (!job) {
        res.status(404).json({ error: `Job not found: ${jobId}` })
        return
      }

      const config = loadLocalConfig()
      const workingDir = resolveLocalWorkingDir(config)
      const jobWorkingDir = path.resolve(workingDir, jobId)
      const layout = await resolvePrimaryRepoCheckout(job, jobWorkingDir)

      // No repo checkout registered yet (job hasn't reached coding). Report
      // an empty-but-available diff so the dashboard shows a clean state.
      if (!layout.repoCheckoutAbsDir) {
        res.json(emptyJobDiff(typeof req.query.base === 'string' ? req.query.base : undefined))
        return
      }

      const repoDir = path.resolve(layout.repoCheckoutAbsDir)
      if (!repoDir.startsWith(jobWorkingDir + path.sep) && repoDir !== jobWorkingDir) {
        logger.warn({ jobId, repoDir }, 'Job diff repo path escape attempt blocked')
        res.status(400).json({ error: 'Repo checkout is outside the job working directory' })
        return
      }

      // Allow conservative ref characters only; git refs never contain spaces,
      // `~^:?*[` or `..`. This keeps the value tame even though simple-git passes
      // args as an array (no shell), and rejects obvious garbage early.
      const safeRef = (v: unknown): string | undefined => {
        if (typeof v !== 'string') return undefined
        const t = v.trim()
        if (!t || t.length > 255 || t.includes('..') || /[\s~^:?*[\\]/.test(t)) return undefined
        return t
      }
      const baseParam = safeRef(req.query.base)
      const headParam = safeRef(req.query.head)
      const diff = await computeJobDiff({ repoDir, base: resolveDiffBase(job, baseParam), head: headParam })
      res.json(diff)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.error({ err, jobId }, 'Job diff computation failed')
      res.status(500).json({ error: `Could not compute job diff: ${msg}` })
    }
  })

  // GET /system/editors — which local editors the runner can launch. Empty in
  // hybrid mode (the runner host is not the developer's desktop), so the
  // dashboard hides the "Open in editor" affordance entirely.
  app.get('/system/editors', async (_req: Request, res: Response) => {
    if (mode !== 'local') {
      res.json({ mode, editors: [] })
      return
    }
    try {
      const editors = await detectEditors()
      res.json({ mode, editors: editors.map(e => ({ id: e.id, name: e.name })) })
    } catch (err) {
      logger.error({ err }, 'Editor detection failed')
      res.status(500).json({ error: 'Could not detect editors' })
    }
  })

  // POST /jobs/:jobId/open — launch the developer's editor (or file manager)
  // against the job's repo checkout. Local mode only; the directory is resolved
  // server-side from the jobId (never trusting a client path), and only the
  // editor id is client-supplied (validated against the detected allowlist).
  app.post('/jobs/:jobId/open', async (req: Request, res: Response) => {
    if (mode !== 'local') {
      res.status(403).json({ error: 'Opening a local editor is only available in local mode' })
      return
    }
    const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
    const body = (req.body ?? {}) as { target?: unknown; editor?: unknown }
    const target = body.target === 'folder' ? 'folder' : 'editor'
    const editorId = typeof body.editor === 'string' && body.editor.trim() ? body.editor.trim() : undefined

    try {
      const job = await stateBackend.getJob(jobId)
      if (!job) {
        res.status(404).json({ error: `Job not found: ${jobId}` })
        return
      }

      const config = loadLocalConfig()
      const workingDir = resolveLocalWorkingDir(config)
      const jobWorkingDir = path.resolve(workingDir, jobId)
      const layout = await resolvePrimaryRepoCheckout(job, jobWorkingDir)
      if (!layout.repoCheckoutAbsDir) {
        res.status(409).json({ error: 'No repository checkout yet — the agent has not cloned the repo.' })
        return
      }

      const repoDir = path.resolve(layout.repoCheckoutAbsDir)
      if (!repoDir.startsWith(jobWorkingDir + path.sep) && repoDir !== jobWorkingDir) {
        logger.warn({ jobId, repoDir }, 'Job open repo path escape attempt blocked')
        res.status(400).json({ error: 'Repo checkout is outside the job working directory' })
        return
      }
      try {
        const stat = await fs.promises.stat(repoDir)
        if (!stat.isDirectory()) throw new Error('not a directory')
      } catch {
        res.status(409).json({ error: 'Repository checkout directory does not exist yet.' })
        return
      }

      if (target === 'folder') {
        revealFolder(repoDir)
        res.json({ ok: true, target, path: repoDir })
        return
      }

      const editor = await openInEditor(editorId, repoDir)
      res.json({ ok: true, target, editor: { id: editor.id, name: editor.name }, path: repoDir })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.error({ err, jobId }, 'Open editor failed')
      res.status(500).json({ error: msg })
    }
  })

  // Developer-facing edit endpoint. The dashboard artefact reader uses this
  // to let humans tweak agent-produced specs / plans / reports before
  // approving the phase, without needing to drop into a terminal. Editing
  // is restricted to text-like extensions (see EDITABLE_ARTIFACT_EXTENSIONS)
  // and the same path-traversal guards as the GET sibling above.
  app.put('/jobs/:jobId/artifacts/:artifactId/content', async (req: Request, res: Response) => {
    const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
    const artifactId = Array.isArray(req.params.artifactId) ? req.params.artifactId[0] : req.params.artifactId

    try {
      const job = await stateBackend.getJob(jobId)
      if (!job) {
        res.status(404).json({ error: `Job not found: ${jobId}` })
        return
      }

      const artifacts = job.artifacts ?? []
      const artifactIdx = artifacts.findIndex(a => a.id === artifactId)
      if (artifactIdx === -1) {
        res.status(404).json({ error: `Artifact not found: ${artifactId}` })
        return
      }
      const artifact = artifacts[artifactIdx]

      const rawPath = (artifact.data as Record<string, unknown> | undefined)?.['path']
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        res.status(400).json({ error: 'Artifact has no `data.path` to edit' })
        return
      }
      if (!isEditableArtifactPath(rawPath)) {
        res.status(415).json({
          error: `Artifact extension is not editable from the dashboard (allowed: ${[...EDITABLE_ARTIFACT_EXTENSIONS].join(', ')})`,
        })
        return
      }

      const body = req.body as { content?: unknown } | undefined
      const content = body?.content
      if (typeof content !== 'string') {
        res.status(400).json({ error: 'Request body must include `content` as a string' })
        return
      }
      if (Buffer.byteLength(content, 'utf-8') > MAX_ARTIFACT_EDIT_BYTES) {
        res.status(413).json({ error: `Artifact body exceeds ${MAX_ARTIFACT_EDIT_BYTES} bytes` })
        return
      }

      const config = loadLocalConfig()
      const workingDir = resolveLocalWorkingDir(config)
      let resolved: string
      try {
        resolved = resolveJobArtifactPath(workingDir, jobId, rawPath)
      } catch (err) {
        if (err instanceof ArtifactPathEscapeError) {
          logger.warn({ jobId, artifactId, rawPath }, 'Artifact edit path escape attempt blocked')
          res.status(400).json({ error: err.message })
          return
        }
        throw err
      }

      // Make sure the file the agent registered actually exists before we
      // accept an edit — refuse to create new files via this endpoint so we
      // never resurrect a deleted artefact target.
      try {
        await fs.promises.stat(resolved)
      } catch {
        res.status(404).json({ error: `Artifact file no longer exists: ${rawPath}` })
        return
      }

      await fs.promises.mkdir(path.dirname(resolved), { recursive: true })
      await fs.promises.writeFile(resolved, content, 'utf-8')

      const updatedArtifact = {
        ...artifact,
        editedAt: new Date().toISOString(),
        editedBy: 'developer',
      }
      const nextArtifacts = artifacts.slice()
      nextArtifacts[artifactIdx] = updatedArtifact
      await stateBackend.updateJob(jobId, { artifacts: nextArtifacts })
      await stateBackend.appendLog(
        jobId,
        `[artifact-edit] ${updatedArtifact.phase}/${updatedArtifact.kind}: developer edited ${rawPath}`,
      )

      res.json({ artifact: updatedArtifact })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.error({ err, jobId, artifactId }, 'Artifact edit failed')
      res.status(500).json({ error: `Could not save artifact content: ${msg}` })
    }
  })

  // ── Log streaming (SSE) ─────────────────────────────────────────────────

  app.get('/jobs/:jobId/stream', async (req: Request, res: Response) => {
    const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
    const job = await stateBackend.getJob(jobId)

    if (!job) {
      res.status(404).json({ error: 'Job not found' })
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')

    // Send existing logs first. `?tail=N` replays only the last N lines —
    // the intake chat's active-run card needs the newest line, not the
    // whole console.
    const totalLines = await stateBackend.logLength(jobId)
    const replayStart = resolveLogReplayStart(totalLines, req.query['tail'])
    const existingLogs = await stateBackend.getLog(jobId, replayStart)
    for (const line of existingLogs) {
      res.write(formatSseFrame(line))
    }

    // Absolute index into the log, not the length of the replayed slice:
    // with `?tail=N` the slice starts mid-log, and a relative count would
    // make the poll below re-send lines the client already has.
    let lastLen = replayStart + existingLogs.length
    const interval = setInterval(async () => {
      try {
        const currentLen = await stateBackend.logLength(jobId)
        if (currentLen > lastLen) {
          const newLines = await stateBackend.getLog(jobId, lastLen)
          for (const line of newLines) {
            res.write(formatSseFrame(line))
          }
          lastLen = currentLen
        }

        // Check if job is done
        const currentJob = await stateBackend.getJob(jobId)
        if (currentJob && isStoppedStatus(currentJob.status)) {
          res.write(formatSseFrame(currentJob.status, 'done'))
          clearInterval(interval)
          res.end()
        }
      } catch {
        // Ignore poll errors
      }
    }, 1000)

    req.on('close', () => {
      clearInterval(interval)
    })
  })

  // ── Live job controls ───────────────────────────────────────────────────
  //
  // Toggle the `interactive` flag on a running or parked job. Going ON has
  // no immediate effect; the next workflow phase boundary that carries
  // `interactive_checkpoint: true` will park for approval. Going OFF on a
  // job currently parked at an interactive checkpoint auto-releases the
  // park and advances to the next phase.

  app.patch('/jobs/:jobId/interactive', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const body = req.body as { interactive?: unknown } | undefined
      if (typeof body?.interactive !== 'boolean') {
        res.status(400).json({ error: '`interactive` (boolean) is required in the body' })
        return
      }
      const updated = await dispatcher.setJobInteractive(jobId, body.interactive)
      res.json({
        jobId: updated.id,
        interactive: updated.interactive,
        status: updated.status,
        phase: updated.phase,
      })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // ── Resume ──────────────────────────────────────────────────────────────

  app.post('/jobs/:jobId/resume', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const { fromPhase, clearSession } = req.body ?? {}
      await dispatcher.resumeJob(jobId, fromPhase, clearSession)
      res.json({ resumed: jobId })
    } catch (err) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  app.post('/jobs/:jobId/cancel', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      const updated = await dispatcher.cancelJob(jobId, reason)
      res.json({ cancelled: updated.id, status: updated.status })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  app.post('/jobs/:jobId/pause', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined
      const updated = await dispatcher.pauseJob(jobId, reason)
      res.json({ paused: updated.id, status: updated.status, awaitingEvent: updated.awaitingEvent })
    } catch (err) {
      const msg = (err as Error).message
      const code = /not found/i.test(msg) ? 404 : 400
      res.status(code).json({ error: msg })
    }
  })

  // ── Message injection ───────────────────────────────────────────────────

  app.post('/jobs/:jobId/message', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const { message } = req.body ?? {}
      if (!message) { res.status(400).json({ error: 'message is required' }); return }
      await dispatcher.sendMessage(jobId, message)
      res.json({ sent: true })
    } catch (err) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  // ── Insight curation ────────────────────────────────────────────────────
  //
  // Insights are recorded by agents via `add_insight` and surfaced in the
  // dashboard's Insights tab. Users can edit, approve, reject, or tag them
  // with a target layer (tenant/repo) before the evaluator phase ships
  // approved entries via `propose_change`.
  //
  // Backfill: legacy insights persisted before this feature lacked `id` /
  // `status`. We assign synthetic ids on first read and persist back so
  // subsequent PATCH/DELETE can address them.

  async function ensureInsightIds(jobId: string): Promise<Job> {
    const job = await stateBackend.getJob(jobId) as Job | null
    if (!job) throw Object.assign(new Error('Job not found'), { httpCode: 404 })
    const insights = job.insights ?? []
    let mutated = false
    const seen = new Set<string>()
    const backfilled: Insight[] = insights.map((ins, idx) => {
      let id = ins.id
      if (!id || seen.has(id)) {
        id = `ins-legacy-${idx}-${Math.random().toString(36).slice(2, 8)}`
        mutated = true
      }
      seen.add(id)
      const status: InsightStatus = ins.status ?? 'pending'
      if (status !== ins.status) mutated = true
      return { ...ins, id, status }
    })
    if (mutated) {
      await stateBackend.updateJob(jobId, { insights: backfilled })
      return (await stateBackend.getJob(jobId)) as Job
    }
    return job
  }

  app.get('/jobs/:jobId/insights', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const job = await ensureInsightIds(jobId)
      // By default, return ONLY this job's own insights. Campaign children
      // get sibling-inherited insights seeded into `job.insights` (tagged
      // with `sourceChildName`) so the prompt builder can surface them as
      // context — but those belong to the originating sibling's job page
      // for curation. Pass ?includeInherited=1 to opt back in (debugging).
      const includeInherited =
        req.query.includeInherited === '1' || req.query.includeInherited === 'true'
      const all = job.insights ?? []
      const insights = includeInherited ? all : all.filter((i) => !i.sourceChildName)
      res.json({ jobId, insights, inheritedCount: all.length - insights.length })
    } catch (err) {
      const e = err as Error & { httpCode?: number }
      res.status(e.httpCode ?? 400).json({ error: e.message })
    }
  })

  const ALLOWED_LAYERS: InsightLayer[] = ['tenant', 'repo']
  const ALLOWED_STATUSES: InsightStatus[] = ['pending', 'approved', 'rejected']

  app.patch('/jobs/:jobId/insights/:insightId', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const insightId = Array.isArray(req.params.insightId) ? req.params.insightId[0] : req.params.insightId
      const body = (req.body ?? {}) as {
        status?: unknown
        userLayer?: unknown
        editedSummary?: unknown
        editedDetail?: unknown
        editedSuggestion?: unknown
        editedBy?: unknown
      }

      if (body.status !== undefined && !ALLOWED_STATUSES.includes(body.status as InsightStatus)) {
        res.status(400).json({ error: `status must be one of ${ALLOWED_STATUSES.join(', ')}` })
        return
      }
      if (
        body.userLayer !== undefined &&
        body.userLayer !== null &&
        !ALLOWED_LAYERS.includes(body.userLayer as InsightLayer)
      ) {
        res.status(400).json({ error: `userLayer must be one of ${ALLOWED_LAYERS.join(', ')} or null` })
        return
      }
      for (const k of ['editedSummary', 'editedDetail', 'editedSuggestion', 'editedBy'] as const) {
        if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') {
          res.status(400).json({ error: `${k} must be a string when present` })
          return
        }
      }

      const job = await ensureInsightIds(jobId)
      const insights = [...(job.insights ?? [])]
      const idx = insights.findIndex((i) => i.id === insightId)
      if (idx < 0) { res.status(404).json({ error: 'Insight not found' }); return }

      const now = new Date().toISOString()
      const editor = typeof body.editedBy === 'string' && body.editedBy ? body.editedBy : 'dashboard-user'
      const prev = insights[idx]
      const next: Insight = { ...prev }

      let editTouched = false
      let decisionTouched = false

      if (body.status !== undefined && body.status !== prev.status) {
        next.status = body.status as InsightStatus
        decisionTouched = true
      }
      if (body.userLayer !== undefined) {
        if (body.userLayer === null) delete next.userLayer
        else next.userLayer = body.userLayer as InsightLayer
        decisionTouched = true
      }
      for (const k of ['editedSummary', 'editedDetail', 'editedSuggestion'] as const) {
        if (body[k] === undefined) continue
        const v = body[k]
        if (v === null || v === '') {
          if (next[k] !== undefined) { delete next[k]; editTouched = true }
        } else if (typeof v === 'string' && next[k] !== v) {
          next[k] = v
          editTouched = true
        }
      }

      if (editTouched) { next.editedBy = editor; next.editedAt = now }
      if (decisionTouched) { next.decidedBy = editor; next.decidedAt = now }

      insights[idx] = next
      const updated = await stateBackend.updateJob(jobId, { insights })
      res.json({ insight: next, totalInsights: updated.insights?.length ?? 0 })
    } catch (err) {
      const e = err as Error & { httpCode?: number }
      res.status(e.httpCode ?? 400).json({ error: e.message })
    }
  })

  // Soft-delete: maps to status='rejected' so we preserve the audit trail.
  // Pass ?hard=1 to actually remove the row.
  app.delete('/jobs/:jobId/insights/:insightId', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const insightId = Array.isArray(req.params.insightId) ? req.params.insightId[0] : req.params.insightId
      const hard = req.query.hard === '1' || req.query.hard === 'true'

      const job = await ensureInsightIds(jobId)
      const insights = [...(job.insights ?? [])]
      const idx = insights.findIndex((i) => i.id === insightId)
      if (idx < 0) { res.status(404).json({ error: 'Insight not found' }); return }

      const now = new Date().toISOString()
      if (hard) {
        insights.splice(idx, 1)
      } else {
        insights[idx] = {
          ...insights[idx],
          status: 'rejected',
          decidedBy: 'dashboard-user',
          decidedAt: now,
        }
      }
      const updated = await stateBackend.updateJob(jobId, { insights })
      res.json({ removed: hard, insightId, totalInsights: updated.insights?.length ?? 0 })
    } catch (err) {
      const e = err as Error & { httpCode?: number }
      res.status(e.httpCode ?? 400).json({ error: e.message })
    }
  })

  // ── Per-phase model overrides ───────────────────────────────────────────
  //
  // Dashboards (Job Detail "Phase strip") use these to pin a different
  // model for a single phase of a single job — without touching the
  // workflow file. The override lives on the Job and is consulted by
  // `runJob` next time the phase enters. Two endpoints:
  //
  //   PATCH /jobs/:id/phase-overrides — set/clear an override (no exec)
  //   POST  /jobs/:id/phases/:phase/rerun — set override + restart phase
  //
  // Phase names are validated against the job's resolved workflow so a
  // typo from a stale dashboard tab fails loud instead of silently
  // creating a no-op entry.

  app.patch('/jobs/:jobId/phase-overrides', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const { phase, model, provider, clear } = req.body ?? {}
      if (typeof phase !== 'string' || !phase) {
        res.status(400).json({ error: 'phase is required' })
        return
      }
      if (!clear && (typeof model !== 'string' || !model)) {
        res.status(400).json({ error: 'model is required unless clear=true' })
        return
      }
      if (provider !== undefined && typeof provider !== 'string') {
        res.status(400).json({ error: 'provider must be a string when present' })
        return
      }
      const updated = await dispatcher.setPhaseOverride(
        jobId,
        phase,
        clear ? null : { model, provider },
      )
      res.json({ phaseModelOverrides: updated.phaseModelOverrides ?? {} })
    } catch (err) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  app.post('/jobs/:jobId/phases/:phase/rerun', async (req: Request, res: Response) => {
    try {
      const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId
      const phase = Array.isArray(req.params.phase) ? req.params.phase[0] : req.params.phase
      if (!phase) { res.status(400).json({ error: 'phase is required' }); return }
      const { model, provider } = req.body ?? {}
      if (model !== undefined && typeof model !== 'string') {
        res.status(400).json({ error: 'model must be a string when present' })
        return
      }
      if (provider !== undefined && typeof provider !== 'string') {
        res.status(400).json({ error: 'provider must be a string when present' })
        return
      }
      const override = typeof model === 'string' && model
        ? { model, provider: typeof provider === 'string' ? provider : undefined }
        : undefined
      await dispatcher.rerunPhase(jobId, phase, override)
      res.json({ rerunning: true, phase })
    } catch (err) {
      res.status(400).json({ error: (err as Error).message })
    }
  })

  // ── Proposals (read-only) ───────────────────────────────────────────────
  //
  // The dashboard renders a read-only mirror of in-flight self-improvement
  // PRs. Approvals happen on the git provider — this endpoint just
  // exposes "what's open right now" so a developer doesn't have to dig
  // through GitHub/Bitbucket UI to see what their agents proposed.
  //
  // Tenant scoping: the runner's process-wide tenant id (passed in via
  // `RunnerServerOptions.tenantId`) is the default. Cloud/team setups can
  // override per request via `?tenantId=<id>` — useful when a single
  // dashboard surfaces multiple tenants in the future.

  app.get('/proposals', async (req: Request, res: Response) => {
    try {
      const requested = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined
      const scope = requested ?? tenantId
      if (!scope) {
        res.status(400).json({
          error: 'tenantId is not configured on this runner; pass ?tenantId=<id> to scope the query.',
        })
        return
      }
      const status = typeof req.query.status === 'string' ? req.query.status : undefined
      if (status && status !== 'pending' && status !== 'approved' && status !== 'rejected') {
        res.status(400).json({ error: `invalid status "${status}" — must be pending, approved, or rejected` })
        return
      }
      const proposals = await stateBackend.listProposals(scope, status as 'pending' | 'approved' | 'rejected' | undefined)
      res.json({
        tenantId: scope,
        count: proposals.length,
        proposals: proposals.map(p => ({
          id: p.id,
          jobId: p.jobId,
          type: p.type,
          title: p.title,
          status: p.status,
          targetLayer: p.targetLayer,
          prUrl: p.prUrl,
          branch: p.branch,
          fileCount: p.files?.length ?? 0,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })),
      })
    } catch (err) {
      logger.error({ err }, 'GET /proposals failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Configuration ────────────────────────────────────────────────────────

  app.get('/config', (_req: Request, res: Response) => {
    try {
      const configPath = defaultConfigPath()
      const result = loadLocalConfigRaw()

      // If the on-disk file is malformed (e.g. an older save wrote an empty
      // sub-object that the current schema rejects), surface it as data
      // rather than a 500. The dashboard can then render the offending
      // file alongside an "Invalid config — please re-save" banner instead
      // of a generic error toast.
      if (result.kind === 'invalid') {
        logger.warn(
          { configPath, error: result.error.message },
          'Local config is invalid — returning raw payload to dashboard for repair',
        )
        res.json({
          config: null,
          configPath,
          mode: 'local',
          resolved: {
            intelligenceDir: resolveIntelligenceDir(null),
            workingDir: resolveLocalWorkingDir(null),
          },
          configError: result.error.message,
          rawConfig: result.raw,
        })
        return
      }

      const config = result.kind === 'ok' ? result.config : null
      const detected = detectMode(config)

      // Auto-derive `llm.defaultProvider` when the user has exactly one
      // executor plugin enabled in `plugins.installed` and has not yet
      // explicitly chosen a default. Without this, fresh installs that
      // completed claude-login still see "Missing: LLM provider" on the
      // Home banner because the readiness check only looks at the
      // explicit `defaultProvider` field, while the runner's resolver
      // would happily fall back to the sole installed executor at job
      // start. We synthesise here so the wire response matches runtime
      // behaviour. Persisted writes go through `pluginSavePluginConfig`
      // (further down), which sets the same field on disk so the value
      // survives once the user touches Settings.
      //
      // We treat an executor slot as "actually configured" when it is
      // enabled AND its `config` object has at least one key. This lets
      // us pick the right default when more than one executor plugin
      // ships built-in (e.g. anthropic + openai both auto-register as
      // `enabled: true`, but only the one the user filled in has any
      // config keys). Without this, the synthesis only fires when
      // exactly one executor is enabled, and the Home banner reports
      // "Missing: LLM provider" even though the user has a working
      // provider — because the other built-in still occupies an
      // enabled-but-empty slot.
      const enabledExecutorEntries = config
        ? Object.entries(config.plugins?.installed ?? {})
            .filter(([id, slot]) =>
              slot.enabled && BUILTIN_PLUGIN_IDS_BY_KIND.executor.includes(id),
            )
        : []
      const configuredExecutorIds = enabledExecutorEntries
        .filter(([, slot]) => Object.keys((slot.config ?? {}) as Record<string, unknown>).length > 0)
        .map(([id]) => id)
        .sort()
      const candidateExecutorIds = configuredExecutorIds.length > 0
        ? configuredExecutorIds
        : enabledExecutorEntries.map(([id]) => id).sort()
      // Pick the first candidate when one or more is available. Earlier
      // versions of this code only synthesised when exactly one
      // candidate existed, on the theory that picking between two
      // configured providers shouldn't be implicit. In practice the
      // runtime resolver already picks deterministically (first enabled
      // executor) when no defaultProvider is set, so the dashboard
      // banner was lying about a non-issue. Mirror the resolver's
      // pick-first behaviour here so the wire response matches what
      // jobs actually run on. The user can still override in Settings.
      const synthesisedDefaultProvider =
        config && !config.llm?.defaultProvider && candidateExecutorIds.length >= 1
          ? candidateExecutorIds[0]
          : undefined

      // Plugin-shape credentials (LLM, SCM, tracker) live under
      // `plugins.installed.<id>.config` and are redacted further down
      // via `redactPluginConfig` — the runner core no longer carries
      // per-provider redaction here.
      const safeConfig = config ? {
        ...config,
        llm: synthesisedDefaultProvider
          ? { ...(config.llm ?? {}), defaultProvider: synthesisedDefaultProvider }
          : config.llm,
        // S9 toggle. Always echo (even when `false`) so the
        // dashboard can render the switch in its actual state.
        inheritClaudeCodeMcps: config.inheritClaudeCodeMcps === true,
        // BYO MCP servers (S8). env / headers values get redacted
        // so secrets never round-trip through the dashboard. PUT
        // /config restores the on-disk value when it sees `...`.
        mcpServers: config.mcpServers
          ? Object.fromEntries(
              Object.entries(config.mcpServers).map(([id, raw]) => {
                const entry: Record<string, unknown> = { ...raw }
                if (raw.type === 'stdio' && raw.env) {
                  entry['env'] = Object.fromEntries(
                    Object.entries(raw.env).map(([k, v]) => [k, redactSecret(v)]),
                  )
                }
                if ((raw.type === 'http' || raw.type === 'sse') && raw.headers) {
                  entry['headers'] = Object.fromEntries(
                    Object.entries(raw.headers).map(([k, v]) => [k, redactSecret(v)]),
                  )
                }
                return [id, entry]
              }),
            )
          : undefined,
        // Plugins (PluginsConfig). Each `installed[id].config` may
        // hold per-plugin secrets — redact field names that look
        // secret-shaped (token / apiKey / password / secret) so the
        // dashboard can hint that the value is set without ever
        // shipping the real credential. PUT restores via isRedacted().
        plugins: config.plugins
          ? {
              ...(config.plugins.defaults ? { defaults: config.plugins.defaults } : {}),
              installed: Object.fromEntries(
                Object.entries(config.plugins.installed ?? {}).map(([id, entry]) => [
                  id,
                  {
                    enabled: entry.enabled,
                    config: redactPluginConfig(entry.config as Record<string, unknown> | undefined),
                  },
                ]),
              ),
            }
          : undefined,
        guardrails: config.guardrails
          ? {
              ...(typeof config.guardrails.enabled === 'boolean'
                ? { enabled: config.guardrails.enabled }
                : {}),
              ...(config.guardrails.rules ? { rules: config.guardrails.rules } : {}),
            }
          : undefined,
        // Upstream contribution. The token is a GitHub PAT that can open
        // issues and PRs under the operator's own account, so it gets the
        // same treatment as plugin credentials: redacted out, restored on
        // PUT when the dashboard echoes the `...` form back.
        upstream: config.upstream
          ? {
              ...config.upstream,
              ...(config.upstream.token ? { token: redactSecret(config.upstream.token) } : {}),
            }
          : undefined,
        decision: config.decision
          ? {
              ...config.decision,
              ...(config.decision.apiKey ? { apiKey: redactSecret(config.decision.apiKey) } : {}),
            }
          : undefined,
      } : null

      const guardrailsResolved = resolveGuardrails(config?.guardrails ?? null).resolved

      // `resolved` mirrors what the runner will actually use on disk:
      // - if the user has set `paths.workingDir` / `intelligence.dir`, those win
      // - otherwise the helpers fall back to the `~/.coro/...` defaults
      // The dashboard renders these as placeholders so leaving a path field
      // blank visibly means "use this default".
      res.json({
        config: safeConfig,
        configPath,
        mode: detected,
        resolved: {
          intelligenceDir: resolveIntelligenceDir(config),
          workingDir: resolveLocalWorkingDir(config),
          guardrails: guardrailsResolved,
          // Whether retrospective findings can reach the Coro repository.
          // Resolved rather than read off `config.upstream`, because the
          // env vars (`CORO_UPSTREAM_REPO_URL`, …) configure it just as
          // validly and the launch form must not offer a destination the
          // dispatcher will then refuse.
          upstreamConfigured: Boolean(resolveUpstreamConfig(config)),
          decisionConfigured: Boolean(resolveDecisionConfig(config)),
          // The install-wide policy before any repo/project override or
          // per-run patch, plus every preset expanded over the defaults so
          // the settings UI can preview a preset without re-implementing it.
          ticketing: resolveTicketingPolicy(config?.ticketing),
          ticketingPresets: describeTicketingPresets(),
        },
      })
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // GET /config/claude-code-mcps — preview helper for the
  // `inheritClaudeCodeMcps` toggle (S9). Returns the MCP server
  // entries the runner would discover from user-level Claude Code
  // configs, with secrets redacted. The dashboard uses this to show
  // operators exactly what the toggle inherits before they enable it.
  app.get('/config/claude-code-mcps', async (_req: Request, res: Response) => {
    try {
      const { discoverClaudeCodeMcpServers } = await import('../config/local-config')
      const { servers, sources } = discoverClaudeCodeMcpServers()
      const safe = Object.fromEntries(
        Object.entries(servers).map(([id, raw]) => {
          const entry: Record<string, unknown> = { ...raw }
          if (raw.type === 'stdio' && raw.env) {
            entry['env'] = Object.fromEntries(
              Object.entries(raw.env).map(([k, v]) => [k, redactSecret(v)]),
            )
          }
          if ((raw.type === 'http' || raw.type === 'sse') && raw.headers) {
            entry['headers'] = Object.fromEntries(
              Object.entries(raw.headers).map(([k, v]) => [k, redactSecret(v)]),
            )
          }
          return [id, entry]
        }),
      )
      res.json({ servers: safe, sources })
    } catch (err) {
      logger.error({ err }, 'GET /config/claude-code-mcps failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // GET /trackers/detected — which tracker a job would bind right now, and
  // every tracker-shaped MCP server seen. `?refresh=1` re-probes the
  // executor instead of using the cached inventory.
  app.get('/trackers/detected', async (req: Request, res: Response) => {
    try {
      if (!plugins) {
        res.json({ binding: null, candidates: [], reason: 'plugin registry unavailable', inventory: null })
        return
      }
      const { collectPluginMcpServers, collectUserMcpServers } = await import('../jobs/runner')
      const { resolveJobTracker } = await import('../trackers/resolve-job')
      const { peekMcpInventory } = await import('../trackers/inventory')
      let executor: PhaseExecutorRuntime | undefined
      try {
        executor = plugins.resolveExecutor({})
      } catch {
        executor = undefined
      }
      const policy = resolveTicketingPolicy(loadLocalConfig()?.ticketing)
      const resolution = await resolveJobTracker({
        job: { params: { ticketingPolicy: policy } },
        registry: plugins,
        ...(executor ? { executor } : {}),
        pluginMcpServers: {
          ...collectPluginMcpServers({ plugins, logger }),
          ...collectUserMcpServers({ logger }),
        } as unknown as Record<string, PluginMcpServerConfig>,
        cwd: path.join(os.tmpdir(), 'coro-mcp-inventory'),
        logger,
        refresh: req.query['refresh'] === '1',
        alwaysInventory: true,
      })
      const inventory = peekMcpInventory()
      res.json({
        binding: resolution.binding ?? null,
        candidates: resolution.candidates,
        reason: resolution.reason,
        inventory: inventory
          ? {
              origin: inventory.origin,
              observedAt: inventory.observedAt,
              servers: inventory.servers.map(s => ({
                name: s.name,
                status: s.status,
                ...(s.source ? { source: s.source } : {}),
                toolCount: s.tools.length,
              })),
            }
          : null,
      })
    } catch (err) {
      logger.error({ err }, 'GET /trackers/detected failed')
      res.status(500).json({ error: (err as Error).message })
    }
  })

  app.put('/config', async (req: Request, res: Response) => {
    try {
      const updates = req.body
      if (!updates || typeof updates !== 'object') {
        res.status(400).json({ error: 'Request body must be a config object' })
        return
      }

      // Load existing, merge, save. We use loadLocalConfigRaw() so a
      // previously corrupt file doesn't block the save: if the on-disk JSON
      // fails schema validation, we treat the existing state as empty and
      // let the user overwrite it cleanly.
      const existingResult = loadLocalConfigRaw()
      const existing: LocalConfig =
        existingResult.kind === 'ok' ? existingResult.config : ({} as LocalConfig)
      const merged: LocalConfig = { ...existing }

      // Anthropic credentials are no longer accepted on this endpoint;
      // they live under `plugins.installed.anthropic.config` and are
      // managed via the plugins registry endpoints. The legacy top-level
      // `anthropic` block was removed in Phase F of the
      // Anthropic-as-plugin migration.

      // Update intelligence — preserve existing fields when the dashboard
      // sends `undefined` for them (e.g. user filled in `gitRemote` only
      // and left `dir` blank to use the default).
      if (updates.intelligence) {
        merged.intelligence = {
          ...existing.intelligence,
          ...omitUndefined(updates.intelligence),
        }
      }

      // Update paths
      if (updates.paths) {
        merged.paths = {
          ...existing.paths,
          ...omitUndefined(updates.paths),
        } as LocalConfig['paths']
      }

      // SCM credentials live under `plugins.installed.{github|bitbucket|
      // gitlab}.config` and are merged via the generic plugins branch
      // below — there is no longer a legacy top-level `git` block to
      // special-case here.

      // Respect local mode — strip cloud if not explicitly set
      if (!updates.cloud) {
        delete (merged as Record<string, unknown>).cloud
      }

      // Tracker credentials live under `plugins.installed.{jira|linear|
      // github-issues}.config` and are merged via the generic plugins
      // branch below — there is no longer a legacy top-level `tracker`
      // block to special-case here.

      // S9: inheritClaudeCodeMcps toggle — discover user-level
      // Claude Code MCP entries and merge them into every job
      // session at attachment time. The flag is persisted as-is.
      if (Object.prototype.hasOwnProperty.call(updates, 'inheritClaudeCodeMcps')) {
        const value = (updates as Record<string, unknown>)['inheritClaudeCodeMcps']
        if (typeof value === 'boolean') {
          ;(merged as Record<string, unknown>).inheritClaudeCodeMcps = value
        }
      }

      // BYO MCP servers (S8). The dashboard sends the entire
      // `mcpServers` map back; secrets in env / headers go through
      // the same redaction-preserve dance as other credentials so a
      // round-trip GET → save doesn't write `***` to disk.
      if (Object.prototype.hasOwnProperty.call(updates, 'mcpServers')) {
        const incoming = updates.mcpServers as Record<string, Record<string, unknown>> | null | undefined
        if (incoming === null || incoming === undefined) {
          delete (merged as Record<string, unknown>).mcpServers
        } else {
          const next: Record<string, Record<string, unknown>> = {}
          for (const [id, raw] of Object.entries(incoming)) {
            if (!raw || typeof raw !== 'object') continue
            const previous = existing.mcpServers?.[id] as Record<string, unknown> | undefined
            const cleaned: Record<string, unknown> = { ...raw }
            if (raw['env'] && typeof raw['env'] === 'object') {
              const env = raw['env'] as Record<string, string>
              const prevEnv = (previous?.['env'] ?? {}) as Record<string, string>
              const nextEnv: Record<string, string> = {}
              for (const [k, v] of Object.entries(env)) {
                nextEnv[k] = isRedacted(v) ? prevEnv[k] ?? v : v
              }
              cleaned['env'] = nextEnv
            }
            if (raw['headers'] && typeof raw['headers'] === 'object') {
              const headers = raw['headers'] as Record<string, string>
              const prevHeaders = (previous?.['headers'] ?? {}) as Record<string, string>
              const nextHeaders: Record<string, string> = {}
              for (const [k, v] of Object.entries(headers)) {
                nextHeaders[k] = isRedacted(v) ? prevHeaders[k] ?? v : v
              }
              cleaned['headers'] = nextHeaders
            }
            next[id] = cleaned
          }
          ;(merged as Record<string, unknown>).mcpServers = next
        }
      }

      // Plugins block. Replaces the legacy per-provider git/tracker
      // shape with a uniform `installed[id]` map. Each entry's
      // `config` is deep-merged per-key against the existing config
      // so partial saves only touch the keys the dashboard sent;
      // secret-shaped fields (token / apiKey / password / secret)
      // that come back as the redacted `...` placeholder fall through
      // to the on-disk value via mergePluginConfig().
      if (Object.prototype.hasOwnProperty.call(updates, 'plugins')) {
        const incoming = (updates as Record<string, unknown>)['plugins'] as
          | { defaults?: { scm?: string; tracker?: string }; installed?: Record<string, { enabled?: boolean; config?: Record<string, unknown> }> }
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).plugins
        } else if (incoming && typeof incoming === 'object') {
          const existingPlugins = existing.plugins ?? { installed: {} }
          const nextInstalled: Record<string, { enabled?: boolean; config: Record<string, unknown> }> = {
            ...(existingPlugins.installed ?? {}),
          }
          for (const [id, raw] of Object.entries(incoming.installed ?? {})) {
            if (!raw || typeof raw !== 'object') continue
            const prev = existingPlugins.installed?.[id]
            const mergedCfg = mergePluginConfig(
              prev?.config as Record<string, unknown> | undefined,
              raw.config,
            )
            nextInstalled[id] = {
              ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : prev?.enabled !== undefined ? { enabled: prev.enabled } : {}),
              config: mergedCfg,
            }
          }
          // An empty string means "no default" — the dashboard sends it when
          // the user disables the plugin a default pointed at. Dropping the
          // key here is what stops a job resolving to a disabled plugin.
          const mergedDefaults = incoming.defaults
            ? { ...(existingPlugins.defaults ?? {}), ...incoming.defaults }
            : existingPlugins.defaults
          const nextDefaults = mergedDefaults
            ? Object.fromEntries(
                Object.entries(mergedDefaults).filter(([, v]) => typeof v === 'string' && v.length > 0),
              )
            : undefined
          ;(merged as Record<string, unknown>).plugins = {
            ...(nextDefaults && Object.keys(nextDefaults).length > 0 ? { defaults: nextDefaults } : {}),
            installed: nextInstalled,
          }
        }
      }

      // Setup (FTUE completion) — replace wholesale so the dashboard
      // can reset the flag by sending `null`. Validation happens via
      // the schema after merge.
      if (Object.prototype.hasOwnProperty.call(updates, 'setup')) {
        const incoming = (updates as Record<string, unknown>)['setup'] as
          | { completedAt?: string; skipped?: Array<'llm' | 'scm' | 'tracker'> }
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).setup
        } else if (incoming && typeof incoming === 'object') {
          const next: NonNullable<LocalConfig['setup']> = {}
          if (typeof incoming.completedAt === 'string' && incoming.completedAt.length > 0) {
            next.completedAt = incoming.completedAt
          }
          if (Array.isArray(incoming.skipped)) {
            next.skipped = incoming.skipped.filter(
              (s): s is 'llm' | 'scm' | 'tracker' =>
                s === 'llm' || s === 'scm' || s === 'tracker',
            )
          }
          if (Object.keys(next).length > 0) {
            ;(merged as Record<string, unknown>).setup = next
          } else {
            delete (merged as Record<string, unknown>).setup
          }
        }
      }

      if (Object.prototype.hasOwnProperty.call(updates, 'coachMode')) {
        const incoming = (updates as Record<string, unknown>)['coachMode'] as
          | NonNullable<LocalConfig['coachMode']>
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).coachMode
        } else if (incoming && typeof incoming === 'object') {
          const next: NonNullable<LocalConfig['coachMode']> = {
            ...(existing.coachMode ?? {}),
          }
          if (typeof incoming.enabled === 'boolean') next.enabled = incoming.enabled
          if (typeof incoming.graduateAfterRuns === 'number' && incoming.graduateAfterRuns >= 1) {
            next.graduateAfterRuns = incoming.graduateAfterRuns
          }
          if (typeof incoming.totalRuns === 'number' && incoming.totalRuns >= 0) {
            next.totalRuns = incoming.totalRuns
          }
          if (typeof incoming.lastRunAt === 'string') next.lastRunAt = incoming.lastRunAt
          if (typeof incoming.graduatedAt === 'string') next.graduatedAt = incoming.graduatedAt
          ;(merged as Record<string, unknown>).coachMode = next
        }
      }

      if (Object.prototype.hasOwnProperty.call(updates, 'intake')) {
        const incoming = (updates as Record<string, unknown>)['intake'] as
          | NonNullable<LocalConfig['intake']>
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).intake
        } else if (incoming && typeof incoming === 'object') {
          const next: NonNullable<LocalConfig['intake']> = {
            ...(existing.intake ?? {}),
          }
          if (typeof incoming.toolsEnabled === 'boolean') {
            next.toolsEnabled = incoming.toolsEnabled
          }
          if (typeof incoming.subagentsEnabled === 'boolean') {
            next.subagentsEnabled = incoming.subagentsEnabled
          }
          if (typeof incoming.subagentModel === 'string') {
            const trimmed = incoming.subagentModel.trim()
            if (trimmed) next.subagentModel = trimmed
            else delete next.subagentModel
          }
          if (Object.prototype.hasOwnProperty.call(incoming, 'permissions')) {
            const incomingPermissions = incoming.permissions
            if (incomingPermissions === null) {
              delete next.permissions
            } else if (incomingPermissions && typeof incomingPermissions === 'object') {
              const current = { ...(next.permissions ?? {}) }
              if (Object.prototype.hasOwnProperty.call(incomingPermissions, 'defaults')) {
                const incomingDefaults = incomingPermissions.defaults
                if (incomingDefaults === null) {
                  delete current.defaults
                } else if (incomingDefaults && typeof incomingDefaults === 'object') {
                  const defaults = { ...(current.defaults ?? {}) }
                  for (const key of ['files', 'filesWrite', 'shell', 'web', 'runs', 'mcp'] as const) {
                    if (!Object.prototype.hasOwnProperty.call(incomingDefaults, key)) continue
                    const value = incomingDefaults[key]
                    if (value === null || value === undefined) delete defaults[key]
                    else defaults[key] = value
                  }
                  current.defaults = defaults
                }
              }
              if (Array.isArray(incomingPermissions.allow)) current.allow = incomingPermissions.allow
              if (Array.isArray(incomingPermissions.deny)) current.deny = incomingPermissions.deny
              next.permissions = current
            }
          }
          ;(merged as Record<string, unknown>).intake = next
        }
      }

      // Guardrails — overrides merged at runtime with bundled defaults.
      if (Object.prototype.hasOwnProperty.call(updates, 'guardrails')) {
        const incoming = (updates as Record<string, unknown>)['guardrails'] as
          | { enabled?: boolean; rules?: LocalConfig['guardrails'] extends infer G ? G extends { rules?: infer R } ? R : never : never }
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).guardrails
        } else if (incoming && typeof incoming === 'object') {
          const next: NonNullable<LocalConfig['guardrails']> = {
            ...(existing.guardrails ?? {}),
          }
          if (typeof incoming.enabled === 'boolean') next.enabled = incoming.enabled
          if (Array.isArray(incoming.rules)) next.rules = incoming.rules
          ;(merged as Record<string, unknown>).guardrails = next
        }
      }

      // LLM block (multi-provider routing). Holds only the
      // `defaultProvider` selection and `aliases` map; provider configs
      // (auth, etc.) live under `plugins.installed.<id>.config` and are
      // saved via the `plugins` branch above. The dashboard sends the
      // full block back so we can replace wholesale rather than merge.
      if (Object.prototype.hasOwnProperty.call(updates, 'llm')) {
        const incoming = (updates as Record<string, unknown>)['llm'] as
          | { defaultProvider?: string; aliases?: Record<string, { provider: string; model: string; reasoningEffort?: 'low' | 'medium' | 'high' }> }
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).llm
        } else if (incoming && typeof incoming === 'object') {
          const next: NonNullable<LocalConfig['llm']> = {}
          if (typeof incoming.defaultProvider === 'string' && incoming.defaultProvider.length > 0) {
            next.defaultProvider = incoming.defaultProvider
          }
          if (incoming.aliases && typeof incoming.aliases === 'object') {
            const aliases: NonNullable<NonNullable<LocalConfig['llm']>['aliases']> = {}
            for (const [k, v] of Object.entries(incoming.aliases)) {
              if (!v || typeof v !== 'object') continue
              if (typeof v.provider !== 'string' || typeof v.model !== 'string') continue
              aliases[k] = {
                provider: v.provider,
                model: v.model,
                ...(v.reasoningEffort ? { reasoningEffort: v.reasoningEffort } : {}),
              }
            }
            if (Object.keys(aliases).length > 0) next.aliases = aliases
          }
          if (Object.keys(next).length > 0) {
            ;(merged as Record<string, unknown>).llm = next
          } else {
            delete (merged as Record<string, unknown>).llm
          }
        }
      }

      // Upstream contribution destination (retrospective findings that
      // belong to Coro itself). Absent means the feature stays off, so
      // clearing `repoUrl` is a meaningful edit rather than a no-op — the
      // prune step below drops the block once nothing is left in it.
      if (Object.prototype.hasOwnProperty.call(updates, 'upstream')) {
        const incoming = (updates as Record<string, unknown>)['upstream'] as
          | NonNullable<LocalConfig['upstream']>
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).upstream
        } else if (incoming && typeof incoming === 'object') {
          const previous = existing.upstream ?? {}
          const next: NonNullable<LocalConfig['upstream']> = { ...previous }

          const text = (key: 'repoUrl' | 'forkOwner'): void => {
            const value = incoming[key]
            if (typeof value !== 'string') return
            const trimmed = value.trim()
            if (trimmed) next[key] = trimmed
            else delete next[key]
          }
          text('repoUrl')
          text('forkOwner')

          // A redacted token means "unchanged"; an empty string means the
          // operator cleared it deliberately.
          if (typeof incoming.token === 'string' && !isRedacted(incoming.token)) {
            const trimmed = incoming.token.trim()
            if (trimmed) next.token = trimmed
            else delete next.token
          }

          const count = (key: 'maxIssuesPerRun' | 'maxCodeJobsPerRun'): void => {
            const value = incoming[key]
            if (typeof value === 'number' && Number.isInteger(value) && value >= 0) next[key] = value
            else if (value === null) delete next[key]
          }
          count('maxIssuesPerRun')
          count('maxCodeJobsPerRun')

          ;(merged as Record<string, unknown>).upstream = next
        }
      }

      if (Object.prototype.hasOwnProperty.call(updates, 'decision')) {
        const incoming = (updates as Record<string, unknown>)['decision'] as
          | {
              mode?: unknown
              provider?: unknown
              apiKey?: unknown
              baseUrl?: unknown
              model?: unknown
              timeoutMs?: unknown
              sites?: unknown
              overseer?: unknown
            }
          | null
          | undefined
        if (incoming === null) {
          delete (merged as Record<string, unknown>).decision
        } else if (incoming && typeof incoming === 'object') {
          const previous = (existing.decision ?? {}) as NonNullable<LocalConfig['decision']>
          const next: NonNullable<LocalConfig['decision']> = { ...previous }

          if (incoming.mode === 'off' || incoming.mode === 'shadow' || incoming.mode === 'live') {
            next.mode = incoming.mode
          }

          const text = (key: 'provider' | 'baseUrl' | 'model'): void => {
            const value = incoming[key]
            if (typeof value !== 'string') return
            const trimmed = value.trim()
            if (trimmed) next[key] = trimmed
            else delete next[key]
          }
          text('provider')
          text('baseUrl')
          text('model')

          if (typeof incoming.apiKey === 'string' && !isRedacted(incoming.apiKey)) {
            const trimmed = incoming.apiKey.trim()
            if (trimmed) next.apiKey = trimmed
            else delete next.apiKey
          }

          if (typeof incoming.timeoutMs === 'number' && Number.isInteger(incoming.timeoutMs) && incoming.timeoutMs >= 1) {
            next.timeoutMs = incoming.timeoutMs
          } else if (incoming.timeoutMs === null) {
            delete next.timeoutMs
          }

          if (incoming.sites && typeof incoming.sites === 'object' && !Array.isArray(incoming.sites)) {
            const sites: Record<string, 'off' | 'shadow' | 'live'> = {}
            for (const [site, mode] of Object.entries(incoming.sites as Record<string, unknown>)) {
              if (mode === 'off' || mode === 'shadow' || mode === 'live') sites[site] = mode
            }
            next.sites = sites
          }

          if (incoming.overseer && typeof incoming.overseer === 'object') {
            const overseerIn = incoming.overseer as {
              scope?: unknown
              onFlag?: unknown
              thresholds?: { offTrackNoul?: unknown; severityScore?: unknown; minChoiceConfidence?: unknown }
            }
            const prevOverseer = next.overseer ?? {}
            const overseer: NonNullable<NonNullable<LocalConfig['decision']>['overseer']> = { ...prevOverseer }
            if (overseerIn.scope === 'all' || overseerIn.scope === 'campaigns' || overseerIn.scope === 'off') {
              overseer.scope = overseerIn.scope
            }
            if (overseerIn.onFlag === 'park' || overseerIn.onFlag === 'flag-only') {
              overseer.onFlag = overseerIn.onFlag
            }
            if (overseerIn.thresholds && typeof overseerIn.thresholds === 'object') {
              const prevT = overseer.thresholds ?? {}
              const t = { ...prevT }
              const num = (key: 'offTrackNoul' | 'severityScore' | 'minChoiceConfidence'): void => {
                const value = overseerIn.thresholds?.[key]
                if (typeof value === 'number' && Number.isFinite(value)) t[key] = value
              }
              num('offTrackNoul')
              num('severityScore')
              num('minChoiceConfidence')
              overseer.thresholds = t
            }
            next.overseer = overseer
          }

          ;(merged as Record<string, unknown>).decision = next
        }
      }

      // Ticket management is edited as one document, so it replaces the
      // block rather than merging — removing an override in the dashboard
      // must remove it on disk. Validation below rejects a bad shape.
      if (Object.prototype.hasOwnProperty.call(updates, 'ticketing')) {
        const incoming = (updates as Record<string, unknown>)['ticketing']
        if (incoming === null) {
          delete (merged as Record<string, unknown>).ticketing
        } else if (incoming && typeof incoming === 'object') {
          ;(merged as Record<string, unknown>).ticketing = incoming
        }
      }

      // Drop empty sub-objects (e.g. `{ paths: {}, intelligence: {} }`) so the
      // file we write back will round-trip through the schema on next read.
      const pruned = pruneEmptyConfigSections(merged as Record<string, unknown>)

      // Validate before writing. Fail-fast with a 400 carrying the field-level
      // zod error rather than writing garbage that would break later reads.
      const validation = validateLocalConfig(pruned)
      if (!validation.success) {
        logger.warn({ issues: validation.issues }, 'Rejecting invalid config from dashboard')
        res.status(400).json({
          error: 'Invalid configuration',
          issues: validation.issues,
        })
        return
      }

      saveLocalConfig(validation.config)
      logger.info('Configuration updated via dashboard')

      // Hot-reload the in-memory state so the next job (and the
      // dashboard's "Test connection" probes) immediately uses the
      // freshly-saved credentials. Failures are surfaced in the
      // response payload as `reload.failed` but never block the
      // save — the JSON is already on disk.
      const reload = await reloadInMemoryState()
      res.json({
        saved: true,
        configPath: defaultConfigPath(),
        ...(reload ? { reload } : {}),
      })
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // Connection tests live at `POST /test/plugin/:id`, which asks the plugin
  // to probe its own credentials. The provider-shaped `/test/git`,
  // `/test/tracker`, and `/test/llm` endpoints that used to sit here were
  // deleted: each one carried a `switch` over provider ids and a payload
  // builder in the dashboard, so adding a plugin meant editing the runner
  // core. Their diagnostics now live with the plugins that own them, in
  // `plugins/builtin/*/test-connection.ts`.

  // ── Plugin-registered HTTP routes ───────────────────────────────────────
  //
  // Provider-specific endpoints (Anthropic OAuth login, future OpenAI
  // callbacks, etc.) live inside their owning plugin and are mounted
  // here via the `PluginRuntime.registerHttpRoutes` hook. The runner
  // core has no knowledge of which provider routes exist — adding a
  // new LLM plugin requires zero changes in this file.
  // Use the same `lateMountPlugin` closure as the hot-reload path so
  // boot and runtime route registration share semantics — auto-elect
  // default LLM, redaction, and error handling all flow through one
  // place.
  if (plugins) {
    for (const runtime of plugins.all()) {
      lateMountPlugin(runtime)
    }
    // Setup-only plugins mount too — their routes are precisely how a user
    // gets them configured in the first place.
    for (const runtime of plugins.allSetupOnly()) {
      lateMountPlugin(runtime)
    }
  }

  // ── Dashboard (served under /dashboard/) ───────────────────────────────
  //
  // The dashboard now lives in a sibling workspace package (`@coro-ai/dashboard`),
  // so we resolve its built `dist/` relative to the runner's package root and
  // tolerate two layouts:
  //   • compiled:  packages/runner/dist/src/runner/server.js  (4 levels up)
  //   • source:    packages/runner/src/runner/server.ts       (3 levels up)
  // We also accept an env override for non-monorepo deployments.

  const dashboardDir = resolveDashboardDist(logger)
  if (dashboardDir) {
    app.use('/dashboard', express.static(dashboardDir))
    app.get('/dashboard/*', (_req: Request, res: Response) => {
      res.sendFile(path.join(dashboardDir, 'index.html'), err => {
        if (err) res.status(404).json({ error: 'Not found' })
      })
    })
  } else {
    app.get('/dashboard/*', (_req: Request, res: Response) => {
      res.status(503).json({
        error: 'Dashboard build not found',
        hint: 'Run `pnpm --filter @coro-ai/dashboard build` or set CORO_DASHBOARD_DIST.',
      })
    })
  }

  // Redirect root to dashboard for convenience
  app.get('/', (_req: Request, res: Response) => {
    res.redirect('/dashboard/')
  })

  // ── Start server ────────────────────────────────────────────────────────

  const server = http.createServer(app)
  server.listen(port, () => {
    logger.info({ port }, 'Runner HTTP server listening')
  })

  return server
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Sanitise a plugin's MCP server descriptor for transport over the HTTP
 * API. Tokens land in `env` (stdio) or `headers` (http/sse); we keep
 * the keys (so the operator can see *which* secrets are wired in) but
 * blank the values. The shape is otherwise pass-through so the
 * dashboard can render `command`, `args`, `url`, transport type, etc.
 */
function redactPluginMcpServer(desc: unknown): Record<string, unknown> | null {
  if (!desc || typeof desc !== 'object') return null
  const src = desc as Record<string, unknown>
  const out: Record<string, unknown> = { ...src }
  if (src.env && typeof src.env === 'object') {
    const redactedEnv: Record<string, string> = {}
    for (const k of Object.keys(src.env as Record<string, unknown>)) {
      redactedEnv[k] = '***'
    }
    out.env = redactedEnv
  }
  if (src.headers && typeof src.headers === 'object') {
    const redactedHeaders: Record<string, string> = {}
    for (const k of Object.keys(src.headers as Record<string, unknown>)) {
      redactedHeaders[k] = '***'
    }
    out.headers = redactedHeaders
  }
  return out
}

// ── Drop-in plugin install / uninstall helpers (S7) ──────────────────────────
//
// These wrap the same on-disk operations the `coro plugin install` /
// `coro plugin uninstall` CLI commands perform, but expose them as
// HTTP endpoints so the dashboard can drive the workflow without
// shelling out client-side. Both helpers are intentionally *not*
// transactional with the in-memory `PluginRegistry`: the runner reloads
// the registry on its next bootstrap. The endpoint responses surface a
// `restartHint` so the operator knows to bounce the runner.

interface InstallDropinResult {
  pluginDir: string
  manifest: { id: string; kind: string; version: string; displayName: string }
}

async function installDropinPlugin(args: {
  spec: string
  id?: string
  logger: Logger
}): Promise<InstallDropinResult> {
  const os = await import('node:os')
  const { spawn: spawnCp } = await import('node:child_process')

  const id = args.id ?? deriveIdFromSpec(args.spec)
  if (!id) {
    throw new Error(
      `Could not derive a plugin id from spec "${args.spec}". ` +
      `Pass an explicit \`id\` field in the request body.`,
    )
  }
  const dropinRoot = path.join(os.homedir(), '.coro', 'plugins')
  const pluginDir = path.join(dropinRoot, id)
  fs.mkdirSync(pluginDir, { recursive: true })
  if (!fs.existsSync(path.join(pluginDir, 'package.json'))) {
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: `coro-plugin-host-${id}`, private: true }, null, 2) + '\n',
    )
  }

  args.logger.info({ spec: args.spec, pluginDir }, 'Installing drop-in plugin')
  const code = await new Promise<number>((resolve) => {
    const child = spawnCp('npm', ['install', args.spec], { cwd: pluginDir, stdio: 'pipe' })
    child.stdout?.on('data', (chunk: Buffer) => args.logger.debug({ npm: 'stdout' }, chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => args.logger.debug({ npm: 'stderr' }, chunk.toString()))
    child.on('close', (c) => resolve(c ?? 1))
  })
  if (code !== 0) throw new Error(`npm install exited with code ${code}`)

  // Locate the package's coro-plugin.json — either at the install
  // dir's root or copied from `node_modules/<package>/`.
  const directManifest = path.join(pluginDir, 'coro-plugin.json')
  if (!fs.existsSync(directManifest)) {
    const nm = path.join(pluginDir, 'node_modules')
    const found = findPluginManifest(nm)
    if (!found) {
      throw new Error(
        `Installed package does not ship a coro-plugin.json. ` +
        `Either ${args.spec} is not a Coro plugin or it needs to declare ` +
        `the manifest under its package root.`,
      )
    }
    const inner = JSON.parse(fs.readFileSync(found.manifestPath, 'utf-8')) as { entry?: string }
    const synthetic = {
      ...inner,
      entry: path.relative(pluginDir, path.join(found.packageDir, inner.entry ?? 'index.js')),
    }
    fs.writeFileSync(directManifest, JSON.stringify(synthetic, null, 2) + '\n')
  }

  const manifestRaw = JSON.parse(fs.readFileSync(directManifest, 'utf-8')) as Record<string, unknown>
  return {
    pluginDir,
    manifest: {
      id: String(manifestRaw['id'] ?? id),
      kind: String(manifestRaw['kind'] ?? 'unknown'),
      version: String(manifestRaw['version'] ?? '0.0.0'),
      displayName: String(manifestRaw['displayName'] ?? id),
    },
  }
}

function listDropinPluginIds(): Set<string> {
  const ids = new Set<string>()
  try {
    const os = require('node:os') as typeof import('node:os')
    const root = path.join(os.homedir(), '.coro', 'plugins')
    if (!fs.existsSync(root)) return ids
    for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const manifest = path.join(root, dirent.name, 'coro-plugin.json')
      if (fs.existsSync(manifest)) ids.add(dirent.name)
    }
  } catch {
    // Permission errors etc. — fall through with whatever we got.
  }
  return ids
}

async function uninstallDropinPlugin(args: { id: string; logger: Logger }): Promise<string | null> {
  const os = await import('node:os')
  const dir = path.join(os.homedir(), '.coro', 'plugins', args.id)
  if (!fs.existsSync(dir)) return null
  fs.rmSync(dir, { recursive: true, force: true })
  args.logger.info({ pluginDir: dir }, 'Removed drop-in plugin')
  return dir
}

function deriveIdFromSpec(spec: string): string | undefined {
  const scoped = spec.match(/^@[^/]+\/(?:plugin-)?(.+)$/)
  if (scoped?.[1]) return scoped[1].replace(/[^a-z0-9-]/gi, '').toLowerCase()
  const bare = spec.match(/(?:^|\/)(?:coro-plugin-)?([^/]+?)(?:\.git)?$/)
  if (bare?.[1]) return bare[1].replace(/[^a-z0-9-]/gi, '').toLowerCase()
  return undefined
}

interface FoundPluginManifest { manifestPath: string; packageDir: string }

function findPluginManifest(rootDir: string): FoundPluginManifest | undefined {
  if (!fs.existsSync(rootDir)) return undefined
  for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue
    const dir = path.join(rootDir, dirent.name)
    const manifest = path.join(dir, 'coro-plugin.json')
    if (fs.existsSync(manifest)) return { manifestPath: manifest, packageDir: dir }
    if (dirent.name.startsWith('@')) {
      for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        const subManifest = path.join(dir, sub.name, 'coro-plugin.json')
        if (fs.existsSync(subManifest)) {
          return { manifestPath: subManifest, packageDir: path.join(dir, sub.name) }
        }
      }
    }
  }
  return undefined
}
