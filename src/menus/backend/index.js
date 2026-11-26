import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {makeLogger} from '../../shared/log.js';
import {DBusMenuSource} from './dbusmenu.js';
import {GtkMenuSource, isMenuEmpty, watchMenu} from './gtkmenu.js';
import {ActionsMenuSource, prefetchForBus, isGtkProcess, gtkVersion, isApp} from './actions.js';
import {sendAccel, dropKeyboard, waitForWindowFocus} from './keys.js';
import {Registrar, readCgroup} from './registrar.js';
import {probeMenuInScope, pathForWindow} from './probe.js';
import {A11yBus} from './a11y.js';
import {A11yMenuSource} from './a11ymenu.js';
import {openBookmarkInNewTab} from './firefox.js';

// Finds each window's exported menu bar (see ARCHITECTURE.md): GTK's
// gtk-menubar-object-path first, then the AppMenu registrar (DBusMenu),
// then a GTK app's standard actions (actions.js).
// Dialogs without a menu use their parent's. Emits 'menu-changed' (backend, window).

const GTK_PROPS = [
    'gtk-menubar-object-path',
    'gtk-unique-bus-name',
    'gtk-app-menu-object-path',
    'gtk-application-object-path',
    'gtk-window-object-path',
];
// How far up the transient-for chain a dialog looks for a menu.
const MAX_TRANSIENT_DEPTH = 4;
// A second look for an unregistered menu, for apps that publish it late.
const PROBE_RETRY_MS = 3000;
const LATE_RETRY_MS = 400;
const PIP_TITLES = /^(Picture-in-Picture|Imagem em imagem|Bild-im-Bild|Incrustación de vídeo)$/i;
const LATE_TRIES = 8;
// Then slower looks while paths and windows still disagree (Firefox can take
// several seconds to drop a closed window's menu), and on focus after that.
const SLOW_RETRY_MS = 2000;
const SLOW_TRIES = 30;
const FOCUS_REPROBE_MS = 2000;
const MAX_LIVE_SOURCES = 4;
// How long a process without an accessible menu bar is left alone.
const NO_A11Y_BAR_MS = 60000;
const A11Y_RETRY_MS = 2000;
// An empty exported GTK menu bar is looked at again on focus after this long
// (an app may set its menu bar after its window shows).
const EMPTY_RECHECK_MS = 10000;
const MAX_MENUBAR_CHECKS = 64;

const log = makeLogger('menu-backend');

// X11 window id (X11 or XWayland) from Mutter's "0x<id>" description, or 0.
export function xidOf(metaWindow) {
    try {
        const m = /^0x([0-9a-f]+)/i.exec(metaWindow?.get_description?.() ?? '');
        return m ? parseInt(m[1], 16) : 0;
    } catch {
        return 0;
    }
}

export class MenuBackend extends Signals.EventEmitter {
    constructor() {
        super();
        this._cache = new Map(); // Meta.Window -> {source, key, ids}
        this._cgroups = new WeakMap(); // Meta.Window -> systemd scope or null
        this._probes = new Map(); // app scope -> {result, tries}
        this._registrar = null;
        this._displayId = 0;
        this._enabled = false;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._cancellable = new Gio.Cancellable();
        this._probes = new Map(); // app scope -> {result, tries}
        this._probeTimers = new Set();
        this._pidCache = new Map(); // unique bus name -> pid
        this._registrar = new Registrar();
        this._registrarId = this._registrar.connect('changed', (_r, xid) => this._onRegistrarChanged(xid));
        this._registrarPidId = this._registrar.connect('pid-changed', (_r, pid) => this._onPidChanged(pid));
        this._registrar.start();
        this._a11y = new A11yBus();
        this._noA11yBar = new Map(); // pid -> time until which it isn't walked again
        this._a11yRetried = new Set(); // pids looked at twice
        this._menubars = new Map(); // 'bus path' -> {empty, checked, running}
        // Reads hamburger menus ahead, so switching apps shows them at once.
        this._createdId = global.display.connect('window-created', (_d, w) => {
            const id = GLib.timeout_add(GLib.PRIORITY_LOW, 1000, () => {
                this._probeTimers?.delete(id);
                this._prefetch(w);
                return GLib.SOURCE_REMOVE;
            });
            this._probeTimers.add(id);
        });
        global.display.list_all_windows().forEach(w => this._prefetch(w));
    }

