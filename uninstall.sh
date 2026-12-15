#!/bin/sh
# Removes everything install.sh added (extension, hook, test tool, cache, ▸ rule).
set -e
UUID=beacon@proale9710.github.io
APP_ID=io.github.proale9710.Beacon
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"

gnome-extensions disable "$UUID" 2>/dev/null || true
rm -rf "$DATA/gnome-shell/extensions/$UUID" "$HOME/.cache/beacon"
rm -f "$DATA/applications/$APP_ID.desktop" "$DATA/icons/hicolor/scalable/apps/$APP_ID.svg" \
      "$HOME/.claude/hooks/beacon-status.py" "$HOME/.local/bin/beacon-test"

python3 - "$HOME/.claude/settings.json" "$HOME/.claude/CLAUDE.md" <<'EOF'
import json, os, re, sys
path, rules = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(path))
except FileNotFoundError:
    d = None
if d:
    hooks = d.get('hooks', {})
    for ev in list(hooks):
        kept = []
        for m in hooks[ev]:
            m['hooks'] = [h for h in m.get('hooks', []) if not h.get('command', '').endswith('beacon-status.py')]
            if m['hooks']:
                kept.append(m)
        if kept:
            hooks[ev] = kept
        else:
            del hooks[ev]
    tmp = path + '.tmp'
    json.dump(d, open(tmp, 'w'), indent=2, ensure_ascii=False)
    os.replace(tmp, path)
    print('  hook removed from', path)
try:
    s = open(rules).read()
except FileNotFoundError:
    s = None
if s:
    new = re.sub(r'\n?## Status line for the top bar \(Beacon\)\n(?:- .*\n|The GNOME .*\n)*', '', s)
    if new != s:
        open(rules, 'w').write(new)
        print('  ▸ rule removed from', rules)
EOF
echo "Beacon removed. Log out to unload the extension from GNOME Shell."
