/**
 * Host half of the session-del bundle.
 *
 * DSH has no delete verb for a Session, so this plugin removes one the only way
 * that keeps every durable invariant: it detaches the Session from its Workspace,
 * drops its archive bookkeeping through `workspaceRegistry`, and moves the
 * Session log directory plus its projection cache into a restorable trash.
 *
 * The browser half reaches these operations over one same-origin JSON route
 * registered on `ctx.webServer`, so the route lives exactly as long as this
 * plugin row. Nothing here touches project source files.
 */

import { cp, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** Same-origin JSON endpoint the Client half calls. */
const ROUTE_PATH = '/dsh-session-del/rpc'
/** Subdirectory of `<home>/trash` this plugin owns. */
const TRASH_KEY = 'session-del'
/** Scratch directories the Harness creates under the OS temp directory. */
const TEMP_PREFIX = /^dsh-(?:spill|workspace-changes|subprocess)-/
/** Scratch data younger than this stays untouched: a live process may hold it. */
const TEMP_AGE_MS = 6 * 60 * 60 * 1000
/** Largest accepted request body. */
const MAX_BODY_BYTES = 1 << 20
/** Upper bound on descendant traversal, so a corrupt lineage cannot spin. */
const MAX_DESCENDANTS = 2000
/** A lock older than this is presumed abandoned even if its pid was reused. */
const LOCK_STALE_MS = 2 * 60 * 60 * 1000
/** How long one request waits for another process's cleanup operation. */
const LOCK_WAIT_MS = 15_000
const LOCK_POLL_MS = 75

const SESSION_ID = /^session-[0-9a-z-]+$/i
const BATCH_ID = /^[0-9A-Za-z-]+$/
const WORKSPACE_ID = /^[0-9A-Za-z._:-]+$/
const MANIFEST_VERSION = 2

export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry']

/** Register the JSON route for the lifetime of this plugin row. */
export function apply(ctx) {
  const runtime = createRuntime(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: (req, res) => runtime.handle(req, res),
  }))
}

