import { createEffect, onCleanup, Show, createSignal, createMemo } from "solid-js"
import { useSync } from "@tui/context/sync"
import { useRouteData } from "@tui/context/route"
import { useEvent } from "@tui/context/event"
import { SplitBorder } from "../../component/border"
import { useTheme } from "@tui/context/theme"

export type RetryInfo = {
  attempt: number
  message: string
  next: number
}

export type ErrorInfo = {
  message: string
  retryable: boolean
}

export function useRetryInfo() {
  const sync = useSync()
  const route = useRouteData("session")

  return () => {
    const status = sync.data.session_status?.[route.sessionID]
    if (status?.type !== "retry") return undefined
    return {
      attempt: status.attempt ?? 0,
      message: status.message ?? "Retrying...",
      next: status.next ?? Date.now() + 5000,
    } satisfies RetryInfo
  }
}

export function useSessionError() {
  const sync = useSync()
  const route = useRouteData("session")

  return () => {
    const status = sync.data.session_status?.[route.sessionID]
    if (status?.type !== "error") return undefined
    return {
      message: status.message ?? "Unknown error",
      retryable: status.retryable ?? true,
    } satisfies ErrorInfo
  }
}

export function usePendingInput() {
  const sync = useSync()
  const route = useRouteData("session")
  return () => sync.data.pending_input?.[route.sessionID]
}

export function RetryBanner(props: {
  retryInfo: () => RetryInfo | undefined
  errorInfo: () => ErrorInfo | undefined
  pendingInput: () => string | undefined
  onRetry: () => void
  retryText: () => string | undefined
  onRetryAttempt: () => void
}) {
  const { theme } = useTheme()
  let seconds = 0

  createEffect(() => {
    const info = props.retryInfo()
    if (!info) return
    const tick = () => {
      seconds = Math.max(0, Math.ceil((info.next - Date.now()) / 1000))
    }
    tick()
    const id = setInterval(tick, 1000)
    onCleanup(() => clearInterval(id))
  })

  return (
    <>
      <Show when={props.retryInfo()}>
        <box
          flexDirection="row"
          gap={1}
          marginBottom={1}
          paddingX={2}
          paddingY={1}
          borderColor={theme.warning}
          backgroundColor={theme.backgroundPanel}
          {...SplitBorder}
        >
          <text fg={theme.warning}>⟳</text>
          <text fg={theme.warning}>
            Retrying (attempt {props.retryInfo()!.attempt}/10): {props.retryInfo()!.message}
          </text>
          <Show when={seconds > 0}>
            <text fg={theme.warning}>— {seconds}s</text>
          </Show>
        </box>
      </Show>
      <Show when={props.errorInfo()}>
        <box
          flexDirection="row"
          gap={1}
          marginBottom={1}
          paddingX={2}
          paddingY={1}
          borderColor={theme.error}
          backgroundColor={theme.backgroundPanel}
          {...SplitBorder}
        >
          <text fg={theme.error}>✗</text>
          <text fg={theme.error}>Failed: {props.errorInfo()!.message}</text>
          <Show when={props.errorInfo()!.retryable && props.retryText()}>
            <text fg={theme.textMuted}>{props.retryText()}</text>
          </Show>
        </box>
      </Show>
    </>
  )
}
