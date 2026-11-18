/** @file Helpers that build settings rows for the preferences pages. */
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

/**
 * What every page needs: the settings, the window, the metadata, and
 * signal connections and timeouts that end when the window closes.
 */
export class PrefsContext {
    #ids = [];
    #sources = [];

    constructor(settings, window, metadata) {
        this.settings = settings;
        this.window = window;
        this.metadata = metadata;
        window.connect('close-request', () => {
            this.destroy();
            return false;
        });
    }

    /** Call callback whenever one of the keys changes. */
    onSetting(keys, callback) {
        for (const key of [keys].flat())
            this.#ids.push(this.settings.connect(`changed::${key}`, () => callback()));
    }

    /** Call callback every `seconds` until it returns false or the window closes. */
    every(seconds, callback) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            if (callback())
                return GLib.SOURCE_CONTINUE;
            this.#sources = this.#sources.filter(s => s !== id);
            return GLib.SOURCE_REMOVE;
        });
        this.#sources.push(id);
    }

    /** Keep widget.sensitive equal to predicate(settings) as the keys change. */
    sensitiveWhen(widget, keys, predicate) {
        const update = () => {
            widget.sensitive = predicate(this.settings);
        };
        update();
        this.onSetting(keys, update);
    }

    /** True when the key holds something other than its default value. */
    isChanged(key) {
        return !this.settings.get_value(key).equal(this.settings.get_default_value(key));
    }

    destroy() {
        for (const id of this.#ids)
            this.settings.disconnect(id);
        for (const id of this.#sources)
            GLib.source_remove(id);
        this.#ids = [];
        this.#sources = [];
    }
}

/** A page with a title and an icon. */
export function page(title, iconName) {
    return new Adw.PreferencesPage({title, icon_name: iconName});
}

/**
 * A group of rows. With moduleKey, the group turns insensitive while
 * that module is off.
 */
export function group(ctx, title, description = '', moduleKey = null) {
    const g = new Adw.PreferencesGroup({title, description});
    if (moduleKey)
        ctx.settings.bind(moduleKey, g, 'sensitive', Gio.SettingsBindFlags.GET);
    return g;
}

export function switchRow(ctx, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    ctx.settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** [min, max] from the key's range in the schema. */
function keyRange(settings, key) {
    const [type, value] = settings.settings_schema.get_key(key).get_range().recursiveUnpack();
    if (type === 'range')
        return value;
    throw new Error(`${key} has no range`);
}

/** A spin row bound to a numeric key, limited to the key's range. */
export function spinRow(ctx, key, title, subtitle = '', {step = 1, digits = 0} = {}) {
    const [lower, upper] = keyRange(ctx.settings, key);
    const row = new Adw.SpinRow({
        title,
        subtitle,
        digits,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 10,
        }),
    });
    ctx.settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/**
 * A combo row over an enum key.
 *
 * @param choices - [nick, label] pairs in display order.
 */
export function enumRow(ctx, key, title, subtitle, choices) {
    const {settings} = ctx;
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(choices.map(([, label]) => label)),
    });
    const sync = () => {
        const index = choices.findIndex(([nick]) => nick === settings.get_string(key));
        if (index >= 0 && row.selected !== index)
            row.selected = index;
    };
    sync();
    row.connect('notify::selected', () => {
        const nick = choices[row.selected]?.[0];
        if (nick && nick !== settings.get_string(key))
            settings.set_string(key, nick);
    });
    ctx.onSetting(key, sync);
    return row;
}

/** A small flat icon button for row suffixes. */
export function iconButton(iconName, tooltip, onClicked) {
    const button = new Gtk.Button({
        icon_name: iconName,
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    button.connect('clicked', () => onClicked());
    return button;
}

/** A button that resets the key, sensitive only while the key differs from its default. */
export function resetButton(ctx, key, tooltip) {
    const button = iconButton('edit-undo-symbolic', tooltip, () => ctx.settings.reset(key));
    ctx.sensitiveWhen(button, key, () => ctx.isChanged(key));
    return button;
}

/** A row that only shows information. */
export function infoRow(title, subtitle, iconName = 'dialog-information-symbolic') {
    const row = new Adw.ActionRow({title, subtitle});
    row.add_prefix(new Gtk.Image({icon_name: iconName, valign: Gtk.Align.CENTER}));
    return row;
}
