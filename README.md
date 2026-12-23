# 轻声（Qingsheng Voice Call）

给自己和朋友用的 WebRTC 纯语音通话：免账号联系人一对一呼叫 + 最多 4 人房间，网页和安卓 App 都能用。不做商用，不做离线推送，双方打开应用时才能拨通。

## 功能

- **免账号联系人**：昵称 + 长期设备身份，24 小时单次邀请链接互加联系人，在线状态，一键呼叫（含拒绝 / 取消 / 超时 / 忙线）
- **4 人房间**：房间码加入，房主逐个批准，房主离开自动接任，成员名单与静音状态，单人掉线不挂整屋，断线 20 秒重连宽限
- **房间码直连**：保留原始房间码一对一方式
- **ICE 策略**：Cloudflare STUN + Cloudflare Realtime TURN 短时凭据（服务端按需签发 6 小时凭据，长期密钥不出服务器；签发失败降级 STUN 直连，不回退共享凭据）
- **安全**：信令限流与防畸形消息、接听需确认、安卓签名口令只走环境变量

## 结构

```
signaling/   Node.js 信令服务（联系人、房间、ICE 签发，含测试）
web/         网页前端
app-voice/   Capacitor 安卓 App（前台服务保活）
docs/        部署 / 使用 / 测试 / 发布文档
```

## 运行

```bash
cd signaling && npm install && npm start   # 默认监听 127.0.0.1:9000
```

生产部署经 Cloudflare Tunnel 出站提供 HTTPS（麦克风需要安全上下文），TURN 密钥等敏感配置只放服务器环境文件，详见 `docs/DEPLOY.md`。安卓 release 构建需要自备 keystore 并设置 `KS_PASSWORD` 环境变量。

## 说明

- 本仓库为当前代码快照；安卓图标/启动图等二进制图片与 gradle-wrapper.jar 未包含，构建 App 前需自行补齐（`gradle wrapper` 可再生 wrapper）。
- 房间状态只放内存，服务重启房间消失；联系人数据存服务状态目录。
- 真机跨网络通话（移动流量下 TURN 中转、回声、后台保活）仍在持续验证中。
