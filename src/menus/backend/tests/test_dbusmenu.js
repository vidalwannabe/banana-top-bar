import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {DBusMenuSource} from '../dbusmenu.js';
import {assert, assertEqual, labels, newSessionConnection, nextSignal, sleep, until} from './helpers.js';

const XML = `<node><interface name="com.canonical.dbusmenu">
  <method name="GetLayout"><arg type="i" direction="in"/><arg type="i" direction="in"/>
    <arg type="as" direction="in"/><arg type="u" direction="out"/>
    <arg type="(ia{sv}av)" direction="out"/></method>
  <method name="Event"><arg type="i" direction="in"/><arg type="s" direction="in"/>
    <arg type="v" direction="in"/><arg type="u" direction="in"/></method>
  <method name="AboutToShow"><arg type="i" direction="in"/><arg type="b" direction="out"/></method>
  <signal name="LayoutUpdated"><arg type="u"/><arg type="i"/></signal>
  <signal name="ItemsPropertiesUpdated"><arg type="a(ia{sv})"/><arg type="a(ias)"/></signal>
</interface></node>`;

const PATH = '/org/banana/test/Menu';

// A fake app: a com.canonical.dbusmenu object on its own connection.
class FakeMenu {
    constructor() {
        this.connection = newSessionConnection();
        this.revision = 1;
        this.events = [];
        this.aboutToShow = [];
        this.nodes = {
            0: {props: {}, children: [1, 2, 9]},
            1: {props: {'label': 'File', 'children-display': 'submenu'}, children: [3, 4, 5]},
            2: {props: {'label': '_Edit', 'children-display': 'submenu'}, children: []},
            3: {props: {'label': '_New', 'shortcut': [['Control', 'n']], 'icon-name': 'document-new'}, children: []},
            4: {props: {'type': 'separator'}, children: []},
            5: {props: {'label': 'Quit'}, children: []},
            9: {props: {'label': 'Hidden', 'visible': false}, children: []},
        };
        this.exported = Gio.DBusExportedObject.wrapJSObject(XML, this);
        this.exported.export(this.connection, PATH);
    }

    get name() {
        return this.connection.get_unique_name();
    }

    _props(props) {
        const out = {};
        for (const [k, v] of Object.entries(props)) {
            if (typeof v === 'string')
                out[k] = new GLib.Variant('s', v);
            else if (typeof v === 'boolean')
                out[k] = new GLib.Variant('b', v);
            else if (typeof v === 'number')
                out[k] = new GLib.Variant('i', v);
            else if (v instanceof Uint8Array)
                out[k] = new GLib.Variant('ay', v);
            else
                out[k] = new GLib.Variant('aas', v);
        }
        return out;
    }

    _layout(id, depth) {
        const node = this.nodes[id];
        const children = depth === 0 ? [] : node.children.map(c =>
            new GLib.Variant('(ia{sv}av)', this._layout(c, depth - 1)));
        return [id, this._props(node.props), children];
    }

    _getLayout(parent, depth) {
        return [this.revision, this._layout(parent, depth < 0 ? 100 : depth)];
    }

    // With `delayRoot`, answers root requests late with the layout from call time.
    GetLayoutAsync([parent, depth], invocation) {
        const reply = new GLib.Variant('(u(ia{sv}av))', this._getLayout(parent, depth));
        const delay = this.delayRoot && parent === 0 ? 300 : 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            invocation.return_value(reply);
            return GLib.SOURCE_REMOVE;
        });
    }

    Event(id, type, data, time) {
        this.events.push([id, type, data.deepUnpack(), time]);
    }

    AboutToShow(id) {
        this.aboutToShow.push(id);
        if (id === 2 && this.nodes[2].children.length === 0) {
            this.nodes[6] = {props: {'label': 'Undo', 'enabled': false}, children: []};
            this.nodes[7] = {props: {'label': 'Word Wrap', 'toggle-type': 'checkmark', 'toggle-state': 1}, children: []};
            this.nodes[2].children = [6, 7];
            this.revision++;
            return true;
        }
        return false;
    }

    layoutUpdated(parent) {
        this.revision++;
        this.exported.emit_signal('LayoutUpdated', new GLib.Variant('(ui)', [this.revision, parent]));
    }

    propertiesUpdated(id, props, removed = []) {
        Object.assign(this.nodes[id].props, props);
        removed.forEach(r => delete this.nodes[id].props[r]);
        this.exported.emit_signal('ItemsPropertiesUpdated', new GLib.Variant('(a(ia{sv})a(ias))',
            [[[id, this._props(props)]], removed.length ? [[id, removed]] : []]));
    }

    destroy() {
        this.exported.unexport();
        this.connection.close_sync(null);
    }
}

