# Comedia Show: daily standup bot

Your team answers a short Google Form every day:

1. What did you do today?
2. What are you planning to do tomorrow?
3. What blockers have you got?

A Discord bot running on your own computer (free, no hosting) then:

- posts **today's form link** in your channel every day
- posts **yesterday's answers** (anyone blocked listed at the top) and saves a copy in `standups/YYYY-MM-DD.md`

It runs in the background and starts by itself with your computer, on **Linux, macOS or Windows**. No admin rights are needed.
If the computer was off, it catches up on the days it missed (up to 7) when it starts again.
**Several people can run it at the same time**: each message still appears only once.

No passwords: anyone with the form link can answer, and they type their name.

---

## Setup (about 15 minutes, once)

### 1. Install Node.js 22 or newer
Check with `node -v`.

- **Windows / macOS:** download the LTS version from https://nodejs.org and install it.
- **Linux (no sudo needed):**
  ```bash
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  # close and reopen the terminal (zsh users: see Troubleshooting if "nvm: command not found")
  nvm install 22 && nvm alias default 22
  ```

### 2. Get the files
```bash
git clone https://github.com/ayyassif/Comedia-Show.git
```
Or, on GitHub, use **Code → Download ZIP** and unzip it.

### 3. Create the Google Form *(only one person does this)*
1. Go to https://script.google.com → **New project**. Replace everything with the contents of `create-form.gs`, then save.
2. Click **Run**, then allow access when Google asks.
3. The **Execution log** shows `FORM_URL=...` (your form link) and the link to the responses sheet.
4. Open the responses sheet → **File → Share → Publish to web** → choose **Form Responses 1** and **Comma-separated values (.csv)** → **Publish**. Copy the link. That's your `SHEET_CSV_URL`.

> Anyone who has the CSV link can read the answers. It's long and random: give it only to the people who run the bot.

### 4. Create the Discord bot *(only one person does this)*
1. Go to https://discord.com/developers/applications → **New Application** → name it, for example "Standup".
2. **Bot** tab → **Reset Token** → copy it. That's your `DISCORD_TOKEN`. Keep it secret.
3. **OAuth2 → URL Generator**: tick **bot**, then **View Channels**, **Send Messages** and **Read Message History**. Open the generated link and add the bot to your server.
4. In Discord: **Settings → Advanced → Developer Mode** (turn it on). Then right-click the channel → **Copy Channel ID**. That's your `FORM_CHANNEL_ID`.

### 5. Install it
Run the installer for your system **twice**:
- The **first** run installs packages and creates `.env`. Fill in the values (`.env.example` explains each one), or paste in the shared `.env` your team uses.
- The **second** run checks `.env` and starts the bot. From then on, it starts by itself.

| System  | Run this |
|---------|----------|
| Linux   | `bash install-linux.sh` |
| macOS   | `bash install-macos.sh` (in Terminal, inside the folder) |
| Windows | double-click `install-windows.cmd` |

Within a few seconds, today's form link appears in your channel.

---

## Everyday use

|                       | Linux | macOS | Windows |
|-----------------------|-------|-------|---------|
| See what it's doing   | `journalctl --user -u standup-bot -f` | `tail -f bot.log` | open `bot.log` |
| Restart (after editing `.env`) | `systemctl --user restart standup-bot` | `bash install-macos.sh` | double-click `install-windows.cmd` |
| Stop until next start | `systemctl --user stop standup-bot` | `launchctl bootout gui/$(id -u)/com.comedia.standup-bot` | `powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Stop` |
| Remove                | `systemctl --user disable --now standup-bot` | the line above, then `rm ~/Library/LaunchAgents/com.comedia.standup-bot.plist` | `... install-windows.ps1 -Uninstall` |

**Updating:** `git pull` (or download the ZIP again), then run the installer once more.

**Post today's form again** (for example after changing the channel): stop the bot, delete the bot's message in Discord, then start it.
The bot only posts a message if it can't find it in the channel.

---

## Several people running it
Any number of people can run the bot. Before posting, it looks in the Discord channel, so each form link and summary appears once, whoever's computer is on first. If two copies post at the same second, the extra one deletes itself.

Everyone must use:
- the **same `.env`** (same bot token, channels and links). Share it privately.
- the **same time zone**: either live in the same one, or set the same `TZ=` in `.env`.

## Settings (`.env`)
| Setting | Needed | What it does |
|---|---|---|
| `DISCORD_TOKEN` | yes | the bot's token |
| `FORM_CHANNEL_ID` | yes | where the daily form link goes |
| `SUMMARY_CHANNEL_ID` | no | where the summaries go (default: the form channel) |
| `FORM_URL` | yes | the form link |
| `SHEET_CSV_URL` | yes | the published CSV link of the responses sheet |
| `SKIP_DAYS` | no | days off, e.g. `sat,sun` or `fri,sat` |
| `TZ` | no | time zone, e.g. `Asia/Dubai` (default: the computer's) |
| `DATE_ORDER` | no | `DMY` if your sheet shows dates as day/month/year |

## How it decides what to post
- **Summaries** are posted for each day that had a form. A day with no answers says "Nobody filled in the form".
- If someone answers twice in a day, **their latest answer** is used.
- A blocker of "none", "no", "n/a", "-" or an empty answer counts as **no blocker**.
- Just after midnight it **waits 10 minutes** before posting, because Google takes a few minutes to publish the latest answers.
- If something fails (no internet, Discord down), it logs why and tries again every 10 minutes. A problem in `.env` stops it with a clear message instead of retrying forever.

## Troubleshooting
- **`nvm: command not found` (zsh):** run
  `printf 'export NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n' >> ~/.zshrc && source ~/.zshrc`
- **"missing these permissions":** in Discord, open Server Settings → Roles → the bot's role, and turn on View Channel, Send Messages and Read Message History. Also check the channel's own permission overrides.
- **"Discord rejected DISCORD_TOKEN":** reset the token in the Developer Portal and paste the new one in `.env`.
- **"returned a web page, not CSV":** the sheet isn't published as CSV. Redo step 3.4.
- **Wrong day in summaries:** check the computer's time zone, or set `TZ=`. If your sheet shows day/month/year dates, set `DATE_ORDER=DMY`.
- **Linux: bot stops when you log out:** your system doesn't allow start-before-login (the installer told you). It runs while you're logged in.
- **Script error in Google (`setRequireLogin` / "not supported"):** use the latest `create-form.gs`.

## For developers
```bash
npm ci
npm test       # unit tests + simulated multi-computer runs against a fake Discord
npm run check  # validate .env without connecting
```
