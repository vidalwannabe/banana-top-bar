import {BananaModule} from '../../shared/module.js';
import {StatusOrder} from './order.js';

// Status area of the bar: app status icons (StatusNotifierItem host) and the
// order / hiding of every item in the right box.
export class StatusTrayModule extends BananaModule {
    enable() {
        this._order = new StatusOrder(this.settings, this.log);
    }

    disable() {
        this._order?.destroy();
        this._order = null;
        super.disable();
    }
}
