import { describe, expect, test } from "bun:test"
import { buildDependencyGraph, topologicalSort } from "../../src/session/processor-deps"

describe("tool dependency analysis", () => {
  test("groups independent tools in same level", () => {
    const calls = [
      { toolCallId: "1", toolName: "glob", input: {} },
      { toolCallId: "2", toolName: "bash", input: { cmd: "ls" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(1)
    expect(groups[0].calls.length).toBe(2)
  })

  test("orders dependent tools in separate levels", () => {
    const calls = [
      { toolCallId: "1", toolName: "read", input: { file_path: "/a.txt" } },
      { toolCallId: "2", toolName: "edit", input: { file_path: "/a.txt" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(2)
    expect(groups[0].calls[0].toolCallId).toBe("1")
    expect(groups[1].calls[0].toolCallId).toBe("2")
  })

  test("edit depends on read for same file", () => {
    const calls = [
      { toolCallId: "1", toolName: "read", input: { file_path: "/a.txt" } },
      { toolCallId: "2", toolName: "read", input: { file_path: "/b.txt" } },
      { toolCallId: "3", toolName: "edit", input: { file_path: "/a.txt" } },
      { toolCallId: "4", toolName: "edit", input: { file_path: "/b.txt" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(2)
    expect(groups[0].calls.length).toBe(2)
    expect(groups[1].calls.length).toBe(2)
    expect(groups[0].calls.map((c) => c.toolCallId)).toEqual(["1", "2"])
    expect(groups[1].calls.map((c) => c.toolCallId)).toEqual(["3", "4"])
  })

  test("write depends on read for same file", () => {
    const calls = [
      { toolCallId: "1", toolName: "read", input: { file_path: "/a.txt" } },
      { toolCallId: "2", toolName: "write", input: { file_path: "/a.txt" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(2)
    expect(groups[0].calls[0].toolCallId).toBe("1")
    expect(groups[1].calls[0].toolCallId).toBe("2")
  })

  test("grep depends on glob", () => {
    const calls = [
      { toolCallId: "1", toolName: "glob", input: { pattern: "*.ts" } },
      { toolCallId: "2", toolName: "grep", input: { pattern: "foo" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(2)
    expect(groups[0].calls[0].toolCallId).toBe("1")
    expect(groups[1].calls[0].toolCallId).toBe("2")
  })

  test("grep depends on previous grep", () => {
    const calls = [
      { toolCallId: "1", toolName: "grep", input: { pattern: "foo" } },
      { toolCallId: "2", toolName: "grep", input: { pattern: "bar" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(2)
    expect(groups[0].calls[0].toolCallId).toBe("1")
    expect(groups[1].calls[0].toolCallId).toBe("2")
  })

  test("multiple independent tools can run in parallel", () => {
    const calls = [
      { toolCallId: "1", toolName: "glob", input: {} },
      { toolCallId: "2", toolName: "bash", input: { cmd: "ls" } },
      { toolCallId: "3", toolName: "read", input: { file_path: "/x.txt" } },
      { toolCallId: "4", toolName: "write", input: { file_path: "/y.txt" } },
    ]

    const groups = topologicalSort(buildDependencyGraph(calls))

    expect(groups.length).toBe(1)
    expect(groups[0].calls.length).toBe(4)
  })

  test("buildDependencyGraph captures correct dependencies", () => {
    const calls = [
      { toolCallId: "1", toolName: "read", input: { file_path: "/a.txt" } },
      { toolCallId: "2", toolName: "edit", input: { file_path: "/a.txt" } },
      { toolCallId: "3", toolName: "glob", input: {} },
    ]

    const nodes = buildDependencyGraph(calls)

    expect(nodes[0].dependencies.size).toBe(0)
    expect(nodes[1].dependencies.size).toBe(1)
    expect(nodes[1].dependencies.has("1")).toBe(true)
    expect(nodes[2].dependencies.size).toBe(0)
  })
})
