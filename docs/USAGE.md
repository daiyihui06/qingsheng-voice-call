# 轻声 · 朋友小圈子纯语音 — 使用说明与实现原理

> 更新：2026-12-16
> 线上地址：**https://voice.example.com**
> 本文分两部分：前半是给使用者的操作说明，后半是实现原理（用到什么、每一步怎么走）。

## 1. 现在能不能用？

“轻声”只给自己和朋友小圈子做纯语音，有两条路：

- **免账号联系人一对一**：邀请链接互加联系人，双方都打开时看在线状态、一键呼叫；不做离线推送。
- **房间码房间**：最多 **4 人**，浏览器之间 Mesh 直连优先，房主逐个批准或拒绝申请。

PR #1（安全）、#2（Cloudflare TURN 短凭据）、#3（联系人）、#4（删 Google STUN）已合并上线。本文按 4 人房间功能合并后的现行行为写；**4 人跨网络真机通话尚未实测**（见 TEST.md 未测清单），不要把本地/自动化结果当成真机验证，也不是正式版宣称。旧一对一的历史本地测试记录见 TEST.md。

**已知提示**：有测试手机打开 `voice.example.com` 时出现过证书警告。出现证书警告时不要继续访问，也不要点「高级」绕过；请截图反馈，并先检查手机时间、系统/浏览器信任库和网络环境。

## 2. 使用说明

### 2.0 免账号联系人（推荐）

1. 第一次打开时设置昵称。设备会自动生成并保存在本机的长期身份，不用手机号、密码或微信登录；之后可改昵称。
2. 点“邀请朋友”生成一次性链接，可用系统分享发到微信，也可复制。链接 24 小时内只能用一次，令牌在 `#` 后面，不会随网页请求发给服务器日志。
3. 朋友打开链接，设置自己的昵称（已有身份则跳过），确认邀请后，双方互为联系人。
4. 以后双方打开“轻声”时，首页会显示联系人在线/离线；点在线联系人的“呼叫”即可，对方看到昵称后点一次“接听”，不用填房间码。删除联系人会同时解除双方关系。
5. 联系人呼叫仍是一对一；6 位房间码房间保留给临时通话，最多 4 人（见 2.1）。

后台限制：本功能不做常驻后台或离线推送。应用在后台时可能被手机系统挂起或清理；连接断开或心跳超时后会显示离线，重新打开/回到前台会自动恢复身份、联系人并重连。关着应用时不会像微信一样响铃。换手机、清浏览器数据或卸载 App 会丢本机身份，需要重新邀请。通话中 Android App 仍使用原有前台服务。

隐私与安全：只有互为联系人才能看在线状态或呼叫；服务端只保存身份密钥和邀请令牌的哈希，联系人数据文件权限为 0600。音频仍经 WebRTC 加密传输，服务器不处理音频。

### 2.1 房间码房间（最多 4 人）

1. 每个人用手机或电脑浏览器（Chrome / Safari）打开：**https://voice.example.com**
   - 如果出现证书安全提示：**不要继续访问**，截图发给维护者检查。
2. **房主点「创建房间」**，允许麦克风后屏幕出现 6 位房间码，把房间码或邀请链接（形如 `https://voice.example.com/#room=ABC234`，仅为示例）发给朋友。
3. 朋友输入房间码点「加入」后先**等待房主批准**：等待期间麦克风不发送，也听不到房间里的声音。房主对每个申请逐个点「批准」或「拒绝」；申请超时或被拒绝后可重新申请。
4. 批准后才建立语音连接。房间含房主在内最多 4 人，满员时新人不能加入。
5. **房主离开后，由最早加入的剩余成员接任房主**，继续审批后续申请；其余成员之间的通话不因此重建为服务器转发。
6. 通话中可静音/取消静音、挂断离开；成员列表会标出房主。

### 2.2 电脑 ↔ 手机

联系人一对一和房间码房间都可混用手机与电脑浏览器；电脑浏览器同样需要允许麦克风。多人时建议每人戴耳机，减少回声。

### 2.3 使用限制 / 注意事项

