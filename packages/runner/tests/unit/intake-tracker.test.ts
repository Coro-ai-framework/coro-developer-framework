import { describe, expect, it, vi } from 'vitest'
import type { ExecutorMcpServerInfo } from '@coro-ai/plugin-sdk'
import { resolveTicketingPolicy } from '../../src/config/ticketing'
import { mcpTrackerBinding, pluginTrackerBinding, type TrackerResolution } from '../../src/trackers/binding'
import { matchTrackerProfile } from '../../src/trackers/profiles'
import {
  PLAN_MODE_TRACKER_READ_OFF_REASON,
  PLAN_MODE_TRACKER_WRITE_REASON,
  planIntakeTrackerAccess,
  resolveIntakeTrackerAccess,
} from '../../src/intake/tracker'
import { createIntakePermissionBroker, resolveToolAccess, type ResolvedToolAccess } from '../../src/intake/permissions'
import { buildIntakeSystemPrompt, renderTrackerAccessBlock, type IntakeContext } from '../../src/intake/system-prompt'
import { makeStubTrackerPlugin } from '../mcp/fixtures'

const ATLASSIAN: ExecutorMcpServerInfo = {
  name: 'claude.ai Atlassian',
  toolPrefix: 'mcp__claude_ai_Atlassian__',
  status: 'connected',
  source: 'claudeai',
  url: 'https://mcp.atlassian.com/v1/mcp',
  tools: [
    { name: 'getJiraIssue', readOnly: true },
    { name: 'searchJiraIssuesUsingJql', readOnly: true },
    { name: 'addCommentToJiraIssue', readOnly: false },
    { name: 'transitionJiraIssue', readOnly: false },
    { name: 'createJiraIssue', readOnly: false },
    { name: 'editJiraIssue', readOnly: false },
    { name: 'deleteJiraIssue', readOnly: false },
  ],
}

const BYO_JIRA: ExecutorMcpServerInfo = {
  name: 'jira-byo',
  toolPrefix: 'mcp__jira-byo__',
  status: 'connected',
  tools: [
    { name: 'jira_get_issue', readOnly: true },
    { name: 'jira_add_comment', readOnly: false },
    { name: 'jira_transition_issue', readOnly: false },
  ],
}

const LINEAR: ExecutorMcpServerInfo = {
  name: 'claude.ai Linear',
  toolPrefix: 'mcp__claude_ai_Linear__',
  status: 'connected',
  url: 'https://mcp.linear.app/mcp',
  tools: [
    { name: 'get_issue', readOnly: true },
    { name: 'create_comment', readOnly: false },
  ],
}

const CUSTOM_TRACKER: ExecutorMcpServerInfo = {
  name: 'custom-tracker',
  toolPrefix: 'mcp__custom-tracker__',
  status: 'connected',
  tools: [],
}

function bind(server: ExecutorMcpServerInfo) {
  return mcpTrackerBinding(server, matchTrackerProfile(server))
}

function resolution(bound: ExecutorMcpServerInfo | undefined, ...others: ExecutorMcpServerInfo[]): TrackerResolution {
  const candidates = [...(bound ? [bound] : []), ...others].map(bind)
  return {
    ...(bound ? { binding: candidates[0] } : {}),
    candidates,
    reason: bound ? 'only connected tracker' : 'ambiguous',
  }
}

const policy = resolveTicketingPolicy(undefined)
const writesByApproval = policy
const writesOff = resolveTicketingPolicy({ write: { planMode: 'off' } })

