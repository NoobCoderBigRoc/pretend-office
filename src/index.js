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
const MESSAGE_TYPES = new Set(["hello", "appearance", "status", "action", "seat", "ping", "profile"]);

// 频率限制：10 秒窗口内最多 40 条；动作至少间隔 700ms；换座至少间隔 800ms
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = 40;
const ACTION_MIN_INTERVAL_MS = 700;
const SEAT_MIN_INTERVAL_MS = 800;
const MAX_BAD_MESSAGES = 5;

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// 后台 Basic Auth：用户名 admin，密码读 Worker secret ADMIN_PASSWORD。
// 未配置密码时 fail-closed（503），绝不放行。
async function checkAdminAuth(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return new Response("admin disabled: ADMIN_PASSWORD not configured", { status: 503 });
  }
  const header = request.headers.get("Authorization") || "";
  const [scheme, encoded] = header.split(" ");
  let provided = "";
  if (scheme === "Basic" && encoded) {
    try { provided = atob(encoded); } catch { provided = ""; }
  }
  // 先哈希再恒定时间比较，避免长度差异泄露
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(`admin:${env.ADMIN_PASSWORD}`)),
  ]);
  if (crypto.subtle.timingSafeEqual(a, b)) return null; // 通过
  return new Response("unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Pretend Office Admin"' },
  });
}
function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}
function isSeat(v) {
  return Number.isInteger(v) && v >= 0 && v < CAPACITY;
}
// 工牌昵称/岗位：限长并剥离控制字符与 HTML 特殊字符，防滥用与注入
function cleanProfileText(value, maxChars) {
  if (typeof value !== "string") return "";
  return [...value.replace(/[\u0000-\u001f\u007f<>&"'`]/g, " ").replace(/\s+/g, " ").trim()]
    .slice(0, maxChars).join("");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      // 同浏览器多标签去重：前端带持久 clientId（cid），服务端只保留一个在场连接。
      // 登记表只存 cid 的 SHA-256 哈希，不存原始标识。
      const cidRaw = url.searchParams.get("cid") || "";
      const cid = /^[A-Za-z0-9-]{8,64}$/.test(cidRaw) ? await sha256Hex(cidRaw) : null;
      let visit = true; // 是否算一次新到访（同浏览器同日只算一次）
      const statsStub = env.STATS.get(env.STATS.idFromName("global"));
      if (cid) {
        try {
          const look = await (await statsStub.fetch("https://stats/lookup", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ cid }),
          })).json();
          visit = !look.seenToday;
          if (Number.isInteger(look.room) && look.room >= 0) {
            // 顶替旧连接（可能在别的房间）；旧标签收到 4001 后停止重连
            const oldStub = env.OFFICE_ROOM.get(env.OFFICE_ROOM.idFromName(`room-${look.room}`));
            await oldStub.fetch(`https://room/evict?cid=${cid}`).catch(() => {});
          }
        } catch {}
      }
      // 满员自动分到新房间：依次尝试 room-0, room-1, ...
      for (let room = 0; room < MAX_ROOMS_TO_TRY; room++) {
        const stub = env.OFFICE_ROOM.get(env.OFFICE_ROOM.idFromName(`room-${room}`));
        const joinUrl = `https://room/join?room=${room}` + (cid ? `&cid=${cid}&visit=${visit ? 1 : 0}` : "");
        const res = await stub.fetch(new Request(joinUrl, request));
        if (res.status !== 409) {
          if (res.status === 101 && cid) {
            // 登记 cid 当前所在房间，供下次顶替定位
            await statsStub.fetch("https://stats/register", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ cid, room }),
            }).catch(() => {});
          }
          return res; // 101 升级成功，或其它错误直接返回
        }
      }
      return new Response("all rooms full", { status: 503 });
    }
    if (url.pathname === "/health") {
      return Response.json({ ok: true, capacity: CAPACITY });
    }
    if (url.pathname === "/stats" || url.pathname === "/admin") {
      const denied = await checkAdminAuth(request, env);
      if (denied) return denied;
      const stub = env.STATS.get(env.STATS.idFromName("global"));
      return stub.fetch(new Request(`https://stats${url.pathname}`));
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
      // 同 cid 只展示最新连接（旧连接关闭事件未到时也不重复计数）
      occupants: [...new Map(this.occupants().filter((o) => o.id !== excludeId)
        .map((o) => [o.cid || o.id, o])).values()].map((o) => ({
        id: o.id,
        seat: o.seat,
        shirt: o.shirt,
        hair: o.hair,
        skin: o.skin,
        style: o.style,
        status: o.status,
        name: o.name || "",
        role: o.role || "",
      })),
    };
  }

  // 顶替旧连接：先发 replaced 消息（旧标签据此下线且不再重连），再关连接
  replaceSocket(ws) {
    try { ws.send(JSON.stringify({ type: "replaced" })); } catch {}
    try { ws.close(4001, "replaced by another tab"); } catch {}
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

  // 向全局统计上报本房人数（只报数字，不含任何个人数据）
  reportStats(room, count, joined) {
    try {
      const stub = this.env.STATS.get(this.env.STATS.idFromName("global"));
      this.ctx.waitUntil(
        stub.fetch("https://stats/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ room, count, joined }),
        }).catch(() => {})
      );
    } catch {}
  }

  async fetch(request) {
    const url = new URL(request.url);
    const room = Number(url.searchParams.get("room") ?? 0);
    if (url.pathname === "/evict") {
      // 顶替同 cid 的旧连接（4001 = 已在其他标签页打开，前端不再重连）
      const cid = url.searchParams.get("cid");
      let evicted = 0;
      for (const o of this.occupants()) {
        if (cid && o.cid === cid) {
          this.replaceSocket(o.ws); evicted++;
        }
      }
      return Response.json({ evicted });
    }
    const cid = url.searchParams.get("cid") || null;
    const visit = url.searchParams.get("visit") !== "0";
    // 同房间兜底去重（登记表未命中时）：先顶替旧连接再查容量，
    // 保证满员房间里自己的旧连接不挡新标签进入。
    if (cid) {
      for (const o of this.occupants()) {
        if (o.cid === cid) this.replaceSocket(o.ws);
      }
    }
    const current = this.occupants().filter((o) => !cid || o.cid !== cid);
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
      cid,
      room,
      seat,
      shirt: pick(SHIRTS),
      hair: pick(HAIRS),
      skin: pick(SKINS),
      style: Math.floor(Math.random() * 3),
      status: "专注中",
      name: "",
      role: "",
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
    this.reportStats(room, this.occupants().filter((o) => !cid || o.cid !== cid || o.id === attachment.id).length, visit);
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
      case "appearance":
      case "profile": {
        if (SHIRTS.includes(msg.shirt)) a.shirt = msg.shirt;
        if (HAIRS.includes(msg.hair)) a.hair = msg.hair;
        if (msg.type === "hello" && STATUSES.includes(msg.status)) a.status = msg.status;
        if (msg.type === "hello" || msg.type === "profile") {
          a.name = cleanProfileText(msg.name, 16);
          a.role = cleanProfileText(msg.role, 20);
        }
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
      this.reportStats(a.room, this.occupants().filter((o) => o.id !== a.id).length, false);
    }
  }

  async webSocketError(ws) {
    const a = ws.deserializeAttachment();
    if (a) {
      this.broadcastState(a.room, a.id);
      this.reportStats(a.room, this.occupants().filter((o) => o.id !== a.id).length, false);
    }
  }
}

