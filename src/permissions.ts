// Pre-approved commands for a ticket's session (ASC-109). Auto mode's classifier blocked a repo's own
// documented deploy (`npm run deploy`) as destructive, and the agent stopped and waited for Michael.
// The repo's CLAUDE.md is Michael's word on how to deploy and check it, so the commands it documents for
// that are allowed up front in the session settings, and the deploy stage never waits on a prompt.
//
// Which commands count:
// - in a section whose heading mentions deploying, and in any paragraph that mentions deploying: every
//   command in a code block or an inline code span;
// - anywhere else: only checks (tests, typecheck, lint). Builds can cost money (cloud builds), so they count only for deploys.
// A span in a sentence that says never / don't / do not / avoid is a warning, not an instruction, and
// commands that are destructive by any reading (rm -rf, force pushes, hard resets, sudo) never count.
// Expo's `eas` counts only for what publishes, checks or reads updates (EAS_ALLOWED): a native build spends the
// Expo plan's build allowance and `eas credentials` changes signing, so those wait for Michael however they're
// documented (ASC-200).

/** harness subcommands an agent runs on its own. `ship` and `deploy` stay out: they need Michael. */
export const HARNESS_ALLOW = ["ready", "deployed", "deploy-failed", "no-deploy", "note", "progress", "status", "siblings"].map((c) => `Bash(harness ${c}:*)`);

const CHECK = /\b(test|tests|typecheck|type-check|tsc|lint|check|pytest|vitest|jest)\b/;
const NEGATED = /\b(never|don'?t|do not|avoid|must not)\b/i;
const DANGEROUS = /(\brm\s+-[a-z]*[rf]|--force\b|\bpush\s+-f\b|reset\s+--hard|\bsudo\b|\bmkfs\b|\bdd\s+if=|>\s*\/dev\/|\bchmod\s+-R\s+777)/;
// A command starts with a program name or a path to a script: `npm run deploy`, `./scripts/deploy.sh`.
/**
 * The `eas` subcommands a session may run unprompted: publish, republish (the undo), fingerprints, and reading.
 * Everything else (build, credentials, submit, device, env, secret, login, update:delete …) is never pre-approved.
 */
export const EAS_ALLOWED = new Set(["update", "update:republish", "update:list", "update:view", "fingerprint:generate", "fingerprint:compare", "build:list", "build:view", "channel:list", "channel:view", "branch:list", "branch:view", "whoami", "config"]);
// The program itself: `eas`, `eas-cli`, `eas-cli@28`, `./node_modules/.bin/eas`.
const EAS_WORD = /^(?:\S*\/)?eas(?:-cli(?:@\S*)?)?$/;

/**
 * A command that runs Expo's `eas` with a subcommand outside EAS_ALLOWED, however it is launched: directly, through
 * `npx`/`pnpm dlx`, or wrapped (`env X=1 eas build`, `time eas build`). Every `eas` word counts, and the word after
 * it is the subcommand; an `eas` with nothing after it is refused too.
 */
export function easForbidden(cmd: string): boolean {
  const words = cmd.trim().split(/\s+/);
  return words.some((w, i) => EAS_WORD.test(w) && !EAS_ALLOWED.has(words[i + 1] ?? ""));
}

const LOOKS_LIKE_COMMAND = /^(\.{0,2}\/)?[a-z][\w.\/-]*( |$)/;

/** One code-block line or code span as a command, or null when it isn't one. */
function asCommand(raw: string): string | null {
  let s = raw.trim().replace(/^\$\s+/, "");
  s = s.replace(/\s+#.*$/, "").trim(); // trailing shell comment
  if (!s || s.startsWith("#") || s.length > 200) return null;
  // Stop at placeholders (`<url>`, `$VAR`, `{x}`, `[branch]`): what comes before is a prefix to allow.
  const cut = s.search(/[<$`{[]/);
  if (cut >= 0) s = s.slice(0, cut).trim();
  if (!LOOKS_LIKE_COMMAND.test(s) || !s.includes(" ") && !/^\.{1,2}\//.test(s)) return null;
  if (/[|;&><]/.test(s) || DANGEROUS.test(s) || easForbidden(s)) return null;
  return s;
}

interface Block {
  /** Inside a section whose heading mentions deploying. */
  deploySection: boolean;
  text: string;
  fenced: boolean;
}

/** The document as code blocks and prose paragraphs, each tagged with its section. */
function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  let level = 0; // heading level of the deploy section we are in; 0 = none
  let fence: string[] | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ deploySection: level > 0, text: para.join(" "), fenced: false });
    para = [];
  };
  for (const line of markdown.split("\n")) {
    if (fence) {
      if (/^\s*(```|~~~)/.test(line)) {
        out.push({ deploySection: level > 0, text: fence.join("\n"), fenced: true });
        fence = null;
      } else fence.push(line);
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      fence = [];
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const l = h[1].length;
      if (level && l <= level) level = 0;
      if (!level && /\bdeploy/i.test(h[2])) level = l;
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line.trim());
  }
  flush();
  return out;
}

