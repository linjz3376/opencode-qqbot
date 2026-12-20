// 一键安装到全局插件目录（2026-11-02 改版：全量包安装，用户拍板形态）：
//   ~/.config/opencode/plugins/opencode-qqbot/ = npm 发布包的完整解包
//   （package.json + bin/ + src/ + dist/ + README + tsconfig）
// 即"模拟插件形态"：整个安装物就是一个官方插件目录；插件加载走 exports "."，
// 独立服务由插件从包内 dist/openqq-bot.js 拉起，全部文件自足，不引用任何外部路径。
// 手段：npm pack + tar 解包（与应用者收到的内容逐字节一致）。构建不在这里：由 package.json 的
// deploy:plugin 先把 dist 构建好再调本脚本；本脚本开头与解包后各校验一次产物齐全，缺一不可部署。
import { rmSync, mkdirSync, readdirSync, existsSync } from "fs"
import { join } from "path"
import { homedir } from "os"
import { spawnSync } from "child_process"

// 目标目录可用 env 覆盖（演练/测试用）；缺省为全局插件目录
const targetDir = process.env.OPENCODE_QQBOT_PLUGIN_DIR ?? join(homedir(), ".config", "opencode", "plugins", "opencode-qqbot")
const repo = process.cwd()

// 构建产物必须已在打包源里。「先构建再部署」的顺序只写在 package.json 的 deploy:plugin 里，直接运行本脚本会跳过构建，
// 打出一个没有 dist 的包；而下面的哈希对账只比「两边都有的文件」，查不出两边都缺（2026-12-19 实证：插件目录被清成没有 dist，
// 插件入口与看门狗脚本缺失约 1 分钟）。所以这里与解包后各查一次，缺一不可部署。
const REQUIRED_ARTIFACTS = [
  "dist/openqq-bot.js",
  "dist/openqq-cli.js",
  "dist/openqq-watchdog.js",
  "dist/opencode-qqbot-plugin.js",
  "dist/notify-cli.js",
]
const missingInSource = REQUIRED_ARTIFACTS.filter((rel) => !existsSync(join(repo, rel)))
if (missingInSource.length > 0) {
  console.error(`打包源缺少构建产物：${missingInSource.join("、")}——请用 bun run deploy:plugin（先构建再部署），不要直接运行本脚本`)
  process.exit(1)
}

// 1. 打包（prepublishOnly 自动构建 dist 双产物）
const pack = spawnSync("npm", ["pack"], { cwd: repo, encoding: "utf-8" })
if (pack.status !== 0) {
  console.error("npm pack 失败：", pack.stderr || pack.stdout)
  process.exit(1)
}
const tgz = pack.stdout.trim().split("\n").pop()
console.log(`打包完成：${tgz}`)

// 2. 清空目标目录（含旧单文件/双 bundle 形态残留）并重建
// 2026-11-19 加固（owner 当轮授权）：整树 rm 遇 EBUSY（运行中实例驻留目录/宿主 watcher
// 持目录节点锁）时降级为逐子项清理——Windows 对目录节点的独占锁通常不阻塞子项删除
// （实证：空壳事故中 rmdir 删光了子项、只对目录节点失败；文件创建/探测正常）。
// 清理不净的残留由第 5 步哈希对账闸兜底（不一致即中止，绝不带病部署）。
try {
  rmSync(targetDir, { recursive: true, force: true })
} catch (error) {
  const code = error && error.code ? error.code : ""
  console.warn(`整树清理失败（${code}），降级为逐子项清理：${(error && error.message) || error}`)
  try {
    for (const name of readdirSync(targetDir)) {
      try {
        rmSync(join(targetDir, name), { recursive: true, force: true })
      } catch (childError) {
        console.warn(`  子项清理跳过（占用中，交给哈希对账闸）：${name} — ${(childError && childError.code) || childError}`)
      }
    }
  } catch {
    /* 目录不可读则交给后续 mkdir/tar 报错 */
  }
}
mkdirSync(targetDir, { recursive: true })

