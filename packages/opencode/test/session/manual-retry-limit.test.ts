/**
 */
import { describe, expect, test } from "bun:test"
import { createSignal, createMemo } from "solid-js"

describe("manual retry limit logic", () => {
  const MAX_MANUAL_RETRY = 3

  test("should allow retry when under limit", () => {
    const [manualRetryCount, setManualRetryCount] = createSignal(0)

    const handleRetry = () => {
      const count = manualRetryCount()
      if (count >= MAX_MANUAL_RETRY) return false
      setManualRetryCount(count + 1)
      return true
    }

    expect(handleRetry()).toBe(true)
    expect(manualRetryCount()).toBe(1)
    expect(handleRetry()).toBe(true)
    expect(manualRetryCount()).toBe(2)
    expect(handleRetry()).toBe(true)
    expect(manualRetryCount()).toBe(3)
  })

  test("should block retry when at limit", () => {
    const [manualRetryCount, setManualRetryCount] = createSignal(0)

    const handleRetry = () => {
      const count = manualRetryCount()
      if (count >= MAX_MANUAL_RETRY) return false
      setManualRetryCount(count + 1)
      return true
    }

    // Exhaust retries
    handleRetry()
    handleRetry()
    handleRetry()
    expect(manualRetryCount()).toBe(3)

    // Should be blocked
    expect(handleRetry()).toBe(false)
    expect(manualRetryCount()).toBe(3) // count should not increase
  })

  test("should show correct remaining retry text", () => {
    const [manualRetryCount, setManualRetryCount] = createSignal(0)

    const retryText = createMemo(() => {
      const count = manualRetryCount()
      if (count >= MAX_MANUAL_RETRY) {
        return ` — max retries reached, refresh to start over`
      }
      const remaining = MAX_MANUAL_RETRY - count
      return ` — press Enter or retype to retry (${remaining} left)`
    })

    expect(retryText()).toBe(" — press Enter or retype to retry (3 left)")

    setManualRetryCount(1)
    expect(retryText()).toBe(" — press Enter or retype to retry (2 left)")

    setManualRetryCount(2)
    expect(retryText()).toBe(" — press Enter or retype to retry (1 left)")

    setManualRetryCount(3)
    expect(retryText()).toBe(" — max retries reached, refresh to start over")
  })

  test("should reset count when new error appears", () => {
    const [manualRetryCount, setManualRetryCount] = createSignal(0)
    let lastError = "initial error"

    const handleRetry = () => {
      const count = manualRetryCount()
      if (count >= MAX_MANUAL_RETRY) return false
      setManualRetryCount(count + 1)
      return true
    }

    const checkAndResetOnNewError = (newError: string) => {
      if (newError !== lastError) {
        setManualRetryCount(0)
        lastError = newError
      }
    }

    // Use up retries
    handleRetry()
    handleRetry()
    handleRetry()
    expect(manualRetryCount()).toBe(3)

    // New error should reset count
    checkAndResetOnNewError("new error")
    expect(manualRetryCount()).toBe(0)
    expect(lastError).toBe("new error")
  })
})
