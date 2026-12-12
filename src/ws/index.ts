import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import qs from "qs";
import type { CanvasStorageData } from "../types/canvas.js";
import { Page } from "../models/index.js";
import type { CollabClientMsg, CollabRoom, ConnContext } from "../types/collab.js";
import { CollabMsgTypeEnum } from "../types/collab.js";
import { ResultCodeEnum } from "../constants/result-code.js";
import { resolveTokenUser } from "../services/auth.js";
import { getPendingContent } from "../services/page.js";
import {
  getOrCreateRoom,
  handleSelect,
  handleOp,
  joinRoom,
  leaveRoom,
  removeRoom,
} from "./room.js";
import { aliveClients, clients, connCtx } from "./connections.js";

/** WebSocket 挂载路径 */
const WS_PATH = "/ws";

/**
 * 把协作 WebSocket 服务挂到现有 HTTP 服务上
 * 连接地址：/ws?pageId=<页面ID>&token=<JWT>&share=<分享token，可选>
 * @param server HTTP 服务实例
 */
export function attachCollabServer(server: Server) {
  const wss = new WebSocketServer({
    // 组织内部自动创建http服务器，以及协议升级，全部由外部逻辑处理
    noServer: true,
    // 单条ws消息的大小上限为10MB
    maxPayload: 10 * 1024 * 1024,
  });

  // 心跳检测
  const heartbeat = setInterval(()=>{
    for (const ws of clients) {
      if (!aliveClients.has(ws)) {
        clients.delete(ws);
        connCtx.delete(ws);
        // 关闭服务器侧的半连接状态
        ws.terminate();
        continue;
      }
      aliveClients.delete(ws);
      // 向客户端发送一个ping帧（客户端收到后会自动回pong帧）
      ws.ping();
    }
  }, 30000);

  // 服务器断开
  wss.on("close", () => clearInterval(heartbeat));

  // 协议升级
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // 鉴权成功后才升级为WebSocket协议
    handleUpgrade(wss, req, socket, head);
  });

  // 收到来自一个客户端的连接
  wss.on(
    "connection",
    (ws: WebSocket, _req: IncomingMessage, ctx: ConnContext) => {
      clients.add(ws);
      aliveClients.add(ws);
      connCtx.set(ws, ctx);
      // 客户端心跳
      ws.on("pong", () => aliveClients.add(ws));
      // 客户端消息
      ws.on("message", (raw) => {
        let msg: CollabClientMsg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        dispatch(ws, ctx.room, msg);
      });
      // 客户端断开
      ws.on("close", () => {
        clients.delete(ws);
        aliveClients.delete(ws);
        connCtx.delete(ws);
        const { room } = ctx;
        leaveRoom(room, ws);
        // 房间无人：销毁
        if (room.members.size === 0) {
          removeRoom(room);
        }
      });
    },
  );
}

/**
 * 升级请求鉴权
 */
async function handleUpgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  try {
    const [pathname, query = ""] = (req.url ?? "").split("?");
    if (pathname !== WS_PATH) {
      // 路径错误（直接destroy时无法携带业务数据）
      socket.destroy();
      return;
    }
    const params = qs.parse(query);
    const pageId = Number(params.pageId);
    const token = typeof params.token === "string" ? params.token : "";
    const share = typeof params.share === "string" ? params.share : "";
    if (!Number.isInteger(pageId) || pageId <= 0 || !token) {
      // 参数错误
      socket.destroy();
      return;
    }

    const { code, user } = await resolveTokenUser(token);
    if (code !== ResultCodeEnum.SUCCESS || !user) {
      // JWT失效或同账号多会话
      socket.destroy();
      return;
    }
    
    const page = await Page.findByPk(pageId);
    if (!page) {
      // 画布不存在
      socket.destroy();
      return;
    }

    const isMine = page.userId === user.id;
    const shareMatched = !!page.shareToken && page.shareToken === share;
    if (!isMine && !shareMatched) {
      // 不是画布所有者且shareToken不匹配
      socket.destroy();
      return;
    }

    wss.handleUpgrade(
      req,
      socket,
      head,
      // 握手成功后的回调
      (ws) => {
        // 如果暂存的数据还未入库，则暂存的就是最新的画布，否则才使用数据库中的
        const canvasData =
          getPendingContent(pageId) ?? (JSON.parse(page.content) as CanvasStorageData);
        const room = getOrCreateRoom(pageId, canvasData, page.title, page.userId);
        joinRoom(room, {
          socket: ws,
          userId: user.id,
          nickname: user.nickname || user.username,
        });
        // 手动触发wss.on('connection')
        wss.emit("connection", ws, req, {
          userId: user.id,
          sessionId: user.sessionId,
          room,
        } as ConnContext);
      },
    );
  } catch {
    socket.destroy();
  }
}

/** 按消息类型分发到房间逻辑 */
function dispatch(ws: WebSocket, room: CollabRoom, msg: CollabClientMsg) {
  switch (msg.type) {
    case CollabMsgTypeEnum.OP:
      if (msg.baseData && msg.canvasData && Array.isArray(msg.ops)) {
        handleOp(room, ws, msg);
      }
      return;
    case CollabMsgTypeEnum.SELECTION:
      if (msg.baseData)
        handleSelect(room, ws, msg.cur ?? null, msg.baseData);
      return;
    default:
      return;
  }
}
