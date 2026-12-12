# Daily standup bot (Discord + Google Forms)

Your team answers a Google Form every day:

1. What did you do today?
2. What are you planning to do tomorrow?
3. What blockers have you got?

The bot runs on **your own computer** (free, no hosting). Every time you turn the computer on, it:

- posts **yesterday's answers** in your Discord channel, with blockers called out at the top, and saves a copy in `standups/YYYY-MM-DD.md`
- posts **today's form link** in the channel

If the computer was off for a few days, it catches up on every missed day (up to 7) when it starts. If you restart it on the same day, nothing gets posted twice. If it stays on past midnight, it does the next day's run on its own.

No passwords or sign-in: anyone with the form link can answer and types their name.

---

## Setup (about 15 minutes, once)

### 1. Install Node.js 22+
Use https://nodejs.org or your package manager. Check with `node -v`.

### 2. Create the Google Form
1. Go to https://script.google.com → **New project**, delete what's there, paste everything from `create-form.gs`, and click 💾 Save.
2. Click **Run**, then allow access when Google asks.
3. Open the **Execution log**. It shows `FORM_URL=...` (your form link) and the link to the responses sheet.

(Prefer to make the form by hand? Fine. Keep the questions containing the words *name*, *today*, *tomorrow*, and *blockers*, link it to a Sheet, and set the Sheet's File → Settings → Locale to **United States**.)

### 3. Let the bot read the answers
Open the responses sheet → **File → Share → Publish to web** → choose the **Form Responses 1** sheet and **Comma-separated values (.csv)** → **Publish**. Copy the link it shows. That's your `SHEET_CSV_URL`.

> Anyone who has this CSV link can read the answers. It's a long random link, so only share it with the bot.

### 4. Create the Discord bot
1. Go to https://discord.com/developers/applications → **New Application** → name it "Standup".
2. **Bot** tab → **Reset Token** → copy the token. That's your `DISCORD_TOKEN`. Keep it secret.
3. **OAuth2 → URL Generator**: tick **bot**, then the permissions **View Channels**, **Send Messages** and **Read Message History**. Open the link at the bottom and add the bot to your server.
4. In Discord, go to **Settings → Advanced → Developer Mode** (turn it on). Then right-click your standup channel → **Copy Channel ID**. That's your `FORM_CHANNEL_ID`.

### 5. Install and start it
In a terminal inside this folder:

    bash install-linux.sh

The first time, it installs packages and creates `.env`. Open `.env`, paste in the four values, and run the script again:
- `SUMMARY_CHANNEL_ID`: optional, posts the summaries in a different channel.
- `SKIP_WEEKENDS=1`: optional, no form or summary on weekends.

The second run sets the bot to start whenever the computer starts (a systemd user service) and starts it right away. Today's form link should appear in your channel within a few seconds.

Useful commands:

    journalctl --user -u standup-bot -f        # see what it's doing
    systemctl --user restart standup-bot       # restart after changing .env
    systemctl --user disable --now standup-bot # turn it off for good

If you move this folder, run `bash install-linux.sh` again.

---

## Several people running it
Any number of people can run the bot at the same time. The bot checks the Discord channel before posting, so each form link and summary appears once, whoever's computer is on first. If two copies post at the same moment, the extra one deletes itself within a few seconds.

For this to work, everyone must:
- use the **same `.env`** (same bot token, channels and links). Share it privately, because it contains the bot token.
- be in the **same time zone**, or set the same `TZ=` line in `.env` (for example `TZ=Asia/Dubai`).

## Good to know
- Times use your computer's clock and time zone.
- If someone fills in the form twice in a day, only their latest answer is used.
- A blocker of "none", "no", "n/a" or an empty answer counts as no blocker.
- Something wrong? Run `journalctl --user -u standup-bot -f` to see its messages.
- If the sheet couldn't be read (for example, no internet yet), the bot tries again every 10 minutes.
