import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// The contract between the menu backend (src/menus/backend/) and the menu UI
// (src/menus/ui/). The backend turns DBusMenu and GMenuModel menus into this
// format; the UI only ever reads this format. Neither side imports the other's
// internals.
//
// MenuItem (plain object):
//   id:        string, unique inside one MenuSource
//   type:      'normal' | 'separator' | 'submenu'
//   label:     string; '_' marks the mnemonic ('_File'), '__' is a literal '_'
//   enabled:   boolean
//   visible:   boolean
//   toggle:    null | 'checkbox' | 'radio'
//   toggled:   boolean (only meaningful when toggle is set)
//   icon:      Gio.Icon | null
//   accel:     string | null, display form such as 'Ctrl+Shift+S'
//   action:    string | null, optional, the app's action name ('app.about'),
//              so the UI can find About/Settings without matching labels
//   children:  MenuItem[] (submenus; may be empty until aboutToShow resolves)
//
// MenuSource: one app window's menu bar.
// After each 'changed', getRoot() returns new MenuItem objects: keep ids, not
// objects, across changes. aboutToShow() updates `item.children` in place.
export class MenuSource extends Signals.EventEmitter {
    // Top-level items, one per menu in the bar (File, Edit, ...). Each one
    // normally has type 'submenu'.
    getRoot() {
        return [];
    }

    // Runs the item's action. `item` is an object returned by getRoot() or a
    // descendant of one.
    activate(_item) {}

    // Call right before a submenu opens. Resolves to true when the submenu's
    // children changed (the UI then re-reads `item.children`).
    async aboutToShow(_item) {
        return false;
    }

    // Call when a submenu closes (DBusMenu sends the 'closed' event; GTK
    // resets the submenu action). Optional for sources.
    aboutToHide(_item) {}

    // Optional: items of the GTK 3 app menu, for the UI's app-name menu.
    // Sources without one return null.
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
