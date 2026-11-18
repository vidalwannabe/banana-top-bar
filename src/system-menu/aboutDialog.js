import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as SystemInfo from './systemInfo.js';
import {isCancelled} from './util.js';

const ABOUT_PANEL_APP = 'gnome-about-panel.desktop';

// "About This Computer": the banana, the computer's name and model, and a short
// table of hardware and software facts that fill in as they are read.
export const AboutDialog = GObject.registerClass(
class AboutDialog extends ModalDialog.ModalDialog {
    _init(module) {
        super._init({styleClass: 'banana-system-menu-about-dialog'});
        this._log = module.log;
        this._cancellable = new Gio.Cancellable();

        const header = new St.BoxLayout({
            style_class: 'banana-system-menu-about-header',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        header.add_child(new St.Icon({
            style_class: 'banana-system-menu-about-icon',
            gicon: module.bananaIcon,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._nameLabel = new St.Label({
            style_class: 'banana-system-menu-about-name',
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._modelLabel = new St.Label({
            style_class: 'banana-system-menu-about-model',
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        header.add_child(this._nameLabel);
        header.add_child(this._modelLabel);
        this.contentLayout.add_child(header);

        const grid = new Clutter.GridLayout({orientation: Clutter.Orientation.VERTICAL});
        const table = new St.Widget({
            style_class: 'banana-system-menu-about-table',
            layout_manager: grid,
            x_align: Clutter.ActorAlign.CENTER,
        });
        grid.hookup_style(table);
        this.contentLayout.add_child(table);

        this._values = {};
        const rows = [
            ['processor', _('Processor')],
            ['memory', _('Memory')],
            ['graphics', _('Graphics')],
            ['os', _('Operating System')],
            ['kernel', _('Kernel')],
            ['shell', _('GNOME Shell')],
        ];
        rows.forEach(([key, title], i) => {
            const name = new St.Label({
                style_class: 'banana-system-menu-about-key',
                text: title,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
            });
            const value = new St.Label({
                style_class: 'banana-system-menu-about-value',
                text: '…',
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
            });
            value.clutter_text.line_wrap = true;
            value.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            grid.attach(name, 0, i, 1, 1);
            grid.attach(value, 1, i, 1, 1);
            this._values[key] = value;
        });
        this._set('shell', Config.PACKAGE_VERSION);

        this.addButton({
            label: _('More Info…'),
            action: () => this._openSettings(),
        });
        this.addButton({
            label: _('Close'),
            action: () => this.close(),
            key: Clutter.KEY_Escape,
            default: true,
        });

        this.connect('destroy', () => this._cancellable.cancel());
        this._load();
    }

    _set(key, text) {
        if (key === 'name') {
            this._nameLabel.text = text ?? '';
        } else if (key === 'model') {
            this._modelLabel.text = text ?? '';
            this._modelLabel.visible = !!text;
        } else {
            this._values[key].text = text || _('Unknown');
        }
    }

    // Every fact is read on its own, so one slow source does not hold up the
    // rest; the dialog may be gone by the time a result arrives.
    _load() {
        const c = this._cancellable;
        const fill = (promise, apply) => promise.then(result => {
            if (!c.is_cancelled())
                apply(result);
        }).catch(e => {
            if (!isCancelled(e))
                this._log.warn('About This Computer:', e);
        });

        const host = SystemInfo.getHostInfo(c);
        fill(host, h => {
            this._set('name', h.name);
            this._set('model', h.model);
        });
        fill(Promise.all([SystemInfo.getOsName(c), host]), ([os, h]) => this._set('os', os ?? h.os));
        fill(host.then(h => h.kernel ?? SystemInfo.getKernel(c)), k => this._set('kernel', k));
        fill(SystemInfo.getProcessor(c), v => this._set('processor', v));
        fill(SystemInfo.getMemory(c), v => this._set('memory', v));
        fill(SystemInfo.getGraphics(c), v => this._set('graphics', v));
    }

    _openSettings() {
        this.close();
        Main.overview.hide();
        try {
            const app = Shell.AppSystem.get_default().lookup_app(ABOUT_PANEL_APP);
            if (app)
                app.activate();
            else
                Util.spawn(['gnome-control-center', 'system', 'about']);
        } catch (e) {
            this._log.error('could not open the About panel:', e);
        }
    }
});
