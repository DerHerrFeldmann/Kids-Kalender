# Architektur

Zurueck zu [README](../README.md) | Betrieb: [RUNBOOK](RUNBOOK.md)

## Komponenten

```
 iPhone / Browser (PWA)                       Cloudflare
+------------------------------+        +---------------------------+
| index.html + app-*.js        |  HTTPS |  Worker (server/src)      |
| sync.js  (Sync-Engine)       |<------>|   Routen, Validierung     |
| i18n.js + locales/*.js       |  JSON  |   Cron stuendlich         |
| localStorage (kk.*)          |        |         |                 |
| sw.js (Offline-Cache)        |        |   D1 (SQLite): calendars, |
+---------------^--------------+        |   items, push_*, meta,    |
                |  Web-Push (VAPID)     |   throttle_*              |
                +-----------------------+---------------------------+
 Auslieferung der Dateien: GitHub Pages (Push auf main)
```

## Datenmodell

Client: lokale Daten in `localStorage` unter `kk.*` (u. a. `kk.entries`, `kk.notes`, `kk.splitOrder`, `kk.settings`, `kk.sync`, `kk.lang`). Backup-Datei: JSON, `version: 2`.

Server (`server/migrations/`):

| Tabelle | Inhalt |
|---|---|
| `calendars` | `write_hash`, `read_hash` (UNIQUE), `rev` (Zaehler), `handovers` (JSON), `handovers_synced_at`, `created_at`, `last_active_at` |
| `items` | je Kalender `key`, `value` (JSON), `rev`, `deleted`; PK `(calendar_id, key)`; Index `items_by_rev` |
| `push_subscriptions` | `id` (Hash des Endpoints), `subscription`, `last_notified_slot`, `lang` |
| `throttle_salts`, `calendar_creations` | IP-Throttle (nur Hashes, taegliches Salt) |
| `meta` | Betriebszustand, v. a. Cron-Heartbeat |

Items:

- `d:YYYY-MM-DD` mit `{ o?: "p1"|"p2"|"both", s?: "p1"|"p2", n?: Notiz }` (`s` = Reihenfolge, nur bei `both`).
- `settings` mit `{ p1Name, p2Name, p1Color, p2Color }`.
- Der Server baut Werte feldweise in fester Reihenfolge neu auf; gleiche Werte serialisieren identisch (erkennt wiederholte Requests).
- Loeschen = Tombstone (`deleted = 1`), damit andere Geraete es erfahren. Ein erster Voll-Sync (`since=0`) liefert keine Tombstones.
- Revisionszaehler: jeder akzeptierte Schreib-Request erhoeht `calendars.rev` einmal; alle Items des Requests tragen diese Revision.
- "Pages" bezeichnet Antwortseiten von `GET /api/changes` (siehe unten), nicht Kalenderseiten.

## Sync-Protokoll

Authentifizierung: `Authorization: Bearer <Schluessel>`; der Server hasht und sucht in `write_hash`/`read_hash`. Antworten sind `Cache-Control: no-store`.

| Route | Zweck |
|---|---|
| `POST /api/calendars` | Kalender anlegen (IP-Throttle), liefert beide Schluessel |
| `GET /api/changes?since=N&limit=M` | Aenderungen nach Revision N; mit `limit` seitenweise: `{ role, rev, items, hasMore, cursor }` |
| `POST /api/changes` | bis zu 200 Aenderungen `{ key, value, baseRev }`, optional `force: true` |
| `POST /api/keys/rotate` | Schluessel ersetzen (`which`: read/write, `newKey`) |
| `POST /api/calendar/delete` | Kalender fuer alle loeschen (cascade) |
| `POST /api/handovers` | kommende Uebergaben fuer den Push-Cron (Eltern) |
| `POST /api/push/subscribe`, `/unsubscribe`, `/language` | Push-Verwaltung |
| `GET /api/health[?strict=1]` | Zustand, siehe Runbook |

