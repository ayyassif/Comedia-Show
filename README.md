# Comedia Show: daily standup bot

Your team answers a short Google Form every day:

1. What did you do today?
2. What are you planning to do tomorrow?
3. What blockers have you got?

A Discord bot running on your own computer (free, no hosting) then:

- posts **today's form link** in your channel every day
- posts **yesterday's answers** (anyone blocked listed at the top) and saves a copy in `standups/YYYY-MM-DD.md`

It works on **Linux, macOS and Windows**, with no admin rights needed, and it is light. It doesn't stay running.
Your system starts it when the computer starts and at 00:10 each night. It does the day's work in about 2 seconds,
then exits. Between runs it uses no memory and no CPU. If the computer was asleep at 00:10, it runs as soon as it wakes up.
If the computer was off for a few days, it catches up on the days it missed (up to 7). It has no dependencies, only Node.js.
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
- The **first** run creates `.env`. Fill in the values (`.env.example` explains each one), or paste in the shared `.env` your team uses.
- The **second** run checks everything (the token, both channels and the sheet), does today's work, and sets up the schedule.

| System  | Run this |
|---------|----------|
| Linux   | `bash install-linux.sh` |
| macOS   | `bash install-macos.sh` (in Terminal, inside the folder) |
| Windows | double-click `install-windows.cmd` |

Within a few seconds, today's form link appears in your channel.

---

## Everyday use

|                     | Linux | macOS | Windows |
|---------------------|-------|-------|---------|
| See its messages    | `journalctl --user -u standup-bot` | `tail bot.log` | open `bot.log` |
| Run it now          | `systemctl --user start standup-bot` | `launchctl kickstart gui/$(id -u)/com.comedia.standup-bot` | Task Scheduler → Standup bot → Run |
| When it runs next   | `systemctl --user list-timers standup-bot.timer` | at login and 00:10 | Task Scheduler → Standup bot |
| Remove              | `systemctl --user disable --now standup-bot.timer` | `launchctl bootout gui/$(id -u)/com.comedia.standup-bot` | `powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall` |

**After editing `.env`:** nothing to restart. The next run reads it. To test it right away, run `node bot.js --check`.

**Updating:** `git pull` (or download the ZIP again), then run the installer once more.

**Post today's form again** (for example after changing the channel): delete the bot's message in Discord, then use "Run it now".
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
- The nightly run is at **00:10**, not midnight, because Google takes a few minutes to publish the latest answers.
- If something fails (for example, no internet yet right after startup), it tries again every 10 minutes for up to 2 hours, then waits for the next run. A problem in `.env`, the token or permissions stops it right away with a clear message.

## How much it uses
Measured: one run takes about 2 seconds and 0.2 seconds of CPU, with up to about 70 MB of memory while it runs. Then the program exits, so it uses nothing until the next run.
The previous version stayed connected to Discord all day and held about 70–100 MB the whole time.

On Windows, if your account isn't allowed to use Task Scheduler, the installer starts the bot from the Startup folder instead. In that mode it stays asleep between runs (no CPU, about 40 MB).

## Troubleshooting
- **`nvm: command not found` (zsh):** run
  `printf 'export NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n' >> ~/.zshrc && source ~/.zshrc`
- **"missing a permission" / "can't see channel":** in Discord, open Server Settings → Roles → the bot's role, and turn on View Channel, Send Messages and Read Message History. Also check the channel's own permission overrides.
- **"Discord rejected DISCORD_TOKEN":** reset the token in the Developer Portal and paste the new one in `.env`.
- **"returned a web page, not CSV":** the sheet isn't published as CSV. Redo step 3.4.
- **Wrong day in summaries:** check the computer's time zone, or set `TZ=`. If your sheet shows day/month/year dates, set `DATE_ORDER=DMY`.
- **Linux: nothing posted while you're logged out:** your system doesn't allow start-before-login (the installer told you). The bot runs and catches up when you log in.
- **Without a scheduler** (for example, a Linux system without systemd): run `node bot.js --stay` at startup however your system allows. It posts, then sleeps without using CPU until 00:10.
- **Script error in Google (`setRequireLogin` / "not supported"):** use the latest `create-form.gs`.

## For developers
```bash
npm test       # unit tests + simulated multi-computer runs against a fake Discord web server
npm run check  # check .env, the token, the channels and the sheet
```
