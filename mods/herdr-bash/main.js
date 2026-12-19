// Herdr App Quick Git Bash Floating Panel (herdr-bash)
// - role: "status" (default): renders bottom status bar (matching workspace-status)
//   with a clickable "bash" toggle button next to the agents counter, and owns the
//   singleton Git Bash lifecycle, floating overlay open/close, busy/idle tracking,
//   cwd synchronization, and blur auto-collapse.
// - role: "float-header": compact 28px header bar of the floating Git Bash overlay,
//   showing live cwd, running/waiting badge, Alt+L hint, close button, and outside-click
//   blur auto-collapse. Dragging the header moves the floating panel freely.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  spaces,
  agents,
  panes,
  terminals,
  focused,
  theme,
  run,
  window as win,
  keys,
  layout,
  props,
  home,
  appHome,
  settings,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  readTextFile,
  notify,
  nextCommand,
  watchFolder,
  checking,
} from "herdr";

import {
  getDataDir,
  findLiveQuickBash,
  spawnQuickBash,
  readBashState,
  queryTerminalCwd,
  sendCdToBash,
  normalizeComparablePath,
  formatDisplayCwd,
  readCoreTabTree,
  findPaneRectInTree,
} from "./bash.js";

const WORK_STACK_ID = "work-stack";
const WORK_BODY_ID = "work-body";

const HEADER_HEIGHT = 28;
const STATUS_HEIGHT = 28;
const FLOAT_BOTTOM_GAP = 8;
const WORK_PADDING = 8;
const PANE_GAP = 8;
const SIDEBAR_DIVIDER = 1;
const DEFAULT_FLOAT_HEIGHT = 380;
const MIN_FLOAT_WIDTH = 420;
const MIN_FLOAT_HEIGHT = 240;

const STORAGE_GEO = "herdr.quickBash.geo.v1";
const SHARED_STATE = "herdrBash.state";
const SHARED_BTN_DOWN_AT = "herdrBash.btnDownAt";
const SHARED_CMD = "herdrBash.cmd";
const SHARED_CLOSED_ID = "herdrBash.closedId";

const HEADER_BG = "#C7E8FF30";
const HEADER_BORDER = "#BAE6FD3D";
const HEADER_TEXT = "#E0F2FE";
const HEADER_SUBTEXT = "#BAE6FDB8";
const HEADER_BUSY = "#FCD34D";
const HEADER_CLOSE_HOVER = "#BAE6FD2E";
const FLOAT_ROOT_BG = "#101620CC";
const FLOAT_BORDER_COLOR = "#BAE6FD55";

function nextSharedCmdSeq() {
  const prev = Number(shared(SHARED_CMD)?.seq);
  return Number.isFinite(prev) ? prev + 1 : 1;
}

// Match native workspace-status shortcut formatting
function formatShortcut(shortcut, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"],
    ["alt", "alt"],
    ["shift", "shift"],
    ["fn", "function"],
    ["cmd", "platform"],
    ["super", "platform"],
    ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([
    ...Object.entries(labels),
    ["escape", "Esc"],
    ["pageup", "Page Up"],
    ["pagedown", "Page Down"],
  ]);
  const lowerAscii = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

  return (shortcut ?? "")
    .split(/\p{White_Space}+/u)
    .filter(Boolean)
    .map((stroke) => {
      const parts = stroke.split("-");
      const held = new Set();
      let key;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const lower = lowerAscii(part);
        const mod = modifier.get(lower);
        if (mod) {
          held.add(mod);
        } else if (i === parts.length - 1) {
          if (/^[A-Z]$/.test(part)) held.add("shift");
          key = lower;
        } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
          key = "-";
          break;
        } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
          key = part;
          i++;
        } else {
          return stroke;
        }
      }
      if (key === undefined) {
        key = ["shift", "control", "alt", "platform", "function"].find((mod) => held.has(mod));
        if (key === undefined) return stroke;
        held.delete(key);
      }
      const first = [...key][0] ?? "";
      const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
      return [...Object.keys(labels).filter((mod) => held.has(mod)).map((mod) => labels[mod]), label].join(
        mac ? "" : " ",
      );
    })
    .join(", ");
}

function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function getSharedState() {
  const s = shared(SHARED_STATE);
  return s && typeof s === "object" ? s : {};
}

function loadSavedGeo() {
  try {
    const raw = localStorage.getItem(STORAGE_GEO);
    if (raw) return JSON.parse(raw) || {};
  } catch {}
  return {};
}

