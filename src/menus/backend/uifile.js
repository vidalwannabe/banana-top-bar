import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Reads a GTK app's hamburger menu from the GtkBuilder files in its GResources
// (the binary itself or mapped .gresource files). No Shell imports.

const MAX_UI_FILES = 80;
const MAX_UI_BYTES = 512 * 1024;
const MAX_FILES = 16;

// GtkBuilder XML -> {domain, menus: [{id, items}]}; item: {label, action, target,
// hiddenWhen, context, accel, children (submenu)} or {section: [...]}.
export function parseMenus(xml) {
    const domain = prop(/<interface\b([^>]*)>/.exec(xml)?.[1] ?? '', 'domain') || null;
    const menus = [];
    const tagRe = /<(\/?)(menu|section|submenu|item|attribute|link)\b([^>]*?)(\/?)>|<!--[\s\S]*?-->/g;
    const stack = [];
    let m, attr = null, attrStart = 0;
    while ((m = tagRe.exec(xml))) {
        if (m[0].startsWith('<!--'))
            continue;
        const [, close, tag, rest, selfClose] = m;
        const top = stack[stack.length - 1];
        if (tag === 'attribute') {
            if (!close && !selfClose) {
                attr = {name: prop(rest, 'name'), context: prop(rest, 'context')};
                attrStart = tagRe.lastIndex;
            } else if (close && attr) {
                const value = unescape(xml.slice(attrStart, m.index).trim());
                if (top?.node && attr.name) {
                    top.node.attrs[attr.name] = value;
                    if (attr.name === 'label' && attr.context)
                        top.node.attrs.context = attr.context;
                }
                attr = null;
            }
            continue;
        }
        if (close) {
            const done = stack.pop();
            if (done?.tag === 'menu' && done.id)
                menus.push({id: done.id, items: done.node.children});
            continue;
        }
        const node = {attrs: {}, children: []};
        if (tag === 'menu') {
            if (stack.length === 0) {
                if (!selfClose)
                    stack.push({tag, id: prop(rest, 'id'), node});
            }
            continue;
        }
        if (!top)
            continue;
        if (tag === 'item' || tag === 'submenu' || tag === 'section' || tag === 'link') {
            const kind = tag === 'link'
                ? (prop(rest, 'name') === 'submenu' ? 'submenu' : 'section') : tag;
            const entry = {kind, node};
            if (top.tag === 'item' && tag === 'link')
                top.node.link = entry;
            else
                top.node.children.push(entry);
            if (!selfClose)
                stack.push({tag, node});
        }
    }
    return {domain, menus: menus.map(menu => ({id: menu.id, items: menu.items.map(toItem).filter(Boolean)}))};
}

function toItem(entry) {
    const {kind, node} = entry;
    const a = node.attrs;
    if (kind === 'section' && !node.link)
        return {section: node.children.map(toItem).filter(Boolean), label: a.label ?? null};
    if (kind === 'item' && node.link?.kind === 'section')
        return {section: node.link.node.children.map(toItem).filter(Boolean), label: a.label ?? null};
    const children = kind === 'submenu' ? node.children
        : node.link?.kind === 'submenu' ? node.link.node.children : null;
    return {
        label: a.label ?? '',
        action: a.action ?? null,
        target: a.target ?? null,
        hiddenWhen: a['hidden-when'] ?? null,
        context: a.context ?? null,
        accel: a.accel ?? null,
        children: children ? children.map(toItem).filter(Boolean) : null,
    };
}

function prop(rest, name) {
    return new RegExp(`\\b${name}=(["'])(.*?)\\1`).exec(rest)?.[2] ?? null;
}

