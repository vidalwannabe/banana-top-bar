import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Connections} from '../../shared/signals.js';

// Prefix for CSS classes owned by this module (see stylesheet.d/status-widgets.css).
export const CSS_PREFIX = 'banana-status-widgets';

// Default left-to-right order of our buttons in the right box, all of them
// before quickSettings. The status-tray module applies the user's order later.
// The split system icons come last, right before Quick Settings, in GNOME's
// own order, so they sit where the Quick Settings icons were.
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

// Adds `button` (a PanelMenu.Button) as `banana-<name>` to the right box,
// before quickSettings and after the widgets of ours that come before it in
// DEFAULT_ORDER.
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

// Takes stock actors out of their parent and puts them back exactly where
// they were. Used to hide stock indicators without fighting the stock code
// that keeps setting their `visible` property.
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
        this._entries.push({
            actor,
            parent,
            index,
            prev: children[index - 1] ?? null,
            next: children[index + 1] ?? null,
        });
        parent.remove_child(actor);
    }

    restore(actor) {
        const i = this._entries.findIndex(e => e.actor === actor);
        if (i < 0)
            return;
        const [entry] = this._entries.splice(i, 1);
        this._put(entry);
    }

    // Takes out again any stashed actor that someone put back meanwhile
    // (for example the Panel after a session mode update).
    recheck() {
        for (const entry of [...this._entries]) {
            let parent = null;
            try {
                parent = entry.actor.get_parent();
            } catch {}
            if (!parent)
                continue;
            this._entries.splice(this._entries.indexOf(entry), 1);
            this.detach(entry.actor);
        }
    }

    // Puts everything back, last detached first, so saved siblings exist.
    restoreAll() {
        while (this._entries.length > 0)
            this._put(this._entries.pop());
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

// Base class for one widget of the module. The module calls enable() when
// the widget's keys say it should be shown and disable() otherwise.
// disable() must undo everything enable() did.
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

    // GLib timeout tracked for disable(). `callback` returns
    // GLib.SOURCE_CONTINUE or GLib.SOURCE_REMOVE like a normal source.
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

    // Calls `callback` once after each session mode update (lock, unlock),
    // after the Panel's own handler: Panel._updatePanel puts the stock
    // items back in their boxes and shows them again.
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

    // Calls `callback(quickSettings)` once the stock quick settings finished
    // building their indicators (QuickSettings._setupIndicators is async).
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
