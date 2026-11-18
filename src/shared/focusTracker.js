import Shell from 'gi://Shell';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Connections} from './signals.js';

// One shared source of truth for "which app and window are in front".
// Signal 'changed' (tracker) fires when either one changes.
// The focused window is null on the desktop or in the overview; `app` then
// falls back to null as well, so menus can show the desktop menu.
export class FocusTracker extends Signals.EventEmitter {
    constructor() {
        super();
        this._connections = new Connections();
        this._window = null;
        this._app = null;
        this._windowTracker = Shell.WindowTracker.get_default();
        this._connections.connect(global.display, 'notify::focus-window', () => this._update());
        this._connections.connect(this._windowTracker, 'notify::focus-app', () => this._update());
        this._connections.connect(Main.overview, 'showing', () => this._update());
        this._connections.connect(Main.overview, 'hidden', () => this._update());
        this._update();
    }

    get window() {
        return this._window;
    }

    get app() {
        return this._app;
    }

    _update() {
        let window = global.display.focus_window;
        if (window && window.skip_taskbar && window.get_window_type() !== 0 /* NORMAL */)
            window = window.get_transient_for?.() ?? null;
        const app = window ? this._windowTracker.get_window_app(window) : null;
        if (window === this._window && app === this._app)
            return;
        this._window = window;
        this._app = app;
        this.emit('changed');
    }

    destroy() {
        this._connections.disconnectAll();
        this._window = null;
        this._app = null;
    }
}
