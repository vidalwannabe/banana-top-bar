import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Reads a GTK app's hamburger menu from the GtkBuilder files in its GResources
// (the binary itself or mapped .gresource files). No Shell imports.

const MAX_UI_FILES = 80;
const MAX_UI_BYTES = 512 * 1024;
const MAX_FILES = 16;
const MAX_SCRIPTS = 48;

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

// ---- widget menus (GTK 3) ------------------------------------------------

// Minimal XML tree for GtkBuilder files: {tag, attrs, children, text}.
export function parseXml(xml) {
    const root = {tag: '#root', attrs: {}, children: [], text: ''};
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    for (let m; (m = re.exec(xml));) {
        const top = stack[stack.length - 1];
        if (m[1] !== undefined) {
            top.text += m[1];
        } else if (m[2]) {
            if (stack.length > 1)
                stack.pop();
        } else if (m[3]) {
            const attrs = {};
            for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
                attrs[a[1]] = unescape(a[2] ?? a[3]);
            const node = {tag: m[3], attrs, children: [], text: ''};
            top.children.push(node);
            if (!m[5])
                stack.push(node);
        } else if (m[6] !== undefined && !m[0].startsWith('<')) {
            top.text += unescape(m[6]);
        }
    }
    return root;
}

// GTK 3 stock items: label and the shortcut GTK gave them.
const STOCK = {
    'gtk-new': ['_New', '<Control>n'], 'gtk-open': ['_Open', '<Control>o'],
    'gtk-save': ['_Save', '<Control>s'], 'gtk-save-as': ['Save _As', '<Control><Shift>s'],
    'gtk-close': ['_Close', '<Control>w'], 'gtk-quit': ['_Quit', '<Control>q'],
    'gtk-print': ['_Print', '<Control>p'], 'gtk-undo': ['_Undo', '<Control>z'],
    'gtk-redo': ['_Redo', '<Control><Shift>z'], 'gtk-cut': ['Cu_t', '<Control>x'],
    'gtk-copy': ['_Copy', '<Control>c'], 'gtk-paste': ['_Paste', '<Control>v'],
    'gtk-delete': ['_Delete', 'Delete'], 'gtk-select-all': ['Select _All', '<Control>a'],
    'gtk-find': ['_Find', '<Control>f'], 'gtk-refresh': ['_Refresh', '<Control>r'],
    'gtk-preferences': ['_Preferences', null], 'gtk-properties': ['_Properties', null],
    'gtk-help': ['_Help', 'F1'], 'gtk-about': ['_About', null],
};
const MENU_ITEMS = /^Gtk(Image|Check|Radio|Tearoff)?MenuItem$/;

// GtkMenuBar trees and GtkModelButton popovers -> [{id, items, menubar?, title?,
// context?}], items shaped like parseMenus'; a menu bar's title is its window's.
export function parseWidgetMenus(xml) {
    if (!/GtkMenuBar|GtkModelButton/.test(xml))
        return [];
    const root = parseXml(xml);
    const objects = [];
    const windows = new Map(); // object -> enclosing window object
    const walk = (n, win) => n.children.forEach(c => {
        let inner = win;
        if (c.tag === 'object') {
            objects.push(c);
            windows.set(c, win);
            if (/Window$|Dialog$/.test(c.attrs.class ?? ''))
                inner = c;
        }
        walk(c, inner);
    });
    walk(root, null);
    const byId = new Map(objects.filter(o => o.attrs.id).map(o => [o.attrs.id, o]));
    const menus = [];
    for (const o of objects) {
        if (o.attrs.class === 'GtkMenuBar') {
            const items = menuChildren(o, byId, 0);
            const win = windows.get(o);
            const p = win ? properties(win) : {};
            if (items.some(i => i.children?.length)) {
                menus.push({id: o.attrs.id ?? 'menubar', items, menubar: true,
                    title: typeof p.title === 'string' ? p.title : null, context: p['title:context'] ?? null});
            }
        } else if (/^Gtk(PopoverMenu|Popover)$/.test(o.attrs.class)) {
            const items = modelButtons(o);
            if (items.length)
                menus.push({id: o.attrs.id ?? 'popover', items});
        }
    }
    return menus;
}

