import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';

// All values are logical pixels (multiplied by the display scale factor)
const PAD = 8;          // space inside the glass
const GAP = 6;          // space between icons
const DOT = 4;          // running indicator
const DOT_SPACE = 6;
const MARGIN = 8;       // distance from the screen edge
const SEPARATOR = 14;   // width of a separator slot
const ANIM = 160;
const MAX_RECENT = 3;

const SIDES = {
    bottom: {menu: St.Side.BOTTOM, pivot: [0.5, 1], away: ['translation_y', -1]},
    top: {menu: St.Side.TOP, pivot: [0.5, 0], away: ['translation_y', 1]},
    left: {menu: St.Side.LEFT, pivot: [0, 0.5], away: ['translation_x', 1]},
    right: {menu: St.Side.RIGHT, pivot: [1, 0.5], away: ['translation_x', -1]},
};

// The layout is computed along the dock ("main") and away from the screen edge
// ("depth"); this turns it into x/y inside a box that is `boxDepth` deep.
function orient(position, main, depth, mainSize, depthSize, boxDepth) {
    const far = boxDepth - depth - depthSize;
    switch (position) {
    case 'top':
        return {x: main, y: depth, width: mainSize, height: depthSize};
    case 'left':
        return {x: depth, y: main, width: depthSize, height: mainSize};
    case 'right':
        return {x: far, y: main, width: depthSize, height: mainSize};
    default:
        return {x: main, y: far, width: mainSize, height: depthSize};
    }
}

class MacDock {
    constructor(settings) {
        this._settings = settings;
        this._items = [];
        this._pointerX = null;
        this._zoomPointer = 0;  // last pointer position, used while shrinking
        this._zoom = 0;         // 0 = at rest, 1 = fully magnified
        this._zoomTimeline = null;
        this._menuOpen = false;
        this._redisplayId = 0;
        this._leaveId = 0;
        this._overlapId = 0;
        this._covered = false;
        this._hidden = false;
        this._restRect = null;

        // Invisible full-width strip that keeps maximized windows off the dock
        this._strut = new St.Widget();
        // The only input area; it grows while the pointer is over the dock
        this._area = new St.Widget({reactive: true, track_hover: true});
        // Everything visible lives in here, so that it can slide away as one
        this._content = new St.Widget();
        this._area.add_child(this._content);
        this._glass = new St.Widget({style_class: 'macdock-glass'});
        this._content.add_child(this._glass);

        this._label = new St.Label({style_class: 'dash-label', visible: false});
        Main.uiGroup.add_child(this._label);

        const motion = new Clutter.MotionController();
        motion.connect('enter', (_c, _sprite, x, y) => this._onPointer(x, y));
        motion.connect('motion', (_c, _sprite, x, y) => this._onPointer(x, y));
        motion.connect('leave', () => this._queueLeaveCheck());
        this._area.add_action(motion);

        this._addChrome();

        Shell.AppSystem.get_default().connectObject(
            'app-state-changed', (_s, app) => this._onAppStateChanged(app),
            'installed-changed', () => this._queueRedisplay(), this);
        AppFavorites.getAppFavorites().connectObject(
            'changed', () => this._queueRedisplay(), this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._relayout(), this);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'notify::scale-factor', () => this._queueRedisplay(), this);
        St.Settings.get().connectObject(
            'notify::color-scheme', () => this._updateGlass(), this);
        Main.layoutManager.panelBox.connectObject(
            'notify::height', () => this._relayout(), this);
        global.display.connectObject(
            'window-created', (_d, window) => {
                this._trackWindow(window);
                this._queueOverlapCheck();
            },
            'notify::focus-window', () => this._queueOverlapCheck(),
            'restacked', () => this._queueOverlapCheck(),
            'grab-op-end', () => this._queueOverlapCheck(), this);
        global.window_manager.connectObject(
            'minimize', () => this._queueOverlapCheck(),
            'unminimize', () => this._queueOverlapCheck(),
            'size-changed', () => this._queueOverlapCheck(),
            'destroy', () => this._queueOverlapCheck(),
            'switch-workspace', () => this._queueOverlapCheck(), this);
        global.get_window_actors().forEach(a => this._trackWindow(a.meta_window));
        this._settings.connectObject('changed', (_s, key) => {
            if (key === 'position' || key === 'hide-mode') {
                this._content.remove_all_transitions();
                this._content.set({translation_x: 0, translation_y: 0, opacity: 255, visible: true});
                this._hidden = false;
                this._zoomTimeline?.stop();
                this._zoomTimeline = null;
                this._zoom = 0;
                this._pointerX = null;
                this._removeChrome();
                this._addChrome();
            }
            this._queueRedisplay();
        }, this);

