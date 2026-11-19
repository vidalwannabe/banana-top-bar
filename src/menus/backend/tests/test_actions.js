import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {ActionsMenuSource} from '../actions.js';
import {parseMenus, pickPrimaryMenu} from '../uifile.js';
import {assertEqual, labels, newSessionConnection, until} from './helpers.js';

const UI = `<interface domain="demo"><menu id="tab_menu"><section><item>
<attribute name="label">Close</attribute><attribute name="action">win.close</attribute></item></section></menu>
<menu id="primary_menu"><section><item><attribute name="label" translatable="yes">New _Tab</attribute>
<attribute name="action">win.new-tab</attribute></item></section><submenu><attribute name="label">More</attribute>
<item><attribute name="label">A &amp; B</attribute><attribute name="action">app.ab</attribute></item></submenu>
<!-- <item>x</item> --><section><item><attribute name="label">_About</attribute>
<attribute name="action">app.about</attribute></item></section></menu></interface>`;

export const tests = {
    parsesBuilderMenus() {
        const {domain, menus} = parseMenus(UI);
        assertEqual(domain, 'demo');
        assertEqual(menus.map(m => m.id), ['tab_menu', 'primary_menu']);
        const primary = pickPrimaryMenu(menus);
        assertEqual(primary.id, 'primary_menu');
        assertEqual(primary.items[0].section[0].label, 'New _Tab');
        assertEqual(primary.items[1].children[0].label, 'A & B');
        assertEqual(primary.items[2].section[0].action, 'app.about');
    },

    async standardActionsOnly() {
        const conn = newSessionConnection();
        const app = new Gio.SimpleActionGroup();
        const win = new Gio.SimpleActionGroup();
        const ran = [];
        for (const [group, name] of [[app, 'about'], [app, 'preferences'], [win, 'show-help-overlay'], [app, 'quit']]) {
            const a = new Gio.SimpleAction({name});
            a.connect('activate', () => ran.push(name));
            group.add_action(a);
        }
        // Needs a parameter: skipped.
        win.add_action(new Gio.SimpleAction({name: 'help', parameter_type: new GLib.VariantType('s')}));
        const ids = [conn.export_action_group('/t/app', app), conn.export_action_group('/t/win', win)];
        const source = new ActionsMenuSource({busName: conn.get_unique_name(),
            applicationPath: '/t/app', windowPath: '/t/win'});
        try {
            await until(() => (source.getRoot()[0]?.children ?? []).length === 3, 3000, 'actions loaded');
            assertEqual(labels((source.getRoot()[0]?.children ?? [])), ['Preferences…', 'Keyboard Shortcuts', 'About']);
            source.activate((source.getRoot()[0]?.children ?? [])[2]);
            await until(() => ran.includes('about'), 3000, 'about ran');
        } finally {
            source.destroy();
            ids.forEach(id => conn.unexport_action_group(id));
            conn.close_sync(null);
        }
        const bad = new ActionsMenuSource({busName: '', applicationPath: 'x'});
        assertEqual(bad.getRoot(), []);
        bad.destroy();
    },
};
