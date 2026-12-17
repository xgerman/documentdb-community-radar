"use strict";

const $ = (id) => document.getElementById(id);
const names = {hn: "Hacker News", reddit: "Reddit", linkedin: "LinkedIn",
  news: "Google News", manual: "Other site"};
const key = "documentdb-community-radar-v1";
const defaults = () => ({
  terms: ["DocumentDB", "MongoDB compatibility", "MongoDB-compatible"],
  exclude: ["Amazon DocumentDB", "AWS DocumentDB", "Azure Cosmos DB for MongoDB"],
  threads: {}, posts: {}, status: {},
});

function load() {
  try { return JSON.parse(localStorage.getItem(key)) || defaults(); }
  catch { return defaults(); }
}

let live = load();
let state = live;
let demo = false;
let reddit = false;
let linkedinSearch = false;
let linkedinMetrics = false;
let refreshing = false;
let replyThread = null;
let messageTimer;
let storage = "loading";
let revision = 0;
let pending = null;
let writing = false;
let storageError = "";
let conflict = false;
const fmt = (date) => new Date(date).toLocaleString([], {dateStyle: "medium", timeStyle: "short"});
const now = () => new Date().toISOString();

function notify(text) {
  $("message").textContent = text;
  $("message").hidden = false;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { $("message").hidden = true; }, 6500);
}

function save() {
  if (!demo) {
    if (storage === "DocumentDB") {
      pending = JSON.stringify(live);
      flush();
    } else if (storage === "browser") {
      try { localStorage.setItem(key, JSON.stringify(live)); }
      catch { notify("Browser storage is unavailable or full. Changes will not survive a reload."); }
    }
  }
  render();
}

function renderStorage() {
  $("storage-status").textContent = storageError || (storage === "DocumentDB"
    ? `Storage: DocumentDB${writing ? " · Saving…" : ""}`
    : storage === "browser" ? "Storage: this browser only" : "Loading dashboard storage…");
  $("storage-retry").hidden = !pending || writing || conflict;
  $("reload").hidden = storage !== "unavailable" && !conflict;
}

async function flush() {
  if (writing || conflict || !pending) return;
  writing = true;
  storageError = "";
  renderStorage();
  try {
    while (pending) {
      const current = pending;
      const response = await fetch("/api/state", {
        method: "PUT", headers: {"Content-Type": "application/json"},
        body: `{"revision":${revision},"state":${current}}`,
      });
      const data = await response.json();
      if (!response.ok) {
        conflict = response.status === 409;
        throw new Error(data.error);
      }
      revision = data.revision;
      if (pending === current) pending = null;
    }
  } catch (error) {
    storageError = `Not saved to DocumentDB: ${error.message}`;
  } finally {
    writing = false;
    renderStorage();
  }
}

function el(tag, text, style) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (style) node.className = style;
  return node;
}

function action(text, fn) {
  const button = el("button", text);
  button.type = "button";
  button.addEventListener("click", fn);
  return button;
}

function identify(raw) {
  const url = new URL(raw);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Enter a public HTTP or HTTPS permalink without credentials.");
  }
  if (url.hostname === "news.ycombinator.com" && url.pathname === "/item") {
    const id = url.searchParams.get("id");
    if (/^\d{1,16}$/.test(id || "")) return {source: "hn", id: `hn:${id}`, item: id,
      url: `https://news.ycombinator.com/item?id=${id}`};
  }
  if (["reddit.com", "www.reddit.com", "old.reddit.com", "redd.it"].includes(url.hostname)) {
    const match = url.pathname.match(/\/comments\/([a-z0-9]{1,16})(?:\/[^/]+\/([a-z0-9]{1,16}))?(?:\/|$)/i);
    const short = url.hostname === "redd.it" && url.pathname.match(/^\/([a-z0-9]{1,16})\/?$/i);
    url.search = "";
    url.hash = "";
    const id = (match?.[2] || match?.[1] || short?.[1])?.toLowerCase();
    return {source: "reddit", id: id ? `reddit:${match?.[2] ? "comment:" : ""}${id}` : `url:${url.href}`,
      item: id ? `${match?.[2] ? "t1" : "t3"}_${id}` : null, url: url.href};
  }
  if (url.hostname === "linkedin.com" || url.hostname.endsWith(".linkedin.com")) {
    const comment = url.searchParams.get("commentUrn");
    const reply = url.searchParams.get("replyUrn");
    url.hostname = "www.linkedin.com";
    url.search = "";
    url.hash = "";
    if (comment) url.searchParams.set("commentUrn", comment);
    if (reply) url.searchParams.set("replyUrn", reply);
    const activity = url.pathname.match(/(?:activity|share|ugcPost)[-:]\d{1,24}(?=[-/]|$)/)?.[0]
      ?.replace("-", ":");
    return {source: "linkedin", id: `linkedin:${JSON.stringify([activity || url.pathname, comment, reply])}`,
      item: activity && !comment && !reply ? `urn:li:${activity}` : null, url: url.href};
  }
  if (url.hostname === "news.google.com") return {source: "news", id: `url:${url.href}`, url: url.href};
  return {source: "manual", id: `url:${url.href}`, url: url.href};
}

