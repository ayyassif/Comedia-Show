#!/usr/bin/env bash
# Installs (or updates) the standup bot on Linux. No sudo needed.
# The bot does not stay running: a systemd timer starts it when the computer starts and at
# 00:10 every night (or right after waking up if it was asleep). Each run takes ~2 seconds.
# Run this again any time: after editing .env or after `git pull`.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
NAME=standup-bot

# 1. Node.js 22+
if ! command -v node >/dev/null; then
  echo "Node.js is not installed. Install Node 22+ (see README.md: nvm works without sudo), then run this again."; exit 1
fi
NODE="$(command -v node)"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 22 ]; then
  echo "Node $("$NODE" -v) found at $NODE, but version 22 or newer is needed (see README.md)."; exit 1
fi

# 2. settings
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  echo "Created .env. Open it, fill in your token, channel ID and the two links (see README.md),"
  echo "then run this script again:  bash install-linux.sh"
  exit 0
fi
chmod 600 .env   # it holds the bot token: only you may read it
echo "Checking .env, the token, the channels and the sheet..."
"$NODE" bot.js --check || { echo; echo "Fix the problem above, then run this script again."; exit 1; }

# 3. systemd user service + timer
if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "systemd user services are not available here. See 'Without a scheduler' in README.md."; exit 1
fi
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"

# older versions ran all day as a service: switch that off first
if systemctl --user is-enabled "$NAME.service" >/dev/null 2>&1; then
  systemctl --user disable --now "$NAME.service" >/dev/null 2>&1 || true
fi

cat > "$UNIT_DIR/$NAME.service" <<UNIT
[Unit]
Description=Daily standup Discord bot (one run)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$DIR
ExecStart=$NODE $DIR/bot.js
Environment=NODE_ENV=production
# runs at low priority; it only takes a couple of seconds
Nice=10
UNIT

cat > "$UNIT_DIR/$NAME.timer" <<UNIT
[Unit]
Description=Run the daily standup bot at startup and every night

[Timer]
# shortly after the computer starts (or you log in)
OnStartupSec=1min
# every night at 00:10; if the computer was off or asleep then, as soon as it's back
OnCalendar=*-*-* 00:10:00
Persistent=true
AccuracySec=1min

[Install]
WantedBy=timers.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now "$NAME.timer" >/dev/null 2>&1
systemctl --user start --no-block "$NAME.service"   # do today's work right now

# 4. start at boot even before you log in (allowed for normal users on most systems)
if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo no)" != "yes" ]; then
  loginctl enable-linger --no-ask-password "$(id -un)" 2>/dev/null \
    || echo "Note: this computer doesn't allow start-before-login, so the bot runs once you log in."
fi

sleep 8
echo
journalctl --user -u "$NAME.service" -n 5 --no-pager -o cat 2>/dev/null || true
echo
echo "Installed. The bot runs at startup and at 00:10 each night, then exits (it uses nothing in between)."
echo "  Its messages:  journalctl --user -u $NAME"
echo "  Next run:      systemctl --user list-timers $NAME.timer"
echo "  Run it now:    systemctl --user start $NAME"
echo "  Remove it:     systemctl --user disable --now $NAME.timer"
