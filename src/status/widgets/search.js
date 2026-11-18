import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {CSS_PREFIX, Widget, addToPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

function toggleSearch() {
    if (Main.overview.visible) {
        Main.overview.hide();
        return;
    }
    // Shows the overview and puts the keyboard focus in its search entry.
    Main.overview.focusSearch();
}

const SearchButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsSearchButton',
}, class SearchButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('Search'), true);
        addTooltip(this, () => _('Search'));
        this.accessible_role = Atk.Role.PUSH_BUTTON;
        this.add_style_class_name(`${CSS_PREFIX}-search`);
        this.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            style_class: 'system-status-icon',
        }));
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            toggleSearch();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_release_event(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_space) {
            toggleSearch();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

// Magnifier button: opens the overview with the search entry focused, or
// closes the overview when it is open.
export class SearchWidget extends Widget {
    enable() {
        this._button = new SearchButton();
        this.connections.connect(Main.overview, 'showing',
            () => this._button.add_style_pseudo_class('checked'));
        this.connections.connect(Main.overview, 'hiding',
            () => this._button.remove_style_pseudo_class('checked'));
        addToPanel('search', this._button);
    }

    disable() {
        super.disable();
        this._button?.destroy();
        this._button = null;
    }
}