- 只做**纯语音**：联系人一对一，或最多 4 人的房间码房间；没有视频、录制、聊天、账号、通话历史或离线推送。
- 4 人房间是 Mesh：每人最多同时连另外 3 人（全房最多 6 条连接），上行流量、耗电和发热都比一对一高；这也是上限只设 4 人的原因，不做 SFU 大会议。
- 房间码仍应只发给朋友；房主审批是第二道门，但不要公开分发房间码。
- 需要 **HTTPS** 才有麦克风——线上是 HTTPS，微信内置浏览器/部分 App 内置 WebView 可能不支持，请用 Chrome / Safari。
- 如果浏览器曾拒绝过麦克风：到浏览器「网站设置 → 麦克风」允许 `voice.example.com` 再刷新。
- 「正在连接…」很久：先换网络重试，并检查服务端 Cloudflare TURN 配置与日志（短凭据由服务端按需签发，见 5.1 和第 9 节）；不要手工往仓库或文档里塞共用 TURN 凭据。
- 隐私：音频用 WebRTC 的 DTLS-SRTP 端到端加密；VPS 只做信令与房间名册（内存状态），不拿音频。走 TURN 时加密后的媒体经 Cloudflare TURN 转发，Cloudflare 也解不开。
- 房间名册只在服务端内存里：服务重启会结束现有房间，需重新建房；联系人数据则单独持久化（见 DEPLOY.md）。

### 2.4 切到后台 / 锁屏后断开怎么办

这是手机浏览器的系统级限制：页面进入后台/锁屏后，Chrome 会挂起 JS、让信令 WebSocket 睡掉，部分机型还会直接暂停 WebRTC 音频，网页无法像原生电话那样“永远在线”。页面已做了三项尽量保活措施（2026-12-14 加）：

- **屏幕常亮**：通话建立后自动调用 `navigator.wakeLock.request('screen')`，防止自动锁屏（切到别的 App 或手动锁屏时浏览器会释放它）；
- **MediaSession**：登记“轻声 · 语音通话中”的媒体会话/播放状态，帮助 Android 把本页按“正在播放音频”而不是后台闲置处理；
- **自动重连**：`peer.on('disconnected')` 后 800ms 自动 `peer.reconnect()`；`iceConnectionState` 变 `disconnected/failed` 时 1.5s 后尝试 `pc.restartIce()`（最多两次）；切回前台时也会再补一次 `reconnect()` / `restartIce()`；并在状态栏提示「正在重连…」。

实际建议：
1. 通话时**尽量保持页面在前台**，不要切到微信/其他 App；
2. 小米/OPPO 等手机：设置 → 电池 → Chrome → 省电策略设为「无限制」，并在多任务里给 Chrome 加锁；
3. 可以用 Chrome 的「添加到主屏幕」以独立窗口打开，减少被切走的概率；
4. 如果仍然被系统断开：**回到页面后会自动尝试重连**；不行就挂断，重新输入原房间码、按页面提示申请加入（服务重启后房间不存在）。
5. 要做到真正的“锁屏也一直能通话”，需要原生 App（或至少 Capacitor/TWA + 前台服务），纯网页做不到 100%。

## 3. 整体架构

```
 浏览器 A / B / C / D（web/）
        │
        │  信令（WSS，经 Cloudflare 边缘 + Tunnel）
        │  ├─ /peerjs           PeerJS：转发 SDP / ICE
        │  ├─ /api/rooms/ws     4 人房间：申请、审批、名册、房主接任（仅内存）
        │  └─ /api/contacts/ws  联系人在线状态与一对一呼叫信令
        ▼
 VPS 上 Node 进程（仅 loopback）：静态页面 + 上述信令 + /api/ice
        │
        │  媒体：WebRTC 纯语音（DTLS-SRTP），不经 VPS
        └─ 联系人：一条一对一连接
           房间：成员两两 Mesh（4 人最多 6 条），直连优先，
                 直连不通的那一对走 Cloudflare TURN 中继（仍为加密包）
```

| 平面 | 走什么 | 经过谁 |
|---|---|---|
| 信令 | WebSocket（`/peerjs`、`/api/rooms/ws`、`/api/contacts/ws`） | Cloudflare 边缘 → Tunnel → VPS Node |
| 配置 | HTTPS `GET /api/ice` | 同上；只下发 Cloudflare STUN 与按需签发的 Cloudflare TURN 短凭据 |
| 媒体 | WebRTC（UDP/TCP，DTLS-SRTP 加密） | 浏览器之间直连优先；不行时走 Cloudflare TURN |

**核心原则不变：VPS 只帮成员互相找到、维护房间名册并交换连接信息，从不接触音频；不用 SFU。**

## 4. 客户端做了什么（`web/`）

原生 HTML/CSS/JS，无构建步骤；PeerJS 客户端库由服务端同源提供（`/vendor/peerjs.min.js`），不引外部 CDN。

- **联系人一对一**：本机长期身份、邀请链接、在线状态与呼叫/接听/拒绝；接通后是一条 PeerJS/WebRTC 语音连接（见 2.0）。
- **4 人房间**：房主建房拿 6 位房间码；申请人经 `/api/rooms/ws` 提交申请，批准前麦克风不发送、也收不到房间音频。批准后，服务端告知应拨打的现有成员，浏览器与每位成员各建一条 PeerJS/WebRTC 连接，拼成 Mesh。
- 麦克风用 `getUserMedia` 纯音频（回声消除、降噪、自动增益）；静音/挂断见页面按钮。
- 连接状态以 `iceConnectionState` 为准，不只看收到远端 track 就报“已连接”，避免假连接。断线重连、后台保活的限制见 2.4；4 人场景的断线/重连与房主接任仍待真机实测（TEST.md）。
- 邀请信息放在 URL fragment（`#` 后），不随网页请求进服务器日志。

