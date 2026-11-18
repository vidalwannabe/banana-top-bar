import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// Finds the exported menu bar of each window. See ARCHITECTURE.md.
// Signals: 'menu-changed' (backend, metaWindow) when a window's MenuSource
// appears, is replaced or goes away.
export class MenuBackend extends Signals.EventEmitter {
    enable() {}

    // MenuSource for the window, or null when the app exports no menu.
    getMenuForWindow(_metaWindow) {
        return null;
    }

    disable() {}
}
