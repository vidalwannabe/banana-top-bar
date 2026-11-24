import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {GtkMenuSource, isMenuEmpty, watchMenu} from '../gtkmenu.js';
import {assert, assertEqual, labels, newSessionConnection, nextSignal, sleep, until} from './helpers.js';

const APP_PATH = '/org/banana/test/GtkApp';
const WIN_PATH = '/org/banana/test/GtkApp/window/1';
const MENUBAR_PATH = '/org/banana/test/GtkApp/menus/menubar';
const APPMENU_PATH = '/org/banana/test/GtkApp/menus/appmenu';

function item(label, action, extra = {}) {
    const i = Gio.MenuItem.new(label, action);
    for (const [k, v] of Object.entries(extra))
        i.set_attribute_value(k, v);
    return i;
}

// A fake GTK app: menus and actions exported from its own connection.
class FakeGtkApp {
    constructor() {
        this.connection = newSessionConnection();
        this.activated = [];

        this.app = new Gio.SimpleActionGroup();
        for (const name of ['new', 'open', 'quit', 'deep', 'about']) {
            const a = new Gio.SimpleAction({name});
            a.connect('activate', () => this.activated.push(name));
            this.app.add_action(a);
        }
        this.app.add_action(new Gio.SimpleAction({name: 'disabled', enabled: false}));
        this.win = new Gio.SimpleActionGroup();
        this.win.add_action(Gio.SimpleAction.new_stateful('dark', null, new GLib.Variant('b', false)));
        this.win.add_action(Gio.SimpleAction.new_stateful('size', new GLib.VariantType('s'),
            new GLib.Variant('s', 'small')));
        this.win.lookup_action('size').connect('activate', (a, p) => a.set_state(p));

        const deep = new Gio.Menu();
        deep.append('Deep Item', 'app.deep');
        const recent = new Gio.Menu();
        recent.append('Recent One', 'app.open');
        recent.append_submenu('More', deep);

        const file1 = new Gio.Menu();
        file1.append_item(item('_New', 'app.new', {accel: new GLib.Variant('s', '<Primary>n')}));
        file1.append('_Open', 'app.open');
        const file2 = new Gio.Menu();
        file2.append_submenu('Recent', recent);
        file2.append('_Quit', 'app.quit');
        this.file = new Gio.Menu();
        this.file.append_section(null, file1);
        this.file.append_section(null, file2);

        const view = new Gio.Menu();
        view.append('Dark Mode', 'win.dark');
        view.append_item(item('Small', 'win.size', {target: new GLib.Variant('s', 'small')}));
        view.append_item(item('Large', 'win.size', {target: new GLib.Variant('s', 'large')}));
        view.append_item(item('Missing', 'app.missing', {'hidden-when': new GLib.Variant('s', 'action-missing')}));
        view.append_item(item('Gone When Disabled', 'app.disabled',
            {'hidden-when': new GLib.Variant('s', 'action-disabled')}));
        view.append('Disabled', 'app.disabled');

        this.menubar = new Gio.Menu();
        this.menubar.append_submenu('_File', this.file);
        this.menubar.append_submenu('_View', view);
        const help = new Gio.Menu();
        help.append('About', 'app.about');
        const helpSection = new Gio.Menu();
        helpSection.append_submenu('_Help', help);
        this.menubar.append_section('Not In The Bar', helpSection);

        this.appMenu = new Gio.Menu();
        this.appMenu.append('About', 'app.about');

        this.ids = [
            ['action', this.connection.export_action_group(APP_PATH, this.app)],
            ['action', this.connection.export_action_group(WIN_PATH, this.win)],
            ['menu', this.connection.export_menu_model(MENUBAR_PATH, this.menubar)],
            ['menu', this.connection.export_menu_model(APPMENU_PATH, this.appMenu)],
        ];
    }

    source() {
        return new GtkMenuSource({
            busName: this.connection.get_unique_name(),
            menubarPath: MENUBAR_PATH,
            appMenuPath: APPMENU_PATH,
            applicationPath: APP_PATH,
            windowPath: WIN_PATH,
        });
    }

    destroy() {
        for (const [kind, id] of this.ids) {
            if (kind === 'menu')
                this.connection.unexport_menu_model(id);
            else
                this.connection.unexport_action_group(id);
        }
        this.connection.close_sync(null);
    }
}

async function loaded(source) {
    await until(() => source.getRoot().length === 3 &&
        source.getRoot()[1].children.length > 0 &&
        source.getRoot()[0].children[0].enabled, 3000, 'menus and actions');
}

