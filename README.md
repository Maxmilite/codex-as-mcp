# codex-as-mcp (`codex-bridge`)

Expose an intranet/remote OpenAI Codex CLI (`codex app-server`, tested against Codex `0.172.0` schema) behind an HTTPS MCP Relay, so an orchestrating agent (Antigravity, ChatGPT, Claude, etc.) can drive Codex while keeping the target machine outbound-only, interactive in `tmux`, and resilient to network drops.

Inspired by [pi-agent-for-mcp](https://github.com/Maxmilite/pi-agent-for-mcp).

```text
    Linux 内网机器 (tmux)                       VPS Relay                          MCP Client (Antigravity / ChatGPT)
┌────────────────────────────┐        ┌─────────────────────────────┐        ┌────────────────────────────────────────┐
│ codex-bridge (零 npm 依赖)  │        │ codex-bridge-relay (:18820) │        │ Streamable HTTP MCP                    │
│  ├─ 交互终端 (/connect 等)  │──HTTPS─►│  /agent/* (静态 AGENT_TOKEN)│        │  /mcp                                  │
│  ├─ 审批门控 / 实时流输出   │◄─长轮询─┤  hub (租约+宽限期+任务进度) │◄─HTTPS─┤  Feishu OAuth 2.1 和/或 MCP_BEARER_TOKEN│
│  └─ codex app-server stdio │  只出   │  /authorize /token /callback│        │                                        │
└────────────────────────────┘  不进   └─────────────────────────────┘        └────────────────────────────────────────┘
```

## 特性亮点

- **零依赖 Linux 客户端**：`client/` 仅使用 Node.js 20+ 内置模块，内网 Linux 无需 `npm install` 即可直接运行 `node client/cli.mjs`。
- **原生驱动 `codex app-server` (`0.172.0`)**：复用内网机已有的 `~/.codex` 登录、sandbox 与 MCP 配置，支持 `turn/start`、**中途纠偏 `turn/steer`**、`turn/interrupt`、`thread/compact/start`、`thread/fork`、`thread/revert` 以及双向协议级命令/文件审批。
- **交互终端 + `tmux` 挂后台两全其美**：采用普通滚动缓冲区 ANSI 交互界面（完美兼容 `tmux` 滚屏与复制模式），支持 `/connect`、`/disconnect`、`/mode auto|confirm`、`/steer`、`/compact`、`/threads`、`/revert`，空闲时也可直接发消息与同一个 Codex 线程对话。
- **强 Keepalive & 断连自愈**：
  - 每次长轮询自带 40s 客户端超时兜底，杜绝 NAT 静默断连导致的僵尸挂起；
  - 网络抖动/断网指数退避无限重试，永不静默退出；
  - 租约过期或 VPS Relay 重启后，自动重新 `/agent/hello` 无感恢复在线；
  - 断网期间正在执行的 Codex 任务在 `RECONNECT_GRACE_SEC`（默认 180s）宽限期内保持存活，客户端离线期间缓存未发出的结果，重连后按 `callId` 幂等补发；
  - `sessionId` 隔离机制避免多端 `--force` 互相抢占死循环。
- **双模式安全鉴权**：
  - Linux 侧 `/agent/*` 全程无头，使用静态 `AGENT_TOKEN`（只能领活，不能调 MCP）；
  - MCP 侧 `/mcp` 同时支持 **飞书 OAuth 2.1**（兼容 ChatGPT Web / OAuth 客户端）与可选独立 **`MCP_BEARER_TOKEN`**（方便 Antigravity 等直接走 Header 接入）。

---

## MCP 工具列表

| 工具 | 用途 |
|---|---|
| `codex_ask` | **主力**。向远程 Codex 下发完整任务（`turn/start`），支持指定 `cwd`/`model`/`effort`/`newThread`；超时返回 `taskId` 并附带最近进度 |
| `codex_steer` | **Codex 独有**。在 Codex 正在干活时直接中途注入纠偏指令（`turn/steer`），无需中止任务 |
| `codex_task` | 查询异步任务实时进度、阻塞等待完成（`waitSec`），或中止任务（`abort: true` → `turn/interrupt`） |
| `codex_status` | 不排队即时返回 `root`、`threadId`、`model`/`effort`、上下文 token 占用百分比、busy 状态与 keepalive 重连统计 |
| `codex_compact` | 压缩当前线程上下文（`thread/compact/start`），汇报压缩前后 token 数 |
| `codex_thread` | 列出当前线程轮次与历史线程（`list`）、新建（`new`）、恢复（`resume`）、分叉（`fork`）、历史回退（`revert`） |
| `codex_exec` / `codex_read` / `codex_write` / `codex_edit` | 受 `--cwd` 真实路径围栏与审批门控保护的逃生舱工具 |

---

## 快速部署

### 1. VPS Relay

```bash
sudo useradd --system --home /var/lib/codex-bridge --shell /usr/sbin/nologin codex-bridge
sudo mkdir -p /opt/codex-bridge /etc/codex-bridge
sudo git clone https://github.com/Maxmilite/codex-as-mcp.git /opt/codex-bridge
cd /opt/codex-bridge && sudo npm install --omit=dev

sudo cp deploy/codex-bridge.env.example /etc/codex-bridge/codex-bridge.env
sudo chmod 600 /etc/codex-bridge/codex-bridge.env
sudo chown root:codex-bridge /etc/codex-bridge/codex-bridge.env
# 编辑 /etc/codex-bridge/codex-bridge.env，填入 AGENT_TOKEN、MCP_BEARER_TOKEN 及飞书 OAuth 配置

sudo cp deploy/codex-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now codex-bridge

# 配置 nginx (deploy/nginx.conf) 与 HTTPS 证书后验证：
curl https://codex.example.com/healthz
```

### 2. Linux 内网机器 (`codex-bridge`)

只需 Node.js 20+ 和已登录的 `codex`（无需在 Linux 侧运行 `npm install`）：

```bash
# 1) 写入无头配置（~/.codex-bridge/config.json，权限 600；支持 -p 指定 Codex profile）
node client/cli.mjs init \
  --url https://codex.example.com \
  --token "<AGENT_TOKEN>" \
  --agent linux-dev \
  -p myprofile

# 2) 方式 A：打开交互终端，手动 /connect（也可临时传 -p <profile> 或 /profile <name> 切换）
node client/cli.mjs -p myprofile
# 进入后输入：
#   /connect linux-dev --cwd ~/work
#   /connect linux-dev --auto --cwd ~/work

# 3) 方式 B：用 tmux 挂后台常驻，同时保留完整交互界面（推荐）
tmux new -s codex 'node /path/to/codex-as-mcp/client/cli.mjs -p myprofile --connect linux-dev --auto --cwd ~/work'
# 按 Ctrl-b d 切到后台；随时 tmux attach -t codex 回来查看输出、/mode confirm 切人工审批或直接对话
```

### 3. Antigravity 接入 (`~/.gemini/config/mcp_config.json`)

**方式 A：静态 Bearer Header（推荐，零弹窗）**
```json
{
  "mcpServers": {
    "codex-remote": {
      "serverUrl": "https://codex.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_BEARER_TOKEN>"
      }
    }
  }
}
```

**方式 B：飞书 OAuth 2.1**（Antigravity / ChatGPT Web Connector 均可直接指向 `https://codex.example.com/mcp`，自动完成 OAuth 2.1 + DCR 发现与飞书登录）。

---

## 本地测试

```bash
npm install
npm test
```
