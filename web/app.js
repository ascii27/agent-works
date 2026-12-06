// Agent Works web board. Vanilla ES module, no build step.
import { bot } from "/web/bot.js";
import { initSettings, openSettings, closeSettings } from "/web/settings.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (html) => {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};

const STAGES = [
  { key: "building", n: 1, name: "Building", hint: "Writing code in their own worktree", color: "#ffc21a" },
  { key: "deploying", n: 2, name: "Deploying", hint: "One deploy slot per repo", color: "#7cc4ff" },
  { key: "review", n: 3, name: "Your review", hint: "Live on exe.dev, waiting on you", color: "#ff7a1a" },
  { key: "shipping", n: 4, name: "Shipping", hint: "Rebase, CI, squash-merge", color: "#39d98a" },
];
const S = {
  data: null,
  filter: "all",
  openId: null,
  tab: "timeline",
  drafts: new Map(), // textarea contents survive re-renders
  cards: new Map(), // key -> { sig, el }
  bots: new Map(),
  timelineTotal: -1,
};

// ------------------------------------------------------------------ helpers

function colorOf(project) {
  return S.data?.projects.find((p) => p.name === project)?.color ?? "#ffc21a";
}
function ticketById(id) {
  return S.data?.tickets.find((t) => t.identifier === id);
}
function visible(t) {
  return S.filter === "all" || t.project === S.filter;
}
function hhmm(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return `${m} min`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `${hrs} h` : `${Math.round(hrs / 24)} days`;
}
function host(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Small, safe markdown: paragraphs, lists (with their real numbering), code, bold, links. */
function md(src) {
  if (!src) return "";
  const blocks = [];
  const text = esc(src).replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre>${code.replace(/\n$/, "")}</pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = (s) =>
    s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  let html = "";
  let para = [];
  let list = null; // { type, start, items: [{ text, sub: [] }] }
  const flushPara = () => {
    if (para.length) html += `<p>${para.map(inline).join("<br>")}</p>`;
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const items = list.items.map((it) => `<li>${inline(it.text)}${it.sub.length ? `<ul>${it.sub.map((x) => `<li>${inline(x)}</li>`).join("")}</ul>` : ""}</li>`).join("");
    html += list.type === "ol" ? `<ol start="${list.start}">${items}</ol>` : `<ul>${items}</ul>`;
    list = null;
  };
  for (const line of text.split("\n")) {
    let m;
    if ((m = line.trim().match(/^\u0000(\d+)\u0000$/))) {
      flushPara();
      flushList();
      html += blocks[Number(m[1])];
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else if ((m = line.match(/^(\s*)[-*] (.*)$/))) {
      flushPara();
      // Bullets right under a numbered item belong to that item.
      if (list?.type === "ol") list.items.at(-1).sub.push(m[2]);
      else {
        if (!list) list = { type: "ul", start: 1, items: [] };
        list.items.push({ text: m[2], sub: [] });
      }
    } else if ((m = line.match(/^\s*(\d+)[.)] (.*)$/))) {
      flushPara();
      if (list?.type !== "ol") {
        flushList();
        list = { type: "ol", start: Number(m[1]), items: [] };
      }
      list.items.push({ text: m[2], sub: [] });
    } else if ((m = line.match(/^#+\s+(.*)$/))) {
      flushPara();
      flushList();
      html += `<p><strong>${inline(m[1])}</strong></p>`;
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}

let toastTimer;
function toast(msg, bad = false) {
  if (!msg) return;
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast" + (bad ? " bad" : "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 6000 : 2500);
}

async function act(body, { quiet = false } = {}) {
  try {
    const res = await fetch("/api/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await res.json();
    if (!r.ok) toast(r.message || "That didn't work.", true);
    else if (!quiet && r.message) toast(r.message);
    void refresh();
    return r;
  } catch (e) {
    toast(`Couldn't reach the harness: ${e.message}`, true);
    return { ok: false };
  }
}

/** A button that needs a second click within 3 s (ship, abandon). */
function confirmButton(btn, label, run) {
  let armed = false;
  let timer;
  btn.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      btn.textContent = `Click again to ${label.toLowerCase()}`;
      timer = setTimeout(() => {
        armed = false;
        btn.textContent = label;
      }, 3000);
      return;
    }
    clearTimeout(timer);
    btn.disabled = true;
    await run();
  });
}

/** Wire a textarea + send button; Enter sends, Shift+Enter is a newline. Drafts survive re-renders. */
function wireReply(el, draftKey, onSend) {
  const ta = $("textarea", el);
  const btn = $("button", el);
  ta.value = S.drafts.get(draftKey) ?? "";
  ta.addEventListener("input", () => S.drafts.set(draftKey, ta.value));
  const go = async () => {
    const text = ta.value.trim();
    if (!text) return;
    btn.disabled = true;
    const r = await onSend(text);
    btn.disabled = false;
    if (r?.ok) {
      ta.value = "";
      S.drafts.delete(draftKey);
    }
  };
  btn.addEventListener("click", go);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
}

// ------------------------------------------------------------------ board

function renderChips() {
  const el = $("#chips");
  const items = [{ name: "all", label: "All projects" }, ...S.data.projects.map((p) => ({ name: p.name, label: p.name, color: p.color }))];
  const sig = JSON.stringify(items) + S.filter;
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  el.innerHTML = "";
  for (const it of items) {
    const b = h(`<button class="chip" aria-pressed="${S.filter === it.name}">${it.color ? `<i style="background:${it.color}"></i>` : ""}${esc(it.label)}</button>`);
    b.onclick = () => {
      S.filter = it.name;
      render();
    };
    el.append(b);
  }
}

function botEl(t) {
  const sel = S.openId === t.identifier;
  const sig = [t.face, t.status, t.title, colorOf(t.project), sel].join("|");
  const hit = S.bots.get(t.identifier);
  if (hit?.sig === sig) return hit.el;
  const el = h(`<button class="bot${t.needsYou ? " alert" : ""}${sel ? " sel" : ""}" title="${esc(t.title)}">
    ${bot(t.face, colorOf(t.project), 100)}
    <span class="id">${esc(t.identifier)}</span><span class="t">${esc(t.title)}</span><span class="s">${esc(t.status)}</span></button>`);
  el.onclick = () => openDrawer(t.identifier);
  S.bots.set(t.identifier, { sig, el });
  return el;
}

function renderLanes() {
  const lanes = $("#lanes");
  if (!lanes.children.length) {
    for (const st of STAGES) {
      lanes.append(
        h(`<div class="lane" style="--lane:${st.color}" data-stage="${st.key}">
          <div class="sign"><span class="n">${st.n}</span><h2>${st.name}</h2><span class="c"></span></div>
          <p class="hint">${st.hint}</p><div class="bots"></div></div>`),
      );
    }
  }
  const tickets = S.data.tickets.filter(visible);
  const live = new Set(tickets.map((t) => t.identifier));
  for (const id of S.bots.keys()) if (!live.has(id)) S.bots.delete(id);
  for (const st of STAGES) {
    const lane = $(`[data-stage="${st.key}"]`, lanes);
    const mine = tickets.filter((t) => t.stage === st.key).sort((a, b) => a.createdAt - b.createdAt);
    $(".c", lane).textContent = mine.length ? String(mine.length) : "";
    const box = $(".bots", lane);
    const want = mine.map(botEl);
    if (!want.length) {
      if (!$(".empty-lane", box)) {
        box.innerHTML = "";
        box.append(
          h(`<p class="empty-lane">${st.key === "building" && !tickets.length ? "No robots on the line. Move a Linear ticket to Todo and one clocks in." : "Nothing here right now."}</p>`),
        );
      }
      continue;
    }
    $(".empty-lane", box)?.remove();
    want.forEach((el, i) => {
      if (box.children[i] !== el) box.insertBefore(el, box.children[i] ?? null);
    });
    while (box.children.length > want.length) box.lastElementChild.remove();
  }
  const shelf = $("#shelf");
  const shipped = S.data.shippedToday.filter(visible);
  shelf.hidden = !shipped.length;
  if (shipped.length) {
    const ids = shipped.map((t) => t.identifier);
    const list = ids.length > 4 ? `${ids.slice(0, 4).join(", ")} and ${ids.length - 4} more` : ids.join(", ");
    shelf.innerHTML = `${bot("sleepy", "#5a6470", 34)}<span><b>${shipped.length} shipped today</b>: ${esc(list)}</span>`;
  }
}

// ------------------------------------------------------------------ cards

const PRIORITY = { question: 0, permission: 0, trouble: 1, reply: 2, review: 3 };

function cardTitle(t) {
  switch (t.card.kind) {
    case "question":
      return `${t.identifier} has a question`;
    case "permission":
      return `${t.identifier} ${t.status.charAt(0).toLowerCase()}${t.status.slice(1)}`;
    case "review":
      return t.deployUrl ? `${t.identifier} is ready for you to try` : `${t.identifier} is ready for review`;
    case "reply":
      return `${t.identifier} is waiting for your reply`;
    default:
      return `${t.identifier}: ${t.status.toLowerCase()}`;
  }
}

function cardShell(t, inner) {
  const el = h(`<article class="ask${t.card.kind === "review" ? " review" : ""}">
    <button class="ask-head" title="Open ${esc(t.identifier)}">${bot(t.face, colorOf(t.project), 44)}
      <span class="who">${esc(cardTitle(t))}<small>${esc(t.project)} · ${esc(t.title)}</small></span></button>
    ${inner}</article>`);
  $(".ask-head", el).onclick = () => openDrawer(t.identifier);
  return el;
}

function clampable(el) {
  const box = $(".clamp", el);
  if (!box) return;
  requestAnimationFrame(() => {
    if (box.scrollHeight <= box.clientHeight + 4) {
      box.classList.remove("clamp");
      return;
    }
    const more = h(`<button class="more" type="button">Show all</button>`);
    more.onclick = () => {
      box.classList.remove("clamp");
      more.remove();
    };
    box.after(more);
  });
}

function optionLabel(label) {
  const rec = /\(recommended\)/i.test(label);
  return { rec, label: label.replace(/\s*\(recommended\)\s*/i, "").trim() };
}

function questionCard(t) {
  const qs = t.card.questions;
  const id = t.identifier;
  if (qs.some((q) => q.multiSelect)) {
    const el = cardShell(
      t,
      `${qs.map((q) => `<p class="q">${esc(q.question)}</p>`).join("")}
      <p class="note">This one lets you pick several answers, which needs the terminal.</p>
      <div class="row"><button class="btn warn" data-term>Answer in the terminal</button></div>`,
    );
    $("[data-term]", el).onclick = () => openDrawer(id, "terminal");
    return el;
  }
  const opts = (q, qi) =>
    q.options
      .map((o, i) => {
        const { rec, label } = optionLabel(o.label);
        return `<button class="opt${rec ? " rec" : ""}" data-q="${qi}" data-o="${i + 1}" aria-pressed="false"><b>${esc(label)}</b>${o.description ? `<span>${esc(o.description)}</span>` : ""}</button>`;
      })
      .join("");
  if (qs.length === 1) {
    const el = cardShell(
      t,
      `<p class="q">${esc(qs[0].question)}</p><div class="opts">${opts(qs[0], 0)}</div>
      <div class="reply"><textarea rows="1" placeholder="Or answer in your own words…"></textarea><button class="btn">Send</button></div>`,
    );
    el.querySelectorAll(".opt").forEach((b) => {
      b.onclick = async () => {
        el.querySelectorAll("button").forEach((x) => (x.disabled = true));
        const r = await act({ action: "answer", ticket: id, answers: [{ option: Number(b.dataset.o) }] }, { quiet: true });
        if (!r.ok) el.querySelectorAll("button").forEach((x) => (x.disabled = false));
      };
    });
    wireReply($(".reply", el), `${id}:question`, (text) => act({ action: "answer", ticket: id, answers: [{ text }] }, { quiet: true }));
    return el;
  }
  // Several questions: pick one option each, then send them together.
  const el = cardShell(
    t,
    `${qs.map((q, qi) => `${q.header ? `<p class="qh">${esc(q.header)}</p>` : ""}<p class="q">${esc(q.question)}</p><div class="opts">${opts(q, qi)}</div>`).join("")}
    <p class="note">To type an answer instead, use the terminal tab.</p>
    <div class="row"><button class="btn go" data-send disabled>Send answers</button></div>`,
  );
  const picks = new Array(qs.length).fill(null);
  const send = $("[data-send]", el);
  el.querySelectorAll(".opt").forEach((b) => {
    b.onclick = () => {
      const qi = Number(b.dataset.q);
      picks[qi] = Number(b.dataset.o);
      el.querySelectorAll(`.opt[data-q="${qi}"]`).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      send.disabled = picks.some((p) => p === null);
    };
  });
  send.onclick = async () => {
    send.disabled = true;
    const r = await act({ action: "answer", ticket: id, answers: picks.map((option) => ({ option })) }, { quiet: true });
    if (!r.ok) send.disabled = false;
  };
  return el;
}

function permissionCard(t) {
  const { tool, input, options } = t.card;
  const id = t.identifier;
  let code = "";
  let why = "";
  if (tool === "Bash") {
    code = input.command ?? "";
    why = input.description ?? "";
  } else if (input.file_path) code = input.file_path;
  else if (input.url) code = input.url;
  else code = JSON.stringify(input, null, 1).slice(0, 600);
  const buttons = options.length
    ? options
        .map((o) => {
          const cls = o.n === 1 ? "go" : /^no\b/i.test(o.label) ? "no" : "";
          return `<button class="btn perm ${cls}" data-n="${o.n}">${esc(o.label)}</button>`;
        })
        .join("")
    : `<p class="note">Waiting for the prompt to appear on screen…</p><button class="btn" data-term>Open the terminal</button>`;
  const el = cardShell(
    t,
    `<div class="cmd">${why ? `<span class="why">${esc(why)}</span>` : ""}${esc(code)}</div>
    <div class="row">${buttons}</div>
    <div class="reply" data-deny hidden><textarea rows="1" placeholder="Tell it what to do instead (optional)"></textarea><button class="btn no">Deny</button></div>`,
  );
  $("[data-term]", el)?.addEventListener("click", () => openDrawer(id, "terminal"));
  el.querySelectorAll("[data-n]").forEach((b) => {
    const n = Number(b.dataset.n);
    if (b.classList.contains("no")) {
      b.onclick = () => {
        $("[data-deny]", el).hidden = false;
        $("[data-deny] textarea", el).focus();
      };
      const deny = $("[data-deny]", el);
      const go = async () => {
        $("button", deny).disabled = true;
        await act({ action: "permission", ticket: id, option: n, message: $("textarea", deny).value });
      };
      $("button", deny).onclick = go;
      $("textarea", deny).addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          go();
        }
      });
    } else {
      b.onclick = async () => {
        el.querySelectorAll("button").forEach((x) => (x.disabled = true));
        const r = await act({ action: "permission", ticket: id, option: n });
        if (!r.ok) el.querySelectorAll("button").forEach((x) => (x.disabled = false));
      };
    }
  });
  return el;
}

