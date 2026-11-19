/** @file Menus page: app menus, keyboard shortcuts and the system menu. */
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {group, iconButton, infoRow, page, resetButton, spinRow, switchRow} from './rows.js';
import {shortcutRow} from './shortcut.js';

export function menusPage(ctx) {
    const p = page(_('Menus'), 'open-menu-symbolic');
    p.add(appMenusGroup(ctx));
    p.add(shortcutsGroup(ctx));
    p.add(systemMenuGroup(ctx));
    return p;
}

function appMenusGroup(ctx) {
    const g = group(ctx, _('App Menus'), '', 'enable-global-menu');
    g.add(switchRow(ctx, 'show-app-name-bold', _('Bold App Name'),
        _('Show the focused app\'s name in bold, before its menus')));
    g.add(switchRow(ctx, 'show-window-menu', _('Window Menu'),
        _('Commands for the focused window, such as Minimize and Close')));
    g.add(switchRow(ctx, 'show-help-search', _('Menu Search in Help'),
        _('Find any menu item of the focused app by typing its name in the Help menu')));
    g.add(switchRow(ctx, 'show-desktop-menu', _('Desktop Menu'),
        _('Show menus for the desktop when no window has focus')));
    g.add(switchRow(ctx, 'menus-switch-on-hover', _('Switch Menus by Pointing'),
        _('While a menu of the bar is open, point at another one to open it; off, click it')));
    g.add(switchRow(ctx, 'collapse-menus-on-overflow', _('Collapse Menus When Space Runs Out'),
        _('Gather the app menus that do not fit into one menu')));
    g.add(infoRow(_('Where App Menus Come From'),
        _('Apps show their own menus in the bar only when they export them over D-Bus, ' +
          'as GTK apps with application menus and KDE apps do. ' +
          'For other GTK3 apps, install appmenu-gtk3-module, then log out and back in. ' +
          'Apps without exported menus still get the app, Window and Help menus.')));
    return g;
}

function shortcutsGroup(ctx) {
    const g = group(ctx, _('Keyboard Shortcuts'),
        _('Select a shortcut to change it.'));
    const rows = [
        ['menubar-shortcut', _('Open the First App Menu'), 'enable-global-menu'],
        ['focus-menubar-shortcut', _('Move Keyboard Focus to the Bar'), 'enable-global-menu'],
        ['search-menus-shortcut', _('Search the Menus'), 'enable-global-menu'],
        ['force-quit-shortcut', _('Force Quit'), 'enable-system-menu'],
    ];
    for (const [key, title, moduleKey] of rows) {
        const row = shortcutRow(ctx, key, title);
        ctx.settings.bind(moduleKey, row, 'sensitive', Gio.SettingsBindFlags.GET);
        g.add(row);
    }
    return g;
}

function systemMenuGroup(ctx) {
    const g = group(ctx, _('System Menu'), '', 'enable-system-menu');
    g.add(iconRow(ctx));
    g.add(switchRow(ctx, 'show-recent-items', _('Recent Items'),
        _('Show recently used files and apps in the system menu')));
    const count = spinRow(ctx, 'recent-items-count', _('Number of Recent Items'));
    ctx.settings.bind('show-recent-items', count, 'sensitive', Gio.SettingsBindFlags.GET);
    g.add(count);
    return g;
}

function iconRow(ctx) {
    const {settings} = ctx;
    const key = 'system-menu-icon';
    const preview = new Gtk.Image({pixel_size: 16, valign: Gtk.Align.CENTER});
    const row = new Adw.ActionRow({title: _('Icon')});
    row.add_suffix(preview);
    const choose = iconButton('document-open-symbolic', _('Choose an image'), () => chooseIcon(ctx, row));
    row.add_suffix(choose);
    row.add_suffix(resetButton(ctx, key, _('Use the banana')));
    row.activatable_widget = choose;

    const sync = () => {
        const path = settings.get_string(key);
        row.subtitle = path ? GLib.markup_escape_text(path, -1) : _('Banana (default)');
        preview.gicon = path ? new Gio.FileIcon({file: Gio.File.new_for_path(path)}) : null;
        preview.visible = Boolean(path);
    };
    sync();
    ctx.onSetting(key, sync);
    return row;
}

function chooseIcon(ctx, row) {
    const {settings} = ctx;
    const filter = new Gtk.FileFilter({name: _('Images')});
    filter.add_mime_type('image/svg+xml');
    filter.add_mime_type('image/png');
    const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
    filters.append(filter);

    const dialog = new Gtk.FileDialog({
        title: _('Choose the System Menu Icon'),
        filters,
        default_filter: filter,
        modal: true,
    });
    const current = settings.get_string('system-menu-icon');
    if (current)
        dialog.initial_file = Gio.File.new_for_path(current);

    dialog.open(row.get_root(), null, (_dialog, result) => {
        try {
            const path = dialog.open_finish(result)?.get_path();
            if (path)
                settings.set_string('system-menu-icon', path);
        } catch (e) {
            if (!e.matches?.(Gtk.DialogError, Gtk.DialogError.DISMISSED))
                logError(e, 'Banana Top Bar: could not choose the icon');
        }
    });
}