function createRuntime(ctx) {
  let queue = Promise.resolve()

  /** Every request touches shared state; serialize them in this process too. */
  function serialize(task) {
    const next = queue.then(() => task())
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  async function handle(req, res) {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (type !== 'application/json') {
        sendJson(res, 415, { ok: false, error: 'Expected a JSON request body.' })
        return
      }
      if (req.headers['x-dsh-cleanup'] !== '1' || !isSameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: 'This endpoint only accepts the Harness web page.' })
        return
      }
      const body = await readJsonBody(req)
      const action = typeof body?.action === 'string' ? body.action : ''
      const payload = body?.payload ?? {}
      const value = await serialize(() => withFileLock(ctx, () => dispatch(action, payload)))
      sendJson(res, 200, { ok: true, value })
    } catch (error) {
      try {
        sendJson(res, 200, { ok: false, error: messageOf(error), code: error?.code })
      } catch {
        res.destroy()
      }
    }
  }

  async function dispatch(action, payload) {
    switch (action) {
      case 'state':
        return state()
      case 'deleteSessions':
        return deleteSessions(payload)
      case 'restore':
        return restore(payload)
      case 'emptyTrash':
        return emptyTrash()
      case 'purgeTemp':
        return purgeTemp(payload)
      case 'replayRemovals':
        return replayRemovals()
      case 'announceRemoved':
        return announceRemovedList()
      default:
        throw new Error(`Unknown action ${JSON.stringify(action)}`)
    }
  }

  /** Sessions this process removed; trash manifests outlive a reload, this set does not. */
  const retired = new Set()

  async function replayRemovals() {
    const ids = await retiredSessionIds()
    let announced = 0
    for (const id of ids) if (announceRemoved(id)) announced += 1
    return { announced }
  }

  /** Tell the browser to drop one Session row. */
  function announceRemoved(id) {
    try {
      ctx.emit('api-session/removed', id)
      return true
    } catch {
      return false
    }
  }

  /**
   * Hide leftovers the Host itself re-verifies. The browser cannot name an
   * arbitrary healthy Session to suppress.
   */
  async function announceRemovedList() {
    const leftovers = await leftoverSessions()
    let announced = 0
    for (const row of leftovers) {
      retired.add(row.id)
      if (announceRemoved(row.id)) announced += 1
    }
    return { announced }
  }

  /** Live Sessions whose log really is gone from both persistence and disk. */
  async function leftoverSessions() {
    const leftovers = []
    let persisted
    try {
      persisted = new Set((await ctx.sessionPersistence.list()).map(snapshot => snapshot?.header?.id))
    } catch {
      return leftovers
    }
    let live = []
    try {
      live = ctx.get('sessions')?.list?.() ?? []
    } catch {
      return leftovers
    }
    let running
    try {
      running = await liveSessionIds(ctx)
    } catch {
      // Without a reliable running check, never risk hiding a live Session.
      return leftovers
    }
    const roots = await resolveRoots(ctx)
    for (const session of live) {
      const id = session?.id
      if (!isSessionId(id) || persisted.has(id) || retired.has(id) || running.has(id)) continue
      const events = typeof session?.seq === 'number' ? session.seq : 0
      if (events <= 0) continue
      if (await findSessionDir(ctx, roots, id) !== undefined) continue
      const createdAt = session?.header?.createdAt
      leftovers.push({ id, createdAt: typeof createdAt === 'number' ? createdAt : undefined })
    }
    return leftovers
  }

  /** Session ids whose committed logs sit in the trash. */
  async function retiredSessionIds() {
    const roots = await resolveRoots(ctx)
    const ids = new Set()
    let batches = []
    try {
      batches = await readdir(roots.trashRoot, { withFileTypes: true })
    } catch {
      batches = []
    }
    for (const batch of batches) {
      if (!batch.isDirectory()) continue
      const manifest = await readManifest(join(roots.trashRoot, batch.name, 'manifest.json'))
      if (manifest === undefined) continue
      try {
        validateManifest(manifest, batch.name)
      } catch {
        continue
      }
      if (manifest.phase !== undefined && manifest.phase !== 'ready' && manifest.phase !== 'partial') continue
      for (const entry of Array.isArray(manifest.entries) ? manifest.entries : []) {
        if (isSessionId(entry?.sessionId)) ids.add(entry.sessionId)
      }
    }
    // `retired` also remembers ids whose files were already gone. Re-check the
    // disk before replaying them so a recreated log is never hidden.
    for (const id of [...retired]) {
      if (ids.has(id)) continue
      if (await findSessionDir(ctx, roots, id) === undefined) ids.add(id)
      else retired.delete(id)
    }
    return ids
  }

  async function state() {
    const roots = await resolveRoots(ctx)
    const [archived, trash, temp, leftovers] = await Promise.all([
      listArchived(ctx, roots),
      listTrash(roots.trashRoot),
      scanTemp(),
      leftoverSessions(),
    ])
    return {
      roots: { home: roots.home, sessions: roots.sessionsRoot, trash: roots.trashRoot, temp: tmpdir() },
      archived,
      trash,
      temp,
      tempAgeHours: Math.round(TEMP_AGE_MS / 3_600_000),
      leftovers,
    }
  }

  /** Delete archived Sessions and their subagent descendants restorably. */
  async function deleteSessions(payload) {
    const requested = Array.isArray(payload?.ids) ? [...new Set(payload.ids.filter(isSessionId))] : []
    if (requested.length === 0) throw codedError('no-selection', 'Select at least one Session to delete.')

    const roots = await resolveRoots(ctx)
    const archivedIds = await archivedSessionIds(ctx)
    const archived = new Set(archivedIds)
    const skipped = []
    const rootIds = []
    for (const id of requested) {
      if (!archived.has(id)) {
        skipped.push({ id, code: 'not-archived', reason: 'This Session is not archived, so it stays.' })
        continue
      }
      rootIds.push(id)
    }
    if (rootIds.length === 0) return { deleted: [], cleaned: [], skipped, warnings: [] }

    const snapshots = await listSnapshots(ctx)
    const children = new Map()
    for (const snapshot of snapshots) {
      const parent = snapshot?.header?.parentSession
      if (typeof parent !== 'string' || !isSessionId(snapshot?.header?.id)) continue
      const list = children.get(parent) ?? []
      list.push(snapshot.header.id)
      children.set(parent, list)
    }

    // Re-read the authoritative archive set before expanding each family. A
    // descendant is cascaded only while it is itself archived; an unarchived
    // descendant and its subtree stay untouched and are reported as skipped.
    const archivedNow = new Set(await archivedSessionIds(ctx))
    const live = await liveSessionIds(ctx)
    const skippedKeys = new Set(skipped.map(item => `${item.code}:${item.id}`))
    const addSkipped = (id, code, reason) => {
      const key = `${code}:${id}`
      if (skippedKeys.has(key)) return
      skippedKeys.add(key)
      skipped.push({ id, code, reason })
    }

    const targetOrder = []
    const targetSet = new Set()
    for (const root of rootIds) {
      if (targetSet.has(root)) continue
      const family = []
      const familySeen = new Set([root])
      const pending = [root]
      let limited = false
      while (pending.length > 0) {
        const current = pending.shift()
        if (!archivedNow.has(current)) {
          addSkipped(current, 'not-archived', 'This Session is not archived, so it stays.')
          continue
        }
        if (live.has(current)) {
          addSkipped(current, 'running', 'This Session is running; stop it first.')
          continue
        }
        if (family.length >= MAX_DESCENDANTS) {
          limited = true
          break
        }
        family.push(current)
        for (const child of children.get(current) ?? []) {
          if (familySeen.has(child)) continue
          familySeen.add(child)
          pending.push(child)
        }
      }
      if (limited) {
        addSkipped(
          root, 'descendant-limit',
          `Descendant chain exceeded the safety limit (${MAX_DESCENDANTS}) and was not processed.`,
        )
        continue
      }
      for (const id of family) {
        if (targetSet.has(id)) continue
        targetSet.add(id)
        targetOrder.push(id)
      }
    }
    if (targetOrder.length === 0) return { deleted: [], cleaned: [], skipped, warnings: [] }

    const candidates = []
    for (const id of targetOrder) {
      if (!archivedNow.has(id)) {
        addSkipped(id, 'not-archived', 'This Session is not archived, so it stays.')
        continue
      }
      if (live.has(id)) {
        addSkipped(id, 'running', 'This Session is running; stop it first.')
        continue
      }
      candidates.push(id)
    }
    if (candidates.length === 0) return { deleted: [], cleaned: [], skipped, warnings: [] }

    const batchId = await uniqueBatchId(roots.trashRoot)
    const batchDir = join(roots.trashRoot, batchId)
    const readyEntries = []
    const cleanedIds = []
    for (const id of candidates) {
      if (!archivedNow.has(id)) {
        addSkipped(id, 'not-archived', 'This Session is not archived, so it stays.')
        continue
      }
      const sessionDir = await findSessionDir(ctx, roots, id)
      const cachePath = join(roots.home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
      const cacheExists = await pathInfo(cachePath) !== undefined
      if (sessionDir === undefined && !cacheExists) {
        cleanedIds.push({ id, wasArchived: archivedNow.has(id) })
        continue
      }
      const memberships = membershipsFor(ctx, id)
      const primary = memberships[0]
      const entry = {
        sessionId: id,
        workspaceId: primary?.workspaceId,
        siblingId: primary?.siblingId,
        memberships,
        wasArchived: archivedNow.has(id),
        sessionDir,
        sessionTrash: sessionDir === undefined ? undefined : join(batchDir, 'sessions', id),
        cachePath: cacheExists ? cachePath : undefined,
        cacheTrash: cacheExists ? join(batchDir, 'projcache', `${id}.json`) : undefined,
        bytes: sessionDir === undefined ? 0 : (await measure(sessionDir)).bytes,
      }
      entry.bytes += cacheExists ? ((await pathInfo(cachePath))?.size ?? 0) : 0
      readyEntries.push(entry)
    }

    const deleted = []
    const cleaned = []
    const warnings = []
    let usedBatchId

    if (readyEntries.length > 0) {
      usedBatchId = batchId
      const manifestPath = join(batchDir, 'manifest.json')
      const manifest = {
        version: MANIFEST_VERSION, kind: 'sessions', batchId,
        createdAt: new Date().toISOString(), phase: 'deleting', entries: readyEntries,
      }
      // The journal exists before the first detach or move, so a crash cannot
      // leave moved files without a restorable record.
      await mkdir(batchDir, { recursive: true })
      await writeJsonAtomic(manifestPath, manifest)
      const touched = []
      try {
        for (const entry of readyEntries) {
          const liveNow = await liveSessionIds(ctx)
          if (liveNow.has(entry.sessionId)) {
            throw codedError('running', `Session ${entry.sessionId} started running; nothing was deleted.`)
          }
          const currentArchived = new Set(await archivedSessionIds(ctx))
          if (!currentArchived.has(entry.sessionId)) {
            throw codedError('not-archived', `Session ${entry.sessionId} is no longer archived; nothing was deleted.`)
          }
          touched.push(entry)
          await detachMemberships(ctx, entry.sessionId, entry.memberships)
          if (entry.sessionDir !== undefined) await movePath(entry.sessionDir, entry.sessionTrash)
          if (entry.cachePath !== undefined) await movePath(entry.cachePath, entry.cacheTrash)
          const reason = await unarchive(ctx, entry.sessionId)
          if (reason !== undefined) throw codedError('archive-record', reason)
        }
        manifest.phase = 'ready'
        manifest.completedAt = new Date().toISOString()
        try {
          await writeJsonAtomic(manifestPath, manifest)
        } catch (error) {
          warnings.push({ id: batchId, code: 'manifest-finalize', reason: messageOf(error) })
        }
        for (const entry of readyEntries) {
          deleted.push({
            id: entry.sessionId,
            bytes: entry.bytes,
            log: entry.sessionDir !== undefined,
            cache: entry.cachePath !== undefined,
          })
          retired.add(entry.sessionId)
          announceRemoved(entry.sessionId)
        }
      } catch (error) {
        // Put every touched Session back before reporting the failure.
        const rollbackFailures = []
        for (const entry of [...touched].reverse()) {
          const rolled = await restoreSessionEntry(ctx, roots, batchDir, entry)
          if (!rolled.restored) {
            rollbackFailures.push({ id: entry.sessionId, reason: rolled.reason })
            continue
          }
          const unresolved = rolled.warnings.filter(warning => warning.code !== undefined)
          if (unresolved.length > 0) {
            rollbackFailures.push({
              id: entry.sessionId,
              reason: unresolved.map(warning => warning.reason).join('; '),
            })
          }
        }
        if (rollbackFailures.length === 0) {
          try {
            await rm(batchDir, { recursive: true, force: true })
          } catch (cleanupError) {
            warnings.push({ id: batchId, code: 'rollback-cleanup', reason: messageOf(cleanupError) })
          }
          if (error?.coded === true) throw error
          throw codedError('delete-failed', `The deletion failed and was rolled back: ${messageOf(error)}`)
        }
        manifest.phase = 'rollback-failed'
        try {
          await writeJsonAtomic(manifestPath, manifest)
        } catch {
          // The pre-move manifest is already on disk and remains restorable.
        }
        const detail = rollbackFailures.map(item => `${item.id}: ${item.reason}`).join('; ')
        throw codedError(
          'rollback-incomplete',
          `Deletion failed (${messageOf(error)}) and rollback was incomplete: ${detail}. Restore the batch from Trash.`,
        )
      }
    }

    // Rows whose files are already gone only need their registrations cleared.
    for (const item of cleanedIds) {
      const id = item.id
      const liveNow = await liveSessionIds(ctx)
      if (liveNow.has(id)) {
        skipped.push({ id, code: 'running', reason: 'This Session is running; stop it first.' })
        continue
      }
      if (!(await archivedSessionIds(ctx)).includes(id)) {
        skipped.push({ id, code: 'not-archived', reason: 'This Session is not archived, so it stays.' })
        continue
      }
      let memberships = []
      try {
        memberships = membershipsFor(ctx, id)
        await detachMemberships(ctx, id, memberships)
        const reason = await unarchive(ctx, id)
        if (reason !== undefined) throw codedError('archive-record', reason)
        cleaned.push(id)
        retired.add(id)
        announceRemoved(id)
      } catch (error) {
        const rollbackWarnings = await restoreIdentity(ctx, {
          sessionId: id, memberships, wasArchived: item.wasArchived,
        })
        warnings.push(...rollbackWarnings)
        if (rollbackWarnings.some(warning => warning.code !== undefined)) {
          skipped.push({ id, code: 'rollback-incomplete', reason: messageOf(error) })
        } else {
          skipped.push({
            id,
            code: error?.coded === true ? error.code : 'delete-failed',
            reason: messageOf(error),
          })
        }
      }
    }

    return {
      batchId: deleted.length > 0 ? usedBatchId : undefined,
      deleted, cleaned, skipped, warnings,
    }
  }
  /** Put one trash batch back where it came from; failed items stay in trash. */
  async function restore(payload) {
    const batchId = typeof payload?.batchId === 'string' ? payload.batchId : ''
    if (!BATCH_ID.test(batchId)) throw codedError('invalid-batch', 'That trash batch id is not valid.')
    const roots = await resolveRoots(ctx)
    const batchDir = join(roots.trashRoot, batchId)
    const manifestPath = join(batchDir, 'manifest.json')
    let manifest
    try {
      manifest = await readManifest(manifestPath)
      validateManifest(manifest, batchId)
    } catch (error) {
      throw codedError('invalid-manifest', `The trash manifest cannot be read: ${messageOf(error)}`)
    }

    const restored = []
    const failed = []
    const warnings = []
    const remainingEntries = []
    const remainingTemp = []
    const rawEntries = Array.isArray(manifest.entries) ? manifest.entries : []
    for (const raw of rawEntries) {
      let entry
      try {
        entry = normalizeSessionEntry(raw, roots, batchDir)
      } catch (error) {
        failed.push({
          id: typeof raw?.sessionId === 'string' ? raw.sessionId : 'unknown',
          code: 'invalid-entry', reason: messageOf(error),
        })
        remainingEntries.push(raw)
        continue
      }
      const result = await restoreSessionEntry(ctx, roots, batchDir, entry)
      if (!result.restored) {
        failed.push({ id: entry.sessionId, code: result.code, reason: result.reason })
        remainingEntries.push(raw)
        continue
      }
      restored.push(entry.sessionId)
      retired.delete(entry.sessionId)
      warnings.push(...result.warnings)
    }

    const rawTemp = Array.isArray(manifest.temp) ? manifest.temp : []
    for (const raw of rawTemp) {
      let entry
      try {
        entry = normalizeTempEntry(raw, batchDir)
      } catch (error) {
        failed.push({
          id: typeof raw?.name === 'string' ? raw.name : 'unknown',
          code: 'invalid-entry', reason: messageOf(error),
        })
        remainingTemp.push(raw)
        continue
      }
      const result = await restoreTempEntry(entry)
      if (!result.restored) {
        failed.push({ id: entry.name, code: result.code, reason: result.reason })
        remainingTemp.push(raw)
        continue
      }
      restored.push(entry.name)
    }

    if (remainingEntries.length === 0 && remainingTemp.length === 0) {
      try {
        await rm(batchDir, { recursive: true, force: true })
      } catch (error) {
        warnings.push({ id: batchId, code: 'trash-cleanup', reason: messageOf(error) })
        // Do not leave restored ids in a manifest that replayRemovals would
        // announce back to the browser.
        try {
          await writeJsonAtomic(manifestPath, {
            ...manifest, version: MANIFEST_VERSION, phase: 'restored', entries: [], temp: [],
          })
        } catch {
          // The failure is already reported through warnings.
        }
      }
    } else {
      const next = {
        ...manifest, version: MANIFEST_VERSION, phase: 'partial',
        entries: remainingEntries, temp: remainingTemp,
      }
      try {
        await writeJsonAtomic(manifestPath, next)
      } catch (error) {
        warnings.push({ id: batchId, code: 'manifest-update', reason: messageOf(error) })
      }
    }

    return {
      batchId, restored, failed, warnings,
      retained: remainingEntries.length + remainingTemp.length,
    }
  }

  /** Restore one validated Session entry; file failures leave it for retry. */
  async function restoreSessionEntry(ctx, roots, batchDir, entry) {
    try {
      if (entry.sessionDir !== undefined) {
        const from = entry.sessionTrash
        const to = entry.sessionDir
        const [fromInfo, toInfo] = await Promise.all([pathInfo(from), pathInfo(to)])
        if (fromInfo !== undefined) {
          if (toInfo !== undefined) {
            throw codedError('restore-conflict', `both the trash copy and the original directory exist for ${entry.sessionId}`)
          }
          await movePath(from, to)
        } else if (toInfo === undefined) {
          throw codedError('restore-missing', `the Session log is missing from both trash and its original path for ${entry.sessionId}`)
        }
      }
      if (entry.cachePath !== undefined) {
        const from = entry.cacheTrash
        const to = entry.cachePath
        const [fromInfo, toInfo] = await Promise.all([pathInfo(from), pathInfo(to)])
        if (fromInfo !== undefined) {
          if (toInfo !== undefined) {
            throw codedError('restore-conflict', `both the trash cache and the original cache exist for ${entry.sessionId}`)
          }
          await movePath(from, to)
        } else if (toInfo === undefined) {
          throw codedError('restore-missing', `the projection cache is missing from both trash and its original path for ${entry.sessionId}`)
        }
      }
      const warnings = await restoreIdentity(ctx, entry)
      return { restored: true, warnings }
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('restore-')
        ? error.code
        : (typeof error?.code === 'string' ? error.code : 'restore-failed')
      return { restored: false, code, reason: messageOf(error), warnings: [] }
    }
  }

  /** Re-attach a restored Session and recover its archive flag and position. */
  async function restoreIdentity(ctx, entry) {
    const id = entry.sessionId
    const warnings = []
    const seen = new Set()
    const memberships = Array.isArray(entry.memberships) && entry.memberships.length > 0
      ? entry.memberships
      : (isWorkspaceId(entry.workspaceId)
        ? [{ workspaceId: entry.workspaceId, siblingId: entry.siblingId }]
        : [])
    for (const membership of memberships) {
      if (!isWorkspaceId(membership?.workspaceId) || seen.has(membership.workspaceId)) continue
      seen.add(membership.workspaceId)
      let workspace
      try {
        workspace = ctx.workspaceRegistry.get(membership.workspaceId)
      } catch {
        workspace = undefined
      }
      if (workspace === undefined) {
        warnings.push({ id, code: 'workspace-missing', reason: 'The original Workspace no longer exists.' })
        continue
      }
      let attached = false
      try {
        attached = workspace.sessionIds.includes(id)
      } catch {
        attached = false
      }
      if (!attached) {
        try {
          await workspace.attachSession(id)
        } catch (error) {
          warnings.push({ id, code: 'reattach', reason: messageOf(error) })
          continue
        }
      }
      try {
        await workspace.insertSessionBefore(id, membership.siblingId)
      } catch (error) {
        if (membership.siblingId !== undefined) {
          try {
            await workspace.insertSessionBefore(id, undefined)
            warnings.push({ id, code: 'position-lost', reason: 'The Session was appended because its old anchor is gone.' })
          } catch (appendError) {
            warnings.push({ id, code: 'position', reason: messageOf(appendError) })
          }
        } else {
          warnings.push({ id, code: 'position', reason: messageOf(error) })
        }
      }
    }
    if (entry.wasArchived === true) {
      try {
        await ctx.workspaceRegistry.archiveSession(id)
      } catch (error) {
        warnings.push({ id, code: 'rearchive', reason: messageOf(error) })
      }
    }
    return warnings
  }

  /** Detach from every recorded Workspace; the caller rolls back on error. */
  async function detachMemberships(ctx, id, memberships) {
    for (const membership of memberships ?? []) {
      if (!isWorkspaceId(membership?.workspaceId)) continue
      const workspace = ctx.workspaceRegistry.get(membership.workspaceId)
      if (workspace === undefined) continue
      let owns = false
      try {
        owns = workspace.sessionIds.includes(id)
      } catch {
        owns = false
      }
      if (!owns) continue
      await workspace.detachSession(id)
    }
  }

  /** Restore one validated temporary directory; failures keep it in trash. */
  async function restoreTempEntry(entry) {
    try {
      const [fromInfo, toInfo] = await Promise.all([pathInfo(entry.to), pathInfo(entry.from)])
      if (fromInfo !== undefined) {
        if (toInfo !== undefined) {
          throw codedError('restore-conflict', `both the trash copy and the original directory exist for ${entry.name}`)
        }
        await movePath(entry.to, entry.from)
      } else if (toInfo === undefined) {
        throw codedError('restore-missing', `the scratch directory is missing from both trash and its original path for ${entry.name}`)
      }
      return { restored: true }
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('restore-')
        ? error.code
        : (typeof error?.code === 'string' ? error.code : 'restore-failed')
      return { restored: false, code, reason: messageOf(error) }
    }
  }
  /** Delete every trash batch permanently. */
  async function emptyTrash() {
    const roots = await resolveRoots(ctx)
    const batches = await listTrash(roots.trashRoot)
    let bytes = 0
    for (const batch of batches) bytes += batch.bytes
    await rm(roots.trashRoot, { recursive: true, force: true })
    return { batches: batches.length, bytes }
  }

  /** Move selected stale scratch directories into a trash batch. */
  async function purgeTemp(payload) {
    const wanted = Array.isArray(payload?.names) ? payload.names.filter(name => typeof name === 'string') : []
    const available = await scanTemp()
    const selected = available.filter(item => wanted.includes(item.name))
    if (selected.length === 0) return { batchId: undefined, moved: [], warnings: [] }

    const roots = await resolveRoots(ctx)
    const batchId = await uniqueBatchId(roots.trashRoot)
    const batchDir = join(roots.trashRoot, batchId)
    const manifestPath = join(batchDir, 'manifest.json')
    const createdAt = new Date().toISOString()
    const planned = selected.map(item => ({
      name: item.name, from: item.path, to: join(batchDir, 'temp', item.name), bytes: item.bytes,
    }))
    await mkdir(batchDir, { recursive: true })
    await writeJsonAtomic(manifestPath, {
      version: MANIFEST_VERSION, kind: 'temp', batchId, createdAt, phase: 'moving', entries: [], temp: planned,
    })

    const moved = []
    const touched = []
    try {
      for (const item of planned) {
        const check = await staleTempCheck(item.from)
        if (!check.stale) continue
        await movePath(item.from, item.to)
        touched.push(item)
        moved.push({ name: item.name, bytes: item.bytes })
      }
    } catch (error) {
      const rollbackFailures = []
      for (const item of [...touched].reverse()) {
        const result = await restoreTempEntry({ ...item, from: item.from, to: item.to })
        if (!result.restored) rollbackFailures.push({ id: item.name, reason: result.reason })
      }
      if (rollbackFailures.length === 0) {
        try {
          await rm(batchDir, { recursive: true, force: true })
        } catch {
          // The manifest still describes the original locations.
        }
        throw codedError('delete-failed', `The scratch cleanup failed and was rolled back: ${messageOf(error)}`)
      }
      try {
        await writeJsonAtomic(manifestPath, {
          version: MANIFEST_VERSION, kind: 'temp', batchId, createdAt, phase: 'rollback-failed', entries: [], temp: touched,
        })
      } catch {
        // The pre-move manifest remains as a recovery record.
      }
      const detail = rollbackFailures.map(item => `${item.id}: ${item.reason}`).join('; ')
      throw codedError(
        'rollback-incomplete',
        `Scratch cleanup failed (${messageOf(error)}) and rollback was incomplete: ${detail}. Restore the batch from Trash.`,
      )
    }

    const warnings = []
    if (touched.length === 0) {
      try {
        await rm(batchDir, { recursive: true, force: true })
      } catch (error) {
        warnings.push({ id: batchId, code: 'trash-cleanup', reason: messageOf(error) })
      }
      return { batchId: undefined, moved, warnings }
    }
    const ready = {
      version: MANIFEST_VERSION, kind: 'temp', batchId, createdAt, phase: 'ready', entries: [], temp: touched,
    }
    try {
      await writeJsonAtomic(manifestPath, ready)
    } catch (error) {
      warnings.push({ id: batchId, code: 'manifest-finalize', reason: messageOf(error) })
    }
    return { batchId, moved, warnings }
  }

  return { handle }
}

