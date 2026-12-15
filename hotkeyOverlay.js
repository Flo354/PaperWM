import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { AcceleratorParse } from './acceleratorparse.js';
import { Tiling, Utils } from './imports.js';

/**
 * An overlay listing the main keyboard shortcuts with the user's bindings, after niri's hotkey overlay.
 * Any key or click closes it.
 */

const KEYBINDINGS_KEY = 'org.gnome.shell.extensions.paperwm.keybindings';

// Columns of the overlay, each a list of sections: a title, then the keybindings it lists when they are
// bound, with titles shorter than the schema's summaries
const layout = [
    [
        ['Windows', [
            ['switch-left', 'Focus the window on the left'],
            ['switch-right', 'Focus the window on the right'],
            ['switch-up', 'Focus the window above'],
            ['switch-down', 'Focus the window below'],
            ['switch-first', 'Focus the first window'],
            ['switch-last', 'Focus the last window'],
            ['live-alt-tab', 'Switch to the previous window'],
            ['new-window', 'Open a new window'],
            ['close-window', 'Close the window'],
            ['take-window', 'Take the window along'],
        ]],
        ['Columns', [
            ['move-left', 'Move the column left'],
            ['move-right', 'Move the column right'],
            ['move-first', 'Move the column to the start'],
            ['move-last', 'Move the column to the end'],
            ['slurp-in', 'Take the next window into the column'],
            ['barf-out', 'Expel the bottom window'],
            ['consume-or-expel-left', 'Window into or out of a column, left'],
            ['consume-or-expel-right', 'Window into or out of a column, right'],
            ['toggle-tabbed-column', 'Column as tabs or as a stack'],
        ]],
    ],
    [
        ['Sizes', [
            ['cycle-width', 'Cycle the window width'],
            ['cycle-height', 'Cycle the window height'],
            ['expand-to-available-width', 'Widen the column to the free width'],
            ['toggle-maximize-width', 'Maximize the window width'],
            ['paper-toggle-fullscreen', 'Fullscreen'],
            ['center-horizontally', 'Center the window'],
            ['center-visible-columns', 'Center the columns in view'],
            ['switch-focus-mode', 'Switch the focus mode'],
        ]],
        ['Workspaces', [
            ['previous-workspace', 'Previous workspace'],
            ['switch-up-workspace', 'Workspace above'],
            ['switch-down-workspace', 'Workspace below'],
            ['move-up-workspace', 'Window to the workspace above'],
            ['move-down-workspace', 'Window to the workspace below'],
        ]],
    ],
    [
        ['Monitors', [
            ['switch-monitor-left', 'Monitor on the left'],
            ['switch-monitor-right', 'Monitor on the right'],
            ['move-monitor-left', 'Window to the monitor on the left'],
            ['move-monitor-right', 'Window to the monitor on the right'],
        ]],
        ['Scratch layer', [
            ['toggle-scratch-window', 'Show or hide the last scratch window'],
            ['toggle-scratch-layer', 'Show or hide the scratch layer'],
            ['toggle-scratch', 'Window into or out of the scratch layer'],
        ]],
        ['This overlay', [
            ['show-hotkey-overlay', 'Show these shortcuts'],
        ]],
    ],
];

const modifierNames = {
    control: 'Ctrl', ctrl: 'Ctrl', primary: 'Ctrl',
    super: 'Super', shift: 'Shift', alt: 'Alt', meta: 'Meta', hyper: 'Hyper',
};

let settings, parser, overlay;

export function enable(extension) {
    settings = extension.getSettings(KEYBINDINGS_KEY);
    parser = new AcceleratorParse();
}

export function disable() {
    close();
    settings = null;
    parser = null;
}

export function toggle() {
    if (overlay)
        close();
    else
        open();
}

function close() {
    // Its destruction ends the modal grab (Main.pushModal)
    overlay?.destroy();
    overlay = null;
}

