#!/bin/bash
# Installs (or updates) the standup bot on macOS. No sudo needed.
# The bot does not stay running: launchd starts it when you log in and at 00:10 every night
# (or right after the Mac wakes up if it was asleep). Each run takes ~2 seconds.
# Run this again any time: after editing .env or after `git pull`.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
LABEL=com.comedia.standup-bot
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# 1. Node.js 22+
if ! command -v node >/dev/null; then
  echo "Node.js is not installed. Install Node 22+ from https://nodejs.org (or nvm, see README.md), then run this again."; exit 1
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
  echo "Created .env. Open it (open -e .env), fill in your token, channel ID and the two links"
  echo "(see README.md), then run this script again:  bash install-macos.sh"
  exit 0
fi
chmod 600 .env
echo "Checking .env, the token, the channels and the sheet..."
"$NODE" bot.js --check || { echo; echo "Fix the problem above, then run this script again."; exit 1; }

# 3. LaunchAgent: at login + every night at 00:10 (launchd runs a missed time after wake-up)
mkdir -p "$HOME/Library/LaunchAgents"
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$(xml "$NODE")</string><string>$(xml "$DIR")/bot.js</string></array>
  <key>WorkingDirectory</key><string>$(xml "$DIR")</string>
  <key>EnvironmentVariables</key><dict><key>NODE_ENV</key><string>production</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>0</integer><key>Minute</key><integer>10</integer></dict>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>$(xml "$DIR")/bot.log</string>
  <key>StandardErrorPath</key><string>$(xml "$DIR")/bot.log</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null

# keep the log from growing forever
if [ -f bot.log ] && [ "$(wc -c < bot.log)" -gt 2000000 ]; then mv -f bot.log bot.log.old; fi

# (re)load it; RunAtLoad does today's work right now
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

sleep 8
echo
tail -n 5 bot.log 2>/dev/null || true
echo
echo "Installed. The bot runs when you log in and at 00:10 each night, then exits (it uses nothing in between)."
echo "  Its messages:  tail \"$DIR/bot.log\""
echo "  Run it now:    launchctl kickstart gui/\$(id -u)/$LABEL"
echo "  Remove it:     launchctl bootout gui/\$(id -u)/$LABEL && rm \"$PLIST\""
