// Agent Works settings panel. Edits ~/.agent-works/config.yaml through /api/settings.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const MODES = {
  auto: "Auto: Claude decides which actions are safe to run and asks about the rest",
  default: "Ask: Claude asks before every command and edit",
  acceptEdits: "Accept edits: file edits run freely, commands still ask",
  plan: "Plan: Claude plans but doesn't change anything",
  bypassPermissions: "Bypass: nothing asks (only for sandboxed machines)",
};
const STATES = [
  ["todo", "To do", "Tickets in this state get picked up"],
  ["inProgress", "In progress", "Set when an agent starts"],
  ["inReview", "In review", "Set once the change is deployed for you"],
  ["done", "Done", "Set after the merge"],
];

// Same order as PROJECT_COLORS in src/view.ts, so a project keeps its hard-hat colour here.
const COLORS = ["#4fb3ff", "#c78bff", "#ffc21a", "#5fe0c0", "#ff8fa3", "#b6e35a", "#ff9f5a", "#9fb4ff"];
const S = { data: null, form: null, saved: "", linear: null, keyOpen: false, botOpen: false, appOpen: false, slackResult: null, testing: false, saving: false, login: null, loginMsg: null, toast: () => {}, onOpen: () => {} };

const SECRET_INPUTS = ["#set-key", "#set-bot", "#set-app"];
const typed = (sel) => ($(sel)?.value ?? "").trim();
const dirty = () => S.form && (JSON.stringify(S.form) !== S.saved || SECRET_INPUTS.some((s) => typed(s) !== ""));

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  return res.json();
}

export function initSettings({ toast, onOpen }) {
  S.toast = toast;
  S.onOpen = onOpen ?? (() => {});
  $("#open-settings").addEventListener("click", openSettings);
  $("#scrim").addEventListener("click", closeSettings);
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("settings-open")) closeSettings();
  });
}

export async function openSettings() {
  S.onOpen(); // closes a robot's detail panel, so only one panel is open
  document.body.classList.add("settings-open");
  $("#settings").setAttribute("aria-hidden", "false");
  // Keep unsaved edits if the panel is reopened.
  if (!dirty()) {
    $("#set-body").innerHTML = `<p class="note">Loading…</p>`;
    await load();
  } else render();
  if (!S.linear) void loadLinear();
}

export function closeSettings() {
  document.body.classList.remove("settings-open");
  $("#settings").setAttribute("aria-hidden", "true");
}

async function load() {
  try {
    S.data = await api("/api/settings");
    if (S.data.ok === false) throw new Error(S.data.message);
  } catch (e) {
    $("#set-body").innerHTML = `<p class="note bad">Couldn't read the settings: ${esc(e.message)}</p>`;
    return;
  }
  S.login = await api("/api/login").catch(() => null);
  S.loginMsg = null;
  S.form = structuredClone(S.data.form);
  S.saved = JSON.stringify(S.form);
  S.keyOpen = !S.data.linearKey;
  S.botOpen = !S.data.slackBotToken;
  S.appOpen = !S.data.slackAppToken;
  render();
}

async function loadLinear() {
  const r = await api("/api/settings/linear").catch((e) => ({ ok: false, message: e.message }));
  S.linear = r.ok ? r : { projects: [], states: [], error: r.message };
  fillLists();
}

function fillLists() {
  if (!S.linear) return;
  const opts = (xs) => xs.map((x) => `<option value="${esc(x)}">`).join("");
  $("#dl-projects").innerHTML = opts(S.linear.projects);
  $("#dl-states").innerHTML = opts(S.linear.states);
}

// ------------------------------------------------------------------ rendering

function num(key, label, unit, help, min, max) {
  return `<label class="field">
    <span class="lbl">${label}</span>
    <span class="num"><input type="number" inputmode="numeric" min="${min}" max="${max}" data-k="${key}" value="${esc(S.form[key])}">${unit ? `<span class="unit">${unit}</span>` : ""}</span>
    ${help ? `<span class="help">${help}</span>` : ""}
  </label>`;
}

