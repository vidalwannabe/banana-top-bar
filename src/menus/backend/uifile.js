import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Reads a GTK app's hamburger menu from the GtkBuilder files in its GResources
// (the binary itself or mapped .gresource files). No Shell imports.

const MAX_UI_FILES = 80;
const MAX_UI_BYTES = 512 * 1024;

// GtkBuilder XML -> {domain, menus: [{id, items}]}; item: {label, action, target,
// hiddenWhen, context, children (submenu)} or {section: [...]}.
export function parseMenus(xml) {
    const domain = /<interface[^>]*\bdomain="([^"]+)"/.exec(xml)?.[1] ?? null;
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
        children: children ? children.map(toItem).filter(Boolean) : null,
    };
}

function prop(rest, name) {
    return new RegExp(`\\b${name}="([^"]*)"`).exec(rest)?.[1] ?? null;
}

function unescape(s) {
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// The hamburger menu: the one with the most About/Preferences/Shortcuts-like actions.
export function pickPrimaryMenu(menus) {
    const MARKERS = /\.(about|preferences|settings|show-preferences|show-help-overlay|shortcuts|help|quit|new-window)$/;
    let best = null, bestScore = 0;
    for (const menu of menus) {
        let score = 0;
        const visit = items => items.forEach(i => {
            if (i.section)
                visit(i.section);
            else if (i.action && MARKERS.test(i.action))
                score++;
            if (i.children)
                visit(i.children);
        });
        visit(menu.items);
        if (/primary|main|app|hamburger/i.test(menu.id))
            score += 0.5;
        if (score > bestScore) {
            best = menu;
            bestScore = score;
        }
    }
    return bestScore >= 1 ? best : null;
}

const MAX_SECTION_BYTES = 64 * 1024 * 1024;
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

// The data of an ELF file's ".gresource.*" sections, as `gresource` finds them.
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
    const found = [];
    for (const s of sections) {
        if (s.type === SHT_NOBITS || !s.size || s.size > MAX_SECTION_BYTES ||
            !nameOf(s.name).startsWith('.gresource.'))
            continue;
        // eslint-disable-next-line no-await-in-loop
        const data = await readAt(stream, s.offset, s.size, cancellable);
        if (data)
            found.push(data);
    }
    return found;
}

// The GResources in a .gresource file or an ELF binary, read in this process
// (none registered globally).
async function loadResources(path, cancellable) {
    if (path.endsWith('.gresource')) {
        try {
            return [Gio.Resource.load(path)];
        } catch {
            return [];
        }
    }
    let stream;
    try {
        stream = await Gio.File.new_for_path(path).read_async(GLib.PRIORITY_LOW, cancellable);
        const sections = await elfResourceSections(stream, cancellable);
        return sections.flatMap(data => {
            try {
                return [Gio.Resource.new_from_data(new GLib.Bytes(data))];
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

// [{path, xml}] for each GtkBuilder file in the file's GResources.
export async function readUiFiles(file, cancellable = null) {
    const resources = await loadResources(file, cancellable);
    return resources.flatMap(r => uiPaths(r).map(path => ({r, path})))
        .slice(0, MAX_UI_FILES)
        .map(({r, path}) => ({path, xml: lookupText(r, path)}));
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

// Files holding the process's GResources: its executable and mapped .gresource files.
export function resourceFiles(pid) {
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
    try {
        files.add(onHost(GLib.file_read_link(`/proc/${pid}/exe`)));
    } catch {}
    for (const line of (readText(`/proc/${pid}/maps`) ?? '').split('\n')) {
        const path = line.slice(line.indexOf('/'));
        if (line.includes('/') && path.endsWith('.gresource'))
            files.add(onHost(path));
    }
    files.delete(null);
    return [...files];
}

// The process's primary menu, or null: {domain, items}.
export async function readAppMenu(pid, cancellable) {
    const menus = [];
    let domain = null;
    for (const file of resourceFiles(pid)) {
        for (const {xml} of await readUiFiles(file, cancellable)) {
            if (!xml || !xml.includes('<menu'))
                continue;
            const parsed = parseMenus(xml);
            domain ??= parsed.domain;
            menus.push(...parsed.menus);
        }
    }
    const menu = pickPrimaryMenu(menus);
    return menu ? {domain, items: menu.items} : null;
}

// The app's gettext domain: one with a translation installed, from the candidates.
export function findDomain(candidates, pid) {
    const langs = GLib.get_language_names().filter(l => l !== 'C');
    const roots = ['/usr/share/locale', '/usr/local/share/locale', `/proc/${pid}/root/app/share/locale`];
    for (const domain of candidates.filter(Boolean)) {
        for (const dir of roots) {
            for (const lang of langs) {
                const mo = `${dir}/${lang}/LC_MESSAGES/${domain}.mo`;
                if (GLib.file_test(mo, GLib.FileTest.EXISTS)) {
                    if (!dir.startsWith('/usr/share'))
                        imports.gettext.bindtextdomain(domain, dir);
                    return domain;
                }
            }
        }
    }
    return null;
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