function unescape(s) {
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// The hamburger menu: the one with the most About/Preferences/Shortcuts-like
// actions; on a tie the bigger one (System Monitor's per-tab menus).
export function pickPrimaryMenu(menus) {
    const MARKERS = /\.(about|preferences|settings|show-preferences|show-help-overlay|shortcuts|help|quit|new-window)$/;
    let best = null, bestScore = 0, bestSize = 0;
    for (const menu of menus) {
        let score = 0, size = 0;
        const visit = items => items.forEach(i => {
            if (i.section) {
                visit(i.section);
            } else if (i.action) {
                size++;
                if (MARKERS.test(i.action))
                    score++;
            }
            if (i.children)
                visit(i.children);
        });
        visit(menu.items);
        if (/primary|main|app|hamburger/i.test(menu.id))
            score += 0.5;
        if (score > bestScore || (score === bestScore && size > bestSize)) {
            best = menu;
            bestScore = score;
            bestSize = size;
        }
    }
    return bestScore >= 1 ? best : null;
}

const MAX_SECTION_BYTES = 64 * 1024 * 1024;
const MAX_RODATA_BYTES = 16 * 1024 * 1024;
const MAX_EMBEDDED = 64;
const encoder = new TextEncoder();
const GVDB_MAGIC = encoder.encode('GVariant\0\0\0\0\0\0\0\0');
const OPEN_TAG = encoder.encode('<interface');
const CLOSE_TAG = encoder.encode('</interface>');
const MENU_TAG = encoder.encode('<menu');
const MAX_BUNDLES = 4;
const decoder = new TextDecoder();

Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.File.prototype, 'read_async');

// `count` bytes at `offset`, or null if the file is shorter.
async function readAt(stream, offset, count, cancellable) {
    stream.seek(offset, GLib.SeekType.SET, cancellable);
    const chunks = [];
    let got = 0;
    while (got < count) {
        // eslint-disable-next-line no-await-in-loop
        const bytes = await stream.read_bytes_async(count - got, GLib.PRIORITY_LOW, cancellable);
        const size = bytes.get_size();
        if (size === 0)
            return null;
        chunks.push(bytes.toArray());
        got += size;
    }
    if (chunks.length === 1)
        return chunks[0];
    const out = new Uint8Array(count);
    let at = 0;
    for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
    }
    return out;
}

// An ELF file's ".gresource.*" sections, as `gresource` finds them; without
// them, its .rodata (Rust apps embed bundles and templates there).
async function elfResourceSections(stream, cancellable) {
    const ident = await readAt(stream, 0, 64, cancellable);
    if (!ident || ident[0] !== 0x7f || ident[1] !== 0x45 || ident[2] !== 0x4c || ident[3] !== 0x46)
        return [];
    const is64 = ident[4] === 2, le = ident[5] === 1;
    const h = new DataView(ident.buffer, ident.byteOffset, ident.length);
    const word = (view, at) => is64 ? Number(view.getBigUint64(at, le)) : view.getUint32(at, le);
    const shoff = word(h, is64 ? 0x28 : 0x20);
    const shentsize = h.getUint16(is64 ? 0x3a : 0x2e, le);
    const shnum = h.getUint16(is64 ? 0x3c : 0x30, le);
    const shstrndx = h.getUint16(is64 ? 0x3e : 0x32, le);
    if (!shoff || !shnum || shstrndx >= shnum || shentsize < (is64 ? 64 : 40))
        return [];
    const table = await readAt(stream, shoff, shnum * shentsize, cancellable);
    if (!table)
        return [];
    const t = new DataView(table.buffer, table.byteOffset, table.length);
    const sections = [];
    for (let i = 0; i < shnum; i++) {
        const at = i * shentsize;
        sections.push({
            name: t.getUint32(at, le),
            type: t.getUint32(at + 4, le),
            offset: word(t, at + (is64 ? 24 : 16)),
            size: word(t, at + (is64 ? 32 : 20)),
        });
    }
    const strtab = sections[shstrndx];
    const names = await readAt(stream, strtab.offset, strtab.size, cancellable);
    if (!names)
        return [];
    const nameOf = at => decoder.decode(names.subarray(at, names.indexOf(0, at)));
    const SHT_NOBITS = 8;
    const usable = s => s.type !== SHT_NOBITS && s.size && s.size <= MAX_SECTION_BYTES;
    const found = [];
    for (const s of sections) {
        if (!usable(s) || !nameOf(s.name).startsWith('.gresource.'))
            continue;
        // eslint-disable-next-line no-await-in-loop
        const data = await readAt(stream, s.offset, s.size, cancellable);
        if (data)
            found.push({resource: data});
    }
    const rodata = sections.find(s => usable(s) && s.size <= MAX_RODATA_BYTES && nameOf(s.name) === '.rodata');
    if (!found.length && rodata) {
        const data = await readAt(stream, rodata.offset, rodata.size, cancellable);
        if (data)
            found.push(...embedded(data));
    }
    return found;
}

