/** @file Preferences window: one scrolling page, a section per file in src/prefs/. */
import Adw from 'gi://Adw';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {aboutGroups} from './src/prefs/about.js';
import {positionGroups} from './src/prefs/autohide.js';
import {menuGroups} from './src/prefs/menus.js';
import {PrefsContext, section} from './src/prefs/rows.js';
import {statusGroups} from './src/prefs/status.js';

export default class BananaTopBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const ctx = new PrefsContext(this.getSettings(), window, this.metadata);
        window.set_default_size(600, 800);
        window.search_enabled = true;
        const page = new Adw.PreferencesPage();
        const sections = [
            [_('Position'), positionGroups],
            [_('Menus'), menuGroups],
            [_('Status Area'), statusGroups],
            [_('About'), aboutGroups],
        ];
        for (const [title, groups] of sections) {
            page.add(section(title));
            for (const g of groups(ctx))
                page.add(g);
        }
        window.add(page);
    }
}