function reviewCard(t) {
  const c = t.card;
  const id = t.identifier;
  const links = [c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">Open ${esc(host(c.url))}</a>` : "", c.prUrl ? `<a href="${esc(c.prUrl)}" target="_blank" rel="noopener">Pull request</a>` : ""]
    .filter(Boolean)
    .join(" · ");
  const el = cardShell(
    t,
    `${c.deployNote ? `<p class="err">The last deploy failed (${esc(c.deployNote)}). The agent has the log.</p>` : ""}
    ${links ? `<div class="row">${links}</div>` : ""}
    ${c.message ? `<div class="md clamp">${md(c.message)}</div>` : ""}
    <div class="reply"><textarea rows="1" placeholder="Feedback for ${esc(id)}…"></textarea><button class="btn">Send</button></div>
    <div class="row"><button class="btn go" data-ship>Ship it</button><span class="note">Rebase, CI, then squash-merge</span></div>`,
  );
  clampable(el);
  wireReply($(".reply", el), `${id}:review`, (text) => act({ action: "send", ticket: id, text }, { quiet: true }));
  confirmButton($("[data-ship]", el), "Ship it", () => act({ action: "cmd", cmd: "ship", ticket: id }));
  return el;
}

function replyCard(t) {
  const id = t.identifier;
  const el = cardShell(
    t,
    `${t.card.message ? `<div class="md clamp">${md(t.card.message)}</div>` : `<p class="note">The agent stopped. Open it to see where it got to.</p>`}
    <div class="reply"><textarea rows="1" placeholder="Reply to ${esc(id)}…"></textarea><button class="btn">Send</button></div>`,
  );
  clampable(el);
  wireReply($(".reply", el), `${id}:reply`, (text) => act({ action: "send", ticket: id, text }, { quiet: true }));
  return el;
}

function troubleCard(t) {
  const id = t.identifier;
  const el = cardShell(
    t,
    `<p class="q">${esc(t.card.message)}</p>
    <div class="row">${t.card.canRestart ? `<button class="btn warn" data-restart>Restart</button>` : ""}${t.hasSession ? `<button class="btn" data-term>Open the terminal</button>` : ""}</div>`,
  );
  $("[data-restart]", el)?.addEventListener("click", (e) => {
    e.target.disabled = true;
    act({ action: "cmd", cmd: "restart", ticket: id });
  });
  $("[data-term]", el)?.addEventListener("click", () => openDrawer(id, "terminal"));
  return el;
}

const CARD = { question: questionCard, permission: permissionCard, review: reviewCard, reply: replyCard, trouble: troubleCard };

function renderCards() {
  const box = $("#asks");
  const list = S.data.tickets
    .filter((t) => t.card && visible(t))
    .sort((a, b) => PRIORITY[a.card.kind] - PRIORITY[b.card.kind] || a.updatedAt - b.updatedAt);
  const count = $("#count");
  count.textContent = String(list.length);
  count.classList.toggle("zero", !list.length);
  const keep = new Set();
  const els = list.map((t) => {
    const key = `${t.identifier}:${t.card.kind}`;
    keep.add(key);
    const sig = JSON.stringify([t.card, t.face, t.status, colorOf(t.project)]);
    const hit = S.cards.get(key);
    if (hit?.sig === sig) return hit.el;
    // Don't swap a card out from under someone who's typing in it.
    if (hit && hit.el.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return hit.el;
    const el = CARD[t.card.kind](t);
    S.cards.set(key, { sig, el });
    return el;
  });
  for (const k of S.cards.keys()) if (!keep.has(k)) S.cards.delete(k);
  if (!els.length) {
    if (!$(".calm", box)) {
      box.innerHTML = "";
      box.append(h(`<div class="calm">${bot("sleepy", "#5a6470", 90)}Nothing needs you right now.</div>`));
    }
    return;
  }
  $(".calm", box)?.remove();
  els.forEach((el, i) => {
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] ?? null);
  });
  while (box.children.length > els.length) box.lastElementChild.remove();
}