/** Can the agents reach the project's deploy VM; with a dev VM and its key made, the line Michael runs on the Mac. */
function vmLine(c, i) {
  const p = S.form.projects[i];
  const vm = (p.deployVm || "").trim();
  if (!vm || !c) return "";
  const saved = JSON.parse(S.saved).projects.some((q) => q.name === p.name && q.deployVm === p.deployVm);
  if (c.state === "ok") return `<span class="ok">${esc(c.detail)}</span>`;
  if (c.state === "missing-key")
    return `<span class="warnx">${saved ? esc(c.detail) : `Saving makes a key for ${esc(vm)} on the agents' machine, then shows the command that lets it in`}</span>`;
  const cmd = c.command
    ? `<span class="vm-cmd"><code>${esc(c.command)}</code><button type="button" class="btn small" data-copy="${esc(c.command)}">Copy</button></span>`
    : "";
  return `<span class="${c.state === "not-added" ? "warnx" : "bad"}">${esc(c.detail)}</span>${cmd}`;
}

function checkLine(c, i) {
  if (!c) return "";
  const p = S.form.projects[i];
  const bits = [];
  if (!c.exists && p.github.trim()) bits.push(`<span class="warnx">Not cloned yet: saving clones ${esc(p.github.trim())} into ${esc(c.folder)}</span>`);
  else if (!c.exists && !c.folder) bits.push(`<span class="warnx">Fill in the GitHub repo</span>`);
  else if (!c.exists) bits.push(`<span class="bad">Folder not found</span>`);
  else if (!c.git) bits.push(`<span class="bad">Not a git repo</span>`);
  else {
    bits.push(`<span class="ok">Git repo</span>`);
    bits.push(c.branch ? `<span class="ok">Has ${esc(p.baseBranch || "main")}</span>` : `<span class="bad">No branch called ${esc(p.baseBranch || "main")}</span>`);
    bits.push(
      c.deploy
        ? `<span class="ok">Deploy instructions</span>`
        : `<span class="warnx">No Deploy section in CLAUDE.md on ${esc(p.baseBranch || "main")}, so changes won't be deployed for you to try</span>`,
    );
  }
  return bits.join("");
}

function secret(id, open, masked, replaceId, placeholder, help) {
  return open
    ? `<input id="${id}" type="password" autocomplete="off" placeholder="${placeholder}" spellcheck="false"><span class="help">${help}</span>`
    : `<span class="keyline"><span class="keyset">${esc(masked)}</span><button type="button" class="btn small" id="${replaceId}">Replace</button></span>`;
}

function listening(l) {
  if (!l?.running) return `<span class="warnx">Not listening for replies (no app token saved)</span>`;
  if (l.connected) return `<span class="ok">Listening for replies</span>`;
  return `<span class="bad">Not connected for replies${l.error ? `: ${esc(l.error)}` : " yet"}</span>`;
}

function slackResult() {
  const r = S.slackResult;
  if (S.testing) return `<span class="ok">Talking to Slack…</span>`;
  if (!r) return "";
  if (r.error) return `<span class="bad">${esc(r.error)}</span>`;
  return r.checks.map((c) => `<span class="${c.ok ? "ok" : "bad"}"><b>${esc(c.label)}:</b> ${esc(c.detail)}</span>`).join("");
}

