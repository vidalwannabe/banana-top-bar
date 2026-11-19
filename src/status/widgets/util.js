import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Connections} from '../../shared/signals.js';

// Prefix for CSS classes owned by this module (see stylesheet.d/status-widgets.css).
export const CSS_PREFIX = 'banana-status-widgets';

// Default order of our right-box buttons, all before quickSettings (the tray module
// applies the user's order). Split icons come last, in GNOME's order.
const DEFAULT_ORDER = [
    'now-playing',
    'user-switcher',
    'search',
    'dnd',
    'wifi',
    'bluetooth',
    'sound',
    'battery',
];

function rankOf(name) {
    const i = DEFAULT_ORDER.indexOf(name);
    return i < 0 ? DEFAULT_ORDER.length : i;
}

// Adds `button` as banana-<name> to the right box, before quickSettings, per DEFAULT_ORDER.
export function addToPanel(name, button) {
    const box = Main.panel._rightBox;
    const children = box.get_children();
    const qsContainer = Main.panel.statusArea.quickSettings?.container ?? null;
    let index = children.indexOf(qsContainer);
    if (index < 0)
        index = children.length;

    const rank = rankOf(name);
    const containerRank = new Map();
    for (const other of DEFAULT_ORDER) {
        const container = Main.panel.statusArea[`banana-${other}`]?.container;
        if (container)
            containerRank.set(container, rankOf(other));
    }
    for (let i = 0; i < index; i++) {
        if ((containerRank.get(children[i]) ?? -1) > rank) {
            index = i;
            break;
        }
    }
    Main.panel.addToStatusArea(`banana-${name}`, button, index, 'right');
}

// Opens a GNOME Settings panel, the same way stock quick settings do.
export function openSettingsPanel(desktopId) {
    const app = Shell.AppSystem.get_default().lookup_app(desktopId);
    if (!app)
        return;
    Main.overview.hide();
    Main.panel.closeQuickSettings();
    app.activate();
}

// Reads a boolean key, with a fallback while the key is missing from the schema.
export function getBoolean(settings, key, fallback) {
    return settings.settings_schema.has_key(key) ? settings.get_boolean(key) : fallback;
}

export function getString(settings, key, fallback) {
    return settings.settings_schema.has_key(key) ? settings.get_string(key) : fallback;
}

// Detaches stock actors and restores them in place, to hide them without fighting
// stock code that keeps setting `visible`.
export class StockStash {
    constructor() {
        this._entries = [];
    }

    has(actor) {
        return this._entries.some(e => e.actor === actor);
    }

    detach(actor) {
        if (!actor || this.has(actor))
            return;
        const parent = actor.get_parent();
        if (!parent)
            return;
        const children = parent.get_children();
        const index = children.indexOf(actor);
        const entry = {
            actor,
            parent,
            index,
            prev: children[index - 1] ?? null,
            next: children[index + 1] ?? null,
        };
        // Its owner may destroy it while stashed (another extension disabling).
        entry.destroyId = actor.connect('destroy', () => this._drop(entry));
        this._entries.push(entry);
        parent.remove_child(actor);
    }

    restore(actor) {
        const entry = this._entries.find(e => e.actor === actor);
        if (entry && this._drop(entry))
            this._put(entry);
    }

    // Removes an entry and its destroy handler; false if it was gone already.
    _drop(entry) {
        const i = this._entries.indexOf(entry);
        if (i < 0)
            return false;
        this._entries.splice(i, 1);
        try {
            entry.actor.disconnect(entry.destroyId);
        } catch {}
        return true;
    }

    // Detaches stashed actors someone put back (e.g. the Panel after a session mode update).
    recheck() {
        for (const entry of [...this._entries]) {
            let parent = null;
            try {
                parent = entry.actor.get_parent();
            } catch {}
            if (!parent)
                continue;
            this._drop(entry);
            this.detach(entry.actor);
        }
    }

