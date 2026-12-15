import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Patches, Settings, Tiling, Utils } from './imports.js';

/**
 * Tabbed columns, after niri: the windows of a tabbed column all take its height and only its active tab
 * shows, with a bar beside the column that shows its tabs. Moving the focus up and down the column
 * switches tabs.
 *
 * The active tab of the selected column is the selected window; another column's is the window it had
 * selected last, whose clone PaperWM raised (Tiling.sortWindows), as it raised the window itself.
 * An inactive tab hides its clone and its window, which PaperWM shows when a space is done moving.
 */

let signals, tabbed, hidden, indicators, spacesSeen, layoutColumnSimple;

// Survives disable, as Tiling's saveState: the windows and the active tab of each tabbed column, for the
// first layout of their space after enable, which rebuilds the columns (Space.addAll)
let saved = [];

export function enable() {
    signals = new Utils.Signals();
    tabbed = new Set();
    hidden = new Set();
    indicators = new Map();
    spacesSeen = new WeakSet();

    layoutColumnSimple = Tiling.Space.prototype.layoutColumnSimple;
    Patches.registerOverridePrototype(Tiling.Space, 'layoutColumnSimple', function (windows, ...args) {
        return layoutColumn(this, windows, ...args);
    });
    Patches.enableOverride(Tiling.Space.prototype, 'layoutColumnSimple');
}

export function disable() {
    Patches.disableOverride(Tiling.Space.prototype, 'layoutColumnSimple');
    layoutColumnSimple = null;

    // A column not restored yet waits for its space again, while its windows live
    saved = saved.filter(({ windows }) => windows.some(w => w.get_compositor_private()));
    for (const column of tabbed) {
        const space = Tiling.spaces.spaceOfWindow(column[0]);
        saved.push({ windows: [...column], active: space && activeTab(space, column) });
    }
    // Tiling, disabled after this module, shows every window
    signals.destroy();
    signals = null;
    indicators.forEach(indicator => indicator.destroy());
    indicators = null;
    tabbed = null;
    hidden = null;
    spacesSeen = null;
}

/**
 * Turns the column of a window into tabs, or back into a stack of windows.
 * @param {Meta.Window} metaWindow
 */
export function toggle(metaWindow) {
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    const index = space?.indexOf(metaWindow) ?? -1;
    if (index === -1)
        return;

    watch(space);
    const column = space[index];
    if (tabbed.delete(column)) {
        // Shown first, the layout then takes them to their place in the stack
        column.filter(w => hidden.has(w)).forEach(showTab);
        space.layout(true, { customAllocators: { [index]: Tiling.allocateEqualHeight } });
    } else {
        tabbed.add(column);
        space.layout(true);
    }
}

/**
 * Space.layoutColumnSimple, which places the windows of a column: in a tabbed column, each at the top
 * with the column's height.
 * @param {Tiling.Space} space
 * @param {Meta.Window[]} windows the column's windows that have an actor
 * @param {number} x
 * @param {number} y0
 * @param {number} targetWidth
 * @param {number[]} targetHeights
 * @param {number} time
 * @returns {Array} as Space.layoutColumnSimple: the column's width, whether to lay it out again, the y
 * below it
 */
function layoutColumn(space, windows, x, y0, targetWidth, targetHeights, time) {
    watch(space);
    const column = space[space.indexOf(windows[0])];
    if (!tabbed.has(column))
        return layoutColumnSimple.call(space, windows, x, y0, targetWidth, targetHeights, time);

    // The height Space.layout shares between the windows of a column: the work area's, from y0, which the
    // top bar moves, down to its bottom; from the top of the monitor when the selected window is fullscreen
    const workArea = space.workArea();
    const height = space.selectedWindow?.fullscreen
        ? workArea.height : workArea.y + workArea.height - y0;
    let relayout = false, y;
    // As in a stack, each window passes the width it ends with on to the next
    for (const metaWindow of windows) {
        let again;
        [targetWidth, again, y] =
            layoutColumnSimple.call(space, [metaWindow], x, y0, targetWidth, [height], time);
        relayout ||= again;
    }
    return [targetWidth, relayout, y];
}

/**
 * Follows the changes of a space, from its first layout of a column or the first toggle of one. Restores the
 * tabbed columns it had when PaperWM was disabled.
 * @param {Tiling.Space} space
 */
function watch(space) {
    if (spacesSeen.has(space))
        return;
    spacesSeen.add(space);
    signals.connect(space, 'select', refresh);
    signals.connect(space, 'layout', refresh);

    saved = saved.filter(({ windows, active }) => {
        const column = windows.map(w => space[space.indexOf(w)]).find(c => c);
        if (!column)
            return true;
        tabbed.add(column);
        // The clones are new: the active tab's is raised, as when PaperWM selected it
        if (column.includes(active))
            Utils.actor_raise(active.clone);
        return false;
    });
}

/**
 * @param {Tiling.Space} space
 * @param {Meta.Window[]} column
 * @returns {Meta.Window} the window of a tabbed column that shows
 */
function activeTab(space, column) {
    if (column.includes(space.selectedWindow))
        return space.selectedWindow;
    return Tiling.sortWindows(space, column).at(-1) ?? column[0];
}

