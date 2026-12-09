import {
  INVESTIGATION_LIST_DEFAULT_LIMIT,
  INVESTIGATION_LIST_MAX_LIMIT,
  type Investigation,
  type InvestigationListQuery,
  type InvestigationPatch,
  type InvestigationStatus,
  type InvestigationSummary,
  type InvestigationTurn,
} from '@coro-ai/cloud-protocol'

export const INVESTIGATION_TITLE_MAX = 40

export function clampInvestigationListQuery(
  query?: Partial<InvestigationListQuery>,
): InvestigationListQuery {
  const rawLimit = query?.limit ?? INVESTIGATION_LIST_DEFAULT_LIMIT
  const rawOffset = query?.offset ?? 0
  return {
    limit: Math.min(
      INVESTIGATION_LIST_MAX_LIMIT,
      Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : INVESTIGATION_LIST_DEFAULT_LIMIT),
    ),
    offset: Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0),
  }
}

export function truncateInvestigationTitle(
  text: string,
  max = INVESTIGATION_TITLE_MAX,
): string {
  const trimmed = text.trim().replace(/\s+/g, ' ')
  if (!trimmed) return 'Draft'
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

export function titleFromTurns(turns: InvestigationTurn[]): string {
  const first = turns.find(turn => turn.user.trim())
  return first ? truncateInvestigationTitle(first.user) : 'Draft'
}

function itemsHaveProgress(items: unknown[]): boolean {
  return items.some(item => {
    if (!item || typeof item !== 'object') return false
    const rec = item as Record<string, unknown>
    if (rec.kind === 'message' && rec.role === 'user') return true
    return rec.kind === 'card'
  })
}

/** Empty greeting-only chats must never be inserted. */
export function investigationIsPersistable(record: Investigation): boolean {
  if (record.turns.length > 0) return true
  if (record.status === 'dispatched') return true
  return itemsHaveProgress(record.items)
}

export function toInvestigationSummary(record: Investigation): InvestigationSummary {
  return {
    id: record.id,
    title: record.title,
    status: record.status,
    readiness: record.readiness,
    turnCount: record.turnCount,
    ...(record.dispatchedJobId ? { dispatchedJobId: record.dispatchedJobId } : {}),
    ...(record.reviewIds?.length ? { reviewIds: record.reviewIds } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function hasOwn<K extends string>(obj: object, key: K): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/**
 * Dispatch is not undone by carrying on the conversation. Asking a follow-up
 * question about a shipped run persists the snapshot with the dashboard's
 * default `active`, which would take the run badge off the Recents row and
 * lose the record's own memory of having dispatched. Only an explicit
 * `closed` moves a dispatched investigation on.
 */
function resolveStatus(
  existing: InvestigationStatus | undefined,
  patch: InvestigationStatus | undefined,
): InvestigationStatus {
  const next = patch ?? existing ?? 'active'
  if (existing === 'dispatched' && next === 'active') return 'dispatched'
  return next
}

/**
 * Merge a patch onto an existing row. Stream turns must not wipe the UI
 * transcript, and a dashboard PUT must not wipe runner turns / resume state.
 * `null` on `executorSession` / `executorId` / `dispatchedJobId` clears.
 * `reviewIds` and `dispatchedJobIds` only ever grow.
 */
export function mergeInvestigation(
  existing: Investigation | null,
  patch: InvestigationPatch,
  now: string,
): Investigation {
  // A rename must not recreate a conversation deleted while the request was in flight.
  if (patch.customTitle !== undefined && !existing) throw new Error('Conversation not found')
  const turns = patch.turns ?? existing?.turns ?? []
  const customTitle = patch.customTitle ?? existing?.customTitle
  const title = customTitle
    ?? patch.title
    ?? existing?.title
    ?? titleFromTurns(turns)

  let executorSession = existing?.executorSession
  if (hasOwn(patch, 'executorSession')) {
    executorSession = patch.executorSession ?? undefined
  }

  let executorId = existing?.executorId
  if (hasOwn(patch, 'executorId')) {
    executorId = patch.executorId ?? undefined
  }

  let dispatchedJobId = existing?.dispatchedJobId
  if (hasOwn(patch, 'dispatchedJobId')) {
    dispatchedJobId = patch.dispatchedJobId ?? undefined
  }

  // A link to a started review is never dropped by a later snapshot that
  // happens not to carry it.
  const reviewIds = [...new Set([...(existing?.reviewIds ?? []), ...(patch.reviewIds ?? [])])]
  const dispatchedJobIds = [...new Set([
    ...(existing?.dispatchedJobIds ?? []),
    ...(existing?.dispatchedJobId ? [existing.dispatchedJobId] : []),
    ...(patch.dispatchedJobIds ?? []),
    ...(patch.dispatchedJobId ? [patch.dispatchedJobId] : []),
  ])]

  const readiness = hasOwn(patch, 'readiness')
    ? (patch.readiness ?? null)
    : (existing?.readiness ?? null)

  const findings = hasOwn(patch, 'findings')
    ? (patch.findings ?? null)
    : (existing?.findings ?? null)

  const merged: Investigation = {
    id: patch.id,
    title: title.trim() ? title : 'Draft',
    ...(customTitle ? { customTitle } : {}),
    status: resolveStatus(existing?.status, patch.status),
    items: patch.items ?? existing?.items ?? [],
    turns,
    ...(executorSession ? { executorSession } : {}),
    ...(executorId ? { executorId } : {}),
    modelChoice: patch.modelChoice ?? existing?.modelChoice ?? { provider: '', model: '' },
    readiness,
    findings,
    turnCount: patch.turnCount ?? existing?.turnCount ?? turns.length,
    tokens: patch.tokens ?? existing?.tokens ?? 0,
    contextUsed: patch.contextUsed ?? existing?.contextUsed ?? 0,
    ...(dispatchedJobId ? { dispatchedJobId } : {}),
    ...(dispatchedJobIds.length ? { dispatchedJobIds } : {}),
    ...(reviewIds.length ? { reviewIds } : {}),
    ...((patch.toolAccess ?? existing?.toolAccess)
      ? { toolAccess: patch.toolAccess ?? existing!.toolAccess }
      : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }

  if (existing && investigationUnchanged(existing, merged)) {
    merged.updatedAt = existing.updatedAt
  }
  return merged
}

function investigationUnchanged(existing: Investigation, next: Investigation): boolean {
  return (
    existing.title === next.title
    && existing.customTitle === next.customTitle
    && existing.status === next.status
    && existing.turnCount === next.turnCount
    && existing.tokens === next.tokens
    && existing.contextUsed === next.contextUsed
    && (existing.dispatchedJobId ?? null) === (next.dispatchedJobId ?? null)
    && (existing.reviewIds ?? []).join(',') === (next.reviewIds ?? []).join(',')
    && (existing.dispatchedJobIds ?? []).join(',') === (next.dispatchedJobIds ?? []).join(',')
    && (existing.findings ?? null) === (next.findings ?? null)
    && JSON.stringify(existing.items) === JSON.stringify(next.items)
    && JSON.stringify(existing.turns) === JSON.stringify(next.turns)
    && JSON.stringify(existing.readiness) === JSON.stringify(next.readiness)
    && JSON.stringify(existing.modelChoice) === JSON.stringify(next.modelChoice)
    && JSON.stringify(existing.toolAccess ?? null) === JSON.stringify(next.toolAccess ?? null)
  )
}
