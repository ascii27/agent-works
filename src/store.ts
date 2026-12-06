import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type TicketState =
  | "starting"
  | "working"
  | "publishing"
  | "waiting_deploy"
  | "deploying"
  | "verifying"
  | "merge_queued"
  | "merging"
  | "done"
  | "paused"
  | "failed"
  | "abandoned";

export const TERMINAL_STATES: TicketState[] = ["done", "abandoned"];
/** States that count toward maxConcurrentAgents (agents actively coding). */
export const CODING_STATES: TicketState[] = ["starting", "working"];

export interface Ticket {
  identifier: string; // e.g. TF-41 (primary key)
  linear_id: string;
  team_id: string;
  project: string; // Linear project name
  repo: string;
  title: string;
  url: string;
  branch: string;
  worktree: string;
  state: TicketState;
  /** Non-null when the agent needs the user; holds the reason. */
  alert: string | null;
  /** 1 while the agent is mid-turn (between UserPromptSubmit and Stop). */
  busy: number;
  ready: number; // agent called `harness ready` at least once
  session_id: string;
  pr_number: number | null;
  pr_url: string | null;
  last_deployed_sha: string | null;
  deploy_url: string | null;
  /** What the deploy stage concluded, for the review post: the agent's deploy checks, why no deploy was needed, or why none ran (ASC-107). */
  deploy_result: string | null;
  /** Unused since ASC-122 (sessions run in the runner, keyed by ticket id); the column stays for old databases. */
  pane_id: string | null;
  /** Unused since session events (ASC-122); kept so old databases still load. */
  transcript_path: string | null;
  /** JSON of a pending question/permission prompt (see Ask in harness.ts), or null. */
  ask: string | null;
  /** JSON of the last tool call auto mode denied this turn (the SDK's permission_denied); becomes a permission ask when the agent stops (ASC-104). */
  denied: string | null;
  /** ts of the message that opens this ticket's Slack thread, once one was posted. */
  slack_ts: string | null;
  /** askRef of the last prompt posted to Slack: a directive without a ref may only answer that one. */
  slack_ask_ref: string | null;
  /** When Agent Works last posted in this ticket's thread (ms); heartbeats count from it. */
  slack_posted_at: number | null;
  last_pushed_sha: string | null;
  touched: string; // JSON string[]
  /** 1 when the worktree's CLAUDE.md has a Deploy section; refreshed at start and on each stop, so reads skip the agent machine. */
  deployable: number;
  desc_hash: string | null;
  note: string | null;
  queued_at: number | null;
  last_stop_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface Nudge {
  id: number;
  ticket: string;
  text: string;
  created_at: number;
  delivered_at: number | null;
}

export interface EventRow {
  id: number;
  ticket: string | null;
  kind: string;
  detail: string;
  at: number;
}

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tickets (
        identifier TEXT PRIMARY KEY,
        linear_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        project TEXT NOT NULL,
        repo TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        branch TEXT NOT NULL,
        worktree TEXT NOT NULL,
        state TEXT NOT NULL,
        alert TEXT,
        busy INTEGER NOT NULL DEFAULT 0,
        ready INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        pr_number INTEGER,
        pr_url TEXT,
        last_deployed_sha TEXT,
        deploy_url TEXT,
        deploy_result TEXT,
        pane_id TEXT,
        transcript_path TEXT,
        ask TEXT,
        denied TEXT,
        slack_ts TEXT,
        slack_ask_ref TEXT,
        slack_posted_at INTEGER,
        last_pushed_sha TEXT,
        touched TEXT NOT NULL DEFAULT '[]',
        deployable INTEGER NOT NULL DEFAULT 0,
        desc_hash TEXT,
        note TEXT,
        queued_at INTEGER,
        last_stop_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS nudges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS leases (
        repo TEXT PRIMARY KEY,
        holder TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS overlaps (
        a TEXT NOT NULL, b TEXT NOT NULL, files TEXT NOT NULL,
        PRIMARY KEY (a, b)
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.migrate();
  }

  /** Bring databases created by earlier versions up to the current schema. */
  private migrate() {
    const cols = (table: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols("tickets").includes("deploy_url")) this.db.exec("ALTER TABLE tickets ADD COLUMN deploy_url TEXT");
    if (!cols("tickets").includes("deploy_result")) this.db.exec("ALTER TABLE tickets ADD COLUMN deploy_result TEXT");
    if (!cols("tickets").includes("pane_id")) this.db.exec("ALTER TABLE tickets ADD COLUMN pane_id TEXT");
    if (!cols("tickets").includes("transcript_path")) this.db.exec("ALTER TABLE tickets ADD COLUMN transcript_path TEXT");
    if (!cols("tickets").includes("deployable")) this.db.exec("ALTER TABLE tickets ADD COLUMN deployable INTEGER NOT NULL DEFAULT 0");
    if (!cols("tickets").includes("ask")) this.db.exec("ALTER TABLE tickets ADD COLUMN ask TEXT");
    if (!cols("tickets").includes("denied")) this.db.exec("ALTER TABLE tickets ADD COLUMN denied TEXT");
    if (!cols("tickets").includes("slack_ts")) this.db.exec("ALTER TABLE tickets ADD COLUMN slack_ts TEXT");
    if (!cols("tickets").includes("slack_ask_ref")) this.db.exec("ALTER TABLE tickets ADD COLUMN slack_ask_ref TEXT");
    if (!cols("tickets").includes("slack_posted_at")) this.db.exec("ALTER TABLE tickets ADD COLUMN slack_posted_at INTEGER");
    if (cols("leases").includes("vm")) {
      // Leases used to be keyed by exe.dev VM; they're now per repo. They're transient, so start fresh.
      this.db.exec("DROP TABLE leases; CREATE TABLE leases (repo TEXT PRIMARY KEY, holder TEXT, updated_at INTEGER NOT NULL);");
    }
    this.db.exec("UPDATE tickets SET state = 'waiting_deploy' WHERE state = 'waiting_vm'");
  }

  // ---- kv: small daemon state (e.g. how far the runner's event log has been read) ----
  getKv(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setKv(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---- tickets ----
  insertTicket(t: Omit<Ticket, "created_at" | "updated_at">): Ticket {
    const now = Date.now();
    const row = { ...t, created_at: now, updated_at: now };
    const cols = Object.keys(row);
    this.db
      .prepare(`INSERT INTO tickets (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`)
      .run(row as any);
    return this.getTicket(t.identifier)!;
  }

  getTicket(identifier: string): Ticket | undefined {
    return this.db.prepare("SELECT * FROM tickets WHERE identifier = ?").get(identifier) as Ticket | undefined;
  }

  updateTicket(identifier: string, patch: Partial<Ticket>): Ticket {
    const entries = Object.entries(patch).filter(([k]) => k !== "identifier");
    if (entries.length) {
      const sets = entries.map(([k]) => `${k} = @${k}`).join(", ");
      this.db
        .prepare(`UPDATE tickets SET ${sets}, updated_at = @__now WHERE identifier = @__id`)
        .run({ ...Object.fromEntries(entries), __now: Date.now(), __id: identifier } as any);
    }
    const t = this.getTicket(identifier);
    if (!t) throw new Error(`unknown ticket ${identifier}`);
    return t;
  }

  allTickets(): Ticket[] {
    return this.db.prepare("SELECT * FROM tickets ORDER BY created_at").all() as unknown as Ticket[];
  }

  activeTickets(): Ticket[] {
    return this.allTickets().filter((t) => !TERMINAL_STATES.includes(t.state));
  }

  hasTicket(identifier: string): boolean {
    return !!this.getTicket(identifier);
  }

  // ---- nudges ----
  addNudge(ticket: string, text: string): void {
    this.db.prepare("INSERT INTO nudges (ticket, text, created_at) VALUES (?, ?, ?)").run(ticket, text, Date.now());
  }
  pendingNudges(ticket: string): Nudge[] {
    return this.db
      .prepare("SELECT * FROM nudges WHERE ticket = ? AND delivered_at IS NULL ORDER BY id")
      .all(ticket) as unknown as Nudge[];
  }
  markNudgesDelivered(ids: number[]): void {
    const stmt = this.db.prepare("UPDATE nudges SET delivered_at = ? WHERE id = ?");
    for (const id of ids) stmt.run(Date.now(), id);
  }

  // ---- leases ----
  leaseHolder(repo: string): string | null {
    const r = this.db.prepare("SELECT holder FROM leases WHERE repo = ?").get(repo) as { holder: string | null } | undefined;
    return r?.holder ?? null;
  }
  setLease(repo: string, holder: string | null): void {
    this.db
      .prepare(
        "INSERT INTO leases (repo, holder, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET holder = excluded.holder, updated_at = excluded.updated_at",
      )
      .run(repo, holder, Date.now());
  }
  allLeases(): { repo: string; holder: string | null }[] {
    return this.db.prepare("SELECT repo, holder FROM leases").all() as any;
  }

  // ---- overlaps ----
  getOverlap(a: string, b: string): string[] {
    const [x, y] = [a, b].sort();
    const r = this.db.prepare("SELECT files FROM overlaps WHERE a = ? AND b = ?").get(x, y) as { files: string } | undefined;
    return r ? JSON.parse(r.files) : [];
  }
  setOverlap(a: string, b: string, files: string[]): void {
    const [x, y] = [a, b].sort();
    this.db
      .prepare("INSERT INTO overlaps (a, b, files) VALUES (?, ?, ?) ON CONFLICT(a, b) DO UPDATE SET files = excluded.files")
      .run(x, y, JSON.stringify(files));
  }

  // ---- events ----
  log(ticket: string | null, kind: string, detail = ""): void {
    this.db.prepare("INSERT INTO events (ticket, kind, detail, at) VALUES (?, ?, ?, ?)").run(ticket, kind, detail, Date.now());
  }
  recentEvents(limit = 50): EventRow[] {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as unknown as EventRow[];
  }
}