export const tests = {
    async readsLayout() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            assertEqual(labels(source.getRoot()), [{File: ['_New', '---', 'Quit']}, {_Edit: []}]);
            const newItem = source.getRoot()[0].children[0];
            assertEqual(newItem.accel, 'Ctrl+N');
            assert(newItem.icon instanceof Gio.ThemedIcon, 'themed icon');
            assertEqual(source.getRoot()[2].visible, false, 'hidden item');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async activateAndAboutToShow() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            source.activate(source.getRoot()[0].children[2]);
            await until(() => app.events.length === 1, 2000, 'Event');
            assertEqual(app.events[0].slice(0, 3), [5, 'clicked', 0]);

            let changed = 0;
            source.connect('changed', () => changed++);
            const edit = source.getRoot()[1];
            const result = await source.aboutToShow(edit);
            assertEqual(result, true, 'aboutToShow result');
            assertEqual(labels(edit.children), ['Undo', 'Word Wrap']);
            assertEqual(edit.children[0].enabled, false);
            assertEqual([edit.children[1].toggle, edit.children[1].toggled], ['checkbox', true]);
            assertEqual(await source.aboutToShow(source.getRoot()[0]), false, 'no update');
            assert(app.events.some(e => e[0] === 2 && e[1] === 'opened'), 'opened event');
            source.aboutToHide(edit);
            await until(() => app.events.some(e => e[0] === 2 && e[1] === 'closed'), 2000, 'closed event');
            await sleep(150);
            assertEqual(changed, 0, 'aboutToShow alone emits no changed');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async layoutAndPropertyUpdates() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            app.nodes[1].props.label = 'Fichier';
            app.nodes[1].children = [5];
            app.layoutUpdated(1);
            await nextSignal(source, 'changed');
            assertEqual(labels(source.getRoot()), [{Fichier: ['Quit']}, {_Edit: []}]);

            app.propertiesUpdated(5, {enabled: false, 'icon-data': new Uint8Array([1, 2, 3])});
            await nextSignal(source, 'changed');
            const quit = source.getRoot()[0].children[0];
            assertEqual(quit.enabled, false);
            assert(quit.icon instanceof Gio.BytesIcon, 'bytes icon');

            app.propertiesUpdated(5, {}, ['enabled']);
            await nextSignal(source, 'changed');
            assertEqual(source.getRoot()[0].children[0].enabled, true, 'removed property');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async staleLayoutRepliesAreDropped() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            app.delayRoot = true;
            app.layoutUpdated(0); // slow root fetch with the old File label
            await sleep(100);
            app.nodes[1].props.label = 'Newer';
            app.layoutUpdated(1); // fast subtree fetch with the new label
            await until(() => source.getRoot()[0]?.label === 'Newer', 2000, 'subtree update');
            await sleep(500);
            assertEqual(source.getRoot()[0].label, 'Newer', 'old root reply ignored');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    // Firefox renumbers every item on updates: a stale item still reaches
    // the item at its label path, also before our layout caught up.
    async staleIdsResolveByLabelPath() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            const file = source.getRoot()[0];
            const quit = file.children[2];
            app.nodes[0].children = [11, 2, 9];
            app.nodes[11] = {...app.nodes[1], children: [3, 4, 15]};
            app.nodes[15] = app.nodes[5];
            delete app.nodes[1];
            delete app.nodes[5];
            app.layoutUpdated(0);
            await sleep(15); // signal in, layout not fetched yet
            source.activate(quit);
            await until(() => app.events.some(e => e[1] === 'clicked'), 2000, 'clicked');
            assertEqual(app.events.find(e => e[1] === 'clicked')[0], 15, 'current id');
            await source.aboutToShow(file);
            source.aboutToHide(file);
            await until(() => app.events.some(e => e[1] === 'closed'), 2000, 'closed');
            assertEqual(app.events.find(e => e[1] === 'closed')[0], 11, 'closed current id');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async badArgumentsAndVanishedApp() {
        const bad = new DBusMenuSource('not a name', 'nope');
        assertEqual(bad.getRoot(), []);
        assertEqual(await bad.aboutToShow({id: '1'}), false);
        bad.destroy();

        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        await nextSignal(source, 'changed');
        const edit = source.getRoot()[1];
        app.destroy();
        assertEqual(await source.aboutToShow(edit), false, 'vanished app');
        source.activate(edit);
        source.destroy();
        source.destroy();
    },
};
