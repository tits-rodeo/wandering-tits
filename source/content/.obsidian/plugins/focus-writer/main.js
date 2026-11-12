'use strict';

const { Plugin, PluginSettingTab, Setting, MarkdownView, Notice } = require('obsidian');

const DEFAULT_SETTINGS = {
	textColor: '#ffffff',
	backgroundColor: '#000000',
	lineWidth: 70,          // characters (ch)
	fontSize: 20,           // px
	showTitle: false,
	showScrollbar: true,
	showBorders: false,
	blackoutOtherScreens: true,
	followNativeFullscreen: true,
};

const BODY_CLASS = 'focus-writer-active';
// Body classes driven by toggle settings.
const TOGGLE_CLASSES = {
	showTitle: 'focus-writer-show-title',
	showScrollbar: 'focus-writer-show-scrollbar',
	showBorders: 'focus-writer-show-borders',
};
const LEAF_CLASS = 'focus-writer-target';
const BLACKOUT_TITLE = 'Focus Writer Blackout';
const BLACKOUT_STORAGE_KEY = 'focus-writer-blackout-ids';
const CSS_VARS = ['--fw-text', '--fw-bg', '--fw-width', '--fw-font-size'];

// Popups that should consume Esc before we do.
const ESC_BLOCKERS = '.modal-container, .suggestion-container, .menu, .prompt, .cm-tooltip-autocomplete, .popover';

function getRemote() {
	try {
		const electron = require('electron');
		if (electron && electron.remote) return electron.remote;
	} catch (e) { /* ignore */ }
	try {
		return require('@electron/remote');
	} catch (e) { /* ignore */ }
	return null;
}

