# Runbook (Betrieb)

Zurueck zu [README](../README.md) | Technik: [ARCHITECTURE](ARCHITECTURE.md)

Alle Befehle fuer den Worker laufen in `server/` (Cloudflare-Login via `npx wrangler login` noetig). Datenbank: `apartogether`. Worker: `apartogether-api`.

## Health

| Aufruf | Verhalten |
|---|---|
| `GET /api/health` | immer 200 `ok:true`, solange der Worker antwortet |
| `GET /api/health?strict=1` | 503 `ok:false`, wenn der letzte Cron-Lauf fehlgeschlagen ist, aelter als 26 h ist oder 3 Laeufe in Folge Geraete wartend liess |

```sh
curl -s 'https://apartogether-api.markofeldmann-development.workers.dev/api/health?strict=1'
```

Heartbeat lesen (Feld `cron`):

| Feld | Bedeutung |
|---|---|
| `lastRunAt` | Zeitpunkt des letzten Laufs (UTC, stuendlich erwartet) |
| `ageHours` | Alter dieses Laufs; > 26 = Cron steht |
| `lastRunOk` | `false` = eine Teilaufgabe ist fehlgeschlagen |
| `lastPushFailed` | fehlgeschlagene Sendungen im letzten Push-Lauf |
| `lastPushDeferred` | noch wartende Geraete |
| `pushDeferredRuns` | aufeinanderfolgende Laeufe mit Wartenden (>= 3 = Alarm) |

`cron: null` heisst: noch nie gelaufen. Die Fehlermeldung (`cron.lastError`) steht nicht in der API, sondern in der `meta`-Tabelle und in den Workers Logs.

## GitHub-Health-Mail (Checkliste)

