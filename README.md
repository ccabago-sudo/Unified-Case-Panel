# NRD Unified Case Panel

A Chrome side-panel extension that puts everything you need for a case in one place:

- **Open Cases list** pulled live from Jira, with NEW tags, a notification bell and a toolbar badge.
- **Jira card** with status, description, latest comment, assignee, reporter and a link to the ticket.
- **Hydra card** with the locker's status, slots, battery charge, faults, swap blockers and a link to open it in Hydra.

Click a case in the list and the Jira and Hydra cards fill in automatically.

> Everything runs inside your browser. Your Jira and Hydra details are stored only in Chrome's local extension storage on your computer and are sent only to the Jira and Hydra addresses you enter.

---

## 1. What you need

- Google Chrome (or another Chromium browser that supports side panels, such as Edge).
- A Jira account that can see the case project.
- A Jira API token (see step 3).
- Optional: access to Hydra, logged in on a normal browser tab.

## 2. Install the extension

### Option A: download the ZIP (easiest)

1. Download **[NRD-Unified-Case-Panel.zip](https://github.com/ccabago-sudo/Unified-Case-Panel/raw/main/NRD-Unified-Case-Panel.zip)**.
   (Alternatively, on the repository page click the green **Code** button, then **Download ZIP**.)
2. **Extract** the ZIP. Right-click it and choose **Extract All** (Windows), or double-click it (Mac).
   Put the extracted folder somewhere permanent, for example `Documents`.
   Chrome reads the files from this folder every time, so don't move or delete it afterwards.
3. Open `chrome://extensions` in Chrome.
4. Turn on **Developer mode** (switch in the top-right corner).
5. Click **Load unpacked** and choose the extracted folder. It's the one that contains `manifest.json`.
   If you used **Code → Download ZIP**, the folder may be nested, so open it until you see `manifest.json`, then choose that folder.
6. Click the puzzle-piece icon in Chrome's toolbar and **pin** NRD Unified Case Panel.
7. Click the extension icon. The panel opens on the right side.

### Option B: clone with git

```
git clone https://github.com/ccabago-sudo/Unified-Case-Panel.git
```

Then follow steps 3 to 7 above, choosing the cloned folder in step 5.

> **Updating later:** download the new ZIP, extract it over the old folder (or into a new one), then click the reload icon on the extension at `chrome://extensions`. Your saved settings are kept as long as you load it from the same folder.

## 3. Get your Jira API token

1. Go to <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Click **Create API token**, give it a name such as "Case Panel", and copy the token.
3. Keep it private. Treat it like a password and never share it or paste it into chat or documents.

## 4. Configure the panel

Open the panel, click the **Settings** tab and fill in:

| Field | What to enter |
|---|---|
| **Enable Mock Mode** | Turn **off** to use real data. Leave **on** to try the layout with sample data. |
| **Jira Base URL** | `https://e88.atlassian.net` |
| **Jira Email** | The email of your Jira account. Leave blank only if you use a Personal Access Token (Bearer). |
| **Jira API Token** | The token from step 3. |
| **Open Cases filter (JQL)** | Optional. Which tickets count as open cases. Leave blank to use the default (see below). |
| **Hydra Base URL** | `https://api.ridebox.ph/bss` |
| **Hydra API Token / Key** | Optional if you are logged in to Hydra in another tab. See below. |

Use these exact Base URLs, with no trailing slash:

```
Jira:   https://e88.atlassian.net
Hydra:  https://api.ridebox.ph/bss
```

Click **Save Locally**. The Open Cases list should load within a few seconds.

### Getting the Hydra API address and token

Hydra is an internal tool, so the token comes from your own Hydra site rather than a public sign-up page. If your team has an official API key, use that and skip the token steps below. Otherwise you can read it from your logged-in Hydra tab.

**Hydra API address**

Use `https://api.ridebox.ph/bss` as the **Hydra Base URL**. It must include `/bss` but nothing after it (no `/locker`, no trailing slash).

If that address ever changes, you can find the new one yourself:

1. Log in to Hydra in a normal Chrome tab and open any locker page.
2. Press `F12` to open DevTools and click the **Network** tab. Choose **Fetch/XHR** and refresh the page.
3. Click any request in the list. The **Request URL** shows the API address. It is the part before `/locker/...`.

**Hydra token (optional)**

1. In the same Network tab, click a request to the API and open **Headers**.
2. Under **Request Headers**, find `Authorization: Bearer eyJ...`.
3. Copy the long value that comes after `Bearer`. The panel accepts it with or without the word "Bearer".
4. Paste it into **Hydra API Token / Key** and save.

Things to know:

- **You usually don't need the token.** If Hydra is open and logged in on a tab, the panel finds and uses your session on its own. The token field is only a backup for when no Hydra tab is open.
- **These tokens expire.** A copied token stops working after a while, and the Hydra card then shows an error (`401` or `403`). Copy a fresh one, or just keep a logged-in Hydra tab open.
- **Treat it like a password.** Don't paste it into chat, documents or this README. If you are unsure whether you are allowed to use it this way, ask your Hydra admin for a proper API key.
- **Use the API address, not the website address.** The website you browse (often starting with `hydra`) and the API address (often starting with `api.`) are different. The "Open in Hydra" link is built from the website address, which the panel works out from the API address or from your open Hydra tab.

### Default Open Cases filter

```
project = PITBOX AND statusCategory != Done ORDER BY created DESC
```

If your cases live in a different project, or you want a different definition of "open", change it. Examples:

```
project = PITBOX AND statusCategory != Done AND assignee = currentUser() ORDER BY created DESC
project = PITBOX AND status in ("Accepted", "Acknowledged") ORDER BY created DESC
```

### Hydra login

The panel can reuse your existing Hydra session. Keep Hydra open and logged in on any normal Chrome tab, and the token field can stay empty. If no Hydra tab is open, paste a token into the Hydra token field instead.

## 5. Using the panel

1. **Open Cases** shows every open ticket with its key, summary, assignee and status. Click a case to load its details.
2. Tickets in **In Progress**, **Waiting on Vendor** and **Reported** are tucked into collapsed sections below the list. Click a section title to expand it.
3. A **yellow NEW tag** marks a case that appeared since you last looked. The **bell** beside "Open Cases" shows how many are new, and the extension icon shows the same number as a yellow badge. Click a case to clear its tag, or click the bell to clear them all.
4. You can also type a case ID, for example `PITBOX-790`, in the search box and press **Check**.
5. The ↻ button refreshes the list now. Otherwise it refreshes by itself every 30 seconds while the panel is open.
6. The **⤢ Expand** button (top right) opens the same panel in a full browser tab with a wider layout. It is handy for the weekly report. Your settings are shared with the side panel.
7. The sun/moon button switches between dark and light mode.

7. **Previous Cases** (a collapsed card under the Jira card) lists earlier Jira tickets that mention the same locker, newest first, with assignee, status and date. Click one to open it. Press **Export CSV** to download the list as a spreadsheet-friendly file.

### Weekly case report

Open the **Report** tab, choose a period (last 24 hours, 7, 14 or 30 days) and press **Generate report**. It is meant for the weekly review:

- **Summary tiles:** total cases (compared with the previous period of the same length), lockers affected, cases still open, and repeat lockers (lockers that also had cases the period before).
- **Reported issues:** the most common problems, such as "Cannot read the battery". Similar wording is grouped together.
- **Day by day:** one bar per day showing how many cases came in. Quiet days are dimmed and the busiest day is marked. Click a day to see its most common issue and, for each locker that had cases that day, what kept happening and on which slot. A locker with two or more cases in the same day is tagged **REPEAT**, and the day gets an orange ⚠ badge. Click a locker to see **insights for that locker on that day** (what kept happening, whether the cases came in a burst, how long they took to resolve, whether alerts cleared on their own, and a suggested first check), followed by all of its cases for that day with time, slot, issue, status and assignee. Cases without a locker code are grouped together at the bottom.
- **Locker insights:** open a locker to read short, plain-language observations built from its cases: whether one slot causes most failures, whether the same problem keeps coming back, whether alerts clear on their own within minutes, how long cases take to resolve, how long open cases have been waiting, and what changed since the previous period. Each locker also gets small pattern tags (for example Slot-specific, Persistent, Flapping, Self-clearing, New) and a suggested first thing to check. These are hints from the data, not a diagnosis. Insights use the chosen period and the one before it, so pick 30 days for a longer view.
- **Lockers needing attention:** every locker with cases, ranked, with a High / Medium / Low label. Click a locker to see which slots failed and its cases. Click a case to open it on the Dashboard.
- **Copy summary:** puts a short plain-text summary (including cases by day) on your clipboard, ready to paste into meeting notes.
- **Export lockers CSV:** downloads the ranked locker table for a spreadsheet.
- **Export cases CSV:** downloads every case as its own row, with date, time, locker, slot, issue, status and assignee.

The locker and slot come from the ticket title (for example "Locker 9M0040 Slot 1 - Cannot read the battery"). Tickets without a locker code are not counted per locker, and RCA tickets are left out.

**How "needs attention" is ranked:** 2 points per case, +3 for each case still open, +3 if the locker also had cases in the previous period, and +2 for each slot that failed two or more times. High is 12 or more, Medium is 6 or more. A slot that keeps failing, or a locker that appears week after week, usually points to a real fault rather than a one-off.

Tickets with "RCA" in the summary, issue type or labels are hidden from the list.

## 6. Troubleshooting

| Problem | What to try |
|---|---|
| The extension shows a gray "N" or an old version | Go to `chrome://extensions` and click the reload icon on the extension, then close and reopen the panel. Do this after every change to the files. |
| Settings or buttons do nothing | Right-click inside the panel, choose **Inspect**, open the **Console** tab and look for a red error. |
| Red error under the search box, such as `HTTP 401` or `403` | The Jira token or email is wrong or expired. Create a new token. |
| `timed out` message | The address can't be reached. Check the URL and whether you need to be on the VPN. |
| Open Cases is empty | Your filter may not match any tickets. Check the project key in the JQL field. |
| Hydra card shows an error | Make sure you are logged in to Hydra in a browser tab, or paste a Hydra token in Settings. |
| "Open in Hydra" opens the wrong site | Keep a Hydra tab open so the panel can copy its address, or tell the maintainer your Hydra web address. |
| New cases don't appear | The list only refreshes while the side panel is open. Press ↻ or reopen the panel. |

## 7. Files in this folder

| File | Purpose |
|---|---|
| `manifest.json` | The extension's definition: name, permissions and icons. |
| `background.js` | Makes the toolbar icon open the side panel. |
| `sidepanel.html` | The layout of the panel. |
| `sidepanel.css` | Colors and styling, including dark and light themes. |
| `sidepanel.js` | All the logic: the Jira case list, Jira and Hydra cards, settings and the new-case alerts. |
| `icons/` | The extension icons (the NRD stripes). |

## 8. Updating

After any change to the files, open `chrome://extensions`, click the reload icon on the extension, and reopen the panel. Your saved settings are kept.

## 9. Keeping it safe

- Your tokens are stored in Chrome's local extension storage, not in these files, so it is safe to share this folder with a teammate. They will need to enter their own tokens.
- The two Base URLs in this README are only addresses, not secrets. Never write real tokens or passwords into `README.md` or any other file in this folder.
- If a token is ever exposed, revoke it on the Atlassian API tokens page and create a new one.
