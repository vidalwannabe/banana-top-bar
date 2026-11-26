import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {
    Debouncer, DEBOUNCE_MS, MAX_DEPTH, MAX_ITEMS, makeItem, tidySeparators,
    treeSignature, dbusmenuShortcutToLabel,
} from './util.js';

const IFACE = 'com.canonical.dbusmenu';
const CALL_TIMEOUT_MS = 5000;
// LayoutUpdated for more parents than this at once re-fetches the whole tree.
const MAX_PENDING_SUBTREES = 8;
// Warm-up (params.warm): apps such as Firefox fill Bookmarks and History only
// once opened, and send the items one by one, so a first open shows a half
// menu that grows. The source opens each bar menu (and its submenus still
// empty, two levels down) once in the background, right after startup and one
// at a time, and closes them again; the app keeps the items afterwards.
// Menus that appear later get the same; mayFill() tells the UI about the rest.
const WARM_DELAY_MS = 300;  // after the first layout
const WARM_AGAIN_MS = 500;  // for menus that appear later
const WARM_MAX = 32;       // menus opened by one warm-up
const WARM_TRIES = 3;      // per menu, across warm-ups
const WARM_DEPTH = 3;      // the bar menu, its submenus and theirs
const WARM_POLL_MS = 20;
const WARM_QUIET_MS = 200;  // no update for this long: the app is done
const WARM_FILLED_QUIET_MS = 60; // the same for a submenu that has its items
const WARM_MAX_MS = 1500;

const log = makeLogger('menu-backend');

// Reads a com.canonical.dbusmenu menu (Qt, Electron, LibreOffice, indicators);
// window-agnostic, also used for tray menus. params.connection defaults to the
// session bus; params.beforeClick() (async) runs before each click is sent (the
// backend waits there for the window to get the keyboard back, so Copy and
// Paste act on its focused field); params.warm opens the menus once ahead (see
// WARM_DELAY_MS); params.middleClick(topIndex, segments) (async, resolves
// true when it handled the click) runs before a middle click falls back to
// activate(), with the item's label path (see activateMiddle); bad names
// leave it empty. Items are rebuilt on each 'changed', so
// keep ids, not objects; aboutToShow() fills item.children in place.
export class DBusMenuSource extends MenuSource {
    constructor(busName, objectPath, params = {}) {
        super();
        this._connection = params.connection ?? Gio.DBus.session;
        this._busName = busName;
        this._path = objectPath;
        this._beforeClick = params.beforeClick ?? null;
        this._middleClick = params.middleClick ?? null;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        // DBusMenu id -> {props: {name: GLib.Variant}, children: [ids]}
        this._nodes = new Map();
        this._opened = new Set(); // label paths told "opened", to send "closed" later
        // Label paths (stable when ids are not): MenuItem -> {key}, and
        // id or path key -> {key, id} for the current tree.
        this._paths = new WeakMap();
        this._idPaths = new Map();
        this._root = [];
        this._byId = new Map(); // MenuItem id -> MenuItem of the current tree
        this._icons = new Map(); // DBusMenu id -> [key, Gio.Icon]
        this._rebuilder = new Debouncer(DEBOUNCE_MS, () => this._rebuild(true));
        this._pendingLayouts = new Set();
        // Request and revision numbers, so an older GetLayout reply never wins.
        this._layoutSeq = 0;
        this._mergedSeq = new Map(); // parent id -> seq of the last merged reply
        this._maxMergedSeq = 0;
        this._revision = 0;
        this._layoutFetcher = new Debouncer(DEBOUNCE_MS, () => this._fetchPendingLayouts());
        this._subscription = 0;
        this._warm = !!params.warm;
        this._warmTimer = 0;
        this._warming = false;
        this._warmedOnce = false;
        this._filled = new Set(); // label paths opened once (by the user or the warm-up)
        this._warmTries = new Map(); // label path -> warm-up tries
        this._sleeps = new Map(); // timeout id -> resolve
        this._lastSignal = 0;     // monotonic µs of the app's last update

        if (!Gio.dbus_is_name(busName ?? '') || !GLib.Variant.is_object_path(objectPath ?? '')) {
            log.warn(`DBusMenuSource: bad name or path '${busName}' '${objectPath}'`);
            return;
        }

        this._subscription = this._connection.signal_subscribe(busName, IFACE, null,
            objectPath, null, Gio.DBusSignalFlags.NONE,
            (_c, _sender, _path, _iface, signal, params) => {
                try {
                    this._onSignal(signal, params);
                } catch (e) {
                    log.error('DBusMenu signal', e);
                }
            });
        this._fetchLayout(0).catch(e => this._logCallError('GetLayout', e));
    }

