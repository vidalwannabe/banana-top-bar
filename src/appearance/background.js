import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const TRANSITION_TIME = 200;
const BLUR_NAME = 'banana-appearance-blur';

const TRANSPARENT = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 0});

// Layer below a bar: eased color plus optional blur (bars are redirected
// offscreen, so the blur can't live on them). The outer actor follows `frame`
// and clips; the inner one follows `bar`'s slide and opacity. Main.panel uses
// frame = panelBox; a secondary bar is its own frame.
export class PanelBackground {
    constructor({frame = Main.layoutManager.panelBox, bar = Main.panel} = {}) {
        this._bindings = [];

        this._outer = new St.Widget({
            name: 'bananaPanelBackground',
            reactive: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
            constraints: new Clutter.BindConstraint({
                source: frame,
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
            frame.bind_property('visible', this._outer, 'visible', flags),
            frame.bind_property('translation-y', this._outer, 'translation-y', flags),
            bar.bind_property('opacity', this._inner, 'opacity', flags));
        if (bar !== frame)
            this._bindings.push(bar.bind_property('translation-y', this._inner, 'translation-y', flags));

        const parent = frame.get_parent() ?? Main.layoutManager.uiGroup;
        parent.insert_child_below(this._outer, frame);
    }

    // color {r, g, b} or null, alpha 0..1, blurRadius in logical px (0 = none).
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
