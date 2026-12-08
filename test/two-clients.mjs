// 双客户端 (+满员分房) 本地验证脚本
// 用法: 先 `npx wrangler dev --port 8787`，再 `node test/two-clients.mjs [ws://127.0.0.1:8787/ws]`
const URL = process.argv[2] || "ws://127.0.0.1:8787/ws";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}

class Client {
  constructor(label) {
    this.label = label;
    this.msgs = [];
    this.waiters = [];
    this.ws = new WebSocket(URL);
    this.ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => !w(m));
    });
    this.opened = new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  lastState() { return [...this.msgs].reverse().find((m) => m.type === "state"); }
  waitFor(pred, timeout = 5000) {
    const hit = this.msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(this.label + " waitFor timeout")), timeout);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(t); res(m); return true; }
        return false;
      });
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

const A = new Client("A"), B = new Client("B");
await Promise.all([A.opened, B.opened]);
A.send({ type: "hello", shirt: "#c65b3f", hair: "#2b2320", status: "专注中" });
B.send({ type: "hello", shirt: "#3f6186", hair: "#5a3d26", status: "放空中" });
await sleep(600);

const sa = A.lastState(), sb = B.lastState();
check("两人进入同一房间", sa && sb && sa.room === sb.room, `room=${sa?.room}`);
check("A 看见 2 人（含自己）", sa?.occupants.length === 2);
check("B 看见 2 人（含自己）", sb?.occupants.length === 2);
check("座位互不相同", sa && new Set(sa.occupants.map((o) => o.seat)).size === 2,
  JSON.stringify(sa?.occupants.map((o) => o.seat)));
const bSeenByA = sa.occupants.find((o) => o.id !== sa.you);
check("外观/状态牌同步到对方", bSeenByA?.shirt === "#3f6186" && bSeenByA?.status === "放空中");

// 动作广播
A.msgs.length = 0;
B.send({ type: "action", action: "water" });
const act = await A.waitFor((m) => m.type === "action").catch(() => null);
check("动作广播到对方", act?.action === "water" && act.id === sb.you);

// 非法消息被忽略（聊天类型不在白名单）
B.send({ type: "chat", text: "上一份工作在哪" });
await sleep(400);
check("聊天消息不被广播（白名单）", !A.msgs.some((m) => m.type === "chat"));

// 换座同步
const freeSeat = [...Array(12).keys()].find((i) => !sa.occupants.some((o) => o.seat === i));
B.msgs.length = 0;
A.send({ type: "seat", seat: freeSeat });
await sleep(600);
const sb2 = B.lastState();
check("换座同步到对方", sb2?.occupants.find((o) => o.id === sa.you)?.seat === freeSeat,
  `seat=${freeSeat}`);

// 抢座被拒
A.msgs.length = 0;
const bSeat = sb2.occupants.find((o) => o.id === sb2.you).seat;
await sleep(900); // 过换座间隔
A.send({ type: "seat", seat: bSeat });
const denied = await A.waitFor((m) => m.type === "seat_denied").catch(() => null);
check("抢占已坐工位被拒", denied?.seat === bSeat);

// 断线后座位释放
B.msgs.length = 0;
A.close();
await sleep(800);
const sb3 = B.lastState();
check("断线后对方只剩 1 人、座位释放", sb3?.occupants.length === 1);
B.close();
await sleep(400);

// 满员分房：12 人填满 room 后第 13 人进新房间
const crowd = [];
for (let i = 0; i < 13; i++) {
  const c = new Client("C" + i);
  crowd.push(c);
  await c.opened;
  await sleep(60);
}
await sleep(800);
const rooms = crowd.map((c) => c.lastState()?.room);
const counts = {};
rooms.forEach((r) => (counts[r] = (counts[r] || 0) + 1));
check("满员（12）自动分到新房间", Math.max(...Object.values(counts)) === 12 && Object.keys(counts).length === 2,
  JSON.stringify(counts));
crowd.forEach((c) => c.close());

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
