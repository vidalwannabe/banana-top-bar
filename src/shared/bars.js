import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

// Bars on secondary monitors, so other modules can style them like Main.panel.
// The displays module adds and removes them. Emits 'changed' on every change.
// Each entry: {actor, monitorIndex, menuManager}.
export class Bars extends Signals.EventEmitter {
    constructor() {
        super();
        this._entries = new Map();
    }

    add(actor, {monitorIndex, menuManager}) {
        this._entries.set(actor, {actor, monitorIndex, menuManager});
        this.emit('changed');
    }

    remove(actor) {
        if (this._entries.delete(actor))
            this.emit('changed');
    }

    list() {
        return [...this._entries.values()];
    }

    destroy() {
        this._entries.clear();
    }
}
