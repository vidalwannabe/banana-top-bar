# Banana Top Bar

GNOME Shell extension (GNOME 48, beta) that turns the top bar into a macOS-style menu bar that follows the focused app.

## Features

- **System menu** in place of Activities: About, Settings, Recent Items, Force Quit, power and session actions.
- **Global app menus** for GTK, Qt, KDE, Electron, LibreOffice, JetBrains and Firefox, plus the hamburger menus of GTK apps.
- **App, Window and Help menus** for every app, with menu search (`Shift+Super+/`).
- **Keyboard access**: `Ctrl+F2` focuses the bar.
- **Theme colors**, an optional transparent bar, or the color of a maximized window's header bar.
- **Auto-hide** and **a bar on every monitor**.
- **Status area**: reorder with `Alt`+drag, hide with `Alt`+right click, separate battery, Wi-Fi, sound and Bluetooth icons.

For Firefox, set `widget.gtk.global-menu.enabled` and `widget.gtk.global-menu.wayland.enabled` to `true` in `about:config`. For GTK 3 apps on X11, install `appmenu-gtk3-module`.

## License

Licensed under the GPL-3.0-or-later (see COPYING). See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works.

## Install from source

```bash
git clone https://github.com/vidalwannabe/banana-top-bar.git \
  ~/.local/share/gnome-shell/extensions/banana-top-bar@vidalwannabe.github.io
glib-compile-schemas ~/.local/share/gnome-shell/extensions/banana-top-bar@vidalwannabe.github.io/schemas
```

Log out and back in, then enable it in Extensions or with:

```bash
gnome-extensions enable banana-top-bar@vidalwannabe.github.io
```
