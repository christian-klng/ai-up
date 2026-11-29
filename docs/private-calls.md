# Private Calls – Planung

Stand: 29.11.2026 · Status: **Entwurf, alle Entscheidungen getroffen (Abschnitt 9)**

## 1. Ziel

Ein Mitglied startet **spontan** einen Video-Call und lädt andere **Mitglieder** direkt ein. Ist
die Person **Admin**, kann sie zusätzlich einen **Einladungslink** erzeugen und selbst verschicken
(Mail, Chat …). Wer über den Link kommt, legt ein Konto an und ist danach **direkt im Call**.

Öffentliche Links bleiben – wie bei Meetings – **Admin-Sache** (Entscheidung vom 29.11.2026): der Link
nimmt in die Community auf, und dafür bürgt ein Admin.

Abgrenzung zu den bestehenden Meetings (`docs/meetings-livekit.md`):

| | Meeting (heute) | Private Call (neu) |
|---|---|---|
| gehört zu | Meeting-Bereich (`meeting_spaces`) | der Person, die ihn startet |
| sichtbar für | alle Mitglieder der Community | Ersteller + Eingeladene + Link-Beitritte + **Admins** |
| Liste | `/meetings/<bereich>`, Startseite, Sidebar-Punkt, MCP | „Meine Calls" (`/calls`) der Beteiligten; Admins zusätzlich *Verwaltung → Meetings → Private Calls* |
| Einladungslink | nur Admins | nur Admins, und nur für eigene Calls |
| Workflows / MCP | `meeting.*`-Events, `list_meetings` … | **nichts** (privat) |

Der Nutzer sieht außerdem einen **Verlauf** vergangener Calls und überall dort, wo er ohnehin
hinschaut, wenn ein Call **gerade läuft**, den er gestartet hat oder zu dem er eingeladen ist.

## 2. Grundentscheidung: ein Call ist ein Meeting ohne Bereich

Ein privater Call ist eine Zeile in `meetings` mit **`space_id IS NULL`**. Damit erben wir ohne
Duplikat: LiveKit-Raum `m-<id>`, Token-Ausgabe, Webhook-Statuspflege, `meeting_participants`,
Video-UI (`video-conference.tsx`, `call-provider.tsx`, Mini-Player) und den Einladungslink
(`meeting_invites`).

Der entscheidende Nebeneffekt: **Jede bestehende Lese-Abfrage joint per `innerJoin(meetingSpaces)`**
(`getMeeting`, `listMeetings`, `listUpcomingMeetings`, `liveSpaceIds`, MCP `list_meetings`/`get_meeting`/
`update_meeting`/…). Ein Call ohne Bereich fällt dort **von selbst heraus** – kein bestehender Pfad
kann ihn versehentlich zeigen. Private Calls werden ausschließlich über ein neues Modul mit
Zugriffsprüfung gelesen.

Verworfen:

- *Eigene Tabelle `calls`* – verdoppelt LiveKit-Glue, Webhook und UI.
- *Versteckter System-Bereich je Community* – dann liefert `getMeeting(communityId, id)` den Call an
  jedes Mitglied, das die Id kennt; jede bestehende Abfrage müsste nachträglich gefiltert werden.

## 3. Datenmodell

### 3.1 `meetings`

- **`community_id`** (neu, NOT NULL, FK `communities` cascade) – bisher kennt ein Meeting seine
  Community nur über den Bereich. Dreistufig: nullable anlegen → aus `meeting_spaces` befüllen →
  `SET NOT NULL`. Index `(community_id, status)`.
- **`space_id`** wird **nullable**. `space_id IS NULL` ⇔ privater Call (Helfer `isPrivateCall(m)` in
  `src/lib/calls.ts`, pure).
- Neue Calls: `kind = "video"`, `startsAt = null`, `recordingEnabled = false`, `hostId = createdBy =
  Ersteller`. Titel optional; leer → „Call von <Name>" (beim Anlegen erzeugt, umbenennbar).

`community_id` hilft auch den bestehenden Meetings: Webhook, Aufzeichnung, Zuhörer und Purge
fragen heute über den Bereich nach der Community (`communityOf`, `spaceOfMeeting`,
`communityOfMeeting`) – das wird zu einer Spalte.

### 3.2 `call_invitees` (neu)

Wer außer dem Ersteller Zugang hat.

