import { WebSocket } from 'ws';
import { isDeepStrictEqual } from 'node:util';
import type {
  CollabSelectionInfo,
  CollabMember,
  CollabServerMsg,
  CollabOpMsg,
  CollabRoom,
  RoomMember,
} from '../types/collab.js';
import { isParentElement, type CanvasStorageData, type CanvasInnerElement } from '../types/canvas.js';
import { CollabMsgTypeEnum as MsgType } from '../types/collab.js';
import { CollabCloseCodeEnum, MAX_ROOM_MEMBERS } from '../constants/collab.js';
import { schedulePersistPageContent, flushPersistPageContent } from '../services/page.js';

/** 全局房间表 pageId -> CollabRoom */
const rooms = new Map<number, CollabRoom>();

// ==================== 房间管理 ====================

/**
 * 获取房间，不存在则创建
 * @param pageId 页面 ID
 * @param canvasData 初始画布数据（首次创建时从数据库读出）
 * @param title 页面标题
 * @param userId 页面所有者用户 ID
 */
export function getOrCreateRoom(
  pageId: number,
  canvasData: CanvasStorageData,
  title: string,
  userId: number,
): CollabRoom {
  let room = rooms.get(pageId);
  if (!room) {
    room = { pageId, title, userId, canvasData, members: new Map(), selections: new Map() };
    rooms.set(pageId, room);
  }
  return room;
}

/**
 * 分享关闭/令牌重置：踢掉房间内所有非所有者连接
 * @param pageId 页面 ID
 */
export function kickSharedMembers(pageId: number) {
  const room = rooms.get(pageId);
  if (!room) return;
  for (const [socket, member] of room.members) {
    if (member.userId !== room.userId) {
      socket.close(CollabCloseCodeEnum.SHARE_DISABLED);
    }
  }
}

/** 从房间表移除 */
export function removeRoom(room: CollabRoom) {
  rooms.delete(room.pageId);
  // 冲刷暂存的画布数据到数据库
  flushPersistPageContent(room.pageId, room.canvasData);
}

// ==================== 成员进出 ====================

/**
 * 成员加入房间
 * @param room 房间
 * @param member 成员
 */
export function joinRoom(room: CollabRoom, member: RoomMember) {
  // 同账号已在房间中，断开旧连接，保存新连接
  const existing = findMember(room, member.userId);
  if (existing) {
    leaveRoom(room, existing.socket);
    existing.socket.close(CollabCloseCodeEnum.DUPLICATE_USER);
  }
  // 房间人数已达上限
  if (room.members.size >= MAX_ROOM_MEMBERS) {
    member.socket.close(CollabCloseCodeEnum.ROOM_FULL);
    return;
  }
  room.members.set(member.socket, member);
  // 发送init消息
  send(member.socket, {
    type: MsgType.INIT,
    title: room.title,
    userId: room.userId,
    canvasData: room.canvasData,
    members: memberList(room),
    selections: selectionList(room),
  });
  // 广播成员列表
  broadcastMembers(room);
}

/**
 * 成员离开房间
 * @param room 房间
 * @param socket 连接
 */
export function leaveRoom(room: CollabRoom, socket: WebSocket) {
  const member = room.members.get(socket);
  if (!member) return;
  room.members.delete(socket);
  releaseUserSelections(room, member.userId);
  broadcastMembers(room);
}

// ==================== 画布修改 ====================

/**
 * 处理客户端修改包
 * @param room 房间
 * @param socket 发送者连接
 * @param msg 修改包
 */
export function handleOp(room: CollabRoom, socket: WebSocket, msg: CollabOpMsg) {
  const member = room.members.get(socket);
  if (!member) return;

  // 基准不一致：拒收并回传最新画布数据，客户端对齐后重发
  if (!isDeepStrictEqual(msg.baseData, room.canvasData)) {
    send(socket, { type: MsgType.REJECT, canvasData: room.canvasData });
    return;
  }

  // 信任客户端应用后的画布数据
  room.canvasData = msg.canvasData;
  send(socket, { type: MsgType.ACK });
  broadcast(room, socket, {
    type: MsgType.OP_BCAST,
    canvasData: room.canvasData,
    ops: msg.ops,
    userId: member.userId,
  });

  // 本次修改删除掉的元素若带选中标记，自动释放
  pruneStaleSelections(room);
  // 修改落库
  schedulePersistPageContent(room.pageId, room.canvasData);
}

// ==================== 选中标记 ====================

/**
 * 处理元素选中变化
 * @param room 房间
 * @param socket 发送者连接
 * @param cur 当前选中的元素 ID（null 表示当前未选中）
 * @param baseData 客户端基准画布数据
 */
