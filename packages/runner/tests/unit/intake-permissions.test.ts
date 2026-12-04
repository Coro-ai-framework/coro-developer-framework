import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyIntakeTool,
  classifyShellRisk,
  createIntakePermissionBroker,
  parseRule,
  resetIntakePermissionsForTests,
  resolveIntakePermission,
  resolveToolAccess,
  ruleMatches,
  suggestRule,
  type ToolClass,
} from '../../src/intake/permissions'

vi.mock('../../src/config/local-config', () => ({
  loadLocalConfig: vi.fn(() => ({ intake: { permissions: { allow: ['Shell(ls:*)'] } } })),
  saveLocalConfig: vi.fn(),
  validateLocalConfig: vi.fn((config: unknown) => ({ success: true, config })),
}))

afterEach(() => {
  resetIntakePermissionsForTests()
})

function gated(cls: ToolClass): Extract<ToolClass, { kind: 'gated' }> {
  if (cls.kind !== 'gated') throw new Error(`expected gated, got ${cls.kind}`)
  return cls
}

describe('classifyShellRisk', () => {
  it('treats remote-mutating commands as mutating and local inspection as normal', () => {
    expect(classifyShellRisk('git push')).toBe('mutating')
    expect(classifyShellRisk('curl -X POST https://example.com')).toBe('mutating')
    expect(classifyShellRisk('gh pr create --title x')).toBe('mutating')
    expect(classifyShellRisk('echo $(whoami)')).toBe('mutating')
    expect(classifyShellRisk('a && git push')).toBe('mutating')
    expect(classifyShellRisk('git clone --depth 1 x')).toBe('normal')
    expect(classifyShellRisk('rg foo')).toBe('normal')
    expect(classifyShellRisk('ls -la | head')).toBe('normal')
    expect(classifyShellRisk('gh pr view 1')).toBe('normal')
  })
})

