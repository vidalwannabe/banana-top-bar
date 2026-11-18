import GLib from 'gi://GLib';

// Small helpers shared by the appearance and auto-hide modules. Only gi://
// imports here, so the pure functions can be tested with plain gjs.

// Named one-shot timeouts. Adding a name that is already pending replaces it,
// and clear() removes every pending GLib source.
export class Timers {
    constructor() {
        this._ids = new Map();
    }

    add(name, ms, callback) {
        this.remove(name);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, ms), () => {
            this._ids.delete(name);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(id, `[banana-top-bar] ${name}`);
        this._ids.set(name, id);
    }

    // Runs the callback on the next idle cycle; repeated calls before that
    // collapse into one.
    idle(name, callback) {
        if (this._ids.has(name))
            return;
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._ids.delete(name);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(id, `[banana-top-bar] ${name}`);
        this._ids.set(name, id);
    }

    has(name) {
        return this._ids.has(name);
    }

    remove(name) {
        const id = this._ids.get(name);
        if (id === undefined)
            return;
        GLib.source_remove(id);
        this._ids.delete(name);
    }

    clear() {
        for (const id of this._ids.values())
            GLib.source_remove(id);
        this._ids.clear();
    }
}

// Reads an enum or string key, falling back when the schema lacks it.
export function readSetting(settings, key, type, fallback) {
    try {
        if (!settings.settings_schema.has_key(key))
            return fallback;
        switch (type) {
        case 'b': return settings.get_boolean(key);
        case 'i': return settings.get_int(key);
        case 'd': return settings.get_double(key);
        case 's': return settings.get_string(key);
        case 'enum': return settings.get_string(key);
        default: return fallback;
        }
    } catch {
        return fallback;
    }
}

function srgbToLinear(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

// WCAG relative luminance (0 black .. 1 white) of 0-255 channels.
export function relativeLuminance(r, g, b) {
    return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

// True when dark text has more contrast than white text on this luminance.
export function prefersDarkText(luminance) {
    return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05);
}

// Parses '#rgb', '#rrggbb' or 'rgb(r, g, b)'. Returns {r, g, b} or null.
export function parseColor(text) {
    if (typeof text !== 'string')
        return null;
    const s = text.trim();
    let m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m) {
        const [r, g, b] = [...m[1]].map(c => parseInt(c + c, 16));
        return {r, g, b};
    }
    m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(s);
    if (m)
        return {r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16)};
    m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
    if (m)
        return {r: +m[1], g: +m[2], b: +m[3]};
    return null;
}

// Rectangle intersection; returns null when empty.
export function intersect(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.width, b.x + b.width);
    const y2 = Math.min(a.y + a.height, b.y + b.height);
    if (x2 <= x1 || y2 <= y1)
        return null;
    return {x: x1, y: y1, width: x2 - x1, height: y2 - y1};
}

// Owns one fragment of an actor's inline style, so a module can add its
// declarations without dropping the ones other code set.
export class InlineStyle {
    constructor(actor) {
        this._actor = actor;
        this._fragment = '';
    }

    set(css) {
        let current = this._actor.get_style() ?? '';
        if (this._fragment && current.includes(this._fragment))
            current = current.replace(this._fragment, '');
        this._fragment = css;
        const next = `${current}${css}`;
        this._actor.set_style(next.trim() ? next : null);
    }

    clear() {
        this.set('');
    }
}