        this._trash = Gio.File.new_for_uri('trash:///');
        try {
            this._trashMonitor = this._trash.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMonitor.connectObject('changed', () => this._queueRedisplay(), this);
        } catch (e) {
            console.warn(`Mac Dock: cannot watch the trash: ${e.message}`);
        }

        this._redisplay();
        this._queueOverlapCheck();
    }

    get _position() {
        const position = this._settings.get_string('position');
        return position in SIDES ? position : 'bottom';
    }

    get _hideMode() {
        return this._settings.get_string('hide-mode');
    }

    _addChrome() {
        Main.layoutManager.addChrome(this._strut, {
            affectsStruts: this._hideMode === 'never',
            trackFullscreen: true,
        });
        Main.layoutManager.addChrome(this._area, {trackFullscreen: true});
    }

    _removeChrome() {
        Main.layoutManager.removeChrome(this._area);
        Main.layoutManager.removeChrome(this._strut);
    }

    get _scale() {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor;
    }

    get _magnification() {
        const {reducedMotion} = St.Settings.get();
        if (!this._settings.get_boolean('magnify') || reducedMotion === St.ReducedMotion.REDUCE)
            return 1;
        return this._settings.get_double('magnification');
    }

    get _animTime() {
        return St.Settings.get().reducedMotion === St.ReducedMotion.REDUCE ? 0 : ANIM;
    }

    _onAppStateChanged(app) {
        if (app.state === Shell.AppState.STOPPED &&
            this._settings.get_boolean('show-recent')) {
            const id = app.get_id();
            const recent = this._settings.get_strv('recent-apps').filter(r => r !== id);
            this._settings.set_strv('recent-apps', [id, ...recent].slice(0, 10));
        }
        this._queueRedisplay();
        this._queueOverlapCheck();
    }

    _trackWindow(window) {
        window.connectObject(
            'position-changed', () => this._queueOverlapCheck(),
            'size-changed', () => this._queueOverlapCheck(), this);
    }

    // Throttled, because windows report every step while they are being moved
    _queueOverlapCheck() {
        if (this._overlapId)
            return;
        this._overlapId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._overlapId = 0;
            const covered = this._isCovered();
            if (covered !== this._covered) {
                this._covered = covered;
                this._relayout();
            }
            this._updateIconGeometry();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isCovered() {
        const dock = this._restRect;
        if (!dock)
            return false;
        const workspace = global.workspace_manager.get_active_workspace();
        const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
            Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];

        return global.get_window_actors().some(actor => {
            const window = actor.meta_window;
            if (window.minimized || !window.located_on_workspace(workspace) ||
                window.get_monitor() !== Main.layoutManager.primaryIndex ||
                !types.includes(window.get_window_type()))
                return false;
            const r = window.get_frame_rect();
            return r.x < dock.x + dock.width && r.x + r.width > dock.x &&
                r.y < dock.y + dock.height && r.y + r.height > dock.y;
        });
    }

    // Tells the window manager to minimize each window into its dock icon
    _updateIconGeometry() {
        this._items.forEach(item => {
            if (!item.app || !item.iconRect)
                return;
            const rect = new Mtk.Rectangle(item.iconRect);
            item.app.get_windows().forEach(w => w.set_icon_geometry(rect));
        });
    }

    _queueRedisplay() {
        if (this._redisplayId)
            return;
        this._redisplayId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._redisplayId = 0;
            this._redisplay();
            return GLib.SOURCE_REMOVE;
        });
    }

    _redisplay() {
        this._clearItems();

        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const ids = new Set(favorites.map(a => a.get_id()));
        const running = Shell.AppSystem.get_default().get_running()
            .filter(a => !ids.has(a.get_id()));

        const appsAtEnd = this._settings.get_string('apps-position') === 'end';
        const addAppsButton = () => this._addButton(
            _('Apps'), 'view-app-grid-symbolic', () => this._toggleApps());

        if (!appsAtEnd)
            addAppsButton();
        favorites.forEach(app => this._addApp(app));
        if (running.length > 0) {
            this._addSeparator();
            running.forEach(app => this._addApp(app));
        }
        const recent = this._recentApps(ids, running);
        if (recent.length > 0) {
            this._addSeparator();
            recent.forEach(app => this._addApp(app));
        }
        if (this._settings.get_boolean('show-trash')) {
            this._addSeparator();
            this._addTrash();
        }
        if (appsAtEnd)
            addAppsButton();

        this._updateGlass();
        this._relayout();
        this._queueOverlapCheck();
    }

    _recentApps(favoriteIds, running) {
        if (!this._settings.get_boolean('show-recent'))
            return [];
        const appSystem = Shell.AppSystem.get_default();
        return this._settings.get_strv('recent-apps')
            .filter(id => !favoriteIds.has(id) && !running.some(a => a.get_id() === id))
            .map(id => appSystem.lookup_app(id))
            .filter(app => app && app.state === Shell.AppState.STOPPED)
            .slice(0, MAX_RECENT);
    }

    _addSeparator() {
        const actor = new St.Widget({style_class: 'macdock-separator'});
        this._content.add_child(actor);
        this._items.push({separator: true, actor});
    }

    _createItem(name, icon, onClick) {
        const actor = new St.Button({
            style_class: 'macdock-item',
            can_focus: true,
            track_hover: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE,
            accessible_name: name,
        });
        const content = new St.Widget({x_expand: true, y_expand: true});
        const dot = new St.Widget({style_class: 'macdock-dot', visible: false});
        icon.set_pivot_point(...SIDES[this._position].pivot);
        content.add_child(icon);
        content.add_child(dot);
        actor.set_child(content);
        content.set({x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL});

        const item = {actor, icon, dot, name, menu: null};
        actor.connect('clicked', (_a, button) => {
            this._label.hide();
            onClick(button, item);
        });
        actor.connect('notify::hover', () => this._syncLabel(item));
        this._content.add_child(actor);
        this._items.push(item);
        return item;
    }

    // Icons are drawn at the magnified size and scaled down, so they stay sharp
    get _textureSize() {
        return Math.round(this._settings.get_int('icon-size') * this._magnification);
    }

    _addButton(name, iconName, onClick) {
        const size = this._textureSize;
        const bin = new St.Bin({
            style: `background-color: rgba(120,120,128,0.55); border-radius: ${Math.round(size * 0.23)}px;`,
            child: new St.Icon({icon_name: iconName, icon_size: Math.round(size * 0.6), style: 'color: white;'}),
        });
        bin.set_size(size * this._scale, size * this._scale);
        return this._createItem(name, bin, onClick);
    }

    _addTrash() {
        let full = false;
        try {
            const children = this._trash.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            full = children.next_file(null) !== null;
            children.close(null);
        } catch {
            // No trash support (gvfs missing): show it as empty
        }
        const icon = new St.Icon({
            icon_name: full ? 'user-trash-full' : 'user-trash',
            icon_size: this._textureSize,
        });
        icon.set_size(this._textureSize * this._scale, this._textureSize * this._scale);
        this._createItem(_('Trash'), icon, () => {
            Gio.AppInfo.launch_default_for_uri('trash:///',
                global.create_app_launch_context(0, -1));
            Main.overview.hide();
        });
    }

    _addApp(app) {
        const icon = app.create_icon_texture(this._textureSize);
        icon.set_size(this._textureSize * this._scale, this._textureSize * this._scale);
        const item = this._createItem(app.get_name(), icon,
            (button, it) => this._activate(app, button, it));
        item.app = app;
        item.dot.visible = this._settings.get_boolean('show-indicators') &&
            app.state !== Shell.AppState.STOPPED;
        // Called by AppMenu when it opens a new window
        item.actor.animateLaunch = () => this._bounce(item);

        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        rightClick.connect('recognize', () => this._openMenu(app, item));
        item.actor.add_action(rightClick);
        item.actor.connectObject('popup-menu', () => this._openMenu(app, item), this);
    }

    _activate(app, button, item) {
        const event = Clutter.get_current_event();
        const ctrl = event && (event.get_state() & Clutter.ModifierType.CONTROL_MASK);
        const newWindow = app.state === Shell.AppState.RUNNING &&
            app.can_open_new_window() && (ctrl || button === Clutter.BUTTON_MIDDLE);

        if (!newWindow && !Main.overview.visible && this._minimizeIfFocused(app))
            return;

        if (newWindow || app.state === Shell.AppState.STOPPED)
            this._bounce(item);
        if (newWindow)
            app.open_new_window(-1);
        else
            app.activate();
        Main.overview.hide();
    }

    // Clicking the app that is already in front minimizes its windows
    _minimizeIfFocused(app) {
        if (!this._settings.get_boolean('minimize-on-click'))
            return false;
        const windows = app.get_windows();
        if (!windows.includes(global.display.focus_window))
            return false;
        const workspace = global.workspace_manager.get_active_workspace();
        const targets = windows.filter(w => !w.minimized && w.can_minimize() &&
            w.located_on_workspace(workspace));
        this._updateIconGeometry();
        targets.forEach(w => w.minimize());
        return targets.length > 0;
    }

    _bounce(item) {
        if (this._animTime === 0 || !this._settings.get_boolean('animate-launch'))
            return;
        const [property, direction] = SIDES[this._position].away;
        item.icon.ease({
            [property]: direction * 18 * this._scale,
            duration: 280,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            autoReverse: true,
            repeatCount: 3,
            onStopped: () => (item.icon[property] = 0),
        });
    }

    _openMenu(app, item) {
        this._label.hide();
        if (!item.menu) {
            item.menu = new AppMenu(item.actor, SIDES[this._position].menu, {
                favoritesSection: true,
                showSingleWindows: true,
            });
            item.menu.setApp(app);
            item.menu.connectObject('open-state-changed', (_m, open) => {
                this._menuOpen = open;
                if (!open)
                    this._queueLeaveCheck();
            }, this);
            Main.uiGroup.add_child(item.menu.actor);
            item.manager = new PopupMenu.PopupMenuManager(item.actor);
            item.manager.addMenu(item.menu);
        }
        item.menu.open();
    }

    _toggleApps() {
        const button = Main.overview.dash.showAppsButton;
        if (!Main.overview.visible) {
            Main.overview.show();
            button.checked = true;
        } else if (button.checked) {
            Main.overview.hide();
        } else {
            button.checked = true;
        }
    }

    _syncLabel(item) {
        if (!item.actor.hover || this._menuOpen) {
            this._label.hide();
            return;
        }
        this._label.text = item.name;
        this._label.show();
        this._placeLabel(item);
    }

    _placeLabel(item) {
        const monitor = Main.layoutManager.primaryMonitor;
        const rect = item.screenRect;
        if (!rect)
            return;
        const [, width] = this._label.get_preferred_width(-1);
        const [, height] = this._label.get_preferred_height(-1);
        const space = 6 * this._scale;
        const clamp = (v, low, high) => Math.max(low, Math.min(v, high));

        let x = rect.x + (rect.width - width) / 2;
        let y = rect.y + (rect.height - height) / 2;
        if (this._position === 'bottom')
            y = rect.y - height - space;
        else if (this._position === 'top')
            y = rect.y + rect.height + space;
        else if (this._position === 'left')
            x = rect.x + rect.width + space;
        else
            x = rect.x - width - space;

        this._label.set_position(
            Math.round(clamp(x, monitor.x, monitor.x + monitor.width - width)),
            Math.round(clamp(y, monitor.y, monitor.y + monitor.height - height)));
        Main.uiGroup.set_child_above_sibling(this._label, null);
    }

    // Grows or shrinks the magnification, redrawing the whole dock every frame
    // so that icons, glass and dots always move together
    _animateZoom(target) {
        this._zoomTimeline?.stop();
        this._zoomTimeline = null;
        const from = this._zoom;
        if (from === target || this._animTime === 0) {
            this._zoom = target;
            this._relayout();
            return;
        }
        const timeline = new Clutter.Timeline({
            actor: this._area,
            duration: this._animTime,
            progress_mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        timeline.connect('new-frame', () => {
            this._zoom = from + (target - from) * timeline.get_progress();
            this._relayout();
        });
        timeline.connect('completed', () => {
            this._zoomTimeline = null;
            this._zoom = target;
            this._relayout();
        });
        this._zoomTimeline = timeline;
        timeline.start();
    }

    _onPointer(x, y) {
        if (this._leaveId) {
            GLib.source_remove(this._leaveId);
            this._leaveId = 0;
        }
        const wasInside = this._pointerX !== null;
        const horizontal = this._position === 'top' || this._position === 'bottom';
        // Relative to the middle of the dock, which does not move when the
        // input area changes length
        this._pointerX = horizontal
            ? x - this._area.width / 2
            : y - this._area.height / 2;
        this._zoomPointer = this._pointerX;
        this._relayout();
        if (!wasInside)
            this._animateZoom(1);
        const hovered = this._items.find(i => !i.separator && i.actor.hover);
        if (hovered && this._label.visible)
            this._placeLabel(hovered);
    }

    // A short delay avoids flicker when the pointer crosses between icons
    _queueLeaveCheck() {
        if (this._leaveId)
            GLib.source_remove(this._leaveId);
        this._leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._leaveId = 0;
            if (this._menuOpen)
                return GLib.SOURCE_REMOVE;
            const [px, py] = global.get_pointer();
            const [x, y] = this._area.get_position();
            const inside = px >= x && px <= x + this._area.width &&
                py >= y && py <= y + this._area.height;
            if (!inside) {
                this._pointerX = null;
                this._label.hide();
                this._relayout();
                this._animateZoom(0);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _relayout() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const position = this._position;
        const horizontal = position === 'top' || position === 'bottom';
        const sf = this._scale;
        const size = this._settings.get_int('icon-size') * sf;
        const mag = this._magnification;
        const [pad, gap, margin, dotSpace] = [PAD, GAP, MARGIN, DOT_SPACE].map(v => v * sf);

        // The screen without the top bar
        const panel = Main.layoutManager.panelBox.height;
        const top = monitor.y + panel;
        const height = monitor.height - panel;
        const mainStart = horizontal ? monitor.x : top;
        const mainLength = horizontal ? monitor.width : height;

        const restWidths = this._items.map(i => i.separator ? SEPARATOR * sf : size);
        const restTotal = restWidths.reduce((a, b) => a + b, 0) +
            gap * Math.max(0, this._items.length - 1);
        // Shrink everything if there are too many icons for the screen
        const fit = Math.min(1, (mainLength - 2 * (pad + margin)) / (restTotal + (mag - 1) * size * 3));

        const pointerInside = this._pointerX !== null;
        // Stay on screen until the icons have finished shrinking
        const hovering = pointerInside || this._zoom > 0;
        const wantsHide = this._hideMode === 'always' ||
            (this._hideMode === 'windows' && this._covered);
        const hidden = wantsHide && !hovering && !this._menuOpen && !Main.overview.visible;
        const glassDepth = size * fit + dotSpace + 2 * pad;
        const restDepth = Math.round(glassDepth + margin);
        const restLength = Math.round(restTotal * fit + 2 * pad);

        // Where each icon sits at rest, measured from the dock centre
        let cursor = -restTotal * fit / 2;
        const scales = this._items.map((item, n) => {
            const width = restWidths[n] * fit;
            const center = cursor + width / 2;
            cursor += width + gap * fit;
            if (item.separator || this._zoom === 0)
                return 1;
            const distance = Math.abs(center - this._zoomPointer) / (size * fit * 2.5);
            return distance >= 1 ? 1 : 1 + (mag - 1) * this._zoom * Math.cos(distance * Math.PI / 2) ** 2;
        });

        const widths = restWidths.map((w, n) => w * fit * scales[n]);
        const total = widths.reduce((a, b) => a + b, 0) +
            gap * fit * Math.max(0, this._items.length - 1);

        // The content box always has the magnified size and never moves, so
        // positions inside it stay valid. Only the input area changes size.
        const zoomLength = Math.round(Math.min(mainLength, restLength + (mag - 1) * size * 3));
        const zoomDepth = Math.round(restDepth + size * fit * (mag - 1));
        const areaLength = pointerInside ? zoomLength : restLength;
        const areaDepth = hidden ? Math.max(1, sf) : pointerInside ? zoomDepth : restDepth;
        const centered = length => Math.round(mainStart + (mainLength - length) / 2);

        // A box of the given length and depth against the chosen screen edge
        const onScreen = (main, length, depth) => {
            const edgeTop = position === 'bottom' ? monitor.y + monitor.height - depth : top;
            const edgeLeft = position === 'right' ? monitor.x + monitor.width - depth : monitor.x;
            return horizontal
                ? {x: main, y: edgeTop, width: length, height: depth}
                : {x: edgeLeft, y: main, width: depth, height: length};
        };

        const area = onScreen(centered(areaLength), areaLength, areaDepth);
        const full = onScreen(centered(zoomLength), zoomLength, zoomDepth);
        this._area.set_size(area.width, area.height);
        this._area.set_position(area.x, area.y);
        this._content.set_position(full.x - area.x, full.y - area.y);
        this._content.set_size(full.width, full.height);
        this._restRect = onScreen(
            centered(restLength), restLength, restDepth);

        // The strut has to touch the screen edge, so at the top it includes the panel
        const strutDepth = position === 'top' ? panel + restDepth : restDepth;
        if (horizontal) {
            this._strut.set_position(monitor.x,
                position === 'top' ? monitor.y : monitor.y + monitor.height - strutDepth);
            this._strut.set_size(monitor.width, strutDepth);
        } else {
            this._strut.set_position(
                position === 'left' ? monitor.x : monitor.x + monitor.width - strutDepth,
                monitor.y);
            this._strut.set_size(strutDepth, monitor.height);
        }

        const mode = Clutter.AnimationMode.EASE_OUT_QUAD;
        const move = (actor, props) => {
            actor.set_position(props.x, props.y);
            actor.set_size(props.width, props.height);
        };
        const box = (main, depth, mainSize, depthSize) => {
            const r = orient(position, main, depth, mainSize, depthSize, zoomDepth);
            return {
                x: Math.round(r.x), y: Math.round(r.y),
                width: Math.round(r.width), height: Math.round(r.height),
            };
        };

        if (hidden !== this._hidden) {
            this._hidden = hidden;
            const [property, direction] = SIDES[position].away;
            this._content.visible = true;
            this._content.ease({
                [property]: hidden ? -direction * restDepth : 0,
                opacity: hidden ? 0 : 255,
                duration: this._animTime,
                mode,
                onComplete: () => (this._content.visible = !this._hidden),
            });
        }

        move(this._glass, box((zoomLength - total) / 2 - pad, margin, total + 2 * pad, glassDepth));

        let main = (zoomLength - total) / 2;
        const baseDepth = margin + pad;
        this._items.forEach((item, n) => {
            const width = widths[n];
            if (item.separator) {
                move(item.actor, box(main + width / 2, baseDepth, Math.max(1, sf), size * fit));
            } else {
                const iconSize = size * fit * scales[n];
                const depth = iconSize + dotSpace;
                const texture = this._textureSize * sf;
                const rect = box(main, baseDepth, width, depth);
                move(item.actor, rect);
                item.screenRect = {...rect, x: full.x + rect.x, y: full.y + rect.y};
                item.iconRect = item.screenRect;

                const icon = orient(position, (width - texture) / 2, dotSpace, texture, texture, depth);
                item.icon.set_position(icon.x, icon.y);
                item.icon.set_scale(iconSize / texture, iconSize / texture);
                const dot = orient(position, (width - DOT * sf) / 2, 0, DOT * sf, DOT * sf, depth);
                item.dot.set_size(dot.width, dot.height);
                item.dot.set_position(dot.x, dot.y);
            }
            main += width + gap * fit;
        });

        if (!hovering)
            this._queueOverlapCheck();
    }

    _updateGlass() {
        const dark = St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK;
        const alpha = this._settings.get_double('glass-opacity');
        const base = dark ? '30,30,36' : '245,245,250';
        const ink = dark ? '255,255,255' : '40,40,45';

        this._glass.set_style(
            `background-color: rgba(${base},${alpha});` +
            `border-color: rgba(255,255,255,${dark ? 0.22 : 0.65});` +
            'box-shadow: 0 6px 18px rgba(0,0,0,0.28);');
        this._items.forEach(i => {
            if (i.separator)
                i.actor.set_style(`background-color: rgba(${ink},0.28);`);
            else
                i.dot.set_style(`background-color: rgba(${ink},0.85);`);
        });

        // Shell blur is rectangular (corners are not rounded), so it is optional
        this._glass.remove_effect_by_name('blur');
        if (this._settings.get_boolean('blur')) {
            this._glass.add_effect_with_name('blur', new Shell.BlurEffect({
                mode: Shell.BlurMode.BACKGROUND,
                radius: 30 * this._scale,
                brightness: 1,
            }));
        }
    }

    _clearItems() {
        this._label.hide();
        this._menuOpen = false;
        this._items.forEach(item => {
            item.menu?.disconnectObject(this);
            item.menu?.destroy();
            item.actor.disconnectObject(this);
            item.actor.destroy();
        });
        this._items = [];
    }

    destroy() {
        if (this._redisplayId)
            GLib.source_remove(this._redisplayId);
        if (this._leaveId)
            GLib.source_remove(this._leaveId);
        this._redisplayId = this._leaveId = 0;

        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        global.get_window_actors().forEach(a => a.meta_window.disconnectObject(this));
        Main.layoutManager.panelBox.disconnectObject(this);

        Shell.AppSystem.get_default().disconnectObject(this);
        AppFavorites.getAppFavorites().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        St.Settings.get().disconnectObject(this);
        this._settings.disconnectObject(this);
        this._trashMonitor?.disconnectObject(this);
        this._trashMonitor?.cancel();

        this._clearItems();
        if (this._overlapId)
            GLib.source_remove(this._overlapId);
        this._overlapId = 0;
        this._zoomTimeline?.stop();
        this._zoomTimeline?.run_dispose();
        this._zoomTimeline = null;
        this._content?.remove_all_transitions();
        this._removeChrome();
        this._glass?.destroy();
        this._glass = null;
        this._content?.destroy();
        this._content = null;
        this._label?.destroy();
        this._label = null;
        this._area?.destroy();
        this._area = null;
        this._strut?.destroy();
        this._strut = null;
    }
}

export default class MacDockExtension extends Extension {
    enable() {
        // The original dash keeps its space in the overview, where our dock sits
        this._dock = new MacDock(this.getSettings());
        this._dashWasVisible = Main.overview.dash.visible;
        Main.overview.dash.hide();
        Main.overview.connectObject(
            'shown', () => this._dock._relayout(),
            'hidden', () => this._dock._relayout(), this);
    }

    disable() {
        Main.overview.disconnectObject(this);
        this._dock?.destroy();
        this._dock = null;
        Main.overview.dash.visible = this._dashWasVisible;
    }
}
