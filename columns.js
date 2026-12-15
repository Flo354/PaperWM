import { Settings, Tiling } from './imports.js';

/**
 * Column actions after niri's: each acts on the column of the window it is given, in its space.
 */

/**
 * The width of a column: Space.layout gives all the windows of a column the same width.
 * @param {Meta.Window[]} column
 * @returns {number}
 */
function columnWidth(column) {
    return Math.max(...column.map(w => w.get_frame_rect().width));
}

/**
 * The columns fully in view, where the view is headed (`Space.isFullyVisible`), as the indexes of the
 * first and the last. They include the column at `index`, or there are none.
 * @param {Space} space
 * @param {number} index
 * @returns {number[]|null} `[first, last]`, or null when the column at `index` is not fully in view
 */
function columnsInView(space, index) {
    const inView = i => space.isFullyVisible(space[i][0]);
    if (!inView(index))
        return null;

    let first = index, last = index;
    while (first > 0 && inView(first - 1))
        first--;
    while (last < space.length - 1 && inView(last + 1))
        last++;
    return [first, last];
}

/**
 * Widens the window's column to the width the other columns in view leave free, and scrolls them all
 * into view. Alone in view, the column takes the full width, as `toggleMaximizeHorizontally` does, which
 * the same action undoes.
 * @param {Meta.Window} metaWindow
 */
export function expandToAvailableWidth(metaWindow) {
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    const index = space?.indexOf(metaWindow) ?? -1;
    if (index === -1 || metaWindow.fullscreen)
        return;

    const range = columnsInView(space, index);
    if (!range)
        return;

    // The center focus mode puts the selected window back in the middle: only the full width fits
    const [first, last] = range;
    if (first === last || space.focusMode === Tiling.FocusModes.CENTER) {
        Tiling.toggleMaximizeHorizontally(metaWindow);
        return;
    }

    const workArea = space.workArea();
    const margin = Settings.prefs.horizontal_margin;
    let taken = (last - first) * Settings.prefs.window_gap;
    for (let i = first; i <= last; i++)
        taken += columnWidth(space[i]);
    const available = workArea.width - 2 * margin - taken;
    if (available <= 0)
        return;

    // The first column in view at the margin: once wider, the window's column ends at the other margin.
    // Columns left of the window's keep their place when it widens.
    Tiling.move_to(space, space[first][0], { x: workArea.x + margin });

    // Space.layout gives the column the width of its selected window, and follows its resize
    const f = metaWindow.get_frame_rect();
    metaWindow.move_resize_frame(true, f.x, f.y, columnWidth(space[index]) + available, f.height);
}

/**
 * Scrolls the view so that the columns fully in view, the window's among them, are centered as a group.
 * @param {Meta.Window} metaWindow
 */
export function centerVisibleColumns(metaWindow) {
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    const index = space?.indexOf(metaWindow) ?? -1;
    // The center focus mode centers the selected window again at the next move
    if (index === -1 || space.focusMode === Tiling.FocusModes.CENTER)
        return;

    const range = columnsInView(space, index);
    if (!range)
        return;

    const [first, last] = range;
    let width = (last - first) * Settings.prefs.window_gap;
    for (let i = first; i <= last; i++)
        width += columnWidth(space[i]);

    const workArea = space.workArea();
    Tiling.move_to(space, space[first][0], { x: workArea.x + Math.round((workArea.width - width) / 2) });
}

/**
 * Moves the window out of its column, into a column of its own on the side `direction` names; alone in
 * its column, moves it to the bottom of the neighbouring column on that side, at that column's width.
 * @param {Meta.Window} metaWindow
 * @param {number} direction -1 for the left, 1 for the right
 */
export function consumeOrExpel(metaWindow, direction) {
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    const index = space?.indexOf(metaWindow) ?? -1;
    if (index === -1)
        return;

    const column = space[index];
    let changed;
    if (column.length > 1) {
        column.splice(column.indexOf(metaWindow), 1);
        space.splice(direction < 0 ? index : index + 1, 0, [metaWindow]);
        changed = space.indexOf(column[0]);
    } else {
        const target = space[index + direction];
        if (!target)
            return;

        // Space.layout reads the width of the selected window's column from the tiled width
        // saveFullscreenFrame keeps, before the window takes it
        Tiling.saveFullscreenFrame(metaWindow, true);
        metaWindow._fullscreen_frame.tiledWidth = columnWidth(target);

        space.splice(index, 1);
        target.push(metaWindow);
        changed = space.indexOf(metaWindow);
    }

    space.layout(true, {
        customAllocators: { [changed]: Tiling.allocateEqualHeight },
        ensure: false,
    });
    // The minimap rebuilds its columns
    space.emit('full-layout');
    Tiling.ensureViewport(metaWindow, space, { force: true });
}

/**
 * Moves the window's column to the start of its space, or to its end.
 * @param {Meta.Window} metaWindow
 * @param {boolean} toEnd
 */
export function moveColumnToEdge(metaWindow, toEnd) {
    const space = Tiling.spaces.spaceOfWindow(metaWindow);
    const index = space?.indexOf(metaWindow) ?? -1;
    if (index === -1 || index === (toEnd ? space.length - 1 : 0))
        return;

    const [column] = space.splice(index, 1);
    if (toEnd)
        space.push(column);
    else
        space.unshift(column);

    space.layout(true, { ensure: false });
    space.emit('full-layout');
    Tiling.ensureViewport(metaWindow, space, { force: true });
}
