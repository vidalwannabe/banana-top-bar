// Renders MenuItems into Shell popup menus. Submenus expand in place (nested too)
// and call aboutToShow(); every source call is guarded, so a broken app menu only
// logs. Also used by the status tray: keep fillPopupMenu's signature stable.
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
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
            style_class: 'banana-menu-ui-item-label',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Long labels (bookmark titles) end in "…" instead of widening the menu.
        this.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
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

// GNOME eases a submenu's height (250 ms) but changes the menu's width at once,
// so a submenu with long labels widened it in one jump. The top menu's width
// follows the same curve. What changes in one frame (a submenu opening closes
// its siblings) is measured together, once, before the frame is drawn.
const SUBMENU_EASE_MS = 250;
const FILL_WAIT_MS = 300; // see BananaSubMenuItem._openWhenFilled
const FILL_POLL_MS = 25;
const widthChanges = new Map(); // top menu box -> {from, subs: Map(submenu actor -> open)}

function easeMenuWidth(item, open) {
    const box = item._getTopMenu?.()?.box;
    if (!box?.mapped)
        return;
    let change = widthChanges.get(box);
    if (!change) {
        change = {from: box.width, subs: new Map(), dead: false};
        const destroyId = box.connect('destroy', () => (change.dead = true));
        widthChanges.set(box, change);
        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            widthChanges.delete(box);
            if (change.dead)
                return GLib.SOURCE_REMOVE;
            box.disconnect(destroyId);
            try {
                applyMenuWidth(box, change);
            } catch (e) {
                log.error('easing the menu width failed:', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }
    change.subs.set(item.menu.actor, open);
}

function applyMenuWidth(box, {from, subs}) {
    box.remove_transition('width');
    box.set_width(-1);
    // GNOME animates only when asked to and animations are on: follow it.
    if (!box.mapped || ![...subs.keys()].some(a => a.get_transition('height')))
        return;
    // The width once the closing submenus are gone and the opening ones shown.
    const was = [...subs.keys()].map(a => [a, a.visible]);
    for (const [actor, open] of subs)
        actor.visible = open;
    const [, to] = box.get_preferred_width(-1);
    for (const [actor, visible] of was)
        actor.visible = visible;
    if (Math.abs(to - from) < 1)
        return;
    box.width = from;
    box.ease({
        width: to,
        duration: SUBMENU_EASE_MS,
        mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        onStopped: () => box.set_width(-1),
    });
}

// Expands in place and can nest: opening it closes only its siblings, not its parent.
export const BananaSubMenuItem = GObject.registerClass(
class BananaSubMenuItem extends PopupMenu.PopupSubMenuMenuItem {
    _init({label = '', icon = null, mnemonic = null} = {}) {
        super._init(label, !!icon);
        this.label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.add_style_class_name('banana-menu-ui-submenu-item');
        if (icon)
            this.icon.gicon = icon;
        this._bananaMnemonic = mnemonic;
        this._bananaOnOpen = null;
        this._fillWaitId = 0;
        this.menu.actor.add_style_class_name('banana-menu-ui-submenu');
        this.connect('destroy', () => this._cancelFillWait());
    }

    _subMenuOpenStateChanged(menu, open) {
        easeMenuWidth(this, open);
        if (!open) {
            try {
                this._bananaOnClose?.();
            } catch (e) {
                log.error('submenu close failed:', e);
            }
        }
        // First-level submenus keep stock behavior, so the top menu tracks the open one.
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
        this._cancelFillWait();
        if (open && !this.menu.isOpen) {
            // Asked before aboutToShow, which counts the submenu as opened.
            const mayFill = !!this._bananaMayFill?.();
            try {
                this._bananaOnOpen?.(); // redraws it first if it is out of date
            } catch (e) {
                log.error('submenu open failed:', e);
            }
            if (mayFill && !this._hasItems()) {
                this._openWhenFilled();
                return;
            }
        }
        super._setOpenState(open);
    }

    _hasItems() {
        return this.menu._getMenuItems().some(i => i._bananaItem);
    }

    // A submenu the app fills only once opened (Firefox, before the warm-up got
    // to it) opens with its items, FILL_WAIT_MS at most, rather than as "Empty"
    // changing under the pointer.
    _openWhenFilled() {
        const end = GLib.get_monotonic_time() + FILL_WAIT_MS * 1000;
        this._fillWaitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FILL_POLL_MS, () => {
            if (!this._hasItems() && GLib.get_monotonic_time() < end)
                return GLib.SOURCE_CONTINUE;
            this._fillWaitId = 0;
            if (this._getTopMenu?.()?.isOpen)
                this.setSubmenuShown(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelFillWait() {
        if (this._fillWaitId)
            GLib.source_remove(this._fillWaitId);
        this._fillWaitId = 0;
    }
});

function addPlaceholder(menu, text) {
    const item = new BananaMenuItem({label: text, styleClass: 'banana-menu-ui-placeholder'});
    item.setSensitive(false);
    menu.addMenuItem(item);
    return item;
}

// A middle click (also a three-finger tap on a touchpad) goes to
// activateMiddle (Firefox: a bookmark opens in a new tab).
function safeActivate(source, item, event = null) {
    try {
        const type = event?.type?.();
        const middle = (type === Clutter.EventType.BUTTON_RELEASE ||
            type === Clutter.EventType.BUTTON_PRESS) &&
            event.get_button() === Clutter.BUTTON_MIDDLE;
        if (middle && source.activateMiddle)
            source.activateMiddle(item);
        else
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
        sub._bananaOnOpen = () => refreshOnOpen(sub.menu, source, sub._bananaItem, depth + 1);
        sub._bananaMayFill = () => source.mayFill?.(sub._bananaItem) ?? false;
        sub._bananaOnClose = () => source.aboutToHide?.(sub._bananaItem);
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
    entry.connect('activate', (_entry, event) => safeActivate(source, entry._bananaItem, event));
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
    menu._bananaDrawnSig = childrenSignature(item.children); // see refreshOnOpen
    // An empty submenu would refuse to open; aboutToShow may fill it later.
    if (!out.some(a => !(a instanceof PopupMenu.PopupSeparatorMenuItem)))
        addPlaceholder(menu, _('Empty'));
    return out;
}

// Runs aboutToShow before `item` opens; re-renders `menu` if its children changed.
// `item` in the source's current tree: by id, else by label (Firefox
// renumbers items on every update), shallowest match first.
function findItem(items, item) {
    let level = items ?? [];
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth++) {
        const hit = level.find(it => it.id === item.id) ??
            level.find(it => it.label === item.label && it.type === item.type);
        if (hit)
            return hit;
        level = level.flatMap(it => it.children ?? []);
    }
    return null;
}

// Direct children only, without ids: a filled grandchild or renumbered items
// (Firefox) must not redraw, and so close, an open submenu.
function childrenSignature(items) {
    return (items ?? []).map(i =>
        `${i.type}|${i.label}|${i.enabled !== false}|${i.visible !== false}|${i.toggled ? 1 : 0}`)
        .join(';');
}

// Points the drawn items at `fresh` (same shape, new ids), recursing into
// open submenus, so clicks reach the current ids without a redraw.
function rebind(menu, fresh, depth = 0) {
    const drawn = menu._getMenuItems().filter(i => i._bananaItem);
    const items = tidyItems(fresh).filter(i => i.type !== 'separator');
    drawn.forEach((widget, k) => {
        const it = items[k];
        if (!it)
            return;
        widget._bananaItem = it;
        if (depth < MAX_DEPTH && it.children?.length && widget.menu?.isOpen)
            rebind(widget.menu, it.children, depth + 1);
    });
}

// What a drawn item shows (its icon aside): equal keys can be rebound.
function drawnKey(i) {
    return `${i.type}|${i.label}|${i.enabled !== false}|${i.toggle ?? ''}|${i.toggled ? 1 : 0}|${i.accel ?? ''}`;
}

// Like rebind() through every level, open or not, when the drawn items show
// exactly `fresh`; else changes nothing and returns false (redraw instead).
function rebindAll(menu, fresh, depth, out) {
    const drawn = menu._getMenuItems().filter(i => i._bananaItem);
    const items = tidyItems(fresh).filter(i => i.type !== 'separator');
    if (drawn.length !== items.length)
        return false;
    for (let k = 0; k < items.length; k++) {
        const widget = drawn[k], it = items[k];
        if (drawnKey(widget._bananaItem) !== drawnKey(it))
            return false;
        out.push([widget, it]);
        if (it.type === 'submenu' && widget.menu &&
            !rebindAll(widget.menu, it.children ?? [], depth + 1, out))
            return false;
    }
    return true;
}

// Points a drawn top-level menu at `item` (same menu, new ids: Firefox renumbers
// every item on each update), so it need not be redrawn. False when it differs.
export function rebindTopMenu(menu, item) {
    const pairs = [];
    if (!rebindAll(menu, item.children ?? [], 1, pairs))
        return false;
    for (const [widget, it] of pairs)
        widget._bananaItem = it;
    return true;
}

// Apps such as Firefox fill a submenu only after it opened and send it a
// moment later: redraw the open menu when its own children change.
function followWhileOpen(menu, source, item, depth) {
    if (menu._bananaFollow)
        return;
    let idleId = 0;
    const redraw = () => {
        idleId = 0;
        if (menu._bananaDestroyed)
            return GLib.SOURCE_REMOVE;
        let fresh = null;
        try {
            fresh = findItem(source.getRoot(), item);
        } catch {}
        if (!fresh)
            return GLib.SOURCE_REMOVE;
        const sig = childrenSignature(fresh.children);
        if (sig === menu._bananaShownSig) {
            rebind(menu, fresh.children);
            return GLib.SOURCE_REMOVE;
        }
        menu._bananaShownSig = sig;
        menu.removeAll();
        renderChildren(menu, source, fresh, depth);
        return GLib.SOURCE_REMOVE;
    };
    const changedId = source.connect('changed', () => {
        if (!idleId)
            idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, redraw);
    });
    const top = menu._getTopMenu?.() ?? menu;
    const stop = () => {
        if (!menu._bananaFollow)
            return;
        menu._bananaFollow = null;
        try {
            source.disconnect(changedId);
        } catch {}
        if (idleId)
            GLib.source_remove(idleId);
        idleId = 0;
        for (const [m, id] of closeIds) {
            try {
                m.disconnect(id);
            } catch {}
        }
    };
    const closeIds = [...new Set([menu, top])].map(m =>
        [m, m.connect('open-state-changed', (_m, open) => {
            if (!open)
                stop();
        })]);
    menu._bananaFollow = stop;
    menu._bananaShownSig = childrenSignature(item.children);
    menu.connect('destroy', stop);
}

export function refreshOnOpen(menu, source, item, depth = 1) {
    watch(menu);
    // A closed submenu is not redrawn when the app changes it (Firefox filling
    // a folder after it was drawn as "Empty"): redraw it now, before it shows.
    if (menu._bananaDrawnSig !== undefined && menu._bananaDrawnSig !== childrenSignature(item.children)) {
        menu.removeAll();
        renderChildren(menu, source, item, depth);
    }
    followWhileOpen(menu, source, item, depth);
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
        menu._bananaShownSig = childrenSignature(item.children);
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

// Renders a top-level item's children without aboutToShow, for menus drawn ahead.
export function renderTopMenu(menu, source, item) {
    watch(menu);
    renderChildren(menu, source, item, 1);
}

// Like renderTopMenu, with a placeholder while empty, then aboutToShow and re-render.
export function fillTopMenu(menu, source, item) {
    watch(menu);
    renderChildren(menu, source, item, 1);
    return refreshOnOpen(menu, source, item, 1);
}

// Renders built-in actions: {label, run, sensitive, ornament, accel} or {separator: true}.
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
