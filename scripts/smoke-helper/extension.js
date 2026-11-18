// Test only. scripts/smoke-test.sh installs this extension in a throwaway
// headless GNOME Shell (its own XDG dirs and D-Bus session) so a test script
// can run JavaScript in it and read the result. It is never part of the
// Banana Top Bar package and must never be installed in a real session.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const IFACE = `<node><interface name="org.banana.SmokeTest">
  <method name="Eval">
    <arg type="s" direction="in" name="code"/>
    <arg type="s" direction="out" name="result"/>
  </method>
</interface></node>`;

export default class SmokeHelper {
    enable() {
        if (GLib.getenv('BANANA_SMOKE_TEST') !== '1')
            return;
        this._object = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._object.export(Gio.DBus.session, '/org/banana/SmokeTest');
        this._name = Gio.bus_own_name(Gio.BusType.SESSION, 'org.banana.SmokeTest',
            Gio.BusNameOwnerFlags.NONE, null, null, null);
    }

    disable() {
        this._object?.unexport();
        this._object = null;
        if (this._name)
            Gio.bus_unown_name(this._name);
        this._name = 0;
    }

    async EvalAsync([code], invocation) {
        let result;
        try {
            // eslint-disable-next-line no-new-func
            const fn = new Function('Main', 'GLib', 'Gio', 'Meta', 'Shell', 'St', 'Clutter', 'Cogl',
                `return (async () => { ${code} })();`);
            const value = await fn(Main, GLib, Gio, Meta, Shell, St, Clutter, Cogl);
            result = value === undefined ? 'undefined' : JSON.stringify(value);
        } catch (e) {
            result = `ERROR ${e}\n${e?.stack ?? ''}`;
        }
        invocation.return_value(new GLib.Variant('(s)', [result]));
    }
}
