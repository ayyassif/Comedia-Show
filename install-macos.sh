#!/bin/bash
# Installs (or updates) the standup bot as a background service on macOS (a LaunchAgent).
# No sudo needed. It starts when you log in and restarts if it stops.
# Run it again any time: after editing .env or after `git pull`.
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

# 2. packages
echo "Installing packages..."
npm ci --omit=dev --no-fund --no-audit --loglevel=error

# 3. settings
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  echo
  echo "Created .env. Open it (open -e .env), fill in your token, channel ID and the two links"
  echo "(see README.md), then run this script again:  bash install-macos.sh"
  exit 0
fi
chmod 600 .env
"$NODE" bot.js --check || { echo; echo "Fix .env, then run this script again."; exit 1; }

# 4. LaunchAgent. Exit code 78 (a problem in .env) becomes a clean exit, so launchd
#    doesn't keep restarting it; any other stop is restarted after 30 seconds.
mkdir -p "$HOME/Library/LaunchAgents"
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string><string>-c</string>
    <string>"\$0" bot.js; code=\$?; [ \$code -eq 78 ] &amp;&amp; exit 0; exit \$code</string>
    <string>$(xml "$NODE")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$DIR")</string>
  <key>EnvironmentVariables</key><dict><key>NODE_ENV</key><string>production</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(xml "$DIR")/bot.log</string>
  <key>StandardErrorPath</key><string>$(xml "$DIR")/bot.log</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null

# keep the log from growing forever
if [ -f bot.log ] && [ "$(wc -c < bot.log)" -gt 5000000 ]; then mv -f bot.log bot.log.old; fi

# (re)start it
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

sleep 5
echo
if launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  echo "The bot is running and will start by itself whenever you log in."
else
  echo "The bot did not start. Its last messages:"
fi
tail -n 8 bot.log 2>/dev/null || true
echo
echo "  Watch it:     tail -f \"$DIR/bot.log\""
echo "  Restart it:   bash install-macos.sh"
echo "  Remove it:    launchctl bootout gui/\$(id -u)/$LABEL && rm \"$PLIST\""
