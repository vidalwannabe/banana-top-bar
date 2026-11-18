import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Connections} from '../shared/signals.js';

const ICON_SIZE = 32;

// Kills every process of `app` with SIGKILL. Never touches the Shell itself
// or PID 1. Apps without a known PID (rare) get their windows killed instead.
export function forceQuitApp(app, log) {
    const shellPid = new Gio.Credentials().get_unix_pid();
    const pids = [...new Set(app.get_pids())].filter(pid => pid > 1 && pid !== shellPid);
    if (pids.length === 0) {
        for (const window of app.get_windows())
            window.kill();
        return;
    }
    try {
        const proc = Gio.Subprocess.new(['kill', '-KILL', '--', ...pids.map(String)],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
        proc.communicate_utf8_async(null, null).then(([, , stderr]) => {
            if (!proc.get_successful())
                log.warn(`kill -KILL ${pids.join(' ')} failed: ${stderr?.trim()}`);
        }).catch(e => log.warn('kill failed:', e.message));
    } catch (e) {
        log.error('could not run kill:', e);
    }
}

// One row in the app list: icon and name; a toggle button so the list keeps
// a single selection.
const AppRow = GObject.registerClass(
class AppRow extends St.Button {
    _init(app) {
        super._init({
            style_class: 'banana-system-menu-force-quit-row',
            can_focus: true,
            toggle_mode: true,
            x_expand: true,
            accessible_name: app.get_name(),
        });
        this.app = app;
        const box = new St.BoxLayout({style_class: 'banana-system-menu-force-quit-row-box'});
        box.add_child(app.create_icon_texture(ICON_SIZE));
        box.add_child(new St.Label({
            text: app.get_name(),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this.set_child(box);
    }
});

// "Force Quit Applications": pick a running app, confirm, and it is killed.
export const ForceQuitDialog = GObject.registerClass(
class ForceQuitDialog extends ModalDialog.ModalDialog {
    _init(module) {
        super._init({styleClass: 'banana-system-menu-force-quit-dialog'});
        this._log = module.log;
        this._connections = new Connections();
        this._appSystem = Shell.AppSystem.get_default();
        this._selected = null;

        this._content = new Dialog.MessageDialogContent();
        this.contentLayout.add_child(this._content);

        this._list = new St.BoxLayout({
            style_class: 'banana-system-menu-force-quit-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scroll = new St.ScrollView({
            style_class: 'banana-system-menu-force-quit-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._list,
        });
        this.contentLayout.add_child(this._scroll);

        this._connections.connect(this._appSystem, 'app-state-changed', () => {
            if (!this._confirming)
                this._rebuild();
        });
        this.connect('destroy', () => this._connections.disconnectAll());

        this._showList();
    }

    _showList() {
        this._confirming = false;
        this._content.title = _('Force Quit Applications');
        this._content.description =
            _('If an app does not respond for a while, select its name and click Force Quit.');
        this._scroll.show();
        this.setButtons([
            {label: _('Cancel'), action: () => this.close(), key: Clutter.KEY_Escape},
            {label: _('Force Quit'), action: () => this._showConfirm(), default: true},
        ]);
        this._quitButton = this.buttonLayout.get_last_child();
        this._rebuild();
        this._focusList();
    }

    // Keyboard focus on the selected row, or the first one.
    _focusList() {
        const rows = this._list.get_children().filter(c => c instanceof AppRow);
        const row = rows.find(r => r.checked) ?? rows[0];
        if (!row)
            return;
        this.setInitialKeyFocus(row);
        if (this._hasModal)
            row.grab_key_focus();
    }

    _showConfirm() {
        const app = this._selected;
        if (!app)
            return;
        this._confirming = true;
        /* Translators: %s is an app name. */
        this._content.title = _('Force “%s” to quit?').format(app.get_name());
        this._content.description = _('You will lose any unsaved changes.');
        this._scroll.hide();
        this.setButtons([
            {label: _('Cancel'), action: () => this._showList(), key: Clutter.KEY_Escape},
            {label: _('Force Quit'), action: () => this._forceQuit(app), default: true},
        ]);
        this._quitButton = null;
        this.setInitialKeyFocus(this.buttonLayout.get_last_child());
        this.buttonLayout.get_last_child().grab_key_focus();
    }

    _forceQuit(app) {
        try {
            if (app.get_state() !== Shell.AppState.STOPPED)
                forceQuitApp(app, this._log);
        } catch (e) {
            this._log.error('force quit failed:', e);
        }
        this.close();
    }

    _rebuild() {
        const focus = global.stage.key_focus;
        const hadFocus = focus !== null && this._list.contains(focus);
        const previous = this._selected;
        this._selected = null;
        this._list.destroy_all_children();

        const apps = this._appSystem.get_running()
            .filter(app => app.get_n_windows() > 0)
            .sort((a, b) => a.get_name().localeCompare(b.get_name()));

        for (const app of apps) {
            const row = new AppRow(app);
            row.connect('clicked', () => this._select(row));
            // Moving through the list with the keyboard selects, like macOS,
            // so Return then force quits the highlighted app.
            row.connect('key-focus-in', () => this._select(row));
            this._list.add_child(row);
            if (app === previous)
                this._select(row);
        }

        if (apps.length === 0) {
            this._list.add_child(new St.Label({
                style_class: 'banana-system-menu-force-quit-empty',
                text: _('No apps are running.'),
                x_align: Clutter.ActorAlign.CENTER,
            }));
        }
        this._syncQuitButton();
        if (hadFocus)
            this._focusList();
    }

    _select(row) {
        this._selected = row.app;
        for (const child of this._list.get_children()) {
            if (child instanceof AppRow)
                child.checked = child === row;
        }
        this._syncQuitButton();
    }

    _syncQuitButton() {
        if (!this._quitButton)
            return;
        const enabled = this._selected !== null;
        this._quitButton.reactive = enabled;
        this._quitButton.can_focus = enabled;
        if (enabled)
            this._quitButton.remove_style_pseudo_class('insensitive');
        else
            this._quitButton.add_style_pseudo_class('insensitive');
    }
});
