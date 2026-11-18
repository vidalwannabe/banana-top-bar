import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const TRANSITION_TIME = 200;
const BLUR_NAME = 'banana-appearance-blur';

const TRANSPARENT = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 0});

// A layer drawn right below Main.panel: a color (eased) with an optional
// blur of whatever is behind the bar. Main.panel itself is redirected
// offscreen by the Shell, so a background blur cannot live on it.
//
// The outer actor follows panelBox (position, size, visibility, the startup
// slide) and clips; the inner one follows Main.panel's own slide (auto-hide)
// and opacity (dimming).
export class PanelBackground {
    constructor() {
        const panelBox = Main.layoutManager.panelBox;
        this._bindings = [];

        this._outer = new St.Widget({
            name: 'bananaPanelBackground',
            reactive: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
            constraints: new Clutter.BindConstraint({
                source: panelBox,
                coordinate: Clutter.BindCoordinate.ALL,
            }),
        });
        this._inner = new Clutter.Actor({
            reactive: false,
            x_expand: true,
            y_expand: true,
            background_color: TRANSPARENT,
        });
        this._outer.add_child(this._inner);

        this._blur = new Shell.BlurEffect({
            mode: Shell.BlurMode.BACKGROUND,
            radius: 0,
            brightness: 1.0,
        });
        this._blur.enabled = false;
        this._inner.add_effect_with_name(BLUR_NAME, this._blur);

        const flags = GObject.BindingFlags.SYNC_CREATE;
        this._bindings.push(
            panelBox.bind_property('visible', this._outer, 'visible', flags),
            panelBox.bind_property('translation-y', this._outer, 'translation-y', flags),
            Main.panel.bind_property('translation-y', this._inner, 'translation-y', flags),
            Main.panel.bind_property('opacity', this._inner, 'opacity', flags));

        Main.layoutManager.uiGroup.insert_child_below(this._outer, panelBox);
    }

    // color: {r, g, b} with alpha 0..1, or null for none. blurRadius in
    // logical pixels, 0 for no blur.
    set({color, alpha = 1, blurRadius = 0, animate = true}) {
        const target = color
            ? new Cogl.Color({
                red: Math.round(color.r),
                green: Math.round(color.g),
                blue: Math.round(color.b),
                alpha: Math.round(255 * Math.max(0, Math.min(1, alpha))),
            })
            : TRANSPARENT;
        this._inner.remove_transition('background-color');
        if (animate && this._inner.mapped) {
            this._inner.ease({
                background_color: target,
                duration: TRANSITION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._inner.background_color = target;
        }

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const radius = Math.round(blurRadius * scale);
        this._blur.enabled = radius > 0;
        if (radius > 0)
            this._blur.radius = radius;
    }

    destroy() {
        this._bindings.forEach(b => b.unbind());
        this._bindings = [];
        this._inner.remove_all_transitions();
        this._outer.destroy();
        this._outer = this._inner = this._blur = null;
    }
}