module.exports = class FocusWriterPlugin extends Plugin {
	async onload() {
		const data = (await this.loadData()) || {};
		// Migrate pre-rename setting.
		if ('showMargins' in data) {
			if (!('showBorders' in data)) data.showBorders = data.showMargins;
			delete data.showMargins;
		}
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		this.active = false;
		this.targetLeaf = null;
		this.blackouts = [];
		this.suppressedStyles = new Map(); // style element -> original media attribute (or null)
		this.remote = getRemote();

		// Blackout windows live in the main process, so they survive a renderer reload (Ctrl+R).
		this.closeOrphanBlackouts();

		this.addCommand({
			id: 'toggle',
			name: 'Toggle focus writing mode',
			callback: () => this.toggle(),
		});

		this.addSettingTab(new FocusWriterSettingTab(this.app, this));

		// Obsidian's main process dispatches this on BrowserWindow enter/leave-full-screen,
		// which is what the native F11 (View > Toggle Fullscreen) triggers.
		this.registerDomEvent(window, 'fullscreenchange', () => this.onFullscreenChange());
		this.registerDomEvent(document, 'keydown', (evt) => this.onKeyDown(evt), { capture: true });
		this.registerDomEvent(document, 'wheel', (evt) => this.onWheel(evt), { capture: true, passive: false });
		this.registerDomEvent(window, 'beforeunload', () => this.closeBlackouts());

		this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => this.onActiveLeafChange(leaf)));
		this.registerEvent(this.app.workspace.on('css-change', () => {
			if (this.active) this.suppressTheme();
		}));
	}

	onunload() {
		this.exit(false);
	}

	async saveSettings() {
		await this.saveData(this.settings);
		if (this.active) this.applyStyleVars();
	}

	// ---------- Window helpers ----------

	getWindow() {
		if (window.electronWindow) return window.electronWindow;
		try {
			return this.remote ? this.remote.getCurrentWindow() : null;
		} catch (e) {
			return null;
		}
	}

	isFullscreen() {
		const win = this.getWindow();
		if (win) {
			try { return win.isFullScreen(); } catch (e) { /* fall through */ }
		}
		return document.body.hasClass('is-fullscreen');
	}

	setFullscreen(value) {
		const win = this.getWindow();
		if (!win) return;
		try {
			if (win.isFullScreen() !== value) win.setFullScreen(value);
		} catch (e) {
			console.error('Focus Writer: could not change fullscreen state', e);
		}
	}

	// ---------- Event handlers ----------

	onFullscreenChange() {
		const fullscreen = this.isFullscreen();
		if (fullscreen && !this.active && this.settings.followNativeFullscreen) {
			this.enter();
		} else if (!fullscreen && this.active) {
			this.exit(false);
		}
	}

	onKeyDown(evt) {
		if (!this.active || evt.key !== 'Escape' || evt.defaultPrevented) return;
		if (document.querySelector(ESC_BLOCKERS)) return;
		evt.preventDefault();
		evt.stopPropagation();
		this.exit(true);
	}

	// The scroller is only as wide as the text column, so forward wheel events from the empty sides.
	onWheel(evt) {
		if (!this.active || !this.targetLeaf) return;
		const target = evt.target;
		if (!(target instanceof Element) || !this.targetLeaf.containerEl.contains(target)) return;
		if (target.closest('.cm-scroller, .markdown-preview-view')) return;
		const scroller = this.getScroller();
		if (!scroller) return;
		evt.preventDefault();
		scroller.scrollBy({ top: evt.deltaY, left: evt.deltaX });
	}

	getScroller() {
		// Document order puts the outermost (main) scroller first; the hidden mode has no offsetParent.
		const els = this.targetLeaf.containerEl.querySelectorAll('.cm-scroller, .markdown-preview-view');
		for (const el of els) {
			if (el.offsetParent !== null) return el;
		}
		return null;
	}

	onActiveLeafChange(leaf) {
		if (!this.active || !leaf || !(leaf.view instanceof MarkdownView)) return;
		if (leaf.view.containerEl.win !== window) return;
		this.setTarget(leaf);
	}

	// ---------- Mode toggling ----------

	toggle() {
		if (this.active) this.exit(true);
		else this.enter();
	}

	enter() {
		if (this.active) return;

		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view) {
			new Notice('Focus Writer: open a note first.');
			return;
		}
		if (view.containerEl.win !== window) {
			new Notice('Focus Writer: popout windows are not supported.');
			return;
		}

		this.active = true;
		this.setTarget(view.leaf);
		this.applyStyleVars();
		this.suppressTheme();
		document.body.addClass(BODY_CLASS);

		this.setFullscreen(true);
		if (this.settings.blackoutOtherScreens) this.openBlackouts();

		this.app.workspace.trigger('resize');
		if (view.editor) view.editor.focus();
	}

	exit(leaveFullscreen) {
		if (!this.active) return;
		this.active = false;

		document.body.removeClass(BODY_CLASS);
		for (const cls of Object.values(TOGGLE_CLASSES)) document.body.removeClass(cls);
		this.clearTarget();
		this.clearStyleVars();
		this.restoreTheme();
		this.closeBlackouts();

		if (leaveFullscreen) this.setFullscreen(false);
		this.app.workspace.trigger('resize');
	}

	setTarget(leaf) {
		this.clearTarget();
		this.targetLeaf = leaf;
		leaf.containerEl.addClass(LEAF_CLASS);
	}

	clearTarget() {
		if (this.targetLeaf) this.targetLeaf.containerEl.removeClass(LEAF_CLASS);
		this.targetLeaf = null;
	}

	// ---------- Styling ----------

	applyStyleVars() {
		const s = this.settings;
		const style = document.body.style;
		style.setProperty('--fw-text', s.textColor);
		style.setProperty('--fw-bg', s.backgroundColor);
		style.setProperty('--fw-width', `${s.lineWidth}ch`);
		style.setProperty('--fw-font-size', `${s.fontSize}px`);
		for (const [key, cls] of Object.entries(TOGGLE_CLASSES)) document.body.toggleClass(cls, !!s[key]);
	}

	clearStyleVars() {
		for (const name of CSS_VARS) document.body.style.removeProperty(name);
	}

	// Theme, CSS snippets, and Style Settings output are disabled via the media attribute.
	// This is DOM-only state: nothing is written to config, so a crash or kill leaves the theme intact.
	getThemeStyleEls() {
		const cc = this.app.customCss || {};
		const els = [cc.styleEl, ...(cc.extraStyleEls || []), document.getElementById('css-settings-manager')];
		return els.filter((el) => el && el.isConnected);
	}

	suppressTheme() {
		for (const el of this.getThemeStyleEls()) {
			if (!this.suppressedStyles.has(el)) this.suppressedStyles.set(el, el.getAttribute('media'));
			el.setAttribute('media', 'not all');
		}
	}

	restoreTheme() {
		for (const [el, media] of this.suppressedStyles) {
			if (media === null) el.removeAttribute('media');
			else el.setAttribute('media', media);
		}
		this.suppressedStyles.clear();
	}

	// ---------- Other-monitor blackout ----------

	openBlackouts() {
		const remote = this.remote;
		const main = this.getWindow();
		if (!remote || !main) return;

		let displays;
		let current;
		try {
			displays = remote.screen.getAllDisplays();
			current = remote.screen.getDisplayMatching(main.getBounds());
		} catch (e) {
			console.error('Focus Writer: could not query displays', e);
			return;
		}

		const bg = this.settings.backgroundColor;
		const html = `<!doctype html><html><head><title>${BLACKOUT_TITLE}</title></head>`
			+ `<body style="margin:0;background:${bg};cursor:none"></body></html>`;

		for (const display of displays) {
			if (current && display.id === current.id) continue;
			const { x, y, width, height } = display.bounds;
			try {
				const win = new remote.BrowserWindow({
					x, y, width, height,
					title: BLACKOUT_TITLE,
					backgroundColor: bg,
					frame: false,
					show: false,
					focusable: false,
					skipTaskbar: true,
					resizable: false,
					movable: false,
					minimizable: false,
					maximizable: false,
					webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
				});
				win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
				win.showInactive();
				win.setFullScreen(true);
				this.blackouts.push(win);
			} catch (e) {
				console.error('Focus Writer: could not create blackout window', e);
			}
		}

		this.storeBlackoutIds();

		// Some window managers hand focus to new windows regardless; take it back.
		window.setTimeout(() => {
			if (!this.active) return;
			try { main.focus(); } catch (e) { /* ignore */ }
			const view = this.targetLeaf && this.targetLeaf.view;
			if (view && view.editor) view.editor.focus();
		}, 200);
	}

	closeBlackouts() {
		for (const win of this.blackouts) {
			try {
				if (!win.isDestroyed()) win.destroy();
			} catch (e) { /* ignore */ }
		}
		this.blackouts = [];
		this.storeBlackoutIds();
	}

	storeBlackoutIds() {
		try {
			const ids = this.blackouts.map((w) => w.id);
			if (ids.length) sessionStorage.setItem(BLACKOUT_STORAGE_KEY, JSON.stringify(ids));
			else sessionStorage.removeItem(BLACKOUT_STORAGE_KEY);
		} catch (e) { /* ignore */ }
	}

	closeOrphanBlackouts() {
		if (!this.remote) return;
		let ids = [];
		try {
			ids = JSON.parse(sessionStorage.getItem(BLACKOUT_STORAGE_KEY) || '[]');
			sessionStorage.removeItem(BLACKOUT_STORAGE_KEY);
		} catch (e) { /* ignore */ }
		for (const id of ids) {
			try {
				const win = this.remote.BrowserWindow.fromId(id);
				if (win && !win.isDestroyed() && win.getTitle() === BLACKOUT_TITLE) win.destroy();
			} catch (e) { /* ignore */ }
		}
	}
};

class FocusWriterSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		containerEl.empty();

		new Setting(containerEl)
			.setName('Follow native fullscreen')
			.setDesc('Enter focus mode whenever the window goes fullscreen (F11). If off, use the "Toggle focus writing mode" command instead.')
			.addToggle((t) => t.setValue(s.followNativeFullscreen).onChange((v) => { s.followNativeFullscreen = v; save(); }));

		new Setting(containerEl)
			.setName('Text color')
			.addColorPicker((c) => c.setValue(s.textColor).onChange((v) => { s.textColor = v; save(); }));

		new Setting(containerEl)
			.setName('Background color')
			.setDesc('Also used for the blackout on other monitors.')
			.addColorPicker((c) => c.setValue(s.backgroundColor).onChange((v) => { s.backgroundColor = v; save(); }));

		new Setting(containerEl)
			.setName('Line width')
			.setDesc('Maximum text column width, in characters.')
			.addSlider((sl) => sl.setLimits(30, 160, 5).setValue(s.lineWidth).setDynamicTooltip()
				.onChange((v) => { s.lineWidth = v; save(); }));

		new Setting(containerEl)
			.setName('Font size')
			.setDesc('In pixels.')
			.addSlider((sl) => sl.setLimits(12, 40, 1).setValue(s.fontSize).setDynamicTooltip()
				.onChange((v) => { s.fontSize = v; save(); }));

		new Setting(containerEl)
			.setName('Show note title')
			.addToggle((t) => t.setValue(s.showTitle).onChange((v) => { s.showTitle = v; save(); }));

		new Setting(containerEl)
			.setName('Show scrollbar')
			.addToggle((t) => t.setValue(s.showScrollbar).onChange((v) => { s.showScrollbar = v; save(); }));

		new Setting(containerEl)
			.setName('Show border lines')
			.setDesc('Lines in the text color framing the text column, plus one under the title when it is shown.')
			.addToggle((t) => t.setValue(s.showBorders).onChange((v) => { s.showBorders = v; save(); }));

		new Setting(containerEl)
			.setName('Black out other monitors')
			.addToggle((t) => t.setValue(s.blackoutOtherScreens).onChange((v) => { s.blackoutOtherScreens = v; save(); }));
	}
}
