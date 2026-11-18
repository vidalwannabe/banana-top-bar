import {Connections} from './signals.js';
import {makeLogger} from './log.js';

// Base class for every feature module. extension.js creates one instance per
// module, calls enable() when the module's enable-* key is true, and disable()
// when the key turns false or the extension is disabled. disable() must undo
// everything enable() did, leaving GNOME Shell exactly as it was.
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
