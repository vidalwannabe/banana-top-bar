import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// Suspend over logind. Since systemd 257 an app's block inhibitor stops the
// user's own Suspend() at once (GNOME's own call then does nothing): we say
// which apps hold it and offer to suspend anyway (SD_LOGIND_SKIP_INHIBITORS;
// polkit then asks for an administrator password, as its policy says).

const LOGIN1 = ['org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager'];
const SESSION = ['org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager'];
const SKIP_INHIBITORS = 1 << 4;
// gnome-session inhibitor flag for suspend.
const INHIBIT_SUSPEND = 4;
const MAX_INHIBITORS = 16;

function call(bus, [name, path, iface], method, params, type, flags = Gio.DBusCallFlags.NONE, timeout = 5000) {
    return new Promise((resolve, reject) => {
        bus.call(name, path, iface, method, params, type ? new GLib.VariantType(type) : null,
            flags, timeout, null, (c, res) => {
                try {
                    resolve(c.call_finish(res).deepUnpack());
                } catch (e) {
                    reject(e);
                }
            });
    });
}

// A blocked Suspend: logind's BlockedByInhibitorLock (or polkit's refusal of it).
export function isInhibited(error) {
    const remote = error instanceof GLib.Error ? Gio.DBusError.get_remote_error(error) ?? '' : '';
    return /BlockedByInhibitorLock|OperationInhibited/.test(remote) || /inhibit/i.test(error?.message ?? '');
}

export class Power {
    constructor(module) {
        this._module = module;
    }

    // Overridable in tests: logind Manager calls on the system bus.
    _logind(method, params, type, flags, timeout) {
        return call(Gio.DBus.system, LOGIN1, method, params, type, flags, timeout);
    }

    async suspend() {
        try {
            await this._logind('SuspendWithFlags', new GLib.Variant('(t)', [0]), null,
                Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION);
        } catch (e) {
            if (!isInhibited(e)) {
                this._module.log.error('suspend failed:', e);
                return;
            }
            this._module.openSuspendDialog(await this.blockers());
        }
    }

    // Asks logind to suspend despite the inhibitors; polkit may ask for a password.
    async suspendAnyway() {
        try {
            await this._logind('SuspendWithFlags', new GLib.Variant('(t)', [SKIP_INHIBITORS]), null,
                Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION, GLib.MAXINT32);
        } catch (e) {
            if (!(e instanceof GLib.Error && Gio.DBusError.get_remote_error(e)?.includes('NotAuthorized')))
                this._module.log.warn('suspend anyway failed:', e.message);
        }
    }

    // [{name, reason}] of the apps that block suspend (gnome-session's list).
    async blockers() {
        const out = [];
        try {
            const [paths] = await call(Gio.DBus.session, SESSION, 'GetInhibitors', null, '(ao)');
            for (const path of paths.slice(0, MAX_INHIBITORS)) {
                const target = [SESSION[0], path, 'org.gnome.SessionManager.Inhibitor'];
                const [[flags], [appId], [reason]] = await Promise.all(['GetFlags', 'GetAppId', 'GetReason']
                    .map(m => call(Gio.DBus.session, target, m, null, null).catch(() => [null])));
                if (flags & INHIBIT_SUSPEND)
                    out.push({name: appName(appId), reason: reason ?? ''});
            }
        } catch {}
        return out;
    }
}

// '/usr/bin/claude-desktop' or 'org.gnome.Nautilus' -> the app's display name.
export function appName(appId) {
    const base = appId ? GLib.path_get_basename(appId).replace(/\.desktop$/, '') : '';
    if (!base)
        return _('An app');
    const system = Shell.AppSystem.get_default();
    const app = system.lookup_app(`${base}.desktop`) ??
        system.lookup_desktop_wmclass(base) ?? system.lookup_startup_wmclass(base);
    if (app)
        return app.get_name();
    // A path ('/usr/bin/claude-desktop'): the app that runs that program.
    const info = Gio.AppInfo.get_all().find(i => GLib.path_get_basename(i.get_executable() ?? '') === base);
    return info?.get_display_name() ?? base;
}

export const SuspendDialog = GObject.registerClass(
class SuspendDialog extends ModalDialog.ModalDialog {
    _init(module, blockers = []) {
        super._init({styleClass: 'banana-system-menu-suspend-dialog'});
        const names = [...new Set(blockers.map(b => b.name))];
        const content = new Dialog.MessageDialogContent({
            title: _('Suspend Anyway?'),
            description: names.length
                ? _('%s is keeping the computer awake.').replace('%s', names.join(', '))
                : _('An app is keeping the computer awake.'),
        });
        this.contentLayout.add_child(content);
        this.setButtons([
            {label: _('Cancel'), action: () => this.close(), key: Clutter.KEY_Escape},
            {label: _('Suspend Anyway'), default: true, action: () => {
                this.close();
                module.power.suspendAnyway();
            }},
        ]);
    }
});