function slackSection(f, d) {
  const sl = f.slack;
  const idField = (k, label, ph, help) =>
    `<label class="field"><span class="lbl">${label}</span><input data-sl="${k}" value="${esc(sl[k])}" placeholder="${ph}" spellcheck="false" autocapitalize="characters"><span class="help">${help}</span></label>`;
  return `<section class="set-sec">
      <h3>Slack and Eva</h3>
      <p class="intro">Agents post to Eva in a Slack channel, one thread per ticket, and you or Eva answer them there. Create the <b>Agent Works</b> Slack app from the manifest in <code>docs/superpowers/specs/2026-12-02-eva-slack-design.md</code>, then fill this in.</p>
      <label class="tick"><input type="checkbox" data-sl="enabled" ${sl.enabled ? "checked" : ""}> Post to Eva and take answers in Slack</label>
      <div class="grid2">
        ${idField("channel", "Channel id", "C0…", "#agent-works → channel details → bottom of About.")}
        ${num2("settleSec", "Wait before posting", "seconds", "Questions you answer at the desk in this time aren't posted.", sl.settleSec)}
        ${idField("eva", "Eva's user id", "U0…", "Her profile → ⋮ → Copy member ID. She's woken by a mention, and her answers are accepted.")}
        ${idField("michael", "Your user id", "U0…", "Your profile → ⋮ → Copy member ID. Only you and Eva can answer agents.")}
        ${num2("progressMin", "Update Eva after", "minutes", "An agent busy this long without a word gets a short status post to Eva. 0 = never.", sl.progressMin, 1440)}
      </div>
      <div class="field"><span class="lbl">Bot token</span>
        ${secret("set-bot", S.botOpen, d.slackBotToken, "replace-bot", "xoxb-…", "OAuth &amp; Permissions → Bot User OAuth Token. Used to post.")}</div>
      <div class="field"><span class="lbl">App-level token</span>
        ${secret("set-app", S.appOpen, d.slackAppToken, "replace-app", "xapp-…", "Basic Information → App-Level Tokens, with <code>connections:write</code>. Used to hear replies.")}</div>
      <p class="help">Tokens are saved to <code>.env</code> next to the config.</p>
      <div class="keyline">
        <button type="button" class="btn small" id="slack-test" ${S.testing ? "disabled" : ""}>Test connection</button>
        <button type="button" class="btn small" id="slack-post" ${S.testing ? "disabled" : ""}>Send a test message</button>
      </div>
      <div class="checks slack-checks" id="slack-result">${slackResult()}</div>
      <div class="checks">${listening(S.slackResult?.listening ?? d.slackListening)}</div>
    </section>`;
}

function loginSection() {
  const l = S.login;
  if (!l?.ok) return "";
  const needCurrent = l.user && l.via === "password";
  const m = S.loginMsg;
  return `<section class="set-sec" id="login-sec">
      <h3>Board login</h3>
      <p class="intro">Sign in to this board from your phone or any browser with a username and password. ${
        l.user ? `It's set for <b>${esc(l.user)}</b>. Changing the password signs other browsers out.` : "No password is set yet."
      }</p>
      <div class="grid2">
        <label class="field"><span class="lbl">Username</span>
          <input id="login-user" value="${esc(l.user ?? l.defaultUser)}" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        ${needCurrent ? `<label class="field"><span class="lbl">Current password</span><input id="login-current" type="password" autocomplete="current-password"></label>` : ""}
        <label class="field"><span class="lbl">New password</span>
          <input id="login-new" type="password" autocomplete="new-password"><span class="help">At least 8 characters.</span></label>
      </div>
      <div class="keyline">
        <button type="button" class="btn small" id="login-save">${l.user ? "Change password" : "Set password"}</button>
        <button type="button" class="btn small" id="sign-out">Sign out of this browser</button>
      </div>
      <div class="checks" id="login-result">${m ? `<span class="${m.ok ? "ok" : "bad"}">${esc(m.message)}</span>` : ""}</div>
    </section>`;
}

async function saveLogin() {
  let r;
  try {
    r = await api("/api/login", { user: typed("#login-user"), current: $("#login-current")?.value ?? "", password: $("#login-new")?.value ?? "" });
  } catch (e) {
    r = { ok: false, message: `Couldn't reach the harness: ${e.message}` };
  }
  S.loginMsg = { ok: !!r.ok, message: r.message || (r.ok ? "Saved." : "Couldn't save the login.") };
  if (r.ok) S.login = { ...S.login, user: r.user };
  const sec = $("#login-sec");
  if (sec) {
    sec.outerHTML = loginSection();
    wireLogin();
  }
}

function wireLogin() {
  const save = $("#login-save");
  if (!save) return;
  save.onclick = () => void saveLogin();
  // Enter in these fields changes the login, not the settings form.
  for (const el of document.querySelectorAll("#login-sec input"))
    el.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void saveLogin();
      }
    };
  $("#sign-out").onclick = async () => {
    await fetch("/logout", { method: "POST" }).catch(() => {});
    location.href = "/";
  };
}

function num2(key, label, unit, help, value, max = 3600) {
  return `<label class="field">
    <span class="lbl">${label}</span>
    <span class="num"><input type="number" inputmode="numeric" min="0" max="${max}" data-sl="${key}" value="${esc(value)}"><span class="unit">${unit}</span></span>
    <span class="help">${help}</span>
  </label>`;
}

