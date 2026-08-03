/**
 * GLM-5.2 `<think>` inline-tag splitter.
 *
 * ## Why this exists
 * The JD internal GLM-5.2 proxy (providerID `glm52`, Anthropic protocol) has a
 * quirk: instead of emitting reasoning through the Anthropic `thinking`
 * content_block (which the AI SDK maps to `reasoning-*` stream events), it
 * inlines the entire chain-of-thought into the normal TEXT stream, wrapped in
 * literal `<think>...</think>` tags. Example wire behaviour observed in
 * production logs:
 *
 *     text-delta "<think>The user is asking..."   ← reasoning leaks into text
 *     text-delta "</think>"
 *     text-delta "2"                               ← the actual answer
 *
 * Two failure modes result if left unhandled:
 *   1. The `<think>...</think>` reasoning pollutes the visible answer text.
 *   2. When the model produces ONLY `<think>...</think>` and no post-tag answer,
 *      the text part (after conceptually stripping the tag) is empty, so
 *      `classifyAssistantStep` routes it to `glm52-empty-output`.
 *
 * ## What this does
 * A small streaming state machine that rewrites the AI SDK `fullStream` events
 * for glm52 ONLY:
 *   - Text inside `<think>...</think>` is re-emitted as `reasoning-*` events.
 *   - Text outside the tags stays as `text-*` events.
 * The tag markers themselves are consumed (never surfaced to the user).
 *
 * ## Robustness
 *   - Tags may be split across multiple `text-delta` chunks (e.g. `<th` + `ink>`),
 *     so a small tail buffer holds any partial-tag suffix until it can be
 *     resolved.
 *   - Multiple `<think>` blocks in one text stream are handled.
 *   - Unclosed `<think>` (no `</think>` before `text-end`) is flushed as
 *     reasoning and the reasoning block is closed at `text-end`.
 *   - Non-glm52 streams are passed through untouched (identity).
 *
 * This module is intentionally provider-gated at the call site: it must only be
 * wired in when `providerID === "glm52"` so that gpt55 / kimi-jd (which share
 * `@ai-sdk/anthropic`) are never affected.
 */

// The AI SDK v5 fullStream events we care about. We keep the type loose (the
// upstream union is large and version-dependent); we only structurally touch
// the text-* events and synthesize reasoning-* events with the same shape the
// session processor already consumes (see processor.ts text-*/reasoning-*).
export interface StreamPartLike {
  type: string
  id?: string
  text?: string
  providerMetadata?: unknown
  [k: string]: unknown
}

const OPEN_TAG = "<think>"
const CLOSE_TAG = "</think>"

/**
 * Longest suffix of `s` that is a strict prefix of `tag` (excluding the full
 * tag itself). Used to detect a partial tag split across delta boundaries so we
 * can hold it back rather than emit it as visible text.
 *
 * e.g. partialTagSuffixLen("answer <th", "<think>") === 3  (the "<th")
 */
function partialTagSuffixLen(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1)
  for (let len = max; len > 0; len--) {
    if (s.slice(s.length - len) === tag.slice(0, len)) return len
  }
  return 0
}

/**
 * Create a stateful splitter for one logical stream (one model turn).
 *
 * Call `split(event)` for each fullStream event in order; it returns the
 * (possibly rewritten / expanded / suppressed) list of events to forward
 * downstream. The returned events preserve original ordering.
 */
