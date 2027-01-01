import { readFileSync, writeFileSync, unlinkSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const CONFLICT_RE = /^(<<<<<<<|=======|>>>>>>>)/m;

// 1. Verifikasi file statis Cloudflare Pages di docs/
const indexPath = "docs/index.html";
const headersPath = "docs/_headers";
assert(existsSync(indexPath), `${indexPath} tidak ditemukan.`);
assert(existsSync(headersPath), `${headersPath} tidak ditemukan.`);

const html = readFileSync(indexPath, "utf8");
assert(!CONFLICT_RE.test(html), `Marker konflik merge ditemukan di ${indexPath}!`);

// 2. Verifikasi section utama & elemen penting UI
const requiredIds = [
  "sec-rup",
  "sec-realisasi",
  "sec-sandingan",
  "sec-gabungan",
  "sec-efisiensi",
  "sec-rekap",
  "sec-upload",
  "sec-kualitas",
  "sec-penyedia",
];
for (const id of requiredIds) {
  assert(html.includes(`id="${id}"`), `Section wajib #${id} hilang dari ${indexPath}.`);
}
assert(html.includes("const SCRIPT_URL"), "Konfigurasi SCRIPT_URL tidak ditemukan.");

// 3. Validasi sintaks semua blok <script> inline dengan node --check
const scriptMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
assert(scriptMatches.length > 0, "Tidak ada blok <script> inline ditemukan.");

scriptMatches.forEach((m, i) => {
  const tmpFile = join(tmpdir(), `sate_ci_script_${process.pid}_${i}.js`);
  try {
    writeFileSync(tmpFile, m[1], "utf8");
    execFileSync(process.execPath, ["--check", tmpFile], { stdio: "pipe" });
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString() : err.message;
    throw new Error(`Syntax error pada blok <script> #${i + 1}:\n${stderr}`);
  } finally {
    try { unlinkSync(tmpFile); } catch {}
  }
});

// 4. Cek bebas marker konflik pada Edge Function Supabase
function walkTs(dir) {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkTs(p);
    else if (ent.name.endsWith(".ts")) {
      const content = readFileSync(p, "utf8");
      assert(!CONFLICT_RE.test(content), `Marker konflik merge ditemukan di ${p}!`);
    }
  }
}
walkTs("supabase/functions/dashboard-api");

console.log(
  `CI OK: ${indexPath} (${html.length} chars, ${scriptMatches.length} script inline valid), ${headersPath} ada, tanpa marker konflik.`
);
