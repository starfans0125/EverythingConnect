# EverythingConnect

EverythingConnect 是面向本地软件的协议转换工具。它将 CLI、MCP、ACP 和 OpenAPI 已公开的能力转换为统一的 **ConnectIR**，再通过 CLI、MCP 工具或 ACP 命令调用。同一个连接包可选择开放哪些协议；参数校验与底层驱动共用，不需要为每个入口重复编写适配逻辑。

## 架构

ConnectIR 以 JSON 或 YAML 表示，记录能力 ID、输入和输出模式、安全等级、驱动绑定、会话策略以及发现证据。导入器发现并生成能力，网关将能力转换为协议接口，驱动负责实际执行。守护进程维护本地注册表、会话、审批和审计事件，Studio 通过同源 HTTP API 和 WebSocket 使用这些能力。转换和执行不依赖语言模型。

| 目录 | 职责 |
| --- | --- |
| `packages/ir` | ConnectIR 定义、JSON Schema 验证、序列化与安全参数展开 |
| `packages/drivers` | 进程、HTTP/WebSocket、MCP/ACP 客户端、AppleScript、辅助功能和 CDP 等驱动 |
| `packages/transpilers` | CLI、MCP、ACP、OpenAPI 导入；MCP/ACP 网关以及 OpenAPI、`SKILL.md` 导出 |
| `packages/deconstructor` | 应用分层探测、证据报告、ConnectIR 草案及反构建 MCP 服务 |
| `packages/codegen` | 生成可脱离本仓库运行的 CLI、MCP、ACP 连接包 |
| `packages/daemon` | 本地注册表、执行审批、审计、Studio 和可选的环回 MCP HTTP 服务 |
| `apps/cli` / `apps/desktop` | `ec` 命令行与基于 Electron 的 Studio |
| `native/macos-ax-probe` | Swift 编写的 macOS 辅助功能（AX）探针 |

应用反构建按四层采集证据：`L1-SYSTEM` 读取 macOS 包元数据和 AppleScript 字典；`L2-ELECTRON` 定位 ASAR 或解包源码中的 IPC、preload 桥接，并可选探测已开启的本地 CDP；`L3-UI-AX` 在目标运行且已授权辅助功能时读取可访问操作；`L4-BINARY` 收集 Mach-O 依赖和导出符号等元数据。发现的接口只是候选能力，不代表已经验证执行。草案默认不开放 MCP 或 ACP，审核后再启用。

## 构建与启动

