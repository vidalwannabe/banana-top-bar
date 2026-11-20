/** @file Status Area section: app status icons, item order and visibility, clock and widgets. */
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {enumRow, group, iconButton, resetButton, switchRow} from './rows.js';

// Hiding this one would leave no way to reach the system settings.
const ALWAYS_SHOWN = new Set(['quickSettings']);
const SPLIT = 'split-system-indicators';
// Buttons that exist only while SPLIT is on (src/status/widgets/split.js): the
// four with their own menus and every other Quick Settings icon (banana-qs-*).
const SPLIT_ROLES = new Set(['banana-wifi', 'banana-bluetooth', 'banana-sound', 'banana-battery']);
const splitOnly = role => SPLIT_ROLES.has(role) || role.startsWith('banana-qs-');

export function statusGroups(ctx) {
    return [statusAreaGroup(ctx), new StatusItems(ctx).group, clockGroup(ctx)];
}

function statusAreaGroup(ctx) {
    const g = group(ctx, _('Status Area'));
    g.add(switchRow(ctx, SPLIT, _('Separate Buttons'),
        _('One button per Quick Settings icon')));
    g.add(enumRow(ctx, 'tray-host-mode', _('App Status Icons'),
        _('Automatic: only if no other extension shows them'), [
            ['auto', _('Automatic')],
            ['own', _('Always')],
            ['off', _('Never')],
        ]));
    return g;
}

