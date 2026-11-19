import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Async D-Bus helpers. Names are owned with RequestName/ReleaseName messages, since
// g_bus_unown_name() releases synchronously.

export const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
export const WATCHER_PATH = '/StatusNotifierWatcher';
export const ITEM_IFACE = 'org.kde.StatusNotifierItem';
export const DEFAULT_ITEM_PATH = '/StatusNotifierItem';

export const WatcherIface = `
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg type="s" direction="in" name="service"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg type="s" direction="in" name="service"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg type="s" name="service"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg type="s" name="service"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
    <signal name="StatusNotifierHostUnregistered"/>
  </interface>
</node>`;

// RequestName flags and replies (D-Bus specification).
const DO_NOT_QUEUE = 4;
const REPLY_PRIMARY_OWNER = 1;
const REPLY_ALREADY_OWNER = 4;

// Promise wrapper for Gio.DBusConnection.call(); rejects on errors and cancellation.
export function dbusCall(connection, busName, objectPath, iface, method,
    params = null, replyType = null, cancellable = null, timeout = 10000) {
    return new Promise((resolve, reject) => {
        connection.call(busName, objectPath, iface, method, params,
            replyType ? new GLib.VariantType(replyType) : null,
            Gio.DBusCallFlags.NO_AUTO_START, timeout, cancellable,
            (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export function isCancelled(e) {
    return e instanceof GLib.Error &&
        e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// Private session bus connection, so our names don't collide with other Shell code
// on Gio.DBus.session (another tray extension would share our export path).
export function openSessionConnection(cancellable) {
    return new Promise((resolve, reject) => {
        const address = GLib.getenv('DBUS_SESSION_BUS_ADDRESS');
        if (!address) {
            reject(new Error('DBUS_SESSION_BUS_ADDRESS is not set'));
            return;
        }
        Gio.DBusConnection.new_for_address(address,
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
            null, cancellable, (_o, res) => {
                try {
                    resolve(Gio.DBusConnection.new_for_address_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export function closeConnection(connection) {
    if (!connection || connection.is_closed())
        return;
    connection.close(null, (conn, res) => {
        try {
            conn.close_finish(res);
        } catch {}
    });
}

// Owns a well-known name without queueing; onLost() runs on failure or loss.
export class OwnedName {
    constructor(connection, name, {onAcquired = () => {}, onLost = () => {}} = {}) {
        this._connection = connection;
        this._name = name;
        this._onAcquired = onAcquired;
        this._onLost = onLost;
        this._requested = false;
        this._released = false;
        this.owned = false;
        this._lostId = connection.signal_subscribe('org.freedesktop.DBus',
            'org.freedesktop.DBus', 'NameLost', '/org/freedesktop/DBus', name,
            Gio.DBusSignalFlags.NONE, () => {
                if (this._released || !this.owned)
                    return;
                this.owned = false;
                this._safe(this._onLost);
            });
    }

    async request() {
        this._requested = true;
        try {
            const reply = await dbusCall(this._connection, 'org.freedesktop.DBus',
                '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'RequestName',
                new GLib.Variant('(su)', [this._name, DO_NOT_QUEUE]), '(u)');
            if (this._released)
                return;
            const [code] = reply.deep_unpack();
            this.owned = code === REPLY_PRIMARY_OWNER || code === REPLY_ALREADY_OWNER;
            this._safe(this.owned ? this._onAcquired : this._onLost);
        } catch (e) {
            if (this._released)
                return;
            this.owned = false;
            this._safe(this._onLost);
        }
    }

    // Safe mid-request: the bus handles messages in order.
    release() {
        if (this._released)
            return;
        this._released = true;
        this.owned = false;
        if (this._lostId) {
            try {
                this._connection.signal_unsubscribe(this._lostId);
            } catch {}
            this._lostId = 0;
        }
        if (!this._requested || this._connection.is_closed())
            return;
        dbusCall(this._connection, 'org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ReleaseName',
            new GLib.Variant('(s)', [this._name]), '(u)').catch(() => {});
    }

    _safe(cb) {
        try {
            cb();
        } catch (e) {
            console.error('[Banana Top Bar:tray]', e);
        }
    }
}

// Splits a watcher entry into [busName, objectPath] (default '/StatusNotifierItem').
export function splitService(service) {
    const slash = service.indexOf('/');
    if (slash <= 0)
        return [service, DEFAULT_ITEM_PATH];
    return [service.slice(0, slash), service.slice(slash)];
}
