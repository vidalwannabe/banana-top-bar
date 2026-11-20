import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';
import {makeItem} from './util.js';
import {Role, State, hasState, pickByLabel} from './a11y.js';

// The in-window menu bar of a non-GTK app (Qt without a global menu), read over
// AT-SPI while closed: MENU_BAR > MENU_ITEM > POPUP_MENU > MENU_ITEM. Items run
// their "Press" action, which triggers the app's action without opening the
// menu. Needs org.a11y.Status IsEnabled (Qt joins the bus only then).
// params: {bus (A11yBus), findWindow() -> Promise<node | null>, beforeClick?()}.

const log = makeLogger('menu-backend');

const POPUP_MENU = 41;
const SEPARATOR = 50;
const CHECKED = 4;
const CHECKABLE = 41;
const MENU_ROLES = new Set([Role.MENU_ITEM, Role.CHECK_MENU_ITEM, Role.RADIO_MENU_ITEM, Role.MENU]);
const MAX_ITEMS = 600;
const MAX_LEVELS = 4;
const MAX_CHILDREN = 120;
// Menu bars sit near the window's top: a small walk.
const BAR_LIMITS = {depth: 10, nodes: 400, children: 200};

export class A11yMenuSource extends MenuSource {
    constructor(params) {
        super();
        this._bus = params.bus;
        this._findWindow = params.findWindow;
        this._beforeClick = params.beforeClick ?? null;
        this._root = [];
        this._nodes = new Map(); // item id -> {node, trail}
        this._ready = false;
        this._destroyed = false;
        this._load().catch(e => log.debug(`reading an accessible menu bar failed: ${e.message}`))
            .finally(() => {
                if (this._destroyed)
                    return;
                this._ready = true;
                this.emit('changed');
            });
    }

    getRoot() {
        return this._root;
    }

    isReady() {
        return this._ready;
    }

    // True when the menu bar had at least one menu with items.
    get found() {
        return this._root.length > 0;
    }

    destroy() {
        this._destroyed = true;
        this._nodes.clear();
        this._root = [];
    }

    async _load() {
        const win = await this._findWindow();
        if (!win || this._destroyed)
            return;
        let bar = null;
        await this._bus.walk(win, info => {
            if (info.role === Role.MENU_BAR && !bar)
                bar = info.node;
            if (bar)
                return 'stop';
            return MENU_ROLES.has(info.role) || info.role === POPUP_MENU ? 'skip' : undefined;
        }, BAR_LIMITS);
        if (!bar || this._destroyed)
            return;
        this._bar = bar;
        const count = {n: 0};
        const items = await this._readMenu(bar, 'a', [], 0, count);
        if (this._destroyed)
            return;
        // Menus Firefox and Chromium fill only when open come back empty: dropped.
        this._root = items.filter(i => i.type === 'submenu' && i.children.some(c => c.type !== 'separator'));
    }

    // A menu's items: separators, submenus (an item with children) and actions.
    async _readMenu(node, prefix, trail, level, count) {
        const kids = await this._kids(node);
        const infos = (await Promise.all(kids.map(n => this._bus.info(n)))).filter(Boolean);
        const out = [];
        for (const [i, info] of infos.entries()) {
            if (count.n++ >= MAX_ITEMS || this._destroyed)
                break;
            const id = `${prefix}.${i}`;
            if (info.role === SEPARATOR) {
                if (out.length && out[out.length - 1].type !== 'separator')
                    out.push(makeItem({id, type: 'separator'}));
                continue;
            }
            if (!MENU_ROLES.has(info.role) || !info.name)
                continue;
            const label = info.name.replace(/_/g, '__');
            const enabled = hasState(info.states, State.SENSITIVE);
            const sub = level < MAX_LEVELS ? await this._submenu(info) : null;
            if (sub) {
                const children = await this._readMenu(sub, id, [...trail, info.name], level + 1, count);
                out.push(makeItem({id, label, type: 'submenu', enabled, children}));
                continue;
            }
            const item = makeItem({id, label, enabled});
            if (hasState(info.states, CHECKABLE) || info.role === Role.CHECK_MENU_ITEM ||
                info.role === Role.RADIO_MENU_ITEM) {
                item.toggle = info.role === Role.RADIO_MENU_ITEM ? 'radio' : 'checkbox';
                item.toggled = hasState(info.states, CHECKED);
            }
            this._nodes.set(id, {node: info.node, trail: [...trail, info.name]});
            out.push(item);
        }
        while (out.length && out[out.length - 1].type === 'separator')
            out.pop();
        return out;
    }

