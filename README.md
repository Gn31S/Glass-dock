# Glass Dock

A macOS-style glass dock for **GNOME Shell 51**. It replaces the dash with a dock
that stays on your desktop.

This project is not affiliated with or endorsed by Apple.

## Features

- Translucent glass dock that follows the light or dark style
- Icon magnification, name labels and launch animation
- Position at the bottom, top, left or right of the screen
- Hide never, always, or only when a window covers the dock
- Click the active app to minimize it into its icon
- Pinned, running and (optionally) recent applications
- Indicator dots for open applications
- Right-click menu: open windows, new window, pin or unpin, quit
- Apps button (start or end of the dock) and Trash

## Requirements

- GNOME Shell 51
- `unzip` and `glib-compile-schemas` for manual installation

## Installation

Download or clone this repository, open a terminal in its folder (the one that
contains `metadata.json`) and run:

```bash
DIR=~/.local/share/gnome-shell/extensions/macdock@gnel.local
mkdir -p "$DIR"
cp -r metadata.json extension.js prefs.js stylesheet.css schemas "$DIR"
glib-compile-schemas "$DIR/schemas"
```

Log out and log back in, then enable the extension:

```bash
gnome-extensions enable macdock@gnel.local
```

Turn off other dock extensions, such as Dash to Dock, to avoid conflicts.

## Settings

```bash
gnome-extensions prefs macdock@gnel.local
```

| Setting | Default |
|---|---|
| Position on screen | Bottom |
| Size | 52 |
| Magnification | On |
| Magnification amount | 1.6 |
| Automatically hide | When a window covers it |
| Click the active app to minimize | On |
| Double-click a title bar to | Your current GNOME setting |
| Animate opening applications | On |
| Show indicators for open applications | On |
| Show recent applications | Off |
| Glass opacity | 0.35 |
| Background blur | Off |
| Apps button position | End of dock |
| Show Trash | On |

"Double-click a title bar to" changes a system-wide GNOME setting.

## Known limitations

- The dock appears on the primary monitor only
- No drag-and-drop reordering (use Pin and Unpin)
- No Genie effect, window thumbnails or folder stacks
- The glass does not refract, and blurred areas have square corners
- A side or top dock may overlap items in the Activities overview

## Troubleshooting

Check the state of the extension:

```bash
gnome-extensions info macdock@gnel.local
```

Read its error messages:

```bash
journalctl -b --no-pager | grep -i -A20 macdock
```

A missing `gschemas.compiled` error means the `glib-compile-schemas` step above
was not run.

## Uninstall

```bash
gnome-extensions disable macdock@gnel.local
rm -rf ~/.local/share/gnome-shell/extensions/macdock@gnel.local
```
