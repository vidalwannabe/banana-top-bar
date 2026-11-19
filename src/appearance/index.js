import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {PanelBackground} from './background.js';
import {WallpaperBrightness} from './wallpaper.js';
import {WindowWatcher} from './windowWatcher.js';
import {ColorSampler} from './colorSampler.js';
import {
    Timers, InlineStyle, readSetting, intersect, relativeLuminance, prefersDarkText,
} from './util.js';

// CSS classes on Main.panel (see stylesheet.d/appearance.css).
const CLASS_CLEAR = 'banana-appearance-clear';
const CLASS_TEXT = {
    light: 'banana-appearance-text-light',
    dark: 'banana-appearance-text-dark',
};

const BLACK = {r: 0, g: 0, b: 0};
const WHITE = {r: 255, g: 255, b: 255};

// The color is read once the window stopped moving or resizing for this long
// (a maximize animation takes about 250 ms), and once more a bit later.
const SAMPLE_SETTLE_DELAY = 300;
const SAMPLE_CONFIRM_DELAY = 1200;
const SAMPLE_RETRY_DELAY = 1000;
// How far below the window's top edge the header bar color is read (logical
// px): past the header bar's 1 px top highlight, above its buttons' middle.
const SAMPLE_OFFSETS = [3, 8];
// Where across the window the color is read (fractions of its width). The
// most common color wins, so tabs, a title or a button under a few points do
// not decide it.
const SAMPLE_XS = [0.1, 0.3, 0.5, 0.7, 0.9];

const KEYS = [
    'panel-style', 'blur-radius', 'background-opacity', 'adaptive-text-color',
    'opaque-when-window-touches', 'tint-with-app', 'panel-height', 'font-family',
];

// Background, blur, adaptive text color, opaque-when-touched, tint,
// accessibility and size/font of Main.panel.
export class AppearanceModule extends BananaModule {
    enable() {
        this._timers = new Timers();
        this._style = new InlineStyle(Main.panel);
        this._background = new PanelBackground();
        this._wallpaper = null;
        this._watcher = null;
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
        this._tintCache = new WeakMap();
        this._tintCache = new WeakMap();
        this._overview = Main.overview.visible;
        this._appliedText = null;
        this._clear = false;
        this._savedHeight = Main.panel.natural_height_set ? Main.panel.height : null;

        for (const key of KEYS) {
            if (this.settings.settings_schema.has_key(key))
                this.onSetting(key, () => this._settingsChanged());
        }
        const st = St.Settings.get();
        this.connections.connect(st, 'notify::high-contrast', () => this._apply());
        this.connections.connect(st, 'notify::color-scheme', () => {
            this._apply();
            this._queueRepaintSample();
        });
        // Apps repaint their header bars when the light/dark style, the
        // accent color or the theme changes: read the color again.
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        for (const key of ['color-scheme', 'accent-color', 'gtk-theme'])
            this.connections.connect(this._interface, `changed::${key}`, () => this._queueRepaintSample());
        this.connections.connect(St.ThemeContext.get_for_stage(global.stage),
            'notify::scale-factor', () => this._settingsChanged());
        this.connections.connect(Main.overview, 'showing', () => {
            this._overview = true;
            this._apply();
        });
        this.connections.connect(Main.overview, 'hiding', () => {
            this._overview = false;
            this._apply();
        });
        this.connections.connect(global.display, 'notify::focus-window', () => this._queueSample());
        this._grabbing = false;
        this.connections.connect(global.display, 'grab-op-begin', () => {
            this._grabbing = true;
        });
        this.connections.connect(global.display, 'grab-op-end', () => {
            this._grabbing = false;
            this._queueSample();
        });

        this._settingsChanged(false);
    }

    disable() {
        super.disable();
        this._interface = null;
        this._timers?.clear();
        this._timers = null;
        this._stopWallpaper();
        this._stopWatcher();
        this._stopSampler();

        Main.panel.remove_style_class_name(CLASS_CLEAR);
        Object.values(CLASS_TEXT).forEach(c => Main.panel.remove_style_class_name(c));
        this._style?.clear();
        this._style = null;
        if (this._savedHeight === null)
            Main.panel.height = -1;
        else if (this._savedHeight !== undefined)
            Main.panel.height = this._savedHeight;
        this._savedHeight = undefined;

        this._background?.destroy();
        this._background = null;
    }

