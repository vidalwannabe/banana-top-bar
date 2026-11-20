/** @file Menu groups: app menus, keyboard shortcuts and the system menu. */
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {group, iconButton, infoRow, resetButton, spinRow, switchRow} from './rows.js';
import {shortcutRow} from './shortcut.js';

export function menuGroups(ctx) {
    return [appMenusGroup(ctx), shortcutsGroup(ctx), systemMenuGroup(ctx)];
}

function appMenusGroup(ctx) {
    const g = group(ctx, _('App Menus'), '');
    g.add(switchRow(ctx, 'show-app-name-bold', _('Bold App Name')));
    g.add(switchRow(ctx, 'show-window-menu', _('Window Menu')));
    g.add(switchRow(ctx, 'show-desktop-menu', _('Desktop Menu')));
    g.add(switchRow(ctx, 'show-help-search', _('Search in Help Menu')));
    g.add(switchRow(ctx, 'menus-switch-on-hover', _('Open Menus on Hover')));
    g.add(switchRow(ctx, 'collapse-menus-on-overflow', _('Collapse Overflowing Menus')));
    g.add(infoRow(_('Missing App Menus?'),
        _('For GTK 3 apps, install appmenu-gtk3-module and log in again')));
    return g;
}

function shortcutsGroup(ctx) {
    const g = group(ctx, _('Keyboard Shortcuts'));
    const rows = [
        ['menubar-shortcut', _('Open App Menu')],
        ['focus-menubar-shortcut', _('Focus the Bar')],
        ['search-menus-shortcut', _('Search Menus')],
        ['force-quit-shortcut', _('Force Quit')],
    ];
    for (const [key, title] of rows)
        g.add(shortcutRow(ctx, key, title));
    return g;
}

function systemMenuGroup(ctx) {
    const g = group(ctx, _('System Menu'), '');
    g.add(iconRow(ctx));
    // The switch turns the items on; expanding the row shows how many.
    const recent = new Adw.ExpanderRow({
        title: _('Recent Items'),
        show_enable_switch: true,
    });
    ctx.settings.bind('show-recent-items', recent, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
    recent.add_row(spinRow(ctx, 'recent-items-count', _('Number of Items')));
    g.add(recent);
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
        title: _('Choose Icon'),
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
