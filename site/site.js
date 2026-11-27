// EverythingConnect Official Site interactive engine. Zero external dependencies.
(() => {
  'use strict';
  const doc = document;
  const root = doc.documentElement;
  const data = window.EC_SITE_DATA;
  const siteApi = window.__ecSite;
  if (!data) return;

  const reducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let currentLang = siteApi ? siteApi.getLang() : 'zh';
  const t = (key) => (data.ui[currentLang] && data.ui[currentLang][key]) || data.ui.zh[key] || key;
  const pick = (zh, en) => (currentLang === 'en' ? en : zh);
  const esc = (str) =>
    String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  // ── Shared clipboard helper ──────────────────────────────────────────────
  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = doc.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      doc.body.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = doc.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  };

  const flashCopyButton = (btn) => {
    const label = btn.querySelector('[data-copy-label]') || btn;
    btn.classList.add('is-copied');
    label.textContent = t('copied');
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.classList.remove('is-copied');
      label.textContent = t('copy');
    }, 1600);
  };

  // ── 1. Theme toggle & system sync ────────────────────────────────────────
  const themeBtn = doc.querySelector('[data-theme-toggle]');
  const syncThemeUi = () => {
    const active = siteApi ? siteApi.effectiveTheme() : 'light';
    root.setAttribute('data-resolved-theme', active);
    if (themeBtn) {
      const lbl = active === 'dark' ? t('themeToLight') : t('themeToDark');
      themeBtn.setAttribute('aria-label', lbl);
      themeBtn.setAttribute('title', lbl);
      themeBtn.setAttribute('aria-pressed', active === 'dark' ? 'true' : 'false');
    }
  };
  if (themeBtn && siteApi) {
    themeBtn.addEventListener('click', () => {
      const next = siteApi.effectiveTheme() === 'dark' ? 'light' : 'dark';
      siteApi.applyTheme(next);
      syncThemeUi();
      renderPrism();
    });
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      mq.addEventListener?.('change', () => {
        if (!root.getAttribute('data-theme')) {
          syncThemeUi();
          renderPrism();
        }
      });
    }
  }

  // ── 3. Studio screenshots, recording, and lightbox ──────────────────────
  const STAGE_VIEWS = {
    topology: {
      light: 'assets/studio-topology-light.png',
      dark: 'assets/studio-topology-dark.png',
      captionZh: '工作台总览集中显示应用、能力、协议出口与待审批事项。下方拓扑展示连接包如何经由 ConnectIR 暴露给四种协议。',
      captionEn: 'The Overview shows connected apps, capabilities, protocol endpoints, and pending approvals. The topology maps packages through ConnectIR to the four protocols.',
    },
    home: {
      light: 'assets/studio-home-light.png',
      dark: 'assets/studio-home-dark.png',
      captionZh: '在「开始连接」选择本机应用、命令或 API，也可以从 ConnectHub 配方开始。检查导入的能力后，再选择要开放的协议。',
      captionEn: 'Start Connect accepts a local app, CLI, or API, and offers ConnectHub recipes. Review the discovered capabilities before enabling protocol endpoints.',
    },
    matrix: {
      light: 'assets/studio-matrix-light.png',
      dark: 'assets/studio-matrix-dark.png',
      captionZh: '「我的连接」左侧列出连接包，右侧可查看能力与证据、生成 Agent 配置、检查契约或导出。图中打开的是 Git Essentials 的只读 Git status。',
      captionEn: 'My Connections pairs a package list with details for capabilities, evidence, host configuration, checks, and export. Git Essentials is open to its read-only status capability.',
    },
    receipts: {
      light: 'assets/studio-receipts-light.png',
      dark: 'assets/studio-receipts-dark.png',
      captionZh: '「审批与审计」集中管理审批队列、调用审计和任务回执。图中从一次 Git status 的已完成回执读取了原始输出。',
      captionEn: 'Approvals & Audit brings the approval queue, call audit, and task receipts together. This completed Git status receipt shows the retained output.',
    },
  };

  const stageTabs = [...doc.querySelectorAll('[data-stage-view]')];
  const stageTabList = doc.querySelector('[data-stage-tabs]');
  const stagePanel = doc.querySelector('[data-stage-panel]');
  const stageImg = doc.querySelector('[data-stage-img]');
  const stageCaption = doc.querySelector('[data-stage-caption]');
  const stageZoom = doc.querySelector('[data-stage-zoom]');
  const demoPanel = doc.querySelector('[data-demo-panel]');
  const demoVideo = doc.querySelector('[data-demo-video]');
  const demoToggle = doc.querySelector('[data-demo-toggle]');
  const demoPlayLabel = doc.querySelector('[data-demo-play-label]');
  const demoProgress = doc.querySelector('[data-demo-progress]');
  const demoTime = doc.querySelector('[data-demo-time]');
  const demoError = doc.querySelector('[data-demo-error]');
  const demoFile = doc.querySelector('[data-demo-file]');
  const lightbox = doc.querySelector('[data-lightbox]');
  const lbImg = doc.querySelector('[data-lightbox-img]');
  const lbCap = doc.querySelector('[data-lightbox-caption]');
  const lbClose = doc.querySelector('[data-lightbox-close]');
  let activeStageView = window.location.hash === '#studio-demo' ? 'demo' : 'topology';
  let pendingDemoResume = null;
  let demoSource = '';
  let demoRequest = null;
  let demoObjectUrl = null;

  const readDemoPosition = () => pendingDemoResume ?? {
    time: demoVideo.currentTime,
    playing: !demoVideo.paused,
  };
  const clockLabel = (seconds) => {
    const whole = Math.floor(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  };
  const syncDemoControls = () => {
    if (!demoVideo) return;
    const { time, playing } = readDemoPosition();
    const seekable = !pendingDemoResume && Number.isFinite(demoVideo.duration);
    const duration = seekable ? demoVideo.duration : Number(demoProgress?.max ?? 28.375);
    const timestamp = `${clockLabel(time)} / ${clockLabel(duration)}`;
    if (demoPlayLabel) demoPlayLabel.textContent = t(playing ? 'stageDemoPause' : time > 0 ? 'stageDemoResume' : 'stageDemoPlay');
    if (demoToggle) demoToggle.dataset.playing = String(playing);
    if (demoTime) demoTime.textContent = timestamp;
    if (demoProgress) {
      demoProgress.disabled = !seekable;
      demoProgress.max = String(duration);
      demoProgress.value = String(time);
      demoProgress.setAttribute('aria-label', t('stageDemoProgress'));
      demoProgress.setAttribute('aria-valuetext', timestamp);
    }
  };
  const playDemo = () => {
    if (!demoVideo || activeStageView !== 'demo' || doc.hidden) return;
    if (!demoSource) renderPrism();
    if (pendingDemoResume) {
      pendingDemoResume.playing = true;
      syncDemoControls();
      return;
    }
    demoVideo.play().catch(error => {
      if (error.name === 'AbortError') return;
      if (pendingDemoResume) pendingDemoResume.playing = false;
      syncDemoControls();
    });
  };
  const pauseDemo = () => {
    if (pendingDemoResume) pendingDemoResume.playing = false;
    demoVideo?.pause();
    syncDemoControls();
  };
  const showDemoError = () => {
    pendingDemoResume = null;
    demoSource = '';
    if (demoError) demoError.hidden = false;
    syncDemoControls();
  };
  const applyDemoSource = (isDark) => {
    if (!demoVideo) return;
    const theme = isDark ? 'dark' : 'light';
    const variant = currentLang === 'en' ? `${theme}-en` : theme;
    const source = `assets/studio-demo-${variant}.mp4`;
    if (demoSource === source) return;
    demoSource = source;
    pendingDemoResume = readDemoPosition();
    demoVideo.pause();
    demoVideo.poster = `assets/studio-demo-${variant}.jpg`;
    if (demoFile) demoFile.href = source;
    if (demoError) demoError.hidden = true;
    // Cloudflare Pages may ignore byte ranges. A local Blob lets the browser seek
    // immediately after switching variants, even when playback is paused.
    demoRequest?.abort();
    const request = new AbortController();
    demoRequest = request;
    fetch(source, { signal: request.signal })
      .then(response => {
        if (!response.ok) throw new Error(`Demo request failed (${response.status})`);
        return response.blob();
      })
      .then(clip => {
        if (demoRequest !== request) return;
        demoRequest = null;
        const previousUrl = demoObjectUrl;
        demoObjectUrl = URL.createObjectURL(clip);
        demoVideo.preload = 'auto';
        demoVideo.src = demoObjectUrl;
        if (previousUrl) URL.revokeObjectURL(previousUrl);
      })
      .catch(() => {
        if (demoRequest !== request) return;
        demoRequest = null;
        showDemoError();
      });
  };

  const renderPrism = () => {
    const view = STAGE_VIEWS[activeStageView] || STAGE_VIEWS.topology;
    const isDark = (siteApi ? siteApi.effectiveTheme() : 'light') === 'dark';
    const src = isDark ? view.dark : view.light;
    const showDemo = activeStageView === 'demo';
    if (stagePanel) stagePanel.hidden = showDemo;
    if (demoPanel) demoPanel.hidden = !showDemo;
    stageTabs.forEach((tab) => {
      const on = tab.dataset.stageView === activeStageView;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      if (on && !showDemo) stagePanel?.setAttribute('aria-labelledby', tab.id);
    });
    stageTabList?.setAttribute('aria-label', pick('Studio 实机视图', 'Studio screenshots and demo'));
    if (showDemo) {
      applyDemoSource(isDark);
      syncDemoControls();
      return;
    }
    pauseDemo();
    stageZoom?.setAttribute('aria-label', pick('放大 Studio 实机截图', 'Enlarge Studio screenshot'));
    if (stageImg) {
      if (stageImg.getAttribute('src') !== src) stageImg.setAttribute('src', src);
      stageImg.alt = pick(view.captionZh, view.captionEn);
    }
    if (stageCaption) stageCaption.textContent = pick(view.captionZh, view.captionEn);
  };

  const chooseStageView = (view, autoPlay = false) => {
    activeStageView = view;
    renderPrism();
    if (autoPlay) playDemo();
  };
  stageTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      chooseStageView(tab.dataset.stageView, tab.dataset.stageView === 'demo' && !reducedMotion);
    });
  });
  doc.querySelector('[data-watch-demo]')?.addEventListener('click', event => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) chooseStageView('demo', true);
  });
  window.addEventListener('hashchange', () => {
    if (window.location.hash === '#studio-demo' && activeStageView !== 'demo') chooseStageView('demo');
  });
  stageTabList?.addEventListener('keydown', event => {
    const current = stageTabs.indexOf(event.target);
    if (current === -1) return;
    const next = {
      ArrowRight: (current + 1) % stageTabs.length,
      ArrowLeft: (current - 1 + stageTabs.length) % stageTabs.length,
      Home: 0,
      End: stageTabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    stageTabs[next].click();
    stageTabs[next].focus();
  });

  if (demoVideo) {
    const toggleDemoPlayback = () => readDemoPosition().playing ? pauseDemo() : playDemo();
    demoToggle?.addEventListener('click', toggleDemoPlayback);
    demoVideo.addEventListener('click', toggleDemoPlayback);
    doc.querySelector('[data-demo-replay]')?.addEventListener('click', () => {
      if (pendingDemoResume) pendingDemoResume.time = 0;
      else demoVideo.currentTime = 0;
      playDemo();
    });
    demoProgress?.addEventListener('input', () => {
      demoVideo.currentTime = Number(demoProgress.value);
      syncDemoControls();
    });
    demoVideo.addEventListener('loadedmetadata', () => {
      if (pendingDemoResume && !demoRequest && demoVideo.currentSrc === demoObjectUrl) {
        const { time, playing } = pendingDemoResume;
        pendingDemoResume = null;
        if (time > 0) demoVideo.currentTime = Math.min(time, Math.max(0, demoVideo.duration - 0.05));
        if (playing) playDemo();
      }
      syncDemoControls();
    });
    for (const event of ['play', 'pause', 'timeupdate', 'durationchange']) {
      demoVideo.addEventListener(event, syncDemoControls);
    }
    demoVideo.addEventListener('error', () => {
      if (!demoRequest && demoVideo.currentSrc === demoObjectUrl) showDemoError();
    });
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden) pauseDemo();
    });
  }

  if (stageZoom && lightbox && typeof lightbox.showModal === 'function') {
    const openZoom = () => {
      const view = STAGE_VIEWS[activeStageView] || STAGE_VIEWS.topology;
      const isDark = (siteApi ? siteApi.effectiveTheme() : 'light') === 'dark';
      if (lbImg) {
        lbImg.src = isDark ? view.dark : view.light;
        lbImg.alt = pick(view.captionZh, view.captionEn);
      }
      if (lbCap) lbCap.textContent = pick(view.captionZh, view.captionEn);
      lightbox.showModal();
    };
    stageZoom.addEventListener('click', openZoom);
    lbClose?.addEventListener('click', () => lightbox.close());
    lightbox.addEventListener('click', (ev) => {
      if (ev.target === lightbox) lightbox.close();
    });
  }

  // ── 4. Chapter I: Architecture 3-Tier Inspector ──────────────────────────
  const archTabBtns = [...doc.querySelectorAll('[data-arch-tier]')];
  const archDetailTitle = doc.querySelector('[data-arch-title]');
  const archDetailTier = doc.querySelector('[data-arch-tier-badge]');
  const archDetailBody = doc.querySelector('[data-arch-body]');
  let activeArchTier = 'connectir';

  const renderArch = () => {
    const tier = data.archTiers[activeArchTier] || data.archTiers.connectir;
    archTabBtns.forEach((btn) => {
      const on = btn.dataset.archTier === activeArchTier;
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (archDetailTitle) archDetailTitle.textContent = pick(tier.titleZh, tier.titleEn);
    if (archDetailTier) archDetailTier.textContent = tier.tierLabel;
    if (archDetailBody) {
      archDetailBody.innerHTML = `
        <div class="arch-pillar-grid">
          ${tier.pillars
            .map(
              (p) => `
            <div class="mini-card tactile-card">
              <code>${p.code}</code>
              <strong>${pick(p.titleZh, p.titleEn)}</strong>
              <p>${pick(p.descZh, p.descEn)}</p>
            </div>`,
            )
            .join('')}
        </div>
        <div class="pkg-stack">
          ${tier.packages
            .map(
              (pk) => `
            <div class="pkg-row${pk.core ? ' is-core' : ''}">
              <code>${pk.pkg}</code>
              <span>${pick(pk.descZh, pk.descEn)}</span>
            </div>`,
            )
            .join('')}
        </div>`;
    }
  };

  archTabBtns.forEach((btn) => {
    const select = () => {
      activeArchTier = btn.dataset.archTier;
      renderArch();
    };
    btn.addEventListener('click', select);
    btn.addEventListener('mouseenter', select);
  });

  // ── 5. Chapter II: Live In-Browser ConnectIR Studio Sandbox ──────────────
  const scenarioPillsEl = doc.querySelector('[data-sandbox-scenarios]');
  const irFormatBtns = [...doc.querySelectorAll('[data-ir-format]')];
  const irCodeEl = doc.querySelector('[data-ir-code]');
  const protoSwitchesEl = doc.querySelector('[data-sandbox-protos]');
  const idemKeyEl = doc.querySelector('[data-sandbox-idem]');
  const receiptIdEl = doc.querySelector('[data-receipt-id]');
  const receiptBadgeEl = doc.querySelector('[data-receipt-badge]');
  const receiptOutEl = doc.querySelector('[data-receipt-output]');
  const approvalGateEl = doc.querySelector('[data-approval-gate]');
  const approvalTitleEl = doc.querySelector('[data-approval-title]');
  const approvalDescEl = doc.querySelector('[data-approval-desc]');
  const auditListEl = doc.querySelector('[data-audit-list]');
  const btnDryRun = doc.querySelector('[data-sandbox-dryrun]');
  const btnCallOnce = doc.querySelector('[data-sandbox-run]');
  const btnCrashSim = doc.querySelector('[data-sandbox-crash]');
  const btnResetSandbox = doc.querySelector('[data-sandbox-reset]');
  const btnApprove = doc.querySelector('[data-gate-approve]');
  const btnDeny = doc.querySelector('[data-gate-deny]');
  const btnForceRetry = doc.querySelector('[data-gate-force-retry]');

  let sbScenarioId = data.sandboxScenarios[0].id;
  let sbFormat = 'json';
  let sbProtocols = { ...data.sandboxScenarios[0].defaultProtocols };
  let sbExecutedKeys = new Set();
  let sbState = 'idle'; // idle | preview | awaiting | succeeded | cached | denied | unknown
  let sbAudit = [];

  const getSbScenario = () =>
    data.sandboxScenarios.find((s) => s.id === sbScenarioId) || data.sandboxScenarios[0];

  const pushAudit = (action, status) => {
    const sc = getSbScenario();
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    sbAudit.unshift({ ts, pkg: sc.pkgId, cap: sc.capability, action, status });
    sbAudit = sbAudit.slice(0, 4);
  };

  const renderSandbox = () => {
    const sc = getSbScenario();
    if (scenarioPillsEl) {
      const romans = ['i', 'ii', 'iii', 'iv'];
      scenarioPillsEl.innerHTML = data.sandboxScenarios
        .map(
          (item, idx) => `
        <button type="button" class="scenario-pill tactile-card${item.id === sc.id ? ' is-active' : ''}" data-pick-scenario="${item.id}">
          <span class="fo-numeral">${romans[idx]}</span>
          <span>${pick(item.titleZh, item.titleEn)}</span>
        </button>`,
        )
        .join('');
      scenarioPillsEl.querySelectorAll('[data-pick-scenario]').forEach((btn) => {
        btn.addEventListener('click', () => {
          sbScenarioId = btn.dataset.pickScenario;
          const nextSc = getSbScenario();
          sbProtocols = { ...nextSc.defaultProtocols };
          sbState = 'idle';
          renderSandbox();
        });
      });
    }

    irFormatBtns.forEach((b) => b.classList.toggle('is-on', b.dataset.irFormat === sbFormat));
    if (irCodeEl) {
      let text = sbFormat === 'yaml' ? sc.irYaml : sc.irJson;
      if (sbFormat === 'json') {
        text = text.replace(
          /"exposedProtocols":\s*\{[^}]+\}/,
          `"exposedProtocols": { "cli": ${sbProtocols.cli}, "mcp": ${sbProtocols.mcp}, "acp": ${sbProtocols.acp}, "openapi": ${sbProtocols.openapi} }`,
        );
      }
      irCodeEl.textContent = text;
    }

    if (protoSwitchesEl) {
      protoSwitchesEl.innerHTML = ['cli', 'mcp', 'acp', 'openapi']
        .map(
          (p) => `
        <button type="button" class="proto-switch${sbProtocols[p] ? ' is-on' : ''}" aria-pressed="${sbProtocols[p] ? 'true' : 'false'}" data-toggle-proto="${p}">
          <i></i><span>${p.toUpperCase()}</span>
        </button>`,
        )
        .join('');
      protoSwitchesEl.querySelectorAll('[data-toggle-proto]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.toggleProto;
          sbProtocols[k] = !sbProtocols[k];
          renderSandbox();
        });
      });
    }

    if (idemKeyEl) {
      idemKeyEl.innerHTML = `<span>call-once key:</span> <strong>${sc.idemKey}</strong> · <span>${sc.pkgId}/${sc.capability}</span> · <span class="safety-badge ${sc.safety === 'read-only' ? 'is-readonly' : sc.safety === 'mutating' ? 'is-mutating' : 'is-destructive'}">${sc.safety}</span>`;
    }

    // Receipt & Gate state
    const badgeMap = {
      idle: ['is-idle', pick('待执行', 'Ready')],
      preview: ['is-preview', pick('契约预演 · 未触碰目标', 'Dry-Run · No Side Effects')],
      awaiting: ['is-awaiting', pick('待人工审批 (destructive)', 'Awaiting Approval')],
      succeeded: ['is-succeeded', pick('已完成 · WAL 已落盘', 'Succeeded · WAL Synced')],
      cached: ['is-cached', pick('幂等命中 · 跳过重跑', 'Idempotent Hit · Reused')],
      denied: ['is-denied', pick('已拒绝 · 阻断执行', 'Denied · Blocked')],
      unknown: ['is-unknown', pick('unknown · 需核对现场', 'unknown · Reconcile Required')],
    };
    const [pillCls, pillText] = badgeMap[sbState] || badgeMap.idle;
    if (receiptBadgeEl) {
      receiptBadgeEl.className = `state-pill ${pillCls}`;
      receiptBadgeEl.textContent = pillText;
    }
    if (receiptIdEl) {
      receiptIdEl.textContent =
        sbState === 'idle' ? 'receipts.sqlite · standby' : `rcpt_${sc.id}_${sc.idemKey}`;
    }

    if (approvalGateEl) {
      const showGate = sbState === 'awaiting' || sbState === 'unknown';
      approvalGateEl.hidden = !showGate;
      if (btnApprove) btnApprove.hidden = sbState !== 'awaiting';
      if (btnDeny) btnDeny.hidden = sbState !== 'awaiting';
      if (btnForceRetry) btnForceRetry.hidden = sbState !== 'unknown';
      if (sbState === 'awaiting') {
        if (approvalTitleEl)
          approvalTitleEl.textContent = pick(
            '守护进程审批闸门 · destructive 能力挂起',
            'Daemon Approval Gate · destructive capability paused',
          );
        if (approvalDescEl)
          approvalDescEl.textContent = pick(
            `能力 ${sc.pkgId}/${sc.capability} 标记为 destructive，守护进程已挂起执行并等待本地确认。`,
            `Capability ${sc.pkgId}/${sc.capability} is ranked destructive; execution is held for explicit approval.`,
          );
      } else if (sbState === 'unknown') {
        if (approvalTitleEl)
          approvalTitleEl.textContent = pick(
            '检测到写入后失联 · 回执标记为 unknown',
            'Crash detected after dispatch · Receipt marked unknown',
          );
        if (approvalDescEl)
          approvalDescEl.textContent = pick(
            '独立锁文件已释放，请先核对目标软件实际状态；确认需重跑时使用 --force-retry-unknown。',
            'Owner lock released without terminal record. Verify target state first, then pass --force-retry-unknown if needed.',
          );
      }
    }

    if (receiptOutEl) {
      if (sbState === 'idle') {
        receiptOutEl.textContent = pick(
          `// 选择「契约预演」查看示例结果。\n// 连续两次选择「幂等执行」可查看回执复用。`,
          `// Select Dry-Run to see a sample preview.\n// Select Idempotent Run twice to see a receipt replay.`,
        );
      } else if (sbState === 'preview') {
        receiptOutEl.textContent = sc.dryRunOutput;
      } else if (sbState === 'awaiting') {
        receiptOutEl.textContent = JSON.stringify(
          {
            receiptId: `rcpt_${sc.id}_${sc.idemKey}`,
            state: 'awaiting-approval',
            safetyLevel: 'destructive',
            note: 'Pending operator decision in Möbius 2.0 Studio or CLI --yes',
          },
          null,
          2,
        );
      } else if (sbState === 'succeeded') {
        receiptOutEl.textContent = sc.execOutput;
      } else if (sbState === 'cached') {
        receiptOutEl.textContent = JSON.stringify(
          {
            receiptId: `rcpt_${sc.id}_${sc.idemKey}`,
            state: 'succeeded',
            replayedFromReceiptStore: true,
            driverInvoked: false,
            note: `Idempotency key "${sc.idemKey}" already completed; returned cached result (<512 KiB).`,
          },
          null,
          2,
        );
      } else if (sbState === 'denied') {
        receiptOutEl.textContent = JSON.stringify(
          {
            receiptId: `rcpt_${sc.id}_${sc.idemKey}`,
            state: 'denied',
            driverInvoked: false,
            auditLogged: true,
          },
          null,
          2,
        );
      } else if (sbState === 'unknown') {
        receiptOutEl.textContent = JSON.stringify(
          {
            receiptId: `rcpt_${sc.id}_${sc.idemKey}`,
            state: 'unknown',
            ownerLock: 'released (stale writer detected)',
            nextStep: `pnpm ec receipt rcpt_${sc.id}_${sc.idemKey} --json`,
          },
          null,
          2,
        );
      }
    }

    if (auditListEl) {
      if (!sbAudit.length) {
        auditListEl.innerHTML = `<div class="audit-item"><span>--:--:--</span><span>${pick('演练记录将显示在这里。', 'Sandbox events will appear here.')}</span></div>`;
      } else {
        auditListEl.innerHTML = sbAudit
          .map(
            (e) =>
              `<div class="audit-item"><span>${e.ts} · <strong>${e.pkg}/${e.cap}</strong> (${e.action})</span><span>${e.status}</span></div>`,
          )
          .join('');
      }
    }
  };

  irFormatBtns.forEach((b) => {
    b.addEventListener('click', () => {
      sbFormat = b.dataset.irFormat;
      renderSandbox();
    });
  });
  btnDryRun?.addEventListener('click', () => {
    sbState = 'preview';
    pushAudit('dry-run', 'EC_PREVIEW');
    renderSandbox();
  });
  btnCallOnce?.addEventListener('click', () => {
    const sc = getSbScenario();
    const keyToken = `${sc.pkgId}:${sc.capability}:${sc.idemKey}`;
    if (sbExecutedKeys.has(keyToken)) {
      sbState = 'cached';
      pushAudit('call-once', 'cached-hit');
    } else if (sc.safety === 'destructive') {
      sbState = 'awaiting';
      pushAudit('call-once', 'awaiting-approval');
    } else {
      sbExecutedKeys.add(keyToken);
      sbState = 'succeeded';
      pushAudit('call-once', 'succeeded');
    }
    renderSandbox();
  });
  btnCrashSim?.addEventListener('click', () => {
    sbState = 'unknown';
    pushAudit('write-interrupted', 'unknown');
    renderSandbox();
  });
  btnApprove?.addEventListener('click', () => {
    const sc = getSbScenario();
    sbExecutedKeys.add(`${sc.pkgId}:${sc.capability}:${sc.idemKey}`);
    sbState = 'succeeded';
    pushAudit('approved', 'succeeded');
    renderSandbox();
  });
  btnDeny?.addEventListener('click', () => {
    sbState = 'denied';
    pushAudit('denied', 'blocked');
    renderSandbox();
  });
  btnForceRetry?.addEventListener('click', () => {
    const sc = getSbScenario();
    sbExecutedKeys.add(`${sc.pkgId}:${sc.capability}:${sc.idemKey}`);
    sbState = 'succeeded';
    pushAudit('--force-retry-unknown', 'succeeded');
    renderSandbox();
  });
  btnResetSandbox?.addEventListener('click', () => {
    sbExecutedKeys.clear();
    sbAudit = [];
    sbState = 'idle';
    renderSandbox();
  });

  // ── 6. Chapter III: 4-Layer Deconstructor X-Ray Scanner ──────────────────
  const xrayStackEl = doc.querySelector('[data-xray-stack]');
  const xrayTitleEl = doc.querySelector('[data-xray-title]');
  const xrayBadgeEl = doc.querySelector('[data-xray-badge]');
  const xrayMetaEl = doc.querySelector('[data-xray-meta]');
  const xraySampleEl = doc.querySelector('[data-xray-sample]');
  const xrayGuardEl = doc.querySelector('[data-xray-guardrail]');
  const xrayCmdEl = doc.querySelector('[data-xray-cmd]');
  const xrayCopyBtn = doc.querySelector('[data-xray-copy]');
  let activeXrayId = 'L1';

  const renderXray = () => {
    const layer = data.xrayLayers.find((l) => l.id === activeXrayId) || data.xrayLayers[0];
    if (xrayStackEl) {
      xrayStackEl.innerHTML = data.xrayLayers
        .map(
          (l) => `
        <button type="button" class="xray-layer-btn tactile-card${l.id === layer.id ? ' is-active' : ''}" data-pick-xray="${l.id}">
          <div class="xray-layer-top">
            <span class="xray-code">${l.code}</span>
            <span class="xray-conf">conf ${l.confidence}</span>
          </div>
          <h3>${pick(l.titleZh, l.titleEn)}</h3>
          <p>${pick(l.shortZh, l.shortEn)}</p>
        </button>`,
        )
        .join('');
      xrayStackEl.querySelectorAll('[data-pick-xray]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeXrayId = btn.dataset.pickXray;
          renderXray();
        });
      });
    }
    if (xrayTitleEl) xrayTitleEl.textContent = pick(layer.titleZh, layer.titleEn);
    if (xrayBadgeEl) xrayBadgeEl.textContent = layer.code;
    if (xrayMetaEl) {
      xrayMetaEl.innerHTML = layer.meta
        .map(
          (m) => `
        <div class="evidence-chip">
          <dt>${esc(pick(m.kZh, m.kEn))}</dt>
          <dd>${esc(m.v)}</dd>
        </div>`,
        )
        .join('');
    }
    if (xraySampleEl) xraySampleEl.textContent = layer.sample;
    if (xrayGuardEl) {
      xrayGuardEl.innerHTML = `<strong>${pick('安全护栏：', 'Guardrail: ')}</strong>${pick(layer.guardrailZh, layer.guardrailEn)}`;
    }
    if (xrayCmdEl) xrayCmdEl.textContent = layer.cmd;
  };
  xrayCopyBtn?.addEventListener('click', async () => {
    if (!xrayCmdEl) return;
    await copyText(xrayCmdEl.textContent || '');
    flashCopyButton(xrayCopyBtn);
  });

  // ── 7. Chapter IV: Low-Density Interactive Card Deck + Inspector ─────────
  const DRIVER_SNIPPETS = {
    http: `{
  "type": "http",
  "method": "POST",
  "urlTemplate": "http://127.0.0.1:9222/api/jobs/{{id}}",
  "job": {
    "statusUrlHeader": "Location",
    "handleHeader": "Operation-Id",
    "statePointer": "/state",
    "terminalStates": ["done", "failed"]
  }
}`,
    ws: `{
  "type": "ws",
  "url": "ws://127.0.0.1:9001/rpc",
  "messageTemplate": { "op": "query", "id": "{{input.id}}" },
  "matchPointer": "",
  "matchEquals": { "ok": true }
}`,
    'mcp-client': `{
  "type": "mcp-client",
  "transport": "stdio",
  "endpoint": "/usr/local/bin/node",
  "args": ["./upstream-mcp.mjs"],
  "toolName": "list_records"
}`,
    'acp-client': `{
  "type": "acp-client",
  "command": "my-agent",
  "mode": "slash-command",
  "commandName": "review"
}`,
    jsonl: `{
  "type": "jsonl",
  "command": "./worker",
  "requestTemplate": { "cmd": "eval", "input": "{{input.expr}}" },
  "closeStdinAfterRequest": true,
  "settledPointer": "/done",
  "settledEquals": true
}`,
    exec: `{
  "type": "exec",
  "binary": "git",
  "argsTemplate": ["--no-pager", "--no-optional-locks", "status", "--short"],
  "cwd": "./repo"
}`,
    cdp: `{
  "type": "cdp",
  "targetPort": 9222,
  "targetUrlPattern": "http://127.0.0.1:*",
  "expressionTemplate": "document.title",
  "awaitPromise": true
}`,
    applescript: `{
  "type": "applescript",
  "language": "jxa",
  "scriptTemplate": "const items = Application(\\"com.apple.Notes\\").notes; ..."
}`,
    'os-ax': `{
  "type": "os-ax",
  "bundleId": "com.example.App",
  "selectorPath": "AXWindow/AXGroup/AXTextField[@title='Search']",
  "action": "AXReadValue"
}`,
    pty: `{
  "type": "pty",
  "command": "sqlite3",
  "inputTemplate": ".tables\\n",
  "readyMarker": "sqlite> ",
  "doneMarker": "sqlite> "
}`,
    sqlite: `{
  "type": "sqlite",
  "dbPath": "./app.sqlite",
  "mode": "read-only",
  "sql": "SELECT id, title FROM notes WHERE id = :id LIMIT 1"
}`,
    plist: `{
  "type": "plist",
  "plistPath": "./settings.plist",
  "operation": "get",
  "keyPath": "workspace.theme",
  "mode": "read-only"
}`,
    pipeline: `{
  "type": "pipeline",
  "parallel": true,
  "steps": [
    { "id": "git", "packageId": "git-essentials", "capabilityId": "status" },
    { "id": "note", "packageId": "obsidian-vault", "capabilityId": "upsert_note",
      "dependsOn": ["git"], "when": { "path": "steps.git.output.clean", "equals": true } }
  ]
}`,
    script: `{
  "type": "script",
  "entryFile": "./handlers/transform.mjs",
  "exportFunction": "runTransform"
}`,
    'l4-hook': `{
  "type": "l4-hook",
  "pluginId": "macho-inspector",
  "symbolOrOffset": "_ec_export_snapshot"
}`,
  };

  const deckModeBtns = [...doc.querySelectorAll('[data-deck-mode]')];
  const deckCatsEl = doc.querySelector('[data-deck-cats]');
  const driverFilterBtns = [...doc.querySelectorAll('[data-driver-filter]')];
  const deckCardsEl = doc.querySelector('[data-deck-cards]');
  const deckInspectorEl = doc.querySelector('[data-deck-inspector]');

  let deckMode = 'drivers'; // 'drivers' | 'hub'
  let activeDriverCat = 'protocol';
  let activeDriverType = 'http';
  let activeHubId = data.hubTemplates[0].id;

  const renderDrivers = () => {
    deckModeBtns.forEach((btn) => {
      const on = btn.dataset.deckMode === deckMode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (deckCatsEl) deckCatsEl.hidden = deckMode !== 'drivers';

    driverFilterBtns.forEach((b) => {
      const on = b.dataset.driverFilter === activeDriverCat;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    if (deckMode === 'drivers') {
      const visible = data.drivers.filter((d) => d.cat === activeDriverCat);
      let active = visible.find((d) => d.type === activeDriverType) || visible[0];
      activeDriverType = active.type;

      if (deckCardsEl) {
        deckCardsEl.innerHTML = visible
          .map(
            (d) => `
          <button type="button" role="option" aria-selected="${d.type === active.type ? 'true' : 'false'}" class="deck-card${d.type === active.type ? ' is-active' : ''}" data-pick-driver="${esc(d.type)}">
            <div class="deck-card-top">
              <span class="deck-card-code">${esc(d.type)}</span>
              <span class="deck-card-dot" aria-hidden="true"></span>
            </div>
            <strong>${esc(pick(d.nameZh, d.nameEn))}</strong>
          </button>`,
          )
          .join('');
        deckCardsEl.querySelectorAll('[data-pick-driver]').forEach((btn) => {
          btn.addEventListener('click', () => {
            activeDriverType = btn.dataset.pickDriver;
            renderDrivers();
          });
        });
      }

      if (deckInspectorEl) {
        const snippet = DRIVER_SNIPPETS[active.type] || `{\n  "type": "${active.type}"\n}`;
        deckInspectorEl.innerHTML = `
          <div class="plate-head">
            <div class="plate-title">
              <span>${esc(pick(active.nameZh, active.nameEn))}</span>
            </div>
            <span class="fo-numeral">${esc(active.type)}</span>
          </div>
          <div class="deck-inspector-body">
            <p class="deck-inspector-desc">${esc(pick(active.descZh, active.descEn))}</p>
            <div class="deck-snippet-box"><pre><code>${esc(snippet)}</code></pre></div>
            <div class="deck-inspector-foot">
              <a class="text-link" style="font-size:13px" href="docs/?doc=drivers">${esc(pick('在技术手册中查看完整字段 →', 'Full binding spec in Manual →'))}</a>
              <button type="button" class="btn-sm" data-deck-copy><span data-copy-label>${t('copy')}</span></button>
            </div>
          </div>`;
        const cbtn = deckInspectorEl.querySelector('[data-deck-copy]');
        cbtn?.addEventListener('click', async () => {
          await copyText(snippet);
          flashCopyButton(cbtn);
        });
      }
    } else {
      const tpl = data.hubTemplates.find((h) => h.id === activeHubId) || data.hubTemplates[0];
      if (deckCardsEl) {
        deckCardsEl.innerHTML = data.hubTemplates
          .map(
            (item) => `
          <button type="button" role="option" aria-selected="${item.id === tpl.id ? 'true' : 'false'}" class="deck-card${item.id === tpl.id ? ' is-active' : ''}" data-pick-hub="${esc(item.id)}">
            <div class="deck-card-top">
              <span class="deck-card-code">${esc(item.platform)}</span>
              <span class="deck-card-dot" aria-hidden="true"></span>
            </div>
            <strong>${esc(pick(item.nameZh, item.nameEn))}</strong>
          </button>`,
          )
          .join('');
        deckCardsEl.querySelectorAll('[data-pick-hub]').forEach((btn) => {
          btn.addEventListener('click', () => {
            activeHubId = btn.dataset.pickHub;
            renderDrivers();
          });
        });
      }

      if (deckInspectorEl) {
        deckInspectorEl.innerHTML = `
          <div class="plate-head">
            <div class="plate-title">
              <span>${esc(pick(tpl.nameZh, tpl.nameEn))}</span>
            </div>
            <span class="fo-numeral">${esc(tpl.id)}</span>
          </div>
          <div class="deck-inspector-body">
            <p class="deck-inspector-desc">${esc(pick(tpl.descZh, tpl.descEn))}</p>
            <div class="deck-caps-row">${tpl.caps.map((c) => `<span class="cap-pill-tag">${esc(c)}</span>`).join('')}</div>
            <div class="cmd-strip">
              <code>${esc(tpl.cmd)}</code>
              <button type="button" class="btn-sm" data-hub-copy><span data-copy-label>${t('copy')}</span></button>
            </div>
            <div class="deck-inspector-foot">
              <a class="text-link" style="font-size:13px" href="docs/?doc=gateways">${esc(pick('查看 ConnectHub 与协议网关细则 →', 'ConnectHub & Gateway reference →'))}</a>
            </div>
          </div>`;
        const copyBtn = deckInspectorEl.querySelector('[data-hub-copy]');
        copyBtn?.addEventListener('click', async () => {
          await copyText(tpl.cmd);
          flashCopyButton(copyBtn);
        });
      }
    }
  };

  const renderHub = () => {};

  deckModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      deckMode = btn.dataset.deckMode;
      renderDrivers();
    });
  });

  driverFilterBtns.forEach((b) => {
    b.addEventListener('click', () => {
      activeDriverCat = b.dataset.driverFilter;
      renderDrivers();
    });
  });

  // ── 8. Chapter V: Möbius 2.0 Studio & Host Linker Preview ────────────────
  const studioTabs = [...doc.querySelectorAll('[data-studio-tab]')];
  const studioPanes = [...doc.querySelectorAll('[data-studio-pane]')];
  const hostListEl = doc.querySelector('[data-host-list]');
  const hostCodeEl = doc.querySelector('[data-host-code]');
  const hostCmdEl = doc.querySelector('[data-host-cmd]');
  const hostCopyBtn = doc.querySelector('[data-host-copy]');
  let activeStudioTab = 'linker';
  let activeHostId = data.hostTargets[0].id;

  const renderStudio = () => {
    studioTabs.forEach((tab) => {
      const on = tab.dataset.studioTab === activeStudioTab;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    studioPanes.forEach((pane) => {
      pane.hidden = pane.dataset.studioPane !== activeStudioTab;
    });
  };
  studioTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      activeStudioTab = tab.dataset.studioTab;
      renderStudio();
    });
  });

  const renderHosts = () => {
    const host = data.hostTargets.find((h) => h.id === activeHostId) || data.hostTargets[0];
    if (hostListEl) {
      hostListEl.innerHTML = data.hostTargets
        .map(
          (item) => `
        <button type="button" class="host-chip tactile-card${item.id === host.id ? ' is-active' : ''}" data-pick-host="${esc(item.id)}">
          <img src="${esc(item.icon)}" alt="" width="20" height="20" class="${item.mono ? 'is-mono-icon' : ''}" />
          <div>
            <strong>${esc(item.name)}</strong>
            <small>${esc(item.file)}</small>
          </div>
        </button>`,
        )
        .join('');
      hostListEl.querySelectorAll('[data-pick-host]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeHostId = btn.dataset.pickHost;
          renderHosts();
        });
      });
    }
    if (hostCodeEl) hostCodeEl.textContent = host.code;
    if (hostCmdEl) hostCmdEl.textContent = host.cmd;
  };
  hostCopyBtn?.addEventListener('click', async () => {
    if (!hostCmdEl) return;
    await copyText(hostCmdEl.textContent || '');
    flashCopyButton(hostCopyBtn);
  });

  // ── 9. Chapter VI: Baseline & Quickstart Terminal ────────────────────────
  const verifiedListEl = doc.querySelector('[data-baseline-verified]');
  const boundaryListEl = doc.querySelector('[data-baseline-boundaries]');
  const qsTabs = [...doc.querySelectorAll('[data-qs-tab]')];
  const qsCodeEl = doc.querySelector('[data-qs-code]');
  const qsCopyBtn = doc.querySelector('[data-qs-copy]');
  let activeQsTab = 'desktop';

  const renderBaseline = () => {
    if (verifiedListEl) {
      verifiedListEl.innerHTML = data.baseline.verified[currentLang]
        .map((html) => `<li>${html}</li>`)
        .join('');
    }
    if (boundaryListEl) {
      boundaryListEl.innerHTML = data.baseline.boundaries[currentLang]
        .map((html) => `<li>${html}</li>`)
        .join('');
    }
  };
  const renderQuickstart = () => {
    qsTabs.forEach((b) => b.classList.toggle('is-active', b.dataset.qsTab === activeQsTab));
    if (qsCodeEl) qsCodeEl.textContent = data.quickstartSnippets[activeQsTab];
  };
  qsTabs.forEach((b) => {
    b.addEventListener('click', () => {
      activeQsTab = b.dataset.qsTab;
      renderQuickstart();
    });
  });
  qsCopyBtn?.addEventListener('click', async () => {
    if (!qsCodeEl) return;
    await copyText(qsCodeEl.textContent || '');
    flashCopyButton(qsCopyBtn);
  });

  // ── 10. Language switching & i18n hydration ──────────────────────────────
  const applyI18n = () => {
    doc.title = t('pageTitle');
    doc.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.dataset.i18n;
      if (data.ui[currentLang][key] !== undefined) {
        el.textContent = data.ui[currentLang][key];
      }
    });
    syncThemeUi();
    renderPrism();
    renderArch();
    renderSandbox();
    renderXray();
    renderDrivers();
    renderHub();
    renderStudio();
    renderHosts();
    renderBaseline();
    renderQuickstart();
  };

  const langBtn = doc.querySelector('[data-lang-toggle]');
  langBtn?.addEventListener('click', () => {
    currentLang = currentLang === 'zh' ? 'en' : 'zh';
    siteApi?.applyLang(currentLang);
    applyI18n();
  });

  // ── 11. Cursor-tracking Tide spotlight ───────────────────────────────────
  function wireSpotlights(scope) {
    if (reducedMotion) return;
    scope.querySelectorAll('.spotlight-card').forEach((card) => {
      if (card._spotlightWired) return;
      card._spotlightWired = true;
      card.addEventListener(
        'pointermove',
        (ev) => {
          const r = card.getBoundingClientRect();
          card.style.setProperty('--mx', `${Math.round(ev.clientX - r.left)}px`);
          card.style.setProperty('--my', `${Math.round(ev.clientY - r.top)}px`);
        },
        { passive: true },
      );
    });
  }

  // ── 12. Scroll reveal ────────────────────────────────────────────────────
  const reveals = [...doc.querySelectorAll('[data-reveal]')];
  if (reveals.length) {
    if (reducedMotion || !('IntersectionObserver' in window)) {
      reveals.forEach((el) => el.classList.add('is-visible'));
    } else {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add('is-visible');
              io.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.08, rootMargin: '0px 0px -24px 0px' },
      );
      reveals.forEach((el) => io.observe(el));
    }
  }

  // Initial hydrate
  applyI18n();
  wireSpotlights(doc);
})();
