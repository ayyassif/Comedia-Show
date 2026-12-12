#!/usr/bin/env bash
# Installs (or updates) the standup bot as a service that starts with this computer.
# No sudo needed. Run it again any time: after editing .env or after `git pull`.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
SERVICE=standup-bot

# 1. Node.js 22+
if ! command -v node >/dev/null; then
  echo "Node.js is not installed. Install Node 22+ (see README.md: nvm works without sudo), then run this again."; exit 1
fi
NODE="$(command -v node)"
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 22 ]; then
  echo "Node $("$NODE" -v) found at $NODE, but version 22 or newer is needed (see README.md)."; exit 1
fi

# 2. packages (exact versions from package-lock.json)
echo "Installing packages..."
npm ci --omit=dev --no-fund --no-audit --loglevel=error

# 3. settings
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  echo
  echo "Created .env. Open it, fill in your token, channel ID and the two links (see README.md),"
  echo "then run this script again:  bash install-linux.sh"
  exit 0
fi
chmod 600 .env   # it holds the bot token: only you may read it
"$NODE" bot.js --check || { echo; echo "Fix .env, then run this script again."; exit 1; }

# 4. service (systemd user service: no sudo)
if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "systemd user services are not available here. See 'Without systemd' in README.md."; exit 1
fi
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/$SERVICE.service" <<UNIT
[Unit]
Description=Daily standup Discord bot
Wants=network-online.target
After=network-online.target

[Service]
WorkingDirectory=$DIR
ExecStart=$NODE $DIR/bot.js
Environment=NODE_ENV=production
Restart=always
RestartSec=30
# exit code 78 = a problem in .env: don't retry until it is fixed
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable "$SERVICE" >/dev/null 2>&1
systemctl --user restart "$SERVICE"

# 5. start at boot even before you log in (allowed for normal users on most systems)
if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo no)" != "yes" ]; then
  loginctl enable-linger --no-ask-password "$(id -un)" 2>/dev/null \
    || echo "Note: this computer doesn't allow start-before-login, so the bot starts when you log in."
fi

sleep 5
echo
if systemctl --user is-active --quiet "$SERVICE"; then
  echo "The bot is running and will start by itself whenever this computer starts."
else
  echo "The bot did not start. Its last messages:"
fi
journalctl --user -u "$SERVICE" -n 8 --no-pager -o cat 2>/dev/null || true
echo
echo "  Watch it:     journalctl --user -u $SERVICE -f"
echo "  Restart it:   systemctl --user restart $SERVICE"
echo "  Remove it:    systemctl --user disable --now $SERVICE"
