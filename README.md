# Apartogether (Kinder-Kalender)

Gemeinsamer Betreuungskalender fuer getrennt lebende Eltern: Wer hat das Kind an welchem Tag? Zwei Elternteile bearbeiten, ein Kinder-Link ist nur lesend. Installierbare PWA (iPhone, Home-Bildschirm), 14 Sprachen inkl. Arabisch (RTL).

Weiterfuehrend: [Architektur](docs/ARCHITECTURE.md) | [Betrieb (Runbook)](docs/RUNBOOK.md)

## Eckdaten

| | |
|---|---|
| Web-App (GitHub Pages) | https://derherrfeldmann.github.io/Kids-Kalender/ |
| API (Cloudflare Worker) | https://apartogether-api.markofeldmann-development.workers.dev |
| Health | `GET /api/health` und `GET /api/health?strict=1` |
| Client | reines HTML/CSS/JS, kein Build-Schritt, keine Laufzeit-Abhaengigkeiten |
| Server | Cloudflare Worker + D1 (SQLite), Cron stuendlich, Web-Push (VAPID) |

## Funktionen

- Tage per Tippen oder Wischen/Ziehen den Eltern zuweisen (auch "beide", mit Reihenfolge), Notizen je Tag, Rueckgaengig.
- Monatsansicht mit naechster Uebergabe und Statistik; Monat als Bild oder Link teilen.
- Optional: gemeinsamer Online-Kalender mit zwei Eltern-Geraeten und Kinder-Link (nur lesen).
- Verbinden per eingefuegtem Einladungslink (Einstellungen → Mit Einladungslink verbinden), z. B. fuer die Home-Bildschirm-App mit eigenem Speicher; Links lassen sich dafuer auch direkt kopieren.
- Erinnerungen per Push vor Uebergaben (2x taeglich, 00:00 und 12:00 Berlin).
- Backup/Wiederherstellen als JSON-Datei.
- 14 Sprachen (en, de, es, fr, it, pt, ru, tr, id, ko, ja, zh-Hans, hi, ar), Hell/Dunkel, offlinefaehig, optionale Barrierefreiheit-Hilfen.

## So funktioniert es (kurz)

1. Local-first: alle Daten liegen zuerst in `localStorage`; ohne Online-Kalender laeuft die App rein lokal.
2. Ein Online-Kalender entsteht per `POST /api/calendars`; es gibt keine Konten, nur zwei lange Zufallsschluessel (Schreib- und Leseschluessel).
3. Die Schluessel stehen im Link-Fragment (`#k=...&r=...`), das Browser nie an Server senden.
4. Der Server speichert nur SHA-256-Hashes der Schluessel.
5. Der Sync-Client vergleicht den App-Stand mit dem letzten Sync-Stand und sendet die Differenz; geaendert wird per Revisionszaehler, Konflikte fragt die App nach.
6. Geraete holen Aenderungen per Polling (alle 30 s) und nach jeder Bearbeitung.
7. Push: Geraete melden sich mit ihrer Push-Adresse an, Eltern-Geraete laden die kommenden Uebergaben hoch, ein stuendlicher Cron versendet.
8. Nach 400 Tagen ohne Nutzung wird ein Kalender automatisch geloescht; Eltern koennen ihn jederzeit sofort loeschen.