    // Also asks ahead whether an exported menu bar is empty, so the first focus
    // shows the right menus.
    _prefetch(window) {
        try {
            if (this._enabled && window.gtk_unique_bus_name &&
                (!window.gtk_menubar_object_path || this._checkMenubar(window)))
                prefetchForBus(window.gtk_unique_bus_name, window.gtk_application_id || null,
                    undefined, window.get_pid());
        } catch {}
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._cancellable?.cancel();
        this._cancellable = null;
        global.display.disconnect(this._createdId);
        for (const id of this._probeTimers ?? [])
            GLib.source_remove(id);
        this._probeTimers = null;
        for (const window of [...this._cache.keys()])
            this._forget(window, false);
        this._registrar.disconnect(this._registrarId);
        this._registrar.disconnect(this._registrarPidId);
        this._registrar.stop();
        this._registrar = null;
        for (const id of [...this._menubars.keys()])
            this._dropMenubar(id);
        this._a11y.destroy();
        this._a11y = null;
        dropKeyboard();
    }

    getMenuForWindow(metaWindow) {
        if (!this._enabled || !metaWindow)
            return null;
        this._touch(metaWindow);
        let window = metaWindow;
        for (let depth = 0; window && depth <= MAX_TRANSIENT_DEPTH; depth++) {
            const source = this._sourceFor(window);
            if (source)
                return source;
            window = window.get_transient_for?.() ?? null;
        }
        return null;
    }

    // Keeps live sources only for the most recently focused windows.
    _touch(window) {
        this._recent = (this._recent ?? []).filter(w => w !== window);
        this._recent.unshift(window);
        for (const old of this._recent.splice(MAX_LIVE_SOURCES))
            this._forget(old, false);
    }

    // ---- per window --------------------------------------------------------

    _sourceFor(window) {
        const key = this._keyFor(window);
        let entry = this._cache.get(window);
        if (entry && entry.key === key)
            return entry.source;
        if (entry)
            this._forget(window, false);
        entry = {key, source: key ? this._create(window) : null, ids: []};
        this._track(window, entry);
        this._cache.set(window, entry);
        return entry.source;
    }

    // Source key: a different key means a different source.
    _keyFor(window) {
        try {
            const menubar = window.gtk_menubar_object_path;
            const bus = window.gtk_unique_bus_name;
            // An empty one (hamburger-only GTK 3 apps) falls through to the others.
            if (menubar && bus && !this._checkMenubar(window))
                return `gtk:${bus}:${menubar}:${window.gtk_app_menu_object_path ?? ''}`;
            const entry = this._registrarEntry(window);
            if (entry)
                return `dbusmenu:${entry.service}:${entry.path}`;
            // Hamburger-only GTK apps: their standard actions.
            if (bus && (window.gtk_application_object_path || window.gtk_window_object_path))
                return `actions:${bus}:${window.gtk_application_object_path ?? ''}:${window.gtk_window_object_path ?? ''}`;
            // GTK apps without GtkApplication: their menus, through shortcuts.
            if (!bus && isGtkProcess(window.get_pid()))
                return `shortcuts:${window.get_pid()}`;
            // Other apps (Qt without a global menu): their menu bar over AT-SPI.
            if (!bus && isApp(window.get_pid()) && !(this._noA11yBar.get(window.get_pid()) > Date.now()))
                return `a11ymenu:${window.get_pid()}`;
        } catch (e) {
            log.error('reading window menu properties failed:', e);
        }
        return null;
    }

    _create(window) {
        try {
            if (window.gtk_menubar_object_path && window.gtk_unique_bus_name &&
                !this._menubarState(window)?.empty) {
                return new GtkMenuSource({
                    busName: window.gtk_unique_bus_name,
                    menubarPath: window.gtk_menubar_object_path,
                    appMenuPath: window.gtk_app_menu_object_path || null,
                    applicationPath: window.gtk_application_object_path || null,
                    windowPath: window.gtk_window_object_path || null,
                });
            }
            const entry = this._registrarEntry(window);
            if (entry) {
                // Firefox and Chromium (/com/canonical/menu/<n>) fill menus only once
                // opened; Firefox's bookmarks open in a new tab with the middle button.
                const browser = entry.path.startsWith('/com/canonical/menu/');
                const pid = window.get_pid();
                return new DBusMenuSource(entry.service, entry.path, {
                    beforeClick: () => waitForWindowFocus(window),
                    warm: browser,
                    middleClick: browser
                        ? (top, segments) => openBookmarkInNewTab(pid, top, segments) : null,
                });
            }
            if (window.gtk_unique_bus_name) {
                return new ActionsMenuSource({
                    busName: window.gtk_unique_bus_name,
                    applicationPath: window.gtk_application_object_path || null,
                    windowPath: window.gtk_window_object_path || null,
                    readMenu: true,
                    appId: window.gtk_application_id || null,
                    windowPid: window.get_pid(),
                    windowTitle: () => window.get_title(),
                    sendAccel,
                    a11y: this._a11yFor(window),
                });
            }
            if (isGtkProcess(window.get_pid())) {
                return new ActionsMenuSource({pid: window.get_pid(), readMenu: true,
                    appId: window.get_sandboxed_app_id?.() || null,
                    windowTitle: () => window.get_title(), sendAccel,
                    a11y: this._a11yFor(window)});
            }
            if (isApp(window.get_pid()))
                return this._a11yMenu(window);
        } catch (e) {
            log.error('creating a menu source failed:', e);
        }
        return null;
    }

