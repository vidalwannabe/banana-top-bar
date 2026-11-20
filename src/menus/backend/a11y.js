import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Runs menu items that exist only in an app's window over the accessibility
// bus (AT-SPI): GTK 4 lists a widget's enabled actions ('win.about') as AT-SPI
// actions, and GTK 3 menu bars are in the tree with their labels. Async D-Bus
// calls only (libatspi blocks the caller), bounded walks, and no click when
// more than one item could match.

const ACC = 'org.a11y.atspi.Accessible';
const ACTION = 'org.a11y.atspi.Action';
const ROOT = '/org/a11y/atspi/accessible/root';
const REGISTRY = 'org.a11y.atspi.Registry';
const TIMEOUT = 1000;

export const Role = {
    CHECK_MENU_ITEM: 8, FRAME: 23, LIST: 31, MENU: 33, MENU_BAR: 34, MENU_ITEM: 35,
    PUSH_BUTTON: 43, RADIO_MENU_ITEM: 45, TABLE: 55, TERMINAL: 59, TOGGLE_BUTTON: 62,
    TREE: 65, TREE_TABLE: 66, WINDOW: 69, DOCUMENT_WEB: 95,
};
export const State = {ACTIVE: 1, HAS_POPUP: 42, SENSITIVE: 24, SHOWING: 25, VISIBLE: 30};
const MENU_ITEMS = new Set([Role.MENU_ITEM, Role.CHECK_MENU_ITEM, Role.RADIO_MENU_ITEM]);
// Subtrees never searched: big lists, documents and terminals.
const SKIP_ROLES = new Set([Role.TABLE, Role.TREE_TABLE, Role.LIST, Role.TREE, Role.TERMINAL, Role.DOCUMENT_WEB]);

export const LIMITS = {depth: 25, nodes: 1500, children: 200};
// Widgets that hold actions sit near the top: a smaller walk.
const ACTION_LIMITS = {depth: 25, nodes: 400, children: 200};
const MAX_APPS = 256;
const MAX_CACHE = 32;

export const hasState = (states, s) => ((states?.[s >> 5] ?? 0) & (1 << (s & 31))) !== 0;

// Our label vs an AT-SPI name: no mnemonic, case, ellipsis or accents.
export function sameLabel(a, b) {
    const norm = s => (s ?? '').replace(/_/g, '').replace(/(…|\.\.\.)\s*$/, '').normalize('NFD')
        .replace(/[̀-ͯ]/g, '').trim().toLowerCase();
    return norm(a) !== '' && norm(a) === norm(b);
}

// The one child whose name matches `label`, or null (none or several).
export function pickByLabel(infos, label) {
    const hits = infos.filter(i => sameLabel(label, i.name));
    return hits.length === 1 ? hits[0] : null;
}

export class A11yBus {
    constructor() {
        this._conn = null;
        this._connecting = null;
        this._apps = new Map(); // pid -> app root
        this._cancellable = new Gio.Cancellable();
    }

    destroy() {
        this._cancellable.cancel();
        this._conn?.close(null, null);
        this._conn = null;
        this._connecting = null;
        this._apps.clear();
    }

    // The accessibility bus, or null.
    connection() {
        if (this._conn && !this._conn.is_closed())
            return Promise.resolve(this._conn);
        if (this._cancellable.is_cancelled())
            return Promise.resolve(null);
        this._connecting ??= this._connect().finally(() => {
            this._connecting = null;
        });
        return this._connecting;
    }