describe('planIntakeTrackerAccess', () => {
  it('pre-approves a connector tracker\'s reads and blocks its writes', () => {
    const access = planIntakeTrackerAccess(writesOff, resolution(ATLASSIAN), new Set())
    expect([...access.preApprovedTools].sort()).toEqual([
      'mcp__claude_ai_Atlassian__getJiraIssue',
      'mcp__claude_ai_Atlassian__searchJiraIssuesUsingJql',
    ])
    expect(access.blockedTools.get('mcp__claude_ai_Atlassian__addCommentToJiraIssue')).toBe(PLAN_MODE_TRACKER_WRITE_REASON)
    expect(access.blockedTools.get('mcp__claude_ai_Atlassian__transitionJiraIssue')).toBe(PLAN_MODE_TRACKER_WRITE_REASON)
    expect(access.blockedTools.has('mcp__claude_ai_Atlassian__getJiraIssue')).toBe(false)
    expect(access.accessId).toBe('claude_ai')
    expect(access.attachServerId).toBeUndefined()
    expect(access.prompt).toMatchObject({
      source: 'mcp',
      refId: 'mcp:claude.ai Atlassian',
      readsOff: false,
      writesEnabled: true,
      createSourceTicket: 'off',
    })
    expect(access.prompt?.readTools.getIssue).toBe('mcp__claude_ai_Atlassian__getJiraIssue')
    expect(access.approvalRequiredTools.size).toBe(0)
  })

  it('makes only the bound tracker writes eligible for one-time approval when enabled', () => {
    const access = planIntakeTrackerAccess(
      writesByApproval,
      resolution(ATLASSIAN, LINEAR),
      new Set(),
    )
    expect(access.approvalRequiredTools).toEqual(new Set([
      'mcp__claude_ai_Atlassian__addCommentToJiraIssue',
      'mcp__claude_ai_Atlassian__createJiraIssue',
      'mcp__claude_ai_Atlassian__editJiraIssue',
      'mcp__claude_ai_Atlassian__transitionJiraIssue',
    ]))
    expect(access.blockedTools.has('mcp__claude_ai_Atlassian__createJiraIssue')).toBe(false)
    expect(access.blockedTools.get('mcp__claude_ai_Atlassian__deleteJiraIssue')).toBe(PLAN_MODE_TRACKER_WRITE_REASON)
    expect(access.approvalRequiredTools.has('mcp__claude_ai_Atlassian__deleteJiraIssue')).toBe(false)
    expect(access.blockedTools.get('mcp__claude_ai_Linear__create_comment')).toBe(PLAN_MODE_TRACKER_WRITE_REASON)
    expect(access.prompt?.writeTools.createIssue).toBe('mcp__claude_ai_Atlassian__createJiraIssue')
    expect(access.prompt?.writeTools.updateIssue).toBe('mcp__claude_ai_Atlassian__editJiraIssue')
  })

  it('attaches a configured server the tracker lives on', () => {
    const access = planIntakeTrackerAccess(policy, resolution(BYO_JIRA), new Set(['jira-byo']))
    expect(access.attachServerId).toBe('jira-byo')
    expect(access.accessId).toBe('jira-byo')
    expect(access.preApprovedTools.has('mcp__jira-byo__jira_get_issue')).toBe(true)
  })

  it('blocks every tracker tool when plan-mode reads are off', () => {
    const readsOff = resolveTicketingPolicy({
      read: { planMode: false },
      write: { planMode: 'off' },
    })
    const access = planIntakeTrackerAccess(readsOff, resolution(BYO_JIRA), new Set(['jira-byo']))
    expect(access.preApprovedTools.size).toBe(0)
    expect(access.attachServerId).toBeUndefined()
    expect(access.blockedTools.get('mcp__jira-byo__jira_get_issue')).toBe(PLAN_MODE_TRACKER_READ_OFF_REASON)
    expect(access.blockedTools.get('mcp__jira-byo__jira_add_comment')).toBe(PLAN_MODE_TRACKER_WRITE_REASON)
    expect(access.prompt?.readsOff).toBe(true)
    expect(access.prompt?.readTools).toEqual({})
  })

  it('attaches the bound configured server for approved writes even when reads are off', () => {
    const writesOnly = resolveTicketingPolicy({
      read: { planMode: false },
      write: { planMode: 'ask' },
    })
    const access = planIntakeTrackerAccess(writesOnly, resolution(BYO_JIRA), new Set(['jira-byo']))
    expect(access.attachServerId).toBe('jira-byo')
    expect(access.preApprovedTools.size).toBe(0)
    expect(access.approvalRequiredTools).toEqual(new Set([
      'mcp__jira-byo__jira_add_comment',
      'mcp__jira-byo__jira_transition_issue',
    ]))
    expect(access.blockedTools.has('mcp__jira-byo__jira_add_comment')).toBe(false)
    expect(access.blockedTools.get('mcp__jira-byo__jira_get_issue')).toBe(PLAN_MODE_TRACKER_READ_OFF_REASON)
  })

  it('blocks writes on tracker servers that were not bound', () => {
    const access = planIntakeTrackerAccess(policy, resolution(undefined, ATLASSIAN, LINEAR), new Set())
    expect(access.prompt).toBeUndefined()
    expect(access.preApprovedTools.size).toBe(0)
    expect(access.blockedTools.has('mcp__claude_ai_Atlassian__addCommentToJiraIssue')).toBe(true)
    expect(access.blockedTools.has('mcp__claude_ai_Linear__create_comment')).toBe(true)
    expect(access.blockedTools.has('mcp__claude_ai_Linear__get_issue')).toBe(false)
  })

  it('keeps ambient tracker connector prefixes fail-closed when inventory omits them', () => {
    const access = planIntakeTrackerAccess(
      policy,
      { candidates: [], reason: 'inventory unavailable' },
      new Set(),
    )
    expect(access.allowedTrackerToolsByPrefix.get('mcp__claude_ai_Atlassian__')).toEqual(new Set())
  })

  it('keeps a pinned profile-less tracker prefix fail-closed without tool inventory', () => {
    const binding = bind(CUSTOM_TRACKER)
    const access = planIntakeTrackerAccess(
      writesByApproval,
      { binding, candidates: [binding], reason: 'pinned' },
      new Set(['custom-tracker']),
    )
    expect(access.allowedTrackerToolsByPrefix.get('mcp__custom-tracker__')).toEqual(new Set())
    expect(access.approvalRequiredTools.size).toBe(0)
  })

  it('leaves a plugin tracker to the tracker_* lookup tools', () => {
    const binding = pluginTrackerBinding(makeStubTrackerPlugin('jira').plugin as never)
    const access = planIntakeTrackerAccess(policy, { binding, candidates: [], reason: 'plugin' }, new Set())
    expect(access.blockedTools.size).toBe(0)
    expect(access.preApprovedTools.size).toBe(0)
    expect(access.prompt).toMatchObject({ source: 'plugin', refId: 'jira' })
  })

  it('reports writes off when ticketing is disabled', () => {
    const disabled = resolveTicketingPolicy({ enabled: false })
    const access = planIntakeTrackerAccess(disabled, resolution(ATLASSIAN), new Set())
    expect(access.prompt?.writesEnabled).toBe(false)
    expect(access.preApprovedTools.size).toBe(2)
  })
})

