import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import { Patches, Settings, Tiling, Utils } from './imports.js';

/**
 * Animates the size changes PaperWM asks of tiled windows, after niri: the window grows or shrinks over the
 * animation time, while what it showed before fades out over its new content.
 *
 * A resize request (Meta.Window.move_resize_frame) captures the window, and the size change that answers it
 * runs the animation on the window's clone, which shows the window meanwhile. The clone's scale goes from
 * the old size to the new one: Space.moveDone leaves a window alone while its clone eases its scale
 * (Easer.isEasing).
 */

// A window that kept its size that long after a request is not animated
const SIZE_CHANGE_TIMEOUT = 1000;

let signals, animations, moveResizeFrame;

export function enable() {
    signals = new Utils.Signals();
    animations = new Map();

    moveResizeFrame = Meta.Window.prototype.move_resize_frame;
    Patches.registerOverridePrototype(Meta.Window, 'move_resize_frame', function (...args) {
        prepare(this, args[3], args[4]);
        return moveResizeFrame.apply(this, args);
    });
    Patches.enableOverride(Meta.Window.prototype, 'move_resize_frame');
}

export function disable() {
    Patches.disableOverride(Meta.Window.prototype, 'move_resize_frame');
    moveResizeFrame = null;
    [...animations.keys()].forEach(metaWindow => finish(metaWindow, false));
    animations = null;
    signals.destroy();
    signals = null;
}

/**
 * Called before a resize request: captures the window as it shows, for the animation of its size change.
 * @param {Meta.Window} metaWindow
 * @param {number} width the requested width
 * @param {number} height the requested height
 */
function prepare(metaWindow, width, height) {
    // An error here would break every resize
    try {
        if (!Settings.prefs.window_resize_animation || !St.Settings.get().enable_animations ||
            Settings.prefs.animation_time <= 0)
            return;

        const frame = metaWindow.get_frame_rect();
        if (frame.width === width && frame.height === height)
            return;

        const clone = metaWindow.clone;
        const actor = metaWindow.get_compositor_private();
        const space = Tiling.spaces?.spaceOfWindow(metaWindow);
        if (!clone || !actor || !space || space.indexOf(metaWindow) === -1 ||
            metaWindow.fullscreen || metaWindow._fullscreen_lock || Tiling.isMaximized(metaWindow) ||
            Tiling.inGrab?.window === metaWindow)
            return;

        // Its workspace is not on a monitor
        if (!clone.is_mapped())
            return;

        let animation = animations.get(metaWindow);
        if (!animation) {
            // `frame`: the size the clone's scale applies to
            animation = { clone, frame: { width: frame.width, height: frame.height }, generation: 0 };
            animations.set(metaWindow, animation);
            // After Tiling.allocateClone, which sizes the clone for the new size
            signals.connect(metaWindow, 'size-changed', () => start(metaWindow));
            signals.connect(clone, 'destroy', () => forget(metaWindow));
        }

        // Without a capture, the new content grows or shrinks alone
        animation.capture ??= capture(metaWindow, frame);

        Utils.timeout_remove(animation.timeout);
        animation.timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SIZE_CHANGE_TIMEOUT, () => {
            animation.timeout = null;
            animation.capture = null;
            if (!animation.transition)
                finish(metaWindow, false);
            return false;
        });
    } catch (e) {
        console.error('#PaperWM: preparing the resize animation failed', e);
    }
}

/**
 * Paints the window as it shows now into a texture.
 * @param {Meta.Window} metaWindow
 * @param {Mtk.Rectangle} frame its frame
 * @returns {Clutter.Content|null} null when it cannot be painted
 */
function capture(metaWindow, frame) {
    const actor = metaWindow.get_compositor_private();
    if (actor.is_mapped())
        return actor.paint_to_content(frame);

    // Clutter paints a hidden actor only through a clone: a window PaperWM shows by its clone (during its
    // animations and in the navigator) is shown for the painting, unseen by the handlers of its
    // visibility, such as Tiling.showHandler, which would hide it again. Mutter sees no change: a window
    // with a mapped clone stays effectively visible, which decides whether its client is suspended
    // (meta-window-actor.c).
    if (!metaWindow.clone.cloneActor.is_mapped())
        return null;

    // The form with all the arguments: GJS's own matches only handlers by their function
    const signalIds = ['show', 'hide', 'notify'].map(name => GObject.signal_lookup(name, Clutter.Actor));
    const handlers = id => [actor, GObject.SignalMatchType.ID, id, 0, null, null, null];
    signalIds.forEach(id => GObject.signal_handlers_block_matched(...handlers(id)));
    try {
        actor.show();
        return actor.is_mapped() ? actor.paint_to_content(frame) : null;
    } finally {
        actor.hide();
        signalIds.forEach(id => GObject.signal_handlers_unblock_matched(...handlers(id)));
    }
}

/**
 * Called on a size change of a window with a resize request: animates the clone from the size it showed to
 * the new size.
 * @param {Meta.Window} metaWindow
 */
