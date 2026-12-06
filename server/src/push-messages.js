// Push notification texts, one entry per app UI language (the same codes as
// the client's I18n.languages). English is the fallback for any other code.
//
// {name} is who takes over, {note} the parents' note for that day (verbatim),
// {count} the days left. `inDays` holds exactly the plural categories
// Intl.PluralRules selects for the language (test/push-language.test.js
// checks that). The German texts are the ones the server sent before it
// spoke other languages and must stay byte-identical.
//
// Arabic: the body starts with Arabic text, so it renders right-to-left and
// a Latin name inside it needs no extra bidi marks.
export const PUSH_MESSAGES = {
  en: {
    titleCountdown: "Switch countdown",
    titleHandover: "Handover",
    none: "No switch coming up",
    today: "{name} takes over today",
    tomorrow: "{name} takes over tomorrow",
    tomorrowNote: '{name} takes over tomorrow — "{note}"',
    inDays: {
      one: "{name} takes over in {count} day",
      other: "{name} takes over in {count} days",
    },
  },
  de: {
    titleCountdown: "Wechsel-Countdown",
    titleHandover: "Übergabe",
    none: "Kein Wechsel in Sicht",
    today: "Heute übernimmt {name}",
    tomorrow: "Morgen übernimmt {name}",
    tomorrowNote: 'Morgen übernimmt {name} — "{note}"',
    inDays: {
      one: "Noch {count} Tag, dann übernimmt {name}",
      other: "Noch {count} Tage, dann übernimmt {name}",
    },
  },
  es: {
    titleCountdown: "Cuenta atrás",
    titleHandover: "Cambio",
    none: "No hay cambios próximos",
    today: "Hoy le toca a {name}",
    tomorrow: "Mañana le toca a {name}",
    tomorrowNote: "Mañana le toca a {name} — «{note}»",
    inDays: {
      one: "En {count} día le toca a {name}",
      many: "En {count} de días le toca a {name}",
      other: "En {count} días le toca a {name}",
    },
  },
  fr: {
    titleCountdown: "Compte à rebours",
    titleHandover: "Changement",
    none: "Aucun changement à venir",
    today: "{name} prend le relais aujourd’hui",
    tomorrow: "{name} prend le relais demain",
    tomorrowNote: "{name} prend le relais demain — « {note} »",
    inDays: {
      one: "{name} prend le relais dans {count} jour",
      many: "{name} prend le relais dans {count} de jours",
      other: "{name} prend le relais dans {count} jours",
    },
  },
  it: {
    titleCountdown: "Conto alla rovescia",
    titleHandover: "Cambio",
    none: "Nessun cambio in arrivo",
    today: "Oggi tocca a {name}",
    tomorrow: "Domani tocca a {name}",
    tomorrowNote: "Domani tocca a {name} — «{note}»",
    inDays: {
      one: "Tra {count} giorno tocca a {name}",
      many: "Tra {count} di giorni tocca a {name}",
      other: "Tra {count} giorni tocca a {name}",
    },
  },
  pt: {
    titleCountdown: "Contagem regressiva",
    titleHandover: "Troca",
    none: "Nenhuma troca próxima",
    today: "Hoje é a vez de {name}",
    tomorrow: "Amanhã é a vez de {name}",
    tomorrowNote: "Amanhã é a vez de {name} — “{note}”",
    inDays: {
      one: "Em {count} dia é a vez de {name}",
      many: "Em {count} de dias é a vez de {name}",
      other: "Em {count} dias é a vez de {name}",
    },
  },
  ru: {
    titleCountdown: "Обратный отсчёт",
    titleHandover: "Смена",
    none: "Ближайших смен нет",
    today: "Сегодня смена: {name}",
    tomorrow: "Завтра смена: {name}",
    tomorrowNote: "Завтра смена: {name} — «{note}»",
    inDays: {
      one: "Смена через {count} день: {name}",
      few: "Смена через {count} дня: {name}",
      many: "Смена через {count} дней: {name}",
      other: "Смена через {count} дня: {name}",
    },
  },
  tr: {
    titleCountdown: "Geri sayım",
    titleHandover: "Değişim",
    none: "Yaklaşan değişim yok",
    today: "Bugün değişim: {name}",
    tomorrow: "Yarın değişim: {name}",
    tomorrowNote: "Yarın değişim: {name} — “{note}”",
    inDays: {
      one: "{count} gün sonra değişim: {name}",
      other: "{count} gün sonra değişim: {name}",
    },
  },
  id: {
    titleCountdown: "Hitung mundur",
    titleHandover: "Pergantian",
    none: "Tidak ada pergantian dalam waktu dekat",
    today: "Hari ini giliran {name}",
    tomorrow: "Besok giliran {name}",
    tomorrowNote: "Besok giliran {name} — “{note}”",
    inDays: {
      other: "{count} hari lagi giliran {name}",
    },
  },
  ko: {
    titleCountdown: "교대 카운트다운",
    titleHandover: "교대",
    none: "예정된 교대 없음",
    today: "오늘 {name}에게 교대",
    tomorrow: "내일 {name}에게 교대",
    tomorrowNote: "내일 {name}에게 교대 — “{note}”",
    inDays: {
      other: "{count}일 후 {name}에게 교대",
    },
  },
  ja: {
    titleCountdown: "交代カウントダウン",
    titleHandover: "交代",
    none: "予定されている交代はありません",
    today: "今日{name}に交代",
    tomorrow: "明日{name}に交代",
    tomorrowNote: "明日{name}に交代「{note}」",
    inDays: {
      other: "あと{count}日で{name}に交代",
    },
  },
  "zh-Hans": {
    titleCountdown: "交接倒计时",
    titleHandover: "交接",
    none: "近期没有交接",
    today: "今天交接给{name}",
    tomorrow: "明天交接给{name}",
    tomorrowNote: "明天交接给{name}——“{note}”",
    inDays: {
      other: "还有 {count} 天交接给{name}",
    },
  },
  hi: {
    titleCountdown: "उलटी गिनती",
    titleHandover: "बारी",
    none: "जल्द कोई बारी नहीं बदल रही",
    today: "आज {name} की बारी",
    tomorrow: "कल {name} की बारी",
    tomorrowNote: 'कल {name} की बारी — "{note}"',
    inDays: {
      one: "{count} दिन में {name} की बारी",
      other: "{count} दिनों में {name} की बारी",
    },
  },
  ar: {
    titleCountdown: "العد التنازلي",
    titleHandover: "الانتقال",
    none: "لا يوجد انتقال قريب",
    today: "الانتقال إلى {name} اليوم",
    tomorrow: "الانتقال إلى {name} غدًا",
    tomorrowNote: "الانتقال إلى {name} غدًا — «{note}»",
    inDays: {
      zero: "الانتقال إلى {name} بعد {count} يوم",
      one: "الانتقال إلى {name} بعد يوم واحد",
      two: "الانتقال إلى {name} بعد يومين",
      few: "الانتقال إلى {name} بعد {count} أيام",
      many: "الانتقال إلى {name} بعد {count} يومًا",
      other: "الانتقال إلى {name} بعد {count} يوم",
    },
  },
};

export const PUSH_LANGUAGES = Object.freeze(Object.keys(PUSH_MESSAGES));

export function isPushLanguage(lang) {
  return typeof lang === "string" && Object.hasOwn(PUSH_MESSAGES, lang);
}

// Single pass, so a name or note that happens to contain "{note}" or "$&"
// comes out verbatim instead of being substituted again.
function fill(template, params) {
  return template.replace(/\{(\w+)\}/g, (_, key) => params[key]);
}

/** Text for `key` ("none", "today", ..., or "inDays" with params.count) in `lang`, English if unsupported. */
export function pushMessage(lang, key, params = {}) {
  const code = isPushLanguage(lang) ? lang : "en";
  const dict = PUSH_MESSAGES[code];
  if (key !== "inDays") return fill(dict[key], params);
  const template = dict.inDays[new Intl.PluralRules(code).select(params.count)];
  return fill(template, { ...params, count: new Intl.NumberFormat(code).format(params.count) });
}