    _menubarState(window) {
        return this._menubars.get(`${window.gtk_unique_bus_name} ${window.gtk_menubar_object_path}`);
    }

    // Whether the window's exported GTK menu bar (and GTK 3 app menu) is known to
    // be empty; not yet known counts as not empty. Asks the app once; an empty
    // one is watched (apps fill it after exporting it) and asked again when it
    // changes, or on a later focus. Windows whose answer changes are looked at again.
    _checkMenubar(window) {
        const bus = window.gtk_unique_bus_name;
        const path = window.gtk_menubar_object_path;
        const id = `${bus} ${path}`;
        let state = this._menubars.get(id);
        if (state?.running || (state && !(state.empty && Date.now() - state.checked > EMPTY_RECHECK_MS)))
            return state.empty;
        if (!state) {
            if (this._menubars.size >= MAX_MENUBAR_CHECKS)
                this._dropMenubar(this._menubars.keys().next().value);
            state = {bus, path, appMenu: window.gtk_app_menu_object_path || null,
                empty: false, checked: 0, running: false, again: false, unwatch: null};
            this._menubars.set(id, state);
        }
        this._askMenubar(id, state);
        return state.empty;
    }

    _askMenubar(id, state) {
        if (state.running) {
            state.again = true;
            return;
        }
        state.running = true;
        state.again = false;
        const {bus, path, appMenu} = state;
        const check = p => (p ? isMenuEmpty(Gio.DBus.session, bus, p, this._cancellable) : Promise.resolve(true));
        Promise.all([check(path), check(appMenu)]).then(([bar, app]) => {
            state.running = false;
            state.checked = Date.now();
            if (!this._enabled || this._menubars.get(id) !== state)
                return;
            // No answer: asked again on the next look.
            if (bar === null || app === null) {
                this._dropMenubar(id);
                return;
            }
            const empty = bar && app;
            if (empty && !state.unwatch) {
                const stops = [path, appMenu].filter(Boolean).map(p =>
                    watchMenu(Gio.DBus.session, bus, p, () => this._askMenubar(id, state)));
                state.unwatch = () => stops.forEach(stop => stop());
            } else if (!empty) {
                state.unwatch?.();
                state.unwatch = null;
            }
            if (state.again)
                this._askMenubar(id, state);
            if (empty === state.empty)
                return;
            state.empty = empty;
            for (const w of global.display.list_all_windows()) {
                if (w.gtk_unique_bus_name !== bus || w.gtk_menubar_object_path !== path)
                    continue;
                this._prefetch(w);
                this._forget(w, false);
                this.emit('menu-changed', w);
            }
        }).catch(e => {
            state.running = false;
            log.error('checking a GTK menu bar failed:', e);
        });
    }

    _dropMenubar(id) {
        this._menubars.get(id)?.unwatch?.();
        this._menubars.delete(id);
    }

