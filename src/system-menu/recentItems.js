import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {isCancelled, readText} from './util.js';

const XML_ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

function unescapeXml(text) {
    return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, ent) => {
        if (ent[0] === '#') {
            const code = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : m;
        }
        return XML_ENTITIES[ent] ?? m;
    });
}

function attr(attrs, name) {
    const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
    return m ? unescapeXml(m[1]) : null;
}

// Parses recently-used.xbel into [{uri, time, mime}], newest first.
export function parseXbel(text) {
    const entries = [];
    const re = /<bookmark\s([^>]*?)(?:\/>|>([\s\S]*?)<\/bookmark>)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const uri = attr(m[1], 'href');
        if (!uri)
            continue;
        const times = ['modified', 'visited', 'added']
            .map(n => Date.parse(attr(m[1], n) ?? ''))
            .filter(Number.isFinite);
        const mime = (m[2] ?? '').match(/<mime:mime-type\b[^>]*\btype="([^"]*)"/);
        entries.push({
            uri,
            time: times.length ? Math.max(...times) : 0,
            mime: mime ? unescapeXml(mime[1]) : null,
        });
    }
    return entries.sort((a, b) => b.time - a.time);
}

function displayName(file, uri) {
    const path = file.get_path();
    if (path)
        return GLib.filename_display_basename(path);
    const base = uri.replace(/\/+$/, '').split('/').pop() || uri;
    try {
        return decodeURIComponent(base);
    } catch {
        return base;
    }
}

function iconFor(name, mime) {
    let type = mime ? Gio.content_type_from_mime_type(mime) : null;
    if (!type)
        [type] = Gio.content_type_guess(name, null);
    return Gio.content_type_get_symbolic_icon(type ?? 'application/octet-stream');
}

// Reads ~/.local/share/recently-used.xbel (asynchronously) and keeps the parsed
// result until the file changes.
export class RecentItems {
    constructor(log) {
        this._log = log;
        this._path = GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']);
        this._cancellable = new Gio.Cancellable();
        this._cache = null;
        this._cacheStamp = null;
    }

    async _entries() {
        const file = Gio.File.new_for_path(this._path);
        let stamp;
        try {
            const info = await file.query_info_async('time::modified,time::modified-usec,standard::size',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cancellable);
            stamp = `${info.get_attribute_uint64('time::modified')}.` +
                `${info.get_attribute_uint32('time::modified-usec')}:${info.get_size()}`;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return [];
        }
        if (this._cache && stamp === this._cacheStamp)
            return this._cache;
        const text = await readText(this._path, this._cancellable);
        this._cache = text ? parseXbel(text) : [];
        this._cacheStamp = stamp;
        return this._cache;
    }

    // The `count` newest items that still exist: [{uri, name, icon}].
    async list(count) {
        const entries = await this._entries();
        const result = [];
        const seen = new Set();
        // Check a few candidates at a time, so deleted files do not leave holes.
        for (let start = 0; start < entries.length && result.length < count; start += count) {
            const batch = entries.slice(start, start + count).filter(e => {
                if (seen.has(e.uri))
                    return false;
                seen.add(e.uri);
                return true;
            });
            // eslint-disable-next-line no-await-in-loop
            const exists = await Promise.all(batch.map(e => this._exists(e.uri)));
            batch.forEach((e, i) => {
                if (exists[i] && result.length < count)
                    result.push(e);
            });
        }
        return result.map(e => {
            const file = Gio.File.new_for_uri(e.uri);
            const name = displayName(file, e.uri);
            return {uri: e.uri, name, icon: iconFor(name, e.mime)};
        });
    }

    async _exists(uri) {
        const file = Gio.File.new_for_uri(uri);
        if (!file.is_native())
            return true; // do not touch the network just to draw a menu
        try {
            await file.query_info_async('standard::type', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, this._cancellable);
            return true;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return false;
        }
    }

    async open(entry) {
        try {
            Main.overview.hide();
            const context = global.create_app_launch_context(0, -1);
            await Gio.AppInfo.launch_default_for_uri_async(entry.uri, context, this._cancellable);
        } catch (e) {
            if (isCancelled(e))
                return;
            this._log.warn(`could not open ${entry.uri}:`, e.message);
            /* Translators: %s is a file name. */
            Main.notifyError(_('Could not open “%s”').format(entry.name), e.message);
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._cache = null;
    }
}
