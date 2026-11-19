import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {Debouncer, DEBOUNCE_MS, makeItem, gtkAccelToLabel} from './util.js';
import {readAppMenu, findDomain, translate} from './uifile.js';

// GTK apps with only a hamburger menu: that menu, read from the app's GtkBuilder
// files (uifile.js), becomes the bar's Options menu. Exported actions (org.gtk.Actions)
// run directly; widget-only ones through their standard GNOME shortcut.
// Options: connection?, busName, applicationPath?, windowPath?, pid?, appId?, sendAccel?(gtkAccel).

// Standard GNOME shortcuts by action name, for actions that aren't exported.
const STANDARD_ACCELS = {
    'save': '<Control>s', 'save-as': '<Control><Shift>s', 'print': '<Control>p',
    'open': '<Control>o', 'new-tab': '<Control>t', 'new-window': '<Control>n',
    'close': '<Control>w', 'close-tab': '<Control>w', 'close-current-view': '<Control>w',
    'close-page': '<Control>w', 'undo': '<Control>z', 'redo': '<Control><Shift>z',
    'find': '<Control>f', 'search': '<Control>f', 'begin-search': '<Control>f',
    'find-replace': '<Control>h', 'begin-replace': '<Control>h',
    'select-all': '<Control>a', 'copy': '<Control>c', 'cut': '<Control>x', 'paste': '<Control>v',
    'zoom-in': '<Control>plus', 'zoom-out': '<Control>minus', 'zoom-reset': '<Control>0',
    'reload': '<Control>r', 'refresh': '<Control>r',
    'fullscreen': 'F11', 'unfullscreen': 'F11', 'toggle-fullscreen': 'F11',
    'preferences': '<Control>comma', 'show-preferences': '<Control>comma',
    'show-help-overlay': '<Control>question', 'alternate-help-overlay': '<Control>question',
    'shortcuts': '<Control>question', 'help': 'F1', 'quit': '<Control>q',
};

// Without readable menus: [label, candidate actions]; the first exported one wins.
export const KNOWN_ACTIONS = [
    ['Preferences…', ['app.preferences', 'win.preferences', 'app.settings',
        'win.settings', 'win.show-preferences', 'app.show-preferences']],
    ['Keyboard Shortcuts', ['win.show-help-overlay', 'app.shortcuts',
        'win.shortcuts', 'app.show-shortcuts', 'win.show-shortcuts']],
    ['Help', ['app.help', 'win.help', 'app.show-help']],
    ['About', ['app.about', 'win.about', 'app.show-about']],
];

// Parsed menus per process: windows of one app share them.
const menuCache = new Map(); // pid -> Promise<{domain, items} | null>
const MAX_CACHE = 16;

const log = makeLogger('menu-backend');

export class ActionsMenuSource extends MenuSource {
    constructor(params) {
        super();
        this._connection = params.connection ?? Gio.DBus.session;
        this._sendAccel = params.sendAccel ?? null;
        this._groups = {};
        this._handlers = [];
        this._items = [];
        this._targets = new Map(); // item id -> {group, name, target} | {accel}
        this._menu = null;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._debouncer = new Debouncer(DEBOUNCE_MS, () => this._rebuild(true));
        try {
            this._addGroup('app', params.busName, params.applicationPath);
            this._addGroup('win', params.busName, params.windowPath);
        } catch (e) {
            log.error('ActionsMenuSource', e);
        }
        this._rebuild(false);
        if (params.pid > 0)
            this._loadMenu(params.pid, params.appId);
    }

    // About/Preferences stay in Options, not copied into the app-name menu.
    get ownsSpecials() {
        return true;
    }

    getRoot() {
        return this._items.length
            ? [makeItem({id: 'options', label: 'Options', type: 'submenu', children: this._items})]
            : [];
    }

