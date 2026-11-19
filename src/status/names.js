import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Human names for status items, for the preferences list: the program behind
// each icon, never a role or D-Bus path. Generic rules only (see displayName).

const MAX_FILES = 300;
const MAX_DEPTH = 3;
const MAX_FILE_BYTES = 512 * 1024;
const owners = new Map(); // GType name -> extension or null
// Our own UUID, from this file's path: never reported as an owner.
const selfUuid = /\/extensions\/([^/]+)\//.exec(import.meta.url)?.[1] ?? null;

// `stockNames`: {role: () => name} for the Shell's own items.
export function displayName(role, indicator, stockNames = {}) {
    const stock = stockNames[role]?.();
    if (stock)
        return stock;
    // Our split Quick Settings icons: the icon they hold.
    if (indicator?._bananaSource)
        return actorName(indicator._bananaSource) ?? pretty(role);
    // App icons (StatusNotifierItem): the title the app gives.
    const item = indicator?._bananaTrayItem;
    if (item) {
        const p = item.props ?? {};
        return p.title || p.tooltipTitle || pretty(p.id || role);
    }
    const ext = extensionByUuid(role) ?? ownerOf(indicator);
    if (ext)
        return ext.metadata.name;
    return accessibleName(indicator) ?? pretty(role);
}

// A Quick Settings indicator: its extension, its toggle's title, its class or
// module (UnsafeModeIndicator -> Unsafe Mode), or its accessible name.
function actorName(actor) {
    const ext = ownerOf(actor);
    if (ext)
        return ext.metadata.name;
    const toggle = (actor.quickSettingsItems ?? []).map(i => i?.title).find(t => typeof t === 'string' && t);
    if (toggle)
        return toggle;
    // The class (UnsafeModeIndicator), or its module when the class is a bare "Indicator".
    const auto = /^Gjs_(?:ui_)?(?:status_)?(.+)_([^_]+)$/.exec(typeName(actor) ?? '');
    if (auto) {
        const cls = auto[2].replace(/(Indicator|Toggle|Item)$/, '');
        return pretty(cls || auto[1].split('_').pop());
    }
    return accessibleName(actor);
}

function accessibleName(actor) {
    const name = actor?.accessible_name;
    return typeof name === 'string' && name && !/^(Quick Settings|Panel)$/.test(name) ? name : null;
}

function typeName(obj) {
    try {
        return GObject.type_name(obj.constructor.$gtype);
    } catch {
        return null;
    }
}

function activeExtensions() {
    const manager = Main.extensionManager;
    return (manager?.getUuids?.() ?? [])
        .map(uuid => manager.lookup(uuid))
        .filter(ext => ext && ext.uuid !== selfUuid && ext.path && ext.metadata?.name);
}

function extensionByUuid(role) {
    if (!/@/.test(role ?? ''))
        return null;
    const ext = Main.extensionManager?.lookup?.(role);
    return ext && ext.uuid !== selfUuid && ext.metadata?.name ? ext : null;
}

// The extension whose code defines `obj`'s class, from its GType name: the
// module path in GJS's own names (Gjs_features_quickSettings_ColorSetIndicator),
// else the extension named at its start (GSConnectDeviceIndicator), else the
// one declaring that GTypeName.
function ownerOf(obj) {
    const gtype = obj ? typeName(obj) : null;
    if (!gtype)
        return null;
    if (owners.has(gtype))
        return owners.get(gtype);
    let owner = null;
    try {
        const exts = activeExtensions();
        if (gtype.startsWith('Gjs_')) {
            const tokens = gtype.slice(4).split('_');
            const cls = tokens.pop();
            owner = exts.find(ext => modulePaths(tokens).some(rel =>
                fileText(`${ext.path}/${rel}.js`)?.includes(cls))) ?? null;
        } else {
            const lower = gtype.toLowerCase();
            const key = ext => [ext.metadata.name, ext.uuid.split('@')[0]]
                .map(s => s.toLowerCase().replace(/[^a-z0-9]/g, '')).filter(s => s.length >= 4);
            owner = exts.find(ext => key(ext).some(k => lower.startsWith(k))) ??
                exts.find(ext => declares(ext.path, gtype)) ?? null;
        }
    } catch {}
    owners.set(gtype, owner);
    return owner;
}

// ['features', 'quickSettings'] -> 'features/quickSettings', 'features_quickSettings', ...
function modulePaths(tokens) {
    if (!tokens.length || tokens.length > 5)
        return [];
    let paths = [tokens[0]];
    for (const t of tokens.slice(1))
        paths = paths.flatMap(p => [`${p}/${t}`, `${p}_${t}`]);
    return paths;
}

function declares(dir, gtype) {
    const quoted = [`'${gtype}'`, `"${gtype}"`, `\`${gtype}\``];
    return jsFiles(dir).some(f => {
        const text = fileText(f);
        return text && quoted.some(q => text.includes(q));
    });
}

function jsFiles(dir, depth = 0, out = []) {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES)
        return out;
    let handle;
    try {
        handle = GLib.Dir.open(dir, 0);
    } catch {
        return out;
    }
    for (let name; (name = handle.read_name()) !== null && out.length < MAX_FILES;) {
        if (name.startsWith('.') || name === 'node_modules')
            continue;
        const path = `${dir}/${name}`;
        if (name.endsWith('.js'))
            out.push(path);
        else if (GLib.file_test(path, GLib.FileTest.IS_DIR))
            jsFiles(path, depth + 1, out);
    }
    handle.close();
    return out;
}

function fileText(path) {
    try {
        if (!GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            return null;
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok && bytes.length <= MAX_FILE_BYTES ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

// 'banana-qs-nightlight' -> 'Nightlight', 'nightLight' -> 'Night Light'.
function pretty(text) {
    const words = String(text ?? '')
        .replace(/^banana-(tray-|qs-)?/, '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .split(/[-_.\s/]+/)
        .filter(w => w && !/^[0-9a-f]{12,}$/i.test(w));
    if (!words.length)
        return String(text ?? '');
    words[0] = words[0][0].toUpperCase() + words[0].slice(1);
    return words.join(' ');
}
