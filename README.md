# Banana Top Bar

A GNOME Shell 48 extension that turns the top bar into something close to the
macOS menu bar: it follows the app in front of you.

**Status: beta.** Expect rough edges.

## Features

- **System menu** in place of Activities: About this computer, Settings, Recent Items, Force Quit, Suspend, Restart, Shut Down, Lock and Log Out.
- **Global app menus** for apps that export them (GTK apps with a menu bar, GTK 3 apps on X11 with `appmenu-gtk3-module`, Qt and KDE apps, Electron and Chromium on XWayland, LibreOffice, JetBrains IDEs, Firefox with its global menu turned on, Flatpak apps that publish a menu without registering it).
- **Options menu** with the hamburger menu of GTK apps (GTK 3 and 4, Flatpak included), read from the app's own files. Items run through the app's D-Bus actions, else its keyboard shortcut, else its accessibility interface (AT-SPI). GTK 3 menu bars drawn inside the window (virt-manager) show as the app's menus.
- **App menu, Window menu and Help menu with search** for every app, including the ones without exported menus.
- **Keyboard:** `Ctrl+F2` focuses the bar (a shortcut to open the first menu can be set in the preferences), `Shift+Super+/` searches the menus.
- **Theme colors:** the bar takes its background, text, icons, pressed buttons, height and font from the GNOME theme. Optionally the bar can be transparent, with light or dark text chosen for the wallpaper. It can also take the color of a maximized window's header bar.
- **Auto-hide:** never, in full screen, on the desktop or always, revealed at the top edge.
- **A bar on every monitor**, dimmed on monitors without the focused window.
- **Status area:** app status icons, reorder with `Alt`+drag, hide items with `Alt`+right click, separate battery, Wi-Fi, sound and Bluetooth icons, Do Not Disturb, Now Playing, privacy indicators, search button and the clock on the right.

## What it does not do

- No menus inside the window of Firefox (☰), Electron and Chromium: those menus exist only while open. They still get the app, Window and Help menus.
- Qt apps without a global menu (for example a Flatpak with no access to the menu registrar) show their in-window menu bar in the bar only when accessibility is on for the session (`gsettings set org.gnome.desktop.interface toolkit-accessibility true`, then restart the app).
- Shortcuts that compiled GTK apps (C, Vala, Rust) set in code are not shown next to their items; GTK does not publish them.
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

GTK 3 apps running on X11 (XWayland, for example with `GDK_BACKEND=x11`) export their live menu bar with the `appmenu-gtk3-module` package. On Wayland the module exports nothing; there the extension reads GTK 3 menu bars from the app's own files instead.

```bash
sudo apt install appmenu-gtk3-module
```

Firefox shows its menus in the bar when you set `widget.gtk.global-menu.enabled` and `widget.gtk.global-menu.wayland.enabled` to `true` in `about:config` and restart it. Each window keeps its own menus. A middle click (or a three-finger tap on a touchpad) on a bookmark in the Bookmarks menu opens it in a new tab, as in Firefox's own menu; this needs `python3`. To hide the menu bar inside the window, add `#toolbar-menubar { visibility: collapse !important; }` to your profile's `chrome/userChrome.css` (with `toolkit.legacyUserProfileCustomizations.stylesheets` set to `true`).

## Development

- `scripts/check.sh` checks syntax and the schema.
- `scripts/smoke-test.sh` runs the extension in a headless GNOME Shell.
- See [ARCHITECTURE.md](ARCHITECTURE.md).

## License

GPL-3.0-or-later. See [COPYING](COPYING).
