import { test, expect } from "bun:test"
import { Effect } from "effect"
import { SessionID } from "../../src/session/schema"
import {
  MODE_CYCLE,
  Mode,
  clearPermissionMode,
  getPermissionMode,
  setPermissionMode,
} from "../../src/permission/mode"

test("getPermissionMode defaults to default for unknown session", async () => {
  const sid = SessionID.make("ses_test_default")
  const mode = await Effect.runPromise(getPermissionMode(sid))
  expect(mode).toBe("default")
})

test("setPermissionMode / getPermissionMode round-trip", async () => {
  const sid = SessionID.make("ses_test_set")
  setPermissionMode(sid, "bypass" as Mode)
  expect(await Effect.runPromise(getPermissionMode(sid))).toBe("bypass")
  setPermissionMode(sid, "plan" as Mode)
  expect(await Effect.runPromise(getPermissionMode(sid))).toBe("plan")
  clearPermissionMode(sid)
  expect(await Effect.runPromise(getPermissionMode(sid))).toBe("default")
})

test("sessions are isolated — setting one does not affect another", async () => {
  const a = SessionID.make("ses_test_iso_a")
  const b = SessionID.make("ses_test_iso_b")
  setPermissionMode(a, "bypass" as Mode)
  setPermissionMode(b, "plan" as Mode)
  expect(await Effect.runPromise(getPermissionMode(a))).toBe("bypass")
  expect(await Effect.runPromise(getPermissionMode(b))).toBe("plan")
  clearPermissionMode(a)
  clearPermissionMode(b)
})

test("MODE_CYCLE contains all 5 modes in order", () => {
  expect(MODE_CYCLE).toEqual(["default", "acceptEdits", "plan", "auto", "bypass"])
})

test("clearPermissionMode is idempotent on un-set session", () => {
  const sid = SessionID.make("ses_test_idempotent")
  expect(() => clearPermissionMode(sid)).not.toThrow()
})
