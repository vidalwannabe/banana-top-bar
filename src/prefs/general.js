/** @file General page: one switch per module. */
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {group, page, switchRow} from './rows.js';

export function generalPage(ctx) {
    const p = page(_('General'), 'preferences-system-symbolic');

    const modules = group(ctx, _('Modules'),
        _('Turn off a module to give that part of the bar back to GNOME. Its settings on the other pages stay saved.'));
    const rows = [
        ['enable-appearance', _('Adaptive Appearance'),
            _('Transparent, translucent or opaque bar, text color that follows the wallpaper, and tinting with the focused app')],
        ['enable-autohide', _('Auto-Hide'),
            _('Hide the bar in full screen, on the desktop or always, and reveal it at the top edge')],
        ['enable-multi-monitor', _('Bar on Every Monitor'),
            _('Show a bar on each monitor and dim the bars of monitors without the focused window')],
        ['enable-system-menu', _('System Menu'),
            _('A system menu in place of Activities, with Recent Items and Force Quit')],
        ['enable-global-menu', _('App Menus'),
            _('The focused app\'s name and menus in the bar, plus the Window and Help menus and menu search')],
        ['enable-status-tray', _('App Status Icons'),
            _('Show status icons from apps and let you hide and reorder every item on the right of the bar')],
        ['enable-status-widgets', _('Status Widgets'),
            _('Clock placement and format, search button, separate system icons, Do Not Disturb, Now Playing and privacy indicators')],
    ];
    for (const [key, title, subtitle] of rows)
        modules.add(switchRow(ctx, key, title, subtitle));
    p.add(modules);

    return p;
}
