// ── Plan-mode tracker access ─────────────────────────────────────────────────
//
// Plan mode reads tickets by default. An install may let the main plan agent
// request a write through the one bound tracker MCP, but every concrete call
// is still a one-time developer decision. The dispatched job continues to own
// automatic lifecycle updates through the ticketing policy.
//
// For an MCP-bound tracker this means: its read tools are pre-approved (and
// its server attached) when `read.planMode` is on. Writes on unbound tracker
// servers are always refused; bound writes are either refused or marked for
// one-time approval according to `write.planMode`.

import { isClaudeAiConnectorToolName, type PhaseExecutorRuntime, type PluginMcpServerConfig } from '@coro-ai/plugin-sdk'
import type { Logger } from 'pino'
import { ticketingWritesEnabled, type ResolvedTicketingPolicy } from '../config/ticketing'
import { CLAUDE_AI_SERVER_ID } from './permissions'
import type { PluginRegistry } from '../plugins/registry'
import { resolveJobTracker } from '../trackers/resolve-job'
import type { TrackerBinding, TrackerResolution } from '../trackers/binding'
import { AMBIENT_TRACKER_MCP_TOOL_PREFIXES, isReadOp, type TrackerOp } from '../trackers/profiles'

export const PLAN_MODE_TRACKER_WRITE_REASON =
  'Plan mode does not change tickets. The dispatched job makes ticket updates per the team\'s ticketing policy; ' +
  'if the developer wants something different for this run, put it in the run\'s "ticketing" field.'

export const PLAN_MODE_TRACKER_READ_OFF_REASON =
  'Ticket reads are turned off for plan mode (ticketing.read.planMode). Ask the developer to paste what you need.'

export interface IntakeTrackerPrompt {
  displayName: string
  source: 'plugin' | 'mcp'
  /** Value for `trackerRef.pluginId` on the run. */
  refId: string
  /** MCP tools by operation, for an MCP-bound tracker with reads on. */
  readTools: Partial<Record<TrackerOp, string>>
  /** MCP write tools by operation when plan-mode writes use approval. */
  writeTools: Partial<Record<TrackerOp, string>>
  notes: string[]
  readsOff: boolean
  writesEnabled: boolean
  createSourceTicket: ResolvedTicketingPolicy['createSourceTicket']['mode']
}

export interface IntakeTrackerAccess {
  resolution: TrackerResolution
  blockedTools: Map<string, string>
  preApprovedTools: Set<string>
  /** Bound tracker MCP writes that must prompt for every concrete call. */
  approvalRequiredTools: Set<string>
  /** Exact tools allowed under each recognized tracker MCP prefix. */
  allowedTrackerToolsByPrefix: Map<string, Set<string>>
  /** A configured MCP server the binding lives on, attached even when its access is off. */
  attachServerId?: string
  /**
   * The plan-mode access id gating the bound server's tools (`claude_ai` for
   * connectors). A conversation that set it to off keeps it off.
   */
  accessId?: string
  prompt?: IntakeTrackerPrompt
}

