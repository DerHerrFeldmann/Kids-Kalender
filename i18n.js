// UI language: dictionaries, lookup with plurals and {param} interpolation,
// and which language is active. English is the base language: the source of
// truth for keys and the fallback for anything another dictionary lacks.
//
// Each language is one file in locales/ that calls I18n.register(); adding a
// language means adding that file (plus its <script> tag in index.html and
// its entry in sw.js's precache list).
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

  const dictionaries = {};
  // [{ code, name, dir, locale }] in registration order; name is the
  // language's own name ("Deutsch"), shown as is in every UI language.
  const languages = [];
  const listeners = [];
  const warned = new Set();
  // Per language code; locale() runs for every date and number on screen.
  let localeCache = {};
  let current = null;

  function register(code, meta, dict) {
    if (!dictionaries[code]) languages.push({ code, name: meta.name, dir: meta.dir || "ltr", locale: meta.locale || code });
    dictionaries[code] = dict;
    current = null; // re-resolve: the stored/device language may only exist now
    localeCache = {};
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

  /** The stored choice if it names a registered language, else null ("auto"). */
  function storedChoice() {
    try {
      const code = storage()?.getItem(STORAGE_KEY);
      return code && dictionaries[code] ? code : null;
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
  // zh-Hant dictionary is registered.
  function chineseScript(lower) {
    if (/-hant\b/.test(lower) || /-(tw|hk|mo)\b/.test(lower)) return "zh-Hant";
    return "zh-Hans";
  }

  // Deprecated primary subtags some systems still report (Android/Java gave
  // Indonesian as "in" for years).
  const LEGACY_PRIMARY = { in: "id", iw: "he", ji: "yi" };

  function codeFor(lowerCode) {
    return Object.keys(dictionaries).find((code) => code.toLowerCase() === lowerCode) || null;
  }

  /** Best registered language for a list of BCP 47 tags, in preference order: per tag the exact match, then its primary subtag. */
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

  /** Stored choice, else the device language if supported, else English. */
  function resolve() {
    return storedChoice() || match(deviceTags()) || BASE;
  }

  function lang() {
    if (!current) current = resolve();
    return current;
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

  /** Switches the UI language ("auto" = follow the device), persists it on this device and notifies onChange listeners. */
  function setLanguage(code) {
    const store = storage();
    try {
      if (code === "auto" || !dictionaries[code]) store?.removeItem(STORAGE_KEY);
      else store?.setItem(STORAGE_KEY, code);
    } catch {
      // Storage full/blocked: the switch still applies for this session.
    }
    current = code !== "auto" && dictionaries[code] ? code : null;
    if (typeof document !== "undefined") apply(document);
    notify();
  }

  function onChange(cb) {
    listeners.push(cb);
  }

  // "Automatic" follows the device: pick up a language change made in the
  // OS settings while the app is open.
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("languagechange", () => {
      localeCache = {};
      if (storedChoice()) return;
      const next = resolve();
      if (next === current) return;
      current = next;
      apply(document);
      notify();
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

if (typeof module !== "undefined") module.exports = I18n;
