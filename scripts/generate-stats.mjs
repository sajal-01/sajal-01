// Generates assets/github-stats.svg from the GitHub GraphQL API.
// Zero dependencies, needs Node 18+. Run by .github/workflows/stats.yml.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const LOGIN = process.env.GH_LOGIN || "sajal-01";
const TOKEN = process.env.GH_TOKEN;
const OUT = process.env.OUT_FILE || "assets/github-stats.svg";

// External repos you contribute to count toward the language bar, but each one is
// capped (bytes) so a single huge project can't drown out your own code.
const EXTERNAL_LANG_CAP = Number(process.env.EXTERNAL_LANG_CAP || 100_000);
// Count repos you've contributed to (not owned) in the "Repositories" number.
const COUNT_EXTERNAL_REPOS = (process.env.COUNT_EXTERNAL_REPOS ?? "true") !== "false";

if (!TOKEN) {
  console.error("GH_TOKEN is not set");
  process.exit(1);
}

// ---- theme: green numbers, white labels --------------------------------
const C = {
  bg: "#0D1117",
  border: "#30363D",
  green: "#39D353",
  label: "#FFFFFF",
  muted: "#8B949E",
  track: "#161B22",
  fire: ["#FFB000", "#FFE45C"], // outer flame, inner flame (2-tone yellow)
  cal: ["#FFFFFF", "#8E98A3"], // header/dots, body (2-tone white)
  heat: ["#161B22", "#0E4429", "#006D32", "#26A641", "#39D353"],
  langs: ["#39D353", "#0F5323", "#7EE787", "#238636", "#B7F5C4", "#1A7F37"],
};

// ---- GitHub API ---------------------------------------------------------
async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-stats-generator",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) {
    throw new Error(JSON.stringify(json.errors ?? json, null, 2));
  }
  return json.data;
}

const LANGS = `languages(first:10,orderBy:{field:SIZE,direction:DESC}){edges{size node{name}}}`;