// ------------------------------------------------------------------ drawer

const PIPE = ["building", "deploying", "review", "shipping"];

function renderDrawerHead() {
  const t = ticketById(S.openId);
  if (!t) return;
  const sig = JSON.stringify([t.face, t.status, t.stage, t.prUrl, t.deployUrl, t.state, colorOf(t.project)]);
  const head = $("#d-head");
  if (head.dataset.sig === sig) return;
  head.dataset.sig = sig;
  head.innerHTML = `${bot(t.face, colorOf(t.project), 64)}
    <div><h2>${esc(t.identifier)} · ${esc(t.title)}</h2>
    <div class="meta"><span>${esc(t.project)}</span><span>${esc(t.status)}</span><span>${ago(t.createdAt)} on the line</span>
      <a href="${esc(t.url)}" target="_blank" rel="noopener">Linear</a>
      ${t.prUrl ? `<a href="${esc(t.prUrl)}" target="_blank" rel="noopener">Pull request</a>` : ""}
      ${t.deployUrl ? `<a href="${esc(t.deployUrl)}" target="_blank" rel="noopener">${esc(host(t.deployUrl))}</a>` : ""}</div></div>
    <button class="x" aria-label="Close">×</button>`;
  $(".x", head).onclick = closeDrawer;

  const idx = PIPE.indexOf(t.stage);
  $("#pipeline").innerHTML = STAGES.map((s, i) => `<span class="${i < idx ? "past" : i === idx ? "now" : ""}">${s.name}</span>`).join("");

  const actions = $("#d-actions");
  actions.innerHTML = "";
  const add = (label, cls, fn, confirm) => {
    const b = h(`<button class="btn small ${cls}">${label}</button>`);
    if (confirm) confirmButton(b, label, fn);
    else b.onclick = fn;
    actions.append(b);
  };
  const cmd = (c) => () => act({ action: "cmd", cmd: c, ticket: t.identifier });
  if (t.stage === "review") add("Ship it", "go", cmd("ship"), true);
  if (t.state === "verifying" && t.deployUrl) add("Redeploy", "", cmd("deploy"));
  if (t.state === "waiting_deploy") add("Deploy this now", "warn", cmd("take-deploy"));
  if (["paused", "failed"].includes(t.state) || t.status === "Session stopped") add("Restart", "warn", cmd("restart"));
  if (!["merging", "done", "abandoned"].includes(t.state)) add("Abandon", "no", cmd("abandon"), true);
}

