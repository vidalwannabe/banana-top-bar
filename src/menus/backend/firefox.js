import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {makeLogger} from '../../shared/log.js';

// Firefox (and its forks) in the bar: a bookmark clicked with the middle
// button opens in a new tab, as in Firefox's own menus. Firefox's global menu
// can't do that itself: it runs every DBusMenu click as a plain left click,
// with no modifiers (widget/gtk/NativeMenuGtk.cpp). So the bookmark's URL is
// looked up by its label path in the profile's places.sqlite, the one the
// window's process has open, and handed to that Firefox (`--new-tab`).

Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const log = makeLogger('menu-backend');

// Firefox's bar menus come in a fixed order: File, Edit, View, History,
// Bookmarks, Tools, Help.
const BOOKMARKS_MENU = 4;
const BOOKMARK = 1;
const FOLDER = 2;
// The Bookmarks menu lists the bookmarks menu folder's items directly and the
// other root folders as submenus (Bookmarks Toolbar, Other Bookmarks, Mobile
// Bookmarks), with labels in the user's language.
const MENU_ROOT = 'menu________';
const OTHER_ROOTS = ['toolbar_____', 'unfiled_____', 'mobile______'];
const READ_TIMEOUT_MS = 4000;

// Firefox holds places.sqlite with an exclusive lock, so the script reads a
// copy (with the write-ahead log, which has the latest changes) in the user's
// runtime directory. Prints [id, parent, position, type, title, guid, url] rows.
const READ_SCRIPT = `
import json, os, shutil, sqlite3, sys, tempfile
src = sys.argv[1]
with tempfile.TemporaryDirectory(prefix='banana-places-', dir=os.environ.get('XDG_RUNTIME_DIR')) as d:
    db = os.path.join(d, 'places.sqlite')
    shutil.copyfile(src, db)
    if os.path.exists(src + '-wal'):
        shutil.copyfile(src + '-wal', db + '-wal')
    c = sqlite3.connect(db)
    rows = c.execute("SELECT b.id, b.parent, b.position, b.type, IFNULL(b.title, ''), b.guid, IFNULL(p.url, '') "
                     "FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk "
                     "WHERE b.type IN (1, 2) ORDER BY b.parent, b.position").fetchall()
    c.close()
print(json.dumps(rows))
`;

// Resolves true when `segments` (the clicked item's label path from the top
// menu: [{label, n}], n counting earlier siblings with the same label) is a
// bookmark of the Firefox running as `pid`, now opening in a new tab; false
// leaves the click to the menu. Never rejects.
export async function openBookmarkInNewTab(pid, topIndex, segments) {
    try {
        const found = await bookmarkAt(pid, topIndex, segments);
        if (!found)
            return false;
        const exe = GLib.file_read_link(`/proc/${pid}/exe`);
        // Firefox hands the URL to its running instance for that profile and
        // exits; the tab opens in the window used last, the focused one.
        Gio.Subprocess.new([exe, '--profile', found.profile, '--new-tab', found.url],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
        return true;
    } catch (e) {
        log.warn(`bookmark in a new tab: ${e?.message ?? e}`);
        return false;
    }
}

// {url, profile} of the bookmark at that label path, or null.
export async function bookmarkAt(pid, topIndex, segments) {
    if (topIndex !== BOOKMARKS_MENU || segments.length < 2)
        return null;
    const places = await placesOf(pid);
    if (!places)
        return null;
    const url = findBookmark(await readBookmarks(places), segments.slice(1));
    return url ? {url, profile: GLib.path_get_dirname(places)} : null;
}

// The places.sqlite that process `pid` has open, or null (not Firefox).
async function placesOf(pid) {
    const dir = Gio.File.new_for_path(`/proc/${pid}/fd`);
    const list = await dir.enumerate_children_async('standard::symlink-target',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, null);
    try {
        for (;;) {
            const infos = await list.next_files_async(100, GLib.PRIORITY_DEFAULT, null);
            if (infos.length === 0)
                return null;
            const hit = infos.map(i => i.get_symlink_target())
                .find(t => t?.endsWith('/places.sqlite'));
            if (hit)
                return hit;
        }
    } finally {
        list.close_async(GLib.PRIORITY_DEFAULT, null, null);
    }
}

async function readBookmarks(places) {
    const python = GLib.find_program_in_path('python3');
    if (!python)
        throw new Error('python3 not found');
    const cancellable = new Gio.Cancellable();
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, READ_TIMEOUT_MS, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    try {
        const proc = Gio.Subprocess.new([python, '-I', '-c', READ_SCRIPT, places],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        const [out, err] = await proc.communicate_utf8_async(null, cancellable);
        if (!proc.get_successful())
            throw new Error(`reading bookmarks failed: ${err?.trim().split('\n').pop()}`);
        return JSON.parse(out);
    } finally {
        if (!cancellable.is_cancelled())
            GLib.source_remove(timer);
    }
}

// The URL of the bookmark at `segments` below the Bookmarks menu, or null if
// none or several distinct ones fit. `rows` as READ_SCRIPT prints them.
export function findBookmark(rows, segments) {
    const children = new Map();
    const roots = new Map();
    for (const [id, parent, , type, title, guid, url] of rows) {
        const row = {id, type, title, url};
        if (!children.has(parent))
            children.set(parent, []);
        children.get(parent).push(row); // rows come sorted by position
        roots.set(guid, id);
    }
    const walk = (folder, segs) => {
        let id = folder;
        for (let i = 0; i < segs.length; i++) {
            const {label, n} = segs[i];
            const same = (children.get(id) ?? []).filter(r => shownTitle(r) === label);
            // Items before the bookmarks may share a label, so n can run past them.
            const hit = same[n] ?? (same.length === 1 ? same[0] : null);
            if (!hit)
                return null;
            if (i === segs.length - 1)
                return hit.type === BOOKMARK && hit.url ? hit.url : null;
            if (hit.type !== FOLDER)
                return null;
            id = hit.id;
        }
        return null;
    };
    const urls = new Set();
    const add = url => url && urls.add(url);
    if (roots.has(MENU_ROOT))
        add(walk(roots.get(MENU_ROOT), segments));
    if (segments.length >= 2) {
        for (const guid of OTHER_ROOTS) {
            if (roots.has(guid))
                add(walk(roots.get(guid), segments.slice(1)));
        }
    }
    return urls.size === 1 ? [...urls][0] : null;
}

// The label Firefox's menus give a bookmark: its title, else a name made from
// the URL (PlacesUIUtils.getBestTitle).
function shownTitle({title, url}) {
    if (title || !url)
        return title;
    try {
        const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
        const host = uri.get_host() ?? '';
        const path = uri.get_path() ?? '';
        const file = path.endsWith('/') ? '' : path.split('/').pop();
        if (file)
            return host ? `${host}/…/${file}` : file;
        const query = uri.get_query();
        return host + path + (query ? `?${query}` : '');
    } catch {
        return url;
    }
}
