const dot = document.getElementById("dot");
const statusEl = document.getElementById("status");
const banner = document.getElementById("banner");

const formatBytes = (value) => {
  if (!Number.isFinite(value)) return "unavailable";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toFixed(unit ? 1 : 0)} ${units[unit]}`;
};

let metricsTimer = null;

async function refreshMetrics() {
  try {
    const response = await fetch("/api/terminal/metrics", { cache: "no-store" });
    if (response.status === 401) {
      clearInterval(metricsTimer);
      location.replace("/login");
      return;
    }
    if (!response.ok) throw new Error("metrics unavailable");
    const data = await response.json();
    const memoryPercent = data.memory?.total ? (data.memory.used / data.memory.total) * 100 : 0;
    const diskPercent = data.filesystem?.total ? (data.filesystem.used / data.filesystem.total) * 100 : 0;
    document.getElementById("cpu-value").textContent =
      data.cpuPercent === null ? "unavailable" : `${data.cpuPercent.toFixed(1)}%`;
    document.getElementById("memory-value").textContent =
      data.memory ? `${formatBytes(data.memory.used)} / ${formatBytes(data.memory.total)}` : "unavailable";
    document.getElementById("storage-value").textContent =
      data.filesystem ? `${formatBytes(data.filesystem.used)} / ${formatBytes(data.filesystem.total)}` : "unavailable";
    document.getElementById("cpu-fill").style.width = `${Math.min(100, data.cpuPercent || 0)}%`;
    document.getElementById("memory-fill").style.width = `${Math.min(100, memoryPercent)}%`;
    document.getElementById("storage-fill").style.width = `${Math.min(100, diskPercent)}%`;
    document.getElementById("metrics-status").textContent = "live · 3s";
  } catch {
    document.getElementById("metrics-status").textContent = "usage unavailable";
  }
}

function setStatus(text, state) {
  statusEl.textContent = text;
  dot.className = "dot " + (state || "");
}

function showBanner(text) {
  banner.textContent = text;
  banner.classList.add("show");
}

const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  scrollback: 5000,
  theme: {
    background: "#0e151f",
    foreground: "#e1e9f2",
    cursor: "#49dba1",
    selectionBackground: "#33506a",
    black: "#080c12",
    red: "#ff7285",
    green: "#49dba1",
    yellow: "#f4c76b",
    blue: "#58a6ff",
    magenta: "#bc8cff",
    cyan: "#39c5cf",
    white: "#b1bac4",
  },
});

const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("wrap"));
fit.fit();
term.focus();

async function copySelection() {
  const selected = term.getSelection();
  if (!selected) {
    showBanner("Select text in the terminal first, then choose Copy.");
    return;
  }
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(selected);
    } else {
      const area = document.createElement("textarea");
      area.value = selected;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      if (!copied) throw new Error("copy unavailable");
    }
    banner.classList.remove("show");
  } catch {
    showBanner("Copy was blocked by the browser. Try HTTPS, or select the text and use your browser’s Copy command.");
  }
}

async function pasteClipboard() {
  try {
    if (!navigator.clipboard?.readText || !window.isSecureContext) {
      throw new Error("Paste requires a secure page and browser clipboard permission");
    }
    const text = await navigator.clipboard.readText();
    if (text && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "input", data: text }));
      term.focus();
    } else if (!text) {
      showBanner("Clipboard is empty.");
    } else {
      showBanner("Reconnect before pasting into the terminal.");
    }
  } catch {
    showBanner("Paste needs HTTPS and clipboard permission. You can also paste with Ctrl/Cmd+V while the terminal is focused.");
  }
}

document.getElementById("copy").addEventListener("click", copySelection);
document.getElementById("paste").addEventListener("click", pasteClipboard);
document.addEventListener("keydown", (event) => {
  if (event.target.closest("button, input, textarea")) return;
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "c" && term.hasSelection()) {
    event.preventDefault();
    copySelection();
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "v") {
    event.preventDefault();
    pasteClipboard();
  }
});

refreshMetrics();
metricsTimer = setInterval(refreshMetrics, 3000);
window.addEventListener("beforeunload", () => clearInterval(metricsTimer));

let ws = null;
let attempt = 0;
let manual = false;
let reconnectTimer = null;

function sendResize() {
  try {
    fit.fit();
  } catch {
    /* ignore */
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  }
}

function connect() {
  clearTimeout(reconnectTimer);
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`, "ptygate.v1");
  setStatus("connecting...", "");

  ws.onopen = () => {
    attempt = 0;
    banner.classList.remove("show");
    setStatus("connected", "on");
    sendResize();
    term.focus();
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "output") {
      term.write(msg.data);
    } else if (msg.type === "exit") {
      term.write(
        `\r\n\x1b[33m[process exited: code ${msg.exitCode}` +
          (msg.signal ? `, signal ${msg.signal}` : "") +
          `]\x1b[0m\r\n`,
      );
      setStatus("session ended", "off");
      showBanner("Shell exited. Press Reconnect to start a new one.");
    }
  };

  ws.onclose = (ev) => {
    if (manual) return;
    if (ev.code === 4000) {
      setStatus("detached", "off");
      showBanner("Terminal was attached in another tab. Click Reconnect to take over here.");
      return;
    }
    setStatus("disconnected", "off");
    const delay = Math.min(1000 * 2 ** attempt, 15000);
    attempt += 1;
    showBanner(`Connection lost. Reconnecting in ${delay / 1000}s...`);
    reconnectTimer = setTimeout(() => {
      if (!manual) connect();
    }, delay);
  };

  ws.onerror = () => setStatus("connection error", "off");
}

term.onData((data) => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "input", data }));
  }
});

term.onResize(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  }
});

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(sendResize, 100);
});

document.getElementById("reconnect").addEventListener("click", () => {
  manual = true;
  clearTimeout(reconnectTimer);
  banner.classList.remove("show");
  if (ws) ws.close();
  ws = null;
  manual = false;
  attempt = 0;
  connect();
});

document.addEventListener("click", (e) => {
  if (!e.target.closest("header")) term.focus();
});

connect();