    activate(item) {
        const t = this._targets.get(item?.id);
        if (!t || this._destroyed)
            return;
        try {
            if (t.accel)
                this._sendAccel?.(t.accel);
            else
                t.group.activate_action(t.name, t.target);
        } catch (e) {
            log.error(`ActionsMenuSource activate ${item.id}`, e);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        this._debouncer.destroy();
        for (const [group, id] of this._handlers)
            group.disconnect(id);
        this._handlers = [];
        this._groups = {};
        this._targets.clear();
        this._items = [];
    }

    async _loadMenu(pid, appId) {
        let promise = menuCache.get(pid);
        if (!promise) {
            promise = readAppMenu(pid, null).then(menu => {
                if (menu) {
                    const exe = (() => {
                        try {
                            return GLib.path_get_basename(GLib.file_read_link(`/proc/${pid}/exe`));
                        } catch {
                            return null;
                        }
                    })();
                    menu.domain = findDomain([menu.domain, exe, appId?.toLowerCase(), appId], pid);
                }
                return menu;
            }).catch(() => null);
            menuCache.set(pid, promise);
            if (menuCache.size > MAX_CACHE)
                menuCache.delete(menuCache.keys().next().value);
        }
        const menu = await promise;
        if (this._destroyed || !menu)
            return;
        this._menu = menu;
        this._rebuild(true);
    }

    _addGroup(prefix, busName, path) {
        if (!Gio.dbus_is_name(busName ?? '') || !isPath(path))
            return;
        const group = Gio.DBusActionGroup.get(this._connection, busName, path);
        for (const signal of ['action-added', 'action-removed',
            'action-enabled-changed', 'action-state-changed']) {
            this._handlers.push([group, group.connect(signal, () => {
                if (!this._destroyed)
                    this._debouncer.schedule();
            })]);
        }
        this._groups[prefix] = group;
        group.list_actions(); // starts loading (DescribeAll)
    }

    // Exported action -> {group, name, paramType}, or null.
    _exported(action) {
        const dot = action?.indexOf('.') ?? -1;
        const group = dot > 0 ? this._groups[action.slice(0, dot)] : null;
        const name = action?.slice(dot + 1);
        try {
            if (group?.has_action(name))
                return {group, name, paramType: group.get_action_parameter_type(name)};
        } catch {}
        return null;
    }

    _rebuild(emit) {
        if (this._destroyed)
            return;
        const targets = new Map();
        const items = this._menu
            ? this._fromMenu(this._menu.items, 'ui', targets, new Set())
            : this._fromKnown(targets);
        const before = signature(this._items);
        this._items = tidy(items);
        this._targets = targets;
        if (emit && signature(this._items) !== before)
            this.emit('changed');
    }

    _fromKnown(targets) {
        const items = [];
        for (const [label, candidates] of KNOWN_ACTIONS) {
            const action = candidates.find(a => this._exported(a) && !this._exported(a).paramType);
            if (!action)
                continue;
            const e = this._exported(action);
            const id = `act.${action}`;
            targets.set(id, {group: e.group, name: e.name, target: null});
            items.push(makeItem({id, label, action, enabled: e.group.get_action_enabled(e.name)}));
        }
        return items;
    }

    // Parsed items -> MenuItems; `accels` drops repeats (Fullscreen / Leave Fullscreen).
    _fromMenu(entries, prefix, targets, accels) {
        const out = [];
        entries.forEach((entry, i) => {
            const id = `${prefix}.${i}`;
            if (entry.section) {
                out.push(makeItem({id: `${id}:sep`, type: 'separator'}));
                out.push(...this._fromMenu(entry.section, `${id}s`, targets, accels));
                return;
            }
            const label = translate(this._menu.domain, entry.label, entry.context);
            if (!label)
                return;
            if (entry.children) {
                const children = tidy(this._fromMenu(entry.children, id, targets, accels));
                if (children.some(c => c.type !== 'separator'))
                    out.push(makeItem({id, label, type: 'submenu', children}));
                return;
            }
            const item = this._item(id, label, entry, targets, accels);
            if (item)
                out.push(item);
        });
        return out;
    }

    _item(id, label, entry, targets, accels) {
        const e = this._exported(entry.action);
        if (e) {
            let target = null;
            if (e.paramType) {
                if (entry.target === null)
                    return null;
                try {
                    target = e.paramType.dup_string() === 's'
                        ? new GLib.Variant('s', entry.target)
                        : GLib.Variant.parse(e.paramType, entry.target, null, null);
                } catch {
                    return null;
                }
            }
            const enabled = e.group.get_action_enabled(e.name);
            if (!enabled && entry.hiddenWhen === 'action-disabled')
                return null;
            const item = makeItem({id, label, action: entry.action, enabled});
            applyState(item, e.group.get_action_state(e.name), target);
            targets.set(id, {group: e.group, name: e.name, target});
            return item;
        }
        if (entry.hiddenWhen === 'action-missing' || entry.target !== null || !this._sendAccel)
            return null;
        const accel = STANDARD_ACCELS[entry.action?.slice(entry.action.indexOf('.') + 1)];
        if (!accel || accels.has(accel))
            return null;
        accels.add(accel);
        targets.set(id, {accel});
        return makeItem({id, label, action: entry.action, accel: gtkAccelToLabel(accel)});
    }
}

function applyState(item, state, target) {
    if (!state)
        return;
    if (target && state.get_type_string() === target.get_type_string()) {
        item.toggle = 'radio';
        item.toggled = state.equal(target);
    } else if (!target && state.get_type_string() === 'b') {
        item.toggle = 'checkbox';
        item.toggled = state.get_boolean();
    }
}

// No leading, trailing or doubled separators.
function tidy(items) {
    const out = [];
    for (const item of items) {
        if (item.type === 'separator' && (!out.length || out[out.length - 1].type === 'separator'))
            continue;
        out.push(item);
    }
    while (out.length && out[out.length - 1].type === 'separator')
        out.pop();
    return out;
}

function signature(items) {
    return JSON.stringify(items, (k, v) => (k === 'icon' ? undefined : v));
}

function isPath(path) {
    return typeof path === 'string' && GLib.Variant.is_object_path(path);
}