完整构建与测试使用 macOS（Apple Notes 用于真实 L1 测试）、Node.js 24.10 或更新版本、pnpm 10，以及包含 Swift 的 Xcode Command Line Tools。请在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm run desktop:bundle
pnpm run typecheck
pnpm test
pnpm run desktop:start
```

`desktop:start` 构建并启动 Electron；应用优先连接同一状态目录下的现有守护进程，否则启动内嵌实例。只需要浏览器版时，构建后运行 `pnpm ec serve studio --port 0`，命令会在默认浏览器打开一次性登录链接。状态默认保存在 `.econnect`，可用 `ECONNECT_HOME` 为不同环境指定独立目录。

`pnpm run desktop:bundle` 在 macOS 上使用已安装的 Electron 模板（`apps/desktop/node_modules/electron/dist/Electron.app`），离线构建并生成 `release/EverythingConnect.app`。它内置 Studio、守护进程、CLI 和 AX 探针，无需另外安装 Node.js。打包版默认用 `~/.econnect`，仍可通过 `ECONNECT_HOME` 指定目录。此应用使用本地 ad-hoc 签名，未经 Apple 公证；macOS 套件会验证生成的应用，请先打包再运行测试。

## 命令行

以下示例使用仓库内的 `pnpm ec`。将 `apps/cli/dist/index.js` 作为 `ec` 可执行命令使用时，子命令与参数相同。需要重定向或解析纯 JSON 时，请用 `pnpm --silent ec`，避免 pnpm 的脚本提示混入标准输出。

```sh
pnpm ec ingest cli /usr/bin/sw_vers --id macos-version --save
pnpm ec inspect macos-version
pnpm --silent ec call macos-version run --dry-run --json
pnpm ec call macos-version run --yes
pnpm ec export macos-version --out ./exports/macos-version --target all
```

| 操作 | 命令 |
| --- | --- |
| 导入 MCP 工具 | `pnpm ec ingest mcp --transport http --endpoint <url> --save`；stdio 使用 `--transport stdio --endpoint <executable>`，可加 `--args` |
| 导入 ACP 命令 | `pnpm ec ingest acp --command <executable> --args <arg> --save`；仅收录观测到的命令，并保留通用提示入口 |
| 导入 OpenAPI | `pnpm ec ingest openapi <file-or-url> --save` |
| 探测应用或 ASAR | `pnpm ec deconstruct <app-or-asar> --json`；需要注册草案时加 `--save` |
| 附加 SQLite 数据库 | `pnpm --silent ec deconstruct <app-or-asar> --sqlite ./app.sqlite ./cache.sqlite --json`；只检查明确给出的文件的表结构 |
| 浏览 ConnectHub | `pnpm --silent ec hub list --json` |
| 安装 ConnectHub 模板 | `pnpm ec hub install git-essentials --cwd ./repo`、`pnpm ec hub install sqlite-explorer --db-path ./app.sqlite` 或 `pnpm ec hub install obsidian-vault --vault-dir ./vault`；可加 `--id`、`--name` 和 `--json` |
| 预览本机 CDP 流量 | `pnpm --silent ec cdp-capture --port 9222 --duration 5000 --max-requests 100 --json` |
| 注册与管理连接包 | `pnpm ec register <ir.json-or-yaml>`（更新同 ID 连接包时用 `--replace`）、`pnpm ec list`、`pnpm ec toggle <id> --mcp on --acp on` |
| 检查证据漂移 | `pnpm ec doctor [id] [--json]`；报告为 `broken` 时退出码为 1 |
| 装配宿主项目 | `pnpm ec link --dir <project> [--targets mcp-json cursor zed skills] [--pkg <ids...>] [--json]`；默认仅预览全部四个目标，加 `--apply` 才写入 |
| 启动 MCP 网关 | `pnpm ec serve mcp <id>` 默认使用 stdio；`--http-port 0` 启用临时端口的本地 HTTP 监听 |
| 启动 ACP 网关 | `pnpm ec serve acp <id>` 使用 stdio；客户端可发送 `/help`、`/schema` 或 `/能力ID --flag value` |
| 启动浏览器 Studio | `pnpm ec serve studio --port 0` |
| 调用能力 | `pnpm ec call <id> <capability> --input-json '<object>' --json`；也可传能力所定义的命令行参数 |
| 导出独立连接包 | `pnpm ec export <id> --out <empty-dir> --target cli\|mcp\|acp\|all`（选择一个目标值） |
| Shell 补全 | 直接执行 `ec completion zsh`、`ec completion bash` 或 `ec completion fish`，并用对应的 shell 加载输出；例如 `source <(ec completion zsh)`，Fish 用 `ec completion fish \| source` |

`ingest` 默认只输出 ConnectIR，`--save` 同时注册。`call --dry-run` 验证参数并预览驱动操作；守护进程默认要求批准标为 `destructive` 的能力，受信任的 CLI 调用可用 `--yes` 单次批准，ACP 默认向宿主申请确认。只导入并运行受信任的软件和连接包：绑定以本地进程权限执行，环回并不等于多租户隔离。

`hub install` 和 `cdp-capture` 需要运行中的守护进程。模板安装不会覆盖同 ID 的连接包；可用 `--id` 安装另一个实例。新安装默认仅开放 CLI，MCP 和 ACP 可在 Studio 矩阵中分别启用。

`ec link` 的目标必须是已存在的项目目录。它生成 `.mcp.json`、`.cursor/mcp.json`、`.zed/settings.json` 和 `skills/<id>/SKILL.md`；合并保留无关配置，替换已有托管内容需显式加 `--overwrite`。

## Studio 拆解与导入实验室

- **ConnectHub** 提供十个模板：备忘录、访达、剪贴板与通知、Safari 标签页、Git 基础操作、SQLite 浏览器、Obsidian 笔记库、Blender、LibreOffice 和 Chrome 标签页。按模板填写 Git 仓库目录、SQLite 文件路径或 Obsidian 笔记库目录；macOS 模板的调用仍受系统权限约束。
- **四级探测记录**在 L1 展示签名权限、XPC 声明、App Groups 和 SQLite 表结构；在 L4 展示 Objective-C 类、Selector、导出符号、嵌入式辅助程序和静态自动化线索。
- **CDP 实时流量预览**仅连接单一环回开发页面，按方法聚合同源 HTTP 路由，把数字和 UUID 路径参数归纳为 `{{id}}` 等占位符。预览不返回认证头、查询参数或请求与响应正文，不回放请求，也不生成或注册可执行连接包。

导出目录包含 ConnectIR、运行时及所选协议的入口。进入目录后执行 `npm install --omit=dev` 安装固定版本的第三方依赖，再用 `node bin/cli.mjs --help` 查看 CLI，或将 `node src/mcp-server.mjs`、`node src/acp-agent.mjs` 配置到各自宿主。独立包不包含目标应用、外部二进制或本地探针，也不继承守护进程的审批策略；共享前请检查 IR 中的路径和环境值。

## Studio 精修与审计

- 在连接包卡片打开 **精修 IR**，切换 JSON / YAML、编辑能力或添加流水线，再点 **校验并热更新**。原地更新保留包 ID、刷新在线 MCP 工具、资源与提示，并撤销受变更影响的待审批调用。
- **联邦流水线**的每一步可以调用当前包或另一已注册包中的能力。Studio 按目标能力计算最低安全等级；IR 中通过步骤的 `packageId` 指定外部包，省略时使用当前包。注册表拒绝缺失依赖、跨包循环及安全等级不足的变更，也不允许删除仍被引用的包。下游能力变更会撤销受影响的高危审批；独立导出会把传递依赖一并写入 `bundled-packages.json`。
- 用 **全部体检** 或 **证据体检** 检查漂移并展开每项能力的诊断。用 **项目宿主配置** 选择目录和目标，预览生成内容后再写入；计划有变动时须重新预览。
- 调用审计以 SQLite WAL 写入状态目录的 `audit.sqlite`，默认保留最近 1000 条已完成、已拦截或失败记录，守护进程重启后仍可查询。记录含调用参数和证据，按本地敏感数据处理。Studio 支持协议、状态筛选，API `GET /api/audit` 还支持 `packageId` 和 `limit`。待审批请求不跨重启保留。

## 自托管反构建 MCP

反构建 MCP 与 `ec serve mcp` 用途不同：前者检查目标并返回证据或草案，后者发布已注册连接包的能力。构建后，将以下 stdio 配置加入支持 MCP 的宿主。将 `command` 和各目录改为实际绝对路径，并事先创建输出目录：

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

`EC_DECONSTRUCT_READ_ROOTS` 使用系统路径分隔符（macOS 为 `:`）；未指定时，文件读取范围默认为宿主进程的工作目录。`list_asar_files` 分页列出普通成员，`read_asar_file` 按大小上限读取单个成员，不解包到磁盘或执行源码。未设置输出目录时，`validate_and_save_ir` 不写文件；启用后也不会覆盖已有文件。若要发布业务能力，请改用 `serve mcp <id>`，并仅向受信任的本地调用方开放。

## SQLite、ConnectHub 与 MCP 资源

- `sqlite` 绑定使用 Node.js 24.10+ 的 `node:sqlite`，默认以只读模式打开数据库。SQL 必须是固定的单条语句；`?` 按 `params` 中的输入名绑定，`:name` 直接绑定同名输入。独立导出的连接包同样支持 SQLite，无需安装数据库驱动。
- `deconstructTarget({ appPath, sqlitePaths })` 仅检查明确给出的数据库，并为普通表生成分页 `list_*` 及基于主键的 `get_*` 能力。自托管工具 `inspect_sqlite_schema` 只返回表和列定义，不返回数据行。
- `@everything-connect/transpilers` 提供 `listHubTemplates()`、`getHubTemplate(id)` 和 `materializeHubTemplate(id, overrides)`。例如 `materializeHubTemplate("sqlite-explorer", { dbPath })`；`git-essentials` 接受 `cwd`。macOS 应用操作仍受系统自动化权限约束。
- `obsidian-vault` 直接操作 Markdown，无需启动 Obsidian。仅传入笔记库内的相对路径，不能使用遍历路径或链接；`upsert_note` 接收 `path`、`content` 和可选的 `mode: "append"`，默认覆盖。使用自己控制的笔记库目录。`blender-headless` 和 `libreoffice-headless` 默认使用 `/Applications` 下的应用，可通过 `blenderPath` / `sofficePath` 覆盖。Blender 检查不接收用户脚本，LibreOffice 每次转换使用独立的临时配置目录。
- MCP 网关为启用了 MCP 的连接包提供 `econnect://packages/<id>/{ir,skill,evidence}` 以及 `use-<id>` 提示。IR 资源可包含本地路径和配置值，只向受信任的客户端开放。