/** The commands the repo's CLAUDE.md documents for deploying it and checking it. */
export function documentedCommands(markdown: string): string[] {
  const found = new Set<string>();
  for (const b of blocks(markdown)) {
    const deploy = b.deploySection || /\bdeploy/i.test(b.text);
    if (b.fenced) {
      for (const line of b.text.split("\n")) {
        const c = asCommand(line);
        if (c && (deploy || CHECK.test(c))) found.add(c);
      }
      continue;
    }
    for (const sentence of b.text.split(/(?<=[.!?])\s+(?=[A-Z(])/)) {
      // Emphasis markers go first: "Do **not** run" is as much a warning as "Do not run".
      if (NEGATED.test(sentence.replace(/[*_]+/g, ""))) continue;
      const deployHere = b.deploySection || /\bdeploy/i.test(sentence);
      for (const m of sentence.matchAll(/`([^`\n]+)`/g)) {
        const c = asCommand(m[1]);
        if (c && (deployHere || CHECK.test(c))) found.add(c);
      }
    }
  }
  return [...found];
}

/** Claude Code allow rules for a command and any arguments after it. */
export function allowRules(commands: string[]): string[] {
  return commands.map((c) => `Bash(${c}:*)`);
}

/**
 * Always refused in a session's settings, whatever CLAUDE.md says. Builds and signing are Michael's for now (ASC-200:
 * the agent asks him to build on his Mac), and `eas update:delete` can't be undone. Claude Code matches `X:*` as X
 * alone or X then a space, so `eas build:*` leaves `eas build:list` alone. These catch accidents; a determined
 * agent could still reach the same API another way.
 */
export const EAS_DENY = ["build", "credentials", "submit", "update:delete", "build:resign", "device:delete"].flatMap((c) => [
  ...["eas", "npx eas", "npx eas-cli"].map((p) => `Bash(${p} ${c}:*)`),
  // A pinned version (`npx eas-cli@28.5.0 build …`): wildcard rules, alone and with arguments.
  `Bash(npx eas-cli@* ${c})`,
  `Bash(npx eas-cli@* ${c} *)`,
]);

/** The session's pre-approved commands: harness's own, plus what the checkout's CLAUDE.md files (their contents) document. */
export function sessionAllowRules(claudeMds: string[]): string[] {
  return [...new Set([...HARNESS_ALLOW, ...allowRules(claudeMds.flatMap(documentedCommands))])];
}

/** A session's `permissions` settings: the allow rules, and EAS_DENY. `harness` = include HARNESS_ALLOW (ticket sessions). */
export function sessionPermissions(claudeMds: string[], opts: { harness?: boolean } = {}): { allow: string[]; deny: string[] } {
  const documented = allowRules(claudeMds.flatMap(documentedCommands));
  return { allow: [...new Set([...(opts.harness === false ? [] : HARNESS_ALLOW), ...documented])], deny: EAS_DENY };
}
