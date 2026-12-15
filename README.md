<p align="center"><img src="data/io.github.proale9710.Beacon.svg" width="96" alt=""></p>

# Beacon for Claude Code

**«Sobre todo eficiente»** — above all, efficient.

A GNOME Shell extension that puts every [Claude Code](https://docs.claude.com/en/docs/claude-code) session in your top bar, plus a drop-down tabbed terminal to run them in.

- **Live status per session**: spinner while it works, the current action (`Bash: npm test`, `Edit: app.js`…), a progress bar, **⚠** when it needs you and **✓** when it is done.
- **Click a session to jump to it**: its tab in the drop-down terminal, or the window it runs in (another terminal, VS Code, Claude Desktop…).
- **Drop-down terminal** (GTK4 + VTE) that slides under the bar, with tabs. When a session finishes or asks for permission it opens on that tab, but only after you stop typing, so it never steals your keystrokes.
- **Event-driven**: hooks + inotify, no polling. The only timer is the spinner, and only while something is working.

> Not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.

## Requirements

- GNOME Shell 51 (Wayland or X11). Older versions are untested.
- Claude Code (`claude` in your `PATH` or `~/.local/bin`).
- `gjs`, `python3`, VTE for GTK4 and libadwaita:
  - Fedora: `sudo dnf install vte291-gtk4 libadwaita`
  - Debian/Ubuntu: `sudo apt install gir1.2-vte-3.91 gir1.2-adw-1`
  - Arch: `sudo pacman -S vte4 libadwaita`

## Install

```sh
git clone https://github.com/ProAle9710/beacon-for-claude-code
cd beacon-for-claude-code
./install.sh              # or ./install.sh --with-rule (see below)
```

Then log out and back in (GNOME on Wayland only loads new extensions at login) and run:

```sh
gnome-extensions enable beacon@proale9710.github.io
```

`install.sh` is idempotent and only touches your user account:

| What | Where |
|---|---|
| Extension | `~/.local/share/gnome-shell/extensions/beacon@proale9710.github.io/` |
| Hook (9 events, `timeout: 5`) | `~/.claude/hooks/beacon-status.py`, registered in `~/.claude/settings.json` (backup in `settings.json.bak-beacon`) |
| Test tool | `~/.local/bin/beacon-test` |
| Session state | `~/.cache/beacon/` (mode 0700: it contains your prompts) |

Uninstall with `./uninstall.sh`.

### The `▸` status line (optional)

By default the bar shows the first line of Claude's last message. For a short, useful status, and a progress bar, have Claude end each reply with a line like `▸ [2/5] Running tests`. `./install.sh --with-rule` appends [that instruction](hook/CLAUDE-snippet.md) to `~/.claude/CLAUDE.md`. `uninstall.sh` removes it again.

## Usage

- **Left click** on a session: show it (tab in the drop-down, or its own window). Left click on the icon: show/hide the drop-down.
- **Right click**: session list, new session, continue the last conversation.
- In the drop-down: `Ctrl+Shift+T` new tab, `Ctrl+Shift+W` close tab, `Ctrl+PageUp/PageDown` switch tabs, `Ctrl+Shift+C/V` copy/paste. `Ctrl+Z` is disabled there, because there is no shell to resume a suspended Claude.
- Closing the window only hides it: sessions keep running.

## Testing

```sh
beacon-test hook        # hook test suite in a throwaway HOME (does not touch your bar)
beacon-test demo        # ~1 min of fake sessions animating in the bar
beacon-test set working "Refactoring" --progress 2/5
beacon-test clean       # remove fake sessions
```

Logs: `journalctl --user -b | grep -i beacon`.

## How it works

1. `beacon-status.py` runs on Claude Code hook events and writes `~/.cache/beacon/sessions/<session>.json` (state, current action, `▸` text, progress, the `claude` process PID).
2. The extension watches that folder with inotify and redraws the bar. Sessions whose `claude` process died are pruned.
3. `app.js` is a separate GJS process (GTK4 never runs inside GNOME Shell). It owns the terminal tabs and talks to the extension over D-Bus (`io.github.proale9710.Beacon`).

## License

MIT
