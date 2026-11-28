// Keeps the Content-Security-Policy hashes in pages/**/*.html in step with
// their inline <script> and <style>.
//
// GitHub Pages can't send headers, so each page carries its CSP in a <meta>
// tag and allows only its own inline script and style, by hash. Edit the
// script or style and the old hash blocks it: the page loads and does nothing.
//
//   node scripts/pages-csp.mjs          rewrite the hashes
//   node scripts/pages-csp.mjs --check  exit 1 if any are stale (publish-pages.mjs runs this)

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "pages");
const check = process.argv.includes("--check");

function htmlFiles(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return htmlFiles(path);
        return entry.name.endsWith(".html") ? [path] : [];
    });
}

function hashOf(html, tag) {
    const blocks = [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))];
    if (blocks.length === 0) return null;
    if (blocks.length > 1) throw new Error(`more than one <${tag}>; the CSP holds one hash per kind`);
    return "sha256-" + createHash("sha256").update(blocks[0][1], "utf8").digest("base64");
}

let stale = 0;
for (const file of htmlFiles(root)) {
    const html = readFileSync(file, "utf8");
    let next = html;
    for (const [tag, directive] of [["script", "script-src"], ["style", "style-src"]]) {
        const hash = hashOf(html, tag);
        if (!hash) continue;
        const pattern = new RegExp(`${directive} '[^']*'`);
        if (!pattern.test(next)) throw new Error(`${file}: has a <${tag}> but no ${directive} in its CSP`);
        next = next.replace(pattern, `${directive} '${hash}'`);
    }
    if (next === html) continue;
    stale++;
    if (check) console.error(`stale CSP hash: ${file}`);
    else {
        writeFileSync(file, next);
        console.log(`updated ${file}`);
    }
}

if (check && stale) process.exit(1);
