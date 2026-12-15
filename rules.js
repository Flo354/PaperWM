import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Settings, Tiling, Utils } from './imports.js';

/**
 * Winprops as windows open, after niri's window rules. Where a window opens: its workspace (`spaceIndex`), the
 * `monitor` that shows it, its `position` among the windows there. What it opens as: `preferredHeight` in a
 * column, `maximizeWidth`, `fullscreen`.
 *
 * `_openedAt`, set on every window PaperWM opens, is the time it did, in microseconds. It survives disable, as
 * Tiling's saveState: a window without it opened while PaperWM was not there to see it, and opens on enable.
 */

// An application starts for this long after its first window, in microseconds. As long as niri's window
// rules match `at-startup`
const STARTING = 60 * 1000 * 1000;

// Longer than a lock lasts, in milliseconds: 24 days, the most that a signed 32-bit integer holds
const LOCK = 2 ** 31 - 1;

let signals, timeouts, unopened;

export function enable(extension) {
    signals = new Utils.Signals();
    timeouts = new Set();
    unopened = new Set();
    // A workspace that a new rule names
    signals.connect(extension.getSettings(), 'changed::winprops',
        () => Main.wm._workspaceTracker._queueCheckWorkspaces());
    // PaperWM places no window while the overview shows, as when a session starts, then those of the active space
    // only: the other monitors' windows that opened meanwhile would wait for the user to come to them
    signals.connect(Main.overview, 'hidden', () => {
        for (const space of Tiling.spaces.monitors.values()) {
            if (!Tiling.spaces.isActiveSpace(space))
                space.moveDone();
        }
    });
}

export function disable() {
    signals.destroy();
    signals = null;
    timeouts.forEach(t => Utils.timeout_remove(t));
    timeouts = null;
    unopened = null;
    keepWorkspaces(Main.sessionMode.isLocked ? LOCK : 0);
}

/**
 * Keeps GNOME Shell from removing the empty workspaces, when they are dynamic. While the screen is locked it
 * manages them without PaperWM, and would remove those that have others after them: these would change index,
 * and the winprops name the workspaces by their index.
 * @param {number} duration in milliseconds, 0 to let it remove them again
 */
function keepWorkspaces(duration) {
    for (let i = 0; i < global.workspace_manager.n_workspaces; i++)
        Main.wm.keepWorkspaceAlive(global.workspace_manager.get_workspace_by_index(i), duration);
}

/**
 * Finds the windows that opened while PaperWM was not enabled: as the session started, before PaperWM did, or
 * while the screen was locked. For the spaces, before they take their windows back.
 */
export function findUnopened() {
    const activeWorkspace = global.workspace_manager.get_active_workspace();
    for (const metaWindow of global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)) {
        if (metaWindow._openedAt !== undefined)
            continue;
        // Windows open on the active workspace. The others keep their place: the user put them there while
        // PaperWM was turned off, or GNOME Shell restarted with its windows (X11 sessions, until GNOME 49)
        if (metaWindow.get_workspace() === activeWorkspace && !metaWindow.minimized && !Meta.is_restart?.())
            unopened.add(metaWindow);
        else
            metaWindow._openedAt = 0;
    }
}

/**
 * Whether a space that takes its windows back leaves this one to openUnopened.
 * @param {Meta.Window} metaWindow
 * @returns {boolean}
 */
export function isUnopened(metaWindow) {
    return unopened.has(metaWindow);
}

/**
 * Opens the windows that findUnopened found, as PaperWM opens new ones: with their winprops, in the order they
 * were created.
 */
export function openUnopened() {
    // Disabled since findUnopened
    if (!unopened)
        return;

    // PaperWM has its spaces again, and knows which workspaces the monitors show
    keepWorkspaces(0);

    const windows = [...unopened].filter(w => w.get_compositor_private())
        .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
    unopened.clear();
    windows.forEach(metaWindow => {
        // A Wayland window has no size before its first frame, nor a class to match
        if (metaWindow.get_frame_rect().width > 0) {
            Tiling.openWindow(metaWindow);
            return;
        }
        metaWindow.unmapped = true;
        const actor = metaWindow.get_compositor_private();
        signals.connect(actor, 'destroy', () => signals.disconnect(actor));
        signals.connect(actor, 'first-frame', () => {
            signals.disconnect(actor);
            Tiling.openWindow(metaWindow);
        });
    });
}