describe('permission rules', () => {
  it('parses, matches, and suggests rules', () => {
    const shell = gated(classifyIntakeTool('shell', { command: 'git clone --depth 1 x && rg foo' }, { workRoot: '/scratch', attachedMcpIds: new Set() }))
    expect(parseRule('Shell(git clone:*)')).toMatchObject({ name: 'Shell', spec: 'git clone:*' })
    expect(ruleMatches(parseRule('Shell(git clone:*)')!, shell)).toBe(false)
    const clone = gated(classifyIntakeTool('Bash', { command: 'git clone --depth 1 x' }, { workRoot: '/scratch', attachedMcpIds: new Set() }))
    expect(ruleMatches(parseRule('Shell(git clone:*)')!, clone)).toBe(true)
    expect(suggestRule(clone)).toBe('Shell(git clone:*)')
    expect(suggestRule(gated(classifyIntakeTool('shell', { command: 'ls -la' }, { workRoot: '/scratch', attachedMcpIds: new Set() })))).toBe('Shell(ls:*)')

    const web = gated(classifyIntakeTool('web_fetch', { url: 'https://api.github.com/repos' }, { workRoot: '/scratch', attachedMcpIds: new Set() }))
    expect(ruleMatches(parseRule('Web(domain:github.com)')!, web)).toBe(true)
    expect(ruleMatches(parseRule('Web(domain:gitlab.com)')!, web)).toBe(false)
    expect(suggestRule(web)).toBe('Web(domain:api.github.com)')

    const search = gated(classifyIntakeTool('WebSearch', { query: 'coro' }, { workRoot: '/scratch', attachedMcpIds: new Set() }))
    expect(ruleMatches(parseRule('Web(search)')!, search)).toBe(true)
    expect(suggestRule(search)).toBe('Web(search)')

    const read = gated(classifyIntakeTool('file_read', { path: 'a.ts' }, { workRoot: '/scratch', attachedMcpIds: new Set() }))
    expect(ruleMatches(parseRule('Files(read)')!, read)).toBe(true)
    expect(suggestRule(read)).toBe('Files(read)')
    expect(parseRule('not a rule')).toBeNull()
  })

  it('refuses a shell clone when scm_checkout is available and leaves other git commands alone', () => {
    const on = { workRoot: '/scratch', attachedMcpIds: new Set<string>(), checkoutAvailable: true }
    const reason = 'Use scm_checkout to read a repository; shell clones are not available in plan mode.'
    expect(classifyIntakeTool('Bash', { command: 'git clone --depth 1 https://example.com/a.git repo' }, on)).toEqual({ kind: 'deny', reason })
    expect(classifyIntakeTool('shell', { command: 'echo hi && git clone https://example.com/a.git repo' }, on)).toEqual({ kind: 'deny', reason })
    expect(classifyIntakeTool('Bash', { command: 'for r in a b; do git clone $r dest; done' }, on)).toEqual({ kind: 'deny', reason })
    expect(classifyIntakeTool('shell', { command: 'gh repo clone org/repo' }, on)).toEqual({ kind: 'deny', reason })
    expect(classifyIntakeTool('Bash', { command: 'git log -1' }, on).kind).toBe('gated')
    expect(classifyIntakeTool('Bash', { command: 'git clone x' }, { workRoot: '/scratch', attachedMcpIds: new Set() }).kind).toBe('gated')
  })

  it('classifies path and tool reach', () => {
    const outside = classifyIntakeTool('Read', { file_path: '/etc/passwd' }, { workRoot: '/scratch', attachedMcpIds: new Set() })
    expect(gated(outside).risk).toBe('outside-scratch')
    const inside = classifyIntakeTool('Read', { file_path: '/scratch/repo/a.ts' }, { workRoot: '/scratch', attachedMcpIds: new Set() })
    expect(gated(inside).risk).toBe('normal')
    expect(classifyIntakeTool('Task', {}, { workRoot: '/scratch', attachedMcpIds: new Set() })).toMatchObject({ kind: 'deny' })
    expect(classifyIntakeTool('mcp__linear__list_issues', {}, { workRoot: '/scratch', attachedMcpIds: new Set() })).toMatchObject({ kind: 'deny' })
    expect(classifyIntakeTool('mcp__linear__list_issues', {}, { workRoot: '/scratch', attachedMcpIds: new Set(['linear']) }).kind).toBe('gated')
  })

  it('fails closed for known tracker writes unless the bound tracker marked them for approval', () => {
    const tool = 'mcp__linear__create_issue'
    const base = { workRoot: '/scratch', attachedMcpIds: new Set(['linear']) }
    expect(classifyIntakeTool(tool, {}, base)).toMatchObject({ kind: 'deny' })
    expect(gated(classifyIntakeTool(tool, {}, {
      ...base,
      approvalRequiredTools: new Set([tool]),
    })).risk).toBe('mutating')
  })

  it('fails closed for an uninventoried tool under a recognized tracker prefix', () => {
    const prefix = 'mcp__claude_ai_Atlassian__'
    const ctx = {
      workRoot: '/scratch',
      attachedMcpIds: new Set<string>(),
      allowedTrackerToolsByPrefix: new Map([[prefix, new Set([`${prefix}getJiraIssue`])]]),
    }
    expect(classifyIntakeTool(`${prefix}getJiraIssue`, {}, ctx).kind).toBe('gated')
    expect(classifyIntakeTool(`${prefix}deleteJiraIssue`, {}, ctx)).toMatchObject({ kind: 'deny' })
  })
})

