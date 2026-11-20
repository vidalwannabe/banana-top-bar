import {ActionsMenuSource} from '../actions.js';
import {pickByLabel, sameLabel, hasState, State} from '../a11y.js';
import {parseMenus, parseWidgetMenus} from '../uifile.js';
import {pathForWindow} from '../probe.js';
import {A11yMenuSource} from '../a11ymenu.js';
import {A11yBus} from '../a11y.js';
import {assertEqual, labels, sleep, until} from './helpers.js';

// A fake AT-SPI runner: says the app runs GTK `gtk`, records the clicks.
function fakeA11y(gtk) {
    const runs = [];
    return {runs, available: () => Promise.resolve(gtk), run: (pid, t) => {
        runs.push(t);
        return Promise.resolve(true);
    }};
}

const file0 = source => source.getRoot()[0].children[3];

// A fake AT-SPI tree: [role, name, states bits, actions, children].
function fakeBus(tree) {
    const nodes = new Map();
    let n = 0;
    const add = ([role, name, states, actions, kids = []]) => {
        const node = {name: ':1.9', path: `/n/${n++}`};
        nodes.set(node.path, {role, name, states, actions, kids: kids.map(add)});
        return node;
    };
    const root = add(tree);
    const pressed = [];
    const bus = Object.create(A11yBus.prototype);
    Object.assign(bus, {
        pressed, root,
        children: async node => nodes.get(node.path).kids,
        info: async node => {
            const d = nodes.get(node.path);
            return d ? {node, name: d.name, role: d.role, states: [d.states, 0]} : null;
        },
        actions: async node => nodes.get(node.path).actions,
        doAction: async (node, i) => {
            pressed.push([nodes.get(node.path).name, nodes.get(node.path).actions[i]]);
            return true;
        },
    });
    return bus;
}

const ON = 1 << State.SENSITIVE;
const qtTree = [23, 'Kid3', ON, [], [[67, '', ON, [], [[34, '', ON, [], [
    [35, 'File', ON, ['ShowMenu'], [[41, '', ON, [], [
        [35, 'Open…', ON, ['Press']], [50, '', 0, []],
        [35, 'Open Recent', 0, ['ShowMenu'], [[41, '', ON, [], [[35, 'No Entries', 0, ['Press']]]]]],
        [8, 'Auto Save', ON | (1 << 4), ['Press']],
        [50, '', 0, []]]]]],
    [35, 'Help', ON, ['ShowMenu'], [[41, '', ON, [], []]]]]]]]]];

export const tests = {
    async qtMenubar() {
        // A Qt menu bar read while closed; empty menus (Firefox before opening) are dropped.
        const bus = fakeBus(qtTree);
        const source = new A11yMenuSource({bus, findWindow: async () => bus.root});
        await until(() => source.isReady(), 2000, 'load');
        assertEqual(labels(source.getRoot()), [{File: ['Open…', '---', {'Open Recent': ['No Entries']}, 'Auto Save']}]);
        assertEqual([file0(source).toggle, file0(source).toggled], ['checkbox', true]);
        const file = source.getRoot()[0];
        assertEqual(file.children.map(c => [c.type, c.enabled]),
            [['normal', true], ['separator', true], ['submenu', false], ['normal', true]]);
        source.activate(file.children[0]);
        await sleep(50);
        assertEqual(bus.pressed, [['Open…', 'Press']]);
        assertEqual(await source.aboutToShow(file), false);
        // Never ShowMenu: a submenu item is not pressed.
        source.activate(file.children[2]);
        await sleep(50);
        assertEqual(bus.pressed.length, 1);
        source.destroy();
    },

    probePairing() {
        // Firefox: one path per window in creation order; never another window's path.
        const two = {service: ':1.5', paths: ['/m/0', '/m/1']};
        assertEqual([pathForWindow(two, ['a', 'b'], 'a'), pathForWindow(two, ['a', 'b'], 'b')], ['/m/0', '/m/1']);
        assertEqual([pathForWindow(two, ['a', 'b', 'c'], 'c'), pathForWindow(two, ['b'], 'b')], [null, null]);
        // A lone Qt menu bar goes to the oldest window; a lone Firefox path only when counts agree.
        const qt = {service: ':1.5', paths: ['/MenuBar/3']};
        assertEqual([pathForWindow(qt, ['a', 'b'], 'a'), pathForWindow(qt, ['a', 'b'], 'b'), pathForWindow(qt, [], 'x')],
            ['/MenuBar/3', null, '/MenuBar/3']);
        assertEqual(pathForWindow({paths: ['/com/canonical/menu/0']}, ['a', 'b'], 'a'), null);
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