/**
 * Shows the active tab of every tabbed column and hides the others, after a layout or a selection.
 */
function refresh() {
    const live = new Set(Tiling.spaces.values());
    const inactive = new Set();
    const columns = new Set();
    for (const space of live) {
        for (const column of space) {
            if (!tabbed.has(column))
                continue;
            columns.add(column);
            const active = activeTab(space, column);
            column.forEach(w => w !== active && inactive.add(w));
            showIndicator(column, active);
            raise(column, active);
        }
    }

    // Emptied, gone with its windows to other columns, or a stack again
    for (const column of tabbed) {
        if (!columns.has(column))
            tabbed.delete(column);
    }
    for (const [column, indicator] of indicators) {
        if (!columns.has(column))
            indicator.destroy();
    }
    // The spaces of removed workspaces (Tiling.Spaces.removeSpace)
    [...signals.keys()]
        .filter(object => object instanceof Tiling.Space && !live.has(object))
        .forEach(space => signals.disconnect(space));

    [...hidden].filter(w => !inactive.has(w)).forEach(showTab);
    inactive.forEach(hideTab);
}

/**
 * Keeps the active tab above the others for Mutter, which sends the input of an X11 window by its stacking:
 * the tabs are at the same place. PaperWM raises the window it selects (Tiling.ensureViewport).
 * @param {Meta.Window[]} column
 * @param {Meta.Window} active
 */
function raise(column, active) {
    if (global.display.sort_windows_by_stacking(column).at(-1) !== active)
        active.raise();
}

function hideTab(metaWindow) {
    const actor = metaWindow.get_compositor_private();
    if (hidden.has(metaWindow) || !actor || !metaWindow.clone)
        return;

    hidden.add(metaWindow);
    metaWindow.clone.hide();
    actor.hide();
    // PaperWM shows the windows of a space when it is done moving it (Space.moveDone)
    signals.connect(actor, 'show', () => actor.hide());
    signals.connect(actor, 'destroy', () => {
        hidden.delete(metaWindow);
        signals.disconnect(actor);
    });
}

function showTab(metaWindow) {
    hidden.delete(metaWindow);
    const actor = metaWindow.get_compositor_private();
    if (!actor || !metaWindow.clone)
        return;

    signals.disconnect(actor);
    metaWindow.clone.show();
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    if (space?.indexOf(metaWindow) > -1) {
        // As PaperWM shows a window: by its clone, then by itself once its space is done moving
        Tiling.animateWindow(metaWindow);
        space.moveDone();
    } else {
        // Out of the tiling, PaperWM hides it again if it shows it by its clone (Tiling.showHandler)
        actor.show();
    }
}

/**
 * Places the tab bar of a column beside its active tab, in the gap on its left.
 * @param {Meta.Window[]} column
 * @param {Meta.Window} active
 */
function showIndicator(column, active) {
    let indicator = indicators.get(column);
    if (!indicator) {
        indicator = new TabIndicator();
        indicators.set(column, indicator);
        // Also with the clone of its active tab, when that window closes
        indicator.connect('destroy', () => {
            if (indicators?.get(column) === indicator)
                indicators.delete(column);
        });
    }
    // Above the selection border, which Tiling.allocateClone wants as the clone's first child
    if (indicator.get_parent() !== active.clone) {
        indicator.get_parent()?.remove_child(indicator);
        active.clone.add_child(indicator);
    }
    indicator.update(column, active);

    // Centered in the gap left of the selection border, or next to it in a narrower gap
    const gap = Settings.prefs.window_gap;
    const border = Math.min(Settings.prefs.selection_border_size, Settings.prefs.vertical_margin, gap);
    const [, width] = indicator.get_preferred_width(-1);
    indicator.x = -Math.max(border + width, (gap + border + width) / 2);
}

const TabIndicator = GObject.registerClass(
class TabIndicator extends St.BoxLayout {
    _init() {
        super._init({
            style_class: 'paperwm-tab-indicator',
            // GNOME 48 gave St.BoxLayout its orientation, and GNOME 51 took its vertical away
            ...Utils.version[0] >= 48 ? { orientation: Clutter.Orientation.VERTICAL } : { vertical: true },
        });
        // As high as the clone of the active tab, its parent, which has the size of the window
        this._height = new Clutter.BindConstraint({ coordinate: Clutter.BindCoordinate.HEIGHT });
        this.add_constraint(this._height);
        this._windows = [];
    }

    /**
     * @param {Meta.Window[]} column
     * @param {Meta.Window} active
     */
    update(column, active) {
        this._height.source = active.clone;
        this._windows = [...column];
        // Kept while the tabs are as many: a click on one refreshes the bar
        while (this.get_n_children() < column.length) {
            const tab = new St.Button({ y_expand: true });
            const i = this.get_n_children();
            tab.connect('clicked', () => this._windows[i] && Main.activateWindow(this._windows[i]));
            this.add_child(tab);
        }
        this.get_children().slice(column.length).forEach(tab => tab.destroy());

        this.get_children().forEach((tab, i) => {
            // The active tab has the color of the selection border
            tab.style_class = column[i] === active
                ? 'paperwm-tab-indicator-tab-active tile-preview' : 'paperwm-tab-indicator-tab';
            tab.accessible_name = column[i].title ?? '';
        });
    }
});