/** A readable name for a role in Main.panel.statusArea. */
function roleName(role) {
    const known = {
        quickSettings: _('Quick Settings'),
        dateMenu: _('Clock'),
        keyboard: _('Keyboard Layout'),
        a11y: _('Accessibility'),
        dwellClick: _('Dwell Click'),
        screenRecording: _('Screen Recording'),
        screenSharing: _('Screen Sharing'),
    };
    if (role in known)
        return known[role];
    // D-Bus paths (GSConnect's /org/gnome/Shell/Extensions/GSConnect/Device/<id>):
    // the meaningful parts.
    if (role.startsWith('/')) {
        const parts = role.split('/').filter(p => p &&
            !/^(org|com|io|net|gnome|Shell|Extensions)$/.test(p) && !/^[0-9a-f]{12,}$/i.test(p));
        if (parts.length)
            return parts.join(' ');
    }
    const words = role
        .replace(/^banana-/, '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .split(/[-_.\s]+/)
        .filter(Boolean);
    if (!words.length)
        return role;
    words[0] = words[0][0].toUpperCase() + words[0].slice(1);
    return words.join(' ');
}

/** Rows for status-known items in display order: a switch (status-hidden) and move buttons. */
class StatusItems {
    #ctx;
    // Role -> {row, up, down, toggle}; rows stay put across moves (see #rebuild).
    #rows = new Map();
    #order = [];
    #switches = new Map();
    #list;

    constructor(ctx) {
        this.#ctx = ctx;
        const reset = iconButton('edit-undo-symbolic', _('Restore the default order and visibility'), () => {
            ctx.settings.reset('status-order');
            ctx.settings.reset('status-hidden');
        });
        ctx.sensitiveWhen(reset, ['status-order', 'status-hidden'],
            () => ctx.isChanged('status-hidden') || ctx.isChanged('status-order'));
        this.group = group(ctx, _('Status Items'),
            _('In the bar: Alt + drag to move, Alt + right click to hide'));
        this.group.header_suffix = reset;
        // Our own list, sorted in place: moving a row never destroys the focused
        // button, so the page doesn't scroll away and back.
        this.#list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
        this.#list.set_sort_func((a, b) => this.#indexOf(a) - this.#indexOf(b));
        this.group.add(this.#list);

        this.#rebuild();
        // The Shell side appends new roles as they appear.
        ctx.onSetting('status-order', () => this.#rebuild());
        ctx.onSetting('status-known', () => this.#rebuild());
        ctx.onSetting('status-hidden', () => this.#syncSwitches());
        ctx.onSetting('status-shown', () => this.#syncShown());
        ctx.onSetting('status-names', () => this.#syncNames());
        ctx.onSetting(SPLIT, () => {
            this.#rebuild();
            this.#syncShown();
        });
    }

    // A split-only button while the buttons are together: not in the bar, so
    // hiding or moving it would do nothing.
    #locked(role) {
        return splitOnly(role) && !this.#ctx.settings.get_boolean(SPLIT);
    }

    // The nearest index from `from` in `delta`'s direction whose item can move, or -1.
    #neighbor(order, from, delta) {
        for (let i = from + delta; i >= 0 && i < order.length; i += delta) {
            if (!this.#locked(order[i]))
                return i;
        }
        return -1;
    }

    // Program names the extension found (src/status/names.js); a guess until then.
    #name(role) {
        try {
            const names = this.#ctx.settings.get_value('status-names').deepUnpack();
            if (names[role])
                return names[role];
        } catch {}
        return roleName(role);
    }

    #syncNames() {
        for (const [role, {row}] of this.#rows)
            row.title = GLib.markup_escape_text(this.#name(role), -1);
        this.#syncShown();
    }

    // Items their own app hides right now: say so, since moving them changes nothing.
    #syncShown() {
        let shown = [];
        try {
            shown = this.#ctx.settings.get_strv('status-shown');
        } catch {}
        // The internal name shows only to tell apart items with the same name.
        const names = [...this.#rows.keys()].map(r => this.#name(r));
        const shared = new Set(names.filter((n, i) => names.indexOf(n) !== i));
        for (const [role, {row}] of this.#rows) {
            const locked = this.#locked(role);
            const away = locked || (shown.length > 0 && !shown.includes(role));
            const parts = [];
            if (locked)
                parts.push(_('Needs Separate Buttons'));
            else if (away)
                parts.push(_('Hidden by its app'));
            if (shared.has(this.#name(role)))
                parts.push(role);
            row.subtitle = GLib.markup_escape_text(parts.join(' · '), -1);
            if (away)
                row.add_css_class('dim-label');
            else
                row.remove_css_class('dim-label');
        }
    }

    #indexOf(row) {
        const i = this.#order.indexOf(row._bananaRole);
        return i < 0 ? this.#order.length : i;
    }

    #rebuild() {
        const order = this.#displayOrder();
        const same = order.length === this.#rows.size && order.every(r => this.#rows.has(r));
        if (!same) {
            this.#list.remove_all();
            this.#rows.clear();
            this.#switches.clear();
            if (!order.length) {
                this.#list.append(new Adw.ActionRow({
                    title: _('No Items Yet'),
                }));
            }
            for (const role of order)
                this.#rows.set(role, this.#makeRow(role));
            for (const {row} of this.#rows.values())
                this.#list.append(row);
            this.#syncSwitches();
            this.#syncShown();
        }
        this.#order = order;
        this.#list.invalidate_sort();
        order.forEach((role, i) => {
            const {up, down, toggle} = this.#rows.get(role);
            const locked = this.#locked(role);
            up.sensitive = !locked && this.#neighbor(order, i, -1) >= 0;
            down.sensitive = !locked && this.#neighbor(order, i, 1) >= 0;
            if (!ALWAYS_SHOWN.has(role))
                toggle.sensitive = !locked;
        });
    }

    #makeRow(role) {
        const row = new Adw.ActionRow({
            title: GLib.markup_escape_text(this.#name(role), -1),
        });
        row._bananaRole = role;
        const up = iconButton('go-up-symbolic', _('Move left'), () => this.#move(role, -1));
        const down = iconButton('go-down-symbolic', _('Move right'), () => this.#move(role, 1));

        const toggle = new Gtk.Switch({valign: Gtk.Align.CENTER});
        if (ALWAYS_SHOWN.has(role)) {
            toggle.active = true;
            toggle.sensitive = false;
            toggle.tooltip_text = _('Always shown');
        } else {
            this.#switches.set(role, toggle);
            toggle.connect('notify::active', () => this.#setShown(role, toggle.active));
        }
        row.add_suffix(up);
        row.add_suffix(down);
        row.add_suffix(toggle);
        row.activatable_widget = toggle;
        return {row, up, down, toggle};
    }

    #syncSwitches() {
        const hidden = new Set(this.#ctx.settings.get_strv('status-hidden'));
        for (const [role, toggle] of this.#switches) {
            if (toggle.active === hidden.has(role))
                toggle.active = !hidden.has(role);
        }
    }

    #setShown(role, shown) {
        const {settings} = this.#ctx;
        const hidden = settings.get_strv('status-hidden');
        if (shown === !hidden.includes(role))
            return;
        settings.set_strv('status-hidden',
            shown ? hidden.filter(r => r !== role) : [...hidden, role]);
    }

    // Bar order, with the user's order applied where it has one.
    #displayOrder() {
        const {settings} = this.#ctx;
        const known = settings.get_strv('status-known');
        const order = settings.get_strv('status-order');
        const all = [...known, ...order.filter(r => !known.includes(r))];
        const slots = all.map((r, i) => (order.includes(r) ? i : -1)).filter(i => i >= 0);
        const ordered = all.filter(r => order.includes(r))
            .sort((a, b) => order.indexOf(a) - order.indexOf(b));
        slots.forEach((slot, k) => {
            all[slot] = ordered[k];
        });
        return all;
    }

    #move(role, delta) {
        const {settings} = this.#ctx;
        // Moving an item makes the whole shown order the user's order.
        const order = this.#displayOrder();
        const from = order.indexOf(role);
        // Past split-only items while those are out of the bar.
        const to = from < 0 ? -1 : this.#neighbor(order, from, delta);
        if (to < 0)
            return;
        [order[from], order[to]] = [order[to], order[from]];
        settings.set_strv('status-order', order);
        // At an end the button just pressed turns insensitive: keep focus on the row.
        const {row, up, down} = this.#rows.get(role) ?? {};
        if (row && !(delta < 0 ? up : down).sensitive)
            (delta < 0 ? down : up).grab_focus();
    }
}

function clockGroup(ctx) {
    const {settings} = ctx;
    const key = 'clock-format';
    const g = group(ctx, _('Clock'),
        _('%H:%M 24-hour · %I:%M %p 12-hour · %a weekday · %-d day · %b month'));
    g.add(switchRow(ctx, 'clock-on-right', _('Clock on the Right')));

    const entry = new Adw.EntryRow({title: _('Format')});
    entry.add_suffix(resetButton(ctx, key, _('Reset to default')));
    const preview = new Adw.ActionRow({
        title: _('Preview'),
        subtitle_selectable: true,
    });

    const format = text => (text ? GLib.DateTime.new_now_local().format(text) : null) || null;
    // The preview follows every keystroke; the setting changes only on apply or Enter.
    const update = () => {
        const result = format(entry.text);
        if (result === null) {
            entry.add_css_class('error');
            preview.subtitle = _('Not a valid format');
            return;
        }
        entry.remove_css_class('error');
        preview.subtitle = GLib.markup_escape_text(result, -1);
    };
    const save = () => {
        const text = entry.text;
        if (format(text) !== null && text !== settings.get_string(key))
            settings.set_string(key, text);
    };
    entry.show_apply_button = true;
    entry.connect('apply', save);
    entry.connect('entry-activated', save);
    const sync = () => {
        if (entry.text !== settings.get_string(key))
            entry.text = settings.get_string(key);
    };
    sync();
    update();
    entry.connect('changed', update);
    ctx.onSetting(key, sync);
    // Keep the preview's time current.
    ctx.every(1, () => {
        const result = format(entry.text);
        if (result !== null)
            preview.subtitle = GLib.markup_escape_text(result, -1);
        return true;
    });

    g.add(entry);
    g.add(preview);
    return g;
}
