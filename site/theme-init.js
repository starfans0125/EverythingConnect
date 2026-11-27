// Applies saved theme and language before first paint to prevent light/dark or language flicker.
(() => {
  'use strict';
  const root = document.documentElement;
  root.classList.add('js-ready');
  const THEME_KEY = 'ec-site-theme';
  const LANG_KEY = 'ec-site-lang';

  let savedTheme = null;
  let savedLang = null;
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t === 'light' || t === 'dark') savedTheme = t;
    const l = localStorage.getItem(LANG_KEY);
    if (l === 'zh' || l === 'en') savedLang = l;
  } catch {
    // Ignore restricted storage modes.
  }

  if (savedTheme) {
    root.setAttribute('data-theme', savedTheme);
  }
  if (savedLang) {
    root.setAttribute('data-lang', savedLang);
    root.lang = savedLang === 'en' ? 'en' : 'zh-CN';
  } else {
    root.setAttribute('data-lang', 'zh');
  }

  window.__ecSite = {
    themeKey: THEME_KEY,
    langKey: LANG_KEY,
    effectiveTheme() {
      const explicit = root.getAttribute('data-theme');
      if (explicit === 'light' || explicit === 'dark') return explicit;
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
    },
    applyTheme(next) {
      root.classList.add('theme-switching');
      if (next === 'light' || next === 'dark') {
        root.setAttribute('data-theme', next);
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch {
          // ignore
        }
      } else {
        root.removeAttribute('data-theme');
        try {
          localStorage.removeItem(THEME_KEY);
        } catch {
          // ignore
        }
      }
      window.setTimeout(() => root.classList.remove('theme-switching'), 280);
    },
    getLang() {
      return root.getAttribute('data-lang') === 'en' ? 'en' : 'zh';
    },
    applyLang(next) {
      const lang = next === 'en' ? 'en' : 'zh';
      root.setAttribute('data-lang', lang);
      root.lang = lang === 'en' ? 'en' : 'zh-CN';
      try {
        localStorage.setItem(LANG_KEY, lang);
      } catch {
        // ignore
      }
    },
  };
})();
