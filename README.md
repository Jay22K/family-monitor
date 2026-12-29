# Family Monitor

A parental-monitoring tool for a young child's Android phone, with a private web dashboard for the parent. You host the dashboard yourself in a free account; no third party sees the data.

**It is meant to be used openly.** The app on the phone shows a normal icon, keeps a standing notice that it is running, and has a screen that says exactly what the parent can see. The notice reposts itself if it is swiped away, so monitoring is never silent. Use this on a phone you own and provide to your own child, with the child aware it is there. It is not built to spy on another adult, and it deliberately does not include hidden, disguised, or remote-control ("RAT") features.

- App name on the phone: **Companion** (neutral name and icon), app version **2.0**, `applicationId app.familymonitor.child`.
- Target device: Samsung Galaxy S24 / S25, Android 14 (minSdk/targetSdk 34). Works on other Android 14+ phones too.

---

## How it works (architecture and logic)

There are two parts: the **Android app** on the child's phone, and the **server + dashboard** you host.

**Server.** A single Node.js process (Node 22.13+). It uses the built-in `node:sqlite` database and `node:http` — no npm packages for the core server. All the logic lives in `server/core.js`, which is platform-independent and shared by two front ends: `server/server.js` (plain Node, used by Render and by running it on your own computer) and `cloudflare/worker.js` (Cloudflare Workers). The dashboard single-page app is `server/public/app.js`.

**Phone → server.** The app runs a persistent foreground service (`SyncService`) that **long-polls** `POST /device/poll` to receive commands from the parent (for example "start screen viewing", "start listening" or "send a location now"), and **batches uploads** to `POST /device/events` (notifications, app-usage sessions, SMS, calls, locations). Screen frames go to `POST /device/screen` / `POST /device/frame`, screenshots to `POST /device/shot`, and microphone chunks to `POST /device/audio` (a separate `ListenService` with a `microphone` foreground type and its own visible notice). Pairing is `POST /device/pair`.

**Server → dashboard.** The dashboard subscribes to **Server-Sent Events** at `GET /api/events` and updates live when new data arrives (notifications, usage, sms, calls, location, screenshot, pairing). Dashboard data endpoints: `/api/notifications`, `/api/activity`, `/api/sms`, `/api/calls`, `/api/chats`, `/api/chat`, `/api/apps`, `/api/locations`, plus `/api/locate` and the `/api/screen/*` controls.

**Install guide.** The server hosts a mobile-friendly install guide at `/app` with a polished UI: gradient hero, step cards with coloured numbers, navigation path chips, and Android intent deep-link buttons that open the right Settings screen on tap (Security Settings, Play Store listing, App Info). External CSS at `/install.css` for CSP compliance (`default-src 'self'`). Dark mode supported.