Details: [ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Repository-Karte

| Pfad | Inhalt |
|---|---|
| `index.html`, `styles.css`, `manifest.json` | App-Shell, Styles, PWA-Manifest |
| `sw.js` | Service Worker (Netzwerk zuerst, Cache `kk-cache-vN` als Offline-Fallback) |
| `i18n.js`, `locales/*.js` | Sprachlogik und ein Woerterbuch je Sprache |
| `sync.js` | Sync-Engine (Schluessel, Push/Pull, Konflikte, Schluesselrotation) |
| `app-*.js` (13 Dateien) | App-Logik: model, storage, editing, grid, dialogs, notes, share, sync, push, settings, connect, gestures, init |
| `icons/` | App-Icons (SVG-Quellen und PNGs) |
| `scripts/e2e-api.sh` | startet den echten Worker mit frischer lokaler D1 fuer die E2E-Tests |
| `scripts/render-icons.sh` | rendert die PNG-Icons aus den SVGs (braucht rsvg-convert, ImageMagick) |
| `server/src/` | Worker: Routen, Kalender, Cron, Push, Throttle, Validierung, Limits |
| `server/migrations/` | D1-Migrationen (nur additiv) |
| `server/test/` | Worker-Unit-Tests (vitest) |
| `server/wrangler.toml` | Worker-Konfiguration (D1, Cron, Variablen, Observability) |
| `tests/` | Playwright-Specs; `tests/support/` Hilfen, `tests/properties/` Property-Tests (fast-check) |
| `.github/workflows/` | `ci.yml`, `nightly.yml`, `health.yml` |
| `docs/` | Architektur und Runbook |

## Lokale Entwicklung

Node-Version steht in `.nvmrc` (derzeit 26), z. B. `nvm use`.

```sh
npm ci                      # Wurzel: Playwright, axe-core, fast-check
(cd server && npm ci)       # Worker: wrangler, vitest, Web-Push-Bibliothek
```

Die App braucht nur einen statischen Server (`python3 tests/support/static-server.py 8934 .`). Playwright startet beim Testlauf beides selbst (siehe `playwright.config.js`): den statischen Server und den echten Worker ueber `scripts/e2e-api.sh`. Dieses Skript wendet alle Migrationen auf eine frische lokale D1 an (`.e2e-state/`) und startet `wrangler dev --local`; es braucht keinen Cloudflare-Login. Ports ueber `STATIC_PORT` (8934) und `API_PORT` (8787).

| Befehl | Wirkung |
|---|---|
| `npm test` | alles (Chromium und WebKit-iPhone-Projekt) |
| `npm run test:ci` | Chromium ohne `@matrix` (wie CI) |
| `npm run test:matrix` | Axe-Matrix: jede Sprache x Hell/Dunkel |
| `npm run test:ios` | `@ios`-Teilmenge in WebKit mit iPhone-Profil (einmalig `npx playwright install webkit`) |
| `cd server && npm test` | Worker-Unit-Tests (vitest) |

## Tests

- Playwright (`tests/*.spec.js`): Verhalten, Barrierefreiheit (Tastatur, Fokus, axe), i18n, Sync gegen den echten Worker, Service Worker, DST/Zeitzonen.
- Property-Tests (`tests/properties/`): Sync-Daten mit fast-check.
- Worker (`server/test/`): API, Sync, Paging, Push, Cron-Plan, Limits, Monitoring, Validierung.
- Meta-Tests pruefen auch die Workflows selbst (`tests/ci-workflow.spec.js`, `tests/health-workflow.spec.js`).

## CI

| Workflow | Wann | Inhalt |
|---|---|---|
| `ci.yml` | Push auf main, Pull Requests | Worker-Unit-Tests; E2E Chromium in 4 Shards mit gemergtem HTML-Report; WebKit-iPhone (`@ios`) |
| `nightly.yml` | taeglich 03:17 UTC | Axe-Matrix (`@matrix`); Flake-Probe (zeitkritische Specs 2x ohne Retries) |
| `health.yml` | alle 6 Stunden (Minute 17) | `GET /api/health?strict=1`, Pages-Startseite und `sw.js` muessen erreichbar sein; Fehler = Mail von GitHub |

Keine Secrets noetig. Details zu Alarmen: [RUNBOOK.md](docs/RUNBOOK.md).

## Deployment (Ueberblick)

- Frontend: Push auf `main` veroeffentlicht ueber GitHub Pages. **Alle** nicht mit Punkt beginnenden Dateien im Wurzelverzeichnis sind oeffentlich, auch diese Doku.
- Worker: manuell mit `wrangler` aus `server/`; Migrationen vor dem Deploy anwenden.
- Aendern sich Client-Dateien, muss `CACHE_NAME` (`kk-cache-vN`) in `sw.js` erhoeht werden.
- Genauer Ablauf: [RUNBOOK.md](docs/RUNBOOK.md#deploy).

## Datenschutz und Sicherheit (Kurzfassung)

Entspricht dem Datenschutz-Blatt in der App.

- Keine Konten, kein Tracking, keine Analytics.
- Online gespeichert: Tage, Notizen, beide Namen und Farben; mit Erinnerungen zusaetzlich Push-Adresse und Sprache des Geraets. Standort laut App: Cloudflare, Westeuropa.
- Zugriff hat, wer einen Link hat. Nicht Ende-zu-Ende-verschluesselt.
- Der Server speichert nur SHA-256-Hashes der Schluessel (256 Bit Zufall, 43 Zeichen base64url).
- Beim Anlegen eines Kalenders: Hash aus taeglichem Zufalls-Salt und IP (IPv6 als /64), gegen Missbrauch, nach 2 Tagen geloescht.
- Kalender werden nach 400 Tagen ohne Nutzung geloescht; Eltern koennen sofort loeschen (Einstellungen, "Gemeinsamen Kalender loeschen").
- Worker-Logs: eine JSON-Zeile je Ereignis, nie Schluessel, Notizen oder Push-Adressen (URLs und lange Token werden geschwaerzt).

## Lizenz und Drittanbieter

- Das Repository hat noch keine Lizenzdatei; ohne Lizenz gelten die gesetzlichen Urheberrechte, eine Weiternutzung ist nicht gestattet.
- Client-Laufzeitcode: keine Drittanbieter, nichts vendored.
- Worker-Laufzeit: `@block65/webcrypto-web-push` (Lizenz hier ungeprueft, siehe `server/package.json`). Dev-Werkzeuge (Playwright, axe-core, fast-check, vitest, wrangler) werden nicht ausgeliefert.
- Lokal installierte Agenten-Skills (Tooling, z. B. Cloudflare/wrangler, Playwright, Barrierefreiheit) liegen ausserhalb dieses Repositories, sind Drittanbieter-Material (u. a. Apache-2.0) und werden hier nicht weiterverteilt.
