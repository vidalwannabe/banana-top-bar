import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {WindowWatcher} from './windowWatcher.js';
import {ColorSampler} from './colorSampler.js';
import {InlineStyle, Timers, intersect, prefersDarkText, relativeLuminance} from './util.js';

const KEY = 'window-color-bar';

// Every class this module puts on Main.panel starts with this prefix; the
// displays module leaves them (and the inline background) off the other bars,
// since the color belongs to a window on the primary monitor.
export const CLASS_PREFIX = 'banana-window-color';
const CLASS_ON = CLASS_PREFIX;
const CLASS_TEXT = {
    light: `${CLASS_PREFIX}-text-light`,
    dark: `${CLASS_PREFIX}-text-dark`,
};

// Read once the window settles (a maximize animation takes ~250 ms), then again.
// A window read before it was maximized gets its color at once and only the
// confirming read.
const SAMPLE_SETTLE_DELAY = 300;
const SAMPLE_CONFIRM_DELAY = 1200;
const SAMPLE_RETRY_DELAY = 1000;
// After a focus change, the focused window is raised and painted by then.
const PREREAD_DELAY = 150;
// Depth below the window top (logical px): past the 1 px highlight, above buttons.
const SAMPLE_OFFSETS = [3, 8];
// Fractions of the window width; the most common color wins.
const SAMPLE_XS = [0.1, 0.3, 0.5, 0.7, 0.9];

let currentStyle = null;

// Removes this module's classes and inline style from what the displays module
// copies from Main.panel to the other bars.
export function withoutWindowColor(classes, style) {
    const kept = classes.filter(c => !c.startsWith(CLASS_PREFIX));
    const fragment = currentStyle?.fragment;
    if (style && fragment)
        style = style.replace(fragment, '') || null;
    return [kept, style];
}

// While 'window-color-bar' is on and a window is maximized on the primary
// monitor, the bar takes the color of that window's header bar, read from the
// screen just below the bar, with light or dark text to match. Otherwise (and
// in the overview) the bar looks as the theme or the transparency module say.
// The focused window's header bar is also read before it is maximized, so
// maximizing it changes the bar without waiting for a read.
export class WindowColorModule extends BananaModule {
    enable() {
        this._timers = new Timers();
        this._style = new InlineStyle(Main.panel);
        currentStyle = this._style;
        this._watcher = null;
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
        this._tintCache = new WeakMap();
        this._applied = null;
        this._grabbing = false;

        this.onSetting(KEY, () => this._sync());
        const st = St.Settings.get();
        this.connections.connect(st, 'notify::high-contrast', () => this._apply());
        this.connections.connect(st, 'notify::color-scheme', () => this._queueRepaintSample());
        // Apps repaint header bars on style, accent or theme changes: read again.
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        for (const key of ['color-scheme', 'accent-color', 'gtk-theme'])
            this.connections.connect(this._interface, `changed::${key}`, () => this._queueRepaintSample());
        this.connections.connect(global.display, 'notify::focus-window', () => {
            this._queueSample();
            this._queuePreread();
        });
        this.connections.connect(global.display, 'grab-op-begin', () => {
            this._grabbing = true;
        });
        this.connections.connect(global.display, 'grab-op-end', () => {
            this._grabbing = false;
            this._queueSample();
            this._queuePreread();
        });
        this._sync();
    }

    disable() {
        super.disable();
        this._interface = null;
        this._timers?.clear();
        this._timers = null;
        this._stop();
        this._setLook(null);
        this._style?.clear();
        this._style = null;
        currentStyle = null;
    }

    _sync() {
        if (this.settings.get_boolean(KEY))
            this._start();
        else
            this._stop();
        this._apply();
    }

    _start() {
        if (this._watcher)
            return;
        this._sampler = new ColorSampler();
        this._watcher = new WindowWatcher();
        this._watcher.connect('changed', () => {
            // Schedule first, so _apply keeps the current look instead of flashing.
            this._queueSample();
            this._apply();
        });
        this._watcher.connect('geometry-changed', () => this._queueSample());
        this._queueSample();
        this._queuePreread();
    }

    _stop() {
        for (const name of ['sample', 'sample-confirm', 'repaint-1', 'repaint-2', 'repaint-3', 'preread'])
            this._timers?.remove(name);
        this._watcher?.disconnectAll?.();
        this._watcher?.destroy();
        this._watcher = null;
        this._sampler?.destroy();
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
    }

    // True while a maximized window should color the bar (it may still be read).
    _wanted() {
        return Boolean(this._watcher?.touching && !St.Settings.get().high_contrast);
    }

    _apply() {
        if (!this._style)
            return;
        if (!this._wanted()) {
            this._setLook(null);
            return;
        }
        // Color still being read: keep the current look, don't flash the theme's.
        if (!this._tint) {
            if (!this._timers?.has('sample'))
                this._setLook(null);
            return;
        }
        this._setLook(this._tint);
    }

