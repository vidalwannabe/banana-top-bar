import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// Registry of widgets also shown on secondary-monitor bars (built by the displays module):
// register(id, {box: 'left' | 'center' | 'right', order, create(monitorIndex, {menuManager, bar})})
// create() returns a new actor, which the displays module destroys; see
// src/displays/index.js for menuManager. Emits 'changed' when factories change.
export class PanelExtras extends Signals.EventEmitter {
    constructor() {
        super();
        this._factories = new Map();
    }

    register(id, factory) {
        this._factories.set(id, factory);
        this.emit('changed');
    }

    unregister(id) {
        if (this._factories.delete(id))
            this.emit('changed');
    }

    // Factories sorted by box, then order.
    list() {
        return [...this._factories.entries()]
            .map(([id, f]) => ({id, ...f}))
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    }

    destroy() {
        this._factories.clear();
    }
}
