import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {makeLogger} from '../../shared/log.js';

// com.canonical.AppMenu.Registrar: X11 apps (Qt, Electron, Chromium,
// LibreOffice, JetBrains, GTK 3 with appmenu-gtk-module) register their
// DBusMenu here by X window id.
//
// When the name is free, this class serves it. When another process owns it,
// this class is a client of that registrar instead. Either way:
//   lookup(xid) -> {service, path} | null
//   lookupByPid(pid) -> {service, path} | null (server mode only)
//   signal 'changed' (registrar, xid) when a window's entry appears, changes
//   or goes away; 'pid-changed' (registrar, pid) once a registrant's process
//   is known.
// Pure Gio: no Shell or Meta imports, so it can be tested with plain gjs
// (only signals.js needs a shim there).

const NAME = 'com.canonical.AppMenu.Registrar';
const PATH = '/com/canonical/AppMenu/Registrar';
const IFACE = `<node>
  <interface name="${NAME}">
    <method name="RegisterWindow">
      <arg type="u" name="windowId" direction="in"/>
      <arg type="o" name="menuObjectPath" direction="in"/>
    </method>
    <method name="UnregisterWindow">
      <arg type="u" name="windowId" direction="in"/>
    </method>
    <method name="GetMenuForWindow">
      <arg type="u" name="windowId" direction="in"/>
      <arg type="s" name="service" direction="out"/>
      <arg type="o" name="menuObjectPath" direction="out"/>
    </method>
    <signal name="WindowRegistered">
      <arg type="u" name="windowId"/>
      <arg type="s" name="service"/>
      <arg type="o" name="menuObjectPath"/>
    </signal>
    <signal name="WindowUnregistered">
      <arg type="u" name="windowId"/>
    </signal>
  </interface>
</node>`;

// Upper bound on registered windows, so a misbehaving client cannot grow the
// map without limit.
const MAX_WINDOWS = 4096;

const log = makeLogger('menu-backend');

// Registrations outlive a disable/enable cycle (GNOME disables extensions
// while the screen is locked): Qt apps register only once.
const kept = new Map(); // xid -> {service, path, pid, cgroup, serial}

export class Registrar extends Signals.EventEmitter {
    constructor(connection = Gio.DBus.session) {
        super();
        this._connection = connection;
        this._entries = new Map(); // xid -> {service, path}
        this._watches = new Map(); // service -> watch id
        this._pendingLookups = new Set();
        this._ownId = 0;
        this._exported = null;
        this._signalIds = [];
        this._mode = 'none'; // 'server' | 'client' | 'none'
        this._serial = 0;
        this._cancellable = new Gio.Cancellable();
    }

    get mode() {
        return this._mode;
    }

    start() {
        this._ownId = Gio.bus_own_name_on_connection(this._connection, NAME,
            Gio.BusNameOwnerFlags.DO_NOT_QUEUE,
            () => this._becomeServer(),
            () => this._becomeClient());
    }

    stop() {
        if (this._mode === 'server') {
            kept.clear();
            for (const [xid, e] of this._entries)
                kept.set(xid, e);
        }
        this._cancellable.cancel();
        this._stopServer();
        this._stopClient();
        if (this._ownId) {
            Gio.bus_unown_name(this._ownId);
            this._ownId = 0;
        }
        this._entries.clear();
        this._mode = 'none';
    }

    // The newest entry registered by the process `pid`. Apps on Wayland
    // (Qt) register with a window id that matches no X window, so the
    // backend falls back to the window's process.
    lookupByPid(pid) {
        if (!pid)
            return null;
        let best = null;
        for (const entry of this._entries.values()) {
            if (entry.pid === pid && (!best || entry.serial > best.serial))
                best = entry;
        }
        return best;
    }

    // The newest entry registered from the systemd scope `cgroup`.
    lookupByCgroup(cgroup) {
        if (!cgroup)
            return null;
        let best = null;
        for (const entry of this._entries.values()) {
            if (entry.cgroup === cgroup && (!best || entry.serial > best.serial))
                best = entry;
        }
        return best;
    }