// GResource bundles ({resource}) and inline <interface> templates ({xml}) in raw
// data. Byte searches only: decoding megabytes of .rodata to text took seconds.
export function embedded(data) {
    const found = [];
    let bundles = 0;
    for (let at = findBytes(data, GVDB_MAGIC); at >= 0 && bundles < MAX_BUNDLES;
        at = findBytes(data, GVDB_MAGIC, at + 1), bundles++)
        found.push({resource: data.subarray(at)});
    for (let at = findBytes(data, OPEN_TAG); at >= 0 && found.length < MAX_EMBEDDED;) {
        const end = findBytes(data, CLOSE_TAG, at);
        if (end < 0)
            break;
        const menu = findBytes(data, MENU_TAG, at);
        if (end - at <= MAX_UI_BYTES && menu >= 0 && menu < end)
            found.push({xml: decoder.decode(data.subarray(at, end + CLOSE_TAG.length))});
        at = findBytes(data, OPEN_TAG, end);
    }
    return found;
}

// Index of `pattern` in `data` from `from`, or -1 (native indexOf on the first byte).
export function findBytes(data, pattern, from = 0) {
    const first = pattern[0];
    const last = data.length - pattern.length;
    for (let at = data.indexOf(first, from); at >= 0 && at <= last; at = data.indexOf(first, at + 1)) {
        let i = 1;
        while (i < pattern.length && data[at + i] === pattern[i])
            i++;
        if (i === pattern.length)
            return at;
    }
    return -1;
}

// The GResources ({resource}) and inline templates ({xml}) in a .gresource file
// or an ELF binary, read in this process (none registered globally).
async function loadResources(path, cancellable) {
    if (path.endsWith('.gresource')) {
        try {
            return [{resource: Gio.Resource.load(path)}];
        } catch {
            return [];
        }
    }
    let stream;
    try {
        stream = await Gio.File.new_for_path(path).read_async(GLib.PRIORITY_LOW, cancellable);
        const found = await elfResourceSections(stream, cancellable);
        return found.flatMap(f => {
            if (f.xml)
                return [f];
            try {
                return [{resource: Gio.Resource.new_from_data(new GLib.Bytes(f.resource))}];
            } catch {
                return [];
            }
        });
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        return [];
    } finally {
        stream?.close(null);
    }
}

// Paths of the GtkBuilder files in a resource, sorted.
function uiPaths(resource) {
    const paths = [];
    const visit = dir => {
        let children;
        try {
            children = resource.enumerate_children(dir, Gio.ResourceLookupFlags.NONE);
        } catch {
            return;
        }
        for (const child of children) {
            if (child.endsWith('/'))
                visit(dir + child);
            else if (child.endsWith('.ui'))
                paths.push(dir + child);
        }
    };
    visit('/');
    return paths.sort();
}

function lookupText(resource, path) {
    try {
        const bytes = resource.lookup_data(path, Gio.ResourceLookupFlags.NONE);
        return bytes.get_size() <= MAX_UI_BYTES * 4 ? decoder.decode(bytes.toArray()) : null;
    } catch {
        return null;
    }
}

