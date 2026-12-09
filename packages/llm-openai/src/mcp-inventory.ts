// ── MCP inventory probe ──────────────────────────────────────────────────────
//
// The OpenAI executor attaches only the servers Coro configured, through
// `McpFunctionBridge`, so the inventory is those servers with the tools each
// one lists. Without the tool lists the runner cannot recognise a BYO tracker
// MCP (profiles match on tool names) nor split its tools into reads and
// writes. Listing tools is a protocol handshake, so this costs no tokens.

import type { Logger } from 'pino'
import type {
  ExecutorMcpServerInfo,
  ExecutorMcpServerStatus,
  PluginMcpServerConfig,
} from '@coro-ai/plugin-sdk'
import { bridgeToolPrefix } from './mcp-bridge'
import {
  connectExternalMcpServer,
  type ExternalMcpClientConnection,
  type ExternalMcpTool,
} from './mcp-external-client'

const DEFAULT_TIMEOUT_MS = 20_000

export interface InspectExternalMcpServersOptions {
  pluginMcpServers?: Record<string, PluginMcpServerConfig>
  timeoutMs?: number
  signal?: AbortSignal
  logger: Logger
  connect?: typeof connectExternalMcpServer
}

type ProbeOutcome =
  | { kind: 'connected'; connection: ExternalMcpClientConnection }
  | { kind: 'failed'; err: unknown }
  | { kind: 'timeout' }

export async function inspectExternalMcpServers(opts: InspectExternalMcpServersOptions): Promise<ExecutorMcpServerInfo[]> {
  const connect = opts.connect ?? connectExternalMcpServer
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return Promise.all(
    Object.entries(opts.pluginMcpServers ?? {}).map(async ([serverId, config]) => {
      const pending = connect(serverId, config)
      const outcome = await settle(pending, timeoutMs, opts.signal)
      if (outcome.kind === 'connected') {
        const tools = outcome.connection.tools.map(toToolInfo)
        await outcome.connection.close().catch(() => {/* best-effort */})
        return serverInfo(serverId, config, 'connected', tools)
      }
      if (outcome.kind === 'timeout') {
        // Do not leak a child that finishes connecting after we gave up.
        void pending.then(c => c.close()).catch(() => {/* best-effort */})
        return serverInfo(serverId, config, 'pending')
      }
      opts.logger.debug({ err: outcome.err, serverId }, 'MCP inventory: server did not connect')
      return serverInfo(serverId, config, isUnauthorized(outcome.err) ? 'needs-auth' : 'failed')
    }),
  )
}

function settle(
  pending: Promise<ExternalMcpClientConnection>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ProbeOutcome> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
    const onAbort = () => resolve({ kind: 'timeout' })
    signal?.addEventListener('abort', onAbort, { once: true })
    pending.then(
      connection => resolve({ kind: 'connected', connection }),
      err => resolve({ kind: 'failed', err }),
    ).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    })
  })
}

function serverInfo(
  serverId: string,
  config: PluginMcpServerConfig,
  status: ExecutorMcpServerStatus,
  tools: ExecutorMcpServerInfo['tools'] = [],
): ExecutorMcpServerInfo {
  return {
    name: serverId,
    toolPrefix: bridgeToolPrefix(serverId),
    status,
    source: 'coro-config',
    ...(config.type !== 'stdio' ? { url: config.url } : {}),
    tools,
  }
}

function toToolInfo(tool: ExternalMcpTool): ExecutorMcpServerInfo['tools'][number] {
  const readOnly = tool.annotations?.readOnlyHint
  const destructive = tool.annotations?.destructiveHint
  return {
    name: tool.name,
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(destructive !== undefined ? { destructive } : {}),
  }
}

/** Without an auth provider, the SSE and streamable HTTP transports report a 401 as the error's `code`. */
function isUnauthorized(err: unknown): boolean {
  return (err as { code?: unknown } | undefined)?.code === 401
}