    getRoot() {
        return this._root;
    }

    // Firefox renumbers every item when a menu changes (on 'opened' too), so
    // the UI can hold stale ids: those resolve by label path, after a fresh
    // layout when ours may be behind. Events stay in order ('clicked' before
    // the 'closed' of its menu).
    activate(item) {
        this._queueEvent(async () => {
            await this._beforeClick?.().catch?.(() => {});
            if (this._resolveId(item, false) === null || this._layoutBehind())
                await this._fetchLayout(0).catch(e => this._logCallError('GetLayout', e));
            return this._resolveId(item);
        }, 'clicked', () => this._freshId(item));
    }

    // A middle click: params.middleClick gets the index of the item's bar menu
    // and its label path from there ([{label, n}], n counting earlier siblings
    // with the same label); when it does nothing with it, a normal click.
    activateMiddle(item) {
        const key = this._pathOf(item)?.key;
        if (!this._middleClick || !key) {
            this.activate(item);
            return;
        }
        const segments = key.split('\u0001').slice(1).map(s => {
            const at = s.lastIndexOf('\u0002');
            return {label: s.slice(0, at), n: Number(s.slice(at + 1))};
        });
        const top = `\u0001${key.split('\u0001')[1]}`;
        const topIndex = this._root.findIndex(i => this._pathOf(i)?.key === top);
        this._middleClick(topIndex, segments).catch(() => false).then(done => {
            if (!done && !this._destroyed)
                this.activate(item);
        });
    }

    // Optional hook (not yet in model.js): the submenu of `item` closed.
    aboutToHide(item) {
        const path = this._pathOf(item);
        if (path && this._opened.delete(path.key))
            this._queueEvent(() => this._resolveId(item), 'closed', () => this._freshId(item));
    }

