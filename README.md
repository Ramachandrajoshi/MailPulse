# MailPulse — Multi-Profile Outlook Email Assistant for Edge

MailPulse continuously monitors your already-logged-in **Outlook Web** tabs across multiple **Microsoft Edge browser profiles** (`outlook.office.com`, `outlook.office365.com`, `outlook.cloud.microsoft`, `outlook.live.com`), summarizes important messages, and keeps reminding you of emails waiting for your reply in a single always-on-top **Windows desktop corner widget**.

**Zero customer permissions required:** No Microsoft Graph API, no Azure/Entra app registrations, no OAuth consent, and no tracking. Everything runs locally on `127.0.0.1`.

---

## How It Works

```
Edge Profile A (Client A)  ──┐
Edge Profile B (Client B)  ──┼──► Local Bridge (127.0.0.1:47821) ──► Single Windows Desktop Widget
Edge Profile C (Personal)  ──┘     • Summarizer (Local / Ollama /      (always-on-top across all apps)
                                     Gemini / OpenAI)
                                   • Priority & VIP scoring
                                   • Reminder cadence & snooze state
```

Because Microsoft Edge strictly isolates browser profiles from one another, the lightweight **zero-dependency Node.js bridge** (`bridge/server.js`) unifies all profiles into a single corner assistant view secured with a random **Pairing Token** and `chrome-extension://` origin checking.

---

## Prerequisites

- **Windows** with **Microsoft Edge**
- **Node.js 18+** (already installed if `node -v` works)
- No `npm install` needed — zero external dependencies!

---

## Quick Start (3 Steps)

### 1. Start the Local Bridge (+ Windows Desktop Widget)

Double-click **`start-bridge.bat`** in the MailPulse folder. This automatically starts:
- The **local bridge** (`node bridge/server.js`), printing your **Pairing Token**, and
- The **always-on-top Windows Desktop Corner Widget** (`desktop/widget.py`), which floats above **all** Windows apps in the bottom-right corner above your taskbar and reads the pairing token automatically from `bridge/data/config.json`.

*(You can also launch just the desktop widget anytime via **`start-desktop-widget.bat`** or `npm run widget`, or pass `--bridge-only` to `start-bridge.bat` to skip auto-launching it.)*

On first launch the bridge prints your **Pairing Token**, for example:

```text
  URL           : http://127.0.0.1:47821
  Pairing Token : a1b2c3d4e5f6...
```

Keep the bridge window running while you work. (Your config and token are saved in `bridge/data/config.json` so the token stays the same across restarts.)

### 2. Load the Extension in Each Edge Profile

Repeat these steps inside **each** Edge profile that has an Outlook mailbox:

1. Open `edge://extensions`
2. Turn on **Developer mode** (left sidebar or top-right toggle)
3. Click **Load unpacked**
4. Select the `extension` folder inside this repository

### 3. Connect & Color-Code Each Profile

1. Click the **MailPulse** icon in the Edge toolbar (pin it if helpful).
2. In **This Profile**:
   - Paste the **Pairing Token** from step 1.
   - Give the profile a clear **Profile Name** (e.g., `Client A`, `Client B`, `Personal`).
   - Pick a **Profile Color** so cards are instantly recognizable.
   - Click **Test Connection**, then **Save Profile**.
3. Open (and pin) your Outlook Web tab in that profile.

---

## Configuration: Where Settings Live

MailPulse cleanly separates **global** settings from **per-profile** pairing:

- **Global / bridge-wide settings → Desktop Widget (`⚙`)**:
  Click the **`⚙`** icon in the MailPulse Desktop Widget drawer header (or **Settings…** in the pill right-click / system tray menu) to open the centralized Settings window with 3 tabs:
  - **AI & Triage**: AI provider (`local` / `ollama` / `gemini` / `openai`), Base URL, Model, API Key, Min Score for LLM, Max Email Age, noise/read/CC toggles, role context, aliases, emails, VIP senders, urgent keywords, ignored senders, and **Test AI**.
  - **Teams & Alerts**: Microsoft Teams webhook URL, minimum priority, payload format, repeat reminders, **Test Teams Alert**, and Critical/High reminder intervals.
  - **Goals & Profiles**: Daily goals check-in interval, workday hours, EOD recap time (`HH:MM`), Teams recap toggle, read-only **Connected Profiles** list, and **Copy Pairing Token**.
- **Per-profile & tab settings → Edge Extension popup (`This Profile`)**:
  Profile Name, Profile Color, Account Name/Email overrides, Bridge URL, Pairing Token, notification toggles, and **Scan Outlook Now**. The popup also shows a compact read-only summary of the active AI provider and Teams status.

---

## Important Edge Tip: Prevent Sleeping Tabs

Edge can put background Outlook tabs to sleep, pausing live DOM scanning. To keep all mailboxes monitored continuously:

