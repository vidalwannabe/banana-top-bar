import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {Debouncer, DEBOUNCE_MS, makeItem} from './util.js';

// GTK apps with only a hamburger menu: their standard actions (org.gtk.Actions)
// go in the app-name menu. Options: connection?, busName, applicationPath?, windowPath?.

// [label, accel, candidate actions]; the first exported one wins.
export const KNOWN_ACTIONS = [
    ['Preferences…', 'Ctrl+,', ['app.preferences', 'win.preferences', 'app.settings',
        'win.settings', 'win.show-preferences', 'app.show-preferences']],
    ['Keyboard Shortcuts', 'Ctrl+?', ['win.show-help-overlay', 'app.shortcuts',
        'win.shortcuts', 'app.show-shortcuts', 'win.show-shortcuts']],
    ['Help', 'F1', ['app.help', 'win.help', 'app.show-help']],
    ['About', null, ['app.about', 'win.about', 'app.show-about']],
];

const log = makeLogger('menu-backend');

export class ActionsMenuSource extends MenuSource {
    constructor(params) {
        super();
        this._connection = params.connection ?? Gio.DBus.session;
        this._groups = {};
        this._handlers = [];
        this._items = [];
        this._targets = new Map(); // item id -> {group, name}
        this._destroyed = false;
        this._debouncer = new Debouncer(DEBOUNCE_MS, () => this._rebuild(true));
        try {
            this._addGroup('app', params.busName, params.applicationPath);
            this._addGroup('win', params.busName, params.windowPath);
        } catch (e) {
            log.error('ActionsMenuSource', e);
        }
        this._rebuild(false);
    }

    getAppMenu() {
        return this._items;
    }

    activate(item) {
        const t = this._targets.get(item?.id);
        if (!t || this._destroyed)
            return;
        try {
            t.group.activate_action(t.name, null);
        } catch (e) {
            log.error(`ActionsMenuSource activate ${t.name}`, e);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._debouncer.destroy();
        for (const [group, id] of this._handlers)
            group.disconnect(id);
        this._handlers = [];
        this._groups = {};
        this._targets.clear();
        this._items = [];
    }

    _addGroup(prefix, busName, path) {
        if (!Gio.dbus_is_name(busName ?? '') || !isPath(path))
            return;
        const group = Gio.DBusActionGroup.get(this._connection, busName, path);
        for (const signal of ['action-added', 'action-removed', 'action-enabled-changed']) {
            this._handlers.push([group, group.connect(signal, () => {
                if (!this._destroyed)
                    this._debouncer.schedule();
            })]);
        }
        this._groups[prefix] = group;
        group.list_actions(); // starts loading (DescribeAll)
    }

    _find(action) {
        const dot = action.indexOf('.');
        const group = this._groups[action.slice(0, dot)];
        const name = action.slice(dot + 1);
        try {
            // Only actions that take no parameter can run from a plain item.
            if (group?.has_action(name) && !group.get_action_parameter_type(name))
                return {group, name};
        } catch {}
        return null;
    }

    _rebuild(emit) {
        if (this._destroyed)
            return;
        const items = [];
        const targets = new Map();
        for (const [label, accel, candidates] of KNOWN_ACTIONS) {
            for (const action of candidates) {
                const t = this._find(action);
                if (!t)
                    continue;
                const id = `act.${action}`;
                targets.set(id, t);
                items.push(makeItem({id, label, accel, action,
                    enabled: t.group.get_action_enabled(t.name)}));
                break;
            }
        }
        const before = this._items.map(i => `${i.id}:${i.enabled}`).join();
        this._items = items;
        this._targets = targets;
        if (emit && items.map(i => `${i.id}:${i.enabled}`).join() !== before)
            this.emit('changed');
    }
}

function isPath(path) {
    return typeof path === 'string' && GLib.Variant.is_object_path(path);
}
