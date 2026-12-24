# agent-board

本机 Agent 看板：左侧**工作区** CRUD，右侧五列泳道（草稿 / Todo / 进行中 / 已完成 / 归档）；新建草稿与 Todo 自动使用当前选中工作区路径。支持 **pi / Claude Code / Cursor CLI / Devin CLI / Codex CLI / Kimi Code CLI / Antigravity CLI (`agy`)**，实时日志（SSE）、停止 / 继续任务、深浅色主题。

另可接入已部署的 [Grok Bot（@grok/agent-sdk）](./docs/grok-bot.md)：在看板设置填写部署 slug 并启用后，Web 和 Android 才显示 Grok 任务入口。运行发生在托管部署，不读取本机工作区，也不接管其他 Agent 的会话。

## 界面预览

主界面（侧栏工作区 + 泳道），深色：

![主界面 · 深色](docs/screenshots/board-dark.png)

主界面，浅色：

![主界面 · 浅色](docs/screenshots/board-light.png)

任务详情弹窗（状态、输出、停止 / 继续）：

![任务详情 · 深色](docs/screenshots/detail-dark.png)

顶栏可切换主题：跟随系统 → 浅色 → 深色（偏好写入 `localStorage`）。

## 功能概览

| 能力 | 说明 |
| --- | --- |
| 工作区 | 左侧增删改查；右键菜单（设置 / 编辑 / 删除）；空间设置页可配提示词 / skills / MCP；cwd = 工作区 path。选中工作区后显示该路径下全部 Git 仓库的分支、领先/落后与变更文件（只读） |
| 设置 | `/settings` 统一管理并分发 MCP / Skills（支持 pi、Claude、Cursor、Devin、Codex、Kimi Code），按 Agent 配置 CLI 路径、进程代理、自定义环境变量与 Codex 沙箱，并提供全局快捷输入和手机配对 |
| 草稿 / Todo | 「新建草稿」仅入库；「新建 Todo」创建并开跑；拖拽泳道可改状态。工作区是带可用 HEAD 的 git 根目录时，新建弹窗可选「在 git worktree 中启动」（默认关） |
| 技能选择 | Web 新建与继续任务时，在空输入框键入 `/`，列出当前 Agent 用户级目录已安装的技能和工作区配置的技能引用。继续输入名称可筛选，例如 `/rev`。默认高亮第一个匹配项，↑↓ 可切换高亮；按 Tab、回车或直接点击即可补全选中的技能。选中后会填入 `/<技能名> `，可继续写任务要求，不会直接发送。 |
| Git worktree | 勾选后在 `<工作区>/.agent-board/worktrees/<任务 id>` 创建分支 `agent-board/<任务 id>`，任务 cwd 指向该目录。删除任务时移除干净的 worktree 目录；有未提交改动则保留并提示。请自行将 `.agent-board/` 写入 `.gitignore` 或本机 excludesfile，看板不会修改仓库的 ignore 文件 |
| 进行中 / 已完成 / 归档 | SSE 实时刷新卡片与日志；可停止进程；已完成卡片可归档 |
| 继续任务 | 终态和已归档任务可按 CLI session 续跑，迭代次数 +1；归档续跑后重新进入活动看板 |
| Webhook | `POST /api/hooks/tasks`（需 `AGENT_BOARD_WEBHOOK_SECRET`） |
| 存储 | SQLite（本机默认）或 Postgres（显式 `DATABASE_URL`） |

左上角品牌菜单 → **用量查询** 可跨任务查看按 Agent、时间、供应商和模型筛选的趋势、请求日志及统计；采集范围、估算口径和兼容性见[全局用量查询手册](./docs/global-usage.md)。

