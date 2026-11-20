import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {Debouncer, DEBOUNCE_MS, makeItem, gtkAccelToLabel} from './util.js';
import {readAppMenu, findDomain, menuLabels, translate, isAccel, normalizeLabel} from './uifile.js';
import {readCgroup} from './registrar.js';

// GTK apps with only a hamburger menu: that menu, read from the app's GtkBuilder
// files (uifile.js), becomes the bar's Options menu. Exported actions (org.gtk.Actions)
// run directly; others through the item's accel or the standard GNOME shortcut.
// Apps without GtkApplication (no bus name) give `pid`: shortcuts only.
// Last resort, items with neither run over AT-SPI (a11y.js) when the app is on
// the accessibility bus.
// Options: connection?, busName, applicationPath?, windowPath?, readMenu?, appId?,
// windowPid?, pid? (no bus name), windowTitle?() (picks the window's own menu bar),
// sendAccel?(gtkAccel), a11y? {available(pid) -> Promise<GTK version or 0>, run(pid, target) -> Promise<bool>}.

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
    'reload': '<Control>r', 'refresh': '<Control>r', 'trash': 'Delete', 'move-to-trash': 'Delete',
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
const menuResults = new Map(); // pid -> {domain, items} | null, once read
const MAX_CACHE = 32;

const busPids = new Map(); // unique bus name -> app pid

// Sandbox helpers that own a Flatpak app's bus name in its place.
const HELPERS = new Set(['xdg-dbus-proxy', 'bwrap']);
const SHELL_PID = new Gio.Credentials().get_unix_pid();
const MAX_SCOPE_PIDS = 64;

const names = new Map(); // pid -> process name

