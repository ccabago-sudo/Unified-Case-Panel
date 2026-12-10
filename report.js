// Weekly case report: which issues were reported, which lockers (and slots) had the most
// cases, and which lockers need the most attention.
// Uses helpers from sidepanel.js (config, jiraAuthHeader, fetchWithTimeout, extractLockerCode,
// isRcaIssue, escapeHtml, csvCell, caseInput, searchForm, showView).

const REPORT_DAY_MS = 24 * 60 * 60 * 1000;
const REPORT_FIELDS = "summary,status,assignee,created,issuetype,labels,resolutiondate,reporter";

// Scoring used to rank "needs attention" (shown to the user too, so it stays transparent)
const REPORT_SCORE = {
  perCase: 2, // each case in the period
  perOpenCase: 3, // each case that is still not Done
  recurring: 3, // the locker also had cases in the previous period
  perRepeatSlot: 2, // each slot that failed 2+ times in the period
  highAt: 12,
  mediumAt: 6
};

let currentReport = null;

const reportPeriodSelect = document.getElementById("report-period");
const reportGenerateBtn = document.getElementById("report-generate");
const reportCopyBtn = document.getElementById("report-copy");
const reportExportBtn = document.getElementById("report-export");
const reportExportCasesBtn = document.getElementById("report-export-cases");
const reportOutput = document.getElementById("report-output");

