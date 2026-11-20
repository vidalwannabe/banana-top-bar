import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Connections} from '../shared/signals.js';
import {acceleratorLabel, expandHome, isCancelled} from './util.js';
import {addTooltip} from '../shared/tooltip.js';

const SETTINGS_APP = 'org.gnome.Settings.desktop';
const SOFTWARE_APP = 'org.gnome.Software.desktop';

// Session actions: [availability property, getter, label, method].
const POWER_ACTIONS = [
    ['can-suspend', 'canSuspend', () => _('Suspend'), 'activateSuspend'],
    ['can-restart', 'canRestart', () => _('Restart…'), 'activateRestart'],
    ['can-power-off', 'canPowerOff', () => _('Shut Down…'), 'activatePowerOff'],
];

// The banana button: one in Main.panel, more for secondary bars via panelExtras.
// The module owns the shared settings, dialogs and recent items; each button
// disconnects its own signals on destroy.
export const SystemMenuButton = GObject.registerClass(
class SystemMenuButton extends PanelMenu.Button {
    _init(module) {
        super._init(0.0, _('System Menu'), false);
        addTooltip(this, () => _('System Menu'));
        this._module = module;
        this._settings = module.settings;
        this._connections = new Connections();
        this._recentGeneration = 0;
        this.add_style_class_name('banana-system-menu-button');
        this.menu.actor.add_style_class_name('banana-system-menu-menu');

        this._icon = new St.Icon({
            style_class: 'system-status-icon banana-system-menu-icon',
            fallback_gicon: module.bananaIcon,
        });
        this.add_child(this._icon);

        this._buildMenu();

        const c = this._connections;
        c.connect(this._settings, 'changed::system-menu-icon', () => this._syncIcon());
        c.connect(this._settings, 'changed::show-recent-items', () => this._syncRecentVisible());
        c.connect(this._settings, 'changed::force-quit-shortcut', () => this._syncForceQuitAccel());
        c.connect(this.menu, 'open-state-changed', (_m, open) => {
            if (open)
                this._onMenuOpened();
        });
        c.connect(Shell.AppSystem.get_default(), 'installed-changed', () => this._syncApps());

        this._systemActions = SystemActions.getDefault();
        for (const [prop] of [...POWER_ACTIONS, ['can-lock-screen'], ['can-logout']])
            c.connect(this._systemActions, `notify::${prop}`, () => this._syncActions());

        this._user = AccountsService.UserManager.get_default().get_user(GLib.get_user_name());
        c.connect(this._user, 'notify::is-loaded', () => this._syncLogoutLabel());
        c.connect(this._user, 'changed', () => this._syncLogoutLabel());

        this.connect('destroy', () => this._cleanup());

        this._syncIcon();
        this._syncRecentVisible();
        this._syncForceQuitAccel();
        this._syncApps();
        this._syncActions();
        this._syncLogoutLabel();
    }

    _buildMenu() {
        const menu = this.menu;
        const add = (label, callback) => {
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => this._run(callback));
            menu.addMenuItem(item);
            return item;
        };
        const separator = () => menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        add(_('About This Computer'), () => this._module.openAbout());

        separator();
        this._settingsItem = add(_('System Settings…'), () => this._launchApp(SETTINGS_APP));
        this._softwareItem = add(_('App Center…'), () => this._launchApp(SOFTWARE_APP));
        add(_('Banana Settings…'), () => this._module.extension.openPreferences());

        separator();
        this._recentItem = new PopupMenu.PopupSubMenuMenuItem(_('Recent Items'));
        this._recentItem.add_style_class_name('banana-system-menu-recent');
        menu.addMenuItem(this._recentItem);
        this._showRecentPlaceholder(_('No Recent Items'));

        separator();
        this._forceQuitItem = add(_('Force Quit…'), () => this._module.openForceQuit());
        this._forceQuitAccel = new St.Label({
            style_class: 'banana-system-menu-accel',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._forceQuitItem.add_child(this._forceQuitAccel);

        separator();
        // Session actions close the menu first, as GNOME's do: the lock screen
        // and polkit dialogs need the grab the open menu holds.
        const session = run => () => {
            this.menu.close(BoxPointer.PopupAnimation.NONE);
            run();
        };
        this._powerItems = POWER_ACTIONS.map(([, getter, label, method]) => {
            const item = add(label(), session(method === 'activateSuspend'
                ? () => this._module.power.suspend()
                : () => this._systemActions[method]()));
            item._bananaGetter = getter;
            return item;
        });

        separator();
        this._lockItem = add(_('Lock Screen'), session(() => this._systemActions.activateLockScreen()));
        this._logoutItem = add(_('Log Out…'), session(() => this._systemActions.activateLogout()));
    }

    // Runs a menu action; a failing action must not break the menu.
    _run(callback) {
        try {
            callback();
        } catch (e) {
            this._module.log.error('menu action failed:', e);
        }
    }

    _launchApp(id) {
        const app = Shell.AppSystem.get_default().lookup_app(id);
        if (!app)
            return;
        Main.overview.hide();
        app.activate();
    }

    _onMenuOpened() {
        this._syncApps();
        this._syncActions();
        this._refreshRecent();
    }

    _syncIcon() {
        let gicon = this._module.bananaIcon;
        const value = this._settings.get_string('system-menu-icon').trim();
        if (value) {
            try {
                gicon = Gio.icon_new_for_string(expandHome(value));
            } catch (e) {
                this._module.log.warn(`system-menu-icon "${value}" is not usable:`, e.message);
            }
        }
        this._icon.gicon = gicon;
    }

    _syncRecentVisible() {
        const show = this._settings.get_boolean('show-recent-items');
        this._recentItem.visible = show;
        if (!show)
            this._recentItem.menu.close(false);
    }

    _syncForceQuitAccel() {
        const [accel] = this._settings.get_strv('force-quit-shortcut');
        this._forceQuitAccel.text = acceleratorLabel(accel);
    }

    _syncApps() {
        const appSystem = Shell.AppSystem.get_default();
        this._settingsItem.visible = appSystem.lookup_app(SETTINGS_APP) !== null;
        this._softwareItem.visible = appSystem.lookup_app(SOFTWARE_APP) !== null;
    }

    _syncActions() {
        const a = this._systemActions;
        for (const item of this._powerItems)
            item.visible = a[item._bananaGetter];
        this._lockItem.visible = a.canLockScreen;
        this._logoutItem.visible = a.canLogout;
    }

    _syncLogoutLabel() {
        let name = '';
        if (this._user.is_loaded)
            name = this._user.get_real_name() || this._user.get_user_name() || '';
        if (!name)
            name = GLib.get_real_name();
        if (!name || name === 'Unknown')
            name = GLib.get_user_name();
        /* Translators: %s is the user's full name, as in "Log Out Jane Doe…". */
        this._logoutItem.label.text = name ? _('Log Out %s…').format(name) : _('Log Out…');
    }

    // Recent Items: rebuilt every time the menu opens.
    async _refreshRecent() {
        if (!this._settings.get_boolean('show-recent-items'))
            return;
        const generation = ++this._recentGeneration;
        const module = this._module;
        let items;
        try {
            items = await module.recent.list(this._settings.get_int('recent-items-count'));
        } catch (e) {
            if (isCancelled(e))
                return;
            module.log.error('could not read recent items:', e);
            items = [];
        }
        if (generation !== this._recentGeneration || this._destroyed)
            return;
        try {
            this._fillRecent(module, items);
        } catch (e) {
            module.log.error('could not show recent items:', e);
        }
    }

    _fillRecent(module, items) {
        const section = this._recentItem.menu;
        section.removeAll();
        if (items.length === 0) {
            this._showRecentPlaceholder(_('No Recent Items'));
            return;
        }
        for (const entry of items) {
            const item = new PopupMenu.PopupImageMenuItem(entry.name, entry.icon);
            item.label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            item.add_style_class_name('banana-system-menu-recent-item');
            item.label.add_style_class_name('banana-system-menu-recent-label');
            item.connect('activate', () => module.recent.open(entry));
            section.addMenuItem(item);
        }
    }

    _showRecentPlaceholder(text) {
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false, can_focus: false});
        item.add_style_class_name('banana-system-menu-recent-empty');
        this._recentItem.menu.addMenuItem(item);
    }

    _cleanup() {
        this._destroyed = true;
        this._recentGeneration++;
        this._connections.disconnectAll();
        this._module = null;
        this._settings = null;
        this._user = null;
        this._systemActions = null;
    }
});
