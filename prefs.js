/** @file Preferences window: one scrolling page of groups, in the order of the bar. */
import Adw from 'gi://Adw';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {aboutGroups} from './src/prefs/about.js';
import {barGroups} from './src/prefs/autohide.js';
import {menuGroups} from './src/prefs/menus.js';
import {PrefsContext} from './src/prefs/rows.js';
import {statusGroups} from './src/prefs/status.js';

export default class BananaTopBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const ctx = new PrefsContext(this.getSettings(), window, this.metadata);
        window.set_default_size(600, 800);
        window.search_enabled = true;
        const page = new Adw.PreferencesPage();
        for (const groups of [barGroups, menuGroups, statusGroups, aboutGroups]) {
            for (const g of groups(ctx))
                page.add(g);
        }
        window.add(page);
    }
}