async function testSlack(post) {
  S.testing = true;
  S.slackResult = null;
  $("#slack-result").innerHTML = slackResult();
  const sl = S.form.slack;
  try {
    S.slackResult = await api("/api/settings/slack", { channel: sl.channel, eva: sl.eva, michael: sl.michael, botToken: typed("#set-bot"), appToken: typed("#set-app"), post });
    if (!S.slackResult.checks) S.slackResult = { error: S.slackResult.message || "The test failed." };
  } catch (e) {
    S.slackResult = { error: `Couldn't reach the harness: ${e.message}` };
  }
  S.testing = false;
  // Keep typed tokens: re-render only the result lines.
  $("#slack-result").innerHTML = slackResult();
  $("#slack-result").nextElementSibling.innerHTML = listening(S.slackResult.listening ?? S.data.slackListening);
}

// Same as defaultRepoPath() in src/config.ts.
function defaultFolder(p) {
  const name = p.github.trim().replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1);
  return name ? `~/.agent-works/repos/${name}` : "Where the agents keep the clone";
}

function projectRow(p, i) {
  const busy = S.data.busyProjects.includes(p.name) && JSON.parse(S.saved).projects.some((q) => q.name === p.name);
  const color = COLORS[i % COLORS.length];
  return `<div class="proj" data-i="${i}" style="--c:${color}">
    <div class="proj-fields">
      <label class="field"><span class="lbl">Linear project</span>
        <input data-p="name" list="dl-projects" value="${esc(p.name)}" placeholder="As named in Linear" ${busy ? `readonly title="An agent is working on a ticket in this project"` : ""}></label>
      <label class="field grow"><span class="lbl">GitHub repo</span>
        <input data-p="github" value="${esc(p.github)}" placeholder="owner/name" spellcheck="false" autocapitalize="off"></label>
      <label class="field narrow"><span class="lbl">Base branch</span>
        <input data-p="baseBranch" value="${esc(p.baseBranch)}" placeholder="main" spellcheck="false"></label>
      <button type="button" class="rm" data-rm="${i}" ${busy ? "disabled" : ""} title="${busy ? "An agent is still working in this project" : "Remove project"}" aria-label="Remove ${esc(p.name || "project")}">✕</button>
      <label class="field folder"><span class="lbl">Clone folder <span class="optional">(optional)</span></span>
        <input data-p="repo" value="${esc(p.repo)}" placeholder="${esc(defaultFolder(p))}" spellcheck="false"></label>
      <label class="field deployvm"><span class="lbl">Deploy VM <span class="optional">(optional)</span></span>
        <input data-p="deployVm" value="${esc(p.deployVm || "")}" placeholder="exe.dev VM it deploys to, e.g. my-app" spellcheck="false" autocapitalize="off"></label>
      <label class="field devices"><span class="lbl">Devices <span class="optional">(optional, for mobile apps)</span></span>
        <input data-p="devices" value="${esc(Array.isArray(p.devices) ? p.devices.join(", ") : p.devices || "")}" placeholder="Where the app is installed, e.g. Eva's desk iPhone, Sarina's iPad" title="An over-the-air update reaches these at once, so agents publish to them only after a merge" spellcheck="false"></label>
    </div>
    <div class="checks" data-check="${i}">${checkLine(S.data.checks[i], i)}</div>
    <div class="checks" data-vmcheck="${i}">${vmLine(S.data.vmChecks[i], i)}</div>
  </div>`;
}

