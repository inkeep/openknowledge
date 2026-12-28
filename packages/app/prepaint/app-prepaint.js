/* STOP: prepaint-script-plugin.ts serves this file as written, as a classic <script src>. Keep it a classic script: an import or export statement here is a syntax error that stops every step in the file. */
(() => {
  let mode = 'wysiwyg';
  try {
    const raw = localStorage.getItem('ok-editor-mode-v1');
    if (raw === 'wysiwyg' || raw === 'source') mode = raw;
  } catch {}
  window.__OK_EDITOR_MODE__ = mode;
})();
(() => {
  const isMode = (v) => v === 'light' || v === 'dark' || v === 'system';
  const isThemeId = (v) => typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v);
  let pref = 'system';
  try {
    const r = localStorage.getItem('ok-theme-v1');
    if (isMode(r)) pref = r;
  } catch {}
  let slots = null;
  try {
    const raw = localStorage.getItem('ok-color-theme-pair-v1');
    if (raw) {
      const o = JSON.parse(raw);
      if (o?.light && o?.dark) {
        slots = o;
        if (isMode(o.pref)) pref = o.pref;
      }
    }
  } catch {}
  let dark = pref === 'dark';
  if (pref === 'system') {
    try {
      dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {}
  }
  let ct = null;
  let slot = null;
  if (slots) {
    slot = dark ? slots.dark : slots.light;
    if (isThemeId(slot?.id)) {
      dark = !!slot.dark;
      if (slot.id !== 'default') ct = slot.id;
    }
  }
  let runtimeCss = null;
  if (ct?.startsWith('saved-')) {
    if (typeof slot?.css === 'string' && slot.css) runtimeCss = slot.css;
    if (!runtimeCss) ct = null;
  }
  if (dark) document.documentElement.classList.add('dark');
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', dark ? '__OK_CHROME_BG_DARK__' : '__OK_CHROME_BG_LIGHT__');
  if (ct) document.documentElement.setAttribute('data-color-theme', ct);
  if (runtimeCss) {
    const s = document.createElement('style');
    s.id = 'ok-saved-theme';
    s.textContent = runtimeCss;
    document.head.appendChild(s);
  }
  if (window.okDesktop) {
    document.documentElement.classList.add('electron-mode');
    document.documentElement.classList.add(`electron-platform-${window.okDesktop.platform}`);
  }
})();
(() => {
  window.__OK_STARTUP_LOCALE__ = 'en';
  try {
    const o = JSON.parse(localStorage.getItem('ok-language-v1'));
    if (typeof o?.locale === 'string' && /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{2,8})*$/.test(o.locale)) {
      document.documentElement.lang = o.locale;
      document.documentElement.dir = o.dir === 'rtl' ? 'rtl' : 'ltr';
      window.__OK_STARTUP_LOCALE__ = o.locale;
      return;
    }
  } catch {}
  const languageScript = (tag) => {
    try {
      const { language, script } = new Intl.Locale(tag).maximize();
      return `${language}-${script}`;
    } catch {
      return null;
    }
  };
  const locales = 'en zh-Hans zh-Hant hi es fr bn pt-BR id ko pl ru'.split(' ');
  for (const tag of navigator.languages) {
    const wanted = languageScript(tag);
    const locale = locales.find((candidate) => languageScript(candidate) === wanted);
    if (locale) {
      window.__OK_STARTUP_LOCALE__ = locale;
      return;
    }
  }
})();
(() => {
  const files = JSON.parse(document.currentScript?.dataset.locales ?? '{}');
  const locale = window.__OK_STARTUP_LOCALE__;
  if (!Object.hasOwn(files, locale)) return;
  const link = document.createElement('link');
  link.rel = 'modulepreload';
  link.crossOrigin = '';
  link.href = files[locale];
  document.head.append(link);
})();
(() => {
  const shell = document.querySelector('meta[name="ok-shell"]');
  if (window.okDesktop || !shell) return;

  const entry = document.currentScript?.dataset.entry;
  const fallback = document.currentScript?.dataset.fallbackEntry;
  if (!entry) return;

  document.addEventListener(
    'error',
    ({ target }) => {
      if (target instanceof HTMLLinkElement && target.rel === 'modulepreload')
        fetch(target.href).catch(() => {});
    },
    true,
  );

  const entryUrl = new URL(entry, document.baseURI).href;
  const RELOADED = 'ok-startup-reloaded-v1';
  const startup = new AbortController();
  const { signal } = startup;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  for (const type of ['beforeunload', 'pagehide', 'input'])
    window.addEventListener(type, stop, { capture: true, signal });
  const canReload = () =>
    !stopped &&
    navigator.onLine &&
    !document.querySelector('[role="dialog"], [role="alertdialog"]');
  const retryStartup = (failed) => {
    if (!canReload()) return failed();
    try {
      const attempt = Number(sessionStorage.getItem(RELOADED));
      const delay = [0, 3000, 8000, 15000, 16000, 15000][attempt];
      if (delay === undefined) return failed();
      sessionStorage.setItem(RELOADED, String(attempt + 1));
      setTimeout(() => {
        if (canReload()) window.location.reload();
        else failed();
      }, delay);
    } catch {
      failed();
    }
  };
  const onStarted = () => {
    stop();
    startup.abort();
    delete window.__OK_RETRY_STARTUP__;
    try {
      sessionStorage.removeItem(RELOADED);
    } catch {}
  };
  const onEntryLoaded = () => {
    if (shell.content !== 'cloud-web') return onStarted();
    window.__OK_RETRY_STARTUP__ = retryStartup;
    window.addEventListener('ok:startup-drawn', onStarted, { signal });
    window.addEventListener(
      'vite:preloadError',
      ({ payload }) => {
        if (!(payload instanceof Error)) return;
        const url = /is not a valid JavaScript MIME type for module script '([^']+)'/.exec(
          payload.message,
        )?.[1];
        if (url?.startsWith(`${location.origin}/assets/`)) fetch(url).catch(() => {});
        if (
          /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed)/.test(
            payload.message,
          )
        )
          payload.message = `Cloud startup: ${payload.message}`;
      },
      { signal },
    );
  };
  const onStartupResult = (event) => {
    const script = event.target;
    if (
      !event.isTrusted ||
      !(script instanceof HTMLScriptElement) ||
      script.type !== 'module' ||
      script.src !== entryUrl
    )
      return;

    document.removeEventListener('load', onStartupResult, true);
    document.removeEventListener('error', onStartupResult, true);
    if (event.type === 'load') {
      onEntryLoaded();
      return;
    }

    const retry = document.createElement('script');
    for (const name of ['type', 'crossorigin', 'integrity', 'referrerpolicy', 'fetchpriority']) {
      const value = script.getAttribute(name);
      if (value !== null) retry.setAttribute(name, value);
    }
    retry.nonce = script.nonce;
    retry.dataset.okStartupRetry = '';
    retry.src = fallback || script.src;
    retry.addEventListener('load', onEntryLoaded);
    retry.addEventListener('error', (retryError) => {
      if (!retryError.isTrusted || retryError.target !== retry) return;
      retryStartup(() => {
        const template = document.getElementById('ok-cloud-startup-recovery');
        const panel = document.getElementById('ok-cloud-startup-panel');
        if (template instanceof HTMLTemplateElement && panel) {
          const copy = JSON.parse(template.dataset.messages);
          const lang = window.__OK_STARTUP_LOCALE__;
          const locale = Object.hasOwn(copy, lang) ? lang : 'en';
          const [reload, reportBug] = template.content.cloneNode(true).children;
          panel.className = template.dataset.panelClass;
          panel.lang = locale;
          panel.dir = (locale === lang && document.documentElement.dir) || 'ltr';
          reload.textContent = copy[locale].reload;
          reload.addEventListener('click', () => window.location.reload());
          reportBug.textContent = copy[locale].reportBug;
          panel.append(reload, reportBug);
          panel.querySelector('[role="status"]').textContent = copy[locale].status;
        }
      });
    });
    document.head.append(retry);
  };

  document.addEventListener('load', onStartupResult, true);
  document.addEventListener('error', onStartupResult, true);
})();