async function fetchRepos() {
  const repos = [];
  let after = null;
  do {
    const d = await gql(
      `query($login:String!,$after:String){
        user(login:$login){
          repositories(ownerAffiliations:OWNER,isFork:false,first:100,after:$after){
            pageInfo{hasNextPage endCursor}
            nodes{ stargazerCount ${LANGS} }
          }
        }
      }`,
      { login: LOGIN, after }
    );
    const r = d.user.repositories;
    repos.push(...r.nodes);
    after = r.pageInfo.hasNextPage ? r.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

// Repos you don't own but committed to / opened PRs or issues / reviewed in
async function fetchExternalRepos() {
  const repos = [];
  let after = null;
  do {
    const d = await gql(
      `query($login:String!,$after:String){
        user(login:$login){
          repositoriesContributedTo(first:50,after:$after,includeUserRepositories:false,
            contributionTypes:[COMMIT,PULL_REQUEST,ISSUE,PULL_REQUEST_REVIEW]){
            pageInfo{hasNextPage endCursor}
            nodes{ ${LANGS} }
          }
        }
      }`,
      { login: LOGIN, after }
    );
    const r = d.user.repositoriesContributedTo;
    repos.push(...r.nodes);
    after = r.pageInfo.hasNextPage && repos.length < 200 ? r.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

async function fetchContributionYears(createdAt) {
  const now = new Date();
  const nowISO = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const parts = [];
  for (let y = new Date(createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
    const to = y === now.getUTCFullYear() ? nowISO : `${y}-12-31T23:59:59Z`;
    parts.push(`y${y}: contributionsCollection(from:"${y}-01-01T00:00:00Z", to:"${to}"){
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar{ totalContributions weeks{ contributionDays{ date contributionCount } } }
    }`);
  }
  const d = await gql(
    `query($login:String!){ user(login:$login){ ${parts.join("\n")} } }`,
    { login: LOGIN }
  );
  return Object.values(d.user);
}

// ---- gather data --------------------------------------------------------
const { user } = await gql(
  `query($login:String!){
    user(login:$login){
      name login createdAt
      pullRequests{totalCount}
    }
  }`,
  { login: LOGIN }
);

const [repos, external, years] = await Promise.all([
  fetchRepos(),
  fetchExternalRepos(),
  fetchContributionYears(user.createdAt),
]);

const commits = years.reduce(
  (s, y) => s + y.totalCommitContributions + y.restrictedContributionsCount,
  0
);
const totalContribs = years.reduce((s, y) => s + y.contributionCalendar.totalContributions, 0);
const repoCount = repos.length + (COUNT_EXTERNAL_REPOS ? external.length : 0);

// languages: owned repos by bytes, external repos capped per repo
const langBytes = new Map();
const addLangs = (repo, cap = Infinity) => {
  const total = repo.languages.edges.reduce((s, e) => s + e.size, 0);
  const k = total > cap ? cap / total : 1;
  for (const e of repo.languages.edges) {
    langBytes.set(e.node.name, (langBytes.get(e.node.name) ?? 0) + e.size * k);
  }
};
repos.forEach((r) => addLangs(r));
external.forEach((r) => addLangs(r, EXTERNAL_LANG_CAP));
const langTotal = [...langBytes.values()].reduce((a, b) => a + b, 0) || 1;
const topLangs = [...langBytes.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 6)
  .map(([name, bytes]) => ({ name, pct: (bytes / langTotal) * 100 }));

// per-day counts
const counts = new Map();
for (const y of years) {
  for (const w of y.contributionCalendar.weeks) {
    for (const d of w.contributionDays) counts.set(d.date, d.contributionCount);
  }
}
const dates = [...counts.keys()].sort();

// longest streak
let longest = { len: 0, start: null, end: null };
let run = { len: 0, start: null };
for (const d of dates) {
  if (counts.get(d) > 0) {
    if (run.len === 0) run.start = d;
    run.len++;
    if (run.len > longest.len) longest = { len: run.len, start: run.start, end: d };
  } else {
    run.len = 0;
  }
}

// current streak (today with 0 contributions doesn't break it yet)
let i = dates.length - 1;
if (i >= 0 && counts.get(dates[i]) === 0) i--;
const current = { len: 0, start: null, end: null };
if (i >= 0 && counts.get(dates[i]) > 0) {
  current.end = dates[i];
  while (i >= 0 && counts.get(dates[i]) > 0) {
    current.len++;
    current.start = dates[i];
    i--;
  }
}

// time since last contribution
const todayISO = new Date().toISOString().slice(0, 10);
const lastActive = [...dates].reverse().find((d) => counts.get(d) > 0);
const daysAgo = lastActive ? Math.round((Date.parse(todayISO) - Date.parse(lastActive)) / 86400000) : null;
const ago =
  daysAgo === null ? "none yet" : daysAgo <= 0 ? "today" : daysAgo === 1 ? "yesterday" : `${daysAgo} days ago`;

// ---- render -------------------------------------------------------------
const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (n) => Number(n).toLocaleString("en-US");
const fmtDate = (s) =>
  new Date(`${s}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
const range = (a, b) => (!a ? "No active streak" : a === b ? fmtDate(a) : `${fmtDate(a)} - ${fmtDate(b)}`);

const text = (x, y, str, { size = 18, fill = C.label, weight = 400, anchor = "middle" } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(str)}</text>`;
const hline = (y) => `<line x1="40" y1="${y}" x2="860" y2="${y}" stroke="${C.border}"/>`;

// icons (24x24 design box, drawn at height s)
const flame = (x, y, s) => `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${(s / 24).toFixed(3)})">
<path d="M12.6 1.2C13.3 5.1 15.8 7.2 17.6 9.7c1.7 2.4 2.4 4.6 1.8 7.1-.8 3.5-3.8 6-7.4 6s-6.7-2.6-7.3-6.2c-.4-2.4.4-4.6 1.9-6.3.3 1.7 1.2 2.8 2.4 3.3-.4-4 .8-8.5 3.2-12.4z" fill="${C.fire[0]}"/>
<path d="M12 21.2c-2.2 0-3.9-1.6-3.9-3.7 0-2.1 1.7-3.4 3-5.8.9 1.7 4.8 3.2 4.8 5.8 0 2.1-1.7 3.7-3.9 3.7z" fill="${C.fire[1]}"/>
</g>`;
const calendar = (x, y, s) => `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${(s / 24).toFixed(3)})">
<rect x="2.5" y="4.5" width="19" height="17" rx="3.5" fill="${C.cal[1]}"/>
<path d="M2.5 8A3.5 3.5 0 0 1 6 4.5h12A3.5 3.5 0 0 1 21.5 8v2.5h-19z" fill="${C.cal[0]}"/>
<rect x="7" y="1.5" width="2.4" height="5.2" rx="1.2" fill="${C.cal[0]}"/>
<rect x="14.6" y="1.5" width="2.4" height="5.2" rx="1.2" fill="${C.cal[0]}"/>
<rect x="6" y="13" width="2.8" height="2.4" rx=".6" fill="${C.cal[0]}"/>
<rect x="10.6" y="13" width="2.8" height="2.4" rx=".6" fill="${C.cal[0]}"/>
<rect x="15.2" y="13" width="2.8" height="2.4" rx=".6" fill="${C.cal[0]}"/>
<rect x="6" y="17.2" width="2.8" height="2.4" rx=".6" fill="${C.cal[0]}"/>
<rect x="10.6" y="17.2" width="2.8" height="2.4" rx=".6" fill="${C.cal[0]}"/>
</g>`;

// icon + big number, centered together on cx
function iconNumber(cx, baseline, icon, value, size) {
  const str = fmt(value);
  const s = size * 0.82;
  const gap = 8;
  const total = s + gap + str.length * size * 0.58;
  const x0 = cx - total / 2;
  const top = baseline - size * 0.36 - s / 2;
  return (
    icon(x0, top, s) +
    text(x0 + s + gap, baseline, str, { size, fill: C.green, weight: 700, anchor: "start" })
  );
}

const W = 900;
const cols = [150, 450, 750];
const NUM = 50;
const Y = {
  num: 170,
  label: 250,
  sub: 277,
  rule1: 306,
  stat: 366,
  statLabel: 394,
  rule2: 426,
  langTitle: 464,
  bar: 480,
  legend: 534,
  rule3: 596,
  heatTitle: 632,
  heat: 654,
};
const H = Y.heat + 7 * 15 + 27;
const out = [];

out.push(`<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="${C.bg}" stroke="${C.border}" stroke-width="2"/>`);
out.push(text(40, 52, `${user.name || user.login}'s GitHub Stats`, { size: 28, weight: 700, anchor: "start" }));
out.push(
  text(W - 40, 50, `Updated ${fmtDate(todayISO)}  ·  Last contribution ${ago}`, {
    size: 14,
    fill: C.muted,
    anchor: "end",
  })
);

// streak row
out.push(`<line x1="300" y1="100" x2="300" y2="282" stroke="${C.border}"/>`);
out.push(`<line x1="600" y1="100" x2="600" y2="282" stroke="${C.border}"/>`);

out.push(text(cols[0], Y.num, fmt(totalContribs), { size: NUM, fill: C.green, weight: 700 }));
out.push(text(cols[0], Y.label, "Total Contributions", { size: 20 }));
out.push(text(cols[0], Y.sub, `${fmtDate(user.createdAt.slice(0, 10))} - Present`, { size: 14, fill: C.muted }));

out.push(`<circle cx="${cols[1]}" cy="152" r="74" fill="none" stroke="${C.green}" stroke-width="7"/>`);
out.push(iconNumber(cols[1], Y.num, flame, current.len, NUM));
out.push(text(cols[1], Y.label, "Current Streak", { size: 20 }));
out.push(text(cols[1], Y.sub, range(current.start, current.end), { size: 14, fill: C.muted }));

out.push(iconNumber(cols[2], Y.num, calendar, longest.len, NUM));
out.push(text(cols[2], Y.label, "Longest Streak", { size: 20 }));
out.push(text(cols[2], Y.sub, range(longest.start, longest.end), { size: 14, fill: C.muted }));

out.push(hline(Y.rule1));

// stats row
[
  ["Total Commits", commits],
  ["Pull Requests", user.pullRequests.totalCount],
  ["Repositories", repoCount],
].forEach(([label, value], idx) => {
  out.push(text(cols[idx], Y.stat, fmt(value), { size: 44, fill: C.green, weight: 700 }));
  out.push(text(cols[idx], Y.statLabel, label, { size: 20 }));
});

out.push(hline(Y.rule2));

// languages
out.push(text(40, Y.langTitle, "Top Languages", { size: 22, weight: 700, anchor: "start" }));
out.push(`<defs><clipPath id="bar"><rect x="40" y="${Y.bar}" width="820" height="16" rx="8"/></clipPath></defs>`);
out.push(`<rect x="40" y="${Y.bar}" width="820" height="16" rx="8" fill="${C.track}"/>`);
let bx = 40;
const segs = topLangs.map((l, n) => {
  const w = (l.pct / 100) * 820;
  const seg = `<rect x="${bx.toFixed(1)}" y="${Y.bar}" width="${w.toFixed(1)}" height="16" fill="${C.langs[n]}" stroke="${C.bg}" stroke-width="1"/>`;
  bx += w;
  return seg;
});
out.push(`<g clip-path="url(#bar)">${segs.join("")}</g>`);
topLangs.forEach((l, n) => {
  const x = 40 + (n % 3) * 273;
  const y = Y.legend + Math.floor(n / 3) * 30;
  out.push(`<circle cx="${x + 7}" cy="${y - 6}" r="6" fill="${C.langs[n]}"/>`);
  out.push(text(x + 22, y, `${l.name} ${l.pct.toFixed(1)}%`, { size: 17, anchor: "start" }));
});

out.push(hline(Y.rule3));

// heatmap (last 53 weeks)
out.push(text(40, Y.heatTitle, "Contribution Activity", { size: 22, weight: 700, anchor: "start" }));
const iso = (d) => d.toISOString().slice(0, 10);
const DAY = 86400000;
const end = new Date(`${dates.at(-1)}T00:00:00Z`);
const rawStart = new Date(end.getTime() - 364 * DAY);
const start = new Date(rawStart.getTime() - rawStart.getUTCDay() * DAY);
const cells = [];
for (let w = 0; w < 53; w++) {
  for (let d = 0; d < 7; d++) {
    const date = new Date(start.getTime() + (w * 7 + d) * DAY);
    if (date > end) continue;
    cells.push({ w, d, n: counts.get(iso(date)) ?? 0 });
  }
}
const max = Math.max(1, ...cells.map((c) => c.n));
const gx = Math.round((W - 53 * 15 + 3) / 2);
out.push(
  cells
    .map((c) => {
      const lvl = c.n === 0 ? 0 : Math.min(4, Math.ceil((c.n / max) * 4));
      return `<rect x="${gx + c.w * 15}" y="${Y.heat + c.d * 15}" width="12" height="12" rx="3" fill="${C.heat[lvl]}"/>`;
    })
    .join("")
);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="'Segoe UI', Ubuntu, 'Helvetica Neue', Arial, sans-serif" role="img" aria-label="GitHub stats for ${esc(user.name || user.login)}">
<title>GitHub stats for ${esc(user.name || user.login)}</title>
${out.join("\n")}
</svg>
`;

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, svg);
console.log(`Wrote ${OUT}`);