"use strict";
const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("consoleKey");
if (token) {
  sessionStorage.setItem("consoleKey", token);
  history.replaceState(null, "", location.pathname);
}
const show = (msg) => {
  const n = $("notice");
  n.textContent = msg;
  n.hidden = !msg;
};
async function api(path, data) {
  const res = await fetch("/api/" + path, {
    method: data === undefined ? "GET" : "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!res.ok) throw Error((await res.text()).trim());
  return res.json();
}
let loaded = false,
  until = 0;
const fields = [
  "origin",
  "listen",
  "cert",
  "keyFile",
  "publicSignal",
  "relayToken",
  "turnSecret",
];
function button(name, handler) {
  let b = document.createElement("button");
  b.textContent = name;
  b.onclick = () => run(handler);
  return b;
}
async function run(f) {
  try {
    await f();
    await refresh();
  } catch (e) {
    show(e.message);
  }
}
async function refresh() {
  const s = await api("state");
  $("version").textContent = "v" + s.version;
  $("storage-problem").hidden = !s.storageWarning;
  $("storage-message").textContent = s.storageWarning || "";
  $("mode").textContent = {
    paused: "已暂停",
    lan: "仅局域网",
    open: "开放远控",
  }[s.mode];
  for (const control of document.querySelectorAll("[data-mode]"))
    control.setAttribute("aria-pressed", String(control.dataset.mode === s.mode));
  $("network").textContent = [
    s.status,
    s.mode === "open" ? "公网 · " + s.relay : "",
    s.active ? "正在控制 · " + s.active : "",
    s.logWarning,
  ]
    .filter(Boolean)
    .join("　");
  if (!loaded) {
    for (const k of fields) $(k).value = s.config[k] || "";
    $("turnURLs").value = (s.config.turnURLs || []).join("\n");
    $("keepAwake").checked = s.config.keepAwake;
    document
      .querySelectorAll("[name=app]")
      .forEach((n) => (n.checked = (s.config.apps || []).includes(n.value)));
    loaded = true;
  }
  const devices = $("devicesList");
  devices.replaceChildren();
  for (const [key, device] of Object.entries(s.devices || {})) {
    const row = document.createElement("div");
    row.className = "device";
    const title = document.createElement("strong");
    title.textContent = device.name;
    row.append(
      title,
      button("移除", async () => {
        if (confirm("移除后，此手机需要重新扫码配对。"))
          await api("revoke", { key });
      }),
    );
    devices.append(row);
  }
  if (!devices.childElementCount) devices.textContent = "尚无已配对设备。";
  const requests = $("requests");
  requests.replaceChildren();
  for (const p of s.requests || []) {
    const row = document.createElement("div");
    row.className = "request";
    let title = document.createElement("strong");
    title.textContent = p.name + "　校验码 " + p.code.toUpperCase();
    row.append(
      title,
      button("校验一致，允许", () =>
        api("decision", { id: p.id, allow: true }),
      ),
      button("拒绝", () => api("decision", { id: p.id, allow: false })),
    );
    requests.append(row);
  }
  if (s.mode === "paused" || Date.now() > until || requests.childElementCount)
    $("inviteBox").hidden = true;
}
for (const b of document.querySelectorAll("[data-tab]"))
  b.onclick = () => {
    for (const x of document.querySelectorAll("[data-tab]"))
      x.removeAttribute("aria-current");
    b.setAttribute("aria-current", "page");
    for (const s of document.querySelectorAll("article section"))
      s.hidden = s.id !== b.dataset.tab;
    show("");
  };
for (const b of document.querySelectorAll("[data-mode]"))
  b.onclick = () =>
    run(async () => {
      await api("mode", { mode: b.dataset.mode });
      show("");
    });
$("config").onsubmit = (e) => {
  e.preventDefault();
  run(async () => {
    const c = {};
    for (const k of fields) c[k] = $(k).value.trim();
    c.turnURLs = $("turnURLs")
      .value.split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
    c.apps = [...document.querySelectorAll("[name=app]:checked")].map(
      (n) => n.value,
    );
    c.keepAwake = $("keepAwake").checked;
    await api("config", c);
    show("配置已保存。");
  });
};
$("invite").onclick = () =>
  run(async () => {
    const d = await api("invite", {});
    $("qr").src = d.image;
    $("link").value = d.link;
    until = Date.parse(d.expires);
    $("expiry").textContent = "有效至 " + new Date(until).toLocaleTimeString();
    $("inviteBox").hidden = false;
    show("");
  });
$("copyLink").onclick = () =>
  run(async () => {
    await navigator.clipboard.writeText($("link").value);
    show("配对链接已复制。");
  });
$("logs").onclick = () =>
  run(async () => {
    const d = await api("logs", {});
    const url = URL.createObjectURL(
      new Blob([d.text], { type: "text/plain;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "VibeScreen-connections.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
$("retry-save").onclick = () => run(() => api("retry-save", {}));
const usageButton = button("查询本月中继用量", async () => {
  const u = await api("usage", {});
  show(
    u.month +
      " · " +
      (u.bytes / 1048576).toFixed(2) +
      " MiB（UTC，已结束的 TURN 分配）",
  );
});
$("logs").after(usageButton);
async function poll() {
  try {
    await refresh();
  } catch (e) {
    show(e.message);
  }
  setTimeout(poll, 2000);
}
poll();
