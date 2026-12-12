import type { WebSocket } from "ws";
import type { ConnContext } from "../types/collab.js";
import { CollabCloseCodeEnum } from "../constants/collab.js";

// noServer 模式下需自行保存客户端实例与心跳检查与断开处理
export const clients = new Set<WebSocket>();
export const aliveClients = new Set<WebSocket>();
// 连接对应的鉴权上下文
export const connCtx = new Map<WebSocket, ConnContext>();

/**
 * 断开指定用户的协作连接
 * @param userId 用户 ID
 * @param keepSessionId 需要保留的会话 ID；不传则断开该用户全部连接
 */
export function kickUserConnections(userId: number, keepSessionId?: string): void {
  for (const [ws, ctx] of connCtx) {
    if (ctx.userId !== userId || ctx.sessionId === keepSessionId) continue;
    ws.close(CollabCloseCodeEnum.FORCE_OFFLINE);
  }
}