/** Accept requests whose Origin (or legacy Referer) names this same host. */
function isSameOrigin(req) {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (host === '') return false
  let matched = false
  for (const header of ['origin', 'referer']) {
    const value = req.headers[header]
    if (value === undefined) continue
    if (typeof value !== 'string' || value === '' || value === 'null') return false
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
      if (url.host.toLowerCase() !== host) return false
      matched = true
    } catch {
      return false
    }
  }
  return matched
}

/** Serialize destructive work across DSH processes sharing one home. */
async function withFileLock(ctx, task) {
  const roots = await resolveRoots(ctx)
  const lockDir = dirname(roots.trashRoot)
  const lockPath = join(lockDir, `${TRASH_KEY}.lock`)
  await mkdir(lockDir, { recursive: true })
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    let handle
    try {
      handle = await open(lockPath, 'wx')
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), 'utf8')
      await handle.close()
      handle = undefined
      break
    } catch (error) {
      const created = handle !== undefined
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // Ignore a close failure while unwinding the acquisition error.
        }
      }
      if (error?.code !== 'EEXIST') {
        if (created) {
          // A lock created here but not fully written must not block others.
          try {
            await rm(lockPath, { force: true })
          } catch {
            // Leave the original acquisition error intact.
          }
        }
        throw error
      }
      if (await clearStaleLock(lockPath)) continue
      if (Date.now() >= deadline) {
        throw codedError('busy', 'Another cleanup operation is still running. Try again when it finishes.')
      }
      await sleep(LOCK_POLL_MS)
    }
  }
  try {
    return await task()
  } finally {
    try {
      const current = JSON.parse(await readFile(lockPath, 'utf8'))
      if (current?.token === token) await rm(lockPath, { force: true })
    } catch {
      // The lock may already have been cleared as stale.
    }
  }
}

