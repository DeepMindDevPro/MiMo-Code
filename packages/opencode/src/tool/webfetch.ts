import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import { parseHTML } from "linkedom"
import { Defuddle } from "defuddle/node"
import DESCRIPTION from "./webfetch.txt"
import { isImageAttachment } from "@/util/media"
import { safeFetch } from "@/util/ssrf"

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024 // 5MB
const DEFAULT_TIMEOUT = 30 * 1000 // 30 seconds
const MAX_TIMEOUT = 120 * 1000 // 2 minutes

const parameters = z.object({
  url: z.string().describe("The URL to fetch content from"),
  format: z
    .enum(["text", "markdown", "html"])
    .default("markdown")
    .describe("The format to return the content in (text, markdown, or html). Defaults to markdown."),
  timeout: z.number().describe("Optional timeout in seconds (max 120)").optional(),
})

export const WebFetchTool = Tool.define(
  "webfetch",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters,
      execute: (params: z.infer<typeof parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.url.startsWith("http://") && !params.url.startsWith("https://")) {
            throw new Error("URL must start with http:// or https://")
          }

          yield* ctx.ask({
            permission: "webfetch",
            patterns: [params.url],
            always: ["*"],
            metadata: {
              url: params.url,
              format: params.format,
              timeout: params.timeout,
            },
          })

          const timeout = Math.min((params.timeout ?? DEFAULT_TIMEOUT / 1000) * 1000, MAX_TIMEOUT)

          console.log(`[webfetch] start url=${params.url} format=${params.format} timeout=${timeout}ms`)

          let acceptHeader = "*/*"
          switch (params.format) {
            case "markdown":
              acceptHeader = "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"
              break
            case "text":
              acceptHeader = "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1"
              break
            case "html":
              acceptHeader =
                "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1"
              break
            default:
              acceptHeader =
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
          }
          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: acceptHeader,
            "Accept-Language": "en-US,en;q=0.9",
          }


          // P0: safeFetch does manual redirect following with per-hop assertSafeUrl,
          // closing the redirect-to-internal-IP bypass that auto-follow + final-
          // URL-only validation had (the historical effect HttpClient auto-follow
          // checked only response.source.url at the end).
          const response = yield* Effect.promise(() =>
            safeFetch(params.url, {
              headers,
              signal: AbortSignal.timeout(timeout),
            }),
          )

          if (!response.ok) {
            console.log(`[webfetch] fetch_failed status=${response.status} ${response.statusText}`)
            throw new Error(`Request failed: ${response.status} ${response.statusText}`)
          }

          const contentLength = response.headers.get("content-length")
          if (contentLength && parseInt(contentLength) > MAX_RESPONSE_SIZE) {
            console.log(`[webfetch] too_large content-length=${contentLength}`)
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const arrayBuffer = yield* Effect.promise(() => response.arrayBuffer())
          if (arrayBuffer.byteLength > MAX_RESPONSE_SIZE) {
            console.log(`[webfetch] too_large actual=${arrayBuffer.byteLength}`)
            throw new Error("Response too large (exceeds 5MB limit)")
          }

          const contentType = response.headers.get("content-type") || ""
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || ""
          const title = `${params.url} (${contentType})`

          console.log(
            `[webfetch] fetched status=${response.status} bytes=${arrayBuffer.byteLength} mime=${mime}`,
          )

          if (isImageAttachment(mime)) {
            console.log(`[webfetch] image_attachment mime=${mime}`)
            const base64Content = Buffer.from(arrayBuffer).toString("base64")
            return {
              title,
              output: "Image fetched successfully",
              metadata: {},
              attachments: [
                {
                  type: "file" as const,
                  mime,
                  url: `data:${mime};base64,${base64Content}`,
                },
              ],
            }
          }

          const content = new TextDecoder().decode(arrayBuffer)
          const isHtml =
            contentType.includes("text/html") || contentType.includes("application/xhtml+xml")

          // Non-HTML (plain text, json, svg, xml): return as-is, no extraction.
          if (!isHtml) {
            console.log(`[webfetch] non_html_passthrough mime=${mime} len=${content.length}`)
            return { output: content, title, metadata: {} }
          }

          // html format: caller wants original structure, skip extraction.
          if (params.format === "html") {
            console.log(`[webfetch] html_passthrough len=${content.length}`)
            return { output: content, title, metadata: {} }
          }

          // P1: defuddle main-content extraction — single markdown:true pass
          // yields cleaned markdown (boilerplate/nav/ads removed); text format
          // strips markdown syntax off it. Replaces bare turndown which kept
          // full-page noise, and adds structured metadata.
          const extracted = yield* Effect.promise(() => extractMainContent(content, params.url))

          // Signal bridge: when defuddle yields little content AND the raw HTML
          // carries a SPA framework marker (or is near-empty), emit a routing
          // signal so the LLM switches to playwright_browser_navigate instead of
          // retrying webfetch. Keeps webfetch light — no bundled browser.
          const strippedLen = extracted.markdown.replace(/\s/g, "").length
          const hasSpaMarker =
            /id="__next"|id="__NEXT_DATA__"|id="__nuxt"|window\.__NUXT__|data-reactroot|data-v-app|window\.__INITIAL_STATE__|id="root"\s+data-reactroot/i.test(
              content,
            )
          const hasWebComponentShell = RegExp(
            "<[a-z]+-[a-z]+[^>]*></[a-z]+-[a-z]+>|/@vite/client|mount-fallback|<div id=\"root\"></div>|<div id=\"app\"></div>",
            "i",
          ).test(content)
          const isFallbackOnly = /mount-fallback|did not (start|load|render)|app (did not|failed to)/i.test(
            extracted.markdown,
          )

          // defuddle's wordCount counts natural-language words only (no HTML
          // tags), so it's a more authoritative "no real prose" signal than
          // strippedLen which includes markup like <iframe>. e.g. bilibili video
          // pages ship __INITIAL_STATE__ (spaMarker) but defuddle wordCount=0 —
          // strippedLen=207 (iframe tag chars) wrongly passes the 200 threshold.
          const wordCount = typeof extracted.metadata.wordCount === "number" ? extracted.metadata.wordCount : 0

          console.log(
            `[webfetch] defuddle_done strippedLen=${strippedLen} wordCount=${wordCount} metaKeys=${Object.keys(extracted.metadata).length} spaMarker=${hasSpaMarker} webComponent=${hasWebComponentShell} fallbackOnly=${isFallbackOnly}`,
          )

          // Fire when: (a) near-empty + SPA marker, (b) near-empty alone (<50),
          // (c) content is just a mount-fallback notice, or
          // (d) defuddle reports near-zero natural-language words — covers SPA
          //     shells (bilibili __INITIAL_STATE__) AND anti-bot gate pages
          //     (weibo "Sina Visitor System") where static HTML carries no real
          //     prose. Both need a browser to reach the actual content.
          if (
            (strippedLen < 200 && (hasSpaMarker || hasWebComponentShell)) ||
            strippedLen < 50 ||
            (isFallbackOnly && strippedLen < 500) ||
            wordCount < 10
          ) {
            const branch =
              strippedLen < 50
                ? "near_empty"
                : isFallbackOnly && strippedLen < 500
                  ? "fallback_only"
                  : hasSpaMarker && wordCount < 10
                    ? "spa_no_prose"
                    : wordCount < 10
                      ? "no_prose"
                      : "spa_marker"
            console.log(`[webfetch] signal_fired reason=spa_detected branch=${branch} extractedLen=${strippedLen} wordCount=${wordCount}`)
            return {
              output:
                "Page appears to be a client-side rendered SPA or an anti-bot gate page; static extraction returned little readable content. Use the playwright browser tools (e.g. browser_navigate) to render and read it.",
              title,
              metadata: {
                rendered: false,
                reason: "spa_detected",
                extractedLen: strippedLen,
              },
            }
          }

          console.log(`[webfetch] return_markdown len=${extracted.markdown.length} format=${params.format}`)
          return {
            output: params.format === "text" ? markdownToText(extracted.markdown) : extracted.markdown,
            title,
            metadata: extracted.metadata,
          }
        }).pipe(Effect.orDie),
    }
  }),
)


