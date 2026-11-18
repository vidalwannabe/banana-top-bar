// Control center style (control-center-style): a CSS class on the Quick
// Settings menu; the look itself is in stylesheet.d/status-widgets.css.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CSS_PREFIX, Widget} from './util.js';

const CLASS = `${CSS_PREFIX}-control-center`;

export class ControlCenterWidget extends Widget {
    enable() {
        this._menuActor = Main.panel.statusArea.quickSettings?.menu?.actor ?? null;
        this._menuActor?.add_style_class_name(CLASS);
    }

    disable() {
        super.disable();
        this._menuActor?.remove_style_class_name(CLASS);
        this._menuActor = null;
    }
}
