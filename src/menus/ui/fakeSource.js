// A MenuSource with a fixed File/Edit/View/Help tree, for testing the menu UI
// without the backend. Used only when the environment variable
// BANANA_FAKE_MENUS=1 is set in GNOME Shell's environment.
import Gio from 'gi://Gio';
import {MenuSource} from '../model.js';
import {makeLogger} from '../../shared/log.js';

const log = makeLogger('menu-ui:fake');

let nextId = 0;

function item(label, extra = {}) {
    return {
        id: extra.id ?? `fake-${nextId++}`,
        type: 'normal',
        label,
        enabled: true,
        visible: true,
        toggle: null,
        toggled: false,
        icon: extra.iconName ? new Gio.ThemedIcon({name: extra.iconName}) : null,
        accel: null,
        children: [],
        ...extra,
    };
}

const submenu = (label, children, extra = {}) => item(label, {type: 'submenu', children, ...extra});
const separator = () => item('', {type: 'separator'});
const radio = (label, group, toggled = false) => item(label, {toggle: 'radio', toggled, group});
const check = (label, toggled = false, extra = {}) => item(label, {toggle: 'checkbox', toggled, ...extra});

export class FakeMenuSource extends MenuSource {
    constructor() {
        super();
        this._recentLoaded = false;
        this._recent = submenu('Open _Recent', []);
        this._root = [
            submenu('_File', [
                item('_New', {accel: 'Ctrl+N', iconName: 'document-new-symbolic'}),
                item('_Open…', {accel: 'Ctrl+O', iconName: 'document-open-symbolic'}),
                this._recent,
                separator(),
                item('_Save', {accel: 'Ctrl+S', iconName: 'document-save-symbolic'}),
                item('Save _As…', {accel: 'Shift+Ctrl+S'}),
                submenu('_Export', [
                    item('As _PDF…'),
                    item('As P_NG…'),
                    submenu('_Advanced', [
                        radio('_Low Quality', 'quality'),
                        radio('_High Quality', 'quality', true),
                        separator(),
                        check('Include _Metadata', true),
                    ]),
                ]),
                separator(),
                item('_Print…', {accel: 'Ctrl+P', enabled: false}),
                item('Hidden Item', {visible: false}),
                separator(),
                separator(),
                item('_Close Window', {accel: 'Ctrl+W'}),
            ]),
            submenu('_Edit', [
                item('_Undo', {accel: 'Ctrl+Z', iconName: 'edit-undo-symbolic'}),
                item('_Redo', {accel: 'Shift+Ctrl+Z', enabled: false}),
                separator(),
                item('Cu_t', {accel: 'Ctrl+X'}),
                item('_Copy', {accel: 'Ctrl+C'}),
                item('_Paste', {accel: 'Ctrl+V'}),
                separator(),
                item('_Find…', {accel: 'Ctrl+F'}),
                item('Find and _Replace…', {accel: 'Ctrl+H'}),
                item('Use__Underscores'),
                separator(),
                item('_Preferences', {id: 'app.preferences', accel: 'Ctrl+,'}),
            ]),
            submenu('_View', [
                check('_Toolbar', true),
                check('_Status Bar'),
                separator(),
                radio('_Small', 'size'),
                radio('_Medium', 'size', true),
                radio('_Large', 'size'),
                separator(),
                submenu('_Zoom', [
                    item('Zoom _In', {accel: 'Ctrl++'}),
                    item('Zoom _Out', {accel: 'Ctrl+-'}),
                    item('_Reset Zoom', {accel: 'Ctrl+0'}),
                ]),
            ]),
            submenu('Disabled Menu', [item('Nothing')], {enabled: false}),
            submenu('_Help', [
                item('_Contents', {accel: 'F1', iconName: 'help-browser-symbolic'}),
                item('_Keyboard Shortcuts', {accel: 'Ctrl+?'}),
                separator(),
                item('_About Fake App', {id: 'app.about'}),
            ]),
        ];
    }

    getRoot() {
        return this._root;
    }

    activate(target) {
        log.log(`activate "${target.label}" (${target.id})`);
        if (target.toggle === 'checkbox') {
            target.toggled = !target.toggled;
            this.emit('changed');
        } else if (target.toggle === 'radio') {
            const walk = items => {
                for (const i of items) {
                    if (i.toggle === 'radio' && i.group === target.group)
                        i.toggled = i === target;
                    walk(i.children ?? []);
                }
            };
            walk(this._root);
            this.emit('changed');
        }
    }

    async aboutToShow(target) {
        if (target !== this._recent || this._recentLoaded)
            return false;
        // Answer asynchronously, like a D-Bus app (no timer to clean up).
        await null;
        this._recentLoaded = true;
        this._recent.children = [
            item('notes.txt'),
            item('todo.md'),
            item('report.pdf'),
        ];
        return true;
    }

    destroy() {
        this._root = [];
    }
}
