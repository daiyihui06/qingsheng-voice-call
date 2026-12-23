# 部署与回滚手册（仅文档）

> **重要：本文所有服务器侧命令均仅为示例，必须由用户本人确认后手动执行。**
> 本会话没有执行任何 SSH、部署、防火墙或代理相关操作。
> **红线：不得使用或改动 TCP 443、UDP 443、UDP 20000–50000、8080、8443、44157、80；不得 flush nftables ruleset；不得启用 nftables.service；不得修改现有代理配置。**
> 推荐部署方式是 **Cloudflare Tunnel**：它不需要在 VPS 上新增任何入站端口，也不改防火墙。

## 0. 部署前检查（只读，需用户确认后手动执行）

在 VPS 上执行以下只读命令，留一份“部署前快照”：

```bash
# 记录当前监听端口，部署后对比
ss -tulnp | sort > /tmp/ports-before.txt

# 记录代理相关服务状态
systemctl is-active sing-box nginx x-ui fail2ban ssh qfilter
```

确认：

- `9000` 端口当前没有被占用（`ss -tulnp | grep ':9000'` 应为空）；
- `voice.example.com` 这个子域名当前没有被现有服务使用（在 Cloudflare DNS 页面确认）；
- 不改动现有 `example.com` 的 SSL/TLS 模式（保持现状，通常是 Flexible）。

如果 9000 被占用，换一个未使用的 **loopback 端口**（例如 9010），并在下面所有位置同步修改，不要占用红线端口。

## 1. 本机开发运行（需用户确认后手动执行）

```bash
cd signaling
npm install
npm start
```

打开 `http://127.0.0.1:9000`。手机浏览器不能直接用 `http://电脑IP:9000` 访问麦克风（非安全上下文），手机测试请看第 3 节的 Tunnel 方式或使用 localtunnel/cloudflared 临时隧道。

## 2. 生产部署（Cloudflare Tunnel，推荐，需用户确认后手动执行）

### 2.1 部署 Node 服务

以 Ubuntu 24.04 为例（如果 VPS 没有 Node 20+，安装 NodeSource 的 LTS 需要用户确认）：

```bash
sudo mkdir -p /opt/voice-call
sudo chown "$USER":"$USER" /opt/voice-call
# 将本项目除 node_modules 外的文件同步到 /opt/voice-call
# 例如在本地执行：scp -r docs web signaling /opt/voice-call/
cd /opt/voice-call/signaling
npm ci --omit=dev
```

创建 systemd 单元 `/etc/systemd/system/voice-call.service`（需用户确认后手动创建）：

```ini
[Unit]
Description=Voice call signaling server
After=network.target

[Service]
Type=simple
User=voice
Group=voice
WorkingDirectory=/opt/voice-call/signaling
ExecStart=/usr/bin/node /opt/voice-call/signaling/server.js
Environment=NODE_ENV=production
Environment=PORT=9000
Environment=HOST=127.0.0.1
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
StateDirectory=voice-call
StateDirectoryMode=0700
UMask=0077
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

> 需要先创建 `voice` 系统用户（`sudo useradd --system --home /opt/voice-call --shell /usr/sbin/nologin voice`），并把文件所有权切到该用户。此步骤同样需用户确认。

启动与检查（需用户确认后手动执行）：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now voice-call
systemctl status voice-call --no-pager
curl -s http://127.0.0.1:9000/healthz
```

预期返回：`{"ok":true}`。

4 人房间走同一 Node 进程的 `/api/rooms/ws` WebSocket（经现有 Tunnel 转发，不新增端口）；房间名册、申请与房主状态**只在内存**，无数据文件要备份，重启/升级服务会结束进行中的房间并需重新建房——升级尽量挑没人通话时。房间码、重连令牌、peer id、昵称不得记入日志。

联系人数据默认写入 systemd 的 `STATE_DIRECTORY/contacts.json`（通常 `/var/lib/voice-call/contacts.json`）；没有 systemd 时为项目 `data/contacts.json`，也可用 `CONTACTS_DATA_FILE` 指定绝对路径。目录应为 0700、文件 0600。升级代码时不要删除或覆盖该文件，备份代码时应单独备份数据目录；数据文件损坏时服务会明确拒绝启动，不会悄悄清空。