    _resolvePid(entry) {
        this._connection.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [entry.service]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 2000, this._cancellable, (conn, res) => {
                try {
                    [entry.pid] = conn.call_finish(res).deepUnpack();
                    this.emit('pid-changed', entry.pid);
                } catch {
                    return;
                }
                // Sandboxed apps (Flatpak) talk to the bus through a proxy, a
                // different process from their windows; both live in the same
                // systemd scope, which is how their windows are found.
                readCgroup(entry.pid, this._cancellable).then(cgroup => {
                    if (!cgroup)
                        return;
                    entry.cgroup = cgroup;
                    this.emit('pid-changed', entry.pid);
                });
            });
    }

    lookup(xid) {
        if (!xid)
            return null;
        const entry = this._entries.get(xid);
        if (entry)
            return entry;
        if (this._mode === 'client')
            this._queryRemote(xid);
        return null;
    }

    // ---- server ----------------------------------------------------------

    _becomeServer() {
        if (this._mode === 'server' || this._cancellable.is_cancelled())
            return;
        this._stopClient();
        this._entries.clear();
        // Restore registrations from before the last disable; services that
        // went away meanwhile are dropped by their name watch.
        for (const [xid, e] of kept) {
            this._entries.set(xid, e);
            this._serial = Math.max(this._serial, e.serial);
            this._watch(e.service);
        }
        kept.clear();
        try {
            this._exported = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
            this._exported.export(this._connection, PATH);
            this._mode = 'server';
        } catch (e) {
            log.error('could not export the AppMenu registrar:', e);
            this._exported = null;
            this._mode = 'none';
        }
    }

    _stopServer() {
        if (this._exported) {
            try {
                this._exported.unexport();
            } catch {}
            this._exported = null;
        }
        for (const id of this._watches.values())
            Gio.bus_unwatch_name(id);
        this._watches.clear();
    }

    RegisterWindowAsync([xid, path], invocation) {
        try {
            const service = invocation.get_sender();
            if (!service || !GLib.Variant.is_object_path(path)) {
                invocation.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs', 'bad window id or path');
                return;
            }
            if (!this._entries.has(xid) && this._entries.size >= MAX_WINDOWS) {
                invocation.return_dbus_error('org.freedesktop.DBus.Error.LimitsExceeded', 'too many windows');
                return;
            }
            const entry = {service, path, pid: 0, cgroup: null, serial: ++this._serial};
            this._entries.set(xid, entry);
            this._watch(service);
            this._resolvePid(entry);
            invocation.return_value(null);
            this._exported?.emit_signal('WindowRegistered',
                new GLib.Variant('(uso)', [xid, service, path]));
            this.emit('changed', xid);
        } catch (e) {
            log.error('RegisterWindow failed:', e);
        }
    }

    UnregisterWindowAsync([xid], invocation) {
        try {
            const entry = this._entries.get(xid);
            // Only the window's own client may unregister it.
            if (entry && entry.service === invocation.get_sender())
                this._drop(xid);
            invocation.return_value(null);
        } catch (e) {
            log.error('UnregisterWindow failed:', e);
        }
    }

    GetMenuForWindowAsync([xid], invocation) {
        const entry = this._entries.get(xid);
        invocation.return_value(new GLib.Variant('(so)',
            entry ? [entry.service, entry.path] : ['', '/']));
    }

    _watch(service) {
        if (this._watches.has(service))
            return;
        const id = Gio.bus_watch_name_on_connection(this._connection, service,
            Gio.BusNameWatcherFlags.NONE, null, () => this._onVanished(service));
        this._watches.set(service, id);
    }

    _onVanished(service) {
        const id = this._watches.get(service);
        if (id) {
            Gio.bus_unwatch_name(id);
            this._watches.delete(service);
        }
        for (const [xid, entry] of [...this._entries]) {
            if (entry.service === service)
                this._drop(xid);
        }
    }

    _drop(xid) {
        const entry = this._entries.get(xid);
        if (!this._entries.delete(xid))
            return;
        if (entry?.pid)
            this.emit('pid-changed', entry.pid);
        this._exported?.emit_signal('WindowUnregistered', new GLib.Variant('(u)', [xid]));
        this.emit('changed', xid);
    }

    // ---- client of another registrar --------------------------------------

    _becomeClient() {
        // Called when the name is lost or could not be acquired.
        if (this._mode === 'client' || this._cancellable.is_cancelled())
            return;
        this._stopServer();
        this._entries.clear();
        this._mode = 'client';
        const sub = (signal, handler) => this._signalIds.push(
            this._connection.signal_subscribe(null, NAME, signal, PATH, null,
                Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
                    try {
                        handler(params.deepUnpack());
                    } catch (e) {
                        log.error(`${signal} handler failed:`, e);
                    }
                }));
        sub('WindowRegistered', ([xid, service, path]) => {
            this._entries.set(xid, {service, path});
            this.emit('changed', xid);
        });
        sub('WindowUnregistered', ([xid]) => {
            if (this._entries.delete(xid))
                this.emit('changed', xid);
        });
    }

    _stopClient() {
        for (const id of this._signalIds)
            this._connection.signal_unsubscribe(id);
        this._signalIds = [];
        this._pendingLookups.clear();
    }

    _queryRemote(xid) {
        if (this._pendingLookups.has(xid))
            return;
        this._pendingLookups.add(xid);
        this._connection.call(NAME, PATH, NAME, 'GetMenuForWindow',
            new GLib.Variant('(u)', [xid]), new GLib.VariantType('(so)'),
            Gio.DBusCallFlags.NONE, 2000, this._cancellable, (conn, res) => {
                this._pendingLookups.delete(xid);
                try {
                    const [service, path] = conn.call_finish(res).deepUnpack();
                    if (this._mode !== 'client' || !service || path === '/')
                        return;
                    this._entries.set(xid, {service, path});
                    this.emit('changed', xid);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log.debug(`GetMenuForWindow(${xid}) failed: ${e.message}`);
                }
            });
    }
}

// A process's cgroup (its systemd scope, such as
// app-flatpak-net.pcsx2.PCSX2-1234.scope), read asynchronously; null on error.
export function readCgroup(pid, cancellable = null) {
    return new Promise(resolve => {
        if (!pid) {
            resolve(null);
            return;
        }
        Gio.File.new_for_path(`/proc/${pid}/cgroup`).load_contents_async(cancellable, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                const text = new TextDecoder().decode(bytes).trim();
                // cgroup v2: one line, "0::/path".
                const line = text.split('\n').find(l => l.startsWith('0::')) ?? text.split('\n')[0];
                const path = line.slice(line.indexOf('::') + 2);
                // Only app scopes identify an app; a shared slice would match
                // unrelated processes.
                resolve(/\.scope$/.test(path) && /\/app-/.test(path) ? path : null);
            } catch {
                resolve(null);
            }
        });
    });
}
