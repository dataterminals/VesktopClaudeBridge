/*
 * VesktopClaudeBridge — Equicord/Vencord userplugin
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Main-process half: a discord:// link lands on its message even when Vesktop
 * is already running.
 *
 * Windows hands discord:// to `vesktop.exe "%1"`, which Vesktop re-registers
 * on every launch. A cold start already works: Vesktop loads
 * discord.com/<path> from that argument. The gap is a warm start. The new
 * process loses the single-instance lock and quits, and the running one gets
 * `second-instance` with the link in its argv. Before 1.6.9 Vesktop only
 * focuses the window there, so the link is dropped and you land wherever you
 * already were. 1.6.9 fixed this upstream (openDeepLink, which calls
 * NavigationRouter the same way), so on those versions this stands down rather
 * than navigate twice.
 *
 * No sidecar, socket or registry is involved. The link never leaves the client,
 * so it works the same with every sidecar stopped.
 *
 * Equicord bundles a userplugin's native.ts into the main process
 * (globNativesPlugin in its build.mjs). That's the only reason this file
 * exists. Its top-level code runs once, when Vesktop loads the Vencord main,
 * so a change here needs a full Vesktop restart: Ctrl+R reloads the renderer
 * and leaves this as it was.
 *
 * It exports nothing. Every export from a native.ts becomes an IPC handler the
 * renderer can call, and nothing here needs calling.
 */

import { app, BrowserWindow, type WebContents } from "electron";
import { appendFileSync, mkdirSync, statSync, writeFileSync } from "fs";
import { join } from "path";

const PLUGIN_NAME = "VesktopClaudeBridge";

/** The main window's origin. Popouts and the splash screen never match it. */
const DISCORD_ORIGIN = /^https:\/\/(?:(?:ptb|canary)\.)?discord\.com$/;

/**
 * How long a link waits for the client to be ready to route it.
 *
 * A link clicked while Vesktop is still on its splash screen reaches a window
 * with no Vencord in it yet. Twenty tries half a second apart outlasts a normal
 * startup without letting a stuck one queue navigations forever.
 */
const READY_TRIES = 20;
const READY_RETRY_MS = 500;

/** A log that's never read can't fill a disk. */
const LOG_CAP_BYTES = 64 * 1024;

/*
 * Beside the sidecar's config, so everything the bridge writes is in one
 * folder. It holds ids and outcomes and never message content; a link only
 * carries ids anyway.
 */
const logDir = join(app.getPath("appData"), "vesktop-claude-bridge");
const logFile = join(logDir, "deeplinks.log");

function log(line: string): void {
    const entry = `${new Date().toISOString()} ${line}\n`;
    console.log(`[${PLUGIN_NAME}] ${line}`);
    try {
        mkdirSync(logDir, { recursive: true });
        let size = 0;
        try {
            size = statSync(logFile).size;
        } catch {
            // No log yet.
        }
        if (size > LOG_CAP_BYTES) writeFileSync(logFile, entry);
        else appendFileSync(logFile, entry);
    } catch {
        // A log that can't be written must never cost the navigation.
    }
}

/**
 * Whether the host already routes a warm discord:// link itself.
 *
 * Vesktop 1.6.9 added openDeepLink. Anything else, Equibop included, is left
 * to this file; a second transitionTo to the same path lands on the same
 * message, so guessing wrong about an unknown host costs nothing.
 */
function hostRoutesLinks(): boolean {
    if (!/^vesktop$/i.test(app.getName())) return false;
    const [major = 0, minor = 0, patch = 0] = app.getVersion().split(".").map(n => Number.parseInt(n, 10) || 0);
    if (major !== 1) return major > 1;
    if (minor !== 6) return minor > 6;
    return patch >= 9;
}

/**
 * `discord://-/channels/g/c/m` -> `/channels/g/c/m`.
 *
 * The host is usually `-`, but some links leave it empty (`discord:///...`)
 * and `URL` puts the path in `pathname` either way. This is the same parse
 * Vesktop does at a cold start, so a link that works cold also works warm.
 */
function linkPath(arg: string): string | null {
    let url: URL;
    try {
        url = new URL(arg);
    } catch {
        return null;
    }
    const path = url.pathname;
    // A bare `discord://` means "open Discord". Vesktop's own handler has
    // already focused the window, so that's done.
    if (!path || path === "/") return null;
    return path;
}

function mainContents(): WebContents | null {
    for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        const contents = win.webContents;
        let url: URL;
        try {
            url = new URL(contents.getURL());
        } catch {
            continue;
        }
        if (!DISCORD_ORIGIN.test(url.origin)) continue;
        if (url.pathname.startsWith("/popout")) continue;
        return contents;
    }
    return null;
}

/*
 * Runs in the page, where window.Vencord lives. The path goes in through
 * JSON.stringify, so the URL can't inject script, however odd it is.
 *
 * It refuses with the plugin switched off. This file loads whether or not the
 * plugin is enabled, and switching the plugin off should switch all of it off.
 */
function routeScript(path: string): string {
    return `(() => {
        const V = window.Vencord;
        if (!V?.Plugins?.isPluginEnabled || !V.Webpack?.Common) return "not-ready";
        if (!V.Plugins.isPluginEnabled(${JSON.stringify(PLUGIN_NAME)})) return "plugin-off";
        const router = V.Webpack.Common.NavigationRouter;
        if (typeof router?.transitionTo !== "function") return "not-ready";
        router.transitionTo(${JSON.stringify(path)});
        return "ok";
    })()`;
}

async function route(path: string): Promise<void> {
    for (let attempt = 1; attempt <= READY_TRIES; attempt++) {
        const contents = mainContents();
        let outcome = "no-window";
        if (contents) {
            try {
                outcome = String(await contents.executeJavaScript(routeScript(path)));
            } catch (err) {
                outcome = `error: ${err instanceof Error ? err.message : String(err)}`;
            }
        }
        if (outcome !== "not-ready" && outcome !== "no-window") {
            log(`${path} -> ${outcome}`);
            return;
        }
        await new Promise(resolve => setTimeout(resolve, READY_RETRY_MS));
    }
    log(`${path} -> gave up, the client never became ready`);
}

if (hostRoutesLinks()) {
    log(`${app.getName()} ${app.getVersion()} routes discord:// links itself; standing down`);
} else {
    app.on("second-instance", (_event, argv) => {
        const link = argv.find(arg => arg.toLowerCase().startsWith("discord://"));
        if (!link) return;
        const path = linkPath(link);
        if (!path) return;
        void route(path);
    });
}
