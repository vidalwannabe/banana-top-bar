import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Connections} from '../../shared/signals.js';
import {displayName} from '../names.js';

const ORDER_KEY = 'status-order';
const KNOWN_KEY = 'status-known';
const HIDDEN_KEY = 'status-hidden';
const SHOWN_KEY = 'status-shown';
const NAMES_KEY = 'status-names';
// New items go just right of Now Playing (src/status/widgets/util.js DEFAULT_ORDER);
// without it, just left of the next of our buttons.
const NOW_PLAYING_ROLE = 'banana-now-playing';
const ANCHORS = [NOW_PLAYING_ROLE, 'banana-user-switcher', 'banana-search'];
const SHOWN_DELAY_MS = 500;
const DRAG_THRESHOLD = 6;
// Alt, since GNOME takes Super + click for moving windows; Super works where it gets here.
const SUPER = Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK;

const STOCK_NAMES = {
    quickSettings: () => _('Quick Settings'),
    dateMenu: () => _('Clock'),
    a11y: () => _('Accessibility'),
    keyboard: () => _('Keyboard Layout'),
    dwellClick: () => _('Dwell Click'),
    screenRecording: () => _('Screen Recording'),
    screenSharing: () => _('Screen Sharing'),
};

// Tray items without an SNI Id are named after their unique bus name (host.js),
// new each session: they never go into the saved settings.
const lasting = role => !/^banana-tray-1-\d+(-\d+)?$/.test(role);

function anchorIn(list) {
    return ANCHORS.find(r => list.includes(r)) ?? null;
}

// Puts `roles` into `list` (in place) where new items go; false without an anchor.
function insertAtAnchor(list, roles) {
    const anchor = anchorIn(list);
    if (!anchor || !roles.length)
        return false;
    const at = list.indexOf(anchor) + (anchor === NOW_PLAYING_ROLE ? 1 : 0);
    list.splice(at, 0, ...roles);
    return true;
}

// Applies status-order and status-hidden to Main.panel's right box (statusArea items
// only; other children keep their index). Alt + drag reorders, Alt + right click hides.
export class StatusOrder {
    constructor(settings, log) {
        this._settings = settings;
        this._log = log;
        this._box = Main.panel._rightBox;
        this._connections = new Connections();
        this._applyId = 0;
        this._reordering = false;
        // Children of the box in the order they would have without us.
        this._natural = this._box.get_children();
        // container -> {visible: what the Shell wants, handler id}
        this._visibility = new Map();
        // container -> notify::visible id, to publish status-shown for prefs
        this._shownIds = new Map();
        this._shownId = 0;
        this._drag = null;
        this._swallowRelease = 0;
        this._contextMenu = null;
        this._contextIdleId = 0;
        this._contextManager = new PopupMenu.PopupMenuManager(Main.panel);

        this._connections.connect(this._box, 'child-added', (_b, actor) => this._onChildAdded(actor));
        this._connections.connect(this._box, 'child-removed', (_b, actor) => this._onChildRemoved(actor));
        // Clutter sends events only to reactive actors; the box isn't, the panel is.
        this._connections.connect(Main.panel, 'captured-event', (_p, event) => this._onCapturedEvent(event));
        // The Shell destroys the panel on shutdown while we are still enabled.
        this._connections.connect(this._box, 'destroy', () => {
            this._boxGone = true;
            this._connections.disconnectAll();
        });
        this._connections.connect(this._settings, `changed::${ORDER_KEY}`, () => this.queueApply());
        this._connections.connect(this._settings, `changed::${HIDDEN_KEY}`, () => this.queueApply());
        // The Shell re-inserts its items on session mode changes; this runs after the panel's handler.
        this._connections.connect(Main.sessionMode, 'updated', () => this.queueApply());

        // Older versions auto-saved the whole order, freezing the defaults; drop it once
        // (Super + drag never reached the bar, so users arranged nothing then).
        if (this._settings.settings_schema.has_key('status-order-version') &&
            this._settings.get_int('status-order-version') < 2) {
            this._settings.reset(ORDER_KEY);
            this._settings.set_int('status-order-version', 2);
        }

        this._apply();
    }

