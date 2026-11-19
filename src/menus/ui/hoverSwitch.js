import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

// While a bar menu is open, GNOME opens any other one the pointer enters
// (PopupMenuManager._changeMenu on ENTER). With 'menus-switch-on-hover' off,
// only a click switches: the press that closes the open menu opens the one
// under it. Keyboard moves between menus (key focus on the new button) still work.

const KEY = 'menus-switch-on-hover';

export class HoverSwitch {
    constructor(settings) {
        this._settings = settings;
        this._managers = new Map(); // manager -> [[menu, id]]
        this._idles = new Set();
    }

    // Takes over `manager`'s menu switching until destroy().
    add(manager) {
        if (!manager || this._managers.has(manager))
            return;
        const handlers = [];
        this._managers.set(manager, handlers);
        const proto = PopupMenu.PopupMenuManager.prototype;
        manager._changeMenu = newMenu => {
            // Keyboard moves put the key focus on the new menu's button first.
            if (this._hover() || newMenu.sourceActor?.contains(global.stage.get_key_focus()))
                proto._changeMenu.call(manager, newMenu);
        };
        manager.addMenu = (menu, position) => {
            proto.addMenu.call(manager, menu, position);
            this._watch(manager, menu, handlers);
        };
        for (const menu of manager._menus ?? [])
            this._watch(manager, menu, handlers);
    }

    destroy() {
        for (const [manager, handlers] of this._managers) {
            delete manager._changeMenu;
            delete manager.addMenu;
            for (const [menu, id] of handlers) {
                try {
                    menu.disconnect(id);
                } catch {}
            }
        }
        this._managers.clear();
        for (const id of this._idles)
            GLib.source_remove(id);
        this._idles.clear();
    }

    _hover() {
        try {
            return this._settings.get_boolean(KEY);
        } catch {
            return true;
        }
    }

    _watch(manager, menu, handlers) {
        if (handlers.some(([m]) => m === menu))
            return;
        const id = menu.connect('open-state-changed', (_m, open) => {
            if (open || this._hover())
                return;
            // Closed by a press (no current event here in GNOME 48: read the pointer).
            const [x, y, mods] = global.get_pointer();
            if (!(mods & Clutter.ModifierType.BUTTON1_MASK))
                return;
            const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            const other = manager._findMenuForSource(target);
            if (!other || other === menu)
                return;
            // After the press is done: if its button got it, the menu is open already.
            const idle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._idles.delete(idle);
                if (!other.isOpen)
                    other.open(BoxPointer.PopupAnimation.FULL);
                return GLib.SOURCE_REMOVE;
            });
            this._idles.add(idle);
        });
        handlers.push([menu, id]);
        menu.connect('destroy', () => {
            const i = handlers.findIndex(([m]) => m === menu);
            if (i >= 0)
                handlers.splice(i, 1);
        });
    }
}
