import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// Contract between the menu backend and UI; neither imports the other's internals.
// MenuItem: {id (unique per source), type ('normal' | 'separator' | 'submenu'),
// label ('_' marks the mnemonic, '__' is a literal '_'), enabled, visible,
// toggle (null | 'checkbox' | 'radio'), toggled, icon (Gio.Icon | null),
// accel ('Ctrl+Shift+S' | null), action ('app.about' | null, finds About/Settings
// without labels), children (submenus; may be empty until aboutToShow)}.
// MenuSource: one window's menu bar. getRoot() returns new objects after each
// 'changed': keep ids, not objects; aboutToShow() fills item.children in place.
export class MenuSource extends Signals.EventEmitter {
    // Top-level items, one per bar menu (normally submenus).
    getRoot() {
        return [];
    }

    // Runs the item's action; `item` comes from the getRoot() tree.
    activate(_item) {}

    // The item was clicked with the middle button (Firefox: a bookmark opens
    // in a new tab). Optional: sources with nothing special activate it.
    activateMiddle(item) {
        this.activate(item);
    }

    // Call before a submenu opens; resolves true if its children changed.
    async aboutToShow(_item) {
        return false;
    }

    // Call when a submenu closes (DBusMenu 'closed', GTK resets the action). Optional.
    aboutToHide(_item) {}

    // Optional: whether a submenu showing nothing may still be filled by the
    // app once opened (the UI then waits a moment before showing it).
    mayFill(_item) {
        return false;
    }

    // Optional: the GTK 3 app menu items for the app-name menu, or null.
    getAppMenu() {
        return null;
    }

    // Signal 'changed': the tree changed; the UI re-reads getRoot().
    destroy() {}
}

// Removes mnemonic markers: '_File' -> 'File', 'a__b' -> 'a_b'.
export function stripMnemonic(label) {
    return (label ?? '').replace(/__/g, '\u0000').replace(/_/g, '').replace(/\u0000/g, '_');
}

// The mnemonic character in lower case, or null: '_File' -> 'f'.
export function mnemonicOf(label) {
    const m = (label ?? '').replace(/__/g, '').match(/_(.)/);
    return m ? m[1].toLowerCase() : null;
}