export function handleSelect(
  room: CollabRoom,
  socket: WebSocket,
  cur: string | null,
  baseData: CanvasStorageData,
) {
  const member = room.members.get(socket);
  if (!member) return;
  // 基准校验
  if (!isDeepStrictEqual(baseData, room.canvasData)) {
    send(socket, { type: MsgType.REJECT, canvasData: room.canvasData });
    return;
  }
  // 释放用户的旧选中
  for (const [elementId] of room.selections) {
    if (elementId !== cur && dropSelection(room, elementId, member.userId)) {
      broadcastSelection(room, elementId);
    }
  }
  if (cur) {
    // 添加选中
    const userIds = room.selections.get(cur) ?? [];
    if (!userIds.includes(member.userId)) {
      userIds.push(member.userId);
      room.selections.set(cur, userIds);
      broadcastSelection(room, cur);
    }
  }
}

/** 从某元素的选中者列表移除指定用户（空列表则删键），返回是否有变化 */
function dropSelection(room: CollabRoom, elementId: string, userId: number): boolean {
  const userIds = room.selections.get(elementId);
  if (!userIds?.includes(userId)) return false;
  const rest = userIds.filter((id) => id !== userId);
  if (rest.length) {
    room.selections.set(elementId, rest);
  } else {
    room.selections.delete(elementId);
  }
  return true;
}

/** 释放某成员的全部选中标记并广播 */
function releaseUserSelections(room: CollabRoom, userId: number) {
  for (const [elementId] of room.selections) {
    if (dropSelection(room, elementId, userId)) {
      broadcastSelection(room, elementId);
    }
  }
}

/** 清理因元素被删除而失效的选中标记，并广播释放 */
function pruneStaleSelections(room: CollabRoom) {
  if (room.selections.size === 0) return;
  const ids = collectElementIds(room.canvasData);
  for (const [elementId] of room.selections) {
    if (!ids.has(elementId)) {
      room.selections.delete(elementId);
      broadcastSelection(room, elementId);
    }
  }
}

/** 广播某元素当前的完整标记状态（空成员列表表示标记已全部移除） */
function broadcastSelection(room: CollabRoom, elementId: string) {
  broadcast(room, null, {
    type: MsgType.SELECTION_UPDATE,
    elementId,
    members: selectionMembers(room, elementId),
  });
}

/** 选中标记列表（同元素多成员合并为一条） */
function selectionList(room: CollabRoom): CollabSelectionInfo[] {
  const list: CollabSelectionInfo[] = [];
  for (const [elementId] of room.selections) {
    list.push({ elementId, members: selectionMembers(room, elementId) });
  }
  return list;
}

/** 某元素当前的选中者成员列表 */
function selectionMembers(room: CollabRoom, elementId: string): CollabMember[] {
  const userIds = room.selections.get(elementId) ?? [];
  return userIds
    .map((userId) => findMember(room, userId))
    .filter((m): m is RoomMember => !!m)
    .map(memberInfo);
}

/** 收集画布数据中所有元素 id（含根元素） */
function collectElementIds(canvasData: CanvasStorageData): Set<string> {
  const ids = new Set<string>([canvasData.root.id]);
  const walk = (list: CanvasInnerElement[] | undefined) => {
    for (const el of list ?? []) {
      ids.add(el.id);
      if (isParentElement(el)) walk(el.children);
    }
  };
  walk(canvasData.root.children);
  return ids;
}

// ==================== 成员工具 ====================

/** 广播当前成员列表 */
function broadcastMembers(room: CollabRoom) {
  broadcast(room, null, { type: MsgType.MEMBERS, members: memberList(room) });
}

/** 成员列表（去掉连接对象） */
function memberList(room: CollabRoom): CollabMember[] {
  return [...room.members.values()].map(memberInfo);
}

/** 按用户 ID 找成员 */
function findMember(room: CollabRoom, userId: number): RoomMember | undefined {
  for (const member of room.members.values()) {
    if (member.userId === userId) return member;
  }
  return undefined;
}

/** 剥离连接对象 */
function memberInfo(member: RoomMember): CollabMember {
  return {
    userId: member.userId,
    nickname: member.nickname,
  };
}

// ==================== 消息发送 ====================

/** 广播消息 */
function broadcast(room: CollabRoom, except: WebSocket | null, msg: CollabServerMsg) {
  const data = JSON.stringify(msg);
  for (const [socket] of room.members) {
    if (socket !== except && socket.readyState === WebSocket.OPEN) {
      socket.send(data);
    }
  }
}

/** 单独发送消息 */
function send(socket: WebSocket, msg: CollabServerMsg) {
  if (socket.readyState === WebSocket.OPEN) {
    // 消息格式只能是字符串
    socket.send(JSON.stringify(msg));
  }
}
