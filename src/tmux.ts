import { exec, run } from "./exec.ts";

/** Name of the window that tiles all agent panes when grid view is on. */
export const GRID_WINDOW = "agents";

export type PaneStatus = "alive" | "dead" | "missing";

export interface PaneScreen {
  text: string;
  cursorX: number;
  cursorY: number;
  width: number;
  height: number;
}

/**
 * Agents are addressed by tmux pane id (e.g. "%12"). Pane ids are stable when panes are
 * moved between windows, so the user (or grid view) can rearrange panes freely.
 */
export interface Tmux {
  hasSession(session: string): Promise<boolean>;
  windowExists(session: string, name: string): Promise<boolean>;
  killWindow(session: string, name: string): Promise<void>;

  /** Start an agent in a new window named `name` (or in the grid if grid view is on). Returns the pane id. */
  newAgentPane(opts: { session: string; name: string; cwd: string; command: string; env?: Record<string, string> }): Promise<string>;
  paneStatus(pane: string): Promise<PaneStatus>;
  /** Unix seconds of last activity in the pane's window (output or keystrokes). */
  activity(pane: string): Promise<number>;
  paste(pane: string, text: string): Promise<void>;
  /** Send tmux key names (e.g. "Enter", "Up", "2"). */
  sendKeys(pane: string, keys: string[]): Promise<void>;
  /** Type literal text (no key-name interpretation). */
  sendText(pane: string, text: string): Promise<void>;
  /** The visible screen with colours (ANSI), cursor position and size. */
  screen(pane: string): Promise<PaneScreen>;
  capture(pane: string): Promise<string>;
  killPane(pane: string): Promise<void>;
  /** Switch the client to the pane's window and select the pane. */
  focus(pane: string): Promise<void>;

  /** Tile the given agent panes into one window. */
  grid(session: string, panes: { pane: string; name: string }[]): Promise<void>;
  /** Move agent panes back to one window each. */
  ungrid(session: string, panes: { pane: string; name: string }[]): Promise<void>;
}

const win = (session: string, name: string) => `${session}:=${name}`;

