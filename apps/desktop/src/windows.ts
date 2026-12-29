import { BrowserWindow, screen } from "electron";
import type { Context } from "cordis";
import type { SurfaceBounds } from "@tomradex/desktop-surface";
import type {} from "@tomradex/ipc";
import { SurfaceBoundsStore } from "./surface-bounds.js";
import { createWindow, sayChrome, type WindowOptions, type WindowPlace } from "./window.js";

/** A tab on its way into a window of its own. */
export interface TabTarget {
  /** The route the window opens on, as the renderer's hash holds it. */
  route: string;
  /** Dragged out and let go: the window opens under the pointer. */
  dropped?: boolean;
}

declare module "@tomradex/ipc" {
  interface Channels {
    "windows.openTab": (tab: TabTarget) => void;
    "windows.openFile": (route: string) => void;
  }
}

type Point = { x: number; y: number };

const DEFAULT_SIZE = { width: 1200, height: 820 };
/** How far a window steps down and right off one already standing in its place. */
const STEP = 28;
/** How much of a remembered place must still be on some screen for it to be used again. */
const VISIBLE = 64;
const PLACE_KEY = "tab-window";
const FILE_SIZE = { width: 860, height: 820 };
const FILE_MIN = { width: 480, height: 360 };
const FILE_PLACE_KEY = "file-window";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** A route as a page's address holds it. */
const hashOf = (url: string) => new URL(url, "file:///").hash;
const centre = (b: SurfaceBounds): Point => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const sameRect = (a: SurfaceBounds, b: SurfaceBounds) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * Where a window a tab moved into opens. Dropped: under the pointer, at the size last used. Otherwise
 * where the last one was left, stepped clear of any standing there; the first time, filling another
 * screen than the one the tab came from, or beside that window when there is only one screen or it
 * is not to fill one.
 */
export function placeTabWindow(opts: {
  saved: WindowPlace | null;
  at?: Point;
  /** The window the tab came from. */
  from?: SurfaceBounds;
  /** Every screen's work area, the primary first. */
  areas: SurfaceBounds[];
  /** The unmaximized bounds of the windows tabs moved into that are open now. */
  taken: SurfaceBounds[];
  /** The size of a first one. */
  first?: { width: number; height: number };
  /** Whether a first one fills another screen. */
  fills?: boolean;
}): WindowPlace {
  const { saved, at, from, areas, taken, first = DEFAULT_SIZE, fills = true } = opts;
  const primary = areas[0] ?? { x: 0, y: 0, ...first };
  const areaAt = (p: Point) => areas.find((a) => p.x >= a.x && p.x < a.x + a.width && p.y >= a.y && p.y < a.y + a.height) ?? primary;
  const fit = (b: SurfaceBounds, area: SurfaceBounds): SurfaceBounds => {
    const width = Math.min(b.width, area.width);
    const height = Math.min(b.height, area.height);
    return { x: clamp(Math.round(b.x), area.x, area.x + area.width - width), y: clamp(Math.round(b.y), area.y, area.y + area.height - height), width, height };
  };
  const size = saved ? { width: saved.width, height: saved.height } : first;

  // The pointer lands on the new window's header, a little in from its left edge.
  if (at) return fit({ x: at.x - 120, y: at.y - 16, ...size }, areaAt(at));

  const seen = (b: SurfaceBounds) =>
    areas.some((a) => Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x) >= VISIBLE && Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y) >= VISIBLE);
  if (saved && seen(saved)) {
    const occupied = (b: SurfaceBounds) => taken.some((t) => Math.abs(t.x - b.x) < STEP / 2 && Math.abs(t.y - b.y) < STEP / 2);
    if (!occupied(saved)) return saved;
    // Never filling the screen over the one already there.
    const area = areaAt(centre(saved));
    let next = fit(saved, area);
    for (let i = 0; i < 24 && occupied(next); i++) next = fit({ ...next, x: next.x + STEP, y: next.y + STEP }, area);
    return next;
  }

  const home = from ? areaAt(centre(from)) : primary;
  const other = fills ? areas.find((a) => !sameRect(a, home)) : undefined;
  if (other) return { ...fit({ x: other.x + (other.width - size.width) / 2, y: other.y + (other.height - size.height) / 2, ...size }, other), maximized: true };
  const beside = from ?? home;
  return fit({ x: beside.x + STEP * 2, y: beside.y + STEP, ...size }, home);
}

/**
 * Tomrade's own windows: the one it opens with, and any a tab moved into. The oldest one open
 * leads — the shell brings it forward, and app-wide prompts land in it alone; when it closes,
 * the next oldest takes over. A window that holds one file is not among them: it never leads.
 */