// 全局统计：只记数字（在线 / 房间 / 到访 / 峰值），不记人、不记 IP
export class StatsRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS rooms (room INTEGER PRIMARY KEY, count INTEGER NOT NULL, updated INTEGER NOT NULL)"
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, visits INTEGER NOT NULL)"
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)"
    );
    // 多标签去重登记：cid 哈希 -> 当前房间 + 最近到访日（不存原始标识/IP）
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS clients (cid TEXT PRIMARY KEY, room INTEGER NOT NULL, day TEXT NOT NULL, updated INTEGER NOT NULL)"
    );
  }

  today() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  }

  snapshot() {
    const sql = this.ctx.storage.sql;
    const rooms = [...sql.exec("SELECT room, count FROM rooms WHERE count > 0 ORDER BY room")];
    const online = rooms.reduce((s, r) => s + r.count, 0);
    const day = this.today();
    const todayRow = [...sql.exec("SELECT visits FROM daily WHERE day = ?", day)][0];
    const meta = Object.fromEntries(
      [...sql.exec("SELECT key, value FROM meta")].map((r) => [r.key, r.value])
    );
    return {
      online,
      rooms: rooms.length,
      room_counts: rooms.map((r) => ({ room: r.room + 1, count: r.count })),
      today_visits: todayRow ? todayRow.visits : 0,
      total_visits: meta.total_visits || 0,
      peak_online: meta.peak_online || 0,
      day,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    if (url.pathname === "/report" && request.method === "POST") {
      const { room, count, joined } = await request.json();
      if (Number.isInteger(room) && Number.isInteger(count) && count >= 0 && count <= CAPACITY) {
        sql.exec(
          "INSERT INTO rooms(room, count, updated) VALUES(?, ?, ?) ON CONFLICT(room) DO UPDATE SET count = excluded.count, updated = excluded.updated",
          room, count, Date.now()
        );
        if (joined) {
          sql.exec(
            "INSERT INTO daily(day, visits) VALUES(?, 1) ON CONFLICT(day) DO UPDATE SET visits = visits + 1",
            this.today()
          );
          sql.exec(
            "INSERT INTO meta(key, value) VALUES('total_visits', 1) ON CONFLICT(key) DO UPDATE SET value = value + 1"
          );
        }
        const online = this.snapshot().online;
        sql.exec(
          "INSERT INTO meta(key, value) VALUES('peak_online', ?) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)",
          online
        );
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/lookup" && request.method === "POST") {
      const { cid } = await request.json();
      const row = typeof cid === "string"
        ? [...sql.exec("SELECT room, day FROM clients WHERE cid = ?", cid)][0]
        : null;
      return Response.json({ room: row ? row.room : null, seenToday: !!row && row.day === this.today() });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      const { cid, room } = await request.json();
      if (typeof cid === "string" && Number.isInteger(room)) {
        sql.exec(
          "INSERT INTO clients(cid, room, day, updated) VALUES(?, ?, ?, ?) ON CONFLICT(cid) DO UPDATE SET room = excluded.room, day = excluded.day, updated = excluded.updated",
          cid, room, this.today(), Date.now()
        );
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/admin") {
      return new Response(ADMIN_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return Response.json(this.snapshot());
  }
}

const ADMIN_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>假装上班办公室 · 后台</title>
<style>body{font-family:system-ui,sans-serif;background:#1d1a16;color:#f0e6d8;margin:0;padding:32px}
h1{font-size:20px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px;max-width:800px}
.card{background:#2a251f;border-radius:12px;padding:20px}.num{font-size:36px;font-weight:700}.label{opacity:.7;margin-top:4px}
#rooms{margin-top:20px;opacity:.85}</style></head><body>
<h1>假装上班办公室 · 后台数据</h1>
<div class="grid">
<div class="card"><div class="num" id="online">-</div><div class="label">当前在线</div></div>
<div class="card"><div class="num" id="rooms_n">-</div><div class="label">活跃房间</div></div>
<div class="card"><div class="num" id="today">-</div><div class="label">今日到访</div></div>
<div class="card"><div class="num" id="total">-</div><div class="label">累计到访</div></div>
<div class="card"><div class="num" id="peak">-</div><div class="label">最高同时在线</div></div>
</div><div id="rooms"></div>
<script>
async function load(){const s=await (await fetch('/stats')).json();
online.textContent=s.online;rooms_n.textContent=s.rooms;today.textContent=s.today_visits;
total.textContent=s.total_visits;peak.textContent=s.peak_online;
rooms.textContent=s.room_counts.map(r=>'房间 '+r.room+'：'+r.count+' 人').join(' · ');}
load();setInterval(load,10000);
</script></body></html>`;
