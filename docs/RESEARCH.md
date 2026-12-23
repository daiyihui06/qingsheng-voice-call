# 1 对 1 语音通话网页版 — 开源方案调研与推荐

> 调研日期：2026-12-13
> **历史文档**：调研时只看一对一 MVP。现行在此基础上加了免账号联系人一对一与最多 4 人 Mesh 房间，仍不用 SFU；STUN 只用 Cloudflare、TURN 为 Cloudflare 短凭据。现行行为以 USAGE.md 为准。
> 范围：仅“1 对 1、纯语音、手机浏览器为主”的最小可跑方案；视频、多人、录制不在本次范围。
> 结论先行：推荐 **PeerJS（客户端，MIT）+ PeerServer（信令服务端，MIT）+ 原生 WebRTC P2P**；TURN 优先选 **Cloudflare Realtime TURN**（无需在 VPS 上开端口），不采用 SFU。

## 1. 结论与推荐

### 推荐组合

| 层 | 选择 | 许可证 | 说明 |
|---|---|---|---|
| 浏览器端 | [PeerJS](https://github.com/peers/peerjs) `peerjs@1.5.5` | MIT | 封装 `RTCPeerConnection` 的 offer/answer/ICE 流程，媒体仍是浏览器原生 WebRTC 点对点传输 |
| 信令服务 | [PeerServer](https://github.com/peers/peerjs-server) `peer@1.0.2` | MIT | 只转发会话元数据与 ICE 信令；媒体不经过服务器 |
| STUN | `stun.cloudflare.com:3478` | 公共服务 | 用于 NAT 地址发现；Cloudflare STUN 官方免费、无额度限制 |
| TURN（可选） | [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/) | 商业服务 | 有免费额度（官方 FAQ：TURN 出站 1,000 GB/月免费，超出 $0.05/GB）；无需在 VPS 开端口 |
| 部署 | [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/) | 官方工具 | `cloudflared` 主动向外连接 Cloudflare，**不需要任何入站端口**；官方 FAQ 明确支持 WebSocket |

### 为什么是 PeerJS，而不是 SFU

1. **1 对 1 不需要 SFU。** 两端的音频流直接 P2P 传输；服务端只负责帮助双方交换 SDP/ICE，成本最低，延迟最小。
2. **服务器资源极省。** VPS 只有 1 vCPU / 961 MB；PeerServer 是轻量 Node 进程，没有媒体转发或转码，适合这台机器。
3. **不碰现有代理端口。** 服务端进程只监听 `127.0.0.1:9000`，通过 Cloudflare Tunnel 暴露；不需要 80/443/8080/8443/44157/20000-50000 中任何一个端口。
4. **许可证干净。** PeerJS 与 PeerServer 均为 MIT，可直接用于上线，不涉及 AGPL 传染。
5. **代码量最小。** 一个 Node 进程同时提供静态页面和 WebSocket 信令，无数据库、无 Redis、无 Docker。

### 主要限制（必须在 PLAN/TEST 中记录）

- 纯 P2P 在双方都处于对称 NAT / 严格企业防火墙时会连不上，需要 TURN。MVP 默认只用 STUN；正式给朋友用建议启用 Cloudflare TURN 或自建 TURN（后者需要新端口，需另行确认）。
- 房间码是唯一凭据，适合朋友间小范围使用；不适合公开注册、陌生人匹配或付费场景。
- 没有持久化、审计、封禁、限流；公网长期运行前应加反向代理层限流和日志。
- 手机浏览器要求 HTTPS（`getUserMedia` 的安全上下文要求），Tunnel 正好提供 HTTPS/WSS。

## 2. 候选项目对比

评分维度：许可证、架构、部署复杂度、与 VPS 端口红线冲突程度、1 对 1 语音适配度、维护活跃度。

| 候选 | 许可证 | 架构 | 资源/端口 | 1 对 1 适配 | 结论 |
|---|---|---|---|---|---|
| **PeerJS + PeerServer** | MIT | P2P + 轻量信令 | 单 Node 进程；默认 9000 | 极佳，最少代码 | **采用** |
| simple-peer | MIT | P2P 封装库 | 需自己写信令服务 | 好，但库自 2022 年后基本不维护 | 备选，不采用（陈旧） |
| LiveKit | Apache-2.0 | SFU | 官方建议 4 核/8 GB；TCP 7880/7881，UDP 50000–60000（会与红线 UDP 20000–50000 在 50000 处相交，需改范围） | 强，但对 1 对 1 过重 | 排除（资源/端口冲突/复杂度） |
| Jitsi Meet | Apache-2.0 | SFU 全家桶（Prosody + Jicofo + JVB） | 组件多；HTTPS 443、JVB UDP 10000，资源要求高 | 强，但远超需求 | 排除（运维复杂、端口冲突） |
| Galene | MIT | Go SFU | 默认 HTTPS 8443（正好在红线端口列表里，需改配置），UDP 媒体端口需额外放行 | 可用，但仍是 SFU | 排除（端口冲突风险） |
| mediasoup | ISC | 低层 SFU 工具库 | Node/C++ 进程，需自行实现信令与媒体路由，UDP 端口段需规划 | 可做，但开发量大 | 排除（MVP 成本过高） |
| coturn | BSD-3 | TURN/STUN 服务 | 3478/5349 TCP/UDP + 49152–65535 UDP（与红线 UDP 20000–50000 部分重叠，需自定义中继段并开防火墙） | 只做 NAT 中继，不是应用 | 不采用自建；优先 Cloudflare TURN |
| Cloudflare Realtime TURN | 商业服务 | 托管 TURN | 无 VPS 端口；客户端连 `turn.cloudflare.com` | 补足 P2P 失败场景 | **可选推荐** |

### 被排除的小型项目（避免误选）

搜索中出现过 `makesnosense/voice`、`SergeAx/zero-call`、`@puspendra/easy-call-engine` 等 MIT 小项目。它们的共同问题：

- Star 数低、维护者少、更新节奏不确定；
- 多数是“完整应用”而非可嵌入的库，自带 Postgres/nginx/coturn 或特定前端框架，反而增加部署面；
- 安全审计、浏览器兼容性没有长期验证。

因此只把它们作为实现思路参考，不作为生产依赖。

## 3. 各候选的关键事实（来自官方/仓库页面）

### PeerJS / PeerServer

- PeerJS 官方仓库标注 MIT；客户端 `peerjs@1.5.5`，README/API 提供 `peer.call(id, stream)`、`call.answer(stream)`、`call.on('stream')` 等 API。
- PeerServer 官方仓库标注 MIT；默认用 WebSocket 做信令，媒体与数据不经服务器代理；示例端口 9000，可设置 `proxied: true` 以适配反向代理。
- 自托管路径：`ExpressPeerServer(server, { path: '/', proxied: true })` 挂载在 `/peerjs` 后，客户端 `path: '/peerjs'`。

### LiveKit

- 官方仓库标注 Apache-2.0，Go 语言，基于 Pion WebRTC 的 SFU。
- 自托管端口（官方文档）：7880/TCP（API 与 WebSocket 信令）、7881/TCP（ICE/TCP 兜底）、50000–60000/UDP（ICE/UDP 媒体），可选 7882/UDP、3478/UDP、5349/TCP 的嵌入式 TURN。
- 官方建议 4 核 8 GB 起步——对 1 vCPU/961 MB 的现有 VPS 明显过重。

### Jitsi Meet

- Apache-2.0。
- 典型组件：Web 前端、Prosody（XMPP 信令）、Jicofo（会议协调）、JVB（SFU）；典型端口 443/TCP 与 10000/UDP。
- 功能和依赖都远超 1 对 1 语音 MVP；部署和升级成本高。

### Galene

- MIT，Go 编写，轻量 SFU，适合中小型会议。
- 默认 HTTPS 8443；媒体还需额外 UDP 端口或 TURN；与用户红线端口 8443 冲突（需改配置，且仍需放行媒体端口）。

### mediasoup

- ISC；只提供媒体层，信令完全由应用实现；C++ worker + Node/Rust API。
- 适合需要自定义 SFU 的团队，不适合“最小可跑”的一次性交付。

### coturn

- BSD-3；标准 TURN/STUN 服务；端口 3478/5349，默认中继 UDP 49152–65535。
- 默认中继段与用户红线 UDP 20000–50000 有交集（49152–50000），必须自定义 `min-port/max-port` 到红线外，并新增防火墙放行；本方案不默认使用。

### Cloudflare Tunnel / TURN

- Cloudflare Tunnel 官方文档：出站连接模型，不需要入站监听；Tunnels FAQ 明确“full support for WebSockets”。
- Cloudflare Realtime TURN：STUN `stun.cloudflare.com:3478` 免费；TURN `turn.cloudflare.com` 支持 3478/udp、443/udp、3478/tcp、80/tcp、5349/tcp；TURN 出站有 1,000 GB/月免费额度（以官方页面为准）。

## 4. 最终推荐

**生产最小方案：**

```
手机浏览器 A ── WebRTC 音频（P2P，DTLS-SRTP）── 手机浏览器 B
       │                                           │
       └──── wss://voice.example.com/peerjs ───────┘
                    Cloudflare Tunnel（出站）
                          │
                127.0.0.1:9000（PeerServer + 静态页面）
```

- 服务器只做信令，不存音频、不转码。
- Cloudflare Tunnel 提供 HTTPS/WSS，不需要在 VPS 上新增任何入站端口，也不需要改防火墙。
- 后续若发现 P2P 失败率高，再启用 Cloudflare Realtime TURN（只改环境变量，不改端口）。

## 5. 参考链接

- [PeerJS 官网](https://peerjs.com/)
- [PeerJS GitHub](https://github.com/peers/peerjs)
- [PeerServer GitHub](https://github.com/peers/peerjs-server)
- [PeerServer Getting Started](https://peerjs.com/server/getting-started)
- [simple-peer GitHub](https://github.com/feross/simple-peer)
- [LiveKit GitHub](https://github.com/livekit/livekit)
- [LiveKit ports & firewall](https://docs.livekit.io/home/self-hosting/ports-firewall/)
- [Jitsi Meet GitHub](https://github.com/jitsi/jitsi-meet)
- [Galene](https://galene.org/)
- [mediasoup GitHub](https://github.com/versatica/mediasoup)
- [coturn GitHub](https://github.com/coturn/coturn)
- [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/)
- [Cloudflare Tunnel FAQ](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/)
