import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {ActionsMenuSource} from '../actions.js';
import {parseMenus, pickPrimaryMenu, embedded, menuLabels, parseShortcuts, isAccel, parseWidgetMenus, findBytes, parseAccelCalls} from '../uifile.js';
import {assertEqual, labels, newSessionConnection, until} from './helpers.js';

const UI = `<interface domain="demo"><menu id="tab_menu"><section><item>
<attribute name="label">Close</attribute><attribute name="action">win.close</attribute></item></section></menu>
<menu id="primary_menu"><section><item><attribute name="label" translatable="yes">New _Tab</attribute>
<attribute name="action">win.new-tab</attribute></item></section><submenu><attribute name="label">More</attribute>
<item><attribute name="label">A &amp; B</attribute><attribute name="action">app.ab</attribute></item></submenu>
<!-- <item>x</item> --><section><item><attribute name="label">_About</attribute>
<attribute name="action">app.about</attribute></item></section></menu></interface>`;

export const tests = {
    singleQuotesAndTies() {
        // Disks writes id='app-menu'; System Monitor has a small and a big tab menu.
        const {menus} = parseMenus(`<interface domain='d'><menu id='small'><section><item>
<attribute name='label'>_About</attribute><attribute name="action">app.about</attribute></item></section></menu>
<menu id="big"><item><attribute name="label">Refresh</attribute><attribute name="action">win.refresh</attribute></item>
<item><attribute name="label">_About</attribute><attribute name="action">app.about</attribute></item></menu></interface>`);
        assertEqual(menus.map(m => m.id), ['small', 'big']);
        assertEqual(menus[0].items[0].section[0].label, '_About');
        assertEqual(pickPrimaryMenu(menus).id, 'big');
        assertEqual(menuLabels(menus[1].items).map(l => l.label), ['Refresh', '_About']);
    },

    shortcutsOnly() {
        // No GtkApplication: items run through their accel or a standard one; others hide.
        const {menus} = parseMenus(`<interface><menu id="primary_menu"><section>
<item><attribute name="label">Rename</attribute><attribute name="action">win.rename</attribute>
<attribute name="accel">&lt;Primary&gt;e</attribute></item>
<item><attribute name="label">Nothing</attribute><attribute name="action">win.nothing</attribute></item>
<item><attribute name="label">Prefs</attribute><attribute name="action">win.preferences</attribute></item>
<item><attribute name="label">Quit</attribute><attribute name="action">app.quit</attribute>
<attribute name="accel">&lt;Primary&gt;q</attribute></item></section></menu></interface>`);
        assertEqual(menus[0].items[0].section[0].accel, '<Primary>e');
        const sent = [];
        const source = new ActionsMenuSource({sendAccel: a => sent.push(a)});
        source._menu = {domain: null, items: menus[0].items};
        source._rebuild(false);
        const items = source.getRoot()[0].children;
        assertEqual(labels(items), ['Rename', 'Prefs']);
        source.activate(items[0]);
        source.activate(items[1]);
        assertEqual(sent, ['<Primary>e', '<Control>comma']);
        source.destroy();
    },

    shortcutSources() {
        // .ui shortcuts by action and by shortcuts-window title, and GSettings keys.
        const s = parseShortcuts(`<interface><object class="GtkShortcutController"><child>
<object class="GtkShortcut"><property name="trigger">&lt;ctrl&gt;&lt;shift&gt;o|F6</property>
<property name="action">action(win.tab-overview)</property></object></child></object>
<object class="GtkShortcutsShortcut"><property name="title" translatable="yes">Set as Background</property>
<property name="accelerator">&lt;Ctrl&gt;F8</property></object>
<object class="GtkShortcutsShortcut"><property name="title">Open Tab</property>
<property name="accelerator">&lt;alt&gt;0...8</property></object></interface>`);
        assertEqual(s.actions, {'win.tab-overview': '<ctrl><shift>o'});
        assertEqual(s.titles, {'set as background': '<Ctrl>F8'});
        assertEqual([isAccel('F11'), isAccel('<ctrl>comma'), isAccel('default'), isAccel('q')],
            [true, true, false, true]);

        const {menus} = parseMenus(`<interface><menu id="primary_menu">
<item><attribute name="label">New _Tab</attribute><attribute name="action">win.new-tab</attribute>
<attribute name="target" type="(ss)">('default','')</attribute></item>
<item><attribute name="label">Show Open Tabs</attribute><attribute name="action">win.tab-overview</attribute></item>
<item><attribute name="label">_Set as Background…</attribute><attribute name="action">win.set-background</attribute></item>
<item><attribute name="label">Radio A</attribute><attribute name="action">win.mode</attribute><attribute name="target">a</attribute></item>
<item><attribute name="label">Radio B</attribute><attribute name="action">win.mode</attribute><attribute name="target">b</attribute></item>
<item><attribute name="label">_About</attribute><attribute name="action">win.about</attribute></item>
</menu></interface>`);
        const sent = [];
        const source = new ActionsMenuSource({sendAccel: a => sent.push(a)});
        source._menu = {domain: null, items: menus[0].items, shortcuts: s,
            settingsAccels: {'new-tab': '<ctrl><shift>t', 'mode': '<ctrl>m'}};
        source._rebuild(false);
        const items = source.getRoot()[0].children;
        // Radios share one action: a shortcut can't pick a target, so they hide.
        assertEqual(labels(items), ['New _Tab', 'Show Open Tabs', '_Set as Background…']);
        items.forEach(i => source.activate(i));
        assertEqual(sent, ['<ctrl><shift>t', '<ctrl><shift>o', '<Ctrl>F8']);
        source.destroy();
    },

    accelsInCode() {
        // GJS / Python set_accels_for_action calls and lists of pairs; other files are ignored.
        const js = `this.set_accels_for_action('win.find', ['<Primary>f']);
this.set_accels_for_action("window.close", ["<Control>w", "<Control>q"]);
for (const [a, k] of [['app.new', ['<Ctrl>n']], ['win.bad', ['default']]]) app.set_accels_for_action(a, k);`;
        const py = `ACCELS = (("win.open", ("<Primary>o",)), ("app.quit", ["<Primary>q"]))
self.set_accels_for_action(*pair)`;
        assertEqual(parseAccelCalls(js).actions,
            {'win.find': '<Primary>f', 'window.close': '<Control>w', 'app.new': '<Ctrl>n'});
        assertEqual(parseAccelCalls(py).actions, {'win.open': '<Primary>o', 'app.quit': '<Primary>q'});
        assertEqual(parseAccelCalls(`x = ('win.open', ['<Primary>o'])`).actions, {});
        const builder = `self.create_action("preferences", self.on_prefs, ["<Ctrl>comma"])
self.create_action("about", self.on_about)
    def create_action(self, name, callback, shortcuts=None):
            app.set_accels_for_action(f"win.{name}", shortcuts)`;
        assertEqual(parseAccelCalls(builder).actions, {'win.preferences': '<Ctrl>comma'});
        assertEqual(parseShortcuts(`<object class="AdwShortcutsItem"><property name="title">Find</property>
<property name="accelerator">&lt;ctrl&gt;f</property><property name="action-name">win.find</property></object>`).actions,
        {'win.find': '<ctrl>f'});
    },

    widgetMenus() {
        // GTK 3 GtkMenuBar (virt-manager style) and a GtkModelButton popover.
        const xml = `<?xml version="1.0"?><interface><!-- x -->
<object class="GtkMenuBar" id="menubar1">
 <child><object class="GtkMenuItem" id="file"><property name="label" translatable="yes">_File</property>
  <child type="submenu"><object class="GtkMenu">
   <child><object class="GtkMenuItem"><property name="label">_New VM</property>
    <signal name="activate" handler="on_new"/></object></child>
   <child><object class="GtkSeparatorMenuItem"/></child>
   <child><object class="GtkMenuItem"><property name="label">_Close</property>
    <accelerator key="w" signal="activate" modifiers="GDK_CONTROL_MASK | GDK_SHIFT_MASK"/></object></child>
   <child><object class="GtkImageMenuItem"><property name="label">gtk-quit</property>
    <property name="use_stock">True</property></object></child>
  </object></child></object></child>
 <child><object class="GtkMenuItem"><property name="label">_Help</property>
  <property name="submenu">help_menu</property></object></child>
</object>
<object class="GtkMenu" id="help_menu"><child><object class="GtkMenuItem">
 <property name="label">_About</property><property name="action_name">app.about</property></object></child></object>
<object class="GtkPopoverMenu" id="main_popover"><child><object class="GtkBox">
 <child><object class="GtkModelButton"><property name="text" translatable="yes">_Preferences</property>
  <property name="action-name">app.preferences</property></object></child>
 <child><object class="GtkSeparator"/></child>
 <child><object class="GtkModelButton"><property name="text">About &amp; Help</property>
  <property name="action-name">app.about</property></object></child>
</object></child></object></interface>`;
        const menus = parseWidgetMenus(xml);
        assertEqual(menus.map(m => [m.id, !!m.menubar]), [['menubar1', true], ['main_popover', false]]);
        const [file, help] = menus[0].items;
        assertEqual(file.children.map(s => s.section.map(i => [i.label, i.accel])),
            [[['_New VM', null]], [['_Close', '<Control><Shift>w'], ['_Quit', '<Control>q']]]);
        assertEqual(help.children.map(i => i.action), ['app.about']);
        assertEqual(menus[1].items.map(s => s.section.map(i => i.label)), [['_Preferences'], ['About & Help']]);
        assertEqual(pickPrimaryMenu(menus.slice(1)).id, 'main_popover');
        assertEqual(findBytes(new TextEncoder().encode('xx<interface'), new TextEncoder().encode('<interface')), 2);

        // A menu bar shows as top-level menus; items without a way to run them hide.
        const sent = [];
        const source = new ActionsMenuSource({sendAccel: a => sent.push(a)});
        source._menu = {domain: null, items: null, shortcuts: {actions: {}, titles: {}},
            menubars: [{items: [], title: 'Other'}, {items: menus[0].items, title: 'Manager'}]};
        source._windowTitle = () => 'Virtual Machine Manager';
        source._rebuild(false);
        const root = source.getRoot();
        assertEqual(labels(root), [{'_File': ['_Close']}]);
        assertEqual(source.ownsSpecials, false);
        source.activate(root[0].children[0]);
        assertEqual(sent, ['<Control><Shift>w']);
        source.destroy();
    },

    embeddedTemplates() {
        // Rust apps keep templates as plain strings in .rodata, next to other data.
        const enc = new TextEncoder();
        const xml = '<interface><menu id="primary_menu"><item><attribute name="label">Ação</attribute>' +
            '<attribute name="action">app.about</attribute></item></menu></interface>';
        const data = new Uint8Array([0xff, 0, ...enc.encode('<interface><object/></interface>'), 1, 2,
            ...enc.encode(xml), 0xfe]);
        const found = embedded(data);
        assertEqual(found.length, 1);
        assertEqual(found[0].xml, xml);
        assertEqual(parseMenus(found[0].xml).menus[0].items[0].label, 'Ação');
    },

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
