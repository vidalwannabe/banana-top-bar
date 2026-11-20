import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BananaModule} from '../shared/module.js';
import {SystemMenuButton} from './button.js';
import {RecentItems} from './recentItems.js';
import {AboutDialog} from './aboutDialog.js';
import {ForceQuitDialog} from './forceQuitDialog.js';
import {Power, SuspendDialog} from './power.js';

const ROLE = 'banana-system-menu';
const EXTRA_ID = 'system-menu';
const FORCE_QUIT_KEY = 'force-quit-shortcut';

// A macOS-style Apple menu with a banana, replacing Activities: About, Settings,
// Recent Items, Force Quit and session actions.
export class SystemMenuModule extends BananaModule {
    enable() {
        this.bananaIcon = Gio.FileIcon.new(
            this.extension.dir.get_child('icons').get_child('banana-symbolic.svg'));
        this.recent = new RecentItems(this.log);
        this._extraButtons = new Set();
        this._dialogs = new Set();
        this.power = new Power(this);

        this._hideActivities();

        this._button = new SystemMenuButton(this);
        Main.panel.addToStatusArea(ROLE, this._button, 0, 'left');

        this.services.panelExtras.register(EXTRA_ID, {
            box: 'left',
            order: 0,
            create: () => this._createExtraButton(),
        });

        this._keybindingAdded = false;
        try {
            const action = Main.wm.addKeybinding(FORCE_QUIT_KEY, this.settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => this._run(() => this.openForceQuit()));
            this._keybindingAdded = action !== Meta.KeyBindingAction.NONE;
            if (!this._keybindingAdded)
                this.log.warn('the Force Quit shortcut could not be registered');
        } catch (e) {
            this.log.error('could not add the Force Quit shortcut:', e);
        }
    }

    disable() {
        if (this._keybindingAdded)
            Main.wm.removeKeybinding(FORCE_QUIT_KEY);
        this._keybindingAdded = false;

        for (const dialog of this._dialogs ?? []) {
            // A ModalDialog destroyed while open keeps its grab; drop it first.
            dialog.popModal();
            dialog.destroy();
        }
        this._dialogs = null;

        this.services.panelExtras.unregister(EXTRA_ID);
        // The displays module destroys its buttons when the factory goes; destroy leftovers.
        for (const button of this._extraButtons ?? [])
            button.destroy();
        this._extraButtons = null;

        this._button?.destroy();
        this._button = null;

        // Disconnects the Activities watcher before showing it again.
        super.disable();
        this._restoreActivities();

        this.recent?.destroy();
        this.recent = null;
        this.power = null;
        this.bananaIcon = null;
    }

    _createExtraButton() {
        const button = new SystemMenuButton(this);
        this._extraButtons.add(button);
        button.connect('destroy', () => this._extraButtons?.delete(button));
        return button;
    }

    // The panel re-shows Activities on every session mode update: keep hiding it and
    // remember the panel's own wish for disable().
    _hideActivities() {
        const activities = Main.panel.statusArea.activities;
        if (!activities)
            return;
        const container = activities.container;
        this._activities = activities;
        this._activitiesVisible = container.visible;
        this._hidingActivities = false;
        this.connections.connect(container, 'notify::visible', () => {
            if (this._hidingActivities)
                return;
            this._activitiesVisible = container.visible;
            this._forceHideActivities();
        });
        this._forceHideActivities();
    }

    _forceHideActivities() {
        const container = this._activities.container;
        if (!container.visible)
            return;
        this._hidingActivities = true;
        try {
            container.hide();
        } finally {
            this._hidingActivities = false;
        }
    }

    _restoreActivities() {
        const activities = this._activities;
        this._activities = null;
        if (!activities || Main.panel.statusArea.activities !== activities)
            return;
        activities.container.visible = this._activitiesVisible;
    }

    // Dialogs: one of each kind at a time.
    _openDialog(Kind, ...args) {
        for (const dialog of this._dialogs) {
            if (dialog instanceof Kind)
                return dialog;
        }
        const dialog = new Kind(this, ...args);
        this._dialogs.add(dialog);
        dialog.connect('destroy', () => this._dialogs?.delete(dialog));
        if (!dialog.open()) {
            this.log.warn(`could not open ${Kind.name}: another grab is active`);
            dialog.destroy();
            return null;
        }
        return dialog;
    }

    _run(callback) {
        try {
            callback();
        } catch (e) {
            this.log.error(e);
        }
    }

    openAbout() {
        this._openDialog(AboutDialog);
    }

    openSuspendDialog(blockers) {
        Main.overview.hide();
        this._openDialog(SuspendDialog, blockers);
    }

    openForceQuit() {
        Main.overview.hide();
        this._openDialog(ForceQuitDialog);
    }
}