function link(url, text) {
  const a = el("a", text);
  a.href = identify(url).url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

async function api(path, params) {
  const query = new URLSearchParams(params);
  const response = await fetch(`/api/${path}?${query}`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function classify(row, term) {
  const text = row.text.toLowerCase();
  const normalize = (value) => value.toLowerCase().replace(/[-‐‑–—\s]+/g, " ");
  if (row.id.startsWith("news:") && !normalize(text).includes(normalize(term))) return null;
  const official = /github\.com\/documentdb\/|(?:^|[/. ])documentdb\.io\b/.test(text);
  if (!official && state.exclude.some((phrase) => text.includes(phrase.toLowerCase()))) return null;
  const direct = /\bdocumentdb\b/.test(text);
  const context = /\b(oss|open[- ]source|postgres(?:ql)?)\b/.test(text);
  const relevance = official ? 100 : direct && context ? 90 : direct ? 70 : 50;
  return {relevance, reason: official ? "Links to the DocumentDB OSS project"
    : direct && context ? "DocumentDB mentioned in an OSS or PostgreSQL context"
    : `Matched “${term}”`};
}

function merge(target, row) {
  const old = target[row.id];
  if (!old || row.relevance > old.relevance ||
      (row.relevance === old.relevance && row.date > old.date)) {
    target[row.id] = {...row, status: old?.status || "New"};
  }
}

async function refresh() {
  if (refreshing || demo) return;
  refreshing = true;
  render();
  try {
    try { ({reddit, linkedinSearch, linkedinMetrics} = await api("status")); }
    catch { /* Keep the last known configuration if the server is unavailable. */ }
    const terms = [...state.terms];
    const sources = ["hn", "news"];
    if (reddit) sources.push("reddit");
    if (linkedinSearch) sources.push("linkedin");
    await Promise.all(sources.map(async (source) => {
      const incoming = {};
      let ok = 0;
      const errors = new Set();
      for (const term of terms) {
        try {
          const results = await api("discover", {source, q: term});
          for (const row of results) {
            if (source === "linkedin") {
              const identity = identify(row.url);
              row.id = identity.id;
              row.url = identity.url;
              row.date = state.threads[row.id]?.date || row.date;
            }
            const match = classify(row, term);
            if (match) {
              const {text, ...item} = row;
              merge(incoming, {...item, ...match, source});
            }
          }
          ok++;
        } catch (error) { errors.add(error.message); }
      }
      const prior = state.status[source]?.at;
      state.status[source] = {at: ok ? now() : prior, error: [...errors].join(" ")};
      if (ok === terms.length) {
        for (const row of Object.values(state.threads)) {
          if (row.source === source && !row.manual) {
            if (row.status === "New" && !incoming[row.id]) delete state.threads[row.id];
            else if (incoming[row.id]) incoming[row.id].status = row.status;
          }
        }
      }
      for (const row of Object.values(incoming)) {
        const old = state.threads[row.id];
        if (!old?.manual) {
          state.threads[row.id] = {...row, status: old?.status || row.status};
        }
      }
    }));
    if (linkedinMetrics) {
      for (const post of Object.values(state.posts).filter((post) => post.source === "linkedin")) {
        await checkLinkedIn(post);
      }
    }
  } finally {
    refreshing = false;
    save();
  }
}

function metricText(value, label) {
  return value == null ? `${label}: unavailable` : `${label}: ${value}`;
}

function show(view) {
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === view;
    button.setAttribute("aria-pressed", String(active));
    $(button.dataset.view).hidden = !active;
  }
}

function renderQueue(rows) {
  const text = $("filter").value.trim().toLowerCase();
  const filtered = rows.filter((row) =>
    (!$("source").value || row.source === $("source").value) &&
    (!$("age").value || Date.parse(row.date) >= Date.now() - Number($("age").value) * 86400000) &&
    (!$("triage").value || row.status === $("triage").value) &&
    `${row.title} ${row.reason} ${row.community || ""}`.toLowerCase().includes(text));
  filtered.sort((a, b) => ($("sort").value === "match" ? b.relevance - a.relevance : 0)
    || b.date.localeCompare(a.date));
  $("threads").replaceChildren(...filtered.map((row) => {
    const card = el("article", null, "panel");
    card.append(el("p", `${names[row.source]}${row.community ? ` · ${row.community}` : ""} · ${row.indexed ? "Found " : ""}${fmt(row.date)} · ${row.status}`, "meta"));
    const title = el("h3");
    title.append(link(row.url, row.title));
    card.append(title, el("p", `${row.relevance ? `Match ${row.relevance} · ` : ""}${row.reason}`, "muted"));
    const observed = [
      row.score == null ? "" : `${row.score} ${row.source === "hn" ? "points" : "score"}`,
      row.count == null ? "" : `${row.count} comments`,
    ].filter(Boolean).join(" · ");
    if (observed) card.append(el("p", observed, "meta"));
    const buttons = el("div", null, "actions");
    for (const [status, label] of [["New", "Reopen"], ["Saved", "Save"], ["Replied", "Mark replied"], ["Dismissed", "Dismiss"]]) {
      if (row.status !== status && (row.source !== "news" || status !== "Replied")) {
        buttons.append(action(label, () => { row.status = status; save(); }));
      }
    }
    if (!demo && row.source !== "news" && row.status === "Replied") buttons.append(action("Track my reply", () => {
      replyThread = row;
      show("posts");
      renderReplyContext();
      $("add-post").elements.url.focus();
    }));
    card.append(buttons);
    return card;
  }));
  if (!filtered.length) $("threads").append(el("p", "No conversations match these filters.", "empty"));
}

function snapshot(post, data, origin) {
  post.history.push({at: now(), origin, score: data.score, count: data.count, countLabel: data.countLabel});
  save();
}

const linkedinChecks = new Set();
const linkedinOrigin = "LinkedIn API";

async function checkLinkedIn(post) {
  const item = identify(post.url).item;
  if (!item || linkedinChecks.has(post) || demo) return;
  const owner = state;
  linkedinChecks.add(post);
  try {
    const data = await api("metric", {source: "linkedin", id: item});
    if (state !== owner || owner.posts[post.id] !== post) return;
    post.linkedinCheck = {at: now()};
    if (data.score == null && data.count == null) {
      throw new Error("LinkedIn did not return engagement counts for this post.");
    }
    const previous = post.history.findLast((entry) => entry.origin === linkedinOrigin);
    if (previous?.count != null && data.count != null && data.count > previous.count) {
      post.follow = true;
    }
    if (!previous || previous.score !== data.score || previous.count !== data.count) {
      post.history.push({at: post.linkedinCheck.at, origin: linkedinOrigin, ...data});
    }
  } catch (error) {
    if (state === owner && owner.posts[post.id] === post) post.linkedinCheck = {error: error.message};
  } finally {
    linkedinChecks.delete(post);
    if (state === owner && owner.posts[post.id] === post && !refreshing) save();
  }
}

function renderReplyContext() {
  const context = $("linked-thread");
  context.hidden = !replyThread;
  if (replyThread) context.replaceChildren("Linking reply to ", link(replyThread.url, replyThread.title),
    " ", action("Clear", () => { replyThread = null; renderReplyContext(); }));
}

function renderPosts() {
  const cards = Object.values(state.posts).reverse().map((post) => {
    const card = el("article", null, "panel");
    const title = el("h3");
    title.append(link(post.url, post.title || post.url));
    const follow = el("label", "Follow-up needed ", "follow");
    const check = el("input");
    check.type = "checkbox";
    check.checked = post.follow;
    check.addEventListener("change", () => { post.follow = check.checked; save(); });
    follow.append(check);
    card.append(title, el("p", names[post.source], "meta"), follow);
    if (post.thread) {
      const context = el("p", null, "meta");
      context.append("In reply to ", link(post.thread.url, post.thread.title));
      card.append(context);
    }
    const latest = post.history.at(-1);
    const scoreLabel = post.source === "linkedin" ? "Reactions" : "Score";
    if (latest) {
      const first = post.history.find((entry) => entry.origin === latest.origin &&
        entry.countLabel === latest.countLabel);
      const delta = (field) => {
        if (first === latest || latest[field] == null || first[field] == null) return "";
        const change = latest[field] - first[field];
        return ` (${change >= 0 ? "+" : ""}${change} since first comparable snapshot)`;
      };
      card.append(el("p", `${metricText(latest.score, scoreLabel)}${delta("score")} · ` +
        `${metricText(latest.count, latest.countLabel)}${delta("count")}`, "metrics"),
      el("p", `${latest.origin} · ${fmt(latest.at)}`, "meta"));
      const history = el("details");
      history.append(el("summary", `Snapshot history (${post.history.length})`));
      const list = el("ul");
      for (const entry of [...post.history].reverse()) {
        list.append(el("li", `${fmt(entry.at)} · ${entry.origin} · ${metricText(entry.score, scoreLabel)} · ${metricText(entry.count, entry.countLabel)}`));
      }
      history.append(list);
      card.append(history);
    } else {
      card.append(el("p", "No snapshots yet.", "muted"));
    }
    if (demo) return card;
    if (post.source === "linkedin") {
      if (post.linkedinCheck) card.append(el("p", post.linkedinCheck.error ||
        `LinkedIn API checked ${fmt(post.linkedinCheck.at)}`, "meta"));
      if (linkedinMetrics && identify(post.url).item) {
        const button = action("Check LinkedIn now", () => { button.disabled = true; checkLinkedIn(post); });
        button.disabled = linkedinChecks.has(post);
        card.append(button);
      }
    }
    if (post.item && (post.source === "hn" || (post.source === "reddit" && reddit))) {
      const button = action("Fetch snapshot", async () => {
        button.disabled = true;
        const owner = state;
        try {
          const data = await api("metric", {source: post.source, id: post.item});
          if (owner !== state || state.posts[post.id] !== post) return;
          post.title ||= data.title;
          snapshot(post, data, names[post.source]);
          notify("Snapshot recorded.");
        } catch (error) { notify(error.message); }
        finally { button.disabled = false; }
      });
      card.append(button);
    }
    const manual = el("details");
    manual.append(el("summary", "Record a manual snapshot"));
    const form = el("form", null, "filters");
    const fields = [scoreLabel, post.item?.startsWith("t1_") ? "Direct replies" : "Comments / replies"];
    for (const [i, label] of fields.entries()) {
      const input = el("input");
      input.type = "number";
      input.name = i ? "count" : "score";
      if (i || post.source === "linkedin") input.min = 0;
      const wrapper = el("label", label);
      wrapper.append(input);
      form.append(wrapper);
    }
    form.append(el("button", "Record snapshot"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const score = form.elements.score.valueAsNumber;
      const count = form.elements.count.valueAsNumber;
      if (!Number.isFinite(score) && !Number.isFinite(count)) {
        notify("Enter engagement metrics before recording a snapshot.");
        return;
      }
      snapshot(post, {score: Number.isFinite(score) ? score : null,
        count: Number.isFinite(count) ? count : null, countLabel: fields[1]}, "Manual entry");
    });
    manual.append(form);
    card.append(manual, action("Stop tracking", () => {
      if (confirm("Remove this link and its snapshot history?")) {
        delete state.posts[post.id];
        save();
      }
    }));
    return card;
  });
  $("tracked").replaceChildren(...cards);
  if (!cards.length) $("tracked").append(el("p", "Add a permalink to start tracking its engagement.", "empty"));
}

function render() {
  const rows = Object.values(state.threads);
  $("totals").replaceChildren(...[
    ["New mentions", rows.filter((r) => r.status === "New").length],
    ["Saved to review", rows.filter((r) => r.status === "Saved").length],
    ["Tracked posts & replies", Object.keys(state.posts).length],
    ["Marked replied", rows.filter((r) => r.status === "Replied").length],
  ].map(([label, value]) => {
    const tile = el("div", null, "tile");
    tile.append(el("strong", value), el("span", label));
    return tile;
  }));
  $("sync").disabled = demo || refreshing;
  $("settings-form").querySelector("button").disabled = refreshing;
  $("demo").disabled = refreshing;
  $("demo").textContent = demo ? "Back to live data" : "Try demo";
  const sourceStatus = (source) => {
    const info = state.status[source];
    return `${names[source]}: ${info?.error ? `${info.error} · ` : ""}` +
      (info?.at ? `last data ${fmt(info.at)}` : "not synced");
  };
  $("status").textContent = demo ? "Demo mode · Sample data only. Changes here are not saved."
    : refreshing ? "Refreshing available sources…"
    : `${sourceStatus("hn")} · ${sourceStatus("news")} · ${reddit ? sourceStatus("reddit") : "Reddit: manual only"} · ` +
      (linkedinSearch ? sourceStatus("linkedin") : "LinkedIn discovery: API key not configured");
  $("reddit-info").textContent = reddit
    ? "Reddit: authenticated post discovery and available post/reply scores. Reply counts may not be exposed."
    : "Reddit: manual URLs and snapshots until approved Data API access is configured.";
  $("linkedin-info").textContent =
    `LinkedIn: ${linkedinSearch ? "public post discovery enabled" : "public discovery needs a Brave Search API key"}; ` +
    `${linkedinMetrics ? "post monitoring enabled (where approved)" : "automatic monitoring needs approved LinkedIn API access"}. ` +
    "Manual links and snapshots are always available.";
  renderQueue(rows);
  renderPosts();
  renderReplyContext();
  renderStorage();
}

function populateSettings() {
  $("settings-form").elements.terms.value = state.terms.join("\n");
  $("settings-form").elements.exclude.value = state.exclude.join("\n");
}

function attachForm(id, tracked) {
  $(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const item = identify(form.elements.url.value);
      const target = tracked ? state.posts : state.threads;
      if (target[item.id]) throw new Error("This link has already been added.");
      const title = form.elements.title.value.trim();
      target[item.id] = tracked ? {...item, title, history: [], follow: false,
        thread: replyThread ? {url: replyThread.url, title: replyThread.title} : null}
        : {...item, title: title || item.url, date: now(), status: "New", relevance: 0,
          reason: "Added manually", manual: true};
      if (tracked) replyThread = null;
      form.reset();
      save();
      notify(tracked ? "Link added. Fetch or record a snapshot to begin measuring." : "Conversation added to the queue.");
      if (tracked && item.source === "linkedin" && linkedinMetrics && !demo) checkLinkedIn(target[item.id]);
    } catch (error) { notify(error.message); }
  });
}

