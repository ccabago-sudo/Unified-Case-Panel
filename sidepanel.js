const tabDashboard = document.getElementById("tab-dashboard");
const tabSettings = document.getElementById("tab-settings");
const viewDashboard = document.getElementById("view-dashboard");
const viewSettings = document.getElementById("view-settings");
const modeBanner = document.getElementById("mode-banner");
const themeToggle = document.getElementById("theme-toggle");

const searchForm = document.getElementById("search-form");
const caseInput = document.getElementById("case-input");
const settingsForm = document.getElementById("settings-form");
const saveStatus = document.getElementById("save-status");

const LOCKER_CACHE_KEY = "hydraLockerUuidCache";
const JIRA_QUEUE_KEY = "jiraQueueState";
const JIRA_POLL_MS = 30000;

// Environment-specific values live here so they're easy to change in one place
const DEFAULTS = {
  hydraFallbackHost: "ridebox.ph",
  // Which Jira tickets count as "incoming cases" (editable in Settings)
  jiraJql: "project = PITBOX AND statusCategory != Done ORDER BY created DESC",
  jiraQueueSize: 100
};

// Seed map (only keep verified lockerCode -> UUID pairs; never guess unverified ones)
const KNOWN_LOCKER_UUIDS = {
  "9M0040": "b969dea0-cdce-4e4a-a2cd-955531dfcf34"
};

let lockerUuidCache = { ...KNOWN_LOCKER_UUIDS };

let jiraQueueState = {
  initialized: false,
  hasMore: false,
  cases: [], // [{ key, text, status }]
  seenKeys: [] // cases you've already looked at; anything else in the list is "new"
};
let jiraQueueError = "";

let jiraPollTimer = null;
let isPollingJira = false;
let userEditingInput = false;

let config = {
  theme: "dark",
  mockMode: true,
  jiraUrl: "",
  jiraEmail: "",
  jiraToken: "",
  jiraJql: "",
  hydraUrl: "",
  hydraWebUrl: "",
  hydraToken: ""
};

// Track manual typing so auto-paste doesn't clobber what you're actively typing
caseInput.addEventListener("focus", () => {
  userEditingInput = true;
});
caseInput.addEventListener("blur", () => {
  userEditingInput = false;
});

// --- Expand to a full browser tab (the side panel is narrow) ---
const expandBtn = document.getElementById("expand-btn");
const isExpandedTab = new URLSearchParams(window.location.search).get("expanded") === "1";

if (isExpandedTab) {
  document.body.classList.add("expanded");
  expandBtn.classList.add("hidden"); // already expanded
  document.title = "NRD Unified Case Panel (expanded)";
}

expandBtn.addEventListener("click", async () => {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html?expanded=1") });
  } catch (err) {
    console.error("Could not open the expanded view:", err);
  }
});

// --- Theme Toggle ---
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  themeToggle.textContent = theme === "dark" ? "☀️" : "🌙";
}

themeToggle.addEventListener("click", async () => {
  config.theme = config.theme === "dark" ? "light" : "dark";
  applyTheme(config.theme);
  await chrome.storage.local.set({ casePanelConfig: config });
});

// --- Collapsible Cards ---
document.querySelectorAll(".card-header").forEach((header) => {
  header.addEventListener("click", () => {
    const body = document.getElementById(header.dataset.toggle);
    const chevron = header.querySelector(".chevron");
    const isHidden = body.classList.toggle("hidden");
    chevron.textContent = isHidden ? "▸" : "▾";
  });
});

// --- Tabs ---
const tabReport = document.getElementById("tab-report");
const viewReport = document.getElementById("view-report");

function showView(name) {
  const views = {
    dashboard: [tabDashboard, viewDashboard],
    report: [tabReport, viewReport],
    settings: [tabSettings, viewSettings]
  };
  for (const [key, [tab, view]] of Object.entries(views)) {
    tab.classList.toggle("active", key === name);
    view.classList.toggle("hidden", key !== name);
  }
}

tabDashboard.addEventListener("click", () => showView("dashboard"));
tabReport.addEventListener("click", () => showView("report"));
tabSettings.addEventListener("click", () => showView("settings"));

// --- UI & Text Helpers ---
function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Requests that hang would otherwise leave a card on LOADING forever
const REQUEST_TIMEOUT_MS = 12000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchWithTimeout(url, options = {}, label = "Request", ms = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`${label} timed out after ${Math.round(ms / 1000)}s (check URL / VPN)`);
    }
    throw new Error(`${label} failed: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

function truncateText(text, maxLen = 180) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "No description provided.";
  return clean.length > maxLen ? clean.slice(0, maxLen) + "…" : clean;
}

// Flatten a Jira description/comment (plain string or Atlassian document format) to plain text
function jiraPlainText(desc) {
  if (!desc) return "";
  if (typeof desc === "string") return desc;

  const chunks = [];
  function walk(node) {
    if (!node) return;
    if (node.type === "text" && node.text) chunks.push(node.text);
    if (node.type === "hardBreak") chunks.push("\n");
    if (node.type === "inlineCard" && node.attrs?.url) chunks.push(node.attrs.url);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  }
  walk(desc);
  return chunks.join(" ");
}

function extractJiraDescription(desc) {
  const text = jiraPlainText(desc);
  return text ? truncateText(text, 400) : "No description provided.";
}

function extractUuid(text) {
  const match = String(text ?? "").match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
  );
  return match ? match[0] : "";
}

function extractLockerCode(text) {
  const labeled = String(text ?? "").match(/\blocker\s+(9M[A-Z0-9]+)\b/i);
  if (labeled) return labeled[1].toUpperCase();
  const match = String(text ?? "").match(/\b9M[A-Z0-9]+\b/i);
  return match ? match[0].toUpperCase() : "";
}

// --- Jira incoming-cases queue (replaces the old Slack tab watcher) ---
function jiraAuthHeader() {
  return config.jiraEmail
    ? "Basic " + btoa(`${config.jiraEmail}:${config.jiraToken}`)
    : `Bearer ${config.jiraToken}`;
}

function getNewCaseKeys() {
  if (!jiraQueueState.initialized) return new Set();
  const seen = new Set((jiraQueueState.seenKeys || []).map((k) => String(k).toUpperCase()));
  return new Set(
    (jiraQueueState.cases || [])
      .map((c) => String(c.key).toUpperCase())
      .filter((k) => !seen.has(k))
  );
}

// Yellow badge on the extension's toolbar icon with the number of new cases
function updateActionBadge(count) {
  try {
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
    chrome.action.setBadgeBackgroundColor({ color: "#f5c518" });
    if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: "#111111" });
  } catch {
    // badge is a nice-to-have
  }
}

async function markCasesSeen(keys) {
  const seen = new Set((jiraQueueState.seenKeys || []).map((k) => String(k).toUpperCase()));
  for (const k of keys) seen.add(String(k).toUpperCase());
  jiraQueueState.seenKeys = Array.from(seen);
  await chrome.storage.local.set({ [JIRA_QUEUE_KEY]: jiraQueueState });
  renderIncomingCasesQueue();
}

function renderIncomingCasesQueue() {
  const container = document.getElementById("incoming-cases");
  if (!container) return;

  if (config.mockMode) {
    container.innerHTML = `<p class="muted case-list-note">Mock mode: the live Open Cases list is off.</p>`;
    updateActionBadge(0);
    return;
  }

  if (jiraQueueError) {
    container.innerHTML = `<p class="error case-list-note">Open Cases: ${escapeHtml(jiraQueueError)}</p>`;
    return;
  }

  const all = Array.isArray(jiraQueueState.cases) ? jiraQueueState.cases : [];
  // "Reported" cases are already handed off, so they go in a quieter, collapsed section
  const isReported = (c) => /\breported\b/i.test(c.status || "");
  // "In Progress" cases are already being handled, so they get their own collapsed section too
  const isInProgress = (c) => /\bin[\s-]*progress\b/i.test(c.status || "");
  // "Waiting on Vendor" cases are out of our hands for now, so they get a collapsed section as well
  const isWaitingVendor = (c) => /\bwaiting\s+(on|for)\s+(the\s+)?vendor\b/i.test(c.status || "");
  const list = all.filter((c) => !isReported(c) && !isInProgress(c) && !isWaitingVendor(c));
  const inProgress = all.filter(isInProgress);
  const waitingVendor = all.filter((c) => isWaitingVendor(c) && !isInProgress(c));
  const reported = all.filter((c) => isReported(c) && !isInProgress(c) && !isWaitingVendor(c));
  const selected = caseInput.value.trim().toUpperCase();
  const newKeys = getNewCaseKeys();
  const isNew = (c) => newKeys.has(String(c.key).toUpperCase());
  updateActionBadge(newKeys.size);

  const rowHtml = (item) => `<button type="button" class="case-row${item.key.toUpperCase() === selected ? " active" : ""}${isNew(item) ? " is-new" : ""}" data-case="${escapeHtml(item.key)}" title="${escapeHtml(item.text)}">
            <span class="case-key">${escapeHtml(item.key)}${isNew(item) ? ' <span class="new-tag">NEW</span>' : ""}</span>
            <span class="case-main">
              <span class="case-summary">${escapeHtml(item.text)}</span>
              <span class="case-assignee${item.assignee && item.assignee !== "Unassigned" ? "" : " unassigned"}">👤 ${escapeHtml(item.assignee || "Unassigned")}</span>
            </span>
            <span class="case-status">${escapeHtml(item.status)}</span>
          </button>`;

  const rowsHtml = list.length
    ? list.map(rowHtml).join("")
    : `<p class="muted case-list-note">No open cases found. 🎉</p>`;

  const sectionHtml = (label, items) =>
    items.length
      ? `<details class="case-reported">
        <summary>${label} (${items.length})${items.some(isNew) ? ` <span class="new-tag">${items.filter(isNew).length} NEW</span>` : ""}</summary>
        <div class="case-list">${items.map(rowHtml).join("")}</div>
      </details>`
      : "";

  const reportedHtml = sectionHtml("In Progress", inProgress) +
    sectionHtml("Waiting on Vendor", waitingVendor) +
    sectionHtml("Reported", reported);

  container.innerHTML = `
    <div class="case-list-header">
      <span class="case-list-title">Open Cases (${list.length}${jiraQueueState.hasMore ? "+" : ""})
        <button type="button" id="new-bell" class="bell${newKeys.size ? " has-new" : ""}" title="${newKeys.size ? `${newKeys.size} new case(s). Click to mark all as seen` : "No new cases"}">🔔${newKeys.size ? `<span class="bell-count">${newKeys.size}</span>` : ""}</button>
      </span>
      <button type="button" id="refresh-cases" class="icon-btn" title="Refresh now">↻</button>
    </div>
    <div class="case-list">${rowsHtml}</div>
    ${reportedHtml}`;

  container.querySelectorAll(".case-row").forEach((btn) => {
    btn.addEventListener("click", () => {
      const chosen = btn.dataset.case || "";
      if (!chosen) return;
      caseInput.value = chosen;
      markCasesSeen([chosen]); // opening a case clears its NEW tag
      searchForm.requestSubmit();
    });
  });
  const bell = document.getElementById("new-bell");
  if (bell) bell.addEventListener("click", () => markCasesSeen(all.map((c) => c.key)));
  const refreshBtn = document.getElementById("refresh-cases");
  if (refreshBtn) refreshBtn.addEventListener("click", () => pollJiraQueue());
}

// RCA (root cause analysis) tickets are follow-ups, not open cases, so keep them out of the list
function isRcaIssue(issue) {
  const f = issue?.fields || {};
  const haystack = [
    f.summary,
    f.issuetype?.name,
    ...(Array.isArray(f.labels) ? f.labels : [])
  ].join(" ");
  return /\bRCA\b/i.test(haystack);
}

async function jiraSearch(jql, fields, maxResults, label) {
  const params =
    `jql=${encodeURIComponent(jql)}&maxResults=${maxResults}&fields=${encodeURIComponent(fields)}`;
  const opts = { headers: { Authorization: jiraAuthHeader(), Accept: "application/json" } };

  // Newer Jira Cloud uses /search/jql; older sites still use /search
  let res = await fetchWithTimeout(`${config.jiraUrl}/rest/api/3/search/jql?${params}`, opts, label);
  if (res.status === 404 || res.status === 410) {
    res = await fetchWithTimeout(`${config.jiraUrl}/rest/api/3/search?${params}`, opts, label);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} (check Jira URL, token and the JQL)`);
  return res.json();
}

