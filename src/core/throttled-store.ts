// @input:  fs（原子写：临时文件 + rename）
// @output: createThrottledStore
// @pos:    core - 小型落盘账本骨架：启动加载、内存修改、节流原子落盘
//
// 供进程内读多写多、可容忍最近一小段丢失的账本使用（入站重放账、已发消息索引）。
// IO 失败只报 onError、不向业务抛错：账本不可用时业务照常进行——宁可少拦，不可丢消息。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs"
import { dirname } from "path"

export interface ThrottledStore<T> {
  /** 当前内存值；调用方直接修改后调 markDirty 或 flushSoon */
  readonly value: T
  markDirty(): void
  /** 立即落盘，忽略节流窗 */
  flush(): void
  /** 标脏并安排落盘：节流窗已过立即写，否则在窗到点时写 */
  flushSoon(): void
  /** 收尾：有脏数据立即落盘并取消定时器 */
  close(): void
}

export function createThrottledStore<T>(opts: {
  filePath: string
  defaultValue: () => T
  /** 文件内容解析；返回 undefined 表示内容无效，按默认值起步 */
  parse?: (raw: string) => T | undefined
  throttleMs?: number
  onError?: (operation: "load" | "save", error: unknown) => void
}): ThrottledStore<T> {
  const throttleMs = opts.throttleMs ?? 2_000
  const parse = opts.parse ?? ((raw: string) => JSON.parse(raw) as T)
  let value: T
  try {
    value = parse(readFileSync(opts.filePath, "utf-8").replace(/^\uFEFF/, "")) ?? opts.defaultValue()
  } catch (error) {
    value = opts.defaultValue()
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") opts.onError?.("load", error)
  }
  let dirty = false
  let lastFlushAt = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  function flush(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!dirty) return
    try {
      mkdirSync(dirname(opts.filePath), { recursive: true })
      const tmp = `${opts.filePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
      renameSync(tmp, opts.filePath)
      dirty = false
      lastFlushAt = Date.now()
    } catch (error) {
      opts.onError?.("save", error)
    }
  }

  return {
    get value() {
      return value
    },
    markDirty() {
      dirty = true
    },
    flush,
    flushSoon() {
      dirty = true
      const wait = lastFlushAt + throttleMs - Date.now()
      if (wait <= 0) {
        flush()
        return
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = null
          flush()
        }, wait)
        timer.unref?.()
      }
    },
    close() {
      flush()
    },
  }
}