    async _connect() {
        try {
            const [address] = await callOn(Gio.DBus.session, 'org.a11y.Bus', '/org/a11y/bus',
                'org.a11y.Bus', 'GetAddress', null, '(s)', this._cancellable);
            const conn = await new Promise((resolve, reject) => {
                Gio.DBusConnection.new_for_address(address,
                    Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
                    Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                    null, this._cancellable, (o, res) => {
                        try {
                            resolve(Gio.DBusConnection.new_for_address_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    });
            });
            if (this._cancellable.is_cancelled()) {
                conn.close(null, null);
                return null;
            }
            this._conn = conn;
            return conn;
        } catch {
            return null;
        }
    }

    async _call(node, iface, method, params, type) {
        const conn = await this.connection();
        if (!conn)
            throw new Error('no accessibility bus');
        return callOn(conn, node.name, node.path, iface, method, params, type, this._cancellable);
    }

    async children(node) {
        const [list] = await this._call(node, ACC, 'GetChildren', null, '(a(so))');
        return list.map(([name, path]) => ({name, path}));
    }

    async name(node) {
        const [v] = await this._call(node, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [ACC, 'Name']), '(v)');
        return typeof v === 'string' ? v : v?.deepUnpack?.() ?? '';
    }

    // Action names of a node ([] without the Action interface).
    async actions(node) {
        try {
            const [list] = await this._call(node, ACTION, 'GetActions', null, '(a(sss))');
            return list.map(([n]) => n);
        } catch {
            return [];
        }
    }

    async doAction(node, index) {
        const [done] = await this._call(node, ACTION, 'DoAction', new GLib.Variant('(i)', [index]), '(b)');
        return done;
    }

    // {node, name, role, states}; null when the node is gone.
    async info(node) {
        try {
            const [name, [role], [states]] = await Promise.all([this.name(node),
                this._call(node, ACC, 'GetRole', null, '(u)'),
                this._call(node, ACC, 'GetState', null, '(au)')]);
            return {node, name, role, states};
        } catch {
            return null;
        }
    }

    // Level by level under `root`, bounded; `visit(info)` (may be async) returns
    // 'stop', 'skip' (don't descend) or nothing.
    async walk(root, visit, limits = LIMITS) {
        let level = [root], seen = 0;
        for (let depth = 0; level.length && depth <= limits.depth; depth++) {
            const infos = (await Promise.all(level.map(n => this.info(n)))).filter(Boolean);
            const verdicts = await Promise.all(infos.map(i => visit(i, depth)));
            if (verdicts.includes('stop'))
                return;
            const next = infos.filter((i, k) => verdicts[k] !== 'skip' && !SKIP_ROLES.has(i.role));
            seen += infos.length;
            if (seen >= limits.nodes)
                return;
            const lists = await Promise.all(next.map(i => this.children(i.node).catch(() => [])));
            level = lists.filter(l => l.length <= limits.children).flat().slice(0, limits.nodes - seen);
        }
    }

    // The app's root: a bus client of one of `pids`, else (sandboxed apps,
    // whose bus helper runs beside them) one in the same systemd `scope`.
    async findApp(pids, scope = null, readScope = null) {
        for (const pid of pids) {
            const cached = this._apps.get(pid);
            if (cached && await this.name(cached).then(() => true, () => false))
                return cached;
        }
        let apps;
        try {
            apps = (await this.children({name: REGISTRY, path: ROOT})).slice(0, MAX_APPS);
        } catch {
            return null;
        }
        const conn = await this.connection();
        const owners = await Promise.all(apps.map(app => callOn(conn, 'org.freedesktop.DBus',
            '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [app.name]), '(u)', this._cancellable)
            .then(([pid]) => pid, () => 0)));
        // In the order of `pids` (the app's own pid first); Qt registers twice,
        // once with no windows: the first root that has children.
        let found = null;
        for (const pid of pids) {
            for (const app of apps.filter((a, i) => owners[i] === pid)) {
                if (!found && (await this.children(app).catch(() => [])).length)
                    found = app;
            }
        }
        if (!found && scope && readScope) {
            for (const [i, app] of apps.entries()) {
                if (owners[i] > 0 && await readScope(owners[i]) === scope) {
                    found = {...app, byScope: true};
                    break;
                }
            }
        }
        if (found && pids[0]) {
            if (this._apps.size >= MAX_CACHE)
                this._apps.delete(this._apps.keys().next().value);
            this._apps.set(pids[0], found);
        }
        return found;
    }

    // The app's window named `title`, else (not for a root found by scope) its
    // active one, else (when `alone`: the app has one window) its only one.
    async findWindow(app, title, alone = false) {
        let tops = [];
        try {
            tops = (await this.children(app)).slice(0, 64);
        } catch {
            return null;
        }
        const infos = (await Promise.all(tops.map(n => this.info(n)))).filter(Boolean);
        const named = infos.filter(i => title && i.name === title);
        if (named.length === 1)
            return named[0].node;
        const active = infos.filter(i => hasState(i.states, State.ACTIVE));
        if (active.length === 1 && !app.byScope)
            return active[0].node;
        return alone && infos.length === 1 ? infos[0].node : null;
    }

    // Runs GTK action `action` ('win.about') through the first widget in the
    // window that lists it; false when none does (missing or disabled).
    async runAction(win, action) {
        let hit = null;
        await this.walk(win, async info => {
            if (hit)
                return 'stop';
            if (MENU_ITEMS.has(info.role))
                return 'skip';
            const index = (await this.actions(info.node)).indexOf(action);
            if (index >= 0 && !hit)
                hit = {node: info.node, index};
            return hit ? 'stop' : undefined;
        }, ACTION_LIMITS);
        return hit ? this.doAction(hit.node, hit.index) : false;
    }

    // Clicks `trail` > ... > `label` in a GTK 3 menu bar (in the tree while closed).
    async clickMenubar(win, trail, label) {
        let bar = null;
        await this.walk(win, info => {
            if (info.role === Role.MENU_BAR && !bar)
                bar = info.node;
            if (bar)
                return 'stop';
            return MENU_ITEMS.has(info.role) || info.role === Role.MENU ? 'skip' : undefined;
        });
        let level = bar;
        for (const [i, want] of [...trail, label].entries()) {
            if (!level)
                return false;
            const kids = (await Promise.all((await this.children(level).catch(() => []))
                .slice(0, LIMITS.children).map(n => this.info(n)))).filter(Boolean);
            // GTK 3 puts a submenu's items under a MENU child of its item.
            const hit = pickByLabel(kids, want);
            if (!hit)
                return false;
            if (i === trail.length) {
                if (!MENU_ITEMS.has(hit.role))
                    return false;
                // Insensitive GTK 3 items have no action.
                const index = (await this.actions(hit.node)).findIndex(n => /^click$/i.test(n));
                return index >= 0 && this.doAction(hit.node, index);
            }
            level = hit.node;
        }
        return false;
    }
}

function callOn(conn, dest, path, iface, method, params, type, cancellable) {
    return new Promise((resolve, reject) => {
        conn.call(dest, path, iface, method, params, type ? new GLib.VariantType(type) : null,
            Gio.DBusCallFlags.NO_AUTO_START, TIMEOUT, cancellable, (c, res) => {
                try {
                    resolve(c.call_finish(res).deepUnpack());
                } catch (e) {
                    reject(e);
                }
            });
    });
}