export function planIntakeTrackerAccess(
  policy: ResolvedTicketingPolicy,
  resolution: TrackerResolution,
  configuredServerIds: ReadonlySet<string>,
): IntakeTrackerAccess {
  const blockedTools = new Map<string, string>()
  const preApprovedTools = new Set<string>()
  const approvalRequiredTools = new Set<string>()
  const allowedTrackerToolsByPrefix = new Map(
    AMBIENT_TRACKER_MCP_TOOL_PREFIXES.map(prefix => [prefix, new Set<string>()]),
  )
  const binding = resolution.binding
  const readsOn = policy.read.planMode

  const mcpTrackers: TrackerBinding[] = [
    ...resolution.candidates.filter(c => c.source === 'mcp'),
    ...(binding?.source === 'mcp' && !resolution.candidates.some(c => c.id === binding.id) ? [binding] : []),
  ]
  for (const tracker of mcpTrackers) {
    for (const tool of tracker.writeTools) blockedTools.set(tool, PLAN_MODE_TRACKER_WRITE_REASON)
    const prefix = toolPrefixOf(tracker)
    if (prefix) allowedTrackerToolsByPrefix.set(prefix, new Set(tracker.readTools))
  }
  const writesByApproval =
    ticketingWritesEnabled(policy) &&
    policy.write.planMode === 'ask' &&
    binding?.source === 'mcp'
  if (writesByApproval) {
    for (const tool of mappedWriteToolsOf(binding)) {
      blockedTools.delete(tool)
      approvalRequiredTools.add(tool)
      const prefix = toolPrefixOf(binding)
      if (prefix) allowedTrackerToolsByPrefix.get(prefix)?.add(tool)
    }
  }

  let attachServerId: string | undefined
  let accessId: string | undefined
  if (binding?.source === 'mcp') {
    accessId = configuredServerIds.has(binding.id)
      ? binding.id
      : binding.readTools.concat(binding.writeTools).some(isClaudeAiConnectorToolName) ? CLAUDE_AI_SERVER_ID : undefined
    if (readsOn) {
      for (const tool of binding.readTools) preApprovedTools.add(tool)
    } else {
      for (const tool of binding.readTools) blockedTools.set(tool, PLAN_MODE_TRACKER_READ_OFF_REASON)
    }
    if ((readsOn || approvalRequiredTools.size > 0) && configuredServerIds.has(binding.id)) {
      attachServerId = binding.id
    }
  }

  return {
    resolution,
    blockedTools,
    preApprovedTools,
    approvalRequiredTools,
    allowedTrackerToolsByPrefix,
    ...(attachServerId ? { attachServerId } : {}),
    ...(accessId ? { accessId } : {}),
    ...(binding
      ? {
          prompt: {
            displayName: binding.displayName,
            source: binding.source,
            refId: binding.source === 'mcp' ? binding.selector : binding.id,
            readTools: binding.source === 'mcp' && readsOn ? toolsOf(binding, binding.readTools) : {},
            writeTools: binding.source === 'mcp' && writesByApproval ? toolsOf(binding, approvalRequiredTools) : {},
            notes: binding.source === 'mcp' ? binding.notes : [],
            readsOff: !readsOn,
            writesEnabled: ticketingWritesEnabled(policy),
            createSourceTicket: policy.createSourceTicket.mode,
          },
        }
      : {}),
  }
}

function toolsOf(binding: TrackerBinding, available: Iterable<string>): Partial<Record<TrackerOp, string>> {
  const allowed = new Set(available)
  const out: Partial<Record<TrackerOp, string>> = {}
  for (const [op, tool] of Object.entries(binding.tools) as Array<[TrackerOp, string]>) {
    if (allowed.has(tool)) out[op] = tool
  }
  return out
}

function mappedWriteToolsOf(binding: TrackerBinding): string[] {
  const writes = new Set(binding.writeTools)
  return (Object.entries(binding.tools) as Array<[TrackerOp, string]>)
    .filter(([op, tool]) => !isReadOp(op) && writes.has(tool))
    .map(([, tool]) => tool)
}

function toolPrefixOf(binding: TrackerBinding): string | undefined {
  if (binding.toolPrefix) return binding.toolPrefix
  const tool = Object.values(binding.tools)[0] ?? binding.readTools[0] ?? binding.writeTools[0]
  if (!tool?.startsWith('mcp__')) return undefined
  const separator = tool.indexOf('__', 'mcp__'.length)
  return separator < 0 ? undefined : tool.slice(0, separator + 2)
}

export async function resolveIntakeTrackerAccess(args: {
  policy: ResolvedTicketingPolicy
  registry: Pick<PluginRegistry, 'resolveTracker'>
  executor?: Pick<PhaseExecutorRuntime, 'inspectMcpServers' | 'manifest'>
  userMcpServers: Record<string, PluginMcpServerConfig>
  cwd: string
  logger: Logger
}): Promise<IntakeTrackerAccess> {
  const resolution = await resolveJobTracker({
    job: { params: { ticketingPolicy: args.policy } },
    registry: args.registry,
    ...(args.executor ? { executor: args.executor } : {}),
    pluginMcpServers: args.userMcpServers,
    cwd: args.cwd,
    logger: args.logger,
    // Plan mode must classify every tracker-shaped MCP server it exposes,
    // even when a tracker plugin wins binding resolution. Otherwise an
    // unbound connector write could fall through the general MCP policy.
    alwaysInventory: true,
  })
  return planIntakeTrackerAccess(args.policy, resolution, new Set(Object.keys(args.userMcpServers)))
}
