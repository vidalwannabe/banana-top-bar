import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {Connections} from '../../shared/signals.js';
import {
    closeConnection, dbusCall, isCancelled, openSessionConnection, OwnedName,
    splitService, WATCHER_NAME, WATCHER_PATH,
} from './dbus.js';
import {StatusNotifierWatcher} from './watcher.js';
import {StatusNotifierItem} from './item.js';
import {TrayButton} from './button.js';
import {IconResolver} from './icon.js';

const APPINDICATOR_UUID = 'appindicatorsupport@rgcjonas.gmail.com';
const MODE_KEY = 'tray-host-mode';
const WATCHER_IFACE = 'org.kde.StatusNotifierWatcher';

// Decides whether we show app status icons, and where they come from:
//   'watcher': we own org.kde.StatusNotifierWatcher (our watcher.js),
//   'client':  another process owns it; we read its list as a host,
//   'none':    someone else shows the icons (auto mode) or mode is off.
export class TrayHost {
    constructor(settings, log) {
        this._settings = settings;
        this._log = log;
        this._connections = new Connections();
        this._cancellable = new Gio.Cancellable();
        this._connection = null;
        this._ownerWatchId = 0;
        this._watcherOwner = null;
        this._ownerKnown = false;
        this._state = 'none';
        this._watcher = null;
        this._client = null;
        this._items = new Map(); // id -> {item, button}
        this._icons = new IconResolver();
        this._destroyed = false;

        this._connections.connect(settings, `changed::${MODE_KEY}`, () => this._evaluate());
        this._connections.connect(Main.extensionManager, 'extension-state-changed', (_m, ext) => {
            if (ext?.uuid === APPINDICATOR_UUID)
                this._evaluate();
        });
        // Let the other tray extension start first, so auto mode sees it.
        this._startingUp = Main.layoutManager._startingUp;
        if (this._startingUp) {
            this._connections.connect(Main.layoutManager, 'startup-complete', () => {
                this._startingUp = false;
                this._evaluate();
            });
        }
        this._connect();
    }

    async _connect() {
        try {
            const connection = await openSessionConnection(this._cancellable);
            if (this._destroyed) {
                closeConnection(connection);
                return;
            }
            this._connection = connection;
            this._ownerWatchId = Gio.bus_watch_name_on_connection(connection, WATCHER_NAME,
                Gio.BusNameWatcherFlags.NONE,
                (_c, _name, owner) => this._onWatcherOwner(owner),
                () => this._onWatcherOwner(null));
        } catch (e) {
            if (!isCancelled(e))
                this._log.error('cannot connect to the session bus for status icons:', e);
        }
    }

    _onWatcherOwner(owner) {
        this._watcherOwner = owner;
        this._ownerKnown = true;
        this._evaluate();
    }

    _otherTrayExtensionActive() {
        const ext = Main.extensionManager.lookup(APPINDICATOR_UUID);
        return !!ext && (ext.state === ExtensionState.ACTIVE ||
            ext.state === ExtensionState.ACTIVATING);
    }

    _evaluate() {
        try {
            if (this._destroyed || !this._connection || !this._ownerKnown || this._startingUp)
                return;
            const mode = this._settings.get_string(MODE_KEY);
            const ours = this._connection.get_unique_name();
            const takenByOther = !!this._watcherOwner && this._watcherOwner !== ours;
            let want;
            if (mode === 'off')
                want = 'none';
            else if (mode === 'own')
                want = takenByOther ? 'client' : 'watcher';
            else
                want = takenByOther || this._otherTrayExtensionActive() ? 'none' : 'watcher';

            // A client follows one particular watcher process.
            if (want === this._state &&
                !(want === 'client' && this._client?.owner !== this._watcherOwner))
                return;
            this._setState(want);
        } catch (e) {
            this._log.error('choosing the status icon host failed:', e);
        }
    }

    _setState(state) {
        this._stopSource();
        this._state = state;
        if (state === 'watcher') {
            this._watcher = new StatusNotifierWatcher(this._connection, this._log);
            this._watcher.connect('item-added', (_w, id, bus, path) => this._addItem(id, bus, path));
            this._watcher.connect('item-removed', (_w, id) => this._removeItem(id));
            this._watcher.connect('lost', () => {
                // Another process got the name first; the owner watch
                // tells us who, and _evaluate() picks client or none.
                this._log.debug('StatusNotifierWatcher name taken');
                if (this._state === 'watcher') {
                    this._stopSource();
                    this._state = 'none';
                }
            });
        } else if (state === 'client') {
            this._client = new WatcherClient(this._connection, this._watcherOwner, this._log, {
                onAdd: (id, bus, path) => this._addItem(id, bus, path),
                onRemove: id => this._removeItem(id),
            });
        }
    }

    _stopSource() {
        this._watcher?.destroy();
        this._watcher = null;
        this._client?.destroy();
        this._client = null;
        for (const id of [...this._items.keys()])
            this._removeItem(id);
    }

