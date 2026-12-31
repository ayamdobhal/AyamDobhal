#!/usr/bin/env node
// Builds the contribution cards shown in the profile README.
//
// Reads the token owner's contributions (private ones included) from the
// GitHub GraphQL API and writes assets/stats-light.svg and
// assets/stats-dark.svg. No dependencies; needs Node 20+ and GH_TOKEN.

import { mkdir, writeFile } from "node:fs/promises";

const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!TOKEN) {
  console.error("GH_TOKEN is not set");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// REST search is limited to 30 requests a minute and has a stricter secondary
// limit on bursts, so callers pace themselves and this retries when told to.
async function search(kind, q, page) {
  const url = `https://api.github.com/search/${kind}?q=${encodeURIComponent(q)}&per_page=100&page=${page}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: {
        authorization: `bearer ${TOKEN}`,
        accept: "application/vnd.github+json",
        "user-agent": "profile-stats",
      },
    });
    if (res.ok) return res.json();
    if ((res.status === 403 || res.status === 429) && attempt < 4) {
      await sleep((Number(res.headers.get("retry-after")) || 60) * 1000);
      continue;
    }
    throw new Error(`search/${kind} failed (${res.status}): ${await res.text()}`);
  }
}

async function gql(query, variables = {}, { partial = false } = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${TOKEN}`, "user-agent": "profile-stats" },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || (body.errors && !(partial && body.data))) {
    throw new Error(`GraphQL failed (${res.status}): ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data;
}

// ---------------------------------------------------------------- data

const CALENDAR = `contributionCalendar {
  totalContributions
  weeks { contributionDays { date contributionCount } }
}`;

async function fetchData() {
  const { viewer } = await gql(`{
    viewer {
      login
      createdAt
      contributionsCollection {
        restrictedContributionsCount
        ${CALENDAR}
        commitContributionsByRepository(maxRepositories: 100) {
          contributions { totalCount }
          repository { nameWithOwner }
        }
      }
    }
  }`);

  // One calendar per year since the account was created, for totals and streaks.
  const firstYear = new Date(viewer.createdAt).getUTCFullYear();
  const thisYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = firstYear; y <= thisYear; y++) years.push(y);
  const yearQuery = years
    .map(
      (y) => `y${y}: contributionsCollection(
        from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z"
      ) { ${CALENDAR} }`,
    )
    .join("\n");
  const perYear = (await gql(`{ viewer { ${yearQuery} } }`)).viewer;

  const languages = await fetchLanguages(viewer);

  let stars = 0;
  let cursor = null;
  do {
    const page = (
      await gql(
        `query ($cursor: String) {
          viewer {
            repositories(first: 100, after: $cursor, ownerAffiliations: OWNER, isFork: false) {
              pageInfo { hasNextPage endCursor }
              nodes { stargazerCount }
            }
          }
        }`,
        { cursor },
      )
    ).viewer.repositories;
    for (const repo of page.nodes) stars += repo.stargazerCount;
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  const days = years
    .flatMap((y) => perYear[`y${y}`].contributionCalendar.weeks)
    .flatMap((w) => w.contributionDays)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    login: viewer.login,
    lastYear: viewer.contributionsCollection.contributionCalendar,
    privateLastYear: viewer.contributionsCollection.restrictedContributionsCount,
    allTime: years.reduce((n, y) => n + perYear[`y${y}`].contributionCalendar.totalContributions, 0),
    thisYear: perYear[`y${thisYear}`].contributionCalendar.totalContributions,
    thisYearLabel: thisYear,
    firstYear,
    stars,
    streaks: streaks(days),
    languages,
  };
}

// Languages weighted by where the work of the last year landed, not by how
// much code a repository holds. A repository's weight is the number of commits
// (public repositories, from the contribution graph) or merged pull requests
// (private ones, which the graph does not itemise, from search). Each
// repository then spreads its weight over its languages by size. Only the
// language totals leave this function; repository names are never written out.
async function fetchLanguages(viewer) {
  const weights = new Map();
  for (const c of viewer.contributionsCollection.commitContributionsByRepository) {
    weights.set(c.repository.nameWithOwner, c.contributions.totalCount);
  }

  const since = new Date(Date.now() - 365 * 86400e3).toISOString().slice(0, 10);
  const q = `is:pr is:merged is:private author:${viewer.login} merged:>=${since}`;
  for (let page = 1; page <= 10; page++) {
    const res = await search("issues", q, page);
    for (const item of res.items) {
      const repo = item.repository_url.split("/repos/")[1];
      weights.set(repo, (weights.get(repo) ?? 0) + 1);
    }
    if (page * 100 >= res.total_count || res.items.length === 0) break;
    await sleep(2500);
  }

  const repos = [...weights.keys()];
  if (repos.length === 0) return [];
  const query = repos
    .map((full, i) => {
      const [owner, name] = full.split("/");
      return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }`;
    })
    .join("\n");
  // A repository that has since been deleted or hidden comes back null.
  const found = await gql(`{ ${query} }`, {}, { partial: true });

  const languages = new Map();
  repos.forEach((full, i) => {
    const edges = (found[`r${i}`]?.languages.edges ?? []).filter((e) => !IGNORED_LANGUAGES.has(e.node.name));
    const total = edges.reduce((n, e) => n + e.size, 0);
    for (const { size, node } of edges) {
      const entry = languages.get(node.name) ?? { name: node.name, color: node.color, size: 0 };
      entry.size += (weights.get(full) * size) / total;
      languages.set(node.name, entry);
    }
  });
  return [...languages.values()].sort((a, b) => b.size - a.size);
}

