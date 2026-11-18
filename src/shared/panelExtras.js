import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// Registry of widgets that should also appear on the bars of secondary
// monitors. The primary monitor uses Main.panel as usual; the displays module
// builds one extra bar per secondary monitor and asks every registered
// factory for an instance.
//
//   services.panelExtras.register('menubar', {
//       box: 'left',            // 'left' | 'center' | 'right'
//       order: 10,              // lower comes first inside the box
//       create: monitorIndex => actor,   // returns a new Clutter.Actor
//   });
//   services.panelExtras.unregister('menubar');
//
// The displays module destroys the actors it got from create() itself.
// Signals: 'changed' whenever the set of factories changes.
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