/**
 * The workspace a new window opens on by its winprop. Keeps the winprop's position for openingColumn.
 * @param {Meta.Window} metaWindow
 * @param {object} winprop the winprop `metaWindow` matches
 * @returns {number|undefined} a workspace index, undefined for the current workspace
 */
export function openingSpaceIndex(metaWindow, winprop) {
    if (!opensByWinprop(metaWindow, winprop))
        return undefined;

    if (!winprop.scratch_layer)
        metaWindow._openingPosition = winprop.position;
    return winprop.spaceIndex ?? monitorSpaceIndex(metaWindow, winprop.monitor);
}

/**
 * Whether a new window opens where its winprop says. The windows of an application do while it starts: its
 * first one, and those that follow within a minute, as an application that autostarts or restores its session
 * opens them. Not the others, so that a window moved away from the winprop's workspace is not brought back by
 * its own dialogs or new windows: a transient stays with its parent, and a window opened later, or from
 * a window of the application, opens on the current workspace.
 * @param {Meta.Window} metaWindow
 * @param {object} winprop the winprop `metaWindow` matches
 * @returns {boolean}
 */
function opensByWinprop(metaWindow, winprop) {
    if (Tiling.isTransient(metaWindow))
        return false;

    const isOpened = w => w !== metaWindow && w._openedAt !== undefined;
    // The application's that the winprop matches, also those that another winprop matches better, by their title.
    // A `*` winprop matches none by itself: find_winprop falls back on it
    const others = global.display.list_all_windows().filter(w => isOpened(w) &&
        w.window_type === Meta.WindowType.NORMAL && !Tiling.isTransient(w) &&
        w.wm_class === metaWindow.wm_class &&
        (Settings.winprop_match_p(w, winprop) || Settings.find_winprop(w) === winprop));
    if (others.length === 0)
        return true;

    if (metaWindow.window_type !== Meta.WindowType.NORMAL || !others.every(isStarting))
        return false;
    const lastUsed = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, metaWindow.get_workspace()).find(isOpened);
    return !others.includes(lastUsed);
}

function isStarting(metaWindow) {
    return GLib.get_monotonic_time() - metaWindow._openedAt < STARTING;
}

/**
 * The column a window opens at by the position of its winprop: after the windows of the space whose winprop has
 * a lower position, or the same, and before every other window. In whatever order they open, windows end up
 * in the order of their positions, from the left.
 * @param {Meta.Window} metaWindow
 * @param {Tiling.Space} space
 * @returns {number|undefined} undefined when the window does not open by a position
 */
export function openingColumn(metaWindow, space) {
    const position = metaWindow._openingPosition;
    delete metaWindow._openingPosition;
    if (position === undefined)
        return undefined;

    const index = space.findLastIndex(column =>
        column.some(w => Settings.find_winprop(w)?.position <= position)) + 1;
    // A workspace whose applications start while the user is elsewhere shows the first of their windows, not
    // the one that opened first
    const selected = space.selectedWindow;
    if (selected && index <= space.indexOf(selected) && isStarting(selected) && space !== Tiling.spaces.activeSpace)
        space.selectedWindow = metaWindow;
    return index;
}

/**
 * The number of workspaces that the winprops need to open windows on the one they name, for dynamic workspaces:
 * the last one would otherwise exist, and keep its index, only once the ones before it have windows.
 * @returns {number}
 */
export function workspaceCount() {
    return Math.max(0, ...Settings.winprops.map(w => Number.isInteger(w.spaceIndex) ? w.spaceIndex + 1 : 0));
}

