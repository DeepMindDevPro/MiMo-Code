import { describe, test, expect } from "bun:test"
import { transcribeAudio } from "../src/cli/cmd/tui/util/voice"

const apiKey = process.env.JDCLOUD_API_KEY || "test-key"
const baseUrl = "http://ai-api.jdcloud.com/v1"
const model = "Doubao-bigmodel-realtime"

async function loadWavAsInt16(path: string): Promise<Int16Array> {
  const buf = await Bun.file(path).arrayBuffer()
  const header = new Uint8Array(buf.slice(0, 12))
  const isRiff = header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
  if (!isRiff) throw new Error(`not a WAV: ${path}`)
  let offset = 12
  let dataOffset = 0
  let dataLen = 0
  const view = new DataView(buf)
  while (offset < buf.byteLength - 8) {
    const chunkId = String.fromCharCode(
      view.getUint8(offset), view.getUint8(offset + 1),
      view.getUint8(offset + 2), view.getUint8(offset + 3),
    )
    const chunkSize = view.getUint32(offset + 4, true)
    if (chunkId === "data") { dataOffset = offset + 8; dataLen = chunkSize; break }
    offset += 8 + chunkSize
  }
  if (!dataOffset) throw new Error("no data chunk")
  const pcm = new Int16Array(buf.slice(dataOffset, dataOffset + dataLen))
  console.log(`  loaded ${path}: ${pcm.length} samples, ${dataLen} bytes`)
  return pcm
}

describe("Doubao-bigmodel-realtime ASR", () => {
  test("transcribes Chinese speech to text", async () => {
    const audio = await loadWavAsInt16("/tmp/test_asr.wav")
    console.log(`  model: ${model}`)
    const wsUrl = baseUrl.replace(/^https?/, "ws").replace(/\/+$/, "") + "/asr"
    console.log(`  endpoint: ${wsUrl} (WebSocket)`)
    console.log(`  samples: ${audio.length}`)
    console.log(`  duration: ~${(audio.length / 16000).toFixed(1)}s`)

    const t0 = Date.now()
    const text = await transcribeAudio({ audio, apiKey, baseUrl, model })
    const elapsed = Date.now() - t0

    console.log(`  elapsed: ${elapsed}ms`)
    console.log(`  result: "${text}"`)

    expect(text).not.toBeNull()
    expect(text!.length).toBeGreaterThan(0)
    expect(text).toContain("快速排序")
  }, 60_000)

  test("returns null on invalid API key", async () => {
    const audio = await loadWavAsInt16("/tmp/test_asr.wav")
    const text = await transcribeAudio({
      audio, apiKey: "invalid-key", baseUrl, model,
    })
    console.log(`  invalid key result: "${text}"`)
    expect(text).toBeNull()
  }, 60_000)
})