    // A menu bar read over AT-SPI; a process without one is not walked again for a while.
    _a11yMenu(window) {
        const a11y = this._a11yFor(window);
        const pid = window.get_pid();
        const source = new A11yMenuSource({bus: this._a11y, findWindow: () => a11y.window(),
            beforeClick: () => waitForWindowFocus(window)});
        const id = source.connect('changed', () => {
            if (!source.isReady())
                return;
            source.disconnect(id);
            if (source.found || !this._enabled)
                return;
            // A new window's app joins the accessibility bus a moment later: one more look.
            if (!this._a11yRetried.has(pid)) {
                if (this._a11yRetried.size > 64)
                    this._a11yRetried.clear();
                this._a11yRetried.add(pid);
                const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, A11Y_RETRY_MS, () => {
                    this._probeTimers?.delete(timer);
                    if (this._cache.get(window)?.source === source) {
                        this._forget(window, false);
                        this.emit('menu-changed', window);
                    }
                    return GLib.SOURCE_REMOVE;
                });
                this._probeTimers.add(timer);
                return;
            }
            if (this._noA11yBar.size > 64)
                this._noA11yBar.clear();
            this._noA11yBar.set(pid, Date.now() + NO_A11Y_BAR_MS);
        });
        return source;
    }

    // AT-SPI access to the window's app (a11y.js): found by the app's pid, the
    // window's pid or (sandboxed apps) the window's systemd scope.
    _a11yFor(window) {
        const bus = this._a11y;
        const app = async pid => {
            const pids = [...new Set([pid, window.get_pid()].filter(isApp))];
            if (!pids.length)
                return null;
            // Flatpak apps reach the bus through a helper in their scope; other
            // scopes hold whatever a launcher started (kitty running kate).
            const scope = await readCgroup(window.get_pid());
            return bus.findApp(pids, /\/app-flatpak-[^/]+\.scope$/.test(scope ?? '') ? scope : null, readCgroup);
        };
        const findWindow = async pid => {
            const root = await app(pid);
            // Its only frame stands for the window only if the app has one window.
            const alone = global.display.list_all_windows()
                .filter(w => w.get_pid() === window.get_pid() && !w.get_transient_for()).length === 1;
            // A root found by scope must name the window.
            return root ? bus.findWindow(root, window.get_title(), alone && !root.byScope) : null;
        };
        return {
            available: async pid => (await app(pid) ? gtkVersion(pid) || gtkVersion(window.get_pid()) : 0),
            window: () => findWindow(window.get_pid()),
            run: async (pid, target) => {
                const win = await findWindow(pid);
                if (!win)
                    return false;
                if (target.kind === 'menubar')
                    return bus.clickMenubar(win, target.trail, target.label);
                return bus.runAction(win, target.action);
            },
        };
    }

    // Registrar entry by X window id, else by process (Wayland apps with no X window).
    _registrarEntry(window) {
        const byXid = this._registrar?.lookup(xidOf(window));
        if (byXid)
            return byXid;
        if (xidOf(window))
            return null;
        try {
            const byPid = this._registrar?.lookupByPid?.(window.get_pid());
            if (byPid)
                return byPid;
            // Flatpak and other sandboxed apps: same systemd scope.
            const cgroup = this._cgroups.get(window);
            if (cgroup === undefined) {
                this._cgroups.set(window, null);
                readCgroup(window.get_pid()).then(cg => {
                    if (!this._enabled)
                        return;
                    this._cgroups.set(window, cg);
                    // Look again by scope: a registered menu, else the probe.
                    if (cg) {
                        this._forget(window, false);
                        this.emit('menu-changed', window);
                    }
                });
                return null;
            }
            const byScope = this._registrar?.lookupByCgroup?.(cgroup);
            if (byScope)
                return byScope;
            // Last resort: a menu the app published but never registered.
            return this._probedMenu(window, cgroup);
        } catch {
            return null;
        }
    }

    // Looks twice (once later) for an unregistered menu in the app scope; see probe.js.
    // Apps with a menu per window (Firefox): looks again when the scope's window
    // count changes, or on a look while paths and windows disagree, and gives
    // each window its own path.
    _probedMenu(window, cgroup) {
        // GtkApplication windows export menus through GTK; nothing to find.
        if (!cgroup || window.gtk_unique_bus_name)
            return null;
        const windows = this._menuWindows(window.get_pid());
        const state = this._probes.get(cgroup);
        if (state)
            state.pid = window.get_pid();
        if (state?.result) {
            if (state.result.paths?.length !== windows.length && (state.count !== windows.length ||
                (!state.timer && Date.now() - state.ran > FOCUS_REPROBE_MS)))
                this._runProbe(cgroup, state, windows.length);
            const path = pathForWindow(state.result, windows, window);
            return path ? {service: state.result.service, path} : null;
        }
        if (state)
            return null;
        const probe = {result: null, tries: 0, count: windows.length, running: false, ran: 0, timer: 0,
            pid: window.get_pid()};
        this._probes.set(cgroup, probe);
        this._runProbe(cgroup, probe, windows.length);
        return null;
    }

    _runProbe(cgroup, probe, count) {
        if (probe.running)
            return;
        probe.running = true;
        probe.count = count;
        probe.tries++;
        probe.ran = Date.now();
        probeMenuInScope(cgroup, this._cancellable, this._pidCache).then(found => {
            probe.running = false;
            if (!this._enabled || this._probes.get(cgroup) !== probe)
                return;
            const before = JSON.stringify(probe.result);
            // Nothing found drops an old result too (the app restarted in its
            // scope); the next look starts over.
            if (!found && probe.result) {
                this._probes.delete(cgroup);
                for (const w of this._menuWindows(probe.pid)) {
                    this._forget(w, false);
                    this.emit('menu-changed', w);
                }
                return;
            }
            if (found)
                probe.result = found;
            if (JSON.stringify(found) !== before) {
                for (const w of this._menuWindows(probe.pid)) {
                    this._forget(w, false);
                    this.emit('menu-changed', w);
                }
            }
            // Paths lag behind windows (a new window exports its menu a moment
            // later, a closed one drops it up to seconds later): quick looks, then slower ones.
            if (probe.lateFor !== count) {
                probe.lateFor = count;
                probe.lateTries = 0;
            }
            const late = found && found.paths.length !== this._menuWindows(probe.pid).length
                ? probe.lateTries++ : LATE_TRIES + SLOW_TRIES;
            let delay = 0;
            if (late < LATE_TRIES)
                delay = LATE_RETRY_MS;
            else if (late < LATE_TRIES + SLOW_TRIES)
                delay = SLOW_RETRY_MS;
            else if (!found && !probe.result && probe.tries < 2)
                delay = PROBE_RETRY_MS;
            if (delay && !probe.timer) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    this._probeTimers.delete(id);
                    probe.timer = 0;
                    this._runProbe(cgroup, probe, this._menuWindows(probe.pid).length);
                    return GLib.SOURCE_REMOVE;
                });
                probe.timer = id;
                this._probeTimers.add(id);
            }
        }).catch(() => {
            probe.running = false;
        });
    }

    // The process's windows that may have a menu bar, oldest first (all of them,
    // focused or not; no dialogs, no Firefox Picture-in-Picture: on Wayland it
    // is a plain window, known by its title).
    _menuWindows(pid) {
        return global.display.list_all_windows()
            .filter(w => w.get_pid() === pid && pid > 0 && !w.get_transient_for() &&
                w.get_window_type() === Meta.WindowType.NORMAL && !w.skip_taskbar &&
                !PIP_TITLES.test(w.get_title() ?? '') && !w.gtk_unique_bus_name)
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
    }

    _track(window, entry) {
        if (entry.ids.length)
            return;
        const changed = () => this._refresh(window);
        for (const prop of GTK_PROPS)
            entry.ids.push(window.connect(`notify::${prop}`, changed));
        entry.ids.push(window.connect('unmanaged', () => {
            this._forget(window, true);
            // Its menu path goes away: the scope's other windows look again.
            const cgroup = this._cgroups.get(window);
            const probe = cgroup && this._probes.get(cgroup);
            if (probe?.result)
                this._runProbe(cgroup, probe, this._menuWindows(probe.pid).filter(w => w !== window).length);
        }));
    }

    _refresh(window) {
        const entry = this._cache.get(window);
        if (!entry || entry.key === this._keyFor(window))
            return;
        this._forget(window, false);
        this.emit('menu-changed', window);
    }

    _forget(window, notify) {
        const entry = this._cache.get(window);
        if (!entry)
            return;
        this._cache.delete(window);
        for (const id of entry.ids) {
            try {
                window.disconnect(id);
            } catch {}
        }
        try {
            entry.source?.destroy();
        } catch (e) {
            log.error('destroying a menu source failed:', e);
        }
        if (notify)
            this.emit('menu-changed', window);
    }

    _onRegistrarChanged(xid) {
        for (const window of global.display.list_all_windows()) {
            if (xidOf(window) !== xid)
                continue;
            this._forget(window, false);
            this.emit('menu-changed', window);
        }
    }

    _onPidChanged(pid) {
        for (const window of global.display.list_all_windows()) {
            if (xidOf(window))
                continue;
            // The registrant may be a sandbox proxy (other pid): recheck every Wayland window.
            const before = this._cache.get(window)?.key;
            if (before !== undefined && before === this._keyFor(window))
                continue;
            this._forget(window, false);
            this.emit('menu-changed', window);
        }
    }
}
