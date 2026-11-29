import { LinearClient } from "@linear/sdk";
import type { LinearStateNames } from "./config.ts";

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  branchName: string;
  priority: number;
  createdAt: Date;
  teamId: string;
  stateName: string;
  stateType: string;
}

export interface LinearComment {
  author: string;
  body: string;
  createdAt: Date;
}

export type StateKey = keyof LinearStateNames;

export interface LinearApi {
  listIssuesInState(projectName: string, stateName: string): Promise<LinearIssue[]>;
  getIssue(id: string): Promise<LinearIssue>;
  comments(id: string): Promise<LinearComment[]>;
  comment(id: string, body: string): Promise<void>;
  setState(issueId: string, teamId: string, key: StateKey): Promise<void>;
  /** For the settings form's pickers. Optional so test fakes can skip them. */
  projectNames?(): Promise<string[]>;
  stateNames?(): Promise<string[]>;
  setApiKey?(apiKey: string): void;
}

export class Linear implements LinearApi {
  private client: LinearClient;
  private stateCache = new Map<string, Map<string, string>>(); // teamId -> name(lower) -> stateId

  constructor(apiKey: string, private names: LinearStateNames) {
    this.client = new LinearClient({ apiKey });
  }

  setApiKey(apiKey: string) {
    this.client = new LinearClient({ apiKey });
    this.stateCache.clear();
  }

  async projectNames() {
    const res = await this.client.projects({ first: 250 });
    return [...new Set(res.nodes.map((p) => p.name))].sort((a, b) => a.localeCompare(b));
  }

  async stateNames() {
    const res = await this.client.workflowStates({ first: 250 });
    return [...new Set(res.nodes.map((s) => s.name))].sort((a, b) => a.localeCompare(b));
  }

  private async toIssue(i: any): Promise<LinearIssue> {
    const [state, team] = await Promise.all([i.state, i.team]);
    return {
      id: i.id,
      identifier: i.identifier,
      title: i.title,
      description: i.description ?? "",
      url: i.url,
      branchName: i.branchName,
      priority: i.priority ?? 0,
      createdAt: i.createdAt,
      teamId: team?.id ?? "",
      stateName: state?.name ?? "",
      stateType: state?.type ?? "",
    };
  }

  async listIssuesInState(projectName: string, stateName: string) {
    const res = await this.client.issues({
      first: 50,
      filter: { project: { name: { eq: projectName } }, state: { name: { eqIgnoreCase: stateName } } },
    });
    const issues = await Promise.all(res.nodes.map((n) => this.toIssue(n)));
    // Linear priority: 1 urgent .. 4 low, 0 none → sort none last.
    const pri = (p: number) => (p === 0 ? 5 : p);
    return issues.sort((a, b) => pri(a.priority) - pri(b.priority) || +a.createdAt - +b.createdAt);
  }

  async getIssue(id: string) {
    return this.toIssue(await this.client.issue(id));
  }

  async comments(id: string) {
    const issue = await this.client.issue(id);
    const res = await issue.comments({ first: 50 });
    const out: LinearComment[] = [];
    for (const c of res.nodes) {
      const user = await c.user;
      out.push({ author: user?.name ?? "unknown", body: c.body, createdAt: c.createdAt });
    }
    return out.sort((a, b) => +a.createdAt - +b.createdAt);
  }

  async comment(id: string, body: string) {
    await this.client.createComment({ issueId: id, body });
  }

  private async stateId(teamId: string, key: StateKey): Promise<string> {
    let map = this.stateCache.get(teamId);
    if (!map) {
      const team = await this.client.team(teamId);
      const states = await team.states();
      map = new Map(states.nodes.map((s) => [s.name.toLowerCase(), s.id]));
      this.stateCache.set(teamId, map);
    }
    const id = map.get(this.names[key].toLowerCase());
    if (!id) throw new Error(`Linear team has no workflow state named "${this.names[key]}" (set linearStates.${key} in config)`);
    return id;
  }

  async setState(issueId: string, teamId: string, key: StateKey) {
    await this.client.updateIssue(issueId, { stateId: await this.stateId(teamId, key) });
  }
}