    // Sends Event(type) to the id `resolve()` gives, after earlier events.
    // Firefox renumbers its items in bursts up to ~0.5 s apart, so a layout
    // that looked current can be stale: when the app refuses the id, sends
    // once more to the id `retry()` gives. Resolves to whether it was sent.
    _queueEvent(resolve, type, retry = null) {
        if (this._destroyed)
            return Promise.resolve(false);
        const time = this._timestamp();
        const send = id => this._call('Event', new GLib.Variant('(isvu)',
            [id, type, new GLib.Variant('i', 0), time]), null);
        const done = (this._events ?? Promise.resolve()).then(async () => {
            const id = await resolve();
            if (id === null || this._destroyed)
                return false;
            try {
                await send(id);
            } catch (e) {
                if (!retry || this._destroyed || e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;
                const again = await retry();
                if (again === null || again === id || this._destroyed)
                    throw e;
                await send(again);
            }
            return true;
        }).catch(e => {
            this._logCallError(`Event ${type}`, e);
            return false;
        });
        this._events = done;
        return done;
    }

    // The item's id after fetching the whole layout again.
    async _freshId(item) {
        await this._fetchLayout(0).catch(e => this._logCallError('GetLayout', e));
        return this._destroyed ? null : this._resolveId(item);
    }

    // The id of the item at label path `key` (null if gone), after a fresh
    // layout when ours may be behind.
    async _idAt(key, fresh = false) {
        if (fresh || this._layoutBehind())
            await this._fetchLayout(0).catch(e => this._logCallError('GetLayout', e));
        return this._destroyed ? null : this._idPaths.get(key)?.id ?? null;
    }

    // A LayoutUpdated not merged yet.
    _layoutBehind() {
        return this._pendingLayouts.size > 0 || this._layoutFetcher._id !== 0;
    }

    _pathOf(item) {
        return item ? this._paths.get(item) ?? this._idPaths.get(String(item.id)) ?? null : null;
    }

    // The item's current DBusMenu id: its own if still there with the same
    // label, else the item at the same label path (stale, renumbered ids).
    _resolveId(item, byPath = true) {
        const own = this._dbusId(item);
        if (own !== null && str(this._nodes.get(own).props['label']) === (item.label ?? null))
            return own;
        if (own !== null && item.type === 'separator')
            return own;
        if (!byPath)
            return null;
        const path = this._pathOf(item);
        return path ? this._idPaths.get(path.key)?.id ?? null : null;
    }

    async aboutToShow(item) {
        const id = this._resolveId(item);
        if (id === null || this._destroyed)
            return false;
        // 'opened' first, in parallel with AboutToShow: apps that fill menus
        // on it (Firefox) start one round trip earlier.
        const path = this._pathOf(item);
        if (path) {
            this._opened.add(path.key);
            this._filled.add(path.key);
        }
        this._queueEvent(() => id, 'opened', () => this._freshId(item));
        let needUpdate = false;
        try {
            const reply = await this._call('AboutToShow', new GLib.Variant('(i)', [id]), '(b)');
            needUpdate = reply.get_child_value(0).get_boolean();
        } catch (e) {
            // Optional for apps; many reply with an error.
            if (this._destroyed)
                return false;
        }
        const node = this._nodes.get(id);
        const empty = !node || node.children.length === 0;
        if (!needUpdate && !(empty && item.type === 'submenu'))
            return false;
        const before = treeSignature(item.children ?? []);
        try {
            await this._fetchLayout(id, String(id));
        } catch (e) {
            this._logCallError('GetLayout', e);
            return false;
        }
        if (this._destroyed)
            return false;
        const fresh = this._byId.get(String(id));
        if (fresh && fresh !== item)
            item.children = fresh.children;
        return treeSignature(item.children ?? []) !== before;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        if (this._warmTimer)
            GLib.source_remove(this._warmTimer);
        this._warmTimer = 0;
        for (const [id, resolve] of this._sleeps) {
            GLib.source_remove(id);
            resolve();
        }
        this._sleeps.clear();
        if (this._subscription)
            this._connection.signal_unsubscribe(this._subscription);
        this._subscription = 0;
        this._rebuilder.destroy();
        this._layoutFetcher.destroy();
        this._nodes.clear();
        this._byId.clear();
        this._icons.clear();
        this._root = [];
    }

    _timestamp() {
        try {
            return globalThis.global?.get_current_time?.() ?? 0;
        } catch {
            return 0;
        }
    }

    _dbusId(item) {
        const id = Number(item?.id);
        return Number.isInteger(id) && this._nodes.has(id) ? id : null;
    }

    _logCallError(what, e) {
        if (this._destroyed || e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return;
        log.debug(`DBusMenu ${what} failed for ${this._busName}${this._path}:`, e?.message ?? e);
    }

    _call(method, params, replyType) {
        return new Promise((resolve, reject) => {
            this._connection.call(this._busName, this._path, IFACE, method, params,
                replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, this._cancellable,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _onSignal(signal, params) {
        if (this._destroyed)
            return;
        this._lastSignal = GLib.get_monotonic_time();
        if (signal === 'LayoutUpdated') {
            const parent = params.get_child_value(1).get_int32();
            this._pendingLayouts.add(this._nodes.has(parent) ? parent : 0);
            this._layoutFetcher.schedule();
        } else if (signal === 'ItemsPropertiesUpdated') {
            this._updateProperties(params);
            this._rebuilder.schedule();
        }
    }

    _fetchPendingLayouts() {
        let parents = [...this._pendingLayouts];
        this._pendingLayouts.clear();
        if (parents.includes(0) || parents.length > MAX_PENDING_SUBTREES)
            parents = [0];
        for (const parent of parents)
            this._fetchLayout(parent).catch(e => this._logCallError('GetLayout', e));
    }

    // Fetches the subtree under `parent`; changes only inside `quietItemId` (which
    // aboutToShow() hands to the UI) don't emit 'changed'.
    async _fetchLayout(parent, quietItemId = null) {
        const seq = ++this._layoutSeq;
        const reply = await this._call('GetLayout',
            new GLib.Variant('(iias)', [parent, -1, []]), '(u(ia{sv}av))');
        if (this._destroyed)
            return;
        const revision = reply.get_child_value(0).get_uint32();
        if (revision < this._revision ||
            seq < (this._mergedSeq.get(parent) ?? 0) || seq < (this._mergedSeq.get(0) ?? 0))
            return; // a newer reply already covers this subtree
        if (parent === 0 && seq < this._maxMergedSeq) {
            // A newer subtree reply arrived first; ask again for everything.
            this._pendingLayouts.add(0);
            this._layoutFetcher.schedule();
            return;
        }
        this._revision = revision;
        this._mergedSeq.set(parent, seq);
        this._maxMergedSeq = Math.max(this._maxMergedSeq, seq);
        try {
            this._mergeLayout(parent, reply.get_child_value(1));
        } catch (e) {
            log.error(`DBusMenu bad layout from ${this._busName}:`, e);
            return;
        }
        this._rebuilder.cancel();
        this._rebuild(true, quietItemId);
        this._scheduleWarm();
    }

    // ---- warm-up (see WARM_DELAY_MS) ---------------------------------------

    // Optional (model.js): whether `item`, a submenu showing nothing, may still
    // be filled by the app: never opened, here or by the warm-up.
    mayFill(item) {
        const key = this._pathOf(item)?.key;
        return !!key && item.type === 'submenu' && !this._filled.has(key) && !hasEntries(item);
    }

    // After startup, and again when menus to open appear (Firefox adds Mobile
    // Bookmarks late, new bookmark folders).
    _scheduleWarm() {
        if (!this._warm || this._destroyed || this._warmTimer || this._warming ||
            !this._warmTargets(this._root, 1).length)
            return;
        const delay = this._warmedOnce ? WARM_AGAIN_MS : WARM_DELAY_MS;
        this._warmedOnce = true;
        this._warmTimer = GLib.timeout_add(GLib.PRIORITY_LOW, delay, () => {
            this._warmTimer = 0;
            this._warmUp().catch(e => this._logCallError('warm-up', e));
            return GLib.SOURCE_REMOVE;
        });
    }

    // Label paths of the submenus in `items` (at `depth`, 1 = the bar) to open:
    // never opened and, below the bar, still empty; or leading to such a submenu.
    _warmTargets(items, depth) {
        const out = [];
        for (const item of items ?? []) {
            if (item.type !== 'submenu' || item.visible === false || item.enabled === false)
                continue;
            const key = this._pathOf(item)?.key;
            if (!key)
                continue;
            const cold = !this._filled.has(key) && (depth === 1 || !hasEntries(item));
            if (cold || (depth < WARM_DEPTH && this._warmTargets(item.children, depth + 1).length))
                out.push(key);
        }
        return out;
    }

    // One menu at a time: opening several at once makes Firefox renumber the
    // whole tree over and over, and refuse the ids we send.
    async _warmUp() {
        this._warming = true;
        try {
            const budget = {left: WARM_MAX};
            // Bar menus holding empty submenus first (Bookmarks): the slow ones.
            const holdsEmpty = key => (this._itemAt(key)?.children ?? [])
                .some(c => c.type === 'submenu' && !hasEntries(c)) ? 0 : 1;
            const tops = this._warmTargets(this._root, 1)
                .map(key => [holdsEmpty(key), key]).sort((a, b) => a[0] - b[0]).map(([, key]) => key);
            for (const key of tops) {
                if (this._destroyed || budget.left <= 0)
                    break;
                await this._warmMenu(key, 1, budget);
            }
        } finally {
            this._warming = false;
        }
        this._scheduleWarm(); // what failed or appeared meanwhile
    }

    // Opens the menu at label path `key`, then the submenus in it still to
    // open, and closes it again. A submenu counts as done once it has items
    // (or after WARM_TRIES tries: it may be empty for good).
    async _warmMenu(key, depth, budget) {
        budget.left--;
        if (!(await this._warmOne(key)))
            return;
        try {
            await this._settle(key, depth);
            if (this._destroyed)
                return;
            const tries = (this._warmTries.get(key) ?? 0) + 1;
            this._warmTries.set(key, tries);
            if (depth === 1 || hasEntries(this._itemAt(key) ?? {}) || tries >= WARM_TRIES)
                this._filled.add(key);
            if (depth >= WARM_DEPTH)
                return;
            // Read once the app filled it: its submenus may be new.
            for (const child of this._warmTargets(this._itemAt(key)?.children, depth + 1)) {
                if (this._destroyed || budget.left <= 0)
                    break;
                await this._warmMenu(child, depth + 1, budget);
            }
        } finally {
            this._unwarm(key);
        }
    }

    _itemAt(key) {
        const id = this._idPaths.get(key)?.id;
        return id === undefined ? null : this._byId.get(String(id)) ?? null;
    }

    // Sends 'opened' and AboutToShow, as aboutToShow does. A menu the user has
    // open needs neither (and is theirs to close); its submenus are still warmed.
    async _warmOne(key) {
        if (this._opened.has(key)) {
            this._filled.add(key);
            return !this._destroyed;
        }
        if (this._destroyed || !this._idPaths.has(key))
            return false;
        let id = null;
        const sent = await this._queueEvent(async () => (id = await this._idAt(key)), 'opened',
            async () => (id = await this._idAt(key, true)));
        if (!sent || this._destroyed) {
            // Refused twice (renumbered meanwhile): another round tries again.
            const tries = (this._warmTries.get(key) ?? 0) + 1;
            this._warmTries.set(key, tries);
            if (tries >= WARM_TRIES)
                this._filled.add(key);
            return false;
        }
        let needUpdate = false;
        try {
            const reply = await this._call('AboutToShow', new GLib.Variant('(i)', [id]), '(b)');
            needUpdate = reply.get_child_value(0).get_boolean();
        } catch {}
        if (needUpdate && !this._destroyed)
            await this._fetchLayout(id).catch(e => this._logCallError('GetLayout', e));
        return !this._destroyed;
    }

    _unwarm(key) {
        const id = async fresh => (this._opened.has(key) ? null : await this._idAt(key, fresh));
        if (!this._opened.has(key)) // else the user opened it meanwhile: theirs to close
            this._queueEvent(() => id(false), 'closed', () => id(true));
    }

    // Resolves once the app sent no update for WARM_QUIET_MS, or for
    // WARM_FILLED_QUIET_MS when the submenu at `key` (below the bar) has its
    // items (Firefox fills a folder in ~15 ms); WARM_MAX_MS at most.
    async _settle(key, depth) {
        const start = GLib.get_monotonic_time();
        for (;;) {
            await this._sleep(WARM_POLL_MS);
            if (this._destroyed)
                return;
            const now = GLib.get_monotonic_time();
            const filled = depth > 1 && hasEntries(this._itemAt(key) ?? {});
            const quietMs = filled ? WARM_FILLED_QUIET_MS : WARM_QUIET_MS;
            if ((now - this._lastSignal > quietMs * 1000 && !this._layoutBehind()) ||
                now - start >= WARM_MAX_MS * 1000)
                return;
        }
    }

    _sleep(ms) {
        return new Promise(resolve => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._sleeps.delete(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this._sleeps.set(id, resolve);
        });
    }

    _mergeLayout(parent, layout) {
        if (layout.get_child_value(0).get_int32() !== parent)
            throw new Error(`asked for ${parent}, got another item`);
        // Drop the old subtree (the parent's own node is replaced below).
        const drop = id => {
            const node = this._nodes.get(id);
            if (!node)
                return;
            this._nodes.delete(id);
            this._icons.delete(id);
            node.children.forEach(drop);
        };
        const old = this._nodes.get(parent);
        old?.children.forEach(drop);

        const budget = {left: MAX_ITEMS};
        const seen = new Set();
        const parse = (variant, depth) => {
            const id = variant.get_child_value(0).get_int32();
            if (seen.has(id) || budget.left-- <= 0)
                return null;
            seen.add(id);
            const props = variant.get_child_value(1).deepUnpack();
            const children = [];
            const list = variant.get_child_value(2);
            const n = Math.min(list.n_children(), budget.left);
            if (depth < MAX_DEPTH) {
                for (let i = 0; i < n; i++) {
                    const child = parse(list.get_child_value(i).get_variant(), depth + 1);
                    if (child !== null)
                        children.push(child);
                }
            }
            this._nodes.set(id, {props, children});
            this._icons.delete(id);
            return id;
        };
        parse(layout, parent === 0 ? 0 : this._depthOf(parent));
    }

    _depthOf(id) {
        // Walks down from the root; the tree is small and this runs rarely.
        const find = (nodeId, depth) => {
            if (nodeId === id)
                return depth;
            if (depth >= MAX_DEPTH)
                return null;
            for (const c of this._nodes.get(nodeId)?.children ?? []) {
                const d = find(c, depth + 1);
                if (d !== null)
                    return d;
            }
            return null;
        };
        return find(0, 0) ?? MAX_DEPTH;
    }

    _updateProperties(params) {
        const [updated, removed] = [params.get_child_value(0), params.get_child_value(1)];
        for (let i = 0; i < updated.n_children(); i++) {
            const entry = updated.get_child_value(i);
            const node = this._nodes.get(entry.get_child_value(0).get_int32());
            if (!node)
                continue;
            Object.assign(node.props, entry.get_child_value(1).deepUnpack());
            this._icons.delete(entry.get_child_value(0).get_int32());
        }
        for (let i = 0; i < removed.n_children(); i++) {
            const entry = removed.get_child_value(i);
            const id = entry.get_child_value(0).get_int32();
            const node = this._nodes.get(id);
            if (!node)
                continue;
            for (const name of entry.get_child_value(1).deepUnpack())
                delete node.props[name];
            this._icons.delete(id);
        }
    }

    _rebuild(emit, quietItemId = null) {
        if (this._destroyed)
            return;
        const oldRoot = this._root;
        const byId = new Map();
        const budget = {left: MAX_ITEMS};
        const rootNode = this._nodes.get(0);
        this._idPaths = new Map();
        this._root = rootNode ? this._buildChildren(rootNode, 0, byId, budget, '') : [];
        this._byId = byId;
        if (emit && treeSignature(this._root, quietItemId) !== treeSignature(oldRoot, quietItemId))
            this.emit('changed');
    }

    _buildChildren(node, depth, byId, budget, parentKey) {
        const items = [];
        const seen = new Map(); // label -> count, for repeated labels
        for (const childId of node.children) {
            if (budget.left-- <= 0)
                break;
            const child = this._nodes.get(childId);
            // A submenu not filled yet holds one item with no properties at all
            // (Firefox's bookmark folders): nothing to show, and the submenu
            // counts as empty, so the warm-up fills it.
            if (child && child.children.length === 0 && isPlaceholder(child.props))
                continue;
            const label = str(child?.props['label']) ?? '';
            const n = seen.get(label) ?? 0;
            seen.set(label, n + 1);
            const key = `${parentKey}\u0001${label}\u0002${n}`;
            const item = this._buildItem(childId, depth, byId, budget, key);
            if (item)
                items.push(item);
        }
        return tidySeparators(items);
    }

    _buildItem(id, depth, byId, budget, key) {
        const node = this._nodes.get(id);
        if (!node)
            return null;
        const p = node.props;
        const itemType = str(p['type']);
        const item = makeItem({
            id: String(id),
            visible: bool(p['visible'], true),
            enabled: bool(p['enabled'], true),
        });
        byId.set(item.id, item);
        const path = {key, id};
        this._paths.set(item, path);
        this._idPaths.set(item.id, path);
        this._idPaths.set(key, path);
        if (itemType === 'separator') {
            item.type = 'separator';
            return item;
        }
        item.label = str(p['label']) ?? '';
        const toggleType = str(p['toggle-type']);
        if (toggleType === 'checkmark' || toggleType === 'radio') {
            item.toggle = toggleType === 'radio' ? 'radio' : 'checkbox';
            item.toggled = int(p['toggle-state']) === 1;
        }
        item.icon = this._iconFor(id, p);
        try {
            item.accel = p['shortcut']?.get_type_string() === 'aas'
                ? dbusmenuShortcutToLabel(p['shortcut'].deepUnpack()) : null;
        } catch {
            item.accel = null;
        }
        if (str(p['children-display']) === 'submenu' || node.children.length > 0) {
            item.type = 'submenu';
            if (depth + 1 < MAX_DEPTH)
                item.children = this._buildChildren(node, depth + 1, byId, budget, key);
        }
        return item;
    }

    _iconFor(id, p) {
        const name = str(p['icon-name']);
        const data = p['icon-data']?.get_type_string() === 'ay' ? p['icon-data'] : null;
        const key = name ? `n:${name}` : data ? `d:${data.n_children()}` : null;
        if (!key)
            return null;
        const cached = this._icons.get(id);
        if (cached && cached[0] === key)
            return cached[1];
        let icon = null;
        try {
            if (name)
                icon = Gio.ThemedIcon.new(name);
            else if (data.n_children() > 0)
                icon = Gio.BytesIcon.new(data.get_data_as_bytes());
        } catch {
            icon = null;
        }
        this._icons.set(id, [key, icon]);
        return icon;
    }
}

function hasEntries(item) {
    return (item.children ?? []).some(c => c.type !== 'separator');
}

// No label, icon or type: a placeholder (libdbusmenu needs a child for a submenu).
function isPlaceholder(props) {
    return !str(props['label']) && !str(props['icon-name']) && !props['icon-data'] && !props['type'];
}

function str(v) {
    return v instanceof GLib.Variant && v.get_type_string() === 's' ? v.get_string()[0] : null;
}

function bool(v, fallback) {
    return v instanceof GLib.Variant && v.get_type_string() === 'b' ? v.get_boolean() : fallback;
}

function int(v) {
    if (!(v instanceof GLib.Variant))
        return null;
    switch (v.get_type_string()) {
    case 'i': return v.get_int32();
    case 'u': return v.get_uint32();
    case 'x': return Number(v.get_int64());
    case 'n': return v.get_int16();
    case 'y': return v.get_byte();
    default: return null;
    }
}
