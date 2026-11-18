// A small GTK 4 app with a menu bar (File, Edit, Help), to try the global
// menu. Run it with: gjs -m scripts/menu-test-app.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';
const logPath = GLib.getenv('MENUTEST_LOG');
const note = text => {
    print(text);
    if (!logPath)
        return;
    const f = Gio.File.new_for_path(logPath);
    const s = f.append_to(Gio.FileCreateFlags.NONE, null);
    s.write_all(`${text}\n`, null); s.close(null);
};
const app = new Gtk.Application({application_id: 'org.banana.MenuTest'});
app.connect('startup', () => {
    const add = (name, state = null) => {
        const a = state === null ? new Gio.SimpleAction({name})
            : new Gio.SimpleAction({name, state: new GLib.Variant('b', state)});
        a.connect('activate', () => {
            note(`activated ${name}`);
            if (state !== null) a.set_state(new GLib.Variant('b', !a.get_state().unpack()));
        });
        app.add_action(a);
    };
    add('new'); add('about'); add('grid', false); add('quit');
    const file = new Gio.Menu();
    file.append('_New', 'app.new');
    file.append('_Quit', 'app.quit');
    const edit = new Gio.Menu();
    edit.append('_Find…', 'win.find');
    const view = new Gio.Menu();
    view.append('Show _Grid', 'app.grid');
    edit.append_section(null, view);
    const help = new Gio.Menu();
    help.append('_About Menu Test', 'app.about');
    const bar = new Gio.Menu();
    bar.append_submenu('_File', file);
    bar.append_submenu('_Edit', edit);
    bar.append_submenu('_Help', help);
    app.set_menubar(bar);
    app.set_accels_for_action('app.new', ['<Control>n']);
});
app.connect('activate', () => {
    const win = new Gtk.ApplicationWindow({application: app, title: 'Menu test', show_menubar: true,
        default_width: 600, default_height: 400});
    const find = new Gio.SimpleAction({name: 'find'});
    find.connect('activate', () => note('activated find'));
    win.add_action(find);
    win.present();
});
// Only when run directly (scripts/check.sh imports every file).
if (System.programPath?.endsWith('menu-test-app.js'))
    app.run([]);
