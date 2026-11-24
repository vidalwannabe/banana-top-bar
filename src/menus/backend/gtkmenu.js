import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {
    Debouncer, DEBOUNCE_MS, MAX_DEPTH, MAX_ITEMS, MAX_SECTION_DEPTH, makeItem,
    tidySeparators, treeSignature, gtkAccelToLabel, waitForSignal, cancelAll,
} from './util.js';

// Bar menus and their direct submenus load at once; deeper ones in aboutToShow().
const EAGER_DEPTH = 2;
// How long aboutToShow() waits for a submenu that is still loading.
const LOAD_TIMEOUT_MS = 500;
// Wait for an app to refill a menu after its submenu-action turned true.
const SUBMENU_ACTION_TIMEOUT_MS = 200;
// How long isMenuEmpty() waits for the app's reply.
const EMPTY_CHECK_TIMEOUT_MS = 1000;

const log = makeLogger('menu-backend');

// Reads a GTK app's menubar (org.gtk.Menus) and actions (org.gtk.Actions).
// Options: connection?, busName, menubarPath (also the 'unity.' group),
// appMenuPath? (GTK 3), applicationPath? ('app.'), windowPath? ('win.').
// getAppMenu(): the flattened GTK 3 app menu, or []. Across 'changed', keep
// item ids, not objects; aboutToShow() fills item.children in place.
export class GtkMenuSource extends MenuSource {
    constructor(params) {
        super();
        this._connection = params.connection ?? Gio.DBus.session;
        this._busName = params.busName;
        this._destroyed = false;
        this._root = [];
        this._appRoot = [];
        this._info = new Map(); // MenuItem id -> {group, name, target, submenu, ...}
        this._byId = new Map(); // MenuItem id -> MenuItem of the current tree
        this._models = new Map(); // Gio.MenuModel -> items-changed handler id
        this._wanted = new Set(); // ids of lazy submenus that aboutToShow() loaded
        this._pending = new Set();
        this._rebuilder = new Debouncer(DEBOUNCE_MS, () => this._rebuild(true));
        this._groups = {};
        this._groupHandlers = [];

        if (!Gio.dbus_is_name(this._busName ?? '') || !isPath(params.menubarPath)) {
            log.warn(`GtkMenuSource: bad name or path '${this._busName}' '${params.menubarPath}'`);
            return;
        }

        try {
            this._addGroup('app', params.applicationPath);
            this._addGroup('win', params.windowPath);
            this._addGroup('unity', params.menubarPath);
            this._menubar = Gio.DBusMenuModel.get(this._connection, this._busName, params.menubarPath);
            this._appMenu = isPath(params.appMenuPath)
                ? Gio.DBusMenuModel.get(this._connection, this._busName, params.appMenuPath)
                : null;
            this._rebuild(false);
        } catch (e) {
            log.error('GtkMenuSource', e);
        }
    }

    getRoot() {
        return this._root;
    }

    getAppMenu() {
        return this._appRoot;
    }

    activate(item) {
        const info = this._info.get(item?.id);
        if (!info?.group || info.submenu || this._destroyed)
            return;
        try {
            info.group.activate_action(info.name, info.target);
        } catch (e) {
            log.error(`GtkMenuSource activate ${info.name}`, e);
        }
    }

    async aboutToShow(item) {
        const info = this._info.get(item?.id);
        if (!info?.submenu || this._destroyed)
            return false;
        const model = info.submenu;
        const waits = [];
        if (!info.built) {
            this._wanted.add(item.id);
            let n = 0;
            try {
                n = model.get_n_items(); // subscribes to the submenu's group
            } catch {}
            // Items arrive on a later iteration, so this can't miss them; n > 0: already loaded.
            waits.push(n > 0 ? Promise.resolve()
                : waitForSignal(model, 'items-changed', LOAD_TIMEOUT_MS, this._pending));
        }
        if (info.submenuAction && this._setSubmenuAction(info.submenuAction, true))
            waits.push(waitForSignal(model, 'items-changed', SUBMENU_ACTION_TIMEOUT_MS, this._pending));
        if (waits.length === 0)
            return false;
        await Promise.all(waits);
        if (this._destroyed)
            return false;
        const before = treeSignature(item.children ?? []);
        this._rebuilder.cancel();
        this._rebuild(true, item.id);
        const fresh = this._byId.get(item.id);
        if (fresh && fresh !== item)
            item.children = fresh.children;
        return treeSignature(item.children ?? []) !== before;
    }