function open() {
    const columns = new St.BoxLayout({ style_class: 'paperwm-hotkey-overlay-columns' });
    for (const sections of layout) {
        const column = verticalBox();
        for (const [title, entries] of sections) {
            const section = createSection(title, entries);
            section && column.add_child(section);
        }
        columns.add_child(column);
    }

    const box = verticalBox({ style_class: 'paperwm-hotkey-overlay' });
    box.add_child(new St.Label({ style_class: 'paperwm-hotkey-overlay-title', text: 'PaperWM shortcuts' }));
    box.add_child(columns);
    box.add_child(new St.Label({
        style_class: 'paperwm-hotkey-overlay-hint',
        text: 'Any key or click closes this. All the shortcuts are in the PaperWM settings, under Keybindings.',
    }));

    const monitor = Tiling.spaces?.activeSpace?.monitor ?? Main.layoutManager.primaryMonitor;
    overlay = new St.Widget({
        style_class: 'paperwm-hotkey-overlay-backdrop',
        reactive: true,
        x: monitor.x,
        y: monitor.y,
        width: monitor.width,
        height: monitor.height,
    });
    overlay.add_child(box);
    Main.uiGroup.add_child(overlay);

    // At its natural size, centered, and scaled down if the monitor is too small for it
    const [, width] = box.get_preferred_width(-1);
    const [, height] = box.get_preferred_height(width);
    const margin = 32 * St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const scale = Math.min(1, (monitor.width - margin) / width, (monitor.height - margin) / height);
    box.set_position(Math.round((monitor.width - width) / 2), Math.round((monitor.height - height) / 2));
    box.set_pivot_point(0.5, 0.5);
    box.set_scale(scale, scale);

    const grab = Main.pushModal(overlay);
    // GNOME 50's Clutter.Grab has no get_seat_state(), and GNOME Shell no longer checks a grab
    if (typeof grab.get_seat_state === 'function' &&
        !(grab.get_seat_state() & Clutter.GrabState.KEYBOARD)) {
        // Something else holds the keyboard: the overlay could not be closed with it
        close();
        return;
    }

    overlay.connect('key-press-event', (_actor, event) => {
        // Holding the shortcut repeats it
        if (!(event.get_flags() & Clutter.EventFlags.FLAG_REPEATED))
            close();
        return Clutter.EVENT_STOP;
    });
    overlay.connect('button-press-event', () => {
        close();
        return Clutter.EVENT_STOP;
    });
}

/**
 * @param {string} title
 * @param {string[][]} entries keybinding names and their titles
 * @returns {St.Widget|null} the section, or null when none of the keybindings is bound
 */
function createSection(title, entries) {
    const grid = new Clutter.GridLayout();
    const rows = new St.Widget({ layout_manager: grid });
    let row = 0;
    for (const [action, text] of entries) {
        const accelerator = settings.get_strv(action)[0];
        if (!accelerator)
            continue;

        grid.attach(new St.Label({ style_class: 'paperwm-hotkey-overlay-key', text: keyLabel(accelerator) }),
            0, row, 1, 1);
        grid.attach(new St.Label({ text }), 1, row, 1, 1);
        row++;
    }
    if (row === 0)
        return null;

    const section = verticalBox({ style_class: 'paperwm-hotkey-overlay-section' });
    section.add_child(new St.Label({ style_class: 'paperwm-hotkey-overlay-section-title', text: title }));
    section.add_child(rows);
    return section;
}

/**
 * The label of an accelerator, e.g. `Super+Ctrl+[` for `<Super><Ctrl>bracketleft`.
 * @param {string} accelerator
 * @returns {string}
 */
function keyLabel(accelerator) {
    const modifiers = parser.accelerator_mods(accelerator);
    const key = modifiers.reduce((rest, modifier) => rest.replace(modifier, ''), accelerator).trim();

    let label;
    const [ok, keyval] = parser.accelerator_parse(key);
    const character = ok ? Clutter.keysym_to_unicode(keyval) : 0;
    if (key === 'Above_Tab')
        // Mutter's name for the key above Tab, whatever it types
        label = 'Above Tab';
    else if (character > 32 && character !== 127)
        label = String.fromCodePoint(character).toUpperCase();
    else
        label = key.replace(/_/g, ' ');

    const names = modifiers.map(m => modifierNames[m.slice(1, -1).toLowerCase()] ?? m.slice(1, -1));
    return [...names, label].join('+');
}

/**
 * @param {object} params St.BoxLayout's
 * @returns {St.BoxLayout} a box that lays out its children from top to bottom
 */
function verticalBox(params = {}) {
    // GNOME 48 gave St.BoxLayout its orientation, and GNOME 51 took its vertical away
    return new St.BoxLayout(Utils.version[0] >= 48
        ? { ...params, orientation: Clutter.Orientation.VERTICAL } : { ...params, vertical: true });
}