function openDrawer(id, tab) {
  closeSettings(); // one panel at a time
  S.openId = id;
  S.timelineTotal = -1;
  $("#d-head").dataset.sig = "";
  $("#p-timeline").innerHTML = `<p class="note">Loading…</p>`;
  document.body.classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#composer-text").value = S.drafts.get(`${id}:composer`) ?? "";
  renderDrawerHead();
  renderFiles();
  setTab(tab ?? "timeline");
  renderLanes();
  void loadTimeline();
}

function closeDrawer() {
  S.openId = null;
  document.body.classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  stopTerminal();
  renderLanes();
}

function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll(".tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
  for (const k of ["timeline", "terminal", "files"]) $(`#p-${k}`).hidden = k !== tab;
  $("#drawer").classList.toggle("wide", tab === "terminal");
  term.size = ""; // re-fit the font to the new width
  if (tab === "terminal") startTerminal();
  else stopTerminal();
  if (tab === "timeline") void loadTimeline();
}

function renderFiles() {
  const t = ticketById(S.openId);
  if (!t) return;
  $("#p-files").innerHTML = t.touched.length
    ? `<p class="note">Files this branch changes compared with its base.</p><ul class="files">${t.touched.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`
    : `<p class="note">No files changed yet.</p>`;
}

function toolRow(x) {
  const mark = x.ok === true ? `<span class="ok">✓</span>` : x.ok === false ? `<span class="fail">✕</span>` : `<span class="wait">…</span>`;
  return `<div class="tool">${mark}<span>${esc(x.summary)}</span>${x.code ? `<code title="${esc(x.code)}">${esc(x.code)}</code>` : ""}</div>`;
}

