// Renders MenuItems (../model.js) into GNOME Shell popup menus.
//
//   fillPopupMenu(popupMenu, source, items) -> PopupBaseMenuItem[]
//
// `popupMenu` is any PopupMenu.PopupMenuBase (PopupMenu, PopupSubMenu,
// PopupMenuSection). Invisible items are skipped, separators are tidied,
// toggles become ornaments, accelerators are shown on the right, submenus
// expand in place (nested ones too) and call source.aboutToShow() when they
// open. Activating an item calls source.activate(item). Every call into the
// source is guarded: a broken app menu only logs. Used by the menu bar and by
// the status-tray module for app indicator menus; keep the signature stable.
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {makeLogger} from '../../shared/log.js';
import {stripMnemonic, mnemonicOf, tidyItems} from './logic.js';

const log = makeLogger('menu-ui');
const MAX_DEPTH = 12;

// A plain menu entry: ornament, optional icon, label, optional accelerator.
export const BananaMenuItem = GObject.registerClass(
class BananaMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init({label = '', icon = null, accel = null, mnemonic = null, styleClass = null} = {}) {
        super._init({style_class: styleClass});
        this.add_style_class_name('banana-menu-ui-item');
        this._bananaMnemonic = mnemonic;
        if (icon) {
            this._icon = new St.Icon({gicon: icon, style_class: 'popup-menu-icon'});
            this.add_child(this._icon);
        }
        this.label = new St.Label({
            text: label,
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label);
        this.label_actor = this.label;
        if (accel) {
            this._accel = new St.Label({
                text: accel,
                style_class: 'banana-menu-ui-accel',
                // Dimmed like a secondary label, in light and dark themes.
                opacity: 150,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this.add_child(this._accel);
        }
    }
});

// A submenu that expands in place. Unlike the stock item it can be nested:
// opening it only closes its open siblings, not its parent.
export const BananaSubMenuItem = GObject.registerClass(
class BananaSubMenuItem extends PopupMenu.PopupSubMenuMenuItem {
    _init({label = '', icon = null, mnemonic = null} = {}) {
        super._init(label, !!icon);
        this.add_style_class_name('banana-menu-ui-submenu-item');
        if (icon)
            this.icon.gicon = icon;
        this._bananaMnemonic = mnemonic;
        this._bananaOnOpen = null;
        this.menu.actor.add_style_class_name('banana-menu-ui-submenu');
    }

    _subMenuOpenStateChanged(menu, open) {
        if (!open) {
            try {
                this._bananaOnClose?.();
            } catch (e) {
                log.error('submenu close failed:', e);
            }
        }
        // A first-level submenu keeps the stock behavior, so the top menu
        // knows which submenu is open (keyboard navigation, closing).
        if (!(this._parent instanceof PopupMenu.PopupSubMenu)) {
            super._subMenuOpenStateChanged(menu, open);
            return;
        }
        if (open) {
            this.add_style_pseudo_class('open');
            this.add_style_pseudo_class('checked');
            this.add_accessible_state(Atk.StateType.EXPANDED);
            for (const sibling of this._parent?._getMenuItems?.() ?? []) {
                if (sibling !== this && sibling instanceof PopupMenu.PopupSubMenuMenuItem &&
                    sibling.menu.isOpen)
                    sibling.menu.close(true);
            }
        } else {
            this.remove_style_pseudo_class('open');
            this.remove_style_pseudo_class('checked');
            this.remove_accessible_state(Atk.StateType.EXPANDED);
        }
    }

    _setOpenState(open) {
        if (open && !this.menu.isOpen) {
            try {
                this._bananaOnOpen?.();
            } catch (e) {
                log.error('submenu open failed:', e);
            }
        }
        super._setOpenState(open);
    }
});

function addPlaceholder(menu, text) {
    const item = new BananaMenuItem({label: text, styleClass: 'banana-menu-ui-placeholder'});
    item.setSensitive(false);
    menu.addMenuItem(item);
    return item;
}

function safeActivate(source, item) {
    try {
        source.activate(item);
    } catch (e) {
        log.error(`activating "${item?.label}" failed:`, e);
    }
}

function renderOne(menu, source, item, hasToggles, depth) {
    if (item.type === 'separator') {
        const sep = new PopupMenu.PopupSeparatorMenuItem();
        menu.addMenuItem(sep);
        return sep;
    }
    const label = stripMnemonic(item.label);
    const mnemonic = mnemonicOf(item.label);
    const icon = item.icon ?? null;

    if (item.type === 'submenu') {
        if (depth >= MAX_DEPTH)
            return null;
        const sub = new BananaSubMenuItem({label, icon, mnemonic});
        sub._bananaItem = item;
        menu.addMenuItem(sub);
        if (hasToggles)
            sub.setOrnament(PopupMenu.Ornament.NONE);
        renderChildren(sub.menu, source, item, depth + 1);
        sub._bananaOnOpen = () => refreshOnOpen(sub.menu, source, item, depth + 1);
        sub._bananaOnClose = () => source.aboutToHide?.(item);
        // A nested submenu closes with the submenu that holds it.
        if (menu instanceof PopupMenu.PopupSubMenu) {
            menu.connectObject('open-state-changed', (m, open) => {
                if (!open)
                    sub.menu.close(false);
            }, sub);
        }
        if (item.enabled === false)
            sub.setSensitive(false);
        return sub;
    }

    const entry = new BananaMenuItem({label, icon, accel: item.accel ?? null, mnemonic});
    entry._bananaItem = item;
    if (item.toggle === 'checkbox' && item.toggled)
        entry.setOrnament(PopupMenu.Ornament.CHECK);
    else if (item.toggle === 'radio' && item.toggled)
        entry.setOrnament(PopupMenu.Ornament.DOT);
    else if (hasToggles)
        entry.setOrnament(PopupMenu.Ornament.NONE);
    if (item.toggle)
        entry.accessible_role = item.toggle === 'radio'
            ? Atk.Role.RADIO_MENU_ITEM : Atk.Role.CHECK_MENU_ITEM;
    if (item.enabled === false)
        entry.setSensitive(false);
    entry.connect('activate', () => safeActivate(source, item));
    menu.addMenuItem(entry);
    return entry;
}

function renderList(menu, source, items, depth) {
    const shown = tidyItems(items);
    const hasToggles = shown.some(i => i.toggle);
    const out = [];
    for (const item of shown) {
        try {
            const actor = renderOne(menu, source, item, hasToggles, depth);
            if (actor)
                out.push(actor);
        } catch (e) {
            log.error(`rendering "${item?.label}" failed:`, e);
        }
    }
    return out;
}

function renderChildren(menu, source, item, depth) {
    const out = renderList(menu, source, item.children ?? [], depth);
    // An empty submenu would refuse to open; aboutToShow may fill it later.
    if (!out.some(a => !(a instanceof PopupMenu.PopupSeparatorMenuItem)))
        addPlaceholder(menu, _('Empty'));
    return out;
}

// Asks the source to update `item` before it opens and re-renders `menu`
// when the children changed. Returns the promise (resolves to a boolean).
export function refreshOnOpen(menu, source, item, depth = 1) {
    watch(menu);
    const generation = (menu._bananaGeneration ?? 0) + 1;
    menu._bananaGeneration = generation;
    let promise;
    try {
        promise = Promise.resolve(source.aboutToShow(item));
    } catch (e) {
        log.error(`aboutToShow("${item?.label}") failed:`, e);
        return Promise.resolve(false);
    }
    return promise.then(changed => {
        if (!changed || menu._bananaGeneration !== generation || menu._bananaDestroyed)
            return false;
        const focus = global.stage.get_key_focus();
        const hadFocus = !!focus && menu.box.contains(focus);
        menu.removeAll();
        renderChildren(menu, source, item, depth);
        if (hadFocus)
            menu.box.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
        return true;
    }).catch(e => {
        log.error(`aboutToShow("${item?.label}") failed:`, e);
        return false;
    });
}

// Remembers when a menu is destroyed, so late aboutToShow answers are dropped.
function watch(menu) {
    if (menu._bananaWatched)
        return;
    menu._bananaWatched = true;
    menu.connect('destroy', () => {
        menu._bananaDestroyed = true;
    });
}

// Renders `items` into `popupMenu` (appends). Returns the created items.
export function fillPopupMenu(popupMenu, source, items) {
    watch(popupMenu);
    return renderList(popupMenu, source, items, 0);
}

// Renders the children of a top-level `item` into `menu` without asking the
// app anything (no aboutToShow), for menus drawn ahead of time.
export function renderTopMenu(menu, source, item) {
    watch(menu);
    renderChildren(menu, source, item, 1);
}

// Renders the children of a top-level `item` into `menu`, with a placeholder
// when it has none yet, then calls aboutToShow and re-renders on change.
export function fillTopMenu(menu, source, item) {
    watch(menu);
    renderChildren(menu, source, item, 1);
    return refreshOnOpen(menu, source, item, 1);
}

// Renders a list of built-in actions (app, window and desktop menus):
//   {label, run, sensitive, ornament, accel} or {separator: true}
export function fillActions(menu, actions) {
    const out = [];
    for (const action of actions) {
        if (action.separator) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            continue;
        }
        const entry = new BananaMenuItem({
            label: action.label,
            accel: action.accel ?? null,
            mnemonic: action.mnemonic ?? null,
        });
        if (action.ornament !== undefined)
            entry.setOrnament(action.ornament);
        if (action.sensitive === false)
            entry.setSensitive(false);
        entry.connect('activate', () => {
            try {
                action.run();
            } catch (e) {
                log.error(`"${action.label}" failed:`, e);
            }
        });
        menu.addMenuItem(entry);
        out.push(entry);
    }
    return out;
}
