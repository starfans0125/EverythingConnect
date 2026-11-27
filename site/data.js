// EverythingConnect v0.5.5 bilingual site copy and browser sample data.
window.EC_SITE_DATA = {
  ui: {
    zh: {
      pageTitle: 'EverythingConnect · 本地软件的统一协议层',
      skipLink: '跳到正文',
      navDocs: '技术手册',
      navExamples: '示例',
      navSandbox: '演练场',
      langSwitch: 'EN',
      themeToDark: '切换为深色外观',
      themeToLight: '切换为浅色外观',
      heroEyebrow: '零 LLM 转换与执行 · ConnectIR · 本地回环优先 · v0.5.5',
      heroHeadlinePrefix: '一次定义 ConnectIR，',
      heroHeadlineEm: '四协议同源直出。',
      heroLead:
        '把命令行、API 和桌面应用的能力写进一份 ConnectIR，通过 CLI、MCP、ACP 或 OpenAPI 调用。发现、转换和执行都在本机完成，无需语言模型。',
      ctaManual: '阅读技术手册',
      repoLink: 'GitHub',
      ctaDownload: 'GitHub 下载',
      ctaExamples: '查看实操示例',
      ctaSetupGuide: '查看安装方式',
      ctaQuickstart: '构建与启动',
      ctaCliRef: 'CLI 速查 →',
      metric1Label: '统一协议面',
      metric1Value: 'CLI · MCP · ACP · OpenAPI',
      metric2Label: '内置底层驱动',
      metric2Value: '15 类类型化绑定 · 0 LLM',
      metric3Label: '应用拆解深度',
      metric3Value: 'L1 系统 → L4 Mach-O',
      metric4Label: '开箱即用生态',
      metric4Value: '10 模板 · 13 反构建工具',
      stageTabTopology: '工作台总览',
      ctaWatchDemo: '观看实机演示',
      stageTabDemo: '接入与调用实录 · 28s',
      stageDemoPlay: '播放',
      stageDemoResume: '继续',
      stageDemoPause: '暂停',
      stageDemoReplay: '重播',
      stageDemoProgress: '演示播放进度',
      stageDemoError: '演示视频加载失败。',
      stageDemoOpenFile: '打开 MP4',
      stageDemoCaption: '接入临时 Git 仓库并开启 MCP，预演并执行只读 Git status，再从任务回执读回原结果。',
      stageTabHome: '开始连接',
      stageTabMatrix: '我的连接',
      stageTabReceipts: '审批与审计',
      stageHint: 'macOS 实机 · v0.5.0',
      stageZoomBadge: '放大截图',
      lightboxClose: '关闭',
      copy: '复制',
      copied: '✓ 已复制',

      ch1Kicker: '协议转换',
      ch1Title: '用一份 ConnectIR 替代四套适配器',
      ch1Sub:
        '无需为每个命令行、数据库或桌面软件重复编写 MCP Server、ACP 适配器与 OpenAPI 包装层。一次导入或拆解，统一校验并跨协议发布。',
      p1Title: '一份 ConnectIR，双向通达四协议',
      p1Desc:
        '以 JSON 或 YAML 记录能力 ID、JSON Schema 输入输出、三级安全等级（read-only / mutating / destructive）、响应投影与发现证据；同一连接包同时驱动 CLI、MCP、ACP 与 OpenAPI。',
      p2Title: '零 LLM 确定性主链与持久回执',
      p2Desc:
        '发现、校验、契约预演和执行均无需语言模型。幂等调用使用 SQLite 持久回执，记录异步任务编号，并在写入中断后保留状态供核对。',
      p3Title: '原子导出、跨机导入与版本回退',
      p3Desc:
        'ec export 产出脱离本仓库运行的独立工具包；支持中断恢复（recover-toolkit）、跨机批量导入、带可选还原点的事务升级（upgrade-toolkit --keep-previous）与安全回退。',
      ch1ManualLead: '完整的 Monorepo 分层职责、ConnectIR 字段规范与乐观锁同步机制，请参阅',
      ch1ManualLink: '技术手册 · ConnectIR 规范 →',

      ch2Kicker: '浏览器演练',
      ch2Title: '试走一次调用、回执与审批',
      ch2Sub:
        '切换 JSON 或 YAML 查看示例。连续点击两次「幂等执行」可查看缓存命中，切到联邦流水线可练习审批和中断恢复。所有操作使用浏览器里的示例数据。',
      ch2ManualLead: '关于独立锁文件（receipts.sqlite.owners）、503 后台补记与异步 HTTP 任务轮询机制，详见',
      ch2ManualLink: '技术手册 · 持久回执与幂等审计 →',
      sandboxPlate1: 'ConnectIR 定义与协议开关',
      sandboxPlate2: '契约预演 · 幂等回执与审批闸门',
      sandboxEnabledProtocols: '已开放协议',
      btnDryRun: '契约预演 (--dry-run)',
      btnCallOnce: '幂等执行 (call-once)',
      btnCrashSim: '模拟写入中断 (unknown)',
      btnResetSandbox: '重置状态',
      btnApprove: '批准并继续 (--yes)',
      btnDeny: '拒绝执行',
      btnForceRetry: '确认现场后重试 (--force-retry-unknown)',
      auditLabel: '审计示例',
      exp1Title: '原子暂存发布与中断恢复',
      exp1Desc: '先暂存并校验完整清单再发布，主 IR 最后就位；中断后可用 recover-toolkit 原地续跑或 --to 保留冲突现场。',
      exp2Title: '跨机导入、事务升级与本地还原点',
      exp2Desc: '导入返回本地 installationId；升级支持 --keep-previous 保留去重上一版定义，随时经 rollback-toolkit 原子回退。',
      exp3Title: '目录迁移后一键重算宿主配置',
      exp3Desc: '工具包移动到任意路径后运行 --client-config mcp|acp，即刻按当前绝对路径与 Node 运行时输出宿主配置。',

      ch3Kicker: '四层反构建',
      ch3Title: '从系统元数据到 Mach-O 符号',
      ch3Sub:
        '四层探针采集带来源的证据，并生成 ConnectIR 草案。审核草案并验证调用后，再开放 MCP、ACP 或 OpenAPI。',
      ch3ManualLead: '自托管反构建 MCP（13 个工具）的宿主配置、读取目录白名单与 CDP 脱敏规则，详见',
      ch3ManualLink: '技术手册 · 四层反构建与自托管 MCP →',

      ch4Kicker: '驱动与 ConnectHub',
      ch4Title: '用 15 类驱动和 10 套配方接入工具',
      ch4Sub:
        '查看命令行、数据库和桌面应用的绑定示例，或到 ConnectHub 选择现成配方。',
      deckModeDrivers: '15 类内置驱动',
      deckModeHub: 'ConnectHub · 10 套配方',
      ch4ManualLead: '每类驱动的完整绑定字段、联邦流水线（1–32 步 DAG）与条件运算符参考，见',
      ch4ManualLink: '技术手册 · 15 类驱动与流水线详解 →',
      filterProtocol: '协议与网络',
      filterSystem: '本机系统与 UI',
      filterData: '数据与配置',
      filterCompose: '编排与脚本',

      ch5Kicker: 'Möbius 2.0 Studio',
      ch5Title: '管理连接、接入宿主与导出工具包',
      ch5Sub:
        '在 Studio 查看协议开关，通过 ec link 生成宿主配置，也可导出独立工具包，在另一台机器上导入、升级和回退。',
      studioTab2: '宿主配置',
      studioTab3: '独立工具包',
      ch5ManualLink: 'Studio 操作指南 →',
      ch5ExampleLink: '实操 · 生成 MCP 配置 →',

      ch6Kicker: '本机运行',
      ch6Title: '部署前了解权限与运行条件',
      verifiedHeading: '运行与持久化',
      boundaryHeading: '权限与运行边界',
      qsKicker: 'LOCAL-FIRST · ZERO LLM RUNTIME',
      qsTitle: '在本机启动 EverythingConnect',
      qsDesc:
        '发布包内置 Studio、守护进程和 CLI。源码构建需要 Node.js 24.10+ 与 pnpm 10。',
      qsTabDesktop: '内置 CLI',
      qsTabIngest: '导入与导出',
      qsTabMcp: '反构建 MCP',
      footerNote:
        '本站点零外部请求、无第三方追踪。字体 Geist、Geist Mono、Instrument Serif 与 Noto Serif SC 均以 SIL OFL 1.1 本地分发。',
    },
    en: {
      pageTitle: 'EverythingConnect · One Protocol Layer for Local Software',
      skipLink: 'Skip to content',
      navDocs: 'Manual',
      navExamples: 'Examples',
      navSandbox: 'Sandbox',
      langSwitch: '中文',
      themeToDark: 'Switch to dark mode',
      themeToLight: 'Switch to light mode',
      heroEyebrow: 'Zero-LLM Transpilation & Runtime · ConnectIR · Loopback-First · v0.5.5',
      heroHeadlinePrefix: 'One ConnectIR, ',
      heroHeadlineEm: 'four native protocols.',
      heroLead:
        'Describe the capabilities of local CLI tools, APIs, and desktop apps in one ConnectIR. Call them through CLI, MCP, ACP, or OpenAPI. Discovery, conversion, and execution run locally without an LLM.',
      ctaManual: 'Read the Manual',
      repoLink: 'GitHub',
      ctaDownload: 'Download on GitHub',
      ctaExamples: 'Browse Examples',
      ctaSetupGuide: 'Installation Guide',
      ctaQuickstart: 'Build & Run',
      ctaCliRef: 'CLI Reference →',
      metric1Label: 'Protocol Mesh',
      metric1Value: 'CLI · MCP · ACP · OpenAPI',
      metric2Label: 'Typed Drivers',
      metric2Value: '15 Built-in Bindings · 0 LLM',
      metric3Label: 'Deconstruction',
      metric3Value: 'L1 System → L4 Mach-O',
      metric4Label: 'Built-in Ecosystem',
      metric4Value: '10 Recipes · 13 MCP Tools',
      stageTabTopology: 'Overview',
      ctaWatchDemo: 'Watch the Demo',
      stageTabDemo: 'Connect & Run · 28s',
      stageDemoPlay: 'Play',
      stageDemoResume: 'Resume',
      stageDemoPause: 'Pause',
      stageDemoReplay: 'Replay',
      stageDemoProgress: 'Demo playback position',
      stageDemoError: 'The demo could not load.',
      stageDemoOpenFile: 'Open MP4',
      stageDemoCaption: 'Connect a temporary Git repository and enable MCP. Preview and run read-only Git status, then retrieve the original result from its receipt.',
      stageTabHome: 'Start Connect',
      stageTabMatrix: 'My Connections',
      stageTabReceipts: 'Approvals & Audit',
      stageHint: 'macOS capture · v0.5.0',
      stageZoomBadge: 'Enlarge screenshot',
      lightboxClose: 'Close',
      copy: 'Copy',
      copied: '✓ Copied',

      ch1Kicker: 'Protocol conversion',
      ch1Title: 'One ConnectIR replaces four sets of adapters',
      ch1Sub:
        'Stop hand-writing separate MCP servers, ACP agents, and OpenAPI wrappers for every local tool. Ingest or deconstruct once, validate deterministically, and expose across four protocols.',
      p1Title: 'One ConnectIR across four native protocols',
      p1Desc:
        'JSON or YAML captures capability IDs, JSON Schema I/O, 3-tier safety ranks (read-only / mutating / destructive), response projection, and evidence — driving CLI, MCP, ACP, and OpenAPI from one source.',
      p2Title: 'Zero-LLM runtime with durable WAL receipts',
      p2Desc:
        'Discovery, validation, previews, and execution run without an LLM. SQLite receipts retain idempotency keys, async job IDs, and the state needed to review interrupted calls.',
      p3Title: 'Atomic export, guarded upgrades & rollback',
      p3Desc:
        'ec export builds standalone toolkits with zero repo dependencies, complete with crash recovery (recover-toolkit), cross-machine import, deduplicated rollback points (--keep-previous), and guarded rollback.',
      ch1ManualLead: 'For full monorepo architecture, ConnectIR schema rules, and optimistic revision sync, read',
      ch1ManualLink: 'Technical Manual · ConnectIR Spec →',

      ch2Kicker: 'Browser sandbox',
      ch2Title: 'Try a call, replay its receipt, and review an approval',
      ch2Sub:
        'Inspect an example in JSON or YAML, then run it twice to see a cache hit. Try the pipeline to review an approval or recover from an interruption. The sandbox uses sample data in your browser.',
      ch2ManualLead: 'For owner lock files (receipts.sqlite.owners), 503 backfill, and async HTTP job polling, see',
      ch2ManualLink: 'Technical Manual · Receipts & Idempotency →',
      sandboxPlate1: 'ConnectIR Definition & Protocol Matrix',
      sandboxPlate2: 'Contract Dry-Run · Idempotent Receipts & Approval Gate',
      sandboxEnabledProtocols: 'Exposed Protocols',
      btnDryRun: 'Dry-Run (--dry-run)',
      btnCallOnce: 'Idempotent Run (call-once)',
      btnCrashSim: 'Simulate Crash (unknown)',
      btnResetSandbox: 'Reset',
      btnApprove: 'Approve & Continue (--yes)',
      btnDeny: 'Deny Execution',
      btnForceRetry: 'Verified Target — Retry (--force-retry-unknown)',
      auditLabel: 'Sample audit log',
      exp1Title: 'Atomic Staging & Interrupted Publish Recovery',
      exp1Desc: 'Stages and verifies the complete manifest before publishing with primary IR last; recover-toolkit resumes in place or forks via --to.',
      exp2Title: 'Cross-Machine Import, Guarded Upgrades & Rollback',
      exp2Desc: 'Imports record a local installationId; upgrade-toolkit --keep-previous stores deduplicated predecessors for instant rollback-toolkit restore.',
      exp3Title: 'Relocatable Host Config Generation',
      exp3Desc: 'After moving a toolkit folder, run --client-config mcp|acp to emit fresh host configs using current absolute paths and Node runtime.',

      ch3Kicker: 'Four evidence layers',
      ch3Title: 'From system metadata to Mach-O symbols',
      ch3Sub:
        'Four layers of probes collect evidence with source locations and produce a ConnectIR draft. Review the draft and verify the call before exposing MCP, ACP, or OpenAPI.',
      ch3ManualLead: 'For self-hosted Deconstructor MCP (13 tools), read root whitelists, and CDP redaction rules, see',
      ch3ManualLink: 'Technical Manual · 4-Layer Deconstructor & MCP →',

      ch4Kicker: 'Drivers and ConnectHub',
      ch4Title: 'Connect your tools with 15 drivers and 10 recipes',
      ch4Sub:
        'Inspect bindings for command lines, databases, and desktop apps, or choose a ready-to-use recipe from ConnectHub.',
      deckModeDrivers: '15 Built-in Drivers',
      deckModeHub: 'ConnectHub · 10 Recipes',
      ch4ManualLead: 'For exact binding schemas, 1–32 step federated DAG pipelines, and condition operators, see',
      ch4ManualLink: 'Technical Manual · 15 Drivers & Pipelines →',
      filterProtocol: 'Protocols & Net',
      filterSystem: 'OS & UI Automation',
      filterData: 'Data & Config',
      filterCompose: 'Pipelines & Scripts',

      ch5Kicker: 'Möbius 2.0 Studio',
      ch5Title: 'Manage connections, link hosts, and export toolkits',
      ch5Sub:
        'Review protocol settings in Studio, generate host configurations with ec link, or export a standalone toolkit to import, upgrade, and roll back on another machine.',
      studioTab2: 'Host Configuration',
      studioTab3: 'Standalone Toolkits',
      ch5ManualLink: 'Studio Guide →',
      ch5ExampleLink: 'Example · Generate MCP Configuration →',

      ch6Kicker: 'Local operation',
      ch6Title: 'Check permissions and requirements before setup',
      verifiedHeading: 'Runtime and durability',
      boundaryHeading: 'Permissions and operating limits',
      qsKicker: 'LOCAL-FIRST · ZERO LLM RUNTIME',
      qsTitle: 'Run EverythingConnect locally',
      qsDesc:
        'Release packages include Studio, the daemon, and the CLI. Building from source requires Node.js 24.10+ and pnpm 10.',
      qsTabDesktop: 'Build & Launch',
      qsTabIngest: 'Ingest & Export',
      qsTabMcp: 'Deconstructor MCP',
      footerNote:
        'Zero external network requests and zero third-party tracking. Geist, Geist Mono, Instrument Serif, and Noto Serif SC are bundled locally under SIL OFL 1.1.',
    },
  },

  prismSources: [
    {
      id: 'apple-notes',
      nameZh: 'Apple 备忘录',
      nameEn: 'Apple Notes',
      layer: 'L1-SYSTEM',
      binding: 'applescript (jxa)',
      safety: 'mutating',
      pkgId: 'macos-notes',
      capability: 'create_note',
      projections: {
        cli: {
          captionZh: '命令行直接调用 · 支持 --dry-run 与 --input-json -',
          captionEn: 'Direct CLI invocation · supports --dry-run & stdin JSON',
          code: `pnpm ec hub install macos-notes
pnpm ec call-once note-2026-11 macos-notes create_note \\
  --title "Architecture Review" \\
  --body "ConnectIR validated across all four protocols." \\
  --json`,
        },
        mcp: {
          captionZh: 'MCP 网关工具与资源 · stdio 或环回 HTTP',
          captionEn: 'MCP Gateway tool & resource URIs · stdio or loopback HTTP',
          code: `// Start: pnpm ec serve mcp macos-notes --http-port 0
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "create_note",
    "arguments": { "title": "Architecture Review", "body": "ConnectIR validated." }
  }
}
// Resources: econnect://packages/macos-notes/{ir,skill,evidence}`,
        },
        acp: {
          captionZh: 'ACP 智能体斜杠指令 · 默认向宿主申请高危确认',
          captionEn: 'ACP slash command · requests host confirmation on high-risk calls',
          code: `# Start: pnpm ec serve acp macos-notes
/schema create_note
/create_note --title "Architecture Review" --body "ConnectIR validated."`,
        },
        openapi: {
          captionZh: '环回 OpenAPI 3.1 网关 · 支持 X-EC-Dry-Run 预演与 Bearer 鉴权',
          captionEn: 'Loopback OpenAPI 3.1 gateway · X-EC-Dry-Run & optional Bearer token',
          code: `# Start: pnpm ec serve openapi macos-notes --port 43902
curl -X POST http://127.0.0.1:43902/capabilities/macos-notes/create_note \\
  -H "Content-Type: application/json" \\
  -H "X-EC-Dry-Run: true" \\
  -d '{"title":"Architecture Review","body":"ConnectIR validated."}'`,
        },
        skill: {
          captionZh: '自动生成的 SKILL.md · 供 Claude / Cursor / Codex 直接装载',
          captionEn: 'Auto-generated SKILL.md · ready for Claude, Cursor, Zed, and Codex',
          code: `---
name: macos-notes
description: List, find and create notes via Apple Notes (L1 JXA).
---
# macos-notes (ConnectIR)
- \`list_notes\` [read-only] — List up to 200 note titles and IDs
- \`search_notes\` [read-only] — Find notes by title substring
- \`create_note\` [mutating] — Create plain-text note in default folder`,
        },
      },
    },
    {
      id: 'sqlite-explorer',
      nameZh: '本地 SQLite 数据库',
      nameEn: 'Local SQLite Database',
      layer: 'L1-SYSTEM',
      binding: 'sqlite (node:sqlite)',
      safety: 'read-only',
      pkgId: 'sqlite-explorer',
      capability: 'list_tables',
      projections: {
        cli: {
          captionZh: '内置 Node.js 24 node:sqlite · 零外部驱动依赖 · 默认只读打开',
          captionEn: 'Built-in Node 24 node:sqlite · zero external DB drivers · read-only default',
          code: `pnpm ec hub install sqlite-explorer --db-path ./app.sqlite
pnpm --silent ec call sqlite-explorer list_tables --json`,
        },
        mcp: {
          captionZh: '参数化单条固定 SQL · 自动按主键生成 get_* 与分页 list_*',
          captionEn: 'Parameterized single-statement SQL · auto-generated list_* & get_*',
          code: `// Start: pnpm ec serve mcp sqlite-explorer
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "list_tables",
    "arguments": {}
  }
}
// Prompt: use-sqlite-explorer`,
        },
        acp: {
          captionZh: '通过 stdio ACP 直接暴露给任意支持 ACP 的宿主客户端',
          captionEn: 'Exposed over stdio ACP for any ACP-compatible coding host',
          code: `# Start: pnpm ec serve acp sqlite-explorer
/help
/list_tables`,
        },
        openapi: {
          captionZh: 'GET /openapi.json 返回精确路由与 JSON Schema',
          captionEn: 'GET /openapi.json serves live routes & strict JSON Schema',
          code: `curl -X POST http://127.0.0.1:43902/capabilities/sqlite-explorer/list_tables \\
  -H "Content-Type: application/json" \\
  -d '{}'`,
        },
        skill: {
          captionZh: '通过 ec link --apply 写入项目 skills/sqlite-explorer/SKILL.md',
          captionEn: 'Written to skills/sqlite-explorer/SKILL.md via ec link --apply',
          code: `---
name: sqlite-explorer
description: List tables and read rows from a local SQLite database.
---
Binding: \`sqlite\` (mode: \`read-only\`, fixed single SQL statement).
Run \`ec verify sqlite-explorer --live-read-only\` to validate live rows.`,
        },
      },
    },
    {
      id: 'git-essentials',
      nameZh: 'Git 仓库工具链',
      nameEn: 'Git Essentials CLI',
      layer: 'L0-PROTOCOL',
      binding: 'exec (argv safe)',
      safety: 'read-only',
      pkgId: 'git-essentials',
      capability: 'recent_log',
      projections: {
        cli: {
          captionZh: '安全参数展开 · 禁止 shell 拼接注入 · 固定 --no-optional-locks',
          captionEn: 'Safe argv interpolation · zero shell injection · --no-optional-locks',
          code: `pnpm ec hub install git-essentials --cwd ./repo
pnpm --silent ec call git-essentials recent_log --json`,
        },
        mcp: {
          captionZh: '同一连接包直接以 MCP 工具供给 Cursor / Claude Code',
          captionEn: 'Same package served directly as MCP tools for Cursor / Claude Code',
          code: `{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": { "name": "recent_log", "arguments": {} }
}`,
        },
        acp: {
          captionZh: 'ACP 斜杠接口调用仓库状态与差异统计',
          captionEn: 'ACP slash commands for status, recent history, and diff stats',
          code: `/status
/diff_stat
/branch_list`,
        },
        openapi: {
          captionZh: '本地守护进程托管网关自动记入 SQLite 审计日志',
          captionEn: 'Daemon-hosted OpenAPI gateway logs every call into audit.sqlite',
          code: `curl -X POST http://127.0.0.1:43902/capabilities/git-essentials/diff_stat \\
  -H "Authorization: Bearer $EC_OPENAPI_TOKEN" \\
  -H "Content-Type: application/json" -d '{}'`,
        },
        skill: {
          captionZh: '可独立导出脱离本仓库运行 · node scripts/invoke.mjs --check',
          captionEn: 'Exportable as a standalone toolkit · verified by invoke.mjs --check',
          code: `---
name: git-essentials
description: Inspect repository status, log, changes and branches.
---
Export standalone:
\`pnpm ec export git-essentials --out ./exports/git-essentials --target all\``,
        },
      },
    },
    {
      id: 'electron-ipc',
      nameZh: 'Electron 应用拆解草案',
      nameEn: 'Electron App Deconstruction',
      layer: 'L2-ELECTRON',
      binding: 'cdp / ast-ipc',
      safety: 'read-only',
      pkgId: 'electron-draft',
      capability: 'ipc_workspace_list',
      projections: {
        cli: {
          captionZh: '内存读取最多 8 个 ASAR · AST 关联 preload 与 ipcMain.handle',
          captionEn: 'Reads up to 8 ASARs in memory · JS AST links preload to ipcMain.handle',
          code: `pnpm --silent ec deconstruct "/Applications/Target.app" --json
# Draft keeps MCP/ACP/OpenAPI disabled until reviewed:
pnpm ec toggle electron-draft --mcp on --if-revision sha256:9a4f…`,
        },
        mcp: {
          captionZh: '自托管反构建 MCP 不解包到磁盘、不执行目标源码',
          captionEn: 'Self-hosted Deconstructor MCP never unpacks to disk or executes code',
          code: `// Control / Deconstructor MCP tool call
{
  "tool": "deconstruct_app",
  "arguments": {
    "targetPath": "/Applications/Target.app",
    "maxAsars": 8
  }
}`,
        },
        acp: {
          captionZh: '审核并启用协议后即可经由 ACP 会话按契约调用',
          captionEn: 'Once reviewed and toggled on, callable over ACP with schema checks',
          code: `# After reviewing evidence & enabling ACP:
/ipc_workspace_list --limit 20`,
        },
        openapi: {
          captionZh: 'CDP 流量预览自动脱敏认证头与正文，将路径参数归纳为 {{id}}',
          captionEn: 'CDP capture strips auth headers/bodies and generalizes routes to {{id}}',
          code: `# Preview loopback CDP traffic (read-only route aggregation):
pnpm --silent ec cdp-capture --port 9222 --duration 5000 --json
# Synthesizes route pattern: GET /api/workspaces/{{id}}/items`,
        },
        skill: {
          captionZh: '每条能力附带 layer / locator / confidence 证据链，支持 ec doctor 漂移巡检',
          captionEn: 'Every capability carries layer/locator/confidence evidence for ec doctor',
          code: `---
name: electron-draft
status: draft (protocols disabled by default)
---
Evidence: L2-ELECTRON · app.asar/preload.js → ipcMain.handle("workspace:list")
Run \`pnpm ec doctor electron-draft\` to detect app update drift.`,
        },
      },
    },
  ],

  archTiers: {
    ingestors: {
      tierLabel: 'Tier I',
      titleZh: '多源导入器与四层渐进反构建（Ingestors & Deconstructor）',
      titleEn: 'Multi-Protocol Ingestors & 4-Layer Deconstructor',
      pillars: [
        {
          code: 'ec ingest',
          titleZh: '四协议无损导入',
          titleEn: '4-Protocol Ingestion',
          descZh: '直接读取本机 CLI 帮助文档、MCP（stdio/HTTP）、ACP 观测命令与 OpenAPI 规范文件或 URL。',
          descEn: 'Imports local CLIs, MCP servers (stdio/HTTP), observed ACP commands, and OpenAPI specs.',
        },
        {
          code: 'L1 → L4 Probe',
          titleZh: '闭源软件分层探测',
          titleEn: 'Progressive App Probing',
          descZh: '从 Bundle/sdef/SQLite/Plist 到 Electron AST、Swift AX 树与 Mach-O 符号，只采证据、默认不放行协议。',
          descEn: 'Probes macOS bundles, Electron ASAR ASTs, Swift AX trees, and Mach-O symbols with drafts locked by default.',
        },
        {
          code: 'ec doctor',
          titleZh: '证据坐标与漂移体检',
          titleEn: 'Evidence Drift Doctor',
          descZh: '每条能力记录坐标与置信度，软件升级后可一键检查绑定失效（broken）或证据漂移（degraded）。',
          descEn: 'Tracks evidence coordinates per capability to flag broken bindings or degraded drift after app updates.',
        },
      ],
      packages: [
        { pkg: 'packages/deconstructor', descZh: '应用分层探测、ASAR 只读检查、CDP 流量归纳、证据报告与 13 工具自托管反构建 MCP', descEn: '4-layer app probing, in-memory ASAR AST, CDP route synthesis & 13-tool self-hosted MCP' },
        { pkg: 'native/macos-ax-probe', descZh: 'Swift 编写的 macOS 辅助功能原生探针，支持 [@title=...] 选择器并硬隔离密码框', descEn: 'Native Swift macOS Accessibility probe with selector queries & hard password-field exclusion' },
      ],
    },
    connectir: {
      tierLabel: 'Tier II',
      titleZh: 'ConnectIR：确定性中间表示与契约中枢',
      titleEn: 'ConnectIR: Deterministic IR & Contract Core',
      pillars: [
        {
          code: 'JSON / YAML',
          titleZh: '人机双可读规范',
          titleEn: 'Dual JSON / YAML IR',
          descZh: '同一份定义记录能力 ID、JSON Schema 输入输出、安全等级、响应投影、缓存 TTL 与发现证据。',
          descEn: 'Captures capability IDs, JSON Schema I/O, safety levels, response projection, TTL, and evidence.',
        },
        {
          code: 'Safety Rank',
          titleZh: '三级显式安全边界',
          titleEn: '3-Tier Safety Classification',
          descZh: '强制区分 read-only、mutating 与 destructive；联邦流水线自动按所有下游步骤计算最低安全等级。',
          descEn: 'Strictly separates read-only, mutating, and destructive; pipelines compute the strictest downstream rank.',
        },
        {
          code: '0 LLM',
          titleZh: '零模型确定性契约',
          titleEn: 'Zero-LLM Determinism',
          descZh: '参数模板展开、JSON Pointer 投影、Ajv Schema 校验与 --dry-run 预演完全确定，不依赖任何 LLM。',
          descEn: 'Safe template expansion, JSON Pointer projection, Ajv validation, and dry-run never invoke an LLM.',
        },
      ],
      packages: [
        { pkg: 'packages/ir', core: true, descZh: 'ConnectIR Zod/Ajv Schema 定义、JSON/YAML 序列化、模板安全展开与跨版本迁移', descEn: 'ConnectIR Zod/Ajv schemas, JSON/YAML serialization, safe templates & migrations' },
        { pkg: 'packages/transpilers', core: true, descZh: '四协议导入、MCP/ACP/OpenAPI 实时网关、SKILL.md 生成、ConnectHub 与 ec link 装配器', descEn: '4-protocol ingest, live MCP/ACP/OpenAPI gateways, SKILL.md, ConnectHub & host linker' },
      ],
    },
    runtime: {
      tierLabel: 'Tier III',
      titleZh: '本地守护进程、15 类驱动与可独立运行的便携导出器',
      titleEn: 'Local Daemon, 15 Drivers & Standalone Portable Codegen',
      pillars: [
        {
          code: 'receipts.sqlite',
          titleZh: 'WAL + fullfsync 持久回执',
          titleEn: 'WAL + fullfsync Receipts',
          descZh: 'call-once 幂等键跨进程共享，写盘同步至磁盘；写后失联标记 unknown 并支持异步 HTTP job 编号留存。',
          descEn: 'Cross-process call-once idempotency synced to disk, with unknown reconciliation & async HTTP job handles.',
        },
        {
          code: 'ec export',
          titleZh: '脱离仓库的独立工具包',
          titleEn: 'Standalone Portable Kits',
          descZh: '原子暂存发布含打包运行时的 CLI/MCP/ACP/OpenAPI 入口，支持断电恢复（recover-toolkit）与跨机导入。',
          descEn: 'Atomically stages self-contained CLI/MCP/ACP/OpenAPI bundles with recover-toolkit & import-toolkit.',
        },
        {
          code: 'Optimistic Lock',
          titleZh: '版本摘要与增量同步',
          titleEn: 'Revision Locks & Delta Sync',
          descZh: '--if-revision 防止多窗口并发覆盖，ec list --since <digest> 实现目录增量同步与内容隔离。',
          descEn: '--if-revision guards concurrent edits; ec list --since <digest> delivers delta catalog sync.',
        },
      ],
      packages: [
        { pkg: 'packages/drivers', descZh: 'exec / http / ws / cdp / applescript / os-ax / mcp / acp / jsonl / pty / script / sqlite / plist / l4-hook / pipeline', descEn: 'All 15 typed local, protocol, database, UI-AX, and federated pipeline drivers' },
        { pkg: 'packages/daemon', descZh: '本地注册表、审批队列、SQLite WAL 审计与回执库、契约预演、Studio 同源 API 与环回网关', descEn: 'Local registry, approval queue, SQLite WAL audit & receipts, contract verifier & loopback gateways' },
        { pkg: 'packages/codegen', descZh: '独立工具包原子导出、SHA-256 清单校验、跨包依赖捆绑与恢复引擎', descEn: 'Atomic standalone toolkit codegen, SHA-256 manifest verification, dependency bundling & recovery' },
      ],
    },
  },

  sandboxScenarios: [
    {
      id: 'notes',
      titleZh: 'Apple Notes (L1 JXA)',
      titleEn: 'Apple Notes (L1 JXA)',
      pkgId: 'macos-notes',
      capability: 'list_notes',
      safety: 'read-only',
      idemKey: 'notes-sync-01',
      defaultProtocols: { cli: true, mcp: true, acp: true, openapi: false },
      irJson: `{
  "irVersion": "1.0",
  "id": "macos-notes",
  "version": "1.0.0",
  "sessionStrategy": "stateless",
  "exposedProtocols": { "cli": true, "mcp": true, "acp": true, "openapi": false },
  "capabilities": [
    {
      "id": "list_notes",
      "safetyLevel": "read-only",
      "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
      "binding": {
        "type": "applescript",
        "language": "jxa",
        "scriptTemplate": "const items = Application(\\"com.apple.Notes\\").notes; ..."
      },
      "evidence": [
        { "layer": "L1-SYSTEM", "source": "Notes.sdef", "locator": "suite:Notes/class:note", "confidence": 0.96 }
      ]
    }
  ]
}`,
      irYaml: `irVersion: "1.0"
id: macos-notes
version: 1.0.0
sessionStrategy: stateless
exposedProtocols:
  cli: true
  mcp: true
  acp: true
  openapi: false
capabilities:
  - id: list_notes
    safetyLevel: read-only
    inputSchema:
      type: object
      additionalProperties: false
    binding:
      type: applescript
      language: jxa
      scriptTemplate: 'const items = Application("com.apple.Notes").notes; ...'
    evidence:
      - layer: L1-SYSTEM
        source: Notes.sdef
        locator: suite:Notes/class:note
        confidence: 0.96`,
      dryRunOutput: `{
  "mode": "dry-run",
  "schemaValid": true,
  "safetyLevel": "read-only",
  "driver": "applescript",
  "preview": "EC_PREVIEW(jxa: com.apple.Notes -> read up to 200 note titles/ids)",
  "sideEffects": "none (target app not invoked)"
}`,
      execOutput: `{
  "receiptId": "rcpt_7c41e9a2",
  "state": "succeeded",
  "idempotencyKey": "notes-sync-01",
  "syncMode": "WAL + fullfsync",
  "output": [
    { "id": "x-coredata://notes/p104", "title": "Q4 Release Checklist" },
    { "id": "x-coredata://notes/p109", "title": "ConnectIR Design Notes" }
  ]
}`,
    },
    {
      id: 'sqlite',
      titleZh: 'SQLite Explorer (只读)',
      titleEn: 'SQLite Explorer (Read-Only)',
      pkgId: 'sqlite-explorer',
      capability: 'get_orders',
      safety: 'read-only',
      idemKey: 'sql-orders-42',
      defaultProtocols: { cli: true, mcp: true, acp: false, openapi: true },
      irJson: `{
  "irVersion": "1.0",
  "id": "sqlite-explorer",
  "version": "1.0.0",
  "exposedProtocols": { "cli": true, "mcp": true, "acp": false, "openapi": true },
  "capabilities": [
    {
      "id": "get_orders",
      "safetyLevel": "read-only",
      "inputSchema": {
        "type": "object",
        "properties": { "id": { "type": "integer", "minimum": 1 } },
        "required": ["id"],
        "additionalProperties": false
      },
      "binding": {
        "type": "sqlite",
        "dbPath": "./app.sqlite",
        "mode": "read-only",
        "sql": "SELECT id, status, total FROM orders WHERE id = :id LIMIT 1"
      }
    }
  ]
}`,
      irYaml: `irVersion: "1.0"
id: sqlite-explorer
version: 1.0.0
exposedProtocols:
  cli: true
  mcp: true
  acp: false
  openapi: true
capabilities:
  - id: get_orders
    safetyLevel: read-only
    inputSchema:
      type: object
      required: [id]
      properties:
        id: { type: integer, minimum: 1 }
    binding:
      type: sqlite
      dbPath: ./app.sqlite
      mode: read-only
      sql: SELECT id, status, total FROM orders WHERE id = :id LIMIT 1`,
      dryRunOutput: `{
  "mode": "dry-run",
  "schemaValid": true,
  "driver": "sqlite (node:sqlite)",
  "dbMode": "read-only",
  "boundParams": { "id": 42 },
  "preview": "EC_PREVIEW(single-statement prepared query; zero external DB driver)"
}`,
      execOutput: `{
  "receiptId": "rcpt_3b80f114",
  "state": "succeeded",
  "idempotencyKey": "sql-orders-42",
  "durationMs": 4,
  "output": { "id": 42, "status": "shipped", "total": 1280 }
}`,
    },
    {
      id: 'electron',
      titleZh: 'Electron AST + CDP 草案',
      titleEn: 'Electron AST + CDP Draft',
      pkgId: 'studio-draft',
      capability: 'sync_workspace',
      safety: 'mutating',
      idemKey: 'ipc-sync-09',
      defaultProtocols: { cli: true, mcp: false, acp: false, openapi: false },
      irJson: `{
  "irVersion": "1.0",
  "id": "studio-draft",
  "version": "0.1.0",
  "exposedProtocols": { "cli": true, "mcp": false, "acp": false, "openapi": false },
  "capabilities": [
    {
      "id": "sync_workspace",
      "safetyLevel": "mutating",
      "inputSchema": {
        "type": "object",
        "properties": { "workspaceId": { "type": "string", "minLength": 1 } },
        "required": ["workspaceId"]
      },
      "binding": {
        "type": "http",
        "method": "POST",
        "urlTemplate": "http://127.0.0.1:9222/api/workspaces/{{workspaceId}}/sync",
        "job": {
          "statusUrlHeader": "Location",
          "handleHeader": "Operation-Id",
          "statePointer": "/state",
          "terminalStates": ["done", "failed"]
        }
      },
      "evidence": [
        { "layer": "L2-ELECTRON", "source": "app.asar", "locator": "preload.js -> ipcMain.handle('ws:sync')", "confidence": 0.89 }
      ]
    }
  ]
}`,
      irYaml: `irVersion: "1.0"
id: studio-draft
version: 0.1.0
# Draft keeps MCP / ACP / OpenAPI disabled until reviewed
exposedProtocols:
  cli: true
  mcp: false
  acp: false
  openapi: false
capabilities:
  - id: sync_workspace
    safetyLevel: mutating
    binding:
      type: http
      method: POST
      urlTemplate: http://127.0.0.1:9222/api/workspaces/{{workspaceId}}/sync
      job:
        statusUrlHeader: Location
        handleHeader: Operation-Id
        statePointer: /state
        terminalStates: [done, failed]`,
      dryRunOutput: `{
  "mode": "dry-run",
  "schemaValid": true,
  "driver": "http (async job polling)",
  "resolvedUrl": "http://127.0.0.1:9222/api/workspaces/ws-main/sync",
  "preview": "EC_PREVIEW(POST -> follow same-origin Location, persist Operation-Id in receipt.jobs)"
}`,
      execOutput: `{
  "receiptId": "rcpt_a912d0c3",
  "state": "succeeded",
  "idempotencyKey": "ipc-sync-09",
  "jobs": [{ "handle": "op_88412", "packageId": "studio-draft", "capabilityId": "sync_workspace" }],
  "output": { "state": "done", "syncedItems": 18 }
}`,
    },
    {
      id: 'pipeline',
      titleZh: '联邦流水线 (需审批 · destructive)',
      titleEn: 'Federated Pipeline (Approval Gate)',
      pkgId: 'release-ops',
      capability: 'archive_and_prune',
      safety: 'destructive',
      idemKey: 'prune-release-05',
      defaultProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      irJson: `{
  "irVersion": "1.0",
  "id": "release-ops",
  "version": "1.0.0",
  "exposedProtocols": { "cli": true, "mcp": true, "acp": true, "openapi": true },
  "capabilities": [
    {
      "id": "archive_and_prune",
      "safetyLevel": "destructive",
      "binding": {
        "type": "pipeline",
        "parallel": true,
        "steps": [
          { "id": "git_check", "packageId": "git-essentials", "capabilityId": "status" },
          {
            "id": "write_note",
            "packageId": "obsidian-vault",
            "capabilityId": "upsert_note",
            "dependsOn": ["git_check"],
            "when": { "path": "steps.git_check.output.clean", "equals": true }
          },
          {
            "id": "prune_cache",
            "capabilityId": "purge_stale_builds",
            "dependsOn": ["write_note"]
          }
        ],
        "outputTemplate": { "note": "{{steps.write_note.output.path}}", "pruned": "{{steps.prune_cache.output.count}}" }
      }
    }
  ]
}`,
      irYaml: `irVersion: "1.0"
id: release-ops
version: 1.0.0
exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true }
capabilities:
  - id: archive_and_prune
    safetyLevel: destructive # Inherited strictest rank across federated steps
    binding:
      type: pipeline
      parallel: true
      steps:
        - id: git_check
          packageId: git-essentials
          capabilityId: status
        - id: write_note
          packageId: obsidian-vault
          capabilityId: upsert_note
          dependsOn: [git_check]
          when: { path: steps.git_check.output.clean, equals: true }
        - id: prune_cache
          capabilityId: purge_stale_builds
          dependsOn: [write_note]`,
      dryRunOutput: `{
  "mode": "dry-run",
  "schemaValid": true,
  "safetyLevel": "destructive",
  "dag": ["git_check (read-only)", "write_note (mutating)", "prune_cache (destructive)"],
  "preview": "EC_PREVIEW(3 federated steps; requires daemon approval before execution)"
}`,
      execOutput: `{
  "receiptId": "rcpt_f401c908",
  "state": "succeeded",
  "approvedBy": "local-studio-operator",
  "idempotencyKey": "prune-release-05",
  "projected": { "note": "releases/v0.5.0.md", "pruned": 6 },
  "skippedSteps": []
}`,
    },
  ],

  xrayLayers: [
    {
      id: 'L1',
      code: 'L1-SYSTEM',
      confidence: '0.94',
      titleZh: '系统包、AppleScript 字典、SQLite 与 Plist',
      titleEn: 'Bundles, AppleScript sdef, SQLite & Plist',
      shortZh: '读取 macOS Info.plist、签名权限、XPC、App Groups、sdef 词典及显式指定的 SQLite/Plist 结构。',
      shortEn: 'Reads macOS Info.plist, entitlements, XPC, App Groups, sdef dictionaries, and explicit SQLite/Plist schemas.',
      meta: [
        { kZh: '探测目标', kEn: 'Target', v: '/System/Applications/Notes.app + --sqlite / --plist' },
        { kZh: '产物类型', kEn: 'Artifacts', v: 'sdef commands · SQLite DDL · Plist key paths' },
        { kZh: '默认安全策略', kEn: 'Default Policy', v: 'SQLite & Plist bindings generated read-only' },
        { kZh: '核心驱动', kEn: 'Drivers', v: 'applescript (jxa) · sqlite · plist' },
      ],
      sample: `{
  "layer": "L1-SYSTEM",
  "bundleId": "com.apple.Notes",
  "entitlements": ["com.apple.security.app-sandbox", "com.apple.security.application-groups"],
  "sdefSuites": ["Notes Suite -> note, folder, account"],
  "sqliteSchema": { "tables": ["ZICCLOUDSYNCINGOBJECT"], "rowsReturned": 0 },
  "plistSchema": { "maxFiles": 16, "valuesRedacted": true }
}`,
      guardrailZh: '结构探测不返回数据库行或 Plist 配置值；所有拆解生成的 SQLite/Plist 绑定默认为只读模式。',
      guardrailEn: 'Schema inspection never dumps database rows or Plist values; generated SQLite/Plist bindings default to read-only.',
      cmd: 'pnpm --silent ec deconstruct /System/Applications/Notes.app --sqlite ./app.sqlite --plist ./settings.plist --json',
    },
    {
      id: 'L2',
      code: 'L2-ELECTRON',
      confidence: '0.89',
      titleZh: 'Electron ASAR 内存 AST 与环回 CDP 路由聚合',
      titleEn: 'Electron In-Memory ASAR AST & Loopback CDP',
      shortZh: '不解包到磁盘、不执行源码：最多扫描 8 个 ASAR，用 JS AST 关联 preload 桥接方法与 ipcMain 通道。',
      shortEn: 'No disk unpack, no code execution: scans up to 8 ASARs via JS AST to link preload APIs to ipcMain channels.',
      meta: [
        { kZh: '扫描上限', kEn: 'Scan Scope', v: 'Up to 8 ASAR archives + Resources/app' },
        { kZh: '分析方式', kEn: 'Method', v: 'Static JS AST (contextBridge ↔ ipcMain.handle/on)' },
        { kZh: 'CDP 流量归纳', kEn: 'CDP Synthesis', v: 'Loopback-only · UUID/int → {{id}} placeholders' },
        { kZh: '自托管工具', kEn: 'MCP Tools', v: 'list_asar_files · read_asar_file · capture_and_synthesize_cdp' },
      ],
      sample: `{
  "layer": "L2-ELECTRON",
  "asar": "Resources/app.asar",
  "ipcLinks": [
    { "preloadApi": "window.api.exportReport", "channel": "report:export", "handler": "main/ipc.js:142" }
  ],
  "cdpRoutes": [
    { "method": "GET", "pattern": "/api/projects/{{id}}/tasks", "authHeaders": "STRIPPED", "body": "OMITTED" }
  ]
}`,
      guardrailZh: 'CDP 实时预览仅连单一环回开发页面，绝不返回认证头、查询参数或报文正文，也不自动注册可执行连接包。',
      guardrailEn: 'CDP preview attaches only to a single loopback dev page, strips auth headers/query params/bodies, and never auto-registers packages.',
      cmd: 'pnpm --silent ec cdp-capture --port 9222 --duration 5000 --max-requests 100 --json',
    },
    {
      id: 'L3',
      code: 'L3-UI-AX',
      confidence: '0.82',
      titleZh: 'Swift 原生 macOS 辅助功能（AX）树探针',
      titleEn: 'Native Swift macOS Accessibility (AX) Probe',
      shortZh: '在目标运行且已获系统辅助功能授权时采集 UI 树，支持 [@title=...] 选择器与 AXReadValue / AXSetValue。',
      shortEn: 'Captures live AX hierarchies when permitted, supporting [@title=...] selectors plus AXReadValue and AXSetValue.',
      meta: [
        { kZh: '原生实现', kEn: 'Native Binary', v: 'native/macos-ax-probe (Swift · bundled in .app)' },
        { kZh: '选择器语法', kEn: 'Selectors', v: "AXWindow/AXToolbar/AXButton[@title='Export']" },
        { kZh: '支持操作', kEn: 'Operations', v: 'AXPress · AXReadValue · AXSetValue' },
        { kZh: '实跑保护', kEn: 'Live Verify Guard', v: '--live-read-only allows only AXReadValue' },
      ],
      sample: `{
  "layer": "L3-UI-AX",
  "bundleId": "com.example.DesktopApp",
  "selectorPath": "AXWindow[@title='Workspace']/AXGroup/AXTextField[@title='Search']",
  "action": "AXReadValue",
  "secureFieldExcluded": true,
  "permissionRequired": "macOS Accessibility (AXIsProcessTrusted)"
}`,
      guardrailZh: '密码框等安全字段（AXSecureTextField）在原生探针层硬性禁止读取或写入；实跑只读验证跳过所有非 AXReadValue 操作。',
      guardrailEn: 'Password and secure text fields are hard-blocked inside the native Swift probe; --live-read-only skips all non-AXReadValue actions.',
      cmd: 'pnpm ec verify my-ui-pkg --live-read-only --json',
    },
    {
      id: 'L4',
      code: 'L4-BINARY',
      confidence: '0.68',
      titleZh: 'Mach-O 依赖、Objective-C Selector 与静态符号线索',
      titleEn: 'Mach-O Dependencies, ObjC Selectors & Exported Symbols',
      shortZh: '静态解析 Mach-O 头部、链接库、Objective-C 类与方法、导出符号、嵌入式辅助程序及自动化标志。',
      shortEn: 'Statically extracts Mach-O load commands, ObjC classes/selectors, exported symbols, embedded helpers, and CLI hints.',
      meta: [
        { kZh: '解析范围', kEn: 'Static Scope', v: 'Mach-O headers · ObjC metadata · exported symbols' },
        { kZh: '反汇编定位', kEn: 'Disassembly', v: 'Static virtual address in Mach-O (not live PID)' },
        { kZh: '自托管工具', kEn: 'MCP Tools', v: 'inspect_app_entitlements · disassemble_binary_symbol' },
        { kZh: '扩展驱动', kEn: 'Hook Binding', v: 'l4-hook (pluginId + symbolOrOffset)' },
      ],
      sample: `{
  "layer": "L4-BINARY",
  "macho": "Contents/MacOS/TargetApp",
  "objcClasses": ["ECWorkspaceController", "ECDocumentExporter"],
  "embeddedHelpers": ["Contents/Helpers/render-worker"],
  "staticCliHints": ["--headless", "--export-json"],
  "note": "Static file clues only; does not prove runtime flag support."
}`,
      guardrailZh: 'L4 静态符号与自动化线索仅来自二进制文件本身，不能证明目标程序在运行时支持对应标志；严禁把证据等同于已验证调用。',
      guardrailEn: 'L4 clues come strictly from static binary inspection and do not prove runtime flag support; evidence never equals verified execution.',
      cmd: 'pnpm --silent ec deconstruct "/Applications/Target.app" --json',
    },
  ],

  drivers: [
    { type: 'exec', cat: 'system', nameZh: '进程命令执行', nameEn: 'Process Exec', descZh: '安全 argv 模板展开、标准输入传参、JSON 前缀提取与临时配置目录。', descEn: 'Safe argv template expansion, stdinParam, JSON prefix parsing & private temp dirs.' },
    { type: 'http', cat: 'protocol', nameZh: 'HTTP + 异步任务轮询', nameEn: 'HTTP + Async Jobs', descZh: '支持 Location/Operation-Location 头轮询、Retry-After 退避与回执任务编号持久化。', descEn: 'Supports Location headers, Retry-After backoff, and receipt-persisted job handles.' },
    { type: 'ws', cat: 'protocol', nameZh: 'WebSocket 双向帧', nameEn: 'WebSocket RPC', descZh: '模板消息发送与 JSON Pointer（含空指针 "" 全对象）响应匹配。', descEn: 'Template message dispatch with JSON Pointer matching (including root "").' },
    { type: 'mcp-client', cat: 'protocol', nameZh: 'MCP 上游客户端', nameEn: 'MCP Client', descZh: '通过 stdio 或 HTTP 挂载既有 MCP Server 工具并转译为其他三协议。', descEn: 'Bridges upstream stdio or HTTP MCP tools into CLI, ACP, and OpenAPI.' },
    { type: 'acp-client', cat: 'protocol', nameZh: 'ACP 上游客户端', nameEn: 'ACP Client', descZh: '收录观测到的斜杠命令并保留通用提示入口，对接智能体会话。', descEn: 'Invokes observed ACP slash commands or prompt endpoints over stdio.' },
    { type: 'jsonl', cat: 'protocol', nameZh: 'JSONL 流式协议', nameEn: 'JSONL Stream', descZh: '按完成指针匹配结束记录，支持 closeStdinAfterRequest 适配 EOF 触发程序。', descEn: 'Streams JSONL until settledPointer matches; supports closeStdinAfterRequest.' },
    { type: 'cdp', cat: 'system', nameZh: 'Chrome DevTools 协议', nameEn: 'CDP Loopback', descZh: '面向环回开发页的受控表达式求值与同源接口结构预览。', descEn: 'Controlled expression evaluation and route synthesis on loopback dev targets.' },
    { type: 'applescript', cat: 'system', nameZh: 'AppleScript / JXA', nameEn: 'AppleScript / JXA', descZh: '原生驱动 macOS 备忘录、访达、Safari、Chrome 与系统通知。', descEn: 'Native macOS automation for Notes, Finder, Safari, Chrome, and Notifications.' },
    { type: 'os-ax', cat: 'system', nameZh: 'macOS 辅助功能 (AX)', nameEn: 'macOS UI-AX', descZh: '调用内置 Swift 探针执行 [@title=...] 精准读写，密码框硬隔离。', descEn: 'Native Swift AX probe with selector paths and hard secure-field exclusion.' },
    { type: 'pty', cat: 'system', nameZh: '伪终端交互会话', nameEn: 'PTY Session', descZh: '通过 readyMarker / doneMarker 确定性驱动交互式终端程序。', descEn: 'Deterministically drives interactive CLIs with ready/done markers.' },
    { type: 'sqlite', cat: 'data', nameZh: '内置 node:sqlite', nameEn: 'Built-in SQLite', descZh: '零外部驱动，默认只读打开，固定单条参数化 SQL（? 或 :name）。', descEn: 'Zero-dep Node 24 node:sqlite, read-only default, fixed parameterized SQL.' },
    { type: 'plist', cat: 'data', nameZh: '二进制 / XML Plist', nameEn: 'Binary / XML Plist', descZh: '支持 read / get / set / delete；拆解草案默认只读且不泄露值。', descEn: 'Supports read/get/set/delete; deconstructed bindings stay read-only.' },
    { type: 'pipeline', cat: 'compose', nameZh: '跨包联邦流水线 (DAG)', nameEn: 'Federated Pipeline', descZh: '1–32 步跨包编排，支持 parallel 只读并行、when 条件分支、重试与输出投影。', descEn: '1–32 cross-package steps with parallel reads, when conditions, retries & projection.' },
    { type: 'script', cat: 'compose', nameZh: '本地模块脚本绑定', nameEn: 'Local Script Binding', descZh: '调用受信任本地 JS/ESM 导出函数，独立导出时随包校验。', descEn: 'Calls trusted local module exports, verified alongside standalone exports.' },
    { type: 'l4-hook', cat: 'compose', nameZh: 'L4 二进制符号挂钩', nameEn: 'L4 Symbol Hook', descZh: '面向插件化原生符号/偏移的声明式签名绑定槽位。', descEn: 'Declarative plugin slot for symbol/offset bindings discovered at L4.' },
  ],

  hubTemplates: [
    {
      id: 'macos-notes',
      nameZh: 'Apple 备忘录',
      nameEn: 'Apple Notes',
      platform: 'macOS · JXA',
      caps: ['list_notes [RO]', 'search_notes [RO]', 'create_note [MUT]'],
      descZh: '列出、检索与创建本地备忘录条目，受 macOS 自动化权限约束。',
      descEn: 'List, search, and create local Apple Notes entries under macOS Automation permissions.',
      cmd: 'pnpm ec hub install macos-notes',
    },
    {
      id: 'macos-finder',
      nameZh: '访达 (Finder)',
      nameEn: 'Finder',
      platform: 'macOS · JXA/exec',
      caps: ['get_selection [RO]', 'list_desktop [RO]', 'list_downloads [RO]', 'reveal_path [MUT]'],
      descZh: '读取当前选中文件、桌面与下载目录列表，或在访达中定位路径。',
      descEn: 'Read current Finder selection, Desktop/Downloads listings, or reveal an absolute path.',
      cmd: 'pnpm ec hub install macos-finder',
    },
    {
      id: 'macos-clipboard-notify',
      nameZh: '剪贴板与通知',
      nameEn: 'Clipboard & Notify',
      platform: 'macOS · pbcopy/JXA',
      caps: ['read_clipboard [RO]', 'write_clipboard [MUT]', 'notify [MUT]'],
      descZh: '读取或写入纯文本剪贴板，并发送本地 macOS 系统通知。',
      descEn: 'Read or replace plain-text clipboard contents and post local macOS notifications.',
      cmd: 'pnpm ec hub install macos-clipboard-notify',
    },
    {
      id: 'macos-safari-tabs',
      nameZh: 'Safari 标签页',
      nameEn: 'Safari Tabs',
      platform: 'macOS · JXA',
      caps: ['list_tabs [RO]', 'open_url [MUT]'],
      descZh: '读取所有已打开 Safari 标签页的标题与地址，或在新标签打开 HTTP(S) 链接。',
      descEn: 'List open Safari window tabs or open a validated HTTP(S) URL.',
      cmd: 'pnpm ec hub install macos-safari-tabs',
    },
    {
      id: 'git-essentials',
      nameZh: 'Git 基础操作',
      nameEn: 'Git Essentials',
      platform: 'Cross-Platform · CLI',
      caps: ['status [RO]', 'recent_log [RO]', 'diff_stat [RO]', 'branch_list [RO]'],
      descZh: '只读查看指定仓库目录的分支、状态、近期提交与未暂存差异统计。',
      descEn: 'Read-only status, recent commits, unstaged diff stats, and branches for a target repo.',
      cmd: 'pnpm ec hub install git-essentials --cwd ./repo',
    },
    {
      id: 'sqlite-explorer',
      nameZh: 'SQLite 浏览器',
      nameEn: 'SQLite Explorer',
      platform: 'Cross-Platform · node:sqlite',
      caps: ['list_tables [RO]', 'list_<table> [RO]', 'get_<table> [RO]'],
      descZh: '零外部驱动，自动检查表结构并为普通表生成分页列表与主键查询能力。',
      descEn: 'Zero-dependency SQLite inspector auto-generating paginated list_* and primary-key get_*.',
      cmd: 'pnpm ec hub install sqlite-explorer --db-path ./app.sqlite',
    },
    {
      id: 'obsidian-vault',
      nameZh: 'Obsidian 笔记库',
      nameEn: 'Obsidian Vault',
      platform: 'Cross-Platform · FS Safe',
      caps: ['list_notes [RO]', 'search_notes [RO]', 'read_note [RO]', 'upsert_note [MUT]'],
      descZh: '直接安全读写笔记库内相对路径 Markdown，无需启动 Obsidian，阻断路径遍历与符号链接。',
      descEn: 'Direct safe Markdown access without launching Obsidian; blocks traversal & symlinks.',
      cmd: 'pnpm ec hub install obsidian-vault --vault-dir ./vault',
    },
    {
      id: 'blender-headless',
      nameZh: 'Blender 无头渲染',
      nameEn: 'Blender Headless',
      platform: 'macOS · --background',
      caps: ['blender_version [RO]', 'inspect_scene [RO]', 'render_frame [MUT]'],
      descZh: '无 GUI 检查 .blend 场景结构并渲染单帧 PNG，禁用自动执行脚本（--disable-autoexec）。',
      descEn: 'Inspects .blend scenes and renders PNG frames headlessly with --disable-autoexec.',
      cmd: 'pnpm ec hub install blender-headless',
    },
    {
      id: 'libreoffice-headless',
      nameZh: 'LibreOffice 无头转换',
      nameEn: 'LibreOffice Headless',
      platform: 'macOS · Isolated Profile',
      caps: ['office_version [RO]', 'convert_document [MUT]'],
      descZh: '每次转换使用独立临时配置目录，把本地文档批量转为 PDF / TXT / HTML / DOCX / CSV。',
      descEn: 'Converts local documents to PDF/TXT/HTML/DOCX/CSV inside an isolated temporary profile.',
      cmd: 'pnpm ec hub install libreoffice-headless',
    },
    {
      id: 'chrome-tabs',
      nameZh: 'Chrome 标签页',
      nameEn: 'Google Chrome Tabs',
      platform: 'macOS · JXA',
      caps: ['list_tabs [RO]', 'open_url [MUT]'],
      descZh: '读取 Google Chrome 窗口与标签页索引、标题与 URL，或安全打开新页面。',
      descEn: 'Read Chrome window/tab titles and URLs or open a validated HTTP(S) URL.',
      cmd: 'pnpm ec hub install chrome-tabs',
    },
  ],

  hostTargets: [
    {
      id: 'mcp-json',
      name: 'Claude Code / .mcp.json',
      file: '.mcp.json',
      icon: 'agents/claude.svg',
      mono: false,
      cmd: 'pnpm ec link --dir ./my-project --targets mcp-json --apply',
      code: `{
  "mcpServers": {
    "ec-macos-notes": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/EverythingConnect/apps/cli/dist/index.js", "serve", "mcp", "macos-notes"]
    }
  }
}`,
    },
    {
      id: 'cursor',
      name: 'Cursor IDE',
      file: '.cursor/mcp.json',
      icon: 'agents/cursor.svg',
      mono: true,
      cmd: 'pnpm ec link --dir ./my-project --targets cursor --apply',
      code: `{
  "mcpServers": {
    "ec-git-essentials": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/EverythingConnect/apps/cli/dist/index.js", "serve", "mcp", "git-essentials"]
    }
  }
}`,
    },
    {
      id: 'zed',
      name: 'Zed Editor',
      file: '.zed/settings.json',
      icon: 'agents/zed.svg',
      mono: true,
      cmd: 'pnpm ec link --dir ./my-project --targets zed --apply',
      code: `{
  "context_servers": {
    "ec-sqlite-explorer": {
      "command": {
        "path": "/usr/local/bin/node",
        "args": ["/path/to/EverythingConnect/apps/cli/dist/index.js", "serve", "mcp", "sqlite-explorer"]
      }
    }
  }
}`,
    },
    {
      id: 'skills',
      name: 'Agent Skills (SKILL.md)',
      file: 'skills/<id>/SKILL.md',
      icon: 'agents/skills.svg',
      mono: true,
      cmd: 'pnpm ec link --dir ./my-project --targets skills --apply',
      code: `---
name: obsidian-vault
description: List, search, read and write Markdown notes in a local vault.
---
## Capabilities
- \`list_notes\` (read-only)
- \`search_notes\` (read-only)
- \`read_note\` (read-only)
- \`upsert_note\` (mutating — overwrite or append)`,
    },
    {
      id: 'deconstruct-mcp',
      name: 'Deconstructor MCP (13 Tools)',
      file: 'ec deconstruct-mcp',
      icon: 'agents/antigravity.svg',
      mono: false,
      cmd: 'EC_DECONSTRUCT_READ_ROOTS=/System/Applications pnpm ec deconstruct-mcp',
      code: `{
  "mcpServers": {
    "everything-connect-deconstructor": {
      "command": "/absolute/path/to/node",
      "args": ["/abs/EverythingConnect/apps/cli/dist/index.js", "deconstruct-mcp"],
      "env": {
        "EC_DECONSTRUCT_READ_ROOTS": "/System/Applications:/abs/approved-targets",
        "EC_DECONSTRUCT_OUTPUT_ROOT": "/abs/ir-drafts"
      }
    }
  }
}
// 13 Tools: deconstruct_app, inspect_app_entitlements, disassemble_binary_symbol,
// inspect_sqlite_schema, inspect_plist_schema, capture_and_synthesize_cdp,
// list_running_apps, list_asar_files, read_asar_file, dump_ax_tree,
// validate_and_save_ir, verify_package_health, verify_package_contracts`,
    },
  ],

  quickstartSnippets: {
    desktop: `# macOS · after installing the desktop app
export PATH="/Applications/EverythingConnect.app/Contents/Resources/bin:$PATH"
ec --version`,
    ingest: `# Start Studio and run the bundled CLI in the same state directory.
demo_dir=$(mktemp -d)
git init -q -b main "$demo_dir/project"
ec hub install git-essentials --id demo-git --name "Git Demo" --cwd "$demo_dir/project"
ec call demo-git status --dry-run --json
ec export demo-git --out "$demo_dir/git-toolkit" --target cli
(cd "$demo_dir/git-toolkit" && node scripts/invoke.mjs --check)`,
    mcp: `# Self-hosted Deconstructor MCP (13 inspection & drafting tools)
EC_DECONSTRUCT_READ_ROOTS="/System/Applications" \\
EC_DECONSTRUCT_OUTPUT_ROOT="./ir-drafts" \\
  node apps/cli/dist/index.js deconstruct-mcp

# Link registered packages into any host workspace
pnpm ec link --dir ./my-project --targets mcp-json cursor zed skills --apply`,
  },

  baseline: {
    verified: {
      zh: [
        '<b>零 LLM 确定性主链</b>：能力导入、ConnectIR 校验、契约预演、协议网关与 15 类底层驱动执行全部确定性运行，不依赖任何语言模型。',
        '<b>持久化幂等回执与 SQLite WAL 审计</b>：<code class="inline">receipts.sqlite</code> 对幂等键变更启用 <code class="inline">synchronous=FULL</code> + macOS <code class="inline">fullfsync</code>，并持独立锁文件识别崩溃失联进程；<code class="inline">audit.sqlite</code> 持久留存最近 1,000 条调用记录。',
        '<b>原子化工具包导出与跨机恢复</b>：<code class="inline">ec export</code> 先暂存校验再原子发布，中断后可用 <code class="inline">ec recover-toolkit</code> 原地恢复或 <code class="inline">--to</code> 保留现场，跨机用 <code class="inline">ec import-toolkit</code> 校验完整清单并一次性导入。',
        '<b>离线桌面打包</b>：<code class="inline">pnpm run desktop:bundle</code> 离线产出内置守护进程、CLI 与 Swift AX 探针的 <code class="inline">release/EverythingConnect.app</code>。',
      ],
      en: [
        '<b>Zero-LLM Deterministic Pipeline</b>: Ingestion, ConnectIR validation, contract dry-run, all four protocol gateways, and all 15 drivers execute deterministically with zero LLM dependency.',
        '<b>Durable Idempotent Receipts & SQLite WAL Audit</b>: <code class="inline">receipts.sqlite</code> syncs idempotent mutations with <code class="inline">synchronous=FULL</code> + macOS <code class="inline">fullfsync</code> and owner-lock crash detection; <code class="inline">audit.sqlite</code> retains 1,000 recent records across restarts.',
        '<b>Atomic Toolkit Staging & Recovery</b>: <code class="inline">ec export</code> verifies before atomic publish; interrupted publishes recover via <code class="inline">ec recover-toolkit</code> and move across machines via <code class="inline">ec import-toolkit</code> with manifest verification.',
        '<b>Offline Desktop Bundle</b>: <code class="inline">pnpm run desktop:bundle</code> produces a self-contained <code class="inline">release/EverythingConnect.app</code> (with daemon, CLI & Swift AX probe).',
      ],
    },
    boundaries: {
      zh: [
        '<b>仅面向受信任的本地软件</b>：驱动绑定以当前本地进程权限运行，环回监听不等于多租户安全沙箱；请仅导入并启用你信任的软件与连接包。',
        '<b>证据不等于已验证调用</b>：L1–L4 反构建产出的是带坐标的证据与 ConnectIR 草案，默认关闭 MCP、ACP 与 OpenAPI；需人工审核并运行 <code class="inline">ec verify</code> 后再开放。',
        '<b>macOS 系统权限与本地签名</b>：L1 AppleScript 模板与 L3 AX 探针受 macOS 自动化与辅助功能授权约束；打包版 <code class="inline">.app</code> 使用本地 ad-hoc 签名，未经 Apple 公证。',
        '<b>共享前请审查本地路径</b>：ConnectIR 与导出工具包可能包含本机目录或配置值，向他人分享独立工具包或开启 <code class="inline">econnect://</code> IR 资源前请先复核。',
      ],
      en: [
        '<b>Trusted Local Software Only</b>: Driver bindings execute with local process privileges; loopback binding is not a multi-tenant sandbox. Only ingest and run trusted software.',
        '<b>Evidence ≠ Proven Execution</b>: L1–L4 deconstruction outputs evidence-backed drafts with MCP, ACP, and OpenAPI disabled by default. Review and run <code class="inline">ec verify</code> before enabling.',
        '<b>macOS Permissions & Local Codesign</b>: L1 JXA templates and the L3 Swift AX probe remain governed by macOS Automation and Accessibility permissions; bundled <code class="inline">.app</code> uses local ad-hoc signing (not Apple notarized).',
        '<b>Inspect Paths Before Sharing</b>: ConnectIR files and exported bundles may reference local paths or environment values; review before sharing toolkits or exposing <code class="inline">econnect://</code> IR resources.',
      ],
    },
  },
};