// [{path, xml}] for each GtkBuilder file in the file's GResources and templates.
export async function readUiFiles(file, cancellable = null) {
    const found = await loadResources(file, cancellable);
    return found.flatMap(f => f.xml ? [{path: null, xml: f.xml}]
        : uiPaths(f.resource).map(path => ({r: f.resource, path})))
        .slice(0, MAX_UI_FILES)
        .map(({r, path, xml}) => ({path, xml: xml ?? lookupText(r, path)}));
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

// Files holding the process's GResources: its executable, mapped .gresource files
// and those in its data dirs (/usr/share/<app id>, Flatpak's /app/share/<app id>).
export function resourceFiles(pid, appId = null) {
    const files = new Set();
    const root = `/proc/${pid}/root`;
    const onHost = path => {
        if (!path)
            return null;
        if (GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            return path;
        // Sandboxed (Flatpak) path: reach it through the process's root.
        const inRoot = `${root}${path}`;
        return GLib.file_test(inRoot, GLib.FileTest.IS_REGULAR) ? inRoot : null;
    };
    let exe = null;
    try {
        exe = GLib.file_read_link(`/proc/${pid}/exe`);
        files.add(onHost(exe));
    } catch {}
    for (const line of (readText(`/proc/${pid}/maps`) ?? '').split('\n')) {
        const path = line.slice(line.indexOf('/'));
        if (line.includes('/') && path.endsWith('.gresource'))
            files.add(onHost(path));
    }
    const names = [appId, exe && GLib.path_get_basename(exe)].filter(n => n && /^[\w.-]+$/.test(n));
    for (const dir of names.flatMap(n => [`/usr/share/${n}`, `${root}/app/share/${n}`])) {
        for (const name of listDir(dir).filter(n => n.endsWith('.gresource')).slice(0, MAX_FILES))
            files.add(`${dir}/${name}`);
    }
    files.delete(null);
    return [...files].slice(0, MAX_FILES);
}

function listDir(path) {
    try {
        const names = [];
        const dir = GLib.Dir.open(path, 0);
        for (let n; (n = dir.read_name()) !== null;)
            names.push(n);
        dir.close();
        return names;
    } catch {
        return [];
    }
}

// The process's primary menu, or null: {domain, items}.
// The process's primary menu, or null: {domain, items, shortcuts} (see parseShortcuts).
export async function readAppMenu(pid, cancellable, appId = null) {
    const menus = [];
    const shortcuts = {actions: {}, titles: {}};
    let domain = null;
    for (const file of resourceFiles(pid, appId)) {
        for (const {xml} of await readUiFiles(file, cancellable)) {
            if (!xml)
                continue;
            if (xml.includes('Shortcut'))
                parseShortcuts(xml, shortcuts);
            if (!xml.includes('<menu'))
                continue;
            const parsed = parseMenus(xml);
            domain ??= parsed.domain;
            menus.push(...parsed.menus);
        }
    }
    const menu = pickPrimaryMenu(menus);
    return menu ? {domain, items: menu.items, shortcuts} : null;
}

// Shortcuts a GtkBuilder file declares, into `out` (first one wins):
// actions: {'win.new-tab': accel}, from GtkShortcut "action(...)" triggers and
// GtkShortcutsShortcut action-name; titles: {normalized title: accel}, from
// shortcuts windows (their titles often match menu labels).
export function parseShortcuts(xml, out = {actions: {}, titles: {}}) {
    const property = (body, name) => {
        const m = new RegExp(`<property name="${name}"[^>]*>([^<]*)<`).exec(body);
        return m ? unescape(m[1]).trim() : null;
    };
    const objects = /<object class="(GtkShortcut|GtkShortcutsShortcut)"[^>]*>([\s\S]*?)<\/object>/g;
    for (const [, cls, body] of xml.matchAll(objects)) {
        if (cls === 'GtkShortcut') {
            const accel = firstAccel(property(body, 'trigger'), '|');
            const action = /^action\(([\w.-]+)\)$/.exec(property(body, 'action') ?? '')?.[1];
            if (accel && action)
                out.actions[action] ??= accel;
            continue;
        }
        const accel = firstAccel(property(body, 'accelerator'), ' ');
        if (!accel)
            continue;
        const action = property(body, 'action-name');
        if (action)
            out.actions[action] ??= accel;
        const title = normalizeLabel(property(body, 'title'));
        if (title)
            out.titles[title] ??= accel;
    }
    return out;
}

// One plain GTK accelerator from a list, or null ('<ctrl>0...8' ranges are not one).
function firstAccel(text, separator) {
    const accel = (text ?? '').split(separator).map(s => s.trim()).find(Boolean);
    return accel && isAccel(accel) ? accel : null;
}

// A GTK accelerator: modifiers and a key, or a bare key that is clearly one
// (settings strings like 'default' are not).
export function isAccel(text) {
    const m = /^((?:<[A-Za-z0-9_]+>)*)([A-Za-z0-9_]+)$/.exec(text ?? '');
    return !!m && (m[1] !== '' || m[2].length === 1 || BARE_KEYS.test(m[2]));
}

const BARE_KEYS = /^(F\d{1,2}|Delete|Escape|Return|Home|End|Page_Up|Page_Down|Insert|BackSpace|Menu|Left|Right|Up|Down)$/;

// 'Set as _Background…' -> 'set as background'.
export function normalizeLabel(label) {
    return (label ?? '').replace(/_/g, '').replace(/(…|\.\.\.)$/, '').trim().toLowerCase();
}

// Toolkit catalogs an app process also loads; never the app's own domain.
const TOOLKIT_DOMAINS = /^(gtk\d+|gtk\d+-properties|glib\d+|libadwaita|gtksourceview-\d+|libgweather-[\d.]+.*|gnome-desktop-\d+|libc|json-glib-[\d.]+|libsoup-[\d.]+|gsettings-desktop-schemas|tracker\d*|libhandy\d*|gcr-\d+|gdk-pixbuf|atk\d+|xdg-desktop-portal|webkit\dgtk-[\d.]+)$/;

// The app's gettext domain: of the candidates and the catalogs the process has
// open, the one that translates the most `labels` (or the first installed).
export function findDomain(candidates, pid, labels = []) {
    const langs = GLib.get_language_names().filter(l => l !== 'C');
    const appLocale = `/proc/${pid}/root/app/share/locale`;
    const roots = ['/usr/share/locale', '/usr/local/share/locale', appLocale];
    const mapped = [];
    for (const line of (readText(`/proc/${pid}/maps`) ?? '').split('\n')) {
        const m = /\/LC_MESSAGES\/([^/]+)\.mo$/.exec(line);
        if (m && !TOOLKIT_DOMAINS.test(m[1]) && !mapped.includes(m[1]))
            mapped.push(m[1]);
    }
    let best = null, bestCount = -1;
    for (const domain of [...new Set([...candidates.filter(Boolean), ...mapped])]) {
        const dir = roots.find(d => langs.some(lang =>
            GLib.file_test(`${d}/${lang}/LC_MESSAGES/${domain}.mo`, GLib.FileTest.EXISTS)));
        if (!dir)
            continue;
        if (!dir.startsWith('/usr/share'))
            imports.gettext.bindtextdomain(domain, dir);
        const count = labels.filter(l => l && translate(domain, l.label, l.context) !== l.label).length;
        if (count > bestCount) {
            best = domain;
            bestCount = count;
        }
    }
    return best;
}

// Labels of a parsed menu tree, as [{label, context}].
export function menuLabels(items, out = []) {
    for (const i of items) {
        if (i.section)
            menuLabels(i.section, out);
        else if (i.label)
            out.push({label: i.label, context: i.context});
        if (i.children)
            menuLabels(i.children, out);
    }
    return out;
}

export function translate(domain, label, context) {
    if (!domain || !label)
        return label;
    try {
        return context ? GLib.dpgettext2(domain, context, label) : GLib.dgettext(domain, label);
    } catch {
        return label;
    }
}
