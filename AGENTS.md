- Use MiMoCode Compose skills when available, otherwise use superpowers skill if installed.
- To regenerate the JavaScript SDK, run `./packages/sdk/js/script/build.ts`.
- ALWAYS USE PARALLEL TOOLS WHEN APPLICABLE.
- The default branch in this repo is `main`.
- CI triggers on both `main` and `dev` branches.
- Prefer automation: execute requested actions without confirmation unless blocked by missing info or safety/irreversibility.

## Core Focus (as of 2025-06-18)

Our core development focus is the **TUI** (terminal UI) implementation in `packages/opencode/src/cli/cmd/tui/`. We do not currently provide support for Web or App interfaces. All operations should default to checking the TUI implementation first.

## PDF 处理流程

当用户上传 PDF 文件时，按以下顺序处理：

1. 调用 `pdfparse_parse` 提取结构化内容（本地、秒级、免费）。不要对 PDF 使用 `read`（二进制）或 `bash pdftotext`（丢失表格结构）。
2. 先检查 `is_encrypted`：若 true 则提示用户"PDF 加密无法解析"，终止。
3. 阅读返回的 `pages[].hint`、`complexity_score`、`need_columns`、`action`（action 已算好路由，直接执行）：
   - `action="zero_vlm"` → 直接用 `markdown` 字段，零 VLM 调用。
   - `action="columns_skip_vlm"` → 用 `columns[]` 推理泳道结构，跳 VLM。
   - `action="ocr_skip_vlm"` → 用 `ocr_text`（chi_sim 中文 OCR），跳 VLM。
   - `action="single_vlm"` → 调 1 个 VLM：中文图调 `diagram-vision-kimi`，IT 图调 `diagram-vision-claude`。
   - `action="doubao_single"` → 调 `diagram-vision-doubao`（draw>150 kimi 必败区，doubao 单发）。
   - `action="cross_kimi_claude"` → **kimi+claude 并行交叉验证**（score≥0.7, draw≤150）：kimi 取 components + claude 取 flows/states，agent 聚合取并集/交集，不一致项放入 open_questions。
   - `action="cross_doubao_claude"` → **doubao+claude 并行交叉验证**（score≥0.7, draw>150）：doubao 取 components + claude 取 flows/states，agent 聚合同上。
   - `action="kimi_vlm"` → 调 `diagram-vision-kimi`（UI 截图/扫描流程图）。
   - `hint="likely_flowchart"` 且 action 非 zero/columns → 先读 `columns[]` 判断图类型：含中文业务词→中文图，含英文技术词→IT 图（影响 single_vlm 选 kimi 还是 claude）。
 4. VLM 失败时按 fallback 链切换（MCP 内部自动处理重试+降级）：
     - cross_doubao_claude / doubao_single：doubao→kimi(K2.7→K2.6)→claude
     - cross_kimi_claude / single_vlm(中文) / kimi_vlm：kimi(K2.7→K2.6)→minimax→claude
     - single_vlm(IT)：claude→kimi(K2.7→K2.6)→minimax
  5. K2.6/claude/minimax/doubao 走内部 LLM 网关（免费，需内部鉴权）；K2.7 走内部 LLM 代理（Bearer 鉴权）。无需 Anthropic API key。内置重试（2次）+ 错误矩阵降级。
 6. 整合结果后进入代码生成。

## Excel 处理流程

当用户上传 Excel(xlsx/xls) 文件时，按以下顺序处理：

1. 调用 `excelparse_parse` 提取结构化内容（本地 openpyxl，秒级，免费）。不要对 Excel 使用 `read`（二进制，会拒绝）或 `bash` 直接解析（丢失合并单元格结构）。
2. `action="parse"`（默认）返回 `route` 字段决定后续：
   - `route="full"`（小表，估算 < 200K tokens，占 GLM-5.2 1M 上下文 20%）→ 直接用 `markdown` 字段，1 轮搞定。合并单元格已向下填充，表头已识别。
   - `route="recon"`（大表）→ 用 `sheets[]` 侦察报告（sheet 地图+列名+合并区域+估算 tokens）+ `sample_md` 样本，再按需调 `summary`/`filter`/`sample`。
3. 聚合/筛选类问题（"统计/计数/找符合条件的"）：即使小表也优先用 `summary(by, agg)` 或 `filter(where)` 求精度，避免模型心算出错。代码精确执行零误差。
4. 非常规分析（语义化接口覆盖不到的）：用 `Bash` + `python` + `openpyxl`，`recon` 报告已给足列名/合并区域等"地图"。
5. excelparse MCP 走本地 python3 + openpyxl，无外部 API 调用，无费用。

## 网页访问处理流程

当用户要求访问网页 / 抓取 URL / 查看某网站内容时，按以下三层路由处理：

1. **默认用 `webfetch`**（本地、免费、快）。它做静态 HTML 抓取 + defuddle 主内容提取（去 nav/sidebar/ads），返回 clean markdown + 结构化 metadata（title/author/published 等）。90% 的服务端渲染页面这一步就够了。
2. **收到 SPA 信号则切换浏览器**：若 `webfetch` 返回的 `metadata` 含 `{rendered: false, reason: "spa_detected"}`（说明页面是客户端渲染的 SPA，静态 HTML 无正文），**不要重试 webfetch**（同 URL 会返回同样空结果）。改用已集成的 playwright 浏览器工具：
   - `playwright_browser_navigate` 打开 URL → `playwright_browser_snapshot` 读渲染后的 accessibility tree（文本，免视觉模型）
   - 需要自定义等待/滚动/执行 JS 时用 `playwright_browser_run_code_unsafe`
   - 需要截图用 `playwright_browser_take_screenshot`
3. **PDF 用 `pdfparse_parse`**（见上方「PDF 处理流程」），不要用 webfetch 抓 PDF（utf8 乱码）。
4. **联网搜索用 `websearch`**（mimo 后端 > Exa MCP > 兜底），不是 webfetch。

判断顺序：用户给 URL → webfetch →（SPA 信号）→ playwright 浏览器工具。不要跳过 webfetch 直接上浏览器（慢 10-50×），也不要在收到 spa_detected 后还重试 webfetch。

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

## Testing

- Avoid mocks as much as possible
- Test actual implementation, do not duplicate logic into tests
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package dirs like `packages/opencode`.

## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for `codegraph_explore` BEFORE grep/find or reading files when you need to understand or locate code. If there is no `.codegraph/` directory, skip CodeGraph entirely.

## Type Checking

- Always run `bun typecheck` from package directories (e.g., `packages/opencode`), never `tsc` directly.

## Decision Discipline

- Before non-trivial implementation, state assumptions explicitly. If multiple interpretations exist, present them — don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- "Prefer automation" applies to execution, not to design decisions — when the approach itself is ambiguous, ask first.