## 5. 服务端做了什么（`signaling/`）

单个 Node 进程（默认仅监听 loopback，见 DEPLOY.md）：

- Express 静态页面与安全响应头（CSP、`nosniff`、`Referrer-Policy`、麦克风 `Permissions-Policy` 等）、`/healthz`、真实 404/robots；
- `/peerjs`（PeerServer）：登记 peer id、转发 offer/answer/ICE，`allow_discovery:false`；带 error 监听、帧大小上限、Origin 校验与按 IP 限流（PR #1）；
- `/api/rooms/ws`（`rooms.js`）：4 人房间的申请/逐个审批/满员/名册/房主接任。**全部内存状态，不落盘**；服务重启即结束所有房间。房间码、重连令牌、peer id、昵称不进日志，重连令牌只存哈希；
- 联系人 HTTP API 与 `/api/contacts/ws`（`contacts.js`）：免账号身份、一次性邀请、在线状态与一对一呼叫信令；联系人数据单独持久化在代码目录外（见 DEPLOY.md），密钥/令牌只存哈希；
- `GET /api/ice`：只返回 Cloudflare STUN（`stun:stun.cloudflare.com:3478`，PR #4 已删 Google STUN，Peer 创建时显式传应用 ICE，不会落到库默认 STUN），配置了 TURN key 时再加 Cloudflare TURN 短凭据；按 IP 限流、不缓存。

服务端不处理、不录制音频，也没有 SFU/转码。

### 5.1 `/api/ice` 里 TURN 的配置来源

现行做法是 PR #2 的 Cloudflare Realtime TURN **短凭据**：TURN key 只放在服务器的受限环境文件里（配置方法见 DEPLOY.md 第 3.1 节，值不要进聊天、仓库或文档），`/api/ice` 按需向 Cloudflare 换一份短时凭据下发；请求失败时降级为仅 STUN 直连。旧的共用静态凭据/`turn-config.json` 手工刷新做法已不是现行配置，不要再照旧记录操作；也不要把 `/api/ice` 完整响应贴出来，里面有当次短凭据。

## 6. 网络协议细节：为什么需要 TURN

- `RTCPeerConnection` 生成三类 ICE candidate：
  - `host`：本机局域网地址
  - `srflx`：经 STUN 问到的公网映射地址
  - `relay`：经 TURN 的转发地址
- 同一 Wi‑Fi 下，走 `host` 本应直连，但历史本地测试中 Windows 防火墙挡住本机 UDP 入站，当时实测 `iceConnectionState` 一直 `checking` → `failed`，`remote-audio` track `muted=true`、RMS=0。**所以需要 TURN 中继**：把音频包经 Cloudflare TURN 服务器转发到对方，就能通。
- 那次历史本地测试用上 Cloudflare TURN 后（不代表 4 人跨网络已测）：`iceConnectionState=connected`、`connectionState=connected`，两边 remote track `muted=false`，音频电平 RMS > 0。
- WebRTC 的音频在浏览器间是 **DTLS-SRTP 端到端加密**的；TURN 只转发加密后的包，TURN 服务器解不开。
- STUN/TURN 由 `/api/ice` 在建房/加入时下发（见 DEPLOY.md 3.1）（只有 Cloudflare STUN + Cloudflare TURN 短凭据），并显式传给每条 Peer 连接。Mesh 里每对成员各自选路：可以一对直连、另一对走 TURN。
- 注意：PeerJS 只负责"约见"； SDP 的 m=audio、ICE、DTLS 全是浏览器原生 WebRTC。

## 7. 域名与部署：Cloudflare Tunnel（为什么不用 VPS 的公网端口）

### 7.1 为什么是 Tunnel，不是直接开端口

VPS 上已有其他服务与防火墙策略，所以本项目**不新开任何入站端口、不碰其他服务和防火墙**：

- VPS 只起 Node，监听 `127.0.0.1:9000`（loopback）；
- `cloudflared` 作为客户端**主动出站**连 Cloudflare 边缘（QUIC），Cloudflare 把 `https://voice.example.com` 的流量经隧道送进 `127.0.0.1:9000`；
- Cloudflare 边缘负责 HTTPS 证书（`*.example.com` 的 Let's Encrypt 证书）；Cloudflare 官方 FAQ 明确支持 WebSocket（PeerJS 的 `/peerjs` 需要）；
- 没有新增公网端口。