describe('resolveIntakeTrackerAccess', () => {
  it('inventories MCP trackers even when a tracker plugin is bound, so their writes stay blocked', async () => {
    const plugin = makeStubTrackerPlugin('jira').plugin
    const access = await resolveIntakeTrackerAccess({
      policy,
      registry: { resolveTracker: () => plugin as never },
      executor: {
        manifest: { id: 'intake-tracker-inventory-test' } as never,
        inspectMcpServers: async () => [ATLASSIAN],
      },
      userMcpServers: {},
      cwd: '/scratch',
      logger: { info() {}, warn() {} } as never,
    })
    expect(access.resolution.binding?.source).toBe('plugin')
    expect(access.blockedTools.get('mcp__claude_ai_Atlassian__addCommentToJiraIssue'))
      .toBe(PLAN_MODE_TRACKER_WRITE_REASON)
  })
})

describe('permission broker with tracker access', () => {
  function brokerWith(access: ResolvedToolAccess, over: Partial<Parameters<typeof createIntakePermissionBroker>[0]> = {}) {
    return createIntakePermissionBroker({
      sessionId: 's-tracker',
      workRoot: '/scratch',
      attachedMcpIds: new Set(['jira-byo']),
      emit: () => {},
      signal: new AbortController().signal,
      getAccess: () => access,
      updateSessionAccess: () => {},
      ...over,
    })
  }
  const tracker = planIntakeTrackerAccess(writesOff, resolution(BYO_JIRA), new Set(['jira-byo']))
  const offByDefault = resolveToolAccess(undefined, { defaults: {}, allow: [], deny: [] }, [{ id: 'jira-byo', planMode: false }])

  it('allows a pre-approved read on a server whose access is off', async () => {
    const broker = brokerWith(offByDefault, {
      blockedTools: tracker.blockedTools,
      isPreApproved: name => tracker.preApprovedTools.has(name),
    })
    expect(await broker.gate('mcp__jira-byo__jira_get_issue', {})).toEqual({ allow: true })
  })

  it('keeps other tools on that server off', async () => {
    const broker = brokerWith(offByDefault, { isPreApproved: name => tracker.preApprovedTools.has(name) })
    const decision = await broker.gate('mcp__jira-byo__jira_search', {})
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('request_tool_access')
  })

  it('refuses a tracker write even when the capability allows everything', async () => {
    const allowAll = resolveToolAccess({ mcp: { 'jira-byo': 'allow' } }, { defaults: {}, allow: [], deny: [] }, [{ id: 'jira-byo', planMode: true }])
    const broker = brokerWith(allowAll, { blockedTools: tracker.blockedTools })
    expect(await broker.gate('mcp__jira-byo__jira_add_comment', {})).toEqual({
      allow: false,
      reason: PLAN_MODE_TRACKER_WRITE_REASON,
    })
  })

  it('asks once for an enabled bound write even when the MCP server defaults to off', async () => {
    const enabled = planIntakeTrackerAccess(writesByApproval, resolution(BYO_JIRA), new Set(['jira-byo']))
    const events: Array<{ type: string; request?: { requestId: string; risk: string; allowedDecisions: string[]; detail?: unknown } }> = []
    const broker = brokerWith(offByDefault, {
      blockedTools: enabled.blockedTools,
      approvalRequiredTools: enabled.approvalRequiredTools,
      isApprovalRequired: name => enabled.approvalRequiredTools.has(name),
      emit: event => events.push(event as typeof events[number]),
    })
    const input = { issue_key: 'WS-1', comment: 'Approved text' }
    const pending = broker.gate('mcp__jira-byo__jira_add_comment', input)
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]?.request).toMatchObject({
      risk: 'mutating',
      allowedDecisions: ['once', 'deny'],
      detail: input,
    })
    const { resolveIntakePermission } = await import('../../src/intake/permissions')
    resolveIntakePermission('s-tracker', events[0]!.request!.requestId, { decision: 'once' })
    await expect(pending).resolves.toEqual({ allow: true })
  })

  it('does not let a subagent request approval for a tracker write', async () => {
    const enabled = planIntakeTrackerAccess(writesByApproval, resolution(BYO_JIRA), new Set(['jira-byo']))
    const broker = brokerWith(offByDefault, {
      blockedTools: enabled.blockedTools,
      approvalRequiredTools: enabled.approvalRequiredTools,
      isApprovalRequired: name => enabled.approvalRequiredTools.has(name),
    })
    const decision = await broker.gate('mcp__jira-byo__jira_add_comment', {}, { canAsk: false })
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('subagents cannot request')
  })

  it('keeps an explicitly disabled MCP server off', async () => {
    const enabled = planIntakeTrackerAccess(writesByApproval, resolution(BYO_JIRA), new Set(['jira-byo']))
    const broker = brokerWith(offByDefault, {
      blockedTools: enabled.blockedTools,
      approvalRequiredTools: enabled.approvalRequiredTools,
      isApprovalRequired: () => false,
    })
    const decision = await broker.gate('mcp__jira-byo__jira_add_comment', {})
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('request_tool_access')
  })

  it('refuses a connector tracker write that claude_ai would otherwise allow', async () => {
    const connector = planIntakeTrackerAccess(writesOff, resolution(ATLASSIAN), new Set())
    const broker = brokerWith(offByDefault, { blockedTools: connector.blockedTools })
    const decision = await broker.gate('mcp__claude_ai_Atlassian__transitionJiraIssue', {})
    expect(decision.allow).toBe(false)
    expect(await broker.gate('mcp__claude_ai_Atlassian__getJiraIssue', {})).toEqual({ allow: true })
  })

  it('refuses an unknown ambient tracker mutation when inventory omitted the connector', async () => {
    const missing = planIntakeTrackerAccess(
      policy,
      { candidates: [], reason: 'inventory unavailable' },
      new Set(),
    )
    const broker = brokerWith(offByDefault, {
      allowedTrackerToolsByPrefix: missing.allowedTrackerToolsByPrefix,
    })
    const decision = await broker.gate('mcp__claude_ai_Atlassian__deleteJiraIssue', {})
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('not a classified read or approved write')
  })

  it('lets a deny rule beat the pre-approval', async () => {
    const denied = { ...offByDefault, deny: ['mcp__jira-byo__*'] }
    const broker = brokerWith(denied, { isPreApproved: name => tracker.preApprovedTools.has(name) })
    const decision = await broker.gate('mcp__jira-byo__jira_get_issue', {})
    expect(decision.allow).toBe(false)
    expect(decision.reason).toContain('Blocked by rule')
  })
})