function timelineHtml(events) {
  if (!events.length) return `<p class="note">Nothing yet. The timeline fills in once the agent starts working.</p>`;
  return events
    .map((e) => {
      const time = `<time>${hhmm(e.at)}</time>`;
      if (e.kind === "tools") {
        const steps = e.tools;
        const hiddenCount = steps.length > 8 ? steps.length - 6 : 0;
        const shown = hiddenCount ? steps.slice(-6) : steps;
        const folded = hiddenCount ? `<div class="fold-body" hidden>${steps.slice(0, hiddenCount).map(toolRow).join("")}</div><button class="fold" type="button">Show ${hiddenCount} earlier steps</button>` : "";
        return `<div class="ev">${time}<div class="tools">${folded}${shown.map(toolRow).join("")}</div></div>`;
      }
      const cls = e.kind === "assistant" ? "say" : e.kind === "harness" ? "hx" : "you";
      const who = e.kind === "assistant" ? esc(S.openId) : e.kind === "harness" ? "Harness" : "You";
      return `<div class="ev">${time}<div class="bubble ${cls}"><span class="who-l">${who}</span><div class="md">${md(e.text)}</div></div></div>`;
    })
    .join("");
}

async function loadTimeline() {
  const id = S.openId;
  if (!id || S.tab !== "timeline") return;
  try {
    const r = await (await fetch(`/api/timeline/${id}`)).json();
    if (id !== S.openId || r.total === S.timelineTotal) return;
    S.timelineTotal = r.total;
    const pane = $("#p-timeline");
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80 || pane.querySelector(".note");
    pane.innerHTML = (r.total > r.events.length ? `<p class="note">Showing the latest ${r.events.length} of ${r.total} steps.</p>` : "") + timelineHtml(r.events);
    pane.querySelectorAll(".fold").forEach((b) => {
      b.onclick = () => {
        b.previousElementSibling.hidden = false;
        b.remove();
      };
    });
    if (atBottom) pane.scrollTop = pane.scrollHeight;
  } catch {}
}

