// 并发测试运行器（2026-11-23 机制批）：test/*-cases.ts 全量并发执行，替代串行 && 链。
// 设计判据：①每套件独立进程（tmpdir/process.pid 隔离已全量铺），并发无共享态；
// ②失败即汇总非首败即停（串行链首败即停——并行语义取「全量跑完报全败」，信息更多）；
// ③输出按套件分段，失败套件末尾重放摘要，grep 友好。
import { readdirSync } from "node:fs"
import { spawn } from "node:child_process"
import { join } from "node:path"

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")
const dir = join(root, "test")
const files = readdirSync(dir).filter((f) => f.endsWith("-cases.ts")).sort()
const CONCURRENCY = 6

/** @type {{ file: string; code: number; tail: string[] }[]} */
const results = []
let next = 0
let running = 0
let failed = 0

function runOne(file) {
  running++
  const t0 = Date.now()
  // DEF-qqbot-20261123-1 R1：--preload 测试守卫——QQ_DATA_DIR 未设时重定向独立临时目录
  // （并发进程各拿各的 tmp，天然隔离），并断言 storageRoot 不落回 ~/.openqq（失败即停）。
  // 子进程形式必须是 `bun run --preload <文件> <套件>`：`bun --preload <文件> run <套件>` 在
  // bun 1.4.x 下只打印用法并以 0 退出——套件没跑却全绿，门禁形同虚设。
  const child = spawn(process.execPath, ["run", "--preload", "./test/guard.ts", join("test", file)], { cwd: root, shell: false })
  const tail = []
  let printedUsage = false
  const push = (d) => {
    for (const line of d.toString().split("\n")) {
      if (!line.trim()) continue
      if (line.startsWith("Usage: bun")) printedUsage = true
      tail.push(line)
      if (tail.length > 6) tail.shift()
    }
  }
  child.stdout.on("data", push)
  child.stderr.on("data", push)
  child.on("close", (code) => {
    running--
    // 子进程打印 bun 用法 = 套件没跑：退出码即便是 0 也判失败，杜绝「没跑却全绿」
    if (printedUsage) tail.unshift("子进程只打印了 bun 用法，套件未执行")
    results.push({ file, code: printedUsage ? 1 : (code ?? 1), tail })
    if (code !== 0) failed++
    while (running < CONCURRENCY && next < files.length) runOne(files[next++])
    if (next >= files.length && running === 0) finish(Date.now() - t0)
  })
}

function finish(elapsedMs) {
  const pass = results.filter((r) => r.code === 0).length
  console.log(`\ntest-runner: ${pass}/${results.length} suites pass (${Math.round(elapsedMs / 1000)}s, concurrency=${CONCURRENCY})`)
  for (const r of results.filter((x) => x.code !== 0)) {
    console.log(`\nFAIL ${r.file}`)
    for (const line of r.tail) console.log(`  ${line}`)
  }
  process.exit(failed === 0 ? 0 : 1)
}

while (next < Math.min(CONCURRENCY, files.length)) runOne(files[next++])