async function fetchRecentJiraCases() {
  const data = await jiraSearch(
    config.jiraJql || DEFAULTS.jiraJql,
    "summary,status,assignee,issuetype,labels",
    DEFAULTS.jiraQueueSize,
    "Jira queue"
  );
  const issues = Array.isArray(data.issues) ? data.issues : [];
  return {
    hasMore: data.isLast === false || (typeof data.total === "number" && data.total > issues.length),
    cases: issues.filter((i) => !isRcaIssue(i)).map((i) => ({
      key: i.key,
      text: truncateText(i.fields?.summary || "", 120),
      status: i.fields?.status?.name || "",
      assignee: i.fields?.assignee?.displayName || "Unassigned"
    }))
  };
}

async function pollJiraQueue() {
  if (config.mockMode || isPollingJira) return;
  if (!config.jiraUrl || !config.jiraToken) {
    jiraQueueError = "Jira URL or token not set in Settings.";
    renderIncomingCasesQueue();
    return;
  }

  isPollingJira = true;
  try {
    const { cases, hasMore } = await fetchRecentJiraCases();

    const wasInitialized = jiraQueueState.initialized;
    const currentKeys = new Set(cases.map((c) => c.key.toUpperCase()));
    // First load = baseline (nothing is "new"); later loads keep what you've seen, minus closed cases
    const seenKeys = wasInitialized
      ? (jiraQueueState.seenKeys || []).filter((k) => currentKeys.has(String(k).toUpperCase()))
      : Array.from(currentKeys);

    jiraQueueError = "";
    jiraQueueState = { initialized: true, hasMore, cases, seenKeys };
    await chrome.storage.local.set({ [JIRA_QUEUE_KEY]: jiraQueueState });
    renderIncomingCasesQueue();
  } catch (err) {
    jiraQueueError = err?.message || String(err);
    renderIncomingCasesQueue();
  } finally {
    isPollingJira = false;
  }
}

function startJiraWatcher() {
  if (jiraPollTimer) {
    clearInterval(jiraPollTimer);
    jiraPollTimer = null;
  }
  renderIncomingCasesQueue();
  if (config.mockMode) return;

  pollJiraQueue();
  jiraPollTimer = setInterval(pollJiraQueue, JIRA_POLL_MS);
}

// --- Load & Save Settings + Locker Cache ---
async function loadSettings() {
  const saved = await chrome.storage.local.get([
    "casePanelConfig",
    LOCKER_CACHE_KEY,
    JIRA_QUEUE_KEY
  ]);
  if (saved.casePanelConfig) config = { ...config, ...saved.casePanelConfig };

  if (saved[JIRA_QUEUE_KEY] && Array.isArray(saved[JIRA_QUEUE_KEY].cases)) {
    jiraQueueState = {
      initialized: Boolean(saved[JIRA_QUEUE_KEY].initialized),
      hasMore: Boolean(saved[JIRA_QUEUE_KEY].hasMore),
      seenKeys: Array.isArray(saved[JIRA_QUEUE_KEY].seenKeys) ? saved[JIRA_QUEUE_KEY].seenKeys : [],
      cases: saved[JIRA_QUEUE_KEY].cases
    };
  }

  const storedCache = { ...(saved[LOCKER_CACHE_KEY] || {}) };

  lockerUuidCache = {
    ...KNOWN_LOCKER_UUIDS,
    ...storedCache
  };

  applyTheme(config.theme);
  document.getElementById("cfg-mock").checked = config.mockMode;
  document.getElementById("cfg-jira-url").value = config.jiraUrl;
  document.getElementById("cfg-jira-email").value = config.jiraEmail;
  document.getElementById("cfg-jira-token").value = config.jiraToken;
  document.getElementById("cfg-jira-jql").value = config.jiraJql || "";
  document.getElementById("cfg-hydra-url").value = config.hydraUrl;
  const hydraWebInput = document.getElementById("cfg-hydra-web-url");
  if (hydraWebInput) hydraWebInput.value = config.hydraWebUrl || "";
  document.getElementById("cfg-hydra-token").value = config.hydraToken;

  modeBanner.classList.toggle("hidden", !config.mockMode);
  startJiraWatcher();
}

