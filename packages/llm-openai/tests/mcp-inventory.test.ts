import { describe, expect, it, vi } from 'vitest'
import pino from 'pino'
import type { PluginMcpServerConfig } from '@coro-ai/plugin-sdk'
import { inspectExternalMcpServers } from '../src/mcp-inventory'
import type { ExternalMcpClientConnection, ExternalMcpTool } from '../src/mcp-external-client'

const logger = pino({ level: 'silent' })
const STDIO: PluginMcpServerConfig = { type: 'stdio', command: 'uvx', args: ['mcp-atlassian'] }
const HTTP: PluginMcpServerConfig = { type: 'http', url: 'https://mcp.linear.app/mcp' }

function connection(serverId: string, tools: ExternalMcpTool[]) {
  const close = vi.fn(async () => {})
  return { conn: { serverId, client: {} as never, tools, close } satisfies ExternalMcpClientConnection, close }
}

describe('inspectExternalMcpServers', () => {
  it('reports connected servers with the bridge prefix and tool annotations, then closes them', async () => {
    const jira = connection('jira', [
      { name: 'jira_get_issue', annotations: { readOnlyHint: true } },
      { name: 'jira_transition_issue', annotations: { destructiveHint: false } },
      { name: 'jira_search' },
    ])
    const servers = await inspectExternalMcpServers({
      pluginMcpServers: { jira: STDIO },
      logger,
      connect: async () => jira.conn,
    })

    expect(servers).toEqual([{
      name: 'jira',
      toolPrefix: 'mcp__jira__',
      status: 'connected',
      source: 'coro-config',
      tools: [
        { name: 'jira_get_issue', readOnly: true },
        { name: 'jira_transition_issue', destructive: false },
        { name: 'jira_search' },
      ],
    }])
    expect(jira.close).toHaveBeenCalledOnce()
  })

  it('keeps the URL of remote servers so host-matched profiles still apply', async () => {
    const [server] = await inspectExternalMcpServers({
      pluginMcpServers: { linear: HTTP },
      logger,
      connect: async () => connection('linear', []).conn,
    })
    expect(server).toMatchObject({ name: 'linear', url: 'https://mcp.linear.app/mcp', status: 'connected' })
  })

  it('reports a 401 as needs-auth and other failures as failed, without tools', async () => {
    const servers = await inspectExternalMcpServers({
      pluginMcpServers: { linear: HTTP, jira: STDIO },
      logger,
      connect: async id => {
        throw id === 'linear' ? Object.assign(new Error('unauthorized'), { code: 401 }) : new Error('spawn ENOENT')
      },
    })
    expect(servers.map(s => [s.name, s.status, s.tools.length])).toEqual([
      ['linear', 'needs-auth', 0],
      ['jira', 'failed', 0],
    ])
  })

  it('reports a server that has not connected by the deadline as pending and closes it when it does', async () => {
    const late = connection('jira', [{ name: 'jira_get_issue' }])
    let finish!: (c: ExternalMcpClientConnection) => void
    const servers = await inspectExternalMcpServers({
      pluginMcpServers: { jira: STDIO },
      timeoutMs: 5,
      logger,
      connect: () => new Promise(resolve => { finish = resolve }),
    })
    expect(servers).toEqual([expect.objectContaining({ name: 'jira', status: 'pending', tools: [] })])

    finish(late.conn)
    await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce())
  })

  it('reports nothing when no servers are configured', async () => {
    expect(await inspectExternalMcpServers({ logger })).toEqual([])
  })
})
