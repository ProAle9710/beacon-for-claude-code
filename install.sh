#!/bin/sh
# Beacon for Claude Code: installs the GNOME extension, the Claude Code hook and the test tool
# for the current user. Idempotent. Usage: ./install.sh [--with-rule]
#   --with-rule  also append the "▸ status line" rule to ~/.claude/CLAUDE.md
set -e
cd "$(dirname "$0")"
UUID=beacon@proale9710.github.io
APP_ID=io.github.proale9710.Beacon
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"

command -v gjs >/dev/null || { echo "gjs is required (it ships with GNOME Shell)"; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required (for the hook)"; exit 1; }
gjs -c "imports.gi.versions.Vte = '3.91'; imports.gi.versions.Adw = '1'; imports.gi.Vte; imports.gi.Adw" 2>/dev/null ||
  echo "  WARNING: VTE for GTK4 or libadwaita is missing; the drop-down terminal will not open.
  Fedora: sudo dnf install vte291-gtk4 libadwaita   Debian/Ubuntu: sudo apt install gir1.2-vte-3.91 gir1.2-adw-1   Arch: sudo pacman -S vte4 libadwaita"
command -v claude >/dev/null || [ -x "$HOME/.local/bin/claude" ] ||
  echo "  WARNING: Claude Code is not installed: https://docs.claude.com/en/docs/claude-code"

for f in extension/*; do install -Dm644 "$f" "$EXT_DIR/$(basename "$f")"; done
install -Dm644 "data/$APP_ID.svg" "$DATA/icons/hicolor/scalable/apps/$APP_ID.svg"
mkdir -p "$DATA/applications"
sed "s|@EXT_DIR@|$EXT_DIR|" "data/$APP_ID.desktop.in" > "$DATA/applications/$APP_ID.desktop"
install -Dm755 hook/beacon-status.py "$HOME/.claude/hooks/beacon-status.py"
install -Dm755 hook/beacon-test "$HOME/.local/bin/beacon-test"
install -dm700 "$HOME/.cache/beacon" "$HOME/.cache/beacon/sessions"

# Register the hook in ~/.claude/settings.json for every event it needs (keeps everything else).
python3 - "$HOME/.claude/settings.json" "$HOME/.claude/hooks/beacon-status.py" <<'EOF'
import json, os, shutil, sys
path, cmd = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(path))
    shutil.copy2(path, path + '.bak-beacon')
except FileNotFoundError:
    d = {}
hooks = d.setdefault('hooks', {})
for ev in ('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
           'Notification', 'Stop', 'SubagentStop', 'PreCompact'):
    arr = hooks.setdefault(ev, [])
    if any(h.get('command', '').endswith('beacon-status.py') for m in arr for h in m.get('hooks', [])):
        continue
    entry = {'hooks': [{'type': 'command', 'command': cmd, 'timeout': 5}]}
    if ev in ('PreToolUse', 'PostToolUse', 'Notification'):
        entry = {'matcher': '*', **entry}
    arr.append(entry)
os.makedirs(os.path.dirname(path), exist_ok=True)
tmp = path + '.tmp'
json.dump(d, open(tmp, 'w'), indent=2, ensure_ascii=False)
os.replace(tmp, path)
print('  hook registered in', path)
EOF

if [ "$1" = "--with-rule" ]; then
  touch "$HOME/.claude/CLAUDE.md"
  if ! grep -q '^## Status line for the top bar (Beacon)' "$HOME/.claude/CLAUDE.md"; then
    printf '\n' >> "$HOME/.claude/CLAUDE.md"
    cat hook/CLAUDE-snippet.md >> "$HOME/.claude/CLAUDE.md"
    echo "  ▸ rule added to ~/.claude/CLAUDE.md"
  fi
fi

"$HOME/.local/bin/beacon-test" hook >/dev/null && echo "  hook tests OK" || echo "  WARNING: hook tests fail (run: beacon-test hook)"
echo "Done. Log out and back in, then run: gnome-extensions enable $UUID"
