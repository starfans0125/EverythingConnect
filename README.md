# EverythingConnect v0.5.0

EverythingConnect 是面向本地软件的协议转换工具。它将 CLI、MCP、ACP 和 OpenAPI 已公开的能力转换为统一的 **ConnectIR**，同一个连接包可分别通过四种协议导出和调用。所有入口共用参数校验和底层驱动；能力发现、转换、契约预演和执行都不调用语言模型。

## Studio 实机演示

<p align="center">
  <img src="docs/assets/everythingconnect-studio-demo.gif" width="960" height="690" alt="EverythingConnect Studio 在 macOS 上接入临时 Git 仓库、开启 MCP、预演并执行 Git status，再从回执读取原结果" />
  <br />
  <sub>macOS v0.5.0 实机录屏。接入临时 Git 仓库并开启 MCP，预演、执行只读 Git status，再从「审批与审计」读回原调用结果。</sub>
</p>

<p align="center">
  <a href="docs/assets/everythingconnect-studio-demo.mp4">高清 MP4</a> ·
  <a href="https://everythingconnect.pages.dev/examples/?doc=first-call#studio-path">跟做实操示例</a>
</p>

## 架构

ConnectIR 以 JSON 或 YAML 表示，记录能力 ID、输入和输出模式、安全等级、驱动绑定、会话策略以及发现证据。导入器发现并生成能力，网关将能力转换为协议接口，驱动负责实际执行。守护进程维护本地注册表、会话、审批和审计事件，Studio 通过同源 HTTP API 和 WebSocket 使用这些能力。转换和执行不依赖语言模型。

| 目录 | 职责 |
| --- | --- |
| `packages/ir` | ConnectIR 定义、JSON Schema 验证、序列化与安全参数展开 |
| `packages/drivers` | 进程、HTTP/WebSocket、MCP/ACP 客户端、SQLite、Plist、AppleScript、辅助功能和 CDP 等驱动 |
| `packages/transpilers` | 四协议导入、MCP/ACP/OpenAPI 网关、OpenAPI 规范与 `SKILL.md` 生成 |
| `packages/deconstructor` | 应用分层探测、证据报告、ConnectIR 草案及反构建 MCP 服务 |
| `packages/codegen` | 生成可脱离本仓库运行的 CLI、MCP、ACP、OpenAPI 连接包 |
| `packages/daemon` | 本地注册表、执行审批、SQLite 审计、契约验证、Studio 和可选的环回网关 |
| `apps/cli` / `apps/desktop` | `ec` 命令行与基于 Electron 的 Studio |
| `native/macos-ax-probe` | Swift 编写的 macOS 辅助功能（AX）探针 |

应用拆解按四层采集证据：`L1-SYSTEM` 读取 macOS 包元数据、AppleScript 字典以及明确指定的 SQLite 和 Plist 文件；`L2-ELECTRON` 用 JavaScript AST 关联 preload 桥接方法、参数与 `ipcMain.handle/on` 通道，可另行连接已开启的本机 CDP；`L3-UI-AX` 在目标运行且已获得辅助功能授权时读取 AX 树，支持 `[@title='标题']` 选择器以及 `AXReadValue`、`AXSetValue`；`L4-BINARY` 收集 Mach-O 依赖和导出符号等元数据。证据不等于实际调用已经成功。拆解草案默认不开放 MCP、ACP 或 OpenAPI，审核后再启用。

## 下载安装包（Releases）

可以在 GitHub Releases 页面直接下载由 GitHub Actions 自动构建的桌面端与内置 CLI 安装包（无需单独安装 Node.js）：

- **macOS (Apple Silicon `arm64` / Intel `x64`)**：`EverythingConnect-<version>-macOS-<arch>.dmg`（挂载后将 `EverythingConnect.app` 拖入「应用程序」）与 `.zip`
- **Windows (`x64`)**：`EverythingConnect-<version>-win-x64-setup.exe`（安装向导）与 `-portable.zip`（免安装便携包）
- **Linux (`x64`)**：`EverythingConnect-<version>-linux-x64.AppImage`、`.deb` 与 `.tar.gz`

各平台打包命令：

- macOS：`pnpm run desktop:package:macos`（输出 `.dmg` 与 `.zip` 到 `release/`）
- Windows：`pnpm run desktop:package:win`（需要 Inno Setup 6，输出 `-setup.exe` 与 `-portable.zip` 到 `release/`）
- Linux：`pnpm run desktop:package:linux`（需要 `dpkg-deb` 与 `appimagetool`，输出 `.AppImage`、`.deb` 与 `.tar.gz` 到 `release/`）

## 构建与启动