async function clearStaleLock(lockPath) {
  let raw
  let info
  try {
    raw = await readFile(lockPath, 'utf8')
    info = await stat(lockPath)
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  let stale = false
  const pid = Number(parsed?.pid)
  const age = typeof parsed?.startedAt === 'number'
    ? Date.now() - parsed.startedAt
    : Date.now() - info.mtimeMs
  if (Number.isInteger(pid) && pid > 0) {
    stale = !isProcessAlive(pid) || age > LOCK_STALE_MS
  } else {
    stale = Date.now() - info.mtimeMs > 60_000
  }
  if (!stale) return false
  // Move the stale file out of the way atomically before deleting it.
  const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  try {
    await rename(lockPath, stalePath)
    await rm(stalePath, { force: true })
    return true
  } catch {
    return false
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Authoritative archive set from workspaceRegistry. */
async function archivedSessionIds(ctx) {
  let ids
  try {
    ids = ctx.workspaceRegistry.archivedSessionIds
  } catch (error) {
    throw codedError('registry-unavailable', `The Workspace registry is unavailable: ${messageOf(error)}`)
  }
  if (!Array.isArray(ids)) throw codedError('registry-unavailable', 'The Workspace registry returned no archive set.')
  return ids.filter(isSessionId)
}

/** Authoritative Workspace membership and next-sibling anchors for one Session. */
function membershipsFor(ctx, id) {
  let workspaces
  try {
    workspaces = ctx.workspaceRegistry.list()
  } catch (error) {
    throw codedError('registry-unavailable', `The Workspace registry is unavailable: ${messageOf(error)}`)
  }
  const result = []
  for (const workspace of workspaces ?? []) {
    let ids
    try {
      ids = workspace.sessionIds
    } catch {
      continue
    }
    if (!Array.isArray(ids)) continue
    const at = ids.indexOf(id)
    if (at < 0) continue
    result.push({
      workspaceId: workspace.id,
      siblingId: at + 1 < ids.length ? ids[at + 1] : undefined,
    })
  }
  return result
}

/** Sessions with running (or unknown-state) agent work, which must not be removed. */
async function liveSessionIds(ctx) {
  const ids = new Set()
  const agents = ctx.get('agents')
  if (agents === undefined || typeof agents.list !== 'function') return ids
  let list
  try {
    list = agents.list()
  } catch (error) {
    throw codedError('registry-unavailable', `The Agent registry is unavailable: ${messageOf(error)}`)
  }
  for (const agent of list ?? []) {
    const id = agent?.id ?? agent?.sessionId ?? agent?.session?.id
    if (!isSessionId(id)) continue
    let status
    try {
      status = agent.status
    } catch {
      // An unreadable status is treated as active rather than guessed idle.
      ids.add(id)
      continue
    }
    // Only an explicit idle agent is safe: a resident idle agent stays
    // deletable, while running or unknown states keep the Session protected.
    if (status !== 'idle') ids.add(id)
  }
  return ids
}

/** Drop one Session from the archive set through the public registry API. */
async function unarchive(ctx, id) {
  try {
    await ctx.workspaceRegistry.unarchiveSession(id)
    return undefined
  } catch (error) {
    return `The archive record could not be cleared: ${messageOf(error)}`
  }
}

async function listSnapshots(ctx) {
  try {
    return await ctx.sessionPersistence.list()
  } catch {
    return []
  }
}

/** Resolve `<home>` and its well-known child directories. */
async function resolveRoots(ctx) {
  const home = await resolveHome(ctx)
  return {
    home,
    sessionsRoot: join(home, 'sessions'),
    trashRoot: join(home, 'trash', TRASH_KEY),
  }
}

async function resolveHome(ctx) {
  for (const snapshot of await listSnapshots(ctx)) {
    const path = snapshot?.location?.path
    if (typeof path === 'string' && path.length > 0) {
      return dirname(dirname(dirname(dirname(resolve(path)))))
    }
  }
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir.length > 0) return resolve(profileDir, '..', '..')
  const explicit = process.env.DSH_HOME
  if (typeof explicit === 'string' && explicit.length > 0) return resolve(explicit)
  return join(homedir(), '.dsh')
}

/** Locate one Session's log directory, preferring the persistence location. */
async function findSessionDir(ctx, roots, id) {
  for (const snapshot of await listSnapshots(ctx)) {
    if (snapshot?.header?.id !== id) continue
    const path = snapshot?.location?.path
    if (typeof path === 'string' && path.length > 0) {
      const candidate = dirname(resolve(path))
      if (basename(candidate) === id) {
        const info = await pathInfo(candidate)
        if (info?.isDirectory() === true) return candidate
      }
    }
  }
  try {
    const folders = await readdir(roots.sessionsRoot, { withFileTypes: true })
    for (const folder of folders) {
      if (!folder.isDirectory()) continue
      const candidate = join(roots.sessionsRoot, folder.name, id)
      const info = await pathInfo(candidate)
      if (info?.isDirectory() === true) return candidate
    }
  } catch {
    // No sessions root means no Session log to remove.
  }
  return undefined
}
/** List archived Sessions using the registry as the archive authority. */
async function listArchived(ctx, roots) {
  const ids = await archivedSessionIds(ctx)
  const entries = []
  for (const id of ids) {
    const sessionDir = await findSessionDir(ctx, roots, id)
    const cachePath = join(roots.home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    const cacheInfo = await pathInfo(cachePath)
    const summary = cacheInfo === undefined ? undefined : await readCacheSummary(cachePath)
    const measured = sessionDir === undefined ? { bytes: 0 } : await measure(sessionDir)
    let workspaceId
    try {
      workspaceId = membershipsFor(ctx, id)[0]?.workspaceId
    } catch {
      workspaceId = undefined
    }
    entries.push({
      id,
      title: summary?.title,
      cwd: summary?.cwd,
      createdAt: summary?.createdAt,
      sessionDir,
      cachePath: cacheInfo === undefined ? undefined : cachePath,
      bytes: measured.bytes + (cacheInfo?.size ?? 0),
      workspaceId,
      missing: sessionDir === undefined && cacheInfo === undefined,
    })
  }
  entries.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
  return entries
}

/** Title, cwd and creation time recorded by a projection cache. */
async function readCacheSummary(cachePath) {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'))
    const identity = parsed?.record?.identity ?? {}
    const title = parsed?.record?.rows?.title?.val
    return {
      title: typeof title === 'string' && title.length > 0 ? title : undefined,
      cwd: typeof identity.cwd === 'string' ? identity.cwd : undefined,
      createdAt: typeof identity.createdAt === 'number' ? identity.createdAt : undefined,
    }
  } catch {
    return { title: undefined, cwd: undefined, createdAt: undefined }
  }
}

/** List trash batches, including corrupt ones so Empty Trash never hides what it removes. */
async function listTrash(trashRoot) {
  let folders = []
  try {
    folders = await readdir(trashRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const batches = []
  for (const folder of folders) {
    if (!folder.isDirectory()) continue
    const dir = join(trashRoot, folder.name)
    const manifest = await readManifest(join(dir, 'manifest.json'))
    const bytes = (await measure(dir)).bytes
    let valid = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)
    if (valid) {
      try {
        validateManifest(manifest, folder.name)
      } catch {
        valid = false
      }
    }
    if (!valid) {
      batches.push({
        batchId: folder.name, kind: 'unknown', corrupt: true,
        createdAt: undefined, sessions: [], temp: [], bytes,
      })
      continue
    }
    batches.push({
      batchId: folder.name,
      kind: manifest.kind,
      corrupt: false,
      phase: typeof manifest.phase === 'string' ? manifest.phase : undefined,
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : undefined,
      sessions: Array.isArray(manifest.entries)
        ? manifest.entries.filter(entry => isSessionId(entry?.sessionId)).map(entry => ({
          id: entry.sessionId, bytes: entry.bytes ?? 0, cwd: entry.sessionDir,
        }))
        : [],
      temp: Array.isArray(manifest.temp)
        ? manifest.temp.filter(entry => typeof entry?.name === 'string').map(entry => ({
          name: entry.name, bytes: entry.bytes ?? 0,
        }))
        : [],
      bytes,
    })
  }
  batches.sort((left, right) => String(right.batchId).localeCompare(String(left.batchId)))
  return batches
}

/** List stale scratch directories under the OS temp directory. */
async function scanTemp() {
  const root = tmpdir()
  const now = Date.now()
  let folders = []
  try {
    folders = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const entries = []
  for (const folder of folders) {
    if (!folder.isDirectory() || !TEMP_PREFIX.test(folder.name)) continue
    const path = join(root, folder.name)
    const info = await lstatInfo(path)
    if (info === undefined || !info.isDirectory()) continue
    const measured = await measure(path)
    if (!measured.complete) continue
    const newest = Math.max(info.mtimeMs, measured.newestMtime)
    if (now - newest < TEMP_AGE_MS) continue
    entries.push({
      name: folder.name, path, bytes: measured.bytes, files: measured.files, mtime: newest,
    })
  }
  entries.sort((left, right) => right.bytes - left.bytes)
  return entries
}

/** Re-check that a scratch directory (including every descendant) is still old. */
async function staleTempCheck(path) {
  const info = await lstatInfo(path)
  if (info === undefined || !info.isDirectory()) return { stale: false }
  const measured = await measure(path)
  if (!measured.complete) return { stale: false }
  const newest = Math.max(info.mtimeMs, measured.newestMtime)
  return { stale: Date.now() - newest >= TEMP_AGE_MS }
}

/** Sum bytes/files and find the newest mtime without following symlinks. */
async function measure(root) {
  let bytes = 0
  let files = 0
  let newestMtime = 0
  let complete = true
  const rootInfo = await lstatInfo(root)
  if (rootInfo === undefined) return { bytes, files, newestMtime, complete: false }
  newestMtime = rootInfo.mtimeMs
  const pending = [root]
  let guard = 0
  while (pending.length > 0) {
    if (guard >= 20000) {
      complete = false
      break
    }
    guard += 1
    const current = pending.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      complete = false
      continue
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      const info = await lstatInfo(path)
      if (info === undefined) {
        complete = false
        continue
      }
      if (Number.isFinite(info.mtimeMs)) newestMtime = Math.max(newestMtime, info.mtimeMs)
      if (info.isDirectory()) {
        pending.push(path)
      } else if (info.isFile()) {
        files += 1
        bytes += info.size
      }
      // Symlinks and junctions are counted only by their link entry and never followed.
    }
  }
  return { bytes, files, newestMtime, complete }
}

async function pathInfo(path) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

async function lstatInfo(path) {
  try {
    return await lstat(path)
  } catch {
    return undefined
  }
}

/** Move with rename, or copy to a staging path across volumes before removing the source. */
async function movePath(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  const staging = `${to}.partial-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  try {
    await cp(from, staging, { recursive: true, force: false, errorOnExist: true })
    await rename(staging, to)
  } catch (error) {
    try {
      await rm(staging, { recursive: true, force: true })
    } catch {
      // The source is still intact; a leftover staging copy is harmless.
    }
    throw error
  }
  await rm(from, { recursive: true, force: true })
}

/** Write a journal file through a temp name so a crash cannot leave half JSON. */
async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
    await rename(temp, file)
  } catch (error) {
    try {
      await rm(temp, { force: true })
    } catch {
      // Ignore cleanup failure; the real write error is more useful.
    }
    throw error
  }
}

async function readManifest(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Validate the manifest envelope before trusting any entry or path. */
function validateManifest(manifest, batchId) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('manifest is missing or malformed')
  }
  if (manifest.version !== 1 && manifest.version !== MANIFEST_VERSION) {
    throw new Error(`unsupported manifest version ${JSON.stringify(manifest.version)}`)
  }
  if (manifest.kind !== 'sessions' && manifest.kind !== 'temp') {
    throw new Error(`unknown manifest kind ${JSON.stringify(manifest.kind)}`)
  }
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw new Error('manifest batch id is not valid')
  if (manifest.batchId !== batchId) throw new Error('manifest batch id does not match its directory')
  if (manifest.entries !== undefined && !Array.isArray(manifest.entries)) {
    throw new Error('manifest entries must be an array')
  }
  if (manifest.temp !== undefined && !Array.isArray(manifest.temp)) {
    throw new Error('manifest temp list must be an array')
  }
  if (manifest.kind === 'sessions' && !Array.isArray(manifest.entries)) {
    throw new Error('sessions manifest has no entries array')
  }
  if (manifest.kind === 'temp' && !Array.isArray(manifest.temp)) {
    throw new Error('temp manifest has no temp array')
  }
  const entries = Array.isArray(manifest.entries) ? manifest.entries : []
  const temp = Array.isArray(manifest.temp) ? manifest.temp : []
  if (entries.length === 0 && temp.length === 0) throw new Error('manifest contains no trash entries')
}

/** Validate a Session manifest entry before touching any path. */
function normalizeSessionEntry(raw, roots, batchDir) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('entry is not an object')
  const id = raw.sessionId
  if (!isSessionId(id)) throw new Error('entry has an invalid Session id')
  const hasSession = raw.sessionDir !== undefined
  const hasCache = raw.cachePath !== undefined
  if (!hasSession && !hasCache) throw new Error('entry names neither a Session log nor a cache')
  const entry = {
    sessionId: id,
    wasArchived: raw.wasArchived === true,
    sessionDir: undefined,
    sessionTrash: undefined,
    cachePath: undefined,
    cacheTrash: undefined,
  }
  if (hasSession) {
    if (typeof raw.sessionDir !== 'string' || typeof raw.sessionTrash !== 'string') {
      throw new Error('entry has malformed Session paths')
    }
    const dir = resolve(raw.sessionDir)
    const trash = resolve(raw.sessionTrash)
    if (!inside(roots.sessionsRoot, dir) || dir === resolve(roots.sessionsRoot) || basename(dir) !== id) {
      throw new Error(`entry Session path escapes the sessions root for ${id}`)
    }
    if (trash !== resolve(batchDir, 'sessions', id)) {
      throw new Error(`entry trash path is not inside this batch for ${id}`)
    }
    entry.sessionDir = dir
    entry.sessionTrash = trash
  }
  if (hasCache) {
    if (typeof raw.cachePath !== 'string' || typeof raw.cacheTrash !== 'string') {
      throw new Error('entry has malformed cache paths')
    }
    const expected = resolve(roots.home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    const cache = resolve(raw.cachePath)
    const trash = resolve(raw.cacheTrash)
    if (cache !== expected) throw new Error(`entry cache path is outside the projection cache for ${id}`)
    if (trash !== resolve(batchDir, 'projcache', `${id}.json`)) {
      throw new Error(`entry cache trash path is not inside this batch for ${id}`)
    }
    entry.cachePath = cache
    entry.cacheTrash = trash
  }
  const memberships = []
  if (raw.memberships !== undefined && !Array.isArray(raw.memberships)) {
    throw new Error('entry has malformed Workspace memberships')
  }
  for (const item of raw.memberships ?? []) {
    if (!isWorkspaceId(item?.workspaceId)) throw new Error('entry has an invalid Workspace id')
    if (item.siblingId !== undefined && !isSessionId(item.siblingId)) {
      throw new Error('entry has an invalid sibling id')
    }
    memberships.push({ workspaceId: item.workspaceId, siblingId: item.siblingId })
  }
  if (memberships.length === 0 && raw.workspaceId !== undefined) {
    if (!isWorkspaceId(raw.workspaceId)) throw new Error('entry has an invalid Workspace id')
    if (raw.siblingId !== undefined && !isSessionId(raw.siblingId)) throw new Error('entry has an invalid sibling id')
    memberships.push({ workspaceId: raw.workspaceId, siblingId: raw.siblingId })
  }
  entry.memberships = memberships
  entry.workspaceId = memberships[0]?.workspaceId
  entry.siblingId = memberships[0]?.siblingId
  return entry
}

/** Validate a temporary-directory manifest entry before moving anything. */
function normalizeTempEntry(raw, batchDir) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('temp entry is not an object')
  const name = raw.name
  if (typeof name !== 'string' || basename(name) !== name || !TEMP_PREFIX.test(name)) {
    throw new Error('temp entry has an invalid directory name')
  }
  const from = resolve(join(tmpdir(), basename(name)))
  const to = resolve(join(batchDir, 'temp', basename(name)))
  if (typeof raw.from !== 'string' || resolve(raw.from) !== from) {
    throw new Error(`temp entry original path is not under the temp root for ${name}`)
  }
  if (typeof raw.to !== 'string' || resolve(raw.to) !== to) {
    throw new Error(`temp entry trash path is not inside this batch for ${name}`)
  }
  return { name: basename(name), from, to }
}

async function uniqueBatchId(trashRoot) {
  const base = timestampId()
  for (let index = 0; index < 1000; index += 1) {
    const id = index === 0 ? base : `${base}-${index}`
    if (await pathInfo(join(trashRoot, id)) === undefined) return id
  }
  throw codedError('busy', 'Could not allocate a unique trash batch id.')
}

/** Read and parse a bounded JSON request body. */
async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('The request body is too large.')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  return JSON.parse(text)
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** One failure with a stable code the browser can translate. */
function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  error.coded = true
  return error
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value)
}

function isWorkspaceId(value) {
  return typeof value === 'string' && WORKSPACE_ID.test(value)
}

function timestampId() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** Whether `child` stays inside `parent`. */
function inside(parent, child) {
  const root = resolve(parent)
  const target = resolve(child)
  return target === root || target.startsWith(root + sep)
}
