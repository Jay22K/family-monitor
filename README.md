# Family Monitor

An Android app for your child's phone, and a private web dashboard for you. The dashboard runs in your own free Cloudflare account, or on your own computer.

The app is visible on purpose: it has a normal icon, a standing notice, and a screen that says what you can see.

## 1. Put the dashboard online, free

This uses a free Cloudflare account that belongs to you. It works from anywhere, and no computer at home has to stay on.

1. Install [Node.js](https://nodejs.org) 22.13 or newer.
2. Run `host-free-windows.bat`, or `./host-free-mac-linux.sh`.
3. Your browser opens. Sign in to Cloudflare or create a free account, and press **Allow**. If the script then asks you to choose a `workers.dev` name, type any name you like.
4. The script prints an address ending in `workers.dev` and a **setup code**. Open the address, enter the code, and create your login.

If a new address shows an error at first, wait a few minutes and reload.

**Free limits.** Normal use fits. The one to watch is 100,000 requests a day: screen sharing uses about 29,000 an hour, so keep it to about 3 hours a day. If you go over, the dashboard stops until the daily reset at 5:30 am India time. The phone keeps its records and sends them afterwards.

**To update later**, run the same file again. History and login are kept.

## 2. Or run it on your own computer

Run `start-windows.bat` or `./start-mac-linux.sh` instead. The window prints the address and setup code. This works on your home Wi-Fi only.

To reach it from outside, install [Tailscale](https://tailscale.com) on that computer and run `tailscale funnel --bg 8080`, or use `docker-compose.yml` on a rented server with a domain name.

If the address ever changes, clear the app's storage in Android settings and pair again. History does not move between the two ways of hosting.

## Hosting on Render with Vercel storage (free)

Use this instead of section 1 if you prefer Render. `render.yaml` describes the service. Render's free disk is wiped on every restart, so the app keeps an encrypted copy in a private Vercel Blob store.

- Put this folder in a **private** GitHub repository, then create a Blueprint from it in Render.
- Render asks for `BLOB_READ_WRITE_TOKEN`. Copy it from the `family-monitor` store in Vercel.
- The setup code is `SETUP_CODE` in the service's Environment page in Render.
- Never change or lose `BACKUP_KEY`. The saved history cannot be opened without it.
- A copy is saved every 30 minutes, and when Render stops the service normally. A crash can lose up to 30 minutes.
- Render's 750 free hours a month are shared by all your free services. This one uses nearly all of them (up to 744), because the phone stays connected. If the hours run out, Render stops **all** your free services until the next month.
- Forgot the password? This cannot be reset with one command here yet.

## 3. Install the app on the Galaxy S24

**The easy way:** on the phone, open your dashboard address followed by `/app`, then open the downloaded file. Turn off Auto Blocker first (step 1 below).

**If the phone blocks it,** install over USB. In India, Google Play Protect can block apps that ask for notification or SMS access when they are opened from a browser, chat or file manager.

1. On the phone: **Settings > Security and privacy > Auto Blocker**, turn it off.
2. **Settings > About phone > Software information**, tap **Build number** seven times. Then in **Settings > Developer options**, turn on **USB debugging**.
3. On the computer, get Google's [Platform Tools](https://developer.android.com/tools/releases/platform-tools), connect the cable, accept the prompt on the phone, and run `adb install FamilyMonitor.apk` (the file is in `server/public`).
4. Afterwards, turn **USB debugging** off and **Auto Blocker** back on.

## 4. Pair and switch on access

1. In the dashboard, open **Phone setup** and get a pairing code.
2. In the app, enter the address and the code.
3. Turn on the six items the app lists. If Android says a setting is restricted, tap **Open App info**, then the three dots, then **Allow restricted settings**, and try again.

The dashboard warns you if any of these is switched off later.

## What to expect

- **Optional: silent screen viewing (no tap at all).** By default screen viewing asks your child to tap Allow once (and again after a restart). To remove that tap so you can view any time with nothing on the phone, connect the phone to a computer by USB with Developer options and USB debugging on (same as the install step), and run once:

  `adb shell appops set --user 0 app.familymonitor.child PROJECT_MEDIA allow`

  Then open the app and, under Screen viewing, turn on **Appear on top**. Important limits: some Samsung One UI versions ignore or reset this, so it may not work on your phone; live view pauses while the phone is locked (it resumes when unlocked); and Android still shows its own screen-cast icon while the screen is being viewed. These cannot be removed on a normal (non-rooted) phone.

- **Screen viewing needs one tap on the phone.** The first time you turn it on, and again after the phone restarts, your child taps Allow once in Android's own dialog. After that you can view live or take screenshots any time without asking again, until the phone restarts. Android requires that first tap; no ordinary app can skip it. A notice stays on the phone the whole time it is on.
- **The Chats tab groups messages by contact and group.** It shows incoming messages only, not your child's replies, photos or older chats.
- **SMS and calls** cover the last 30 days at first, then everything new. One-time codes are hidden on the phone. RCS chats and picture messages are not included, and calls are never recorded.
- **Message text comes only from notifications.** Nothing appears for muted chats, for a chat that is already open, or if previews are hidden. Android 15 and newer may hide one-time codes.
- **Some apps appear black** in screen sharing because they block capture.
- **Your child can remove the app or switch off access.** The dashboard then shows the phone as offline or shows a warning.
- **Google's rules for apps from unregistered developers** are due to spread worldwide in 2027. Installing over USB stays possible.

## Seeing his full WhatsApp chats (both sides)

The dashboard's **Chats** tab shows only the messages that arrive as notifications. To read whole conversations, including his own replies and history, use WhatsApp's own **Companion Mode** to link his WhatsApp onto a spare phone or tablet that you keep. This is a built-in WhatsApp feature, his chats stay end-to-end encrypted, and it is reliable.

1. Get a spare Android phone or tablet (or an old one). Install WhatsApp on it but do **not** enter a phone number.
2. On that spare device, tap **Agree and continue**, then the three-dot menu > **Link as companion device**. A QR code appears.
3. On your child's phone, open WhatsApp > three-dot menu > **Linked devices** > **Link a device**, and scan that QR code.
4. His recent chats sync to your spare device within a few minutes, and new messages appear there live. Keep that device for yourself.

Good to know:
- His recent history and all new messages sync; very old history may not. His own phone always has the full history.
- His chats stay end-to-end encrypted the whole time.
- He can see the linked device under WhatsApp > Linked devices and remove it, and you will see it there too.
- The link logs out if his phone has no WhatsApp use for 14 days.
- If you delete a message on the linked device, it deletes for everyone. Just read, don't delete.

**For a child under 13:** WhatsApp also offers **parent-managed accounts**, where you approve his contacts and groups and review requests from unknown numbers. But a parent-managed account **cannot** read his messages and **cannot** use linked devices, so it is a different trade-off: control over who contacts him, rather than seeing his chats. You can use one or the other, not both.

## Data and security

- On Cloudflare, history is in your own account. Turn on two-step sign-in there, because anyone who gets into that account can reach the data.
- On your own computer, history is in `server/data`. Anyone who can open that folder can read it.
- Records are deleted after 90 days. Change this with `RETENTION_DAYS`.
- Live pictures are never saved. Only screenshots you take are.
- Forgot the password? On Cloudflare, open a terminal in the `cloudflare` folder and run `node deploy.mjs reset-password`. On your own computer, stop the server, run `node server.js reset-password` in `server`, and start it again. History is kept.
- `android/signing` holds the key that signs the app. Keep it private and backed up: updates must be signed with the same key.

## For developers

- Server tests: `cd server && npm test`. No packages to install.
- Rebuild the APK: open `android` in Android Studio, or run `android/build-apk.sh` (its header lists what it needs). The supplied APK was built with the script.
- To add a messaging app, edit `MessagingApps.java`.