export class TomradeWindows {
  private readonly windows = new Set<BrowserWindow>();
  private readonly detached = new Set<BrowserWindow>();
  /** Each window that holds one file, with the route it opened on. */
  private readonly files = new Map<BrowserWindow, string>();
  private readonly places: SurfaceBoundsStore;

  constructor(
    private readonly ctx: Context,
    private readonly base: Omit<WindowOptions, "detached" | "lead">,
    placesFile: string
  ) {
    this.places = new SurfaceBoundsStore(placesFile);
  }

  lead(): BrowserWindow | undefined {
    return [...this.windows].find((w) => !w.isDestroyed());
  }

  all(): BrowserWindow[] {
    return [...this.windows].filter((w) => !w.isDestroyed());
  }

  /** A Tomrade window; given a tab, one that tab moved into. */
  open(tab?: TabTarget): BrowserWindow {
    if (tab && !tab.route.startsWith("/")) throw new Error(`a tab's route starts with "/": ${tab.route}`);
    const detached = tab ? { route: tab.route, place: this.placeFor(tab) } : undefined;
    const win = createWindow(this.ctx, { ...this.base, ...(detached ? { detached } : {}), lead: (w) => w === this.lead() });
    this.windows.add(win);
    win.on("closed", () => {
      this.windows.delete(win);
      this.detached.delete(win);
      for (const other of this.all()) sayChrome(other, other === this.lead());
    });
    if (detached) {
      this.detached.add(win);
      this.remember(win, detached.place, PLACE_KEY);
    }
    return win;
  }

  /** A window that holds the file at `route`: the one already showing it, else a new one. */
  openFile(route: string): { win: BrowserWindow; opened: boolean } {
    if (!route.startsWith("/file/")) throw new Error(`a file's route starts with "/file/": ${route}`);
    const hash = hashOf(`#${route}`);
    // It may have followed a link since it opened; before its page has an address, it is where it was asked to go.
    const showing = [...this.files].find(([w, asked]) => !w.isDestroyed() && hashOf(w.webContents.getURL() || `#${asked}`) === hash)?.[0];
    if (showing) return { win: showing, opened: false };
    const place = this.placeFor(undefined);
    const win = createWindow(this.ctx, { ...this.base, detached: { route, place, min: FILE_MIN }, lead: () => false });
    this.files.set(win, route);
    win.on("closed", () => void this.files.delete(win));
    // Going back restores the page's title without announcing it.
    win.webContents.on("did-navigate-in-page", () => win.setTitle(win.webContents.getTitle()));
    this.remember(win, place, FILE_PLACE_KEY);
    return { win, opened: true };
  }

  /** Where a tab's window opens; without a tab, a file's. */
  private placeFor(tab: TabTarget | undefined): WindowPlace {
    const primary = screen.getPrimaryDisplay().workArea;
    const areas = [primary, ...screen.getAllDisplays().map((d) => d.workArea).filter((a) => !sameRect(a, primary))];
    // The click that asked for it came from the focused window.
    const focused = BrowserWindow.getFocusedWindow();
    const from = focused && this.windows.has(focused) ? focused : this.lead();
    return placeTabWindow({
      saved: this.places.get(tab ? PLACE_KEY : FILE_PLACE_KEY) as WindowPlace | null,
      // The release was a moment ago; the pointer has not gone far, and needs no page zoom undone.
      ...(tab?.dropped ? { at: screen.getCursorScreenPoint() } : {}),
      ...(from ? { from: from.getBounds() } : {}),
      areas,
      taken: [...(tab ? this.detached : this.files.keys())].filter((w) => !w.isDestroyed()).map((w) => w.getNormalBounds()),
      ...(tab ? {} : { first: FILE_SIZE, fills: false })
    });
  }

  /** The last window of a kind is where the next one goes. */
  private remember(win: BrowserWindow, first: WindowPlace, key: string): void {
    this.places.set(key, first);
    let saving: NodeJS.Timeout | null = null;
    const save = () => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      this.places.set(key, { ...win.getNormalBounds(), ...(win.isMaximized() ? { maximized: true } : {}) } satisfies WindowPlace);
    };
    const later = () => {
      if (saving) clearTimeout(saving);
      saving = setTimeout(save, 300);
    };
    win.on("move", later);
    win.on("resize", later);
    win.on("maximize", later);
    win.on("unmaximize", later);
    win.on("close", () => {
      if (saving) clearTimeout(saving);
      save();
    });
  }
}
