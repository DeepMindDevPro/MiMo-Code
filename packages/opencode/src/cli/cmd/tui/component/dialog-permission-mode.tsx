import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useSDK } from "../context/sdk"
import { useTheme } from "../context/theme"
import type { Mode } from "@/permission/mode"

// §5.3 — Shift+Tab opens this selector instead of silently cycling, mirroring
// the popup-style mode picker (名称 + 描述 + 当前档高亮). Selection POSTs to
// /permission/mode; ModeChanged event syncs the footer badge via sync store.

export const PERMISSION_MODE_ORDER: Mode[] = ["default", "acceptEdits", "plan", "auto", "bypass"]

const MODE_META: Record<Mode, { title: string; description: string }> = {
  default: {
    title: "谨慎模式 default",
    description: "仅规则自动放行，写入和命令均需确认",
  },
  acceptEdits: {
    title: "文件自动模式 acceptEdits",
    description: "自动批准文件读写，命令执行仍需确认",
  },
  plan: {
    title: "规划模式 plan",
    description: "只读规划：写操作直接拒绝，仅允许读取与分析",
  },
  auto: {
    title: "AI 自动判断 auto",
    description: "自动执行大部分操作，仅危险命令需确认",
  },
  bypass: {
    title: "完全访问 bypass",
    description: "自动批准所有操作（deny 规则与危险命令检查仍生效）",
  },
}

export function DialogPermissionMode(props: { sessionID: string; current: Mode }) {
  const sdk = useSDK()
  const dialog = useDialog()
  const { theme } = useTheme()

  async function apply(mode: Mode) {
    try {
      await (sdk.fetch ?? fetch)(`${sdk.url}/permission/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionID: props.sessionID, mode }),
      })
    } catch {
      // fail-silent: mode just doesn't change (same policy as the old cycle)
    }
  }

  const options: DialogSelectOption<Mode>[] = PERMISSION_MODE_ORDER.map((mode) => ({
    title: MODE_META[mode].title,
    description: MODE_META[mode].description,
    value: mode,
    bg: mode === "bypass" ? theme.error : mode === "plan" ? theme.success : undefined,
    onSelect: () => {
      void apply(mode)
      dialog.clear()
    },
  }))

  return (
    <DialogSelect
      title="权限模式"
      hint="Shift+Tab 切换 · Enter 确认 · Esc 取消"
      options={options}
      current={props.current}
      skipFilter={true}
      onSelect={(option) => {
        void apply(option.value)
        dialog.clear()
      }}
    />
  )
}