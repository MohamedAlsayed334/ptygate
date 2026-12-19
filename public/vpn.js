const profilesEl = document.getElementById("profiles");
const emptyEl = document.getElementById("empty");
const bannerEl = document.getElementById("banner");
const installStatusEl = document.getElementById("install-status");
const installBtn = document.getElementById("install-btn");
const addForm = document.getElementById("add-form");
const addStatusEl = document.getElementById("add-status");

let busyProfile = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showBanner(message) {
  bannerEl.textContent = message || "";
  bannerEl.classList.toggle("show", Boolean(message));
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) location.replace(`/login?returnTo=${encodeURIComponent("/vpn")}`);
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function statusDot(profile) {
  const dot = el("span", "dot");
  if (profile.status === "running") dot.classList.add("on");
  else if (profile.status === "starting" || profile.status === "error") dot.classList.add(profile.status === "error" ? "off" : "busy");
  else dot.classList.add("off");
  return dot;
}

function metaItem(label, value) {
  const wrap = el("span");
  wrap.append(el("span", null, `${label}: `));
  wrap.append(el("code", null, value));
  return wrap;
}

async function loadLogs(profile, pre) {
  pre.textContent = "loading logs…";
  try {
    const data = await api(`/vpn/api/profiles/${encodeURIComponent(profile.id)}/logs`);
    pre.textContent = data.logs?.length ? data.logs.join("\n") : "(no log lines yet — wireproxy is quiet until it connects)";
  } catch (error) {
    pre.textContent = `Could not load logs: ${error.message}`;
  }
}

async function act(id, action, button) {
  busyProfile = id;
  if (button) button.disabled = true;
  showBanner("");
  try {
    await api(`/vpn/api/profiles/${encodeURIComponent(id)}/${action}`, { method: "POST", body: "{}" });
    await refresh();
  } catch (error) {
    showBanner(error.message);
    await refresh().catch(() => {});
  } finally {
    busyProfile = null;
  }
}