完整构建与测试使用 macOS（Apple Notes 用于真实 L1 测试）、Node.js 24.10 或更新版本、pnpm 10，以及包含 Swift 的 Xcode Command Line Tools。请在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run desktop:bundle
/usr/bin/codesign --verify --deep --strict release/EverythingConnect.app
pnpm run typecheck
(test_home="$(mktemp -d)" && trap 'rm -rf -- "$test_home"' EXIT && ECONNECT_HOME="$test_home" pnpm test)
pnpm run desktop:start
```

`desktop:start` 构建并启动 Electron；应用优先连接同一状态目录下的现有守护进程，否则启动内嵌实例。只需要浏览器版时，构建后运行 `pnpm ec serve studio --port 0`，命令会在默认浏览器打开一次性登录链接，并为 MCP 和 OpenAPI 分配独立的临时端口。源码工作区的状态默认保存在 `.econnect`，可用 `ECONNECT_HOME` 指定独立目录。

`pnpm run desktop:bundle` 在 macOS 上使用已安装的 Electron 模板（`apps/desktop/node_modules/electron/dist/Electron.app`），离线构建并生成 `release/EverythingConnect.app`。它内置 Studio、守护进程、CLI 和 AX 探针，无需另外安装 Node.js。打包版默认用 `~/.econnect`，仍可通过 `ECONNECT_HOME` 指定目录。此应用使用本地 ad-hoc 签名，未经 Apple 公证；macOS 套件会验证生成的应用，请先打包再运行测试。

`pnpm run desktop:install` 重新打包并验证签名，然后安装到 `/Applications/EverythingConnect.app`，刷新 macOS 的应用注册与图标。安装器只会替换相同 Bundle ID 的既有应用。

macOS 打包器和安装器先在各自的目标卷准备并验证完整应用，再一次性发布到最终路径。替换已有版本时使用目录交换，准备期间若目标已被其他进程替换，会保留新到达的版本并报告冲突。

安装时还会核对复制期间的来源目录和文件状态。自选安装目录与发布目录相同时，会验证原位应用。若输出嵌入来源应用，安装器会在创建目录前报错。

`pnpm run desktop:install --list-stages` 查看安装现场，`pnpm run desktop:bundle --list-stages` 查看打包现场。两条命令都支持 `--help`。在原命令后使用下列选项，名称取自列表中的 `name`。

| 状态 | 含义与可用操作 |
| --- | --- |
| `active` | 仍有进程持有暂存目录。 |
| `ready` | 新版已准备好。用 `--resume-stage <名称>` 发布。 |
| `published` | 新版已发布。若有旧版，可用 `--restore-previous <名称>` 切回。 |
| `pruning`、`finishing` | 清理曾中断。用 `--prune-stage <原暂存名称>` 继续。 |
| `changed`、`unverified` | 查看 `detail` 核对发生变化的文件或缺失的记录。 |

切换版本前会核对目录记录和应用签名，另一份应用保留在暂存目录中。重复选择同一版本返回 `changed: false`。确认保留当前可见版本后，用 `--prune-stage <名称>` 回收暂存副本。后来加入或修改的文件会阻止进一步清理。

旧安装器可能留下没有发布记录的 `previous.app`。如果安装位置已经空缺，可以用 `pnpm run desktop:install --restore-copy <备份应用路径>` 指定要恢复的副本。安装器验证其 Bundle ID 和签名，以独占方式发布副本，备份原件留在原处。

Möbius 2.0 Studio 用 `⌘K` 打开命令面板，并可在外观菜单中选择浅色、深色或跟随系统。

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
| 附加 Plist 配置 | `pnpm --silent ec deconstruct <app-or-asar> --plist ./settings.plist --json`；最多 16 个文件，显示二进制或 XML 的键路径和类型 |
| 浏览 ConnectHub | `pnpm --silent ec hub list --json` |
| 安装 ConnectHub 模板 | `pnpm ec hub install git-essentials --cwd ./repo`、`pnpm ec hub install sqlite-explorer --db-path ./app.sqlite` 或 `pnpm ec hub install obsidian-vault --vault-dir ./vault`；可加 `--id`、`--name` 和 `--json` |
| 预览本机 CDP 流量 | `pnpm --silent ec cdp-capture --port 9222 --duration 5000 --max-requests 100 --json` |
| 注册与管理连接包 | `pnpm ec register <ir.json-or-yaml>`（更新同 ID 连接包时用 `--replace`）、`pnpm ec list`、`pnpm ec toggle <id> --mcp on --acp on --openapi on` |
| 按所见版本修改或移除 | 用 `ec inspect <id> --revision` 读取版本摘要，再将 `--if-revision <摘要>` 传给 `register`、`toggle` 或 `unregister <id>`。版本已变化或包已移除时，操作会报告冲突。 |
| 同步连接包目录 | `ec list --sync` 取得完整快照和目录摘要，`ec list --since <目录摘要>` 查询后续变化。HTTP 对应 `GET /api/catalog/sync?since=<摘要>`，Control MCP 的 `ec_list_packages` 支持 `sync` 和 `since`。 |
| 检查证据漂移 | `pnpm ec doctor [id] [--json]`；报告为 `broken` 时退出码为 1 |
| 验证能力契约 | `pnpm ec verify [id] [--live-read-only] [--json]`；省略 ID 则验证全部，只有 `failed` 退出码为 1 |
| 装配宿主项目 | `pnpm ec link --dir <project> [--targets mcp-json cursor zed skills] [--pkg <ids...>] [--json]`；默认仅预览全部四个目标，加 `--apply` 才写入 |
| 启动 MCP 网关 | `pnpm ec serve mcp <id>` 默认使用 stdio；`--http-port 0` 启用临时端口的本地 HTTP 监听 |
| 启动 ACP 网关 | `pnpm ec serve acp <id>` 使用 stdio；客户端可发送 `/help`、`/schema` 或 `/能力ID --flag value` |
| 启动 OpenAPI 网关 | `pnpm ec serve openapi [id] --port 43902`；也可用 `--all`，默认只监听环回地址；`--token` 或 `EC_OPENAPI_TOKEN` 可启用 Bearer 认证 |
| 启动守护进程及其 OpenAPI 网关 | `pnpm ec serve daemon --openapi-port 43902`；`--openapi-port 0` 使用临时端口 |
| 启动浏览器 Studio | `pnpm ec serve studio --port 0` |
| 调用能力 | `pnpm ec call <id> <capability> --input-json '<object>' --json`；也可传能力所定义的命令行参数 |
| 使用幂等键调用 | `pnpm ec call-once <key> <id> <capability> --json`，重试同一次操作时复用相同的键和参数 |
| 从标准输入传入 JSON | `pnpm --silent ec call <id> <capability> --input-json - --json < input.json`，也适用于 `call-once`。独立工具包使用 `node scripts/invoke.mjs <capability> - < input.json` |
| 查看任务回执 | `pnpm ec receipt <receiptId> --json`，或用 `pnpm ec receipt --state unknown --json` 列出需要核对结果的调用 |
| 查找异步任务 | `ec jobs --json` 查找尚无已记录终态的监视器。`ec jobs --state all --handle T-17 --json` 也包含已结束的任务。返回的回执和监视器 ID 可直接用于 `ec observe-job`。 |
| 用原调用的幂等键找回回执 | `pnpm ec receipt-key <key> <id> <capability> --json`，适用于调用方在收到回执 ID 前断开连接的情况 |
| 等待回执结束 | `pnpm ec receipt <receiptId> --wait 30000 --json`。也可以在 `receipt-key` 上使用 `--wait`，或向 Control MCP 的 `ec_get_receipt` 传入 `waitMs`。 |
| 取回原调用结果 | `ec receipt <回执ID> --result --json` 可读取当时留存的结果。只有幂等键时，用 `ec receipt-key <键> <包ID> <能力ID> --wait 30000 --result --json` 等待同一次调用。 |
| 导出独立连接包 | `pnpm ec export <id> --out <empty-dir> --target cli\|mcp\|acp\|openapi\|all`（`all` 导出该包已启用的协议） |
| 从独立工具包恢复注册 | `ec import-toolkit <目录> --json` 预览新增和复用的包，加 `--apply` 一次写入主包和所需依赖。 |
| 从文件直接生成工具包 | `pnpm ec toolkit ./source.json --out ./toolkit --no-save --json` 会导出并校验本次转换结果。省略 `--no-save` 时，成功导出后还会注册该包 |
| Shell 补全 | 直接执行 `ec completion zsh`、`ec completion bash` 或 `ec completion fish`，并用对应的 shell 加载输出；例如 `source <(ec completion zsh)`，Fish 用 `ec completion fish \| source` |

`ingest` 默认只输出 ConnectIR，`--save` 同时注册。`call --dry-run` 验证参数并预览驱动操作；守护进程默认要求批准标为 `destructive` 的能力，受信任的 CLI 调用可用 `--yes` 单次批准，ACP 默认向宿主申请确认。只导入并运行受信任的软件和连接包：绑定以本地进程权限执行，环回并不等于多租户隔离。

OpenAPI 监听地址和规范 URL 由启动命令输出；`GET /openapi.json` 返回实际路由和 JSON Schema，调用使用其中的 `POST /capabilities/…`，带 `X-EC-Dry-Run: true` 可预演。守护进程托管的网关会随注册表更新，并把调用记入本地审计；可通过 `GET /api/audit?protocol=openapi` 查询。Studio 的客户端配置显示在线规范地址，若没有在线网关则提供启动命令。

`call-once` 把幂等键按连接包和能力存入状态目录中的 `receipts.sqlite`。守护进程和直接执行的 CLI 共享同一目录时会识别同一次调用。首次调用仍在执行时，重复请求会报告其回执 ID。已完成的调用优先返回缓存结果。结果超过 512 KiB 或无法序列化时，重试会报告原回执 ID 并跳过执行。

持久回执库使用 SQLite WAL。带幂等键的状态变更和异步任务编号会在返回前按 `synchronous=FULL` 同步，macOS 同时启用 `fullfsync`。普通调用的历史记录使用 `NORMAL`，降低连续调用的写盘开销。

新写入的带幂等键成功回执，会在提交结果的同一事务中记录请求身份、完成状态和结果正文的摘要。重放前会核对这些记录。已保存的正文、键或校验记录不一致时返回带原回执 ID 的 503，原操作不会因这次读取而再次执行。

向 `POST /api/receipts/result` 提供 `receiptId` 或 `byKey` 可读取一张回执的留存正文，`waitMs` 可选。SDK 的 `getReceipt`、`waitForReceipt` 和只读 Control MCP 的 `ec_get_receipt` 支持 `includeResult: true`。结果在 `cachedResult` 中，`resultAvailable` 标明是否可读，`resultEvidence` 区分主库摘要、写入方独立记录、旧式未加摘要的正文和会话内结果。CLI 显式请求正文但没有可用正文时退出码为 1。

普通调用可用 `ec call <包ID> <能力ID> --retain-result --json` 主动保存结果，以返回的 `receiptId` 读取。SDK、HTTP 和可写 Control MCP 使用 `retainResult: true`，Studio 对应「保存调用结果」。同样参数的两次无键调用分别执行、分别保存。完整调用记录序列化后上限为 512 KiB。若调用成功但无法保留正文，响应同时返回实际输出、`ok: true` 和 `resultRetained: false`，CLI 退出码为 1。

调用期间切换状态目录时，受理和派发都核对最初打开的回执库。已派发的操作按原回执记录结果。若当前路径已无法核对原库，响应带有 `receiptStoreUnavailable: true`，可用原状态目录和返回的 `receiptId` 查询同一次调用。

`ec call-once <键> <包ID> <能力ID> --join 30000 --json` 会在首次请求时执行，遇到完全匹配的在途请求时等待原回执。HTTP 和 Control MCP 对应 `joinWaitMs`，Studio 在「幂等调用」中提供同一选项。等候者复用原结果和原审计 ID，返回 `joined: true`。取消或超时只影响该等候者。已匹配的失败、取消或不确定调用保留原状态，发起新尝试可按原回执显式重试。

使用支持回执确认的守护进程时，CLI 和 SDK 收到在途回执后，可以在同一个等待期限内跨连接、跨守护进程重启继续读取原尝试。允许本地回退时，即使守护进程持续离线，也会只读打开同一状态目录的回执库，复核当前能力权限后返回已保存的结果。仅远端模式在期限内无法重连时会报告原回执 ID。若提交请求在收到确认前断开，请先按幂等键查询执行状态。

需要在等候期间交接时，在 `call-once --join` 命令加上 `--print-join-receipt`。匹配到正在运行的调用后，标准错误会立即输出一行含 `receiptId` 和 `receiptState` 的 JSON，最终结果仍由标准输出返回。另一个终端可以用 `ec receipt <回执ID> --wait 30000 --result --json` 继续读取同一次尝试。

用 `ec receipt <回执ID> --reference` 或 `ec receipt-key <键> <包ID> <能力ID> --reference` 导出一次调用的 JSON 引用。它包含回执 ID、创建时间、协议和已记录的请求指纹等身份字段。另一进程可用 `ec receipt-ref ref.json --wait 30000 --result --json` 查询原尝试，也可传入 `-` 从标准输入读取。SDK 的 `getReceipt` 和 `waitForReceipt` 接受 `receiptReference(receipt)`。服务在读取正文前核对身份，初次查询出现同 ID 的不同记录时返回 412。

给 `ec call` 或 `ec call-once` 加上 `--print-receipt-ref`，持久回执受理后即向标准错误输出一行引用。最终结果仍在标准输出，`--retain-result` 可另外保留正文。SDK 的 `callWithReceipt(request)` 返回 `{ receipt, result }` 两个 Promise。受理前失败时 `receipt` 为 `undefined`。受理后若连接中断，可将已收到的引用交给另一进程读取原状态。请求继续沿用原有的断线取消和审批策略。

例如 `ec call reports save --retain-result --print-receipt-ref --json 2>ref.json`。在另一终端执行 `ec receipt-ref ref.json --wait 30000 --result --json` 即可等待该尝试。HTTP 客户端可以提交原调用正文到 `POST /api/call/receipt`，用 `X-EC-Receipt-Request` 传入本次请求的 UUID v4。受理后的响应采用两行 NDJSON，首行为带同一请求编号的引用，下一行为调用结果或含 `callError` 的终态错误。

等待已选回执时，若截止时仍无法连接回执库，SDK 会返回 503 并带上已知的回执 ID。能够持续核对在途状态、但操作尚未结束时，等待超时返回 408。离线读取遇到 SQLite 临时占锁时会让出事件循环，并继续核对最初选中的文件。

如需将选中的写入方记录补记到主库，可执行 `ec recover-receipt --reference ref.json --json`，或在 SDK 中调用 `recoverReceipt(reference)`。写入事务会再次核对原尝试。引用与当前记录不匹配时返回 412。Control MCP 的 `ec_get_receipt` 和可写端的 `ec_recover_task_receipt` 也接受 `reference`。

Studio 的「等待已有同键调用」也会显示已确认的原回执 ID。可以在调用完成前复制 ID、打开回执详情，或停止当前页面的等待。连接短暂中断时，页面会在原来的等待期限内按该回执继续读取。

与支持受理回执的守护进程连接时，「保存调用结果」也可在普通调用运行期间打开本次回执、复制 JSON 引用。当前标签页刷新后会按保存的身份读取原尝试，复制的引用可直接交给 `ec receipt-ref`。共享地址只含回执 ID。

确认加入后，Studio 会把回执 ID 写入当前页的地址片段。刷新页面或在同一已登录的 Studio 地址打开「复制回执链接」，即可直接查看原回执。结果正文需要在详情里点击「读取原调用结果」。

守护进程换端口后，从原状态目录运行 `ec serve studio --port 0 --receipt <回执ID>` 可在新会话中打开该回执。桌面应用启动参数为 `--receipt=<回执ID>`。已有守护进程的 SDK 客户端可以调用 `createStudioLaunchUrl(receiptId)` 生成一次性登录地址。

同时等候相同调用的客户端共享结果核对，各自拿到独立的返回值。`GET /api/health` 的 `callJoinLoad` 显示等候者、关联回执和只读 SQLite 连接的数量。

其他进程持有回执写锁时，预留和首次派发会在原有的三秒等待期限内重试，同时继续处理健康检查和回执查询。预留前取消会撤出等待。派发前会重新核对原能力及协议设置，确认回执已进入派发状态后才访问目标服务。并行步骤共享同一次回执状态变更。

同一回执库的等待者共用写锁检查，解锁后分批重试各自的事务。`GET /api/health` 的 `receiptWriteLoad` 分别给出等候数据库打开、回执预留、派发及异步任务记录的数量。离线 CLI 冷启动遇到数据库独占锁时，也会等待原库。期限内解锁后，普通调用的回执可以跨客户端读取。持续占用至超时会返回存储错误，目标服务收到的调用次数为零。

普通调用因其他存储故障使用会话内回执时，返回 `receiptStorage: "session"`。同一 SDK 客户端可按 ID 读取。持久库恢复并接收这些记录后，新的客户端也能查询。带幂等键的离线调用仍需可用的持久库。

标准输入接收一个 UTF-8 JSON 对象，读到 EOF 后开始调用。输入上限为 8 MiB，经过守护进程时整个 HTTP 请求体也须在 8 MiB 内。Python SDK 自动通过标准输入传参。

`jsonl` 驱动发送一条请求，读取到匹配的完成记录为止。只在标准输入关闭后才开始处理的程序，可以在绑定中设置 `"closeStdinAfterRequest": true`。完成记录和 WebSocket 回复都支持用空 JSON Pointer `""` 匹配完整对象。

若写操作发出后报错，或执行进程退出时尚未记录结果，回执状态为 `unknown`。先用 `ec receipt <receiptId> --json` 查询并核对目标软件里的实际结果。通过 HTTP 的 `POST /api/call` 重试时，可带上原幂等键、相同参数以及 `retryOf`（已核对的回执 ID）。同一笔回执最多产生一次后续调用。即使这次重试也丢失响应，再次发送相同请求仍会定位到当时的后续回执。已完成且缓存可用时返回原结果。

CLI 可在原 `ec call-once` 命令上加 `--retry-of <已核对的回执ID>`，Control MCP 的 `ec_call_capability` 接受同一个 `retryOf` 字段。遇到已有尝试时，CLI 的 `--json`、HTTP 错误体和 MCP 的 `structuredContent` 会提供对应的 `receiptId`。原有的 `--force-retry-unknown` 可用于首次重试。若重试本身又成为 `unknown`，后续授权需指定新的回执 ID。回执详情中的 `retryOf` 和 `retriedBy` 可向前、向后查询每次调用及其任务编号。升级前未记录的关联不会倒推。

调用结果中的 `receiptId` 和 `receiptState` 可以直接定位已记录的执行状态。普通 CLI 调用报错时也会打印回执编号和状态。主库短时被占用时，守护进程会继续响应其他请求并等待提交。仍无法确认主库写入时，调用方会收到带回执 ID 的 503 错误。执行进程保留已收到的结果，存储恢复后补记原状态、错误、耗时和完成时间。单个结果最多缓存 512 KiB，等待补记的结果正文在内存中合计最多保留 8 MiB。超过内存预算的正文可从已写好的独立记录按需读回。缺少可用正文的成功回执仍会阻止重复执行。

首次创建持久回执时，写入方在 `receipts.sqlite.owners` 中持有独立的 SQLite 锁。主库被别的事务占用时，关闭写入方也能释放这把锁。其他进程据此识别已经停止的调用，即使同一 PID 仍然存在。旧回执继续按原有的 PID 信息判断。

主库写入失败时，执行进程还会尝试把已观察到的结果同步到自己的独立 SQLite 文件。执行进程随后退出或崩溃时，其他进程可按原回执、写入方和派发阶段核对这份记录。即使主库仍被占用，也可查询已确认的状态，并用同一幂等键重放已保存的成功结果。若两处存储都不可用，且执行进程在补记前退出，仍须核对目标软件。迁移有待恢复调用的状态目录时，应一并保留原回执库及其写入方目录。

查询结果带有 `outcomeSource: "writer-checkpoint"` 时，终态来自已退出进程保存的记录。可写进程启动时若主库仍被占用，会在后台分批补记，单条受阻的回执会留待重试。主库补记成功后，后续查询直接读取主库。独立记录写入中断且 SQLite 需要回滚时，只读查询会说明需要可写进程恢复。

迁移前可运行 `ec recover-receipt <回执ID> --json`，确认指定回执的终态已写入主库。HTTP 的 `POST /api/receipts/recover` 和可写 Control MCP 的 `ec_recover_task_receipt` 接受 `receiptId`。重复调用会返回主库已有的回执。仍在执行的调用返回冲突。执行进程已退出且缺少已提交的结果时，终态为 `unknown`。这项操作只维护回执存储。

Studio 的「任务回执」会标出来自原执行进程的结果，并刷新主库补记状态。需要立即确认时可点「补记到回执主库」。

等待可以早于回执创建。按键等待时，首次查到的回执 ID 会固定下来，即使随后发生显式重试，等待者仍会收到原调用的状态。成功读到终态时 CLI 退出码为 0，调用的实际结果见 `state`。等待超时或按 Ctrl+C 只结束观察。

异步 HTTP 任务进入轮询时，驱动会把服务返回的字符串或数字任务编号写入回执详情的 `jobs`，同时记录包、能力和流水线步骤。调用进程退出后，可以用这个编号向原服务核对结果。并行步骤失败时，返回值给出触发失败的步骤和同批已经完成的步骤。

提交响应和状态响应中的 `Retry-After` 可以延长下次查询前的等待时间。状态 GET 收到限流或暂时性服务错误时，可根据响应头直接安排重试，即使错误正文一直未传完。限流、服务端错误或连接中断最多连续重试两次，整个调用沿用原来的截止时间。

若服务用响应头返回查询地址，可在 HTTP 绑定的 `job` 中配置 `"statusUrlHeader": "Location"`，也支持 `Operation-Location` 等自定义头。相对地址基于最终提交响应的 URL 解析，查询地址须与该响应同源。任务编号可以来自 JSON 的 `handlePointer` 或专门的响应头，例如 `"handleHeader": "Operation-Id"`。回执保存配置的任务编号。

新回执详情的 `jobMonitors` 会列出已受理的 HTTP 任务、流水线步骤和已记录的远端状态。实际请求的地址和授权头在监视器描述中以带随机盐的摘要保存。再次读取前会核对重建的请求和原能力定义。对于响应头提供的地址，包作者可用 `job.resumeUrlTemplate` 描述相同的监视地址。

`POST /api/jobs/search` 和 `DaemonClient.listJobs` 可跨回执查找监视器，包括没有幂等键的调用。`state` 默认取 `open`，包含已受理、进行中及暂时无法确认的记录。`packageId`、`capabilityId` 匹配实际执行步骤，`handle` 按任务编号的文本精确匹配。每页按回执创建时间倒序返回，`nextCursor` 可带着原筛选条件继续查询。各页反映读取时已保存的状态。遇到无法校验的候选记录，页面在 `unreadable` 中返回对应 ID，CLI 保留可读取条目并用退出码 1 提示。

新建回执库会为这些查询建立索引。守护进程启动时发现已有任务历史缺少索引，会在独立线程中逐个补齐。旧格式、索引准备中以及服务离线时仍可查询原回执库。

新版 CLI 遇到仍在运行的旧版守护进程时，会先通过旧回执接口核对访问权限，并在同一次本地读取中匹配回执来源，再从磁盘返回目录页。此时 `source` 为 `local-receipts`。SDK 的 `fallback: false` 保留仅远程查询行为。

早期回执可能只留有服务返回的编号。用 `ec jobs --recorded-handles --handle T-17 --json`，或在 Studio 的「查找范围」选择「服务编号记录（含旧版）」，可找到编号、所属步骤和原回执。HTTP 提供 `POST /api/jobs/handles`，SDK 提供 `listJobHandles`，Control MCP 的 `ec_list_jobs` 接受 `recordedHandles: true`。编号视图包含各版本实际保存的编号，远端结果可凭原回执进一步核对。

回执里有损坏的任务记录时，Studio 详情会标明受影响的监视器或编号位置，同时展示可单独核实的部分。`ec receipt <回执ID> --available-jobs --json` 和 `ec_get_receipt` 的 `availableJobs` 选项提供相同视图。CLI 在 `jobEvidenceIssues` 非空时返回退出码 1。普通回执详情继续严格检查任务记录。

向 `POST /api/jobs/observe` 提交 `receiptId` 可查询单个任务，有多个监视器时还需提供 `monitorId`。已记录的终态优先返回。实际访问原服务仅使用核对通过的 GET，允许重定向的绑定在恢复查询时限于监视器的原始同源地址。`recordedOnly` 只读本地证据，`refresh` 主动查询服务，`waitMs` 按原轮询配置及服务的 Retry-After 等待，`save` 保存本次观测。动态地址或授权依赖的输入可通过 `context.args` 和 `context.statusUrl` 提供。观测单个远端步骤不会执行后续步骤，也不会改变原调用回执。升级前只有任务编号的回执仍可用来人工核对。

用 `ec observe-job <回执ID> [监视器ID] --json` 查远端任务，`--recorded-only` 可离线查证。`--wait 30000 --save` 等待并保留原任务的观测，`--refresh` 重新核对服务。需要补充原上下文时，`--context-json -` 从标准输入读取含 `args` 或 `statusUrl` 的 JSON 对象。等待期限或轮询次数耗尽、远端失败、服务不可达或保存失败时，CLI 退出码为 1。只读 Control MCP 可用 `ec_list_jobs` 查找任务，再用 `ec_observe_job` 查证。默认返回状态元数据，`includeOutput: true` 可读取结果，保存需要可写模式。

服务已返回而本地写入失败时，响应保留本次远端状态和所请求的输出，并给出 `saved: false`、`saveStatus` 和 `saveError`。已归档的结果正文损坏时，可用 `--refresh --save` 从原服务恢复与留存摘要一致的正文。远端后来给出不同结果时，本次响应会报告冲突，原终态证据仍可查。可离线读取的正文上限为 512 KiB，`outputAvailable` 标明正文是否已归档。

原回执位于会话内时，观测会标明 `receiptStorage: "session"`。显式保存失败后，同一客户端仍可查看已收到的结果。恢复存储后再次保存，会核对并归档会话里的原记录。收到 `saved: true` 后可从新的客户端读取。

同一守护进程会合并对同一监视器的并发 GET。每个等待者独立校验上下文并可单独取消，最后一个等待者离开时会中止正在进行的读取。服务给出的下一次查询时间会在等待期间生效，已保存的时间可跨重启使用。

原执行进程仍在轮询时，另一个终端可用 `ec observe-job <回执ID> --recorded-only --wait 30000 --json` 等待它写入终态。这种等待只读取本地回执，支持原状态查询使用 POST 的任务，也可在服务或注册表离线时使用。同一守护进程中，等待同一监视器的客户端共享状态读取，各自控制期限和取消。等待到期会返回最近读到的状态和 `waitExpired: true`。

普通 `--wait` 查询服务期间也会留意同一监视器的本地记录。其他进程先保存终态时，当前等待可直接返回这份回执结果，并释放自己占用的状态查询。显式 `--refresh` 继续以远端响应为准。后续查询会遵守等待期间其他进程已保存的更长重试间隔。

拿到正在执行的回执 ID 后即可开始等待。服务尚未受理任务时，等待先跟踪这张回执，再固定到选中的监视器。两个阶段共用同一个期限。在选定前已有多个监视器时需要指定 ID。受理前超时返回 408 及原回执 ID。首次读取遇到 SQLite 独占锁时，会在期限内重试。如果到期仍无法核实回执，会报告存储繁忙。

需要先拿到任务编号时，运行 `ec observe-job <回执ID> --until-accepted --wait 30000 --json`。监视器一经记录便返回其 ID、步骤和已有状态，之后可用该 ID 单独等待结果。HTTP 和 Control MCP 支持同样的 `until: "accepted"` 选项。

CLI 和 `DaemonClient` 的只读等待会固定首次确认的监视器 ID。守护进程重启或单次传输超时后，它们在原等待期限内重新连接。允许本地回退时也可从同一状态目录接着读取。仅远程模式到期仍无法重连时，会返回最后确认的观测及 `waitError`。尚未确认观测时会报告连接错误。

本地 `GET /api/health` 的 `jobWaitLoad` 显示当前守护进程的订阅数、已选监视器和等待受理的组数，以及观察 SQLite 提交的只读连接数。最后一个订阅离开后，相应的组和空闲连接会释放。

在 Studio 的「任务回执 → 异步任务」中，点击「查看远端任务」会先展示本地证据。「等待回执结果」跟踪原执行进程或其他观察者写入的结果。「核对远端状态」读取原服务，「等待并保存」可将本次远端观测写入回执。停止观测只结束当前等待。页面会区分远端结果和原调用状态。

`hub install` 和 `cdp-capture` 需要运行中的守护进程。模板安装不会覆盖同 ID 的连接包；可用 `--id` 安装另一个实例。新安装默认仅开放 CLI，其他协议可在 Studio 矩阵中分别启用。

`ec link` 的目标必须是已存在的项目目录。它生成 `.mcp.json`、`.cursor/mcp.json`、`.zed/settings.json` 和 `skills/<id>/SKILL.md`；合并保留无关配置，替换已有托管内容需显式加 `--overwrite`。

## Studio 拆解与导入实验室

- **ConnectHub** 提供十个模板：备忘录、访达、剪贴板与通知、Safari 标签页、Git 基础操作、SQLite 浏览器、Obsidian 笔记库、Blender、LibreOffice 和 Chrome 标签页。按模板填写 Git 仓库目录、SQLite 文件路径或 Obsidian 笔记库目录；macOS 模板的调用仍受系统权限约束。
- **四级探测记录**在 L1 展示签名权限、XPC 声明、App Groups、SQLite 表结构和 Plist 键类型；在 L2 展示桥接方法、参数和关联的 IPC 签名；在 L4 展示 Objective-C 类、Selector、导出符号、嵌入式辅助程序和静态自动化线索。AX 值访问受系统权限限制，密码等安全字段不会被读取或写入。
- **CDP 实时流量预览**仅连接单一环回开发页面，按方法聚合同源 HTTP 路由，把数字和 UUID 路径参数归纳为 `{{id}}` 等占位符。预览不返回认证头、查询参数或请求与响应正文，不回放请求，也不生成或注册可执行连接包。

导出目录包含 ConnectIR、已打包的 JavaScript 运行时和所选协议的入口。进入目录后，可直接运行 `node scripts/invoke.mjs --check` 校验文件。CLI、MCP、ACP 和 OpenAPI 的入口分别为 `bin/cli.mjs`、`src/mcp-server.mjs`、`src/acp-agent.mjs` 和 `src/openapi-server.mjs`，例如 `node src/openapi-server.mjs --port 43902`。目标应用及绑定引用的外部程序仍需在运行机器上可用。需要原生探针的包可携带导出环境提供的探针。独立执行走本地驱动，守护进程的审批策略仅适用于经过守护进程的调用。共享前请检查 IR 中的本地路径和环境值。

导出器先暂存并校验完整工具包。宿主提供排他重命名时，新目录通过一次重命名发布。没有相应本机程序或文件系统支持时，会先独占创建目标目录，再按原地发布流程写入，主 IR 最后就位。并发出现的目标目录会保留。已有空目录保留原有权限和目录身份，正在该目录工作的终端也能看到文件。发布到已有目录时，主 IR 最后就位。进程中断后可用相同内容重试，导出器会核对已经写入的文件。意外退出可能留下独立的临时目录，正在恢复的发布使用 `.ec-toolkit-pending`。

若原输入已移动或发生变化，可用 `ec recover-toolkit <目录> --json` 从暂存文件完成上次发布。恢复遇到外部新增或改动的文件时，会保留文件并报告冲突位置。

将工具包带到另一台机器后，用 `ec import-toolkit ./kit --json` 查看 `added` 和 `reused`。用 `ec import-toolkit ./kit --apply --if-catalog <beforeRevision> --if-toolkit <toolkitRevision>` 应用所预览的版本。导入会核对完整清单和跨包依赖，只注册连接定义。执行时仍需该机器能访问绑定的本地软件或服务。同名定义不同或已隔离时，整组导入停止。提交成功但应答丢失时，原命令可重试并识别已注册的相同定义。

HTTP 的 `POST /api/toolkits/import` 和 Control MCP 的 `ec_import_toolkit` 接受 `sourceDir`、`apply` 和两个可选条件 `expectedCatalogRevision`、`expectedToolkitRevision`。默认预览，Control MCP 只读模式支持预览。导入的定义保存在状态目录的 `packages/.ec-imports.sqlite`，原有单包 JSON 文件仍可直接编辑。迁移整个注册表时应包含隐藏文件。

在 Studio 的「我的连接」选择「导入工具包」，选取目录后点「校验并预览」。确认新增列表后再导入。预览后来源或注册表发生变化时，可以在同一窗口重新预览。

成功导入会返回本地安装编号 `installationId`。重试同一个已完整安装的工具包会得到原编号。记录随连接定义在同一个事务中提交，包含包标识和摘要。迁移注册表时请一并保留安装记录所在的 SQLite 文件。

用 `ec verify-installation <安装编号> --json` 检查回执中的成员和包归属。新回执通过独立摘要核对引入和复用关系，早期回执会标明 `legacy-membership`。成员有差异时命令退出码为 1。若能从修改前的记录完整还原，结果为 `repairable`，并列出将恢复、更正或移除的成员。加 `--repair --if-plan <planRevision>` 可在一个事务内修复。证据不足时返回 `unrecoverable` 并保留现场。修复只写入活动安装的回执元数据。

若本地成员行和修改前的记录同时缺失，可运行 `ec verify-installation <安装编号> --source ./原版工具包 --json`。清单版本、主包和整组定义均须与原安装匹配。只有整组归属也能通过原回执摘要时，才会生成额外的修复项。确认时沿用同一目录并加 `--repair --if-plan <planRevision>`。新生成的同名工具包会按其自己的清单版本处理，旧格式回执缺少原始归属证据时会保留现场。

连接后来被编辑或同名重建时，还可核对直接上一版的复用记录、原回执的新增数量，以及该定义唯一的历史引入记录。若有多份同内容的历史安装且无法区分其归属，校验会说明证据不足。

安装记录完整时，用 `ec backup-installation <安装编号> --out ./回执备份 --json` 保存成员归属。返回的 `filePath` 是独立的 JSON Lines 文件，含安装编号、成员标识、定义摘要、原始归属和校验摘要。可以把它单独归档。重复导出会复用内容一致的文件，同名文件内容不同时会另选文件名。整库迁移仍需备份注册表和连接定义。

若多个历史安装曾引入相同定义，可用 `ec verify-installation <安装编号> --backup ./已归档回执.jsonl --json` 找回确切归属，也可同时提供 `--source`。归档必须匹配本地安装记录保留的原始摘要。确认后用相同参数加 `--repair --if-plan <planRevision>` 提交。成员归属备份不能重建已丢失的安装主记录，也不能为缺少独立归属摘要的旧格式回执补证。

HTTP 的 `POST /api/toolkits/backup-membership` 和 Control MCP 的 `ec_backup_toolkit_installation` 接受 `installationId` 和 `outDir`。校验入口 `POST /api/toolkits/verify-installation` 和 `ec_verify_toolkit_installation` 接受 `installationId`、可选的 `sourceDir`、`backupFile`、`repair` 和 `expectedPlanRevision`。只读 Control MCP 可检查备份并预览修复，写入备份和提交修复需要可写模式。

Studio 的「工具包安装记录」可直接「校验成员记录」。成员与归属摘要校验通过后，点「保存成员备份」选择目录，保存结果中可复制文件路径。如果另一份安装的回执阻碍操作，选择「检查受影响的回执」会打开对应安装。本地证据不足时可选择原版目录、之前保存的成员备份文件，或同时校验两者。核对差异后点击「按预览修复回执」，再返回原操作重新预览。

修复计划绑定这份安装自己的成员版本。同一差异修好后再次发生，需要重新预览。其他安装的独立改动可以继续进行。

成功修复会在同一事务中保存操作记录。`ec repair-receipt <安装编号> --json` 读取最近一次结果，在安装编号后加计划摘要可查询指定修复。记录包含提交时间、成员数量变化、具体修复项和上一笔计划摘要。应答丢失或原目录已移走时，原命令带 `--repair --if-plan` 重试会核对已提交的结果与当前状态。如果又出现损坏，旧计划返回 412，历史结果仍可独立查询。HTTP 对应 `GET /api/toolkits/installations/<id>/repair-receipt?planRevision=<摘要>`，只读 Control MCP 可使用 `ec_get_installation_repair`。

在 Studio 的成员校验页面点击「修复记录」可查看提交时的成员数、修复项和摘要，并沿「上一笔修复」回查。

按计划摘要查询历史时，会从当前记录沿摘要链核对到所查位置。能确认记录不存在时返回 404，历史中途缺失或摘要不一致时返回 503。仍能从当前记录独立核对的较新结果可照常读取。

恢复的状态库如果缺少记录成员改写的 SQLite 触发器，或触发器定义有变化，撤回和升级会重新核对可能受影响的活动安装。下一次成功写入工具包变更时会在事务内恢复这些触发器。新格式回执能独立证明当前成员完全正确时，修复预览也会明确列出只需清除的失效差异标记。

可用 `ec toolkit-installations --json` 找回当前安装编号，加 `--history` 可查历史。运行 `ec uninstall-toolkit <安装编号> --json` 会列出拟撤回的连接、需要保留的连接及原因，即使原工具包目录已移走也可使用。核对后，加 `--apply --if-plan <planRevision>` 一次提交。原有连接、后来编辑或同名重建的连接，以及其他安装和工作流需要的依赖会保留。最后一个安装撤回时可以一并移除由工具包引入且无人使用的依赖。重复撤回同一编号会返回当时的结果。

HTTP 提供 `GET /api/toolkits/installations` 和 `POST /api/toolkits/uninstall`。Control MCP 对应 `ec_list_toolkit_installations` 和 `ec_uninstall_toolkit`，只读模式可以查询和预览。撤回接受 `installationId`、`apply` 和可选的 `expectedPlanRevision`。早期版本导入的包缺少安装回执，继续使用原有的单包管理方式。

在 Studio 的「我的连接」打开「工具包安装记录」，选中安装后可预览移除项和保留原因，再确认撤回。勾选「包含历史记录」可查询已提交的撤回结果。

安装记录较多时，可用 `ec toolkit-installations --history --limit 30 --json` 分页读取。响应包含 `items`，有下一页时会提供 `nextCursor`。使用相同的历史筛选和 `--cursor <nextCursor>` 继续。已知安装编号时直接运行 `ec toolkit-installations <安装编号> --json`。HTTP 和 Control MCP 同样支持按编号查询与分页。

用 `ec upgrade-toolkit <旧安装编号> ./新版工具包 --json` 预览同一主包的版本变更。结果列出新增、更新、复用和移除的包，以及更新包的能力和协议差异。核对后，加 `--apply --if-plan <planRevision> --if-toolkit <toolkitRevision>` 在一个事务内升级。手工修改或共享的定义出现冲突时整组停止。新版本可以修改独占包中的能力，已登记的外部工作流仍依赖的能力会受到保护。

成功升级会返回新安装编号。源目录移走或响应丢失后，用 `ec upgrade-toolkit <旧安装编号> --json` 取回已提交的升级结果。HTTP 的 `POST /api/toolkits/upgrade` 和 Control MCP 的 `ec_upgrade_toolkit` 接受 `installationId`、`sourceDir`、`apply` 及两个版本条件，省略 `sourceDir` 可读取回执。

在 Studio 的「工具包安装记录」选中当前安装，点击「升级工具包」并选择新版目录。预览会显示能力、协议和依赖变更。确认后可直接查看新版安装，或在旧安装的历史记录中查阅升级结果。

升级时加 `--keep-previous`，可将上一版的完整连接定义保存在当前用户的本地状态库中。预览和确认都使用该选项。默认只记录安装成员和摘要。相同内容在多个还原点之间共享，安装被替换或撤回后会释放它持有的定义。运行 `ec rollback-point <当前安装编号> --json` 可查看上一版编号、包数量和保留字节数，加 `--discard` 可提前释放本次保留的定义。

`ec rollback-toolkit <当前安装编号> --json` 预览回退到直接上一版。可以使用本地还原点、注册表中仍与上一版完全相符的定义，或在命令末尾提供原版工具包目录。目录中的清单和整组定义必须与上一版记录匹配。核对后加 `--apply --if-plan <planRevision> --if-toolkit <toolkitRevision>`。发生版本切换时会产生新的安装编号，保留后续工作流和共享依赖。若还需要恢复这次切换前的版本，回退时也可加 `--keep-previous`。

HTTP 入口为 `POST /api/toolkits/rollback` 以及 `GET`、`DELETE /api/toolkits/installations/<id>/rollback-point`。Control MCP 对应 `ec_rollback_toolkit` 和 `ec_toolkit_rollback_point`，只读模式支持查询与预览。回退的作用范围是本地连接注册表，外部软件的执行结果以其自身记录为准。

Studio 的升级预览可勾选「保留当前版定义以便离线回退」。在新安装的记录中打开「回退上一版」，核对上一版安装编号、连接变更和保留原因后再确认。此处也可释放本地还原点。状态查询显示存储元数据，实际回退时会校验历史成员和定义内容。

用相同内容重试中断的原地导出时，会直接校验并复用先前的暂存文件。若工具包已完整发布，再次执行 `recover-toolkit` 会重新校验并返回 `alreadyPublished: true`。

要保留冲突现场，可以运行 `ec recover-toolkit <原目录> --to <另一个目录> --json`。该命令从通过校验的暂存文件或已发布工具包生成独立副本，仅复制清单列出的内容。新位置也会经过完整性校验。

默认情况下，副本中的 MCP、ACP 配置会把本包的标准启动脚本指向新目录，并更新对应的清单摘要。自定义命令和其他服务器条目保留。需要按原字节归档时，加 `--exact` 保留原配置和清单。

Control MCP 的 `ec_recover_toolkit` 和本地守护进程的 `POST /api/toolkits/recover` 接受 `sourceDir`、可选的 `outDir` 和 `exact`。恢复可以使用目录中的数据独立完成，源连接包可以已经从注册表移除。只读 Control MCP 不能调用此写入工具。

连接包文件暂时无法读取时，守护进程仍提供回执查询和工具包恢复。Control MCP 暂停发布依赖注册表的动态工具，概览会标记 `registryObservation.state: "unavailable"`，包数量返回 `null`。重新取得完整快照后恢复工具发现。

需要单独取消 HTTP 导出或恢复时，可先用 `POST /api/toolkits/operations` 取得一次性 ID，随后通过 `X-EC-Toolkit-Operation` 请求头传入。用相同授权方式发送 `DELETE /api/toolkits/operations/<id>` 会取消预约或通知正在运行的任务。尚未开始的预约 60 秒后失效。

原地发布保留独立的暂存原件。进程中断后，编辑目标目录中已经出现的文件，仍可用 `--to` 从原件恢复到其他位置。旧版暂存数据按原格式读取，已损坏的源文件会报告校验失败。

生成、恢复和校验工具包时可以按 Ctrl+C。通过守护进程导出时，断开请求也会通知导出任务停止。发布前取消会清理本次私有暂存目录；原地发布已经开始时，保留可供 `recover-toolkit` 使用的现场。

若发布已经成功，进程只在清理暂存文件时退出，再次执行 `recover-toolkit` 会核对目录身份和文件摘要后继续清理。额外添加的文件和内容发生变化的暂存文件会保留，并在 `cleanupWarning` 中给出位置。

`ec check-package <目录> --json` 会核对清单中的文件摘要与权限、已启用协议的入口，以及跨包流水线的依赖。检查期间文件发生变动时会返回错误，等待复制或编辑结束后可再次校验。

移动工具包后，可在新目录执行 `node scripts/invoke.mjs --client-config mcp` 或 `--client-config acp`，得到可直接交给宿主的配置。已安装 EverythingConnect 的机器也可用 `ec toolkit-config <目录> --protocol mcp`。输出使用当前工具包的绝对路径和当前 Node 运行时。

## Studio 精修与审计

在「任务回执 → 异步任务」中，可以从全部调用的本地记录按任务状态、服务任务编号或执行步骤查找。打开一项即可核对结果或查看原调用回执，返回后保留筛选条件和页码。

在回执详情中点击「读取原调用结果」可查看并复制已留存的完整结果。正在执行的调用可以等待 30 秒，停止等待只会关闭当前读取。

- 在 **我的连接 → 恢复工具包** 可以原地继续发布、恢复到其他目录或按原字节归档。恢复入口在注册表为空时也可使用。导出或恢复进行中可取消操作，结果会显示目标目录、文件清单及任何待处理的暂存文件。
- 在 **在线试调与审批 → 任务回执** 可以按状态筛选或按 ID 查询。详情显示幂等键、执行结果、异步任务编号，可沿「上一次尝试」「下一次尝试」回查。已受理或已派发的回执会自动刷新。在调试表单的 **幂等调用** 中输入原键，点「按键查回执」。核对原操作的结果后，可点「用此回执准备重试」，检查表单参数，再点「按此回执重试」。重复提交同一张已核对的回执会定位到原来的后续尝试。
- 在连接包卡片打开 **精修 IR**，切换 JSON / YAML、编辑能力或添加流水线，再点 **校验并热更新**。更新保留包 ID、刷新在线 MCP 和 OpenAPI 接口，并撤销受变更影响的待审批调用。
- Control MCP 的 `ec_get_package` 可传 `includeRevision: true` 取得连接包和版本摘要。`ec_register_package`、`ec_toggle_protocols`、`ec_remove_package` 接受 `expectedRevision`，在同一个注册表写入锁内核对版本。版本冲突时请重新读取并核对修改。
- 注册表刷新会核对读取前后的文件版本。如果目录持续变化或文件暂时无法读取，保留上一份完整快照并报告服务暂不可用。能够读取且确认格式错误的文件才进入内容隔离流程。
- 补齐流水线依赖时，本次写入和因此恢复的连接包会一起对调用者可见。未变化的文件可以复用解析结果，依赖和协议暴露仍按完整的候选目录校验。
- 目录同步返回 `unchanged`、`delta` 或 `full`。增量中的 `packages` 是要添加或替换的完整定义，`removed` 列出要移除的 ID。目录摘要由内容决定，重启后仍可识别相同内容。服务保留有限的近期变更记录，超出窗口时自动返回完整快照。
- `GET /api/health` 的 `registryObservation` 显示注册表读取状态及最近一次完整快照的时间。守护进程会重试失败的读取，并周期性核对文件版本。出现读取故障时，新调用须先重新确认注册表。
- 多个窗口同时编辑时，Studio 会核对草稿的基础版本。遇到冲突，点 **保留草稿并载入最新版本**，可在同一窗口查看原稿、合并修改再保存。若连接包已被移除，编辑器仍可复制草稿。
- 向导和 **我的连接** 中的协议开关都按点击时显示的版本提交。另一位写入方先保存时，Studio 会重新读取设置并提示核对。注册表暂不可读时，状态菜单显示最近完整快照的信息，**恢复工具包** 仍可使用。
- **联邦流水线**的每一步可以调用当前包或另一已注册包中的能力。Studio 按目标能力计算最低安全等级；IR 中通过步骤的 `packageId` 指定外部包，省略时使用当前包。注册表拒绝缺失依赖、跨包循环及安全等级不足的变更，也不允许删除仍被引用的包。下游能力变更会撤销受影响的高危审批；独立导出会把传递依赖一并写入 `bundled-packages.json`。
- 用 **全部体检** 或 **证据体检** 检查漂移并展开每项能力的诊断。用 **项目宿主配置** 选择目录和目标，预览生成内容后再写入；计划有变动时须重新预览。
- 用 **契约预演** 或 **全部契约预演** 查看确定性示例输入、驱动预演和错误。默认不执行目标；打开 **实跑只读** 后，对符合条件的只读能力验证真实输出，写入、自定义脚本及非 `AXReadValue` 的 AX 操作不会执行。只对信任的连接包开启实跑；能力的只读声明不能替代目标软件自身的权限。
- 调用审计以 SQLite WAL 写入状态目录的 `audit.sqlite`，默认保留最近 1000 条已完成、已拦截或失败记录，守护进程重启后仍可查询。记录含调用参数和证据，按本地敏感数据处理。Studio 支持协议、状态筛选，API `GET /api/audit` 还支持 `packageId` 和 `limit`。待审批请求不跨重启保留。
- 守护进程会把任务回执和审计记录关联起来。主审计库暂时无法写入时，可将原条目同步到私有目录 `audit.sqlite.pending` 中对应这份历史的独立数据库。结果中的 `auditId` 标识原审计，`auditSource: "writer-checkpoint"` 表示这次读取或应答确认了独立记录。后台按原顺序补记到主库，重复恢复同一条不会新增记录。迁移尚有待补记条目的状态目录时，一并保留审计主库、独立目录及 SQLite 日志文件。
- 清理独立记录前，守护进程会重新核对主库中的原文或已提交的保留边界。同一编号在两处内容冲突时会保留原始证据，查询会报告冲突。
- 两处审计存储同时拒写时，调用方会收到 503 及已经确认的任务回执状态。仍在会话内保留的条目标为 `session`，可写进程会重试并在正常关闭前再次补记。若独立记录提交前进程被终止，完整审计可能无法找回。审计补记和完成通知的订阅者故障会体现在 `GET /api/audit` 的 `notificationIssue` 中。
- 新写入的主库审计会同时保存原始归属、摘要和正文校验值。按原审计 ID、原回执或错误归属读取错配记录时会报告 503，其他完整记录仍可单独查询。历史格式的记录继续按原格式读取，正常淘汰时同步移除对应校验记录。
- `ec audit --receipt <回执ID> --json` 列出关联的审计元数据，`ec audit <审计ID> --json` 返回含参数和证据的单条记录。守护进程退出后，CLI 仍可只读查询主库和已提交的独立记录。HTTP 使用 `GET /api/audit?receiptId=<回执ID>` 或 `auditId` 查询。只读 Control MCP 的 `ec_get_call_audit` 按已知审计或回执 ID 返回状态、时间和证据数量。
- 没有运行守护进程时，独立 CLI 默认只在当前进程保留审计。给 `ec call`、`ec call-once` 或可写的 `ec mcp` 加上 `--persist-local-audit`，可将新执行调用的审计保存在状态目录，包含输入参数。SDK 对应构造选项 `persistLocalAudit: true`。从其他进程可按回执查摘要，再按审计 ID 读详情。重放已有幂等回执时沿用原审计 ID；后来打开选项不会补写历史。只读 MCP 查询沿用已有记录。
- 审计列表使用 `GET /api/audit/summary`，响应仅含调用和待审批项的元数据。SDK 的 `getAuditOverview(filter)` 默认要求服务端提供摘要。CLI 连接旧守护进程时继续使用原接口并在本地提取摘要。
- `ec audit-storage --json` 可查询审计主库及其独立检查点的文件大小、WAL 大小和可复用页字节数。守护进程在线时使用其已打开的主库，退出后可从状态目录只读查询。SDK 使用 `getAuditStorage()`，HTTP 使用 `GET /api/audit/storage`。文件长度按读取时采样，`reusableBytes` 表示 SQLite 当前可以复用的整页。
- 新建审计库采用增量空间回收。空闲页达到 1 MiB 且占库页数至少四分之一时，写入端分批回收，每次最多处理约 256 KiB。现有库沿用已有的 SQLite 模式。持有较早读取快照的连接可能延迟数据库文件实际缩小。
- 守护进程会在后台将待归并的 WAL 写回原审计文件。长时间读取的快照可继续使用，读取结束后会重试。主库和独立检查点分别处理。
- 手动回收可用 `ec audit-storage --compact primary --json` 或 `--compact checkpoint`。命令返回所选数据库回收前后的实测大小。写入或 WAL 归并遇到占用、摘要与原始记录校验不符时会以非零退出。旧库首次开启增量模式时会执行一次完整 `VACUUM`，需预留临时空间。SDK 使用 `compactAuditStorage("primary" | "checkpoint")`。[SQLite VACUUM 文档](https://www.sqlite.org/lang_vacuum.html)
- 如检查结果含有 `storeId`，可用 `ec audit-storage --compact primary --if-store <storeId>` 限定本次维护。状态目录切换到另一份历史时会返回 412。SDK 的条件写法为 `compactAuditStorage({ database: "primary", ifStoreId })`。
- 选中列表项后，`ec audit <审计ID> --if-revision <entryRevision> --json` 可读取当时看到的那份审计。SDK 的 `getAuditEntry({ auditId, receiptId, entryRevision })` 和 HTTP 的 `POST /api/audit/detail` 支持相同条件。版本已变化时返回 412，补记到主库时保持同一观察版本。
- 在 Studio 的「任务回执」里点「查看调用审计」，可核对同一次调用的参数、证据和审计保存位置。审计流的「查看关联回执」可回到原任务。已派发写操作的外部结果无法确认时，审计详情会提示核对目标软件。
- Studio 的审计流先加载摘要。展开一条记录时才读取该版本的参数、结果说明和证据，收起时释放正文。待审批操作按自己的审计 ID 单独读取参数，核对成功后方可批准。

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

自托管 MCP 提供 13 个工具：`deconstruct_app`、`inspect_app_entitlements`、`disassemble_binary_symbol`、`inspect_sqlite_schema`、`inspect_plist_schema`、`capture_and_synthesize_cdp`、`list_running_apps`、`list_asar_files`、`read_asar_file`、`dump_ax_tree`、`validate_and_save_ir`、`verify_package_health` 和 `verify_package_contracts`。最后一项只做确定性预演，不开放实跑。

## SQLite、ConnectHub 与 MCP 资源

- `sqlite` 绑定使用 Node.js 24.10+ 的 `node:sqlite`，默认以只读模式打开数据库。SQL 必须是固定的单条语句；`?` 按 `params` 中的输入名绑定，`:name` 直接绑定同名输入。独立导出的连接包同样支持 SQLite，无需安装数据库驱动。
- `deconstructTarget({ appPath, sqlitePaths })` 仅检查明确给出的数据库，并为普通表生成分页 `list_*` 及基于主键的 `get_*` 能力。自托管工具 `inspect_sqlite_schema` 只返回表和列定义，不返回数据行。
- `plist` 驱动支持 `read`、`get`、`set` 和 `delete`；拆解生成的绑定只读，结构探测不会返回配置值。手写 IR 必须显式设置 `mode: "read-write"` 并标注相应安全级别才能写入。
- `@everything-connect/transpilers` 提供 `listHubTemplates()`、`getHubTemplate(id)` 和 `materializeHubTemplate(id, overrides)`。例如 `materializeHubTemplate("sqlite-explorer", { dbPath })`；`git-essentials` 接受 `cwd`。macOS 应用操作仍受系统自动化权限约束。
- `obsidian-vault` 直接操作 Markdown，无需启动 Obsidian。仅传入笔记库内的相对路径，不能使用遍历路径或链接；`upsert_note` 接收 `path`、`content` 和可选的 `mode: "append"`，默认覆盖。使用自己控制的笔记库目录。`blender-headless` 和 `libreoffice-headless` 默认使用 `/Applications` 下的应用，可通过 `blenderPath` / `sofficePath` 覆盖。Blender 检查不接收用户脚本，LibreOffice 每次转换使用独立的临时配置目录。
- MCP 网关为启用了 MCP 的连接包提供 `econnect://packages/<id>/{ir,skill,evidence}` 以及 `use-<id>` 提示。IR 资源可包含本地路径和配置值，只向受信任的客户端开放。

