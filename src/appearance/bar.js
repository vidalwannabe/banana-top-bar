import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PanelBackground} from './background.js';
import {WindowWatcher} from './windowWatcher.js';
import {ColorSampler} from './colorSampler.js';
import {Timers, intersect, relativeLuminance, prefersDarkText} from './util.js';

// CSS classes on the bar (see stylesheet.d/appearance.css).
const CLASS_CLEAR = 'banana-appearance-clear';
const CLASS_TEXT = {
    light: 'banana-appearance-text-light',
    dark: 'banana-appearance-text-dark',
};

const BLACK = {r: 0, g: 0, b: 0};
const WHITE = {r: 255, g: 255, b: 255};
const STOCK = {clear: false, color: null, alpha: 0, blur: 0, text: null};

// Read once the window settles (a maximize animation takes ~250 ms), then again.
const SAMPLE_SETTLE_DELAY = 300;
const SAMPLE_CONFIRM_DELAY = 1200;
const SAMPLE_RETRY_DELAY = 1000;
// Depth below the window top (logical px): past the 1 px highlight, above buttons.
const SAMPLE_OFFSETS = [3, 8];
// Fractions of the window width; the most common color wins.
const SAMPLE_XS = [0.1, 0.3, 0.5, 0.7, 0.9];

// Background, adaptive text and tint of one bar, from the windows and the
// wallpaper on its monitor. Global state (settings, overview, wallpaper, drags)
// comes from `owner`, the AppearanceModule.
//   actor: the bar (Main.panel or a secondary bar)
//   frame: the actor the background follows (panelBox for Main.panel)
//   monitorIndex(): the bar's monitor
//   menuManager: the bar's PopupMenuManager
export class BarAppearance {
    constructor(owner, {actor, frame, monitorIndex, menuManager}) {
        this._owner = owner;
        this.actor = actor;
        this._frame = frame;
        this._monitorIndex = monitorIndex;
        this._menuManager = menuManager;
        this._timers = new Timers();
        this._background = new PanelBackground({frame, bar: actor});
        this._watcher = null;
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
        this._tintCache = new WeakMap();
        this._appliedText = null;
        this._clear = false;
        this._lastTarget = null;
    }

    destroy() {
        this._timers.clear();
        this._stopWatcher();
        this._stopSampler();
        this.actor.remove_style_class_name(CLASS_CLEAR);
        Object.values(CLASS_TEXT).forEach(c => this.actor.remove_style_class_name(c));
        this._background.destroy();
        this._background = null;
    }

    // Starts or stops the window watcher and the color sampler.
    configure({touches, tint}) {
        if (touches)
            this._startWatcher();
        else
            this._stopWatcher();
        if (touches && tint)
            this._startSampler();
        else
            this._stopSampler();
    }

    _startWatcher() {
        if (this._watcher)
            return;
        this._watcher = new WindowWatcher(this._monitorIndex);
        this._watcher.connect('changed', () => {
            // Schedule first, so _target keeps the current look instead of flashing.
            this.queueSample();
            this.apply();
        });
        this._watcher.connect('geometry-changed', () => this.queueSample());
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
        this.queueSample();
    }

    _stopSampler() {
        this._timers.remove('sample');
        this._timers.remove('sample-confirm');
        this._sampler?.destroy();
        this._sampler = null;
        this._tint = null;
        this._tintWindow = null;
    }

    _target() {
        const owner = this._owner;
        if (owner.forcedOpaque())
            return STOCK;
        if (owner.overview)
            return {clear: true, color: null, alpha: 0, blur: 0, text: null};

        if (this._watcher?.touching) {
            if (this._sampler && this._tint) {
                const dark = prefersDarkText(relativeLuminance(this._tint.r, this._tint.g, this._tint.b));
                return {clear: true, color: this._tint, alpha: 1, blur: 0, text: dark ? 'dark' : 'light'};
            }
            // Color still being read: keep the current look, don't flash the theme color.
            if (this._sampler && this._lastTarget && this._timers.has('sample'))
                return this._lastTarget;
            return STOCK;
        }

        const style = owner.get('panel-style', 'enum', 'translucent');
        if (style === 'opaque')
            return STOCK;

        let text = null;
        const light = owner.wallpaper?.isLightOn(this._monitorIndex()) ?? null;
        if (light !== null)
            text = light ? 'dark' : 'light';

        if (style === 'transparent')
            return {clear: true, color: null, alpha: 0, blur: 0, text};

        // Light veil under dark text, dark under light; without adaptive text, follow the Shell style.
        const lightVeil = text ? text === 'dark' : Main.getStyleVariant() === 'light';
        return {
            clear: true,
            color: lightVeil ? WHITE : BLACK,
            alpha: owner.get('background-opacity', 'd', 0.55),
            blur: owner.get('blur-radius', 'i', 30),
            text,
        };
    }

    apply(animate = true) {
        if (!this._background)
            return;
        let target;
        try {
            target = this._target();
        } catch (e) {
            this._owner.log.error('cannot work out the bar style', e);
            target = STOCK;
        }
        this._lastTarget = target;

        if (target.clear !== this._clear) {
            if (target.clear)
                this.actor.add_style_class_name(CLASS_CLEAR);
            else
                this.actor.remove_style_class_name(CLASS_CLEAR);
            this._clear = target.clear;
        }
        if (target.text !== this._appliedText) {
            for (const [name, cls] of Object.entries(CLASS_TEXT)) {
                if (name === target.text)
                    this.actor.add_style_class_name(cls);
                else
                    this.actor.remove_style_class_name(cls);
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
        const owner = this._owner;
        return Boolean(this._sampler && this._watcher?.touching && !owner.overview &&
            !owner.forcedOpaque());
    }

    // Apps repaint after a style change at different speeds: read a few times.
    queueRepaintSample() {
        if (!this._tintWanted())
            return;
        for (const [name, ms] of [['repaint-1', 400], ['repaint-2', 1200], ['repaint-3', 2500]])
            this._timers.add(name, ms, () => this._sample());
    }

    queueSample() {
        if (!this._tintWanted())
            return;
        // Known windows show their color at once; new ones wait for the read (see _target).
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
            this.apply();
    }

    // Points on the window's header bar, just below the bar.
    _samplePoints() {
        const window = this._watcher?.touchingWindow;
        const monitor = Main.layoutManager.monitors[this._monitorIndex()];
        if (!window || !monitor)
            return null;
        const rect = intersect(window.get_frame_rect(), monitor);
        if (!rect)
            return null;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const barBottom = monitor.y + this._frame.height;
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
        // A menu, dialog or drag snap preview may cover the point: retry later
        // (grab-op-end also samples).
        if (Main.panel.menuManager.activeMenu || this._menuManager?.activeMenu ||
            Main.modalCount > 0 || this._owner.grabbing) {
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
            this._owner.log.warn('cannot read the color under the bar', e);
        }
        const color = mostCommonColor((colors ?? []).filter(Boolean));
        // The bar, the module or the tint may have gone away meanwhile.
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
        this.apply();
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