function streaks(days) {
  const today = new Date().toISOString().slice(0, 10);
  const past = days.filter((d) => d.date <= today);
  let longest = 0;
  let run = 0;
  for (const d of past) {
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  // A day with nothing yet does not break the current streak if it is today.
  let current = 0;
  for (let i = past.length - 1; i >= 0; i--) {
    if (past[i].contributionCount > 0) current++;
    else if (i !== past.length - 1) break;
  }
  return { current, longest };
}

// ---------------------------------------------------------------- render

const THEMES = {
  light: {
    text: "#1f2328",
    muted: "#59636e",
    border: "#d1d9e0",
    track: "#eff2f5",
    heat: ["#eff2f5", "#aceebb", "#4ac26b", "#2da44e", "#116329"],
  },
  dark: {
    text: "#f0f6fc",
    muted: "#9198a1",
    border: "#3d444d",
    track: "#212830",
    heat: ["#151b23", "#033a16", "#196c2e", "#2ea043", "#56d364"],
  },
};

const W = 800;
const PAD = 28;
const CELL = 11;
const STEP = 14;
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
// Markup and prose formats would otherwise crowd out the code.
const IGNORED_LANGUAGES = new Set(["MDX", "HTML", "CSS", "SCSS", "Jupyter Notebook", "TeX"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const fmt = (n) => n.toLocaleString("en-US");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function render(data, theme) {
  const t = THEMES[theme];
  const out = [];

  // Headline
  const privatePct = data.lastYear.totalContributions
    ? Math.round((data.privateLastYear / data.lastYear.totalContributions) * 100)
    : 0;
  out.push(
    `<text x="${PAD}" y="52" class="big">${fmt(data.lastYear.totalContributions)}</text>`,
    `<text x="${PAD}" y="74" class="muted">contributions in the last year · ${privatePct}% in private repositories</text>`,
  );

  // Stat tiles, right-aligned on the headline row
  const tiles = [
    [fmt(data.allTime), `since ${data.firstYear}`],
    [`${fmt(data.streaks.current)} d`, "current streak"],
    [`${fmt(data.streaks.longest)} d`, "longest streak"],
    [fmt(data.stars), "stars"],
  ];
  const tileW = 104;
  tiles.forEach(([value, label], i) => {
    const x = W - PAD - (tiles.length - i) * tileW + tileW;
    out.push(
      `<text x="${x}" y="50" text-anchor="end" class="num">${esc(value)}</text>`,
      `<text x="${x}" y="68" text-anchor="end" class="small">${esc(label)}</text>`,
    );
  });

  // Heatmap
  const weeks = data.lastYear.weeks;
  const counts = weeks.flatMap((w) => w.contributionDays.map((d) => d.contributionCount)).filter((c) => c > 0);
  counts.sort((a, b) => a - b);
  const q = (p) => counts[Math.min(counts.length - 1, Math.floor(p * counts.length))] ?? 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (c) => (c === 0 ? 0 : c <= cuts[0] ? 1 : c <= cuts[1] ? 2 : c <= cuts[2] ? 3 : 4);

  const gridW = weeks.length * STEP - (STEP - CELL);
  const gx = Math.round((W - gridW) / 2);
  const gy = 118;
  let lastMonth = -1;
  let lastLabelX = -100;
  weeks.forEach((week, wi) => {
    const x = gx + wi * STEP;
    const first = new Date(week.contributionDays[0].date);
    const month = first.getUTCMonth();
    if (month !== lastMonth) {
      // Skip a label that would collide with the previous one or run off the edge.
      if (x - lastLabelX >= 30 && wi < weeks.length - 2) {
        out.push(`<text x="${x}" y="${gy - 8}" class="small">${MONTHS[month]}</text>`);
        lastLabelX = x;
      }
      lastMonth = month;
    }
    for (const day of week.contributionDays) {
      const row = new Date(day.date).getUTCDay();
      out.push(
        `<rect x="${x}" y="${gy + row * STEP}" width="${CELL}" height="${CELL}" rx="2.5" fill="${t.heat[level(day.contributionCount)]}"><title>${day.date}: ${day.contributionCount}</title></rect>`,
      );
    }
  });

  // Languages
  const ly = gy + 7 * STEP + 38;
  out.push(
    `<text x="${PAD}" y="${ly - 10}" class="small">Languages by commits and merged pull requests in the last year</text>`,
  );
  const top = data.languages.slice(0, 6);
  const totalSize = top.reduce((n, l) => n + l.size, 0) || 1;
  const barW = W - PAD * 2;
  out.push(`<clipPath id="bar"><rect x="${PAD}" y="${ly}" width="${barW}" height="8" rx="4"/></clipPath>`);
  out.push(`<rect x="${PAD}" y="${ly}" width="${barW}" height="8" rx="4" fill="${t.track}"/>`);
  let bx = PAD;
  const segs = [];
  let lx = PAD;
  top.forEach((lang) => {
    const share = lang.size / totalSize;
    const w = share * barW;
    const color = lang.color ?? t.muted;
    segs.push(
      `<rect x="${bx.toFixed(1)}" y="${ly}" width="${Math.max(w - 2, 1).toFixed(1)}" height="8" fill="${color}"/>`,
    );
    bx += w;
    const label = `${lang.name} ${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;
    out.push(
      `<circle cx="${lx + 4}" cy="${ly + 27}" r="4" fill="${color}"/>`,
      `<text x="${lx + 14}" y="${ly + 31}" class="small">${esc(label)}</text>`,
    );
    lx += 14 + label.length * 5.9 + 16;
  });
  out.push(`<g clip-path="url(#bar)">${segs.join("")}</g>`);

  const H = ly + 52;
  const title = `${data.login}: ${fmt(data.lastYear.totalContributions)} contributions in the last year`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>
  text { font-family: ${FONT}; fill: ${t.text}; }
  .big { font-size: 34px; font-weight: 600; letter-spacing: -0.5px; }
  .num { font-size: 18px; font-weight: 600; }
  .muted { font-size: 13px; fill: ${t.muted}; }
  .small { font-size: 11px; fill: ${t.muted}; }
</style>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="none" stroke="${t.border}"/>
${out.join("\n")}
</svg>
`;
}

// ---------------------------------------------------------------- main

const data = await fetchData();
await mkdir("assets", { recursive: true });
for (const theme of Object.keys(THEMES)) {
  await writeFile(`assets/stats-${theme}.svg`, render(data, theme));
}
console.log(
  `${data.login}: ${data.lastYear.totalContributions} last year (${data.privateLastYear} private), ` +
    `${data.allTime} all time, streak ${data.streaks.current}/${data.streaks.longest}, ` +
    `${data.languages.length} languages`,
);
