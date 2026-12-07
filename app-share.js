// app-share.js: sharing a month. The share image (canvas drawing + share/download), the
// #share= month link with its import dialog, and the share choice sheet.

/** Solid fill of an owner cell on the canvas, or undefined for "both" (split fill). */
function fillOf(owner) {
  return { none: LIGHT_INK, p1: colorOf("p1"), p2: colorOf("p2") }[owner];
}

function drawCellBackground(ctx, rect, info, rtl = false) {
  const { x, y, w, h } = rect;
  const solid = fillOf(info.owner);
  if (solid) {
    ctx.fillStyle = solid;
    ctx.fillRect(x, y, w, h);
    return;
  }
  // both: see splitColorsFor() for how first/second are decided
  ctx.fillStyle = info.split.first;
  ctx.fillRect(x, y, w, h);
  // The second fill: the top-right triangle (top-left in RTL), as in the
  // CSS gradient.
  ctx.fillStyle = info.split.second;
  ctx.beginPath();
  if (rtl) {
    ctx.moveTo(x + w, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + h);
  } else {
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
  }
  ctx.closePath();
  ctx.fill();
}

const CANVAS_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';

function canvasFont(weight, size) {
  return `${weight} ${size}px ${CANVAS_FONT_FAMILY}`;
}