function properties(o) {
    const out = {};
    for (const c of o.children) {
        if (c.tag === 'property' && c.attrs.name) {
            const name = c.attrs.name.replace(/_/g, '-');
            out[name] = c.children.find(k => k.tag === 'object') ?? c.text.trim();
            if (c.attrs.context)
                out[`${name}:context`] = c.attrs.context;
        }
    }
    return out;
}

function childObjects(o) {
    return o.children.filter(c => c.tag === 'child')
        .flatMap(c => c.children.filter(k => k.tag === 'object').map(obj => ({obj, type: c.attrs.type})));
}

// A GtkMenuShell's items; separators split them into sections.
function menuChildren(shell, byId, depth) {
    const sections = [[]];
    for (const {obj} of childObjects(shell)) {
        const cls = obj.attrs.class;
        if (cls === 'GtkSeparatorMenuItem') {
            sections.push([]);
            continue;
        }
        if (!MENU_ITEMS.test(cls))
            continue;
        const item = menuItem(obj, byId, depth);
        if (item)
            sections[sections.length - 1].push(item);
    }
    const nonEmpty = sections.filter(s => s.length);
    return nonEmpty.length <= 1 ? nonEmpty[0] ?? [] : nonEmpty.map(section => ({section, label: null}));
}

function menuItem(obj, byId, depth) {
    const p = properties(obj);
    if (p.visible === 'False' || p.visible === 'false')
        return null;
    let label = typeof p.label === 'string' ? p.label : '';
    let accel = null;
    const stock = STOCK[label];
    if (stock && /^(true|yes|1)$/i.test(p['use-stock'] ?? ''))
        [label, accel] = stock;
    if (!label)
        return null;
    const key = obj.children.find(c => c.tag === 'accelerator' && c.attrs.key);
    if (key)
        accel = gdkAccel(key.attrs.key, key.attrs.modifiers);
    let sub = childObjects(obj).find(c => c.type === 'submenu')?.obj ?? null;
    if (!sub && p.submenu)
        sub = typeof p.submenu === 'object' ? p.submenu : byId.get(p.submenu) ?? null;
    const children = sub && depth < 4 ? menuChildren(sub, byId, depth + 1) : null;
    return {
        label,
        action: typeof p['action-name'] === 'string' ? p['action-name'] : null,
        target: typeof p['action-target'] === 'string' ? p['action-target'] : null,
        hiddenWhen: null,
        context: p['label:context'] ?? null,
        accel,
        children,
    };
}

// GtkModelButtons in a popover, in order; GtkSeparators split sections.
function modelButtons(popover) {
    const sections = [[]];
    const walk = o => childObjects(o).forEach(({obj}) => {
        const cls = obj.attrs.class;
        if (cls === 'GtkSeparator') {
            sections.push([]);
        } else if (cls === 'GtkModelButton') {
            const p = properties(obj);
            const label = typeof p.text === 'string' ? p.text : '';
            if (label && typeof p['action-name'] === 'string' && !/^(false|0)$/i.test(p.visible ?? '')) {
                sections[sections.length - 1].push({
                    label, action: p['action-name'],
                    target: typeof p['action-target'] === 'string' ? p['action-target'] : null,
                    hiddenWhen: null, context: p['text:context'] ?? null, accel: null, children: null,
                });
            }
        } else {
            walk(obj);
        }
    });
    walk(popover);
    const nonEmpty = sections.filter(s => s.length);
    return nonEmpty.length <= 1 ? nonEmpty[0] ?? [] : nonEmpty.map(section => ({section, label: null}));
}

