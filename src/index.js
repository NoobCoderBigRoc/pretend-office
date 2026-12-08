// 假装上班办公室 — 真多人服务端
// Cloudflare Workers + Durable Objects (SQLite backend, WebSocket Hibernation API)
// 无聊天、无名字、无排行榜：只同步座位 / 外观 / 状态牌 / 小动作。

import { DurableObject } from "cloudflare:workers";

const CAPACITY = 12; // 与前端工位数一致
const MAX_ROOMS_TO_TRY = 64;
const MAX_MESSAGE_BYTES = 1024;

const SHIRTS = ["#c65b3f", "#2e6f68", "#3f6186", "#7a5fa0", "#c9a227", "#546e7a", "#b0526b", "#4a7c43"];
const HAIRS = ["#2b2320", "#5a3d26", "#8a6a45", "#b8b0a4", "#33414e", "#7a4a2b"];
const SKINS = ["#f2c9a0", "#e8b48c", "#d99e6f", "#c98a5a", "#f6d3ac"];
const STATUSES = ["专注中", "放空中", "休息中", "马上回来"];
const ACTIONS = ["water", "stretch", "gaze", "tea", "desk"];
const MESSAGE_TYPES = new Set(["hello", "appearance", "status", "action", "seat", "ping"]);

// 频率限制：10 秒窗口内最多 40 条；动作至少间隔 700ms；换座至少间隔 800ms
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = 40;
const ACTION_MIN_INTERVAL_MS = 700;
const SEAT_MIN_INTERVAL_MS = 800;
const MAX_BAD_MESSAGES = 5;

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
function isSeat(v) {
  return Number.isInteger(v) && v >= 0 && v < CAPACITY;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      // 满员自动分到新房间：依次尝试 room-0, room-1, ...
      for (let room = 0; room < MAX_ROOMS_TO_TRY; room++) {
        const stub = env.OFFICE_ROOM.get(env.OFFICE_ROOM.idFromName(`room-${room}`));
        const res = await stub.fetch(new Request(`https://room/join?room=${room}`, request));
        if (res.status !== 409) return res; // 101 升级成功，或其它错误直接返回
      }
      return new Response("all rooms full", { status: 503 });
    }
    if (url.pathname === "/health") {
      return Response.json({ ok: true, capacity: CAPACITY });
    }
    // 其余路径交给静态资源（public/index.html）
    return env.ASSETS.fetch(request);
  },
};

export class OfficeRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    // SQLite 后端：只存房间级计数，不存任何个人数据
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)"
    );
  }

  occupants() {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a) list.push({ ws, ...a });
    }
    return list;
  }

  publicState(room, youId, excludeId = null) {
    return {
      type: "state",
      room,
      capacity: CAPACITY,
      you: youId,
      occupants: this.occupants().filter((o) => o.id !== excludeId).map((o) => ({
        id: o.id,
        seat: o.seat,
        shirt: o.shirt,
        hair: o.hair,
        skin: o.skin,
        style: o.style,
        status: o.status,
      })),
    };
  }

  broadcastState(room, excludeId = null) {
    for (const o of this.occupants()) {
      if (o.id === excludeId) continue;
      try {
        o.ws.send(JSON.stringify(this.publicState(room, o.id, excludeId)));
      } catch {}
    }
  }

  broadcast(obj, exceptId = null) {
    const text = JSON.stringify(obj);
    for (const o of this.occupants()) {
      if (o.id === exceptId) continue;
      try {
        o.ws.send(text);
      } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const room = Number(url.searchParams.get("room") ?? 0);
    const current = this.occupants();
    if (current.length >= CAPACITY) {
      return new Response("room full", { status: 409 });
    }
    const taken = new Set(current.map((o) => o.seat));
    let seat = 0;
    while (taken.has(seat)) seat++;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const attachment = {
      id: crypto.randomUUID(),
      room,
      seat,
      shirt: pick(SHIRTS),
      hair: pick(HAIRS),
      skin: pick(SKINS),
      style: Math.floor(Math.random() * 3),
      status: "专注中",
      joinedAt: Date.now(),
      windowStart: Date.now(),
      windowCount: 0,
      lastActionAt: 0,
      lastSeatAt: 0,
      bad: 0,
    };
    // Hibernation API：空闲时 DO 可休眠，附件随连接保留
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    this.ctx.storage.sql.exec(
      "INSERT INTO meta(key, value) VALUES('joins', 1) ON CONFLICT(key) DO UPDATE SET value = value + 1"
    );
    // 先给自己一份状态，再广播给全房
    server.send(JSON.stringify(this.publicState(room, attachment.id)));
    this.broadcastState(room);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const a = ws.deserializeAttachment();
    if (!a) return;

    const bad = () => {
      a.bad = (a.bad || 0) + 1;
      ws.serializeAttachment(a);
      if (a.bad >= MAX_BAD_MESSAGES) {
        try { ws.close(1008, "too many invalid messages"); } catch {}
      }
    };

    if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) return bad();
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return bad();
    }
    if (!msg || typeof msg !== "object" || !MESSAGE_TYPES.has(msg.type)) return bad();

    // 频率限制（滑动窗口计数存在附件里，休眠后仍有效）
    const now = Date.now();
    if (now - a.windowStart >= RATE_WINDOW_MS) {
      a.windowStart = now;
      a.windowCount = 0;
    }
    a.windowCount++;
    if (a.windowCount > RATE_MAX) {
      ws.serializeAttachment(a);
      try { ws.close(1008, "rate limit"); } catch {}
      return;
    }

    switch (msg.type) {
      case "ping": {
        ws.serializeAttachment(a);
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      case "hello":
      case "appearance": {
        if (SHIRTS.includes(msg.shirt)) a.shirt = msg.shirt;
        if (HAIRS.includes(msg.hair)) a.hair = msg.hair;
        if (msg.type === "hello" && STATUSES.includes(msg.status)) a.status = msg.status;
        ws.serializeAttachment(a);
        this.broadcastState(a.room);
        return;
      }
      case "status": {
        if (!STATUSES.includes(msg.status)) return bad();
        a.status = msg.status;
        ws.serializeAttachment(a);
        this.broadcastState(a.room);
        return;
      }
      case "seat": {
        if (!isSeat(msg.seat)) return bad();
        if (now - a.lastSeatAt < SEAT_MIN_INTERVAL_MS) {
          ws.serializeAttachment(a);
          return;
        }
        a.lastSeatAt = now;
        const takenByOther = this.occupants().some((o) => o.id !== a.id && o.seat === msg.seat);
        if (takenByOther) {
          ws.serializeAttachment(a);
          ws.send(JSON.stringify({ type: "seat_denied", seat: msg.seat }));
          return;
        }
        a.seat = msg.seat;
        ws.serializeAttachment(a);
        this.broadcastState(a.room);
        return;
      }
      case "action": {
        if (!ACTIONS.includes(msg.action)) return bad();
        if (now - a.lastActionAt < ACTION_MIN_INTERVAL_MS) {
          ws.serializeAttachment(a);
          return; // 静默丢弃过密动作，不广播
        }
        a.lastActionAt = now;
        ws.serializeAttachment(a);
        this.broadcast({ type: "action", id: a.id, action: msg.action }, a.id);
        return;
      }
    }
  }

  async webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    try { ws.close(); } catch {}
    if (a) {
      // 座位随连接释放；广播时显式排除已离开者
      this.broadcastState(a.room, a.id);
    }
  }

  async webSocketError(ws) {
    const a = ws.deserializeAttachment();
    if (a) this.broadcastState(a.room, a.id);
  }
}