function drawCalendarToCanvas(canvas) {
  const cells = buildMonthCells(state.displayedMonth);
  const cols = 7;
  const rows = cells.length / 7;
  const cellW = 108;
  const cellH = 132;
  const headerH = 110;
  const weekdayH = 56;
  const width = cellW * cols;
  const height = headerH + weekdayH + cellH * rows;

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  // RTL: the image mirrors like the app (week runs from the right, numbers
  // top right); `start`/`end` alignment then follows ctx.direction.
  const rtl = isRtl();
  ctx.direction = rtl ? "rtl" : "ltr";
  const colX = (col) => (rtl ? cols - 1 - col : col) * cellW;

  ctx.fillStyle = LIGHT_INK;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = DARK_INK;
  ctx.font = canvasFont(700, 46);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(monthTitle(state.displayedMonth), width / 2, 42);

  // Legend: colored dot + name per parent, centered under the title.
  // In RTL the entries run from the right, each dot right of its name.
  ctx.font = canvasFont(600, 22);
  ctx.textAlign = "left";
  const legend = ["p1", "p2"].map((b) => ({ b, name: nameOf(b), w: ctx.measureText(nameOf(b)).width }));
  if (rtl) legend.reverse();
  const legendGap = 40;
  let lx = (width - legend.reduce((sum, e) => sum + 22 + e.w, 0) - legendGap) / 2;
  legend.forEach(({ b, name, w }) => {
    ctx.fillStyle = colorOf(b);
    ctx.beginPath();
    ctx.arc(rtl ? lx + w + 14 : lx + 8, 88, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = DARK_INK;
    ctx.fillText(name, rtl ? lx : lx + 22, 88);
    lx += 22 + w + legendGap;
  });
  ctx.textAlign = "center";

  // Weekday labels as in the app: small gray "Mo Di …" on white, no band.
  ctx.fillStyle = "#5b5b60";
  ctx.font = canvasFont(600, 20);
  weekdaySymbols().forEach((symbol, i) => {
    ctx.fillText(symbol, colX(i) + cellW / 2, headerH + weekdayH / 2);
  });

  cells.forEach(({ date, current }, index) => {
    const col = index % 7;
    const row = Math.floor(index / 7);
    const x = colX(col);
    const y = headerH + weekdayH + row * cellH;
    // Inline-start / inline-end x of the cell's content, 10px / 14px in.
    const startX = rtl ? x + cellW - 10 : x + 10;

    ctx.globalAlpha = current ? 1 : OUTSIDE_MONTH_OPACITY;
    const cellInfo = describeCell(date);
    drawCellBackground(ctx, { x, y, w: cellW, h: cellH }, cellInfo, rtl);
    // Same rule as applyOwnerVisual(): the number sits over the solid fill
    // (or the second triangle of a split), the note dot over the base fill.
    const numFill = cellInfo.split ? cellInfo.split.second : fillOf(cellInfo.owner);
    const dotFill = cellInfo.split ? cellInfo.split.first : numFill;
    ctx.fillStyle = inkFor(numFill);
    ctx.font = canvasFont(600, 24);
    ctx.textAlign = "start";
    ctx.textBaseline = "top";
    ctx.fillText(formatDayNumber(date), startX, y + 8);
    if (cellInfo.owner !== "none" && a11yAidsOn()) {
      // Same cue as .owner-mark in the app: initials over the base fill,
      // well left of the (split) note dot.
      ctx.fillStyle = inkFor(dotFill);
      ctx.font = canvasFont(700, 18);
      ctx.textBaseline = "bottom";
      ctx.fillText(ownerGlyph(cellInfo.owner), startX, y + cellH - 8);
    }
    if (cellInfo.hasNote) {
      ctx.beginPath();
      ctx.fillStyle = inkFor(dotFill);
      // On a split day the corner lies on the diagonal: shift the dot inward
      // into the base triangle, like .note-dot in the app.
      const inset = cellInfo.split ? 36 : 14;
      ctx.arc(rtl ? x + inset : x + cellW - inset, y + cellH - 14, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = LIGHT_INK;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    ctx.strokeStyle = "rgba(0,0,0,0.12)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, cellW, cellH);
  });
}

// Shares the file via the share sheet where possible, else downloads it. A
// cancelled share sheet means cancel, not "download anyway". Never confirms
// success; iOS doesn't either.
async function shareOrDownloadFile(blob, filename, title) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
      // Any other rejection is a genuine failure: fall through to the download.
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function shareCalendar() {
  const canvas = document.getElementById("shareCanvas");
  drawCalendarToCanvas(canvas);

  canvas.toBlob((blob) => {
    if (blob) shareOrDownloadFile(blob, `kalender-${dateKey(state.displayedMonth)}.png`, monthTitle(state.displayedMonth));
  }, "image/png");
}

// --- Monat als Link teilen -------------------------------------------------
// Complements shareCalendar() (a flattened PNG): this hands over the *data*
// for one month as a link, so whoever opens it (e.g. from WhatsApp) gets the
// days written into their own localStorage instead of a picture they'd have
// to retype by hand.
const SHARE_HASH_PREFIX = "#share=";

// atob/btoa only handle Latin1 byte strings, so a note containing e.g. "ä"
// would throw InvalidCharacterError without going through UTF-8 bytes first.
function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(encoded) {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function buildShareMonthPayload(month) {
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const entries = {};
  const notes = {};
  const splitOrder = {};
  for (let day = 1; day <= daysInMonth; day++) {
    const key = dateKey(new Date(year, monthIndex, day));
    if (state.entries[key]) entries[key] = state.entries[key];
    if (state.notes[key]) notes[key] = state.notes[key];
    if (state.splitOrder[key]) splitOrder[key] = state.splitOrder[key];
  }
  return { v: 1, y: year, m: monthIndex + 1, entries, notes, splitOrder };
}

async function shareMonthLink() {
  const payload = buildShareMonthPayload(state.displayedMonth);
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const url = `${location.origin}${location.pathname}${SHARE_HASH_PREFIX}${encoded}`;
  const title = t("share.monthLinkTitle", { month: monthTitle(state.displayedMonth) });

  const outcome = await shareUrl(url, title);
  if (outcome === "copied") await askInfo({ title: t("dialog.linkCopied.title"), text: t("dialog.linkCopied.text") });
}

function parseShareHash() {
  if (!location.hash.startsWith(SHARE_HASH_PREFIX)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(location.hash.slice(SHARE_HASH_PREFIX.length)));
    if (!payload || typeof payload !== "object") return null;
    if (!Number.isInteger(payload.y) || !Number.isInteger(payload.m) || payload.m < 1 || payload.m > 12) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// Overwrites the whole target month, not just the keys the payload lists: a
// day the sender cleared back to "none" simply has no `entries` key at all,
// so leaving the recipient's own old value for that day untouched would
// silently keep stale data around instead of replacing it as intended.
// `monthKeys.has(key)` also guards against a payload's own maps claiming
// dates outside the month it says it covers.
function mergeSharedMonth(payload) {
  const monthIndex = payload.m - 1;
  const daysInMonth = new Date(payload.y, monthIndex + 1, 0).getDate();
  const monthKeys = new Set();
  for (let day = 1; day <= daysInMonth; day++) {
    monthKeys.add(dateKey(new Date(payload.y, monthIndex, day)));
  }
  for (const key of monthKeys) {
    delete state.entries[key];
    delete state.notes[key];
    delete state.splitOrder[key];
  }

  const sanitizedEntries = migrateLegacyOwnerMap(asPlainObjectOrFallback(payload.entries, {}));
  const sanitizedSplitOrder = migrateLegacyOwnerMap(asPlainObjectOrFallback(payload.splitOrder, {}));
  const sanitizedNotes = asPlainObjectOrFallback(payload.notes, {});

  for (const [key, value] of Object.entries(sanitizedEntries)) {
    if (monthKeys.has(key)) state.entries[key] = value;
  }
  for (const [key, value] of Object.entries(sanitizedSplitOrder)) {
    if (monthKeys.has(key)) state.splitOrder[key] = value;
  }
  for (const [key, value] of Object.entries(sanitizedNotes)) {
    if (monthKeys.has(key) && typeof value === "string" && value) state.notes[key] = value;
  }

  saveEntryState();
  saveJSON("notes");
}

// Set for the duration of an open #importDialog, so closeImportDialog() has
// the payload to merge without re-decoding the (already stripped) hash.
let pendingSharePayload = null;

// window.confirm() silently no-ops in an iOS "Add to Home Screen" standalone
// app - there's no browser chrome left to host the native dialog, so a
// confirm() call there just returns false without ever showing anything to
// the user. A same-page <dialog> (like every other prompt in this app) has
// no such dependency on browser chrome and works the same in standalone mode.
function handleIncomingShare() {
  const payload = parseShareHash();
  if (!payload) return;
  if (isReadOnly()) {
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  // The hash is stripped only once the dialog is answered (closeImportDialog):
  // a reload before that must find the link still there.
  pendingSharePayload = payload;
  const monthLabel = monthTitle(new Date(payload.y, payload.m - 1, 1));
  const dayCount = Object.keys(asPlainObjectOrFallback(payload.entries, {})).length;
  document.getElementById("importDialogTitle").textContent = t("dialog.import.title", { month: monthLabel });
  document.getElementById("importDialogText").textContent = t(
    syncEngine.isEnabled() ? "dialog.import.textShared" : "dialog.import.text",
    { count: dayCount }
  );
  const dialog = document.getElementById("importDialog");
  dialog.returnValue = "";
  showModalFrom(dialog);
  dialog.focus();
}

function closeImportDialog() {
  // Whatever the answer, strip the hash so reloading (or the PWA relaunching
  // on this URL later) can't re-trigger the prompt or re-apply the import.
  history.replaceState(null, "", location.pathname + location.search);
  const dialog = document.getElementById("importDialog");
  if (dialog.returnValue === "accept" && pendingSharePayload) {
    const payload = pendingSharePayload;
    mergeSharedMonth(payload);
    state.displayedMonth = startOfMonth(new Date(payload.y, payload.m - 1, 1));
    render();
  }
  pendingSharePayload = null;
}

// The data link only helps someone who keeps their own calendar: with a
// shared calendar (or on a kid's read-only device) everybody already has the
// data, so the picture is the only thing left to share.
function onShareBtnClick() {
  if (syncEngine.isEnabled()) shareCalendar();
  else openShareDialog();
}

function openShareDialog() {
  const dialog = document.getElementById("shareDialog");
  dialog.returnValue = "";
  document.getElementById("shareDialogTitle").textContent = t("share.titleMonth", { month: monthTitle(state.displayedMonth) });
  showModalFrom(dialog, document.getElementById("shareBtn"));
  // Avoid auto-focusing "Als Bild" (default first-focusable behaviour of
  // showModal()), which draws a :focus-visible ring around it even though
  // the user never interacted with it - focus the dialog itself instead,
  // same as openSettings().
  dialog.focus();
}

function closeShareDialog() {
  const choice = document.getElementById("shareDialog").returnValue;
  if (choice === "image") shareCalendar();
  else if (choice === "link") shareMonthLink();
}
