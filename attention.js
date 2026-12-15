import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import { Utils, Tiling } from './imports.js';

/**
 * Windows waiting for the user, after niri's urgency: the windows that asked for attention, as Mutter
 * reports it (an activation request it refused, X11's urgency hint), and have not had the focus since.
 * A badge in the top bar shows them, and a click on it goes to the latest.
 */

let signals, badge, waiting;

export function enable() {
    signals = new Utils.Signals();
    waiting = [];
    badge = new AttentionBadge();
    // Next to the workspace name
    Main.panel.addToStatusArea('PaperWMAttention', badge, 2, 'left');

    signals.connect(global.display, 'window-demands-attention', (_display, mw) => add(mw));
    signals.connect(global.display, 'window-marked-urgent', (_display, mw) => add(mw));
    signals.connect(global.display, 'notify::focus-window', () => {
        // The focus on a dialog answers its window, which Mutter leaves asking
        for (let w = global.display.focus_window; w; w = w.get_transient_for()) {
            remove(w);
            if (w.demands_attention)
                w.unset_demands_attention();
        }
    });

    // Asked while PaperWM was disabled: before login, or while the screen was locked
    global.display.list_all_windows().filter(w => w.demands_attention || w.urgent).forEach(add);
}

export function disable() {
    signals.destroy();
    signals = null;
    badge.destroy();
    badge = null;
    waiting = null;
}

/**
 * Has the parent of a dialog that opened on a workspace no monitor shows ask for attention: Mutter does
 * not, for a window on another workspace, and GNOME Shell notifies only for windows of the window list,
 * which a dialog with a parent is not.
 * @param {Meta.Window} metaWindow the dialog
 * @param {Space} space its space
 */
export function dialogOpened(metaWindow, space) {
    if ([...Tiling.spaces.monitors.values()].includes(space))
        return;

    let parent = metaWindow.get_transient_for();
    while (parent?.get_transient_for())
        parent = parent.get_transient_for();
    if (!parent)
        return;

    // Out of the frame Mutter may be painting: GNOME Shell shows its notification at once
    Utils.later_add(Meta.LaterType.IDLE, () => {
        if (parent.get_compositor_private() && !parent.has_focus())
            parent.set_demands_attention();
        return false;
    });
}

function add(metaWindow) {
    if (!waiting || metaWindow.has_focus())
        return;

    // The latest last
    remove(metaWindow);
    waiting.push(metaWindow);
    signals.connect(metaWindow, 'unmanaged', () => remove(metaWindow));
    // The application, or Mutter, took the request back
    const withdrawn = () => !metaWindow.demands_attention && !metaWindow.urgent && remove(metaWindow);
    signals.connect(metaWindow, 'notify::demands-attention', withdrawn);
    signals.connect(metaWindow, 'notify::urgent', withdrawn);
    badge.update(waiting);
}

function remove(metaWindow) {
    const i = waiting?.indexOf(metaWindow) ?? -1;
    if (i === -1)
        return;

    waiting.splice(i, 1);
    signals.disconnect(metaWindow);
    badge.update(waiting);
}

const AttentionBadge = GObject.registerClass(
    class AttentionBadge extends PanelMenu.Button {
        _init() {
            super._init(0.5, 'PaperWM attention', true);

            const box = new St.BoxLayout({ style_class: 'paperwm-attention' });
            this._icon = new St.Bin({ y_align: Clutter.ActorAlign.CENTER });
            const dot = new St.Widget({
                style_class: 'paperwm-attention-dot',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._count = new St.Label({ y_align: Clutter.ActorAlign.CENTER });
            box.add_child(this._icon);
            box.add_child(dot);
            box.add_child(this._count);
            this.add_child(box);
            this.hide();
        }

        vfunc_event(event) {
            const type = event.type();
            if (type !== Clutter.EventType.BUTTON_RELEASE && type !== Clutter.EventType.TOUCH_END)
                return Clutter.EVENT_PROPAGATE;

            const latest = waiting?.[waiting.length - 1];
            latest && Main.activateWindow(latest);
            return Clutter.EVENT_STOP;
        }

        /**
         * @param {Meta.Window[]} windows the windows waiting, the latest last
         */
        update(windows) {
            const latest = windows[windows.length - 1];
            this.visible = !!latest;
            if (!latest)
                return;

            const app = Shell.WindowTracker.get_default().get_window_app(latest);
            this._icon.child = app?.create_icon_texture(16) ??
                new St.Icon({ icon_name: 'dialog-information-symbolic', icon_size: 16 });
            this._count.text = windows.length > 1 ? `${windows.length}` : '';
            this.accessible_name = `Waiting: ${windows.map(w => w.title).join(', ')}`;
        }
    });