`inspect_app_entitlements` 与 `disassemble_binary_symbol` 检查读取范围内的签名权限与指定导出符号。反汇编地址是 Mach-O 文件中的静态虚拟地址，不是进程地址。`capture_and_synthesize_cdp` 默认禁用；宿主可通过 `EC_DECONSTRUCT_CDP_PORT` 指定开发端口，多页面时用 `EC_DECONSTRUCT_CDP_TARGET_ID` 选择页面。文件页面可用 `EC_DECONSTRUCT_CDP_ORIGIN` 指定环回 HTTP(S) 源。工具只保留流量结构，不返回认证头或报文值，生成的 IR 默认不启用任何协议。

## 能力编排、漂移检查与工作区配置

- `pipeline` 支持 1–32 步，默认按声明顺序执行。`parallel: true` 允许无依赖的只读步骤同时运行，写操作会等待前面的步骤结束。每步的参数和 `when` 条件可以引用排在它前面的步骤，例如 `{"path":"steps.lookup.output.count","gt":0}`。跳过的步骤记入 `skippedSteps`。默认的 `lastOutput` 来自声明顺序中最后一个产生结果的步骤。设置 `outputTemplate` 可以指定最终结果，例如 `{"title":"{{steps.lookup.output.title}}"}`，结果同时出现在 `projected` 和 `lastOutput`。独立导出会捆绑跨包依赖 IR，运行时需要目标软件和本机数据。
- 用 `{{input.id}}` 引用输入，用 `{{steps.lookup.output.0.title}}` 引用已完成步骤的数据。整段占位符保留原始 JSON 类型；省略 `argsTemplate` 时传入空对象。预演用 `EC_PREVIEW(...)` 标记未产生的输出；失败后停止后续步骤，不回滚已发生的外部改动。
- `verifyPackageHealth(pkg, { cwd, packages })` 检查本机绑定和可验证的证据坐标，`packages` 可提供跨包依赖。绑定不可用会标为 `broken`，证据漂移或无可静态检查的坐标会标为 `degraded`。自托管 MCP 工具 `verify_package_health` 接收 `ir` 和可选的 `cwd`，仍受配置的读取范围限制。健康不代表目标服务已启动或能力已实际执行。
- Electron 探测最多读取资源目录中的八个 ASAR 文件，并检查解包的 `Resources/app`。L4 的辅助程序和静态自动化标志只来自文件，不能证明目标程序实际支持这些标志。
- `planHostProjectLinks(packages, { targetDir, targets, cliCommand, ... })` 预览现有工作区的 MCP、Cursor、Zed 和技能文件，不创建目录。将同一计划对象传入 `applyHostProjectLinks(plan)` 后才会写入。JSON 合并保留无关项；覆盖已有内容须显式传入 `{ overwrite: true }`。计划过期或目标经过符号链接时拒绝写入。提供 `mcpHttpUrl` 时，MCP 项连接到该共享端点，不会新建服务或替用户注册连接包。

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源；界面字体授权说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [`licenses/`](licenses/)。
