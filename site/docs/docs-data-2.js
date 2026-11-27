// EverythingConnect v0.5.9 Technical Manual — Chapters 06–10 (Bilingual ZH / EN)
window.EC_DOCS_PART_2 = [
  {
    slug: 'deconstructor',
    num: '06',
    group: 'core',
    titleZh: '四层反构建与自托管 MCP（13 工具）',
    titleEn: '4-Layer Deconstructor & 13-Tool MCP',
    summaryZh: 'L1–L4 渐进式证据采集规范、Electron ASAR 内存 AST 与 CDP 脱敏规则、Swift AX 探针限制，以及自托管反构建 MCP 的 13 个工具清单。',
    summaryEn: 'L1–L4 progressive evidence rules, in-memory Electron ASAR AST & sanitized CDP preview, native Swift AX guards, and all 13 self-hosted Deconstructor MCP tools.',
    bodyZh: `
      <h2 id="four-layers">L1 → L4 渐进式分层探测</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>层级</th><th>采集对象</th><th>安全边界与诚实约束</th></tr></thead>
        <tbody>
          <tr><td><code>L1-SYSTEM</code></td><td>macOS Bundle 元数据、签名权限（Entitlements）、XPC、App Groups、AppleScript <code>sdef</code> 字典，以及显式传入的 SQLite / Plist 文件（Plist 最多 16 个）。</td><td>SQLite 探测仅返回表与列定义（不返回数据行），Plist 探测仅返回键路径和类型（不返回值）；生成的绑定默认只读。</td></tr>
          <tr><td><code>L2-ELECTRON</code></td><td>最多扫描资源目录中 8 个 ASAR 文件及解包的 <code>Resources/app</code>；用 JS AST 关联 preload 桥接方法、参数与 <code>ipcMain.handle/on</code>；可选连接已开启的环回 CDP 页面。</td><td>不解包到磁盘、不执行目标源码。CDP 预览仅聚合同源 HTTP 路由（将数字/UUID 归纳为 <code>{{id}}</code>），<strong>绝不返回认证头、查询参数或请求/响应正文</strong>，不回放请求。</td></tr>
          <tr><td><code>L3-UI-AX</code></td><td>目标应用运行且已获 macOS 辅助功能授权时，经原生 Swift <code>macos-ax-probe</code> 读取 AX 树，支持 <code>[@title='标题']</code> 与 <code>AXReadValue</code>/<code>AXSetValue</code>。</td><td>密码框等安全字段在探针层硬性禁止读取或写入；受系统辅助功能权限约束。</td></tr>
          <tr><td><code>L4-BINARY</code></td><td>静态解析 Mach-O 依赖库、Objective-C 类与 Selector、导出符号、嵌入式辅助程序及静态自动化标志线索。</td><td>反汇编地址为 Mach-O 静态虚拟地址（非进程地址）；静态线索不能证明目标程序运行时实际支持该标志。</td></tr>
        </tbody>
      </table></div>

      <div class="doc-callout is-warn">
        <strong>证据 ≠ 已验证调用</strong>
        所有通过反构建生成的 ConnectIR 草案<strong>默认关闭 MCP、ACP 与 OpenAPI</strong>。请先人工审核证据坐标并运行 <code>ec verify</code> 与 <code>ec doctor</code>，确认安全后再通过 <code>ec toggle</code> 逐项开放协议。
      </div>

      <h2 id="self-hosted-mcp">自托管反构建 MCP 配置</h2>
      <p><code>ec deconstruct-mcp</code> 与发布业务能力的 <code>ec serve mcp &lt;id&gt;</code> 职责完全分离：前者仅供受信任的本地编码宿主检查目标软件、返回证据报告或保存 ConnectIR 草案。</p>
      <div class="doc-code"><div class="doc-code-bar"><span>Host MCP Config · stdio</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code>{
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
}</code></pre></div>
      <ul>
        <li><code>EC_DECONSTRUCT_READ_ROOTS</code>：按系统路径分隔符（macOS 为 <code>:</code>）限定只读扫描范围；未设置时默认为宿主工作目录。</li>
        <li><code>EC_DECONSTRUCT_OUTPUT_ROOT</code>：未设置时 <code>validate_and_save_ir</code> 不写盘；启用后亦绝不覆盖已有文件。</li>
        <li><code>capture_and_synthesize_cdp</code> 默认禁用，需显式配置 <code>EC_DECONSTRUCT_CDP_PORT</code>（多页面可配 <code>EC_DECONSTRUCT_CDP_TARGET_ID</code>，文件页可配 <code>EC_DECONSTRUCT_CDP_ORIGIN</code>）。</li>
      </ul>

      <h2 id="mcp-13-tools">13 个自托管反构建 MCP 工具一览</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>工具名</th><th>职责</th></tr></thead>
        <tbody>
          <tr><td><code>deconstruct_app</code></td><td>对目标应用或 ASAR 执行 L1–L4 探测并输出证据报告与草案。</td></tr>
          <tr><td><code>inspect_app_entitlements</code></td><td>读取签名权限（Entitlements）、XPC 与 App Groups。</td></tr>
          <tr><td><code>disassemble_binary_symbol</code></td><td>按静态虚拟地址反汇编读取范围内 Mach-O 的指定导出符号。</td></tr>
          <tr><td><code>inspect_sqlite_schema</code></td><td>只读返回 SQLite 表和列定义（绝不返回数据行）。</td></tr>
          <tr><td><code>inspect_plist_schema</code></td><td>返回二进制或 XML Plist 的键路径与类型（不返回配置值）。</td></tr>
          <tr><td><code>capture_and_synthesize_cdp</code></td><td>需显式开启；抓取单一环回开发页并聚合同源路由结构（脱敏头与正文）。</td></tr>
          <tr><td><code>list_running_apps</code></td><td>列出当前运行中的本地应用（辅助 L3 AX 定位）。</td></tr>
          <tr><td><code>list_asar_files</code></td><td>分页列出 ASAR 归档内的普通成员路径（不解包）。</td></tr>
          <tr><td><code>read_asar_file</code></td><td>按大小上限安全读取单个 ASAR 成员文本（不执行源码）。</td></tr>
          <tr><td><code>dump_ax_tree</code></td><td>在获授辅助功能权限时转储目标窗口 AX 树（排除密码框）。</td></tr>
          <tr><td><code>validate_and_save_ir</code></td><td>校验 ConnectIR 并写入输出目录（不覆写已有文件）。</td></tr>
          <tr><td><code>verify_package_health</code></td><td>在读取范围内检查绑定可用性与证据坐标漂移。</td></tr>
          <tr><td><code>verify_package_contracts</code></td><td>执行确定性契约预演（仅预演，不开放实跑）。</td></tr>
        </tbody>
      </table></div>
    `,
    bodyEn: `
      <h2 id="four-layers">L1 → L4 Progressive Evidence Layers</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Layer</th><th>Evidence Collected</th><th>Safety & Honesty Boundaries</th></tr></thead>
        <tbody>
          <tr><td><code>L1-SYSTEM</code></td><td>macOS Bundle metadata, Entitlements, XPC, App Groups, AppleScript <code>sdef</code>, and explicitly passed SQLite/Plist files (up to 16 Plists).</td><td>SQLite/Plist schema inspection never dumps rows or values; generated bindings default to read-only.</td></tr>
          <tr><td><code>L2-ELECTRON</code></td><td>Up to 8 ASAR archives + unpacked <code>Resources/app</code>; JS AST links preload APIs to <code>ipcMain.handle/on</code>; optional loopback CDP route synthesis.</td><td>Never unpacks to disk or executes target JS. CDP preview strips auth headers, query params, and bodies, normalizing IDs to <code>{{id}}</code>.</td></tr>
          <tr><td><code>L3-UI-AX</code></td><td>Native Swift <code>macos-ax-probe</code> captures live AX trees with <code>[@title='...']</code> selectors and <code>AXReadValue</code>/<code>AXSetValue</code>.</td><td>Password/secure fields are hard-blocked inside the Swift probe; governed by macOS Accessibility permissions.</td></tr>
          <tr><td><code>L4-BINARY</code></td><td>Static Mach-O load commands, ObjC classes/selectors, exported symbols, embedded helpers, and static CLI hints.</td><td>Disassembly uses static virtual addresses (not live PID); file clues never prove runtime flag support.</td></tr>
        </tbody>
      </table></div>

      <div class="doc-callout is-warn">
        <strong>Evidence ≠ Verified Execution</strong>
        All deconstructed ConnectIR drafts disable MCP, ACP, and OpenAPI by default. Review evidence and run <code>ec verify</code> / <code>ec doctor</code> before enabling protocols.
      </div>

      <h2 id="self-hosted-mcp">Self-Hosted Deconstructor MCP</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Host MCP Config · stdio</span><button type="button" class="btn-sm" data-doc-copy>Copy</button></div><pre><code>{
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
}</code></pre></div>

      <h2 id="mcp-13-tools">All 13 Self-Hosted MCP Tools</h2>
      <p><code>deconstruct_app</code>, <code>inspect_app_entitlements</code>, <code>disassemble_binary_symbol</code>, <code>inspect_sqlite_schema</code>, <code>inspect_plist_schema</code>, <code>capture_and_synthesize_cdp</code> (disabled unless <code>EC_DECONSTRUCT_CDP_PORT</code> is set), <code>list_running_apps</code>, <code>list_asar_files</code>, <code>read_asar_file</code>, <code>dump_ax_tree</code>, <code>validate_and_save_ir</code>, <code>verify_package_health</code>, and <code>verify_package_contracts</code> (deterministic dry-run only).</p>
    `,
  },

  {
    slug: 'gateways',
    num: '07',
    group: 'core',
    titleZh: '四协议网关、宿主装配与 ConnectHub',
    titleEn: '4 Gateways, Host Linker & ConnectHub',
    summaryZh: 'MCP 资源与提示协议、ACP 斜杠指令、OpenAPI 环回网关认证、ec link 四目标合并规则与全部 10 套 ConnectHub 配方。',
    summaryEn: 'MCP resources/prompts, ACP slash commands, loopback OpenAPI auth & dry-run headers, ec link merge safety, and all 10 ConnectHub templates.',
    bodyZh: `
      <h2 id="four-gateways">四套原生协议网关</h2>
      <ul>
        <li><strong>CLI（<code>ec call</code> / <code>ec call-once</code>）</strong>：支持具名 CLI 标志、<code>--input-json '&lt;obj&gt;'</code> 以及标准输入 <code>--input-json -</code>（上限 8 MiB；Python SDK 自动经标准输入传参）。</li>
        <li><strong>MCP 网关（<code>ec serve mcp &lt;id&gt;</code>）</strong>：默认使用 stdio，加 <code>--http-port 0</code> 启用临时端口本地 HTTP。除发布能力工具外，还自动提供 <code>econnect://packages/&lt;id&gt;/{ir,skill,evidence}</code> 资源以及 <code>use-&lt;id&gt;</code> 提示（注意 IR 资源可能含本机路径，仅向受信任客户端开放）。</li>
        <li><strong>ACP 网关（<code>ec serve acp &lt;id&gt;</code>）</strong>：基于 stdio，支持 <code>/help</code>、<code>/schema</code> 与 <code>/&lt;能力ID&gt; --flag value</code>；高危操作默认向宿主请求确认。</li>
        <li><strong>OpenAPI 网关（<code>ec serve openapi [id|--all] --port 43902</code>）</strong>：默认仅监听环回地址，可用 <code>--token</code> 或 <code>EC_OPENAPI_TOKEN</code> 启用 Bearer 认证。<code>GET /openapi.json</code> 返回实时路由与 JSON Schema。<code>HEAD /openapi.json</code> 只取响应头。用上次的 <code>ETag</code> 发送 <code>If-None-Match</code>，目录相同时返回 <code>304</code>。调用走 <code>POST /capabilities/…</code>，附加请求头 <code>X-EC-Dry-Run: true</code> 即可执行无副作用预演；由守护进程托管时自动随注册表热刷新并写入 <code>audit.sqlite</code>（<code>GET /api/audit?protocol=openapi</code>）。</li>
      </ul>

      <p>在 MCP、ACP 或 OpenAPI 网关启动命令中加入 <code>--state-dir &lt;dir&gt;</code>，可以为当前宿主选择独立的连接包与回执目录。例如 <code>ec serve acp --all --state-dir ./team-state</code>。</p>

      <h2 id="host-linker">宿主项目装配（<code>ec link</code>）</h2>
      <p><code>ec link --dir &lt;project&gt;</code> 面向已存在的宿主项目目录，默认预览全部四个目标，仅加 <code>--apply</code> 后才写入：</p>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Target</th><th>生成文件</th><th>合并与安全策略</th></tr></thead>
        <tbody>
          <tr><td><code>mcp-json</code></td><td><code>.mcp.json</code></td><td>无损合并保留无关服务器条目；提供 <code>mcpHttpUrl</code> 时直接连共享端点，不新建服务。</td></tr>
          <tr><td><code>cursor</code></td><td><code>.cursor/mcp.json</code></td><td>保留已有 Cursor 配置；替换已托管条目需显式传 <code>--overwrite</code>。</td></tr>
          <tr><td><code>zed</code></td><td><code>.zed/settings.json</code></td><td>按 Zed <code>context_servers</code> 格式合并。</td></tr>
          <tr><td><code>skills</code></td><td><code>skills/&lt;id&gt;/SKILL.md</code></td><td>导出可供任意 Agent 读取的标准化技能说明。</td></tr>
        </tbody>
      </table></div>
      <p>程序化调用 <code>planHostProjectLinks()</code> → <code>applyHostProjectLinks(plan)</code> 时，若计划已过期或目标目录经过符号链接，系统将直接拒绝写入。</p>

      <h2 id="connecthub-10">ConnectHub · 10 套内置模板</h2>
      <p>运行 <code>ec hub install</code> 需要运行中的守护进程。模板安装不会覆盖同 ID 连接包（可用 <code>--id</code> 安装多实例），且<strong>新安装默认仅开放 CLI</strong>，其余协议可在 Studio 矩阵中按需勾选。</p>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>模板 ID</th><th>参数</th><th>能力与安全细节</th></tr></thead>
        <tbody>
          <tr><td><code>macos-notes</code></td><td>无</td><td><code>list_notes</code>、<code>search_notes</code>、<code>create_note</code>（macOS JXA）。</td></tr>
          <tr><td><code>macos-finder</code></td><td>无</td><td><code>get_selection</code>、<code>list_desktop</code>、<code>list_downloads</code>、<code>reveal_path</code>。</td></tr>
          <tr><td><code>macos-clipboard-notify</code></td><td>无</td><td><code>read_clipboard</code>、<code>write_clipboard</code>、<code>notify</code>。</td></tr>
          <tr><td><code>macos-safari-tabs</code></td><td>无</td><td><code>list_tabs</code>、<code>open_url</code>（校验 HTTP/HTTPS URL）。</td></tr>
          <tr><td><code>chrome-tabs</code></td><td>无</td><td><code>list_tabs</code>、<code>open_url</code>（读取窗口/标签索引与 URL）。</td></tr>
          <tr><td><code>git-essentials</code></td><td><code>--cwd</code></td><td>全部只读：<code>status</code>、<code>recent_log</code>、<code>diff_stat</code>、<code>branch_list</code>（固定 <code>--no-optional-locks</code>）。</td></tr>
          <tr><td><code>sqlite-explorer</code></td><td><code>--db-path</code></td><td>零外部驱动，自动检查表结构生成 <code>list_tables</code>、<code>list_*</code> 与主键 <code>get_*</code>。</td></tr>
          <tr><td><code>obsidian-vault</code></td><td><code>--vault-dir</code></td><td>直接操作 Markdown 无需启动 Obsidian；阻断路径遍历与符号链接；<code>upsert_note</code> 支持 <code>overwrite|append</code>。</td></tr>
          <tr><td><code>blender-headless</code></td><td>可选 <code>blenderPath</code></td><td><code>--background --factory-startup --disable-autoexec</code>，不接收用户脚本。</td></tr>
          <tr><td><code>libreoffice-headless</code></td><td>可选 <code>sofficePath</code></td><td>每次转换分配独立临时配置目录，支持 <code>pdf/txt/html/docx/csv</code>。</td></tr>
        </tbody>
      </table></div>
    `,
    bodyEn: `
      <h2 id="four-gateways">Four Native Protocol Gateways</h2>
      <ul>
        <li><strong>CLI</strong>: Named flags, <code>--input-json '&lt;obj&gt;'</code>, or stdin <code>--input-json -</code> (8 MiB limit; used automatically by the Python SDK).</li>
        <li><strong>MCP (<code>ec serve mcp &lt;id&gt;</code>)</strong>: stdio by default or <code>--http-port 0</code> for ephemeral loopback HTTP. Exposes tools plus <code>econnect://packages/&lt;id&gt;/{ir,skill,evidence}</code> resources and <code>use-&lt;id&gt;</code> prompts.</li>
        <li><strong>ACP (<code>ec serve acp &lt;id&gt;</code>)</strong>: stdio slash commands (<code>/help</code>, <code>/schema</code>, <code>/&lt;cap&gt; --flag value</code>) with host confirmation for destructive calls.</li>
        <li><strong>OpenAPI (<code>ec serve openapi [id|--all] --port 43902</code>)</strong>: Loopback-only by default with optional Bearer token (<code>--token</code> / <code>EC_OPENAPI_TOKEN</code>). Use <code>GET /openapi.json</code> for the document or <code>HEAD</code> for headers only. Send its previous <code>ETag</code> in <code>If-None-Match</code> to receive <code>304</code> when the document is unchanged. The gateway accepts <code>POST /capabilities/…</code> and <code>X-EC-Dry-Run: true</code>, and writes to <code>audit.sqlite</code> when hosted by the daemon.</li>
      </ul>

      <p>Pass <code>--state-dir &lt;dir&gt;</code> to an MCP, ACP or OpenAPI gateway to use a separate registry and receipt directory for that host. For example, run <code>ec serve acp --all --state-dir ./team-state</code>.</p>

      <h2 id="host-linker">Host Project Linking (<code>ec link</code>)</h2>
      <p>Previews by default and writes only with <code>--apply</code> across 4 targets: <code>.mcp.json</code>, <code>.cursor/mcp.json</code>, <code>.zed/settings.json</code>, and <code>skills/&lt;id&gt;/SKILL.md</code>. Preserves unrelated JSON keys, requires <code>--overwrite</code> to replace managed entries, and refuses stale plans or symlinked targets.</p>

      <h2 id="connecthub-10">ConnectHub: 10 Built-in Recipes</h2>
      <p>Requires a running daemon. Installs never overwrite existing IDs (use <code>--id</code> for additional instances) and enable CLI only by default: <code>macos-notes</code>, <code>macos-finder</code>, <code>macos-clipboard-notify</code>, <code>macos-safari-tabs</code>, <code>chrome-tabs</code>, <code>git-essentials</code> (<code>--cwd</code>), <code>sqlite-explorer</code> (<code>--db-path</code>), <code>obsidian-vault</code> (<code>--vault-dir</code>), <code>blender-headless</code>, and <code>libreoffice-headless</code>.</p>
    `,
  },

  {
    slug: 'receipts',
    num: '08',
    group: 'ops',
    titleZh: '持久回执、幂等键与 SQLite 审计',
    titleEn: 'Durable Receipts, Idempotency & Audit',
    summaryZh: 'v0.5.9 的调用回执、结果留存、按引用交接、异步任务、核对后重试与本地审计。',
    summaryEn: 'Call receipts, result retention, handoff by reference, async jobs, reviewed retries, and the local audit log in v0.5.9.',
    bodyZh: `
      <h2 id="call-once">幂等调用（<code>call-once</code>）与缓存规则</h2>
      <p><code>ec call-once &lt;key&gt; &lt;id&gt; &lt;capability&gt;</code> 将幂等键按「连接包 + 能力」存入状态目录的 <code>receipts.sqlite</code>。守护进程与直接运行的 CLI 共享同一状态目录时，会准确识别同一次调用：</p>
      <ul>
        <li><strong>首次仍在运行</strong>：重复请求直接报告正在运行的 <code>receiptId</code>，不重复触发驱动。</li>
        <li><strong>首次已完成</strong>：优先返回缓存结果；若结果超过 <strong>512 KiB</strong> 或无法序列化，重试仍报告原回执 ID 并跳过执行。</li>
        <li><strong>落盘同步分级</strong>：库运行在 SQLite WAL 模式。带幂等键的状态变更与异步任务编号在返回前执行 <code>synchronous=FULL</code>（macOS 同时启用 <code>fullfsync</code>）；普通无幂等键历史记录使用 <code>NORMAL</code> 以降低连续调用开销。</li>
      </ul>

      <h2 id="crash-unknown">独立锁文件、<code>unknown</code> 状态与 503 补记</h2>
      <ul>
        <li><strong>独立持有者锁（<code>receipts.sqlite.owners</code>）</strong>：首次创建持久回执时写入方持有独立 SQLite 锁；即使主库被其他事务占用，写入方崩溃退出也会立即释放该锁，让其他进程准确识别已停止的调用（不受 PID 复用干扰）。</li>
        <li><strong><code>unknown</code> 未知状态</strong>：若写操作发出后报错，或执行进程在记录终态前意外退出，回执标记为 <code>unknown</code>。此时应先运行 <code>ec receipt &lt;receiptId&gt; --json</code>（或 <code>ec receipt --state unknown --json</code>）并人工核对目标软件实际结果；确认必须重跑时，在原 <code>call-once</code> 命令上加 <code>--retry-of &lt;已核对的回执ID&gt;</code>，保留原键和参数。同一张回执最多产生一次后续调用。</li>
        <li><strong>503 暂不可写后台补记</strong>：调用结束时若回执库暂时无法写入，调用方会收到携带 <code>receiptId</code> 的 503 错误；原执行进程可在后台补记。已核实但暂存于原写入进程的终态会注明 <code>writer-checkpoint</code>；已派发且无法核实时才使用 <code>unknown</code>。</li>
      </ul>

      <h2 id="receipt-wait">断联找回与等待终态</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · 找回与等待回执</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code># 调用方在收到 receiptId 前断开连接时，用原幂等键找回并等待终态
pnpm --silent ec receipt-key git-status-01 demo-git status --wait 30000 --json

# 已知 receiptId 直接等待（早于创建也可等待；读到终态时退出码为 0）
pnpm --silent ec receipt &lt;receiptId&gt; --wait 30000 --json</code></pre></div>
      <p>按键等待时，首次查到的 <code>receiptId</code> 会被固定，即使随后发生显式重试，等待者仍只跟踪原调用状态；超时或按 Ctrl+C 仅结束观察。Control MCP 的 <code>ec_get_receipt</code> 同样支持 <code>waitMs</code>。</p>

      <h2 id="receipt-reference">结果留存与回执引用</h2>
      <ul>
        <li>在「能力试调」启用「保存调用结果」，或为普通 CLI 调用加 <code>--retain-result</code>，可保留符合条件的成功结果。完整调用记录序列化上限为 512 KiB。</li>
        <li>使用 <code>ec receipt &lt;receiptId&gt; --result --json</code> 读取已留存的结果。<code>resultAvailable</code> 标记正文是否可读，<code>cachedResult</code> 是留存记录，<code>resultEvidence</code> 说明核验来源。</li>
        <li>用 <code>ec receipt &lt;receiptId&gt; --reference</code> 导出一张回执的身份，再用 <code>ec receipt-ref ref.json --wait 30000 --result --json</code> 在另一终端读取同一尝试。<code>--print-receipt-ref</code> 可在受理后提前把引用输出到标准错误。</li>
        <li>在 Studio 可用「审批与审计」→「任务回执」查询 ID，再点「读取原调用结果」。复制的回执链接依赖同一个已登录 Studio 和状态目录。</li>
      </ul>
      <p><a href="../examples/?doc=receipt-replay">实操示例 · 复用并读取原回执 →</a></p>

      <h2 id="async-jobs">查阅异步任务</h2>
      <p>在「审批与审计」→「任务回执」切到「异步任务」，按状态或远端任务编号查找，从任务可以回到原调用回执。终端可用 <code>ec jobs --json</code>，或加 <code>--state all</code> 查看已结束的任务。</p>

      <h2 id="audit-sqlite">SQLite WAL 调用审计（<code>audit.sqlite</code>）</h2>
      <p>所有已完成、已拦截或失败调用写入状态目录的 <code>audit.sqlite</code>（默认保留最近 <strong>1,000 条</strong>记录，守护进程重启后仍可查询）。记录包含调用参数与证据，按本地敏感数据处理。可通过 Studio 界面或 <code>GET /api/audit?protocol=...&amp;packageId=...&amp;limit=...</code> 筛选查询。待审批请求不跨守护进程重启保留。</p>
    `,
    bodyEn: `
      <h2 id="call-once">Idempotent Invocations (<code>call-once</code>)</h2>
      <p><code>ec call-once &lt;key&gt; &lt;id&gt; &lt;capability&gt;</code> stores keys per package + capability inside <code>receipts.sqlite</code>, shared between the daemon and direct CLI processes.</p>
      <ul>
        <li><strong>In-flight deduplication</strong>: Concurrent retries return the running <code>receiptId</code> without re-running the driver.</li>
        <li><strong>Cached completion</strong>: Completed calls replay cached output up to <strong>512 KiB</strong>; larger/unserializable results report the original receipt ID and skip re-execution.</li>
        <li><strong>Sync durability</strong>: SQLite WAL mode uses <code>synchronous=FULL</code> (+ macOS <code>fullfsync</code>) for idempotent state transitions and async job handles, while normal history rows use <code>NORMAL</code>.</li>
      </ul>

      <h2 id="crash-unknown">Owner Locks, <code>unknown</code> State & 503 Backfill</h2>
      <ul>
        <li><strong><code>receipts.sqlite.owners</code></strong>: Writers hold an independent lock so crashing writers are detected reliably even under PID reuse or main-DB contention.</li>
        <li><strong><code>unknown</code> reconciliation</strong>: Dispatched writes that fail ambiguously or crash before recording are marked <code>unknown</code>. Inspect with <code>ec receipt --state unknown --json</code>, verify the target app, and use <code>--retry-of &lt;reviewed-receipt-id&gt;</code> on the original <code>call-once</code> if you need a new attempt. Keep the original key and inputs. Only one follow-up attempt can be created from that receipt.</li>
        <li><strong>503 backfill</strong>: Temporary receipt-store write failures return 503 with the <code>receiptId</code> while the original writer may backfill. A confirmed outcome temporarily available from that writer is marked <code>writer-checkpoint</code>. A dispatched call whose outcome cannot be confirmed remains <code>unknown</code>.</li>
      </ul>

      <h2 id="receipt-wait">Key Lookup & Waiting</h2>
      <p>Use <code>ec receipt-key &lt;key&gt; &lt;id&gt; &lt;cap&gt; --wait 30000 --json</code> or Control MCP <code>ec_get_receipt(waitMs)</code>. Waiting pins the first discovered <code>receiptId</code> and exits 0 upon reaching a terminal state (check <code>state</code> for outcome).</p>

      <h2 id="receipt-reference">Retain results and hand off a receipt reference</h2>
      <ul>
        <li>Choose Save Call Result (保存调用结果) in Capability Playground, or pass <code>--retain-result</code> on a regular CLI call, to retain eligible successful results. The serialized call record is limited to 512 KiB.</li>
        <li>Read it with <code>ec receipt &lt;receiptId&gt; --result --json</code>. <code>resultAvailable</code> indicates whether the body can be read, <code>cachedResult</code> holds the record, and <code>resultEvidence</code> identifies its provenance.</li>
        <li>Use <code>ec receipt &lt;receiptId&gt; --reference</code> to export one attempt and <code>ec receipt-ref ref.json --wait 30000 --result --json</code> to read it from another terminal. Use <code>--print-receipt-ref</code> to receive the reference on stderr when the call is admitted.</li>
        <li>In Studio, search by ID in Approvals &amp; Audit → Task Receipts and choose Read Original Result. A copied receipt link requires the same signed-in Studio and state directory.</li>
      </ul>
      <p><a href="../examples/?doc=receipt-replay">Example · Replay and read the original receipt →</a></p>

      <h2 id="async-jobs">Inspect asynchronous jobs</h2>
      <p>In Approvals &amp; Audit → Task Receipts, switch to Async Jobs to find a job and open its parent receipt. Run <code>ec jobs --json</code> in a terminal, or add <code>--state all</code> to include completed jobs.</p>

      <h2 id="audit-sqlite">SQLite WAL Audit Log (<code>audit.sqlite</code>)</h2>
      <p>Retains the 1,000 most recent completed, denied, or failed records across daemon restarts. Query via Studio or <code>GET /api/audit?protocol=...&amp;packageId=...&amp;limit=...</code>. Pending approvals do not persist across restarts.</p>
    `,
  },

  {
    slug: 'toolkits',
    num: '09',
    group: 'ops',
    titleZh: '独立工具包：导出、导入、升级与回退',
    titleEn: 'Portable Toolkits: Export, Upgrade & Rollback',
    summaryZh: '原子暂存发布与中断恢复、可取消操作令牌、跨机批量导入与安装编号、带 --keep-previous 去重还原点的事务升级以及原子回退。',
    summaryEn: 'Atomic staging & crash recovery, cancellable HTTP operations, cross-machine import & installation receipts, guarded upgrades with deduplicated rollback points, and atomic rollback.',
    bodyZh: `
      <h2 id="atomic-export">一、独立导出、校验与中断恢复</h2>
      <p><code>ec export &lt;id&gt; --out &lt;empty-dir&gt; --target all</code> 生成包含 ConnectIR、打包运行时、所需原生探针及各已启用协议入口（<code>bin/cli.mjs</code>、<code>src/mcp-server.mjs</code>、<code>src/acp-agent.mjs</code>、<code>src/openapi-server.mjs</code>）的独立目录。</p>
      <ul>
        <li><strong>原子暂存发布</strong>：导出器先暂存并校验完整清单，再通过排他重命名发布（或在无排他重命名支持时按原地发布写入，确保<strong>主 IR 最后就位</strong>；恢复现场保留在 <code>.ec-toolkit-pending</code>）。</li>
        <li><strong>校验与移动</strong>：运行 <code>ec check-package &lt;目录&gt; --json</code> 或 <code>node scripts/invoke.mjs --check</code> 核对清单摘要、权限与跨包依赖；移动目录后用 <code>ec toolkit-config &lt;目录&gt; --protocol mcp</code> 或 <code>node scripts/invoke.mjs --client-config mcp|acp</code> 刷新绝对路径配置。</li>
        <li><strong>中断恢复与冲突现场保留</strong>：中断后运行 <code>ec recover-toolkit &lt;目录&gt; --json</code> 从暂存原件续跑；需保留冲突现场时加 <code>--to &lt;另一个目录&gt;</code>（按原字节归档加 <code>--exact</code>）。支持 Ctrl+C 与 HTTP 取消（先 <code>POST /api/toolkits/operations</code> 取一次性 ID，经 <code>X-EC-Toolkit-Operation</code> 传入，用 <code>DELETE /api/toolkits/operations/&lt;id&gt;</code> 取消，未开始预约 60 秒失效）。</li>
      </ul>

      <h2 id="cross-machine-import">二、跨机导入、安装记录与撤回</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · 预览并导入 / 分页查询 / 撤回</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code># 1. 预览新增与复用连接包，再按双版本条件一次提交
pnpm --silent ec import-toolkit ./kit --json
pnpm ec import-toolkit ./kit --apply --if-catalog &lt;beforeRev&gt; --if-toolkit &lt;kitRev&gt;

# 2. 查询本地安装编号（支持 --history 分页）
pnpm --silent ec toolkit-installations --history --limit 30 --json
pnpm --silent ec toolkit-installations &lt;installationId&gt; --json

# 3. 预览并撤回（保留原有/编辑/被其他工作流引用的依赖）
pnpm --silent ec uninstall-toolkit &lt;installationId&gt; --json
pnpm ec uninstall-toolkit &lt;installationId&gt; --apply --if-plan &lt;planRevision&gt;</code></pre></div>
      <p>导入的定义与安装编号 <code>installationId</code> 在同一事务中写入状态目录的 <code>packages/.ec-imports.sqlite</code>（迁移整个注册表时应包含隐藏文件）；同名定义冲突或隔离时整组停止。</p>

      <h2 id="upgrade-rollback">三、事务升级、去重还原点与安全回退</h2>
      <div class="doc-code"><div class="doc-code-bar"><span>Shell · 保留上一版还原点并升级 / 检查与回退</span><button type="button" class="btn-sm" data-doc-copy>复制</button></div><pre><code># 预览版本差异（新增/更新/复用/移除及能力与协议差异）
pnpm --silent ec upgrade-toolkit &lt;oldInstId&gt; ./kit-v2 --keep-previous --json
pnpm ec upgrade-toolkit &lt;oldInstId&gt; ./kit-v2 --keep-previous --apply \
  --if-plan &lt;planRev&gt; --if-toolkit &lt;kitRev&gt;

# 源目录移走或响应丢失时，省略目录即可找回已提交的升级回执
pnpm --silent ec upgrade-toolkit &lt;oldInstId&gt; --json

# 查看或提前释放本地还原点
pnpm --silent ec rollback-point &lt;newInstId&gt; --json
pnpm ec rollback-point &lt;newInstId&gt; --discard

# 预览并回退到直接上一版（可利用本地还原点、现有定义或传入原版目录）
pnpm --silent ec rollback-toolkit &lt;newInstId&gt; --json
pnpm ec rollback-toolkit &lt;newInstId&gt; --apply --if-plan &lt;planRev&gt; --if-toolkit &lt;kitRev&gt;</code></pre></div>
      <p><code>--keep-previous</code> 在本地状态库中去重保存上一版完整定义；HTTP 对应 <code>POST /api/toolkits/upgrade</code>、<code>POST /api/toolkits/rollback</code> 及 <code>GET|DELETE /api/toolkits/installations/&lt;id&gt;/rollback-point</code>；Control MCP 对应 <code>ec_upgrade_toolkit</code>、<code>ec_rollback_toolkit</code> 与 <code>ec_toolkit_rollback_point</code>。</p>
    `,
    bodyEn: `
      <h2 id="atomic-export">1. Atomic Export, Verification & Recovery</h2>
      <p><code>ec export &lt;id&gt; --out &lt;empty-dir&gt; --target all</code> bundles ConnectIR, JS runtime, native probe (if needed), and standalone <code>bin/cli.mjs</code>, <code>src/mcp-server.mjs</code>, <code>src/acp-agent.mjs</code>, and <code>src/openapi-server.mjs</code> entrypoints.</p>
      <ul>
        <li>Stages and verifies the full manifest before atomic publish (writing the primary IR last; pending in-place publishes use <code>.ec-toolkit-pending</code>).</li>
        <li>Resume interrupted publishes with <code>ec recover-toolkit &lt;dir&gt;</code> or fork to a clean copy via <code>--to &lt;other&gt;</code> (<code>--exact</code> preserves byte-for-byte archives).</li>
        <li>Cancel in-flight HTTP export/recovery via <code>POST /api/toolkits/operations</code> + <code>X-EC-Toolkit-Operation</code> header + <code>DELETE /api/toolkits/operations/&lt;id&gt;</code>.</li>
      </ul>

      <h2 id="cross-machine-import">2. Cross-Machine Import, Installations & Uninstall</h2>
      <p><code>ec import-toolkit ./kit --apply --if-catalog &lt;rev&gt; --if-toolkit &lt;rev&gt;</code> registers the full dependency tree atomically into <code>packages/.ec-imports.sqlite</code> and returns a local <code>installationId</code>. List installations with cursor pagination (<code>ec toolkit-installations --history --limit 30 --cursor &lt;c&gt;</code>) and safely uninstall via <code>ec uninstall-toolkit &lt;instId&gt; --apply --if-plan &lt;rev&gt;</code> while preserving edited or shared dependencies.</p>

      <h2 id="upgrade-rollback">3. Guarded Upgrades, Rollback Points & Rollback</h2>
      <p>Preview and apply transactional upgrades with <code>ec upgrade-toolkit &lt;oldInstId&gt; ./kit-v2 --keep-previous --apply --if-plan ... --if-toolkit ...</code>. Retained deduplicated predecessor definitions can be inspected or freed via <code>ec rollback-point &lt;instId&gt; [--discard]</code>, and restored via <code>ec rollback-toolkit &lt;instId&gt; [./old-kit] --apply ...</code> (also exposed across HTTP APIs, Control MCP, and Möbius 2.0 Studio).</p>
    `,
  },

  {
    slug: 'studio-security',
    num: '10',
    group: 'ops',
    titleZh: 'Möbius 2.0 Studio、控制面与安全模型',
    titleEn: 'Möbius 2.0 Studio, Control Plane & Security',
    summaryZh: '新版 Studio 的六个工作区、连接详情与审批中心，以及体检、注册表和本地权限的使用说明。',
    summaryEn: 'The current six Studio workspaces, package details, the approval center, health checks, and local permissions.',
    bodyZh: `
      <h2 id="studio-views">Studio 工作区导航</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>工作区</th><th>可完成的任务</th></tr></thead>
        <tbody>
          <tr><td>总览</td><td>查看连接数、能力数、协议出口、待审批项、连接拓扑和近期活动。</td></tr>
          <tr><td>开始连接</td><td>导入受信任的本机应用、命令或 API，或选用 ConnectHub 配方。检查能力后选择要开放的协议。</td></tr>
          <tr><td>我的连接</td><td>从左侧选连接包，在右侧切换「能力与证据」「接入 Agent」「文档」「体检与预演」和「导出」。</td></tr>
          <tr><td>能力试调</td><td>选择能力、填写表单或 JSON，先安全预演再执行。可保存调用结果、按幂等键找回或等待同一次调用。</td></tr>
          <tr><td>审批与审计</td><td>在「审批队列」「调用审计」「任务回执」之间切换。在任务回执可查调用、异步任务和原始结果。</td></tr>
          <tr><td>拆解实验室</td><td>检查分层发现证据、调整 ConnectIR 草案，再验证目标连接。</td></tr>
        </tbody>
      </table></div>
      <figure class="doc-figure">
        <a href="../#studio-shots">
          <img src="../assets/studio-matrix-light.png" class="doc-shot-light" width="1440" height="960" loading="lazy" alt="新版 Studio 的我的连接界面，左侧连接列表和右侧能力详情">
          <img src="../assets/studio-matrix-dark.png" class="doc-shot-dark" width="1440" height="960" loading="lazy" alt="新版 Studio 的我的连接界面，左侧连接列表和右侧能力详情">
        </a>
        <figcaption>「我的连接」实机截图 · macOS · v0.5.0。点击查看完整截图组。</figcaption>
      </figure>
      <h3 id="studio-operations">连接和回执的常用路径</h3>
      <ul>
        <li>在「我的连接」从列表选一项，使用「精修 IR / 编排流水线」修改定义。发生并发冲突时可保留草稿并载入最新版本。同页的「工具包」菜单可导入、恢复或查看安装记录。</li>
        <li>在「审批与审计」的回执详情可复制 ID、读取原调用结果、查看调用审计。需要重试时，在「能力试调」的「幂等调用」内按原键查回执并核对目标实际状态，然后按所选回执提交。</li>
        <li>macOS 按 <kbd>⌘K</kbd>、Windows 或 Linux 按 <kbd>Ctrl+K</kbd> 打开命令面板。右上可选浅色、深色和跟随系统。</li>
      </ul>
      <p><a href="../examples/?doc=first-call#studio-path">跟着示例走一遍能力试调 →</a></p>

      <h2 id="health-verify">健康体检（<code>ec doctor</code>）与契约验证（<code>ec verify</code>）</h2>
      <ul>
        <li><code>ec doctor [id] --json</code>：检查本机绑定与可验证证据坐标；绑定不可用标为 <code>broken</code>（退出码 1），证据漂移或无可静态检查坐标标为 <code>degraded</code>。注意健康仅代表静态检查通过，不代表目标服务已启动。</li>
        <li><code>ec verify [id] [--live-read-only] --json</code>：默认执行确定性示例输入与驱动预演（不触碰目标）。开启 <code>--live-read-only</code> 后仅对符合条件的只读能力实跑核验，<strong>写入、自定义脚本及非 <code>AXReadValue</code> 的 AX 操作永不执行</strong>。</li>
        <li><strong>注册表读取观测</strong>：<code>GET /api/health</code> 的 <code>registryObservation</code> 反映快照状态；目录暂时不可读时守护进程保留上一份完整快照，暂停发布依赖注册表的动态工具，仍继续提供回执查询与工具包恢复，待恢复完整快照后自动重新开放。</li>
      </ul>

      <h2 id="security-model">安全模型与诚实边界</h2>
      <div class="doc-callout is-warn">
        <strong>本地受信任模型声明</strong>
        <ul>
          <li>驱动绑定以当前本地用户进程权限执行，<strong>环回监听（127.0.0.1）不等于多租户隔离沙箱</strong>。请只导入、安装并启用你信任的软件与连接包。</li>
          <li>能力的 <code>read-only</code> 声明不能替代目标软件自身的系统权限；macOS 自动化与辅助功能调用仍受系统 TCC 隐私授权约束。</li>
          <li>独立导出脱离守护进程直接走本地驱动，守护进程的审批策略仅对经过守护进程的调用生效。</li>
          <li>分享导出工具包或启用 MCP <code>econnect://packages/&lt;id&gt;/ir</code> 资源前，请检查其中是否包含本机绝对路径或敏感配置值。</li>
        </ul>
      </div>
    `,
    bodyEn: `
      <h2 id="studio-views">Studio workspace navigation</h2>
      <div class="doc-table-wrap"><table class="doc-table">
        <thead><tr><th>Workspace</th><th>What to do here</th></tr></thead>
        <tbody>
          <tr><td>Overview (总览)</td><td>Review connection counts, capabilities, active protocols, pending approvals, topology, and recent activity.</td></tr>
          <tr><td>Start Connect (开始连接)</td><td>Import a trusted local app, CLI, or API, or pick a ConnectHub recipe. Review capabilities before enabling protocols.</td></tr>
          <tr><td>My Connections (我的连接)</td><td>Choose a package from the left. Use its detail tabs for evidence, agent configuration, generated docs, checks, and export.</td></tr>
          <tr><td>Capability Playground (能力试调)</td><td>Choose a capability and enter form or JSON input. Preview before running, then retain the result or join an in-flight call by key.</td></tr>
          <tr><td>Approvals &amp; Audit (审批与审计)</td><td>Switch between the approval queue, call audit, and task receipts. The latter includes async jobs and original results.</td></tr>
          <tr><td>Deconstruction Lab (拆解实验室)</td><td>Review layered discovery evidence and validate a ConnectIR draft before exposing it.</td></tr>
        </tbody>
      </table></div>
      <figure class="doc-figure">
        <a href="../#studio-shots">
          <img src="../assets/studio-matrix-light.png" class="doc-shot-light" width="1440" height="960" loading="lazy" alt="My Connections in Studio with a package list and capability details">
          <img src="../assets/studio-matrix-dark.png" class="doc-shot-dark" width="1440" height="960" loading="lazy" alt="My Connections in Studio with a package list and capability details">
        </a>
        <figcaption>My Connections on macOS v0.5.0. Open the screenshot gallery for other views.</figcaption>
      </figure>
      <h3 id="studio-operations">Common connection and receipt paths</h3>
      <ul>
        <li>In My Connections, select a package and open the IR and pipeline editor (精修 IR / 编排流水线). If the revision changes, keep your draft and load the latest version. The Toolkits menu supports import, recovery, and installation history.</li>
        <li>Open a receipt in Approvals &amp; Audit to copy its ID, read the original result, or inspect the audit. For a retry, look up the original key from Capability Playground, verify the target state, then retry against the reviewed receipt.</li>
        <li>Use <kbd>⌘K</kbd> on macOS or <kbd>Ctrl+K</kbd> on Windows and Linux to open the command palette. The top bar provides light, dark, and system themes.</li>
      </ul>
      <p><a href="../examples/?doc=first-call#studio-path">Follow the capability playground example →</a></p>

      <h2 id="health-verify">Health Doctor & Contract Verification</h2>
      <ul>
        <li><code>ec doctor</code> flags missing/broken bindings as <code>broken</code> (exit code 1) and drifted evidence as <code>degraded</code>.</li>
        <li><code>ec verify</code> runs deterministic dry-runs by default; <code>--live-read-only</code> tests eligible read-only capabilities while never running writes, custom scripts, or non-<code>AXReadValue</code> AX operations.</li>
        <li><code>GET /api/health</code> exposes <code>registryObservation</code>; during transient read faults, receipts and toolkit recovery remain available while dynamic registry tools pause safely.</li>
      </ul>

      <h2 id="security-model">Security Model & Honest Boundaries</h2>
      <div class="doc-callout is-warn">
        <strong>Local Trust Model</strong>
        <ul>
          <li>Bindings execute with local user privileges; loopback binding is not a multi-tenant sandbox. Only ingest and run trusted software.</li>
          <li>A capability's <code>read-only</code> tag does not replace OS permissions (macOS Automation / Accessibility).</li>
          <li>Standalone exports invoke local drivers directly without daemon approval policies. Review local paths and config values before sharing toolkits or exposing <code>econnect://</code> IR resources.</li>
        </ul>
      </div>
    `,
  },
];
