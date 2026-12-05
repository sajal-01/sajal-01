// Generates assets/github-stats.svg from the GitHub GraphQL API.
// Zero dependencies, needs Node 18+. Run by .github/workflows/stats.yml.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const LOGIN = process.env.GH_LOGIN || "sajal-01";
const TOKEN = process.env.GH_TOKEN;
const OUT = process.env.OUT_FILE || "assets/github-stats.svg";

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

async function fetchRepos() {
  const repos = [];
  let after = null;
  do {
    const d = await gql(
      `query($login:String!,$after:String){
        user(login:$login){
          repositories(ownerAffiliations:OWNER,isFork:false,first:100,after:$after){
            pageInfo{hasNextPage endCursor}
            nodes{
              stargazerCount
              languages(first:10,orderBy:{field:SIZE,direction:DESC}){edges{size node{name}}}
            }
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
      followers{totalCount}
      pullRequests{totalCount}
      issues{totalCount}
    }
  }`,
  { login: LOGIN }
);

const [repos, years] = await Promise.all([fetchRepos(), fetchContributionYears(user.createdAt)]);

const stars = repos.reduce((s, r) => s + r.stargazerCount, 0);
const commits = years.reduce(
  (s, y) => s + y.totalCommitContributions + y.restrictedContributionsCount,
  0
);
const totalContribs = years.reduce((s, y) => s + y.contributionCalendar.totalContributions, 0);

// language bytes across owned, non-fork repos
const langBytes = new Map();
for (const r of repos) {
  for (const e of r.languages.edges) {
    langBytes.set(e.node.name, (langBytes.get(e.node.name) ?? 0) + e.size);
  }
}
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

const W = 900;
const H = 870;
const cols = [150, 450, 750];
const out = [];

out.push(`<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="18" fill="${C.bg}" stroke="${C.border}" stroke-width="2"/>`);
out.push(text(40, 52, `${user.name || user.login}'s GitHub Stats`, { size: 28, weight: 700, anchor: "start" }));
out.push(text(W - 40, 50, `Updated ${fmtDate(new Date().toISOString().slice(0, 10))}`, { size: 14, fill: C.muted, anchor: "end" }));

// streak row
out.push(`<line x1="300" y1="100" x2="300" y2="275" stroke="${C.border}"/>`);
out.push(`<line x1="600" y1="100" x2="600" y2="275" stroke="${C.border}"/>`);
out.push(text(cols[0], 168, fmt(totalContribs), { size: 54, fill: C.green, weight: 700 }));
out.push(text(cols[0], 245, "Total Contributions", { size: 20 }));
out.push(text(cols[0], 272, `${fmtDate(user.createdAt.slice(0, 10))} - Present`, { size: 14, fill: C.muted }));

out.push(`<circle cx="${cols[1]}" cy="150" r="62" fill="none" stroke="${C.green}" stroke-width="7"/>`);
out.push(text(cols[1], 168, fmt(current.len), { size: 54, fill: C.green, weight: 700 }));
out.push(text(cols[1], 245, "Current Streak", { size: 20 }));
out.push(text(cols[1], 272, range(current.start, current.end), { size: 14, fill: C.muted }));

out.push(text(cols[2], 168, fmt(longest.len), { size: 54, fill: C.green, weight: 700 }));
out.push(text(cols[2], 245, "Longest Streak", { size: 20 }));
out.push(text(cols[2], 272, range(longest.start, longest.end), { size: 14, fill: C.muted }));

out.push(hline(300));

// stats grid
const grid = [
  ["Total Stars", stars],
  ["Total Commits", commits],
  ["Pull Requests", user.pullRequests.totalCount],
  ["Issues", user.issues.totalCount],
  ["Repositories", repos.length],
  ["Followers", user.followers.totalCount],
];
grid.forEach(([label, value], idx) => {
  const x = cols[idx % 3];
  const row = Math.floor(idx / 3);
  out.push(text(x, 362 + row * 90, fmt(value), { size: 44, fill: C.green, weight: 700 }));
  out.push(text(x, 390 + row * 90, label, { size: 20 }));
});

out.push(hline(512));

// languages
out.push(text(40, 550, "Top Languages", { size: 22, weight: 700, anchor: "start" }));
out.push(`<defs><clipPath id="bar"><rect x="40" y="566" width="820" height="16" rx="8"/></clipPath></defs>`);
out.push(`<rect x="40" y="566" width="820" height="16" rx="8" fill="${C.track}"/>`);
let bx = 40;
const segs = topLangs.map((l, n) => {
  const w = (l.pct / 100) * 820;
  const seg = `<rect x="${bx.toFixed(1)}" y="566" width="${w.toFixed(1)}" height="16" fill="${C.langs[n]}" stroke="${C.bg}" stroke-width="1"/>`;
  bx += w;
  return seg;
});
out.push(`<g clip-path="url(#bar)">${segs.join("")}</g>`);
topLangs.forEach((l, n) => {
  const x = 40 + (n % 3) * 273;
  const y = 620 + Math.floor(n / 3) * 30;
  out.push(`<circle cx="${x + 7}" cy="${y - 6}" r="6" fill="${C.langs[n]}"/>`);
  out.push(text(x + 22, y, `${l.name} ${l.pct.toFixed(1)}%`, { size: 17, anchor: "start" }));
});

out.push(hline(682));

// heatmap (last 53 weeks)
out.push(text(40, 718, "Contribution Activity", { size: 22, weight: 700, anchor: "start" }));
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
      return `<rect x="${gx + c.w * 15}" y="${740 + c.d * 15}" width="12" height="12" rx="3" fill="${C.heat[lvl]}"/>`;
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