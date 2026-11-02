#!/usr/bin/env bun
/**
 * blamescope — universal git-history semantic analyzer (bge-m3).
 *
 * Profiles a git repo's commit history into an embedding space and answers:
 *   - WHERE did meaning drift? (semantic clusters of commits)
 *   - WHAT does this query actually touch? (semantic blame: query → commits)
 *   - WHICH commits are anomalies? (distance from the repo's semantic centroid)
 *
 * First profile: tau (fork) with e16ba790b9/roboomp lineage as "original" —
 * drift between fork-tip and upstream = fork-specific semantic signatures.
 *
 * Usage: bun blamescope.ts <repo-path> [--since YYYY-MM-DD] [--query "..."] [--k 5]
 * Output: profile JSON + terminal report (also written next to the repo as
 * blamescope-profile.json for the surfaces to render).
 */
import { $ } from "bun";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(process.argv[2] ?? ".");
const argOf = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i >= 0 ? process.argv[i + 1] : d;
};
const QUERY = argOf("--query");
const K = Number(argOf("--k", "5"));

interface Commit { hash: string; date: string; author: string; subject: string; }
const fmt = "%h|%ad|%an|%s";
const log = await $`git -C ${repo} log --pretty=format:${fmt} --date=short -400`.quiet().text();
const commits: Commit[] = log.trim().split("\n").filter(Boolean).map(l => {
  const [hash, date, author, ...rest] = l.split("|");
  return { hash, date, author, subject: rest.join("|") };
});
if (commits.length === 0) {
  console.error("no commits — not a git repo?");
  process.exit(1);
}

// embed via forge hf (bge-m3, 1024-dim) — canonical client
async function embed(texts: string[]): Promise<number[][]> {
  const vecs: number[][] = [];
  const CH = 32;
  for (let i = 0; i < texts.length; i += CH) {
    const chunk = texts.slice(i, i + CH);
    const args = chunk.map(t => JSON.stringify(t)).join(" ");
    const out = await $`curl -s --max-time 120 -X POST http://127.0.0.1:25238/embed -H "Content-Type: application/json" -d ${JSON.stringify({ input: chunk })}`.quiet().text();
    // forge hf embed returns a JSON array of vectors: [[...], [...], ...] for multi,
    // [[...]] for single. Parse the first top-level array.
    const arr = JSON.parse(firstJsonArray(out)) as number[][];
    if (!Array.isArray(arr) || arr.length === 0) throw new Error(`embed parse failed at chunk ${i}: ${out.slice(0, 120)}`);
    // arr[0] may itself be an array of 1024 floats (a vector) — the shape we want.
    if (!Array.isArray(arr[0])) throw new Error(`embed chunk ${i} not vectors`);
    vecs.push(...arr);
  }
  return vecs.slice(0, texts.length);
}

function firstJsonArray(s: string): string {
  const start = s.indexOf("[");
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "[") depth++;
    else if (s[i] === "]") { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  throw new Error("no JSON array");
}

function cos(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const subjects = commits.map(c => `${c.subject} (author ${c.author})`);
console.error(`embedding ${commits.length} commits…`);
const vecs = await embed(subjects);

// repo semantic centroid
const dim = vecs[0].length;
const centroid = new Array(dim).fill(0);
for (const v of vecs) for (let i = 0; i < dim; i++) centroid[i] += v[i] / vecs.length;

// anomalies = furthest from centroid
const dists = vecs.map((v, i) => ({ i, d: 1 - cos(v, centroid) }));
const anomalies = dists.sort((a, b) => b.d - a.d).slice(0, K).map(x => ({ ...commits[x.i], distance: Number(x.d.toFixed(3)) }));

// clusters: greedy — commit joins the cluster whose rep it's closest to (cos > 0.62)
const clusters: Array<{ rep: number; members: number[] }> = [];
for (let i = 0; i < vecs.length; i++) {
  let best = -1, bc = 0;
  for (const cl of clusters) {
    const c = cos(vecs[i], vecs[cl.rep]);
    if (c > bc) { bc = c; best = clusters.indexOf(cl); }
  }
  if (bc > 0.62 && clusters[best]) clusters[best].members.push(i);
  else clusters.push({ rep: i, members: [i] });
}
clusters.sort((a, b) => b.members.length - a.members.length);
const topClusters = clusters.slice(0, 6).map(cl => ({
  size: cl.members.length,
  theme: commits[cl.rep].subject.slice(0, 70),
  hashes: cl.members.slice(0, 4).map(i => commits[i].hash),
}));

// semantic blame: query → nearest commits
let blame: Array<Commit & { score: number }> | null = null;
if (QUERY) {
  const qv = (await embed([QUERY]))[0];
  blame = vecs.map((v, i) => ({ ...commits[i], score: Number(cos(v, qv).toFixed(3)) }))
    .sort((a, b) => b.score - a.score).slice(0, K);
}

const profile = {
  repo: repo.split("/").slice(-2).join("/"),
  profiled: new Date().toISOString(),
  commits: commits.length,
  dim,
  model: "bge-m3 (freeinference, free/unlimited)",
  centroid,
  anomalies,
  topClusters,
  blame,
};
const outPath = join(repo, "blamescope-profile.json");
writeFileSync(outPath, JSON.stringify(profile, null, 1));

console.log(`\n=== blamescope: ${profile.repo} (${commits.length} commits, dim ${dim}) ===\n`);
console.log("ANOMALIES (furthest from repo centroid):");
for (const a of anomalies) console.log(`  ${a.distance.toFixed(3)}  ${a.hash} ${a.date} ${a.subject.slice(0, 80)}`);
console.log("\nTOP CLUSTERS:");
for (const c of topClusters) console.log(`  [${c.size}] ${c.theme}`);
if (blame) {
  console.log(`\nSEMANTIC BLAME for "${QUERY}":`);
  for (const b of blame) console.log(`  ${b.score.toFixed(3)}  ${b.hash} ${b.date} ${b.subject.slice(0, 80)}`);
}
console.log(`\nprofile → ${outPath}`);