// Shared reader, table of contents, and search for the manual and examples.
(() => {
  'use strict';
  const doc = document;
  const root = doc.documentElement;
  const siteApi = window.__ecSite;
  const isExamples = root.dataset.section === 'examples';
  const CHAPTERS = isExamples
    ? window.EC_EXAMPLES || []
    : [...(window.EC_DOCS_PART_1 || []), ...(window.EC_DOCS_PART_2 || [])];
  if (!CHAPTERS.length) return;

  const UI = {
    zh: {
      skipLink: '跳到正文',
      navHome: '首页',
      navManual: '技术手册',
      navExamples: '示例',
      navSandbox: '演练场',
      repoLink: 'GitHub',
      langSwitch: 'EN',
      searchPlaceholder: isExamples ? '搜索示例（按 / 聚焦）…' : '搜索技术手册（按 / 聚焦）…',
      mobileMenu: isExamples ? '示例目录' : '手册章节目录',
      tocTitle: '本页目录',
      prevChapter: '上一章',
      nextChapter: '下一章',
      copy: '复制',
      copied: '✓ 已复制',
      copyFailed: '请手动复制',
      noResults: '未找到匹配内容。试试 call-once 或 ec link。',
      themeToDark: '切换为深色外观',
      themeToLight: '切换为浅色外观',
      groups: {
        start: '起步与架构',
        core: '协议、驱动与反构建',
        ops: '运行可靠性与工具包',
        recipes: '操作步骤',
      },
    },
    en: {
      skipLink: 'Skip to content',
      navHome: 'Home',
      navManual: 'Manual',
      navExamples: 'Examples',
      navSandbox: 'Sandbox',
      repoLink: 'GitHub',
      langSwitch: '中文',
      searchPlaceholder: isExamples ? 'Search examples (press /)…' : 'Search manual (press /)…',
      mobileMenu: isExamples ? 'Example Index' : 'Manual Chapters',
      tocTitle: 'On this page',
      prevChapter: 'Previous',
      nextChapter: 'Next',
      copy: 'Copy',
      copied: '✓ Copied',
      copyFailed: 'Copy manually',
      noResults: 'No matching sections. Try call-once or ec link.',
      themeToDark: 'Switch to dark mode',
      themeToLight: 'Switch to light mode',
      groups: {
        start: 'Getting Started & Core',
        core: 'Protocols, Drivers & Deconstructor',
        ops: 'Durability, Toolkits & Studio',
        recipes: 'Recipes',
      },
    },
  };

  let lang = siteApi ? siteApi.getLang() : 'zh';
  const t = (k) => UI[lang][k] || UI.zh[k] || k;
  const pick = (zh, en) => (lang === 'en' ? en : zh);
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const getRequestedSlug = () => {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('doc');
    if (q && CHAPTERS.some((c) => c.slug === q)) return q;
    return CHAPTERS[0].slug;
  };
  let activeSlug = getRequestedSlug();

  // ── Theme toggle ───────────────────────────────────────────────────────
  const themeBtn = doc.querySelector('[data-theme-toggle]');
  const syncTheme = () => {
    const active = siteApi ? siteApi.effectiveTheme() : 'light';
    root.setAttribute('data-resolved-theme', active);
    if (themeBtn) {
      const lbl = active === 'dark' ? t('themeToLight') : t('themeToDark');
      themeBtn.setAttribute('aria-label', lbl);
      themeBtn.setAttribute('title', lbl);
      themeBtn.setAttribute('aria-pressed', active === 'dark' ? 'true' : 'false');
    }
  };
  themeBtn?.addEventListener('click', () => {
    if (!siteApi) return;
    siteApi.applyTheme(siteApi.effectiveTheme() === 'dark' ? 'light' : 'dark');
    syncTheme();
  });

  // ── Clipboard ───────────────────────────────────────────────────────────
  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = doc.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      doc.body.append(ta);
      ta.select();
      try { return doc.execCommand('copy'); }
      catch { return false; }
      finally { ta.remove(); }
    }
  };

  // ── Sidebar & Mobile Menu ───────────────────────────────────────────────
  const sideNav = doc.querySelector('[data-docs-sidebar]');
  const mobileNav = doc.querySelector('[data-docs-sidebar-mobile]');
  const renderSidebar = () => {
    const groupOrder = isExamples ? ['recipes'] : ['start', 'core', 'ops'];
    const html = groupOrder
      .map((gid) => {
        const items = CHAPTERS.filter((c) => c.group === gid);
        if (!items.length) return '';
        return `
          <div class="nav-group">
            <p class="nav-title">${esc(UI[lang].groups[gid])}</p>
            <ul>
              ${items
                .map(
                  (c) => `
                <li>
                  <a href="?doc=${encodeURIComponent(c.slug)}" data-doc-link="${esc(c.slug)}"${c.slug === activeSlug ? ' aria-current="page"' : ''}>
                    <span class="nav-ch-num">${esc(c.num)}</span>
                    <span>${esc(pick(c.titleZh, c.titleEn))}</span>
                  </a>
                </li>`,
                )
                .join('')}
            </ul>
          </div>`;
      })
      .join('');

    if (sideNav) sideNav.innerHTML = html;
    if (mobileNav) mobileNav.innerHTML = html;

    doc.querySelectorAll('[data-doc-link]').forEach((a) => {
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        navigateTo(a.dataset.docLink);
        const mob = a.closest('details');
        if (mob) mob.open = false;
      });
    });
  };

  // ── Render Chapter Article, Copy Buttons, On-Page TOC & Pager ───────────
  const articleEl = doc.querySelector('[data-doc-article]');
  const tocEl = doc.querySelector('[data-docs-toc]');
  const tocMobileEl = doc.querySelector('[data-docs-toc-mobile]');
  const pagerEl = doc.querySelector('[data-doc-pager]');

  const renderChapter = (scrollHash = '') => {
    const idx = CHAPTERS.findIndex((c) => c.slug === activeSlug);
    const ch = CHAPTERS[idx >= 0 ? idx : 0];
    activeSlug = ch.slug;
    doc.title = `${pick(ch.titleZh, ch.titleEn)} · EverythingConnect ${t(isExamples ? 'navExamples' : 'navManual')}`;

    if (articleEl) {
      const bodyHtml = pick(ch.bodyZh, ch.bodyEn);
      articleEl.innerHTML = `
        <div class="prose-kicker">
          <span>v0.5.6</span>
          <span>·</span>
          <span>${esc(ch.num)}</span>
          <span>·</span>
          <span>${esc(UI[lang].groups[ch.group])}</span>
        </div>
        <h1>${esc(pick(ch.titleZh, ch.titleEn))}</h1>
        <p class="prose-lead">${esc(pick(ch.summaryZh, ch.summaryEn))}</p>
        ${bodyHtml}`;

      // Wire internal doc links inside prose (e.g., ?doc=cli or #anchor)
      articleEl.querySelectorAll('a[data-doc-jump]').forEach((a) => {
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          navigateTo(a.dataset.docJump, a.dataset.docHash || '');
        });
      });

      // Enhance code blocks with copy buttons
      articleEl.querySelectorAll('.doc-code').forEach((box) => {
        const btn = box.querySelector('[data-doc-copy]');
        const pre = box.querySelector('pre');
        if (btn && pre) {
          btn.textContent = t('copy');
          btn.addEventListener('click', async () => {
            const copied = await copyText(pre.textContent || '');
            btn.classList.toggle('is-copied', copied);
            btn.textContent = t(copied ? 'copied' : 'copyFailed');
            clearTimeout(btn._tm);
            btn._tm = setTimeout(() => {
              btn.classList.remove('is-copied');
              btn.textContent = t('copy');
            }, 1500);
          });
        }
      });

      // Build right TOC from h2 / h3 headings
      const headings = [...articleEl.querySelectorAll('h2[id], h3[id]')];
      const tocHtml = headings
        .map(
          (h) => `
          <li class="${h.tagName === 'H3' ? 'l3' : 'l2'}">
            <a href="#${esc(h.id)}">${esc(h.textContent || '')}</a>
          </li>`,
        )
        .join('');
      if (tocEl) tocEl.innerHTML = tocHtml;
      if (tocMobileEl) tocMobileEl.innerHTML = `<ul>${tocHtml}</ul>`;
    }

    // Render Prev / Next chapter pager
    if (pagerEl) {
      const prev = idx > 0 ? CHAPTERS[idx - 1] : null;
      const next = idx < CHAPTERS.length - 1 ? CHAPTERS[idx + 1] : null;
      pagerEl.innerHTML = `
        ${
          prev
            ? `<a class="pager-card" href="?doc=${encodeURIComponent(prev.slug)}" data-pager-slug="${esc(prev.slug)}">
                <small>← ${esc(t('prevChapter'))}</small>
                <strong>${esc(prev.num)} · ${esc(pick(prev.titleZh, prev.titleEn))}</strong>
              </a>`
            : '<span></span>'
        }
        ${
          next
            ? `<a class="pager-card is-next" href="?doc=${encodeURIComponent(next.slug)}" data-pager-slug="${esc(next.slug)}">
                <small>${esc(t('nextChapter'))} →</small>
                <strong>${esc(next.num)} · ${esc(pick(next.titleZh, next.titleEn))}</strong>
              </a>`
            : '<span></span>'
        }`;
      pagerEl.querySelectorAll('[data-pager-slug]').forEach((a) => {
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          navigateTo(a.dataset.pagerSlug);
        });
      });
    }

    renderSidebar();

    if (scrollHash) {
      const target = doc.getElementById(scrollHash.replace(/^#/, ''));
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  };

  const navigateTo = (slug, hash = '') => {
    activeSlug = slug;
    const url = `?doc=${encodeURIComponent(slug)}${hash ? `#${encodeURIComponent(hash)}` : ''}`;
    history.pushState({ slug, hash }, '', url);
    renderChapter(hash);
  };

  window.addEventListener('popstate', () => {
    activeSlug = getRequestedSlug();
    renderChapter(window.location.hash.replace(/^#/, ''));
  });

  // ── Full-Text Instant Search across all 10 chapters ─────────────────────
  const searchForm = doc.querySelector('[data-docs-search-form]');
  const searchInput = doc.querySelector('[data-docs-search-input]');
  const searchResults = doc.querySelector('[data-docs-search-results]');

  const stripHtml = (html) => {
    const tmp = doc.createElement('div');
    tmp.innerHTML = html;
    return (tmp.textContent || '').replace(/\s+/g, ' ').trim();
  };

  const buildSearchHits = (query) => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    for (const ch of CHAPTERS) {
      const title = pick(ch.titleZh, ch.titleEn);
      const summary = pick(ch.summaryZh, ch.summaryEn);
      const plain = stripHtml(pick(ch.bodyZh, ch.bodyEn));
      const haystack = `${title} ${summary} ${plain}`.toLowerCase();
      const pos = haystack.indexOf(q);
      if (pos !== -1) {
        const plainPos = plain.toLowerCase().indexOf(q);
        let snippet = summary;
        if (plainPos !== -1) {
          const start = Math.max(0, plainPos - 36);
          const end = Math.min(plain.length, plainPos + q.length + 74);
          snippet = (start > 0 ? '…' : '') + plain.slice(start, end) + (end < plain.length ? '…' : '');
        }
        hits.push({ slug: ch.slug, num: ch.num, title, snippet, score: title.toLowerCase().includes(q) ? 2 : 1 });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 8);
  };

  const highlight = (text, q) => {
    const safe = esc(text);
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig');
    return safe.replace(re, (m) => `<mark>${m}</mark>`);
  };

  const renderSearch = () => {
    if (!searchInput || !searchResults) return;
    const q = searchInput.value.trim();
    if (!q) {
      searchResults.hidden = true;
      searchResults.innerHTML = '';
      return;
    }
    const hits = buildSearchHits(q);
    searchResults.hidden = false;
    if (!hits.length) {
      searchResults.innerHTML = `<div class="r-empty">${esc(t('noResults'))}</div>`;
      return;
    }
    searchResults.innerHTML = hits
      .map(
        (h) => `
      <button type="button" data-search-hit="${esc(h.slug)}">
        <span class="r-head">${highlight(h.title, q)}</span>
        <span class="r-page">${esc(h.num)} · ?doc=${esc(h.slug)}</span>
        <span class="r-text">${highlight(h.snippet, q)}</span>
      </button>`,
      )
      .join('');
    searchResults.querySelectorAll('[data-search-hit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        navigateTo(btn.dataset.searchHit);
        searchInput.value = '';
        searchResults.hidden = true;
      });
    });
  };

  searchInput?.addEventListener('input', renderSearch);
  searchForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const first = searchResults?.querySelector('[data-search-hit]');
    if (first) first.click();
  });
  doc.addEventListener('click', (ev) => {
    if (searchResults && !searchResults.hidden && !searchForm?.contains(ev.target)) {
      searchResults.hidden = true;
    }
  });
  doc.addEventListener('keydown', (ev) => {
    if (ev.key === '/' && doc.activeElement !== searchInput && !/INPUT|TEXTAREA/.test(doc.activeElement?.tagName || '')) {
      ev.preventDefault();
      searchInput?.focus();
    } else if (ev.key === 'Escape' && searchResults && !searchResults.hidden) {
      searchResults.hidden = true;
      searchInput?.blur();
    }
  });

  // ── Language switch ─────────────────────────────────────────────────────
  const applyChromeI18n = () => {
    doc.querySelectorAll('[data-doc-i18n]').forEach((el) => {
      const k = el.dataset.docI18n;
      if (UI[lang][k] !== undefined) el.textContent = UI[lang][k];
    });
    if (searchInput) searchInput.placeholder = t('searchPlaceholder');
    doc.querySelector('.masthead-brand')?.setAttribute('aria-label', pick('EverythingConnect 首页', 'EverythingConnect Home'));
    doc.querySelector('.docs-side')?.setAttribute('aria-label', t('mobileMenu'));
    doc.querySelector('.docs-toc')?.setAttribute('aria-label', pick('本页目录', 'On This Page'));
    syncTheme();
    renderChapter(window.location.hash.replace(/^#/, ''));
  };

  doc.querySelector('[data-lang-toggle]')?.addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    siteApi?.applyLang(lang);
    applyChromeI18n();
  });

  applyChromeI18n();
})();