// ------------------------------------------------------------------ terminal (tmux pane mirrored with xterm.js)

const term = { xterm: null, timer: null, last: "", size: "", queue: [], flushTimer: null };
const SEQ = {
  "\r": "Enter", "\x7f": "BSpace", "\b": "BSpace", "\t": "Tab", "\x1b[Z": "BTab", "\x1b": "Escape",
  "\x1b[A": "Up", "\x1b[B": "Down", "\x1b[C": "Right", "\x1b[D": "Left", "\x1bOA": "Up", "\x1bOB": "Down", "\x1bOC": "Right", "\x1bOD": "Left",
  "\x1b[H": "Home", "\x1b[F": "End", "\x1b[5~": "PageUp", "\x1b[6~": "PageDown", "\x1b[3~": "DC", "\x1b\r": "M-Enter",
};
const SEQ_KEYS = Object.keys(SEQ).sort((a, b) => b.length - a.length);

function toKeys(data) {
  const out = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ text });
    text = "";
  };
  for (let i = 0; i < data.length; ) {
    const seq = SEQ_KEYS.find((s) => data.startsWith(s, i));
    if (seq) {
      flush();
      out.push({ key: SEQ[seq] });
      i += seq.length;
      continue;
    }
    const code = data.charCodeAt(i);
    if (code < 32) {
      flush();
      out.push({ key: `C-${String.fromCharCode(code + 96)}` });
    } else text += data[i];
    i++;
  }
  flush();
  return out;
}