async function rememberLockerUuid(lockerCode, uuid) {
  const code = String(lockerCode || "").trim().toUpperCase();
  const cleanUuid = String(uuid || "").trim();
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!code || !uuidRegex.test(cleanUuid)) return;
  if (lockerUuidCache[code] === cleanUuid) return;

  lockerUuidCache[code] = cleanUuid;
  await chrome.storage.local.set({ [LOCKER_CACHE_KEY]: lockerUuidCache });
}

async function forgetLockerUuid(lockerCode) {
  const code = String(lockerCode || "").trim().toUpperCase();
  if (!code || !lockerUuidCache[code]) return;
  delete lockerUuidCache[code];
  await chrome.storage.local.set({ [LOCKER_CACHE_KEY]: lockerUuidCache });
}

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const hydraWebInput = document.getElementById("cfg-hydra-web-url");
  config = {
    ...config,
    mockMode: document.getElementById("cfg-mock").checked,
    jiraUrl: document.getElementById("cfg-jira-url").value.trim().replace(/\/$/, ""),
    jiraEmail: document.getElementById("cfg-jira-email").value.trim(),
    jiraToken: document.getElementById("cfg-jira-token").value.trim(),
    jiraJql: document.getElementById("cfg-jira-jql").value.trim(),
    hydraUrl: document.getElementById("cfg-hydra-url").value.trim().replace(/\/$/, ""),
    hydraWebUrl: hydraWebInput ? hydraWebInput.value.trim().replace(/\/$/, "") : "",
    hydraToken: document.getElementById("cfg-hydra-token").value.trim()
  };

  // Settings may have changed the queue's JQL or credentials, so start from a clean baseline
  jiraQueueState = { initialized: false, hasMore: false, cases: [], seenKeys: [] };
  jiraQueueError = "";

  await chrome.storage.local.set({ casePanelConfig: config });
  modeBanner.classList.toggle("hidden", !config.mockMode);
  startJiraWatcher();
  saveStatus.textContent = "Saved locally in Chrome!";
  setTimeout(() => (saveStatus.textContent = ""), 2500);
});

function buildHydraLockerUrl(lockerUuid, lockerCode, tabWebOrigin = "") {
  const targetId = String(lockerUuid || lockerCode || "").trim();
  const configuredWeb = String(config.hydraWebUrl || "").trim().replace(/\/$/, "");
  const fallbackTab = String(tabWebOrigin || "").trim().replace(/\/$/, "");

  let base = configuredWeb || fallbackTab;
  if (!base) {
    const apiBase = String(config.hydraUrl || "").trim().replace(/\/$/, "");
    if (!apiBase) return "#";
    try {
      const u = new URL(apiBase);
      if (/^api\./i.test(u.hostname)) {
        base = `${u.protocol}//hydra1a.${u.hostname.replace(/^api\./i, "")}`;
      } else {
        base = u.origin;
      }
    } catch {
      return "#";
    }
  }

  const cleanBase = base.replace(/\/management\/lockers\/?$/i, "");
  if (!targetId) return `${cleanBase}/management/lockers`;
  return `${cleanBase}/management/lockers/${encodeURIComponent(targetId)}`;
}

function findLockerUuidInPayload(payload, targetCode) {
  const normalizedTarget = String(targetCode ?? "").trim().toUpperCase();
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function checkCandidate(obj) {
    if (!obj || typeof obj !== "object") return "";
    const codeMatch =
      !normalizedTarget ||
      [obj.lockerNumber, obj.name, obj.code, obj.serialNumber]
        .some((v) => typeof v === "string" && v.trim().toUpperCase() === normalizedTarget);

    if (codeMatch) {
      for (const key of ["id", "_id", "lockerId", "uuid"]) {
        if (typeof obj[key] === "string" && uuidRegex.test(obj[key].trim())) {
          return obj[key].trim();
        }
      }
    }
    return "";
  }

  const visited = new Set();
  function walk(node) {
    if (!node || typeof node !== "object" || visited.has(node)) return "";
    visited.add(node);

    const direct = checkCandidate(node);
    if (direct) return direct;

    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item);
        if (found) return found;
      }
    } else {
      for (const val of Object.values(node)) {
        const found = walk(val);
        if (found) return found;
      }
    }
    return "";
  }

  return walk(payload);
}

function extractSocFromObject(obj, origin = "slot", depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 3) return [];
  const found = [];

  for (const [key, val] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    const looksLikeSoc =
      lowerKey.includes("soc") ||
      lowerKey.includes("charge") ||
      lowerKey.includes("battery") ||
      lowerKey.includes("level") ||
      lowerKey.includes("pct") ||
      lowerKey.includes("percent") ||
      lowerKey === "l" ||
      lowerKey === "b";

    if (looksLikeSoc) {
      if (typeof val === "number" && Number.isFinite(val) && val >= 0 && val <= 100) {
        found.push({ key, origin, value: Math.round(val * 10) / 10 });
      } else if (typeof val === "string" && val.trim() !== "") {
        const cleaned = Number(val.replace("%", "").trim());
        if (Number.isFinite(cleaned) && cleaned >= 0 && cleaned <= 100) {
          found.push({ key, origin, value: Math.round(cleaned * 10) / 10 });
        }
      }
    }

    if (val && typeof val === "object") {
      const nextOrigin = lowerKey.includes("bat") ? "battery" : origin;
      found.push(...extractSocFromObject(val, nextOrigin, depth + 1));
    }
  }

  return found;
}

function isSlotExplicitlyEmpty(slotObj, batObj) {
  if (!slotObj || typeof slotObj !== "object") return false;
  if (slotObj.empty === true || slotObj.isEmpty === true) return true;
  if (slotObj.occupied === false || slotObj.hasBattery === false || slotObj.present === false) {
    return true;
  }

  const statusText = String(slotObj.state ?? slotObj.status ?? "").trim().toLowerCase();
  if (
    statusText === "empty" ||
    statusText === "vacant" ||
    statusText === "unoccupied" ||
    statusText === "absent"
  ) {
    return true;
  }

  if (batObj && typeof batObj === "object") {
    if (batObj.present === false || batObj.empty === true || batObj.isEmpty === true) {
      return true;
    }
    const batState = String(batObj.status ?? batObj.state ?? "").trim().toLowerCase();
    if (
      batState === "empty" ||
      batState === "missing" ||
      batState === "none" ||
      batState === "absent"
    ) {
      return true;
    }
  }

  return false;
}

function parseSocPair(slotObj, batObj, isEmptySlot) {
  const slotMatches = extractSocFromObject(slotObj, "slot");
  const batMatches = extractSocFromObject(batObj, "battery");
  const allMatches = [...slotMatches, ...batMatches];

  const explicitL = allMatches.find((m) => {
    const k = m.key.toLowerCase();
    return k === "l" || k.includes("locker") || k.includes("slot") || k.includes("reported");
  });

  const explicitB = allMatches.find((m) => {
    const k = m.key.toLowerCase();
    return (
      k === "b" ||
      k.includes("battery") ||
      k.includes("bms") ||
      k.includes("charge") ||
      k.includes("level")
    );
  });

  const genericSocMatches = allMatches.filter((m) => m !== explicitL && m !== explicitB);

  let rawL =
    explicitL?.value ??
    slotMatches.find((m) => m !== explicitB)?.value ??
    null;

  let rawB =
    explicitB?.value ??
    batMatches.find((m) => m !== explicitL)?.value ??
    genericSocMatches.find((m) => m.value !== rawL)?.value ??
    genericSocMatches[0]?.value ??
    null;

  // Swap L and B to match Hydra's reported L (locker) and B (battery) readings
  let lNum = rawB;
  let bNum = rawL;

  if (isEmptySlot) {
    lNum = null;
    bNum = null;
  }

  const primaryNum = lNum ?? bNum;

  const slotKeys = Object.keys(slotObj || {});
  const batKeys = Object.keys(batObj || {});
  const debugKeys = [
    ...slotKeys.map((k) => `slot.${k}`),
    ...batKeys.map((k) => `battery.${k}`)
  ].join(", ");

  return {
    lNum,
    bNum,
    rawL,
    rawB,
    primaryNum,
    lText: lNum !== null ? `${lNum}%` : "—",
    bText: bNum !== null ? `${bNum}%` : "—",
    socText: primaryNum !== null ? `${primaryNum}%` : "—",
    debugKeys,
    rawSlotJson: JSON.stringify(slotObj || {})
  };
}

