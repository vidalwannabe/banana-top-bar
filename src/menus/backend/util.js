import GLib from 'gi://GLib';

// Helpers shared by the menu readers. No Shell imports here, so the readers
// can run under plain `gjs -m` in tests.

// Limits that protect the Shell from apps that export huge or cyclic menus.
export const MAX_DEPTH = 8;        // submenu nesting levels below the bar
export const MAX_SECTION_DEPTH = 8; // nested GMenuModel sections
export const MAX_ITEMS = 2000;     // MenuItems in one MenuSource
export const DEBOUNCE_MS = 50;

// Runs `callback` once, `ms` after the last schedule() call. destroy()
// removes any pending GLib source.
export class Debouncer {
    constructor(ms, callback) {
        this._ms = ms;
        this._callback = callback;
        this._id = 0;
    }

    schedule() {
        if (this._id)
            return;
        this._id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._ms, () => {
            this._id = 0;
            this._callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Runs the pending callback now, if any.
    flush() {
        if (!this._id)
            return;
        this.cancel();
        this._callback();
    }

    cancel() {
        if (this._id)
            GLib.source_remove(this._id);
        this._id = 0;
    }

    destroy() {
        this.cancel();
        this._callback = null;
    }
}

// Resolves (to true) when `object` emits `signal`, or (to false) after `ms`.
// `pending` is a Set owned by the caller: cancelAll(pending) on destroy
// resolves every wait at once and removes its handler and timer.
export function waitForSignal(object, signal, ms, pending) {
    return new Promise(resolve => {
        let handler = 0, timer = 0;
        const finish = result => {
            if (handler)
                object.disconnect(handler);
            if (timer)
                GLib.source_remove(timer);
            handler = timer = 0;
            pending.delete(finish);
            resolve(result);
        };
        handler = object.connect(signal, () => finish(true));
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            timer = 0;
            finish(false);
            return GLib.SOURCE_REMOVE;
        });
        pending.add(finish);
    });
}

export function cancelAll(pending) {
    for (const finish of [...pending])
        finish(false);
    pending.clear();
}

const MODIFIERS = {
    control: 'Ctrl', ctrl: 'Ctrl', primary: 'Ctrl',
    alt: 'Alt', mod1: 'Alt',
    shift: 'Shift',
    super: 'Super', meta: 'Super', hyper: 'Super', mod4: 'Super',
};
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Super'];

const KEY_NAMES = {
    plus: '+', minus: '-', equal: '=', comma: ',', period: '.', slash: '/',
    backslash: '\\', question: '?', exclam: '!', at: '@', numbersign: '#',
    dollar: '$', percent: '%', asciicircum: '^', ampersand: '&', asterisk: '*',
    parenleft: '(', parenright: ')', bracketleft: '[', bracketright: ']',
    braceleft: '{', braceright: '}', semicolon: ';', colon: ':',
    apostrophe: "'", quoteright: "'", quotedbl: '"', grave: '`', quoteleft: '`',
    asciitilde: '~', less: '<', greater: '>', bar: '|', underscore: '_',
    space: 'Space', return: 'Enter', kp_enter: 'Enter', backspace: 'Backspace',
    delete: 'Delete', kp_delete: 'Delete', escape: 'Esc', tab: 'Tab',
    iso_left_tab: 'Tab', page_up: 'Page Up', prior: 'Page Up',
    page_down: 'Page Down', next: 'Page Down', home: 'Home', end: 'End',
    insert: 'Insert', left: 'Left', right: 'Right', up: 'Up', down: 'Down',
    kp_add: '+', kp_subtract: '-', kp_multiply: '*', kp_divide: '/',
    print: 'Print', menu: 'Menu', pause: 'Pause',
};

function keyLabel(key) {
    if (!key)
        return null;
    const named = KEY_NAMES[key.toLowerCase()];
    if (named)
        return named;
    if (/^kp_\d$/i.test(key))
        return key.slice(3);
    if (/^f\d{1,2}$/i.test(key))
        return key.toUpperCase();
    if ([...key].length === 1)
        return key.toUpperCase();
    return key.replace(/_/g, ' ');
}

function joinAccel(mods, key) {
    const label = keyLabel(key);
    if (!label)
        return null;
    const sorted = [...new Set(mods)].sort((a, b) =>
        MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
    return [...sorted, label].join('+');
}

// GTK accelerator string ('<Primary><Shift>s') to display form ('Ctrl+Shift+S').
export function gtkAccelToLabel(accel) {
    if (typeof accel !== 'string' || !accel)
        return null;
    const mods = [];
    let rest = accel.trim();
    for (;;) {
        const m = rest.match(/^<([^>]+)>/);
        if (!m)
            break;
        const mod = MODIFIERS[m[1].toLowerCase()];
        if (mod)
            mods.push(mod);
        rest = rest.slice(m[0].length);
    }
    return joinAccel(mods, rest);
}

// DBusMenu 'shortcut' value ([['Control', 'S']]) to display form ('Ctrl+S').
// Only the first key combination is shown.
export function dbusmenuShortcutToLabel(shortcut) {
    if (!Array.isArray(shortcut) || !Array.isArray(shortcut[0]))
        return null;
    const parts = shortcut[0].filter(p => typeof p === 'string');
    if (parts.length === 0)
        return null;
    const key = parts[parts.length - 1];
    const mods = parts.slice(0, -1).map(p => MODIFIERS[p.toLowerCase()]).filter(Boolean);
    return joinAccel(mods, key);
}

// A string that changes whenever anything the UI shows changes. Used to skip
// 'changed' signals that would not change the menus.
// `skipChildrenOf`: an item id whose children are left out.
export function treeSignature(items, skipChildrenOf = null) {
    const walk = list => list.map(i => [
        i.id, i.type, i.label, i.enabled, i.visible, i.toggle, i.toggled,
        i.accel, iconKey(i.icon),
        i.id === skipChildrenOf ? null : walk(i.children ?? []),
    ]);
    return JSON.stringify(walk(items));
}

function iconKey(icon) {
    if (!icon)
        return null;
    try {
        return icon.to_string() ?? `${icon.constructor.name}@${icon.hash?.() ?? 0}`;
    } catch {
        return 'icon';
    }
}

export function makeItem(props) {
    return {
        id: '',
        type: 'normal',
        label: '',
        enabled: true,
        visible: true,
        toggle: null,
        toggled: false,
        icon: null,
        accel: null,
        children: [],
        ...props,
    };
}

// Drops separators at the start and end and collapses runs of separators,
// counting only visible items.
export function tidySeparators(items) {
    const out = [];
    let pendingSeparator = null;
    let held = []; // hidden items after a pending separator
    let seenVisible = false;
    for (const item of items) {
        if (item.type === 'separator') {
            if (seenVisible && item.visible)
                pendingSeparator = item;
            continue;
        }
        if (!item.visible) {
            (pendingSeparator ? held : out).push(item);
            continue;
        }
        if (pendingSeparator)
            out.push(pendingSeparator);
        out.push(...held, item);
        pendingSeparator = null;
        held = [];
        seenVisible = true;
    }
    out.push(...held);
    return out;
}