/**
 * The index of the workspace that the monitor a winprop names shows.
 * @param {Meta.Window} metaWindow
 * @param {string} [connectors] the winprop's `monitor`: connector names in order of preference, separated
 * by commas, e.g. `DP-1, HDMI-1`
 * @returns {number|undefined} undefined when none of the monitors is connected, or when the window is
 * already on that workspace
 */
function monitorSpaceIndex(metaWindow, connectors) {
    const manager = global.backend.get_monitor_manager();
    for (const connector of (connectors ?? '').split(',').map(c => c.trim()).filter(c => c)) {
        const monitor = Main.layoutManager.monitors[manager.get_monitor_for_connector(connector)];
        const space = monitor && Tiling.spaces.monitors.get(monitor);
        if (space)
            return space === Tiling.spaces.spaceOfWindow(metaWindow) ? undefined : space.index;
    }
    return undefined;
}

/**
 * Applies `maximizeWidth` and `fullscreen` once PaperWM shows the window, as it is done placing it
 * (Space.moveDone).
 * @param {Meta.Window} metaWindow
 * @param {object} winprop
 */
export function applyWhenShown(metaWindow, winprop) {
    if (!winprop.maximizeWidth && !winprop.fullscreen)
        return;

    // Until the window shows, or closes first
    const actor = metaWindow.get_compositor_private();
    signals.connect(actor, 'destroy', () => signals.disconnect(actor));
    signals.connect(actor, 'show', () => {
        signals.disconnect(actor);
        // After the layouts and the activation of a new window, as insertWindow does for a window that
        // opens fullscreen
        const timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            timeouts.delete(timeout);
            if (!metaWindow.get_compositor_private())
                return false;

            const space = Tiling.spaces.spaceOfWindow(metaWindow);
            if (winprop.fullscreen)
                metaWindow.make_fullscreen();
            else if (space?.indexOf(metaWindow) > -1 && !Tiling.isMaximized(metaWindow))
                maximizeWidth(metaWindow, space);
            return false;
        });
        timeouts.add(timeout);
    });
}

/**
 * Maximizes the width of a window as Tiling.toggleMaximizeHorizontally does, which then restores the width it
 * had. Through its preferred width, which every layout requests until the window has it: a single request is
 * lost when another follows before the window answers, as the timeout on `workspace-changed` makes one for a
 * window that opens on another workspace (Tiling.registerWindow).
 * @param {Meta.Window} metaWindow
 * @param {Tiling.Space} space
 */
function maximizeWidth(metaWindow, space) {
    const percent = Math.min(1, Math.max(0.5, Settings.prefs.maximize_width_percent));
    const value = Math.floor(percent * space.workArea().width) - Settings.prefs.horizontal_margin * 2;
    const frame = metaWindow.get_frame_rect();
    if (frame.width < value)
        metaWindow.unmaximizedRect = frame;
    metaWindow.preferredWidth = { value, unit: 'px' };
    space.layout();
}

/**
 * A Space.layout allocator for the column a window joins as it opens: that window takes its preferred
 * height, and the other windows share the rest of the column.
 * @param {Meta.Window} metaWindow
 * @param {string} preferredHeight the winprop's `preferredHeight`, e.g. `30%` or `400px`
 * @returns {Function}
 */
export function allocatePreferredHeight(metaWindow, preferredHeight) {
    const value = Number((preferredHeight.match(/\d+/) ?? ['0'])[0]);
    const unit = (preferredHeight.match(/[a-zA-Z%]+/) ?? [''])[0];

    return (column, available) => {
        if (column.length < 2 || !column.includes(metaWindow) || value <= 0)
            return Tiling.allocateEqualHeight(column, available);

        available -= (column.length - 1) * Settings.prefs.window_gap;
        // Leaves the other windows 50 px each at least, as allocateDefault does
        const height = Math.min(
            unit === '%' ? Math.floor(available * Math.min(value, 100) / 100) : value,
            available - (column.length - 1) * 50);
        const others = Math.floor((available - height) / (column.length - 1));
        return column.map(w => w === metaWindow ? height : others);
    };
}
