#!/usr/bin/env bash
# Sets the standup bot up to start automatically on this Linux machine.
# Run from anywhere:  bash install-linux.sh
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

command -v node >/dev/null || { echo "Node.js is not installed. Install Node 22+ (https://nodejs.org or your package manager) and run this again."; exit 1; }
MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 22 ] || { echo "Node $MAJOR found; version 22 or newer is needed."; exit 1; }

echo "Installing packages..."
npm install --omit=dev --no-fund --no-audit

if [ ! -f .env ]; then
  cp .env.example .env
  echo
  echo "Created .env. Fill in your token, channel ID and the two links (see README.md), then run this script again."
  exit 0
fi
if grep -q 'paste-your-bot-token-here' .env; then
  echo ".env still has the example values. Fill it in (see README.md), then run this script again."; exit 1
fi

UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/standup-bot.service" <<EOF
[Unit]
Description=Daily standup Discord bot
After=network-online.target

[Service]
WorkingDirectory=$DIR
ExecStart=$(command -v node) $DIR/bot.js
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now standup-bot
# start at boot, even before you log in
loginctl enable-linger "$(id -un)" 2>/dev/null || echo "(Could not enable start-before-login; the bot will start when you log in.)"

sleep 3
echo
systemctl --user --no-pager status standup-bot | head -n 5 || true
echo
echo "Done. The bot now starts whenever this computer starts."
echo "  See its messages:  journalctl --user -u standup-bot -f"
echo "  Restart it:        systemctl --user restart standup-bot"
echo "  Stop it for good:  systemctl --user disable --now standup-bot"