function start(metaWindow) {
    const animation = animations.get(metaWindow);
    const clone = metaWindow.clone;
    if (metaWindow.fullscreen || Tiling.isMaximized(metaWindow) || Tiling.inGrab?.window === metaWindow) {
        finish(metaWindow, false);
        return;
    }

    // The size it shows at: its previous size, or where a running animation got
    const frame = metaWindow.get_frame_rect();
    const fromWidth = animation.frame.width * clone.scale_x;
    const fromHeight = animation.frame.height * clone.scale_y;
    animation.frame = { width: frame.width, height: frame.height };
    Utils.timeout_remove(animation.timeout);
    animation.timeout = null;
    if (Math.abs(fromWidth - frame.width) < 1 && Math.abs(fromHeight - frame.height) < 1) {
        if (!animation.transition)
            finish(metaWindow, false);
        return;
    }

    // Replacing a running animation: its 'stopped' handler sees another generation
    const generation = ++animation.generation;
    clone.remove_transition('scale-x');

    Tiling.animateWindow(metaWindow);
    clone.set_pivot_point(0, 0);
    const scaleX = fromWidth / frame.width;
    const scaleY = fromHeight / frame.height;
    clone.set_scale(scaleX, scaleY);

    if (animation.capture) {
        animation.snapshot?.destroy();
        animation.snapshot = new Clutter.Actor({ content: animation.capture });
        animation.capture = null;
        clone.insert_child_above(animation.snapshot, clone.cloneActor);
    }
    // A running animation's snapshot fades on from where it is
    const snapshotOpacity = animation.snapshot?.opacity;
    animation.snapshot?.set_size(frame.width, frame.height);

    // Tiling.allocateClone has just sized the selection for the new size
    animation.protrusion = null;

    // An explicit transition: an implicit one is not created when scale-x does not change (Clutter's
    // clutter_actor_set_scale_factor), and Space.moveDone would then show the window
    const interval = new Clutter.Interval({ value_type: GObject.TYPE_DOUBLE });
    interval.set_initial(scaleX);
    interval.set_final(1);
    const transition = new Clutter.PropertyTransition({
        property_name: 'scale-x',
        interval,
        duration: Settings.prefs.animation_time * 1000 * St.Settings.get().slow_down_factor,
        // As Easer.addEase, which moves the other windows meanwhile
        progress_mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
        remove_on_complete: true,
    });
    // After the transition sets scale-x
    transition.connect_after('new-frame', () => {
        const progress = transition.get_progress();
        clone.scale_y = scaleY + (1 - scaleY) * progress;
        if (animation.snapshot)
            animation.snapshot.opacity = Math.round(snapshotOpacity * (1 - progress));
        updateSelection(metaWindow, animation);
    });
    animation.transition = transition;
    clone.add_transition('scale-x', transition);
    // After the handler add_transition connects, which removes the transition: Space.moveDone, which
    // finish calls, then sees the clone done easing
    transition.connect('stopped', (_transition, isFinished) => {
        if (animations?.get(metaWindow)?.generation === generation)
            finish(metaWindow, isFinished);
    });
    updateSelection(metaWindow, animation);
}

/**
 * Keeps the selection border, a child of the scaled clone, as wide as when the clone is not scaled.
 * @param {Meta.Window} metaWindow
 * @param {object} animation
 */
function updateSelection(metaWindow, animation) {
    const clone = animation.clone;
    // As Tiling.allocateClone finds it
    const selection = clone.first_child?.name === 'selection' ? clone.first_child : null;
    if (!selection) {
        animation.protrusion = null;
        return;
    }

    // Read once Tiling.allocateClone placed it for the clone's size
    animation.protrusion ??= [-selection.x, -selection.y];
    const [x, y] = animation.protrusion;
    const { width, height } = animation.frame;
    selection.set_position(-x / clone.scale_x, -y / clone.scale_y);
    selection.set_size(width + 2 * x / clone.scale_x, height + 2 * y / clone.scale_y);
}

/**
 * Ends the animation of a window, if it has one.
 * @param {Meta.Window} metaWindow
 * @param {boolean} completed whether it ran to its end, after which the window shows itself again
 */
function finish(metaWindow, completed) {
    const animation = animations.get(metaWindow);
    if (!animation)
        return;

    forget(metaWindow);
    const clone = animation.clone;
    if (animation.transition) {
        // Still running when PaperWM is disabled: its 'stopped' handler then finds no animation. Otherwise
        // it is already removed: by Clutter when it completes, by Grab when it takes the window.
        clone.remove_transition('scale-x');
        clone.set_scale(1, 1);
        updateSelection(metaWindow, animation);
    }
    animation.snapshot?.destroy();
    completed && Tiling.spaces.spaceOfWindow(metaWindow)?.moveDone();
}

/**
 * Drops the animation of a window without touching its clone, as when the clone is destroyed.
 * @param {Meta.Window} metaWindow
 */
function forget(metaWindow) {
    const animation = animations.get(metaWindow);
    if (!animation)
        return;

    animations.delete(metaWindow);
    signals.disconnect(metaWindow);
    signals.disconnect(animation.clone);
    Utils.timeout_remove(animation.timeout);
}
