# 交付与版本说明

> 更新：2026-12-16
> GitHub 仓库：https://github.com/daiyihui06/voice-call（私有）
> 线上服务：https://voice.example.com
> 定位：朋友小圈子纯语音，不商用。本文不打新标签、不宣称正式版；4 人跨网络真机尚未实测。

## 1. 当前功能

- **免账号联系人一对一**：本机长期身份、24 小时一次性邀请链接、互加联系人、双方打开时在线状态与一键呼叫；无离线推送，关着应用不响铃。
- **房间码房间最多 4 人**：浏览器 Mesh、直连优先；房主逐个批准/拒绝，等待批准时麦克风不发送；房主离开由最早剩余成员接任；满员 4 人。
- **网络与隐私**：仅 Cloudflare STUN + Cloudflare TURN 短凭据兜底；VPS 只做信令与房间名册（内存状态，重启结束房间），音频 WebRTC 加密、不经 VPS、不用 SFU。没有视频、录制、聊天、账号或通话历史。

## 2. 版本脉络

| 节点 | 内容 |
|---|---|
| `v0.1.0` / `v0.2.0`（旧标签） | 早期一对一网页版与安卓壳；历史本地测试见 TEST.md，不代表现行版本已跨网络真机验证 |
| PR #1 | 安全加固：信令 error 监听与帧上限、限流、Origin 收窄、日志脱敏、接听确认等 |
| PR #2 | Cloudflare Realtime TURN 短凭据（key 只留服务器） |
| PR #3 | 免账号联系人一对一 |
| PR #4 | 删除 Google STUN，只留 Cloudflare STUN |
| 本轮 | 房间码房间升级最多 4 人 Mesh；本文按合并后行为写，未打标签，真机跨网络未测 |

PR #1–#4 已合并上线。安卓壳若继续分发，须先确认打包的网页副本与现行功能一致并真机测试，不要默认旧 APK 含新功能。

## 3. 仓库结构（要点）

```
web/          网页前端（联系人、4 人房间、通话 UI）
signaling/    Node：server.js / rooms.js / contacts.js / ice.js / security.js + test/
app-voice/    Capacitor 安卓壳工程
docs/         USAGE / TEST / DEPLOY / RELEASE，及历史 PLAN / RESEARCH
```

凭据、服务器地址、TURN key、签名口令等一律不入库、不写文档；部署配置见 DEPLOY.md。

## 4. 待办

- [ ] 按 TEST.md「现行真机清单」测 4 人跨网络、审批、满员、房主转移、断线重连、回声/发热，及联系人一对一回归；
- [ ] 微信内置浏览器实测；
- [ ] 安卓壳如需更新：同步网页副本、真机测锁屏/后台后再分发。
