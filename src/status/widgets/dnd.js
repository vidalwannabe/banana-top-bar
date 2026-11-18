import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {CSS_PREFIX, Widget, addToPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

const DndButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsDndButton',
    Signals: {'turn-off': {}},
}, class DndButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('Do Not Disturb'), true);
        addTooltip(this, () => _('Do Not Disturb'));
        this.accessible_role = Atk.Role.PUSH_BUTTON;
        this.add_style_class_name(`${CSS_PREFIX}-dnd`);
        this.add_child(new St.Icon({
            icon_name: 'notifications-disabled-symbolic',
            style_class: 'system-status-icon',
        }));
    }

    vfunc_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            this.emit('turn-off');
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_key_release_event(event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_space) {
            this.emit('turn-off');
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }
});

// Moon-style icon while Do Not Disturb is on (show-banners false).
// Clicking it turns Do Not Disturb off.
export class DndWidget extends Widget {
    enable() {
        this._notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._button = new DndButton();
        this.connections.connect(this._button, 'turn-off',
            () => this._notifications.set_boolean('show-banners', true));
        this.connections.connect(this._notifications, 'changed::show-banners', () => this._sync());
        this._sync();
        addToPanel('dnd', this._button);
    }

    disable() {
        super.disable();
        this._button?.destroy();
        this._button = null;
        this._notifications = null;
    }

    _sync() {
        this._button.visible = !this._notifications.get_boolean('show-banners');
    }
}