整体架构及多端通信图解见文档站的 [项目架构](./website/docs/architecture.md)，本机功能细节见 [ARCHITECTURE.md](./ARCHITECTURE.md)，HTTP 接口见运行中的 [/docs](http://127.0.0.1:8791/docs)。

在「设置 → MCP 与 Skills」中，每行可以独立选择目标 Agent，更改自动保存并分发到**看板进程所在机器**的用户级配置；下次启动 CLI 生效。MCP 支持 stdio 和 HTTP，可编辑单个服务器 JSON，或从应用已有的全局配置导入；`env` / `headers` 在页面隐藏，保留占位符即可沿用凭据。Skill 可从本机目录或 GitHub HTTPS 仓库安装（填写分支和技能子目录），会复制整个目录，包括脚本、参考资料和可执行权限，再通过符号链接分发。

| Agent | MCP 全局配置 | Skills 目录 |
| --- | --- | --- |
| pi | `~/.pi/agent/mcp.json` | `~/.pi/agent/skills/` |
| Claude | `~/.claude.json` | `~/.claude/skills/` |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/skills/` |
| Devin CLI | `~/.config/devin/mcp_config.json` | `~/.config/devin/skills/` |
| Codex | `~/.codex/config.toml` | `~/.codex/skills/` |
| Kimi Code | `~/.kimi-code/mcp.json` | `~/.kimi-code/skills/` |

会识别 `PI_CODING_AGENT_DIR`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`KIMI_CODE_HOME`、`XDG_CONFIG_HOME`（Windows Devin 使用 `APPDATA`）。管理清单保存在当前所选数据库的 `meta.extensions`，Skill 主副本在 `DATA_DIR/extensions/skills/`。Agent 目录存在同名 Skill 时自动勾选；勾选直接覆盖对应 Agent 的同名目录，取消勾选直接删除该目录，不恢复旧版本。切换只作用于当前技能和目标 Agent；「重新同步」会按全部勾选状态覆盖分发。卸载会删除各 Agent 的同名技能，保留管理中心主副本，可以通过「导入本机 Skill → 管理中心（已卸载）」恢复。其他名称的技能保持原样。MCP 同名配置冲突会单独报告，修改前保留 `.agent-board.bak`，Codex TOML 会重新排版（原注释保留在备份中）。

工作区 MCP 通常覆盖全局同名设置；`agy` 例外，其工作区工具和用户级工具并存。各工具的通用目录扫描、跨工具自动导入仍可能让未勾选的资源可见。删除技能链接不会删除链接指向的外部目录。Pi 需要支持 MCP 的版本或适配器，OAuth 需在各 CLI 分别登录。Docker 中的路径指容器文件系统，需要自行挂载相应配置与主副本目录。参考实现：[cc-switch MCP](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/zh/3-extensions/3.1-mcp.md)、[Skills](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/zh/3-extensions/3.3-skills.md)；Cursor / Devin 路径依据各自官方文档。

## SSH 远程工作区

在 Web 侧栏点「新建工作区」或「编辑」，将连接方式切换为「远程 SSH」。填写主机（支持 `~/.ssh/config` 别名、域名或 IPv4），端口留空时沿用 SSH 配置。输入远程绝对路径，或留空点击「选择文件夹」从远端用户主目录开始浏览。保存时会连接并检查目录。

- **本机 SSH 密钥（默认）**：使用运行看板的系统账户的 OpenSSH 配置、默认密钥和 `ssh-agent`，用户名可选。加密密钥需提前解锁到 agent。看板不读取或上传私钥内容。
- **用户名和密码**：看板所在机器还需安装 `sshpass`（Debian/Ubuntu：`sudo apt install sshpass`）。密码只在服务进程内存中按工作区和连接目标缓存；服务重启后，编辑工作区重新输入。请只在本机或可信的加密连接上使用看板。
- **首次连接**：在运行看板的同一账户下用 `ssh dev` 或 `ssh -p 2222 user@host` 核对并信任主机指纹。看板严格检查 `known_hosts`，不会自动接受陌生主机。Docker 镜像包含 SSH 客户端和 `sshpass`，但容器不会自动继承宿主机的 SSH 配置、密钥或 agent。
- **远端环境**：使用支持非交互 SSH 命令的 Linux/Unix 服务器，需要 Python 3 用于浏览、校验目录。无需安装看板或挂载文件系统。目录访问权限由 SSH 账户决定；只连接受信任的开发机。

**默认使用本机 Agent**。Agent CLI、模型凭据、代理、Skills、MCP、附件和会话都在看板所在机器，远端不需要安装 Agent。每轮启动时看板建立一条 OpenSSH 复用连接，在本机独立任务目录生成 `./remote`，并自动在发送给 Agent 的提示词中说明远端项目地址、读写方法和命令示例。原始任务描述不变。比如：

```sh
./remote 'pwd && ls -la'
./remote 'cat README.md'
./remote 'git status --short'
```

每条命令从远程项目根目录开始，支持通过标准输入传入多行脚本。任务结束或停止后关闭连接。本机需支持 OpenSSH ControlMaster 和 Unix socket，Agent 的运行权限需允许调用 `./remote`。提示词用于引导 Agent，不会把本机文件操作自动重定向到远端。

如需在开发服务器运行 Agent，在「空间设置 → 新任务的 Agent 运行位置」选择「远程开发服务器」。此时需在远端安装、登录 CLI，确保 `ssh dev 'command -v pi'`（按需换成其他 CLI）可用；不注入本机原生 MCP、附件或代理配置。已有任务保留原运行位置、主机、认证方式和路径；更换连接目标前请先结束旧任务。SSH 工作区暂不支持看板 Git 状态、Git worktree 和托管 Grok Bot。

## 发布变更日志

运行 `pnpm changelog`，根据 Git 提交和版本标签生成根目录的 [CHANGELOG.md](./CHANGELOG.md) 与 [CHANGELOG.zh.md](./CHANGELOG.zh.md)。需要包含完整历史和标签的克隆；可用 `pnpm changelog --ref 1.0.1 --output-dir /tmp/agent-board-release` 指定版本与输出目录。两份文件分别使用英文和中文标题、分类，具体变更描述保留提交原文，不自动翻译。

发布 GitHub Release 时，现有 APK 工作流会自动生成并附加这两份文件；手动运行工作流时保存为 Actions artifact，不自动提交回仓库。详细发布步骤见 [Android 发布说明](./android/README.md#github-release)。

## 要求

- Node ≥22.13（本机开发；`pnpm install` 同时安装 Grok Bot 所需的 BDK，无需全局安装）或 Docker / Docker Compose（一键启动）
- 本机 PATH 中可找到：`pi`、`claude`、`agent`、`devin`、`codex`、`kimi`、`agy`（按你实际使用的 Agent；见下方「Docker 与 CLI」）
- 本机默认 SQLite，无需另装数据库；可选 Postgres（本机或 Compose 内置）
- SQLite 使用 `better-sqlite3` 11.x，保持 Node 20+ 兼容；安装时需允许其原生构建。如果预编译文件不可用，需 Python 3 和 C/C++ 构建工具（Linux 为 `make`、`g++`）；Docker 构建已包含编译回退。

## 一键启动（Docker Compose）

现有 Compose 仍专用 PostgreSQL，不提供 SQLite 模式；本机 SQLite 快速开始见下方「本机启动（非 Docker）」。

```bash
cd ~/projects/agent-board   # 或你的 clone 路径
cp -n .env.example .env
# 必填：把 POSTGRES_PASSWORD 换成随机 URL-safe 长密码。
# 若本机进程也连此 PG，须显式设置对应的 DATABASE_URL（宿主机端口 5433）。
# 占位符 replace-with-a-long-random-password 不是强密码。已有 volume 需 ALTER USER。

docker compose up -d --build
```

浏览器打开 **http://127.0.0.1:8791**

| 服务 | 容器内 | 宿主机映射 |
| --- | --- | --- |
| `app`（看板） | `8791` | **127.0.0.1:8791** |
| `postgres` | `5432` | **127.0.0.1:5433**（避免占本机已有 5432，且不向局域网发布） |

常用命令：

```bash
docker compose logs -f app      # 看看板日志
docker compose down             # 停掉（保留 postgres volume）
docker compose down -v          # 停掉并删库数据 volume
```

仅起数据库、看板仍在本机跑：

```bash
docker compose up -d postgres
# 密码来自 .env 的 POSTGRES_PASSWORD（须 URL-safe）。端口只绑定 127.0.0.1。
export DATABASE_URL='postgresql://postgres:<POSTGRES_PASSWORD>@127.0.0.1:5433/agent_board'
pnpm install && pnpm dev
```

数据卷：

- Postgres：named volume `agent_board_pg`
- 任务日志等：绑定挂载 `./data` → 容器 `/app/data`

### 环境变量

| 变量 | 默认 / Compose 行为 | 说明 |
| --- | --- | --- |
| `PORT` | `8791` | HTTP 端口 |
| `HOST` | 本机默认 `127.0.0.1`；Compose 内 `0.0.0.0` | 监听地址（容器内需 `0.0.0.0` 才能映射端口） |
| `DATABASE_URL` | 本机未设置、空字符串或纯空白 → SQLite；Compose 内仍由 `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` 拼出 PG URL | 默认 SQLite 文件为解析后的绝对路径 `DATA_DIR/agent-board.db`。显式支持 `sqlite:./relative.db`（相对进程 cwd）、`sqlite:/absolute/path.db`、`sqlite::memory:`（不持久化）；`postgres:` / `postgresql:` 保持原行为 |
| `DATA_DIR` / `UPLOADS_DIR` | `DATA_DIR` 缺省为仓库 `data/`；上传目录默认为 `DATA_DIR/uploads` | `DATA_DIR` 决定默认 SQLite 文件位置，但不改变显式 SQLite URL 的路径解析。测试和第二个独立实例必须指向独立数据库及目录。启动 GC 只清理带本库 owner 戳、且在认领之后写入的孤儿文件 |
| `AGENT_BOARD_WEBHOOK_SECRET` | 空（webhook 关闭） | 设置后开启 `POST /api/hooks/tasks` |

模板见 [.env.example](./.env.example)。Compose 会读取同目录 `.env` 里的 `AGENT_BOARD_WEBHOOK_SECRET`（若有）。

**已有 PostgreSQL 用户必须保留显式 PG `DATABASE_URL`**：删除或清空后会打开独立的 SQLite 数据库，看不到原 PG 数据，不代表数据丢失。切换 URL 只选择数据库，不双写、不自动迁移 PG 数据，也不会在 PG 连接失败时 fallback 到 SQLite。

### Docker 与 CLI（重要）

看板通过 **Node `spawn` 调用本机 CLI**（`pi` / `claude` / `agent` / `devin` / `codex` / `kimi` / `agy`）。`app` 镜像**不包含**这些二进制，也不带你的登录态（API key / OAuth cookie）。

因此：

- **推荐**：本机 `pnpm dev`（默认 SQLite）；若选 PG，可用 `docker compose up -d postgres` + 显式 PG `DATABASE_URL` + 本机 `pnpm dev` —— 完整建任务 / 跑 / 停 / 续跑。
- **仅 Compose 起 `app`**：适合看 UI、调 HTTP/SSE、用 webhook 建草稿；在容器里点「开跑」通常会因找不到 CLI 而失败。
- 若坚持在容器里 spawn：需自行挂载宿主机 home（工作区路径）、把 CLI 二进制挂进 `PATH`，并挂载各 CLI 的配置/凭证目录；不同工具路径不一，且权限/网络与宿主机差异大，本仓库不默认开启。

工作区目录浏览默认限制在**进程可见的 home** 下；纯容器部署若不挂载 `${HOME}`，侧栏路径选择器看不到宿主机项目。

### Antigravity CLI (`agy`) 与代理

先以运行看板的用户登录 `agy`。在「设置 → Antigravity CLI (agy)」中，CLI 不在看板进程的 `PATH` 时填写其绝对路径（例如 `~/.local/bin/agy` 的展开路径）。将 `HTTP_PROXY` 和 `HTTPS_PROXY` 均设为可从看板进程访问的 HTTP 代理（例如本机 Mihomo 的 `http://127.0.0.1:7900`），保存后新启动和续跑的任务、模型列表刷新都会读取该配置。看板同时设置大小写环境变量，不需要用 `agy-proxy` 启动脚本。`NO_PROXY` 匹配的地址仍会绕过代理；如果用 Docker，容器的 `127.0.0.1` 不是宿主机。

保存设置后，可在「设置 → Agent 运行环境」点击「更新模型列表」，无需重启看板。在新建任务时选择 Antigravity CLI。运行时可从任务日志的 `proxyEnvKeys` 确认哪些代理变量被注入，再在代理客户端核对出站规则（`DIRECT` 不走代理节点）。这属于显式代理，并非防止所有子进程直连的网络隔离。

`agy` 支持「工作区设置 → 工作区 MCP」中的 stdio 和 HTTP 服务（已验证 `agy 1.5.25` 的插件加载）。启动或续跑时，看板通过 `--add-dir` 加载本轮的临时插件，进程结束后清理，不改项目文件或用户级配置。工作区工具带 `mcp_board-ws_` 前缀，与 `agy mcp` 管理的用户级服务并存，不覆盖同名服务。全局「MCP 与 Skills」分发暂不支持 `agy`。

看板首次启动或续跑 `agy` 任务时，默认传入 `--dangerously-skip-permissions`。这会自动批准 `agy` 的所有工具权限请求，不仅是读取技能文件；请只在受信任的工作区运行受信任的任务。刷新模型列表不受此参数影响。

在网页看板中，运行中的 `agy` 待办默认在本轮成功后按顺序续跑。如果已有会话 ID，也可以对某条待办选择「中断本轮并续跑」：确认后，等待旧进程退出，再在原会话优先执行选中的待办；其他待办顺序不变。退出超时不会自动续跑，待办会保留。已经执行的命令和文件改动不会回滚。

`agy` 失败后，请按看板提示续跑：

- **未送达**：资格检查在进入会话前失败。留空继续可重试上轮指令，输入具体新指令则替换原指令。
- **送达状态不明**：执行引擎启动超时（`timeout waiting for cascade to start running`），且无法确认本轮输入。看板不会自动重发，也不接受留空或只写「继续」。请先核对实际执行结果，再输入下一步要求。网页的「填入上轮指令」只把上轮文字放入编辑框，不会发送。
- **会话已记录**：启动超时，但本轮新增的 `USER_INPUT` 与所发指令一致。记录不代表执行完成，请核对结果，避免重复操作。

若使用手机配对，请先升级公开中继，再升级看板和 Android 客户端，以便传输新增的 `agy` 设置字段。

## 本机启动（非 Docker）

新安装推荐本机单实例 SQLite，无需启动 Postgres。**已有 PG 用户请继续使用原来的显式 `DATABASE_URL`，不要执行下面的 `unset`。**

```bash
cd ~/projects/agent-board
pnpm install   # 或 npm i / bun i

# 仅新安装 / 确认要选择独立 SQLite 数据库时：
unset DATABASE_URL
# 默认使用仓库 data/agent-board.db（绝对路径）；也可先设置 DATA_DIR。
# 自定义 SQLite：export DATABASE_URL='sqlite:./relative.db'  # 相对进程 cwd

pnpm dev
# 或生产式：pnpm start   # 默认 PORT=8791
```

浏览器打开 http://127.0.0.1:8791

若选择 PostgreSQL，使用已有数据库的显式 `postgres:` / `postgresql:` URL；或先复制 `.env.example` 为 `.env` 并设置随机 URL-safe 的 `POSTGRES_PASSWORD`，再执行：

```bash
docker compose up -d postgres
export DATABASE_URL='postgresql://postgres:<POSTGRES_PASSWORD>@127.0.0.1:5433/agent_board'
pnpm dev
```

将 `<POSTGRES_PASSWORD>` 替换为 `.env` 中的密码；Compose 的数据库端口为 **5433**，不是本机已有 PG 常用的 5432。

在 Linux 上，已配置 `.env.relay` 时，可执行 `./scripts/board.sh` 一键启动或重启。也可以用 `./scripts/board.sh start` 仅启动，或 `./scripts/board.sh restart` 启动或重启。脚本发现运行中的任务时会停止操作，等任务结束后再执行；日志默认写入 `/tmp/agent-board-server.log`。需要自定义数据库连接时，在运行脚本前设置 `DATABASE_URL`。

启动时若存在旧 `DATA_DIR/db.json`（默认 `data/db.json`），会一次性导入**当前选择的后端**（SQLite 或 PG），并将 JSON 改名为 `db.json.migrated-*`；这不是 PG 与 SQLite 之间的数据迁移。

SQLite 推荐用于单实例本机部署，启用外键（FK）、WAL 和 5 秒 `busy_timeout`，单进程内事务串行执行。数据库文件不能放在网络共享盘上。备份时先停止服务，再复制数据库文件；在线备份必须正确处理 WAL，不能只复制正在使用的主 `.db` 文件。业务层仍有内存缓存，选择 PG 也不意味着已支持多个看板实例共享数据库时的一致性。

任务完成、失败或停止后，可在详情页的「下一轮模型」选择同一执行器内的兼容模型，再点击「继续任务」；留空沿用当前模型。切换保留任务、原 CLI 会话、工作目录及对话历史，不支持通过续跑更换执行器。没有原会话时禁止切换模型；续接失败不会自动新建会话或回退模型。模型上下文窗口、历史格式转换及 CLI 自动压缩仍可能影响实际送入模型的上下文。

新建或继续任务时使用的模型会按 Agent 保存到当前所选数据库的 `model_history` 表；下拉列表优先显示最近使用的模型，可跨浏览器和设备共享，删除任务后仍保留。服务启动时会补齐已有任务中的模型记录，页面会将旧版浏览器 `localStorage` 中的模型历史导入数据库，成功后清理本地记录。`GET /api/model-history` 返回各 Agent 最近 20 个模型；`POST /api/model-history/import` 接收 `{ "history": { "pi": ["model-name"] } }`，按需合并旧记录。

## Android、中继、connector

本仓库同时包含 ThinkBook 看板、公网中继、本机 connector，以及 Android 客户端。看板 HTTP 仍只应绑在 `127.0.0.1`。手机只连中继。

| 目录 | 作用 |
| --- | --- |
| `android/` | Kotlin Compose APK，`tech.mengfei.agentboard`，来自 Origin `754e635`。开发构建使用已入库的 debug 证书；正式发布执行 `assembleRelease`，使用仓库外生产密钥和 GitHub Secrets 签名 |
| `relay/` | Node 中继（HTTP 配对 + WebSocket），Origin `754e635`。凭证是 `ADMIN_TOKEN` 与 `BOARD_TOKEN`（Bitwarden `agent-board-relay 101`，线上 `https://relay.mengfei.tech`）。不调用看板、不 spawn CLI |
| `connector/` | ThinkBook 上的独立进程。用 `BOARD_TOKEN` 注册，把命令译成本机 `127.0.0.1:8791` |
| [PROTOCOL.md](./PROTOCOL.md) | 信封、`ADMIN_TOKEN` 配对、幂等与 `useGitWorktree`。部署见 [relay/docs/deploy.md](./relay/docs/deploy.md) |

发布 APK：先同步 Android `versionName` 与发布标签、递增 `versionCode`，再在 GitHub 上 **Publish a release**。`.github/workflows/release-apk.yml` 使用 JDK 17 和 Android SDK 35，运行 release 单元测试及 `assembleRelease`，校验生产签名、非 debuggable 状态和内部版本，再把 `agent-board-<tag>-<sha>-release.apk` 挂到该 Release；缺少生产签名配置时失败，不回退 debug。PR 仍构建 debug 且不读取生产密钥。`1.0.1` 起改用独立生产证书，已安装旧 debug 版的手机通常需先卸载重装（会清除本地数据并需重新配对），之后生产版本可使用同一证书升级。签名配置和备份要求见 [android/README.md](./android/README.md)。

### 中继后台管理

中继服务提供 **`/admin`** 管理页面（本地默认 `http://127.0.0.1:8787/admin`），使用现有 `ADMIN_TOKEN` 登录。支持查看在线/离线看板、配对设备和服务状态，**添加看板**（签发专属令牌，不影响其他看板，并给出可直接粘贴的看板配置，连上后自动出现在列表），生成手机配对码，**解除注册**（只断开并禁用单个看板）、**删除**（离线看板彻底移除并清理授权），以及撤销设备、撤销/轮换看板令牌。令牌只保存在当前标签页的 `sessionStorage`：刷新页面不会退出，关闭标签页或点「退出管理」后失效，不写入 Cookie 或 localStorage。详情及令牌轮换影响范围见 [relay/README.md](./relay/README.md#web-admin-console)。

后台沿用中继的内存模式：重启会清空配对、动态令牌和撤销记录。公网访问必须通过 HTTPS。此功能需重新部署中继版本后可用，不需要重启本机看板。

## 手机遥控 / Relay

看板进程可以自己拨出公网中继，手机 APK 不再需要 ThinkBook 上另起一个 connector 进程。**默认关闭**。未设置中继环境变量时，看板仍只提供本机 HTTP/SSE。

以下环境变量方式仍然可用（适合 Docker / 无界面部署）。三个变量都有效才拨号。缺任何一个、URL 不合法，或 `RELAY_ENABLED=0|false|off`，都只记一条日志并跳过，**不会让进程退出**。

**推荐：在网页里配置，无需重启。** 打开看板「设置 → 中继连接」，填写中继地址（如 `wss://relay.mengfei.tech/v1/ws`）、看板 ID 和中继的 `ADMIN_TOKEN`，点「保存并连接」。看板会用管理员令牌向中继申请一个只属于该看板的 `BOARD_TOKEN`（不会影响其他看板的令牌），保存到看板数据库（`meta.relay_connection`），并立即拨号。`ADMIN_TOKEN` 只用于这一次请求，不会保存；已有看板令牌的也可以直接填写。页面会显示「连接中 / 已连接 / 重连中」，「断开连接」会停止拨号但保留配置。网页保存的配置优先于下面的环境变量；没有网页配置时仍按环境变量启动。

配置好中继后，可在看板「设置 → 手机配对」输入中继的 `ADMIN_TOKEN`，生成绑定当前 `BOARD_ID` 的一次性配对码。管理员令牌只用于本次请求，不会保存；配对码的有效期由中继设置，默认 5 分钟。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `RELAY_WS_URL` | 启用时 | `ws://` 或 `wss://`。ThinkBook：`wss://relay.mengfei.tech/v1/ws`。不要把账号密码写进 URL |
| `BOARD_ID` | 启用时 | `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` |
| `BOARD_TOKEN` | 启用时 | Bitwarden 条目 `agent-board-relay 101`。不要写进仓库、不要打进日志 |
| `BOARD_LABEL` | 否 | 默认 `ThinkBook` |
| `RELAY_RECONNECT_MIN_MS` | 否 | 默认 `500`。也接受 `RECONNECT_MIN_MS`。须 `> 0` |
| `RELAY_RECONNECT_MAX_MS` | 否 | 默认 `15000`。须 `>=` 最小值。退避是 min → 翻倍 → 封顶；注册成功后回到 min |
| `RELAY_ENABLED` | 否 | `0` / `false` / `off` 强制关闭。`1` 但缺字段时告警并跳过 |

主名称优先。`AGENT_BOARD_RELAY_WS_URL`、`AGENT_BOARD_ID`、`AGENT_BOARD_RELAY_TOKEN` 仅在对应主变量**未出现**时作为别名。主变量设成空字符串不会回落到别名。

拨号在 HTTP 开始监听之后启动。`SIGINT` / `SIGTERM` 时先关掉拨号（停掉重连，不调用 `stopTask`），再进入原有的排空、关端口、停 runner、刷库。ThinkBook 上仍要等没有运行中的任务再重启进程。

同一 `BOARD_ID` 只能有一个注册方。启用嵌入拨号之前：确认没有运行中的任务，先停掉独立 connector（如果曾经启动过），再带上面的环境变量重启看板。不要两个一起跑。

启用示例（密钥来自密码库，不要写进 shell 历史文件以外的仓库）：

```bash
export RELAY_WS_URL='wss://relay.mengfei.tech/v1/ws'
export BOARD_ID='your-board-id'
export BOARD_TOKEN='your-board-token'
export BOARD_LABEL='ThinkBook'
pnpm start   # tsx src/server.ts，不要用 watch
```

嵌入拨号的队列上限（超出则断开并重连，不拖垮看板）：注册前入站帧 32、就绪后串行命令 32（再来的命令回 `rate_limited` 并重连；`ack` / `err` / `evt.*` 不占这条队列）、单帧 256KiB、出站缓冲 2MiB、总线事件缓冲 200、快照工作区 50、快照任务 200、日志行 2000 字符、创建幂等缓存 500。某一代替换或关闭时，丢掉该代尚未开始的命令，不取消已经在飞的创建。同一次进程内，相同 `idempotencyKey` 的成功创建只会执行一次；失败不写入缓存。跨进程重启不保证幂等。工作区 `cmd.workspace.create` / `cmd.workspace.delete` 走同一条命令队列，并另有一份进程内成功缓存（同样失败不写入、重启不保证）。

独立 connector 仓库在手机实机烟测通过之前仍是参考实现，不是 ThinkBook 的运行路径。烟测通过后再把它标成弃用；这里不写占位 commit。

## 测试

```bash
pnpm install
pnpm test              # 单元 + 集成 + e2e
pnpm test:unit         # node:test 纯函数 / 解析（src/*.test.ts、src/runners/*.test.ts、src/relay/*.test.ts）
pnpm test:integration:postgres # 真 API + embedded Postgres + fake runner（I1–I12）
pnpm test:integration:sqlite   # 真 API + SQLite + fake runner
pnpm test:integration  # 顺序运行 Postgres、SQLite 两套集成测试
pnpm test:coverage     # 单元 + c8（含 runners buildArgs / db；不含 server/store/manager）
pnpm test:coverage:full # 同上但 all=true，报告写入 coverage-full/（全仓诚实视图）
pnpm coverage          # test:coverage 别名
pnpm test:e2e          # puppeteer-core：空间设置 + E1–E4 + E5–E7 + E8–E9（mock API）
```

`test:integration:postgres` 会临时拉起 `embedded-postgres`，`test:integration:sqlite` 使用隔离的 SQLite 测试库；`test:integration` 顺序运行两套后端，均不碰生产 `DATABASE_URL`。测试用 Hono `app.request` 打真实路由，runner 换成内存 fake（不 spawn 本机 CLI）。首次需允许原生依赖构建，包括 `@embedded-postgres/linux-x64` 和 `better-sqlite3`（11.x，支持 Node 20+）。

覆盖率报告（仅单元；集成/e2e 不并进同一报告）：

- 默认：`pnpm test:coverage` → `coverage/index.html`（已纳入各 runner 的 `buildArgs` 与 `db` 脱敏；仍排除难单测的 `server`/`store`/`manager`）
- 全仓：`pnpm test:coverage:full` → `coverage-full/`（`all: true`，含未跑到的 spawn 路径，便于看缺口；不设门槛）
- LCOV：`coverage/lcov.info`（可给 IDE / CI 用）

## 重新截图（可选）


服务需已在 `8791` 运行，本机有 Google Chrome：

```bash
pnpm exec node scripts/capture-screenshots.mjs
```

截图输出到 `docs/screenshots/`。

## 致谢 / 友情链接

- [LINUX DO](https://linux.do/) — 感谢社区氛围与开源推广支持

## 文档站

文档站使用 Docusaurus，在项目根目录运行：

```bash
pnpm install
pnpm docs:start  # 本地预览
pnpm docs:build  # 生成 website/build 静态文件
pnpm docs:serve  # 预览已生成的静态文件
```

文档源码位于 `website/docs/`，站点配置位于 `website/docusaurus.config.js`。