describe('run control', () => {
  const ctx = { workRoot: '/scratch', attachedMcpIds: new Set<string>() }

  it('gates steering under the runs capability and shows the run and the message', () => {
    const cls = gated(classifyIntakeTool('message_run', { jobId: 'job-7', message: 'add a test for X' }, ctx))
    expect(cls).toMatchObject({ capability: 'runs', risk: 'normal', ruleName: 'Runs' })
    expect(cls.subject).toBe('job-7: add a test for X')
    expect(suggestRule(cls)).toBe('Runs(message_run)')
  })

  it('treats calls that resume or stop a run as mutating', () => {
    for (const name of ['answer_run', 'resume_run', 'cancel_run', 'set_run_mode']) {
      expect(gated(classifyIntakeTool(name, { jobId: 'job-7', reason: 'r', message: 'm' }, ctx)).risk).toBe('mutating')
    }
    expect(gated(classifyIntakeTool('pause_run', { jobId: 'job-7' }, ctx)).risk).toBe('normal')
  })

  it('matches a Runs rule by tool, and a bare deny rule covers every run tool', () => {
    const steer = gated(classifyIntakeTool('message_run', { jobId: 'j', message: 'm' }, ctx))
    const pause = gated(classifyIntakeTool('pause_run', { jobId: 'j' }, ctx))
    const cancel = gated(classifyIntakeTool('cancel_run', { jobId: 'j', reason: 'r' }, ctx))
    expect(ruleMatches(parseRule('Runs(message_run)')!, steer)).toBe(true)
    expect(ruleMatches(parseRule('Runs(message_run)')!, pause)).toBe(false)
    expect(ruleMatches(parseRule('Runs')!, cancel)).toBe(true)
    expect(suggestRule(cancel)).toBeUndefined()
  })
})

describe('resolveToolAccess', () => {
  it('prefers the session, then config, then defaults, and opts planMode servers into allow', () => {
    const resolved = resolveToolAccess(
      { capabilities: { shell: 'off' }, mcp: {}, allow: ['Shell(ls:*)'], deny: [] },
      { defaults: { web: 'off' }, allow: ['Files(read)'], deny: ['Web(search)'] },
      [{ id: 'catalog', planMode: true }, { id: 'linear', planMode: false }],
    )
    expect(resolved.capabilities).toMatchObject({ files: 'allow', filesWrite: 'ask', shell: 'off', web: 'off' })
    expect(resolved.mcp).toMatchObject({ catalog: 'allow', linear: 'off', claude_ai: 'allow' })
    expect(resolved.allow).toEqual(['Shell(ls:*)', 'Files(read)'])
    expect(resolved.deny).toEqual(['Web(search)'])
  })
})

