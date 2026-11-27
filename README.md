<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/ec-mark-inverse.svg" />
    <img src="docs/brand/ec-mark-ink.svg" alt="EverythingConnect 标志：E 与 C 的单线穿心互扣" width="64" />
  </picture>
</p>

<h1 align="center">EverythingConnect</h1>

<p align="center">
  <strong>把本地软件变成智能体协议。</strong><br />
  一次定义 ConnectIR，CLI、MCP、ACP、OpenAPI 四协议同源直出。全程本机运行，不调用语言模型。
</p>

<p align="center">
  <a href="https://everythingconnect.pages.dev/">项目主页</a> ·
  <a href="https://everythingconnect.pages.dev/docs/">技术手册</a> ·
  <a href="https://everythingconnect.pages.dev/examples/">实操示例</a> ·
  <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/releases">下载安装包</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="许可证：Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-0e6b63?style=flat-square" /></a>
  <a href="package.json"><img alt="Node.js 24.10 及以上" src="https://img.shields.io/badge/node-%E2%89%A524.10-0e6b63?style=flat-square" /></a>
  <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jiangxingfan1-coder/EverythingConnect/actions/workflows/ci.yml/badge.svg" /></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio-topology-dark.png" />
    <img src="docs/assets/studio-topology-light.png" alt="EverythingConnect Studio 工作台总览：左侧为已注册的本地软件与工具，中间通过 ConnectIR 统一中间层枢纽，右侧同时导出 CLI、MCP、ACP 和 OpenAPI 四种协议出口" width="100%" />
  </picture>
</p>

## 实机演示：接入软件 → 开启 MCP → 预演执行 → 回执查证

<p align="center">
  <img src="docs/assets/everythingconnect-studio-demo.gif" width="960" alt="EverythingConnect Studio 在 macOS 上接入临时 Git 仓库、开启 MCP、预演并执行 Git status，再从回执读取原结果" />
  <br />
  <sub>macOS v0.5.0 实机录屏：接入临时 Git 仓库并开启 MCP，预演并执行只读 Git status，再从「审批与审计」读回原调用结果。查看 <a href="docs/assets/everythingconnect-studio-demo.mp4">高清 MP4</a> 或 <a href="https://everythingconnect.pages.dev/examples/?doc=first-call#studio-path">跟做实操示例</a>。</sub>
</p>

## 三十秒看懂

你电脑上有命令行工具、SQLite 数据库、OpenAPI 服务，还有不少没有开放 API 的桌面应用。与其为每个工具分别手写 MCP Server、ACP 适配器、OpenAPI 包装和 CLI 脚本，不如把它们统一转换成一份 **ConnectIR**。

同一个连接包可同时通过 **CLI、MCP、ACP、OpenAPI** 四种协议调用，所有入口共用参数校验、三级安全审批、SQLite 持久回执与审计日志；从发现、转换、契约预演到最终执行，**全程不调用语言模型**。

```sh
# 1. 导入本地命令行（也支持 MCP / ACP / OpenAPI、ConnectHub 模板或桌面应用拆解）
pnpm ec ingest cli /usr/bin/sw_vers --id macos-version --save

# 2. 先预演参数与底层驱动，确认无误再执行
pnpm --silent ec call macos-version run --dry-run --json
pnpm ec call macos-version run --yes

# 3. 同一份定义按需开启协议，并一键装配到 Cursor / Zed / .mcp.json / SKILL.md
pnpm ec toggle macos-version --mcp on --acp on --openapi on
pnpm ec link --dir /path/to/your-project --apply

# 4. 或导出为脱离本仓库独立运行的四协议工具包
pnpm ec export macos-version --out ./exports/macos-version --target all
```

同一份 ConnectIR 既可以由本机守护进程与 Studio 集中托管，也可以导出为独立工具包带到另一台机器运行。

## 三分钟跑起来

### 方式一：下载桌面端安装包（推荐）

