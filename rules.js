import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Settings, Tiling, Utils } from './imports.js';

/**
 * Winprops as windows open.
 *
 * `_openedAt`, set on every window PaperWM opens, is the time it did, in microseconds. It survives disable, as
 * Tiling's saveState: a window without it opened while PaperWM was not there to see it, and opens on enable.
 */

// Longer than a lock lasts, in milliseconds: 24 days, the most that a signed 32-bit integer holds
const LOCK = 2 ** 31 - 1;

let signals, unopened;

export function enable(extension) {
    signals = new Utils.Signals();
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
 * The number of workspaces that the winprops need to open windows on the one they name, for dynamic workspaces:
 * the last one would otherwise exist, and keep its index, only once the ones before it have windows.
 * @returns {number}
 */
export function workspaceCount() {
    return Math.max(0, ...Settings.winprops.map(w => Number.isInteger(w.spaceIndex) ? w.spaceIndex + 1 : 0));
}