// 3. 解包（-C 目标目录本身 + strip package/ 前缀；tar=系统 bsdtar，Win10+ 自带）
const tar = spawnSync("tar", ["-xzf", join(repo, tgz), "-C", targetDir, "--strip-components=1"], {
  encoding: "utf-8",
})
rmSync(join(repo, tgz), { force: true })
if (tar.status !== 0) {
  console.error("解包失败：", tar.stderr)
  process.exit(1)
}

const installed = readdirSync(targetDir)

// 5) design §3.9 哈希对账（版本同一性）：解包落盘须与打包源逐文件一致。
// 覆盖 package.json/index.js shim 之前校验（这两件是 loader 兼容层，不参与对账）。
// 任何缺失/不一致 = 半成功解包或旧文件残留，必须报错退出，不得带病部署。
const { createHash } = await import("crypto")
const { readFileSync, statSync } = await import("fs")
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex")
}
function walkFiles(root, prefix = "") {
  const out = []
  for (const name of readdirSync(join(root, prefix))) {
    const rel = prefix ? `${prefix}/${name}` : name
    if (statSync(join(root, rel)).isDirectory()) out.push(...walkFiles(root, rel))
    else out.push(rel)
  }
  return out
}
const SKIP = new Set(["package.json", "index.js"]) // loader 友好覆盖层（见第 4 步注释）
const mismatches = []
for (const rel of walkFiles(targetDir)) {
  if (SKIP.has(rel)) continue
  const installedHash = sha256(readFileSync(join(targetDir, rel)))
  let sourceHash = null
  try {
    sourceHash = sha256(readFileSync(join(repo, rel)))
  } catch {
    /* 源缺失按不一致处理 */
  }
  if (installedHash !== sourceHash) mismatches.push(rel)
}
if (mismatches.length > 0) {
  console.error(`哈希对账失败：${mismatches.length} 个文件与打包源不一致（半成功解包/旧文件残留？）`)
  for (const rel of mismatches) console.error(`  ✗ ${rel}`)
  console.error("已中止部署：插件目录保持现状，请清理目标目录后重试。")
  process.exit(1)
}
console.log(`哈希对账通过（${walkFiles(targetDir).length - SKIP.size} 个文件与打包源逐字节一致）`)
const missingInstalled = REQUIRED_ARTIFACTS.filter((rel) => !existsSync(join(targetDir, rel)))
if (missingInstalled.length > 0) {
  console.error(`解包后缺少构建产物：${missingInstalled.join("、")}——已中止部署，请清理目标目录后用 bun run deploy:plugin 重试。`)
  process.exit(1)
}

// 4. loader 友好化覆盖（2026-11-02 实证定案）：2.2.1 全局插件目录扫描器对目录
//    插件的 exports 解析有洞——只认根级目标（./index.js 命中，./dist/xxx.js 跳过）。
//    因此安装态 package.json 用最小形态指根 index.js（npm 包内的 exports→dist 不受影响，
//    走 plugins 数组解析的 npm 用户照常用 dist bundle）。
import { writeFileSync } from "fs"
// 带上 version：bot 的 /status 版本行与看门狗的运行版本记录都从 dist 向上找 package.json 的 version，
// 精简形态缺了它，运行时只能报「版本未知」（2026-12-20 v0.3.32 发版后实测；npm 安装的插件目录是真包，不受影响）。
const packedVersion = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")).version
writeFileSync(
  join(targetDir, "package.json"),
  JSON.stringify(
    {
      name: "opencode-qqbot",
      type: "module",
      ...(typeof packedVersion === "string" && packedVersion ? { version: packedVersion } : {}),
      exports: { ".": "./index.js" },
    },
    null,
    2,
  ) + "\n",
)
// 根 shim：扫描器命中的入口，转发到包内 dist bundle
writeFileSync(
  join(targetDir, "index.js"),
  '// 自动扫描 shim（2.2.1 全局目录扫描器只认根级 exports 目标，实证见复盘档）\nexport { default } from "./dist/opencode-qqbot-plugin.js"\n',
)

console.log(`已安装到 ${targetDir}`)
console.log(`内容：${installed.concat("package.json(loader 友好形态)", "index.js(shim)").join(", ")}`)