- **Paging**: eine Seite endet immer an einer vollen Revision, damit `cursor` nichts ueberspringt. Der Client holt alle Seiten; bei `join` wird erst nach der letzten Seite ersetzt.
- **Konflikte**: eine Aenderung kollidiert, wenn `items.rev > baseRev` (ausser `force` oder identischer Wert = wiederholter Request). Der Server schreibt sie nicht und liefert den Serverstand zurueck. Der Client fragt "meine oder deren" (`resolveConflicts`); "deren" wird uebernommen, "meine" wird mit `force` auf der neuen Revision erneut gesendet.
- **Abgelehnte Aenderungen (Quarantaene)**: antwortet der Server mit `400 invalid_change` (Index), bleibt dieser Wert in `cfg.refused` nur lokal und wird nicht erneut gesendet, bis er sich aendert; der Rest des Pakets geht ohne ihn raus. So blockiert ein ungueltiger Wert nicht den ganzen Sync.
- **Push vor Pull**; lehnt der Server den Push mit 4xx ab (nicht 401), wird trotzdem gepullt und danach der Fehler gemeldet.
- **Schluesselrotation**: der Client erzeugt den neuen Schluessel, speichert ihn als `pendingWriteKey`/`pendingReadKey` und sendet ihn als `newKey`. Geht die Antwort verloren, probiert `resolvePending()` beim naechsten Sync den Pending-Key: akzeptiert = Rotation fand statt, er wird uebernommen; abgelehnt = verwerfen; offline = spaeter. Rotation auf den bereits gespeicherten Schluessel ist ein No-op (200). `409 key_taken`, wenn der Schluessel anderswo vergeben ist.
- **Kalender loeschen**: beide Schluessel enden sofort, andere Geraete erhalten 401 und zeigen eine Meldung.

## Rollen und Links

- Schreibschluessel = Eltern, Leseschluessel = Kinder-Link (nur lesen, `403 read_only` bei Schreibversuchen).
- Eltern-Link: `<App-URL>#k=<Schreibschluessel>&r=<Leseschluessel>`; Kinder-Link: `#k=<Leseschluessel>` (ohne `r`). Das Fragment wird nie an einen Server gesendet und nach dem Oeffnen aus der URL entfernt.
- `KKSync.parseLinkHash` akzeptiert nur wohlgeformte Schluessel (43 Zeichen `[A-Za-z0-9_-]`).
- Verbinden von Hand (`app-connect.js`): Die Home-Bildschirm-App hat einen eigenen Speicher (siehe RUNBOOK) und ein angetippter Link oeffnet Safari, nicht die App. Daher gibt es in den Einstellungen (nur unverbunden, oder wenn der Schluessel abgelehnt wurde) "Mit Einladungslink verbinden…": ein Sheet mit Textfeld, "Einfuegen" (`navigator.clipboard.readText()`, bei Ablehnung nur Fokus ins Feld) und Inline-Fehler (`role="alert"`).
- `KKSync.parseLinkInput` normalisiert die Eingabe (Leerraum/Zeilenumbrueche entfernen, einmal URL-dekodieren, umgebende Anfuehrungszeichen/Klammern und ein Satzzeichen am Ende abschneiden) und nimmt dann: einen nackten Schluessel (Rolle bestimmt der Server, `readKey` = null), `#k=…` irgendwo in der Eingabe oder `k=…` am Anfang; der strenge Teil laeuft ueber `parseLinkHash`. Alles andere ergibt `null`. Property-Tests: `tests/properties/connect-parse.spec.js`.
- "Verbinden" nutzt denselben Ablauf wie ein geoeffneter Link (`joinSyncLink` in `app-sync.js`: Rueckfrage bei lokalen Eintraegen, Fehler als Alert, nie mit Schluessel). Offline bleibt das Sheet samt Text offen; beim Schliessen wird das Feld geleert. Der Schluessel landet nie in der Adresszeile, in Meldungen oder Logs.
- "Eltern-Link kopieren" / "Kinder-Link kopieren" stehen unter den Einladen-Zeilen (Zwischenablage, leiser Hinweis; schlaegt das fehl, wird der Link zum Kopieren angezeigt).
- Erststart-Hinweis: laeuft die App als Home-Bildschirm-App (`display-mode: standalone` oder `navigator.standalone`) und ist sie nicht verbunden, zeigt eine Tip-Card ueber der Zusammenfassung "Schon einen gemeinsamen Kalender?" mit Knopf zum Sheet. Geraetelokal ausgeblendet ueber `kk.connectHint.dismissed` (nach Schliessen oder sobald verbunden; nie synchronisiert oder gesichert). Solange sie sichtbar ist, wartet der Notiz-Hinweis.