### 2.2 创建 Cloudflare Tunnel

两种方式二选一，**都不需要修改服务器防火墙**。

#### 方式 A：Cloudflare 控制台（推荐，最简单）

1. Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel；
2. 选择 `Cloudflared`，按页面提示在 VPS 安装连接器（安装命令由 Cloudflare 页面生成）；
3. 添加 Public Hostname：`voice.example.com` → `http://127.0.0.1:9000`；
4. 保存后 Cloudflare 会自动创建该子域名的 CNAME（只新增 `voice`，不改动其他记录）。

#### 方式 B：命令行（需用户确认后手动执行）

```bash
cloudflared tunnel login
cloudflared tunnel create voice-call
cloudflared tunnel route dns voice-call voice.example.com
```

`/etc/cloudflared/config.yml` 示例：

```yaml
tunnel: <TUNNEL_ID>
credentials-file: /etc/cloudflared/<TUNNEL_ID>.json
ingress:
  - hostname: voice.example.com
    service: http://127.0.0.1:9000
  - service: http_status:404
```

启动：

```bash
sudo systemctl enable --now cloudflared
systemctl status cloudflared --no-pager
```

> 如果 VPS 已经安装了其他 tunnel，请只在现有配置中**新增** ingress 规则，不要覆盖或删除现有规则。

### 2.3 部署后验证（需用户确认后手动执行，均为只读）

```bash
curl -s https://voice.example.com/healthz
curl -s https://voice.example.com/api/ice

# 确认服务只监听 loopback
ss -tulnp | grep ':9000'

# 对比部署前后端口列表，确保现有代理端口没有变化
ss -tulnp | sort > /tmp/ports-after.txt
diff -u /tmp/ports-before.txt /tmp/ports-after.txt || true

# 代理服务状态必须保持正常
systemctl is-active sing-box nginx x-ui
```

预期：

- `healthz` 返回 `{"ok":true,...}`；
- `voice.example.com` 只有 `127.0.0.1:9000` 监听，**没有任何公网监听新增**；
- `sing-box` / `nginx` / `x-ui` 状态与部署前一致；
- 浏览器打开 `https://voice.example.com` 无证书错误、无 CSP 报错。

## 3. 可选：TURN（提升弱网/对称 NAT 成功率，需用户确认后手动执行）

### 3.1 推荐：Cloudflare Realtime TURN 短时凭据（不新增端口）

服务端已经实现：STUN 优先直连；配置了 Cloudflare TURN key 后，`/api/ice` 每次向 Cloudflare 换一份 6 小时有效的短时凭据给这一次通话（官方上限 48 小时）。前端在建房/加入时才请求，不在打开页面时白签。Cloudflare 未配置时沿用旧的静态 `TURN_URLS` / `turn-config.json` 兼容现有部署；一旦配置了 key，旧的共用凭据就不再下发，Cloudflare 请求失败或超时（3 秒）只降级为 STUN 直连。`/api/ice` 每 IP 5 分钟最多 20 次且不缓存。

你只需要做一次：

1. 在 Cloudflare Dashboard 打开 **Realtime > TURN Server**，创建一个 TURN key。key 的 secret 只在创建时显示一次，丢了只能新建一个；
2. 在服务器上把 key ID 和 secret 写进只有 root 能读的环境文件（**不要**把值发到聊天、仓库或文档里）：

```bash
sudo install -m 600 /dev/null /etc/voice-call.env
sudoedit /etc/voice-call.env
```

文件内容只有两行（变量名与 Cloudflare 官方文档一致）：

```ini
TURN_KEY_ID=<创建 key 时的 key ID>
TURN_KEY_API_TOKEN=<创建 key 时的 secret>
```

