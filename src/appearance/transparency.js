import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {WallpaperBrightness} from './wallpaper.js';

const KEY = 'transparent-bar';
const CLASS_CLEAR = 'banana-transparency-clear';
const CLASS_TEXT = {
    light: 'banana-transparency-text-light',
    dark: 'banana-transparency-text-dark',
};

// Color {r, g, b} of the wallpaper under the bar while the bar is clear, else
// null; emits 'changed'. The hover contrast module blends button fills over it.
export const transparencyState = new Signals.EventEmitter();
transparencyState.color = null;

function setStateColor(color) {
    const key = c => (c ? `${c.r},${c.g},${c.b}` : '');
    if (key(color) === key(transparencyState.color))
        return;
    transparencyState.color = color ? {r: color.r, g: color.g, b: color.b} : null;
    transparencyState.emit('changed');
}

// While 'transparent-bar' is on: no bar background, and light or dark text and
// icons for the wallpaper under the bar. Everything else (pressed buttons,
// menus) stays the theme's. In the overview the bar stays clear (from the
// first frame of the animation, as some themes paint #panel:overview), but its
// text and icons take the Shell's overview look.
// The displays module copies these classes to the other monitors' bars.
export class TransparencyModule extends BananaModule {
    enable() {
        this._wallpaper = null;
        this.onSetting(KEY, () => this._sync());
        this.connections.connect(Main.overview, 'showing', () => this._apply());
        this.connections.connect(Main.overview, 'hidden', () => this._apply());
        this._sync();
    }

    disable() {
        super.disable();
        this._stopWallpaper();
        this._setClasses(false, null);
        setStateColor(null);
    }

    _sync() {
        if (this.settings.get_boolean(KEY)) {
            if (!this._wallpaper) {
                this._wallpaper = new WallpaperBrightness();
                this._wallpaper.connect('changed', () => this._apply());
            }
        } else {
            this._stopWallpaper();
        }
        this._apply();
    }

    _stopWallpaper() {
        this._wallpaper?.disconnectAll?.();
        this._wallpaper?.destroy();
        this._wallpaper = null;
    }

    _apply() {
        const clear = Boolean(this._wallpaper);
        const on = clear && !Main.overview.visible;
        const light = this._wallpaper?.isLight ?? null;
        this._setClasses(clear, on && light !== null ? (light ? 'dark' : 'light') : null);
        setStateColor(on ? this._wallpaper.color : null);
    }

    _setClasses(clear, text) {
        if (clear)
            Main.panel.add_style_class_name(CLASS_CLEAR);
        else
            Main.panel.remove_style_class_name(CLASS_CLEAR);
        for (const [name, cls] of Object.entries(CLASS_TEXT)) {
            if (name === text)
                Main.panel.add_style_class_name(cls);
            else
                Main.panel.remove_style_class_name(cls);
        }
    }
}
