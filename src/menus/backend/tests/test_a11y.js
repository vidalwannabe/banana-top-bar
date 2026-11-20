import {ActionsMenuSource} from '../actions.js';
import {pickByLabel, sameLabel, hasState, State} from '../a11y.js';
import {parseMenus, parseWidgetMenus} from '../uifile.js';
import {pathForWindow} from '../probe.js';
import {assertEqual, labels, sleep, until} from './helpers.js';

// A fake AT-SPI runner: says the app runs GTK `gtk`, records the clicks.
function fakeA11y(gtk) {
    const runs = [];
    return {runs, available: () => Promise.resolve(gtk), run: (pid, t) => {
        runs.push(t);
        return Promise.resolve(true);
    }};
}

export const tests = {
    probePairing() {
        // Firefox: one path per window in creation order; never another window's path.
        const two = {service: ':1.5', paths: ['/m/0', '/m/1']};
        assertEqual([pathForWindow(two, ['a', 'b'], 'a'), pathForWindow(two, ['a', 'b'], 'b')], ['/m/0', '/m/1']);
        assertEqual([pathForWindow(two, ['a', 'b', 'c'], 'c'), pathForWindow(two, ['b'], 'b')], [null, null]);
        const one = {service: ':1.5', paths: ['/m/3']};
        assertEqual([pathForWindow(one, ['a', 'b'], 'a'), pathForWindow(one, ['a', 'b'], 'b'), pathForWindow(one, [], 'x')],
            ['/m/3', null, '/m/3']);
    },

    labels() {
        assertEqual([sameLabel('_Préférences…', 'preferences'), sameLabel('Open _With...', 'Open With'),
            sameLabel('', ''), sameLabel('Close', 'Close All')], [true, true, false, false]);
        const infos = [{name: 'File'}, {name: 'Edit'}, {name: 'Edit'}];
        assertEqual([pickByLabel(infos, '_File')?.name, pickByLabel(infos, '_Edit'), pickByLabel(infos, 'View')],
            ['File', null, null]);
        assertEqual([hasState([1 << State.SENSITIVE, 0], State.SENSITIVE), hasState([0, 1 << (State.HAS_POPUP - 32)], State.HAS_POPUP),
            hasState([0, 0], State.SHOWING)], [true, true, false]);
    },

    async gtk4Actions() {
        // Window-only GTK 4 actions with no shortcut run by name; targets and quit don't.
        const {menus} = parseMenus(`<interface><menu id="primary_menu"><section>
<item><attribute name="label">Open _With…</attribute><attribute name="action">win.open-with</attribute></item>
<item><attribute name="label">Mode</attribute><attribute name="action">win.mode</attribute><attribute name="target">a</attribute></item>
<item><attribute name="label">_Open</attribute><attribute name="action">win.open</attribute></item>
<item><attribute name="label">_About</attribute><attribute name="action">win.about</attribute></item>
<item><attribute name="label">Gone</attribute><attribute name="action">win.gone</attribute><attribute name="hidden-when">action-missing</attribute></item>
</section></menu></interface>`);
        const sent = [];
        const a11y = fakeA11y(4);
        const source = new ActionsMenuSource({pid: 4242, sendAccel: a => sent.push(a), a11y});
        source._menu = {domain: null, items: menus[0].items};
        source._menuDone = true;
        source._rebuild(false);
        assertEqual(labels(source.getRoot()[0].children), ['_Open']);
        await until(() => source._a11yGtk === 4, 2000, 'a11y check');
        const items = source.getRoot()[0].children;
        assertEqual(labels(items), ['Open _With…', '_Open', '_About']);
        items.forEach(i => source.activate(i));
        // Only the last click waits for the menu to close; one at a time.
        await sleep(250);
        assertEqual(sent, ['<Control>o']);
        assertEqual(a11y.runs, [{kind: 'action', action: 'win.about'}]);
        source.activate(items[0]);
        await sleep(250);
        assertEqual(a11y.runs.pop(), {kind: 'action', action: 'win.open-with'});
        source.destroy();
    },

    async gtk3Menubar() {
        // GTK 3 menu bar items without accels click through their label trail;
        // GTK 3 hamburger actions (not listed over AT-SPI) stay hidden.
        const menus = parseWidgetMenus(`<interface><object class="GtkMenuBar" id="bar">
<child><object class="GtkMenuItem"><property name="label">_Edit</property><child type="submenu"><object class="GtkMenu">
 <child><object class="GtkMenuItem"><property name="label">_Preferences</property></object></child>
 <child><object class="GtkMenuItem"><property name="label">_Recent</property><child type="submenu"><object class="GtkMenu">
  <child><object class="GtkMenuItem"><property name="label">Last One</property></object></child></object></child></object></child>
</object></child></object></child></object></interface>`);
        const a11y = fakeA11y(3);
        const source = new ActionsMenuSource({pid: 4243, sendAccel: () => {}, a11y});
        source._menu = {domain: null, items: null, menubars: [{items: menus[0].items, title: null}]};
        source._menuDone = true;
        source._rebuild(false);
        assertEqual(source.getRoot(), []);
        await until(() => source._a11yGtk === 3, 2000, 'a11y check');
        const root = source.getRoot();
        assertEqual(labels(root), [{'_Edit': ['_Preferences', {'_Recent': ['Last One']}]}]);
        source.activate(root[0].children[1].children[0]);
        await sleep(250);
        assertEqual(a11y.runs, [{kind: 'menubar', trail: ['_Edit', '_Recent'], label: 'Last One'}]);

        const {menus: ham} = parseMenus(`<interface><menu id="m"><item><attribute name="label">_About</attribute>
<attribute name="action">win.about</attribute></item></menu></interface>`);
        source._menu = {domain: null, items: ham[0].items, menubars: []};
        source._rebuild(false);
        assertEqual(source.getRoot(), []);
        source.destroy();
    },
};
