// Fast user switching (show-user-switcher): the user's name in the bar, with
// the other users of this computer and the login window, like macOS. Picking
// a user opens GNOME's login window, where that user signs in.
import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {getDefault as getSystemActions} from 'resource:///org/gnome/shell/misc/systemActions.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {CSS_PREFIX, Widget, addToPanel, openSettingsPanel} from './util.js';
import {addTooltip} from '../../shared/tooltip.js';

const UserButton = GObject.registerClass({
    GTypeName: 'BananaStatusWidgetsUserButton',
}, class UserButton extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('Users'), false);
        addTooltip(this, () => _('Users'));
        this.add_style_class_name(`${CSS_PREFIX}-user-switcher`);
        this.label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.label);
    }
});

export class UserSwitcherWidget extends Widget {
    enable() {
        this._manager = AccountsService.UserManager.get_default();
        this._button = new UserButton();
        this._button.label.text = GLib.get_real_name() || GLib.get_user_name();
        this._button.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._fillMenu();
        });
        this._fillMenu();
        addToPanel('user-switcher', this._button);
    }

    disable() {
        super.disable();
        this._button?.destroy();
        this._button = null;
        this._manager = null;
    }

    _fillMenu() {
        const menu = this._button.menu;
        menu.removeAll();
        const me = GLib.get_user_name();
        const users = this._manager.is_loaded
            ? this._manager.list_users().filter(u => u.get_user_name() !== me && !u.system_account)
            : [];
        const actions = getSystemActions();
        for (const user of users) {
            const name = user.get_real_name() || user.get_user_name();
            const item = new PopupMenu.PopupMenuItem(name);
            item.setOrnament(user.is_logged_in() ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => actions.activateSwitchUser());
            item.setSensitive(actions.canSwitchUser);
            menu.addMenuItem(item);
        }
        if (users.length)
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        // With a single account GNOME has no user switching; the lock screen
        // is then the login window.
        const login = new PopupMenu.PopupMenuItem(_('Login Window…'));
        login.connect('activate', () => {
            if (actions.canSwitchUser)
                actions.activateSwitchUser();
            else
                actions.activateLockScreen();
        });
        menu.addMenuItem(login);
        const settings = new PopupMenu.PopupMenuItem(_('Users Settings…'));
        settings.connect('activate', () => openSettingsPanel('gnome-users-panel.desktop'));
        menu.addMenuItem(settings);
    }
}