export default class HerdrBash extends View {
  init(_props, cx) {
    const p = props() ?? _props ?? {};
    this.role = p.role || "status";
    this.closed = false;
    this.mac = win()?.platform === "macos";

    if (this.role === "float-header") {
      this.overlayId = p.overlay || null;
      if (!checking()) this.startCommandLoop(cx);
      return;
    }

    // Status controller (always-mounted singleton coordinator)
    const prev = getSharedState();
    const geo = loadSavedGeo();
    this.bashAddr = prev.bashAddr || null;
    this.bashCwd = prev.bashCwd || null;
    this.busy = Boolean(prev.busy);
    this.spawning = false;
    this.opening = false;
    this.openEpoch = 0;
    this.overlayId = null;
    this.overlayWidth = DEFAULT_FLOAT_HEIGHT * 2;
    this.overlayHeight = DEFAULT_FLOAT_HEIGHT;
    this.openedAt = 0;
    this.spawnedAt = 0;
    this.hasSeenLive = false;
    this.hasGainedFocus = false;
    this.focusAtOpen = "";
    this.stackActiveAtOpen = WORK_BODY_ID;
    this.blurScheduled = false;
    this.pendingTargetCwd = null;
    this.cdRequest = null;
    this.lastPaneId = prev.lastPaneId || null;
    this.lastPaneTerminal = prev.lastPaneTerminal || null;
    this.lastPaneCwd = prev.lastPaneCwd || null;
    this.statusWidthWin = Number(geo.statusWidthWin) || 0;
    this.statusTopWin = Number(geo.statusTopWin) || 0;
    this.statusHeightWin = Number(geo.statusHeightWin) || STATUS_HEIGHT;
    this.windowBoundsHeight = Number(geo.windowBoundsHeight) || 0;
    this.lastHandledCmdSeq = Number(shared(SHARED_CMD)?.seq) || 0;
    this.watchHandle = null;
    this.watching = false;
    this.stateDirty = false;
    this.syncing = false;

    if (checking()) return;

    // Reconnect to any existing live quick-bash terminal (survives Herdr App restarts)
    const live = findLiveQuickBash(terminals(), this.bashAddr);
    if (live) {
      this.bashAddr = live.address;
      this.bashCwd = live.cwd || this.bashCwd;
      this.hasSeenLive = true;
    } else {
      this.bashAddr = null;
      this.busy = false;
    }

    this.startCommandLoop(cx);
    if (live) this.startStateWatcher(cx);
    if (prev.drawerOpen || (prev.bashAddr || null) !== this.bashAddr) this.publishState();
    cx.spawn((cx) => this.loadWindowBoundsFallback(cx));
  }

  async close() {
    this.closed = true;
    this.finishLiveWait?.();
    if (this.geoTimer) {
      this.geoTimer.cancel();
      this.saveGeo();
    }
    try {
      this.watchHandle?.cancel?.();
    } catch {}
    if (this.role === "float-header" && this.overlayId) {
      if (!checking() && getSharedState().overlayId === this.overlayId) {
        setShared(SHARED_CLOSED_ID, this.overlayId);
      }
      return;
    }
    if (this.role === "status" && this.overlayId) {
      try {
        closeOverlay(this.overlayId);
      } catch {}
      this.overlayId = null;
    }
  }

  scheduleGeoSave(cx) {
    this.geoTimer?.cancel();
    this.geoTimer = cx.timer.after(200, () => this.saveGeo());
  }

  saveGeo() {
    this.geoTimer = null;
    try {
      localStorage.setItem(STORAGE_GEO, JSON.stringify({
        statusWidthWin: this.statusWidthWin,
        statusHeightWin: this.statusHeightWin,
        statusTopWin: this.statusTopWin,
        windowBoundsHeight: this.windowBoundsHeight,
      }));
    } catch {}
  }

  async loadWindowBoundsFallback(cx) {
    try {
      const raw = await readTextFile(`${appHome()}/window.json`);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const h = Number(parsed?.bounds?.[3]);
      if (!this.closed && Number.isFinite(h) && h > 300 && h !== this.windowBoundsHeight) {
        this.windowBoundsHeight = h;
        this.scheduleGeoSave(cx);
      }
    } catch {}
  }

  publishState() {
    if (checking()) return;
    setShared(SHARED_STATE, {
      bashAddr: this.bashAddr,
      bashCwd: this.bashCwd,
      busy: this.busy,
      spawning: this.spawning,
      drawerOpen: Boolean(this.overlayId),
      overlayId: this.overlayId,
      overlayWidth: this.overlayWidth,
      overlayHeight: this.overlayHeight,
      pendingTargetCwd: this.pendingTargetCwd,
      lastPaneId: this.lastPaneId,
      lastPaneCwd: this.lastPaneCwd,
    });
  }

  handleCommand(cmd, cx) {
    if (cmd === "toggle") {
      this.toggleDrawer(cx);
    } else if (cmd === "open") {
      this.openDrawer(cx);
    } else if (cmd === "close") {
      this.closeDrawer(cx, { restoreFocus: true });
    } else if (cmd === "blur") {
      this.closeDrawer(cx, { restoreFocus: false });
    } else if (cmd === "cancel-pending-cd" && (this.pendingTargetCwd || this.cdRequest)) {
      this.cdRequest = null;
      this.pendingTargetCwd = null;
      this.publishState();
    }
  }