    // The node whose children are the item's submenu: Qt wraps them in a
    // POPUP_MENU child; GTK 3 menus hold them directly.
    async _submenu(info) {
        const kids = await this._kids(info.node);
        if (!kids.length)
            return null;
        if (kids.length === 1) {
            const only = await this._bus.info(kids[0]);
            if (only?.role === POPUP_MENU)
                return only.node;
        }
        return info.role === Role.MENU ? info.node : null;
    }

    async _kids(node) {
        const kids = await this._bus.children(node).catch(() => []);
        return kids.length > MAX_CHILDREN ? kids.slice(0, MAX_CHILDREN) : kids;
    }

    activate(item) {
        const entry = this._nodes.get(item?.id);
        if (!entry || this._destroyed)
            return;
        this._press(entry).then(done => {
            if (!done)
                log.warn(`no accessible item for ${item.label}`);
        }).catch(e => log.warn(`pressing ${item.label} failed:`, e));
    }

    async _press(entry) {
        await this._beforeClick?.().catch?.(() => {});
        if (this._destroyed)
            return false;
        if (await this._pressNode(entry.node))
            return true;
        // The app rebuilt its menu: find the item again by its labels.
        let level = this._bar;
        for (const want of entry.trail) {
            if (!level)
                return false;
            let kids = (await Promise.all((await this._kids(level)).map(n => this._bus.info(n)))).filter(Boolean);
            if (kids.length === 1 && kids[0].role === POPUP_MENU)
                kids = (await Promise.all((await this._kids(kids[0].node)).map(n => this._bus.info(n)))).filter(Boolean);
            const hit = pickByLabel(kids, want);
            level = hit?.node ?? null;
        }
        return level ? this._pressNode(level) : false;
    }

    // Press/click, never ShowMenu (that would open the menu on screen).
    async _pressNode(node) {
        const actions = await this._bus.actions(node);
        const index = actions.findIndex(n => /^(press|click|activate)$/i.test(n));
        return index >= 0 && this._bus.doAction(node, index).catch(() => false);
    }

    // Re-reads the submenu so enabled states and check marks are current.
    async aboutToShow(item) {
        if (this._destroyed || item?.type !== 'submenu')
            return false;
        const before = JSON.stringify(item.children);
        const path = this._pathTo(item.id);
        let node = this._bar;
        for (const label of path) {
            const kids = (await Promise.all((await this._kids(await this._inner(node))).map(n => this._bus.info(n)))).filter(Boolean);
            node = pickByLabel(kids, label)?.node ?? null;
            if (!node || this._destroyed)
                return false;
        }
        const sub = await this._inner(node);
        const count = {n: 0};
        const trail = path;
        const children = await this._readMenu(sub, item.id, trail, path.length, count);
        if (this._destroyed || !children.length)
            return false;
        item.children = children;
        return JSON.stringify(children) !== before;
    }

    // The node holding a menu node's items (its POPUP_MENU child for Qt).
    async _inner(node) {
        const kids = await this._kids(node);
        if (kids.length === 1) {
            const only = await this._bus.info(kids[0]);
            if (only?.role === POPUP_MENU)
                return only.node;
        }
        return node;
    }

    // Labels from the bar down to item `id` ('a.2.0' -> [File, Recent]).
    _pathTo(id) {
        const labels = [];
        let list = this._root;
        const parts = id.split('.');
        for (let k = 2; k <= parts.length; k++) {
            const item = list.find(i => i.id === parts.slice(0, k).join('.'));
            if (!item)
                break;
            labels.push(item.label.replace(/__/g, '_'));
            list = item.children ?? [];
        }
        return labels;
    }
}
