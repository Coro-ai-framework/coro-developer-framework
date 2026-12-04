import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { RateLimitExceededError } from '@coro-ai/plugin-sdk'
import type { PluginRegistry } from '../../src/plugins/registry'
import type { Settings } from '../../src/config/settings'
import { resetIntakeSessionsForTests, runIntakeStream } from '../../src/intake/handler'
import { getIntakeSession, intakeTurnActive } from '../../src/intake/session-store'
import type { StateBackend } from '../../src/state/backend'
import type { Investigation, InvestigationPatch } from '@coro-ai/cloud-protocol'

const settings = { intake: { toolsEnabled: true } } as Settings

let tmpHome: string
let savedHome: string | undefined

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coro-intake-mcp-'))
  fs.mkdirSync(path.join(tmpHome, '.coro'), { recursive: true })
  savedHome = process.env['HOME']
  process.env['HOME'] = tmpHome
  resetIntakeSessionsForTests()
})

afterEach(() => {
  if (savedHome !== undefined) process.env['HOME'] = savedHome
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

function writeMcpConfig(mcpServers: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(tmpHome, '.coro', 'config.json'),
    JSON.stringify({ mcpServers }, null, 2),
  )
}

function mockRegistry(output: string, onResolve?: (req: { model?: string; provider?: string }) => void) {
  return {
    all: () => [],
    resolveExecutor: (req: { model?: string; provider?: string }) => {
      onResolve?.(req)
      return {
        runSubagent: async () => ({
          output,
          usage: { inputTokens: 100, outputTokens: 50 },
        }),
      }
    },
  } as unknown as PluginRegistry
}

async function collectEvents(sessionId: string, message: string) {
  const events = []
  for await (const event of runIntakeStream({
    sessionId,
    message,
    context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
    registry: mockRegistry('Hello from intake'),
    settings,
    signal: new AbortController().signal,
  })) {
    events.push(event)
  }
  return events
}

describe('runIntakeStream', () => {
  it('streams tokens and completes with usage', async () => {
    const events = await collectEvents('session-a', 'Add logging')
    expect(events.some(e => e.type === 'token')).toBe(true)
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      turns: 1,
    })
  })

  it('persists turns to StateBackend after a successful turn', async () => {
    const upserts: InvestigationPatch[] = []
    const backend = {
      upsertInvestigation: async (patch: InvestigationPatch) => {
        upserts.push(patch)
        return { id: patch.id } as Investigation
      },
    } as unknown as StateBackend

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-persist',
      message: 'Add logging',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry: mockRegistry('Hello from intake'),
      settings,
      signal: new AbortController().signal,
      stateBackend: backend,
    })) {
      events.push(event)
    }
    expect(events.at(-1)?.type).toBe('done')
    expect(upserts).toHaveLength(1)
    expect(upserts[0]?.turns?.[0]?.user).toBe('Add logging')
    expect(getIntakeSession('session-persist').turns).toHaveLength(1)
  })

  it('does not cap turns or tokens — an investigation runs as long as it needs', async () => {
    for (let i = 0; i < 12; i++) {
      const events = await collectEvents('session-b', `turn ${i}`)
      expect(events.at(-1)).toMatchObject({ type: 'done', turns: i + 1 })
    }
    const events = await collectEvents('session-b', 'still going')
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', turns: 13, sessionTokens: 13 * 150 })
  })

  it('preserves line breaks in the streamed reply', async () => {
    const reply = 'Findings:\n\n- The handler is stateless\n- Tool results are dropped\n\n<readiness>\n{"state":"investigating"}\n</readiness>'
    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-multiline',
      message: 'What did you find?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry: mockRegistry(reply),
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }
    const streamed = events
      .filter((e): e is { type: 'token'; text: string } => e.type === 'token')
      .map(e => e.text)
      .join('')
    expect(streamed).toBe(reply)
  })

  it('rejects a turn with no user message instead of synthesizing a greeting', async () => {
    const events = await collectEvents('session-empty', '   ')
    expect(events).toEqual([
      {
        type: 'error',
        message: 'Plan mode did not receive a user message. Try sending again.',
      },
    ])
  })

  it('returns no-llm error when executor cannot be resolved', async () => {
    const registry = {
      all: () => [],
      resolveExecutor: () => {
        throw new Error('No LLM executor plugin registered')
      },
    } as unknown as PluginRegistry

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-c',
      message: 'Hi',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'Coro plan mode needs an LLM provider. Configure one in Settings.',
    })
  })

  it('uses an explicit model override when provided', async () => {
    const resolved: Array<{ model?: string; provider?: string }> = []
    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-d',
      message: 'Add logging',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry: mockRegistry('Hello', req => resolved.push(req)),
      settings,
      signal: new AbortController().signal,
      model: 'gpt-5.5',
      provider: 'openai',
    })) {
      events.push(event)
    }

    expect(resolved).toEqual([{ model: 'gpt-5.5', provider: 'openai' }])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('prefers executor.chat() over runSubagent / executePhase', async () => {
    const calls: { chat: number; runSubagent: number } = { chat: 0, runSubagent: 0 }
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: { tools?: unknown }) => {
          calls.chat += 1
          expect((req.tools as Array<{ name: string }> | undefined)?.map(t => t.name)).toEqual(
            expect.arrayContaining(['request_tool_access', 'shell', 'web_fetch']),
          )
          return { output: 'chat path', usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, toolCalls: [] }
        },
        runSubagent: async () => {
          calls.runSubagent += 1
          return { output: 'subagent path', usage: { inputTokens: 0, outputTokens: 0 } }
        },
      }),
    } as unknown as PluginRegistry

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-e',
      message: 'Hello',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    expect(calls).toEqual({ chat: 1, runSubagent: 0 })
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      contextTokens: 15,
    })
  })

  it('reports the executor-measured context and the model’s catalogued window', async () => {
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        listModels: () => [{ id: 'claude-opus-5', displayName: 'Opus', contextTokens: 1_000_000 }],
        chat: async () => ({
          output: 'cached answer',
          usage: { inputTokens: 12, outputTokens: 800, cacheReadInputTokens: 90_000, cacheCreationInputTokens: 3_000 },
          contextTokens: 47_000,
          toolCalls: [],
        }),
      }),
    } as unknown as PluginRegistry

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-context',
      message: 'Hello',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
      model: 'claude-opus-5-20261101',
      provider: 'anthropic',
    })) {
      events.push(event)
    }

    expect(events.at(-1)).toMatchObject({ type: 'done', contextTokens: 47_000, contextWindow: 1_000_000 })
  })

  it('keeps native file tools off the runner list and can surface a permission prompt', async () => {
    let toolNames: string[] = []
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        capabilities: { supportsNativeFileTools: true, supportsNativeWebTools: true },
        chat: async (req: { tools?: Array<{ name: string }>; nativeTools?: boolean; permissionGate?: (name: string, input: Record<string, unknown>) => Promise<{ allow: boolean; reason?: string }> }) => {
          toolNames = req.tools?.map(t => t.name) ?? []
          expect(req.nativeTools).toBe(true)
          const pending = req.permissionGate!('Bash', { command: 'ls' })
          const { listPendingIntakePermissions, resolveIntakePermission } = await import('../../src/intake/permissions')
          const [request] = listPendingIntakePermissions('session-native')
          resolveIntakePermission('session-native', request!.requestId, { decision: 'once' })
          await pending
          return { output: 'ok', usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, toolCalls: [] }
        },
      }),
    } as unknown as PluginRegistry
    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-native',
      message: 'Hello',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) events.push(event)
    expect(toolNames).toContain('request_tool_access')
    expect(toolNames).not.toContain('shell')
    expect(toolNames).not.toContain('file_read')
    expect(events.some(e => e.type === 'permission_request')).toBe(true)
  })

  it('carries prior turns and their tool evidence into the next turn', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    let turn = 0
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: { messages: ReadonlyArray<{ role: string; content: string }> }) => {
          seen.push(req.messages)
          turn += 1
          return {
            output: `reply ${turn}`,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls:
              turn === 1
                ? [{
                    name: 'scm_read_file',
                    input: { repo: 'org/x', path: 'src/api.ts' },
                    output: 'export const rateLimit = 100',
                    durationMs: 3,
                  }]
                : [],
          }
        },
      }),
    } as unknown as PluginRegistry

    for (const message of ['what is in src/api.ts?', 'so where is the limit set?']) {
      for await (const _event of runIntakeStream({
        sessionId: 'session-evidence',
        message,
        context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
        registry,
        settings,
        signal: new AbortController().signal,
      })) {
        // drain
      }
    }

    expect(seen[0]).toEqual([{ role: 'user', content: 'what is in src/api.ts?' }])
    expect(seen[1]).toHaveLength(3)
    expect(seen[1]![0]).toEqual({ role: 'user', content: 'what is in src/api.ts?' })
    expect(seen[1]![1]!.role).toBe('assistant')
    expect(seen[1]![1]!.content).toContain('reply 1')
    expect(seen[1]![1]!.content).toContain('<evidence>')
    expect(seen[1]![1]!.content).toContain('export const rateLimit = 100')
    expect(seen[1]![2]).toEqual({ role: 'user', content: 'so where is the limit set?' })
  })

  it('seeds a session from a client transcript when the runner has no state', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: { messages: ReadonlyArray<{ role: string; content: string }> }) => {
          seen.push(req.messages)
          return {
            output: 'ok',
            usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
          }
        },
      }),
    } as unknown as PluginRegistry

    for await (const _event of runIntakeStream({
      sessionId: 'session-seeded',
      message: 'and the retries?',
      seedMessages: [
        { role: 'user', content: 'how does the client time out?' },
        { role: 'assistant', content: 'It uses a 5s deadline.' },
      ],
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(seen[0]).toEqual([
      { role: 'user', content: 'how does the client time out?' },
      { role: 'assistant', content: 'It uses a 5s deadline.' },
      { role: 'user', content: 'and the retries?' },
    ])
  })

  it('streams tool_start/tool_end with rich summaries when the executor invokes a tool', async () => {
    const getIssue = async (key: string) => ({ key, url: 'u', summary: 'Hello', status: 'open' })
    const trackerPlugin = {
      manifest: { id: 'jira', kind: 'tracker' as const },
      kind: 'tracker' as const,
      getIssue,
    }

    const registry = {
      all: () => [trackerPlugin],
      resolveTracker: () => trackerPlugin,
      resolveScm: () => { throw new Error('no scm') },
      resolveExecutor: () => ({
        chat: async (req: {
          runTool?: (n: string, i: unknown) => Promise<unknown>
          onToolStart?: (info: { name: string; input: unknown }) => void
          onToolEnd?: (record: { name: string; input: unknown; output: unknown; durationMs: number; error?: string }) => void
        }) => {
          req.onToolStart?.({ name: 'tracker_get_issue', input: { key: 'PROJ-42' } })
          const output = await req.runTool!('tracker_get_issue', { key: 'PROJ-42' })
          req.onToolEnd?.({ name: 'tracker_get_issue', input: { key: 'PROJ-42' }, output, durationMs: 7 })
          return {
            output: 'Looked it up. Ready to plan.',
            usage: { inputTokens: 12, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [{ name: 'tracker_get_issue', input: { key: 'PROJ-42' }, output, durationMs: 7 }],
          }
        },
      }),
    } as unknown as PluginRegistry

    const events: Array<Record<string, unknown>> = []
    for await (const event of runIntakeStream({
      sessionId: 'session-tool',
      message: 'What is PROJ-42 about?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    const toolStart = events.find(e => e.type === 'tool_start')
    const toolEnd = events.find(e => e.type === 'tool_end')
    expect(toolStart).toMatchObject({
      type: 'tool_start',
      name: 'tracker_get_issue',
      input: { key: 'PROJ-42' },
    })
    expect(toolEnd).toMatchObject({
      type: 'tool_end',
      name: 'tracker_get_issue',
      ok: true,
      summary: 'Read PROJ-42',
    })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('streams thinking and text while chat() is still running, and does not dump them again at the end', async () => {
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: {
          onText?: (content: string) => void
          onThinking?: (content: string) => void
          onToolStart?: (info: { name: string; input: unknown }) => void
          onToolEnd?: (record: { name: string; input: unknown; output: unknown; durationMs: number }) => void
        }) => {
          req.onThinking?.('The handler looks stateless.')
          req.onText?.('I am going to read the intake handler.\n')
          req.onToolStart?.({ name: 'scm_read_file', input: { path: 'handler.ts' } })
          req.onToolEnd?.({
            name: 'scm_read_file',
            input: { path: 'handler.ts' },
            output: 'async function* runIntakeStream',
            durationMs: 4,
          })
          req.onText?.('Tool results are dropped at the turn boundary.')
          return {
            output: 'I am going to read the intake handler.\nTool results are dropped at the turn boundary.',
            usage: { inputTokens: 20, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [{
              name: 'scm_read_file',
              input: { path: 'handler.ts' },
              output: 'async function* runIntakeStream',
              durationMs: 4,
            }],
          }
        },
      }),
    } as unknown as PluginRegistry

    const events: Array<Record<string, unknown>> = []
    for await (const event of runIntakeStream({
      sessionId: 'session-live-text',
      message: 'Why is plan mode silent?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    const types = events.map(e => e.type)
    expect(types.filter(t => t === 'thinking')).toEqual(['thinking'])
    expect(events.find(e => e.type === 'thinking')).toMatchObject({
      type: 'thinking',
      text: 'The handler looks stateless.',
    })
    expect(events.find(e => e.type === 'tool_start')).toMatchObject({
      type: 'tool_start',
      name: 'scm_read_file',
    })
    const streamed = events
      .filter((e): e is { type: 'token'; text: string } => e.type === 'token')
      .map(e => e.text)
      .join('')
    expect(streamed).toBe(
      'I am going to read the intake handler.\nTool results are dropped at the turn boundary.',
    )
    // Live onText already carried the reply — dumping result.output would double it.
    expect(types.filter(t => t === 'token').length).toBe(2)
    expect(types.at(-1)).toBe('done')
    expect(types.indexOf('thinking')).toBeLessThan(types.indexOf('token'))
    expect(types.indexOf('token')).toBeLessThan(types.indexOf('tool_start'))
  })

  it('passes planMode BYO MCP servers to executor.chat() even without built-in tools', async () => {
    writeMcpConfig({
      catalog: {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        planMode: true,
      },
    })

    let captured: { pluginMcpServers?: Record<string, unknown> } = {}
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: { pluginMcpServers?: Record<string, unknown> }) => {
          captured = req
          return {
            output: 'Run ready.',
            usage: { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
          }
        },
      }),
    } as unknown as PluginRegistry

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-plan-mcp',
      message: 'Who calls world?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    expect(captured.pluginMcpServers).toMatchObject({
      catalog: { type: 'stdio', command: 'node', args: ['server.js'] },
    })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('attaches the bound tracker MCP and asks once with the full write payload', async () => {
    const longComment = 'approved '.repeat(400)
    fs.writeFileSync(
      path.join(tmpHome, '.coro', 'config.json'),
      JSON.stringify({
        ticketing: { write: { planMode: 'ask' } },
        mcpServers: {
          'jira-byo': {
            type: 'stdio',
            command: 'node',
            args: ['jira-server.js'],
          },
        },
      }),
    )

    let attached: Record<string, unknown> | undefined
    const executor = {
      manifest: { id: 'anthropic', kind: 'executor' as const },
      inspectMcpServers: async () => [{
        name: 'jira-byo',
        toolPrefix: 'mcp__jira-byo__',
        status: 'connected' as const,
        tools: [
          { name: 'jira_get_issue', readOnly: true },
          { name: 'jira_transition_issue', readOnly: false },
          { name: 'jira_add_comment', readOnly: false },
        ],
      }],
      chat: async (req: {
        pluginMcpServers?: Record<string, unknown>
        permissionGate?: (name: string, input: unknown) => Promise<{ allow: boolean; reason?: string }>
        messages: ReadonlyArray<{ role: string; content: string }>
      }) => {
        attached = req.pluginMcpServers
        expect(req.messages.at(-1)?.content).toContain('Do not claim plan mode has a fixed no-write boundary')
        const input = { issue_key: 'WS-42', comment: longComment }
        const pending = req.permissionGate!('mcp__jira-byo__jira_add_comment', input)
        const { listPendingIntakePermissions, resolveIntakePermission } = await import('../../src/intake/permissions')
        const [request] = listPendingIntakePermissions('session-tracker-write')
        expect(request).toMatchObject({
          risk: 'mutating',
          allowedDecisions: ['once', 'deny'],
          detail: input,
        })
        resolveIntakePermission('session-tracker-write', request!.requestId, { decision: 'once' })
        await expect(pending).resolves.toEqual({ allow: true })
        return {
          output: 'Comment added.',
          usage: { inputTokens: 2, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
          toolCalls: [],
        }
      },
    }
    const registry = {
      all: () => [],
      resolveTracker: () => { throw new Error('no tracker plugin') },
      resolveExecutor: () => executor,
    } as unknown as PluginRegistry

    const events = []
    for await (const event of runIntakeStream({
      sessionId: 'session-tracker-write',
      message: 'Add this comment to WS-42',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    expect(attached).toHaveProperty('jira-byo')
    expect(events.some(e => e.type === 'permission_request')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('round-trips executor sessionState and a stable work root across turns', async () => {
    const seen: Array<{ sessionState?: unknown; cwd?: string }> = []
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        manifest: { id: 'anthropic' },
        chat: async (req: { sessionState?: unknown; cwd?: string }) => {
          seen.push({ sessionState: req.sessionState, cwd: req.cwd })
          return {
            output: 'ok',
            usage: { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
            sessionState: { sessionId: 'claude-plan-1' },
          }
        },
      }),
    } as unknown as PluginRegistry

    for (const message of ['look at auth', 'and the refresh path?']) {
      for await (const _event of runIntakeStream({
        sessionId: 'session-resume',
        message,
        context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
        registry,
        settings,
        signal: new AbortController().signal,
      })) {
        // drain
      }
    }

    expect(seen).toHaveLength(2)
    expect(seen[0]?.sessionState).toBeUndefined()
    expect(seen[1]?.sessionState).toEqual({ sessionId: 'claude-plan-1' })
    expect(seen[0]?.cwd).toBeTruthy()
    expect(seen[1]?.cwd).toBe(seen[0]?.cwd)
  })

  it('resumes a conversation the cache evicted from its saved record, not the browser transcript', async () => {
    const saved = {
      id: 'session-evicted',
      turns: [{
        user: 'check the services',
        assistant: 'Both are healthy.',
        evidence: [{ name: 'get_past_job', args: '{"jobId":"job-1"}', result: 'status: complete' }],
      }],
      tokens: 500,
      contextUsed: 300,
      executorSession: { sessionId: 'claude-overnight' },
      executorId: 'anthropic',
    } as unknown as Investigation
    const backend = {
      getInvestigation: async (id: string) => (id === saved.id ? saved : null),
      upsertInvestigation: async (patch: InvestigationPatch) => ({ id: patch.id } as Investigation),
    } as unknown as StateBackend
    let seen: { sessionState?: unknown; messages: Array<{ content: string }> } | undefined
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        manifest: { id: 'anthropic' },
        chat: async (req: NonNullable<typeof seen>) => {
          seen = req
          return {
            output: 'Continuing.',
            usage: { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
          }
        },
      }),
    } as unknown as PluginRegistry

    for await (const _event of runIntakeStream({
      sessionId: saved.id,
      message: 'check them once again',
      seedMessages: [
        { role: 'user', content: 'check the services' },
        { role: 'assistant', content: 'Both are healthy.' },
      ],
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
      stateBackend: backend,
    })) {
      // drain
    }

    expect(seen?.sessionState).toEqual({ sessionId: 'claude-overnight' })
    expect(seen?.messages[1]?.content).toContain('<evidence>')
    expect(getIntakeSession(saved.id).turns[0]?.evidence).toHaveLength(1)
  })

  it('keeps the conversation after a rate-limit and tells the developer to send again', async () => {
    let turn = 0
    const seen: Array<unknown> = []
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        manifest: { id: 'anthropic' },
        chat: async (req: { sessionState?: unknown }) => {
          seen.push(req.sessionState)
          turn += 1
          if (turn === 2) {
            throw new RateLimitExceededError('anthropic', {
              kind: 'rate-limit',
              retryAfterMs: 5000,
              source: 'fallback',
            })
          }
          return {
            output: `ok ${turn}`,
            usage: { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
            sessionState: { sessionId: 'claude-plan-1' },
          }
        },
      }),
    } as unknown as PluginRegistry

    const drain = async (message: string) => {
      const events = []
      for await (const event of runIntakeStream({
        sessionId: 'session-rate-limit',
        message,
        context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
        registry,
        settings,
        signal: new AbortController().signal,
      })) {
        events.push(event)
      }
      return events
    }

    expect((await drain('first')).at(-1)).toMatchObject({ type: 'done' })
    const limited = await drain('second')
    expect(limited.some(e => e.type === 'error')).toBe(true)
    expect(limited.find(e => e.type === 'error')?.message).toMatch(/still open/)
    const resumed = await drain('third')
    expect(resumed.at(-1)).toMatchObject({ type: 'done' })
    expect(seen[1]).toEqual({ sessionId: 'claude-plan-1' })
    expect(seen[2]).toEqual({ sessionId: 'claude-plan-1' })
  })
})

// The run a conversation dispatched is named in the pending user turn: it is
// the only ChatRequest field every executor must read, since a resumed
// session need not re-apply `systemPrompt` and replayed `messages` are
// skipped while `sessionState` is live.
describe('runIntakeStream — dispatched run awareness', () => {
  function backendWith(dispatchedJobId?: string) {
    const upserts: InvestigationPatch[] = []
    return {
      upserts,
      backend: {
        getInvestigation: async () =>
          ({ id: 'inv-1', ...(dispatchedJobId ? { dispatchedJobId } : {}) }) as Investigation,
        upsertInvestigation: async (patch: InvestigationPatch) => {
          upserts.push(patch)
          return { id: patch.id } as Investigation
        },
      } as unknown as StateBackend,
    }
  }

  function capturingRegistry(seen: Array<ReadonlyArray<{ role: string; content: string }>>) {
    return {
      all: () => [],
      resolveExecutor: () => ({
        chat: async (req: { messages: ReadonlyArray<{ role: string; content: string }> }) => {
          seen.push(req.messages)
          return {
            output: 'Looking at the run now.',
            usage: { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [],
          }
        },
      }),
    } as unknown as PluginRegistry
  }

  async function drain(
    sessionId: string,
    message: string,
    registry: PluginRegistry,
    stateBackend: StateBackend,
  ) {
    for await (const _event of runIntakeStream({
      sessionId,
      message,
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
      stateBackend,
    })) {
      // drain
    }
  }

  it('names the dispatched run in the last user message', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    const { backend } = backendWith('job-dispatched-1')
    await drain('session-linked', 'How is it going?', capturingRegistry(seen), backend)

    const last = seen[0]?.at(-1)
    expect(last?.role).toBe('user')
    expect(last?.content).toContain('job-dispatched-1')
    expect(last?.content).toContain('get_past_job')
    // The developer's own question still has to survive the framing.
    expect(last?.content).toContain('How is it going?')
  })

  it('says nothing when the investigation never dispatched a run', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    const { backend } = backendWith()
    await drain('session-unlinked', 'How is it going?', capturingRegistry(seen), backend)

    expect(seen[0]?.at(-1)?.content).toBe('How is it going?')
  })

  it('records the raw developer turn, so the block cannot accumulate across turns', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    const { backend, upserts } = backendWith('job-dispatched-1')
    const registry = capturingRegistry(seen)

    await drain('session-repeat', 'first question', registry, backend)
    await drain('session-repeat', 'second question', registry, backend)

    // What is persisted (and replayed) is what the developer typed.
    expect(upserts.at(-1)?.turns?.[0]?.user).toBe('first question')

    const secondTurn = seen[1] ?? []
    const framed = secondTurn.filter(m => m.content.includes('<dispatched-run>'))
    expect(framed).toHaveLength(1)
    expect(framed[0]).toBe(secondTurn.at(-1))
  })

  it('still answers when the investigation lookup fails', async () => {
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = []
    const backend = {
      getInvestigation: async () => {
        throw new Error('backend down')
      },
      upsertInvestigation: async (patch: InvestigationPatch) => ({ id: patch.id }) as Investigation,
    } as unknown as StateBackend

    await drain('session-backend-down', 'How is it going?', capturingRegistry(seen), backend)
    expect(seen[0]?.at(-1)?.content).toBe('How is it going?')
  })
})

describe('plan-mode subagents', () => {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }

  function trackerRegistry(chat: (req: {
    systemPrompt?: string
    tools?: Array<{ name: string }>
    runTool?: (name: string, input: unknown) => Promise<unknown>
    onToolStart?: (info: { name: string; input: unknown }) => void
    onToolEnd?: (record: { name: string; input: unknown; output: unknown; durationMs: number }) => void
  }) => Promise<unknown>) {
    const trackerPlugin = {
      manifest: { id: 'jira', kind: 'tracker' as const },
      kind: 'tracker' as const,
      getIssue: async (key: string) => ({ key, url: 'u', summary: 'Hello', status: 'open' }),
    }
    return {
      all: () => [trackerPlugin],
      resolveTracker: () => trackerPlugin,
      resolveScm: () => { throw new Error('no scm') },
      resolveExecutor: () => ({ chat }),
    } as unknown as PluginRegistry
  }

  it('streams subagent tool events and bills their tokens outside the context window', async () => {
    const registry = trackerRegistry(async (req) => {
      if (req.systemPrompt?.includes('research subagent')) {
        req.onToolStart?.({ name: 'tracker_get_issue', input: { key: 'PROJ-1' } })
        const output = { key: 'PROJ-1' }
        req.onToolEnd?.({ name: 'tracker_get_issue', input: { key: 'PROJ-1' }, output, durationMs: 2 })
        return {
          output: 'PROJ-1 is about logging.',
          usage: { ...usage, inputTokens: 10, outputTokens: 5 },
          toolCalls: [{ name: 'tracker_get_issue', input: { key: 'PROJ-1' }, output, durationMs: 2 }],
        }
      }
      const output = await req.runTool!('delegate_investigation', { tasks: ['look up PROJ-1'] })
      return {
        output: 'Delegated.',
        usage: { ...usage, inputTokens: 20, outputTokens: 8 },
        toolCalls: [{ name: 'delegate_investigation', input: { tasks: ['look up PROJ-1'] }, output, durationMs: 4 }],
      }
    })

    const events: Array<Record<string, unknown>> = []
    for await (const event of runIntakeStream({
      sessionId: 'session-subagents',
      message: 'What is PROJ-1?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      events.push(event)
    }

    const nested = events.find(e => e.type === 'tool_start' && e.subagent)
    expect(nested).toMatchObject({
      type: 'tool_start',
      name: 'tracker_get_issue',
      subagent: 'Subagent 1',
    })
    expect(events.indexOf(nested!)).toBeLessThan(events.findIndex(e => e.type === 'done'))
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 30, outputTokens: 13, totalTokens: 43 },
      contextTokens: 28,
      sessionTokens: 43,
    })
    expect(getIntakeSession('session-subagents').tokens).toBe(43)
    expect(getIntakeSession('session-subagents').contextTokens).toBe(28)
  })

  it('gives run control to the main agent only, never to subagents', async () => {
    let mainTools: string[] = []
    let subagentTools: string[] = []
    const registry = trackerRegistry(async (req) => {
      if (req.systemPrompt?.includes('research subagent')) {
        subagentTools = (req.tools ?? []).map(t => t.name)
        return { output: 'done', usage, toolCalls: [] }
      }
      mainTools = (req.tools ?? []).map(t => t.name)
      await req.runTool!('delegate_investigation', { tasks: ['look up PROJ-1'] })
      return { output: 'Delegated.', usage, toolCalls: [] }
    })
    const stateBackend = {
      getInvestigation: async () => null,
      upsertInvestigation: async (patch: InvestigationPatch) => ({ id: patch.id }) as Investigation,
    } as unknown as StateBackend
    const runControl = {
      sendMessage: async () => undefined,
      pauseJob: async () => ({}) as never,
      resumeJob: async () => undefined,
      cancelJob: async () => ({}) as never,
      setJobInteractive: async () => ({}) as never,
    }

    for await (const _event of runIntakeStream({
      sessionId: 'session-run-control-tools',
      message: 'Steer it',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
      stateBackend,
      runControl,
    })) {
      // drain
    }

    expect(mainTools).toEqual(expect.arrayContaining(['message_run', 'answer_run', 'cancel_run', 'read_run_log']))
    expect(subagentTools).toContain('read_run_log')
    expect(subagentTools.filter(name => ['message_run', 'answer_run', 'pause_run', 'resume_run', 'cancel_run', 'set_run_mode'].includes(name)))
      .toEqual([])
  })

  it('omits delegate_investigation when subagents are disabled', async () => {
    let tools: Array<{ name: string }> | undefined
    let systemPrompt = ''
    const registry = trackerRegistry(async (req) => {
      tools = req.tools
      systemPrompt = req.systemPrompt ?? ''
      return {
        output: 'No delegation.',
        usage: { ...usage, inputTokens: 1, outputTokens: 1 },
        toolCalls: [],
      }
    })

    for await (const _event of runIntakeStream({
      sessionId: 'session-subagents-off',
      message: 'What is PROJ-1?',
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings: { intake: { toolsEnabled: true, subagentsEnabled: false } } as Settings,
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(tools?.map(t => t.name)).not.toContain('delegate_investigation')
    expect(systemPrompt).not.toContain('Delegating')
  })

  it('refuses a second message while a turn is running and keeps the first turn’s evidence', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const enteredGate = new Promise<void>(resolve => { entered = resolve })
    const registry = {
      all: () => [],
      resolveExecutor: () => ({
        manifest: { id: 'anthropic' },
        chat: async () => {
          entered()
          await gate
          return {
            output: 'The auth module uses sessions.',
            usage: { inputTokens: 3, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            toolCalls: [{ name: 'scm_read_file', input: { path: 'auth.ts' }, output: 'export {}' }],
            sessionState: { sessionId: 'claude-1' },
          }
        },
      }),
    } as unknown as PluginRegistry

    const first = (async () => {
      const events = []
      for await (const event of runIntakeStream({
        sessionId: 'session-live',
        message: 'How does auth work?',
        context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
        registry,
        settings,
        signal: new AbortController().signal,
      })) {
        events.push(event)
      }
      return events
    })()

    await enteredGate

    const second = []
    for await (const event of runIntakeStream({
      sessionId: 'session-live',
      message: 'continue',
      seedMessages: [
        { role: 'user', content: 'How does auth work?' },
        { role: 'assistant', content: 'Looking now.' },
      ],
      context: { recentRepos: [], recentReviewers: [], availableWorkflows: [] },
      registry,
      settings,
      signal: new AbortController().signal,
    })) {
      second.push(event)
    }

    expect(second).toEqual([
      expect.objectContaining({ type: 'error', reason: 'turn-in-progress' }),
    ])
    expect(getIntakeSession('session-live').turns).toEqual([])
    expect(intakeTurnActive('session-live')).toBe(true)

    release()
    const firstEvents = await first
    expect(firstEvents.at(-1)).toMatchObject({ type: 'done' })
    const session = getIntakeSession('session-live')
    expect(session.turns).toHaveLength(1)
    expect(session.turns[0]?.evidence).toHaveLength(1)
    expect(session.executorSession).toEqual({ sessionId: 'claude-1' })
    expect(intakeTurnActive('session-live')).toBe(false)
  })
})