async function testProfile(profile, button) {
  if (button) button.disabled = true;
  showBanner("");
  try {
    const data = await api(`/vpn/api/profiles/${encodeURIComponent(profile.id)}/test`, { method: "POST", body: "{}" });
    showBanner(`Exit IP for “${profile.name}”: ${data.exitIp}`);
    await refresh();
  } catch (error) {
    showBanner(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function syncProfile(profile, button) {
  if (button) button.disabled = true;
  showBanner("");
  try {
    await api(`/vpn/api/profiles/${encodeURIComponent(profile.id)}/sync9router`, {
      method: "POST",
      body: JSON.stringify({ bind: true }),
    });
    showBanner(`Synced “${profile.name}” to 9router and bound it to the OpenCode provider.`);
    await refresh();
  } catch (error) {
    showBanner(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function deleteProfile(profile) {
  if (!confirm(`Delete VPN profile “${profile.name}”? Its stored config will be removed.`)) return;
  try {
    await api(`/vpn/api/profiles/${encodeURIComponent(profile.id)}`, { method: "DELETE" });
    await refresh();
  } catch (error) {
    showBanner(error.message);
  }
}

function renderProfile(profile) {
  const card = el("section", "card");

  const head = el("div", "profile-head");
  head.append(statusDot(profile));
  head.append(el("span", "profile-name", profile.name));
  const state = el("span", "muted", profile.status);
  head.append(state);
  if (profile.lastExitIp) {
    const exit = el("span", null, `exit ${profile.lastExitIp}`);
    exit.className = "ok";
    head.append(exit);
  }
  if (profile.boundProvider) {
    head.append(el("span", "muted", `9router: ${profile.boundProvider} bound`));
  }
  card.append(head);

  const meta = el("div", "meta");
  meta.append(metaItem("endpoint", profile.endpoint));
  meta.append(metaItem("HTTP proxy", profile.proxyHttp));
  meta.append(metaItem("SOCKS5 proxy", profile.proxySocks5));
  meta.append(metaItem("auto-start", profile.autoStart ? "on" : "off"));
  card.append(meta);

  if (profile.lastError) {
    const err = el("p", "bad", profile.lastError);
    err.style.margin = "4px 0 0";
    card.append(err);
  }

  const actions = el("div", "actions");
  const mk = (label, fn, className = "") => {
    const button = el("button", className, label);
    button.type = "button";
    button.disabled = busyProfile === profile.id;
    button.addEventListener("click", () => fn(button));
    return button;
  };
  if (profile.running) {
    actions.append(mk("Stop", () => act(profile.id, "stop")));
    actions.append(mk("Restart", () => act(profile.id, "restart")));
    actions.append(mk("Test exit IP", (b) => testProfile(profile, b)));
  } else {
    actions.append(mk("Start", () => act(profile.id, "start"), "primary"));
  }
  actions.append(mk("Sync + bind in 9router", (b) => syncProfile(profile, b)));
  const copyBtn = mk("Copy proxy URL", async (button) => {
    try {
      await navigator.clipboard.writeText(profile.proxyHttp);
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = "Copy proxy URL"; }, 1500);
    } catch {
      showBanner(`Copy this proxy URL manually: ${profile.proxyHttp}`);
    }
  });
  actions.append(copyBtn);
  actions.append(mk("Delete", () => deleteProfile(profile), "danger"));
  card.append(actions);

  const details = el("details");
  const summary = el("summary", null, "Logs");
  const pre = el("pre", "logs", "open to load…");
  details.append(summary, pre);
  details.addEventListener("toggle", () => {
    if (details.open) loadLogs(profile, pre);
  });
  card.append(details);
  return card;
}

async function refreshStatus() {
  try {
    const data = await api("/vpn/api/status");
    const w = data.wireproxy;
    installStatusEl.textContent = w.installed
      ? `installed (v${w.version || "?"}) · ${data.profiles.running}/${data.profiles.total} running`
      : `not installed${w.error ? ` — ${w.error}` : ""}`;
    installStatusEl.className = w.installed ? "ok" : "bad";
  } catch {
    installStatusEl.textContent = "status unavailable";
    installStatusEl.className = "bad";
  }
}

async function refresh() {
  const data = await api("/vpn/api/profiles");
  profilesEl.replaceChildren();
  const profiles = data.profiles || [];
  emptyEl.textContent = profiles.length ? "" : "No VPN profiles yet. Paste a WireGuard config above to add one.";
  for (const profile of profiles) profilesEl.append(renderProfile(profile));
  await refreshStatus();
}

installBtn.addEventListener("click", async () => {
  installBtn.disabled = true;
  installStatusEl.textContent = "installing…";
  try {
    await api("/vpn/api/install", { method: "POST", body: "{}" });
    showBanner("");
  } catch (error) {
    showBanner(error.message);
  } finally {
    installBtn.disabled = false;
    await refresh().catch(() => {});
  }
});

addForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const addBtn = document.getElementById("add-btn");
  addBtn.disabled = true;
  addStatusEl.textContent = "adding…";
  showBanner("");
  try {
    const data = await api("/vpn/api/profiles", {
      method: "POST",
      body: JSON.stringify({
        name: document.getElementById("name").value.trim(),
        config: document.getElementById("config").value,
        autoStart: document.getElementById("auto-start").checked,
        sync9router: document.getElementById("sync9").checked,
        bindProvider: true,
        start: document.getElementById("start-now").checked,
      }),
    });
    addStatusEl.textContent = data.profile?.running ? "added and running" : "added";
    if (data.warnings?.length) showBanner(data.warnings.join(" · "));
    document.getElementById("config").value = "";
    document.getElementById("name").value = "";
    await refresh();
  } catch (error) {
    addStatusEl.textContent = "";
    showBanner(error.message);
  } finally {
    addBtn.disabled = false;
  }
});

refresh().catch((error) => {
  emptyEl.textContent = `Could not load profiles: ${error.message}`;
});
setInterval(() => { refresh().catch(() => {}); }, 8000);