`inspect_app_entitlements` 与 `disassemble_binary_symbol` 检查读取范围内的签名权限与指定导出符号。反汇编地址是 Mach-O 文件中的静态虚拟地址，不是进程地址。`capture_and_synthesize_cdp` 默认禁用；宿主可通过 `EC_DECONSTRUCT_CDP_PORT` 指定开发端口，多页面时用 `EC_DECONSTRUCT_CDP_TARGET_ID` 选择页面。文件页面可用 `EC_DECONSTRUCT_CDP_ORIGIN` 指定环回 HTTP(S) 源。工具只保留流量结构，不返回认证头或报文值，生成的 IR 默认不启用任何协议。

## 能力编排、漂移检查与工作区配置

- `pipeline` 绑定按声明顺序执行 1–16 个 `steps: [{ id, capabilityId, argsTemplate, packageId? }]`。省略 `packageId` 时调用当前连接包；通过 `validatePackageCatalog(packages)` 校验跨包目标、循环和安全等级。直接调用驱动时通过 `resolvePackage` 提供依赖；独立导出时通过 `exportStandalonePackage(pkg, { outDir, target, bundlePackages })` 捆绑依赖 IR，CLI、MCP、ACP 无需守护进程即可运行，但仍需要目标软件和本机数据。
- 用 `{{input.id}}` 引用输入，用 `{{steps.lookup.output.0.title}}` 引用已完成步骤的数据。整段占位符保留原始 JSON 类型；省略 `argsTemplate` 时传入空对象。预演用 `EC_PREVIEW(...)` 标记未产生的输出；失败后停止后续步骤，不回滚已发生的外部改动。
- `verifyPackageHealth(pkg, { cwd, packages })` 检查本机绑定和可验证的证据坐标，`packages` 可提供跨包依赖。绑定不可用会标为 `broken`，证据漂移或无可静态检查的坐标会标为 `degraded`。自托管 MCP 工具 `verify_package_health` 接收 `ir` 和可选的 `cwd`，仍受配置的读取范围限制。健康不代表目标服务已启动或能力已实际执行。
- Electron 探测最多读取资源目录中的八个 ASAR 文件，并检查解包的 `Resources/app`。L4 的辅助程序和静态自动化标志只来自文件，不能证明目标程序实际支持这些标志。
- `planHostProjectLinks(packages, { targetDir, targets, cliCommand, ... })` 预览现有工作区的 MCP、Cursor、Zed 和技能文件，不创建目录。将同一计划对象传入 `applyHostProjectLinks(plan)` 后才会写入。JSON 合并保留无关项；覆盖已有内容须显式传入 `{ overwrite: true }`。计划过期或目标经过符号链接时拒绝写入。提供 `mcpHttpUrl` 时，MCP 项连接到该共享端点，不会新建服务或替用户注册连接包。
