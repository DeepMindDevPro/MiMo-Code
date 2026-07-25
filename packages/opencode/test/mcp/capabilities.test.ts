import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ElicitRequestSchema, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

// The exact capabilities declared in src/mcp/index.ts:332,883.
// Per claude-code client.ts:1007-1009: elicitation must be {} (empty object),
// NOT {form:{},url:{}} which breaks Java Spring AI servers.
const CLIENT_CAPS = { capabilities: { roots: {}, elicitation: {} } }

// Minimal valid ElicitRequestFormParams (message + requestedSchema required,
// per ElicitRequestFormParamsSchema types.d.ts:4961-5040).
const MINIMAL_FORM = {
  message: "Confirm action",
  requestedSchema: {
    type: "object" as const,
    properties: {
      confirm: { type: "boolean" as const, title: "Confirm" },
    },
  },
}

// No declared capabilities — reverse-proof tests. { capabilities: {} } sends
// an empty caps object during initialize (NOT undefined, which would trigger
// the default param and accidentally advertise roots+elicitation).
const NO_CAPS = { capabilities: {} }

// Create a linked in-process client/server pair. clientOptions defaults to the
// exact capabilities from src/mcp/index.ts; pass NO_CAPS for a client that
// declares no roots/elicitation (reverse-proof tests).
async function makePair(clientOptions: { capabilities: object } = CLIENT_CAPS) {
  const client = new Client({ name: "test-client", version: "1.0.0" }, clientOptions)
  const server = new Server({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return { client, server }
}

// Register the EXACT handlers from src/mcp/index.ts:547,550 on the client so
// the test exercises the real handler code patterns (not a hand-rolled stub).
function registerSrcHandlers(client: Client) {
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: `file://${process.cwd()}` }],
  }))
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "cancel" as const }))
}

async function closePair(client: Client, server: Server) {
  await Promise.all([client.close().catch(() => {}), server.close().catch(() => {})])
}

// ──────────────────────────────────────────────────────────────────────────
// L0: capabilities declaration correctness
// Verifies the client declares roots+elicitation AND the server receives them
// during the initialize handshake.
// ──────────────────────────────────────────────────────────────────────────
describe("L0: capabilities declaration", () => {
  test("server receives roots + elicitation capabilities from client", async () => {
    const { client, server } = await makePair()
    const caps = server.getClientCapabilities()
    expect(caps).toBeDefined()
    expect(caps!.roots).toBeDefined()
    expect(caps!.elicitation).toBeDefined()
    await closePair(client, server)
  })

  test("client without capabilities advertises none", async () => {
    const { client, server } = await makePair(NO_CAPS)
    const caps = server.getClientCapabilities()
    expect(caps?.roots).toBeUndefined()
    expect(caps?.elicitation).toBeUndefined()
    await closePair(client, server)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// L0 bonus: SDK enforces capability prerequisite at handler REGISTRATION
// (client/index.js assertRequestHandlerCapability:427). You cannot register a
// roots/elicitation handler without declaring the capability — a stronger
// guarantee than request-time rejection. Proves our src/mcp/index.ts:332
// capabilities declaration is a hard prerequisite for the :547,550 handlers.
// ──────────────────────────────────────────────────────────────────────────
describe("L0: registration-time capability enforcement", () => {
  test("setRequestHandler(ListRoots) throws without roots capability", () => {
    const client = new Client({ name: "t", version: "1" }, NO_CAPS)
    expect(() => client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [] }))).toThrow(
      /roots capability/,
    )
  })

  test("setRequestHandler(Elicitation) throws without elicitation capability", () => {
    const client = new Client({ name: "t", version: "1" }, NO_CAPS)
    expect(() => client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "cancel" }))).toThrow(
      /elicitation capability/,
    )
  })
})

// ──────────────────────────────────────────────────────────────────────────
// L1: bidirectional protocol contract (in-process server/client pair)
// The server actively sends ListRoots / elicitation requests; the client's
// src-mirrored handlers must respond correctly. This layer cannot be covered
// by mock transports (mocks only simulate client→server direction).
// ──────────────────────────────────────────────────────────────────────────
describe("L1: bidirectional protocol contract", () => {
  test("server.listRoots() receives a file:// uri from client handler", async () => {
    const { client, server } = await makePair()
    registerSrcHandlers(client)
    const result = await server.listRoots()
    expect(result.roots).toHaveLength(1)
    expect(result.roots[0].uri).toMatch(/^file:\/\//)
    await closePair(client, server)
  })

  test("ListRoots uri reflects process.cwd()", async () => {
    const { client, server } = await makePair()
    registerSrcHandlers(client)
    const result = await server.listRoots()
    expect(result.roots[0].uri).toBe(`file://${process.cwd()}`)
    await closePair(client, server)
  })

  test("server.elicitInput() receives {action: cancel} from client handler", async () => {
    const { client, server } = await makePair()
    registerSrcHandlers(client)
    const result = await server.elicitInput(MINIMAL_FORM)
    expect(result.action).toBe("cancel")
    await closePair(client, server)
  })

  test("elicitation response is fast — programmatic, non-blocking", async () => {
    const { client, server } = await makePair()
    registerSrcHandlers(client)
    const start = Date.now()
    await server.elicitInput(MINIMAL_FORM)
    const elapsed = Date.now() - start
    // Cancel is a synchronous return — it must NOT wait on any UI dialog or
    // timeout. 50ms ceiling covers in-process IPC + SDK zod validation only;
    // any real blocking (UI queue, 30s timeout) would blow past this.
    expect(elapsed).toBeLessThan(50)
    await closePair(client, server)
  })

  test("empty-object elicitation {} is Spring-AI compatible", async () => {
    // claude-code client.ts:1007-1009 documents that {form:{},url:{}} breaks
    // Java Spring AI servers. We use {} (empty) — verify it still lets the
    // server elicit form-mode input successfully.
    const { client, server } = await makePair()
    registerSrcHandlers(client)
    const result = await server.elicitInput(MINIMAL_FORM)
    expect(result.action).toBe("cancel")
    await closePair(client, server)
  })

  test("without roots capability, server.listRoots() rejects", async () => {
    // No handler registered — the server rejects before sending because the
    // client advertised no roots capability during initialize.
    const { client, server } = await makePair(NO_CAPS)
    await expect(server.listRoots()).rejects.toThrow()
    await closePair(client, server)
  })

  test("without elicitation capability, server.elicitInput() rejects", async () => {
    const { client, server } = await makePair(NO_CAPS)
    await expect(server.elicitInput(MINIMAL_FORM)).rejects.toThrow()
    await closePair(client, server)
  })
})
