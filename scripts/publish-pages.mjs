// Publishes pages/ to the gh-pages branch, which GitHub Pages serves as
// https://dataterminals.github.io/VesktopClaudeBridge/.
//
// Only pages/ goes out: the branch is pages/'s committed tree and nothing
// else, built with git plumbing, so the checkout never switches branches.
// It refuses stale CSP hashes (a stale hash makes a page load and do nothing)
// and uncommitted changes in pages/ (what's published is what's committed).
//
//   node scripts/publish-pages.mjs

import { execFileSync } from "node:child_process";
import { join } from "node:path";

const repoRoot = join(import.meta.dirname, "..");
const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();

execFileSync(process.execPath, [join(import.meta.dirname, "pages-csp.mjs"), "--check"], { stdio: "inherit" });

if (git("status", "--porcelain", "--", "pages")) {
    console.error("pages/ has uncommitted changes. Commit them first: what's published is what's committed.");
    process.exit(1);
}

const tree = git("rev-parse", "HEAD:pages");

let parent = "";
try {
    // Quiet: on the first publish there's no gh-pages, and git's "couldn't
    // find remote ref" would read like a failure.
    execFileSync("git", ["fetch", "--quiet", "origin", "refs/heads/gh-pages"], { cwd: repoRoot, stdio: "ignore" });
    parent = git("rev-parse", "--verify", "--quiet", "FETCH_HEAD");
} catch {
    // No gh-pages yet: this is the first publish.
}

if (parent && git("rev-parse", `${parent}^{tree}`) === tree) {
    console.log("gh-pages already matches pages/ at HEAD; nothing to publish.");
    process.exit(0);
}

const head = git("rev-parse", "--short", "HEAD");
const commit = git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `Publish pages/ from ${head}`);
git("push", "--quiet", "origin", `${commit}:refs/heads/gh-pages`);
console.log(`published pages/ from ${head} as gh-pages ${commit.slice(0, 7)}`);