function formatStateLabel(rawLabel) {
  const clean = String(rawLabel ?? "").replace(/[_-]+/g, " ").trim();
  if (!clean) return "";
  return clean
    .split(/\s+/)
    .map((word, idx) =>
      idx === 0
        ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        : word.toLowerCase()
    )
    .join(" ");
}

function hasNonZeroCode(val) {
  if (val === null || val === undefined) return false;
  const str = String(val).trim();
  if (!str || /^0+$/.test(str)) return false;
  return str.toLowerCase() !== "none" && str.toLowerCase() !== "ok";
}

function isSlotInFault(slotObj, batObj) {
  const tele = slotObj?.telemetries && typeof slotObj.telemetries === "object"
    ? slotObj.telemetries
    : {};

  if (slotObj?.isNonFaulty === false || batObj?.isNonFaulty === false) return true;
  if (hasNonZeroCode(tele?.boxFault) || hasNonZeroCode(tele?.boxAlarm)) return true;

  const faultVal = slotObj?.fault ?? batObj?.fault;
  if (typeof faultVal === "boolean" && faultVal) return true;
  if (Array.isArray(faultVal) && faultVal.length > 0) return true;
  if (typeof faultVal === "string" && hasNonZeroCode(faultVal)) return true;

  const rawState = String(
    slotObj?.slotState ?? slotObj?.state ?? slotObj?.status ?? tele?.boxStatus ?? ""
  )
    .trim()
    .toLowerCase();
  if (rawState.includes("fault")) return true;

  return false;
}

function extractLiveSlotState(slotObj, batObj, hasBattery, readiness) {
  if (isSlotInFault(slotObj, batObj)) {
    return "Fault";
  }

  if (!hasBattery) return "Empty";

  const tele = slotObj?.telemetries && typeof slotObj.telemetries === "object"
    ? slotObj.telemetries
    : {};

  const candidateKeys = [
    "slotState",
    "chargeState",
    "chargingState",
    "batteryState",
    "stateLabel",
    "statusLabel",
    "detailState",
    "stateText",
    "statusText",
    "phase",
    "mode",
    "state",
    "status"
  ];

  let explicitState = "";
  for (const obj of [slotObj, batObj, tele]) {
    if (!obj || typeof obj !== "object") continue;
    for (const key of candidateKeys) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        const lower = val.trim().toLowerCase();
        if (lower !== "occupied" && lower !== "present" && lower !== "ok") {
          explicitState = formatStateLabel(val);
          break;
        }
      }
    }
    if (explicitState) break;
  }

  const currentCandidates = [
    tele?.batteryChargingCurrent,
    tele?.chargingCurrent,
    slotObj?.current,
    slotObj?.chargingCurrent,
    slotObj?.chargeCurrent,
    slotObj?.amps,
    batObj?.current,
    batObj?.chargingCurrent,
    batObj?.chargeCurrent
  ];

  let ampsNum = null;
  for (const cur of currentCandidates) {
    if (typeof cur === "number" && Number.isFinite(cur) && cur > 0) {
      ampsNum = cur;
      break;
    }
    if (typeof cur === "string" && cur.trim()) {
      const parsed = Number(cur.replace(/a/gi, "").trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        ampsNum = parsed;
        break;
      }
    }
  }

  const socNum =
    typeof tele?.batterySoc === "number"
      ? tele.batterySoc
      : typeof batObj?.bmsCharge === "number"
        ? batObj.bmsCharge
        : typeof slotObj?.charge === "number"
          ? slotObj.charge
          : null;

  const minSwapSoc =
    typeof readiness?.minSwapSoc === "number" ? readiness.minSwapSoc : 70;

  if (explicitState) {
    if (ampsNum !== null && !explicitState.includes(" A")) {
      return `${explicitState} ${ampsNum.toFixed(2)} A`;
    }
    return explicitState;
  }

  if (ampsNum !== null) {
    const label = socNum !== null && socNum >= minSwapSoc ? "Topping up" : "Charging";
    return `${label} ${ampsNum.toFixed(2)} A`;
  }

  if (socNum !== null && socNum >= 99) {
    return "Ready";
  }

  const chargerStatus = String(tele?.boxChargerStatus ?? "").trim();
  const boxStatus = String(tele?.boxStatus ?? "").trim();
  if (chargerStatus === "1" || chargerStatus === "2" || boxStatus === "2") {
    return "Charging";
  }

  if (socNum !== null && socNum < minSwapSoc) {
    return "To charge";
  }

  return "Ready";
}

function normalizeSlotRows(readiness, locker) {
  const rawSlots = Array.isArray(readiness?.bays)
    ? readiness.bays
    : Array.isArray(readiness?.slots)
      ? readiness.slots
      : Array.isArray(locker?.slots)
        ? locker.slots
        : [];

  return rawSlots.map((s, idx) => {
    const slotNum = s.slotNumber ?? s.bayNumber ?? s.name ?? s.bayId ?? idx + 1;
    const batObj = s.battery && typeof s.battery === "object" ? s.battery : null;
    const batteryId =
      batObj?.serialNumber ||
      batObj?.code ||
      batObj?.id ||
      s.batterySerial ||
      s.batteryId ||
      "";

    const preliminaryEmpty = isSlotExplicitlyEmpty(s, batObj);
    const rawPair = parseSocPair(s, batObj, preliminaryEmpty);

    // If there is no real battery ID/serial and either raw reading is 0, treat as empty slot
    const looksLikeGhostEmpty =
      !batteryId && (rawPair.rawL === 0 || rawPair.rawB === 0);
    const isEmpty = preliminaryEmpty || looksLikeGhostEmpty;
    const socPair = isEmpty ? parseSocPair(s, batObj, true) : rawPair;

    const hasBattery =
      !isEmpty &&
      Boolean(
        batteryId ||
          socPair.lNum !== null ||
          socPair.bNum !== null ||
          (batObj && Object.keys(batObj).length > 0)
      );

    const swapLabel = !hasBattery ? "EMPTY" : s.canSwap === false ? "HOLD" : "SWAP";
    const slotState = extractLiveSlotState(s, batObj, hasBattery, readiness);

    const barNum = hasBattery ? socPair.primaryNum : null;

    return {
      slotNum,
      swapLabel,
      batteryLabel: hasBattery ? batteryId || "Battery" : "—",
      lText: hasBattery ? socPair.lText : "—",
      bText: hasBattery ? socPair.bText : "—",
      socText: barNum !== null ? `${barNum}%` : "—",
      socPct: barNum !== null ? Math.max(0, Math.min(100, barNum)) : 0,
      hasBattery,
      slotState,
      debugKeys: socPair.debugKeys,
      rawSlotJson: socPair.rawSlotJson
    };
  });
}

function buildSocSummary(slots, readiness, locker) {
  const socValues = slots
    .filter((s) => s.hasBattery && s.socText !== "—")
    .map((s) => s.socPct);

  const avgSoc =
    socValues.length > 0
      ? `${Math.round(socValues.reduce((a, b) => a + b, 0) / socValues.length)}% avg`
      : typeof readiness?.avgSoc === "number"
        ? `${readiness.avgSoc}% avg`
        : typeof locker?.avgSoc === "number"
          ? `${locker.avgSoc}% avg`
          : "No SoC reported";

  const chips = slots.map((s) => ({
    label: `S${s.slotNum}: L ${s.lText} / B ${s.bText}`,
    empty: !s.hasBattery || (s.lText === "—" && s.bText === "—")
  }));

  return { avgSoc, chips };
}

function formatBlockersSummary(readiness) {
  const blockers = Array.isArray(readiness?.blockedBy) ? readiness.blockedBy : [];
  if (blockers.length === 0) return "None";
  return blockers
    .map((item) => {
      if (typeof item === "string") return item;
      return item?.reason || item?.code || item?.message || JSON.stringify(item);
    })
    .join(", ");
}