export function createGlm52ThinkSplitter() {
  // Are we currently inside a <think> block?
  let inThink = false
  // Tail buffer holding a possible partial open/close tag straddling deltas.
  let pending = ""
  // Whether a text-start has been emitted for the current visible text block.
  let textStarted = false
  // The AI SDK text block id (reused for our synthesized text events).
  let textId: string | undefined
  // Synthesized reasoning block id + whether reasoning-start was emitted.
  let reasoningId: string | undefined
  let reasoningStarted = false
  // Monotonic counter so each <think> block gets a unique reasoning block id.
  let reasoningCounter = 0

  function newReasoningId(baseId: string | undefined): string {
    return `${baseId ?? "glm52"}-think-${reasoningCounter++}`
  }

  function ensureTextStart(baseEvent: StreamPartLike, out: StreamPartLike[]) {
    if (!textStarted) {
      out.push({ type: "text-start", id: textId, providerMetadata: baseEvent.providerMetadata })
      textStarted = true
    }
  }

  function ensureReasoningStart(baseEvent: StreamPartLike, out: StreamPartLike[]) {
    if (!reasoningStarted) {
      if (!reasoningId) reasoningId = newReasoningId(textId)
      out.push({ type: "reasoning-start", id: reasoningId, providerMetadata: baseEvent.providerMetadata })
      reasoningStarted = true
    }
  }

  function endReasoning(baseEvent: StreamPartLike, out: StreamPartLike[]) {
    if (reasoningStarted && reasoningId) {
      out.push({ type: "reasoning-end", id: reasoningId, providerMetadata: baseEvent.providerMetadata })
    }
    reasoningStarted = false
    reasoningId = undefined
  }

  function emitText(text: string, baseEvent: StreamPartLike, out: StreamPartLike[]) {
    if (!text) return
    ensureTextStart(baseEvent, out)
    out.push({ type: "text-delta", id: textId, text, providerMetadata: baseEvent.providerMetadata })
  }

  function emitReasoning(text: string, baseEvent: StreamPartLike, out: StreamPartLike[]) {
    if (!text) return
    ensureReasoningStart(baseEvent, out)
    out.push({ type: "reasoning-delta", id: reasoningId, text, providerMetadata: baseEvent.providerMetadata })
  }

  /**
   * Process an accumulated string (pending + incoming) through the state
   * machine, emitting text/reasoning deltas and consuming tag markers. Leaves a
   * possible partial-tag tail in `pending` for the next chunk (unless `flush`).
   */
  function consume(chunk: string, baseEvent: StreamPartLike, out: StreamPartLike[], flush: boolean) {
    let buf = pending + chunk
    pending = ""

    // Loop until we cannot make progress without more input.
    // eslint-disable-next-line no-constant-condition
    while (buf.length > 0) {
      if (!inThink) {
        const openIdx = buf.indexOf(OPEN_TAG)
        if (openIdx === -1) {
          // No full open tag. Emit everything except a possible partial tag tail.
          if (flush) {
            emitText(buf, baseEvent, out)
            buf = ""
          } else {
            const keep = partialTagSuffixLen(buf, OPEN_TAG)
            emitText(buf.slice(0, buf.length - keep), baseEvent, out)
            pending = buf.slice(buf.length - keep)
            buf = ""
          }
        } else {
          // Emit text before the tag, consume the tag, switch to think mode.
          emitText(buf.slice(0, openIdx), baseEvent, out)
          buf = buf.slice(openIdx + OPEN_TAG.length)
          inThink = true
        }
      } else {
        const closeIdx = buf.indexOf(CLOSE_TAG)
        if (closeIdx === -1) {
          if (flush) {
            emitReasoning(buf, baseEvent, out)
            buf = ""
          } else {
            const keep = partialTagSuffixLen(buf, CLOSE_TAG)
            emitReasoning(buf.slice(0, buf.length - keep), baseEvent, out)
            pending = buf.slice(buf.length - keep)
            buf = ""
          }
        } else {
          // Emit reasoning before the close tag, consume it, close reasoning.
          emitReasoning(buf.slice(0, closeIdx), baseEvent, out)
          buf = buf.slice(closeIdx + CLOSE_TAG.length)
          inThink = false
          endReasoning(baseEvent, out)
        }
      }
    }
  }

  function split(event: StreamPartLike): StreamPartLike[] {
    const out: StreamPartLike[] = []
    switch (event.type) {
      case "text-start":
        // Capture the id; defer emitting until we actually have visible text so
        // that a pure-<think> block never produces an empty text part.
        textId = event.id
        textStarted = false
        return out

      case "text-delta":
        consume(typeof event.text === "string" ? event.text : "", event, out, false)
        return out

      case "text-end": {
        // Flush any buffered partial tag / trailing content.
        consume("", event, out, true)
        // If we ended still inside a <think> (unclosed), close reasoning.
        if (inThink) {
          endReasoning(event, out)
          inThink = false
        }
        // Close the visible text block only if we opened one.
        if (textStarted) {
          out.push({ type: "text-end", id: textId, providerMetadata: event.providerMetadata })
        }
        textStarted = false
        textId = undefined
        return out
      }

      default:
        // Pass through everything else (start, finish, reasoning-*, tool-*, …).
        out.push(event)
        return out
    }
  }

  return { split }
}