    _get(key, type, fallback) {
        return readSetting(this.settings, key, type, fallback);
    }

    // Starts or stops the helpers each setting needs, then redraws.
    _settingsChanged(animate = true) {
        const forced = this._forcedOpaque();
        const style = this._get('panel-style', 'enum', 'translucent');
        const seesWallpaper = !forced && style !== 'opaque';

        if (seesWallpaper && this._get('adaptive-text-color', 'b', true))
            this._startWallpaper();
        else
            this._stopWallpaper();

        const touches = !forced && this._get('opaque-when-window-touches', 'b', true);
        if (touches)
            this._startWatcher();
        else
            this._stopWatcher();

        if (touches && this._get('tint-with-app', 'b', false))
            this._startSampler();
        else
            this._stopSampler();

        this._applyGeometry();
        this._apply(animate);
    }

    // GNOME's high contrast setting always wins: a plain opaque bar.
    _forcedOpaque() {
        return St.Settings.get().high_contrast;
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

    _startWatcher() {
        if (this._watcher)
            return;
        this._watcher = new WindowWatcher();
        this._watcher.connect('changed', () => {
            // Schedule the read first, so _target knows a color is coming
            // and keeps the current look instead of flashing another one.
            this._queueSample();
            this._apply();
        });
        this._watcher.connect('geometry-changed', () => this._queueSample());
    }

    _stopWatcher() {
        this._watcher?.disconnectAll?.();
        this._watcher?.destroy();
        this._watcher = null;
    }

    _startSampler() {
        if (this._sampler)
            return;
        this._sampler = new ColorSampler();
        this._queueSample();
    }

    _stopSampler() {
        this._timers?.remove('sample');
        this._timers?.remove('sample-confirm');
        this._sampler?.destroy();
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
    }

    _applyGeometry() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const height = this._get('panel-height', 'i', 0);
        if (height > 0)
            Main.panel.height = Math.round(height * scale);
        else if (this._savedHeight === null)
            Main.panel.height = -1;
        else
            Main.panel.height = this._savedHeight;

        // Keep only characters that are safe inside a quoted CSS string.
        const font = this._get('font-family', 's', '').replace(/["';{}\\<>]/g, '').trim();
        this._style.set(font ? `font-family: "${font}";` : '');
    }

    // What the bar should look like right now.
    _target() {
        const stock = {clear: false, color: null, alpha: 0, blur: 0, text: null};
        if (this._forcedOpaque())
            return stock;
        if (this._overview)
            return {clear: true, color: null, alpha: 0, blur: 0, text: null};

        if (this._watcher?.touching) {
            if (this._sampler && this._tint) {
                const dark = prefersDarkText(relativeLuminance(this._tint.r, this._tint.g, this._tint.b));
                return {clear: true, color: this._tint, alpha: 1, blur: 0, text: dark ? 'dark' : 'light'};
            }
            // The window's color is still being read: keep the look the bar
            // has, instead of flashing the theme color in between.
            if (this._sampler && this._lastTarget && this._timers?.has('sample'))
                return this._lastTarget;
            return stock;
        }

        const style = this._get('panel-style', 'enum', 'translucent');
        if (style === 'opaque')
            return stock;

        let text = null;
        const light = this._wallpaper?.isLight ?? null;
        if (light !== null)
            text = light ? 'dark' : 'light';

        if (style === 'transparent')
            return {clear: true, color: null, alpha: 0, blur: 0, text};

        // Translucent: a light veil under dark text and a dark one under
        // light text; without adaptive text, follow the Shell's light/dark style.
        const lightVeil = text ? text === 'dark' : Main.getStyleVariant() === 'light';
        return {
            clear: true,
            color: lightVeil ? WHITE : BLACK,
            alpha: this._get('background-opacity', 'd', 0.55),
            blur: this._get('blur-radius', 'i', 30),
            text,
        };
    }

    _apply(animate = true) {
        if (!this._background)
            return;
        let target;
        try {
            target = this._target();
        } catch (e) {
            this.log.error('cannot work out the bar style', e);
            target = {clear: false, color: null, alpha: 0, blur: 0, text: null};
        }
        this._lastTarget = target;

        if (target.clear !== this._clear) {
            if (target.clear)
                Main.panel.add_style_class_name(CLASS_CLEAR);
            else
                Main.panel.remove_style_class_name(CLASS_CLEAR);
            this._clear = target.clear;
        }
        if (target.text !== this._appliedText) {
            for (const [name, cls] of Object.entries(CLASS_TEXT)) {
                if (name === target.text)
                    Main.panel.add_style_class_name(cls);
                else
                    Main.panel.remove_style_class_name(cls);
            }
            this._appliedText = target.text;
        }
        this._background.set({
            color: target.color,
            alpha: target.alpha,
            blurRadius: target.blur,
            animate,
        });
    }

    // ---- tint ----

    _tintWanted() {
        return Boolean(this._sampler && this._watcher?.touching && !this._overview &&
            !this._forcedOpaque());
    }

    // Apps take a moment to repaint after a style change, some longer than
    // others: read the color a few times over the next seconds.
    _queueRepaintSample() {
        if (!this._timers || !this._tintWanted())
            return;
        for (const [name, ms] of [['repaint-1', 400], ['repaint-2', 1200], ['repaint-3', 2500]])
            this._timers.add(name, ms, () => this._sample());
    }

    _queueSample() {
        if (!this._timers || !this._tintWanted())
            return;
        // A window seen before shows its color at once; a new one keeps the
        // current look until it is read (see _target).
        const window = this._watcher.touchingWindow;
        let switched = false;
        if (window !== this._tintWindow) {
            this._tintWindow = window;
            this._tint = this._tintCache.get(window) ?? null;
            switched = true;
        }
        // Restarted by every move or resize, so it runs once things settle.
        this._timers.add('sample', SAMPLE_SETTLE_DELAY, () => this._sample());
        this._timers.add('sample-confirm', SAMPLE_CONFIRM_DELAY, () => this._sample());
        if (switched && this._tint)
            this._apply();
    }

    // Points on the window's header bar, just below the bar.
    _samplePoints() {
        const window = this._watcher?.touchingWindow;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!window || !monitor)
            return null;
        const rect = intersect(window.get_frame_rect(), monitor);
        if (!rect)
            return null;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const barBottom = monitor.y + Main.layoutManager.panelBox.height;
        const top = Math.max(rect.y, barBottom);
        const points = [];
        for (const offset of SAMPLE_OFFSETS) {
            const y = Math.min(top + offset * scale, rect.y + rect.height - 1);
            for (const f of SAMPLE_XS)
                points.push([rect.x + rect.width * f, y]);
        }
        return {window, points};
    }

    async _sample() {
        if (!this._tintWanted())
            return;
        // A menu or dialog could cover the point, and while a window is
        // dragged GNOME and tiling extensions draw dark snap previews over
        // it: try again later (grab-op-end also triggers a sample).
        if (Main.panel.menuManager.activeMenu || Main.modalCount > 0 || this._grabbing) {
            this._timers.add('sample', SAMPLE_RETRY_DELAY, () => this._sample());
            return;
        }
        const target = this._samplePoints();
        if (!target)
            return;
        const {window, points} = target;
        const sampler = this._sampler;
        let colors = null;
        try {
            colors = await sampler.pickMany(points);
        } catch (e) {
            this.log.warn('cannot read the color under the bar', e);
        }
        const color = mostCommonColor((colors ?? []).filter(Boolean));
        // The module or the tint may have been turned off meanwhile.
        if (sampler !== this._sampler || !this._tintWanted())
            return;
        if (window !== this._watcher.touchingWindow)
            return;
        if (color)
            this._tintCache.set(window, color);
        const same = color && this._tint &&
            color.r === this._tint.r && color.g === this._tint.g && color.b === this._tint.b;
        this._tintWindow = window;
        if (same)
            return;
        // null falls back to the theme color.
        this._tint = color;
        this._apply();
    }
}

// The color that appears most often (a stray pixel of text or an icon loses
// to the header bar's own color); ties go to the first one.
function mostCommonColor(colors) {
    if (!colors.length)
        return null;
    const counts = new Map();
    for (const c of colors) {
        const key = `${c.r},${c.g},${c.b}`;
        counts.set(key, {color: c, n: (counts.get(key)?.n ?? 0) + 1});
    }
    return [...counts.values()].sort((a, b) => b.n - a.n)[0].color;
}