## Push-Pipeline

1. Das Geraet abonniert (`/api/push/subscribe`) mit Endpoint, Keys und optional `lang`; ID = Hash des Endpoints (idempotent, ein Geraet kann den Kalender wechseln). Sprache aendern: `/api/push/language`; abbestellen: `/api/push/unsubscribe`.
2. Eltern-Geraete laden bis zu 90 kommende Uebergaben hoch (`/api/handovers`, debounced).
3. Cron `0 * * * *` (UTC) laeuft stuendlich; `server/src/cron.js` entscheidet nach der Berlin-Uhrzeit. Slot = `<Berlin-Datum>:00` oder `:12`; gestartet um 00:00 und 12:00 Berlin (DST-sicher), in Folgestunden fortgesetzt, solange Geraete uebrig sind.
4. Je Lauf hoechstens `PUSH_BATCH_MAX` Sendungen; am laengsten Wartende zuerst. Uebrige = `deferred`. "gone" (404/410) loescht das Abo. Abos von Kalendern ohne Handover-Sync seit 14 Tagen werden uebersprungen, seit 60 Tagen geloescht.
5. Taeglich um 03:00 Berlin: Ablauf alter Kalender und Throttle-Bereinigung.
6. Heartbeat in `meta` bei jedem Lauf: `cron.lastRunAt`, `cron.lastRunOk`, `cron.lastError`, dazu `cron.pushSlot`, `cron.pushPending`, `cron.lastPushFailed`, `cron.lastPushDeferred`, `cron.pushDeferredRuns`. Teilaufgaben laufen getrennt; ein Fehler ueberspringt weder die anderen noch den Heartbeat, der Lauf endet dann aber als Fehler.
7. `GET /api/health?strict=1` liefert 503 bei: letzter Lauf fehlgeschlagen, aelter als `CRON_STALE_HOURS`, oder `PUSH_DEFERRED_RUNS_MAX` Laeufe in Folge mit wartenden Geraeten. Vor dem allerersten Lauf: 200. Nur Zaehler werden ausgegeben, nie `cron.lastError`.

## i18n

- `i18n.js` enthaelt das Register `languages` (Code, Eigenname, Richtung, Locale) und kennt alle 14 Sprachen vorab.
- Englisch (`locales/en.js`) ist die Basis: als einziges `<script>` in `index.html`, Fallback fuer fehlende Schluessel.
- Die aktive Sprache wird waehrend des Parsens per `document.write` direkt nach `i18n.js` nachgeladen; eine spaeter gewaehlte wird bei Bedarf geladen. Alle Dateien sind im `sw.js`-Precache, also offline nutzbar.
- Wahl geraetelokal (`kk.lang`), nie synchronisiert; ohne Wahl folgt die App der Geraetesprache.
- RTL (Arabisch) ueber `dir` im Register. Pluralformen als `_one`/`_other` usw.; Platzhalter `{param}`.
- Parity-Tests (`tests/i18n.spec.js`, `tests/i18n-languages.spec.js`): gleiche Schluessel, Platzhalter, Plural wie Englisch; Register, Locale-Dateien und `sw.js` muessen uebereinstimmen.
- Push-Texte liegen separat im Worker (`server/src/push-messages.js`).

## Client-Skriptreihenfolge

`i18n.js`, `locales/en.js` (+ aktive Sprache), `sync.js`, `app-model.js`, `app-storage.js`, `app-editing.js`, `app-grid.js`, `app-dialogs.js`, `app-notes.js`, `app-share.js`, `app-sync.js`, `app-push.js`, `app-settings.js`, `app-connect.js`, `app-gestures.js`, `app-init.js`.