    // Puts everything back, last detached first, so saved siblings exist.
    restoreAll() {
        while (this._entries.length > 0) {
            const entry = this._entries[this._entries.length - 1];
            this._drop(entry);
            this._put(entry);
        }
    }

    _put({actor, parent, index, prev, next}) {
        try {
            if (actor.get_parent())
                return; // someone else adopted it meanwhile; leave it there
            if (prev && prev.get_parent() === parent)
                parent.insert_child_above(actor, prev);
            else if (next && next.get_parent() === parent)
                parent.insert_child_below(actor, next);
            else if (index <= 0)
                parent.insert_child_at_index(actor, 0);
            else
                parent.insert_child_at_index(actor, Math.min(index, parent.get_n_children()));
        } catch (e) {
            console.error('[Banana Top Bar:status-widgets] could not restore a stock actor:', e);
        }
    }
}

// Base for one widget; disable() must undo everything enable() did.
export class Widget {
    constructor(module) {
        this.module = module;
        this.settings = module.settings;
        this.log = module.log;
        this.connections = new Connections();
        this._sources = new Set();
        this._bindings = [];
    }

    enable() {}

    disable() {
        this.connections.disconnectAll();
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        for (const b of this._bindings) {
            try {
                b.unbind();
            } catch {}
        }
        this._bindings = [];
    }

    onSetting(key, callback) {
        if (!this.settings.settings_schema.has_key(key))
            return 0;
        return this.connections.connect(this.settings, `changed::${key}`, callback);
    }

    // Tracked GLib timeout; `callback` returns SOURCE_CONTINUE or SOURCE_REMOVE.
    timeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            let ret = GLib.SOURCE_REMOVE;
            try {
                ret = callback();
            } catch (e) {
                this.log.error(e);
            }
            if (ret !== GLib.SOURCE_CONTINUE)
                this._sources.delete(id);
            return ret;
        });
        GLib.Source.set_name_by_id(id, `[banana-top-bar] ${this.constructor.name}`);
        this._sources.add(id);
        return id;
    }

    // Idle callback tracked for disable(); runs once.
    idle(callback) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._sources.delete(id);
            try {
                callback();
            } catch (e) {
                this.log.error(e);
            }
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(id, `[banana-top-bar] ${this.constructor.name} idle`);
        this._sources.add(id);
        return id;
    }

    // Runs `callback` after each session mode update, after Panel._updatePanel re-shows stock items.
    onSessionUpdated(callback) {
        let pending = 0;
        this.connections.connect(Main.sessionMode, 'updated', () => {
            if (pending)
                return;
            pending = this.idle(() => {
                pending = 0;
                callback();
            });
        });
    }

    removeTimeout(id) {
        if (id && this._sources.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    // Property binding dropped in disable().
    bind(source, sourceProp, target, targetProp, flags) {
        const b = source.bind_property(sourceProp, target, targetProp, flags);
        this._bindings.push(b);
        return b;
    }

    bindFull(source, sourceProp, target, targetProp, flags, transform) {
        const b = source.bind_property_full(sourceProp, target, targetProp, flags,
            transform, null);
        this._bindings.push(b);
        return b;
    }

    // Runs `callback(quickSettings)` once its async _setupIndicators finished.
    whenQuickSettingsReady(callback) {
        const ready = () => {
            const qs = Main.panel.statusArea.quickSettings;
            return qs && qs._system ? qs : null;
        };
        const run = qs => {
            try {
                callback(qs);
            } catch (e) {
                this.log.error(`${this.constructor.name}:`, e);
            }
        };
        const qs = ready();
        if (qs) {
            run(qs);
            return;
        }
        let tries = 0;
        this.timeout(250, () => {
            const q = ready();
            if (q) {
                run(q);
                return GLib.SOURCE_REMOVE;
            }
            if (++tries >= 120) {
                this.log.warn(`${this.constructor.name}: quick settings never became ready`);
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }
}