    // Optional hook (not yet in model.js): the submenu of `item` closed.
    aboutToHide(item) {
        const info = this._info.get(item?.id);
        if (info?.submenuAction && !this._destroyed)
            this._setSubmenuAction(info.submenuAction, false);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._rebuilder.destroy();
        cancelAll(this._pending);
        for (const [model, id] of this._models)
            model.disconnect(id);
        this._models.clear();
        for (const [group, id] of this._groupHandlers)
            group.disconnect(id);
        this._groupHandlers = [];
        // Dropping the last references lets the GDBus models unsubscribe on finalize.
        this._groups = {};
        this._menubar = null;
        this._appMenu = null;
        this._info.clear();
        this._byId.clear();
        this._root = [];
        this._appRoot = [];
    }

    _addGroup(prefix, path) {
        if (!isPath(path))
            return;
        const group = Gio.DBusActionGroup.get(this._connection, this._busName, path);
        for (const signal of ['action-added', 'action-removed',
            'action-enabled-changed', 'action-state-changed']) {
            this._groupHandlers.push([group, group.connect(signal, () => {
                if (!this._destroyed)
                    this._rebuilder.schedule();
            })]);
        }
        this._groups[prefix] = group;
        group.list_actions(); // starts loading the actions (DescribeAll)
    }

    _lookupAction(action) {
        if (typeof action !== 'string')
            return null;
        const dot = action.indexOf('.');
        const group = dot > 0 ? this._groups[action.slice(0, dot)] : null;
        return group ? {group, name: action.slice(dot + 1)} : null;
    }

    _setSubmenuAction(action, value) {
        const act = this._lookupAction(action);
        try {
            const state = act?.group.has_action(act.name) ? act.group.get_action_state(act.name) : null;
            if (state?.get_type_string() !== 'b' || state.get_boolean() === value)
                return false;
            act.group.change_action_state(act.name, new GLib.Variant('b', value));
            return true;
        } catch {
            return false;
        }
    }

    _rebuild(emit, quietItemId = null) {
        if (this._destroyed || !this._menubar)
            return;
        const ctx = {info: new Map(), byId: new Map(), models: new Set(), budget: {left: MAX_ITEMS}};
        const oldSignature = this._signature(quietItemId);
        try {
            this._root = this._buildMenu(this._menubar, 'm', 0, ctx)
                .filter(i => i.type !== 'separator');
            this._appRoot = this._appMenu ? this._buildMenu(this._appMenu, 'a', 1, ctx) : [];
        } catch (e) {
            log.error(`GtkMenuSource: bad menu from ${this._busName}`, e);
        }
        this._info = ctx.info;
        this._byId = ctx.byId;
        this._syncModels(ctx.models);
        if (emit && this._signature(quietItemId) !== oldSignature)
            this.emit('changed');
    }

    _signature(quietItemId) {
        return treeSignature([...this._root, ...this._appRoot], quietItemId);
    }

    // One items-changed handler per model in the tree; drops models that left it.
    _syncModels(models) {
        for (const [model, id] of this._models) {
            if (!models.has(model)) {
                model.disconnect(id);
                this._models.delete(model);
            }
        }
        for (const model of models) {
            if (this._models.has(model))
                continue;
            this._models.set(model, model.connect('items-changed', () => {
                if (!this._destroyed)
                    this._rebuilder.schedule();
            }));
        }
    }

    // Items of one menu, with its sections flattened and separated.
    _buildMenu(model, prefix, depth, ctx) {
        const out = [];
        this._collect(model, prefix, depth, 0, ctx, out);
        return tidySeparators(out);
    }

    _collect(model, prefix, depth, sectionDepth, ctx, out) {
        ctx.models.add(model);
        const n = model.get_n_items(); // also subscribes, for GDBusMenuModel
        for (let i = 0; i < n; i++) {
            if (ctx.budget.left-- <= 0)
                return;
            const id = `${prefix}.${i}`;
            const section = model.get_item_link(i, 'section');
            if (section) {
                if (sectionDepth >= MAX_SECTION_DEPTH)
                    continue;
                out.push(makeItem({id: `${id}:sep`, type: 'separator'}));
                const label = attr(model, i, 'label', 's');
                if (label && depth > 0) // no section headers in the bar itself
                    out.push(makeItem({id: `${id}:label`, label, enabled: false}));
                this._collect(section, `${id}s`, depth, sectionDepth + 1, ctx, out);
                out.push(makeItem({id: `${id}:end`, type: 'separator'}));
                continue;
            }
            const item = this._buildItem(model, i, id, depth, ctx);
            if (item)
                out.push(item);
        }
    }

