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

function saveGeo(patch) {
  try {
    const cur = loadSavedGeo();
    localStorage.setItem(STORAGE_GEO, JSON.stringify({ ...cur, ...patch }));
  } catch {}
}

export default class HerdrBash extends View {
  init(_props, cx) {
    const p = props() ?? _props ?? {};
    this.role = p.role || "status";

    if (this.role === "float-header") {
      this.overlayId = p.overlay || null;
      this.dragging = false;
      if (!checking()) {
        // Forward mod commands if Herdr routes nextCommand() to this mounted copy
        cx.spawn(async () => {
          for (;;) {
            try {
              const cmd = await nextCommand();
              if (cmd === "toggle" || cmd === "close" || cmd === "blur") {
                if (this.overlayId) closeOverlay(this.overlayId);
                setShared(SHARED_CMD, {
                  cmd,
                  overlayId: this.overlayId,
                  at: Date.now(),
                  seq: nextSharedCmdSeq(),
                });
              } else if (cmd) {
                setShared(SHARED_CMD, {
                  cmd,
                  overlayId: this.overlayId,
                  at: Date.now(),
                  seq: nextSharedCmdSeq(),
                });
              }
            } catch {}
          }
        });
      }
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
    this.cdInFlightTarget = null;
    this.lastPaneId = prev.lastPaneId || null;
    this.lastPaneTerminal = prev.lastPaneTerminal || null;
    this.lastPaneCwd = prev.lastPaneCwd || null;
    this.statusWidthWin = Number(geo.statusWidthWin) || 0;
    this.statusTopWin = Number(geo.statusTopWin) || 0;
    this.statusHeightWin = Number(geo.statusHeightWin) || STATUS_HEIGHT;
    this.windowBoundsHeight = Number(geo.windowBoundsHeight) || 0;
    this.lastHandledCmdSeq = Number(shared(SHARED_CMD)?.seq) || 0;
    this.watchHandle = null;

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

    cx.timer.after(40, (cx) => {
      this.publishState();
      this.syncStateFromFile(cx);
      this.loadWindowBoundsFallback();
    });

    this.startCommandLoop(cx);
    this.startStateWatcher(cx);
  }

  async close() {
    try {
      this.watchHandle?.cancel?.();
    } catch {}
    if (this.role === "float-header" && this.overlayId) {
      if (!checking()) {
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

  async loadWindowBoundsFallback() {
    try {
      const raw = await readTextFile(`${appHome()}/window.json`);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const h = Number(parsed?.bounds?.[3]);
      if (Number.isFinite(h) && h > 300) {
        this.windowBoundsHeight = h;
        saveGeo({ windowBoundsHeight: h });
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
    } else if (cmd === "cancel-pending-cd") {
      this.pendingTargetCwd = null;
      this.publishState();
      cx.notify();
    }
  }

  startCommandLoop(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          const cmd = await nextCommand();
          if (cmd) this.handleCommand(cmd, cx);
        } catch {}
      }
    });
  }

  dispatchCdToBash(addr, targetCwd) {
    if (!addr || !targetCwd) return;
    const norm = normalizeComparablePath(targetCwd);
    if (!norm || this.cdInFlightTarget === norm) return;
    this.cdInFlightTarget = norm;
    sendCdToBash(addr, targetCwd)
      .catch(() => false)
      .finally(() => {
        if (this.cdInFlightTarget === norm) {
          this.cdInFlightTarget = null;
        }
      });
  }

  startStateWatcher(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          const watch = watchFolder(getDataDir());
          this.watchHandle = watch;
          const changed = await watch;
          if (!Array.isArray(changed) || changed.length === 0) {
            await new Promise((resolve) => cx.timer.after(1500, resolve));
            continue;
          }
          await this.syncStateFromFile(cx);
        } catch {
          await new Promise((resolve) => cx.timer.after(2000, resolve));
        }
      }
    });
  }

  async syncStateFromFile(cx) {
    if (!this.bashAddr) return;
    const state = await readBashState();
    const wasBusy = this.busy;
    if (state.status === "busy") {
      this.busy = true;
    } else if (state.status === "idle") {
      this.busy = false;
    }
    if (state.cwd) {
      this.bashCwd = state.cwd;
    }

    // If a running command just finished while the floating panel is open and a cwd switch was waiting:
    if (wasBusy && !this.busy && this.overlayId && this.pendingTargetCwd && this.bashAddr) {
      const target = this.pendingTargetCwd;
      this.pendingTargetCwd = null;
      if (normalizeComparablePath(target) !== normalizeComparablePath(this.bashCwd)) {
        this.bashCwd = target;
        this.dispatchCdToBash(this.bashAddr, target);
      }
    }

    this.publishState();
    cx.notify();
  }

  captureActivePaneContext() {
    const f = focused();
    const allPanes = panes();
    const activeSpace = spaces().find((s) => s.active);

    if (f && f.pane && f.terminal !== this.bashAddr) {
      const p = allPanes.find((x) => x.pane === f.pane);
      this.lastPaneId = f.pane;
      this.lastPaneTerminal = f.terminal || p?.terminal || this.lastPaneTerminal;
      const cwd = f.cwd || p?.cwd;
      if (cwd && !activeSpace?.machine) {
        this.lastPaneCwd = cwd;
      }
      return;
    }

    const fp = allPanes.find((x) => x.focused && x.terminal !== this.bashAddr);
    if (fp) {
      this.lastPaneId = fp.pane;
      this.lastPaneTerminal = fp.terminal || this.lastPaneTerminal;
      if (fp.cwd && !activeSpace?.machine) {
        this.lastPaneCwd = fp.cwd;
      }
    }
  }

  async resolveTargetCwd() {
    const activeSpace = spaces().find((s) => s.active);
    if (activeSpace?.machine) {
      return home();
    }

    const f = focused();
    const allPanes = panes();

    if (f && f.pane && f.terminal !== this.bashAddr) {
      if (f.cwd) return f.cwd;
      const p = allPanes.find((x) => x.pane === f.pane);
      if (p?.cwd) return p.cwd;
      if (f.terminal) {
        const q = await queryTerminalCwd(f.terminal);
        if (q) return q;
      }
    }

    const activeTab = activeSpace?.tabs?.find((t) => t.active);
    if (activeTab) {
      const tabPanes = allPanes.filter((p) => p.tab === activeTab.id && p.terminal !== this.bashAddr);
      const best = tabPanes.find((p) => p.focused) || tabPanes[0];
      if (best?.cwd) return best.cwd;
      if (best?.terminal) {
        const q = await queryTerminalCwd(best.terminal);
        if (q) return q;
      }
    }

    if (this.lastPaneTerminal && this.lastPaneTerminal !== this.bashAddr) {
      const q = await queryTerminalCwd(this.lastPaneTerminal);
      if (q) return q;
    }

    return this.lastPaneCwd || activeSpace?.folder || home();
  }

  async computeOverlayGeometry() {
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

    // Resolve the currently focused pane's exact rect in mainRect
    const activeSpace = spaces().find((s) => s.active);
    const activeTab = activeSpace?.tabs?.find((t) => t.active);
    const allPanes = panes();
    const f = focused();
    const targetPaneId =
      (f && f.pane && f.terminal !== this.bashAddr ? f.pane : null) ||
      allPanes.find((p) => p.focused && p.terminal !== this.bashAddr)?.pane ||
      this.lastPaneId;
    const targetPane = targetPaneId ? allPanes.find((p) => p.pane === targetPaneId) : null;

    let paneRect = null;
    if (mainWidth > 0 && targetPaneId && !targetPane?.zoomed) {
      const mainRect = {
        x: leftOffset,
        y: mainTop,
        width: mainWidth,
        height: mainHeight > 0 ? mainHeight : 800,
      };
      const tabTree = await readCoreTabTree(activeSpace?.id, targetPane?.tab || activeTab?.id);
      if (tabTree) {
        paneRect = findPaneRectInTree(tabTree, targetPaneId, mainRect, PANE_GAP);
      }
      // Fallback if docs.json isn't available (e.g. remote space): estimate column by pane order
      if (!paneRect && activeTab) {
        const tabPanes = allPanes.filter((p) => p.tab === activeTab.id && p.terminal !== this.bashAddr);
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
      x,
      y,
      width,
      height,
      widthLogical: typeof width === "number" && width > 1 ? width : 720,
      heightLogical: height,
    };
  }

  focusSig() {
    const f = focused();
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
      cx.notify();
      return;
    }

    if (this.overlayId) {
      this.closeDrawer(cx, { restoreFocus: true });
    } else {
      this.openDrawer(cx);
    }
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
    this.captureActivePaneContext();

    cx.spawn(async (cx) => {
      try {
        const targetCwd = await this.resolveTargetCwd();
        const allTerms = terminals();
        const existing = findLiveQuickBash(allTerms, this.bashAddr);
        let addr = null;
        let cdTargetAfterOpen = null;

        if (!existing) {
          this.spawning = true;
          this.busy = false;
          this.pendingTargetCwd = null;
          this.publishState();
          cx.notify();

          addr = await spawnQuickBash(targetCwd, allTerms);
          this.bashAddr = addr;
          this.bashCwd = targetCwd;
          this.spawnedAt = Date.now();
          this.hasSeenLive = false;

          // Wait briefly for herdr-app's terminals() cache to observe the newly spawned terminal
          for (let i = 0; i < 20; i++) {
            if (terminals().some((t) => t.address === addr && t.state === "live")) {
              this.hasSeenLive = true;
              break;
            }
            await new Promise((resolve) => cx.timer.after(35, resolve));
          }

          this.spawning = false;
        } else {
          // Reuse existing persistent singleton terminal
          addr = existing.address;
          this.bashAddr = addr;
          this.hasSeenLive = true;

          const state = await readBashState();
          const liveCwd = state.cwd || (await queryTerminalCwd(addr)) || existing.cwd || this.bashCwd;
          if (liveCwd) this.bashCwd = liveCwd;
          const isBusy = state.status === "busy";
          this.busy = isBusy;

          const needsCd =
            Boolean(targetCwd) &&
            normalizeComparablePath(targetCwd) !== normalizeComparablePath(this.bashCwd);

          if (isBusy) {
            // Singleton terminal is busy: never spawn a second one or corrupt stdin.
            // Float it open so the user can view output or Ctrl+C, and wait until idle to cd.
            this.pendingTargetCwd = needsCd ? targetCwd : null;
          } else {
            this.pendingTargetCwd = null;
            if (needsCd) {
              cdTargetAfterOpen = targetCwd;
              this.bashCwd = targetCwd;
            }
          }
        }

        const geo = await this.computeOverlayGeometry();
        this.overlayWidth = geo.widthLogical;
        this.overlayHeight = geo.heightLogical;
        this.openedAt = Date.now();
        this.hasGainedFocus = false;
        this.focusAtOpen = this.focusSig();
        this.stackActiveAtOpen = findNode(layout(), WORK_STACK_ID)?.active ?? WORK_BODY_ID;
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
        this.opening = false;
        this.publishState();
        cx.notify();

        // Dispatch cd asynchronously after opening so hc send's 5s agent-turn wait never blocks the UI
        if (cdTargetAfterOpen) {
          this.dispatchCdToBash(addr, cdTargetAfterOpen);
        }
      } catch (err) {
        this.opening = false;
        this.spawning = false;
        this.publishState();
        cx.notify();
        notify({
          title: "启动 Git Bash 失败",
          body: String(err?.message || err || "未知错误"),
          level: "error",
          timeout: 5000,
        });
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
    cx.notify();
  }

  observeInRender(cx) {
    if (checking()) return;

    // Sync if the popup overlay was dismissed natively by GPUI (e.g. click outside)
    if (this.reconcileClosedOverlay()) {
      const forwarded = shared(SHARED_CMD);
      if (forwarded && typeof forwarded === "object" && Number(forwarded.seq) > this.lastHandledCmdSeq) {
        this.lastHandledCmdSeq = Number(forwarded.seq);
      }
      cx.timer.after(0, (cx) => {
        this.publishState();
        cx.notify();
      });
      return;
    }

    // Handle commands forwarded from float-header
    const forwarded = shared(SHARED_CMD);
    if (forwarded && typeof forwarded === "object" && Number(forwarded.seq) > this.lastHandledCmdSeq) {
      this.lastHandledCmdSeq = Number(forwarded.seq);
      const cmd = forwarded.cmd;
      cx.timer.after(0, (cx) => {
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
    this.captureActivePaneContext();

    // Check if our singleton terminal exited (e.g. user typed `exit`)
    if (this.bashAddr) {
      const term = terminals().find((t) => t.address === this.bashAddr);
      if (term?.state === "live") {
        this.hasSeenLive = true;
      } else {
        const explicitlyFinished = term?.state === "finished";
        const missingAfterGrace =
          !term && (this.hasSeenLive || (this.spawnedAt > 0 && Date.now() - this.spawnedAt > 2500));
        if (explicitlyFinished || missingAfterGrace) {
          this.bashAddr = null;
          this.hasSeenLive = false;
          this.busy = false;
          this.pendingTargetCwd = null;
          if (this.overlayId && !this.blurScheduled) {
            this.blurScheduled = true;
            cx.timer.after(0, (cx) => {
              this.blurScheduled = false;
              this.closeDrawer(cx, { restoreFocus: true });
            });
          }
          return;
        }
      }
    }

    if (!this.overlayId) return;

    // Collapse if work-stack switched away after opening (allow opening from Kanban or History)
    const stack = findNode(layout(), WORK_STACK_ID);
    if (stack && this.stackActiveAtOpen && stack.active !== this.stackActiveAtOpen) {
      if (!this.blurScheduled) {
        this.blurScheduled = true;
        cx.timer.after(0, (cx) => {
          this.blurScheduled = false;
          this.closeDrawer(cx, { restoreFocus: false });
        });
      }
      return;
    }

    // Track keyboard focus transitions
    const f = focused();
    const isBashFocused = Boolean(this.bashAddr && f?.terminal === this.bashAddr);
    if (isBashFocused) {
      this.hasGainedFocus = true;
      return;
    }

    const elapsed = Date.now() - this.openedAt;
    const userNavigatedAway = !this.hasGainedFocus && elapsed > 450 && this.focusSig() !== this.focusAtOpen;
    if (!this.hasGainedFocus && !userNavigatedAway) {
      return;
    }

    if (!this.blurScheduled) {
      this.blurScheduled = true;
      cx.timer.after(0, (cx) => {
        this.blurScheduled = false;
        if (!this.overlayId) return;
        const cur = focused();
        if (this.bashAddr && cur?.terminal === this.bashAddr) return;
        this.closeDrawer(cx, { restoreFocus: false });
      });
    }
  }

  paletteHint() {
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const key = formatShortcut(b?.keys, win()?.platform === "macos");
    return key ? `${key}  commands` : "commands";
  }

  bashShortcutHint() {
    const b = keys().find((k) => k.section === "global" && k.action === "herdr-bash.toggle");
    if (!b?.keys) return "Alt+L";
    return formatShortcut(b.keys, win()?.platform === "macos").replace(/\s+/g, "+");
  }

  recordStatusBounds(bounds) {
    if (!bounds) return;
    const topY = Number(bounds.y);
    const h = Number(bounds.height);
    if (Number.isFinite(topY) && topY > 200 && Math.abs(topY - this.statusTopWin) > 1) {
      this.statusTopWin = topY;
      if (Number.isFinite(h) && h > 0) this.statusHeightWin = h;
      saveGeo({ statusTopWin: topY, statusHeightWin: this.statusHeightWin });
    }
  }

  renderBashButton(t, cx) {
    const active = Boolean(this.overlayId);
    const busy = this.busy;
    const spawning = this.spawning;
    const shortcut = this.bashShortcutHint();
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
          this.recordStatusBounds({ y: e.bounds.y - 4 * zoom, height: STATUS_HEIGHT * zoom });
        }
        setShared(SHARED_BTN_DOWN_AT, Date.now());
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
    this.observeInRender(cx);

    const t = theme();
    const space = spaces().find((s) => s.active);
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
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
      .on_size_change((size) => {
        if (size?.width > 100 && Math.abs(size.width - this.statusWidthWin) > 1) {
          this.statusWidthWin = size.width;
          this.statusHeightWin = size.height || this.statusHeightWin;
          saveGeo({ statusWidthWin: size.width, statusHeightWin: this.statusHeightWin });
        }
      })
      .on_mouse_move((e) => {
        if (e?.bounds) this.recordStatusBounds(e.bounds);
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
      .child(this.renderBashButton(t, cx))
      .child(div().flex_1())
      .child(
        div()
          .id("palette")
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.text_color(t.muted))
          .on_click(() => run("app.palette"))
          .child(this.paletteHint()),
      );
  }

  renderFloatHeader(cx) {
    const st = getSharedState();
    const hDir = home();
    const cwdDisplay = formatDisplayCwd(st.bashCwd || "", hDir);
    const busy = Boolean(st.busy);
    const shortcut = this.bashShortcutHint();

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
        if (latest.drawerOpen) {
          if (this.overlayId) closeOverlay(this.overlayId);
          setShared(SHARED_CMD, {
            cmd: "blur",
            overlayId: this.overlayId,
            at: Date.now(),
            seq: nextSharedCmdSeq(),
          });
        }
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
            if (this.overlayId) closeOverlay(this.overlayId);
            setShared(SHARED_CMD, {
              cmd: "close",
              overlayId: this.overlayId,
              at: Date.now(),
              seq: nextSharedCmdSeq(),
            });
          })
          .child(svg("mods/herdr-bash/icons/close.svg").size(13)),
      );
  }

  render(cx) {
    if (this.role === "float-header") return this.renderFloatHeader(cx);
    return this.renderStatus(cx);
  }
}