    // ---- items -------------------------------------------------------------

    _addItem(id, busName, path) {
        if (this._items.has(id) || this._destroyed)
            return;
        const item = new StatusNotifierItem(this._connection, busName, path, this._log);
        const entry = {item, button: null};
        this._items.set(id, entry);
        item.connect('ready', () => {
            try {
                this._showItem(entry);
            } catch (e) {
                this._log.error(`showing status icon ${id} failed:`, e);
            }
        });
        item.connect('vanished', () => this._removeItem(id));
    }

    _showItem(entry) {
        if (entry.button || this._destroyed)
            return;
        const role = this._roleFor(entry.item);
        const button = new TrayButton(entry.item, this._icons, this._log);
        entry.button = button;
        const box = Main.panel._rightBox;
        const qs = Main.panel.statusArea.quickSettings?.container;
        // App icons go before our own widgets (and the split system icons),
        // like the app icons sit left of the system ones on macOS.
        const children = box.get_children();
        const ours = Object.entries(Main.panel.statusArea)
            .filter(([r]) => r.startsWith('banana-') && !r.startsWith('banana-tray-'))
            .map(([, i]) => children.indexOf(i?.container))
            .filter(i => i >= 0);
        const qsIndex = qs && qs.get_parent() === box ? children.indexOf(qs) : children.length;
        const index = ours.length ? Math.min(...ours) : qsIndex;
        Main.panel.addToStatusArea(role, button, index, 'right');
    }

    _roleFor(item) {
        const base = (item.props.id || item.busName)
            .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
        let role = `banana-tray-${base}`;
        for (let n = 2; Main.panel.statusArea[role]; n++)
            role = `banana-tray-${base}-${n}`;
        return role;
    }

    _removeItem(id) {
        const entry = this._items.get(id);
        if (!entry)
            return;
        this._items.delete(id);
        try {
            entry.button?.destroy();
        } catch (e) {
            this._log.error(e);
        }
        entry.item.destroy();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        this._connections.disconnectAll();
        if (this._ownerWatchId) {
            Gio.bus_unwatch_name(this._ownerWatchId);
            this._ownerWatchId = 0;
        }
        this._stopSource();
        this._state = 'none';
        this._icons.destroy();
        closeConnection(this._connection);
        this._connection = null;
    }
}

// Host side of somebody else's StatusNotifierWatcher (mode 'own' while the
// name is taken): follows its item list and registers us as a host.
class WatcherClient {
    constructor(connection, owner, log, {onAdd, onRemove}) {
        this._connection = connection;
        this.owner = owner;
        this._log = log;
        this._onAdd = onAdd;
        this._onRemove = onRemove;
        this._cancellable = new Gio.Cancellable();
        this._ids = new Set();
        this._signalIds = [];

        const pid = new Gio.Credentials().get_unix_pid();
        this._hostName = `org.kde.StatusNotifierHost-${pid}`;
        this._name = new OwnedName(connection, this._hostName);

        const subscribe = (member, cb) => this._signalIds.push(connection.signal_subscribe(owner,
            WATCHER_IFACE, member, WATCHER_PATH, null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _m, params) => {
                try {
                    const [service] = params.deep_unpack();
                    cb(service);
                } catch (e) {
                    this._log.error(e);
                }
            }));
        subscribe('StatusNotifierItemRegistered', s => this._add(s));
        subscribe('StatusNotifierItemUnregistered', s => this._remove(s));
        this._start();
    }

    async _start() {
        try {
            await this._name.request();
            dbusCall(this._connection, this.owner, WATCHER_PATH, WATCHER_IFACE,
                'RegisterStatusNotifierHost', new GLib.Variant('(s)', [this._hostName]),
                null, this._cancellable).catch(e => {
                if (!isCancelled(e))
                    this._log.warn('RegisterStatusNotifierHost failed:', e.message);
            });
            const reply = await dbusCall(this._connection, this.owner, WATCHER_PATH,
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [WATCHER_IFACE, 'RegisteredStatusNotifierItems']),
                '(v)', this._cancellable);
            const list = reply.get_child_value(0).get_variant();
            if (list.get_type_string() === 'as')
                list.get_strv().forEach(s => this._add(s));
        } catch (e) {
            if (!isCancelled(e))
                this._log.warn('reading the StatusNotifierWatcher failed:', e.message);
        }
    }

    _add(service) {
        if (this._cancellable.is_cancelled() || this._ids.has(service) || !service)
            return;
        this._ids.add(service);
        const [bus, path] = splitService(service);
        if (Gio.dbus_is_name(bus) && GLib.Variant.is_object_path(path))
            this._onAdd(service, bus, path);
    }

    _remove(service) {
        if (!this._ids.delete(service))
            return;
        this._onRemove(service);
    }

    destroy() {
        this._cancellable.cancel();
        for (const id of this._signalIds)
            this._connection.signal_unsubscribe(id);
        this._signalIds = [];
        this._name.release();
        this._ids.clear();
    }
}
