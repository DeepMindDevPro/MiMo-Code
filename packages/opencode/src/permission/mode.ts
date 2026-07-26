import { Effect } from "effect"
import { Schema } from "effect"
import type { SessionID } from "@/session/schema"

// §5.1 — 5 permission modes (ported from claude-code types/permissions.ts:16-22).
export const Mode = Schema.Literals([
  "default", // every dangerous op prompts
  "acceptEdits", // CWD-internal edits auto-allow; bash/mcp still ask
  "plan", // read-only planning, writes denied
  "auto", // AI classifier decides (needs Layer 3)
  "bypass", // skip ask (deny rules + Layer 0 safetyCheck still fire)
])
export type Mode = Schema.Schema.Type<typeof Mode>

// TUI Shift+Tab cycle order.
export const MODE_CYCLE: Mode[] = ["default", "acceptEdits", "plan", "auto", "bypass"]

// 〇-L D2: session-scoped mode. bypass/plan are temporary debug states — must
// NOT persist across sessions. sessionID-keyed Map (same pattern as §7.7
// denialBySession). Process restart clears it (acceptable — mode is ephemeral,
// like denial counters). Avoids changing SessionTable schema (session.ts:498
// fromRow goes through a DB row; schema change is costly).
const modeBySession = new Map<SessionID, Mode>()

export const getPermissionMode = Effect.fn("Permission.getMode")(function* (sessionID: SessionID) {
  return modeBySession.get(sessionID) ?? ("default" as Mode)
})

export function setPermissionMode(sessionID: SessionID, mode: Mode) {
  modeBySession.set(sessionID, mode)
}

export function clearPermissionMode(sessionID: SessionID) {
  modeBySession.delete(sessionID) // hook in session.finalizer to prevent Map growth
}
