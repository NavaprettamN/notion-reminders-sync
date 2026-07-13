#!/bin/bash
# Installs the sync as a launchd agent that runs every 10 minutes.
#
# The helper binary must already be built and its Reminders permission granted
# (`npm run build:helper && npm run setup`) — launchd cannot answer a privacy prompt,
# so a background run that has never been granted access just fails silently forever.
set -euo pipefail

PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.navaprettam.notion-reminders-sync"
TARGET="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node)"

if [[ -z "$NODE" ]]; then
  echo "node not found on PATH" >&2
  exit 1
fi

# launchd runs with a minimal PATH and no shell profile, so the absolute node path is
# baked into the plist rather than resolved at run time.
mkdir -p "$HOME/Library/LaunchAgents"
sed -e "s|__NODE__|$NODE|g" \
    -e "s|__PROJECT__|$PROJECT|g" \
    -e "s|__HOME__|$HOME|g" \
    "$PROJECT/launchd/$LABEL.plist" > "$TARGET"

# bootout first so re-running this script reloads cleanly instead of erroring.
launchctl bootout "gui/$UID/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID" "$TARGET"

echo "Installed $TARGET"
echo "Runs every 10 minutes, starting now."
echo
echo "  status:    launchctl print gui/$UID/$LABEL | head -20"
echo "  run now:   launchctl kickstart -k gui/$UID/$LABEL"
echo "  logs:      tail -f ~/Library/Logs/notion-reminders-sync.log"
echo "  uninstall: launchctl bootout gui/$UID/$LABEL && rm $TARGET"
