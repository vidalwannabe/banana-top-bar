// GNOME 48 already shows mic, camera and screen-share icons in Quick Settings;
// this colors them like macOS (orange, green, purple).
import {CSS_PREFIX, Widget} from './util.js';

const KINDS = [
    ['_volumeInput', 'mic'],
    ['_camera', 'camera'],
    ['_remoteAccess', 'screen'],
];

export class PrivacyWidget extends Widget {
    enable() {
        this._styled = [];
        this.whenQuickSettingsReady(qs => {
            for (const [field, kind] of KINDS) {
                const indicator = qs[field];
                if (!indicator)
                    continue;
                const cls = `${CSS_PREFIX}-privacy-${kind}`;
                indicator.add_style_class_name(cls);
                this._styled.push([indicator, cls]);
            }
        });
    }

    disable() {
        super.disable();
        for (const [indicator, cls] of this._styled ?? []) {
            try {
                indicator.remove_style_class_name(cls);
            } catch {}
        }
        this._styled = null;
    }
}
