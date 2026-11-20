# Banana Top Bar

A GNOME Shell 48 extension that turns the top bar into something close to the
macOS menu bar: it follows the app in front of you.

**Status: beta.** Expect rough edges.

## Features

- **System menu** in place of Activities: About this computer, Settings, Recent Items, Force Quit, Suspend, Restart, Shut Down, Lock and Log Out.
- **Global app menus** for apps that export them (GTK apps with a menu bar, GTK3 apps with `appmenu-gtk3-module`, Qt apps on XWayland, Electron and Chromium, LibreOffice, JetBrains IDEs).
- **App menu, Window menu and Help menu with search** for every app, including the ones without exported menus.
- **Keyboard:** `Ctrl+F2` focuses the bar (a shortcut to open the first menu can be set in the preferences), `Shift+Super+/` searches the menus.
- **Theme colors:** the bar takes its background, text, icons, pressed buttons, height and font from the GNOME theme. Optionally the bar can be transparent, with light or dark text chosen for the wallpaper. It can also take the color of a maximized window's header bar.
- **Auto-hide:** never, in full screen, on the desktop or always, revealed at the top edge.
- **A bar on every monitor**, dimmed on monitors without the focused window.
- **Status area:** app status icons, reorder with `Alt`+drag, hide items with `Alt`+right click, separate battery, Wi-Fi, sound and Bluetooth icons, Do Not Disturb, Now Playing, privacy indicators, search button and the clock on the right.

## What it does not do

- No menus for apps that export none (libadwaita apps, Firefox). They still get the app, Window and Help menus.
- No Services menu, Siri, Option-key alternate items or notch handling.

## Install from source

```bash
git clone https://github.com/vidalwannabe/banana-top-bar.git ~/.local/share/gnome-shell/extensions/banana-top-bar@vidalwannabe.github.io
```

```bash
glib-compile-schemas ~/.local/share/gnome-shell/extensions/banana-top-bar@vidalwannabe.github.io/schemas
```

Log out and back in, then enable it:

```bash
gnome-extensions enable banana-top-bar@vidalwannabe.github.io
```

## More app menus

GTK3 apps export their menus with the `appmenu-gtk3-module` package:

```bash
sudo apt install appmenu-gtk3-module
```

## Development

- `scripts/check.sh` checks syntax and the schema.
- `scripts/smoke-test.sh` runs the extension in a headless GNOME Shell.
- See [ARCHITECTURE.md](ARCHITECTURE.md).

## License

GPL-3.0-or-later. See [COPYING](COPYING).
