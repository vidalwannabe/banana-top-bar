import {BananaModule} from '../../shared/module.js';
import {StatusOrder} from './order.js';
import {TrayHost} from './host.js';

// Status area of the bar: app status icons (StatusNotifierItem host) and the
// order / hiding of every item in the right box.
export class StatusTrayModule extends BananaModule {
    enable() {
        this._order = new StatusOrder(this.settings, this.log);
        this._host = new TrayHost(this.settings, this.log);
    }

    disable() {
        // Tray items go first, so the order module restores only the rest.
        this._host?.destroy();
        this._host = null;
        this._order?.destroy();
        this._order = null;
        super.disable();
    }
}