function startTerminal() {
  if (!window.Terminal) {
    $("#term-host").textContent = "The terminal library didn't load. Run npm install in agent-works.";
    return;
  }
  if (!term.xterm) {
    term.xterm = new window.Terminal({
      cols: 100, rows: 30, fontSize: 13, cursorBlink: true, scrollback: 0,
      fontFamily: "ui-monospace, Menlo, monospace",
      theme: { background: "#0d0f12", foreground: "#e7e3d4", cursor: "#ffc21a", selectionBackground: "#ffc21a55" },
    });
    term.xterm.open($("#term-host"));
    term.xterm.onData((data) => {
      term.queue.push(...toKeys(data));
      clearTimeout(term.flushTimer);
      term.flushTimer = setTimeout(sendQueued, 25);
    });
  }
  term.last = "";
  stopTerminal(true);
  const tickTerm = async () => {
    await pollScreen();
    if (S.tab === "terminal" && S.openId) term.timer = setTimeout(tickTerm, 400);
  };
  void tickTerm();
  term.xterm.focus();
}

async function sendQueued() {
  const keys = term.queue.splice(0);
  if (!keys.length || !S.openId) return;
  await act({ action: "keys", ticket: S.openId, keys }, { quiet: true });
  void pollScreen();
}

function stopTerminal(keepXterm) {
  clearTimeout(term.timer);
  term.timer = null;
  if (!keepXterm) term.last = "";
}

