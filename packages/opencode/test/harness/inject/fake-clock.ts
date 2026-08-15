import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"

/**
 * FakeClock injector.
 *
 * Wraps Effect's {@link TestClock} (provided by `testEffect(...).effect` /
 * `it.effect`). The harness uses virtual time for: circuit-breaker backoff
 * (60→120→240s, cap 16min, §4.2 P0-U3), the 15-min wait-timeout path (R3,
 * P0-U12), and schedule overdue/re-delivery checks (§4.7).
 *
 * - {@link advance} / {@link fastForward}: move the virtual clock forward.
 * - {@link setTime} / {@link backTo}: set absolute time (use a smaller value
 *   to rewind for re-delivery / overdue scenarios).
 */

export const advance = (duration: number): Effect.Effect<void> => TestClock.adjust(duration)

export const setTime = (timestamp: number): Effect.Effect<void> => TestClock.setTime(timestamp)

export const fastForward = (ms: number): Effect.Effect<void> => TestClock.adjust(ms)

export const backTo = (timestamp: number): Effect.Effect<void> => TestClock.setTime(timestamp)
