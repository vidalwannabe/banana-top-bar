import GLib from 'gi://GLib';

// Helpers for auto-hide and transparency; gi:// imports only, so plain gjs can test them.

// Named one-shot timeouts; re-adding a pending name replaces it.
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

    // Runs on the next idle; repeated calls before then collapse into one.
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
