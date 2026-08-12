import { test, expect, setSystemTime } from "bun:test"
import {
  DEFAULT_LIMITS,
  denialState,
  recordDenial,
  recordSuccess,
  shouldFallback,
  clearDenialState,
} from "../../src/permission/classifier"

const SID = "test-session-deny-state" as never

// All tests share module-level Map state — clear before each to isolate.
function fresh() {
  clearDenialState(SID)
  setSystemTime(new Date("2026-01-01T00:00:00Z"))
}

// P0-2: thresholds raised for 8-hour long-running sessions

test("DEFAULT_LIMITS - raised to 10/100 for long-running sessions", () => {
  expect(DEFAULT_LIMITS.maxConsecutive).toBe(10)
  expect(DEFAULT_LIMITS.maxTotal).toBe(100)
})

test("shouldFallback - does not trigger below raised thresholds", () => {
  fresh()
  for (let i = 0; i < 9; i++) recordDenial(SID)
  expect(shouldFallback(SID, DEFAULT_LIMITS)).toBe(false)
  // 10th consecutive denial → fallback
  recordDenial(SID)
  expect(shouldFallback(SID, DEFAULT_LIMITS)).toBe(true)
})

test("shouldFallback - total threshold at 100", () => {
  fresh()
  const s = denialState(SID)
  s.consecutive = 0
  s.total = 99
  expect(shouldFallback(SID, DEFAULT_LIMITS)).toBe(false)
  recordDenial(SID)
  expect(s.total).toBe(100)
  expect(shouldFallback(SID, DEFAULT_LIMITS)).toBe(true)
})

// P0-3: hourly consecutive reset (total still decays via recordSuccess)

test("recordSuccess - resets consecutive, decrements total (floor 0)", () => {
  fresh()
  for (let i = 0; i < 5; i++) recordDenial(SID)
  const s = denialState(SID)
  expect(s.consecutive).toBe(5)
  expect(s.total).toBe(5)
  recordSuccess(SID)
  expect(s.consecutive).toBe(0)
  expect(s.total).toBe(4)
  // floor at 0
  for (let i = 0; i < 10; i++) recordSuccess(SID)
  expect(s.total).toBe(0)
})

test("P0-3 - consecutive resets after 1 hour of inactivity", () => {
  fresh()
  for (let i = 0; i < 8; i++) recordDenial(SID)
  const s = denialState(SID)
  expect(s.consecutive).toBe(8)
  // advance just under 1 hour — no decay
  setSystemTime(new Date("2026-01-01T00:59:59Z"))
  recordDenial(SID)
  expect(s.consecutive).toBe(9)
  // cross the 1-hour boundary — consecutive resets to 0, then this denial sets 1
  setSystemTime(new Date("2026-01-01T01:00:01Z"))
  recordDenial(SID)
  expect(s.consecutive).toBe(1)
  // total is NOT reset by time decay (only success-driven)
  expect(s.total).toBe(10)
})

test("P0-3 - time decay does not affect total (separate axes)", () => {
  fresh()
  for (let i = 0; i < 50; i++) recordDenial(SID)
  const s = denialState(SID)
  expect(s.total).toBe(50)
  // 5 hours pass with no success
  setSystemTime(new Date("2026-01-01T05:00:00Z"))
  denialState(SID) // triggers decay check
  expect(s.consecutive).toBe(0)
  expect(s.total).toBe(50) // unchanged — total only decays via recordSuccess
})

test("P0-3 - new session initializes lastDecayAt to now", () => {
  fresh()
  const now = Date.now()
  const s = denialState(SID)
  expect(s.lastDecayAt).toBe(now)
  expect(s.consecutive).toBe(0)
  expect(s.total).toBe(0)
})

test("shouldFallback - total threshold survives consecutive decay", () => {
  // Scenario: 95 denials accumulated, then 1hr passes (consecutive resets),
  // then 6 more denials. consecutive=6 (< 10) but total=101 (>= 100) → fallback.
  fresh()
  const s = denialState(SID)
  s.total = 95
  s.consecutive = 9
  setSystemTime(new Date("2026-01-01T01:30:00Z")) // >1hr since lastDecayAt
  recordDenial(SID)
  // consecutive was reset to 0 by decay, then this denial → 1
  expect(s.consecutive).toBe(1)
  expect(s.total).toBe(96)
  // not yet at total threshold
  expect(shouldFallback(SID, DEFAULT_LIMITS)).toBe(false)
})

test("clearDenialState - removes session state", () => {
  fresh()
  recordDenial(SID)
  expect(denialState(SID).total).toBe(1)
  clearDenialState(SID)
  // re-access creates fresh state
  const s = denialState(SID)
  expect(s.total).toBe(0)
  expect(s.consecutive).toBe(0)
})

setSystemTime(new Date()) // restore real time after tests
