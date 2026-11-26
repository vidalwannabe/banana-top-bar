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
        if (!this.nodes[id]) // like libdbusmenu-glib
            throw new Error(`The ID supplied ${id} does not refer to a menu item we have`);
        this.events.push([id, type, data.deepUnpack(), time]);
        this.onEvent?.(id, type);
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

    async middleClickGetsLabelPath() {
        const app = new FakeMenu();
        const calls = [];
        let handled = true;
        const source = new DBusMenuSource(app.name, PATH, {
            middleClick: async (top, segments) => {
                calls.push([top, segments]);
                return handled;
            },
        });
        try {
            await nextSignal(source, 'changed');
            const quit = source.getRoot()[0].children[2];
            source.activateMiddle(quit);
            await until(() => calls.length === 1, 2000, 'middleClick');
            assertEqual(calls[0], [0, [{label: 'File', n: 0}, {label: 'Quit', n: 0}]]);
            await sleep(150);
            assertEqual(app.events.length, 0, 'handled: no click sent');
            handled = false;
            source.activateMiddle(quit);
            await until(() => app.events.length === 1, 2000, 'fallback click');
            assertEqual(app.events[0].slice(0, 2), [5, 'clicked']);
        } finally {
            source.destroy();
            app.destroy();
        }
        // Without the hook, a middle click is a normal click.
        const plainApp = new FakeMenu();
        const plain = new DBusMenuSource(plainApp.name, PATH);
        try {
            await nextSignal(plain, 'changed');
            plain.activateMiddle(plain.getRoot()[0].children[2]);
            await until(() => plainApp.events.length === 1, 2000, 'plain click');
        } finally {
            plain.destroy();
            plainApp.destroy();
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

    // Like Firefox: menus fill on 'opened' only, item by item. warm opens
    // them once ahead (and the submenus that are still empty), then closes them.
    async warmUpFillsLazyMenus() {
        const app = new FakeMenu();
        app.AboutToShow = id => {
            app.aboutToShow.push(id);
            return false;
        };
        app.onEvent = (id, type) => {
            if (type !== 'opened')
                return;
            if (id === 2 && !app.nodes[2].children.length) {
                app.nodes[6] = {props: {'label': 'Undo'}, children: []};
                app.nodes[2].children = [6];
                app.layoutUpdated(2);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                    app.nodes[8] = {props: {'label': 'Recent', 'children-display': 'submenu'}, children: [20]};
                    app.nodes[20] = {props: {}, children: []}; // Firefox's placeholder
                    app.nodes[2].children = [6, 8];
                    app.layoutUpdated(2);
                    return GLib.SOURCE_REMOVE;
                });
            } else if (id === 8 && app.nodes[8].children.length === 1) {
                app.nodes[21] = {props: {'label': 'notes.txt'}, children: []};
                app.nodes[8].children = [20, 21];
                app.layoutUpdated(8);
            }
        };
        const source = new DBusMenuSource(app.name, PATH, {warm: true});
        try {
            await nextSignal(source, 'changed');
            const file = source.getRoot()[0];
            await source.aboutToShow(file); // the user has File open: not the warm-up's
            await until(() => app.events.filter(e => e[1] === 'closed').length === 2, 4000, 'warm-up');
            await sleep(200);
            assertEqual(labels(source.getRoot()),
                [{File: ['_New', '---', 'Quit']}, {_Edit: ['Undo', {Recent: ['notes.txt']}]}]);
            const sent = app.events.map(e => `${e[1]} ${e[0]}`);
            assertEqual(sent, ['opened 1', 'opened 2', 'opened 8', 'closed 8', 'closed 2'], 'events');
            source.aboutToHide(file);
            await until(() => app.events.some(e => e[0] === 1 && e[1] === 'closed'), 2000, 'user close');

            // A folder added later (Firefox: Mobile Bookmarks) is filled too;
            // until then the UI may wait for it.
            app.onEvent = (id, type) => {
                if (id === 30 && type === 'opened' && app.nodes[30].children[0] === 31) {
                    app.nodes[32] = {props: {'label': 'phone.txt'}, children: []};
                    app.nodes[30].children = [32];
                    app.layoutUpdated(30);
                }
            };
            app.nodes[30] = {props: {'label': 'Mobile', 'children-display': 'submenu'}, children: [31]};
            app.nodes[31] = {props: {}, children: []};
            app.nodes[2].children = [6, 8, 30];
            app.layoutUpdated(2);
            await until(() => source.getRoot()[1].children.length === 3, 2000, 'new folder');
            const mobile = () => source.getRoot()[1].children[2];
            assertEqual(source.mayFill(mobile()), true, 'may fill before the warm-up');
            await until(() => mobile().children.length === 1, 4000, 'late warm-up');
            assertEqual(labels([mobile()]), [{Mobile: ['phone.txt']}]);
            assertEqual(source.mayFill(mobile()), false, 'filled');
            assertEqual(app.events.filter(e => e[1] === 'opened').map(e => e[0]).slice(-2), [2, 30],
                'reopens only the path to it');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    // Firefox renumbers before its LayoutUpdated arrives: the refused id is
    // sent again from a fresh layout.
    async eventRetriesAfterSilentRenumber() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH);
        try {
            await nextSignal(source, 'changed');
            const file = source.getRoot()[0];
            app.nodes[0].children = [11, 2, 9];
            app.nodes[11] = app.nodes[1];
            delete app.nodes[1];
            app.revision++; // no LayoutUpdated
            await source.aboutToShow(file);
            await until(() => app.events.some(e => e[1] === 'opened'), 2000, 'opened');
            assertEqual(app.events.map(e => `${e[1]} ${e[0]}`), ['opened 11']);
            source.aboutToHide(file);
            await until(() => app.events.some(e => e[1] === 'closed'), 2000, 'closed');
            assertEqual(app.events.at(-1).slice(0, 2), [11, 'closed']);
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async warmUpStopsOnDestroy() {
        const app = new FakeMenu();
        const source = new DBusMenuSource(app.name, PATH, {warm: true});
        await nextSignal(source, 'changed');
        source.destroy();
        await sleep(1800);
        assertEqual(app.events, [], 'no events after destroy');
        app.destroy();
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
