import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {Timers, prefersDarkText, relativeLuminance} from './util.js';
import {transparencyState} from './transparency.js';
import {CLASS_PREFIX as WINDOW_COLOR_CLASS} from './windowColor.js';

const PREFIX = 'banana-transparency';
// While the window color look is on Main.panel: these classes match only the
// other monitors' bars (banana-displays-bar), which stay transparent.
const SECONDARY_PREFIX = 'banana-transparency-secondary';

// Button states as the Shell theme groups them, with the pseudo classes read.
const STATES = [
    ['hover', 'hover'],
    ['pressed', 'active'],
    ['pressed-hover', 'active hover'],
];

// While the bar is transparent, the transparency module picks text for the
// wallpaper, but hovered and pressed buttons get the theme's fill (any color,
// e.g. Shell Color Manager's) over it. This module reads that fill from a
// hidden panel button, blends it over the wallpaper color, and puts a class
// per state on Main.panel that picks light or dark text and icons for it.
export class HoverContrastModule extends BananaModule {
    enable() {
        this._timers = new Timers();
        this._applied = new Set();
        this._probe = new St.Widget({style_class: 'panel-button', visible: false, reactive: false});
        Main.panel.add_child(this._probe);
        const queue = () => this._timers.idle('sync', () => this._sync());
        this.connections.connect(Main.panel, 'style-changed', queue);
        this.connections.connect(St.ThemeContext.get_for_stage(global.stage), 'changed', queue);
        this.connections.connect(transparencyState, 'changed', queue);
        this._sync();
    }

    disable() {
        super.disable();
        this._timers?.clear();
        this._timers = null;
        this._setClasses(new Set());
        this._probe?.destroy();
        this._probe = null;
    }

    _sync() {
        let wanted = new Set();
        try {
            wanted = this._wantedClasses();
        } catch (e) {
            this.log.error('cannot read the button colors', e);
        }
        this._setClasses(wanted);
    }

    _wantedClasses() {
        const classes = new Set();
        if (!this._probe)
            return classes;
        if (!Main.panel.has_style_class_name(`${PREFIX}-text-light`) &&
            !Main.panel.has_style_class_name(`${PREFIX}-text-dark`))
            return classes;

        const wallpaper = transparencyState.color;
        if (!wallpaper)
            return classes;
        // The window color look (header bar color) keeps the theme's buttons on
        // this bar; the displays module copies the classes to the other bars.
        const windowColor = Main.panel.has_style_class_name(WINDOW_COLOR_CLASS);
        const prefix = windowColor ? SECONDARY_PREFIX : PREFIX;
        // The bar's own background (transparent here), over the wallpaper.
        let base = {...wallpaper, a: 1};
        if (!windowColor)
            base = over(toRgba(Main.panel.get_theme_node().get_background_color()), base);

        try {
            for (const [state, pseudo] of STATES) {
                this._probe.set_style_pseudo_class(pseudo);
                const node = this._probe.get_theme_node();
                let color = over(toRgba(node.get_background_color()), base);
                const shadow = node.get_box_shadow();
                if (shadow?.inset)
                    color = over(toRgba(shadow.color), color);
                const dark = prefersDarkText(relativeLuminance(color.r, color.g, color.b));
                classes.add(`${prefix}-${state}-${dark ? 'dark' : 'light'}`);
            }
        } finally {
            this._probe.set_style_pseudo_class(null);
        }
        return classes;
    }

    _setClasses(wanted) {
        for (const cls of this._applied) {
            if (!wanted.has(cls))
                Main.panel.remove_style_class_name(cls);
        }
        for (const cls of wanted) {
            if (!this._applied.has(cls))
                Main.panel.add_style_class_name(cls);
        }
        this._applied = wanted;
    }
}

function toRgba(c) {
    return c ? {r: c.red, g: c.green, b: c.blue, a: c.alpha / 255} : {r: 0, g: 0, b: 0, a: 0};
}

// Paints top (with its alpha) over an opaque bottom.
function over(top, bottom) {
    const a = top.a;
    return {
        r: top.r * a + bottom.r * (1 - a),
        g: top.g * a + bottom.g * (1 - a),
        b: top.b * a + bottom.b * (1 - a),
        a: 1,
    };
}