async function fmt(target: string, format: string): Promise<string | null> {
  const r = await exec("tmux", ["display-message", "-p", "-t", target, format]);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function styleGrid(target: string) {
  await exec("tmux", ["set-option", "-w", "-t", target, "pane-border-status", "top"]);
  await exec("tmux", ["set-option", "-w", "-t", target, "pane-border-format", " #{?pane_active,#[bold],}#{@ticket}#{?pane_dead, (exited),} "]);
  await exec("tmux", ["select-layout", "-t", target, "tiled"]);
}

export const tmux: Tmux = {
  async hasSession(session) {
    return (await exec("tmux", ["has-session", "-t", `=${session}`])).code === 0;
  },

  async windowExists(session, name) {
    const r = await exec("tmux", ["list-windows", "-t", `=${session}`, "-F", "#{window_name}"]);
    return r.code === 0 && r.stdout.split("\n").includes(name);
  },

  async killWindow(session, name) {
    await exec("tmux", ["kill-window", "-t", win(session, name)]);
  },

  async newAgentPane({ session, name, cwd, command, env = {} }) {
    const args = ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `${session}:`, "-n", name, "-c", cwd];
    for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
    args.push(command);
    const pane = await run("tmux", args);
    await exec("tmux", ["set-option", "-p", "-t", pane, "@ticket", name]);
    // Keep the pane around if claude exits so the harness can see it and offer a restart.
    await exec("tmux", ["set-option", "-p", "-t", pane, "remain-on-exit", "on"]);
    if (await tmux.windowExists(session, GRID_WINDOW)) {
      const r = await exec("tmux", ["join-pane", "-d", "-s", pane, "-t", win(session, GRID_WINDOW)]);
      if (r.code === 0) await styleGrid(win(session, GRID_WINDOW));
    }
    return pane;
  },

  async paneStatus(pane) {
    // display-message falls back to the current pane for unknown targets, so look it up explicitly.
    const r = await exec("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_dead}"]);
    const line = r.stdout.split("\n").find((l) => l.split(" ")[0] === pane);
    if (!line) return "missing";
    return line.endsWith(" 1") ? "dead" : "alive";
  },

  async activity(pane) {
    return Number(await fmt(pane, "#{window_activity}")) || 0;
  },

  async paste(pane, text) {
    const buf = `harness-${process.pid}-${Date.now()}`;
    await run("tmux", ["load-buffer", "-b", buf, "-"], { input: text });
    // -p = bracketed paste so multi-line text doesn't submit early; -d deletes the buffer.
    await run("tmux", ["paste-buffer", "-p", "-d", "-b", buf, "-t", pane]);
    await new Promise((r) => setTimeout(r, 300));
    await run("tmux", ["send-keys", "-t", pane, "Enter"]);
  },

  async sendKeys(pane, keys) {
    if (keys.length) await run("tmux", ["send-keys", "-t", pane, ...keys]);
  },

  async sendText(pane, text) {
    if (text) await run("tmux", ["send-keys", "-t", pane, "-l", "--", text]);
  },

  async screen(pane) {
    const [text, info] = await Promise.all([
      exec("tmux", ["capture-pane", "-p", "-e", "-N", "-t", pane]),
      fmt(pane, "#{cursor_x} #{cursor_y} #{pane_width} #{pane_height}"),
    ]);
    const [cursorX, cursorY, width, height] = (info ?? "0 0 80 24").split(" ").map(Number);
    return { text: text.stdout.replace(/\n$/, ""), cursorX, cursorY, width, height };
  },

  async capture(pane) {
    return (await exec("tmux", ["capture-pane", "-p", "-J", "-t", pane])).stdout;
  },

  async killPane(pane) {
    await exec("tmux", ["kill-pane", "-t", pane]);
  },

  async focus(pane) {
    await run("tmux", ["select-window", "-t", pane]);
    await run("tmux", ["select-pane", "-t", pane]);
  },

  async grid(session, panes) {
    if (!panes.length) return;
    let target: string;
    if (await tmux.windowExists(session, GRID_WINDOW)) {
      target = win(session, GRID_WINDOW);
    } else {
      // Turn the first agent's window into the grid window, then pull the others in.
      const first = panes[0].pane;
      await run("tmux", ["rename-window", "-t", first, GRID_WINDOW]);
      target = (await fmt(first, "#{session_name}:#{window_id}"))!;
    }
    const gridWindowId = await fmt(target, "#{window_id}");
    let after: string | null = null; // join each pane after the previous one to keep ticket order
    for (const { pane } of panes) {
      if ((await fmt(pane, "#{window_id}")) !== gridWindowId) {
        await exec("tmux", ["join-pane", "-d", "-s", pane, "-t", after ?? target]);
        await exec("tmux", ["select-layout", "-t", target, "tiled"]); // keep room for the next pane
      }
      after = pane;
    }
    await styleGrid(target);
    await exec("tmux", ["select-window", "-t", target]);
  },

  async ungrid(session, panes) {
    if (!(await tmux.windowExists(session, GRID_WINDOW))) return;
    const gridWindowId = await fmt(win(session, GRID_WINDOW), "#{window_id}");
    const inGrid = [];
    for (const p of panes) if ((await fmt(p.pane, "#{window_id}")) === gridWindowId) inGrid.push(p);
    // Break all but the last out; the last one keeps the grid window, which we rename.
    for (const p of inGrid.slice(0, -1)) await exec("tmux", ["break-pane", "-d", "-s", p.pane, "-n", p.name]);
    const last = inGrid.at(-1);
    if (last) {
      await exec("tmux", ["set-option", "-w", "-t", last.pane, "pane-border-status", "off"]);
      await exec("tmux", ["rename-window", "-t", last.pane, last.name]);
    }
  },
};