**Screen state machine.** The server tracks three things: `desired` (does the parent want screen viewing available, on/off), `phoneReady` (does the phone currently hold Android's screen-capture permission), and `phoneSilent` (can the phone capture with no tap, because the one-time ADB grant is in place). The desired state is saved in a `meta` table so it survives a server restart, and the phone and server reconcile on reconnect.

**Storage and retention.** SQLite tables: `parent`, `sessions`, `device`, `notifications`, `usage`, `sms`, `calls`, `screenshots`, `locations`, `meta`. Each phone is a row in `device`, and every record carries the `device_id` it came from, so multiple phones stay separate; phone-supplied record ids are namespaced per phone so they never collide. An older single-phone database is migrated in place on startup (its one phone and all its history become phone #1). Passwords are hashed with scrypt; there is rate limiting on login. Records are deleted after 90 days (`RETENTION_DAYS`). Live screen frames are never written to disk — only screenshots the parent explicitly takes.

**Surviving Render's wiped disk.** Render's free plan erases the disk on every restart, so `render/start.js` keeps an **encrypted** copy of the database (and screenshots) in a private **Vercel Blob** store: AES-256-GCM with `BACKUP_KEY`, written every 30 minutes and on normal shutdown, and restored on boot before the server starts.

---

## More than one phone

You can pair as many phones as you like to the same dashboard — each child on their own phone. Every phone installs the **same app** and pairs with its **own** pairing code (Phone setup → Add another phone). When more than one is paired, a **phone picker** appears at the top of the dashboard; pick a phone and every tab (notifications, chats, SMS, calls, activity, screen, location) shows only that phone. Each phone keeps its own data, status, and screen-viewing state, entirely separate from the others.

Managing phones is all on the **Phone setup** tab. Each phone can be given a **name** and a **phone number** (both optional) — set them when you create the pairing code, or edit them any time in place with the **Edit** button on that phone's row. Names and coloured initials make each child's phone easy to tell apart in the picker and lists. **Remove** deletes just that one phone's history and leaves the rest untouched.

## What you can see (dashboard tabs)

- **Notifications** — history by day, app name, time and preview text; searchable.
- **Chats** — messages grouped by contact and group. From notifications this is incoming previews only; with on-screen reading on (below) it also captures what is on screen in WhatsApp.
- **SMS** — last 30 days then everything new. One-time codes are hidden on the phone. RCS and picture messages are not included.
- **Calls** — incoming/outgoing/missed with name, number and time. Calls are never recorded.
- **Messaging** — per-app messaging activity.
- **All apps** — which apps were opened, for how long, with notification counts.
- **Screen** — live view and screenshots during an authorized session (see below).
- **Listen** — hear your child live, for when making a call is hard (see below).
- **Location** — the phone on a map, recent places, and a "Locate now" button.
- **Phone setup** — pairing code, device status, and which permissions are on or off. The dashboard warns you if any is switched off later.

---

## 1. Host on Render with Vercel storage (free) — recommended

`render.yaml` describes the service. The free disk is wiped on every restart, so the app keeps an encrypted copy in a private Vercel Blob store.

1. Put this folder in a GitHub repository, then create a **Blueprint** from it in Render.
2. In Vercel, create a Blob store named `family-monitor` and copy its `BLOB_READ_WRITE_TOKEN`. Paste it into the Render service's Environment page.
3. `SETUP_CODE` and `BACKUP_KEY` are generated for you on the Environment page. Open the service's URL, enter `SETUP_CODE`, and create your login.
4. **Never change or lose `BACKUP_KEY`.** The saved history cannot be opened without it.

Notes:
- A backup is saved every 30 minutes and on normal shutdown; a crash can lose up to 30 minutes.
- Render's 750 free hours a month are shared across your free services. This one stays connected, so it uses almost all of them. If they run out, Render stops **all** your free services until next month.

## 2. Or host free on Cloudflare

Run `host-free-windows.bat` or `./host-free-mac-linux.sh`. Sign in to (or create) a free Cloudflare account, press **Allow**, and pick any `workers.dev` name. The script prints the address and a setup code. Watch the 100,000 requests/day limit: screen sharing uses roughly 29,000/hour, so keep it to about 3 hours a day. History and login are kept across updates.

## 3. Or run it on your own computer

Run `start-windows.bat` or `./start-mac-linux.sh`. This works on your home Wi-Fi only. To reach it from outside, use [Tailscale](https://tailscale.com) (`tailscale funnel --bg 8080`) or `docker-compose.yml` on a rented server. History does not move between hosting methods.

---

## 4. Install the app on the phone

**Easiest (no cable):** on the phone, open your dashboard address followed by `/app` — a step-by-step install guide with **tap-to-open buttons** that jump directly to the right Android Settings screen (Security Settings, Play Store, App Info) using Android intents. Download the APK, follow the numbered steps, and you're done. Turn off Samsung Auto Blocker first (Settings > Security and privacy > Auto Blocker).

**If the phone blocks it, or you want the cleaner path:** install over ADB. If your USB port is damaged, use **wireless ADB** instead of a cable:

1. Phone: Settings > About phone > Software information, tap **Build number** seven times. Then Settings > Developer options.
2. Turn on **Wireless debugging** > **Pair device with pairing code** (shows an IP:port and a 6-digit code).
3. On a computer on the same Wi-Fi, with Google's [Platform Tools](https://developer.android.com/tools/releases/platform-tools): `adb pair <IP>:<PORT>`, enter the code, then `adb connect <IP>:<PORT>` (the port on the main Wireless debugging screen).
4. `adb install -r FamilyMonitor.apk` (the file is in `server/public`).

### About Google Play Protect (important, India especially)

Play Protect scans sideloaded apps and may **block this one**, because its permission set (notification access, accessibility, SMS, call log, screen capture) looks like spyware to the scanner. You may see "App blocked to protect your device," sometimes with no "install anyway" option.

The supported way to clear it is: install over ADB (above), then **Settings > Apps > Companion > ⋮ > Allow restricted settings**, then enable each permission. This project does **not** include a way to disable Play Protect, because that would mean switching off the phone's malware protection — decide that for yourself if you choose to.

If Play Protect keeps blocking it on your device, consider a purpose-built, transparent parental-control app instead — **Google Family Link**, **Samsung's built-in parental controls**, or **Microsoft Family Safety**. They install normally, are visible to the child, and are more reliable for a young child.

## 5. Pair and switch on access

1. In the dashboard, open **Phone setup**, optionally name the phone, and get a pairing code.
2. In the app, enter the address and the code.
3. Turn on the items the app lists. If Android says a setting is restricted, tap **Open App info** > ⋮ > **Allow restricted settings**, and try again.

To add another child's phone, repeat these steps on that phone with a **new** pairing code (Phone setup → Add another phone). See "More than one phone" above.

---

## Screen viewing

- **One tap on the phone (default).** The first time you turn it on, and again after a restart, the child taps **Allow** once in Android's own dialog. After that you can view live or take screenshots any time until the phone restarts. Android requires that first tap; no ordinary app can skip it. A notice stays on the phone while viewing is on.
- **Optional silent mode (no tap).** To remove the tap, run this one-time command over ADB (wireless ADB works if your port is damaged):

  `adb shell appops set --user 0 app.familymonitor.child PROJECT_MEDIA allow`

  Then, under Screen viewing, turn on **Appear on top**. Limits that cannot be removed on a non-rooted phone: some Samsung One UI versions ignore or reset the grant; live view pauses while the phone is locked and resumes on unlock; and Android still shows its own screen-cast icon while viewing.
- Some apps appear black in screen sharing because they block capture.

## Prevent accidental removal

In the app, under **Keep the app installed**, you can turn on removal protection. This registers the app as an Android **device administrator**, which blocks a casual uninstall (the same mechanism Google Family Link uses), so the app isn't deleted in an upset moment. It is deliberately gentle and honest:

- It requests **no** policies — it cannot lock, wipe, or change the phone. Being an active admin is all that's needed to block uninstall.
- It's **reversible**: turn it off with the button in the app, or in Settings > Security > Device admin apps, and then the app uninstalls normally.
- It does **not** hide the app. The icon and the standing notice stay visible.

## Listen (hear your child)

The **Listen** tab lets you hear your child live — meant for a child who finds it hard to make a call. One switch: **Start listening** streams the phone's microphone to your dashboard; **Stop listening** ends it. Your child does nothing on their end.

This is deliberately **not** a hidden bug, and it can't be:

- While it's on, the phone shows a standing high-priority notice ("Your parent is listening"), and your child can tap **Stop** on it at any time.
- Android itself shows its microphone indicator (the green dot and privacy panel) the whole time, which no app can remove.
- Audio is streamed and played, never recorded or written to disk.

Setup: in the app on the phone, under **Listening**, grant **Microphone** (it's a normal runtime permission). If it's off, the dashboard tells you. Leaving the Listen tab turns the microphone back off, so it's never on with nobody listening. Audio is low-latency 16 kHz voice quality.

## WhatsApp chats (both sides)

The **Chats** tab shows WhatsApp messages from notifications (incoming only). To also capture the child's own replies and the conversation as it appears on screen, turn on on-screen reading:

1. Install and open the app.
2. Under **Setup**, tap **Read WhatsApp chats on screen** — Android's Accessibility settings open.
3. In **Accessibility > Installed apps** (Samsung One UI puts third-party services there), find **Companion** and turn it on. If the toggle is greyed, use **Allow restricted settings** first. You can also enable it over ADB:

   `adb shell settings put secure enabled_accessibility_services app.familymonitor.child/app.familymonitor.child.ChatReaderService`
   `adb shell settings put secure accessibility_enabled 1`

Limits to know:
- It captures messages only while a chat is **open on screen**. Background messages, old history not scrolled to, photos and voice notes are not captured.
- The accessibility service is restricted to WhatsApp only (`com.whatsapp`, `com.whatsapp.w4b`) by `accessibility_config.xml` — it reads nothing else.
- **Play Protect in India may block this**, and WhatsApp's frequent updates can stop it until the app is updated. The reliable full-chat alternative is WhatsApp's own **Companion Mode** (linked device), which does not depend on accessibility.

## Find the phone on a map

The **Location** tab shows the phone on a map, with recent places and a "Locate now" button. In the app, under Setup, grant **Location (find the phone)**, and set it to **Allow all the time** (App info > Permissions > Location) so it works when the screen is off.

- "Locate now" needs the phone online with GPS/location on. Indoors, a fix can be off by some distance or unavailable.
- The map shows a **compass heading cone** on the phone's marker, so you can see which direction the phone is facing.
- The map uses Esri's free street tiles (no API key), so the dashboard needs internet to draw it. To change provider, edit the one `L.tileLayer` line in `server/public/app.js` and the `img-src` in `server/core.js`.

## Data and security

- On Render, history lives in your Render service and the encrypted Vercel Blob backup. On Cloudflare, in your own Cloudflare account. On your own computer, in `server/data`. Anyone who can reach that store can reach the data — turn on two-step sign-in on the account.
- Records are deleted after 90 days (`RETENTION_DAYS`). Live frames are never saved; only screenshots you take are.
- Forgot the password? Cloudflare: `node deploy.mjs reset-password` in the `cloudflare` folder. Own computer: stop the server, run `node server.js reset-password` in `server`, restart. (A one-command reset on Render is not wired up yet.)
- `android/signing` holds the key that signs the app. Keep it private and backed up — updates must be signed with the same key. It is gitignored and must never be committed.
- The child can remove the app or switch off access; the dashboard then shows the phone offline or warns you.

## For developers

- Server tests: `cd server && npm test` (no packages to install). Render backup/restore tests: `cd tests` (uses `fake-blob.js`).
- Rebuild the APK: open `android` in Android Studio, or run `android/build-apk.sh` (its header lists what it needs). The supplied APK was built with the script.
- To add a messaging app, edit `MessagingApps.java`.
- `server/core.js` is the single source of truth for logic; `server.js` and `cloudflare/worker.js` are thin wrappers around it.