function renderHydraVisualHtml(d) {
  const bannerClass = d.isBlocked ? "hydra-banner is-blocked" : "hydra-banner";
  const openLinkHtml =
    d.lockerUrl && d.lockerUrl !== "#"
      ? `<a href="${escapeHtml(d.lockerUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);text-decoration:none;font-weight:600;margin-left:4px;">Open ↗</a>`
      : "";

  const ledRowsHtml = d.slots.length
    ? d.slots
        .map((row) => {
          const dotClass = row.hasBattery ? "hydra-led-dot" : "hydra-led-dot empty";
          return `
            <div class="hydra-led-row">
              <span>${escapeHtml(row.slotNum)}</span>
              <span class="${dotClass}"></span>
              <div class="hydra-led-bar"><div class="hydra-led-fill" style="width:${row.socPct}%"></div></div>
              <span>${escapeHtml(row.socText)}</span>
            </div>`;
        })
        .join("")
    : `<p class="muted" style="font-size:10px;">No slot bays returned</p>`;

  const socChipsHtml = d.socSummary.chips.length
    ? d.socSummary.chips
        .map((chip) => {
          const cls = chip.empty ? "hydra-soc-chip empty" : "hydra-soc-chip";
          return `<span class="${cls}">${escapeHtml(chip.label)}</span>`;
        })
        .join("")
    : `<span class="hydra-soc-chip empty">SoC: —</span>`;

  const tableRowsHtml = d.slots.length
    ? d.slots
        .map((row) => {
          const badgeClass = row.hasBattery ? "hydra-badge" : "hydra-badge neutral";
          return `
            <tr>
              <td><strong>${escapeHtml(row.slotNum)}</strong></td>
              <td><span class="${badgeClass}">${escapeHtml(row.swapLabel)}</span></td>
              <td>${escapeHtml(row.batteryLabel)}</td>
              <td>
                <div class="hydra-soc-pair">
                  <div class="hydra-soc-line"><strong>L</strong><span>${escapeHtml(row.lText)}</span></div>
                  <div class="hydra-soc-line"><strong>B</strong><span>${escapeHtml(row.bText)}</span></div>
                </div>
              </td>
              <td>${escapeHtml(row.slotState)}</td>
            </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="muted">No slot telemetry available</td></tr>`;

  return `
    <div class="hydra-board">
      <div class="${bannerClass}">
        <div class="hydra-banner-left">
          <span>${escapeHtml(d.lockerCode)}</span>
          <span class="hydra-tag">${escapeHtml(d.enabledText)}</span>
          <span class="hydra-tag muted-tag">${escapeHtml(d.lockerType)}</span>
          ${openLinkHtml}
        </div>
        <span>${escapeHtml(d.bannerMessage)}</span>
      </div>

      <div class="hydra-soc-strip">
        <span><strong>SoC:</strong> ${escapeHtml(d.socSummary.avgSoc)}</span>
        <div class="hydra-soc-pills">${socChipsHtml}</div>
      </div>

      <div class="hydra-kpi-grid">
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Swap Available</span>
          <span class="hydra-kpi-val ${d.canSwap ? "good" : ""}">${escapeHtml(d.swapAvailableText)}</span>
        </div>
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Swappable</span>
          <span class="hydra-kpi-val">${escapeHtml(d.swappableText)}</span>
        </div>
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Occupancy</span>
          <span class="hydra-kpi-val">${escapeHtml(d.occupancyText)}</span>
        </div>
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Min Swap SoC</span>
          <span class="hydra-kpi-val">${escapeHtml(d.minSocText)}</span>
        </div>
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Load</span>
          <span class="hydra-kpi-val">${escapeHtml(d.loadText)}</span>
        </div>
        <div class="hydra-kpi">
          <span class="hydra-kpi-label">Faults</span>
          <span class="hydra-kpi-val ${d.hasFaults ? "warn" : "good"}">${escapeHtml(d.faultsText)}</span>
        </div>
      </div>

      <div class="hydra-split">
        <div class="hydra-led-panel">
          <div class="hydra-led-head">
            <span>${escapeHtml(d.lockerCode)}</span>
            <span>FRONT</span>
          </div>
          ${ledRowsHtml}
          <div class="hydra-led-meta">
            <div><strong>${escapeHtml(d.onlineText)}</strong></div>
            <div>RSSI: ${escapeHtml(d.rssiText)}</div>
            <div>SIM: ${escapeHtml(d.simText)}</div>
          </div>
        </div>

        <div class="hydra-table-wrap">
          <table class="hydra-slot-table">
            <thead>
              <tr>
                <th>Slot</th>
                <th>Swap</th>
                <th>Battery</th>
                <th>SoC</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              ${tableRowsHtml}
            </tbody>
          </table>
        </div>
      </div>

      <div class="hydra-footer muted">
        <span>Active Swaps: <strong>${escapeHtml(d.activeSwaps)}</strong> • Blockers: <strong>${escapeHtml(d.blockersText)}</strong></span>
        <span>Latest Swap: <strong>${escapeHtml(d.latestSwapText)}</strong></span>
      </div>
      <p class="muted" style="font-size:10px;">Mapper: ${escapeHtml(d.mapperId)} • Updated: ${escapeHtml(d.lastUpdated)}</p>
    </div>`;
}

function setCardState(platform, statusText, pillType, htmlContent, metaText = "") {
  const pill = document.getElementById(`status-${platform}`);
  pill.textContent = statusText;
  pill.className = `pill ${pillType}`;
  document.getElementById(`meta-${platform}`).textContent = metaText;
  document.getElementById(`body-${platform}`).innerHTML = htmlContent;
}

// --- Fetchers ---
async function fetchJira(caseId) {
  if (config.mockMode) {
    return {
      key: caseId,
      summary: "UI redesign and API testing",
      description: "Sample brief description of the issue and recent troubleshooting steps.",
      status: "In Progress",
      assignee: "Alex Rivera",
      priority: "High",
      url: "#"
    };
  }
  if (!config.jiraUrl || !config.jiraToken) throw new Error("Jira URL or Token not set.");

  const res = await fetchWithTimeout(
    `${config.jiraUrl}/rest/api/3/issue/${encodeURIComponent(caseId)}`,
    { headers: { Authorization: jiraAuthHeader(), Accept: "application/json" } },
    "Jira"
  );
  if (res.status === 404) throw new Error(`${caseId} not found in Jira (HTTP 404).`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  const comments = Array.isArray(data.fields?.comment?.comments) ? data.fields.comment.comments : [];
  const lastComment = comments[comments.length - 1];

  // Full, untruncated text: used to find locker codes / UUIDs for the Hydra lookup
  const fullDescription = jiraPlainText(data.fields?.description);
  const fullComments = comments.map((c) => jiraPlainText(c.body)).join(" ");

  return {
    key: data.key,
    summary: data.fields?.summary || "No summary",
    description: extractJiraDescription(data.fields?.description),
    status: data.fields?.status?.name || "Unknown",
    assignee: data.fields?.assignee?.displayName || "Unassigned",
    reporter: data.fields?.reporter?.displayName || "—",
    priority: data.fields?.priority?.name || "None",
    created: data.fields?.created ? new Date(data.fields.created).toLocaleString() : "—",
    lastComment: lastComment
      ? `${lastComment.author?.displayName || "Someone"}: ${truncateText(jiraPlainText(lastComment.body), 220)}`
      : "",
    contextText: `${data.key} ${data.fields?.summary || ""} ${fullDescription} ${fullComments}`,
    url: `${config.jiraUrl}/browse/${encodeURIComponent(data.key)}`
  };
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return { message: String(raw || "").slice(0, 140) };
  }
}

async function findMatchingHydraTab(hydraUrl) {
  if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) return null;

  // Only accept tabs that are really Hydra: the API host, the Hydra web host, or a "hydra*" host.
  // (A loose "*.ridebox.ph" match used to pick up unrelated tabs such as Grafana.)
  const exactHosts = new Set();
  const addHost = (value) => {
    try {
      exactHosts.add(new URL(value).hostname.toLowerCase());
    } catch {
      // ignore invalid URLs
    }
  };

  addHost(hydraUrl);
  addHost(config.hydraWebUrl);
  try {
    const apiHost = new URL(hydraUrl).hostname.toLowerCase();
    if (/^api\./.test(apiHost)) exactHosts.add(`hydra1a.${apiHost.replace(/^api\./, "")}`);
  } catch {
    // ignore
  }

  const suffix = DEFAULTS.hydraFallbackHost.toLowerCase();
  const tabs = await chrome.tabs.query({});
  const candidates = tabs.filter((t) => {
    if (!t.id || !t.url) return false;
    try {
      const host = new URL(t.url).hostname.toLowerCase();
      if (/grafana/.test(host)) return false;
      return exactHosts.has(host) || (/^hydra/.test(host) && host.endsWith(`.${suffix}`));
    } catch {
      return false;
    }
  });

  // Prefer the tab you're looking at, then any other Hydra tab
  return candidates.find((t) => t.active) || candidates[0] || null;
}

async function runInHydraTab(tabId, baseUrl, fallbackToken, lockerCode, cachedUuid) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [baseUrl, fallbackToken, lockerCode, cachedUuid],
    func: async (apiBase, tokenFromConfig, code, knownUuid) => {
      function findTokenInStorage() {
        const direct = String(tokenFromConfig || "")
          .replace(/^Bearer\s+/i, "")
          .replace(/\s+/g, "")
          .trim();
        if (direct) return direct;

        const jwtRegex = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
        for (const store of [window.localStorage, window.sessionStorage]) {
          try {
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              const v = store.getItem(k) || "";
              const m = v.match(jwtRegex);
              if (m) return m[0];
            }
          } catch {
            // ignore storage errors
          }
        }
        return "";
      }

      const token = findTokenInStorage();
      const headers = {
        Accept: "application/json, text/plain, */*"
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      async function safeGet(url) {
        const r = await fetch(url, { headers, credentials: "include" });
        const raw = await r.text();
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          json = { message: raw.slice(0, 140) };
        }
        return { ok: r.ok, status: r.status, json };
      }

      let resolvedUuid = knownUuid || "";
      let searchForbiddenReason = "";

      if (!resolvedUuid && code) {
        const urls = [
          `${apiBase}/locker/?page=1&limit=20&s=${encodeURIComponent(code)}`,
          `${apiBase}/locker?page=1&limit=20&s=${encodeURIComponent(code)}`
        ];
        for (const u of urls) {
          const sRes = await safeGet(u);
          if (sRes.status === 403) {
            searchForbiddenReason = sRes.json?.message || sRes.json?.code || "HTTP 403 on /locker/";
            continue;
          }
          if (sRes.ok && sRes.json) {
            const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            const target = String(code).toUpperCase();
            const seen = new Set();
            const walk = (node) => {
              if (!node || typeof node !== "object" || seen.has(node)) return "";
              seen.add(node);
              const codeMatches = [node.lockerNumber, node.name, node.code, node.serialNumber]
                .some((v) => typeof v === "string" && v.trim().toUpperCase() === target);
              if (codeMatches) {
                for (const key of ["id", "_id", "lockerId", "uuid"]) {
                  if (typeof node[key] === "string" && uuidRx.test(node[key].trim())) {
                    return node[key].trim();
                  }
                }
              }
              const values = Array.isArray(node) ? node : Object.values(node);
              for (const child of values) {
                const hit = walk(child);
                if (hit) return hit;
              }
              return "";
            };
            resolvedUuid = walk(sRes.json);
            if (resolvedUuid) break;
          }
        }
      }

      if (!resolvedUuid) {
        return {
          mode: "tab",
          uuid: "",
          forbiddenReason: searchForbiddenReason || "Locker UUID not resolved in tab"
        };
      }

      const enc = encodeURIComponent(resolvedUuid);
      const [locker, readiness, swaps] = await Promise.all([
        safeGet(`${apiBase}/locker/${enc}`),
        safeGet(`${apiBase}/locker/${enc}/swap-readiness`),
        safeGet(`${apiBase}/swap/?page=1&lockerId=${enc}`)
      ]);

      return {
        mode: "tab",
        uuid: resolvedUuid,
        locker,
        readiness,
        swaps
      };
    }
  });

  return results?.[0]?.result || null;
}

