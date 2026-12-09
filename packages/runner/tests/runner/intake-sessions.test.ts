import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import pino from 'pino'
import { createRunnerServer } from '../../src/runner/server'
import { SqliteStateBackend } from '../../src/state/sqlite-backend'
import {
  getIntakeSession,
  listIntakeWorkRoots,
  peekIntakeSession,
  recordIntakeTurn,
  resetIntakeSessionsForTests,
} from '../../src/intake/session-store'
import { persistLiveIntakeSession } from '../../src/intake/persist'
import { resolveIntelligenceRoot } from '../integration/repo-root'
import {
  createIntakePermissionBroker,
  resetIntakePermissionsForTests,
  resolveIntakePermission,
  resolveToolAccess,
} from '../../src/intake/permissions'

const silentLogger = pino({ level: 'silent' })
const usage = { inputTokens: 10, outputTokens: 4 }

describe('intake session HTTP', () => {
  let tmpDir: string
  let backend: SqliteStateBackend
  const closeFns: Array<() => Promise<void>> = []

  beforeEach(async () => {
    resetIntakeSessionsForTests()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coro-intake-http-'))
    backend = new SqliteStateBackend(
      path.join(tmpDir, 'state.db'),
      resolveIntelligenceRoot(),
      { warn: () => {}, debug: () => {} },
    )
    await backend.initialize()
  })

  afterEach(async () => {
    for (const close of closeFns.splice(0)) await close()
    backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    resetIntakeSessionsForTests()
    resetIntakePermissionsForTests()
  })

  async function start() {
    const server = createRunnerServer({
      port: 0,
      dispatcher: {} as never,
      stateBackend: backend,
      logger: silentLogger,
      mode: 'local',
    })
    if (!server.listening) {
      await new Promise<void>(resolve => server.once('listening', () => resolve()))
    }
    const port = (server.address() as AddressInfo).port
    closeFns.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    return `http://127.0.0.1:${port}`
  }

  it('skips inserting an empty snapshot', async () => {
    const base = await start()
    const res = await fetch(`${base}/intake/sessions/empty-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [], title: 'Draft' }),
    })
    expect(res.ok).toBe(true)
    expect(await res.json()).toEqual({ persisted: false, session: null })
    const list = await fetch(`${base}/intake/sessions?limit=5&offset=0`).then(r => r.json())
    expect(list.total).toBe(0)
  })

  it('puts, lists, loads, and rehydrates the in-memory session', async () => {
    const base = await start()
    const id = 'inv-http-1'
    recordIntakeTurn(id, {
      user: 'Add rate limiting',
      assistant: 'I will look at the repo.',
      evidence: [{ name: 'scm_read_file', args: 'path', result: 'ok' }],
      usage,
    })

    const put = await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'message', id: '1', role: 'user', text: 'Add rate limiting' }],
        title: 'Add rate limiting',
        readiness: { state: 'investigating', openQuestions: [], note: '' },
        modelChoice: { provider: 'anthropic', model: 'claude' },
        turnCount: 1,
        tokens: 14,
        contextUsed: 14,
      }),
    })
    const putBody = await put.json() as { persisted: boolean; session: { turns: unknown[] } }
    expect(putBody.persisted).toBe(true)
    expect(putBody.session.turns).toHaveLength(1)

    resetIntakeSessionsForTests()
    expect(peekIntakeSession(id)).toBeUndefined()

    const loaded = await fetch(`${base}/intake/sessions/${id}`).then(r => r.json()) as {
      items: unknown[]
      turns: Array<{ user: string }>
    }
    expect(loaded.turns[0]?.user).toBe('Add rate limiting')
    expect(loaded.items).toHaveLength(1)
    expect(getIntakeSession(id).turns[0]?.user).toBe('Add rate limiting')

    const list = await fetch(`${base}/intake/sessions?limit=5&offset=0`).then(r => r.json())
    expect(list.total).toBe(1)
    expect(list.sessions[0]?.title).toBe('Add rate limiting')
    expect(list.sessions[0]?.items).toBeUndefined()
  })

  it('renames an existing conversation without touching its transcript or letting autosaves rename it back', async () => {
    const base = await start()
    const id = 'inv-rename'
    const url = `${base}/intake/sessions/${id}`
    const items = [{ kind: 'message', id: '1', role: 'user', text: 'Add rate limiting' }]
    const write = (method: string, body: unknown) => fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    expect((await write('PATCH', { title: 'Not started' })).status).toBe(404)
    expect((await write('PUT', { items, title: 'Add rate limiting' })).status).toBe(200)
    const worklist = async () => {
      const response = await fetch(`${base}/worklist`)
      return response.json()
    }
    expect(JSON.stringify(await worklist())).toContain('Add rate limiting')

    for (const title of ['   ', 'x'.repeat(161), 42]) {
      expect((await write('PATCH', { title })).status).toBe(400)
    }
    const renamed = await write('PATCH', { title: '  API throttling rollout  ' })
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toEqual({ title: 'API throttling rollout', updatedAt: expect.any(String) })
    expect(JSON.stringify(await worklist())).toContain('API throttling rollout')

    recordIntakeTurn(id, { user: 'Add rate limiting', assistant: 'Done.', evidence: [], usage })
    await persistLiveIntakeSession(backend, id)
    expect((await write('PUT', { items, title: 'generated-service-name' })).status).toBe(200)

    resetIntakeSessionsForTests()
    expect(await fetch(url).then(r => r.json())).toMatchObject({
      title: 'API throttling rollout',
      customTitle: 'API throttling rollout',
      items,
      turns: [{ user: 'Add rate limiting', assistant: 'Done.' }],
    })
    const list = await fetch(`${base}/intake/sessions`).then(r => r.json())
    expect(list.sessions[0]?.title).toBe('API throttling rollout')
  })

  it('puts findings and preserves them when a later PUT omits the field', async () => {
    const base = await start()
    const id = 'inv-findings-1'
    const put = await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'card', id: 'c1', card: { type: 'findings', data: { markdown: '## Decode path', state: 'current' } } }],
        title: 'Decode path',
        findings: '## Decode path\nThe handler is stateless.',
        readiness: { state: 'ready', openQuestions: [], note: 'clear' },
      }),
    })
    const putBody = await put.json() as { persisted: boolean; session: { findings: string | null } }
    expect(putBody.persisted).toBe(true)
    expect(putBody.session.findings).toBe('## Decode path\nThe handler is stateless.')

    const later = await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'message', id: '1', role: 'user', text: 'ok' }],
        title: 'Decode path',
      }),
    })
    const laterBody = await later.json() as { session: { findings: string | null } }
    expect(laterBody.session.findings).toBe('## Decode path\nThe handler is stateless.')

    const loaded = await fetch(`${base}/intake/sessions/${id}`).then(r => r.json()) as { findings: string | null }
    expect(loaded.findings).toBe('## Decode path\nThe handler is stateless.')
  })

  it('deletes both the map and the row', async () => {
    const base = await start()
    const id = 'inv-del'
    await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'message', id: '1', role: 'user', text: 'hello' }],
        title: 'hello',
      }),
    })
    const del = await fetch(`${base}/intake/sessions/${id}`, { method: 'DELETE' })
    expect(await del.json()).toMatchObject({ deleted: true })
    expect(await fetch(`${base}/intake/sessions/${id}`).then(r => r.status)).toBe(404)
    expect(peekIntakeSession(id)).toBeUndefined()
  })

  it('accepts a snapshot larger than Express\'s 100kb default', async () => {
    const base = await start()
    const id = 'inv-large-1'
    const items = [{
      kind: 'message',
      id: '1',
      role: 'user',
      text: 'x'.repeat(120_000),
    }]
    const put = await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, title: 'large' }),
    })
    expect(put.status).toBe(200)
    const body = await put.json() as { persisted: boolean; session: { items: Array<{ text: string }> } }
    expect(body.persisted).toBe(true)
    expect(body.session.items[0]?.text).toHaveLength(120_000)
  })

  it('rejects a bad allow rule and an unknown permission reply', async () => {
    const base = await start()
    const bad = await fetch(`${base}/intake/sessions/s1/tool-access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allow: ['not a rule'] }),
    })
    expect(bad.status).toBe(400)

    const missing = await fetch(`${base}/intake/sessions/s1/permissions/nope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'once' }),
    })
    expect(missing.status).toBe(404)
  })

  it('returns pending permission prompts with the session', async () => {
    const base = await start()
    const id = 'inv-perm-1'
    const put = await fetch(`${base}/intake/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'message', id: '1', role: 'user', text: 'hello' }],
        title: 'hello',
      }),
    })
    expect(put.status).toBe(200)

    const access = resolveToolAccess(undefined, { defaults: {}, allow: [], deny: [] }, [])
    access.capabilities = { ...access.capabilities, shell: 'ask' }
    const broker = createIntakePermissionBroker({
      sessionId: id,
      workRoot: '/tmp',
      attachedMcpIds: new Set(),
      emit: () => {},
      signal: new AbortController().signal,
      getAccess: () => access,
      updateSessionAccess: () => {},
    })
    const pending = broker.gate('shell', { command: 'ls' })
    const loaded = await fetch(`${base}/intake/sessions/${id}`).then(r => r.json()) as {
      pendingPermissions: Array<{ requestId: string }>
    }
    expect(loaded.pendingPermissions).toHaveLength(1)
    const requestId = loaded.pendingPermissions[0]!.requestId
    expect(resolveIntakePermission(id, requestId, { decision: 'once' }).ok).toBe(true)
    await expect(pending).resolves.toEqual({ allow: true })
    broker.dispose('done')
  })

  it('opens only paths it can vouch for, and never outside local mode', async () => {
    const base = await start()
    const open = (url: string, body: unknown) =>
      fetch(`${url}/intake/sessions/s1/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await open(base, { path: '/' })).status).toBe(403)
    expect((await open(base, {})).status).toBe(400)

    const hybrid = createRunnerServer({ port: 0, dispatcher: {} as never, stateBackend: backend, logger: silentLogger, mode: 'hybrid' })
    if (!hybrid.listening) await new Promise<void>(resolve => hybrid.once('listening', () => resolve()))
    closeFns.push(() => new Promise<void>(resolve => hybrid.close(() => resolve())))
    const hybridBase = `http://127.0.0.1:${(hybrid.address() as AddressInfo).port}`
    expect((await open(hybridBase, { path: os.homedir() })).status).toBe(403)
  })

  it('still recognises a scratch directory the runner made before it restarted', () => {
    const orphan = fs.mkdtempSync(path.join(os.tmpdir(), 'coro-plan-'))
    try {
      resetIntakeSessionsForTests()
      expect(listIntakeWorkRoots()).toContain(orphan)
    } finally {
      fs.rmSync(orphan, { recursive: true, force: true })
    }
  })
})
