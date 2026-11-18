import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Small async D-Bus helpers for the tray. Nothing here blocks the main loop:
// every call goes through the async GDBus API, and owning a name uses
// RequestName / ReleaseName messages instead of g_bus_own_name(), whose
// g_bus_unown_name() sends a synchronous ReleaseName.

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

// Promise wrapper around Gio.DBusConnection.call(). Rejects on D-Bus errors
// and on cancellation; callers catch.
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

// Opens a private connection to the session bus, so the names we own do not
// collide with other code in the Shell process that uses Gio.DBus.session
// (another tray extension would get ALREADY_OWNER and share our export path).
// The address comes from the environment the Shell already has; the fallback
// only reads the environment / runtime dir as well, it sends no message.
export function openSessionConnection(cancellable) {
    return new Promise((resolve, reject) => {
        let address = GLib.getenv('DBUS_SESSION_BUS_ADDRESS');
        try {
            if (!address)
                address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null);
        } catch (e) {
            reject(e);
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

// Owns a well-known name on `connection` without queueing.
// onLost() runs when the request fails or the bus takes the name away.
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

    // Releases the name (also when a request is still in flight: the bus
    // handles messages in order, so the release comes after the request).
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

// Splits a watcher entry into bus name and object path.
//   ':1.42/org/ayatana/NotificationItem/x' -> [':1.42', '/org/ayatana/...']
//   'org.kde.StatusNotifierItem-12-1'      -> [that, '/StatusNotifierItem']
export function splitService(service) {
    const slash = service.indexOf('/');
    if (slash <= 0)
        return [service, DEFAULT_ITEM_PATH];
    return [service.slice(0, slash), service.slice(slash)];
}