describe('plan-mode prompt tracker sections', () => {
  const context: IntakeContext = { recentRepos: [], recentReviewers: [], availableWorkflows: [] }

  it('names the bound MCP read tools instead of tracker_*', () => {
    const access = planIntakeTrackerAccess(policy, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('- mcp__claude_ai_Atlassian__getJiraIssue (Atlassian (Jira) via claude.ai Atlassian): when the user names a ticket key')
    expect(prompt).not.toContain('- mcp__claude_ai_Atlassian__getJiraIssue: after reading a ticket')
    expect(prompt).toContain('  Note: Every Jira call needs `cloudId`.')
    expect(prompt).not.toContain('tracker_get_issue')
    expect(prompt).toContain('"trackerRef": { "pluginId": "mcp:claude.ai Atlassian"')
    expect(prompt).toContain('"ticketing" (optional, not shown above)')
    expect(prompt).not.toContain('"ticketing": {')
  })

  it('keeps the tracker_* lines for a plugin tracker', () => {
    const binding = pluginTrackerBinding(makeStubTrackerPlugin('jira').plugin as never)
    const access = planIntakeTrackerAccess(policy, { binding, candidates: [], reason: 'plugin' }, new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, trackerToolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('- tracker_get_issue:')
    expect(prompt).toContain('"pluginId": "jira"')
  })

  it('omits tracker lines and ticket fields with no tracker', () => {
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true })
    expect(prompt).not.toContain('tracker_get_issue')
    expect(prompt).not.toContain('"trackerRef"')
  })

  it('says reads are off when the policy turns them off', () => {
    const readsOff = resolveTicketingPolicy({ read: { planMode: false } })
    const access = planIntakeTrackerAccess(readsOff, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('reading tickets is turned off for plan mode')
    expect(prompt).not.toContain('mcp__claude_ai_Atlassian__getJiraIssue')
  })

  it('still documents approved writes when ticket reads are off', () => {
    const writesOnly = resolveTicketingPolicy({
      read: { planMode: false },
      write: { planMode: 'ask' },
    })
    const access = planIntakeTrackerAccess(writesOnly, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('reading tickets is turned off for plan mode')
    expect(prompt).toContain('mcp__claude_ai_Atlassian__createJiraIssue')
  })

  it('does not advertise writes when the tracker MCP is disabled for the conversation', () => {
    const access = planIntakeTrackerAccess(writesByApproval, resolution(ATLASSIAN), new Set())
    const tracker = { ...access.prompt!, readTools: {}, writeTools: {} }
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker })
    expect(prompt).toContain('its tools are turned off for this conversation')
    expect(prompt).not.toContain('mcp__claude_ai_Atlassian__createJiraIssue')
  })

  it('asks before creating a ticket when the policy says ask', () => {
    const ask = resolveTicketingPolicy({ createSourceTicket: { mode: 'ask' } })
    const access = planIntakeTrackerAccess(ask, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('"ticketing": { "createSourceTicket": { "mode": "auto" } }')
  })

  it('permits explicit bound tracker writes only through one-time approval', () => {
    const access = planIntakeTrackerAccess(writesByApproval, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('only when the developer explicitly asks')
    expect(prompt).toContain('mcp__claude_ai_Atlassian__createJiraIssue')
    expect(prompt).toContain('one-time approval')
    expect(prompt).toContain('put the returned ticket key in "trackerRef"')
    expect(prompt).not.toContain('Never push, comment, transition tickets')
  })

  it('frames the live write policy for resumed conversations with stale prompts', () => {
    const enabled = planIntakeTrackerAccess(writesByApproval, resolution(ATLASSIAN), new Set())
    const live = renderTrackerAccessBlock(enabled.prompt)
    expect(live).toContain('mcp__claude_ai_Atlassian__editJiraIssue')
    expect(live).toContain('Do not claim plan mode has a fixed no-write boundary')

    const disabled = { ...enabled.prompt!, writeTools: {} }
    expect(renderTrackerAccessBlock(disabled)).toContain('plan mode cannot write')
  })

  it('drops the ticketing field when ticket updates are off', () => {
    const disabled = resolveTicketingPolicy({ enabled: false })
    const access = planIntakeTrackerAccess(disabled, resolution(ATLASSIAN), new Set())
    const prompt = buildIntakeSystemPrompt(context, { toolsEnabled: true, tracker: access.prompt })
    expect(prompt).toContain('Ticket updates are turned off for this team, so omit "ticketing"')
    expect(prompt).not.toContain('"preset": "subtasks"')
  })
})
