import Meta from 'gi://Meta';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Connections} from '../shared/signals.js';
import {makeLogger} from '../shared/log.js';
import {Timers} from './util.js';

const log = makeLogger('appearance:windows');
const DEBOUNCE = 80;

const IGNORED_TYPES = new Set([
    Meta.WindowType.DESKTOP,
    Meta.WindowType.DOCK,
    Meta.WindowType.SPLASHSCREEN,
    Meta.WindowType.TOOLTIP,
    Meta.WindowType.NOTIFICATION,
    Meta.WindowType.DND,
    Meta.WindowType.DROPDOWN_MENU,
    Meta.WindowType.POPUP_MENU,
    Meta.WindowType.COMBO,
    Meta.WindowType.OVERRIDE_OTHER,
]);

// Watches windows on the primary monitor's active workspace: touching (a
// maximized window), touchingWindow (focused one first, else topmost),
// hasWindows, overview. Emits 'changed' (debounced) and 'geometry-changed'.
export class WindowWatcher extends Signals.EventEmitter {
    constructor() {
        super();
        this._connections = new Connections();
        this._windowConnections = new Map();
        this._timers = new Timers();
        this.touching = false;
        this.touchingWindow = null;
        this.hasWindows = false;
        this.overview = Main.overview.visible;

        const c = this._connections;
        c.connect(global.display, 'window-created', (_d, w) => {
            this._watch(w);
            this.queue();
        });
        c.connect(global.display, 'notify::focus-window', () => this.queue());
        c.connect(global.display, 'in-fullscreen-changed', () => this.queue());
        c.connect(global.display, 'restacked', () => this.queue());
        c.connect(global.workspace_manager, 'active-workspace-changed', () => this.queue());
        c.connect(Main.layoutManager, 'monitors-changed', () => this.queue());
        c.connect(Main.layoutManager.panelBox, 'notify::height', () => this.queue());
        c.connect(Main.overview, 'showing', () => {
            this.overview = true;
            this._update();
        });
        // On 'hiding', as the Shell drops the panel's :overview style there.
        c.connect(Main.overview, 'hiding', () => {
            this.overview = false;
            this._update();
        });

        for (const actor of global.get_window_actors())
            this._watch(actor.meta_window);
        this._update();
    }

    _watch(window) {
        if (!window || this._windowConnections.has(window))
            return;
        const ids = [
            'position-changed', 'size-changed', 'workspace-changed', 'shown',
            'notify::minimized', 'notify::fullscreen', 'notify::on-all-workspaces',
        ].map(sig => window.connect(sig, () => this._windowChanged(window)));
        // Maximizing changes the bar at once, without waiting for the debounce.
        for (const sig of ['notify::maximized-vertically', 'notify::maximized-horizontally'])
            ids.push(window.connect(sig, () => this._windowChanged(window, 0)));
        ids.push(window.connect('unmanaged', () => {
            this._unwatch(window);
            this.queue();
        }));
        this._windowConnections.set(window, ids);
    }

    _unwatch(window) {
        const ids = this._windowConnections.get(window);
        if (!ids)
            return;
        for (const id of ids) {
            try {
                window.disconnect(id);
            } catch {}
        }
        this._windowConnections.delete(window);
        if (this.touchingWindow === window)
            this.touchingWindow = null;
    }

    _windowChanged(window, delay = DEBOUNCE) {
        if (window === this.touchingWindow)
            this.emit('geometry-changed');
        this.queue(delay);
    }

    queue(delay = DEBOUNCE) {
        this._timers.add('update', delay, () => this._update());
    }

    static isRelevant(window, workspace, monitorIndex) {
        if (!window || window.minimized || window.is_hidden() || window.is_override_redirect())
            return false;
        if (IGNORED_TYPES.has(window.get_window_type()))
            return false;
        // Desktop-icon helpers are normal windows that skip the taskbar.
        if (window.skip_taskbar && !window.get_transient_for())
            return false;
        if (window.get_monitor() !== monitorIndex)
            return false;
        if (!window.located_on_workspace(workspace))
            return false;
        return window.showing_on_its_workspace();
    }

    _update() {
        this._timers.remove('update');
        let touching = false, touchingWindow = null, hasWindows = false;
        try {
            [touching, touchingWindow, hasWindows] = this._compute();
        } catch (e) {
            log.error('window check failed', e);
        }
        if (this.overview)
            touching = false;
        if (touching === this.touching && touchingWindow === this.touchingWindow &&
            hasWindows === this.hasWindows)
            return;
        this.touching = touching;
        this.touchingWindow = touchingWindow;
        this.hasWindows = hasWindows;
        this.emit('changed');
    }

    _compute() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return [false, null, false];
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.display.sort_windows_by_stacking(
            [...this._windowConnections.keys()].filter(w =>
                WindowWatcher.isRelevant(w, workspace, monitor.index)));
        if (windows.length === 0)
            return [false, null, false];

        // Only maximized windows color the bar, not tiled or full-screen ones.
        const touchers = windows.filter(w =>
            w.maximized_vertically && w.maximized_horizontally && !w.fullscreen);
        const focus = global.display.focus_window;
        const touchingWindow = touchers.includes(focus) ? focus : touchers.at(-1) ?? null;
        return [touchers.length > 0, touchingWindow, true];
    }

    destroy() {
        this._timers.clear();
        this._connections.disconnectAll();
        for (const window of [...this._windowConnections.keys()])
            this._unwatch(window);
        this.touchingWindow = null;
    }
}
