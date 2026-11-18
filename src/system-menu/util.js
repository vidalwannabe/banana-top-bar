import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The Shell promisifies a few of these already; _promisify is idempotent.
Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.AppInfo, 'launch_default_for_uri_async');

const decoder = new TextDecoder('utf-8');

// Reads a whole file without blocking the main loop. Resolves to its text, or
// null when the file is missing or unreadable.
export async function readText(path, cancellable = null) {
    try {
        const [bytes] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
        return decoder.decode(bytes);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        return null;
    }
}

// The first file in `paths` that can be read.
export async function readFirst(paths, cancellable = null) {
    for (const path of paths) {
        // eslint-disable-next-line no-await-in-loop
        const text = await readText(path, cancellable);
        if (text !== null)
            return text;
    }
    return null;
}

// Calls a D-Bus method on the system bus. Resolves to the reply (a
// GLib.Variant tuple), or null when the service is missing or fails.
export async function systemCall(name, path, iface, method, params, cancellable = null) {
    try {
        const reply = await Gio.DBus.system.call(name, path, iface, method, params,
            null, Gio.DBusCallFlags.NONE, 3000, cancellable);
        return reply;
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        return null;
    }
}

export function isCancelled(e) {
    return e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ?? false;
}

const KEY_NAMES = {
    Escape: 'Esc',
    Return: 'Enter',
    Delete: 'Del',
    BackSpace: 'Backspace',
    space: 'Space',
    slash: '/',
};

// '<Control><Alt>Escape' -> 'Ctrl+Alt+Esc', for the hint next to a menu item.
export function acceleratorLabel(accel) {
    if (!accel)
        return '';
    const mods = [];
    const key = accel.replace(/<([^>]+)>/g, (_m, mod) => {
        const name = {
            control: 'Ctrl', primary: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt',
            super: 'Super', shift: 'Shift', meta: 'Meta', hyper: 'Hyper',
        }[mod.toLowerCase()];
        if (name && !mods.includes(name))
            mods.push(name);
        return '';
    });
    const order = ['Super', 'Ctrl', 'Alt', 'Shift', 'Meta', 'Hyper'];
    mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    let keyName = KEY_NAMES[key] ?? key;
    if (keyName.length === 1)
        keyName = keyName.toUpperCase();
    return [...mods, keyName].join('+');
}

// '~/x.svg' -> '/home/me/x.svg'.
export function expandHome(path) {
    if (path === '~' || path.startsWith('~/'))
        return GLib.get_home_dir() + path.slice(1);
    return path;
}
