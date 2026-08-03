# P2P 影院 (p2p-cinema)

P2P 观影应用：房间式观影 + WebRTC 语音/视频聊天 + DataChannel 点对点视频传输 + 主机权威同步播放。Web PWA 方案，iOS Safari 可直接使用。

## 架构

```
┌────────────────────────────────────────────┐
│ server (Node.js + Socket.io, :3001)        │
│ 只做信令：房间管理 / SDP-ICE 转发 / 媒体指令广播 │
└────────────────────────────────────────────┘
        │ WebSocket
        ▼
┌────────────────────────────────────────────┐
│ 客户端（React + Vite, :5173）               │
│  ├─ WebRTC mesh：语音/视频聊天               │
│  ├─ DataChannel 传输（64KB/帧）             │
│  │    ├─ MP4: MSE 边下边播（mp4box 分片）   │
│  │    └─ 其他格式: 整文件 Blob 传输回退      │
│  └─ 同步播放：主机权威时间线 + 漂移校正        │
└────────────────────────────────────────────┘
```

## 快速开始

```bash
npm install:all
npm run dev:server   # 终端 1：信令服务器 :3001
npm run dev:client   # 终端 2：前端 :5173
```

浏览器打开 `http://localhost:5173`，创建房间 → 分享房间号 → 加入后主持人选择视频文件传输，全员同步播放。

## 传输协议

- `sync` DataChannel：JSON 控制消息（预留聊天等用途）
- `file` DataChannel：二进制分片帧 `[1字节头长][JSON头][负载]`，头字段 `type: meta|chunk|done`
- meta 携带 `mode: mse|blob` 与 MSE 编解码串 `codec`；chunk 的 `last` 标记一段分片的末尾帧

## MSE 边下边播（MP4）

- 发送端用 mp4box.js 在浏览器内把 MP4 实时分片（初始化段 + 媒体段，约 60 帧/段 ≈ 2.5s，按关键帧对齐），分帧发送
- 接收端 MediaSource 逐段追加，可边收边播；播放中按需裁剪已播区间（保留播放点前 30s / 前看 60s），**整片内存占用与时长成正比而非文件大小**
- **流控（边下边播的关键）**：接收端每 250ms 检查缓冲水位——缓冲前看 > 45s 时通过信令 `fileFlow` 通知主持人暂停发送，播放消耗到 < 15s 后自动恢复；发送端在段边界等待流控信号，缓冲稳定在 ~45s，2GB+ 电影也不会撑爆浏览器 MSE 配额
- **编码过滤**：MSE 仅支持浏览器支持的编码；AC-3/DTS 等音轨会被剔除（`muted` 标记 + 提示），只保留 AAC（`mp4a`）
- 已分片段同时包含视频/音频轨，按到达顺序追加到同一 SourceBuffer
- 非 MP4 或分片失败自动回退为整文件 Blob 传输（`mode: blob`）

## 同步策略

- 主持人 play/pause/seek 时广播时间戳事件
- 主持人每秒广播 `position`，成员偏差 > 0.6s 时 seek 校正
- 新成员加入时向主持人请求当前 `state`

## 移动端 / iOS 注意

- **摄像头/麦克风只允许在 HTTPS 或 localhost 下使用**：手机通过局域网 IP（如 `http://192.168.71.113:5173`）访问时无法授权摄像头，只能观影+语音接收，看不到人也属正常
- 电脑测试请用 `http://localhost:5173`（本地视为安全上下文，摄像头可用）
- 手机要完整视频聊天：用 HTTPS 隧道（推荐 cloudflared）或部署公网
- iOS Safari 需要用户手势才可自动播放：首次播放会弹出「点按开始同步播放」覆盖层
- 手机访问时把信令地址指到电脑局域网 IP：
  ```
  VITE_SERVER_URL=http://192.168.x.x:3001 npm run dev
  ```
- 桌面端"添加到主屏幕"即 PWA；iOS 用 Safari 的"添加到主屏幕"

## 手机完整功能：cloudflared 隧道（免费）

把本地服务暴露为 HTTPS 公网地址，手机（含摄像头/麦克风）全功能可用：

```bash
# 前端隧道（替代 npm run dev 的访问入口）
tools/cloudflared.exe tunnel --url http://localhost:5173
# 信令隧道（地址写入 client/.env.local 的 VITE_SERVER_URL 后重启 npm run dev）
tools/cloudflared.exe tunnel --url http://localhost:3001
```

- 每次启动会生成新的 trycloudflare 域名，改完 `.env.local` 需重启前端
- 手机打开前端隧道地址即可（与电脑异地也可以，P2P 直连看双方 NAT 情况）
- 提示：vite 的 `server.allowedHosts` 已设为 `true` 以放行隧道域名

## 已知限制 / 路线图

- [ ] 发送端分片需整文件在内存中（moov 在文件尾的普通 MP4 必须等读完文件才能开始分片；先用 mp4box 把文件转为 faststart/fMP4 可避免；发送端在桌面机上无压力）
- [ ] 严格 NAT 下需自建 TURN（coturn）中继
- [ ] 多人场景 mesh 带宽瓶颈（>5 人考虑 SFU / WebTorrent 多源补片）
- [ ] WebTorrent / p2p-media-loader 集成（磁力链 + 多节点互传）
- [ ] 文字聊天、观众席位管理、断线重连

> 发送端已支持 >1GB 大文件：按 8MB 块 FileReader 流式读取，再按 64KB 分帧发送，不一次性载入内存。
> 注意：DataChannel 单帧上限约 256KB（浏览器限制），64KB 分帧是安全值。
> 接收端（MSE 模式）：大视频不再吃满内存，边收边播，可立即观看。

## 在线部署

### 信令服务器 → Render（免费 Web Service）

1. 推送代码到 GitHub（见下）
2. Render Dashboard → **New → Blueprint**，选本仓库；Blueprint 会自动读取根目录 `render.yaml`，创建 `p2p-cinema-signaling` Web Service（Node 20，`server/` 为 rootDir）
3. 创建后拿到服务 URL（形如 `https://p2p-cinema-signaling.onrender.com`），自带 HTTPS + WebSocket，免费实例闲置 15 分钟会休眠，冷启动约 1 分钟
4. 健康检查：`GET https://<url>/healthz` 返回 `{"ok":true,...}`

### 前端 → GitHub Pages

1. 本仓库 Settings → Pages → Source 选 **GitHub Actions**（workflow 已配置 `.github/workflows/pages.yml`）
2. 在仓库 Settings → Secrets and variables → Actions 添加 secret：
   - `SIGNALING_URL` = Render 信令地址（如 `https://p2p-cinema-signaling.onrender.com`）
3. 推送到 `main` 即自动构建 `client/dist`（base 已设为 `./`，兼容子路径）并发布到 `https://<user>.github.io/<repo>/`

### 本地开发时指向 Render 信令（可选）

```bash
# client/.env.local
VITE_SERVER_URL=https://p2p-cinema-signaling.onrender.com
```
