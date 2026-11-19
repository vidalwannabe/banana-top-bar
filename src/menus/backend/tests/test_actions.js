import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {ActionsMenuSource} from '../actions.js';
import {assertEqual, labels, newSessionConnection, until} from './helpers.js';

export const tests = {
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
            await until(() => source.getAppMenu().length === 3, 3000, 'actions loaded');
            assertEqual(labels(source.getAppMenu()), ['Preferences…', 'Keyboard Shortcuts', 'About']);
            source.activate(source.getAppMenu()[2]);
            await until(() => ran.includes('about'), 3000, 'about ran');
        } finally {
            source.destroy();
            ids.forEach(id => conn.unexport_action_group(id));
            conn.close_sync(null);
        }
        const bad = new ActionsMenuSource({busName: '', applicationPath: 'x'});
        assertEqual(bad.getAppMenu(), []);
        bad.destroy();
    },
};
