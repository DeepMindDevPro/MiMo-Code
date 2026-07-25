import { Database } from "bun:sqlite"
const db = new Database("/Users/gechunfa1/Documents/ai-code/ai_coding_agent/MiMo-Code/.dev-home/data/mimicode.db")
db.run("PRAGMA busy_timeout = 5000")

const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
console.log("tables:", tables.map((t: any) => t.name).join(", "))

const partCount = db.query("SELECT COUNT(*) as c FROM part").get() as any
console.log("part count:", partCount?.c)

const rows = db.query(`
  SELECT 
    LOWER(json_extract(data, '$.tool')) AS tool,
    json_extract(data, '$.state.status') AS status,
    COUNT(*) AS cnt
  FROM part
  WHERE json_extract(data, '$.type') = 'tool'
  GROUP BY tool, status
`).all() as any[]

const stats: Record<string, any> = {}
for (const r of rows) {
  if (!stats[r.tool]) stats[r.tool] = { total: 0, error: 0, completed: 0, running: 0, pending: 0 }
  stats[r.tool].total += r.cnt
  if (r.status === "error") stats[r.tool].error += r.cnt
  if (r.status === "completed") stats[r.tool].completed += r.cnt
  if (r.status === "running") stats[r.tool].running += r.cnt
  if (r.status === "pending") stats[r.tool].pending += r.cnt
}

console.log("\n=== 工具失败率 (total>=10, 按失败率降序) ===")
console.log("tool                         total   error  running  fail%")
console.log("----------------------------------------------------------")
const sorted = Object.entries(stats)
  .filter(([, s]: any) => s.total >= 10)
  .sort((a: any, b: any) => b[1].error / b[1].total - a[1].error / a[1].total)
for (const [tool, s] of sorted as any[]) {
  const fp = (s.error / s.total * 100).toFixed(1)
  console.log(`${tool.padEnd(28)} ${String(s.total).padStart(6)}  ${String(s.error).padStart(5)}  ${String(s.running).padStart(7)}  ${fp.padStart(5)}%`)
}

console.log("\n=== actor error 完整样本 (全部) ===")
const actorErrors = db.query(`
  SELECT session_id, json_extract(data, '$.callID') AS call_id, data
  FROM part
  WHERE json_extract(data, '$.type') = 'tool'
    AND json_extract(data, '$.tool') = 'actor'
    AND json_extract(data, '$.state.status') = 'error'
`).all() as any[]

for (let i = 0; i < actorErrors.length; i++) {
  const e = actorErrors[i]
  const d = JSON.parse(e.data)
  console.log(`\n--- actor error #${i + 1} (callID=${e.call_id}, session=${e.session_id?.slice(-12)}) ---`)
  console.log("state.input:", JSON.stringify(d.state?.input))
  console.log("state.error:", JSON.stringify(d.state?.error)?.slice(0, 600))
}

console.log("\n=== workflow error 完整样本 (对照, workflow 也是嵌套 operation schema) ===")
const wfErrors = db.query(`
  SELECT session_id, json_extract(data, '$.callID') AS call_id, data
  FROM part
  WHERE json_extract(data, '$.type') = 'tool'
    AND json_extract(data, '$.tool') = 'workflow'
    AND json_extract(data, '$.state.status') = 'error'
`).all() as any[]

for (let i = 0; i < Math.min(wfErrors.length, 5); i++) {
  const e = wfErrors[i]
  const d = JSON.parse(e.data)
  console.log(`\n--- workflow error #${i + 1} (callID=${e.call_id}) ---`)
  console.log("state.input:", JSON.stringify(d.state?.input)?.slice(0, 300))
  console.log("state.error:", JSON.stringify(d.state?.error)?.slice(0, 400))
}
