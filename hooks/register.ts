import type { Register } from 'claude-code'

// How often to refresh; the window that counts as "recent" is the person's choice.
const EVERY_MS = 5 * 60 * 1000
// Only the most recent sessions matter; a big list is refused by the app.
const LIST_LIMIT = 20
// Keys in $.store (kept across sessions, shared by every session running the mod).
const MANAGED = 'managed' // ids this mod pinned; it never unpins anything else
const PINNED_AT = 'pinnedAt' // id -> when this mod pinned it; a pin stays at least one window
const LAST_RUN = 'lastRun' // so several open sessions don't all run each tick

type Row = { sessionId: string; lastActivityAt?: string; pinned?: boolean; isArchived?: boolean }

const WINDOWS: Record<string, number> = {
  '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240, '8h': 480,
}

export const register: Register = (on, options) => {
  const WINDOW_MS = (WINDOWS[String(options?.window)] ?? 60) * 60 * 1000
  let running = false

  on('session.start', async ($, e, next) => {
    const result = await next(e)

    // This session's own row (id, last activity, pin state), or undefined if the app won't say.
    const readSelf = async (): Promise<Row | undefined> => {
      const res = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
      const block = res.content.find(b => b.type === 'text') as { text?: string } | undefined
      if (res.isError || !block?.text?.trim().startsWith('{')) return undefined
      const row = JSON.parse(block.text) as Row
      return row.sessionId ? row : undefined
    }

    const tick = async () => {
      if (running) return
      running = true
      try {
        const now = await $.clock.now()
        const last = Number((await $.store.get(LAST_RUN)) ?? 0)
        if (now - last < EVERY_MS * 0.8) return
        await $.store.set(LAST_RUN, now)

        const res = await $.mcp.call('ccd_session_mgmt', 'list_sessions', { limit: LIST_LIMIT })
        const block = res.content.find(b => b.type === 'text') as { text?: string } | undefined
        if (res.isError || !block?.text?.trim().startsWith('[')) return
        const rows = JSON.parse(block.text) as Row[]
        // list_sessions leaves out the session it runs in; read that one too, so it is
        // pinned, tracked in `managed` and unpinned by the same rules as every other.
        const self = await readSelf()
        if (self && !rows.some(r => r.sessionId === self.sessionId)) rows.push(self)
        const managed = new Set((await $.store.get(MANAGED)) as string[] | undefined)
        const pinnedAt = { ...((await $.store.get(PINNED_AT)) as Record<string, number> | undefined) }

        for (const s of rows) {
          if (s.isArchived) continue
          const at = s.lastActivityAt ? Date.parse(s.lastActivityAt) : 0
          const recent = now - at < WINDOW_MS
          // A pin stays at least one full window, counted from when this mod pinned it.
          const heldLongEnough = now - (pinnedAt[s.sessionId] ?? 0) >= WINDOW_MS
          const target = s.sessionId === self?.sessionId ? 'self' : s.sessionId
          if (recent && !s.pinned) {
            const res = await $.mcp.call('ccd_sidebar', 'set_pinned', { session_id: target, pinned: true })
            if (!res.isError) {
              managed.add(s.sessionId)
              pinnedAt[s.sessionId] = now
            }
          } else if (!recent && heldLongEnough && s.pinned && managed.has(s.sessionId)) {
            await $.mcp.call('ccd_sidebar', 'set_pinned', { session_id: target, pinned: false })
            managed.delete(s.sessionId)
            delete pinnedAt[s.sessionId]
          } else if (!s.pinned) {
            managed.delete(s.sessionId) // the person unpinned it; forget it
            delete pinnedAt[s.sessionId]
          }
        }
        // Drop timestamps of sessions no longer tracked (archived, or out of the list).
        for (const id of Object.keys(pinnedAt)) if (!managed.has(id)) delete pinnedAt[id]
        await $.store.set(MANAGED, [...managed])
        await $.store.set(PINNED_AT, pinnedAt)
      } catch (err) {
        $.ui.status(`pin-pilot: ${String(err).slice(0, 60)}`)
      } finally {
        running = false
      }
    }

    $.clock.after(3000, () => void tick())
    $.clock.every(EVERY_MS, () => void tick())
    return result
  })
}
