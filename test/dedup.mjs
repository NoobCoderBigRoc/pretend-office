// 同浏览器多标签去重验证
// 用法: 先 `npx wrangler dev --port 8787`，再 `node test/dedup.mjs [ws://127.0.0.1:8787/ws]`
const BASE = process.argv[2] || "ws://127.0.0.1:8787/ws";
const HTTP = BASE.replace(/^ws/, "http").replace(/\/ws$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}
const stats = async () => (await fetch(HTTP + "/stats", {
  headers: process.env.ADMIN_PASSWORD
    ? { Authorization: "Basic " + Buffer.from(`admin:${process.env.ADMIN_PASSWORD}`).toString("base64") }
    : {},
})).json();
const run = Math.random().toString(36).slice(2, 10);

class Client {
  constructor(label, cid) {
    this.label = label;
    this.msgs = [];
    this.closeCode = null;
    this.ws = new WebSocket(cid ? `${BASE}?cid=${cid}` : BASE);
    this.replaced = false;
    this.ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data); this.msgs.push(m); if (m.type === "replaced") this.replaced = true; });
    this.ws.addEventListener("close", (ev) => { this.closeCode = ev.code; });
    this.opened = new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
  }
  lastState() { return [...this.msgs].reverse().find((m) => m.type === "state"); }
  close() { try { this.ws.close(); } catch {} }
}

// 同 cid 两连接只剩一个
const before = await stats();
const cidX = `test-x-${run}`;
const A = new Client("A", cidX);
await A.opened; await sleep(400);
const B = new Client("B", cidX); // 同浏览器新标签
await B.opened; await sleep(600);
check("旧标签被顶替（replaced/4001）", A.replaced || A.closeCode === 4001, `replaced=${A.replaced} code=${A.closeCode}`);
check("新标签在场只算 1 人", B.lastState()?.occupants.length === 1,
  `n=${B.lastState()?.occupants.length}`);

// 不同 cid 互不影响
const C = new Client("C", `test-y-${run}`);
await C.opened; await sleep(600);
check("不同 cid 共存 2 人", C.lastState()?.occupants.length === 2 && B.closeCode === null,
  `n=${C.lastState()?.occupants.length}`);

// 到访统计：A 首访 +1，B 顶替 +0，C 首访 +1 => 共 +2
const after = await stats();
check("到访不重复计（顶替不算新到访）",
  after.today_visits - before.today_visits === 2 && after.total_visits - before.total_visits === 2,
  `today +${after.today_visits - before.today_visits}, total +${after.total_visits - before.total_visits}`);
B.close(); C.close(); await sleep(500);

// 跨房间顶替：填满一层，Z 进下一层；腾出座位后 Z 新标签进上一层，旧连接被顶替
const crowd = [];
for (let i = 0; i < 12; i++) {
  const c = new Client("F" + i, `test-f${i}-${run}`);
  crowd.push(c); await c.opened; await sleep(40);
}
await sleep(500);
const cidZ = `test-z-${run}`;
const Z1 = new Client("Z1", cidZ);
await Z1.opened; await sleep(500);
const zRoom = Z1.lastState()?.room;
check("满员时 Z 进入新楼层", zRoom !== crowd[0].lastState()?.room, `zRoom=${zRoom}`);
crowd[0].close(); await sleep(700); // 上一层腾出座位
const Z2 = new Client("Z2", cidZ);
await Z2.opened; await sleep(700);
check("跨房间顶替：旧连接被顶替（replaced/4001）", Z1.replaced || Z1.closeCode === 4001, `replaced=${Z1.replaced} code=${Z1.closeCode}`);
check("跨房间顶替：新标签进入腾出座位的楼层", Z2.lastState()?.room === crowd[1].lastState()?.room,
  `room=${Z2.lastState()?.room}`);
crowd.forEach((c) => c.close()); Z2.close();

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
