import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {FocusTracker} from './src/shared/focusTracker.js';
import {PanelExtras} from './src/shared/panelExtras.js';
import {Bars} from './src/shared/bars.js';
import {makeLogger} from './src/shared/log.js';
import {AppearanceModule} from './src/appearance/index.js';
import {AutohideModule} from './src/appearance/autohide.js';
import {DisplaysModule} from './src/displays/index.js';
import {SystemMenuModule} from './src/system-menu/index.js';
import {GlobalMenuModule} from './src/menus/ui/index.js';
import {StatusTrayModule} from './src/status/tray/index.js';
import {StatusWidgetsModule} from './src/status/widgets/index.js';

// Widget modules first, then those that restyle the whole bar; disable() runs in reverse.
const MODULES = [
    ['enable-system-menu', SystemMenuModule],
    ['enable-global-menu', GlobalMenuModule],
    ['enable-status-widgets', StatusWidgetsModule],
    ['enable-status-tray', StatusTrayModule],
    ['enable-appearance', AppearanceModule],
    ['enable-autohide', AutohideModule],
    ['enable-multi-monitor', DisplaysModule],
];

const log = makeLogger('core');

export default class BananaTopBarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        Main.panel.add_style_class_name('banana-top-bar');
        this._services = {
            focus: new FocusTracker(),
            panelExtras: new PanelExtras(),
            bars: new Bars(),
        };
        this._modules = MODULES.map(([key, Module]) => ({
            key,
            instance: new Module(this, this._settings, this._services),
            active: false,
        }));
        this._settingIds = this._modules.map(m =>
            this._settings.connect(`changed::${m.key}`, () => this._sync(m)));
        this._modules.forEach(m => this._sync(m));
    }

    disable() {
        this._settingIds.forEach(id => this._settings.disconnect(id));
        this._settingIds = null;
        [...this._modules].reverse().forEach(m => this._stop(m));
        this._modules = null;
        this._services.bars.destroy();
        this._services.panelExtras.destroy();
        this._services.focus.destroy();
        this._services = null;
        this._settings = null;
        Main.panel.remove_style_class_name('banana-top-bar');
    }

    _sync(m) {
        if (this._settings.get_boolean(m.key))
            this._start(m);
        else
            this._stop(m);
    }

    // A failing module is logged and skipped, so the rest of the bar works.
    _start(m) {
        if (m.active)
            return;
        try {
            m.instance.enable();
            m.active = true;
        } catch (e) {
            log.error(`${m.key} failed to enable:`, e);
            try {
                m.instance.disable();
            } catch {}
        }
    }

    _stop(m) {
        if (!m.active)
            return;
        m.active = false;
        try {
            m.instance.disable();
        } catch (e) {
            log.error(`${m.key} failed to disable:`, e);
        }
    }
}