    // color {r, g, b} or null for the look without this module.
    _setLook(color) {
        const key = color ? `${color.r},${color.g},${color.b}` : null;
        if (key === this._applied)
            return;
        this._applied = key;
        const text = color
            ? (prefersDarkText(relativeLuminance(color.r, color.g, color.b)) ? 'dark' : 'light')
            : null;
        this._style?.set(color
            ? `background-color: rgb(${color.r}, ${color.g}, ${color.b}); box-shadow: none;`
            : '');
        if (color)
            Main.panel.add_style_class_name(CLASS_ON);
        else
            Main.panel.remove_style_class_name(CLASS_ON);
        for (const [name, cls] of Object.entries(CLASS_TEXT)) {
            if (name === text)
                Main.panel.add_style_class_name(cls);
            else
                Main.panel.remove_style_class_name(cls);
        }
    }

    // Apps repaint after a style change at different speeds: read a few times.
    _queueRepaintSample() {
        if (this._timers && this._watcher)
            this._timers.add('preread', 1200, () => this._preread());
        if (!this._timers || !this._wanted())
            return;
        for (const [name, ms] of [['repaint-1', 400], ['repaint-2', 1200], ['repaint-3', 2500]])
            this._timers.add(name, ms, () => this._sample());
    }

    _queueSample() {
        if (!this._timers || !this._wanted())
            return;
        // Known windows show their color at once; new ones wait for the read.
        const window = this._watcher.touchingWindow;
        let switched = false;
        if (window !== this._tintWindow) {
            this._tintWindow = window;
            this._tint = this._tintCache.get(window) ?? null;
            switched = true;
        }
        // Restarted by every move or resize, so it runs once things settle.
        // A color known from before only needs the later, confirming read: an
        // early one could land on the maximize animation.
        if (!(switched && this._tint))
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
        if (!this._wanted())
            return;
        // A menu, dialog or drag snap preview may cover the points: retry later
        // (grab-op-end also reads).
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
        // The option may have been turned off, or another window maximized, meanwhile.
        if (sampler !== this._sampler || !this._wanted() || window !== this._watcher.touchingWindow)
            return;
        if (color)
            this._tintCache.set(window, color);
        this._tintWindow = window;
        // null falls back to the look without this module.
        this._tint = color;
        this._apply();
    }

    // ---- reading the focused window before it is maximized ----

    _queuePreread() {
        if (this._timers && this._watcher)
            this._timers.add('preread', PREREAD_DELAY, () => this._preread());
    }

    // Points on the focused window's header bar where nothing covers it, or null.
    _prereadPoints(window) {
        if (!window || window.minimized || window.fullscreen || window.is_hidden() ||
            !window.showing_on_its_workspace())
            return null;
        if (window.maximized_horizontally && window.maximized_vertically)
            return null;
        const monitor = window.get_monitor();
        if (monitor < 0)
            return null;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor);
        const rect = window.get_frame_rect();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const points = [];
        for (const offset of SAMPLE_OFFSETS) {
            const y = rect.y + offset * scale;
            for (const f of SAMPLE_XS)
                points.push([rect.x + rect.width * f, y]);
        }
        const inside = (r, [x, y]) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        // Windows above this one (always-on-top ones, dialogs) may cover the points.
        const workspace = global.workspace_manager.get_active_workspace();
        const stack = global.display.sort_windows_by_stacking(
            global.get_window_actors().map(a => a.meta_window).filter(w =>
                w && (w === window || (!w.minimized && w.showing_on_its_workspace() &&
                    w.located_on_workspace(workspace)))));
        // Bottom to top: the ones after it are above it.
        const above = stack.slice(stack.indexOf(window) + 1);
        const free = points.filter(p => inside(area, p) && inside(rect, p) &&
            !above.some(w => inside(w.get_frame_rect(), p)));
        // Too few points left to trust the most common color.
        return free.length >= SAMPLE_XS.length ? free : null;
    }

    async _preread() {
        if (!this._watcher || Main.panel.menuManager.activeMenu || Main.modalCount > 0 ||
            this._grabbing || Main.overview.visible)
            return;
        const window = global.display.focus_window;
        const points = this._prereadPoints(window);
        if (!points)
            return;
        const sampler = this._sampler;
        let colors = null;
        try {
            colors = await sampler.pickMany(points);
        } catch (e) {
            this.log.warn('cannot read the color of the focused window', e);
        }
        const color = mostCommonColor((colors ?? []).filter(Boolean));
        // Still unmaximized and focused: a maximized window is read by _sample.
        if (!color || sampler !== this._sampler || window !== global.display.focus_window ||
            (window.maximized_horizontally && window.maximized_vertically))
            return;
        this._tintCache.set(window, color);
    }
}

// Most frequent color, so stray text or icon pixels lose; ties go to the first.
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
