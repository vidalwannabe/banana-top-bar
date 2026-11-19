import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Finds a DBusMenu that an app published but never registered.
//
// Some Qt apps (seen with PCSX2 in Flatpak) hide their own menu bar because
// a registrar exists, export it on the bus at /MenuBar/<n>, and then never
// call RegisterWindow. This looks for such a menu among the bus connections
// of the processes in the window's own systemd app scope.
//
// Safety: read-only D-Bus calls (ListNames, GetConnectionUnixProcessID,
// Introspect) with timeouts and a cancellable; only processes of the
// window's app scope (cgroup.procs), only unique connection names, only
// /MenuBar/<n> or /com/canonical/menu/<n> paths implementing
// com.canonical.dbusmenu; hard limits on
// how much is looked at.

const DBUS = ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus'];
const MENU_IFACE = 'com.canonical.dbusmenu';
const CALL_TIMEOUT = 1000;
const MAX_PIDS = 64;
const MAX_NAMES = 1024;
const MAX_CANDIDATES = 8;
const MAX_MENUBARS = 32;

function call(connection, dest, path, iface, method, params, type, cancellable) {
    return new Promise((resolve, reject) => {
        connection.call(dest, path, iface, method, params, type ? new GLib.VariantType(type) : null,
            Gio.DBusCallFlags.NO_AUTO_START, CALL_TIMEOUT, cancellable, (c, res) => {
                try {
                    resolve(c.call_finish(res).deepUnpack());
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function readText(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(new TextDecoder().decode(bytes));
            } catch {
                resolve(null);
            }
        });
    });
}

function introspect(connection, name, path, cancellable) {
    return call(connection, name, path, 'org.freedesktop.DBus.Introspectable', 'Introspect',
        null, '(s)', cancellable).then(([xml]) => xml).catch(() => '');
}

// `scope` is a cgroup path such as
// /user.slice/.../app.slice/app-flatpak-net.pcsx2.PCSX2-123.scope.
// Resolves to {service, path} or null.
// `pidCache` (name -> pid) spares lookups of names already seen.
export async function probeMenuInScope(scope, cancellable, pidCache = new Map(), connection = Gio.DBus.session) {
    if (!/\/app-[^/]+\.scope$/.test(scope ?? '') || scope.includes('..'))
        return null;
    const procs = await readText(`/sys/fs/cgroup${scope}/cgroup.procs`, cancellable);
    if (!procs)
        return null;
    const pids = new Set(procs.split('\n').map(l => parseInt(l, 10)).filter(n => n > 0).slice(0, MAX_PIDS));
    if (!pids.size)
        return null;

    let names;
    try {
        [names] = await call(connection, ...DBUS, 'ListNames', null, '(as)', cancellable);
    } catch {
        return null;
    }
    const unique = names.filter(n => n.startsWith(':')).slice(0, MAX_NAMES);
    const live = new Set(unique);
    for (const name of [...pidCache.keys()]) {
        if (!live.has(name))
            pidCache.delete(name);
    }
    const owners = await Promise.all(unique.map(name => (pidCache.has(name)
        ? Promise.resolve([name, pidCache.get(name)])
        : call(connection, ...DBUS, 'GetConnectionUnixProcessID', new GLib.Variant('(s)', [name]),
            '(u)', cancellable).then(([pid]) => {
            pidCache.set(name, pid);
            return [name, pid];
        }).catch(() => [name, 0]))));
    const candidates = owners.filter(([, pid]) => pids.has(pid)).map(([name]) => name)
        .slice(0, MAX_CANDIDATES);

    // Qt uses /MenuBar/<n>, Firefox and Chromium /com/canonical/menu/<n>.
    for (const name of candidates) {
        for (const base of ['/MenuBar', '/com/canonical/menu']) {
            if (cancellable?.is_cancelled())
                return null;
            const root = await introspect(connection, name, base, cancellable);
            const numbers = [...root.matchAll(/<node name="([0-9A-Fa-f]+)"/g)].map(m => m[1])
                .slice(0, MAX_MENUBARS).reverse();
            for (const n of numbers) {
                const path = `${base}/${n}`;
                const xml = await introspect(connection, name, path, cancellable);
                if (xml.includes(`interface name="${MENU_IFACE}"`))
                    return {service: name, path};
            }
        }
    }
    return null;
}
