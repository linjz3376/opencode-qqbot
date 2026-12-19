// @input:  ws（WebSocket 原型）
// @output: liveGatewaySocketCount, dropLiveGatewaySockets
// @pos:    qq - 网关断线演练：跟踪进程内活着的网关连接，按需强制断开一次
//
// 手写网关与官方 SDK 的网关都直接 new WebSocket，没有可注入的连接工厂；这里在 ws 原型的 emit 上
// 跟踪客户端连接的打开与关闭，对两种实现一视同仁。只跟踪客户端连接（url 以 ws: 或 wss: 开头），
// 服务端接受的连接不算。运行时差异：bun 下 `ws` 是 Bun 内置实现，只有带监听的事件才经过原型上的 emit；
// 网关实现都监听 open、message、close、error，任一事件到达即被跟踪，所以不限定 open 这一种事件。
// 只供本机运维演练使用（cli gateway-drop → core/gateway-drop-requests）：断开等价于网络层掉线
// （不经关闭握手，网关看到的是异常关闭），随后由网关自身的重连与会话恢复逻辑接管。
import WebSocket from "ws"

const live = new Set<WebSocket>()

/** 只保留仍处于打开状态的连接。Bun 内置的 ws 只有带监听的事件才经过原型 emit，没挂 close 监听的连接不会在这里被移出，用到时按状态清理。 */
function prune(): void {
  for (const socket of live) {
    if (socket.readyState !== WebSocket.OPEN) live.delete(socket)
  }
}

type Emit = (event: string | symbol, ...args: unknown[]) => boolean
const originalEmit = WebSocket.prototype.emit as unknown as Emit
WebSocket.prototype.emit = function (this: WebSocket, event: string | symbol, ...args: unknown[]): boolean {
  if (event === "close") {
    live.delete(this)
  } else if (typeof this.url === "string" && /^wss?:/.test(this.url)) {
    live.add(this)
  }
  return originalEmit.call(this, event, ...args)
} as unknown as WebSocket["emit"]

/** 当前活着的网关连接数（已建立、未关闭的客户端连接）。 */
export function liveGatewaySocketCount(): number {
  prune()
  return live.size
}

/**
 * 强制断开所有活着的网关连接一次，返回断开的条数。
 * 不经关闭握手，网关看到的是异常关闭；之后由网关自身的重连逻辑恢复（RESUME 续会话，被拒则重新 IDENTIFY）。
 */
export function dropLiveGatewaySockets(): number {
  prune()
  let dropped = 0
  for (const socket of live) {
    dropped++
    socket.terminate()
  }
  return dropped
}
