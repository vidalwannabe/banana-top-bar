import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {FocusTracker} from './src/shared/focusTracker.js';
import {PanelExtras} from './src/shared/panelExtras.js';
import {makeLogger} from './src/shared/log.js';
import {AutohideModule} from './src/appearance/autohide.js';
import {TransparencyModule} from './src/appearance/transparency.js';
import {WindowColorModule} from './src/appearance/windowColor.js';
import {HoverContrastModule} from './src/appearance/hoverContrast.js';
import {DisplaysModule} from './src/displays/index.js';
import {SystemMenuModule} from './src/system-menu/index.js';
import {GlobalMenuModule} from './src/menus/ui/index.js';
import {StatusTrayModule} from './src/status/tray/index.js';
import {StatusWidgetsModule} from './src/status/widgets/index.js';

// Widget modules first, then those that restyle the whole bar; disable() runs in reverse.
const MODULES = [
    ['system-menu', SystemMenuModule],
    ['global-menu', GlobalMenuModule],
    ['status-widgets', StatusWidgetsModule],
    ['status-tray', StatusTrayModule],
    ['transparency', TransparencyModule],
    ['window-color', WindowColorModule],
    ['hover-contrast', HoverContrastModule],
    ['autohide', AutohideModule],
    ['multi-monitor', DisplaysModule],
];

const log = makeLogger('core');

export default class BananaTopBarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        Main.panel.add_style_class_name('banana-top-bar');
        this._services = {
            focus: new FocusTracker(),
            panelExtras: new PanelExtras(),
        };
        this._modules = MODULES.map(([key, Module]) => ({
            key,
            instance: new Module(this, this._settings, this._services),
            active: false,
        }));
        this._modules.forEach(m => this._start(m));
    }

    disable() {
        [...this._modules].reverse().forEach(m => this._stop(m));
        this._modules = null;
        this._services.panelExtras.destroy();
        this._services.focus.destroy();
        this._services = null;
        this._settings = null;
        Main.panel.remove_style_class_name('banana-top-bar');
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
