// Stand-in for the Shell's misc/signals.js; run.sh compiles it into a GResource at that path.
const Signals = imports.signals;

export class EventEmitter {}

Signals.addSignalMethods(EventEmitter.prototype);