describe('permission broker', () => {
  const workRoot = '/scratch'

  function broker(over: Partial<Parameters<typeof createIntakePermissionBroker>[0]> = {}) {
    const access = resolveToolAccess(undefined, { defaults: {}, allow: [], deny: [] }, [{ id: 'linear', planMode: false }])
    let current = access
    const events: Array<{ type: string }> = []
    const made = createIntakePermissionBroker({
      sessionId: 's1',
      workRoot,
      attachedMcpIds: new Set(),
      emit: event => events.push(event),
      signal: new AbortController().signal,
      getAccess: () => current,
      updateSessionAccess: fn => {
        const next = { capabilities: { ...current.capabilities }, mcp: { ...current.mcp }, allow: [...current.allow], deny: [...current.deny] }
        fn(next)
        current = resolveToolAccess(next, { defaults: {}, allow: [], deny: [] }, [{ id: 'linear', planMode: false }])
      },
      ...over,
    })
    return { broker: made, events, get current() { return current }, set current(value) { current = value } }
  }

  it('refuses an off capability and tells the model to ask', async () => {
    const { broker: gate, current } = broker()
    current.capabilities = { ...current.capabilities, shell: 'off' }
    const decision = await gate.gate('shell', { command: 'ls' })
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('request_tool_access')
  })

  it('still asks for a mutating command when the capability is allow', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, shell: 'allow' }
    const pending = gate.gate('shell', { command: 'git push' })
    await vi.waitFor(() => expect(events.some(e => e.type === 'permission_request')).toBe(true))
    const requestId = (events.find(e => e.type === 'permission_request') as { request?: { requestId: string } }).request?.requestId
    expect(resolveIntakePermission('s1', requestId!, { decision: 'conversation' }).ok).toBe(false)
    expect(resolveIntakePermission('s1', requestId!, { decision: 'once', rule: 'not a rule' })).toMatchObject({ ok: false, status: 400 })
    expect(resolveIntakePermission('s1', requestId!, { decision: 'once' }).ok).toBe(true)
    await expect(pending).resolves.toEqual({ allow: true })
  })

  it('asks for every cancel even when run control is set to allow', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, runs: 'allow' }
    await expect(gate.gate('pause_run', { jobId: 'j' })).resolves.toEqual({ allow: true })
    const pending = gate.gate('cancel_run', { jobId: 'j', reason: 'wrong repo' })
    await vi.waitFor(() => expect(events.some(e => e.type === 'permission_request')).toBe(true))
    const request = (events.find(e => e.type === 'permission_request') as { request: { requestId: string; allowedDecisions: string[] } }).request
    expect(request.allowedDecisions).toEqual(['once', 'deny'])
    resolveIntakePermission('s1', request.requestId, { decision: 'once' })
    await expect(pending).resolves.toEqual({ allow: true })
  })

  it('refuses run control that is off and points at request_tool_access', async () => {
    const { broker: gate, current } = broker()
    current.capabilities = { ...current.capabilities, runs: 'off' }
    const decision = await gate.gate('message_run', { jobId: 'j', message: 'm' })
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('request_tool_access')
  })

  it('records a conversation rule and skips the next identical call', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, shell: 'ask' }
    const pending = gate.gate('shell', { command: 'ls' })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const request = (events[0] as { request: { requestId: string; suggestedRule?: string } }).request
    expect(request.suggestedRule).toBe('Shell(ls:*)')
    expect(resolveIntakePermission('s1', request.requestId, { decision: 'conversation', rule: request.suggestedRule }).ok).toBe(true)
    await expect(pending).resolves.toEqual({ allow: true })
    events.length = 0
    await expect(gate.gate('shell', { command: 'ls -la' })).resolves.toEqual({ allow: true })
    expect(events).toHaveLength(0)
  })

  it('puts the developer message into a denial', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, web: 'ask' }
    const pending = gate.gate('web_fetch', { url: 'https://example.com' })
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const requestId = (events[0] as { request: { requestId: string } }).request.requestId
    resolveIntakePermission('s1', requestId, { decision: 'deny', message: 'use the ticket instead' })
    const decision = await pending
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('use the ticket instead')
  })

  it('declines when the developer does not answer in time', async () => {
    vi.useFakeTimers()
    try {
      const { broker: gate, current } = broker({ timeoutMs: 20 })
      current.capabilities = { ...current.capabilities, shell: 'ask' }
      const pending = gate.gate('shell', { command: 'pwd' })
      await vi.advanceTimersByTimeAsync(30)
      const decision = await pending
      expect(decision.allow).toBe(false)
      expect(decision.reason).toContain('No response')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a shell clone without asking when checkout is available', async () => {
    const { broker: gate, events, current } = broker({ checkoutAvailable: true })
    current.capabilities = { ...current.capabilities, shell: 'ask' }
    const decision = await gate.gate('shell', { command: 'git clone https://example.com/a.git repo' })
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('scm_checkout')
    expect(events).toHaveLength(0)
  })

  it('does not prompt a subagent', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, shell: 'ask' }
    const decision = await gate.gate('shell', { command: 'ls' }, { canAsk: false })
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('subagents cannot request')
    expect(events).toHaveLength(0)
  })

  it('grants a capability the model asked for', async () => {
    const { broker: gate, events, current } = broker()
    current.capabilities = { ...current.capabilities, shell: 'off' }
    const pending = gate.requestCapability('shell', 'clone the repo')
    await vi.waitFor(() => expect(events).toHaveLength(1))
    const requestId = (events[0] as { request: { requestId: string } }).request.requestId
    resolveIntakePermission('s1', requestId, { decision: 'conversation', mode: 'ask' })
    await expect(pending).resolves.toMatchObject({ granted: true, mode: 'ask' })
  })

  it('rejects unknown, disallowed, and malformed permission replies', () => {
    expect(resolveIntakePermission('s1', 'missing', { decision: 'once' })).toMatchObject({ ok: false, status: 404 })
  })
})