1. Open `edge://settings/system`
2. Under **Optimize Performance → Never put these sites to sleep**, click **Add**
3. Add each Outlook domain you use:
   - `outlook.office.com`
   - `outlook.cloud.microsoft`
   - `outlook.live.com`

If a profile stops sending heartbeats for >90 seconds, MailPulse shows a `sleeping?` indicator on its profile chip in the desktop widget.

---

## Features

- **Single Windows Desktop Corner Widget (`desktop/widget.py`)**: Always-on-top native widget that floats above all Windows apps (without injecting duplicate widgets into browser tabs) and collapses to a compact pill (`3 to reply` / `All clear`) with drag support.
- **Urgent Reminder Toasts & Desktop Notifications**: Auto-pops above the pill for urgent/high-priority emails that need a reply and repeats on your configured reminder cadence (`15 min` urgent / `30 min` high by default).
- **1-Click Actions**:
  - **Open**: Focuses the Outlook tab & email (even if it lives in a *different* Edge profile!).
  - **Snooze**: `15m`, `1h`, `3h`, or `Tomorrow 9am`.
  - **Done ✓**: Clears the reminder — automatically re-opens if a new unread reply arrives in that thread.
  - **Dismiss ✕** / **Pin**: Suppress noisy alerts or pin any unread email into Needs Reply.
- **Folder Safety**: Only ingests Inbox-like views; automatically skips Sent, Drafts, Deleted, Junk/Spam, and Archive.
- **Full-Body Enrichment**: When you open an email in Outlook's Reading Pane, MailPulse passively uses the visible text (first 1,500 chars) for a sharper summary.
- **Optional AI Summarization**:
  - **Local Heuristic (default)**: Instant, deterministic, 100% offline.
  - **Ollama (local LLM)**: Nothing leaves your PC (`http://127.0.0.1:11434`, e.g., `llama3.2`).
  - **Google Gemini API**: Bring your own API key (`gemini-2.5-flash`).
  - **OpenAI / Compatible API**: Bring your own key (`gpt-4o-mini` or compatible endpoint).
  Configure in the **Desktop Widget (`⚙` → AI & Triage)**; applies globally across all connected profiles, and API keys are masked when read back.

---

## Privacy & Security

- Bridge binds strictly to **`127.0.0.1`** (never accessible from your LAN or the internet).
- Requests with a web `Origin` header (e.g., `https://...`) are rejected with `403`.
- All data endpoints require the shared `X-MailPulse-Token` header.
- `extension/content/outlook-watcher.js` never contacts `127.0.0.1` directly — all localhost requests are routed through the extension's MV3 background service worker.
- `bridge/data/` is gitignored and holds only your local config and active email metadata.

---

## Microsoft Teams Chat Alerts (Optional)

Receive important work email summaries directly in your **Microsoft Teams chat** (including mobile notifications when away from your desk):

1. In Teams, open **Workflows** → create **"Post to a chat when a webhook request is received"** (recipient: your email, *Who can trigger*: **Anyone**).
2. Copy the generated `https://...` HTTP POST URL.
3. Open the MailPulse **Desktop Widget (`⚙`)** → **Teams & Alerts** tab:
   - Check **Send important alerts to Microsoft Teams chat**.
   - Paste the **Teams Workflow Webhook URL**.
   - Choose **Needs Reply (Urgent & High)** (default), **Urgent / Critical only**, or **All work emails**.
   - Click **Test Teams Alert** to confirm a card arrives in your chat, then click **Save Settings**.

The webhook URL is stored only locally in `bridge/data/config.json` and is masked when read back via the API.

---

## Run in Background & Auto-Start at Windows Login (No CMD Window)

You don't need to keep a Command Prompt window open:

- **Start silently right now:** Double-click **[start-mailpulse-background.bat](start-mailpulse-background.bat)** — launches both the local bridge (`node bridge/server.js`) and the Windows desktop corner widget completely hidden via `scripts/daemon.py` (`pythonw.exe`).
- **Auto-start at Windows login:** Double-click **[install-startup.bat](install-startup.bat)** once (no Admin needed). It creates `MailPulse.lnk` in your Windows Startup folder, which you can toggle anytime in **Task Manager → Startup apps**.
- **Stop background processes:** Double-click **[stop-mailpulse.bat](stop-mailpulse.bat)**.
- **Remove auto-start:** Double-click **[uninstall-startup.bat](uninstall-startup.bat)**.
- **Logs & Pairing Token:** Logs are written (with 2 MB rotation) to `bridge/data/bridge.log`, and your Pairing Token stays in `bridge/data/config.json`.

---

## Development & Verification

```powershell
# Regenerate PNG icons (zero dependencies)
npm run generate-icons

# Validate manifest.json, icon PNG headers, and JS syntax
npm run check

# Run unit & end-to-end tests
npm test
```