function render() {
  const f = S.form;
  const d = S.data;
  const pending = d.restartNeeded.length
    ? `<p class="pending">Waiting for <code>harness start</code>: ${d.restartNeeded.map((k) => `${k === "port" ? "port" : "worktree folder"} is still ${esc(d.running[k])}`).join(", ")}.</p>`
    : "";
  $("#set-file").textContent = d.file;
  $("#set-body").innerHTML = `
    <section class="set-sec">
      <h3>Projects</h3>
      <p class="intro">The harness picks up Todo tickets from these Linear projects and works on them in a clone of the GitHub repo you choose, on the agents' machine. Saving clones any repo that isn't there yet. If the repo deploys to an exe.dev VM, name it: saving gives the agents a key for that VM alone, and you let the key in with the command shown.</p>
      <div id="projs">${f.projects.map(projectRow).join("")}</div>
      <button type="button" class="btn small" id="add-proj">Add project</button>
    </section>

    <section class="set-sec">
      <h3>Agents</h3>
      <div class="grid2">
        ${num("maxConcurrentAgents", "Agents coding at once", "", "More tickets wait in the queue until one finishes.", 1, 20)}
        ${num("maxLiveSessions", "Open Claude sessions", "", "Includes agents waiting on you.", 1, 50)}
      </div>
      <label class="field"><span class="lbl">Permission mode</span>
        <select data-k="permissionMode">${d.permissionModes.map((m) => `<option value="${m}" ${m === f.permissionMode ? "selected" : ""}>${esc(MODES[m] ?? m)}</option>`).join("")}</select>
        <span class="help">For new and restarted agents.</span></label>
      <label class="field"><span class="lbl">Extra Claude arguments</span>
        <input data-k="extraArgs" value="${esc(f.extraArgs.join(" "))}" placeholder="e.g. --model opus" spellcheck="false">
        <span class="help">Added to every <code>claude</code> command, separated by spaces.</span></label>
    </section>

    <section class="set-sec">
      <h3>Linear</h3>
      <div class="field"><span class="lbl">API key</span>
        ${
          S.keyOpen
            ? `<input id="set-key" type="password" autocomplete="off" placeholder="lin_api_…" spellcheck="false">
               <span class="help">Linear → Settings → Security &amp; access → Personal API keys. Saved to <code>.env</code> next to the config.</span>`
            : `<span class="keyline"><span class="keyset">${esc(d.linearKey)}</span><button type="button" class="btn small" id="replace-key">Replace key</button></span>`
        }
      </div>
      ${num("pollIntervalSec", "Check for new tickets every", "seconds", "", 5, 3600)}
      <p class="sub">Workflow state names${S.linear?.error ? ` <span class="warnx" title="${esc(S.linear.error)}">(couldn't load suggestions from Linear)</span>` : ""}</p>
      <div class="grid2">
        ${STATES.map(([k, label, help]) => `<label class="field"><span class="lbl">${label}</span><input data-s="${k}" list="dl-states" value="${esc(f.linearStates[k])}"><span class="help">${help}</span></label>`).join("")}
      </div>
    </section>

    ${slackSection(f, d)}

    ${loginSection()}

    <section class="set-sec">
      <h3>Timing</h3>
      <div class="grid2">
        ${num("ciTimeoutMin", "Give up waiting for CI after", "minutes", "", 1, 600)}
      </div>
    </section>

    <section class="set-sec">
      <h3>Startup</h3>
      <p class="intro">These take effect the next time you run <code>harness start</code>.</p>
      ${pending}
      <div class="grid2">
        ${num("port", "Port", "", "", 1024, 65535)}
        <label class="field"><span class="lbl">Worktree folder</span><input data-k="worktreeRoot" value="${esc(f.worktreeRoot)}" spellcheck="false"></label>
      </div>
    </section>`;
  fillLists();
  wire();
  updateFoot();
}

function updateFoot() {
  const d = dirty();
  $("#set-state").textContent = S.saving ? "Saving…" : d ? "Unsaved changes" : "All changes saved";
  $("#set-state").classList.toggle("dirty", !!d);
  $("#set-save").disabled = !d || S.saving;
  $("#set-discard").hidden = !d;
}

// ------------------------------------------------------------------ editing

const vmTimers = new Map();
function recheckVm(i) {
  clearTimeout(vmTimers.get(i));
  const el = () => $(`[data-vmcheck="${i}"]`);
  vmTimers.set(
    i,
    setTimeout(async () => {
      const p = S.form.projects[i];
      if (!p) return;
      const vm = (p.deployVm || "").trim();
      const c = vm ? await api("/api/settings/deployvm", { deployVm: vm }).catch(() => null) : null;
      if (S.form.projects[i] !== p || (p.deployVm || "").trim() !== vm) return;
      S.data.vmChecks[i] = c;
      if (el()) el().innerHTML = vmLine(c, i);
    }, 600),
  );
}

const checkTimers = new Map();
function recheck(i) {
  clearTimeout(checkTimers.get(i));
  checkTimers.set(
    i,
    setTimeout(async () => {
      const p = S.form.projects[i];
      if (!p) return;
      const c = await api("/api/settings/check", { repo: p.repo, github: p.github, baseBranch: p.baseBranch }).catch(() => null);
      if (!c || S.form.projects[i] !== p) return;
      S.data.checks[i] = c;
      const el = $(`[data-check="${i}"]`);
      if (el) el.innerHTML = checkLine(c, i);
    }, 400),
  );
}

function wire() {
  const body = $("#set-body");
  body.oninput = (e) => {
    const el = e.target;
    if (el.dataset.k) {
      const k = el.dataset.k;
      S.form[k] = k === "extraArgs" ? el.value.split(/\s+/).filter(Boolean) : el.type === "number" ? (el.value === "" ? "" : Number(el.value)) : el.value;
    } else if (el.dataset.s) S.form.linearStates[el.dataset.s] = el.value;
    else if (el.dataset.sl) {
      const k = el.dataset.sl;
      S.form.slack[k] = el.type === "checkbox" ? el.checked : el.type === "number" ? (el.value === "" ? "" : Number(el.value)) : el.value.trim();
    }
    else if (el.dataset.p) {
      const i = Number(el.closest(".proj").dataset.i);
      S.form.projects[i][el.dataset.p] = el.value;
      if (el.dataset.p === "github") {
        const folder = $(`.proj[data-i="${i}"] [data-p="repo"]`);
        if (folder) folder.placeholder = defaultFolder(S.form.projects[i]);
      }
      if (el.dataset.p === "deployVm") recheckVm(i);
      else if (el.dataset.p !== "name" && el.dataset.p !== "devices") recheck(i);
    }
    updateFoot();
  };
  body.onchange = body.oninput; // selects
  body.onclick = (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      navigator.clipboard?.writeText(copy.dataset.copy).then(
        () => S.toast("Copied. Run it in a terminal on your Mac."),
        () => S.toast("Couldn't copy: select the command and copy it.", true),
      );
      return;
    }
    const rm = e.target.closest("[data-rm]");
    if (rm) {
      S.form.projects.splice(Number(rm.dataset.rm), 1);
      S.data.checks.splice(Number(rm.dataset.rm), 1);
      S.data.vmChecks.splice(Number(rm.dataset.rm), 1);
      render();
    }
  };
  $("#add-proj").onclick = () => {
    S.form.projects.push({ name: "", github: "", repo: "", baseBranch: "main", deployVm: "", devices: [] });
    S.data.checks.push(null);
    S.data.vmChecks.push(null);
    render();
    $(`.proj[data-i="${S.form.projects.length - 1}"] input`).focus();
  };
  wireLogin();
  $("#slack-test").onclick = () => void testSlack(false);
  $("#slack-post").onclick = () => void testSlack(true);
  for (const [btn, flag, input] of [["#replace-bot", "botOpen", "#set-bot"], ["#replace-app", "appOpen", "#set-app"]]) {
    const b = $(btn);
    if (b)
      b.onclick = () => {
        S[flag] = true;
        render();
        $(input).focus();
      };
  }
  const rk = $("#replace-key");
  if (rk)
    rk.onclick = () => {
      S.keyOpen = true;
      render();
      $("#set-key").focus();
    };
}

async function save() {
  const linearKey = ($("#set-key")?.value ?? "").trim();
  S.saving = true;
  updateFoot();
  let r;
  try {
    r = await api("/api/settings", {
      settings: S.form,
      linearKey: linearKey || undefined,
      slackBotToken: typed("#set-bot") || undefined,
      slackAppToken: typed("#set-app") || undefined,
    });
  } catch (e) {
    r = { ok: false, message: `Couldn't reach the harness: ${e.message}` };
  }
  S.saving = false;
  if (!r.ok) {
    S.toast(r.message || "Couldn't save the settings.", true);
    updateFoot();
    return;
  }
  S.toast(r.message);
  if (linearKey) S.linear = null;
  S.slackResult = null;
  await load();
  if (!S.linear) void loadLinear();
}

$("#set-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void save();
});
$("#set-discard").onclick = () => void load();
$("#set-close").onclick = closeSettings;
