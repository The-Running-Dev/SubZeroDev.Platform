"use strict";

// Everything a member or a model wrote reaches the page as text, never as markup.
const byId = (id) => document.getElementById(id);
const make = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
const say = (text) => { byId("message").textContent = text; };

let token = null;
let packs = [];
let watching = null;
let session = null;
let strings = {};

const reasons = {
  tries_exhausted: "It did not pass the checks within three tries.",
  member_cap: "Your generation budget for this month is used up.",
  total_cap: "The platform's generation budget for this month is used up.",
  model_refused: "The model declined to write this.",
  provider_busy: "The model provider is busy. Try again later.",
  provider_rejected: "The model provider refused the request.",
  run_expired: "It did not finish within a day.",
  generation_unavailable: "Generation is switched off.",
  hourly_limit: "You have reached the hourly limit. Try again later.",
  too_late: "Publishing has started, so it can no longer be cancelled.",
  unknown_run: "That request no longer exists.",
  run_in_progress: "A request of yours is still being worked on.",
  no_key: "That key is not stored.",
  keys_unavailable: "Own keys are switched off.",
  key_rejected: "Your provider refused your key.",
  key_deleted: "The key was deleted.",
  key_replaced: "The key was replaced.",
  key_unreadable: "The stored key can no longer be read. Enter it again.",
  version_conflict: "The campaign changed while this was being written. Start again from the new version.",
  state_changed: "The campaign's sharing changed while this was being written. Start again.",
};
const states = {
  generating: "Writing and checking…",
  publishing: "Publishing…",
  needs_clarification: "A question for you:",
  published: "Published.",
  activation_pending: "Published, and not live yet.",
  failed: "It did not work.",
  cancelled: "Cancelled.",
};
const explain = (code) => reasons[code] || `It did not work (${code}).`;

async function fetchToken() {
  const response = await fetch("/signin/Web/token", { method: "POST", headers: { "X-Platform-SignIn": "1" } });
  token = response.ok ? (await response.json()).accessToken : null;
  return token !== null;
}

// The token lasts a few minutes and is not renewed here. The sign-in server still knows the member,
// so the page goes there and comes back. Once, so a refusal there cannot loop.
function signedOut() {
  clearTimeout(watching);
  const last = Number(sessionStorage.getItem("returned") || 0);
  if (sessionStorage.getItem("signedIn") && Date.now() - last > 30000) {
    sessionStorage.setItem("returned", String(Date.now()));
    location.assign("/signin/Web/begin");
    return;
  }
  byId("signed-in").hidden = true;
  byId("signed-out").hidden = false;
}