async function resolveLockerUuidDirect(input, headers, jiraContextText = "") {
  const lockerCode = extractLockerCode(input) || extractLockerCode(jiraContextText);
  const directUuid = extractUuid(input) || extractUuid(jiraContextText);
  if (directUuid) {
    if (lockerCode) await rememberLockerUuid(lockerCode, directUuid);
    return { uuid: directUuid, lockerCode: lockerCode || directUuid, forbiddenReason: "" };
  }

  if (!lockerCode) {
    throw new Error(`No locker code (9M----) or UUID found for "${input}".`);
  }

  if (lockerUuidCache[lockerCode]) {
    return { uuid: lockerUuidCache[lockerCode], lockerCode, forbiddenReason: "" };
  }

  const candidateUrls = [
    `${config.hydraUrl}/locker/?page=1&limit=20&s=${encodeURIComponent(lockerCode)}`,
    `${config.hydraUrl}/locker?page=1&limit=20&s=${encodeURIComponent(lockerCode)}`
  ];

  let forbiddenReason = "";
  let lastStatus = 0;

  for (const url of candidateUrls) {
    const searchRes = await fetchWithTimeout(url, { headers }, "Hydra search");
    lastStatus = searchRes.status;
    const body = parseJsonSafe(await searchRes.text());

    if (searchRes.status === 403) {
      forbiddenReason = body?.message || body?.code || "HTTP 403 on /locker/ search";
      continue;
    }

    if (!searchRes.ok) continue;

    const resolvedUuid = findLockerUuidInPayload(body, lockerCode);
    if (resolvedUuid) {
      await rememberLockerUuid(lockerCode, resolvedUuid);
      return { uuid: resolvedUuid, lockerCode, forbiddenReason: "" };
    }
  }

  if (forbiddenReason) {
    return { uuid: "", lockerCode, forbiddenReason };
  }

  throw new Error(`Locker ${lockerCode} not found in Hydra search (HTTP ${lastStatus || 404}).`);
}

async function buildHydraCardViewModel({
  requestedCode,
  lockerUuid,
  lockerRes,
  readinessRes,
  swapsRes,
  sourceLabel,
  tabWebOrigin = ""
}) {
  const all403 =
    lockerRes?.status === 403 && readinessRes?.status === 403 && swapsRes?.status === 403;
  if (all403) {
    const reason =
      lockerRes?.json?.message ||
      readinessRes?.json?.message ||
      swapsRes?.json?.message ||
      "Forbidden";
    throw new Error(`Hydra 403 (${reason}) for ${requestedCode} [${sourceLabel}]`);
  }

  const locker =
    lockerRes?.ok && lockerRes.json && typeof lockerRes.json === "object" ? lockerRes.json : {};
  const readiness =
    readinessRes?.ok && readinessRes.json && typeof readinessRes.json === "object"
      ? readinessRes.json
      : null;

  const returnedCode = String(locker.lockerNumber || locker.name || "").trim().toUpperCase();
  const expectedCode = String(requestedCode || "").trim().toUpperCase();

  if (
    expectedCode &&
    /^9M[A-Z0-9]+$/i.test(expectedCode) &&
    returnedCode &&
    returnedCode !== expectedCode
  ) {
    await forgetLockerUuid(expectedCode);
    throw new Error(
      `UUID ${lockerUuid} returned locker ${returnedCode}, expected ${expectedCode} (stale cache cleared)`
    );
  }

  let latestSwapText = "No recent swaps";
  if (swapsRes?.ok && swapsRes.json && Array.isArray(swapsRes.json.docs)) {
    const docs = swapsRes.json.docs;
    if (docs.length > 0) {
      const latest = docs[0];
      latestSwapText = `${latest.referenceId || latest.id} (${docs.length} total)`;
    }
  }

  if (!readiness && !lockerRes?.ok && readinessRes?.status === 404) {
    throw new Error(`Locker ${expectedCode} (${lockerUuid}) not found in Hydra.`);
  }

  const slots = normalizeSlotRows(readiness, locker);
  const socSummary = buildSocSummary(slots, readiness, locker);
  const canSwap = readiness ? Boolean(readiness.canSwap) : false;
  const blockers = Array.isArray(readiness?.blockedBy) ? readiness.blockedBy.length : 0;
  const isBlocked = readiness ? !canSwap || blockers > 0 : false;
  const activeSwaps = Array.isArray(readiness?.activeSwaps) ? readiness.activeSwaps.length : 0;

  let statusLabel = readiness ? (canSwap ? "CAN SWAP" : "BLOCKED") : "ONLINE";
  if (readiness && !canSwap && blockers > 0) statusLabel = `BLOCKED (${blockers})`;

  const resolvedCode = returnedCode || expectedCode || lockerUuid;
  if (resolvedCode && lockerUuid) {
    await rememberLockerUuid(resolvedCode, lockerUuid);
  }

  const lockerType = readiness?.lockerType || locker.lockerType || "—";
  const mapperId = locker.mapperID || locker.mapperId || "—";
  const updatedRaw = readiness?.evaluatedAt || locker.updatedAt || "";
  const lockerUrl = buildHydraLockerUrl(lockerUuid, resolvedCode, tabWebOrigin);

  const swappableCount =
    typeof readiness?.swappableCount === "number"
      ? readiness.swappableCount
      : slots.filter((s) => s.hasBattery && s.swapLabel === "SWAP").length;
  const totalSlotCount = slots.length || locker.slotCount || 0;
  const occupiedCount = slots.filter((s) => s.hasBattery).length;
  const occupancyText =
    readiness?.occupancy ||
    locker.occupancy ||
    (totalSlotCount > 0 ? `${occupiedCount}/${totalSlotCount}` : "—");

  const minSocVal = readiness?.minSwapSoc ?? locker.minSwapSoc ?? locker.swapSoc;
  const minSocText =
    typeof minSocVal === "number" ? `≥ ${minSocVal}%` : minSocVal ? String(minSocVal) : "—";

  const loadVal = locker.loadKw ?? locker.powerKw ?? locker.load ?? null;
  const loadText =
    typeof loadVal === "number" ? `${loadVal} kW` : loadVal ? String(loadVal) : "—";

  const rawFaults = Array.isArray(locker.faults)
    ? locker.faults.length
      ? locker.faults.join(", ")
      : "None"
    : locker.faults || "None";
  const hasFaults = String(rawFaults).toLowerCase() !== "none" && String(rawFaults).trim() !== "";

  const rssiVal = locker.rssi ?? locker.signalStrength ?? locker.telemetry?.rssi;
  const rssiText = rssiVal !== undefined && rssiVal !== null && rssiVal !== "" ? `${rssiVal} dBm` : "—";

  const simRaw = locker.sim || locker.simCarrier || locker.carrier || locker.network;
  const simText = simRaw
    ? typeof simRaw === "object"
      ? simRaw.name || simRaw.carrier || "—"
      : String(simRaw)
    : "—";

  const enabledFlag = locker.enabled ?? locker.isEnabled;
  const enabledText =
    enabledFlag === false ? "DISABLED" : enabledFlag === true ? "ENABLED" : statusLabel;

  const bannerMessage = readiness
    ? canSwap
      ? "Nominal — swaps available"
      : `Blocked — ${formatBlockersSummary(readiness)}`
    : "Live locker status";

  return {
    state: statusLabel,
    lockerCode: resolvedCode,
    lockerUrl,
    lockerType,
    mapperId,
    enabledText,
    bannerMessage,
    isBlocked,
    canSwap,
    swapAvailableText: readiness ? (canSwap ? "Yes" : "No") : "—",
    swappableText: String(swappableCount),
    occupancyText,
    minSocText,
    loadText,
    faultsText: String(rawFaults),
    hasFaults,
    onlineText: locker.online === false ? "OFFLINE" : "ONLINE",
    rssiText,
    simText,
    slots,
    socSummary,
    activeSwaps,
    blockersText: formatBlockersSummary(readiness),
    latestSwapText,
    lastUpdated: `${updatedRaw ? new Date(updatedRaw).toLocaleString() : "—"} • via ${sourceLabel}`
  };
}

