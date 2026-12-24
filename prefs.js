import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class MacDockPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const addGroup = title => {
            const group = new Adw.PreferencesGroup({title});
            page.add(group);
            return group;
        };
        const choice = (group, store, key, title, options) => {
            const values = Object.keys(options);
            const row = new Adw.ComboRow({
                title,
                model: Gtk.StringList.new(Object.values(options)),
                selected: Math.max(0, values.indexOf(store.get_string(key))),
            });
            row.connect('notify::selected', () => store.set_string(key, values[row.selected]));
            group.add(row);
        };
        const number = (group, key, title, lower, upper, step, digits) => {
            const row = new Adw.SpinRow({
                title, digits,
                adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };
        const toggle = (group, key, title, subtitle = '') => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        const dock = addGroup('Dock');
        choice(dock, settings, 'position', 'Position on screen',
            {bottom: 'Bottom', top: 'Top', left: 'Left', right: 'Right'});
        number(dock, 'icon-size', 'Size', 32, 80, 2, 0);
        toggle(dock, 'magnify', 'Magnification');
        number(dock, 'magnification', 'Magnification amount', 1.1, 2.0, 0.1, 1);
        choice(dock, settings, 'hide-mode', 'Automatically hide',
            {never: 'Never', windows: 'When a window covers it', always: 'Always'});

        const windows = addGroup('Windows and apps');
        toggle(windows, 'minimize-on-click', 'Click the active app to minimize');
        const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        choice(windows, wm, 'action-double-click-titlebar', 'Double-click a title bar to',
            {'toggle-maximize': 'Maximize', 'minimize': 'Minimize', 'none': 'Do nothing'});
        toggle(windows, 'animate-launch', 'Animate opening applications');
        toggle(windows, 'show-indicators', 'Show indicators for open applications');
        toggle(windows, 'show-recent', 'Show recent applications', 'Up to three recently closed apps');

        const look = addGroup('Appearance');
        number(look, 'glass-opacity', 'Glass opacity', 0.05, 0.95, 0.05, 2);
        toggle(look, 'blur', 'Background blur', 'Corners of the blurred area are square');
        choice(look, settings, 'apps-position', 'Apps button position',
            {start: 'Start of dock', end: 'End of dock'});
        toggle(look, 'show-trash', 'Show Trash');

        const behavior = addGroup('Workspaces & Monitors');
        toggle(behavior, 'isolate-workspaces', 'Isolate workspaces',
            'Show running indicators and previews only for the current workspace');
        toggle(behavior, 'follow-monitor', 'Follow active monitor',
            'Move the dock to the monitor where the cursor is located');

        const macos = addGroup('macOS 26 / Sequoia Features');
        toggle(macos, 'liquid-glass', 'Liquid Glass effect',
            'Dynamic inner highlight border, enhanced gradient feel and deeper shadow');
        toggle(macos, 'show-downloads', 'Downloads Stack',
            'Show recent downloads popup menu next to the Trash icon');
        toggle(macos, 'animated-tooltip', 'Animated glass tooltips',
            'Smooth fade-in glass pill label when hovering over icons');
        toggle(macos, 'show-spacers', 'Extra section spacers',
            'Add wider clean spacing between favorites, running apps and stacks');
        toggle(macos, 'progress-bar', 'Live progress bars',
            'Display a subtle progress bar under icons during active tasks');
    }
}
