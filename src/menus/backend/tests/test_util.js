import {assertEqual} from './helpers.js';
import {gtkAccelToLabel, dbusmenuShortcutToLabel, tidySeparators, makeItem} from '../util.js';

export const tests = {
    gtkAccels() {
        assertEqual(gtkAccelToLabel('<Primary><Shift>s'), 'Ctrl+Shift+S');
        assertEqual(gtkAccelToLabel('<Control>q'), 'Ctrl+Q');
        assertEqual(gtkAccelToLabel('<Shift><Alt>Delete'), 'Alt+Shift+Delete');
        assertEqual(gtkAccelToLabel('F11'), 'F11');
        assertEqual(gtkAccelToLabel('<Primary>plus'), 'Ctrl++');
        assertEqual(gtkAccelToLabel('<Primary>Page_Down'), 'Ctrl+Page Down');
        assertEqual(gtkAccelToLabel(''), null);
        assertEqual(gtkAccelToLabel(null), null);
    },

    dbusmenuShortcuts() {
        assertEqual(dbusmenuShortcutToLabel([['Control', 'S']]), 'Ctrl+S');
        assertEqual(dbusmenuShortcutToLabel([['Shift', 'Control', 's']]), 'Ctrl+Shift+S');
        assertEqual(dbusmenuShortcutToLabel([['F5'], ['Control', 'r']]), 'F5');
        assertEqual(dbusmenuShortcutToLabel([]), null);
        assertEqual(dbusmenuShortcutToLabel('junk'), null);
    },

    separators() {
        const sep = id => makeItem({id, type: 'separator'});
        const it = (id, visible = true) => makeItem({id, label: id, visible});
        const ids = list => tidySeparators(list).map(i => i.id);
        assertEqual(ids([sep('s0'), it('a'), sep('s1'), sep('s2'), it('b'), sep('s3')]),
            ['a', 's2', 'b']);
        assertEqual(ids([it('a'), sep('s1'), it('h', false), it('b')]), ['a', 's1', 'h', 'b']);
        assertEqual(ids([it('a'), sep('s1'), it('h', false)]), ['a', 'h']);
    },
};
