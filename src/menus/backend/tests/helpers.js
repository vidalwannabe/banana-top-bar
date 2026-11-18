import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Small helpers for the backend tests.

export function assert(cond, message = 'assertion failed') {
    if (!cond)
        throw new Error(message);
}

export function assertEqual(actual, expected, message = '') {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e)
        throw new Error(`${message} expected ${e}, got ${a}`);
}

export function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

// Resolves when emitter emits `signal`, rejects after `ms`.
export function nextSignal(emitter, signal, ms = 3000) {
    return new Promise((resolve, reject) => {
        let timer = 0;
        const id = emitter.connect(signal, (...args) => {
            emitter.disconnect(id);
            GLib.source_remove(timer);
            resolve(args);
        });
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            emitter.disconnect(id);
            reject(new Error(`timed out waiting for '${signal}'`));
            return GLib.SOURCE_REMOVE;
        });
    });
}

// Polls `cond` until true or `ms` passes.
export async function until(cond, ms = 3000, what = 'condition') {
    const end = GLib.get_monotonic_time() + ms * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
}

// A second, private connection to the session bus, so the code under test
// talks to a different unique name, as with a real app.
export function newSessionConnection() {
    const address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null);
    return Gio.DBusConnection.new_for_address_sync(address,
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
}

// Label tree of visible items, for compact comparisons.
export function labels(items) {
    return items.filter(i => i.visible).map(i => {
        if (i.type === 'separator')
            return '---';
        if (i.type === 'submenu')
            return {[i.label]: labels(i.children)};
        return i.label;
    });
}