async function fetchHydra(caseId, jiraContextText = "") {
  if (config.mockMode) {
    const slots = [
      {
        slotNum: 1,
        swapLabel: "SWAP",
        batteryLabel: "BAT-01",
        lText: "99%",
        bText: "100%",
        socText: "99%",
        socPct: 99,
        hasBattery: true,
        slotState: "Ready"
      },
      {
        slotNum: 2,
        swapLabel: "SWAP",
        batteryLabel: "BAT-02",
        lText: "64%",
        bText: "65%",
        socText: "64%",
        socPct: 64,
        hasBattery: true,
        slotState: "To charge"
      },
      {
        slotNum: 3,
        swapLabel: "SWAP",
        batteryLabel: "BAT-03",
        lText: "64%",
        bText: "65%",
        socText: "64%",
        socPct: 64,
        hasBattery: true,
        slotState: "To charge"
      },
      {
        slotNum: 4,
        swapLabel: "EMPTY",
        batteryLabel: "—",
        lText: "—",
        bText: "—",
        socText: "—",
        socPct: 0,
        hasBattery: false,
        slotState: "Empty"
      },
      {
        slotNum: 5,
        swapLabel: "SWAP",
        batteryLabel: "BAT-05",
        lText: "98%",
        bText: "99%",
        socText: "98%",
        socPct: 98,
        hasBattery: true,
        slotState: "Ready"
      }
    ];
    return {
      state: "CAN SWAP",
      lockerCode: "9M0040",
      lockerUrl: buildHydraLockerUrl(KNOWN_LOCKER_UUIDS["9M0040"], "9M0040"),
      lockerType: "bss",
      mapperId: "yunku-locker-v1.2",
      enabledText: "ENABLED",
      bannerMessage: "Nominal — swaps available",
      isBlocked: false,
      canSwap: true,
      swapAvailableText: "Yes",
      swappableText: "4",
      occupancyText: "4/5",
      minSocText: "≥ 70%",
      loadText: "0.17 kW",
      faultsText: "None",
      hasFaults: false,
      onlineText: "ONLINE",
      rssiText: "-75 dBm",
      simText: "Smart",
      slots,
      socSummary: buildSocSummary(slots, null, null),
      activeSwaps: 0,
      blockersText: "None",
      latestSwapText: "NRD-S-070404 (7 total)",
      lastUpdated: "2026-12-07 10:42 • via mock"
    };
  }
  if (!config.hydraUrl) throw new Error("Hydra URL not set.");

  const lockerCode = extractLockerCode(caseId) || extractLockerCode(jiraContextText);
  const explicitUuid = extractUuid(caseId) || extractUuid(jiraContextText);
  const cachedUuid = explicitUuid || (lockerCode ? lockerUuidCache[lockerCode] || "" : "");

  let tabWebOrigin = "";
  const hydraTab = await findMatchingHydraTab(config.hydraUrl);
  if (hydraTab?.url) {
    try {
      tabWebOrigin = new URL(hydraTab.url).origin;
    } catch {
      // ignore
    }
  }

  if (hydraTab?.id) {
    try {
      const tabResult = await withTimeout(
        runInHydraTab(hydraTab.id, config.hydraUrl, config.hydraToken, lockerCode, cachedUuid),
        15000,
        "Hydra tab"
      );
      if (tabResult?.uuid) {
        return await buildHydraCardViewModel({
          requestedCode: lockerCode || tabResult.uuid,
          lockerUuid: tabResult.uuid,
          lockerRes: tabResult.locker,
          readinessRes: tabResult.readiness,
          swapsRes: tabResult.swaps,
          sourceLabel: "Hydra Tab",
          tabWebOrigin
        });
      }
    } catch (err) {
      if (String(err?.message || "").includes("expected")) throw err;
      // Fall back to direct side-panel fetch if tab execution is blocked
    }
  }

  const cleanToken = config.hydraToken.replace(/^Bearer\s+/i, "").replace(/\s+/g, "").trim();
  const hydraOrigin = new URL(config.hydraUrl).origin;
  const headers = {
    Accept: "application/json, text/plain, */*",
    Origin: hydraOrigin,
    Referer: `${hydraOrigin}/`
  };
  if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;

  const { uuid: lockerUuid, forbiddenReason } = await resolveLockerUuidDirect(
    caseId,
    headers,
    jiraContextText
  );

  if (forbiddenReason || !lockerUuid) {
    throw new Error(forbiddenReason || `No locker UUID available for ${lockerCode || caseId}`);
  }

  const encodedId = encodeURIComponent(lockerUuid);
  const [lockerRaw, readinessRaw, swapsRaw] = await Promise.all([
    fetchWithTimeout(`${config.hydraUrl}/locker/${encodedId}`, { headers }, "Hydra locker"),
    fetchWithTimeout(
      `${config.hydraUrl}/locker/${encodedId}/swap-readiness`,
      { headers },
      "Hydra readiness"
    ),
    fetchWithTimeout(
      `${config.hydraUrl}/swap/?page=1&lockerId=${encodedId}`,
      { headers },
      "Hydra swaps"
    )
  ]);

  const [lockerJson, readinessJson, swapsJson] = await Promise.all([
    parseJsonSafe(await lockerRaw.text()),
    parseJsonSafe(await readinessRaw.text()),
    parseJsonSafe(await swapsRaw.text())
  ]);

  return await buildHydraCardViewModel({
    requestedCode: lockerCode || lockerUuid,
    lockerUuid,
    lockerRes: { ok: lockerRaw.ok, status: lockerRaw.status, json: lockerJson },
    readinessRes: { ok: readinessRaw.ok, status: readinessRaw.status, json: readinessJson },
    swapsRes: { ok: swapsRaw.ok, status: swapsRaw.status, json: swapsJson },
    sourceLabel: "Direct Fetch",
    tabWebOrigin
  });
}

