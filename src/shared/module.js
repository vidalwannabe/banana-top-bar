import {Connections} from './signals.js';
import {makeLogger} from './log.js';

// Base for feature modules, enabled while their enable-* key is true;
// disable() must undo everything enable() did.
export class BananaModule {
    constructor(extension, settings, services) {
        this.extension = extension;
        this.settings = settings;
        // Shared services created once by extension.js: see ARCHITECTURE.md.
        this.services = services;
        this.connections = new Connections();
        this.log = makeLogger(this.constructor.name);
    }

    enable() {}

    disable() {
        this.connections.disconnectAll();
    }

    // Connects to a settings key and remembers the connection.
    onSetting(key, callback) {
        return this.connections.connect(this.settings, `changed::${key}`, callback);
    }
}