| Spalte | |
|---|---|
| `meeting_id` | FK `meetings` cascade |
| `user_id` | FK `users` cascade |
| `source` | `direct` (vom Ersteller eingeladen) \| `link` (über den Einladungslink beigetreten) |
| `invited_by` | FK `users` set null |
| `created_at` | |
| `hidden_at` | „Aus meinem Verlauf entfernen" (nur für diese Person) |
| `mailed_at` | Einladungsmail verschickt (höchstens eine je Call und Person, 5.6) |

PK `(meeting_id, user_id)`, Index `(user_id, created_at)`.

### 3.3 Einladungslink

Wiederverwendet: `meeting_invites` (Token, `enabled`, Zähler, Token stabil beim Umschalten). Schalten
darf ihn nur, wer **Ersteller des Calls und Admin** der Community ist. Admins sehen zwar alle Calls
(4), ein Link zu einem *fremden* Call brächte aber Unbekannte in ein Gespräch, das jemand anderes
privat begonnen hat – deshalb nur für eigene. Beim Anlegen des Links schon eingeschaltet (anders
als bei Meetings – der Admin öffnet den Dialog genau dafür). Verliert der Ersteller die Admin-Rolle,
wird ein eingeschalteter Link beim nächsten Aufruf als ungültig behandelt (`resolveInvite` prüft für
Calls die Rolle von `meeting_invites.created_by`).

## 4. Zugriffsregeln

Rein und getestet in `src/lib/calls.ts`:

```ts
callAccess({ isCreator, invitee, role, membershipStatus }) → "host" | "participant" | "admin" | "none"
```

- **Ersteller**: umbenennen, einladen, für alle beenden, löschen; den Einladungslink nur als Admin.
- **Eingeladenes Mitglied** (`source = direct`): sehen, beitreten, Verlauf. Nur solange die
  Mitgliedschaft **aktiv** ist – eine gesperrte Person verliert den Zugang sofort.
- **Über den Link Beigetretene**: werden aktive Mitglieder der Community und Eingeladene des Calls
  (`source = link`), danach wie direkt Eingeladene (6).
- **Community-Admins** (`admin`): sehen **alle** privaten Calls der Community (Entscheidung 9) in
  *Verwaltung → Meetings → Private Calls* (Titel, Ersteller, Eingeladene, Status, Beginn/Dauer,
  Teilnehmende) und öffnen `/calls/<id>`. Sie dürfen beitreten und einen Call **für alle beenden**
  (Moderation), aber nicht umbenennen, einladen oder löschen. Ein Admin, der weder Ersteller noch
  eingeladen ist, bekommt keine Toasts, keinen Sidebar-Punkt und keine Startseiten-Karte für fremde
  Calls – die Übersicht in der Verwaltung reicht. Audit-Log-Einträge (`call.created`,
  `call.invited`, `call.ended_by_admin`) tragen den Titel.
- Laden per Id ohne Zugang → `undefined` (wie „gibt es nicht", keine Enumeration).

Einladen lassen sich nur **aktive Mitglieder derselben Community**, nie Bots (`users.isBot`).
Grenzen: höchstens `MAX_CALL_INVITEES` (25) je Call, höchstens ein **laufender** eigener Call je
Person, Anlegen per Redis-Limit gebremst.

## 5. Abläufe für Mitglieder

### 5.1 Starten

„Call starten" auf `/calls` (und als Knopf im Sidebar-Abschnitt). Dialog: Titel (optional),
Mitglieder-Auswahl (Suche über aktive Mitglieder), für Admins zusätzlich der Schalter
„Einladungslink erzeugen". Danach
direkt in den Call. Ohne konfiguriertes LiveKit ist der Knopf ausgeblendet.

Später (Phase 4): „Anrufen" auf der Profilseite und im Messenger – legt einen Call mit genau dieser
Person an.

### 5.2 Eingeladen werden

- Notification `call.invited` (`createNotification`, Text `{de,en}`) mit Link zum Call.
- Realtime `call.invited` an die eingeladene Person (`publishToUser`, mit `communityId`, damit der
  `RealtimeProvider` sie in anderen Communities verwirft) → Toast „<Name> lädt dich zu einem Call
  ein" mit **Beitreten** / **Später**.
- **Einladungsmail** an jede eingeladene Person (siehe 5.6).
- Einladen geht auch **während** des Calls (Einladen-Knopf in `call-controls.tsx`, nur Ersteller).

### 5.3 Ende

- Der Call läuft, solange jemand drin ist; verlässt der Ersteller ihn, läuft er weiter.
- `room_finished` (Raum leer) oder „Für alle beenden" → **`ended`** (kein Wiederöffnen wie beim
  offenen Raum ohne Datum: `afterCallPatch` unterscheidet zusätzlich `isPrivateCall`).
