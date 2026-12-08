# 假装上班办公室 · 真多人版

免费、零登录、零社交压力的线上像素办公室。真实访客同屏坐在 12 个工位上，
**没有聊天、没有名字、没有排行榜**——只同步座位、外观、状态牌和五个小动作。
连不上服务器时自动降级为虚拟同事陪伴，并明确标注「离线陪伴模式」，不冒充真人。

## 结构

```
public/index.html   前端（由单机版改造：WebSocket 在场同步 + 离线降级 + 断线重连）
src/index.js        Worker 入口 + OfficeRoom Durable Object
wrangler.toml       静态资源 + DO 绑定 + SQLite 迁移配置
test/two-clients.mjs 双客户端验证脚本
```

## 机制

- 单房间上限 12 人（= 工位数），满员自动分到下一个房间（room-0、room-1、…）。
- 进房自动分配空工位；点空工位换座（服务端仲裁，抢座返回 `seat_denied`）。
- 同步内容：座位、衣服/头发颜色、状态牌（专注中/放空中/休息中/马上回来）、
  小动作（喝水/伸懒腰/望窗外/去茶水间/整理桌面）。
- 在场人数为真实连接数，界面标注「真实在场 N 人（含你）· 房间 M」。
- 断线指数退避自动重连（1s → 30s 上限）；断线期间显示离线陪伴模式。

## 防刷

- 消息类型白名单：`hello / appearance / status / action / seat / ping`，其余丢弃，
  累计 5 条非法消息断开。聊天类消息根本不在协议里。
- 单条消息 ≤ 1024 字节；颜色/状态/动作/座位全部枚举校验。
- 频率限制：10 秒 40 条上限；动作间隔 ≥700ms；换座间隔 ≥800ms。
- 单连接状态只存一份小附件（座位+外观+计数），不存任何个人数据；
  SQLite 里只有一个房间级累计进房计数。

## 本地运行与验证

```bash
npm install
npx wrangler dev --port 8787     # 打开 http://127.0.0.1:8787
node test/two-clients.mjs        # 双客户端 + 满员分房验证（结果见 TEST-RESULTS.md）
```

前端默认连同源 `/ws`；单独打开 HTML 文件时连 `ws://127.0.0.1:8787/ws`，
也可用 `?ws=wss://你的域名/ws` 指定服务器。

## 部署（Cloudflare，免费计划可跑）

```bash
npm install
npx wrangler login    # 用你自己的 Cloudflare 账号登录（浏览器授权）
npm run deploy        # = wrangler deploy
```

部署后得到 `https://pretend-office.<你的子域>.workers.dev`，前端与 WebSocket 同源，
无需改任何配置。想用自己的域名：在 Cloudflare 控制台给该 Worker 绑定自定义域名即可。

免费额度参考（以 Cloudflare 官网现行政策为准）：

- Workers 免费计划：每天 10 万次请求。
- Durable Objects（SQLite 后端）已包含在免费计划：每天约 10 万次请求、
  约 13,000 GB·秒运行时长、5 GB SQLite 存储。
- WebSocket 使用 Hibernation API：连接空闲时 DO 休眠、不计运行时长，
  一间办公室长时间挂着也几乎不耗额度；只有进房/动作/换座等消息才唤醒。

也就是说，冷启动阶段一分钱不用花；真火到免费额度不够时，再考虑 Workers Paid（$5/月起）。

## 还差什么

- 一个 Cloudflare 账号并执行上面两条命令（本仓库未部署、未用任何凭据）。
- 可选：自定义域名、页面分享图（OG image）、访问统计。
