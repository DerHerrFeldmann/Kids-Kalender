// UI language: dictionaries, lookup with plurals and {param} interpolation,
// and which language is active. English is the base language: the source of
// truth for keys and the fallback for anything another dictionary lacks.
//
// Each language is one file in locales/ that calls I18n.register(). Only
// English (locales/en.js, the fallback) is a <script> tag in index.html; the
// active language's file is written in right after i18n.js while the page is
// still parsing, and a language picked later is loaded on demand. All files
// are in sw.js's precache, so every language also works offline. Adding a
// language means adding its file, its `languages` entry below and its sw.js
// entry (tests/i18n.spec.js checks all three agree).
//
// The choice is device-local (like the Barrierefreiheit-Hilfen): kept under
// its own localStorage key, never synced or backed up. No key = "Automatic",
// i.e. follow the device language.
//
// Plain script like sync.js (browser global), also loadable with require()
// so the dictionaries can be checked in Node.
const I18n = (() => {
  const STORAGE_KEY = "kk.lang";
  const BASE = "en";
  const PLURAL_SUFFIXES = ["zero", "one", "two", "few", "many", "other"];

  // Every language the app has, in picker order, known before any of their
  // dictionaries is loaded. name is the language's own name ("Deutsch"),
  // shown as is in every UI language. Must equal each locale file's meta.
  const languages = [
    { code: "en", name: "English", dir: "ltr", locale: "en-US" },
    { code: "de", name: "Deutsch", dir: "ltr", locale: "de-DE" },
    { code: "es", name: "Español", dir: "ltr", locale: "es-ES" },
    { code: "fr", name: "Français", dir: "ltr", locale: "fr-FR" },
    { code: "it", name: "Italiano", dir: "ltr", locale: "it-IT" },
    { code: "pt", name: "Português", dir: "ltr", locale: "pt-BR" },
    { code: "ru", name: "Русский", dir: "ltr", locale: "ru-RU" },
    { code: "tr", name: "Türkçe", dir: "ltr", locale: "tr-TR" },
    { code: "id", name: "Bahasa Indonesia", dir: "ltr", locale: "id-ID" },
    { code: "ko", name: "한국어", dir: "ltr", locale: "ko-KR" },
    { code: "ja", name: "日本語", dir: "ltr", locale: "ja-JP" },
    { code: "zh-Hans", name: "简体中文", dir: "ltr", locale: "zh-CN" },
    { code: "hi", name: "हिन्दी", dir: "ltr", locale: "hi-IN" },
    { code: "ar", name: "العربية", dir: "rtl", locale: "ar" },
  ];
  // The loaded ones only: en at startup plus whatever was asked for since.
  const dictionaries = {};
  // In-flight loads by code, so asking twice fetches once.
  const loading = {};
  const listeners = [];
  const warned = new Set();
  // Per language code; locale() runs for every date and number on screen.
  let localeCache = {};
  let current = null;
  // Bumped by every switch, so only the last one asked for is applied when
  // several dictionaries are still on their way.
  let switchSeq = 0;

  function register(code, meta, dict) {
    dictionaries[code] = dict;
  }

  function info(code) {
    return languages.find((l) => l.code === code);
  }

  function storage() {
    try {
      // Only in a browser: Node's own experimental localStorage warns on access.
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null; // storage blocked (private mode, sandboxed frame)
    }
  }

  /** The stored choice if it names a known language, else null ("auto"). */
  function storedChoice() {
    try {
      const code = storage()?.getItem(STORAGE_KEY);
      return code && info(code) ? code : null;
    } catch {
      return null;
    }
  }

  function deviceTags() {
    const nav = globalThis.navigator;
    if (!nav) return [];
    if (nav.languages && nav.languages.length) return [...nav.languages];
    return nav.language ? [nav.language] : [];
  }

  // Chinese is chosen by script, not region: zh-TW/zh-HK/zh-MO mean
  // Traditional, everything else Simplified. Only matters once a zh-Hans or
  // zh-Hant language is listed.
  function chineseScript(lower) {
    if (/-hant\b/.test(lower) || /-(tw|hk|mo)\b/.test(lower)) return "zh-Hant";
    return "zh-Hans";
  }

  // Deprecated primary subtags some systems still report (Android/Java gave
  // Indonesian as "in" for years).
  const LEGACY_PRIMARY = { in: "id", iw: "he", ji: "yi" };

  function codeFor(lowerCode) {
    return languages.find(({ code }) => code.toLowerCase() === lowerCode)?.code || null;
  }

  /** Best known language for a list of BCP 47 tags, in preference order: per tag the exact match, then its primary subtag. */
  function match(tags) {
    for (const tag of tags) {
      const subtags = String(tag || "").toLowerCase().replace(/_/g, "-").split("-");
      if (!subtags[0]) continue;
      const primary = (subtags[0] = LEGACY_PRIMARY[subtags[0]] || subtags[0]);
      const lower = subtags.join("-");
      const exact = codeFor(lower);
      if (exact) return exact;
      if (primary === "zh") {
        const script = codeFor(chineseScript(lower).toLowerCase());
        if (script) return script;
      }
      const byPrimary = codeFor(primary);
      if (byPrimary) return byPrimary;
    }
    return null;
  }

  /** Stored choice, else the device language if supported, else English. Needs no dictionary loaded. */
  function resolve() {
    return storedChoice() || deviceLanguage();
  }

  function deviceLanguage() {
    return match(deviceTags()) || BASE;
  }

  /** The active language: the resolved one once its dictionary is loaded, English until then. */
  function lang() {
    if (!current) {
      const code = resolve();
      current = dictionaries[code] ? code : BASE;
    }
    return current;
  }

  /** Loads a language's dictionary (classic script, like the eager ones; the service worker answers it offline). Resolves to whether it is available; a failure can be retried. */
  function load(code) {
    if (dictionaries[code]) return Promise.resolve(true);
    if (!info(code) || typeof document === "undefined") return Promise.resolve(false);
    if (!loading[code]) {
      loading[code] = new Promise((done) => {
        const script = document.createElement("script");
        script.src = `locales/${code}.js`;
        script.onload = () => done(Boolean(dictionaries[code]));
        script.onerror = () => {
          script.remove();
          done(false);
        };
        document.head.append(script);
      }).then((ok) => {
        delete loading[code];
        return ok;
      });
    }
    return loading[code];
  }

  /** "auto" or the stored language code. */
  function choice() {
    return storedChoice() || "auto";
  }

  /** Intl locale for dates, numbers and plurals: the device's own tag when it is a variant of the active language (keeps e.g. en-GB or de-AT formatting), else the language's default. */
  function locale(code = lang()) {
    if (!localeCache[code]) localeCache[code] = computeLocale(code);
    return localeCache[code];
  }

  function computeLocale(code) {
    // The first device tag that picks this language (e.g. ar-EG for "ar").
    const device = deviceTags().find((tag) => match([tag]) === code);
    const candidate = device ? String(device).replace(/_/g, "-") : info(code)?.locale || code;
    try {
      return Intl.getCanonicalLocales(candidate)[0];
    } catch {
      return info(code)?.locale || BASE;
    }
  }

  function dir() {
    return info(lang())?.dir || "ltr";
  }

  function interpolate(text, params, loc) {
    if (!params) return text;
    return text.replace(/\{(\w+)\}/g, (whole, name) => {
      if (!(name in params)) return whole;
      const value = params[name];
      return typeof value === "number" ? new Intl.NumberFormat(loc).format(value) : String(value);
    });
  }

  function lookup(code, key, params) {
    const dict = dictionaries[code];
    if (!dict) return undefined;
    if (params && typeof params.count === "number") {
      const category = new Intl.PluralRules(locale(code)).select(params.count);
      const text = dict[`${key}_${category}`] ?? dict[`${key}_other`];
      if (text !== undefined) return text;
    }
    return dict[key];
  }

  /** The text for `key` in the active language, falling back to English and finally to the key itself. `params.count` picks the plural form (key_one, key_other, ...). */
  function t(key, params) {
    const code = lang();
    let text = lookup(code, key, params);
    let loc = locale(code);
    if (text === undefined && code !== BASE) {
      text = lookup(BASE, key, params);
      loc = locale(BASE);
    }
    if (text === undefined) {
      if (!warned.has(key)) {
        warned.add(key);
        console.warn(`[i18n] missing translation: ${key}`);
      }
      return key;
    }
    return interpolate(text, params, loc);
  }

  /** Fills static markup: data-i18n (text), data-i18n-aria-label, data-i18n-placeholder; also <html lang/dir>. */
  function apply(root = document) {
    for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
    for (const el of root.querySelectorAll("[data-i18n-aria-label]")) el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
    for (const el of root.querySelectorAll("[data-i18n-placeholder]")) el.setAttribute("placeholder", t(el.dataset.i18nPlaceholder));
    const html = root.documentElement || document.documentElement;
    html.lang = lang();
    html.dir = dir();
  }

  function notify() {
    for (const cb of listeners) cb(lang());
  }

  function commit(picked, code) {
    const store = storage();
    try {
      if (picked === "auto") store?.removeItem(STORAGE_KEY);
      else store?.setItem(STORAGE_KEY, picked);
    } catch {
      // Storage full/blocked: the switch still applies for this session.
    }
    current = code;
    if (typeof document !== "undefined") apply(document);
    notify();
  }

  /**
   * Switches the UI language ("auto" = follow the device), persists it on this
   * device and notifies onChange listeners. At once if the dictionary is
   * loaded, else once it is; resolves to whether the switch happened. If it
   * can't be loaded nothing changes (language, stored choice, screen).
   */
  function setLanguage(code) {
    const picked = info(code) ? code : "auto";
    const target = picked === "auto" ? deviceLanguage() : picked;
    const seq = ++switchSeq;
    if (dictionaries[target]) {
      commit(picked, target);
      return Promise.resolve(true);
    }
    return load(target).then((ok) => {
      if (!ok || seq !== switchSeq) return false;
      commit(picked, target);
      return true;
    });
  }

  function onChange(cb) {
    listeners.push(cb);
  }

  // "Automatic" follows the device: pick up a language change made in the
  // OS settings while the app is open.
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("languagechange", () => {
      localeCache = {};
      if (storedChoice() || deviceLanguage() === lang()) return;
      setLanguage("auto");
    });
  }

  return {
    STORAGE_KEY,
    BASE,
    PLURAL_SUFFIXES,
    languages,
    dictionaries,
    register,
    match,
    resolve,
    lang,
    choice,
    locale,
    dir,
    t,
    apply,
    setLanguage,
    onChange,
  };
})();

// The active language's dictionary must be there before the app's first
// render (no English flash, no raw keys): while index.html is still being
// parsed, write its <script> in right after this one. Parser-inserted, it runs
// before the app files below it, like the old static tags did.
if (typeof document !== "undefined" && document.readyState === "loading") {
  const code = I18n.resolve();
  if (code !== I18n.BASE) document.write(`<script src="locales/${code}.js"></script>`);
}

if (typeof module !== "undefined") module.exports = I18n;