- „Erneut starten" für den Ersteller öffnet denselben Call wieder (`reopenMeeting`) – Eingeladene,
  Link und Verlauf bleiben.
- Angelegt, aber nie betreten: der tägliche Worker-Job beendet private Calls, die 24 h in
  `scheduled` ohne Beitritt stehen (`{kind:"expire-calls"}`).

### 5.4 Wo man laufende Calls sieht

| Ort | Inhalt |
|---|---|
| **Sidebar**, Abschnitt Meetings | Eintrag „Calls" (`/calls`) mit dem bekannten blinkenden Live-Punkt, sobald ein zugänglicher Call läuft |
| **Startseite** `/home` | Karte „Läuft gerade" über dem Meeting-Teaser mit Beitreten-Knopf |
| **Toast** bei Einladung | siehe 5.2 |
| **`/calls`** | „Jetzt aktiv" · „Bereit" (angelegt, noch niemand drin) · „Verlauf" |

Aktualisiert per Realtime **`call.updated`** an Ersteller + alle Eingeladenen (`publishToUser`) –
**nicht** `publishToCommunity`, sonst bekäme jedes Mitglied Id und Teilnehmerzahl.

### 5.5 Verlauf

`/calls` → „Verlauf": beendete Calls, neueste zuerst, paginiert. Je Zeile Titel, Datum, Dauer
(`startedAt`…`endedAt`), Ersteller, Teilnehmer-Avatare (aus `meeting_participants`), Herkunft
(„gestartet" / „eingeladen" / „über Link"). Aktionen: Ersteller *Löschen* (Soft-Delete wie
`softDeleteMeeting`), alle anderen *Aus Verlauf entfernen* (`hidden_at`).

### 5.6 Einladungsmail

Jede direkte Einladung (`source = direct`) verschickt eine Mail an das eingeladene Mitglied.

- **Vorlage** `callInviteMail` in `src/server/mail/templates.ts` (de/en nach `users.locale`,
  Branding über `mailContext(community, locale)`): Betreff „<Name> lädt dich zu einem Call ein",
  Text mit Name des Einladenden, Call-Titel, Status („läuft gerade" / „startet gleich"), Knopf
  **Zum Call** → `await communityUrl(community, "/calls/<id>")` (Hauptadresse der Community, Login
  mit `next` greift von selbst).
- **Versand im Worker**, nicht in der Server Action: Job `{kind:"call-invite-mail", meetingId, userId}`,
  JobId `call-invite-<meetingId>-<userId>` (kein `:`), ein paar Sekunden verzögert. Die Einladung
  selbst wartet so nicht auf SMTP, und doppeltes Einladen schickt nur eine Mail.
- **Vor dem Senden erneut prüfen**: Call nicht gelöscht/beendet, Person noch eingeladen und aktives
  Mitglied. Ist sie in der Zwischenzeit schon beigetreten, entfällt die Mail.
- **Missbrauchsgrenzen**, weil der Call-Titel frei eingegeben über unsere Domain hinausgeht: Titel
  höchstens 120 Zeichen und in der Mail als reiner Text (escaped), höchstens eine Mail je (Call,
  Person) – auch nach Entfernen und erneutem Einladen –, höchstens 50 Einladungsmails je
  Einladendem und Tag (Redis-Zähler). Empfänger sind nur aktive Mitglieder derselben Community.
- Gespeichert wird der Versand in `call_invitees.mailed_at` (neue Spalte, für die „eine Mail"-Regel).
- Später denkbar: Mail-Einstellungen je Nutzer (heute gibt es keine; alle anderen Mails sind
  Pflicht-Mails).

## 6. Einladungslink und Beitritt über den Link

Nur ein **Admin** kann für seinen eigenen Call einen Link erzeugen (3.3). Weil damit ein Admin bürgt,
gilt dasselbe wie beim Meeting-Link: **Wer über den Link kommt, wird aktives Mitglied der Community**
– kein eigener Gast-Zugang, keine zweite Registrierung. Wiederverwendet werden `/invite/<token>`,
`registerViaInvite` → `registerUser({ invite })`, `joinViaMeetingInvite` und `/invite/<token>/open`;
sie verzweigen nur nach `isPrivateCall`.

Ablauf:

1. Admin öffnet im Call bzw. auf `/calls/<id>` „Einladungslink" (Dialog wie
   `invite-link-dialog.tsx`), kopiert die URL und verschickt sie selbst. Optional „Per Mail teilen"
   = `mailto:` mit Betreff/Text – **wir** verschicken nichts.
