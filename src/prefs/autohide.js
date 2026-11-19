/** @file Bar group: transparency, monitors and auto-hide. */
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {enumRow, group, spinRow, switchRow} from './rows.js';

export function barGroups(ctx) {
    const g = group(ctx, _('Bar'));
    g.add(switchRow(ctx, 'transparent-bar', _('Transparent Bar'),
        _('Show the wallpaper through the bar, with light or dark text and icons to match it')));
    g.add(switchRow(ctx, 'bar-on-all-monitors', _('Bar on All Monitors'),
        _('Show a bar with the app menus and the clock on every monitor, not only the primary one')));
    g.add(switchRow(ctx, 'dim-inactive-monitor', _('Dim Inactive Bars'),
        _('Dim the bar on monitors that do not have the focused window')));

    g.add(enumRow(ctx, 'autohide-mode', _('Hide the Bar'),
        _('A hidden bar appears when you move the pointer to the top edge of the screen'), [
            ['never', _('Never')],
            ['fullscreen', _('In Full Screen')],
            ['desktop', _('On the Desktop')],
            ['always', _('Always')],
        ]));
    const delays = [
        spinRow(ctx, 'reveal-delay', _('Reveal Delay'),
            _('Milliseconds the pointer rests at the top edge before the bar appears'), {step: 50}),
        spinRow(ctx, 'hide-delay', _('Hide Delay'),
            _('Milliseconds before the bar hides again after the pointer leaves'), {step: 50}),
    ];
    for (const row of delays) {
        ctx.sensitiveWhen(row, 'autohide-mode', s => s.get_string('autohide-mode') !== 'never');
        g.add(row);
    }
    return [g];
}