  startCommandLoop(cx) {
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          const cmd = await nextCommand();
          if (!cmd || this.closed) continue;
          if (this.role === "float-header") {
            this.forwardCommand(cmd);
          } else {
            this.handleCommand(cmd, cx);
          }
        } catch {
          if (!this.closed) await new Promise((resolve) => cx.timer.after(1000, resolve));
        }
      }
    });
  }

  forwardCommand(cmd) {
    if (this.overlayId && (cmd === "toggle" || cmd === "close" || cmd === "blur")) {
      closeOverlay(this.overlayId);
    }
    setShared(SHARED_CMD, {
      cmd,
      overlayId: this.overlayId,
      at: Date.now(),
      seq: nextSharedCmdSeq(),
    });
  }

  dispatchCdToBash(cx, targetCwd) {
    const addr = this.bashAddr;
    const id = this.overlayId;
    const norm = normalizeComparablePath(targetCwd);
    if (!addr || !id || !norm || (this.cdRequest?.id === id && this.cdRequest.norm === norm)) return;
    const request = { id, norm };
    this.cdRequest = request;
    const current = () => !this.closed && this.cdRequest === request && this.overlayId === id &&
      this.bashAddr === addr && shared(SHARED_CLOSED_ID) !== id;

    cx.spawn(async (cx) => {
      try {
        // A command may have started while geometry or the target cwd was loading.
        const state = await readBashState();
        if (!current()) return;
        if (state.status !== "idle" || this.busy || this.stateDirty) {
          this.pendingTargetCwd = targetCwd;
          this.syncStateFromFile(cx);
          return;
        }
        if (normalizeComparablePath(state.cwd) !== norm) {
          await sendCdToBash(addr, targetCwd, state, () => current() && !this.busy);
        }
      } catch {
        // Keep input failures non-fatal, as with the legacy hc send path.
      } finally {
        if (this.cdRequest === request) this.cdRequest = null;
      }
    });
  }

  startStateWatcher(cx) {
    if (this.watching || this.closed) return;
    this.watching = true;
    const dir = getDataDir();
    cx.spawn(async (cx) => {
      let refresh = true;
      while (!this.closed && this.bashAddr) {
        try {
          this.watchHandle = watchFolder(dir);
          // Subscribe before reading so a change during I/O queues a follow-up.
          if (refresh) this.syncStateFromFile(cx);
          const paths = await this.watchHandle;
          this.watchHandle = null;
          if (this.closed || !this.bashAddr) break;
          if (paths?.length) {
            // A root notification means the host's event buffer overflowed.
            refresh = paths.some((path) => /(?:^|[\\/])(?:state\.txt|herdr-bash)[\\/]?$/i.test(path));
            continue;
          }
        } catch {
          // A synchronous registration failure still needs a timed state refresh.
          if (!this.watchHandle) this.syncStateFromFile(cx);
          this.watchHandle = null;
        }
        if (this.closed || !this.bashAddr) break;
        await new Promise((resolve) => cx.timer.after(2000, resolve));
        refresh = true;
      }
      this.watching = false;
    });
  }

  async syncStateFromFile(cx) {
    if (!this.bashAddr || this.closed) return;
    this.stateDirty = true;
    if (this.syncing || this.opening) return;

    this.syncing = true;
    try {
      while (this.stateDirty && !this.closed && !this.opening && this.bashAddr) {
        this.stateDirty = false;
        const addr = this.bashAddr;
        const epoch = this.openEpoch;
        let state = await readBashState();
        // Bash truncates and writes in place. Retry a transient empty read once.
        if (state.status === "unknown" && !this.stateDirty) {
          await new Promise((resolve) => cx.timer.after(20, resolve));
          state = await readBashState();
        }
        if (this.closed || addr !== this.bashAddr || epoch !== this.openEpoch || this.stateDirty) continue;
        this.applyBashState(state, cx);
      }
    } finally {
      this.syncing = false;
    }
  }

  applyBashState(state, cx) {
    const wasBusy = this.busy;
    const prevCwd = this.bashCwd;
    const pending = this.pendingTargetCwd;
    if (state.status === "busy") this.busy = true;
    if (state.status === "idle") this.busy = false;
    if (state.cwd) this.bashCwd = state.cwd;

    if (state.status === "idle" && this.overlayId && pending) {
      this.pendingTargetCwd = null;
      if (normalizeComparablePath(pending) !== normalizeComparablePath(this.bashCwd)) {
        this.dispatchCdToBash(cx, pending);
      }
    }

    // setShared invalidates every mod. Only an open header needs live cwd.
    if (this.overlayId) {
      if (wasBusy !== this.busy || prevCwd !== this.bashCwd || pending !== this.pendingTargetCwd) {
        this.publishState();
      }
    } else if (wasBusy !== this.busy) {
      cx.notify();
    }
  }

  captureActivePaneContext(f, space, allPanes) {
    let pane;
    if (f?.pane && f.terminal !== this.bashAddr) {
      if (!f.terminal || !f.cwd) pane = (allPanes ?? panes()).find((p) => p.pane === f.pane);
      this.lastPaneId = f.pane;
      this.lastPaneTerminal = f.terminal || pane?.terminal || this.lastPaneTerminal;
      const cwd = f.cwd || pane?.cwd;
      if (cwd && !space?.machine) this.lastPaneCwd = cwd;
    } else {
      pane = (allPanes ?? panes()).find((p) => p.focused && p.terminal !== this.bashAddr);
      if (!pane) return;
      this.lastPaneId = pane.pane;
      this.lastPaneTerminal = pane.terminal || this.lastPaneTerminal;
      if (pane.cwd && !space?.machine) this.lastPaneCwd = pane.cwd;
    }
  }

  openContext() {
    const space = spaces().find((s) => s.active);
    const tab = space?.tabs?.find((t) => t.active);
    const f = focused();
    const direct = f?.pane && f.terminal !== this.bashAddr ? f : null;
    const single = tab?.panes === 1 && direct && direct.tab === tab.id;
    const all = single && direct.cwd && direct.terminal ? [] : panes();
    this.captureActivePaneContext(f, space, all);
    const targetPane = all.find((p) => p.pane === this.lastPaneId);
    return { space, tab, direct, all, targetPane, targetPaneId: this.lastPaneId, single };
  }

  async resolveTargetCwd({ space, tab, direct, all, targetPane }) {
    if (space?.machine) return home();

    if (direct) {
      const cwd = direct.cwd || targetPane?.cwd;
      if (cwd) return cwd;
      const queried = await queryTerminalCwd(direct.terminal);
      if (queried) return queried;
    }

    let best;
    if (tab) {
      for (const p of all) {
        if (p.tab !== tab.id || p.terminal === this.bashAddr) continue;
        if (!best || p.focused) best = p;
        if (p.focused) break;
      }
      if (best?.cwd) return best.cwd;
      if (best?.terminal && best.terminal !== direct?.terminal) {
        const queried = await queryTerminalCwd(best.terminal);
        if (queried) return queried;
      }
    }

    const last = this.lastPaneTerminal;
    if (last && last !== this.bashAddr && last !== direct?.terminal && last !== best?.terminal) {
      const queried = await queryTerminalCwd(last);
      if (queried) return queried;
    }
    return this.lastPaneCwd || space?.folder || home();
  }

  async computeOverlayGeometry({ space, tab, all, targetPane, targetPaneId, single }) {
    const zoom = Number(settings()?.zoom) || 1;
    const root = layout();
    const sidebarNode = findNode(root, "sidebar");
    const sidebarPx = sidebarNode && !sidebarNode.hidden ? Number(sidebarNode.size?.px) || 268 : 0;
    const panelNode = findNode(root, "panel");
    const panelPx = panelNode && !panelNode.hidden ? Number(panelNode.size?.px) || 368 : 0;
    const tabsNode = findNode(root, "tabs");
    const tabsPx = tabsNode && !tabsNode.hidden ? Number(tabsNode.size?.px) || 42 : 0;

    const workLogicalW = this.statusWidthWin > 100 ? this.statusWidthWin / zoom : 0;
    const statusTopLogical = this.statusTopWin > 200
      ? this.statusTopWin / zoom
      : this.windowBoundsHeight > 300
        ? this.windowBoundsHeight - STATUS_HEIGHT
        : 0;

    const leftOffset = (sidebarPx > 0 ? sidebarPx + SIDEBAR_DIVIDER : 0) + WORK_PADDING;
    const mainWidth = workLogicalW > 0
      ? Math.max(MIN_FLOAT_WIDTH, workLogicalW - WORK_PADDING * 2 - (panelPx > 0 ? panelPx + PANE_GAP : 0))
      : 0;
    const mainTop = tabsPx + (tabsPx > 0 ? 1 : 0) + WORK_PADDING;
    const mainHeight = statusTopLogical > mainTop + 120
      ? statusTopLogical - mainTop - WORK_PADDING
      : 0;

    const halfWidth = mainWidth > 0
      ? Math.max(MIN_FLOAT_WIDTH, Math.floor((mainWidth - PANE_GAP) / 2))
      : 0.48;

    const defaultHeight = statusTopLogical > 0
      ? clamp(Math.round(statusTopLogical * 0.42), MIN_FLOAT_HEIGHT, 460)
      : DEFAULT_FLOAT_HEIGHT;

    // A full-width leaf has exactly the default geometry. Only splits need docs.json.
    let paneRect = null;
    if (mainWidth > 0 && targetPaneId && !single && !targetPane?.zoomed) {
      const mainRect = {
        x: leftOffset,
        y: mainTop,
        width: mainWidth,
        height: mainHeight > 0 ? mainHeight : 800,
      };
      const tabTree = space?.machine ? null : await readCoreTabTree(space?.id, targetPane?.tab || tab?.id);
      if (tabTree) {
        paneRect = findPaneRectInTree(tabTree, targetPaneId, mainRect, PANE_GAP);
      }
      // Fallback if docs.json isn't available (e.g. remote space): estimate column by pane order
      if (!paneRect && tab) {
        const tabPanes = all.filter((p) => p.tab === tab.id && p.terminal !== this.bashAddr);
        const idx = tabPanes.findIndex((p) => p.pane === targetPaneId);
        if (tabPanes.length >= 2 && idx >= 0) {
          const colW = (mainWidth - PANE_GAP * (tabPanes.length - 1)) / tabPanes.length;
          paneRect = {
            x: leftOffset + idx * (colW + PANE_GAP),
            y: mainRect.y,
            width: colW,
            height: mainRect.height,
          };
        }
      }
    }

    let width = halfWidth;
    let height = defaultHeight;
    let xLogical = leftOffset;
    let yLogical = statusTopLogical > 0 ? Math.max(48, statusTopLogical - height - FLOAT_BOTTOM_GAP) : -1;

    if (paneRect && mainWidth > 0) {
      const isFullWidthPane = paneRect.width > mainWidth * 0.72;
      width = isFullWidthPane
        ? halfWidth
        : clamp(Math.round(paneRect.width), Math.min(MIN_FLOAT_WIDTH, Math.round(mainWidth)), Math.round(mainWidth));

      // Align with the target pane's left edge, clamped within mainRect
      const maxX = leftOffset + mainWidth - width;
      xLogical = clamp(Math.round(paneRect.x), leftOffset, Math.max(leftOffset, Math.round(maxX)));

      if (mainHeight > 0) {
        const isVerticallySplit = paneRect.height < mainHeight - 20;
        if (isVerticallySplit) {
          // Fit cleanly at the bottom of this vertically-split pane without covering its header
          height = clamp(Math.min(defaultHeight, Math.round(paneRect.height * 0.72)), 180, defaultHeight);
          yLogical = Math.max(Math.round(paneRect.y + 30), Math.round(paneRect.y + paneRect.height - height));
        } else {
          height = defaultHeight;
          yLogical = Math.max(48, Math.round(paneRect.y + paneRect.height - height));
        }
      }
    }

    const x = Math.round(xLogical * zoom);
    const y = yLogical >= 0 ? Math.round(yLogical * zoom) : 99999;

    return {
      stackActive: findNode(root, WORK_STACK_ID)?.active ?? WORK_BODY_ID,
      x,
      y,
      width,
      height,
      widthLogical: typeof width === "number" && width > 1 ? width : 720,
      heightLogical: height,
    };
  }

  focusSig(f) {
    if (!f) return "";
    return `${f.space ?? ""}|${f.tab ?? ""}|${f.pane ?? ""}|${f.terminal ?? ""}`;
  }

  reconcileClosedOverlay() {
    if (this.overlayId && shared(SHARED_CLOSED_ID) === this.overlayId) {
      this.overlayId = null;
      this.hasGainedFocus = false;
      this.blurScheduled = false;
      this.pendingTargetCwd = null;
      return true;
    }
    return false;
  }

  restoreLastPaneFocus() {
    if (!this.lastPaneId) return;
    const paneStillExists = panes().some((p) => p.pane === this.lastPaneId);
    if (paneStillExists) {
      run("pane.focus", { pane: this.lastPaneId });
    }
  }

  toggleDrawer(cx) {
    this.reconcileClosedOverlay();

    // If float-header just closed this overlay on the same toggle broadcast, avoid reopening it
    const forwarded = shared(SHARED_CMD);
    if (
      !this.overlayId &&
      forwarded &&
      typeof forwarded === "object" &&
      forwarded.cmd === "toggle" &&
      Date.now() - Number(forwarded.at || 0) < 150
    ) {
      const seq = Number(forwarded.seq) || 0;
      if (seq > this.lastHandledCmdSeq) {
        this.lastHandledCmdSeq = seq;
      }
      this.publishState();
      this.restoreLastPaneFocus();
      return;
    }

    if (this.overlayId) {
      this.closeDrawer(cx, { restoreFocus: true });
    } else {
      this.openDrawer(cx);
    }
  }

  waitForLiveTerminal(cx, addr) {
    // A live-data render normally wakes us first. Back off if the window is
    // hidden or Herdr delays rendering, keeping the original 700 ms limit.
    return new Promise((resolve) => {
      let timer;
      let delay = 35;
      const deadline = Date.now() + 700;
      this.finishLiveWait = () => {
        timer?.cancel();
        this.finishLiveWait = null;
        resolve();
      };
      const check = (cx) => {
        timer = null;
        if (!this.finishLiveWait) return;
        this.hasSeenLive = terminals().some((t) => t.address === addr && t.state === "live");
        const remaining = deadline - Date.now();
        if (this.hasSeenLive || remaining <= 0) {
          this.finishLiveWait();
          return;
        }
        timer = cx.timer.after(Math.min(delay, remaining), check);
        delay *= 2;
      };
      check(cx);
    });
  }

  openDrawer(cx) {
    this.reconcileClosedOverlay();

    if (this.spawning) {
      notify({
        title: "Git Bash 正在启动中",
        body: "请稍候片刻…",
        level: "info",
        timeout: 1800,
      });
      return;
    }
    if (this.opening || this.overlayId) return;

    this.opening = true;
    this.openEpoch++;

    cx.spawn(async (cx) => {
      try {
        const context = this.openContext();
        const allTerms = terminals();
        const existing = findLiveQuickBash(allTerms, this.bashAddr);
        if (existing) {
          this.bashAddr = existing.address;
          this.startStateWatcher(cx);
        }
        this.stateDirty = false;
        const [targetCwd, geo, state] = await Promise.all([
          this.resolveTargetCwd(context),
          this.computeOverlayGeometry(context),
          existing ? readBashState() : null,
        ]);
        if (this.closed) return;
        let addr = null;
        let cdTargetAfterOpen = null;

        if (!existing) {
          this.spawning = true;
          this.busy = false;
          this.pendingTargetCwd = null;
          cx.notify();

          addr = await spawnQuickBash(targetCwd, allTerms);
          if (this.closed) return;
          this.bashAddr = addr;
          this.bashCwd = targetCwd;
          this.spawnedAt = Date.now();
          this.hasSeenLive = false;

          await this.waitForLiveTerminal(cx, addr);
          this.spawning = false;
          this.startStateWatcher(cx);
        } else {
          // Reuse existing persistent singleton terminal
          addr = existing.address;
          this.bashAddr = addr;
          this.hasSeenLive = true;

          const liveCwd = state.cwd || existing.cwd || (await queryTerminalCwd(addr)) || this.bashCwd;
          if (liveCwd) this.bashCwd = liveCwd;
          this.busy = state.status === "busy";
          if (state.status === "unknown") this.stateDirty = true;

          const needsCd =
            Boolean(targetCwd) &&
            normalizeComparablePath(targetCwd) !== normalizeComparablePath(this.bashCwd);

          if (state.status !== "idle" || this.stateDirty) {
            // Singleton terminal is busy: never spawn a second one or corrupt stdin.
            // Float it open so the user can view output or Ctrl+C, and wait until idle to cd.
            this.pendingTargetCwd = needsCd ? targetCwd : null;
          } else {
            this.pendingTargetCwd = null;
            if (needsCd) cdTargetAfterOpen = targetCwd;
          }
        }

        if (this.closed) return;
        this.overlayWidth = geo.widthLogical;
        this.overlayHeight = geo.heightLogical;
        this.openedAt = Date.now();
        this.hasGainedFocus = false;
        this.focusAtOpen = this.focusSig(focused());
        this.stackActiveAtOpen = geo.stackActive;
        this.blurScheduled = false;

        const id = openOverlay({
          kind: "popup",
          frame: "none",
          at: { x: geo.x, y: geo.y },
          width: geo.width,
          height: geo.height,
          layout: {
            id: "bash-float-root",
            type: "column",
            background: FLOAT_ROOT_BG,
            border: { width: 1, color: FLOAT_BORDER_COLOR },
            radius: 8,
            shadow: "lg",
            resizable: false,
            children: [
              {
                id: "bash-float-header",
                type: "block",
                size: { px: HEADER_HEIGHT },
                content: { mod: "herdr-bash", props: { role: "float-header" } },
              },
              {
                id: "bash-float-term",
                type: "block",
                content: { terminal: addr },
              },
            ],
          },
        });

        this.overlayId = id;
        this.publishState();

        // Keep terminal input off the critical path for opening the overlay.
        if (cdTargetAfterOpen) {
          this.dispatchCdToBash(cx, cdTargetAfterOpen);
        }
      } catch (err) {
        if (this.closed) return;
        this.spawning = false;
        cx.notify();
        notify({
          title: "启动 Git Bash 失败",
          body: String(err?.message || err || "未知错误"),
          level: "error",
          timeout: 5000,
        });
      } finally {
        this.opening = false;
        if (this.stateDirty) this.syncStateFromFile(cx);
      }
    });
  }

  closeDrawer(cx, { restoreFocus = false } = {}) {
    this.reconcileClosedOverlay();
    const id = this.overlayId;
    if (!id) {
      if (restoreFocus) this.restoreLastPaneFocus();
      return;
    }

    this.overlayId = null;
    this.hasGainedFocus = false;
    this.blurScheduled = false;
    // Rule 1: once closed, do NOT auto-cd when a background task finishes later
    this.pendingTargetCwd = null;
    this.publishState();

    try {
      closeOverlay(id);
    } catch {}

    if (restoreFocus) {
      this.restoreLastPaneFocus();
    }
  }

  scheduleClose(cx, { restoreFocus = false, checkFocus = false } = {}) {
    const id = this.overlayId;
    if (!id || this.blurScheduled) return;
    this.blurScheduled = true;
    cx.timer.after(0, (cx) => {
      if (this.closed || id !== this.overlayId) return;
      this.blurScheduled = false;
      if (checkFocus && this.bashAddr && focused()?.terminal === this.bashAddr) return;
      this.closeDrawer(cx, { restoreFocus });
    });
  }

  observeInRender(cx, space) {
    if (checking()) return;

    // Sync if the popup overlay was dismissed natively by GPUI (e.g. click outside)
    if (this.reconcileClosedOverlay()) {
      const forwarded = shared(SHARED_CMD);
      if (forwarded && typeof forwarded === "object" && Number(forwarded.seq) > this.lastHandledCmdSeq) {
        this.lastHandledCmdSeq = Number(forwarded.seq);
      }
      cx.timer.after(0, () => {
        if (!this.closed && !this.overlayId) this.publishState();
      });
      return;
    }

    // Handle commands forwarded from float-header
    const forwarded = shared(SHARED_CMD);
    if (forwarded && typeof forwarded === "object" && Number(forwarded.seq) > this.lastHandledCmdSeq) {
      this.lastHandledCmdSeq = Number(forwarded.seq);
      const cmd = forwarded.cmd;
      cx.timer.after(0, (cx) => {
        if (this.closed || (forwarded.overlayId && forwarded.overlayId !== this.overlayId)) return;
        if (cmd === "toggle" || cmd === "close") {
          this.closeDrawer(cx, { restoreFocus: true });
        } else if (cmd === "blur") {
          this.closeDrawer(cx, { restoreFocus: false });
        } else {
          this.handleCommand(cmd, cx);
        }
      });
    }

    // Continuously record active regular pane + cwd
    const f = focused();
    if (!this.overlayId || f?.terminal !== this.bashAddr) this.captureActivePaneContext(f, space);

    if (this.finishLiveWait) {
      if (terminals().some((t) => t.address === this.bashAddr && t.state === "live")) {
        this.hasSeenLive = true;
        this.finishLiveWait();
      }
      return;
    }

    // Check if our singleton terminal exited (e.g. user typed `exit`)
    // An idle hidden shell has no exit UI. openDrawer always revalidates it.
    if (this.bashAddr && (this.overlayId || this.busy) && !this.opening) {
      const term = terminals().find((t) => t.address === this.bashAddr);
      if (term?.state === "live") {
        this.hasSeenLive = true;
      } else {
        const explicitlyFinished = term?.state === "finished";
        const missingAfterGrace =
          !term && (this.hasSeenLive || (this.spawnedAt > 0 && Date.now() - this.spawnedAt > 2500));
        if (explicitlyFinished || missingAfterGrace) {
          this.bashAddr = null;
          this.watchHandle?.cancel();
          this.hasSeenLive = false;
          this.busy = false;
          this.pendingTargetCwd = null;
          this.scheduleClose(cx, { restoreFocus: true });
          return;
        }
      }
    }

    if (!this.overlayId) return;

    // Collapse if work-stack switched away after opening (allow opening from Kanban or History)
    const stack = findNode(layout(), WORK_STACK_ID);
    if (stack && this.stackActiveAtOpen && stack.active !== this.stackActiveAtOpen) {
      this.scheduleClose(cx);
      return;
    }

    // Track keyboard focus transitions
    const isBashFocused = Boolean(this.bashAddr && f?.terminal === this.bashAddr);
    if (isBashFocused) {
      this.hasGainedFocus = true;
      return;
    }

    const elapsed = Date.now() - this.openedAt;
    const userNavigatedAway = !this.hasGainedFocus && elapsed > 450 && this.focusSig(f) !== this.focusAtOpen;
    if (!this.hasGainedFocus && !userNavigatedAway) {
      return;
    }

    this.scheduleClose(cx, { checkFocus: true });
  }

  shortcutHints() {
    let palette, toggle;
    for (const binding of keys()) {
      if (binding.section !== "global") continue;
      if (binding.action === "app.palette") palette ??= binding.keys;
      if (binding.action === "herdr-bash.toggle") toggle ??= binding.keys;
      if (palette && toggle) break;
    }
    const cached = this.hints;
    if (cached && cached.palette === palette && cached.toggle === toggle) return cached;
    const key = formatShortcut(palette, this.mac);
    this.hints = {
      palette,
      toggle,
      commands: key ? `${key}  commands` : "commands",
      bash: toggle ? formatShortcut(toggle, this.mac).replace(/\s+/g, "+") : "Alt+L",
    };
    return this.hints;
  }

  recordStatusBounds(bounds, cx) {
    if (!bounds) return;
    const topY = Number(bounds.y);
    const h = Number(bounds.height);
    if (Number.isFinite(topY) && topY > 200 && Math.abs(topY - this.statusTopWin) > 1) {
      this.statusTopWin = topY;
      if (Number.isFinite(h) && h > 0) this.statusHeightWin = h;
      this.scheduleGeoSave(cx);
    }
  }

  renderBashButton(t, shortcut) {
    const active = Boolean(this.overlayId);
    const busy = this.busy;
    const spawning = this.spawning;
    const tip = spawning
      ? "正在启动 Git Bash…"
      : busy
        ? `Git Bash 运行中（${shortcut} 展开查看 / 等待完成）`
        : active
          ? `收起 Git Bash（${shortcut}）`
          : `打开 Git Bash（${shortcut}）`;

    return h_flex()
      .id("quick-bash-toggle")
      .h(20)
      .px(7)
      .gap(5)
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .tooltip(tip)
      .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!active && busy, (el) => el.bg(t.working + "1f").text_color(t.working))
      .when(!active && !busy, (el) => el.text_color(t.muted))
      .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        if (e?.bounds?.y) {
          // Button is vertically centered inside 28px status bar (4px below top of status bar)
          const zoom = Number(settings()?.zoom) || 1;
          this.recordStatusBounds({ y: e.bounds.y - 4 * zoom, height: STATUS_HEIGHT * zoom }, cx);
        }
        if (this.overlayId) setShared(SHARED_BTN_DOWN_AT, Date.now());
      })
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.toggleDrawer(cx);
      })
      .child(
        svg("mods/herdr-bash/icons/terminal.svg")
          .size(12.5)
          .flex_none()
          .text_color(busy ? t.working : active ? t.accent : t.muted),
      )
      .child(div().font_medium().child("bash"))
      .child(
        div()
          .w(12)
          .h(12)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .when(spawning || busy, (el) =>
            el.child(
              svg("mods/herdr-bash/icons/spinner.svg")
                .size(11.5)
                .flex_none()
                .text_color(busy ? t.working : t.accent)
                .spin(900),
            ),
          ),
      );
  }

  renderStatus(cx) {
    const space = spaces().find((s) => s.active);
    this.observeInRender(cx, space);

    const t = theme();
    const hints = this.shortcutHints();
    const list = agents();
    let needs = 0;
    for (const agent of list) {
      if (agent.status === "blocked") needs++;
    }
    const label = (icon, text) =>
      h_flex()
        .gap(6)
        .items_center()
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13))
        .child(text);

    return h_flex()
      .id("herdr-bash-status-bar")
      .size_full()
      .px(14)
      .gap(16)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .text_color(t.muted)
      .on_size_change((size, cx) => {
        if (size?.width > 100 && Math.abs(size.width - this.statusWidthWin) > 1) {
          this.statusWidthWin = size.width;
          this.statusHeightWin = size.height || this.statusHeightWin;
          this.scheduleGeoSave(cx);
        }
      })
      .on_mouse_move((e, cx) => {
        if (e?.bounds) this.recordStatusBounds(e.bounds, cx);
      })
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().size(6).rounded(3).bg(t.dim))
          .child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
          .when(needs > 0, (el) =>
            el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`)),
          ),
      )
      .child(this.renderBashButton(t, hints.bash))
      .child(div().flex_1())
      .child(
        div()
          .id("palette")
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.text_color(t.muted))
          .on_click(() => run("app.palette"))
          .child(hints.commands),
      );
  }

  renderFloatHeader(cx) {
    const st = getSharedState();
    if (this.displayCwd !== st.bashCwd) {
      this.displayCwd = st.bashCwd;
      this.cwdLabel = formatDisplayCwd(st.bashCwd || "", home());
    }
    const cwdDisplay = this.cwdLabel;
    const busy = Boolean(st.busy);
    const shortcut = this.shortcutHints().bash;

    const handleOutsideClick = (event, cx) => {
      const cur = getSharedState();
      if (!cur.drawerOpen) return;

      const zoom = Number(settings()?.zoom) || 1;
      const overlayHeightWin = (Number(cur.overlayHeight) || DEFAULT_FLOAT_HEIGHT) * zoom;
      const lp = event?.local_position;
      const b = event?.bounds;

      if (lp && b) {
        // Click inside the floating Git Bash terminal below this 28px header -> stay open!
        const insidePanel = lp.x >= 0 && lp.x <= b.width && lp.y >= 0 && lp.y <= overlayHeightWin;
        if (insidePanel) return;
      }

      // Give the bottom status bar's `bash` button a brief window to handle its own toggle click
      cx.timer.after(45, () => {
        const btnAt = Number(shared(SHARED_BTN_DOWN_AT)) || 0;
        if (Date.now() - btnAt < 260) return;
        const latest = getSharedState();
        if (!this.closed && latest.drawerOpen && latest.overlayId === this.overlayId) this.forwardCommand("blur");
      });
    };

    return h_flex()
      .id("bash-float-header")
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(HEADER_BG)
      .rounded_t(7)
      .border_b(1)
      .border_color(HEADER_BORDER)
      .text_size(12)
      .on_mouse_down_out(handleOutsideClick)
      .child(
        svg("mods/herdr-bash/icons/terminal.svg")
          .size(13)
          .flex_none()
          .text_color(busy ? HEADER_BUSY : HEADER_TEXT),
      )
      .child(div().flex_none().font_semibold().text_color(HEADER_TEXT).child("Git Bash"))
      .when(Boolean(cwdDisplay), (el) =>
        el.child(
          h_flex()
            .min_w(0)
            .flex_shrink(1)
            .gap(4)
            .items_center()
            .text_color(HEADER_SUBTEXT)
            .child(svg("mods/herdr-bash/icons/folder.svg").size(12).flex_none())
            .child(div().truncate().child(cwdDisplay)),
        ),
      )
      .child(div().flex_1())
      .child(div().flex_none().text_size(11).text_color(HEADER_SUBTEXT).child(shortcut))
      .child(
        div()
          .id("bash-float-close")
          .flex_none()
          .p(3)
          .rounded(4)
          .cursor_pointer()
          .text_color(HEADER_SUBTEXT)
          .hover((s) => s.bg(HEADER_CLOSE_HOVER).text_color(HEADER_TEXT))
          .tooltip(`收起（${shortcut}）`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.forwardCommand("close");
          })
          .child(svg("mods/herdr-bash/icons/close.svg").size(13)),
      );
  }

  render(cx) {
    if (this.role === "float-header") return this.renderFloatHeader(cx);
    return this.renderStatus(cx);
  }
}