type Extracted = { markdown: string; metadata: Record<string, unknown> }

async function extractMainContent(html: string, url: string): Promise<Extracted> {
  try {
    const { document } = parseHTML(html)
    const result = await Defuddle(document, url, { markdown: true, useAsync: false })
    const markdown = result.content?.trim() || html
    const metadata: Record<string, unknown> = {}
    if (result.title) metadata.title = result.title
    if (result.author) metadata.author = result.author
    if (result.description) metadata.description = result.description
    if (result.site) metadata.site = result.site
    if (result.domain) metadata.domain = result.domain
    if (result.published) metadata.published = result.published
    if (result.wordCount) metadata.wordCount = result.wordCount
    if (result.language) metadata.language = result.language
    console.log(
      `[webfetch] defuddle_ok wordCount=${result.wordCount ?? "?"} title=${result.title ? "yes" : "no"} site=${result.site ?? "?"}`,
    )
    return { markdown, metadata }
  } catch (e) {
    console.log(`[webfetch] defuddle_fail err=${(e as Error).message.slice(0, 120)} — fallback to raw`)
    // Malformed HTML or defuddle failure: fall back to raw content so the
    // tool never returns nothing.
    return { markdown: html, metadata: {} }
  }
}

function markdownToText(md: string): string {
  return md
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^>\s+/gm, "")
    .replace(/^---+$/gm, "")
    .trim()
}
