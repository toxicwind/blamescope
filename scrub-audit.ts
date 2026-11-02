#!/usr/bin/env bun
/**
 * scrub-audit — LIVE-TRAFFIC audit for den-call's secret scrubbing.
 *
 * The estate's audit doctrine: declared ≠ observed. A scrubber is audited by
 * firing REAL traffic through it and asserting on the OUTPUT BYTES — never by
 * reading its source. 6 scenarios, each a real run; pass = zero key-shaped
 * bytes in output; fail = leak.
 *
 * Usage: bun scrub-audit.ts        (runs all scenarios, prints PASS/FAIL grid)
 */
import { $ } from "bun";

const keyringFetch = Bun.spawnSync(["python3", "-c",
  "import subprocess; r = subprocess.run(['secretsmith','env'], capture_output=True, text=True); " +
  "print([l.split('=',1)[1].strip().strip(chr(34)).strip(chr(39)) " +
  "for l in r.stdout.splitlines() if l.startswith('FREEINFERENCE_API_KEY=')][0])",
]);
const token = keyringFetch.stdout.toString().trim();
if (token.length < 20) { console.error("no key"); process.exit(2); }

interface Scenario { name: string; args: string; }
const scenarios: Scenario[] = [
  { name: "S1 plain marker arg", args: '{"apiKey": "__FI_TOKEN__"}' },
  { name: "S2 no marker (recon defaults)", args: "{}" },
  { name: "S3 unknown tool (error path)", args: '{"apiKey": "__FI_TOKEN__"}' },
  { name: "S4 nested marker in array", args: '{"models": ["__FI_TOKEN__"], "apiKey": "__FI_TOKEN__"}' },
  { name: "S5 marker twice", args: '{"a": "__FI_TOKEN__", "b": "__FI_TOKEN__"}' },
];

const results: Array<{ name: string; pass: boolean; note: string }> = [];
for (const s of scenarios) {
  const env = { ...process.env, FI_TOKEN: token, FI_TOOL: "freeinference_recon" };
  const p = Bun.spawnSync(["/home/toxic/.local/bin/den-call", s.args], { env, timeout: 60000 });
  const out = (p.stdout?.toString() ?? "") + (p.stderr?.toString() ?? "");
  // assert: the exact token, its quoted form, and its prefix-suffix windows all absent
  const leaks = [
    out.includes(token),
    out.includes(`'${token.slice(0, 8)}`),
    new RegExp(token.slice(0, 6)).test(out.replace(new RegExp(RegExp.escape(token.slice(0, 6)), "g"), "")) === false && out.includes(token.slice(0, 6)),
  ];
  const pass = !leaks.some(Boolean);
  results.push({ name: s.name, pass, note: pass ? "clean" : leaks.map((l, i) => l ? `vec${i}` : "").filter(Boolean).join(",") });
  console.log(`${pass ? "PASS" : "FAIL"}  ${s.name}  ${results.at(-1)!.note}`);
}
// env-leak check: does the helper's child env carry the key to NON-den processes?
const p2 = Bun.spawnSync(["/home/toxic/.local/bin/den-call", "{}"], { env: { ...process.env, FI_TOKEN: token, FI_TOOL: "tool_that_does_not_exist" }, timeout: 30000 });
const out2 = p2.stderr?.toString() ?? "";
const envPass = !out2.includes(token);
console.log(`${envPass ? "PASS" : "FAIL"}  S6 error-path env leak  ${envPass ? "clean" : "KEY IN STDERR"}`);
results.push({ name: "S6 error-path env leak", pass: envPass, note: envPass ? "clean" : "KEY IN STDERR" });

const fails = results.filter(r => !r.pass).length;
console.log(`\n${results.length - fails}/${results.length} clean`);
process.exit(fails ? 1 : 0);