export const tests = {
    async readsMenusAndActions() {
        const app = new FakeGtkApp();
        const source = app.source();
        try {
            await loaded(source);
            await sleep(100);
            const [file, view] = source.getRoot();
            assertEqual(source.getRoot().map(i => i.label), ['_File', '_View', '_Help'],
                'no separators or section headers in the bar');
            assertEqual(labels([file]), [{_File: ['_New', '_Open', '---', {Recent: ['Recent One', {More: []}]}, '_Quit']}]);
            assertEqual(file.children[0].accel, 'Ctrl+N');
            assertEqual(labels(view.children), ['Dark Mode', 'Small', 'Large', 'Disabled']);
            const [dark, small, large] = view.children;
            assertEqual([dark.toggle, dark.toggled], ['checkbox', false]);
            assertEqual([small.toggle, small.toggled, large.toggle, large.toggled], ['radio', true, 'radio', false]);
            assertEqual(view.children.at(-1).enabled, false, 'disabled action');
            assertEqual(labels(source.getAppMenu()), ['About']);
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async activatesAndFollowsState() {
        const app = new FakeGtkApp();
        const source = app.source();
        try {
            await loaded(source);
            source.activate(source.getRoot()[0].children.find(i => i.label === '_Quit'));
            await until(() => app.activated.includes('quit'), 2000, 'quit activated');

            let view = source.getRoot()[1];
            source.activate(view.children[0]); // Dark Mode: toggles the boolean state
            source.activate(view.children[2]); // Large
            await until(() => {
                view = source.getRoot()[1];
                return view.children[0].toggled && view.children[2].toggled;
            }, 2000, 'state changes');
            assertEqual(view.children[1].toggled, false, 'Small off');
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async lazySubmenuAndUpdates() {
        const app = new FakeGtkApp();
        const source = app.source();
        try {
            await loaded(source);
            await sleep(100);
            const more = source.getRoot()[0].children.find(i => i.label === 'Recent').children[1];
            assertEqual([more.type, more.children.length], ['submenu', 0]);
            let changed = 0;
            const id = source.connect('changed', () => changed++);
            assertEqual(await source.aboutToShow(more), true, 'aboutToShow loads');
            assertEqual(labels(more.children), ['Deep Item']);
            await sleep(150);
            assertEqual(changed, 0, 'no changed for aboutToShow alone');
            source.disconnect(id);
            assertEqual(await source.aboutToShow(more), false, 'already loaded');

            app.file.append('Added Later', 'app.open');
            await nextSignal(source, 'changed');
            assertEqual(source.getRoot()[0].children.at(-1).label, 'Added Later');

            app.app.lookup_action('quit').set_enabled(false);
            await nextSignal(source, 'changed');
            assertEqual(source.getRoot()[0].children.find(i => i.label === '_Quit').enabled, false);
        } finally {
            source.destroy();
            app.destroy();
        }
    },

    async vanishedAppAndBadArguments() {
        const bad = new GtkMenuSource({busName: '', menubarPath: 'x'});
        assertEqual(bad.getRoot(), []);
        assertEqual(await bad.aboutToShow({id: 'm.0'}), false);
        bad.destroy();

        const app = new FakeGtkApp();
        const source = app.source();
        await loaded(source);
        const file = source.getRoot()[0];
        app.destroy();
        source.activate(file.children[0]);
        const more = file.children.find(i => i.label === 'Recent').children[1];
        const pending = source.aboutToShow(more);
        source.destroy();
        assertEqual(await pending, false, 'destroy resolves pending aboutToShow');
        source.destroy();
        assert(source.getRoot().length === 0);
    },

    // GTK 3 exports an empty menu bar for hamburger-only apps: not a menu bar.
    async emptyMenuExports() {
        const connection = newSessionConnection();
        const bus = connection.get_unique_name();
        const empty = new Gio.Menu();
        const hollow = new Gio.Menu();
        hollow.append_section(null, new Gio.Menu());
        const filled = new Gio.Menu();
        const section = new Gio.Menu();
        section.append('Open', 'app.open');
        filled.append_section(null, section);
        const ids = [
            connection.export_menu_model('/t/empty', empty),
            connection.export_menu_model('/t/hollow', hollow),
            connection.export_menu_model('/t/filled', filled),
        ];
        try {
            const session = Gio.DBus.session;
            assertEqual(await isMenuEmpty(session, bus, '/t/empty'), true, 'no items');
            assertEqual(await isMenuEmpty(session, bus, '/t/hollow'), true, 'only empty sections');
            assertEqual(await isMenuEmpty(session, bus, '/t/filled'), false, 'an item in a section');
            assertEqual(await isMenuEmpty(session, bus, '/t/none'), null, 'no such export');
            assertEqual(await isMenuEmpty(session, '', '/t/empty'), null, 'bad name');
        } finally {
            ids.forEach(id => connection.unexport_menu_model(id));
            connection.close_sync(null);
        }
    },
    // Apps fill a menu bar after exporting it (LibreOffice once its document
    // loads): a watched empty menu reports the change.
    async watchedMenuFilledLater() {
        const connection = newSessionConnection();
        const bus = connection.get_unique_name();
        const menu = new Gio.Menu();
        const id = connection.export_menu_model('/t/late', menu);
        const session = Gio.DBus.session;
        let calls = 0;
        const stop = watchMenu(session, bus, '/t/late', () => calls++);
        try {
            assertEqual(await isMenuEmpty(session, bus, '/t/late'), true, 'empty at first');
            await until(() => calls === 1, 3000, 'the call once subscribed');
            const section = new Gio.Menu();
            section.append('Open', 'app.open');
            menu.append_section(null, section);
            await until(() => calls === 2, 3000, 'the call after the change');
            assertEqual(await isMenuEmpty(session, bus, '/t/late'), false, 'filled');
            stop();
            await sleep(100);
            menu.append('Close', 'app.close');
            await sleep(300);
            assertEqual(calls, 2, 'no call once stopped');
        } finally {
            stop();
            connection.unexport_menu_model(id);
            connection.close_sync(null);
        }
    },
};