3. 在 `voice-call.service` 的 `[Service]` 里加一行 `EnvironmentFile=/etc/voice-call.env`，然后 `sudo systemctl daemon-reload && sudo systemctl restart voice-call`（仅重启本服务，不动代理）。如果暂时还是手工启动，就在启动命令的环境里带上同样两个变量，不要写进代码目录；
4. 验证：建房后用 `chrome://webrtc-internals` 看候选类型应出现 `relay`；再用 Wi-Fi 对手机流量真机测一次。不要把 `/api/ice` 的完整响应贴到聊天或截图里，里面有当次通话的短时凭据。

费用（以 Cloudflare 官方文档为准，2026-12 核对）：STUN 免费不限量；Realtime TURN 每月前 1,000 GB 出站流量免费（与 SFU 共享，本项目不用 SFU），超额按 $0.05/GB 计费。纯语音流量很小，朋友之间正常使用离免费额度很远；但域名是公开的，限流只能减慢陌生人批量签凭据、不能完全杜绝，所以偶尔看一眼 Cloudflare Realtime 的用量分析，异常时删掉旧 key 换一个新的。另外 Cloudflare 的中国网络不承载 Realtime，国内的 TURN 流量会连到境外节点，延迟和可用性必须真机实测；实在不行再考虑 3.2 的自建方案。

> TURN key 只留在服务器上，浏览器只拿到 6 小时有效的短时凭据。不要在仓库或文档中写死任何真实 key 或凭据。

### 3.2 不推荐：自建 coturn（会触碰防火墙/端口红线）

自建 coturn 需要放行 `3478/5349` 和一段 UDP 中继端口。默认 `49152–65535` 与红线 UDP `20000–50000` 有交集（49152–50000），必须自定义 `min-port/max-port` 到红线之外，并且要修改 qfilter 防火墙。**本文不提供直接执行命令；必须先单独征求用户同意。**

## 4. 回滚步骤（需用户确认后手动执行）

### 4.1 回滚应用与 Tunnel

```bash
# 停止并禁用本项目的服务
sudo systemctl disable --now voice-call
sudo systemctl disable --now cloudflared   # 仅当该 cloudflared 只服务本项目时

# 删除本项目文件（仅 /opt/voice-call，不要删除其他目录）
sudo rm -rf /opt/voice-call
sudo rm -f /etc/systemd/system/voice-call.service
sudo systemctl daemon-reload
```

- Cloudflare 控制台：删除 `voice.example.com` 的 Public Hostname 与对应 Tunnel；
- 如果用了 CLI 方式：`cloudflared tunnel delete voice-call`，并在 DNS 页面删除仅属于 `voice` 的 CNAME；
- **不要**删除或修改其他 DNS 记录、SSL 模式、现有 Tunnel。

### 4.2 回滚 TURN 配置

- 从 `voice-call.service` 删除 `EnvironmentFile=/etc/voice-call.env`（以及旧的 `TURN_URLS` / `TURN_USERNAME` / `TURN_CREDENTIAL`，如果有），再删除 `/etc/voice-call.env`；想彻底停用就在 Cloudflare 控制台删掉那个 TURN key；
- `sudo systemctl daemon-reload && sudo systemctl restart voice-call`；
- 不需要动防火墙。

### 4.3 回滚后核对

```bash
systemctl is-active sing-box nginx x-ui
ss -tulnp | sort > /tmp/ports-rollback.txt
diff -u /tmp/ports-before.txt /tmp/ports-rollback.txt || true
```

预期：现有代理服务全部正常，端口列表回到部署前状态（最多多出 9000 的临时监听，若服务已停止则消失）。

## 5. 运维注意事项

- 不要使用 `nft flush ruleset`、不要启用 `nftables.service`、不要修改 `/etc/qfilter.nft`（除非另行确认）。
- 不要改动现有 nginx 的 44157/8080 站点、sing-box 的 80/443、3x-ui 的 8443/37740。
- `voice-call` 只监听 `127.0.0.1:9000`；如必须改成其他端口，必须确认该端口不在红线列表且未被占用。
- 日志：`journalctl -u voice-call -f`；不要记录音频、房间码、令牌、peer id 或昵称。
- 更新版本：先 `npm ci --omit=dev`，再 `sudo systemctl restart voice-call`；回滚用上一份 `/opt/voice-call` 备份。
