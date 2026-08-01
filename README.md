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
│  ├─ DataChannel：视频文件分片传输 (64KB/片)   │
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

## 同步策略

- 主持人 play/pause/seek 时广播时间戳事件
- 主持人每秒广播 `position`，成员偏差 > 0.6s 时 seek 校正
- 新成员加入时向主持人请求当前 `state`

## 移动端 / iOS 注意

- iOS Safari 需要用户手势才可自动播放：首次播放会弹出「点按开始同步播放」覆盖层
- 摄像头/麦克风需要 HTTPS 或 localhost：手机测试请用 Vite 的局域网地址（`vite.config.js` 已开 `host: true`）
- 手机访问时把信令地址指到电脑局域网 IP：
  ```
  VITE_SERVER_URL=http://192.168.x.x:3001 npm run dev
  ```
- 桌面端"添加到主屏幕"即 PWA；iOS 用 Safari 的"添加到主屏幕"

## 已知限制 / 路线图

- [ ] 视频需整文件接收后才能播放（改进：边下边播，用 MediaSource + 分片）
- [ ] 严格 NAT 下需自建 TURN（coturn）中继
- [ ] 大文件内存占用高（改进：File System Access API 流式分片）
- [ ] 多人场景 mesh 带宽瓶颈（>5 人考虑 SFU / WebTorrent 多源补片）
- [ ] WebTorrent / p2p-media-loader 集成（磁力链 + 多节点互传）
- [ ] 文字聊天、观众席位管理、断线重连
