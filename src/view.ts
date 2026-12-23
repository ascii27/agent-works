import type { Issue, Reviewer, ReviewRun, Ticket } from "./store.ts";
import { REVIEW_ALERTS, reviewAllowsShip } from "./reviews.ts";
import { AGENT_STOPPED_ALERT, SESSION_DOWN_ALERT, parseAsk, type Ask } from "./harness.ts";

/** Where a ticket stands on the production line in the web UI. */
export type Stage = "building" | "deploying" | "review" | "shipping" | "done";
/** Robot face, one per status (see docs/superpowers/specs/2026-11-29-web-ui-design.md). */
export type Face = "work" | "alert" | "deploy" | "queued" | "happy" | "excited" | "sleepy";

export type Card =
  | { kind: "question"; questions: Extract<Ask, { kind: "question" }>["questions"] }
  | { kind: "permission"; tool: string; input: Record<string, unknown>; options: { n: number; label: string }[] }
  | { kind: "review"; url: string | null; prUrl: string | null; message: string | null; deployNote: string | null }
  | { kind: "reply"; message: string | null }
  | { kind: "trouble"; message: string; canRestart: boolean }
  /** Reviewer trouble: Run again, or Ship anyway with a reason. */
  | { kind: "review_blocked"; message: string };

/** One reviewer's run on the current commit. */
export interface ReviewView {
  reviewer: Reviewer;
  status: ReviewRun["status"];
  sha: string;
  issues: Issue[];
  notes: string[];
  error: string | null;
  /** The verdict came from the same diff before a rebase. */
  carried: boolean;
  startedAt: number;
  finishedAt: number | null;
  /** What it is doing, while it runs. */
  step: string | null;
}

export function reviewView(r: ReviewRun, step: string | null): ReviewView {
  return {
    reviewer: r.reviewer, status: r.status, sha: r.sha, issues: r.issues, notes: (r.meta.notes as string[] | undefined) ?? [], error: r.error,
    carried: r.carried_from !== null, startedAt: r.started_at, finishedAt: r.finished_at, step,
  };
}

export interface TicketView {
  identifier: string;
  title: string;
  project: string;
  url: string;
  branch: string;
  state: Ticket["state"];
  stage: Stage;
  face: Face;
  status: string;
  needsYou: boolean;
  card: Card | null;
  prUrl: string | null;
  deployUrl: string | null;
  touched: string[];
  createdAt: number;
  updatedAt: number;
  /** The ticket still has a Claude session (live or to be restarted). */
  hasSession: boolean;
  /** The agent is mid-turn: the board shows Stop. */
  busy: boolean;
  /** Empty without reviewers, or before the first push. */
  reviews: ReviewView[];
  /** The reviewers don't stand in the way of shipping. */
  canShip: boolean;
}

export const PROJECT_COLORS = ["#4fb3ff", "#c78bff", "#ffc21a", "#5fe0c0", "#ff8fa3", "#b6e35a", "#ff9f5a", "#9fb4ff"];

export function stageOf(state: Ticket["state"]): Stage {
  switch (state) {
    case "publishing":
    case "deploying":
    case "waiting_deploy":
      return "deploying";
    case "verifying":
      return "review";
    case "merge_queued":
    case "merging":
      return "shipping";
    case "done":
    case "abandoned":
      return "done";
    default:
      return "building";
  }
}

function permissionVerb(tool: string): string {
  if (tool === "Bash") return "Wants to run a command";
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) return "Wants to change a file";
  if (tool === "WebFetch" || tool === "WebSearch") return "Wants to go online";
  return `Wants to use ${tool.replace(/^mcp__/, "").replace(/__/g, " ")}`;
}

export interface ViewExtras {
  /** The agent's latest message (from its transcript). */
  lastMessage: string | null;
  /** Options of a permission dialog currently on screen. */
  permissionOptions: { n: number; label: string }[];
  /** Who holds the deploy slot in this ticket's repo. */
  deployHolder: string | null;
  reviews: ReviewView[];
}