Einfache Skripte ohne Module, globale Funktionen; `app-init.js` muss zuletzt geladen werden (ruft `init()`). `sync.js` ist als Namespace `KKSync` gekapselt und auch per `require()` in Node ladbar.

## Barrierefreiheit

- Dialoge sind native `<dialog>`-Elemente mit Titel und Beschreibung; Schliessen gibt den Fokus an das oeffnende Element zurueck (WCAG 2.4.3, `app-dialogs.js`; auf WebKit wird der Opener explizit gemerkt).
- Live-Regionen (`aria-live`) fuer Monatstitel, Statistik und Status; Tageszellen mit Text-Label fuer Besitzer (nicht nur Farbe); Pfeiltasten-Navigation im Raster.
- Optionale Barrierefreiheit-Hilfen (Opt-in), Mindestgroessen 44 pt fuer Ziele, Kontrastpruefungen.
- Tests: Tastatur/Fokus-Specs, axe-Matrix (jede Sprache x Hell/Dunkel, axe + 44-pt-Ziele; nachts in `nightly.yml`).

## Limits

Quelle: `server/src/limits.js`.

| Konstante | Wert | Wirkung |
|---|---|---|
| `MAX_BODY_BYTES` | 256 KiB | 413 `body_too_large` |
| `MAX_CHANGES_PER_REQUEST` | 200 | 413 `too_many_changes` |
| `MAX_CHANGES_PAGE` | 1000 | maximale Seitengroesse von `GET /api/changes` |
| `MAX_ITEMS_PER_CALENDAR` | 10000 | 413 `calendar_full` |
| `MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR` | 10 | 413 `too_many_subscriptions` |
| `MAX_SUBSCRIPTION_FIELD_LENGTH` | 2048 | 400 `invalid_subscription` |
| `CALENDAR_CREATIONS_PER_HOUR` | 10 je IP und UTC-Stunde | 429 `too_many_calendars` mit `Retry-After` (Variable `CALENDAR_CREATE_LIMIT` ueberschreibt) |
| `THROTTLE_RETENTION_DAYS` | 2 | Aufbewahrung der Hashes und Salts |
| `CRON_STALE_HOURS` | 26 | strict-Health 503 |
| `CRON_ERROR_MAX_LENGTH` | 200 | Laenge von `cron.lastError` |
| `PUSH_BATCH_MAX` | 40 | Pushes je Cron-Lauf |
| `PUSH_DEFERRED_RUNS_MAX` | 3 | strict-Health 503 |

Weitere: Notiz 200 Zeichen, Name 20 Zeichen, 90 Uebergaben (`validate.js`); Kalender-Ablauf 400 Tage (`calendars.js`); Push-Abo veraltet nach 14 Tagen, geloescht nach 60 (`push.js`).

## Fehler- und Statusmodell der Sync-Engine

Status `{ state, error }`:

| `state` | Bedeutung |
|---|---|
| `idle` | nichts zu tun / erfolgreich |
| `syncing` | Lauf aktiv |
| `offline` | Netzwerkfehler oder Request > 15 s |
| `unauthorized` | 401: Link zurueckgesetzt oder Kalender geloescht; `cfg.rejected = true`, das Polling ruht |
| `error` | anderer Fehler (4xx/5xx, Nicht-JSON-Antwort, Unerwartetes); `error` haelt den HTTP-Status |

Weiteres: ein Lauf zugleich, ein weiterer Wunsch waehrend des Laufs loest genau einen Folgelauf aus; Start 800 ms nach einer Aenderung, Polling alle 30 s; Fehler sind nie auf `syncing` haengen geblieben (Timeout und Catch-all). Aendert sich der Schluessel waehrend eines Laufs, wird dessen Ergebnis verworfen und ggf. neu gestartet. Ein 401 wird in `cfg.rejected` gemerkt, damit die App auch nach einem Neustart den Wiederbeitritt korrekt formuliert. Die UI wortet Zustaende ueber `notice.*`-Texte (`app-sync.js`); ein einmaliger Hinweis darf ein Problem nicht verdecken.
