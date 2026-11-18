/** @file Appearance page: background, adaptive behavior, accessibility, size and font. */
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {enumRow, group, page, resetButton, spinRow, switchRow} from './rows.js';

const MODULE = 'enable-appearance';

export function appearancePage(ctx) {
    const p = page(_('Appearance'), 'applications-graphics-symbolic');
    p.add(backgroundGroup(ctx));
    p.add(adaptiveGroup(ctx));
    p.add(accessibilityGroup(ctx));
    p.add(sizeGroup(ctx));
    return p;
}

function backgroundGroup(ctx) {
    const g = group(ctx, _('Background'), '', MODULE);

    g.add(enumRow(ctx, 'panel-style', _('Style'),
        _('Translucent blurs what is behind the bar'), [
            ['transparent', _('Transparent')],
            ['translucent', _('Translucent')],
            ['opaque', _('Opaque')],
        ]));

    const blur = spinRow(ctx, 'blur-radius', _('Blur Radius'), _('In pixels'));
    const opacity = spinRow(ctx, 'background-opacity', _('Background Opacity'),
        _('0 is fully transparent, 1 is fully opaque'), {step: 0.05, digits: 2});
    for (const row of [blur, opacity]) {
        ctx.sensitiveWhen(row, 'panel-style', s => s.get_string('panel-style') === 'translucent');
        g.add(row);
    }
    return g;
}

function adaptiveGroup(ctx) {
    const g = group(ctx, _('Adapting to What Is Below'), '', MODULE);
    g.add(switchRow(ctx, 'adaptive-text-color', _('Adaptive Text Color'),
        _('Use light or dark text depending on how bright the wallpaper is under the bar')));
    g.add(switchRow(ctx, 'opaque-when-window-touches', _('Opaque When a Window Touches the Bar'),
        _('Draw the bar opaque while a window is maximized or touches it')));

    const tint = switchRow(ctx, 'tint-with-app', _('Tint With the App'),
        _('Color the opaque bar like the focused app\'s header bar'));
    ctx.settings.bind('opaque-when-window-touches', tint, 'sensitive', Gio.SettingsBindFlags.GET);
    g.add(tint);
    return g;
}

function accessibilityGroup(ctx) {
    const g = group(ctx, _('Accessibility'), '', MODULE);
    g.add(switchRow(ctx, 'follow-high-contrast', _('Follow High Contrast'),
        _('Use a plain, high contrast bar while GNOME\'s high contrast setting is on')));
    g.add(switchRow(ctx, 'reduce-transparency', _('Reduce Transparency'),
        _('Never draw the bar transparent or translucent')));
    return g;
}

function sizeGroup(ctx) {
    const g = group(ctx, _('Size and Font'), '', MODULE);

    const height = spinRow(ctx, 'panel-height', _('Bar Height'),
        _('In pixels; 0 keeps the height from the theme'));
    // Show the special value 0 as words. Typing a number still works,
    // because GTK parses the text only when it is a number.
    height.connect('output', row => {
        if (row.value !== 0)
            return false;
        row.text = _('Theme default');
        return true;
    });
    g.add(height);

    g.add(fontRow(ctx));
    return g;
}

/** Family of the system interface font, from GTK's settings. */
function systemFontFamily() {
    const name = Gtk.Settings.get_default()?.gtk_font_name;
    return (name && Pango.FontDescription.from_string(name).get_family()) || 'Sans';
}

function fontRow(ctx) {
    const {settings} = ctx;
    const key = 'font-family';
    const button = new Gtk.FontDialogButton({
        dialog: new Gtk.FontDialog({title: _('Bar Font')}),
        level: Gtk.FontLevel.FAMILY,
        use_font: true,
        valign: Gtk.Align.CENTER,
    });
    const row = new Adw.ActionRow({title: _('Font'), activatable_widget: button});
    row.add_suffix(button);
    row.add_suffix(resetButton(ctx, key, _('Use the system font')));

    let syncing = false;
    const sync = () => {
        const family = settings.get_string(key);
        const desc = new Pango.FontDescription();
        desc.set_family(family || systemFontFamily());
        syncing = true;
        button.font_desc = desc;
        syncing = false;
        row.subtitle = family ? '' : _('System font');
    };
    sync();
    ctx.onSetting(key, sync);

    button.connect('notify::font-desc', () => {
        if (syncing)
            return;
        const family = button.font_desc?.get_family() ?? '';
        if (family !== settings.get_string(key))
            settings.set_string(key, family);
    });
    return row;
}
