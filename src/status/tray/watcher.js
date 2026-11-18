import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {
    OwnedName, WatcherIface, WATCHER_NAME, WATCHER_PATH, DEFAULT_ITEM_PATH,
} from './dbus.js';

// Our own org.kde.StatusNotifierWatcher, exported at /StatusNotifierWatcher
// on a private session bus connection.
//
// Signals (JS):
//   'item-added'   (id, busName, objectPath)
//   'item-removed' (id)
//   'acquired'     the name is ours
//   'lost'         the name could not be owned or was taken away
export class StatusNotifierWatcher extends Signals.EventEmitter {
    constructor(connection, log) {
        super();
        this._connection = connection;
        this._log = log;
        this._items = new Map(); // id -> {busName, path, watchId}
        this._hosts = new Map(); // service -> watchId
        this._destroyed = false;

        this._impl = Gio.DBusExportedObject.wrapJSObject(WatcherIface, this);
        this._impl.export(connection, WATCHER_PATH);

        this._name = new OwnedName(connection, WATCHER_NAME, {
            onAcquired: () => this.emit('acquired'),
            onLost: () => this.emit('lost'),
        });
        this._name.request();
    }

    get owned() {
        return this._name.owned;
    }

    items() {
        return [...this._items.entries()].map(([id, i]) => ({id, busName: i.busName, path: i.path}));
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        for (const id of [...this._items.keys()])
            this._removeItem(id, false);
        for (const watchId of this._hosts.values())
            Gio.bus_unwatch_name(watchId);
        this._hosts.clear();
        this._name.release();
        try {
            this._impl.unexport();
        } catch {}
        this._impl = null;
    }

    // ---- D-Bus interface ---------------------------------------------------

    RegisterStatusNotifierItemAsync([service], invocation) {
        try {
            const sender = invocation.get_sender();
            let busName, path;
            if (service.startsWith('/')) {
                busName = sender;
                path = service;
            } else if (Gio.dbus_is_name(service)) {
                busName = service;
                path = DEFAULT_ITEM_PATH;
            } else {
                invocation.return_error_literal(Gio.DBusError,
                    Gio.DBusError.INVALID_ARGS, `Invalid service ${service}`);
                return;
            }
            if (!Gio.dbus_is_name(busName) || !GLib.Variant.is_object_path(path)) {
                invocation.return_error_literal(Gio.DBusError,
                    Gio.DBusError.INVALID_ARGS, `Invalid service ${service}`);
                return;
            }
            invocation.return_value(null);
            this._addItem(busName, path);
        } catch (e) {
            this._log.error('RegisterStatusNotifierItem failed:', e);
            try {
                invocation.return_error_literal(Gio.DBusError, Gio.DBusError.FAILED, String(e));
            } catch {}
        }
    }

    RegisterStatusNotifierHostAsync([service], invocation) {
        try {
            invocation.return_value(null);
            if (this._hosts.has(service) || !Gio.dbus_is_name(service))
                return;
            const watchId = Gio.bus_watch_name_on_connection(this._connection,
                service, Gio.BusNameWatcherFlags.NONE, null, () => {
                    try {
                        const id = this._hosts.get(service);
                        if (id === undefined)
                            return;
                        this._hosts.delete(service);
                        Gio.bus_unwatch_name(id);
                        this._emitSignal('StatusNotifierHostUnregistered', null);
                    } catch (e) {
                        this._log.error(e);
                    }
                });
            this._hosts.set(service, watchId);
            this._emitSignal('StatusNotifierHostRegistered', null);
        } catch (e) {
            this._log.error('RegisterStatusNotifierHost failed:', e);
        }
    }

    get RegisteredStatusNotifierItems() {
        return [...this._items.keys()];
    }

    get IsStatusNotifierHostRegistered() {
        // We are a host ourselves.
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    // ---- items -------------------------------------------------------------

    _addItem(busName, path) {
        const id = `${busName}${path}`;
        if (this._items.has(id) || this._destroyed)
            return;
        const item = {busName, path, watchId: 0};
        this._items.set(id, item);
        // The vanished callback also runs right away when the name has no
        // owner (anymore) at the time we start watching.
        item.watchId = Gio.bus_watch_name_on_connection(this._connection,
            busName, Gio.BusNameWatcherFlags.NONE, null, () => {
                try {
                    this._removeItem(id, true);
                } catch (e) {
                    this._log.error(e);
                }
            });
        this._emitSignal('StatusNotifierItemRegistered', new GLib.Variant('(s)', [id]));
        this._propertiesChanged();
        this.emit('item-added', id, busName, path);
    }

    _removeItem(id, notify) {
        const item = this._items.get(id);
        if (!item)
            return;
        this._items.delete(id);
        if (item.watchId)
            Gio.bus_unwatch_name(item.watchId);
        if (notify) {
            this._emitSignal('StatusNotifierItemUnregistered', new GLib.Variant('(s)', [id]));
            this._propertiesChanged();
        }
        this.emit('item-removed', id);
    }

    _emitSignal(name, params) {
        if (this._destroyed || this._connection.is_closed())
            return;
        try {
            this._impl.emit_signal(name, params);
        } catch (e) {
            this._log.error(`emitting ${name} failed:`, e);
        }
    }

    _propertiesChanged() {
        if (this._destroyed || this._connection.is_closed())
            return;
        try {
            this._impl.emit_property_changed('RegisteredStatusNotifierItems',
                new GLib.Variant('as', this.RegisteredStatusNotifierItems));
        } catch (e) {
            this._log.error(e);
        }
    }
}
