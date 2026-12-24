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
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';

const PAD = 8;
const GAP = 6;
const DOT = 4;
const DOT_SPACE = 6;
const MARGIN = 8;
const SEPARATOR = 14;
const SPACER_EXTRA = 28;
const ANIM = 160;
const MAX_RECENT = 3;
const MAX_DOWNLOADS = 6;
const PREVIEW_W = 160;
const PREVIEW_H = 100;

const SIDES = {
    bottom: {menu: St.Side.BOTTOM, pivot: [0.5, 1], away: ['translation_y', -1]},
    top: {menu: St.Side.TOP, pivot: [0.5, 0], away: ['translation_y', 1]},
    left: {menu: St.Side.LEFT, pivot: [0, 0.5], away: ['translation_x', 1]},
    right: {menu: St.Side.RIGHT, pivot: [1, 0.5], away: ['translation_x', -1]},
};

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
        this._zoomPointer = 0;
        this._zoom = 0;
        this._zoomTimeline = null;
        this._menuOpen = false;
        this._dragging = false;
        this._dragTargetIndex = -1;
        this._dragDroppedInside = false;
        this._draggedAppId = null;
        this._redisplayId = 0;
        this._leaveId = 0;
        this._overlapId = 0;
        this._previewId = 0;
        this._previewHideId = 0;
        this._previewApp = null;
        this._covered = false;
        this._hidden = false;
        this._restRect = null;
        this._currentMonitorIndex = Main.layoutManager.primaryIndex;
        this._badges = new Map();
        this._progressMap = new Map();
        this._unitySubId = 0;

        this._strut = new St.Widget();
        this._area = new St.Widget({reactive: true, track_hover: true});
        this._content = new St.Widget({reactive: true});
        this._content._delegate = this;
        this._area.add_child(this._content);
        this._glass = new St.Widget({style_class: 'macdock-glass'});
        this._content.add_child(this._glass);

        this._label = new St.Label({style_class: 'dash-label', visible: false});
        Main.uiGroup.add_child(this._label);

        this._previewBox = new St.BoxLayout({
            style_class: 'macdock-preview-box',
            reactive: true,
            visible: false,
            orientation: Clutter.Orientation.HORIZONTAL,
            style: 'background-color: rgba(28,28,32,0.88); border: 1px solid rgba(255,255,255,0.22); border-radius: 14px; padding: 8px; spacing: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.45);',
        });
        this._previewBox.connect('notify::hover', () => {
            if (this._previewBox.hover)
                this._cancelHidePreview();
            else
                this._scheduleHidePreview();
        });
        Main.uiGroup.add_child(this._previewBox);

        this._downloadsBox = new St.BoxLayout({
            style_class: 'macdock-downloads-box',
            reactive: true,
            visible: false,
            orientation: Clutter.Orientation.VERTICAL,
            style: 'background-color: rgba(28,28,32,0.9); border: 1px solid rgba(255,255,255,0.24); border-radius: 14px; padding: 8px; spacing: 4px; box-shadow: 0 10px 28px rgba(0,0,0,0.5);',
        });
        Main.uiGroup.add_child(this._downloadsBox);

        const motion = new Clutter.MotionController();
        motion.connect('enter', (_c, _sprite, x, y) => this._onPointer(x, y));
        motion.connect('motion', (_c, _sprite, x, y) => this._onPointer(x, y));
        motion.connect('leave', () => this._queueLeaveCheck());
        this._area.add_action(motion);

        this._addChrome();

        // Unity Launcher API DBus listener for Live Progress Bars & Badges
        this._unitySubId = Gio.DBus.session.signal_subscribe(
            null,
            'com.canonical.Unity.LauncherEntry',
            'Update',
            null,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [appUri, props] = params.deep_unpack();
                const desktopId = appUri.replace(/^application:\/\//, '');
                const progress = props['progress']?.unpack?.();
                const visible = props['progress-visible']?.unpack?.();
                if (visible === false) {
                    this._progressMap.delete(desktopId);
                } else if (typeof progress === 'number') {
                    this._progressMap.set(desktopId, Math.max(0, Math.min(1, progress)));
                }
                const count = props['count']?.unpack?.();
                const countVisible = props['count-visible']?.unpack?.();
                if (countVisible === false) {
                    this._badges.delete(desktopId);
                } else if (typeof count === 'number' && count > 0) {
                    this._badges.set(desktopId, count);
                }
                this._updateBadges();
                this._relayout();
            }
        );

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

        if (Main.messageTray) {
            Main.messageTray.connectObject(
                'source-added', (_t, source) => this._trackNotificationSource(source),
                'source-removed', (_t, source) => this._untrackNotificationSource(source),
                this);
            Main.messageTray.getSources().forEach(s => this._trackNotificationSource(s));
        }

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
            'switch-workspace', () => {
                this._queueRedisplay();
                this._queueOverlapCheck();
            }, this);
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
            this._updateGlass();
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

    _getBool(key, fallback) {
        try {
            return this._settings.settings_schema.has_key(key)
                ? this._settings.get_boolean(key)
                : fallback;
        } catch {
            return fallback;
        }
    }

    get _isolateWorkspaces() { return this._getBool('isolate-workspaces', false); }
    get _followMonitor() { return this._getBool('follow-monitor', false); }
    get _liquidGlass() { return this._getBool('liquid-glass', true); }
    get _showDownloads() { return this._getBool('show-downloads', true); }
    get _animatedTooltip() { return this._getBool('animated-tooltip', true); }
    get _showSpacers() { return this._getBool('show-spacers', false); }
    get _showProgressBar() { return this._getBool('progress-bar', true); }

    get _activeMonitor() {
        if (this._followMonitor && Main.layoutManager.monitors.length > 1) {
            const [px, py] = global.get_pointer();
            const mon = Main.layoutManager.findMonitorForPoint(px, py);
            if (mon) {
                this._currentMonitorIndex = mon.index;
                return mon;
            }
        }
        return Main.layoutManager.primaryMonitor;
    }

    _trackNotificationSource(source) {
        const update = () => {
            const app = source.app || source._app;
            if (!app) return;
            const id = app.get_id();
            const count = source.notifications ? source.notifications.length : 0;
            if (count > 0) this._badges.set(id, count);
            else this._badges.delete(id);
            this._updateBadges();
        };
        source.connectObject(
            'notification-added', update,
            'notification-removed', update,
            'destroy', () => {
                const app = source.app || source._app;
                if (app) {
                    this._badges.delete(app.get_id());
                    this._updateBadges();
                }
            }, this);
        update();
    }

    _untrackNotificationSource(source) {
        source.disconnectObject(this);
        const app = source.app || source._app;
        if (app) {
            this._badges.delete(app.get_id());
            this._updateBadges();
        }
    }

    _updateBadges() {
        this._items.forEach(item => {
            if (!item.app || !item.badge) return;
            const count = this._badges.get(item.app.get_id()) || 0;
            if (count > 0) {
                item.badge.text = count > 99 ? '99+' : String(count);
                item.badge.show();
            } else {
                item.badge.hide();
            }
        });
    }

    _getAppWindows(app) {
        const windows = app.get_windows();
        if (!this._isolateWorkspaces) return windows;
        const workspace = global.workspace_manager.get_active_workspace();
        return windows.filter(w => w.located_on_workspace(workspace));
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

    get _scale() { return St.ThemeContext.get_for_stage(global.stage).scale_factor; }

    get _magnification() {
        const {reducedMotion} = St.Settings.get();
        if (this._dragging || !this._settings.get_boolean('magnify') || reducedMotion === St.ReducedMotion.REDUCE)
            return 1;
        return this._settings.get_double('magnification');
    }

    get _textureSize() {
        const {reducedMotion} = St.Settings.get();
        const mag = (!this._settings.get_boolean('magnify') || reducedMotion === St.ReducedMotion.REDUCE)
            ? 1 : this._settings.get_double('magnification');
        return Math.round(this._settings.get_int('icon-size') * mag);
    }

    get _animTime() {
        return St.Settings.get().reducedMotion === St.ReducedMotion.REDUCE ? 0 : ANIM;
    }

    _getAppFromDragSource(source) {
        if (!source) return null;
        if (source.app instanceof Shell.App) return source.app;
        if (source._delegate?.app instanceof Shell.App) return source._delegate.app;
        return null;
    }

    _computeDropIndex(x, y) {
        const favoriteItems = this._items.filter(i => i.isFavorite && i.app);
        const horizontal = this._position === 'top' || this._position === 'bottom';
        const pointerMain = horizontal ? x : y;
        let targetIndex = favoriteItems.length;
        for (let i = 0; i < favoriteItems.length; i++) {
            const actor = favoriteItems[i].actor;
            const itemCenter = horizontal
                ? actor.x + actor.width / 2
                : actor.y + actor.height / 2;
            if (pointerMain < itemCenter) {
                targetIndex = i;
                break;
            }
        }
        return targetIndex;
    }

    handleDragOver(source, _actor, x, y, _time) {
        const app = this._getAppFromDragSource(source);
        if (!app) return DND.DragMotionResult.NO_DROP;
        const targetIndex = this._computeDropIndex(x, y);
        if (targetIndex !== this._dragTargetIndex) {
            this._dragTargetIndex = targetIndex;
            this._relayout();
        }
        return source._isMacDockFavorite
            ? DND.DragMotionResult.MOVE_DROP
            : DND.DragMotionResult.COPY_DROP;
    }

    acceptDrop(source, _actor, x, y, _time) {
        const app = this._getAppFromDragSource(source);
        if (!app) return false;
        this._dragDroppedInside = true;
        const targetIndex = this._computeDropIndex(x, y);
        this._dragTargetIndex = -1;
        const appFavorites = AppFavorites.getAppFavorites();
        const favorites = appFavorites.getFavorites();
        const appId = app.get_id();
        const currentIndex = favorites.findIndex(a => a.get_id() === appId);
        let finalIndex = targetIndex;
        if (currentIndex !== -1) {
            if (finalIndex > currentIndex) finalIndex--;
            if (currentIndex !== finalIndex)
                appFavorites.moveFavoriteToPos(appId, Math.max(0, finalIndex));
        } else {
            appFavorites.addFavoriteAtPos(appId, Math.max(0, finalIndex));
        }
        return true;
    }

    _onAppStateChanged(app) {
        if (app.state === Shell.AppState.STOPPED && this._settings.get_boolean('show-recent')) {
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

    _queueOverlapCheck() {
        if (this._overlapId) return;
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
        if (!dock) return false;
        const monitor = this._activeMonitor;
        if (!monitor) return false;
        const workspace = global.workspace_manager.get_active_workspace();
        const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
            Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];

        return global.get_window_actors().some(actor => {
            const window = actor.meta_window;
            if (window.minimized || !window.located_on_workspace(workspace) ||
                window.get_monitor() !== monitor.index ||
                !types.includes(window.get_window_type()))
                return false;
            if (window.is_fullscreen() || window.maximized_vertically)
                return true;
            const r = window.get_frame_rect();
            return r.x < dock.x + dock.width && r.x + r.width > dock.x &&
                r.y < dock.y + dock.height && r.y + r.height > dock.y;
        });
    }

    _updateIconGeometry() {
        this._items.forEach(item => {
            if (!item.app || !item.iconRect) return;
            const rect = new Mtk.Rectangle(item.iconRect);
            item.app.get_windows().forEach(w => w.set_icon_geometry(rect));
        });
    }

    _queueRedisplay() {
        if (this._redisplayId) return;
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
            .filter(a => !ids.has(a.get_id()))
            .filter(a => !this._isolateWorkspaces || this._getAppWindows(a).length > 0);
        const appsAtEnd = this._settings.get_string('apps-position') === 'end';
        const addAppsButton = () => this._addButton(_('Apps'), 'view-app-grid-symbolic', () => this._toggleApps());

        if (!appsAtEnd) addAppsButton();
        favorites.forEach(app => this._addApp(app, true));
        if (running.length > 0) {
            this._addSeparator();
            running.forEach(app => this._addApp(app, false));
        }
        const recent = this._recentApps(ids, running);
        if (recent.length > 0) {
            this._addSeparator();
            recent.forEach(app => this._addApp(app, false));
        }
        if (this._showDownloads || this._settings.get_boolean('show-trash')) {
            this._addSeparator();
            if (this._showDownloads) this._addDownloadsStack();
            if (this._settings.get_boolean('show-trash')) this._addTrash();
        }
        if (appsAtEnd) addAppsButton();

        this._updateBadges();
        this._updateGlass();
        this._relayout();
        this._queueOverlapCheck();
    }

    _recentApps(favoriteIds, running) {
        if (!this._settings.get_boolean('show-recent')) return [];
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
        const badge = new St.Label({
            style_class: 'macdock-badge',
            visible: false,
            style: 'background-color: #ff3b30; color: white; font-size: 10px; font-weight: bold; border-radius: 99px; padding: 1px 5px; min-width: 14px; text-align: center;',
        });
        const progressBg = new St.Widget({
            visible: false,
            style: 'background-color: rgba(255,255,255,0.25); border-radius: 3px;',
        });
        const progressFill = new St.Widget({
            style: 'background-color: #0a84ff; border-radius: 3px;',
        });
        progressBg.add_child(progressFill);

        icon.set_pivot_point(...SIDES[this._position].pivot);
        content.add_child(icon);
        content.add_child(dot);
        content.add_child(badge);
        content.add_child(progressBg);
        actor.set_child(content);
        content.set({x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL});

        const item = {actor, icon, dot, badge, progressBg, progressFill, name, menu: null, isFavorite: false};
        actor.connect('clicked', (_a, button) => {
            if (this._dragging) return;
            this._hideLabel();
            this._hidePreview();
            onClick(button, item);
        });
        actor.connect('notify::hover', () => {
            this._syncLabel(item);
            if (item.app && actor.hover && !this._menuOpen && !this._dragging) {
                this._scheduleShowPreview(item);
            } else if (!actor.hover) {
                this._scheduleHidePreview();
            }
        });
        this._content.add_child(actor);
        this._items.push(item);
        return item;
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

    _addDownloadsStack() {
        const icon = new St.Icon({icon_name: 'folder-download', icon_size: this._textureSize});
        icon.set_size(this._textureSize * this._scale, this._textureSize * this._scale);
        this._createItem(_('Downloads'), icon, (_btn, item) => this._toggleDownloadsPopup(item));
    }

 _toggleDownloadsPopup(item) {
        if (this._downloadsBox.visible) {
            this._downloadsBox.hide();
            this._downloadsBox.destroy_all_children();
            return;
        }
        this._hidePreview();
        this._hideLabel();
        this._downloadsBox.destroy_all_children();

        const dark = St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK;
        const bg = dark ? 'rgba(30,30,34,0.88)' : 'rgba(248,248,252,0.92)';
        const border = dark ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.10)';
        const text = dark ? '#f5f5f7' : '#1d1d1f';
        const subText = dark ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.50)';
        const sepColor = dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)';
        const hoverBg = dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)';

        this._downloadsBox.set_style(
            `background-color: ${bg}; border: 1px solid ${border}; ` +
            'border-radius: 18px; padding: 10px; spacing: 2px; min-width: 280px; ' +
            `box-shadow: 0 12px 32px rgba(0,0,0,${dark ? 0.45 : 0.18});`
        );

        const dirPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        const dir = Gio.File.new_for_path(dirPath);

        const header = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            style: 'padding: 2px 8px 6px 8px;',
        });
        header.add_child(new St.Label({
            text: _('Downloads'),
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            style: `color: ${subText}; font-size: 11px; font-weight: 700;`,
        }));
        this._downloadsBox.add_child(header);

        const files = [];
        try {
            const enumerator = dir.enumerate_children(
                'standard::name,standard::icon,time::modified,standard::type',
                Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                const name = info.get_name();
                if (name.startsWith('.')) continue;
                files.push({
                    name,
                    icon: info.get_icon(),
                    mtime: info.get_attribute_uint64('time::modified'),
                    uri: dir.get_child(name).get_uri(),
                });
            }
            enumerator.close(null);
        } catch (e) {
            console.warn(`Mac Dock: cannot read Downloads: ${e.message}`);
        }

        files.sort((a, b) => b.mtime - a.mtime);
        const recent = files.slice(0, MAX_DOWNLOADS);

        if (recent.length === 0) {
            this._downloadsBox.add_child(new St.Label({
                text: _('Empty folder'),
                x_align: Clutter.ActorAlign.START,
                style: `color: ${subText}; font-size: 12px; padding: 10px 8px;`,
            }));
        } else {
            recent.forEach(f => {
                const rowContent = new St.BoxLayout({
                    orientation: Clutter.Orientation.HORIZONTAL,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: 'spacing: 10px;',
                });
                rowContent.add_child(new St.Icon({
                    gicon: f.icon || Gio.ThemedIcon.new('text-x-generic'),
                    icon_size: 22,
                }));
                rowContent.add_child(new St.Label({
                    text: f.name.length > 30 ? `${f.name.slice(0, 27)}…` : f.name,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `color: ${text}; font-size: 12.5px; font-weight: 500;`,
                }));

                const row = new St.Button({
                    reactive: true,
                    track_hover: true,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                    style: 'border-radius: 10px; padding: 6px 8px;',
                    child: rowContent,
                });
                row.connect('notify::hover', () => {
                    row.set_style(row.hover
                        ? `border-radius: 10px; padding: 6px 8px; background-color: ${hoverBg};`
                        : 'border-radius: 10px; padding: 6px 8px;');
                });
                row.connect('clicked', () => {
                    Gio.AppInfo.launch_default_for_uri(f.uri, global.create_app_launch_context(0, -1));
                    this._downloadsBox.hide();
                });
                this._downloadsBox.add_child(row);
            });
        }

        const sep = new St.Widget({
            style: `height: 1px; background-color: ${sepColor}; margin: 6px 6px 4px 6px;`,
        });
        this._downloadsBox.add_child(sep);

        const openContent = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 8px;',
        });
        openContent.add_child(new St.Label({
            text: _('Open in Files'),
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            style: `color: ${text}; font-size: 12px; font-weight: 600;`,
        }));
        openContent.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            icon_size: 14,
            style: `color: ${subText};`,
        }));

        const openFolderBtn = new St.Button({
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style: 'border-radius: 10px; padding: 7px 8px;',
            child: openContent,
        });
        openFolderBtn.connect('notify::hover', () => {
            openFolderBtn.set_style(openFolderBtn.hover
                ? `border-radius: 10px; padding: 7px 8px; background-color: ${hoverBg};`
                : 'border-radius: 10px; padding: 7px 8px;');
        });
        openFolderBtn.connect('clicked', () => {
            Gio.AppInfo.launch_default_for_uri(dir.get_uri(), global.create_app_launch_context(0, -1));
            this._downloadsBox.hide();
        });
        this._downloadsBox.add_child(openFolderBtn);

        this._downloadsBox.show();
        const monitor = this._activeMonitor;
        const rect = item.screenRect;
        if (!monitor || !rect) return;
        const [, bw] = this._downloadsBox.get_preferred_width(-1);
        const [, bh] = this._downloadsBox.get_preferred_height(-1);
        const space = 12 * this._scale;
        const clamp = (v, low, high) => Math.max(low, Math.min(v, high));
        let x = rect.x + (rect.width - bw) / 2;
        let y = rect.y - bh - space;
        if (this._position === 'top') y = rect.y + rect.height + space;
        else if (this._position === 'left') { x = rect.x + rect.width + space; y = rect.y + (rect.height - bh) / 2; }
        else if (this._position === 'right') { x = rect.x - bw - space; y = rect.y + (rect.height - bh) / 2; }

        this._downloadsBox.set_position(
            Math.round(clamp(x, monitor.x + 8, monitor.x + monitor.width - bw - 8)),
            Math.round(clamp(y, monitor.y + 8, monitor.y + monitor.height - bh - 8)));
        Main.uiGroup.set_child_above_sibling(this._downloadsBox, null);
    }
    _addTrash() {
        let full = false;
        try {
            const children = this._trash.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            full = children.next_file(null) !== null;
            children.close(null);
        } catch {}
        const icon = new St.Icon({
            icon_name: full ? 'user-trash-full' : 'user-trash',
            icon_size: this._textureSize,
        });
        icon.set_size(this._textureSize * this._scale, this._textureSize * this._scale);
        this._createItem(_('Trash'), icon, () => {
            Gio.AppInfo.launch_default_for_uri('trash:///', global.create_app_launch_context(0, -1));
            Main.overview.hide();
        });
    }

    _addApp(app, isFavorite = false) {
        const icon = app.create_icon_texture(this._textureSize);
        icon.set_size(this._textureSize * this._scale, this._textureSize * this._scale);
        const item = this._createItem(app.get_name(), icon, (button, it) => this._activate(app, button, it));
        item.app = app;
        item.isFavorite = isFavorite;
        const appWindows = this._isolateWorkspaces ? this._getAppWindows(app) : app.get_windows();
        item.dot.visible = this._settings.get_boolean('show-indicators') && appWindows.length > 0;
        item.actor.animateLaunch = () => this._bounce(item);

        item.actor.connect('scroll-event', (_a, event) => {
            const dir = event.get_scroll_direction();
            const windows = this._getAppWindows(app);
            if (windows.length === 0) return Clutter.EVENT_PROPAGATE;
            let step = 0;
            if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) step = -1;
            else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) step = 1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (Math.abs(dy) < 0.2) return Clutter.EVENT_PROPAGATE;
                step = dy > 0 ? 1 : -1;
            } else return Clutter.EVENT_PROPAGATE;

            const focusIdx = windows.indexOf(global.display.focus_window);
            const target = windows[(focusIdx + step + windows.length) % windows.length];
            if (target.minimized) target.unminimize();
            target.activate(global.get_current_time());
            return Clutter.EVENT_STOP;
        });

        if (isFavorite) {
            item.actor._delegate = {
                app,
                _isMacDockFavorite: true,
                getDragActor: () => {
                    const iconSize = this._settings.get_int('icon-size');
                    const dragIcon = app.create_icon_texture(iconSize);
                    dragIcon.set_size(iconSize * this._scale, iconSize * this._scale);
                    dragIcon.set_opacity(230);
                    return dragIcon;
                },
                getDragActorSource: () => item.icon,
                acceptDrop: () => false,
            };
            const draggable = DND.makeDraggable(item.actor, {dragActorOpacity: 230, restoreOnSuccess: false});
            draggable.connect('drag-begin', () => {
                this._dragging = true;
                this._dragDroppedInside = false;
                this._draggedAppId = app.get_id();
                this._dragTargetIndex = -1;
                this._hideLabel();
                this._hidePreview();
                item.actor.opacity = 60;
                this._zoomTimeline?.stop();
                this._zoomTimeline = null;
                this._zoom = 0;
                this._pointerX = null;
                this._relayout();
            });
            const endDrag = () => {
                const wasDraggedOut = this._dragging && !this._dragDroppedInside && this._draggedAppId;
                const draggedId = this._draggedAppId;
                this._dragging = false;
                this._dragTargetIndex = -1;
                this._draggedAppId = null;
                if (wasDraggedOut) {
                    const [px, py] = global.get_pointer();
                    const [gx, gy] = this._glass.get_transformed_position();
                    const gw = this._glass.width;
                    const gh = this._glass.height;
                    const pad = 60 * this._scale;
                    if (px < gx - pad || px > gx + gw + pad || py < gy - pad || py > gy + gh + pad)
                        AppFavorites.getAppFavorites().removeFavorite(draggedId);
                }
                if (item.actor) item.actor.opacity = 255;
                this._queueLeaveCheck();
                this._relayout();
            };
            draggable.connect('drag-end', endDrag);
            draggable.connect('drag-cancelled', endDrag);
            item._draggable = draggable;
        }

        const rightClick = new Clutter.ClickGesture({required_button: Clutter.BUTTON_SECONDARY, recognize_on_press: true});
        rightClick.connect('recognize', () => this._openMenu(app, item));
        item.actor.add_action(rightClick);
        item.actor.connect('popup-menu', () => this._openMenu(app, item));
    }

    _scheduleShowPreview(item) {
        this._cancelHidePreview();
        if (this._previewId) GLib.source_remove(this._previewId);
        this._previewId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
            this._previewId = 0;
            if (!item.actor.hover || this._menuOpen || this._dragging) return GLib.SOURCE_REMOVE;
            const windows = this._getAppWindows(item.app);
            if (windows.length > 0) this._showPreview(item, windows);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHidePreview() {
        if (this._previewHideId) {
            GLib.source_remove(this._previewHideId);
            this._previewHideId = 0;
        }
    }

    _scheduleHidePreview() {
        this._cancelHidePreview();
        if (this._previewId) {
            GLib.source_remove(this._previewId);
            this._previewId = 0;
        }
        this._previewHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            this._previewHideId = 0;
            if (!this._previewBox.hover) this._hidePreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hidePreview() {
        this._cancelHidePreview();
        if (this._previewId) {
            GLib.source_remove(this._previewId);
            this._previewId = 0;
        }
        this._previewBox.hide();
        this._previewBox.destroy_all_children();
        this._previewApp = null;
    }

    _showPreview(item, windows) {
        this._hideLabel();
        this._downloadsBox.hide();
        this._previewBox.destroy_all_children();
        this._previewApp = item.app;

        const sf = this._scale;
        const pw = PREVIEW_W * sf;
        const ph = PREVIEW_H * sf;

        windows.slice(0, 6).forEach(win => {
            const card = new St.Button({
                reactive: true,
                track_hover: true,
                style: 'border-radius: 10px; padding: 6px; background-color: rgba(255,255,255,0.06);',
            });
            const vbox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 4px;'});
            const winActor = win.get_compositor_private();
            const thumbContainer = new St.Bin({width: pw, height: ph, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            if (winActor && winActor.width > 0 && winActor.height > 0) {
                const scale = Math.min(pw / winActor.width, ph / winActor.height);
                thumbContainer.set_child(new Clutter.Clone({
                    source: winActor,
                    width: Math.round(winActor.width * scale),
                    height: Math.round(winActor.height * scale),
                }));
            }
            const titleRow = new St.BoxLayout({orientation: Clutter.Orientation.HORIZONTAL, style: 'spacing: 6px;'});
            titleRow.add_child(new St.Label({text: (win.get_title() || item.name).slice(0, 22), x_expand: true, style: 'color: white; font-size: 11px;'}));
            const closeBtn = new St.Button({
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12, style: 'color: #ddd;'}),
                style: 'border-radius: 99px; padding: 2px; background-color: rgba(255,59,48,0.65);',
            });
            closeBtn.connect('clicked', () => { win.delete(global.get_current_time()); this._hidePreview(); return Clutter.EVENT_STOP; });
            titleRow.add_child(closeBtn);
            vbox.add_child(thumbContainer);
            vbox.add_child(titleRow);
            card.set_child(vbox);
            card.connect('clicked', () => { if (win.minimized) win.unminimize(); win.activate(global.get_current_time()); this._hidePreview(); });
            this._previewBox.add_child(card);
        });

        this._previewBox.show();
        const monitor = this._activeMonitor;
        const rect = item.screenRect;
        if (!monitor || !rect) return;
        const [, bw] = this._previewBox.get_preferred_width(-1);
        const [, bh] = this._previewBox.get_preferred_height(-1);
        const space = 10 * sf;
        const clamp = (v, low, high) => Math.max(low, Math.min(v, high));
        let x = rect.x + (rect.width - bw) / 2;
        let y = rect.y + (rect.height - bh) / 2;
        if (this._position === 'bottom') y = rect.y - bh - space;
        else if (this._position === 'top') y = rect.y + rect.height + space;
        else if (this._position === 'left') x = rect.x + rect.width + space;
        else x = rect.x - bw - space;
        this._previewBox.set_position(
            Math.round(clamp(x, monitor.x + 8, monitor.x + monitor.width - bw - 8)),
            Math.round(clamp(y, monitor.y + 8, monitor.y + monitor.height - bh - 8)));
        Main.uiGroup.set_child_above_sibling(this._previewBox, null);
    }

    _activate(app, button, item) {
        const event = Clutter.get_current_event();
        const ctrl = event && (event.get_state() & Clutter.ModifierType.CONTROL_MASK);
        const newWindow = app.state === Shell.AppState.RUNNING &&
            app.can_open_new_window() && (ctrl || button === Clutter.BUTTON_MIDDLE);
        if (!newWindow && !Main.overview.visible && this._minimizeIfFocused(app)) return;
        if (newWindow || app.state === Shell.AppState.STOPPED) this._bounce(item);
        if (newWindow) app.open_new_window(-1);
        else app.activate();
        Main.overview.hide();
    }

    _minimizeIfFocused(app) {
        if (!this._settings.get_boolean('minimize-on-click')) return false;
        const windows = this._getAppWindows(app);
        if (!windows.includes(global.display.focus_window)) return false;
        const workspace = global.workspace_manager.get_active_workspace();
        const targets = windows.filter(w => !w.minimized && w.can_minimize() && w.located_on_workspace(workspace));
        this._updateIconGeometry();
        targets.forEach(w => w.minimize());
        return targets.length > 0;
    }

    _bounce(item) {
        if (this._animTime === 0 || !this._settings.get_boolean('animate-launch')) return;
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
        this._hideLabel();
        this._hidePreview();
        this._downloadsBox.hide();
        if (!item.menu) {
            item.menu = new AppMenu(item.actor, SIDES[this._position].menu, {favoritesSection: true, showSingleWindows: true});
            item.menu.setApp(app);
            item.menu.connect('open-state-changed', (_m, open) => {
                this._menuOpen = open;
                if (!open) this._queueLeaveCheck();
            });
            Main.uiGroup.add_child(item.menu.actor);
            item.manager = new PopupMenu.PopupMenuManager(item.actor);
            item.manager.addMenu(item.menu);
        }
        item.menu.open();
    }

    _toggleApps() {
        const button = Main.overview.dash.showAppsButton;
        if (!Main.overview.visible) { Main.overview.show(); button.checked = true; }
        else if (button.checked) Main.overview.hide();
        else button.checked = true;
    }

    _hideLabel() {
        this._label.remove_all_transitions();
        this._label.hide();
    }

    _syncLabel(item) {
        if (!item.actor.hover || this._menuOpen || this._dragging || this._previewBox.visible || this._downloadsBox.visible) {
            this._hideLabel();
            return;
        }
        this._label.text = item.name;
        if (this._animatedTooltip && this._animTime > 0) {
            this._label.set_style(
                'background-color: rgba(30,30,36,0.82); border: 1px solid rgba(255,255,255,0.22); ' +
                'border-radius: 99px; padding: 4px 12px; color: white; font-weight: 600; font-size: 12px; ' +
                'box-shadow: 0 4px 14px rgba(0,0,0,0.35);');
            this._label.opacity = 0;
            this._label.show();
            this._placeLabel(item);
            this._label.ease({opacity: 255, duration: 130, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            this._label.set_style(null);
            this._label.opacity = 255;
            this._label.show();
            this._placeLabel(item);
        }
    }

    _placeLabel(item) {
        const monitor = this._activeMonitor;
        const rect = item.screenRect;
        if (!monitor || !rect) return;
        const [, width] = this._label.get_preferred_width(-1);
        const [, height] = this._label.get_preferred_height(-1);
        const space = 8 * this._scale;
        const clamp = (v, low, high) => Math.max(low, Math.min(v, high));
        let x = rect.x + (rect.width - width) / 2;
        let y = rect.y + (rect.height - height) / 2;
        if (this._position === 'bottom') y = rect.y - height - space;
        else if (this._position === 'top') y = rect.y + rect.height + space;
        else if (this._position === 'left') x = rect.x + rect.width + space;
        else x = rect.x - width - space;
        this._label.set_position(
            Math.round(clamp(x, monitor.x, monitor.x + monitor.width - width)),
            Math.round(clamp(y, monitor.y, monitor.y + monitor.height - height)));
        Main.uiGroup.set_child_above_sibling(this._label, null);
    }

    _animateZoom(target) {
        this._zoomTimeline?.stop();
        this._zoomTimeline = null;
        const from = this._zoom;
        if (from === target || this._animTime === 0 || this._dragging) {
            this._zoom = this._dragging ? 0 : target;
            this._relayout();
            return;
        }
        const timeline = new Clutter.Timeline({actor: this._area, duration: this._animTime, progress_mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        timeline.connect('new-frame', () => { this._zoom = from + (target - from) * timeline.get_progress(); this._relayout(); });
        timeline.connect('completed', () => { this._zoomTimeline = null; this._zoom = target; this._relayout(); });
        this._zoomTimeline = timeline;
        timeline.start();
    }

    _onPointer(x, y) {
        if (this._dragging) return;
        if (this._leaveId) { GLib.source_remove(this._leaveId); this._leaveId = 0; }
        const wasInside = this._pointerX !== null;
        const horizontal = this._position === 'top' || this._position === 'bottom';
        this._pointerX = horizontal ? x - this._area.width / 2 : y - this._area.height / 2;
        this._zoomPointer = this._pointerX;
        this._relayout();
        if (!wasInside) this._animateZoom(1);
        const hovered = this._items.find(i => !i.separator && i.actor.hover);
        if (hovered && this._label.visible) this._placeLabel(hovered);
    }

    _queueLeaveCheck() {
        if (this._leaveId) GLib.source_remove(this._leaveId);
        this._leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._leaveId = 0;
            if (this._menuOpen || this._dragging) return GLib.SOURCE_REMOVE;
            const [px, py] = global.get_pointer();
            const [x, y] = this._area.get_position();
            if (!(px >= x && px <= x + this._area.width && py >= y && py <= y + this._area.height)) {
                this._pointerX = null;
                this._hideLabel();
                this._relayout();
                this._animateZoom(0);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _relayout() {
        const monitor = this._activeMonitor;
        if (!monitor) return;
        const position = this._position;
        const horizontal = position === 'top' || position === 'bottom';
        const sf = this._scale;
        const size = this._settings.get_int('icon-size') * sf;
        const mag = this._magnification;
        const [pad, gap, margin, dotSpace] = [PAD, GAP, MARGIN, DOT_SPACE].map(v => v * sf);
        const sepWidth = (SEPARATOR + (this._showSpacers ? SPACER_EXTRA : 0)) * sf;
        const panel = Main.layoutManager.panelBox.height;
        const top = monitor.y + panel;
        const height = monitor.height - panel;
        const mainStart = horizontal ? monitor.x : top;
        const mainLength = horizontal ? monitor.width : height;
        const hasDropGap = this._dragging && this._dragTargetIndex >= 0;
        const gapSpace = hasDropGap ? size + gap : 0;
        const restWidths = this._items.map(i => i.separator ? sepWidth : size);
        const restTotal = restWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, this._items.length - 1) + gapSpace;
        const fit = Math.min(1, (mainLength - 2 * (pad + margin)) / (restTotal + (mag - 1) * size * 3));
        const pointerInside = this._pointerX !== null && !this._dragging;
        const hovering = pointerInside || this._zoom > 0 || this._dragging;
        const focusWin = global.display.focus_window;
        const isFullscreen = focusWin && focusWin.is_fullscreen() && focusWin.get_monitor() === monitor.index;
        const wantsHide = isFullscreen || this._hideMode === 'always' || (this._hideMode === 'windows' && this._covered);
        const hidden = wantsHide && !hovering && !this._menuOpen && !Main.overview.visible;
        const glassDepth = size * fit + dotSpace + 2 * pad;
        const restDepth = Math.round(glassDepth + margin);
        const restLength = Math.round(restTotal * fit + 2 * pad);
        let cursor = -restTotal * fit / 2;
        const scales = this._items.map((item, n) => {
            const width = restWidths[n] * fit;
            const center = cursor + width / 2;
            cursor += width + gap * fit;
            if (item.separator || this._zoom === 0 || this._dragging) return 1;
            const distance = Math.abs(center - this._zoomPointer) / (size * fit * 2.5);
            return distance >= 1 ? 1 : 1 + (mag - 1) * this._zoom * Math.cos(distance * Math.PI / 2) ** 2;
        });
        const widths = restWidths.map((w, n) => w * fit * scales[n]);
        const total = widths.reduce((a, b) => a + b, 0) + gap * fit * Math.max(0, this._items.length - 1) + gapSpace * fit;
        const zoomLength = Math.round(Math.min(mainLength, restLength + (mag - 1) * size * 3));
        const zoomDepth = Math.round(restDepth + size * fit * (mag - 1));
        const areaLength = pointerInside ? zoomLength : restLength;
        const areaDepth = hidden ? Math.max(1, sf) : pointerInside ? zoomDepth : restDepth;
        const centered = length => Math.round(mainStart + (mainLength - length) / 2);
        const onScreen = (main, length, depth) => {
            const edgeTop = position === 'bottom' ? monitor.y + monitor.height - depth : top;
            const edgeLeft = position === 'right' ? monitor.x + monitor.width - depth : monitor.x;
            return horizontal ? {x: main, y: edgeTop, width: length, height: depth} : {x: edgeLeft, y: main, width: depth, height: length};
        };
        const area = onScreen(centered(areaLength), areaLength, areaDepth);
        const full = onScreen(centered(zoomLength), zoomLength, zoomDepth);
        this._area.set_size(area.width, area.height);
        this._area.set_position(area.x, area.y);
        this._content.set_position(full.x - area.x, full.y - area.y);
        this._content.set_size(full.width, full.height);
        this._restRect = onScreen(centered(restLength), restLength, restDepth);

        const strutDepth = position === 'top' ? panel + restDepth : restDepth;
        if (horizontal) {
            this._strut.set_position(monitor.x, position === 'top' ? monitor.y : monitor.y + monitor.height - strutDepth);
            this._strut.set_size(monitor.width, strutDepth);
        } else {
            this._strut.set_position(position === 'left' ? monitor.x : monitor.x + monitor.width - strutDepth, monitor.y);
            this._strut.set_size(strutDepth, monitor.height);
        }

        const mode = Clutter.AnimationMode.EASE_OUT_QUAD;
        const move = (actor, props) => { actor.set_position(props.x, props.y); actor.set_size(props.width, props.height); };
        const box = (main, depth, mainSize, depthSize) => {
            const r = orient(position, main, depth, mainSize, depthSize, zoomDepth);
            return {x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height)};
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
        const texture = this._textureSize * sf;
        let favIndex = 0;

        this._items.forEach((item, n) => {
            if (hasDropGap && item.isFavorite && favIndex === this._dragTargetIndex) main += gapSpace * fit;
            if (item.isFavorite) favIndex++;
            const width = widths[n];
            if (item.separator) {
                move(item.actor, box(main + width / 2, baseDepth, Math.max(1, sf), size * fit));
            } else {
                const iconSize = size * fit * scales[n];
                const depth = iconSize + dotSpace;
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
                if (item.badge) item.badge.set_position(Math.round(rect.width - 14 * sf), 0);
                if (item.progressBg && item.app) {
                    const p = this._progressMap.get(item.app.get_id()) ?? 0;
                    if (this._showProgressBar && p > 0 && p < 1) {
                        const bw = Math.round(rect.width * 0.72);
                        const bh = Math.round(3 * sf);
                        item.progressBg.set_size(bw, bh);
                        item.progressBg.set_position(Math.round((rect.width - bw) / 2), Math.round(rect.height - bh - 1));
                        item.progressFill.set_size(Math.round(bw * p), bh);
                        item.progressBg.show();
                    } else {
                        item.progressBg.hide();
                    }
                }
            }
            main += width + gap * fit;
        });

        if (!hovering) this._queueOverlapCheck();
    }

   _updateGlass() {
        const dark = St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK;
        const alpha = this._settings.get_double('glass-opacity');
        const base = dark ? '28,28,32' : '242,242,247';
        const ink = dark ? '255,255,255' : '30,30,35';
        const borderInk = dark ? '255,255,255' : '0,0,0';

        if (this._liquidGlass) {
            this._glass.set_style(
                `background-color: rgba(${base},${alpha});` +
                `border: 1px solid rgba(${borderInk},${dark ? 0.14 : 0.10});` +
                `border-top-color: rgba(${borderInk},${dark ? 0.22 : 0.14});` +
                `border-bottom-color: rgba(${borderInk},${dark ? 0.08 : 0.06});` +
                `box-shadow: 0 6px 16px rgba(0,0,0,${dark ? 0.32 : 0.14});`);
        } else {
            this._glass.set_style(
                `background-color: rgba(${base},${alpha});` +
                `border: 1px solid rgba(${borderInk},${dark ? 0.10 : 0.08});` +
                `box-shadow: 0 4px 12px rgba(0,0,0,${dark ? 0.22 : 0.10});`);
        }

        this._items.forEach(i => {
            if (i.separator) i.actor.set_style(`background-color: rgba(${ink},0.22);`);
            else i.dot.set_style(`background-color: rgba(${ink},0.82);`);
        });

        this._glass.remove_effect_by_name('blur');
        if (this._settings.get_boolean('blur')) {
            this._glass.add_effect_with_name('blur', new Shell.BlurEffect({
                mode: Shell.BlurMode.BACKGROUND,
                radius: (this._liquidGlass ? 18 : 16) * this._scale,
                brightness: 1,
            }));
        }
    }

    _clearItems() {
        this._hideLabel();
        this._hidePreview();
        this._downloadsBox.hide();
        this._menuOpen = false;
        this._items.forEach(item => { item.menu?.destroy(); item.actor.destroy(); });
        this._items = [];
    }

    destroy() {
        if (this._unitySubId) {
            Gio.DBus.session.signal_unsubscribe(this._unitySubId);
            this._unitySubId = 0;
        }
        if (this._redisplayId) GLib.source_remove(this._redisplayId);
        if (this._leaveId) GLib.source_remove(this._leaveId);
        if (this._previewId) GLib.source_remove(this._previewId);
        if (this._previewHideId) GLib.source_remove(this._previewHideId);
        this._redisplayId = this._leaveId = this._previewId = this._previewHideId = 0;

        if (Main.messageTray) {
            Main.messageTray.getSources().forEach(s => s.disconnectObject(this));
            Main.messageTray.disconnectObject(this);
        }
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
        if (this._overlapId) GLib.source_remove(this._overlapId);
        this._overlapId = 0;
        this._zoomTimeline?.stop();
        this._zoomTimeline = null;
        this._content.remove_all_transitions();
        this._removeChrome();
        this._label.destroy();
        this._previewBox.destroy();
        this._downloadsBox.destroy();
        this._area.destroy();
        this._strut.destroy();
    }
}

export default class MacDockExtension extends Extension {
    enable() {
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
