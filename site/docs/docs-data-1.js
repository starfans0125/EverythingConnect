// EverythingConnect v0.5.9 Technical Manual — Chapters 01–05 (Bilingual ZH / EN)
window.EC_DOCS_PART_1 = [
  {
    slug: 'overview',
    num: '01',
    group: 'start',
    titleZh: '手册导览与系统架构',
    titleEn: 'Manual Index & Architecture',
    summaryZh: 'EverythingConnect v0.5.9 的核心设计原则、零 LLM 确定性数据流、Monorepo 模块职责以及按任务划分的章节导航。',
    summaryEn: 'Core principles, zero-LLM deterministic pipeline, monorepo package boundaries, and task-oriented navigation for EverythingConnect v0.5.9.',
    bodyZh: `
      <div class="doc-index-grid">
        <a class="doc-index-card" href="?doc=quickstart" data-doc-jump="quickstart">
          <span class="idx-num">02 · QUICKSTART</span>
          <strong>安装、启动与源码构建</strong>
          <span>macOS、Windows、Linux 发布包，内置 CLI、源码构建和浏览器 Studio。</span>
        </a>
        <a class="doc-index-card" href="?doc=connectir" data-doc-jump="connectir">
          <span class="idx-num">03 · CONNECTIR 1.0</span>
          <strong>ConnectIR 规范与安全分级</strong>
          <span>JSON/YAML 结构、三级安全等级、安全模板展开、乐观锁与目录增量同步。</span>
        </a>
        <a class="doc-index-card" href="?doc=cli" data-doc-jump="cli">
          <span class="idx-num">04 · CLI REFERENCE</span>
          <strong>ec 命令行参考</strong>
          <span>常用子命令、标准输入 8 MiB 传参、退出码约定与 Shell 自动补全。</span>
        </a>
        <a class="doc-index-card" href="?doc=drivers" data-doc-jump="drivers">
          <span class="idx-num">05 · 15 DRIVERS</span>
          <strong>15 类底层驱动与联邦流水线</strong>
          <span>exec / http 异步轮询 / sqlite / plist / os-ax / jsonl / 1–32 步 DAG 流水线。</span>
        </a>
        <a class="doc-index-card" href="?doc=deconstructor" data-doc-jump="deconstructor">
          <span class="idx-num">06 · L1 → L4</span>
          <strong>四层反构建与自托管 MCP（13 工具）</strong>
          <span>Bundle/sdef、Electron ASAR AST、CDP 脱敏、Swift AX 探针与 Mach-O 线索。</span>
        </a>
        <a class="doc-index-card" href="?doc=gateways" data-doc-jump="gateways">
          <span class="idx-num">07 · GATEWAYS & HUB</span>
          <strong>四协议网关、宿主装配与 ConnectHub</strong>
          <span>MCP 资源与提示、ACP 斜杠指令、OpenAPI 网关、ec link 与 10 套官方配方。</span>
        </a>
        <a class="doc-index-card" href="?doc=receipts" data-doc-jump="receipts">
          <span class="idx-num">08 · DURABILITY</span>
          <strong>持久回执、幂等键与 SQLite 审计</strong>
          <span>call-once、WAL + fullfsync、owners 独立锁、unknown 核对与 503 后台补记。</span>
        </a>
        <a class="doc-index-card" href="?doc=toolkits" data-doc-jump="toolkits">
          <span class="idx-num">09 · TOOLKITS</span>
          <strong>独立工具包导出、升级、还原点与回退</strong>
          <span>原子发布、recover-toolkit、跨机导入、--keep-previous 还原点与事务回退。</span>
        </a>
        <a class="doc-index-card" href="?doc=studio-security" data-doc-jump="studio-security">
          <span class="idx-num">10 · 操作指南</span>
          <strong>Studio 工作区</strong>
          <span>新版总览、连接详情、能力试调、审批与审计。</span>
        </a>
      </div>

      <h2 id="zero-llm-principle">核心原则：零 LLM 确定性协议转换</h2>
      <p>EverythingConnect 将本机软件已公开或经审核接入的能力统一描述为 <strong>ConnectIR</strong>（JSON 或 YAML），编译和独立导出使用规范化的 2.0 表示。同一份连接包可同时通过 <code>CLI</code>、<code>MCP</code>、<code>ACP</code> 与 <code>OpenAPI</code> 四种协议暴露和调用。所有入口共用同一套 JSON Schema 参数校验、安全分级策略、幂等回执库、审计库与底层驱动。</p>
      <div class="doc-callout">
        <strong>关键架构约束</strong>
        能力发现、协议转换、<code>--dry-run</code> 契约预演、<code>ec verify</code> 与实际驱动执行<strong>全程不调用任何语言模型（0 LLM）</strong>，确保同一输入在相同本地环境下产生完全可预期的行为。
      </div>

      <h2 id="monorepo-layout">Monorepo 目录与职责边界</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>目录</th><th>核心职责</th></tr></thead>
        <tbody>
          <tr><td><code>packages/ir</code></td><td>ConnectIR Zod / Ajv Schema 定义、JSON/YAML 序列化、安全参数模板展开与版本迁移。</td></tr>
          <tr><td><code>packages/drivers</code></td><td>15 类底层驱动实现（进程、HTTP/异步任务、WS、MCP/ACP 客户端、SQLite、Plist、AppleScript/JXA、AX、CDP、JSONL、PTY、脚本、L4 挂钩与联邦流水线）。</td></tr>
          <tr><td><code>packages/transpilers</code></td><td>四协议导入器、MCP/ACP/OpenAPI 实时网关、OpenAPI 规范与 <code>SKILL.md</code> 生成、10 套 ConnectHub 模板及 <code>ec link</code> 宿主装配器。</td></tr>
          <tr><td><code>packages/deconstructor</code></td><td>L1–L4 应用分层探测、ASAR 内存只读检查、CDP 环回路由归纳、证据报告、草案生成与 13 工具自托管反构建 MCP。</td></tr>
          <tr><td><code>packages/codegen</code></td><td>生成可脱离本仓库运行的独立 CLI / MCP / ACP / OpenAPI 工具包，含原子暂存、SHA-256 清单与跨包依赖捆绑。</td></tr>
          <tr><td><code>packages/daemon</code></td><td>本地注册表与版本锁、执行审批队列、<code>receipts.sqlite</code> 与 <code>audit.sqlite</code>、契约验证、Control MCP、Studio 同源 HTTP/WS 与可选环回网关。</td></tr>
          <tr><td><code>apps/cli</code> / <code>apps/desktop</code></td><td><code>ec</code> 命令行入口与基于 Electron 的 Möbius 2.0 Studio 桌面端。</td></tr>
          <tr><td><code>native/macos-ax-probe</code></td><td>Swift 编写的 macOS 辅助功能（AX）原生探针，支持选择器读写并硬性阻断密码框访问。</td></tr>
        </tbody>
      </table></div>
    `,
    bodyEn: `
      <div class="doc-index-grid">
        <a class="doc-index-card" href="?doc=quickstart" data-doc-jump="quickstart">
          <span class="idx-num">02 · QUICKSTART</span>
          <strong>Install, Start & Build from Source</strong>
          <span>macOS, Windows, and Linux releases, the bundled CLI, source builds, and browser Studio.</span>
        </a>
        <a class="doc-index-card" href="?doc=connectir" data-doc-jump="connectir">
          <span class="idx-num">03 · CONNECTIR 1.0</span>
          <strong>ConnectIR Spec & Safety Classification</strong>
          <span>JSON/YAML schema, 3-tier safety ranks, safe template expansion, revisions & delta sync.</span>
        </a>
        <a class="doc-index-card" href="?doc=cli" data-doc-jump="cli">
          <span class="idx-num">04 · CLI REFERENCE</span>
          <strong>ec CLI Reference</strong>
          <span>Common subcommands, 8 MiB stdin JSON, exit codes & zsh/bash/fish completion.</span>
        </a>
        <a class="doc-index-card" href="?doc=drivers" data-doc-jump="drivers">
          <span class="idx-num">05 · 15 DRIVERS</span>
          <strong>15 Built-in Drivers & Federated Pipelines</strong>
          <span>exec, async HTTP jobs, node:sqlite, plist, os-ax, jsonl & 1–32 step DAG pipelines.</span>
        </a>
        <a class="doc-index-card" href="?doc=deconstructor" data-doc-jump="deconstructor">
          <span class="idx-num">06 · L1 → L4</span>
          <strong>4-Layer Deconstructor & 13-Tool MCP</strong>
          <span>Bundle/sdef, in-memory ASAR AST, sanitized CDP, Swift AX probe & Mach-O symbols.</span>
        </a>
        <a class="doc-index-card" href="?doc=gateways" data-doc-jump="gateways">
          <span class="idx-num">07 · GATEWAYS & HUB</span>
          <strong>4 Gateways, Host Linker & ConnectHub</strong>
          <span>MCP resources/prompts, ACP slash commands, OpenAPI gateway, ec link & 10 recipes.</span>
        </a>
        <a class="doc-index-card" href="?doc=receipts" data-doc-jump="receipts">
          <span class="idx-num">08 · DURABILITY</span>
          <strong>Durable Receipts, Idempotency & Audit</strong>
          <span>call-once, WAL + fullfsync, owner locks, unknown reconciliation & 503 backfill.</span>
        </a>
        <a class="doc-index-card" href="?doc=toolkits" data-doc-jump="toolkits">
          <span class="idx-num">09 · TOOLKITS</span>
          <strong>Portable Export, Upgrades & Rollback</strong>
          <span>Atomic staging, recover-toolkit, cross-machine import, --keep-previous & rollback.</span>
        </a>
        <a class="doc-index-card" href="?doc=studio-security" data-doc-jump="studio-security">
          <span class="idx-num">10 · WORKSPACE GUIDE</span>
          <strong>Studio Workspaces</strong>
          <span>Navigate the current overview, connections, playground, and audit center.</span>
        </a>
      </div>

      <h2 id="zero-llm-principle">Core Principle: Zero-LLM Deterministic Mesh</h2>
      <p>EverythingConnect describes local software capabilities in <strong>ConnectIR</strong> (JSON or YAML). The compiler and standalone exporter use the normalized 2.0 representation. A single package can be served and exported across <code>CLI</code>, <code>MCP</code>, <code>ACP</code>, and <code>OpenAPI</code> simultaneously while sharing one JSON Schema validator, safety rank policy, idempotent receipt ledger, SQLite audit log, and driver layer.</p>
      <div class="doc-callout">
        <strong>Architectural Guarantee</strong>
        Discovery, transpilation, <code>--dry-run</code> previews, <code>ec verify</code>, and driver execution <strong>never invoke any language model (0 LLM)</strong>.
      </div>

      <h2 id="monorepo-layout">Monorepo Package Responsibilities</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Directory</th><th>Responsibility</th></tr></thead>
        <tbody>
          <tr><td><code>packages/ir</code></td><td>ConnectIR Zod/Ajv schema validation, JSON/YAML serialization, safe template interpolation, and migrations.</td></tr>
          <tr><td><code>packages/drivers</code></td><td>All 15 typed drivers (process, HTTP/async jobs, WS, MCP/ACP clients, SQLite, Plist, AppleScript/JXA, AX, CDP, JSONL, PTY, script, L4 hook, federated pipeline).</td></tr>
          <tr><td><code>packages/transpilers</code></td><td>4-protocol ingestors, live MCP/ACP/OpenAPI gateways, OpenAPI/<code>SKILL.md</code> emitters, 10 ConnectHub templates, and <code>ec link</code>.</td></tr>
          <tr><td><code>packages/deconstructor</code></td><td>L1–L4 progressive app probing, in-memory ASAR AST, loopback CDP route aggregation, evidence reports, drafts, and 13-tool self-hosted MCP.</td></tr>
          <tr><td><code>packages/codegen</code></td><td>Standalone portable CLI/MCP/ACP/OpenAPI export with atomic staging, SHA-256 manifests, and transitive dependency bundling.</td></tr>
          <tr><td><code>packages/daemon</code></td><td>Local registry, revision locking, approvals, <code>receipts.sqlite</code> & <code>audit.sqlite</code>, contract verification, Control MCP, and loopback gateways.</td></tr>
          <tr><td><code>apps/cli</code> / <code>apps/desktop</code></td><td><code>ec</code> CLI executable and Electron-based Möbius 2.0 Studio desktop app.</td></tr>
          <tr><td><code>native/macos-ax-probe</code></td><td>Native Swift macOS Accessibility (AX) probe with selector queries and hard password-field exclusion.</td></tr>
        </tbody>
      </table></div>
    `,
  },

  {
    slug: 'quickstart',
    num: '02',
    group: 'start',
    titleZh: '安装、启动与源码构建',
    titleEn: 'Install, Start & Build from Source',
    summaryZh: '选择 v0.5.9 官方发布包，启动 Studio、使用内置 CLI，或按需从该版本源码构建。',
    summaryEn: 'Choose a v0.5.9 release package, start Studio, use the bundled CLI, or build from the tagged source.',
    bodyZh: `
      <h2 id="release-install">下载安装 v0.5.9</h2>
      <p>从 <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/releases/tag/v0.5.9">GitHub Releases</a> 获取对应平台的文件。下载后可与同一版本的 <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/releases/download/v0.5.9/SHA256SUMS.txt"><code>SHA256SUMS.txt</code></a> 比对。发布包含桌面 Studio、守护进程和 CLI。</p>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>平台</th><th>选择</th></tr></thead>
        <tbody>
          <tr><td>macOS</td><td>Apple Silicon 选 <code>arm64</code>，Intel 选 <code>x64</code>。打开 <code>.dmg</code>，把 App 拖入「应用程序」。也可用同架构的 ZIP。</td></tr>
          <tr><td>Windows</td><td><code>x64</code> 安装向导或便携 ZIP。</td></tr>
          <tr><td>Linux</td><td><code>x64</code> AppImage、<code>.deb</code> 或 <code>.tar.gz</code>。</td></tr>
        </tbody>
      </table></div>
      <h3 id="bundled-cli">启动 Studio 与内置 CLI</h3>
      <p>打开桌面应用，它会连接同一状态目录下的守护进程，或启动内置实例。macOS 默认使用 <code>~/.econnect</code>。将 App 放到「应用程序」后，可在当前终端加入内置 CLI 的路径。</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · macOS</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code>export PATH="/Applications/EverythingConnect.app/Contents/Resources/bin:$PATH"
ec --version</code></pre></div>
      <p>输出应为 <code>0.5.9</code>。Windows 包含 <code>resources/bin/ec.cmd</code>，Linux 包含 <code>resources/bin/ec</code>。让 CLI 与 Studio 使用同一个状态目录即可共享连接包和回执。</p>

      <h2 id="prerequisites">源码构建的环境要求</h2>
      <ul>
        <li><strong>Node.js 24.10+</strong>（内置 <code>node:sqlite</code>，用于持久化回执、审计与 SQLite 驱动）</li>
        <li><strong>pnpm 10</strong>（仓库锁文件与工作区管理）</li>
        <li><strong>macOS + Xcode Command Line Tools</strong>（含 Swift 编译器，用于构建 <code>native/macos-ax-probe</code> 及运行 Apple Notes 真实 L1 测试）</li>
      </ul>

      <h2 id="full-build-test">macOS 构建、打包与测试</h2>
      <p>以下命令在 <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/tree/v0.5.9"><code>v0.5.9</code> 源码</a>的根目录运行。</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · 仓库根目录</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code>pnpm install --frozen-lockfile
pnpm run build
pnpm run desktop:bundle
/usr/bin/codesign --verify --deep --strict release/EverythingConnect.app
pnpm run typecheck
(test_home="$(mktemp -d)" && trap 'rm -rf -- "$test_home"' EXIT && ECONNECT_HOME="$test_home" pnpm test)
pnpm run desktop:start</code></pre></div>

      <h3 id="desktop-vs-browser">桌面端、打包版与纯浏览器模式</h3>
      <ul>
        <li><code>pnpm run desktop:start</code>：构建并启动 Electron；优先连接同一状态目录中已运行的守护进程，否则启动内嵌实例。源码工作区默认状态目录为 <code>.econnect</code>，可通过 <code>ECONNECT_HOME</code> 隔离。</li>
        <li><code>pnpm run desktop:bundle</code>：利用已安装的 Electron 模板离线构建 <code>release/EverythingConnect.app</code>，内置 Studio、守护进程、CLI 与 Swift AX 探针，运行机无需单独安装 Node.js。打包版默认状态目录为 <code>~/.econnect</code>（使用本地 ad-hoc 签名，未经 Apple 公证）。</li>
        <li><code>pnpm run desktop:install</code>：重新打包、校验签名并安装到 <code>/Applications/EverythingConnect.app</code>（仅替换相同 Bundle ID 的既有应用）。</li>
        <li><code>pnpm ec serve studio --port 0</code>：仅需浏览器版时，打开一次性登录链接并为 MCP 和 OpenAPI 分配临时端口。</li>
      </ul>

      <h2 id="first-workflow">试调第一个连接包</h2>
      <p>跟着<a href="../examples/?doc=first-call">试调一个本地能力</a>，为临时 Git 仓库安装配方，在 CLI 或 Studio 预演并运行只读的 Git status。接下来可继续<a href="../examples/?doc=receipt-replay">复用并读取原回执</a>或<a href="../examples/?doc=portable-toolkit">导出独立工具包</a>。</p>

      <h2 id="shell-completion">启用 Shell 自动补全</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Zsh / Bash / Fish</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code># Zsh
source &lt;(ec completion zsh)

# Bash
source &lt;(ec completion bash)

# Fish
ec completion fish | source</code></pre></div>
    `,
    bodyEn: `
      <h2 id="release-install">Download and install v0.5.9</h2>
      <p>Get the package for your platform from <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/releases/tag/v0.5.9">GitHub Releases</a>. The matching <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/releases/download/v0.5.9/SHA256SUMS.txt"><code>SHA256SUMS.txt</code></a> contains the download checksums. Release packages bundle Studio, the daemon, and the CLI.</p>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Platform</th><th>Package</th></tr></thead>
        <tbody>
          <tr><td>macOS</td><td>Choose <code>arm64</code> for Apple Silicon or <code>x64</code> for Intel. Open the <code>.dmg</code> and drag the app into Applications, or use the matching ZIP.</td></tr>
          <tr><td>Windows</td><td><code>x64</code> setup executable or portable ZIP.</td></tr>
          <tr><td>Linux</td><td><code>x64</code> AppImage, <code>.deb</code>, or <code>.tar.gz</code>.</td></tr>
        </tbody>
      </table></div>
      <h3 id="bundled-cli">Start Studio and use the bundled CLI</h3>
      <p>Open the app to connect to a daemon in the same state directory or start the bundled one. macOS defaults to <code>~/.econnect</code>. After moving the app to Applications, add the bundled CLI to your current shell path.</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · macOS</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>export PATH="/Applications/EverythingConnect.app/Contents/Resources/bin:$PATH"
ec --version</code></pre></div>
      <p>Expect <code>0.5.9</code>. Windows bundles <code>resources/bin/ec.cmd</code> and Linux bundles <code>resources/bin/ec</code>. Use the same state directory in Studio and the CLI to share packages and receipts.</p>

      <h2 id="prerequisites">Source build requirements</h2>
      <ul>
        <li><strong>Node.js 24.10+</strong> (provides built-in <code>node:sqlite</code> for receipts, audit logs, and SQLite bindings)</li>
        <li><strong>pnpm 10</strong> (workspace & lockfile management)</li>
        <li><strong>macOS + Xcode Command Line Tools</strong> (Swift toolchain for <code>native/macos-ax-probe</code> and real Apple Notes L1 tests)</li>
      </ul>

      <h2 id="full-build-test">Build, bundle, and test on macOS</h2>
      <p>Run these commands at the root of the <a href="https://github.com/jiangxingfan1-coder/EverythingConnect/tree/v0.5.9"><code>v0.5.9</code> source tree</a>.</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · Repository Root</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>pnpm install --frozen-lockfile
pnpm run build
pnpm run desktop:bundle
/usr/bin/codesign --verify --deep --strict release/EverythingConnect.app
pnpm run typecheck
(test_home="$(mktemp -d)" && trap 'rm -rf -- "$test_home"' EXIT && ECONNECT_HOME="$test_home" pnpm test)
pnpm run desktop:start</code></pre></div>

      <h3 id="desktop-vs-browser">Desktop App, Offline Bundle & Browser Studio</h3>
      <ul>
        <li><code>pnpm run desktop:start</code> builds and launches Electron, attaching to any existing daemon in the same state directory (<code>.econnect</code> in source repos; override with <code>ECONNECT_HOME</code>).</li>
        <li><code>pnpm run desktop:bundle</code> offline-builds <code>release/EverythingConnect.app</code> containing Studio, daemon, CLI, and the Swift AX probe without requiring system Node.js (defaults to <code>~/.econnect</code>; local ad-hoc signed, not Apple notarized).</li>
        <li><code>pnpm run desktop:install</code> re-bundles, verifies codesign, and installs into <code>/Applications/EverythingConnect.app</code> (replacing only matching Bundle IDs).</li>
        <li><code>pnpm ec serve studio --port 0</code> opens a browser-only Studio with a one-time login link and ephemeral MCP/OpenAPI ports.</li>
      </ul>

      <h2 id="first-workflow">Try your first package</h2>
      <p>Follow <a href="../examples/?doc=first-call">Try a Local Capability</a> to install a recipe for a temporary Git repository. Preview and run read-only Git status in the CLI or Studio, then <a href="../examples/?doc=receipt-replay">replay the original receipt</a> or <a href="../examples/?doc=portable-toolkit">export a standalone toolkit</a>.</p>

      <h2 id="shell-completion">Shell Completions</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Zsh / Bash / Fish</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>source &lt;(ec completion zsh)
source &lt;(ec completion bash)
ec completion fish | source</code></pre></div>
    `,
  },

  {
    slug: 'connectir',
    num: '03',
    group: 'start',
    titleZh: 'ConnectIR 规范、迁移与并发控制',
    titleEn: 'ConnectIR Schema, Migration & Concurrency',
    summaryZh: 'ConnectIR 的 JSON/YAML 结构、三级安全等级、响应投影、安全参数模板、乐观锁修订控制（--if-revision）与目录增量同步。',
    summaryEn: 'JSON/YAML ConnectIR schema, 3-tier safety ranks, JSON Pointer response projection, safe templates, optimistic revision locks, and catalog delta sync.',
    bodyZh: `
      <h2 id="ir-structure">ConnectIR 文档结构</h2>
      <p>包定义支持 <code>1.0</code> 和 <code>2.0</code>，现有配方也可能输出 <code>1.0</code>。编译和独立导出会规范化为 <code>2.0</code>，保留能力绑定、模式、安全等级和协议开关。</p>
      <p>在 CI 中运行 <code>ec compile source.yaml --out generated.json --check --json</code>，可逐字节核对输出。文件一致时返回 <code>current</code> 并以 0 退出，文件缺失或过期时返回 <code>missing</code> 或 <code>outdated</code> 并以 1 退出。要核对 YAML 输出，加 <code>--yaml</code>。</p>
      <p>ConnectIR 同时支持 <strong>JSON</strong> 与 <strong>YAML</strong>，在 <code>packages/ir</code> 中使用严格的 Zod + Ajv（Draft-07 / 2020-12）联合校验，并阻断 <code>__proto__</code> / <code>constructor</code> / <code>prototype</code> 等危险键路径。</p>
      <div class="doc-code"><div class="doc-code-bar"><span>ConnectIR 2.0 · JSON 示例</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code>{
  "irVersion": "2.0",
  "id": "git-version",
  "name": "Git Version",
  "version": "1.0.0",
  "description": "Read the installed Git version.",
  "sourceType": "custom",
  "sessionStrategy": "stateless",
  "exposedProtocols": { "cli": true, "mcp": false, "acp": false, "openapi": false },
  "capabilities": [
    {
      "id": "version",
      "name": "Git version",
      "description": "Print the installed Git version.",
      "safetyLevel": "read-only",
      "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
      "binding": { "type": "exec", "binary": "git", "argsTemplate": ["--version"] },
      "evidence": []
    }
  ]
}</code></pre></div>

      <h2 id="safety-levels">三级安全等级（SafetyLevel）</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>等级</th><th>语义</th><th>审批与实跑策略</th></tr></thead>
        <tbody>
          <tr><td><code>read-only</code></td><td>无外部副作用的只读查询</td><td>无需人工审批；允许纳入 <code>ec verify --live-read-only</code>（自定义脚本与非 <code>AXReadValue</code> 的 AX 除外）。</td></tr>
          <tr><td><code>mutating</code></td><td>可逆或常规本地状态变更</td><td>受信任调用按策略执行；<code>--live-read-only</code> 绝不执行。</td></tr>
          <tr><td><code>destructive</code></td><td>高危/不可逆删除或覆写操作</td><td>守护进程默认挂起等待人工审批；受信任 CLI 可传 <code>--yes</code> 单次批准；ACP 默认向宿主申请确认。</td></tr>
        </tbody>
      </table></div>
      <p>在<strong>联邦流水线（pipeline）</strong>中，注册表会自动按所有下游引用步骤计算最低安全等级，并拒绝安全等级不足、缺失依赖或跨包循环的变更。</p>

      <h2 id="template-projection">安全模板展开与响应投影</h2>
      <ul>
        <li><code>{{input.id}}</code> 引用输入参数；<code>{{?flag}}</code> 表示可选参数占位符；<code>{{steps.lookup.output.0.title}}</code> 引用已完成流水线步骤的输出。</li>
        <li>整段占位符保留原始 JSON 类型（数字、布尔、数组、对象）；字符串内插则安全转义。</li>
        <li><code>responseProjection</code> 支持 <code>resultPointer</code>、<code>errorPointer</code>（RFC 6901 JSON Pointer，空字符串 <code>""</code> 匹配根对象）与 <code>unwrapSingle</code>。</li>
      </ul>

      <h2 id="revision-and-sync">乐观并发控制与目录增量同步</h2>
      <p>为防止多窗口、CLI 与 Control MCP 并发覆盖连接包定义，EverythingConnect 提供基于内容哈希的修订校验与目录同步：</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · 修订锁与增量同步</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code># 1. 读取连接包当前版本摘要
pnpm --silent ec inspect macos-notes --revision

# 2. 按所见版本修改协议开关或更新/注销（冲突时拒绝写入）
pnpm ec toggle macos-notes --mcp on --if-revision &lt;revision&gt;
pnpm ec register ./updated.json --replace --if-revision &lt;revision&gt;
pnpm ec unregister macos-notes --if-revision &lt;revision&gt;

# 3. 目录快照与增量同步（返回 unchanged / delta / full）
pnpm --silent ec list --sync
pnpm --silent ec list --since &lt;catalogDigest&gt;</code></pre></div>
      <p>HTTP 接口对应 <code>GET /api/catalog/sync?since=&lt;digest&gt;</code>，Control MCP 对应 <code>ec_get_package(includeRevision: true)</code>、<code>ec_list_packages(sync, since)</code> 以及接受 <code>expectedRevision</code> 的写入工具。</p>
    `,
    bodyEn: `
      <h2 id="ir-structure">ConnectIR Document Structure</h2>
      <p>Package definitions accept <code>1.0</code> and <code>2.0</code>. Some existing recipes still emit <code>1.0</code>. Compilation and standalone export normalize the package to <code>2.0</code>, preserving bindings, schemas, safety levels, and protocol exposure.</p>
      <p>Run <code>ec compile source.yaml --out generated.json --check --json</code> in CI to compare the canonical bytes. A matching file reports <code>current</code> and exits 0. A missing or outdated file reports <code>missing</code> or <code>outdated</code> and exits 1. Add <code>--yaml</code> for YAML output.</p>
      <p>ConnectIR supports both <strong>JSON</strong> and <strong>YAML</strong>, validated by strict Zod + Ajv (Draft-07 / 2020-12) schemas in <code>packages/ir</code> while blocking unsafe keys like <code>__proto__</code>, <code>constructor</code>, and <code>prototype</code>.</p>
      <div class="doc-code"><div class="doc-code-bar"><span>ConnectIR 2.0 · JSON Example</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>{
  "irVersion": "2.0",
  "id": "git-version",
  "name": "Git Version",
  "version": "1.0.0",
  "description": "Read the installed Git version.",
  "sourceType": "custom",
  "sessionStrategy": "stateless",
  "exposedProtocols": { "cli": true, "mcp": false, "acp": false, "openapi": false },
  "capabilities": [
    {
      "id": "version",
      "name": "Git version",
      "description": "Print the installed Git version.",
      "safetyLevel": "read-only",
      "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
      "binding": { "type": "exec", "binary": "git", "argsTemplate": ["--version"] },
      "evidence": []
    }
  ]
}</code></pre></div>

      <h2 id="safety-levels">3-Tier Safety Classification</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Level</th><th>Meaning</th><th>Approval & Live Verify Policy</th></tr></thead>
        <tbody>
          <tr><td><code>read-only</code></td><td>No external side effects</td><td>No approval required; eligible for <code>ec verify --live-read-only</code> (excluding scripts & non-<code>AXReadValue</code> AX ops).</td></tr>
          <tr><td><code>mutating</code></td><td>Regular local state change</td><td>Runs under local policy; never executed by <code>--live-read-only</code>.</td></tr>
          <tr><td><code>destructive</code></td><td>High-risk / irreversible change</td><td>Daemon holds for approval; CLI accepts <code>--yes</code>; ACP requests host confirmation.</td></tr>
        </tbody>
      </table></div>

      <h2 id="template-projection">Safe Templates & Response Projection</h2>
      <ul>
        <li><code>{{input.id}}</code> interpolates inputs; <code>{{?opt}}</code> handles optional arguments; <code>{{steps.lookup.output.0.title}}</code> reads upstream pipeline outputs.</li>
        <li>Whole-value placeholders preserve native JSON types.</li>
        <li><code>responseProjection</code> accepts RFC 6901 <code>resultPointer</code>, <code>errorPointer</code> (<code>""</code> matches the full object), and <code>unwrapSingle</code>.</li>
      </ul>

      <h2 id="revision-and-sync">Optimistic Concurrency & Delta Catalog Sync</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · Revision Locks & Sync</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>pnpm --silent ec inspect macos-notes --revision
pnpm ec toggle macos-notes --mcp on --if-revision &lt;revision&gt;
pnpm ec register ./updated.json --replace --if-revision &lt;revision&gt;
pnpm --silent ec list --sync
pnpm --silent ec list --since &lt;catalogDigest&gt;</code></pre></div>
      <p>HTTP exposes <code>GET /api/catalog/sync?since=&lt;digest&gt;</code>; Control MCP exposes <code>includeRevision</code>, <code>expectedRevision</code>, <code>sync</code>, and <code>since</code>.</p>
    `,
  },

  {
    slug: 'cli',
    num: '04',
    group: 'core',
    titleZh: 'ec 命令行参考',
    titleEn: 'ec CLI Reference',
    summaryZh: '按导入拆解、注册表管理、网关服务、幂等调用与回执、独立工具包生命周期分组的 ec 命令速查表。完整选项请运行 ec --help。',
    summaryEn: 'An ec command reference grouped by ingestion/deconstruction, registry management, protocol gateways, idempotent calls, and portable toolkits.',
    bodyZh: `
      <div class="doc-callout">
        <strong>纯 JSON 输出提示</strong>
        在仓库中运行 <code>pnpm ec</code> 并需要管道重定向或机器解析 JSON 时，请使用 <code>pnpm --silent ec ... --json</code>，避免 pnpm 脚本前缀混入标准输出。通过标准输入传参上限为 <strong>8 MiB</strong>（UTF-8 JSON 对象，读到 EOF 后开始执行）。
      </div>

      <h2 id="cli-ingest">一、导入、反构建与 ConnectHub</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>操作</th><th>命令格式</th></tr></thead>
        <tbody>
          <tr><td>导入 CLI</td><td class="wrap-code"><code>pnpm ec ingest cli /usr/bin/sw_vers --id macos-version --save</code><br><code>ec ingest cli node --entry-file ./tools/report.mjs --id report --save</code></td></tr>
          <tr><td>导入归档</td><td><code>ec convert report.zip --json</code> 返回本次的 <code>archiveDirectory</code>。旧连接包和导出工具包可能仍会读取其中的文件。</td></tr>
          <tr><td>Windows 批处理参数</td><td>生成的 <code>.bat</code> 和 <code>.cmd</code> 调用支持普通文件路径、Unicode 和带空格的参数。需要传递引号、百分号或自由文本时，请使用 <code>.ps1</code>、Node 脚本或原生 CLI。</td></tr>
          <tr><td>导入 MCP</td><td class="wrap-code"><code>pnpm ec ingest mcp --transport http --endpoint &lt;url&gt; --save</code>（stdio 可加 <code>--args</code>）</td></tr>
          <tr><td>导入 ACP</td><td class="wrap-code"><code>pnpm ec ingest acp --command &lt;bin&gt; --args &lt;arg&gt; --save</code></td></tr>
          <tr><td>导入 OpenAPI</td><td class="wrap-code"><code>pnpm ec ingest openapi &lt;file-or-url&gt; --save</code></td></tr>
          <tr><td>反构建应用/ASAR</td><td class="wrap-code"><code>pnpm --silent ec deconstruct &lt;app-or-asar&gt; [--sqlite ...] [--plist ...] [--save] --json</code></td></tr>
          <tr><td>CDP 流量预览</td><td class="wrap-code"><code>pnpm --silent ec cdp-capture --port 9222 --duration 5000 --max-requests 100 --json</code></td></tr>
          <tr><td>浏览/安装模板</td><td class="wrap-code"><code>pnpm ec hub list --json</code> · <code>pnpm ec hub install git-essentials --cwd ./repo [--id ...]</code></td></tr>
        </tbody>
      </table></div>

      <h2 id="cli-registry">二、注册表、体检、契约预演与宿主装配</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>操作</th><th>命令格式</th></tr></thead>
        <tbody>
          <tr><td>注册/检视/开关</td><td class="wrap-code"><code>ec register &lt;ir&gt; [--replace] [--if-revision &lt;rev&gt;]</code> · <code>ec inspect &lt;id&gt; [--revision]</code> · <code>ec toggle &lt;id&gt; --mcp on --acp on --openapi on</code></td></tr>
          <tr><td>列表与增量同步</td><td class="wrap-code"><code>ec list [--sync | --since &lt;digest&gt;]</code> · <code>ec unregister &lt;id&gt; [--if-revision &lt;rev&gt;]</code></td></tr>
          <tr><td>订阅实时事件</td><td><code>ec events --state-dir ./team-state --type package:updated --limit 3</code> 从正在运行的守护进程读取后续三条匹配事件，每行一个 JSON 对象。</td></tr>
          <tr><td>证据漂移体检</td><td class="wrap-code"><code>pnpm ec doctor [id] [--json]</code>（状态为 <code>broken</code> 时退出码 1）</td></tr>
          <tr><td>验证能力契约</td><td class="wrap-code"><code>pnpm ec verify [id] [--live-read-only] [--json]</code>（仅 <code>failed</code> 退出码 1）</td></tr>
          <tr><td>宿主项目装配</td><td class="wrap-code"><code>pnpm ec link --dir &lt;project&gt; [--targets mcp-json cursor zed skills] [--pkg &lt;ids...&gt;] [--apply] [--overwrite]</code></td></tr>
        </tbody>
      </table></div>

      <h2 id="cli-serve-call">三、协议网关、幂等调用与回执查询</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>操作</th><th>命令格式</th></tr></thead>
        <tbody>
          <tr><td>启动 MCP / ACP</td><td class="wrap-code"><code>ec serve mcp &lt;id&gt; [--http-port 0]</code> · <code>ec serve acp &lt;id&gt;</code></td></tr>
          <tr><td>检查守护进程</td><td class="wrap-code"><code>ec health --state-dir ./team-state --wait-ms 5000 --json</code>。进程响应时返回 <code>online</code> 和运行指标，退出码为 0。离线、启动中或在期限内未响应时退出码为 1。</td></tr>
          <tr><td>启动 OpenAPI / Daemon</td><td class="wrap-code"><code>ec serve openapi [id|--all] --port 43902 [--token ...]</code> · <code>ec serve daemon --openapi-port 43902</code></td></tr>
          <tr><td>启动浏览器 Studio</td><td class="wrap-code"><code>pnpm ec serve studio --port 0</code></td></tr>
          <tr><td>调用与预演</td><td class="wrap-code"><code>ec call &lt;id&gt; &lt;cap&gt; [--dry-run] [--yes] [--input-json '&lt;obj&gt;' | -] --json</code></td></tr>
          <tr><td>幂等键调用</td><td class="wrap-code"><code>ec call-once &lt;key&gt; &lt;id&gt; &lt;cap&gt; [--join 30000] [--retry-of &lt;receiptId&gt;] [--input-json -] --json</code></td></tr>
          <tr><td>保留普通调用结果</td><td class="wrap-code"><code>ec call &lt;id&gt; &lt;cap&gt; --retain-result [--print-receipt-ref] --json</code></td></tr>
          <tr><td>查询/等待回执</td><td class="wrap-code"><code>ec receipt &lt;receiptId&gt; [--wait 30000] --json</code> · <code>ec receipt --state unknown --json</code> · <code>ec receipt-key &lt;key&gt; &lt;id&gt; &lt;cap&gt; [--wait 30000] --json</code></td></tr>
        </tbody>
      </table></div>

      <p>通过 <code>ec receipt &lt;id&gt; --reference</code> 导出指定尝试的引用，使用 <code>ec receipt-ref ref.json --wait 30000 --result --json</code> 读取。详情见<a href="?doc=receipts#receipt-reference" data-doc-jump="receipts" data-doc-hash="receipt-reference">回执与结果留存</a>。</p>

      <h2 id="cli-toolkits">四、独立工具包导出、导入、升级与回退</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>操作</th><th>命令格式</th></tr></thead>
        <tbody>
          <tr><td>导出与直接生成</td><td class="wrap-code"><code>ec export &lt;id&gt; --out &lt;empty-dir&gt; --target cli|mcp|acp|openapi|all</code> · <code>ec toolkit ./source.json --out ./kit [--no-save] --json</code></td></tr>
          <tr><td>完整性核验与恢复</td><td class="wrap-code"><code>ec check-package &lt;dir&gt; --json</code> · <code>ec recover-toolkit &lt;dir&gt; [--to &lt;other&gt;] [--exact] --json</code></td></tr>
          <tr><td>重算宿主配置</td><td class="wrap-code"><code>ec toolkit-config &lt;dir&gt; --protocol mcp|acp</code>（或 <code>node scripts/invoke.mjs --client-config mcp</code>）</td></tr>
          <tr><td>跨机导入与记录</td><td class="wrap-code"><code>ec import-toolkit ./kit [--apply --if-catalog &lt;rev&gt; --if-toolkit &lt;rev&gt;] --json</code> · <code>ec toolkit-installations [id] [--history --limit 30 --cursor &lt;c&gt;] --json</code></td></tr>
          <tr><td>撤回、升级与回退</td><td class="wrap-code"><code>ec uninstall-toolkit &lt;instId&gt; [--apply --if-plan &lt;rev&gt;]</code> · <code>ec upgrade-toolkit &lt;instId&gt; [./new-kit] [--keep-previous] [--apply ...]</code> · <code>ec rollback-point &lt;instId&gt; [--discard]</code> · <code>ec rollback-toolkit &lt;instId&gt; [./old-kit] [--apply ...]</code></td></tr>
        </tbody>
      </table></div>
    `,
    bodyEn: `
      <div class="doc-callout">
        <strong>Clean JSON Output & Stdin Limit</strong>
        Use <code>pnpm --silent ec ... --json</code> when piping JSON. Standard input (<code>--input-json -</code>) accepts a UTF-8 JSON object up to <strong>8 MiB</strong> and executes after EOF.
      </div>

      <h2 id="cli-ingest">1. Ingest, Deconstruct & ConnectHub</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Action</th><th>Command</th></tr></thead>
        <tbody>
          <tr><td>Ingest CLI / MCP / ACP / OpenAPI</td><td class="wrap-code"><code>ec ingest cli &lt;bin&gt; --save</code> · <code>ec ingest cli node --entry-file ./tools/report.mjs --id report --save</code> · <code>ec ingest mcp --transport http|stdio --endpoint ... --save</code> · <code>ec ingest acp --command ... --save</code> · <code>ec ingest openapi &lt;file|url&gt; --save</code></td></tr>
          <tr><td>Convert an archive</td><td><code>ec convert report.zip --json</code> returns its <code>archiveDirectory</code>. Earlier packages and exported toolkits may still read files from their own extraction directories.</td></tr>
          <tr><td>Windows batch arguments</td><td>Generated <code>.bat</code> and <code>.cmd</code> calls accept ordinary paths, Unicode and arguments with spaces. Use a PowerShell script, Node script or native executable for quotes, percent signs and free-form text.</td></tr>
          <tr><td>Deconstruct & CDP</td><td class="wrap-code"><code>ec deconstruct &lt;app|asar&gt; [--sqlite ...] [--plist ...] [--save] --json</code> · <code>ec cdp-capture --port 9222 --duration 5000 --json</code></td></tr>
          <tr><td>ConnectHub</td><td class="wrap-code"><code>ec hub list --json</code> · <code>ec hub install &lt;recipe&gt; [--cwd|--db-path|--vault-dir] [--id ...]</code></td></tr>
        </tbody>
      </table></div>

      <h2 id="cli-registry">2. Registry, Doctor, Verify & Host Linking</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Action</th><th>Command</th></tr></thead>
        <tbody>
          <tr><td>Manage packages</td><td class="wrap-code"><code>ec register &lt;ir&gt; [--replace] [--if-revision &lt;rev&gt;]</code> · <code>ec inspect &lt;id&gt; [--revision]</code> · <code>ec toggle &lt;id&gt; --mcp on --acp on --openapi on</code></td></tr>
          <tr><td>Sync & diagnose</td><td class="wrap-code"><code>ec list [--sync | --since &lt;digest&gt;]</code> · <code>ec doctor [id] [--json]</code> · <code>ec verify [id] [--live-read-only] [--json]</code></td></tr>
          <tr><td>Stream events</td><td><code>ec events --state-dir ./team-state --type package:updated --limit 3</code> reads the next three matching events from a running daemon, one JSON object per line.</td></tr>
          <tr><td>Host linking</td><td class="wrap-code"><code>ec link --dir &lt;project&gt; [--targets mcp-json cursor zed skills] [--apply] [--overwrite]</code></td></tr>
        </tbody>
      </table></div>

      <h2 id="cli-serve-call">3. Gateways, Idempotent Calls & Receipts</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Action</th><th>Command</th></tr></thead>
        <tbody>
          <tr><td>Check daemon health</td><td class="wrap-code"><code>ec health --state-dir ./team-state --wait-ms 5000 --json</code>. A responding daemon returns <code>online</code> with its health metrics and exits 0. Offline, starting and unresponsive states exit 1.</td></tr>
          <tr><td>Serve gateways</td><td class="wrap-code"><code>ec serve mcp &lt;id&gt; [--http-port 0]</code> · <code>ec serve acp &lt;id&gt;</code> · <code>ec serve openapi [id|--all] --port 43902 [--token ...]</code> · <code>ec serve daemon|studio</code></td></tr>
          <tr><td>Invoke & call-once</td><td class="wrap-code"><code>ec call &lt;id&gt; &lt;cap&gt; [--dry-run] [--yes] [--input-json -] --json</code> · <code>ec call-once &lt;key&gt; &lt;id&gt; &lt;cap&gt; [--join 30000] [--retry-of &lt;receiptId&gt;] --json</code></td></tr>
          <tr><td>Retain a call result</td><td class="wrap-code"><code>ec call &lt;id&gt; &lt;cap&gt; --retain-result [--print-receipt-ref] --json</code></td></tr>
          <tr><td>Receipts & wait</td><td class="wrap-code"><code>ec receipt &lt;id&gt; [--wait 30000]</code> · <code>ec receipt --state unknown</code> · <code>ec receipt-key &lt;key&gt; &lt;id&gt; &lt;cap&gt; [--wait 30000]</code></td></tr>
        </tbody>
      </table></div>

      <p>Export an exact attempt with <code>ec receipt &lt;id&gt; --reference</code> and read it with <code>ec receipt-ref ref.json --wait 30000 --result --json</code>. See <a href="?doc=receipts#receipt-reference" data-doc-jump="receipts" data-doc-hash="receipt-reference">receipt references and result retention</a>.</p>

      <h2 id="cli-toolkits">4. Standalone Toolkit Lifecycle</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Action</th><th>Command</th></tr></thead>
        <tbody>
          <tr><td>Export & recover</td><td class="wrap-code"><code>ec export &lt;id&gt; --out &lt;dir&gt; --target all</code> · <code>ec check-package &lt;dir&gt;</code> · <code>ec recover-toolkit &lt;dir&gt; [--to &lt;dest&gt;] [--exact]</code></td></tr>
          <tr><td>Import & uninstall</td><td class="wrap-code"><code>ec import-toolkit ./kit [--apply --if-catalog ... --if-toolkit ...]</code> · <code>ec toolkit-installations [--history --limit 30 --cursor ...]</code> · <code>ec uninstall-toolkit &lt;instId&gt; [--apply --if-plan ...]</code></td></tr>
          <tr><td>Upgrade & rollback</td><td class="wrap-code"><code>ec upgrade-toolkit &lt;instId&gt; [./new-kit] [--keep-previous] [--apply ...]</code> · <code>ec rollback-point &lt;instId&gt; [--discard]</code> · <code>ec rollback-toolkit &lt;instId&gt; [./old-kit] [--apply ...]</code></td></tr>
        </tbody>
      </table></div>
    `,
  },

  {
    slug: 'drivers',
    num: '05',
    group: 'core',
    titleZh: '15 类底层驱动与联邦流水线详解',
    titleEn: '15 Built-in Drivers & Pipelines',
    summaryZh: 'packages/ir 与 packages/drivers 中定义的全部 15 类类型化绑定字段、异步 HTTP 任务轮询、SQLite/Plist 安全限制与 1–32 步联邦 DAG 编排。',
    summaryEn: 'Field-level guide to all 15 DriverBinding types in packages/drivers, async HTTP job polling, SQLite/Plist safety guards, and 1–32 step federated DAG pipelines.',
    bodyZh: `
      <h2 id="driver-matrix">全部 15 类类型化驱动绑定</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>type</th><th>核心字段</th><th>关键行为说明</th></tr></thead>
        <tbody>
          <tr><td><code>exec</code></td><td class="wrap-code"><code>binary</code>, <code>argsTemplate</code>, <code>cwd</code>, <code>env</code>, <code>stdinParam</code>, <code>jsonOutputPrefix</code>, <code>stdoutEncoding</code>, <code>tempDirUrlParam</code></td><td>直接传递参数数组，不经 Shell 拼接；支持标准输入传参及为 LibreOffice 等程序分配隔离临时目录 URL。 无 BOM 的 UTF-16 标准输出可设置 <code>stdoutEncoding</code> 为 <code>utf-16le</code> 或 <code>utf-16be</code>。</td></tr>
          <tr><td><code>http</code></td><td class="wrap-code"><code>method</code>, <code>urlTemplate</code>, <code>headers</code>, <code>bodyTemplate</code>, <code>followRedirects</code>, <code>job</code></td><td>支持同步调用与异步长任务轮询（详见下节）。重定向可选 <code>none</code> / <code>same-origin</code> / <code>https</code>。</td></tr>
          <tr><td><code>ws</code></td><td class="wrap-code"><code>url</code>, <code>messageTemplate</code>, <code>matchPointer</code>, <code>matchEquals</code></td><td>发送模板消息并等待匹配的响应帧；空指针 <code>""</code> 匹配完整对象。</td></tr>
          <tr><td><code>cdp</code></td><td class="wrap-code"><code>targetPort</code>, <code>targetUrlPattern</code>, <code>targetTitlePattern</code>, <code>expressionTemplate</code>, <code>awaitPromise</code></td><td>面向本机环回开发页的受控表达式求值。</td></tr>
          <tr><td><code>applescript</code></td><td class="wrap-code"><code>language</code> (<code>applescript</code>|<code>jxa</code>), <code>scriptTemplate</code></td><td>在 macOS 上原生执行 AppleScript 或 JXA，通过 <code>ecInputs</code> 传入参数。</td></tr>
          <tr><td><code>os-ax</code></td><td class="wrap-code"><code>bundleId</code>, <code>selectorPath</code>, <code>action</code>, <code>valueParam</code>, <code>staticValue</code></td><td>调用 Swift <code>macos-ax-probe</code>，支持 <code>[@title='标题']</code>、<code>AXReadValue</code>、<code>AXSetValue</code>；密码框硬隔离。</td></tr>
          <tr><td><code>mcp-client</code></td><td class="wrap-code"><code>transport</code> (<code>stdio</code>|<code>http</code>), <code>endpoint</code>, <code>args</code>, <code>toolName</code></td><td>挂载上游 MCP 工具并重新编译为 CLI/ACP/OpenAPI。</td></tr>
          <tr><td><code>acp-client</code></td><td class="wrap-code"><code>command</code>, <code>args</code>, <code>mode</code> (<code>slash-command</code>|<code>prompt</code>), <code>commandName</code></td><td>调用上游 ACP 智能体观测命令或通用提示入口。</td></tr>
          <tr><td><code>jsonl</code></td><td class="wrap-code"><code>command</code>, <code>requestTemplate</code>, <code>closeStdinAfterRequest</code>, <code>settledPointer</code></td><td>发送 JSON 行并读取到匹配完成记录为止；<code>closeStdinAfterRequest: true</code> 适配读到 EOF 才执行的程序。</td></tr>
          <tr><td><code>pty</code></td><td class="wrap-code"><code>command</code>, <code>inputTemplate</code>, <code>readyMarker</code>, <code>doneMarker</code></td><td>按明确就绪与结束标记确定性驱动伪终端交互工具。</td></tr>
          <tr><td><code>sqlite</code></td><td class="wrap-code"><code>dbPath</code>, <code>sql</code>, <code>params</code>, <code>mode</code> (默认 <code>read-only</code>)</td><td>使用 Node.js 24 内置 <code>node:sqlite</code>，必须为固定单条参数化 SQL（<code>?</code> 或 <code>:name</code>），独立导出亦零外部依赖。</td></tr>
          <tr><td><code>plist</code></td><td class="wrap-code"><code>plistPath</code>, <code>operation</code> (<code>read|get|set|delete</code>), <code>keyPath</code>, <code>mode</code></td><td>支持二进制与 XML Plist；拆解产物默认只读，手写 IR 须显式设置 <code>mode: "read-write"</code> 才可写入。</td></tr>
          <tr><td><code>script</code></td><td class="wrap-code"><code>entryFile</code>, <code>exportFunction</code></td><td>调用受信任本地脚本导出函数；<code>--live-read-only</code> 验证不会执行自定义脚本。</td></tr>
          <tr><td><code>l4-hook</code></td><td class="wrap-code"><code>pluginId</code>, <code>symbolOrOffset</code>, <code>signature</code></td><td>面向 L4 二进制插件化挂钩的声明式绑定槽位。</td></tr>
          <tr><td><code>pipeline</code></td><td class="wrap-code"><code>steps</code> (1–32), <code>parallel</code>, <code>outputTemplate</code></td><td>支持跨包（<code>packageId</code>）联邦编排的确定性 DAG 引擎。</td></tr>
        </tbody>
      </table></div>

      <p>只读能力可以设置 <code>cacheTtlMs</code>。驱动默认最多缓存 256 条结果，缓存键和序列化结果合计最多 32 MiB。超出容量的单条结果仍会返回给调用方。写操作结束后，同一驱动实例会清空旧缓存。</p>

      <h2 id="http-async-jobs">HTTP 异步任务轮询协议</h2>
      <p>当上游 HTTP 接口返回异步作业时，可在 <code>http</code> 绑定中配置 <code>job</code>（<code>statusUrlTemplate</code> 与 <code>statusUrlHeader</code> 二选一；<code>handlePointer</code> 与 <code>handleHeader</code> 至多选一）：</p>
      <ul>
        <li><strong>响应头驱动轮询</strong>：支持 <code>"statusUrlHeader": "Location"</code> 或 <code>Operation-Location</code> 等自定义头；相对路径基于最终提交响应 URL 解析，且强制校验与提交响应<strong>同源</strong>。</li>
        <li><strong>任务编号留存</strong>：来自 JSON <code>handlePointer</code> 或独立响应头（如 <code>"handleHeader": "Operation-Id"</code>，禁止使用 Cookie/Authorization/Location），进入轮询时即写入 <code>receipts.sqlite</code> 的 <code>jobs</code> 数组，即使进程退出仍可凭号向原服务核对结果。</li>
        <li><strong>限流与重试</strong>：遵循提交与状态响应中的 <code>Retry-After</code>；状态 GET 遇到限流、5xx 或断连时最多连续重试 2 次，整体沿用原截止时间。</li>
      </ul>

      <h2 id="federated-pipeline">跨包联邦流水线（pipeline · 1–32 步）</h2>
      <p>在数组模板中，<code>["header", {"$ecSpread": "steps.fetch.output"}]</code> 会在 <code>"header"</code> 后追加上一步返回的数组元素，并保留各元素的类型。路径缺失或其值为 <code>null</code> 时会跳过，其余非数组值会报告错误。</p>
      <div class="doc-code"><div class="doc-code-bar"><span>ConnectIR · Federated DAG Pipeline</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code>{
  "type": "pipeline",
  "parallel": true,
  "steps": [
    { "id": "lookup", "packageId": "git-essentials", "capabilityId": "status" },
    {
      "id": "record",
      "packageId": "obsidian-vault",
      "capabilityId": "upsert_note",
      "dependsOn": ["lookup"],
      "when": { "path": "steps.lookup.output.count", "gt": 0 },
      "onError": "fallback",
      "fallbackValue": { "skipped": true },
      "retry": { "maxAttempts": 2, "backoffMs": 300 }
    }
  ],
  "outputTemplate": { "title": "{{steps.lookup.output.title}}" }
}</code></pre></div>
      <ul>
        <li><code>parallel: true</code> 允许无依赖的<strong>只读步骤</strong>并行执行，写操作会自动等待前置步骤结束；并行步骤失败时返回值会报告触发失败的步骤与同批已完成步骤。</li>
        <li><code>when</code> 支持 <code>exists</code>、<code>equals</code>、<code>notEquals</code>、<code>gt</code>、<code>lt</code>、<code>in</code>、<code>contains</code>、<code>matchesRegex</code>；被跳过步骤记入 <code>skippedSteps</code>。</li>
        <li><code>outputTemplate</code> 的结果同时写入 <code>projected</code> 和 <code>lastOutput</code>；失败后立即停止后续步骤，<strong>不自动回滚已发生的外部改动</strong>。</li>
        <li>跨包依赖在注册表层强制校验（拒绝缺失依赖、跨包循环及安全等级不足，且不允许删除仍被引用的包）；独立导出会自动将传递依赖捆绑至 <code>bundled-packages.json</code>。</li>
      </ul>
    `,
    bodyEn: `
      <h2 id="driver-matrix">All 15 Typed Driver Bindings</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>type</th><th>Key Fields</th><th>Behavior & Guards</th></tr></thead>
        <tbody>
          <tr><td><code>exec</code></td><td class="wrap-code"><code>binary</code>, <code>argsTemplate</code>, <code>stdinParam</code>, <code>jsonOutputPrefix</code>, <code>stdoutEncoding</code>, <code>tempDirUrlParam</code></td><td>Direct argv execution without shell interpolation; supports stdin JSON and isolated temp profile URLs. For unmarked UTF-16 stdout, set <code>stdoutEncoding</code> to <code>utf-16le</code> or <code>utf-16be</code>.</td></tr>
          <tr><td><code>http</code></td><td class="wrap-code"><code>method</code>, <code>urlTemplate</code>, <code>headers</code>, <code>bodyTemplate</code>, <code>followRedirects</code>, <code>job</code></td><td>Sync HTTP or async job polling with same-origin redirect/status checks and <code>Retry-After</code> handling.</td></tr>
          <tr><td><code>ws</code></td><td class="wrap-code"><code>url</code>, <code>messageTemplate</code>, <code>matchPointer</code>, <code>matchEquals</code></td><td>Template WebSocket frames; empty JSON Pointer <code>""</code> matches full object.</td></tr>
          <tr><td><code>cdp</code></td><td class="wrap-code"><code>targetPort</code>, <code>targetUrlPattern</code>, <code>expressionTemplate</code>, <code>awaitPromise</code></td><td>Controlled loopback Chrome DevTools evaluation.</td></tr>
          <tr><td><code>applescript</code></td><td class="wrap-code"><code>language</code> (<code>applescript|jxa</code>), <code>scriptTemplate</code></td><td>Native macOS AppleScript/JXA with inputs exposed as <code>ecInputs</code>.</td></tr>
          <tr><td><code>os-ax</code></td><td class="wrap-code"><code>bundleId</code>, <code>selectorPath</code>, <code>action</code>, <code>valueParam</code></td><td>Native Swift AX probe supporting <code>[@title='...']</code>, <code>AXReadValue</code>, <code>AXSetValue</code>; secure fields blocked.</td></tr>
          <tr><td><code>mcp-client</code></td><td class="wrap-code"><code>transport</code>, <code>endpoint</code>, <code>args</code>, <code>toolName</code></td><td>Wraps upstream stdio/HTTP MCP tools for cross-protocol projection.</td></tr>
          <tr><td><code>acp-client</code></td><td class="wrap-code"><code>command</code>, <code>mode</code> (<code>slash-command|prompt</code>), <code>commandName</code></td><td>Invokes observed ACP slash commands or prompt endpoints.</td></tr>
          <tr><td><code>jsonl</code></td><td class="wrap-code"><code>command</code>, <code>requestTemplate</code>, <code>closeStdinAfterRequest</code>, <code>settledPointer</code></td><td>Reads JSONL until settled record matches; optional EOF close after request.</td></tr>
          <tr><td><code>pty</code></td><td class="wrap-code"><code>command</code>, <code>inputTemplate</code>, <code>readyMarker</code>, <code>doneMarker</code></td><td>Marker-delimited deterministic PTY interaction.</td></tr>
          <tr><td><code>sqlite</code></td><td class="wrap-code"><code>dbPath</code>, <code>sql</code>, <code>params</code>, <code>mode</code> (default <code>read-only</code>)</td><td>Node 24 built-in <code>node:sqlite</code>; fixed single parameterized statement (<code>?</code> or <code>:name</code>).</td></tr>
          <tr><td><code>plist</code></td><td class="wrap-code"><code>plistPath</code>, <code>operation</code>, <code>keyPath</code>, <code>mode</code></td><td>Binary & XML Plist; deconstructed bindings stay read-only unless explicitly marked <code>read-write</code>.</td></tr>
          <tr><td><code>script</code></td><td class="wrap-code"><code>entryFile</code>, <code>exportFunction</code></td><td>Calls trusted local JS module exports (never run during <code>--live-read-only</code>).</td></tr>
          <tr><td><code>l4-hook</code></td><td class="wrap-code"><code>pluginId</code>, <code>symbolOrOffset</code>, <code>signature</code></td><td>Declarative binding slot for L4 native binary hook plugins.</td></tr>
          <tr><td><code>pipeline</code></td><td class="wrap-code"><code>steps</code> (1–32), <code>parallel</code>, <code>outputTemplate</code></td><td>Cross-package federated DAG orchestrator with conditional branching & retries.</td></tr>
        </tbody>
      </table></div>

      <p>Read-only capabilities can set <code>cacheTtlMs</code>. Each dispatcher caches up to 256 results and 32 MiB of keys and serialized payloads by default. An oversized result is returned to the caller. Finishing a write clears the dispatcher’s earlier cached reads.</p>

      <h2 id="http-async-jobs">Async HTTP Job Polling</h2>
      <ul>
        <li>Supports <code>statusUrlTemplate</code> or header-based <code>statusUrlHeader</code> (e.g. <code>Location</code> / <code>Operation-Location</code>), strictly enforcing same-origin resolution.</li>
        <li>Persists string/number job IDs from <code>handlePointer</code> or <code>handleHeader</code> (e.g. <code>Operation-Id</code>) into <code>receipt.jobs</code> so operators can reconcile externally if the caller exits.</li>
        <li>Honors <code>Retry-After</code> and retries transient status GET failures up to 2 consecutive times within the original deadline.</li>
      </ul>

      <h2 id="federated-pipeline">Federated Pipelines (1–32 Steps)</h2>
      <p>In an array template, <code>["header", {"$ecSpread": "steps.fetch.output"}]</code> appends the preceding step’s array elements after <code>"header"</code> and preserves their types. A missing or null value contributes no elements. Other non-array values raise an error.</p>
      <ul>
        <li><code>parallel: true</code> executes independent read-only steps concurrently while serializing write operations; failures report both the failing step and sibling completed steps.</li>
        <li><code>when</code> operators: <code>exists</code>, <code>equals</code>, <code>notEquals</code>, <code>gt</code>, <code>lt</code>, <code>in</code>, <code>contains</code>, <code>matchesRegex</code>.</li>
        <li>Registry rejects missing cross-package dependencies, cycles, insufficient safety ranks, and deletion of referenced packages; standalone export bundles transitive dependencies into <code>bundled-packages.json</code>.</li>
      </ul>
    `,
  },
];
