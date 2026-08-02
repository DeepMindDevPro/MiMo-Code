import type { ProposedToolCall } from "./processor"

export interface ToolCallNode {
  call: ProposedToolCall
  dependencies: Set<string>
}

export interface ToolCallGroup {
  level: number
  calls: ProposedToolCall[]
}

function analyzeDependency(call1: ProposedToolCall, call2: ProposedToolCall): boolean {
  const tool = call2.toolName

  if (tool === "edit" || tool === "write") {
    return call1.toolName === "read" && call1.input?.file_path === call2.input?.file_path
  }

  if (tool === "grep") {
    return call1.toolName === "glob" || call1.toolName === "grep"
  }

  return false
}

export function buildDependencyGraph(calls: ProposedToolCall[]): ToolCallNode[] {
  return calls.map((call, index) => {
    const deps = new Set<string>()

    for (let i = 0; i < index; i++) {
      if (analyzeDependency(calls[i], call)) {
        deps.add(calls[i].toolCallId)
      }
    }

    return { call, dependencies: deps }
  })
}

export function topologicalSort(nodes: ToolCallNode[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = []
  const executed = new Set<string>()

  let remaining = [...nodes]
  let level = 0

  while (remaining.length > 0 && level < 10) {
    const executable = remaining.filter((n) => [...n.dependencies].every((dep) => executed.has(dep)))

    if (executable.length === 0) {
      executable.push(...remaining)
    }

    groups.push({ level, calls: executable.map((n) => n.call) })
    executable.forEach((n) => executed.add(n.call.toolCallId))
    remaining = remaining.filter((n) => !executed.has(n.call.toolCallId))
    level++
  }

  return groups
}