// --- Previous cases for the same locker (Jira history + CSV export) ---
const HISTORY_LIMIT = 50;
let lastHistory = { lockerCode: "", rows: [] };

function buildLockerHistoryJql(caseId, lockerCode) {
  const projectMatch = String(caseId).match(/^([A-Z][A-Z0-9_]*)-\d+$/i);
  const parts = [];
  if (projectMatch) parts.push(`project = "${projectMatch[1].toUpperCase()}"`);
  parts.push(`text ~ "\\"${lockerCode}\\""`);
  if (projectMatch) parts.push(`key != "${String(caseId).toUpperCase()}"`);
  return `${parts.join(" AND ")} ORDER BY created DESC`;
}

async function fetchLockerHistory(caseId, lockerCode) {
  if (config.mockMode) {
    return {
      hasMore: false,
      rows: [
        { key: "PITBOX-801", summary: "Locker 9M0040 Slot 2 - Battery not charging", status: "Done", assignee: "Alex Rivera", created: "2026-11-20T09:15:00.000+0800" },
        { key: "PITBOX-742", summary: "Locker 9M0040 Offline", status: "Done", assignee: "Unassigned", created: "2026-10-02T14:40:00.000+0800" }
      ]
    };
  }
  const data = await jiraSearch(
    buildLockerHistoryJql(caseId, lockerCode),
    "summary,status,assignee,created,issuetype,labels",
    HISTORY_LIMIT,
    "Jira history"
  );
  const issues = Array.isArray(data.issues) ? data.issues : [];
  return {
    hasMore: data.isLast === false || (typeof data.total === "number" && data.total > issues.length),
    rows: issues
      .filter((i) => !isRcaIssue(i))
      .map((i) => ({
        key: i.key,
        summary: i.fields?.summary || "",
        status: i.fields?.status?.name || "",
        assignee: i.fields?.assignee?.displayName || "Unassigned",
        created: i.fields?.created || ""
      }))
  };
}

function formatShortDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function exportHistoryCsv() {
  const { lockerCode, rows } = lastHistory;
  if (!rows.length) return;
  const header = ["Case", "Summary", "Status", "Assignee", "Created", "Link"];
  const lines = [
    header,
    ...rows.map((r) => [
      r.key,
      r.summary,
      r.status,
      r.assignee,
      r.created ? new Date(r.created).toISOString() : "",
      config.mockMode ? "" : `${config.jiraUrl}/browse/${encodeURIComponent(r.key)}`
    ])
  ].map((line) => line.map(csvCell).join(","));

  // BOM so Excel opens it with the right characters
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `locker-${lockerCode}-previous-cases.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function renderLockerHistory({ lockerCode, rows, hasMore }) {
  lastHistory = { lockerCode, rows };
  const count = `${rows.length}${hasMore ? "+" : ""}`;

  if (!rows.length) {
    setCardState(
      "history",
      "NONE",
      "neutral",
      `<p class="muted">No earlier Jira cases found for ${escapeHtml(lockerCode)}.</p>`,
      lockerCode
    );
    return;
  }

  const rowsHtml = rows
    .map(
      (r) => `<button type="button" class="case-row history-row" data-case="${escapeHtml(r.key)}" title="${escapeHtml(r.summary)}">
        <span class="case-key">${escapeHtml(r.key)}</span>
        <span class="case-main">
          <span class="case-summary">${escapeHtml(truncateText(r.summary, 120))}</span>
          <span class="case-assignee${r.assignee === "Unassigned" ? " unassigned" : ""}">👤 ${escapeHtml(r.assignee)} • <span class="history-date">${escapeHtml(formatShortDate(r.created))}</span></span>
        </span>
        <span class="case-status">${escapeHtml(r.status)}</span>
      </button>`
    )
    .join("");

  setCardState(
    "history",
    count,
    "warn",
    `<div class="history-toolbar">
       <p class="muted">${hasMore ? `Showing the latest ${rows.length}.` : "Earlier cases, newest first."} Click one to open it.</p>
       <button type="button" id="export-history" class="export-btn">Export CSV</button>
     </div>
     <div class="case-list">${rowsHtml}</div>`,
    lockerCode
  );

  document.getElementById("export-history")?.addEventListener("click", exportHistoryCsv);
  document.querySelectorAll("#body-history .case-row").forEach((btn) => {
    btn.addEventListener("click", () => {
      caseInput.value = btn.dataset.case || "";
      if (caseInput.value) searchForm.requestSubmit();
    });
  });
}

async function loadLockerHistory(caseId, jiraContextText) {
  const lockerCode =
    extractLockerCode(`${caseId} ${jiraContextText}`) || (config.mockMode ? "9M0040" : "");
  if (!lockerCode) {
    lastHistory = { lockerCode: "", rows: [] };
    setCardState(
      "history",
      "N/A",
      "neutral",
      `<p class="muted">No locker code (9M----) found in this ticket, so there is no history to show.</p>`
    );
    return;
  }
  try {
    const result = await withTimeout(fetchLockerHistory(caseId, lockerCode), 15000, "Jira history");
    renderLockerHistory({ lockerCode, ...result });
  } catch (err) {
    setCardState(
      "history",
      "ERROR",
      "danger",
      `<p class="error">${escapeHtml(err?.message || String(err))}</p>`,
      lockerCode
    );
  }
}

// --- Search Handler ---
searchForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const caseId = caseInput.value.trim().replace(/\s+/g, "");
  if (!caseId) return;
  caseInput.value = caseId;
  renderIncomingCasesQueue(); // refresh the highlighted row

  ["jira", "history", "hydra"].forEach((p) =>
    setCardState(p, "LOADING", "neutral", `<p class="muted">Fetching ${escapeHtml(caseId)}...</p>`)
  );

  // Jira is the source of truth: every case starts there, and its text tells Hydra which locker to look up
  const [jiraRes] = await Promise.allSettled([withTimeout(fetchJira(caseId), 15000, "Jira")]);

  // Show the Jira card straight away; Hydra can keep loading
  if (jiraRes.status === "fulfilled") {
    const d = jiraRes.value;
    setCardState(
      "jira",
      d.status,
      "warn",
      `<p><strong>${escapeHtml(d.key)}:</strong> ${escapeHtml(d.summary)}</p>
       <p style="margin-top:6px;">${escapeHtml(d.description)}</p>
       ${d.lastComment ? `<p style="margin-top:6px;"><strong>Latest comment</strong> — ${escapeHtml(d.lastComment)}</p>` : ""}
       <p class="muted" style="margin-top:6px;">
         Assignee: ${escapeHtml(d.assignee)} &nbsp;•&nbsp; Reporter: ${escapeHtml(d.reporter)}
         &nbsp;•&nbsp; Priority: ${escapeHtml(d.priority)}
       </p>
       <p class="muted" style="margin-top:2px;">
         Created: ${escapeHtml(d.created)}
         &nbsp;•&nbsp; <a href="${escapeHtml(d.url)}" target="_blank" style="color:var(--accent);text-decoration:none;">Open ↗</a>
       </p>`
    );
  } else {
    setCardState("jira", "ERROR", "danger", `<p class="error">${escapeHtml(jiraRes.reason.message)}</p>`);
  }

  const jiraContextText = jiraRes.status === "fulfilled" ? jiraRes.value.contextText || "" : "";

  // Earlier cases for the same locker load alongside Hydra (they don't block each other)
  loadLockerHistory(caseId, jiraContextText);

  const [hydraRes] = await Promise.allSettled([
    withTimeout(fetchHydra(caseId, jiraContextText), 40000, "Hydra")
  ]);

  if (hydraRes.status === "fulfilled") {
    const d = hydraRes.value;
    setCardState("hydra", d.state, "purple", renderHydraVisualHtml(d), d.lockerCode);
  } else {
    setCardState("hydra", "ERROR", "danger", `<p class="error">${escapeHtml(hydraRes.reason.message)}</p>`);
  }
});

loadSettings();