### 7.2 部署要点（细节见 DEPLOY.md）

Tunnel 只新增 `voice.example.com` 一条记录，ingress 指向本机 loopback 上的 Node 服务；Tunnel ID、凭据文件内容、服务器地址等不写进仓库文档。应用的安装、systemd、联系人数据目录、TURN 环境文件、验证与回滚一律以 DEPLOY.md 为准，本文不再抄一份容易过时的命令。注意房间名册在内存里，重启服务会结束进行中的房间。

## 8. 用了哪些东西（技术栈与许可证）

| 层 | 用了什么 | 说明 |
|---|---|---|
| 客户端 UI | 原生 HTML/CSS/JS | 无构建步骤，手机浏览器直接用 |
| WebRTC 封装 | **PeerJS** `peerjs@1.5.5`（MIT） | 简化 `RTCPeerConnection` 的 offer/answer/ICE 事件；底层还是浏览器原生 WebRTC |
| 信令服务 | **PeerServer** `peer@1.0.2`（MIT） | Node 的 WebSocket 信令 |
| HTTP 服务 | **Express** `4.22.3`（MIT） | 静态站点 + `/api/ice` |
| 运行时 | Node.js v22.24.0 | 见 DEPLOY.md |
| 公网入口 | **Cloudflare Tunnel**（cloudflared 2026.12.0） | 出站连接；不用开端口；Cloudflare 边缘 HTTPS/WSS |
| NAT 穿透 | 仅 Cloudflare STUN；**Cloudflare Realtime TURN** 短凭据 | 直连优先，TURN 兜底；不使用 Google STUN |
| TLS | Cloudflare 边缘 `*.example.com` Let's Encrypt 证书 | 在 Cloudflare 边缘终止 |
| 数据 | 无数据库 | 房间名册仅内存；联系人单独持久化（哈希） |

没采用 LiveKit/Jitsi 等 SFU（朋友小圈子最多 4 人 Mesh 够用，且 SFU 端口/资源不合适）；没引外部 CDN 脚本。

## 9. 故障排查

| 现象 | 处理 |
|---|---|
| 手机 Chrome 提示「连接不安全 / ERR_CERT_AUTHORITY_INVALID」 | 不要继续访问或绕过警告；截图反馈，检查手机时间、系统/浏览器信任库、网络环境和证书链 |
| 打不开 / 无响应 | 电脑 `curl https://voice.example.com/healthz`；若失败，按 DEPLOY.md 检查应用与 Tunnel 状态 |
| 一直「正在连接…」 | 换网络重试；维护者检查服务端 TURN 环境配置与日志（短凭据按需签发，见 DEPLOY.md 3.1），不要手工塞共用凭据 |
| 「房间不存在」 | 房间码错、成员已全部离开，或服务重启过（名册仅内存）；重新建房 |
| 申请一直没通过 / 房间已满 | 等现任房主逐个批准；满 4 人时需有人离开后再申请 |
| 麦克风权限被拒 | 浏览器地址栏站点设置 → 麦克风 → 允许 → 刷新 |
| 听不到对方 | 确认双方都没点静音；点一下页面（移动端音频播放需要手势）；检查音量 |
| 第 5 个人加入 | 不支持，房间上限 4 人；联系人呼叫仍是一对一 |
| 服务重启后房间没了 | 预期行为：房间名册只在内存，重新建房；联系人数据不受影响 |

## 10. 文件索引

| 文件 | 作用 |
|---|---|
| `web/index.html` | 页面结构：首页 / 房间页 / 静音挂断按钮 / `<audio>` |
| `web/app.js` | 全部客户端逻辑：房间码、getUserMedia、PeerJS、状态、静音、挂断 |
| `web/styles.css` | 手机优先样式 |
| `signaling/server.js` | Node 信令+静态+`/api/ice`+`/healthz`+安全头 |
| `signaling/ice.js` | 仅 Cloudflare STUN + Cloudflare TURN 短凭据 |
| `signaling/rooms.js` | 4 人房间信令与内存名册（`/api/rooms/ws`） |
| `signaling/contacts.js` | 免账号联系人与一对一呼叫信令 |
| `signaling/test/` | 自动化测试（ICE、安全、联系人、房间等） |
| `docs/RESEARCH.md` | 候选开源项目调研（PeerJS / LiveKit / Jitsi / Galene / mediasoup / coturn） |
| `docs/PLAN.md` | 技术线评审、端口红线 |
| `docs/DEPLOY.md` | 部署/回滚手册 |
| `docs/TEST.md` | 现行未测清单 + 历史测试记录 |
| `docs/USAGE.md` | 本文件 |