// <accelerator key="q" modifiers="GDK_CONTROL_MASK | GDK_SHIFT_MASK"/> -> '<Control><Shift>q'.
function gdkAccel(key, modifiers = '') {
    const names = {CONTROL: 'Control', SHIFT: 'Shift', MOD1: 'Alt', SUPER: 'Super', META: 'Meta'};
    const mods = (modifiers.match(/GDK_(\w+)_MASK/g) ?? [])
        .map(m => names[m.slice(4, -5)]).filter(Boolean).map(m => `<${m}>`).join('');
    return isAccel(mods + key) ? mods + key : null;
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
    // The next <menu> is searched once per hit, not per template: one pass in all.
    let menu = -2;
    for (let at = findBytes(data, OPEN_TAG); at >= 0 && found.length < MAX_EMBEDDED;) {
        const end = findBytes(data, CLOSE_TAG, at);
        if (end < 0)
            break;
        if (menu < at)
            menu = findBytes(data, MENU_TAG, at);
        if (menu < 0)
            break;
        if (end - at <= MAX_UI_BYTES && menu < end)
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

// Paths of the GtkBuilder files (and GJS scripts) in a resource, sorted.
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
            else if (child.endsWith('.ui') || child.endsWith('.js'))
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
    // Plain builder files and scripts (Python apps load them from their data dir).
    if (/\.(ui|glade|py|js)$/.test(file)) {
        const xml = fileSize(file) <= MAX_UI_BYTES ? readText(file) : null;
        return xml && xml.length <= MAX_UI_BYTES ? [{path: file, xml}] : [];
    }
    const found = await loadResources(file, cancellable);
    return found.flatMap(f => f.xml ? [{path: null, xml: f.xml}]
        : uiPaths(f.resource).map(path => ({r: f.resource, path})))
        .slice(0, MAX_UI_FILES)
        .map(({r, path, xml}) => ({path, xml: xml ?? lookupText(r, path)}));
}

function fileSize(path) {
    try {
        return Gio.File.new_for_path(path).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
    } catch {
        return Infinity;
    }
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

// Files holding the process's builder files: its executable, mapped .gresource
// files, and the .gresource, .ui and .glade files in its data dirs
// (/usr/share/<name>, Flatpak's /app/share/<name>; name: app id, executable or
// script), then the .py and .js files there (accels set in code).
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
    const base = exe && GLib.path_get_basename(exe);
    const candidates = [appId, appId?.split('.').pop(), base, scriptName(pid, base)];
    const names = [...new Set(candidates.flatMap(n => [n, n?.toLowerCase()]))]
        .filter(n => n && /^[\w.-]+$/.test(n));
    const uis = [], scripts = [];
    for (const dir of names.flatMap(n => [`/usr/share/${n}`, `/usr/local/share/${n}`, `${root}/app/share/${n}`])) {
        for (const name of listDir(dir).filter(n => n.endsWith('.gresource')).slice(0, MAX_FILES))
            files.add(`${dir}/${name}`);
        builderFiles(dir, 0, uis, scripts);
    }
    files.delete(null);
    return [...[...files].slice(0, MAX_FILES), ...new Set(uis), ...new Set(scripts)];
}

// Interpreted apps (python3 /usr/bin/menulibre, python3 -m pkg): the script's name.
function scriptName(pid, exe) {
    if (!/^(python[\d.]*|gjs(-console)?|perl[\d.]*|ruby[\d.]*|node)$/.test(exe ?? ''))
        return null;
    const args = (readText(`/proc/${pid}/cmdline`) ?? '').split('\0').slice(1);
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '-m')
            return args[i + 1]?.split('.')[0] ?? null;
        if (args[i] && !args[i].startsWith('-'))
            return GLib.path_get_basename(args[i]).replace(/\.(py|js)$/, '');
    }
    return null;
}

