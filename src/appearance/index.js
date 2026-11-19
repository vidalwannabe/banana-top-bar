import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {BarAppearance} from './bar.js';
import {WallpaperBrightness} from './wallpaper.js';
import {readSetting, InlineStyle} from './util.js';

const KEYS = [
    'panel-style', 'blur-radius', 'background-opacity', 'adaptive-text-color',
    'opaque-when-window-touches', 'tint-with-app', 'panel-height', 'font-family',
];

// Background, blur, adaptive text, tint, accessibility and size/font of
// Main.panel and of the secondary bars (services.bars), each from its own monitor.
export class AppearanceModule extends BananaModule {
    enable() {
        this._style = new InlineStyle(Main.panel);
        this._wallpaper = null;
        this.overview = Main.overview.visible;
        this.grabbing = false;
        this._savedHeight = Main.panel.natural_height_set ? Main.panel.height : null;

        this._primary = new BarAppearance(this, {
            actor: Main.panel,
            frame: Main.layoutManager.panelBox,
            monitorIndex: () => Main.layoutManager.primaryIndex,
            menuManager: Main.panel.menuManager,
        });
        // secondary bar actor -> BarAppearance
        this._secondary = new Map();

        for (const key of KEYS) {
            if (this.settings.settings_schema.has_key(key))
                this.onSetting(key, () => this._settingsChanged());
        }
        const st = St.Settings.get();
        this.connections.connect(st, 'notify::high-contrast', () => this._settingsChanged());
        this.connections.connect(st, 'notify::color-scheme', () => {
            this._apply();
            this._each(b => b.queueRepaintSample());
        });
        // Apps repaint header bars on style, accent or theme changes: read again.
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        for (const key of ['color-scheme', 'accent-color', 'gtk-theme']) {
            this.connections.connect(this._interface, `changed::${key}`,
                () => this._each(b => b.queueRepaintSample()));
        }
        this.connections.connect(St.ThemeContext.get_for_stage(global.stage),
            'notify::scale-factor', () => this._settingsChanged());
        this.connections.connect(Main.overview, 'showing', () => {
            this.overview = true;
            this._apply();
        });
        this.connections.connect(Main.overview, 'hiding', () => {
            this.overview = false;
            this._apply();
        });
        this.connections.connect(global.display, 'notify::focus-window',
            () => this._each(b => b.queueSample()));
        this.connections.connect(global.display, 'grab-op-begin', () => {
            this.grabbing = true;
        });
        this.connections.connect(global.display, 'grab-op-end', () => {
            this.grabbing = false;
            this._each(b => b.queueSample());
        });
        const bars = this.services?.bars;
        if (bars)
            this.connections.connect(bars, 'changed', () => this._syncBars());

        this._syncBars(false);
        this._settingsChanged(false);
    }

    disable() {
        super.disable();
        this._interface = null;
        this._stopWallpaper();

        for (const bar of this._secondary?.keys() ?? [])
            this._removeBar(bar);
        this._secondary = null;
        this._primary?.destroy();
        this._primary = null;

        this._style?.clear();
        this._style = null;
        if (this._savedHeight === null)
            Main.panel.height = -1;
        else if (this._savedHeight !== undefined)
            Main.panel.height = this._savedHeight;
        this._savedHeight = undefined;
    }

    // ---- shared with BarAppearance ----

    get(key, type, fallback) {
        return readSetting(this.settings, key, type, fallback);
    }

    // GNOME's high contrast setting always wins: a plain opaque bar.
    forcedOpaque() {
        return St.Settings.get().high_contrast;
    }

    get wallpaper() {
        return this._wallpaper;
    }

    // ---- bars ----

    _each(fn) {
        const all = [this._primary, ...this._secondary?.values() ?? []];
        for (const bar of all) {
            if (!bar)
                continue;
            try {
                fn(bar);
            } catch (e) {
                this.log.error('bar appearance:', e);
            }
        }
    }

    // Follows the secondary bars the displays module adds and removes.
    _syncBars(apply = true) {
        if (!this._secondary)
            return;
        const entries = this.services?.bars?.list() ?? [];
        const current = new Set(entries.map(e => e.actor));
        for (const bar of [...this._secondary.keys()]) {
            if (!current.has(bar))
                this._removeBar(bar);
        }
        for (const entry of entries) {
            if (this._secondary.has(entry.actor))
                continue;
            try {
                const {monitorIndex} = entry;
                const bar = new BarAppearance(this, {
                    actor: entry.actor,
                    frame: entry.actor,
                    monitorIndex: () => monitorIndex,
                    menuManager: entry.menuManager,
                });
                this._secondary.set(entry.actor, bar);
                if (apply)
                    this._configure(bar);
            } catch (e) {
                this.log.error(`cannot style the bar on monitor ${entry.monitorIndex}`, e);
            }
        }
    }

    _removeBar(actor) {
        const bar = this._secondary.get(actor);
        this._secondary.delete(actor);
        try {
            bar?.destroy();
            actor.height = -1;
        } catch (e) {
            this.log.error('cannot restore a secondary bar', e);
        }
    }

    // ---- settings ----

    // Starts or stops the helpers each setting needs, then redraws.
    _settingsChanged(animate = true) {
        const forced = this.forcedOpaque();
        const style = this.get('panel-style', 'enum', 'translucent');
        const seesWallpaper = !forced && style !== 'opaque';

        if (seesWallpaper && this.get('adaptive-text-color', 'b', true))
            this._startWallpaper();
        else
            this._stopWallpaper();

        this._applyGeometry();
        this._each(bar => this._configure(bar, animate));
    }

    _configure(bar, animate = true) {
        const touches = !this.forcedOpaque() && this.get('opaque-when-window-touches', 'b', true);
        bar.configure({touches, tint: this.get('tint-with-app', 'b', false)});
        if (bar !== this._primary)
            bar.actor.height = this._barHeight();
        bar.apply(animate);
    }

    _apply(animate = true) {
        this._each(bar => bar.apply(animate));
    }

    _startWallpaper() {
        if (this._wallpaper)
            return;
        this._wallpaper = new WallpaperBrightness();
        this._wallpaper.connect('changed', () => this._apply());
    }

    _stopWallpaper() {
        this._wallpaper?.disconnectAll?.();
        this._wallpaper?.destroy();
        this._wallpaper = null;
    }

    // Height in physical px for the 'panel-height' setting, or -1 for the theme's.
    _barHeight() {
        const height = this.get('panel-height', 'i', 0);
        if (height <= 0)
            return -1;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        return Math.round(height * scale);
    }

    _applyGeometry() {
        const height = this._barHeight();
        if (height > 0)
            Main.panel.height = height;
        else if (this._savedHeight === null)
            Main.panel.height = -1;
        else
            Main.panel.height = this._savedHeight;

        // Keep only characters that are safe inside a quoted CSS string.
        // The displays module copies Main.panel's inline style to the other bars.
        const font = this.get('font-family', 's', '').replace(/["';{}\\<>]/g, '').trim();
        this._style.set(font ? `font-family: "${font}";` : '');
    }
}
