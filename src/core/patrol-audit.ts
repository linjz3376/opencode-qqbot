// @input:  时钟
// @output: formatPatrolReady, formatPatrolRetire
// @pos:    core - 巡检生命周期审计文案（写统一日志 ~/.openqq/openqq.log）
//
// 插件巡检只随 OpenCode location services 存活：location 空闲约 1 小时被驱逐时插件卸载，
// 巡检定时器随之清除，location 重新启动（插件重新加载）才恢复。bot 失能时没有引擎访问
// 去唤起 location，巡检随之缺席。就绪/卸任两端的审计行让统一日志能解释「巡检为何沉默」。

/** 巡检就绪：本实例夺到监督租约、开始周期巡检（每个插件实例只记一次）。 */
export function formatPatrolReady(intervalMs: number): string {
  return `[plugin] 巡检就绪：本实例当值，间隔 ${Math.round(intervalMs / 60_000)} 分钟（随 OpenCode location 存活，空闲驱逐时卸任）`
}

export type PatrolRetireKind =
  /** 插件卸载：location 空闲驱逐 / config 重载 / 插件移除 */
  | "plugin-unload"
  /** 插件 entry 文件已消失（缓存目录被移除/漂移） */
  | "entry-gone"

/** 巡检卸任；lastPatrolAt=0 表示当值后尚未发起过巡检。 */
export function formatPatrolRetire(kind: PatrolRetireKind, lastPatrolAt: number, now = Date.now()): string {
  const cause =
    kind === "entry-gone"
      ? "插件 entry 已失效（缓存目录被移除/漂移），重新安装插件后随下次加载恢复"
      : "插件卸载（location 空闲驱逐/config 重载/插件移除），插件重新加载时恢复"
  const last = lastPatrolAt > 0 ? `上次巡检 ${Math.max(0, Math.round((now - lastPatrolAt) / 1_000))} 秒前` : "当值后尚未巡检"
  return `[plugin] 巡检卸任：${cause}；${last}；bot 进程不受影响`
}

export interface PatrolAuditor {
  /** 夺到监督租约：首次记「就绪」，之后只刷新上次巡检时刻 */
  elected: (now?: number) => void
  /** 卸任。未当值的实例不记（备位实例的卸载是噪声）；重复卸任不重复记 */
  retire: (kind: PatrolRetireKind, now?: number) => void
}

/** 每个插件 setup 实例一个审计器。同一服务进程内多 location 的实例按「同 channel 同 pid=续租」
 *  规则都会当值，因此一次加载/卸载的审计行数=当时加载的实例数（逐实例记录，不做进程级合并：
 *  宿主若漏调卸载函数，合并计数会卡住而再次静默；逐实例记录没有这个失效模式）。 */
export function createPatrolAuditor(intervalMs: number, write: (line: string) => void): PatrolAuditor {
  let elected = false
  let retired = false
  let lastPatrolAt = 0
  return {
    elected: (now = Date.now()) => {
      if (retired) return
      if (!elected) {
        elected = true
        write(formatPatrolReady(intervalMs))
      }
      lastPatrolAt = now
    },
    retire: (kind, now = Date.now()) => {
      if (!elected || retired) return
      retired = true
      write(formatPatrolRetire(kind, lastPatrolAt, now))
    },
  }
}
