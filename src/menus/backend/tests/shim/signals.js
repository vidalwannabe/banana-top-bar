// Test-only stand-in for resource:///org/gnome/shell/misc/signals.js, which
// plain gjs cannot load. run.sh compiles this file into a GResource at that
// path, so model.js imports it unchanged.
const Signals = imports.signals;

export class EventEmitter {}

Signals.addSignalMethods(EventEmitter.prototype);