export function viewTicket(t: Ticket, x: ViewExtras): TicketView {
  const ask = parseAsk(t);
  const stage = stageOf(t.state);
  let face: Face;
  let status: string;
  let card: Card | null = null;

  if (ask?.kind === "question") {
    face = "alert";
    status = "Has a question";
    card = { kind: "question", questions: ask.questions };
  } else if (ask?.kind === "permission") {
    face = "alert";
    status = ask.blocked ? `${permissionVerb(ask.tool)} (auto mode blocked it)` : permissionVerb(ask.tool);
    card = { kind: "permission", tool: ask.tool, input: ask.input, options: x.permissionOptions };
  } else if (t.alert === SESSION_DOWN_ALERT) {
    face = "alert";
    status = "Session stopped";
    card = { kind: "trouble", message: "The Claude session for this ticket isn't running.", canRestart: true };
  } else if (t.state === "failed") {
    face = "alert";
    status = "Failed to start";
    card = { kind: "trouble", message: t.alert ?? "The harness couldn't start this ticket.", canRestart: true };
  } else if (t.alert && REVIEW_ALERTS.includes(t.alert)) {
    face = "alert";
    status = "Reviewers need you";
    card = { kind: "review_blocked", message: t.alert };
  } else if (t.alert) {
    face = "alert";
    status = t.alert === AGENT_STOPPED_ALERT ? "Waiting for your reply" : "Needs you";
    card = { kind: "reply", message: x.lastMessage ?? (t.alert === AGENT_STOPPED_ALERT ? null : t.alert) };
  } else {
    switch (t.state) {
      case "starting":
        face = "work";
        status = "Starting up";
        break;
      case "working":
        face = t.busy ? "work" : "sleepy";
        status = t.busy ? (t.note ?? "Working") : "Idle";
        break;
      case "paused":
        face = "sleepy";
        status = t.note ?? "Paused";
        break;
      case "publishing":
        face = "deploy";
        status = "Pushing the branch";
        break;
      case "deploying":
        face = "deploy";
        status = "Deploying…";
        break;
      case "waiting_deploy":
        face = "queued";
        status = x.deployHolder ? `Queued behind ${x.deployHolder}` : "Queued to deploy";
        break;
      case "verifying":
        if (t.review === "fail") {
          face = "work";
          status = "Fixing reviewer findings";
        } else if (t.busy) {
          face = "work";
          status = "Working on your feedback";
        } else if (!reviewAllowsShip(t)) {
          face = "work";
          status = "Reviewers checking";
        } else {
          face = "happy";
          status = t.deploy_url ? "Live · try it" : "Ready · check the PR";
          const failed = t.note?.startsWith("deploy failed") ? t.note : null;
          card = { kind: "review", url: t.deploy_url, prUrl: t.pr_url, message: x.lastMessage, deployNote: failed };
        }
        break;
      case "merge_queued":
        face = "excited";
        status = "Waiting to merge";
        break;
      case "merging":
        face = "excited";
        status = t.note ?? "Merging";
        break;
      default:
        face = "sleepy";
        status = t.state === "done" ? "Shipped" : "Abandoned";
    }
  }

  let touched: string[] = [];
  try {
    touched = JSON.parse(t.touched);
  } catch {}

  return {
    identifier: t.identifier,
    title: t.title,
    project: t.project,
    url: t.url,
    branch: t.branch,
    state: t.state,
    stage,
    face,
    status,
    needsYou: card !== null,
    card,
    prUrl: t.pr_url,
    deployUrl: t.deploy_url,
    touched,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    hasSession: !["done", "abandoned", "failed"].includes(t.state),
    busy: Boolean(t.busy),
    reviews: x.reviews,
    canShip: reviewAllowsShip(t),
  };
}
