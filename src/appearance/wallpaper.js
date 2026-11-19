import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Connections} from '../shared/signals.js';
import {makeLogger} from '../shared/log.js';
import {Timers, parseColor} from './util.js';
import {loadWallpaper, stripRegion, averageRegion} from './wallpaperImage.js';

const log = makeLogger('appearance:wallpaper');
const BACKGROUND_SCHEMA = 'org.gnome.desktop.background';
const RELOAD_DELAY = 300;

// Perceived lightness above which the strip counts as light (dark text).
export const LIGHT_THRESHOLD = 0.6;

// Lightness (0..1, null if unknown) of the wallpaper strip under the bar on
// each monitor; emits 'changed'.
export class WallpaperBrightness extends Signals.EventEmitter {
    constructor() {
        super();
        this._connections = new Connections();
        this._timers = new Timers();
        this._cancellable = null;
        this._pixbuf = null;
        this._options = 'zoom';
        this._fallback = null;
        this._monitor = null;
        this._monitorId = 0;
        this._monitorUri = undefined;
        // monitor index -> lightness (0..1) or null
        this._lightness = new Map();

        this._settings = new Gio.Settings({schema_id: BACKGROUND_SCHEMA});
        this._connections.connect(this._settings, 'changed', () => this._queueReload());
        this._connections.connect(St.Settings.get(), 'notify::color-scheme', () => this._queueReload());
        // Strip height follows the bar; the crop follows the monitor shape.
        this._connections.connect(Main.layoutManager, 'monitors-changed', () => this._recompute());
        this._connections.connect(Main.layoutManager.panelBox, 'notify::height', () => this._recompute());
        this._reload();
    }

    // true (light), false (dark) or null (unknown) on that monitor.
    isLightOn(monitorIndex) {
        const lightness = this._lightness.get(monitorIndex) ?? null;
        return lightness === null ? null : lightness > LIGHT_THRESHOLD;
    }

    _queueReload() {
        this._timers.add('reload', RELOAD_DELAY, () => this._reload());
    }

    _uri() {
        const dark = St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK;
        const darkUri = this._settings.get_string('picture-uri-dark');
        return dark && darkUri ? darkUri : this._settings.get_string('picture-uri');
    }

    async _reload() {
        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        this._options = this._settings.get_string('picture-options');
        this._fallback = parseColor(this._settings.get_string('primary-color'));
        this._pixbuf = null;

        const uri = this._uri();
        this._watchFile(uri);
        if (uri && this._options !== 'none') {
            try {
                const pixbuf = await loadWallpaper(uri, cancellable);
                if (cancellable.is_cancelled())
                    return;
                this._pixbuf = pixbuf;
            } catch (e) {
                if (cancellable.is_cancelled() || e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                log.warn(`cannot read wallpaper ${uri}: ${e.message}; using the background color`);
            }
        }
        if (this._cancellable === cancellable)
            this._cancellable = null;
        this._recompute();
    }

    // Some tools rewrite the file (e.g. ~/.config/background) without changing the key.
    _watchFile(uri) {
        if (this._monitorUri === uri)
            return;
        this._unwatchFile();
        this._monitorUri = uri;
        if (!uri?.startsWith('file://'))
            return;
        try {
            this._monitor = Gio.File.new_for_uri(uri).monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', (_m, _f, _o, event) => {
                if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    event === Gio.FileMonitorEvent.CREATED)
                    this._queueReload();
            });
        } catch (e) {
            log.warn(`cannot watch ${uri}: ${e.message}`);
            this._monitor = null;
        }
    }

    _unwatchFile() {
        if (this._monitor) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
        }
        this._monitor = null;
        this._monitorId = 0;
        this._monitorUri = undefined;
    }

    _measure(monitor) {
        let result = null;
        try {
            if (this._pixbuf) {
                const stripH = Main.layoutManager.panelBox.height || 32;
                const region = stripRegion(this._pixbuf.get_width(), this._pixbuf.get_height(),
                    monitor.width, monitor.height, stripH, this._options);
                if (region)
                    result = averageRegion(this._pixbuf, region);
            }
        } catch (e) {
            log.error('cannot measure the wallpaper', e);
        }
        if (!result && this._fallback) {
            const c = this._fallback;
            result = {color: c, lightness: (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255};
        }
        return result?.lightness ?? null;
    }

    _recompute() {
        const next = new Map();
        for (const monitor of Main.layoutManager.monitors ?? [])
            next.set(monitor.index, this._measure(monitor));
        const same = next.size === this._lightness.size &&
            [...next].every(([i, l]) => this._lightness.get(i) === l);
        this._lightness = next;
        if (!same)
            this.emit('changed');
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._timers.clear();
        this._unwatchFile();
        this._connections.disconnectAll();
        this._settings = null;
        this._pixbuf = null;
    }
}