    destroy() {
        this._endDrag(false);
        this._closeContextMenu();
        if (this._applyId) {
            GLib.source_remove(this._applyId);
            this._applyId = 0;
        }
        if (this._shownId) {
            GLib.source_remove(this._shownId);
            this._shownId = 0;
        }
        for (const container of [...this._shownIds.keys()])
            this._unwatchShown(container);
        this._connections.disconnectAll();
        this._restore();
        this._visibility.clear();
        this._natural = [];
    }

    queueApply() {
        if (this._applyId || this._boxGone)
            return;
        this._applyId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._applyId = 0;
            try {
                this._apply();
            } catch (e) {
                this._log.error('applying status order failed:', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- bookkeeping -----------------------------------------------------

    _onChildAdded(actor) {
        if (this._reordering)
            return;
        if (!this._natural.includes(actor)) {
            let prev = actor.get_previous_sibling();
            while (prev && !this._natural.includes(prev))
                prev = prev.get_previous_sibling();
            const at = prev ? this._natural.indexOf(prev) + 1 : 0;
            this._natural.splice(at, 0, actor);
        }
        this.queueApply();
    }

    _onChildRemoved(actor) {
        if (this._boxGone)
            return;
        if (this._reordering)
            return;
        this._natural = this._natural.filter(a => a !== actor);
        this._unwatchShown(actor);
        // Restore the owner's visibility, so it isn't left hidden on return or after disable().
        this._forgetVisibility(actor, false);
        if (this._contextMenu?.sourceActor === actor)
            this._closeContextMenu();
        if (this._drag?.container === actor)
            this._endDrag(false);
        this.queueApply();
    }

    // [{role, container}] for statusArea items in the right box, in child order.
    _items() {
        const byContainer = new Map();
        for (const [role, indicator] of Object.entries(Main.panel.statusArea)) {
            const container = indicator?.container;
            if (container && container.get_parent() === this._box)
                byContainer.set(container, role);
        }
        return this._box.get_children()
            .filter(c => byContainer.has(c))
            .map(c => ({role: byContainer.get(c), container: c}));
    }

    _roleOf(container) {
        return this._items().find(i => i.container === container)?.role ?? null;
    }

    // Puts `wanted` (box children, in wanted order) into their current slots; others stay put.
    _arrange(wanted) {
        const children = this._box.get_children();
        const set = new Set(wanted);
        const slots = [];
        children.forEach((c, i) => set.has(c) && slots.push(i));
        const target = children.slice();
        slots.forEach((slot, i) => (target[slot] = wanted[i]));
        this._reordering = true;
        try {
            for (let i = 0; i < target.length; i++) {
                if (this._box.get_child_at_index(i) !== target[i])
                    this._box.set_child_at_index(target[i], i);
            }
        } finally {
            this._reordering = false;
        }
    }

    // ---- order and hiding ------------------------------------------------

    _apply() {
        if (this._boxGone)
            return;
        const items = this._items();

        // Every seen role goes into status-known (for prefs); status-order holds only the
        // user's arrangement, so default places can still change.
        const known = this._settings.get_strv(KNOWN_KEY);
        // On the first run every item is new: those keep their default places.
        const firstRun = known.length === 0;
        // Items that show up later go just right of Now Playing, until the user moves them.
        const newcomers = firstRun || !anchorIn(known) ? []
            : items.map(i => i.role).filter(r => lasting(r) && !known.includes(r) && !ANCHORS.includes(r));
        let changed = newcomers.length > 0;
        items.forEach((item, i) => {
            if (known.includes(item.role) || newcomers.includes(item.role) || !lasting(item.role))
                return;
            changed = true;
            const next = items.slice(i + 1).find(n => known.includes(n.role));
            const prev = items.slice(0, i).reverse().find(p => known.includes(p.role));
            if (next)
                known.splice(known.indexOf(next.role), 0, item.role);
            else if (prev)
                known.splice(known.indexOf(prev.role) + 1, 0, item.role);
            else
                known.push(item.role);
        });
        insertAtAnchor(known, newcomers);
        if (changed)
            this._settings.set_strv(KNOWN_KEY, known);
        if (newcomers.length)
            this._placeNewcomers(known, newcomers);

        // User-ordered items take that order among their slots; others stay where placed.
        if (!this._drag) {
            const order = this._settings.get_strv(ORDER_KEY);
            const wanted = items.filter(i => order.includes(i.role))
                .sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
            this._arrange(wanted.map(i => i.container));
        }

        const hidden = new Set(this._settings.get_strv(HIDDEN_KEY));
        for (const {role, container} of items) {
            this._setHidden(container, hidden.has(role));
            if (!this._shownIds.has(container)) {
                // Apps hide either the container or the button in it (GSConnect).
                const watched = [container, Main.panel.statusArea[role]].filter(Boolean);
                this._shownIds.set(container, watched.map(o => [o, o.connect('notify::visible', () => this._queueShown())]));
            }
        }
        this._queueShown();
    }

    // Writes the whole shown order to status-order with `roles` just right of Now Playing;
    // the bar only follows status-order. Same merge as the prefs list.
    _placeNewcomers(known, roles) {
        const order = this._settings.get_strv(ORDER_KEY);
        const all = [...known, ...order.filter(r => !known.includes(r))];
        const slots = all.map((r, i) => (order.includes(r) ? i : -1)).filter(i => i >= 0);
        const ordered = all.filter(r => order.includes(r))
            .sort((a, b) => order.indexOf(a) - order.indexOf(b));
        slots.forEach((slot, k) => {
            all[slot] = ordered[k];
        });
        const rest = all.filter(r => !roles.includes(r));
        insertAtAnchor(rest, roles);
        if (rest.join('\n') !== order.join('\n'))
            this._settings.set_strv(ORDER_KEY, rest);
    }

    // Publishes status-shown and status-names. Prefs mark items their own app hides (e.g. GSConnect's device icon outside
    // panel mode): moving those changes nothing in the bar.
    _queueShown() {
        if (this._shownId || this._boxGone || !this._settings.settings_schema.has_key(SHOWN_KEY))
            return;
        this._shownId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOWN_DELAY_MS, () => {
            this._shownId = 0;
            try {
                const items = this._items();
                const shown = items
                    .filter(({role, container}) => (this._visibility.get(container)?.visible ?? container.visible) &&
                        (Main.panel.statusArea[role]?.visible ?? true))
                    .map(i => i.role).sort();
                if (shown.join('\n') !== [...this._settings.get_strv(SHOWN_KEY)].sort().join('\n'))
                    this._settings.set_strv(SHOWN_KEY, shown);
                this._publishNames(items);
            } catch (e) {
                this._log.error('saving shown status items failed:', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Program names for prefs; names of items gone for now stay.
    _publishNames(items) {
        if (!this._settings.settings_schema.has_key(NAMES_KEY))
            return;
        const old = this._settings.get_value(NAMES_KEY).deepUnpack();
        const names = {...old};
        for (const {role} of items.filter(i => lasting(i.role))) {
            const name = displayName(role, Main.panel.statusArea[role], STOCK_NAMES);
            if (name)
                names[role] = name;
        }
        if (JSON.stringify(names) !== JSON.stringify(old))
            this._settings.set_value(NAMES_KEY, new GLib.Variant('a{ss}', names));
    }

    _unwatchShown(container) {
        const handlers = this._shownIds.get(container);
        if (!handlers)
            return;
        this._shownIds.delete(container);
        for (const [obj, id] of handlers) {
            try {
                obj.disconnect(id);
            } catch {}
        }
    }

    _setHidden(container, hide) {
        let state = this._visibility.get(container);
        if (!hide) {
            if (state)
                this._forgetVisibility(container, false);
            return;
        }
        if (!state) {
            state = {visible: container.visible, id: 0, busy: false};
            state.id = container.connect('notify::visible', () => {
                if (state.busy)
                    return;
                // Someone else changed it: remember their wish, keep it hidden for now.
                state.visible = container.visible;
                if (container.visible) {
                    state.busy = true;
                    container.hide();
                    state.busy = false;
                }
            });
            this._visibility.set(container, state);
        }
        if (container.visible) {
            state.busy = true;
            container.hide();
            state.busy = false;
        }
    }

    _forgetVisibility(container, gone) {
        const state = this._visibility.get(container);
        if (!state)
            return;
        this._visibility.delete(container);
        try {
            container.disconnect(state.id);
        } catch {}
        if (!gone) {
            state.busy = true;
            try {
                container.visible = state.visible;
            } catch {}
        }
    }

    _restore() {
        if (this._boxGone)
            return;
        for (const container of [...this._visibility.keys()])
            this._forgetVisibility(container, false);
        const children = new Set(this._box.get_children());
        this._arrange(this._natural.filter(a => children.has(a)));
    }

    // ---- Alt + drag, Alt + right click --------------------------------------

    _itemAt(source) {
        let actor = source;
        while (actor && actor.get_parent() !== this._box)
            actor = actor.get_parent();
        if (!actor)
            return null;
        const role = this._roleOf(actor);
        return role ? {role, container: actor} : null;
    }

    _onCapturedEvent(event) {
        try {
            return this._handleEvent(event);
        } catch (e) {
            this._log.error('status item event failed:', e);
            this._endDrag(false);
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _handleEvent(event) {
        const type = event.type();

        if (this._drag) {
            if (type === Clutter.EventType.MOTION) {
                this._dragMotion(event.get_coords()[0]);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE) {
                if (event.get_button() === this._drag.button)
                    this._endDrag(true);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape) {
                this._endDrag(false);
                this.queueApply();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.SCROLL)
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE && this._swallowRelease === event.get_button()) {
            this._swallowRelease = 0;
            return Clutter.EVENT_STOP;
        }

        if (type !== Clutter.EventType.BUTTON_PRESS || !(event.get_state() & SUPER))
            return Clutter.EVENT_PROPAGATE;

        // ClutterEvent.get_source() is gone in GNOME 48; ask the stage.
        const item = this._itemAt(global.stage.get_event_actor(event));
        if (!item)
            return Clutter.EVENT_PROPAGATE;

        const button = event.get_button();
        if (button === Clutter.BUTTON_PRIMARY) {
            this._startDrag(item, button, event.get_coords()[0]);
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_SECONDARY) {
            this._swallowRelease = button;
            this._openContextMenu(item);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _startDrag(item, button, x) {
        this._closeContextMenu();
        Main.panel.menuManager.activeMenu?.close();
        this._drag = {
            ...item,
            button,
            startX: x,
            moved: false,
            grab: global.stage.grab(Main.panel),
        };
        // PopupMenuManager opens the menu of each button the pointer crosses
        // (_changeMenu on ENTER), even with no menu open; no switching while dragging.
        const manager = Main.panel.menuManager;
        const own = Object.getOwnPropertyDescriptor(manager, '_changeMenu');
        const stub = () => {};
        manager._changeMenu = stub;
        this._drag.restoreMenus = () => {
            if (manager._changeMenu !== stub)
                return;
            if (own)
                Object.defineProperty(manager, '_changeMenu', own);
            else
                delete manager._changeMenu;
        };
    }

    _dragMotion(x) {
        const drag = this._drag;
        if (!drag.moved) {
            if (Math.abs(x - drag.startX) < DRAG_THRESHOLD)
                return;
            drag.moved = true;
            drag.opacity = drag.container.opacity;
            drag.container.opacity = 160;
            drag.container.add_style_class_name('banana-status-tray-dragging');
        }
        const containers = this._items().map(i => i.container);
        const others = containers.filter(c => c !== drag.container);
        let index = 0;
        for (const c of others) {
            if (!c.visible)
                continue;
            const [cx] = c.get_transformed_position();
            const [w] = c.get_transformed_size();
            if (x > cx + w / 2)
                index = others.indexOf(c) + 1;
        }
        const wanted = others.slice();
        wanted.splice(index, 0, drag.container);
        if (wanted.some((c, i) => c !== containers[i]))
            this._arrange(wanted);
    }

    _endDrag(commit) {
        const drag = this._drag;
        if (!drag)
            return;
        this._drag = null;
        try {
            drag.grab?.dismiss();
        } catch {}
        drag.restoreMenus?.();
        if (drag.moved) {
            drag.container.opacity = drag.opacity;
            drag.container.remove_style_class_name('banana-status-tray-dragging');
        }
        if (commit && drag.moved)
            this._saveCurrentOrder();
    }

    // Saves the box's arrangement to status-order; roles not in the box keep their place.
    _saveCurrentOrder() {
        const current = this._items().map(i => i.role).filter(lasting);
        const present = new Set(current);
        const saved = this._settings.get_strv(ORDER_KEY);
        const order = [...saved, ...current.filter(r => !saved.includes(r))];
        let k = 0;
        const next = order.map(r => (present.has(r) ? current[k++] : r));
        if (next.join('\n') !== saved.join('\n'))
            this._settings.set_strv(ORDER_KEY, next);
    }

    _nameOf(role) {
        if (STOCK_NAMES[role])
            return STOCK_NAMES[role]();
        const indicator = Main.panel.statusArea[role];
        const name = indicator?.bananaTitle || indicator?.accessible_name;
        return name || role;
    }

    _openContextMenu({role, container}) {
        this._closeContextMenu();
        const menu = new PopupMenu.PopupMenu(container, 0.5, St.Side.TOP);
        menu.actor.add_style_class_name('panel-menu');
        menu.actor.add_style_class_name('banana-status-tray-context-menu');
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._contextManager.addMenu(menu);

        const hidden = this._settings.get_strv(HIDDEN_KEY);
        const visibleCount = this._items()
            .filter(i => i.container.visible && !hidden.includes(i.role)).length;

        const hide = menu.addAction(_('Hide “%s”').replace('%s', this._nameOf(role)), () => {
            const list = this._settings.get_strv(HIDDEN_KEY);
            if (!list.includes(role))
                this._settings.set_strv(HIDDEN_KEY, [...list, role]);
        });
        // Keep at least one item, so Alt + right click stays reachable; items
        // named after a bus name can't be hidden (another app gets it next time).
        hide.setSensitive(visibleCount > 1 && lasting(role));

        const sub = new PopupMenu.PopupSubMenuMenuItem(_('Show Hidden Items'));
        if (hidden.length === 0) {
            sub.setSensitive(false);
        } else {
            for (const r of hidden) {
                sub.menu.addAction(this._nameOf(r), () => {
                    this._settings.set_strv(HIDDEN_KEY,
                        this._settings.get_strv(HIDDEN_KEY).filter(h => h !== r));
                });
            }
            if (hidden.length > 1) {
                sub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                sub.menu.addAction(_('Show All'), () => this._settings.set_strv(HIDDEN_KEY, []));
            }
        }
        menu.addMenuItem(sub);

        menu.connect('open-state-changed', (_m, open) => {
            if (open || this._contextMenu !== menu || this._contextIdleId)
                return;
            // Destroy once the click handler and the close have finished.
            this._contextIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._contextIdleId = 0;
                if (this._contextMenu === menu)
                    this._closeContextMenu();
                return GLib.SOURCE_REMOVE;
            });
        });
        this._contextMenu = menu;
        Main.panel.menuManager.activeMenu?.close();
        menu.open();
    }

    _closeContextMenu() {
        if (this._contextIdleId) {
            GLib.source_remove(this._contextIdleId);
            this._contextIdleId = 0;
        }
        const menu = this._contextMenu;
        if (!menu)
            return;
        this._contextMenu = null;
        // destroy() closes the menu (dropping its grab), then leaves the manager.
        menu.destroy();
    }
}