async function pollScreen() {
  const id = S.openId;
  if (!id || !term.xterm) return;
  try {
    const r = await (await fetch(`/api/screen/${id}`)).json();
    if (id !== S.openId) return;
    const sc = r.screen;
    const live = $("#term-live");
    live.textContent = !sc ? "○ no session" : sc.alive ? "● live" : "○ session ended";
    live.className = sc?.alive ? "live" : "note";
    if (!sc) {
      if (term.last !== "none") term.xterm.write("\x1b[H\x1b[2J\r\nThis ticket has no running Claude session.");
      term.last = "none";
      return;
    }
    const size = `${sc.width}x${sc.height}`;
    if (size !== term.size) {
      term.size = size;
      term.xterm.resize(sc.width, sc.height);
      const host = $("#term-host");
      // Fit the pane's width where possible, but stay readable; wide panes scroll sideways.
      const fs = Math.max(11, Math.min(14, Math.floor((host.clientWidth - 18) / (sc.width * 0.62))));
      term.xterm.options.fontSize = fs;
    }
    const frame = `${sc.text}\u0000${sc.cursorX},${sc.cursorY}`;
    if (frame === term.last) return;
    term.last = frame;
    term.xterm.write(`\x1b[H\x1b[2J\x1b[0m${sc.text.replace(/\n/g, "\r\n")}\x1b[${sc.cursorY + 1};${sc.cursorX + 1}H`);
  } catch {}
}

// ------------------------------------------------------------------ main loop

function render() {
  if (!S.data) return;
  const tickets = S.data.tickets.filter(visible);
  const waiting = tickets.filter((t) => t.card).length;
  $("#sum").innerHTML = `<b>${tickets.length}</b> ${tickets.length === 1 ? "bot" : "bots"} on the line, <b>${waiting}</b> waiting on you`;
  document.title = waiting ? `(${waiting}) Agent Works` : "Agent Works";
  renderBanner();
  renderChips();
  renderLanes();
  renderCards();
  if (S.openId) {
    if (!ticketById(S.openId)) closeDrawer();
    else {
      renderDrawerHead();
      renderFiles();
    }
  }
}

function renderBanner() {
  const banner = $("#banner");
  const msg = S.data.configError
    ? `config.yaml has a problem, so the harness is still using the last good settings: ${S.data.configError}`
    : S.data.lastPollError
      ? `Couldn't check Linear for new tickets: ${S.data.lastPollError}`
      : "";
  banner.hidden = !msg;
  if (!msg) return;
  banner.innerHTML = `${esc(msg)} <button type="button" class="linkish" data-open-settings>Open settings</button>`;
  $("[data-open-settings]", banner).onclick = openSettings;
}

async function refresh() {
  try {
    const res = await fetch("/api/state");
    if (res.status === 401) {
      document.body.innerHTML = `<p style="padding:40px">Signed out. Run <code>harness web</code> to open the board again.</p>`;
      return false;
    }
    S.data = await res.json();
    render();
  } catch {
    const banner = $("#banner");
    banner.hidden = false;
    banner.textContent = "Can't reach the harness. Is it running? (harness start)";
  }
  return true;
}

initSettings({ toast, onOpen: () => S.openId && closeDrawer() });
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
$("#scrim").onclick = closeDrawer;
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.openId && S.tab !== "terminal") closeDrawer();
});
$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ta = $("#composer-text");
  const text = ta.value.trim();
  if (!text || !S.openId) return;
  const r = await act({ action: "send", ticket: S.openId, text });
  if (r.ok) {
    ta.value = "";
    S.drafts.delete(`${S.openId}:composer`);
    setTimeout(loadTimeline, 1500);
  }
});
$("#composer-text").addEventListener("input", (e) => S.drafts.set(`${S.openId}:composer`, e.target.value));
$("#composer-text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#composer").requestSubmit();
  }
});

async function loop() {
  const ok = await refresh();
  if (!ok) return;
  if (S.openId && S.tab === "timeline") await loadTimeline();
  setTimeout(loop, 1500);
}
void loop();