// ---------- Jira: fetch every case in a date range (with paging) ----------
function reportProjectKey() {
  const m = String(config.jiraJql || DEFAULTS.jiraJql).match(
    /project\s*(?:=|in\s*\()\s*"?([A-Za-z][A-Za-z0-9_]*)"?/i
  );
  return m ? m[1].toUpperCase() : "PITBOX";
}

async function jiraSearchAll(jql, fields, { pageSize = 100, maxPages = 6, label = "Jira report" } = {}) {
  const opts = { headers: { Authorization: jiraAuthHeader(), Accept: "application/json" } };
  const base = `jql=${encodeURIComponent(jql)}&maxResults=${pageSize}&fields=${encodeURIComponent(fields)}`;
  const issues = [];
  let nextToken = "";
  let legacy = false;

  for (let page = 0; page < maxPages; page++) {
    let res;
    if (!legacy) {
      const tokenParam = nextToken ? `&nextPageToken=${encodeURIComponent(nextToken)}` : "";
      res = await fetchWithTimeout(`${config.jiraUrl}/rest/api/3/search/jql?${base}${tokenParam}`, opts, label, 20000);
      if (page === 0 && (res.status === 404 || res.status === 410)) legacy = true;
    }
    if (legacy) {
      res = await fetchWithTimeout(
        `${config.jiraUrl}/rest/api/3/search?${base}&startAt=${issues.length}`,
        opts,
        label,
        20000
      );
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} (check Jira URL, token and project)`);

    const data = await res.json();
    const batch = Array.isArray(data.issues) ? data.issues : [];
    issues.push(...batch);

    if (legacy) {
      if (batch.length === 0 || issues.length >= (data.total ?? 0)) return { issues, truncated: false };
    } else {
      if (data.isLast !== false || !data.nextPageToken) return { issues, truncated: false };
      nextToken = data.nextPageToken;
    }
  }
  return { issues, truncated: true };
}

// ---------- Turning tickets into locker / slot / problem ----------
function parseReportIssue(issue) {
  const f = issue.fields || {};
  const summary = String(f.summary || "");
  const locker = extractLockerCode(summary);
  const slotMatch = summary.match(/\bslot\s*#?\s*(\d+)\b/i);

  const problem = summary
    .replace(/\[[^\]]*\]\s*:?/g, " ")
    .replace(/\blocker\s+9M[A-Z0-9]+\b/gi, " ")
    .replace(/\b9M[A-Z0-9]+\b/gi, " ")
    .replace(/\bslot\s*#?\s*\d+\b/gi, " ")
    .replace(/^[\s\-–—:,]+|[\s\-–—:,]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  return {
    key: issue.key,
    summary,
    locker,
    slot: slotMatch ? Number(slotMatch[1]) : null,
    problem: problem || "Other",
    status: f.status?.name || "",
    done: f.status?.statusCategory?.key === "done",
    assignee: f.assignee?.displayName || "Unassigned",
    created: new Date(f.created || 0),
    resolved: f.resolutiondate ? new Date(f.resolutiondate) : null,
    reporter: f.reporter?.displayName || ""
  };
}

// "Cannot read the battery" and "Cannot read the battery inside" are the same kind of issue
function assignIssueGroups(items) {
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim() || "other";
  const firstText = new Map();
  for (const it of items) {
    const n = norm(it.problem);
    if (!firstText.has(n)) firstText.set(n, it.problem);
  }
  const roots = [];
  const rootOf = new Map();
  for (const n of [...firstText.keys()].sort((a, b) => a.length - b.length)) {
    const root = roots.find((r) => n === r || n.startsWith(r + " "));
    if (root) rootOf.set(n, root);
    else {
      roots.push(n);
      rootOf.set(n, n);
    }
  }
  for (const it of items) it.issue = firstText.get(rootOf.get(norm(it.problem))) || it.problem;
}

// ---------- Day-by-day grouping ----------
function localDayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function periodLabel(days) {
  return days === 1 ? "24 hours" : `${days} days`;
}

// One entry per calendar day in the period (including quiet days), newest first
function buildDaily(current, start, now) {
  const days = new Map();
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let d = new Date(cursor); d <= new Date(now); d.setDate(d.getDate() + 1)) {
    days.set(localDayKey(d), { date: new Date(d), cases: [] });
  }
  for (const it of current) {
    const key = localDayKey(it.created);
    if (!days.has(key)) {
      days.set(key, {
        date: new Date(it.created.getFullYear(), it.created.getMonth(), it.created.getDate()),
        cases: []
      });
    }
    days.get(key).cases.push(it);
  }
  return [...days.values()]
    .map((d) => {
      d.cases.sort((a, b) => b.created - a.created);
      const lockerCounts = new Map();
      for (const c of d.cases) {
        if (c.locker) lockerCounts.set(c.locker, (lockerCounts.get(c.locker) || 0) + 1);
      }
      d.lockers = [...lockerCounts.entries()].sort((a, b) => b[1] - a[1]);
      d.openCount = d.cases.filter((c) => !c.done).length;

      // For each locker that day: what kept happening, and on which slot
      const byLocker = new Map();
      for (const c of d.cases) {
        if (!c.locker) continue;
        if (!byLocker.has(c.locker)) byLocker.set(c.locker, { code: c.locker, count: 0, issues: new Map(), slots: new Map(), cases: [] });
        const L = byLocker.get(c.locker);
        L.count++;
        L.cases.push(c);
        L.issues.set(c.issue, (L.issues.get(c.issue) || 0) + 1);
        if (c.slot !== null) L.slots.set(c.slot, (L.slots.get(c.slot) || 0) + 1);
      }
      d.lockerDetails = [...byLocker.values()]
        .map((L) => {
          const issues = [...L.issues.entries()].sort((a, b) => b[1] - a[1]);
          const slots = [...L.slots.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
          return {
            code: L.code,
            count: L.count,
            topIssue: issues[0][0],
            topIssueCount: issues[0][1],
            otherIssues: issues.slice(1),
            cases: L.cases,
            slots,
            repeat: L.count >= 2
          };
        })
        .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

      const dayIssues = new Map();
      for (const c of d.cases) dayIssues.set(c.issue, (dayIssues.get(c.issue) || 0) + 1);
      const topDayIssue = [...dayIssues.entries()].sort((a, b) => b[1] - a[1])[0];
      d.topIssue = topDayIssue ? { name: topDayIssue[0], count: topDayIssue[1] } : null;
      d.repeatLockers = d.lockerDetails.filter((l) => l.repeat);
      return d;
    })
    .sort((a, b) => b.date - a.date);
}

function fmtDay(d) {
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function fmtTime(d) {
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// ---------- Per-locker insights ----------
function medianOf(nums) {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function fmtDuration(ms) {
  const min = ms / 60000;
  if (min < 1) return "under a minute";
  if (min < 90) return `${Math.round(min)} min`;
  const hours = min / 60;
  if (hours < 48) return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`;
  const days = hours / 24;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)} days`;
}

function fmtHour(h) {
  const hh = ((h % 24) + 24) % 24;
  const suffix = hh >= 12 ? "PM" : "AM";
  return `${hh % 12 === 0 ? 12 : hh % 12} ${suffix}`;
}

// Rough family of a problem, used only to word the suggestion
function issueFamily(name) {
  const n = String(name).toLowerCase();
  if (/offline|disconnect|no signal|not responding|heartbeat|connectivity|network/.test(n)) return "connectivity";
  if (/not charging|charging|overheat|temperature|charger/.test(n)) return "charging";
  if (/cannot read|can't read|unable to read|not detected|no battery|battery inside|door|jam|stuck|latch|lock/.test(n)) return "hardware";
  return "other";
}

function buildLockerInsights(L, prevItems, days, now) {
  const items = L.cases;
  const n = items.length;
  const tags = [];
  const bullets = [];
  let focus = "";

  // Trend
  const prev = prevItems.length;
  if (prev === 0 && n >= 2) {
    bullets.push(`New this period: ${n} cases, none in the period before.`);
    tags.push("New");
  } else if (prev > 0) {
    const diff = n - prev;
    bullets.push(
      diff === 0
        ? `Same as the previous period (${prev} case${prev === 1 ? "" : "s"}).`
        : `${diff > 0 ? "Up" : "Down"} ${Math.abs(diff)} from the previous period (${prev} → ${n}).`
    );
    if (prev >= 2 && n >= 2) tags.push("Ongoing");
  }

  // Dominant problem
  const [topIssue, topIssueCount] = L.issues[0] || ["", 0];
  const share = n ? topIssueCount / n : 0;
  const family = issueFamily(topIssue);
  if (n >= 2 && share >= 0.6) {
    bullets.push(`Mostly “${topIssue}” (${topIssueCount} of ${n} cases).`);
    if (family === "connectivity") {
      focus = "Looks like a locker-level connectivity or power problem. Check the network/SIM signal, router and power supply.";
    } else if (family === "charging") {
      focus = "Charging-related. Check the charger or power supply for the affected slot(s).";
    } else if (family === "hardware") {
      focus = "Reader or slot hardware pattern. Check the slot's battery reader, connector and door latch.";
    }
  } else if (n >= 3 && L.issues.length >= 3) {
    bullets.push(`Mixed problems (${L.issues.slice(0, 3).map(([name]) => name).join(", ")}) with no single failure mode.`);
  }

  // Slots
  const slotTotal = L.slots.reduce((sum, [, c]) => sum + c, 0);
  if (slotTotal >= 2) {
    const [topSlot, topSlotCount] = L.slots[0];
    if (topSlotCount >= 2 && topSlotCount / slotTotal >= 0.6) {
      bullets.push(`Slot ${topSlot} caused ${topSlotCount} of ${slotTotal} slot-specific cases.`);
      tags.push("Slot-specific");
      focus = `Inspect slot ${topSlot} first (reader, connector, charging channel). It points to that slot rather than the whole locker.`;
    } else if (L.slots.length >= 3) {
      bullets.push(`Cases are spread across ${L.slots.length} slots, which points to a locker-level cause rather than one bad slot.`);
    }
  }

  // Timing
  const times = items.map((c) => c.created.getTime()).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  const medianGap = medianOf(gaps);
  if (n >= 3 && medianGap < 3 * 3600000) {
    bullets.push(`Cases arrive in bursts, with a median of ${fmtDuration(medianGap)} between them. They may be the same incident repeating.`);
    tags.push("Flapping");
  }
  const activeDays = new Set(items.map((c) => localDayKey(c.created))).size;
  if (n >= 3 && activeDays >= 3 && activeDays / Math.min(days, 7) >= 0.5) {
    bullets.push(`Cases on ${activeDays} different days, so the problem is persistent rather than a single event.`);
    tags.push("Persistent");
  }
  if (n >= 4) {
    const buckets = new Array(6).fill(0);
    items.forEach((c) => buckets[Math.floor(c.created.getHours() / 4)]++);
    const best = buckets.indexOf(Math.max(...buckets));
    if (buckets[best] / n >= 0.6) {
      bullets.push(`Most cases (${buckets[best]} of ${n}) happen between ${fmtHour(best * 4)} and ${fmtHour(best * 4 + 4)}.`);
    }
  }

  // Resolution
  const durations = items.filter((c) => c.done && c.resolved && c.resolved >= c.created).map((c) => c.resolved - c.created);
  if (durations.length >= 2) {
    const med = medianOf(durations);
    bullets.push(`Resolved cases took a median of ${fmtDuration(med)}.`);
    if (med < 30 * 60000 && n >= 3) {
      bullets.push("Alerts clear on their own quickly, which is typical of intermittent connectivity or power rather than a hard fault.");
      tags.push("Self-clearing");
    }
  }
  const doneItems = items.filter((c) => c.done);
  const doneUnassigned = doneItems.filter((c) => c.assignee === "Unassigned").length;
  if (doneItems.length >= 2 && doneUnassigned / doneItems.length >= 0.5) {
    bullets.push(`${doneUnassigned} of ${doneItems.length} resolved cases never had an assignee, so they cleared without manual action.`);
  }
  const open = items.filter((c) => !c.done);
  if (open.length) {
    const oldest = Math.min(...open.map((c) => c.created.getTime()));
    bullets.push(`${open.length} still open, the oldest for ${fmtDuration(now - oldest)}.`);
  }

  if (n === 1) tags.push("Isolated");
  if (!focus && n >= 3) focus = "Worth a field check if this continues next period.";

  return { tags: [...new Set(tags)].slice(0, 3), bullets, focus };
}

// ---------- Insights for one locker on one day ----------
function buildDayLockerInsights(dayCases, periodCases, now) {
  const n = dayCases.length;
  const asc = [...dayCases].sort((a, b) => a.created - b.created);
  const tags = [];
  const bullets = [];
  let focus = "";

  // What happened
  const issueCounts = new Map();
  for (const c of dayCases) issueCounts.set(c.issue, (issueCounts.get(c.issue) || 0) + 1);
  const issues = [...issueCounts.entries()].sort((a, b) => b[1] - a[1]);
  const [topIssue, topCount] = issues[0] || ["", 0];
  const family = issueFamily(topIssue);
  if (n >= 2 && topCount / n >= 0.6) {
    bullets.push(topCount === n ? `All ${n} cases were “${topIssue}”.` : `Mostly “${topIssue}” (${topCount} of ${n} cases).`);
    if (family === "connectivity") {
      focus = "Looks like a locker-level connectivity or power problem. Check the network/SIM signal, router and power supply.";
    } else if (family === "charging") {
      focus = "Charging-related. Check the charger or power supply for the affected slot(s).";
    } else if (family === "hardware") {
      focus = "Reader or slot hardware pattern. Check the slot's battery reader, connector and door latch.";
    }
  } else if (issues.length >= 3) {
    bullets.push(`Mixed problems (${issues.slice(0, 3).map(([name]) => name).join(", ")}) with no single failure mode.`);
  }

  // Slots
  const slotCounts = new Map();
  for (const c of dayCases) if (c.slot !== null) slotCounts.set(c.slot, (slotCounts.get(c.slot) || 0) + 1);
  const slots = [...slotCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const slotTotal = slots.reduce((sum, [, c]) => sum + c, 0);
  if (slotTotal >= 2) {
    const [topSlot, topSlotCount] = slots[0];
    if (topSlotCount >= 2 && topSlotCount / slotTotal >= 0.6) {
      bullets.push(`Slot ${topSlot} caused ${topSlotCount} of ${slotTotal} slot-specific cases.`);
      tags.push("Slot-specific");
      focus = `Inspect slot ${topSlot} first (reader, connector, charging channel).`;
    } else if (slots.length >= 3) {
      bullets.push(`Cases are spread across ${slots.length} slots, which points to a locker-level cause.`);
    }
  }

  // Timing
  if (n >= 2) {
    const first = asc[0].created;
    const last = asc[n - 1].created;
    const span = last - first;
    if (n >= 3 && span < 6 * 3600000) {
      bullets.push(`${n} cases within ${fmtDuration(span)} (${fmtTime(first)} to ${fmtTime(last)}), which looks like the same incident repeating.`);
      tags.push("Burst");
    } else {
      bullets.push(`First case at ${fmtTime(first)}, last at ${fmtTime(last)}${n >= 3 ? `, roughly one every ${fmtDuration(span / (n - 1))}` : ""}.`);
    }
  } else {
    bullets.push(`Single case at ${fmtTime(asc[0].created)}.`);
  }

  // Resolution
  const durations = dayCases.filter((c) => c.done && c.resolved && c.resolved >= c.created).map((c) => c.resolved - c.created);
  if (durations.length >= 2 || (durations.length === 1 && n === 1)) {
    const med = medianOf(durations);
    bullets.push(`${durations.length > 1 ? "Resolved cases took a median of" : "Resolved after"} ${fmtDuration(med)}.`);
    if (med < 30 * 60000 && n >= 3) {
      bullets.push("Alerts clear on their own quickly, which is typical of intermittent connectivity or power rather than a hard fault.");
      tags.push("Self-clearing");
    }
  }
  const done = dayCases.filter((c) => c.done);
  const doneUnassigned = done.filter((c) => c.assignee === "Unassigned").length;
  if (done.length >= 2 && doneUnassigned / done.length >= 0.5) {
    bullets.push(`${doneUnassigned} of ${done.length} resolved cases never had an assignee, so they cleared without manual action.`);
  }
  const open = dayCases.filter((c) => !c.done);
  if (open.length) {
    const oldest = Math.min(...open.map((c) => c.created.getTime()));
    bullets.push(`${open.length} still open, the oldest for ${fmtDuration(now - oldest)}.`);
  }

  // How this day compares with the rest of the period
  const perDay = new Map();
  for (const c of periodCases) {
    const key = localDayKey(c.created);
    perDay.set(key, (perDay.get(key) || 0) + 1);
  }
  if (perDay.size > 1) {
    const busiest = Math.max(...perDay.values());
    bullets.push(
      n === busiest
        ? `Its busiest day this period (${periodCases.length} cases over ${perDay.size} days in total).`
        : `${periodCases.length} cases over ${perDay.size} days this period.`
    );
  }

  if (!focus && n >= 3) focus = "Worth a field check before the next occurrence.";
  return { tags: [...new Set(tags)].slice(0, 2), bullets, focus };
}

function dayInsightsFor(L, r) {
  if (!L._insights) {
    const periodCases = r.lockers.find((x) => x.locker === L.code)?.cases || L.cases;
    L._insights = buildDayLockerInsights(L.cases, periodCases, r.end.getTime());
  }
  return L._insights;
}

function dayTagsHtml(L, r) {
  return dayInsightsFor(L, r).tags.map((t) => `<span class="pattern-tag">${escapeHtml(t)}</span>`).join(" ");
}

function dayInsightsHtml(L, r) {
  const ins = dayInsightsFor(L, r);
  if (!ins.bullets.length) return "";
  return `<div class="insights day-insights">
    <p class="insights-title">Insights for ${escapeHtml(L.code)} on this day</p>
    <ul>${ins.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>
    ${ins.focus ? `<p class="insight-focus">💡 ${escapeHtml(ins.focus)}</p>` : ""}
  </div>`;
}

// ---------- Building the report ----------
function buildReport(issues, days, now) {
  const periodMs = days * REPORT_DAY_MS;
  const start = new Date(now - periodMs);
  const prevStart = new Date(now - 2 * periodMs);

  const items = issues.filter((i) => !isRcaIssue(i)).map(parseReportIssue);
  assignIssueGroups(items);

  const current = items.filter((i) => i.created >= start);
  const previous = items.filter((i) => i.created >= prevStart && i.created < start);

  const prevByLocker = new Map();
  for (const it of previous) {
    if (it.locker) prevByLocker.set(it.locker, (prevByLocker.get(it.locker) || 0) + 1);
  }

  const prevItemsByLocker = new Map();
  for (const it of previous) {
    if (!it.locker) continue;
    if (!prevItemsByLocker.has(it.locker)) prevItemsByLocker.set(it.locker, []);
    prevItemsByLocker.get(it.locker).push(it);
  }

  const lockerMap = new Map();
  for (const it of current) {
    if (!it.locker) continue;
    if (!lockerMap.has(it.locker)) {
      lockerMap.set(it.locker, { locker: it.locker, cases: [], slots: new Map(), issues: new Map() });
    }
    const L = lockerMap.get(it.locker);
    L.cases.push(it);
    if (it.slot !== null) L.slots.set(it.slot, (L.slots.get(it.slot) || 0) + 1);
    L.issues.set(it.issue, (L.issues.get(it.issue) || 0) + 1);
  }

  const lockers = [...lockerMap.values()].map((L) => {
    const openCount = L.cases.filter((c) => !c.done).length;
    const prevCount = prevByLocker.get(L.locker) || 0;
    const repeatSlots = [...L.slots.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);

    const score =
      L.cases.length * REPORT_SCORE.perCase +
      openCount * REPORT_SCORE.perOpenCase +
      (prevCount > 0 ? REPORT_SCORE.recurring : 0) +
      repeatSlots.length * REPORT_SCORE.perRepeatSlot;
    const priority = score >= REPORT_SCORE.highAt ? "High" : score >= REPORT_SCORE.mediumAt ? "Medium" : "Low";

    const reasons = [`${L.cases.length} case${L.cases.length === 1 ? "" : "s"}`];
    if (openCount) reasons.push(`${openCount} still open`);
    for (const [slot, n] of repeatSlots) reasons.push(`Slot ${slot} failed ${n}×`);
    if (prevCount) reasons.push(`also had ${prevCount} case${prevCount === 1 ? "" : "s"} in the previous period`);

    const entry = {
      locker: L.locker,
      cases: L.cases.sort((a, b) => b.created - a.created),
      count: L.cases.length,
      openCount,
      prevCount,
      slots: [...L.slots.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]),
      issues: [...L.issues.entries()].sort((a, b) => b[1] - a[1]),
      repeatSlots,
      score,
      priority,
      reasons
    };
    entry.insights = buildLockerInsights(entry, prevItemsByLocker.get(L.locker) || [], days, now);
    return entry;
  });
  lockers.sort((a, b) => b.score - a.score || b.count - a.count || a.locker.localeCompare(b.locker));

  const issueCounts = new Map();
  for (const it of current) issueCounts.set(it.issue, (issueCounts.get(it.issue) || 0) + 1);

  return {
    days,
    start,
    end: new Date(now),
    total: current.length,
    previousTotal: previous.length,
    openTotal: current.filter((c) => !c.done).length,
    noLockerCount: current.filter((c) => !c.locker).length,
    lockers,
    daily: buildDaily(current, start, now),
    recurringLockers: lockers.filter((l) => l.prevCount > 0).length,
    issueCounts: [...issueCounts.entries()].sort((a, b) => b[1] - a[1])
  };
}

// ---------- Rendering ----------
function reportRange(r) {
  const fmt = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return `${fmt(r.start)} – ${fmt(r.end)}`;
}

function reportDelta(r) {
  const diff = r.total - r.previousTotal;
  const prev = periodLabel(r.days);
  if (diff === 0) return `same as the previous ${prev} (${r.previousTotal})`;
  return `${diff > 0 ? "▲" : "▼"} ${Math.abs(diff)} vs the previous ${prev} (${r.previousTotal})`;
}

function renderReport(r, { truncated = false, showAll = false } = {}) {
  const maxIssue = r.issueCounts[0]?.[1] || 1;
  const issueBars = r.issueCounts
    .slice(0, 8)
    .map(
      ([name, n]) => `<div class="bar-row">
        <span class="bar-label" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${Math.max(6, Math.round((n / maxIssue) * 100))}%"></span></span>
        <span class="bar-count">${n}</span>
      </div>`
    )
    .join("");

  const maxDay = Math.max(1, ...r.daily.map((d) => d.cases.length));
  const dayRows = r.daily
    .map((d) => {
      const n = d.cases.length;
      const bar = `<span class="bar-track"><span class="bar-fill" style="width:${n ? Math.max(6, Math.round((n / maxDay) * 100)) : 0}%"></span></span>`;
      const warn = d.repeatLockers && d.repeatLockers.length
        ? ` <span class="day-warn" title="${escapeHtml(d.repeatLockers.map((l) => `${l.code} had ${l.count} cases`).join(", "))}">⚠ ${d.repeatLockers.length}</span>`
        : "";
      const label = `<span class="day-label">${escapeHtml(fmtDay(d.date))}${warn}</span>`;
      if (!n) {
        return `<div class="day-row empty">${label}${bar}<span class="bar-count">0</span></div>`;
      }
      // A case row inside a locker card (the locker code is already in the card title)
      const caseRow = (c, showLocker) => `<button type="button" class="case-row" data-case="${escapeHtml(c.key)}" title="${escapeHtml(c.summary)}">
            <span class="case-key">${escapeHtml(c.key)}</span>
            <span class="case-main">
              <span class="case-summary">${showLocker ? `${escapeHtml(c.locker || "No locker code")} • ` : ""}${c.slot !== null ? `Slot ${c.slot} — ` : ""}${escapeHtml(c.issue)}</span>
              <span class="case-assignee${c.assignee === "Unassigned" ? " unassigned" : ""}">👤 ${escapeHtml(c.assignee)} • <span class="history-date">${escapeHtml(fmtTime(c.created))}</span></span>
            </span>
            <span class="case-status">${escapeHtml(c.status)}</span>
          </button>`;

      const lockerLines = d.lockerDetails
        .map((L) => {
          const slots = L.slots.map(([slot, n]) => `<span class="slot-chip${n >= 2 ? " hot" : ""}">Slot ${slot}${n > 1 ? ` ×${n}` : ""}</span>`).join("");
          const others = L.otherIssues.length
            ? ` <span class="muted">+ ${escapeHtml(L.otherIssues.map(([n, c]) => `${n}${c > 1 ? ` (${c})` : ""}`).join(", "))}</span>`
            : "";
          return `<details class="day-locker${L.repeat ? " repeat" : ""}">
            <summary>
              <span class="caret">▸</span>
              <span class="locker-code">${escapeHtml(L.code)}</span>
              <span class="day-locker-count">${L.count} case${L.count === 1 ? "" : "s"}${L.repeat ? ' <span class="repeat-tag">REPEAT</span>' : ""}</span>
              <span class="day-locker-issue">${escapeHtml(L.topIssue)}${L.topIssueCount > 1 ? ` <strong>×${L.topIssueCount}</strong>` : ""}${others} ${dayTagsHtml(L, r)}</span>
              <span class="slot-chips">${slots}</span>
            </summary>
            ${dayInsightsHtml(L, r)}
            <div class="day-locker-cases case-list">${L.cases.map((c) => caseRow(c, false)).join("")}</div>
          </details>`;
        })
        .join("");

      const noLockerCases = d.cases.filter((c) => !c.locker);
      const noLockerHtml = noLockerCases.length
        ? `<details class="day-locker">
            <summary>
              <span class="caret">▸</span>
              <span class="locker-code muted">No locker code</span>
              <span class="day-locker-count">${noLockerCases.length} case${noLockerCases.length === 1 ? "" : "s"}</span>
              <span class="day-locker-issue"></span>
            </summary>
            <div class="day-locker-cases case-list">${noLockerCases.map((c) => caseRow(c, false)).join("")}</div>
          </details>`
        : "";
      return `<details class="day-card${n === maxDay ? " peak" : ""}">
        <summary>${label}${bar}<span class="bar-count">${n}</span></summary>
        <div class="day-body">
          <p class="muted day-lockers">${d.topIssue ? `Most common issue: <strong>${escapeHtml(d.topIssue.name)}</strong> (${d.topIssue.count})` : ""}${d.openCount ? ` • ${d.openCount} still open` : ""}</p>
          ${lockerLines}
          ${noLockerHtml}
        </div>
      </details>`;
    })
    .join("");

  const shown = showAll ? r.lockers : r.lockers.slice(0, 10);
  const lockerCards = shown
    .map((L, idx) => {
      const slotChips = L.slots.length
        ? L.slots.map(([slot, n]) => `<span class="slot-chip${n >= 2 ? " hot" : ""}">Slot ${slot} ×${n}</span>`).join("")
        : `<span class="muted" style="font-size:10px;">no slot mentioned</span>`;
      const caseRows = L.cases
        .map(
          (c) => `<button type="button" class="case-row" data-case="${escapeHtml(c.key)}" title="${escapeHtml(c.summary)}">
            <span class="case-key">${escapeHtml(c.key)}</span>
            <span class="case-main">
              <span class="case-summary">${escapeHtml(c.issue)}${c.slot !== null ? ` • Slot ${c.slot}` : ""}</span>
              <span class="case-assignee${c.assignee === "Unassigned" ? " unassigned" : ""}">👤 ${escapeHtml(c.assignee)} • <span class="history-date">${escapeHtml(c.created.toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span></span>
            </span>
            <span class="case-status">${escapeHtml(c.status)}</span>
          </button>`
        )
        .join("");
      return `<details class="locker-card prio-${L.priority.toLowerCase()}">
        <summary>
          <span class="rank">${idx + 1}</span>
          <span class="locker-code">${escapeHtml(L.locker)}</span>
          <span class="badges"><span class="prio-badge ${L.priority.toLowerCase()}">${L.priority}</span>${L.insights.tags.map((t) => `<span class="pattern-tag">${escapeHtml(t)}</span>`).join("")}</span>
          <span class="locker-count">${L.count} case${L.count === 1 ? "" : "s"}${L.openCount ? ` • ${L.openCount} open` : ""}</span>
        </summary>
        <div class="locker-body">
          <div class="slot-chips">${slotChips}</div>
          <p class="muted locker-issues">${escapeHtml(L.issues.map(([n, c]) => `${n} (${c})`).join(" • "))}</p>
          ${
            L.insights.bullets.length
              ? `<div class="insights">
            <p class="insights-title">Insights</p>
            <ul>${L.insights.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>
            ${L.insights.focus ? `<p class="insight-focus">💡 ${escapeHtml(L.insights.focus)}</p>` : ""}
          </div>`
              : ""
          }
          <p class="locker-reasons">Why: ${escapeHtml(L.reasons.join(" • "))} <span class="muted">(score ${L.score})</span></p>
          <div class="case-list">${caseRows}</div>
        </div>
      </details>`;
    })
    .join("");

  const moreBtn =
    !showAll && r.lockers.length > 10
      ? `<button type="button" id="report-show-all" class="export-btn secondary">Show all ${r.lockers.length} lockers</button>`
      : "";

  reportOutput.innerHTML = `
    <p class="report-range">${escapeHtml(reportRange(r))} <span class="muted">• last ${periodLabel(r.days)}</span></p>
    <div class="report-tiles">
      <div class="tile"><span class="tile-num">${r.total}</span><span class="tile-label">cases</span><span class="tile-sub">${escapeHtml(reportDelta(r))}</span></div>
      <div class="tile"><span class="tile-num">${r.lockers.length}</span><span class="tile-label">lockers affected</span></div>
      <div class="tile"><span class="tile-num">${r.openTotal}</span><span class="tile-label">still open</span></div>
      <div class="tile"><span class="tile-num">${r.recurringLockers}</span><span class="tile-label">repeat lockers</span><span class="tile-sub">also had cases the period before</span></div>
    </div>

    <h3 class="report-h">Reported issues</h3>
    ${issueBars || `<p class="muted">No cases in this period.</p>`}

    <h3 class="report-h">Day by day <span class="muted" style="text-transform:none;letter-spacing:0;">(click a day for its cases)</span></h3>
    ${dayRows}

    <h3 class="report-h">Lockers needing attention</h3>
    ${lockerCards || `<p class="muted">No lockers with cases in this period. 🎉</p>`}
    ${moreBtn}

    ${r.noLockerCount ? `<p class="muted report-note">${r.noLockerCount} case${r.noLockerCount === 1 ? "" : "s"} had no locker code in the title and ${r.noLockerCount === 1 ? "isn't" : "aren't"} counted per locker.</p>` : ""}
    ${truncated ? `<p class="error report-note">There were more cases than the report could load, so the numbers may be low. Try a shorter period.</p>` : ""}`;

  reportOutput.querySelectorAll(".case-row").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.case;
      if (!key) return;
      showView("dashboard");
      caseInput.value = key;
      searchForm.requestSubmit();
    });
  });
  document.getElementById("report-show-all")?.addEventListener("click", () =>
    renderReport(r, { truncated, showAll: true })
  );
}

// ---------- Copy summary / export ----------
function reportSummaryText(r) {
  const lines = [
    `Weekly Case Report — ${reportRange(r)} (last ${periodLabel(r.days)})`,
    `Total cases: ${r.total} (${reportDelta(r)})`,
    `Lockers affected: ${r.lockers.length} • Still open: ${r.openTotal} • Repeat lockers: ${r.recurringLockers}`,
    "",
    "Reported issues:"
  ];
  r.issueCounts.slice(0, 8).forEach(([n, c], i) => lines.push(`${i + 1}. ${n} — ${c}`));
  const activeDays = r.daily.filter((d) => d.cases.length);
  if (activeDays.length) {
    lines.push("", "Cases by day:");
    activeDays.forEach((d) => {
      const parts = d.lockerDetails.map((L) => {
        const slots = L.slots.map(([s, n]) => `Slot ${s}${n > 1 ? ` ×${n}` : ""}`).join(", ");
        const dayTags = dayInsightsFor(L, r).tags;
        return `${L.code}${L.count > 1 ? ` ×${L.count}` : ""}: ${L.topIssue}${slots ? ` [${slots}]` : ""}${L.repeat ? " ⚠ repeat" : ""}${dayTags.length ? ` {${dayTags.join(", ")}}` : ""}`;
      });
      lines.push(`${fmtDay(d.date)} — ${d.cases.length}${parts.length ? ` (${parts.join("; ")})` : ""}`);
    });
  }
  lines.push("", "Lockers needing attention:");
  r.lockers.slice(0, 10).forEach((L, i) => {
    const slots = L.slots.map(([s, n]) => `Slot ${s} ×${n}`).join(", ");
    lines.push(`${i + 1}. ${L.locker} [${L.priority.toUpperCase()}] — ${L.reasons.join("; ")}${slots ? ` (${slots})` : ""}`);
    if (L.insights.tags.length) lines.push(`   Pattern: ${L.insights.tags.join(", ")}`);
    L.insights.bullets.forEach((b) => lines.push(`   • ${b}`));
    if (L.insights.focus) lines.push(`   → ${L.insights.focus}`);
  });
  return lines.join("\n");
}

async function copyReportSummary() {
  if (!currentReport) return;
  const text = reportSummaryText(currentReport.report);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const old = reportCopyBtn.textContent;
  reportCopyBtn.textContent = "Copied ✓";
  setTimeout(() => (reportCopyBtn.textContent = old), 1800);
}

function exportReportCsv() {
  if (!currentReport) return;
  const r = currentReport.report;
  const header = ["Rank", "Locker", "Priority", "Score", "Cases", "Still open", "Cases previous period", "Slots", "Issues", "Why", "Pattern", "Insights", "Case keys"];
  const rows = r.lockers.map((L, i) => [
    i + 1,
    L.locker,
    L.priority,
    L.score,
    L.count,
    L.openCount,
    L.prevCount,
    L.slots.map(([s, n]) => `Slot ${s} x${n}`).join("; "),
    L.issues.map(([n, c]) => `${n} (${c})`).join("; "),
    L.reasons.join("; "),
    L.insights.tags.join("; "),
    [...L.insights.bullets, L.insights.focus].filter(Boolean).join(" | "),
    L.cases.map((c) => c.key).join(" ")
  ]);
  const text = [header, ...rows].map((line) => line.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `weekly-case-report-${r.end.toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportCasesCsv() {
  if (!currentReport) return;
  const r = currentReport.report;
  const header = ["Date", "Time", "Case", "Locker", "Slot", "Issue", "Status", "Assignee", "Summary", "Link"];
  const rows = r.daily.flatMap((d) =>
    d.cases.map((c) => [
      localDayKey(c.created),
      fmtTime(c.created),
      c.key,
      c.locker || "",
      c.slot !== null ? c.slot : "",
      c.issue,
      c.status,
      c.assignee,
      c.summary,
      config.mockMode ? "" : `${config.jiraUrl}/browse/${encodeURIComponent(c.key)}`
    ])
  );
  const text = [header, ...rows].map((line) => line.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\ufeff" + text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `cases-by-day-${r.end.toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- Mock data (so the layout can be tried without Jira) ----------
function mockReportIssues(days, now) {
  // resMin = auto-created by Grafana automation and resolved by itself after that many minutes
  const mk = (key, summary, daysAgo, done, resMin = null) => {
    const created = now - daysAgo * REPORT_DAY_MS;
    const auto = resMin !== null;
    return {
      key,
      fields: {
        summary,
        created: new Date(created).toISOString(),
        resolutiondate: auto ? new Date(created + resMin * 60000).toISOString() : done ? new Date(created + 3 * 3600000).toISOString() : null,
        status: { name: done ? "Resolved" : "In Progress", statusCategory: { key: done ? "done" : "indeterminate" } },
        assignee: auto ? null : daysAgo % 2 ? { displayName: "Alex Rivera" } : null,
        reporter: { displayName: auto ? "Automation for Jira" : "Alex Rivera" },
        issuetype: { name: "Incident" },
        labels: []
      }
    };
  };
  const d = days;
  return [
    mk("PITBOX-901", "[RideBox]: Locker 9M0040 Slot 1 - Cannot read the battery", d * 0.2, false),
    mk("PITBOX-902", "[RideBox]: Locker 9M0040 Slot 1 - Cannot read the battery", d * 0.21, false),
    mk("PITBOX-903", "[RideBox]: Locker 9M0040 Slot 3 - Offline", d * 0.22, false),
    mk("PITBOX-897", "[RideBox]: Locker 9M0040 Slot 1 - Cannot read the battery inside", d * 0.5, true),
    mk("PITBOX-890", "[RideBox]: Locker 9M0040 Slot 1 - Cannot read the battery", d * 0.8, false),
    mk("PITBOX-885", "[RideBox]: Locker 9M0011 Slot 2 - Battery not charging", d * 0.4, true),
    mk("PITBOX-884", "[RideBox]: Locker 9M0018 Offline", d * 0.6, false),
    mk("PITBOX-880", "[RideBox]: Locker 9M0027 Slot 3 - Battery not charging", d * 0.9, true),
    mk("PITBOX-860", "[RideBox]: Locker 9M0040 Offline", d * 1.3, true),
    mk("PITBOX-855", "[RideBox]: Locker 9M0011 Slot 2 - Battery not charging", d * 1.5, true),
    mk("PITBOX-850", "[RideBox]: Locker 9M0071 Slot 2 - Battery not charging", d * 1.7, true),
    mk("PITBOX-870", "[RideBox]: Locker 9M0068 - Offline", d * 0.05, true, 9),
    mk("PITBOX-871", "[RideBox]: Locker 9M0068 - Offline", d * 0.1, true, 11),
    mk("PITBOX-872", "[RideBox]: Locker 9M0068 - Offline", d * 0.12, true, 8),
    mk("PITBOX-873", "[RideBox]: Locker 9M0068 - Offline", d * 0.3, true, 10)
  ];
}

// ---------- Generate ----------
async function generateReport() {
  const days = Number(reportPeriodSelect.value) || 7;
  reportGenerateBtn.disabled = true;
  reportCopyBtn.disabled = true;
  reportExportBtn.disabled = true;
  reportExportCasesBtn.disabled = true;
  reportOutput.innerHTML = `<p class="muted">Loading the last ${periodLabel(days * 2)} of cases from Jira…</p>`;

  try {
    const now = Date.now();
    let issues;
    let truncated = false;

    if (config.mockMode) {
      issues = mockReportIssues(days, now);
    } else {
      if (!config.jiraUrl || !config.jiraToken) throw new Error("Jira URL or token not set in Settings.");
      const jql = `project = "${reportProjectKey()}" AND created >= -${Math.max(2, days * 2)}d ORDER BY created DESC`;
      ({ issues, truncated } = await jiraSearchAll(jql, REPORT_FIELDS));
    }

    const report = buildReport(issues, days, now);
    currentReport = { report, truncated };
    renderReport(report, { truncated });
    reportCopyBtn.disabled = false;
    reportExportBtn.disabled = false;
    reportExportCasesBtn.disabled = false;
  } catch (err) {
    currentReport = null;
    reportOutput.innerHTML = `<p class="error">Report failed: ${escapeHtml(err?.message || String(err))}</p>`;
  } finally {
    reportGenerateBtn.disabled = false;
  }
}

reportGenerateBtn.addEventListener("click", generateReport);
reportCopyBtn.addEventListener("click", copyReportSummary);
reportExportBtn.addEventListener("click", exportReportCsv);
reportExportCasesBtn.addEventListener("click", exportCasesCsv);
