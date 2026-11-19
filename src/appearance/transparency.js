import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {WallpaperBrightness} from './wallpaper.js';

const KEY = 'transparent-bar';
const CLASS_CLEAR = 'banana-transparency-clear';
const CLASS_TEXT = {
    light: 'banana-transparency-text-light',
    dark: 'banana-transparency-text-dark',
};

// While 'transparent-bar' is on: no bar background, and light or dark text and
// icons for the wallpaper under the bar. Everything else (pressed buttons,
// menus) stays the theme's. In the overview the Shell's own look applies.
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
        const on = Boolean(this._wallpaper) && !Main.overview.visible;
        const light = this._wallpaper?.isLight ?? null;
        this._setClasses(on, on && light !== null ? (light ? 'dark' : 'light') : null);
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
