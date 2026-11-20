/** @file Bar group: transparency, window color, monitors and auto-hide. */
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {enumRow, group, spinRow, switchRow} from './rows.js';

export function barGroups(ctx) {
    const g = group(ctx, _('Bar'));
    g.add(switchRow(ctx, 'transparent-bar', _('Transparent Bar')));
    g.add(switchRow(ctx, 'window-color-bar', _('Maximized Window Color')));
    g.add(switchRow(ctx, 'bar-on-all-monitors', _('Bar on All Monitors')));
    g.add(switchRow(ctx, 'dim-inactive-monitor', _('Dim Inactive Bars')));

    g.add(enumRow(ctx, 'autohide-mode', _('Hide the Bar'), '', [
            ['never', _('Never')],
            ['fullscreen', _('In Full Screen')],
            ['desktop', _('On the Desktop')],
            ['always', _('Always')],
        ]));
    const delays = [
        spinRow(ctx, 'reveal-delay', _('Reveal Delay'), _('Milliseconds'), {step: 50}),
        spinRow(ctx, 'hide-delay', _('Hide Delay'), _('Milliseconds'), {step: 50}),
    ];
    for (const row of delays) {
        ctx.sensitiveWhen(row, 'autohide-mode', s => s.get_string('autohide-mode') !== 'never');
        g.add(row);
    }
    return [g];
}