async function api(path, body, method) {
  const send = () => fetch(path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let response = await send();
  if (response.status === 401 && await fetchToken()) response = await send();
  if (response.status === 401) { signedOut(); throw new Error("Your sign-in has ended. Sign in again."); }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(explain(answer.code || response.status));
  return answer;
}

// Keeps one failed action from leaving the page silent.
const attempt = (action) => async (event) => {
  if (event) event.preventDefault();
  say("");
  try { await action(); } catch (error) { say(error.message); }
};

const providerNames = { anthropic: "Anthropic", openai: "OpenAI" };

function showNotice() {
  const chosen = byId("own-key").value || "anthropic";
  for (const notice of document.querySelectorAll("[data-provider]")) notice.hidden = notice.dataset.provider !== chosen;
}

async function loadKeys() {
  const { available, keys } = await api("/api/keys");
  byId("keys").hidden = !available;
  const choice = byId("own-key");
  const chosen = choice.value;
  choice.replaceChildren(choice.options[0]);
  const list = byId("key-list");
  list.replaceChildren();
  for (const { provider } of keys) {
    const option = make("option", `Your ${providerNames[provider]} key`);
    option.value = provider;
    choice.append(option);
    const item = make("li", `${providerNames[provider]} `);
    const remove = make("button", "Delete");
    remove.type = "button";
    remove.addEventListener("click", attempt(async () => {
      await api(`/api/keys/${provider}`, undefined, "DELETE");
      await loadKeys();
      showRun(await api("/api/runs"));
    }));
    item.append(remove);
    list.append(item);
  }
  choice.value = keys.some((k) => k.provider === chosen) ? chosen : "";
  showNotice();
}

async function loadPacks() {
  packs = (await api("/api/packs")).packs;
  const choice = byId("revises");
  const chosen = choice.value;
  choice.replaceChildren(choice.options[0]);
  const list = byId("campaigns");
  list.replaceChildren();
  for (const pack of packs) {
    const title = (id) => (pack.titles && pack.titles[id]) || id;
    const option = make("option", `Revise ${pack.campaigns.map(title).join(", ")}`);
    option.value = pack.packId;
    choice.append(option);
    for (const id of pack.campaigns) {
      const item = make("li", `${title(id)} (${pack.visibility}) `);
      const play = make("button", "Play");
      play.type = "button";
      play.addEventListener("click", attempt(() => start(id)));
      item.append(play);
      list.append(item);
    }
  }
  if (!packs.length) list.append(make("li", "None yet."));
  choice.value = packs.some((p) => p.packId === chosen) ? chosen : "";
  byId("kind-label").hidden = choice.value !== "";
}

function showRun(run) {
  clearTimeout(watching);
  byId("run").hidden = !run.runId;
  if (!run.runId) return;
  byId("run").dataset.id = run.runId;
  byId("run-state").textContent = [states[run.state] || run.state, run.reason ? explain(run.reason) : ""].join(" ");
  byId("clarify").hidden = run.state !== "needs_clarification";
  byId("question").textContent = run.question || "";
  byId("cancel").hidden = run.state !== "generating" && run.state !== "needs_clarification";
  const findings = run.result && run.result.findings;
  byId("findings").hidden = !findings;
  byId("findings").textContent = findings ? JSON.stringify(findings, null, 2) : "";
  if (run.state === "generating" || run.state === "publishing") {
    watching = setTimeout(attempt(async () => {
      const next = await api(`/api/runs/${encodeURIComponent(run.runId)}`);
      showRun(next);
      if (next.state === "published" || next.state === "activation_pending") await loadPacks();
    }), 3000);
  }
}

async function play(operation, request) {
  return api("/api/play", { operation, request });
}

async function showScene(scene) {
  strings = await play("get-strings", { sessionId: session });
  const label = (key) => strings[key] || key;
  byId("scene").textContent = scene.body.text;
  byId("view").textContent = JSON.stringify(scene.view.kindView, null, 2);
  const actions = byId("actions");
  actions.replaceChildren();
  for (const action of scene.actions) {
    const button = make("button", label(action.labelKey));
    button.type = "button";
    button.disabled = !action.available;
    if (!action.available && action.reasonKey) button.title = label(action.reasonKey);
    button.addEventListener("click", attempt(async () => {
      const request = { sessionId: session, actionId: action.id };
      const details = byId("params").value.trim();
      if (details) {
        try { request.params = JSON.parse(details); } catch { throw new Error("The details are not JSON."); }
      }
      const result = await play("submit-action", request);
      if (!result.ok) throw new Error((result.errors || []).map((e) => label(e.messageKey || e.code)).join(" ") || "Not allowed.");
      byId("params").value = "";
      await showScene(result.scene);
    }));
    actions.append(button);
  }
}

async function start(campaignId) {
  const handle = await play("create-session", { campaignId });
  session = handle.sessionId;
  sessionStorage.setItem("play", session);
  byId("play").hidden = false;
  await showScene(handle.scene);
  byId("play").scrollIntoView();
}

byId("revises").addEventListener("change", () => { byId("kind-label").hidden = byId("revises").value !== ""; });
// A sign-in that ends sends the browser away and back, so what was typed is kept for the visit.
byId("description").addEventListener("input", () => sessionStorage.setItem("description", byId("description").value));

byId("describe").addEventListener("submit", attempt(async () => {
  const request = { description: byId("description").value, kind: byId("kind").value };
  if (byId("own-key").value) request.ownKey = byId("own-key").value;
  const packId = byId("revises").value;
  if (packId) {
    const pack = await api(`/api/pack?packId=${encodeURIComponent(packId)}`);
    request.revises = { packId, revision: pack.revision, audience: pack.audience, pinnedVersion: pack.pinnedVersion };
  }
  const { runId } = await api("/api/runs", request);
  sessionStorage.removeItem("description");
  byId("description").value = "";
  showRun(await api(`/api/runs/${encodeURIComponent(runId)}`));
}));

byId("cancel").addEventListener("click", attempt(async () => {
  const id = encodeURIComponent(byId("run").dataset.id);
  try {
    await api(`/api/runs/${id}/cancel`, {});
  } finally {
    showRun(await api(`/api/runs/${id}`));
  }
}));

byId("delete-data").addEventListener("click", attempt(async () => {
  if (!window.confirm("Delete your authoring data? This cannot be undone.")) return;
  await api("/api/data", undefined, "DELETE");
  byId("description").value = "";
  sessionStorage.removeItem("description");
  showRun({});
  await loadKeys();
  say("Deleted.");
}));

byId("own-key").addEventListener("change", showNotice);

byId("add-key").addEventListener("submit", attempt(async () => {
  const field = byId("key-value");
  const key = field.value.trim();
  field.value = "";
  await api(`/api/keys/${byId("key-provider").value}`, { key }, "PUT");
  await loadKeys();
  showRun(await api("/api/runs"));
  say("Key saved.");
}));

byId("clarify").addEventListener("submit", attempt(async () => {
  const id = byId("run").dataset.id;
  await api(`/api/runs/${encodeURIComponent(id)}/answer`, { answer: byId("answer").value });
  byId("answer").value = "";
  showRun(await api(`/api/runs/${encodeURIComponent(id)}`));
}));

attempt(async () => {
  if (!await fetchToken()) { signedOut(); return; }
  sessionStorage.setItem("signedIn", "yes");
  byId("signed-in").hidden = false;
  byId("description").value = sessionStorage.getItem("description") || "";
  showRun(await api("/api/runs"));
  await loadKeys();
  await loadPacks();
  session = sessionStorage.getItem("play");
  if (session) {
    const scene = await play("resume-session", { sessionId: session });
    byId("play").hidden = false;
    await showScene(scene);
  }
})();

byId("signout").addEventListener("submit", () => sessionStorage.clear());
