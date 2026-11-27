// The same verified command blocks are used in both languages.
(() => {
  'use strict';

  const code = (label, command) => {
    const escaped = command.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `<div class="doc-code">
      <div class="doc-code-bar"><span>${label}</span><button type="button" class="btn-sm" data-doc-copy></button></div>
      <pre><code>${escaped}</code></pre>
    </div>`;
  };

  const createRepo = `demo_dir=$(mktemp -d)
git init -q -b main "$demo_dir/project"
ec hub install git-essentials --id demo-git --name "Git Demo" --cwd "$demo_dir/project" --json`;
  const dryRun = 'ec call demo-git status --dry-run --json';
  const call = 'ec call demo-git status --json';
  const replay = `ec call-once git-status-01 demo-git status --json
ec call-once git-status-01 demo-git status --json`;
  const readReceipt = `ec receipt-key git-status-01 demo-git status --reference > "$demo_dir/receipt.json"
ec receipt-ref "$demo_dir/receipt.json" --result --json`;
  const planHost = `ec toggle demo-git --mcp on
ec link --dir "$demo_dir/project" --targets mcp-json --pkg demo-git --json`;
  const writeHost = `ec link --dir "$demo_dir/project" --targets mcp-json --pkg demo-git --apply --json
cat "$demo_dir/project/.mcp.json"`;
  const exportToolkit = 'ec export demo-git --out "$demo_dir/git-toolkit" --target cli --json';
  const runToolkit = `(
  cd "$demo_dir/git-toolkit"
  node scripts/invoke.mjs --check
  node bin/cli.mjs status --input-json '{}' --json
)`;

  window.EC_EXAMPLES = [
    {
      slug: 'overview', num: '01', group: 'recipes',
      titleZh: 'EverythingConnect 实操手册',
      titleEn: 'EverythingConnect Cookbook',
      summaryZh: '用一份临时 Git 仓库跑通 v0.5.1 的能力试调、回执查询、MCP 配置和独立导出。',
      summaryEn: 'Use a temporary Git repository to try capability calls, receipt lookup, MCP configuration, and standalone export in v0.5.1.',
      bodyZh: `
        <h2 id="before-you-start">开始前</h2>
        <p>先启动 EverythingConnect Studio，并在终端确认 <code>ec --version</code> 输出 <code>0.5.1</code>。安装和 CLI 路径见<a href="../docs/?doc=quickstart#release-install">安装指南</a>。命令块使用 macOS 的 Bash 或 Zsh 和 Git，独立工具包示例另需 Node.js 24.10+。</p>
        <p>从第一项开始，并在同一个终端继续后面的命令。所有示例共用临时目录变量 <code>demo_dir</code> 和连接包 <code>demo-git</code>。已有同名连接时可换用一个新 ID，并在后续命令中沿用它。</p>
        <h2 id="recipes">操作路线</h2>
        <div class="doc-index-grid">
          <a class="doc-index-card" href="?doc=first-call" data-doc-jump="first-call"><strong>试调一个本地能力</strong><span>装入 Git Essentials，先预演，再读取 Git 状态。</span></a>
          <a class="doc-index-card" href="?doc=receipt-replay" data-doc-jump="receipt-replay"><strong>找回同一次调用的结果</strong><span>验证幂等复用，并在 CLI 和 Studio 核对同一张回执。</span></a>
          <a class="doc-index-card" href="?doc=host-config" data-doc-jump="host-config"><strong>生成 MCP 宿主配置</strong><span>预览并写入项目的 .mcp.json。</span></a>
          <a class="doc-index-card" href="?doc=portable-toolkit" data-doc-jump="portable-toolkit"><strong>导出独立 CLI 工具包</strong><span>核验清单，并用独立入口运行 Git status。</span></a>
        </div>`,
      bodyEn: `
        <h2 id="before-you-start">Before you start</h2>
        <p>Open EverythingConnect Studio and verify that <code>ec --version</code> prints <code>0.5.1</code>. See the <a href="../docs/?doc=quickstart#release-install">installation guide</a> for the CLI path. These commands use Bash or Zsh and Git on macOS. The standalone toolkit also requires Node.js 24.10 or later.</p>
        <p>Start with the first example and keep using the same terminal. The examples share the <code>demo_dir</code> shell variable and the <code>demo-git</code> package. If that package ID is already in use, choose a new ID and use it throughout.</p>
        <h2 id="recipes">Recipes</h2>
        <div class="doc-index-grid">
          <a class="doc-index-card" href="?doc=first-call" data-doc-jump="first-call"><strong>Try a local capability</strong><span>Install Git Essentials, preview a call, and read Git status.</span></a>
          <a class="doc-index-card" href="?doc=receipt-replay" data-doc-jump="receipt-replay"><strong>Recover the result of a call</strong><span>Check replay and read the same receipt from the CLI and Studio.</span></a>
          <a class="doc-index-card" href="?doc=host-config" data-doc-jump="host-config"><strong>Generate an MCP host config</strong><span>Preview and write the project's .mcp.json.</span></a>
          <a class="doc-index-card" href="?doc=portable-toolkit" data-doc-jump="portable-toolkit"><strong>Export a standalone CLI toolkit</strong><span>Verify the manifest and run Git status from the exported entry point.</span></a>
        </div>`,
    },
    {
      slug: 'first-call', num: '02', group: 'recipes',
      titleZh: '试调一个本地能力',
      titleEn: 'Try a Local Capability',
      summaryZh: '把 Git Essentials 连接到临时仓库，检查 Git status 的命令和输出。',
      summaryEn: 'Connect Git Essentials to a temporary repository and inspect the command and output for Git status.',
      bodyZh: `
        <h2 id="install-recipe">创建仓库并安装配方</h2>
        <p>打开 Studio，让 CLI 与 Studio 使用同一状态目录，然后用下面的命令准备临时仓库。</p>
        ${code('Shell · 临时 Git 仓库', createRepo)}
        <h2 id="preview-and-call">预演并运行</h2>
        ${code('Shell · 预演', dryRun)}
        <p>预演应返回 <code>dryRun: true</code>。输出列出 <code>git</code>、参数和临时仓库路径。</p>
        ${code('Shell · 只读执行', call)}
        <p>成功时返回 <code>ok: true</code>，<code>output</code> 显示当前分支 <code>main</code> 及工作树状态。</p>
        <h2 id="studio-path">在 Studio 里走同一路径</h2>
        <p>点「我的连接」→「Git Demo」，在「能力与证据」选择「Git status」，点「前往调试」。在「能力试调」中开启「Dry-Run 安全预演」并点「执行调用」。核对输出的命令后，关闭预演开关，再点「执行调用」读取 Git 状态。</p>
        <p><a href="../docs/?doc=studio-security#studio-views">Studio 工作区指南 →</a></p>`,
      bodyEn: `
        <h2 id="install-recipe">Create a repository and install the recipe</h2>
        <p>Open Studio and use the same state directory in Studio and the CLI.</p>
        ${code('Shell · Temporary Git repository', createRepo)}
        <h2 id="preview-and-call">Preview and run</h2>
        ${code('Shell · Preview', dryRun)}
        <p>The response should include <code>dryRun: true</code>. The preview shows <code>git</code>, its arguments, and the temporary repository directory.</p>
        ${code('Shell · Read-only call', call)}
        <p>A successful call returns <code>ok: true</code>. The <code>output</code> reports the <code>main</code> branch and working tree status.</p>
        <h2 id="studio-path">Follow the same path in Studio</h2>
        <p>In My Connections (我的连接), open Git Demo. Select Git status under Capabilities &amp; Evidence (能力与证据), then choose Go to Debug (前往调试). In Capability Playground (能力试调), turn on Dry-Run and click Run (执行调用). Review the command, then turn off Dry-Run and click Run again to read Git status.</p>
        <p><a href="../docs/?doc=studio-security#studio-views">Studio workspace guide →</a></p>`,
    },
    {
      slug: 'receipt-replay', num: '03', group: 'recipes',
      titleZh: '找回同一次调用的结果',
      titleEn: 'Recover a Call Result',
      summaryZh: '用相同幂等键调用两次，再把原回执的引用交给另一条命令或在 Studio 查阅。',
      summaryEn: 'Call twice with one idempotency key, then read the original receipt by reference or look it up in Studio.',
      bodyZh: `
        <h2 id="replay">核对幂等复用</h2>
        <p>沿用<a href="?doc=first-call" data-doc-jump="first-call">第一项的 Git Demo</a>。</p>
        ${code('Shell · 同一个幂等键', replay)}
        <p>两次响应的 <code>receiptId</code> 相同，第二次带 <code>deduplicated: true</code>。</p>
        <h2 id="receipt-reference">读取原回执与结果</h2>
        ${code('Shell · 复制回执引用并读取', readReceipt)}
        <p>查到的 <code>id</code> 应与首次响应一致，状态为 <code>completed</code>。<code>resultAvailable: true</code> 时可在 <code>cachedResult.output</code> 看到原始输出。</p>
        <p>在 Studio 打开「审批与审计」→「任务回执」。粘贴 <code>receiptId</code> 查询，再点「读取原调用结果」。</p>
        <p><a href="../docs/?doc=receipts#receipt-reference">回执、结果留存与重试 →</a></p>`,
      bodyEn: `
        <h2 id="replay">Verify the replay</h2>
        <p>Use the <a href="?doc=first-call" data-doc-jump="first-call">Git Demo package from the first recipe</a>.</p>
        ${code('Shell · One idempotency key', replay)}
        <p>Both responses carry the same <code>receiptId</code>. The second also has <code>deduplicated: true</code>.</p>
        <h2 id="receipt-reference">Read the original receipt and result</h2>
        ${code('Shell · Export a reference and read it', readReceipt)}
        <p>The returned <code>id</code> matches the first call and <code>state</code> is <code>completed</code>. With <code>resultAvailable: true</code>, <code>cachedResult.output</code> contains the original output.</p>
        <p>In Studio, open Approvals &amp; Audit (审批与审计) → Task Receipts (任务回执). Search for the <code>receiptId</code> and choose Read Original Result (读取原调用结果).</p>
        <p><a href="../docs/?doc=receipts#receipt-reference">Receipts, result retention, and retries →</a></p>`,
    },
    {
      slug: 'host-config', num: '04', group: 'recipes',
      titleZh: '生成 MCP 宿主配置',
      titleEn: 'Generate an MCP Host Config',
      summaryZh: '为 Git Demo 启用 MCP，并在临时 Git 项目中预览和写入 .mcp.json。',
      summaryEn: 'Enable MCP for Git Demo, then preview and write .mcp.json in the temporary Git project.',
      bodyZh: `
        <h2 id="preview-host">启用 MCP 并预览</h2>
        <p>继续使用第一项创建的连接包和临时项目。</p>
        ${code('Shell · 预览配置', planHost)}
        <p>预览返回 <code>targetDir</code> 和 <code>files</code>。检查计划中是否有 <code>.mcp.json</code>。</p>
        <h2 id="apply-host">写入示例项目</h2>
        ${code('Shell · 写入并检查', writeHost)}
        <p>文件包含 <code>mcpServers.demo-git</code>，启动参数指向 <code>serve mcp demo-git</code>。在实际项目中先检查预览，再决定是否应用。</p>
        <p>在 Studio，可在「我的连接」选择「接入 Agent」查看配置，或用「批量写入宿主配置」预览项目级变更。</p>
        <p><a href="../docs/?doc=gateways">网关与宿主配置参考 →</a></p>`,
      bodyEn: `
        <h2 id="preview-host">Enable MCP and preview</h2>
        <p>Keep using the package and temporary project from the first recipe.</p>
        ${code('Shell · Preview the configuration', planHost)}
        <p>The preview returns <code>targetDir</code> and <code>files</code>. Check that the plan includes <code>.mcp.json</code>.</p>
        <h2 id="apply-host">Write to the example project</h2>
        ${code('Shell · Apply and inspect', writeHost)}
        <p>The file contains <code>mcpServers.demo-git</code>, with launch arguments for <code>serve mcp demo-git</code>. Review the plan before applying it in a real project.</p>
        <p>In My Connections (我的连接), choose Connect to Agent (接入 Agent) to view a package's configuration, or use Batch Host Configuration (批量写入宿主配置) to preview project-wide changes.</p>
        <p><a href="../docs/?doc=gateways">Gateway and host configuration reference →</a></p>`,
    },
    {
      slug: 'portable-toolkit', num: '05', group: 'recipes',
      titleZh: '导出独立 CLI 工具包',
      titleEn: 'Export a Standalone CLI Toolkit',
      summaryZh: '把 Git Demo 导出为独立 CLI，校验文件，再用导出的入口运行只读调用。',
      summaryEn: 'Export Git Demo as a standalone CLI, verify its files, and make a read-only call from the packaged entry point.',
      bodyZh: `
        <h2 id="export">导出到新目录</h2>
        ${code('Shell · 导出 CLI', exportToolkit)}
        <p>目标是临时目录中的 <code>git-toolkit</code>。再次导出时选一个空的新目录。</p>
        <h2 id="standalone-run">校验并运行</h2>
        ${code('Shell · 独立运行', runToolkit)}
        <p>完整性校验返回 <code>ok: true</code>，<code>protocols</code> 包含 <code>cli</code>，随后可看到 Git 状态。工具包在本机使用原绑定的 Git 和仓库路径。迁移至其他机器时，先检查绑定所指向的目录。</p>
        <p><a href="../docs/?doc=toolkits">工具包导出、导入与回退 →</a></p>`,
      bodyEn: `
        <h2 id="export">Export to a new directory</h2>
        ${code('Shell · Export CLI', exportToolkit)}
        <p>The target is <code>git-toolkit</code> under the temporary directory. Use a new empty destination to export again.</p>
        <h2 id="standalone-run">Verify and run</h2>
        ${code('Shell · Run the standalone toolkit', runToolkit)}
        <p>The integrity check returns <code>ok: true</code> and lists <code>cli</code> under <code>protocols</code>. The next command prints Git status. The toolkit uses the local Git executable and the repository path in the original binding, so check that path when moving to another machine.</p>
        <p><a href="../docs/?doc=toolkits">Toolkit export, import, and rollback →</a></p>`,
    },
  ];
})();