    _buildItem(model, i, id, depth, ctx) {
        const action = attr(model, i, 'action', 's');
        const hiddenWhen = attr(model, i, 'hidden-when', 's');
        const item = makeItem({
            id,
            label: attr(model, i, 'label', 's') ?? '',
            accel: gtkAccelToLabel(attr(model, i, 'accel', 's')),
            icon: iconAttr(model, i),
        });
        if (!item.label && attr(model, i, 'custom', 's'))
            item.visible = false; // GTK 4 custom widget; nothing to show here
        const info = {group: null, name: null, target: null, submenu: null};
        ctx.info.set(id, info);
        ctx.byId.set(id, item);

        const submenu = model.get_item_link(i, 'submenu');
        if (action) {
            const act = this._lookupAction(action);
            const exists = !!act && act.group.has_action(act.name);
            item.enabled = exists && act.group.get_action_enabled(act.name);
            if ((hiddenWhen === 'action-missing' && !exists) ||
                (hiddenWhen === 'action-disabled' && !item.enabled))
                item.visible = false;
            if (exists && !submenu) {
                info.group = act.group;
                info.name = act.name;
                info.target = model.get_item_attribute_value(i, 'target', null);
                this._applyState(item, act.group.get_action_state(act.name), info.target);
            }
        }
        if (submenu) {
            item.type = 'submenu';
            info.submenu = submenu;
            info.submenuAction = attr(model, i, 'submenu-action', 's');
            if (info.submenuAction) {
                const act = this._lookupAction(info.submenuAction);
                item.enabled = !!act && act.group.has_action(act.name) &&
                    act.group.get_action_enabled(act.name);
            }
            if (depth + 1 < MAX_DEPTH && (depth < EAGER_DEPTH || this._wanted.has(id))) {
                info.built = true;
                item.children = this._buildMenu(submenu, id, depth + 1, ctx);
            }
        }
        return item;
    }

    _applyState(item, state, target) {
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
}

// Whether an exported GTK menu has no items: true, false, or null when it can't
// tell (no such export, no reply). GTK 3 exports a menu bar for every
// GtkApplication window and fills it only once the app sets one, so
// hamburger-only apps leave theirs empty. One Start/End on group 0 (the menu
// and its sections; the reply leaves out empty menus, and a section in another
// group counts as items).
export async function isMenuEmpty(connection, busName, path, cancellable = null) {
    if (!Gio.dbus_is_name(busName ?? '') || !isPath(path))
        return null;
    const call = method => new Promise((resolve, reject) => {
        connection.call(busName, path, 'org.gtk.Menus', method, new GLib.Variant('(au)', [[0]]),
            null, Gio.DBusCallFlags.NONE, EMPTY_CHECK_TIMEOUT_MS, cancellable, (c, res) => {
                try {
                    resolve(c.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
    let menus;
    try {
        const reply = await call('Start');
        menus = new Map(reply.deepUnpack()[0].map(([group, menu, items]) => [`${group}:${menu}`, items]));
    } catch {
        return null;
    }
    call('End').catch(() => {});
    const hasItems = (key, depth) => (menus.get(key) ?? []).some(entry => {
        const section = entry[':section'];
        if (!section)
            return true;
        const [group, menu] = section.deepUnpack();
        const target = `${group}:${menu}`;
        return group !== 0 || (depth < MAX_SECTION_DEPTH && hasItems(target, depth + 1));
    });
    return !hasItems('0:0', 0);
}

// Calls onChange() when an exported GTK menu (group 0) may have changed, until
// the returned function is called. Apps fill a menu bar after exporting it
// (LibreOffice once its document loads) and only send Changed to a subscriber,
// so this holds one Start until stopped, and calls onChange() once that Start
// is answered (a change before it isn't sent).
export function watchMenu(connection, busName, path, onChange) {
    if (!Gio.dbus_is_name(busName ?? '') || !isPath(path))
        return () => {};
    const debouncer = new Debouncer(DEBOUNCE_MS, onChange);
    const id = connection.signal_subscribe(busName, 'org.gtk.Menus', 'Changed', path, null,
        Gio.DBusSignalFlags.NONE, () => debouncer.schedule());
    const call = (method, then) => connection.call(busName, path, 'org.gtk.Menus', method,
        new GLib.Variant('(au)', [[0]]), null, Gio.DBusCallFlags.NONE, EMPTY_CHECK_TIMEOUT_MS, null,
        (c, res) => {
            try {
                c.call_finish(res);
                then?.();
            } catch {}
        });
    let started = false, stopped = false;
    call('Start', () => {
        started = true;
        if (stopped)
            call('End');
        else
            debouncer.schedule();
    });
    return () => {
        if (stopped)
            return;
        stopped = true;
        debouncer.destroy();
        connection.signal_unsubscribe(id);
        if (started)
            call('End');
    };
}

function isPath(path) {
    return typeof path === 'string' && GLib.Variant.is_object_path(path);
}

function attr(model, i, name, type) {
    try {
        const v = model.get_item_attribute_value(i, name, new GLib.VariantType(type));
        return v ? v.unpack() : null;
    } catch {
        return null;
    }
}

function iconAttr(model, i) {
    try {
        const v = model.get_item_attribute_value(i, 'icon', null) ??
            model.get_item_attribute_value(i, 'verb-icon', null);
        return v ? Gio.Icon.deserialize(v) : null;
    } catch {
        return null;
    }
}