从 [GitHub Releases](https://github.com/jiangxingfan1-coder/EverythingConnect/releases) 下载对应平台的安装包。桌面端内置 **Studio、守护进程、CLI 与原生探针**，无需单独安装 Node.js：

- **macOS (`arm64` / `x64`)**：`EverythingConnect-<version>-macOS-<arch>.dmg`（拖入「应用程序」）与 `.zip`
- **Windows (`x64`)**：`EverythingConnect-<version>-win-x64-setup.exe`（安装向导）与 `-portable.zip`（免安装便携包）
- **Linux (`x64`)**：`EverythingConnect-<version>-linux-x64.AppImage`、`.deb` 与 `.tar.gz`

### 方式二：从源码启动

需要 **Node.js 24.10+** 与 **pnpm 10**（macOS 上构建原生 AX 探针还需包含 Swift 的 Xcode Command Line Tools）：

```sh
git clone https://github.com/jiangxingfan1-coder/EverythingConnect.git
cd EverythingConnect
pnpm install --frozen-lockfile
pnpm run build
pnpm run desktop:start
```

- `desktop:start` 会启动 Electron 版 Studio；如果只需要浏览器界面，运行 `pnpm ec serve studio --port 0`。
- 源码工作区的状态默认保存在 `.econnect`（打包版默认 `~/.econnect`），均可通过 `ECONNECT_HOME` 指定独立目录。
- 类型检查与测试：`pnpm run typecheck`，以及在隔离目录运行测试：
  ```sh
  (test_home="$(mktemp -d)" && trap 'rm -rf -- "$test_home"' EXIT && ECONNECT_HOME="$test_home" pnpm test)
  ```
- 本地打包：macOS 运行 `pnpm run desktop:bundle`（生成 `release/EverythingConnect.app`）或 `pnpm run desktop:install`（安装到 `/Applications`）；发行版打包分别为 `pnpm run desktop:package:macos`、`desktop:package:win`（需 Inno Setup 6）、`desktop:package:linux`（需 `dpkg-deb` 与 `appimagetool`）。

## 它与手写 MCP Server / 胶水脚本有什么区别

| | 手写适配器 / 胶水脚本 | EverythingConnect |
| --- | --- | --- |
| 协议支持 | 每个工具通常只写一套 MCP 或脚本 | 一份 ConnectIR 同源输出 **CLI / MCP / ACP / OpenAPI** 四协议 |
| 接入对象 | 主要依赖已有 API 或手工封装 | 支持 CLI / MCP / ACP / OpenAPI 导入、**10 套 ConnectHub 模板**与 **L1–L4 桌面应用拆解** |
| 确定性与安全 | 容易混入 LLM 猜测，缺少审批与追踪 | **零 LLM** 发现与执行；三级安全等级、高危审批、SQLite 持久回执与审计 |
| 分发与维护 | 与本机路径和代码仓库强耦合 | 导出零仓库依赖的独立工具包，支持跨机导入、事务升级、还原点回退与漂移体检 |

## 核心能力

### 1. ConnectIR 与 15 类内置驱动

ConnectIR 是用 JSON 或 YAML 描述的统一中间层，记录能力 ID、JSON Schema 输入输出、三级安全等级（`read-only` / `mutating` / `destructive`）、驱动绑定与发现证据。

在 CI 中运行 `ec compile source.yaml --out generated.json --check` 可逐字节核对生成文件。文件一致时退出码为 0，缺失或过期时为 1。加 `--yaml` 检查 YAML 输出，加 `--json` 获取机器可读的状态。

`ec compile --out` 在目标目录写完并同步普通文件后再替换目标。符号链接仍指向原目标路径，其他硬链接保留替换前的文件内容。 需要仅创建新文件时加 `--create-only`；其他进程已创建目标时命令会退出并保留该文件。

- **四协议双向互通**：支持导入 CLI、MCP（stdio / HTTP）、ACP、OpenAPI；导出或启动对应网关，其中 MCP 网关自动提供 `econnect://packages/<id>/{ir,skill,evidence}` 资源与 `use-<id>` 提示，OpenAPI 网关提供 `/openapi.json` 与 `X-EC-Dry-Run: true` 预演头。
- **15 类类型化驱动**：覆盖本机进程、HTTP / WebSocket / 异步轮询任务、JSONL、MCP / ACP 客户端、SQLite（基于 Node.js 24 `node:sqlite`，默认只读且无额外驱动依赖）、Plist、AppleScript、macOS 辅助功能（AX）与 CDP 等。
- **跨包联邦流水线（`pipeline`）**：支持 1–32 步编排、`parallel: true` 只读并行、`when` 条件分支与 `{{input.*}}` / `{{steps.*}}` 模板投影，导出独立工具包时会自动捆绑跨包依赖。

### 2. ConnectHub 开箱模板（10 套）

内置 10 套常用本机软件与开发工具配方：**备忘录（Apple Notes）、访达（Finder）、剪贴板与通知、Safari 标签页、Git 基础操作、SQLite 浏览器、Obsidian 笔记库、Blender、LibreOffice、Chrome 标签页**。

```sh
pnpm --silent ec hub list --json
pnpm ec hub install git-essentials --cwd ./repo
pnpm ec hub install sqlite-explorer --db-path ./app.sqlite
pnpm ec hub install obsidian-vault --vault-dir ./vault
```

> 模板默认仅开放 CLI，确认后再在 Studio 或通过 `ec toggle` 启用 MCP / ACP / OpenAPI。

### 3. 四层应用反构建（L1 → L4）与自托管反构建 MCP

面对没有公开 API 的本地桌面软件，EverythingConnect 按四层采集带来源坐标的静态与运行期证据，生成 ConnectIR 草案：

| 层级 | 探测内容 | 安全边界 |
| --- | --- | --- |
| `L1-SYSTEM` | macOS 包元数据、签名权限、XPC、AppleScript 字典，以及显式指定的 SQLite 表结构与 Plist 键类型 | 只读结构，不返回数据行或配置值 |
| `L2-ELECTRON` | 用 JS AST 关联 preload 桥接方法、参数与 `ipcMain.handle/on` 通道；可选连接本机 CDP 预览路由结构 | 最多扫描 8 个 ASAR；CDP 脱敏且不返回认证头与报文正文 |
| `L3-UI-AX` | 目标运行且获得辅助功能授权时读取 AX 树，支持 `[@title='...']` 选择器与 `AXReadValue` / `AXSetValue` | 密码等安全字段不会被读取或写入 |
| `L4-BINARY` | 收集 Mach-O 依赖、Objective-C 类 / Selector、导出符号与静态自动化线索 | 仅静态元数据，不代表实际调用已成功 |

反构建能力本身也可以作为**自托管反构建 MCP**（含 13 个探测与校验工具）接入 Claude / Cursor 等宿主，让智能体在限定目录白名单内协助生成 ConnectIR 草案：

```json
{
  "mcpServers": {
    "everything-connect-deconstructor": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/EverythingConnect/apps/cli/dist/index.js", "deconstruct-mcp"],
      "env": {
        "EC_DECONSTRUCT_READ_ROOTS": "/System/Applications:/absolute/path/to/approved-targets",
        "EC_DECONSTRUCT_OUTPUT_ROOT": "/absolute/path/to/ir-drafts"
      }
    }
  }
}
```

> 反构建 MCP 仅用于探测与生成草案（`EC_DECONSTRUCT_OUTPUT_ROOT` 未设置时不写盘，且不覆盖已有文件）；要对外发布业务能力，请使用 `ec serve mcp <id>`。

### 4. 可控执行、持久回执与独立工具包

- **契约预演与漂移体检**：`ec verify` 用确定性示例输入预演驱动调用（可选 `--live-read-only` 实跑只读能力）；`ec doctor` 检查本机绑定与证据坐标是否漂移。
- **安全等级与审批闸门**：守护进程默认拦截 `destructive` 操作等待人工批准；受信任的 CLI 调用可用 `--yes` 单次放行，ACP 默认向宿主申请确认。
- **幂等回执与异步任务追踪**：`ec call-once <key> ...` 将幂等记录写入 SQLite WAL 持久回执库，支持 `--join` 合并并发同键请求；写操作中断未确认结果时记为 `unknown` 防止盲目重试，需核对后通过 `--retry-of <receiptId>` 显式重试；异步 HTTP 任务可通过 `ec jobs` 与 `ec observe-job` 持续追踪。
- **审计与独立工具包全生命周期**：调用记录持久化在 `audit.sqlite`。`ec export` 原子导出可脱离本仓库运行的独立工具包（内含 `bin/cli.mjs`、`src/mcp-server.mjs`、`src/acp-agent.mjs`、`src/openapi-server.mjs`），并支持跨机 `import-toolkit`、带本地还原点的事务升级 `upgrade-toolkit --keep-previous`、`rollback-toolkit` 以及中断恢复 `recover-toolkit`。

## Studio 工作台与常用命令

Möbius 2.0 Studio 提供连接拓扑、协议开关矩阵、能力试调、高危审批队列、任务回执、调用审计、拆解实验室与在线 IR 精修，支持 `⌘K` 命令面板与浅色 / 深色 / 跟随系统外观。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio-matrix-dark.png" />
    <img src="docs/assets/studio-matrix-light.png" alt="EverythingConnect Studio「我的连接」视图：集中管理已连接应用、一键切换 CLI / MCP / ACP / OpenAPI 协议开关，并查看能力 Schema、试调与导出" width="100%" />
  </picture>
</p>

### 常用 CLI 速查

以下示例使用仓库内的 `pnpm ec`（独立安装时直接用 `ec`；需要纯 JSON 输出给管道解析时使用 `pnpm --silent ec`）：

| 场景 | 命令 |
| --- | --- |
| 导入现有协议 | `pnpm ec ingest cli\|mcp\|acp\|openapi ... --save` |
| 拆解本地应用或 ASAR | `pnpm ec deconstruct <app-or-asar> [--sqlite ...] [--plist ...] --json` |
| 浏览与安装 ConnectHub 模板 | `pnpm ec hub list --json` / `pnpm ec hub install <template-id> ...` |
| 注册、查看与切换协议 | `pnpm ec register <ir>` / `pnpm ec list` / `pnpm ec toggle <id> --mcp on --acp on --openapi on` |
| 预演与执行能力 | `pnpm ec call <id> <cap> --dry-run --json` / `pnpm ec call <id> <cap> --yes` |
| 幂等调用与回执查询 | `pnpm ec call-once <key> <id> <cap> --json` / `pnpm ec receipt <receiptId> --wait 30000 --result --json` |
| 查找与观测异步 HTTP 任务 | `pnpm ec jobs --json` / `pnpm ec observe-job <receiptId> --wait 30000 --json` |
| 体检与契约验证 | `pnpm ec doctor [id] --json` / `pnpm ec verify [id] [--live-read-only] --json` |
| 一键装配宿主项目配置 | `pnpm ec link --dir <project> [--targets mcp-json cursor zed skills] --apply` |
| 查看或清空只读结果缓存 | `pnpm ec cache status --json` / `pnpm ec cache clear --json`，适用于数据经外部程序更新后需要立即刷新读取的情况 |
| 查看驱动负载 | `pnpm ec load --limit 10 --json`，按等候数和执行数列出包；可用 `ec serve daemon --max-concurrent-total 64 --max-queued-total 1024` 配置总上限 |
| 等待本地守护进程上线 | `pnpm ec health --wait-ms 5000 --json`，上线返回 0，未上线返回 1 |
| 启动协议网关或 Studio | `pnpm ec serve mcp\|acp\|openapi\|daemon\|studio ...` |
| 导出独立工具包 | `pnpm ec export <id> --out <empty-dir> --target cli\|mcp\|acp\|openapi\|all` |
| 跨机导入、升级与回退 | `pnpm ec import-toolkit <dir> --apply` / `ec upgrade-toolkit <id> <dir> --keep-previous --apply` / `ec rollback-toolkit <id> --apply` |
| 查询审计与生成 Shell 补全 | `pnpm ec audit --receipt <receiptId> --json` / `source <(ec completion zsh)` |

> 完整的 HTTP / Control MCP 接口、乐观锁目录同步、回执引用交接、审计库空间回收与 macOS 安装暂存恢复等进阶运维说明，请参阅 [在线技术手册](https://everythingconnect.pages.dev/docs/)。

## 仓库结构

| 目录 | 职责 |
| --- | --- |
| `packages/ir` | ConnectIR 定义、JSON Schema 验证、序列化与安全参数展开 |
| `packages/drivers` | 进程、HTTP / WebSocket、MCP / ACP 客户端、SQLite、Plist、AppleScript、AX 与 CDP 等驱动 |
| `packages/transpilers` | 四协议导入、MCP / ACP / OpenAPI 网关、OpenAPI 规范与 `SKILL.md` 生成 |
| `packages/deconstructor` | 应用四层探测、证据报告、ConnectIR 草案与自托管反构建 MCP 服务 |
| `packages/codegen` | 生成可脱离本仓库独立运行的 CLI / MCP / ACP / OpenAPI 工具包 |
| `packages/daemon` | 本地注册表、执行审批、SQLite 持久回执与审计、契约验证、Studio 与环回网关 |
| `apps/cli` / `apps/desktop` | `ec` 命令行与基于 Electron 的 Studio 桌面应用 |
| `native/macos-ax-probe` | Swift 编写的 macOS 辅助功能（AX）探针 |

## 安全边界与运行前提

- **本机权限与环回优先**：能力绑定以本地进程权限执行，守护进程与 OpenAPI 网关默认仅监听环回地址（`127.0.0.1`），环回不等于多租户隔离。请仅导入并运行受信任的软件与连接包。
- **草案默认不开放**：应用拆解产出的 ConnectIR 草案默认关闭 MCP、ACP 和 OpenAPI；采集到的证据不等于实际调用已成功，需人工审核并验证后再开放。
- **系统权限与签名**：macOS 自动化与 AX 探针受系统权限约束，不读取密码等安全字段；本地打包版使用 ad-hoc 签名，未经 Apple 公证。
- **敏感数据提示**：审计库与回执库可能包含调用参数与返回正文，导出或共享连接包前请检查 IR 中的本地路径与环境变量。

## 文档与开源协议

- **在线文档与演练场**：[项目主页](https://everythingconnect.pages.dev/) · [技术手册](https://everythingconnect.pages.dev/docs/) · [实操示例](https://everythingconnect.pages.dev/examples/) · [品牌标识规范](docs/brand/README.md)
- **开源协议**：本项目基于 [Apache License 2.0](LICENSE) 开源；界面字体与第三方授权说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [`licenses/`](licenses/)。