function processName(pid) {
    if (names.has(pid))
        return names.get(pid);
    let name = null;
    try {
        const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/comm`);
        name = ok ? new TextDecoder().decode(bytes).trim() : null;
    } catch {}
    if (names.size > MAX_CACHE * 4)
        names.clear();
    names.set(pid, name);
    return name;
}

// Not the Shell (Nautilus windows report its pid) nor a sandbox helper.
export const isApp = pid => pid > 0 && pid !== SHELL_PID && !HELPERS.has(processName(pid));

const gtkPids = new Map(); // pid -> 3, 4 or 0

// The GTK major version the process runs (0 for none, and for Qt apps).
export function gtkVersion(pid) {
    if (!isApp(pid))
        return 0;
    if (!gtkPids.has(pid)) {
        if (gtkPids.size > MAX_CACHE * 4)
            gtkPids.clear();
        const maps = readText(`/proc/${pid}/maps`) ?? '';
        const m = /\/libgtk-([34])\.so/.exec(maps);
        // Qt apps load GTK for their platform theme: not GTK apps.
        gtkPids.set(pid, m && !/\/libQt[56]Core\.so/.test(maps) ? Number(m[1]) : 0);
    }
    return gtkPids.get(pid);
}

// Whether the process runs GTK 3 or 4 (for windows without GtkApplication).
export const isGtkProcess = pid => gtkVersion(pid) > 0;

// Lets the menu close and drop its grab before an AT-SPI click.
const A11Y_DELAY_MS = 150;

function busOwnerPid(busName, connection) {
    return new Promise(resolve => {
        connection.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [busName]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 1000, null, (c, res) => {
                try {
                    resolve(c.call_finish(res).deepUnpack()[0]);
                } catch {
                    resolve(0);
                }
            });
    });
}

// The app process behind `busName`: its owner, unless that is a Flatpak proxy;
// then the window's pid, else the first app process in the proxy's systemd scope.
// (Window pids alone can be wrong: Nautilus reports the Shell's.)
export async function pidForBus(busName, connection = Gio.DBus.session, windowPid = 0) {
    if (busPids.has(busName))
        return busPids.get(busName);
    let pid = await busOwnerPid(busName, connection);
    if (pid > 0 && !isApp(pid)) {
        if (isApp(windowPid)) {
            pid = windowPid;
        } else {
            const scope = await readCgroup(pid);
            const procs = scope ? readText(`/sys/fs/cgroup${scope}/cgroup.procs`) : null;
            pid = (procs ?? '').split('\n').map(Number).filter(n => n > 0)
                .slice(0, MAX_SCOPE_PIDS).find(isApp) ?? pid;
        }
    }
    if (busPids.size > MAX_CACHE * 4)
        busPids.clear();
    busPids.set(busName, pid);
    return pid;
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

// Reads the app's hamburger menu once per app; call early so menus show at once.
export async function prefetchForBus(busName, appId, connection, windowPid = 0) {
    const pid = await pidForBus(busName, connection, windowPid);
    return pid > 0 ? prefetchMenu(pid, appId) : null;
}

export function prefetchMenu(pid, appId) {
    let promise = menuCache.get(pid);
    if (promise)
        return promise;
    promise = readAppMenu(pid, null, appId).then(menu => {
        if (menu) {
            let exe = null;
            try {
                exe = GLib.path_get_basename(GLib.file_read_link(`/proc/${pid}/exe`));
            } catch {}
            menu.domain = findDomain([menu.domain, exe, appId?.toLowerCase(), appId,
                appId?.split('.').pop().toLowerCase()], pid,
            [menu.items, ...menu.menubars.map(b => b.items)].flatMap(items => menuLabels(items)));
            menu.settingsAccels = settingsAccels(appId, pid);
        }
        return menu;
    }).catch(e => {
        log.warn(`reading the menus of process ${pid} failed:`, e);
        return null;
    }).then(menu => {
        menuResults.set(pid, menu);
        return menu;
    });
    menuCache.set(pid, promise);
    if (menuCache.size > MAX_CACHE) {
        const old = menuCache.keys().next().value;
        menuCache.delete(old);
        menuResults.delete(old);
    }
    return promise;
}

const log = makeLogger('menu-backend');

const MAX_SCHEMAS = 16;

// Accelerators in the app's own GSettings schemas (e.g. org.gnome.Ptyxis.Shortcuts
// new-tab), by key name: {key: accel}. Flatpak apps: their schemas' defaults.
export function settingsAccels(appId, pid) {
    const out = {};
    if (!appId || !/^[\w.-]+$/.test(appId))
        return out;
    const sources = [];
    try {
        const sandboxed = `/proc/${pid}/root/app/share/glib-2.0/schemas`;
        if (pid > 0 && GLib.file_test(`${sandboxed}/gschemas.compiled`, GLib.FileTest.EXISTS))
            sources.push([Gio.SettingsSchemaSource.new_from_directory(sandboxed, null, false), false]);
    } catch {}
    const host = Gio.SettingsSchemaSource.get_default();
    if (host)
        sources.push([host, true]);
    for (const [source, live] of sources) {
        let ids = [];
        try {
            const [nonReloc] = source.list_schemas(false);
            ids = nonReloc.filter(id => id === appId || id.startsWith(`${appId}.`)).slice(0, MAX_SCHEMAS);
        } catch {}
        for (const id of ids) {
            try {
                const schema = source.lookup(id, false);
                const settings = live ? new Gio.Settings({settings_schema: schema}) : null;
                for (const key of schema.list_keys()) {
                    const k = schema.get_key(key);
                    if (k.get_value_type().dup_string() !== 's')
                        continue;
                    const value = (settings ? settings.get_value(key) : k.get_default_value()).get_string()[0];
                    if (isAccel(value))
                        out[key] ??= value;
                }
                settings?.run_dispose();
            } catch {}
        }
        if (Object.keys(out).length)
            break;
    }
    return out;
}

export class ActionsMenuSource extends MenuSource {
    constructor(params) {
        super();
        this._connection = params.connection ?? Gio.DBus.session;
        this._sendAccel = params.sendAccel ?? null;
        this._busName = params.busName ?? null;
        this._windowPid = params.windowPid ?? 0;
        this._windowTitle = params.windowTitle ?? null;
        this._a11y = params.a11y ?? null;
        this._a11yGtk = 0; // GTK version of an app on the accessibility bus
        this._a11yTimer = 0;
        this._bar = null;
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
        const pid = params.busName ? busPids.get(params.busName) : params.pid;
        this._pid = pid ?? 0;
        this._menuDone = !params.readMenu;
        if (pid !== undefined && menuResults.has(pid)) {
            this._menu = menuResults.get(pid);
            this._menuDone = true;
        }
        this._rebuild(false);
        if (!this._menuDone && !params.busName && params.pid > 0)
            this._loadMenuForPid(params.pid, params.appId);
        else if (!this._menuDone)
            this._loadMenu(params.busName, params.appId, params.windowPid ?? 0);
        this._checkA11y();
    }

    // Items left without an action or shortcut show only for apps on the accessibility bus.
    async _checkA11y() {
        if (!this._a11y)
            return;
        let pid = this._pid;
        if (!pid && this._busName)
            pid = await pidForBus(this._busName, this._connection, this._windowPid);
        const gtk = pid > 0 ? await this._a11y.available(pid).catch(() => 0) : 0;
        if (this._destroyed || !gtk)
            return;
        this._pid = pid;
        this._a11yGtk = gtk;
        this._rebuild(true);
    }

    // About/Preferences stay in Options, not copied into the app-name menu;
    // a real menu bar's are copied, as for exported menu bars.
    get ownsSpecials() {
        return !this._bar;
    }

    // A GTK 3 widget menu bar shows as is (File, Edit...); a hamburger menu as Options.
    getRoot() {
        if (this._bar)
            return this._items.filter(i => i.type === 'submenu');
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
            else if (t.a11y)
                this._runA11y(item, t.a11y);
            else
                t.group.activate_action(t.name, t.target);
        } catch (e) {
            log.error(`ActionsMenuSource activate ${item.id}`, e);
        }
    }

    _runA11y(item, target) {
        if (this._a11yTimer)
            GLib.source_remove(this._a11yTimer);
        this._a11yTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, A11Y_DELAY_MS, () => {
            this._a11yTimer = 0;
            if (!this._destroyed) {
                this._a11y.run(this._pid, target).then(done => {
                    if (!done)
                        log.warn(`no accessible item matched ${item.label ?? item.id}`);
                }).catch(e => log.warn(`accessible click on ${item.id} failed:`, e));
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._a11yTimer)
            GLib.source_remove(this._a11yTimer);
        this._a11yTimer = 0;
        this._cancellable.cancel();
        this._debouncer.destroy();
        for (const [group, id] of this._handlers)
            group.disconnect(id);
        this._handlers = [];
        this._groups = {};
        this._targets.clear();
        this._items = [];
    }

    // Ready once the menu file was read and the actions arrived; the bar waits for it.
    isReady() {
        return this._menuDone && (this._actionsSeen || !Object.keys(this._groups).length);
    }

    async _loadMenu(busName, appId, windowPid) {
        const menu = Gio.dbus_is_unique_name(busName ?? '')
            ? await prefetchForBus(busName, appId, this._connection, windowPid) : null;
        if (this._destroyed)
            return;
        this._menu = menu;
        this._menuDone = true;
        this._rebuild(true, true);
    }

    async _loadMenuForPid(pid, appId) {
        const menu = await prefetchMenu(pid, appId);
        if (this._destroyed)
            return;
        this._menu = menu;
        this._menuDone = true;
        this._rebuild(true, true);
    }

    _addGroup(prefix, busName, path) {
        if (!Gio.dbus_is_name(busName ?? '') || !isPath(path))
            return;
        const group = Gio.DBusActionGroup.get(this._connection, busName, path);
        for (const signal of ['action-added', 'action-removed',
            'action-enabled-changed', 'action-state-changed']) {
            this._handlers.push([group, group.connect(signal, () => {
                if (this._destroyed)
                    return;
                this._actionsArrived = true;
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

    _rebuild(emit, force = false) {
        if (this._destroyed)
            return;
        if (this._actionsArrived && !this._actionsSeen) {
            this._actionsSeen = true;
            force = true;
        }
        const targets = new Map();
        this._actionCount = new Map();
        const count = entries => entries.forEach(e => {
            if (e.section)
                count(e.section);
            else if (e.children)
                count(e.children);
            else if (e.action)
                this._actionCount.set(e.action, (this._actionCount.get(e.action) ?? 0) + 1);
        });
        this._bar = this._pickBar();
        const entries = this._bar?.items ?? this._menu?.items ?? null;
        count(entries ?? []);
        const items = entries
            ? this._fromMenu(entries, 'ui', targets, new Set(), [])
            : this._fromKnown(targets);
        const before = signature(this._items);
        this._items = tidy(items);
        this._targets = targets;
        if (emit && (force || signature(this._items) !== before))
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

    // Parsed items -> MenuItems; `accels` drops repeats (Fullscreen / Leave Fullscreen);
    // `trail`: the translated labels of the parent submenus.
    _fromMenu(entries, prefix, targets, accels, trail) {
        const out = [];
        entries.forEach((entry, i) => {
            const id = `${prefix}.${i}`;
            if (entry.section) {
                out.push(makeItem({id: `${id}:sep`, type: 'separator'}));
                out.push(...this._fromMenu(entry.section, `${id}s`, targets, accels, trail));
                return;
            }
            const label = translate(this._menu.domain, entry.label, entry.context);
            if (!label)
                return;
            if (entry.children) {
                const children = tidy(this._fromMenu(entry.children, id, targets, accels, [...trail, label]));
                if (children.some(c => c.type !== 'separator'))
                    out.push(makeItem({id, label, type: 'submenu', children}));
                return;
            }
            const item = this._item(id, label, entry, targets, accels, trail);
            if (item)
                out.push(item);
        });
        return out;
    }

    // The window's menu bar: the one whose window title (translated) the window's
    // title has, else the biggest. Null without menu bars.
    _pickBar() {
        const bars = this._menu?.menubars ?? [];
        if (!bars.length)
            return null;
        let title = '';
        try {
            title = this._windowTitle?.() ?? '';
        } catch {}
        const named = bars.map(b => ({b, t: translate(this._menu.domain, b.title, b.context) ?? ''}))
            .filter(({t}) => t && title.includes(t))
            .sort((x, y) => y.t.length - x.t.length);
        if (named.length)
            return named[0].b;
        const size = b => JSON.stringify(b.items).length;
        return [...bars].sort((x, y) => size(y) - size(x))[0];
    }

    // The app's own shortcut for a menu entry: the item's accel attribute, its
    // .ui shortcuts (by action, then by shortcuts-window title), its GSettings key.
    _shortcutFor(entry, name) {
        const s = this._menu?.shortcuts;
        return entry.accel || s?.actions[entry.action] || this._menu?.settingsAccels?.[name] ||
            s?.titles[normalizeLabel(entry.label)] || null;
    }

    // Over AT-SPI: GTK 3 menu bar items by their labels, GTK 4 actions by name
    // (GTK 3 doesn't list actions; GTK 4 lists only enabled ones, so a disabled
    // item does nothing).
    _a11yItem(id, label, entry, targets, trail) {
        if (!this._a11yGtk || entry.target !== null)
            return null;
        let target = null;
        if (this._bar)
            target = {kind: 'menubar', trail, label};
        else if (entry.action && this._a11yGtk === 4)
            target = {kind: 'action', action: entry.action};
        if (!target)
            return null;
        targets.set(id, {a11y: target});
        return makeItem({id, label, action: entry.action});
    }

    _item(id, label, entry, targets, accels, trail = []) {
        const name = entry.action?.slice(entry.action.indexOf('.') + 1);
        // The app menu has Quit already (widget items: by their Ctrl+Q).
        if (name === 'quit' || /^<(control|primary|ctrl)>(<shift>)?q$/i.test(entry.accel ?? ''))
            return null;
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
            const item = makeItem({id, label, action: entry.action, enabled,
                accel: gtkAccelToLabel(this._shortcutFor(entry, name))});
            applyState(item, e.group.get_action_state(e.name), target);
            targets.set(id, {group: e.group, name: e.name, target});
            return item;
        }
        if (entry.hiddenWhen === 'action-missing' || !this._sendAccel)
            return null;
        // With a target, only the app's own shortcut for an action used once
        // (it runs the action's default, e.g. Ptyxis's New Tab profile).
        const own = this._shortcutFor(entry, name);
        if (entry.target !== null && !(own && this._actionCount.get(entry.action) === 1))
            return null;
        const accel = own || (entry.target === null ? STANDARD_ACCELS[name] : null);
        if (!accel)
            return this._a11yItem(id, label, entry, targets, trail);
        if (accels.has(accel))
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