for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => show(button.dataset.view));
}
for (const id of ["filter", "source", "age", "triage", "sort"]) {
  $(id).addEventListener("input", () => renderQueue(Object.values(state.threads)));
}
attachForm("add-thread", false);
attachForm("add-post", true);
$("sync").addEventListener("click", refresh);
$("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const phrases = (input) => [...new Map(input.value.split("\n").map((s) => s.trim())
    .filter(Boolean).map((s) => [s.toLowerCase(), s])).values()];
  const terms = phrases(event.currentTarget.elements.terms);
  if (!terms.length || terms.length > 5 || terms.some((term) => term.length < 2 || term.length > 100)) {
    notify("Enter one to five search phrases, each 2–100 characters.");
    return;
  }
  state.terms = terms;
  state.exclude = phrases(event.currentTarget.elements.exclude);
  populateSettings();
  save();
  if (!demo) refresh();
});
$("demo").addEventListener("click", () => {
  demo = !demo;
  replyThread = null;
  state = live;
  if (demo) {
    state = defaults();
    const examples = [
      ["hn", "Show HN: Testing a MongoDB-compatible app on PostgreSQL", "Someone is evaluating compatibility", 91, 8, "https://news.ycombinator.com/"],
      ["reddit", "What should I test before migrating to DocumentDB?", "Direct compatibility question", 88, 12, "https://www.reddit.com/r/databases/"],
      ["manual", "DocumentDB operator: feedback on a local deployment", "Manually added operator discussion", 63, null, "https://github.com/documentdb/documentdb-kubernetes-operator/discussions"],
    ];
    examples.forEach(([source, title, reason, relevance, count, url], i) => {
      state.threads[i] = {source, title, reason, relevance, count, url, date: now(), status: "New"};
    });
    state.posts.example = {source: "hn", title: "Example: DocumentDB OSS community update",
      url: "https://news.ycombinator.com/", history: [4, 19].map((score, i) => ({
        score, count: i ? 9 : 1, at: new Date(Date.now() - (1 - i) * 86400000).toISOString(),
        origin: "Demo snapshot", countLabel: "Thread comments",
      }))};
  }
  for (const id of ["filter", "source", "age"]) $(id).value = "";
  $("triage").value = "New";
  $("sort").value = "match";
  populateSettings();
  show("queue");
  render();
});
$("storage-retry").addEventListener("click", flush);
$("reload").addEventListener("click", () => location.reload());
window.addEventListener("beforeunload", (event) => {
  if (pending) event.preventDefault();
});

async function start() {
  try {
    const config = await api("status");
    if (config.documentdb) {
      const remote = await api("state");
      revision = remote.revision;
      state = live = remote.state || defaults();
      storage = "DocumentDB";
    } else {
      storage = "browser";
    }
    $("dashboard").inert = false;
    populateSettings();
    render();
    refresh();
    setInterval(() => {
      if (!document.hidden && (linkedinSearch || linkedinMetrics)) refresh();
    }, 30 * 60 * 1000);
  } catch (error) {
    storage = "unavailable";
    storageError = error.message;
    $("status").textContent = "Dashboard unavailable.";
    renderStorage();
  }
}
start();