// .ui, .glade and script (.py, .js) files under `dir`, two levels down at most.
function builderFiles(dir, depth, out, scripts) {
    for (const name of listDir(dir)) {
        if (out.length >= MAX_UI_FILES)
            return;
        const path = `${dir}/${name}`;
        if (/\.(ui|glade)$/.test(name))
            out.push(path);
        else if (/\.(py|js)$/.test(name) && scripts.length < MAX_SCRIPTS)
            scripts.push(path);
        else if (depth < 2 && !name.startsWith('.') && GLib.file_test(path, GLib.FileTest.IS_DIR))
            builderFiles(path, depth + 1, out, scripts);
    }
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

// The process's menus, or null: {domain, items (hamburger) | null, shortcuts
// (see parseShortcuts), menubars: [{items, title, context}] (GTK 3 widget menu bars)}.
export async function readAppMenu(pid, cancellable, appId = null) {
    const menus = [];
    const menubars = [];
    const shortcuts = {actions: {}, titles: {}};
    let domain = null;
    for (const file of resourceFiles(pid, appId)) {
        for (const {path, xml} of await readUiFiles(file, cancellable)) {
            if (!xml)
                continue;
            if (/\.(py|js)$/.test(path ?? '')) {
                parseAccelCalls(xml, shortcuts);
                continue;
            }
            if (xml.includes('Shortcut'))
                parseShortcuts(xml, shortcuts);
            const widgets = parseWidgetMenus(xml);
            menubars.push(...widgets.filter(m => m.menubar));
            menus.push(...widgets.filter(m => !m.menubar));
            if (widgets.length || xml.includes('<menu'))
                domain ??= parseMenus(xml).domain;
            if (xml.includes('<menu'))
                menus.push(...parseMenus(xml).menus);
        }
    }
    // Real menu bars (GTK 3 GtkMenuBar with File, Edit...) go to the bar as is;
    // each window takes its own (see ActionsMenuSource).
    const bars = menubars.filter(m => m.items.filter(i => i.children?.length).length >= 2);
    const menu = pickPrimaryMenu(menus);
    if (!menu && !bars.length)
        return null;
    return {domain, items: menu?.items ?? null, shortcuts, menubars: bars};
}

// Shortcuts a GtkBuilder file declares, into `out` (first one wins):
// actions: {'win.new-tab': accel}, from GtkShortcut "action(...)" triggers and
// GtkShortcutsShortcut / AdwShortcutsItem action-name; titles: {normalized title: accel}, from
// shortcuts windows (their titles often match menu labels).
export function parseShortcuts(xml, out = {actions: {}, titles: {}}) {
    const property = (body, name) => {
        const m = new RegExp(`<property name="${name}"[^>]*>([^<]*)<`).exec(body);
        return m ? unescape(m[1]).trim() : null;
    };
    const objects = /<object class="(GtkShortcut|GtkShortcutsShortcut|AdwShortcutsItem)"[^>]*>([\s\S]*?)<\/object>/g;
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

// Accels a Python or GJS app sets in code, in files that call
// set_accels_for_action: ('win.open', ['<Ctrl>o']) pairs (direct calls, lists).
export function parseAccelCalls(text, out = {actions: {}, titles: {}}) {
    if (!text.includes('set_accels_for_action'))
        return out;
    const pairs = /["']((?:app|win|window|doc|view)\.[\w-]+)["']\s*,\s*[[(]\s*["']([^"']+)["']/g;
    for (const [, action, accel] of text.matchAll(pairs)) {
        if (isAccel(accel))
            out.actions[action] ??= accel;
    }
    // GNOME Builder's template: create_action('about', cb, ['<primary>q']), with
    // the prefix from that file's set_accels_for_action(f"app.{name}") (else both).
    const prefix = /set_accels_for_action\(\s*(?:f["'](app|win)\.\{|["'](app|win)\.["']\s*\+)/.exec(text);
    const prefixes = prefix ? [prefix[1] ?? prefix[2]] : ['app', 'win'];
    const helper = /create_action\(\s*["']([\w-]+)["']\s*,[^\[\n]*?\[\s*["']([^"']+)["']/g;
    for (const [, name, accel] of text.matchAll(helper)) {
        if (isAccel(accel))
            prefixes.forEach(p => (out.actions[`${p}.${name}`] ??= accel));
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
    for (const i of items ?? []) {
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
