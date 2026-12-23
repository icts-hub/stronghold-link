# Stronghold Link

**面向国内低延迟联机的桌面端异地组网工具**：采用 **Qt6 QML 原生界面 + Steam Lobby 控制面 + EasyTier 国内数据面** 双层解耦架构，无需公网 IP、无需路由器端口映射、不依赖海外服务器，点开即与 Steam 好友直连局域网游戏（如 Minecraft、泰拉瑞亚、幻兽帕鲁等）。

![version](https://img.shields.io/badge/version-0.16.0-2563eb)
![arch](https://img.shields.io/badge/control-Steam%20Lobby-1e293b)
![dataplane](https://img.shields.io/badge/dataplane-EasyTier%20v2.6-15803d)
![ui](https://img.shields.io/badge/UI-Qt6%20QML-0f172a)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

---

## 核心特性

- **控制面与数据面严格解耦**
  - **Steam Lobby（控制面）**：仅负责 Steam 身份识别（SteamID / 昵称 / 头像）、好友邀请弹窗（`ActivateGameOverlayInviteDialog`）、房间列表与建连信令同步，**不转发任何游戏流量**。Steam 后端瞬时抖动或超时不会触发数据隧道断开重连。
  - **EasyTier（国内数据面）**：房主建房时在本地生成高熵随机网络名（`shlink-<8位随机>`）与 16 位随机密钥，写入仅好友可见的 Steam Lobby Metadata（`et_net_name` / `et_net_secret` / `et_peers` / `et_host_ip` / `et_game_port`）；好友进房后自动以 DHCP 模式（`-d`）加入同一加密虚拟局域网，无需手动填密钥。
- **国内中转节点自动发现与测速优选**
  - 启动后台预热 + 建房自动并发 TCP 测速，从本地配置、缓存与社区共享节点中优选延迟最低的 3 个在线国内节点；支持在设置面板一键「自动优选」或填入自建国内 VPS。
- **零门槛容错与防僵尸进程**
  - 开启 `--enable-kcp-proxy` 与 `--latency-first` 抗丢包低延迟优化。
  - **三重自动避让**：本地 RPC 端口（`15888`）被占自动顺延空闲口；监听端口（`11010`）冲突自动切换 `--no-listener`；非管理员双击启动时自动回退至 `--no-tun + smoltcp` 用户态端口转发模式。
  - 退房、关闭窗口或异常崩溃时通过 PID 注册表 + `taskkill /F /T` 强制回收 `easytier-core.exe`，确保 0 残留进程。
- **轻量原生 Qt6 QML 客户端**
  - 彻底移除 Electron，独立 Node 后端通过 `stdin/stdout` JSONL 通信。
  - 自动扫描本机监听进程与游戏端口（识别 Minecraft Java 版等高端口局域网服务并自动置顶），支持实时展示成员延迟（`ms`）与链路类型（`P2P 直连` / `国内中转`）。

---

## 架构总览

```text
┌──────────────────────────────┐        JSONL IPC        ┌──────────────────────────────────────┐
│   Qt6 QML 原生界面 (C++/QML)  │ <─────────────────────> │  Node.js 独立后端 (stronghold-backend) │
└──────────────────────────────┘                         └───────────┬──────────────┬───────────┘
                                                                     │              │
                                              控制面（身份/邀请/信令） │              │ 数据面（加密组网/转发）
                                                                     ▼              ▼
                                                        ┌───────────────────┐  ┌─────────────────────────┐
                                                        │   Steam Lobby     │  │   EasyTier Sidecar      │
                                                        │  steamworks-ffi   │  │ easytier-core + cli     │
                                                        │  仅交换 et_* 信令  │  │ 国内中转 + P2P 打洞      │
                                                        └───────────────────┘  │ 本地 RPC 轮询延迟/状态   │
                                                                               └─────────────────────────┘
```

---

## 快速使用（房主 & 好友）

> 前置要求：房主与好友均需启动并登录 **Steam 客户端**（建议使用测试小号，AppID 默认 `480`）。  
> Steamworks SDK 的 `steam_api64.dll` 受 Valve 分发协议限制不包含在源码仓库中，请按 [steamworks_sdk/README.md](steamworks_sdk/README.md) 自行放入。

### 1. 房主（开服端）
1. 先启动游戏并开启局域网联机（例如 Minecraft 点击「对局域网开放」，记下端口）。
2. 启动 `StrongholdLink.exe`（右键**以管理员身份运行**可使用 WinTun 虚拟网卡直连；普通双击则自动使用免管理员端口转发模式）。
3. 在首页右侧「本机监听进程」中点选你的游戏，点击 **「创建联机房间」**。
4. 点击 **「打开 Steam 邀请弹窗」** 或右侧好友列表的 **「邀请」** 按钮邀请好友。

### 2. 好友（加入端）
1. 启动 `StrongholdLink.exe`，在 Steam 聊天窗点击 **「加入游戏」**（或在首页输入房间号点击「加入房间」）。
2. 好友端会自动拉取房主的加密网络凭证与最优中转节点，几秒内完成组网并在成员列表显示绿色延迟（`ms`）。
3. 复制界面上的连接地址（如 `10.126.126.1:<端口>` 或 `127.0.0.1:<端口>`），在游戏内「直接连接」粘贴即可进入。

### 3. 自建国内 VPS 中转节点（可选，最稳）
如果你有国内云服务器（阿里云 / 腾讯云 / 雨云等）：
1. 在服务器防火墙放行 **TCP/UDP `11010`** 端口，直接运行：
   ```bash
   easytier-core
   ```
2. 房主打开软件右上角 **「设置」** → 在「国内中转节点」填入 `tcp://<你的VPS公网IP>:11010` → 点击 **「保存设置」**。
3. 房主建房后，所有进房好友会自动同步该节点，无需单独配置。

> **代理软件提示**：如果本机开启了 Clash 等代理工具，请将 `easytier-core.exe` 设为 `DIRECT` 直连（或联机时临时关闭 TUN 模式），避免国内流量绕路导致高延迟。

---

## 从源码构建与打包

### 环境要求
- Windows 10/11 x64
- Node.js 20+
- Qt 6.8+（MinGW 64-bit，含 `qmake`、`mingw32-make`、`windeployqt`）

### 构建步骤

```powershell
# 1. 克隆仓库并安装依赖
git clone https://github.com/icts-hub/stronghold-link.git
cd stronghold-link
npm install

# 2. 自动下载 EasyTier Windows x64 运行时到 bin/
#    (easytier-core.exe / easytier-cli.exe / wintun.dll / Packet.dll)
node tools/download-easytier.cjs

# 3. 运行核心单元测试与 EasyTier 真实进程生命周期测试
node --test test/minimal-architecture.test.cjs test/easytier-lifecycle.test.cjs test/backend-protocol.test.cjs

# 4. 编译 QML 前端并打包绿色便携版（按语义化版本号输出至 releases/v<版本>/）
npm run pack:qml
```

打包产物位于：`releases/v0.16.0/Stronghold-Link-v0.16.0-win-x64/` 及同名 `.zip`。

---

## 核心目录结构

```text
stronghold-link/
├── app_qml/                         # Qt6 QML 原生桌面端（C++ 桥接 + QML 界面）
│   ├── main.cpp / backendbridge.cpp
│   └── qml/                         # Main / IdleView / RoomView / SettingsDrawer / AlertStrip
├── backend/
│   ├── stronghold-backend.cjs       # 独立 Node 后端常驻进程（JSONL 协议 + 单实例锁）
│   └── business.cjs                 # 业务方法路由（room.* / app.* / network.*）
├── network/
│   ├── control/
│   │   ├── signaling.cjs            # stronghold-link/3 Lobby Metadata 信令协议
│   │   ├── steam-control.cjs        # Steam 身份、Lobby、邀请与抖动隔离
│   │   └── avatar-png.cjs           # 零依赖 RGBA -> PNG 头像编码器
│   ├── dataplane/
│   │   ├── easytier-driver.cjs      # EasyTier Sidecar 生命周期、RPC 轮询与防僵尸回收
│   │   └── relay-discovery.cjs      # 国内中转节点自动发现与 TCP 延迟测速优选
│   ├── room-coordinator.cjs         # 控制面 + 数据面统一状态机协调器
│   └── listening-ports.cjs          # 本机监听端口与游戏进程探测
├── tools/
│   ├── download-easytier.cjs        # EasyTier 二进制自动下载脚本
│   └── pack-qml.cjs                 # 版本化便携包构建与自检脚本
└── test/
    ├── minimal-architecture.test.cjs # 信令、异常解耦与自动找节点单元测试
    ├── easytier-lifecycle.test.cjs   # EasyTier 真实双节点 RPC 与 0 残留集成测试
    └── backend-protocol.test.cjs     # JSONL 协议与单实例进程测试
```

---

## 后端核心 IPC 接口速览

前端通过 `backend/stronghold-backend.cjs` 的 JSONL 协议调用以下 `room.*` 方法：

| 方法 | 说明 |
|---|---|
| `room.init` | 初始化 Steam 身份并后台预热国内节点测速 |
| `room.create` | 生成随机 EasyTier 凭证、优选最快节点、拉起隧道并创建 Steam 房间 |
| `room.join` | 加入指定 `lobbyId` 并自动解析房主信令接入同一虚拟局域网 |
| `room.leave` | 离开 Steam 房间并强制回收 `easytier-core.exe` |
| `room.inviteFriends` / `room.inviteFriend` | 呼出 Steam 原生邀请弹窗或向单个好友发送邀请 |
| `room.updateSettings` | 更新游戏端口、自定义国内中转节点并落盘 |
| `room.discoverRelays` | 手动触发国内中转节点并发测速优选 |
| `room.scanProcesses` | 扫描本机监听端口并置顶已识别游戏进程 |
| `room.state` / `room.retry` | 获取完整房间状态快照 / 异常重试 |

推送事件：`room.state`（状态机与成员延迟快照）、`room.join-requested`（收到 Steam 好友邀请）、`room.log`（结构化运行日志）。

---

## 许可与声明

- 本项目主体代码采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`LicenseRef-MITNC-1.0`，非 OSI 认证开源协议），见 [LICENSE](LICENSE)。
- Qt6 运行库遵循 **LGPL-3.0-only** 动态链接规范，用户可自由替换包内 `Qt6*.dll`。
- 内嵌的 [EasyTier](https://github.com/EasyTier/EasyTier) 遵循 **Apache-2.0** 许可。
- 本项目与 Valve / Steam 无任何隶属关系。