2. Die Einladungsseite zeigt Titel, Ersteller und Status („läuft gerade" / „noch nicht gestartet" /
   „beendet"), keine Teilnehmer. OpenGraph nur mit dem Titel.
3. Ohne Konto: Registrierung (Name, Mail) → Konto sofort `active` (`approvedBy` = Admin,
   `invitedViaId` = Link) → Magic Link mit Callback `/calls/<id>`. Mit Konto in einer anderen
   Community: „Beitreten" wie heute (`joinViaMeetingInvite`). Schon Mitglied: `/invite/<token>/open`
   setzt den Community-Cookie und leitet nach `/calls/<id>`. Bestätigungstext für neue und bestehende
   Adressen identisch (keine Enumeration).
4. Zusätzlich zur Mitgliedschaft legt jeder Beitritt über den Link `call_invitees(source = link)` an –
   sonst wäre der Call für die Person trotz Mitgliedschaft unsichtbar. Gilt auch für Personen, die
   schon Mitglied waren. `useCount` zählt nur neu aufgenommene Konten (wie heute).
5. Der einmalige Redirect aus `/home` (`pendingInviteRedirect`) führt zu `/calls/<id>` statt zur
   Meeting-Seite.
6. Beendeter Call: der Link zeigt „Dieser Call ist beendet" und nimmt **niemanden mehr auf**; wird der
   Call erneut gestartet, gilt der Link wieder. Der Admin kann ihn jederzeit abschalten.
7. *Verwaltung → Mitglieder* zeigt die Herkunft wie bei Meetings („Eingeladen zu <Call-Titel>"),
   verlinkt auf `/calls/<id>` – Admins sehen die Calls ohnehin (`inviteSourcesForUsers`).
8. Gesperrte Mitgliedschaften werden nicht wieder geweckt (wie heute).

## 7. Lecks, die geschlossen werden müssen

Das ist der eigentliche Aufwand: bestehende Pfade gehen von „jedes Meeting hat einen Bereich und
ist für alle sichtbar" aus.

| Stelle | Problem | Änderung |
|---|---|---|
| `livekit.ts` `broadcastMeeting`, `recording.ts` | `publishToCommunity("meeting.updated")` an alle | privat → `publishToUser` je Beteiligtem, Event `call.updated` |
| `livekit.ts` Webhook, `markMeetingEnded`, `createMeeting` | `meeting.created/started/ended` → Workflows der Community (Titel, Host) | für private Calls **nicht** emittieren |
| `livekit.ts` `communityOf`, `eventPayload`, `recording.ts` `spaceOfMeeting`, `communityOfMeeting` | Community über Bereich → bei `null` stillschweigend nichts | `meetings.community_id` lesen |
| `community-setup.ts` `purgeCommunity` | beendet Live-Räume nur über `getSpaceById` | über `community_id` |
| `invites.ts` `resolveInvite`, `pendingInviteRedirect`, `inviteSourcesForUsers` | `innerJoin(meetingSpaces)` → Call-Link wäre ungültig | `leftJoin`, Community aus `meetings`, `href` je Art |
| Workflow-Aktion `set_meeting_transcript` | schreibt **vor** der Community-Prüfung – mit bekannter Id ginge das auf einen privaten Call | erst prüfen (Community + kein privater Call), dann schreiben |
| `listener.ts` `ensureListener` | Live-Transkript würde laufen | in v1 für private Calls aus, Freigabe in Phase 4 |
| Aufzeichnung | `/api/files` erlaubt `recording` jedem Mitglied der Community | v1 ohne Aufzeichnung (`recordingEnabled = false`, Start-Knopf ausgeblendet); Phase 4: `callAccess` in `mediaAccess` |
| `joinMeetingAction`, Call-Seite | gehen über `getMeeting` → private Calls „nicht gefunden" (sicher, aber unbenutzbar) | eigene `joinCallAction` mit `callAccess` |
| `call-provider.tsx` / Mini-Player | bauen Rücksprung aus `spaceSlug` | auf `href` umstellen |
| `RESERVED_PAGE_SLUGS` | neue Top-Level-Route | `calls` eintragen (sonst schlägt `site-pages.test.ts` fehl) |

Ein Test sichert das ab: für einen privaten Call liefern `listMeetings`, `getMeeting`,
`listUpcomingMeetings`, `liveSpaceIds` und die MCP-Tools nichts.

## 8. Umsetzung in Phasen

**Phase 1 – Fundament (kein UI)**
- Migration: `meetings.community_id` dreistufig, `space_id` nullable, `call_invitees`.
- Alle `communityOf`-Varianten auf die Spalte umstellen; `createMeeting` setzt sie.
- `src/lib/calls.ts` (pure: `isPrivateCall`, `callAccess`, `defaultCallTitle`) + Tests.
- `src/server/domain/calls.ts`: `createCall(communityId, creatorId, input)`, `getCallForUser`,
  `listCallsForUser(communityId, userId, { section })`, `inviteToCall`, `removeInvitee`,
  `hideCallForUser`, `liveCallCountForUser`.
- Lecks aus Abschnitt 7 schließen (Events, Realtime, Purge, Transkript-Aktion). Die Invite-Joins
  bleiben bis Phase 3 bewusst beim `innerJoin`: solange kein Pfad einen Link für einen Call anlegt,
  ist ein Call-Link damit sicher ungültig.

*Stand 29.11.2026: Phase 1 umgesetzt* – Migration `0033_private_calls`, `src/lib/calls.ts` (+ Tests),
`src/server/domain/calls.ts`, `src/server/meetings/broadcast.ts` (Realtime/Events je Art). Lokal gegen
die DB geprüft: Zugriff je Rolle, Listen, Live-Punkt, Verlauf/Ausblenden, Löschen, Limits, und dass
`getMeeting`, `listMeetings`, `listUpcomingMeetings`, `liveSpaceIds`, Workflow-Payload, Aufzeichnung,
Zuhörer und `set_meeting_transcript` einen privaten Call nicht sehen bzw. ablehnen.

**Phase 2 – Calls für Mitglieder und Admin-Übersicht**
- Routen `src/app/(app)/calls/page.tsx` (Liste + Verlauf) und `calls/[id]/page.tsx` (Call).
- Server Actions `src/server/actions/calls.ts`: anlegen, einladen, umbenennen, beenden, erneut
  starten, löschen, ausblenden, `joinCallAction`.
- Start-Dialog mit Mitglieder-Auswahl, Einladen-Knopf im Call.
- Realtime `call.updated` / `call.invited` in `src/lib/realtime-events.ts`, Toast, Notification.
- Sidebar-Eintrag mit Live-Punkt (`AppShellServer`), Karte auf `/home`.
- Texte in `messages/de.json` und `messages/en.json` (Namensraum `calls`).
- Worker-Job `expire-calls`.
- Einladungsmail: Vorlage `callInviteMail`, Job `call-invite-mail`, Limits (5.6).
- *Verwaltung → Meetings → Private Calls* (`listCallsForAdmin`), Admin-Rechte in `callAccess`,
  „Für alle beenden" für Admins.

*Stand 29.11.2026: Phase 2 umgesetzt* – Routen `/calls`, `/calls/<id>`, `/calls/<id>/call`; Actions in
`src/server/actions/calls.ts`; Komponenten in `src/components/calls/`; `CallProvider`/`MeetingCall`
tragen jetzt beide Arten (`private`, `callHref`/`backHref`); Benachrichtigung, Mail-Job und
Ablauf-Job in `src/server/domain/call-invitations.ts`. Die Einladung erscheint als Benachrichtigung
mit eigenem Toast („Beitreten" führt direkt in den Call), statt eines zweiten Realtime-Events
`call.invited`. Lokal im Browser mit zwei Identitäten geprüft: anlegen und einladen, Toast und
Live-Punkt beim Eingeladenen, Mail in Mailpit, Beitritt beider, Einladen-Knopf nur beim Ersteller,
„Für alle beenden" wirft den anderen hinaus, Verlauf mit Dauer, Admin-Übersicht.

**Phase 3 – Einladungslink (nur Admins)**
- Link-Dialog in Call und `/calls/<id>`, nur sichtbar für Ersteller mit Admin-Rolle;
  `setCallInviteEnabledAction` prüft beides.
- `resolveInvite` & Co. für Calls (`leftJoin`, Community aus `meetings`, `href = /calls/<id>`, Link
  ungültig bei beendetem Call oder wenn der Ersteller kein Admin mehr ist).
- `/invite/<token>` zeigt für Calls die schlanke Call-Ansicht; Registrierung, Beitritt, `/open` und
  der einmalige `/home`-Redirect landen auf `/calls/<id>`; jeder Link-Beitritt schreibt
  `call_invitees(source = link)`.
- Herkunft in *Verwaltung → Mitglieder* mit Call-Titel und Link.

*Stand 29.11.2026: Phase 3 umgesetzt* – `resolveInvite` kennt `kind: "call"` (Community aus `meetings`,
ungültig bei beendetem Call oder wenn der Ersteller kein aktiver Admin mehr ist) und liefert
`landingHref`. Alle Wege über den Link enden in `landOnCall()` (`domain/invites.ts`): Magic Link der
Registrierung → `/invite/<token>/open`, Knopf „Beitreten und in den Call" (`joinViaMeetingInvite`),
bereits angemeldete Mitglieder über `/open`, der einmalige `/home`-Redirect ebenfalls über `/open`.
Der Link-Dialog (`InviteLinkDialog` mit `call`) erzeugt beim ersten Öffnen einen aktiven Link; er steht
auf der Detailseite und im Call. Lokal im Browser geprüft: Link erzeugen, angemeldetes Mitglied über den
Link direkt im Call, neue Person registriert sich und landet nach dem Magic Link im Call (aktives
Mitglied, `call_invitees` = link, Zähler 1), nach dem Ende „nicht mehr gültig"; per Skript: Beitritt aus
einer fremden Community, Herkunft in der Mitgliederliste, Link ungültig ohne Admin-Rolle des Erstellers.

**Phase 4 – Aufzeichnung und Live-Transkript (geplant, nicht Teil von v1)**
- Aufzeichnung: `/api/files` prüft für Medien privater Calls (`purpose: "recording"` mit
  `meeting_recordings` → Call) `callAccess` statt nur die Mitgliedschaft – sonst könnte jedes Mitglied
  den Mitschnitt per Id laden. Dafür `mediaAccess` um einen optionalen Call-Bezug erweitern.
- Live-Transkript: `ensureListener` für private Calls freischalten; Segmente nur über `callAccess`
  lesbar. Kosten trägt wie bisher die Community (`meeting_live_usage`).
- `meeting.recording.available` & Co. bleiben für private Calls **aus**; wer Workflows auf
  Call-Mitschnitten will, bekommt eigene `call.*`-Trigger mit ausdrücklicher Freigabe.
- Damit v1 das nicht verbaut: `meeting_recordings`, `meeting_transcript_segments` und
  `meeting_live_usage` hängen schon an `meetings` – es braucht keine Schemaänderung, nur die
  Prüfungen.

**Phase 5 – optional**
- „Anrufen" aus Profil und Messenger.

Jede Phase endet mit `npm run typecheck && npm run lint && npm run build && npm run worker:build`
und einem Zwei-Identitäten-Test (`localhost` + `127.0.0.1`): Ersteller sieht den Call, ein
**nicht** eingeladenes Mitglied sieht ihn nirgends (Liste, Sidebar-Punkt, Startseite, Realtime),
ein eingeladenes sieht ihn, bekommt Toast und Mail (Mailpit) und kommt hinein, ein Admin findet ihn
in der Verwaltung.

## 9. Entscheidungen

Alle getroffen am 29.11.2026:

| Frage | Entscheidung |
|---|---|
| Wer erzeugt Einladungslinks? | Nur Admins – für Meetings wie bisher, für private Calls nur für eigene. Wer über den Link kommt, wird aktives Mitglied (6). Normale Mitglieder bekommen vorerst keine Links. |
| Wer startet Calls? | Jedes aktive Mitglied, ohne eigenen Schalter (Grenzen aus 4 gelten). |
| Sehen Admins private Calls? | Ja – alle, in der Verwaltung; beitreten und beenden dürfen sie auch (4). |
| Einladungsmail? | Ja, an jedes direkt eingeladene Mitglied (5.6). |
| Aufzeichnung / Live-Transkript? | Später (Phase 4), v1 ohne – das Datenmodell lässt es zu. |