1. Seite pruefen: https://derherrfeldmann.github.io/Kids-Kalender/ und `.../sw.js` erreichbar? Nein: GitHub Pages Status und Actions-Lauf "pages build" ansehen.
2. API erreichbar? `curl -sS -i .../api/health`. Nein: Cloudflare-Status, Worker-Deployment (`npx wrangler deployments list`).
3. Cron veraltet (`ageHours` > 26)? Dashboard Workers, `apartogether-api`, Trigger/Cron und Logs ansehen. Wurde die `crons`-Zeile in `wrangler.toml` entfernt oder ein Deploy ohne Trigger gemacht? Erneut deployen.
4. `lastRunOk: false`? Logs (Filter `app = "apartogether"`, Level error) nach `cron task failed` durchsuchen; Ursache beheben, der naechste Lauf setzt den Status zurueck.
5. Deferred-Laeufe (`pushDeferredRuns` >= 3)? Es warten mehr Geraete, als `PUSH_BATCH_MAX` je Lauf schafft, oder Sendungen scheitern. `lastPushFailed` pruefen. Siehe [Free-Plan](#free-plan-limits).
6. Fehlalarm moeglich (kurzer Ausfall)? Workflow "Health check" manuell neu starten (`workflow_dispatch`).

## Deploy

Reihenfolge ist wichtig: Datenbank, Worker, dann Client.

```sh
cd server
npm ci
npm test                                           # Unit-Tests
npx wrangler d1 migrations list apartogether --remote
npx wrangler d1 migrations apply apartogether --remote
npx wrangler deploy
curl -s 'https://apartogether-api.markofeldmann-development.workers.dev/api/health?strict=1'
```

Dann Client: Falls Client-Dateien geaendert wurden, in `sw.js` `CACHE_NAME` (`kk-cache-vN`) um eins erhoehen, committen, auf `main` pushen. Danach:

1. Auf den Pages-Build warten (Actions, "pages build and deployment").
2. Pruefen: `curl -s https://derherrfeldmann.github.io/Kids-Kalender/sw.js | head -1` zeigt die neue Cache-Version.
3. CI auf `main` und der naechste Health-Check muessen gruen sein.

Hinweis: Der Service Worker laedt netzwerk-zuerst; Geraete holen die neue Version beim naechsten Online-Start.

## Rollback

- Worker: `npx wrangler rollback` (letzte Version) oder einen frueheren Commit auschecken und `npx wrangler deploy`.
- Client: Commit auf `main` per `git revert` zurueckfahren, `CACHE_NAME` erneut erhoehen (nie zuruecksetzen), pushen.
- Migrationen: angewendete Migrationen nie bearbeiten, nie loeschen. Nur additive Migrationen (neue Tabellen/Spalten/Indizes, `IF NOT EXISTS`), damit der alte Worker mit dem neuen Schema weiterlaeuft. Ein Rollback des Schemas geschieht durch eine neue Migration oder per Time Travel (siehe unten).

## VAPID-Schluessel rotieren

Der oeffentliche Schluessel steht an zwei Stellen: `VAPID_PUBLIC_KEY` in `server/wrangler.toml` und in `app-push.js`. Der private Schluessel ist ein Worker-Secret `VAPID_PRIVATE_KEY` (nicht im Repo).

Folgen: Bestehende Abos sind an den alten Schluessel gebunden und funktionieren nach dem Wechsel nicht mehr (Sendungen scheitern oder gelten als "gone"). Die App verwirft beim erneuten Aktivieren der Erinnerungen ein veraltetes Abo selbst. Nutzer muessen Erinnerungen also einmal neu einschalten.

Ablauf:
1. Neues Schluesselpaar erzeugen (ungeprueft: Werkzeug, z. B. `npx web-push generate-vapid-keys`).
2. `npx wrangler secret put VAPID_PRIVATE_KEY` mit dem neuen privaten Schluessel.
3. Neuen oeffentlichen Schluessel in `wrangler.toml` und `app-push.js` eintragen, `CACHE_NAME` erhoehen.
4. Worker deployen, Client pushen (siehe Deploy), Health pruefen.
5. Nutzer informieren: Erinnerungen aus- und wieder einschalten.

## Links rotieren oder widerrufen

In der App (Eltern, Einstellungen), Mehrfachwahl je nach Geraet-Menue:

| Ziel | Wirkung |
|---|---|
| Kinder-Link zuruecksetzen | neuer Leseschluessel; alter Kinder-Link bekommt 401 |
| Eltern-Link zuruecksetzen | neuer Schreibschluessel; der alte Eltern-Link stoppt sofort; andere Eltern-Geraete brauchen den neuen Link |
| Gemeinsamen Kalender loeschen | loescht Items und Push-Abos fuer alle; beide Schluessel enden sofort |

Auf Serverseite gibt es keinen Admin-Zugriff auf Schluessel (nur Hashes). Notfalls einen Kalender direkt in D1 loeschen: `npx wrangler d1 execute apartogether --remote --command "DELETE FROM calendars WHERE id = <id>"` (Items und Abos folgen per cascade; Vorsicht, nicht rueckgaengig).

## Backups

Es gibt keine geplanten Backups.

- D1 Time Travel (automatisch, Aufbewahrung 7 Tage im Free-Plan):
  ```sh
  npx wrangler d1 time-travel info apartogether
  npx wrangler d1 time-travel restore apartogether --timestamp=<ISO-Zeitpunkt>
  ```
  Restore ueberschreibt den aktuellen Stand der gesamten Datenbank; vorher Zeitpunkt und Auswirkung klaeren.
- Manueller Dump:
  ```sh
  npx wrangler d1 export apartogether --remote --output=backup.sql
  ```
  Die Datei enthaelt Familiendaten und Schluessel-Hashes: nicht ins Repository legen (wegen Pages auch nicht in die Wurzel).
- Nutzerseitig: JSON-Backup in der App je Geraet.

## Nutzer hat den Eltern-Link verloren

Der Server kennt nur Hashes, der Link kann nicht wiederhergestellt werden. Hat noch ein Eltern-Geraet den Link (Einstellungen), kann er von dort neu geteilt oder zurueckgesetzt werden. Hat kein Geraet ihn mehr, ist der Kalender nicht mehr bearbeitbar; Daten bleiben auf Geraeten mit lokaler Kopie bzw. im JSON-Backup und koennen in einem neuen Kalender neu aufgebaut werden.

## Home-Bildschirm-App hat eigenen Speicher

Symptom: In Safari per Einladungslink verbunden, nach "Zum Home-Bildschirm" ist die App leer und unverbunden. Das ist iOS-Verhalten, kein Fehler der App.

- Daten der Home-Bildschirm-App sind von Safari getrennt (WebKit: "kept isolated from Safari"), https://webkit.org/tracking-prevention/ ; WebKit-Bug 181849 ist laut WebKit "by design", https://bugs.webkit.org/show_bug.cgi?id=181849 .
- Seit iOS 17.2 werden beim Hinzufuegen nur die Cookies einmalig kopiert, "no other kind of local storage", https://webkit.org/blog/14787/webkit-features-in-safari-17-2/ . Die App nutzt `localStorage`, also kommt nichts mit. Ein Cookie mit dem Schluessel waere technisch die einzige dokumentierte Uebergabe, wuerde aber an GitHub Pages gesendet: bewusst nicht genutzt.
- Seit Safari 26 oeffnet jede Website vom Home-Bildschirm als Web-App, ein Manifest ist nicht mehr noetig, https://webkit.org/blog/17333/webkit-features-in-safari-26-0/ .
- Welche URL die App startet: `start_url` aus `manifest.json` (`./index.html`) wird laut MDN-Kompatibilitaetsdaten seit iOS 11.3 unterstuetzt; ob iOS einen `#`-Teil der aktuellen URL behaelt, ist ungeprueft. Egal wie: die App entfernt den Schluessel nach dem Verbinden aus der URL (Datenschutz), es gibt also nichts zu uebernehmen.
- Andere Uebergabewege (Storage Access API, Shared Storage, App Groups) zwischen Safari und Home-Bildschirm-App: keine Quelle gefunden (ungeprueft).

Workaround fuer Nutzer: In Safari Einstellungen → "Eltern-Link kopieren" (oder den Link aus der Nachricht des anderen Elternteils kopieren), dann in der Home-Bildschirm-App Einstellungen → "Mit Einladungslink verbinden…" → Einfuegen → Verbinden. Die installierte App zeigt beim ersten Start unverbunden einen Hinweis darauf.

## Free-Plan-Limits

Die Werte stammen aus Code-Kommentaren (`server/src/limits.js`, `wrangler.toml`); die aktuellen Cloudflare-Plan-Limits sind ungeprueft.

- Subrequests: 50 je Cron-Lauf; `PUSH_BATCH_MAX = 40` laesst Luft fuer die D1-Aufrufe.
- CPU: etwa 0,3 ms je Push (laut Kommentar ausserhalb von workerd gemessen); ein voller Batch kann das 10-ms-Limit der Free-Plans streifen.
- Cron: 1 von 5 Cron-Triggern des Accounts.
- Workers Logs: im Free-Plan Tageslimit und kurze Aufbewahrung.

Wann handeln: bei haeufigem `lastRunOk: false` mit CPU-/Limit-Fehlern in den Logs, oder wenn `pushDeferredRuns` steigt. Zuerst `PUSH_BATCH_MAX` in `limits.js` senken (Tests pruefen, Worker deployen), langfristig auf den Paid-Plan wechseln.

## Neue Sprache hinzufuegen

1. `locales/<code>.js` anlegen (Struktur wie `locales/en.js`; alle Schluessel, Platzhalter, Pluralformen).
2. Eintrag in `languages` in `i18n.js` (Code, Eigenname, `dir`, `locale`); muss zur `meta` der Datei passen.
3. Datei in `ASSETS` in `sw.js` aufnehmen, `CACHE_NAME` erhoehen.
4. Push-Text in `server/src/push-messages.js`, falls die Sprache Erinnerungen bekommen soll.
5. Parity-Tests laufen lassen: `tests/i18n.spec.js`, `tests/i18n-languages.spec.js`; bei RTL die Axe-Matrix.

## Service-Worker-Cache erhoehen

In `sw.js` `const CACHE_NAME = "kk-cache-vN";` auf `vN+1` setzen, sobald sich eine Datei aus `ASSETS` aendert (Skripte, Styles, Locales, Manifest, Icons) oder neu hinzukommt. Alte Caches werden beim Aktivieren geloescht.

## Bekannte Risiken

- Statusleistenstil (`black-translucent`, `theme-color`) ist nur am echten iPhone pruefbar: ungeprueft.
- Uebersetzungen sind nicht von Muttersprachlern geprueft.
- Keine Lizenzdatei, keine geplanten Backups (nur Time Travel, 7 Tage).
- Pages veroeffentlicht alles im Wurzelverzeichnis; dort nichts Vertrauliches ablegen.
- Der Worker laeuft derzeit unter der `workers.dev`-Adresse; die eigene Domain (`api.apartogether.de`) ist in `wrangler.toml` auskommentiert.
