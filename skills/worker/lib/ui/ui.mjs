import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath as defaultConfigPath, overlapsPi, resolveConfigPath } from "../config/config.mjs";
import { HttpClientError, probeModels } from "../http/http-client.mjs";
import { IS_WIN32, callerDir, envValue, resolveHome } from "../platform/io.mjs";
import { SetupError } from "../setup/setup.mjs";
import { renderHtml } from "./ui-html.mjs";
import { SESSION_COOKIE, safeEqual, parseCookies, setSecurityHeaders, sendJson, sendText, readJsonBody, buildState, } from "./ui-state.mjs";
import { handleProbeRoute, handleSaveRoute, handleConnectRoute, handleDoctorRoute, } from "./ui-routes.mjs";
const UI_USAGE = `usage: ds-worker ui [options]
  --port <n>        port on 127.0.0.1 (default: 0 = random free port)
  --no-open         do not open the browser automatically
  --config <path>   target config file (default: ${defaultConfigPath})`;
function openBrowser(url) {
    if (IS_WIN32) {
        try {
            const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
                stdio: "ignore",
                detached: true,
                windowsHide: true,
            });
            child.on("error", () => { });
            child.unref();
        }
        catch { }
        return;
    }
    const cmd = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
    if (!cmd)
        return;
    try {
        const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
        child.on("error", () => { });
        child.unref();
    }
    catch { }
}
export async function startUiServer(opts = {}) {
    return new UiServer().start(opts);
}
class UiServer {
    entryTokenUsed = false;
    boundPort = 0;
    shuttingDown = false;
    async start(opts) {
        const portRequested = opts.port ?? 0;
        const env = opts.env ?? process.env;
        const home = opts.home ?? resolveHome(env);
        const xdgConfigHome = opts.xdgConfigHome ?? envValue(env, "XDG_CONFIG_HOME") ?? "";
        const targetConfig = resolve(callerDir(), opts.configPath ?? resolveConfigPath(env, { home, xdgConfigHome }));
        if (overlapsPi(targetConfig, callerDir(), home, env)) {
            throw new SetupError(`config path (${targetConfig}) overlaps ~/.pi`, 2);
        }
        const saveEnv = home !== "" && !envValue(env, "HOME") ? { ...env, HOME: home } : env;
        const skillDir = opts.skillDir;
        const probe = opts.probeModels ?? probeModels;
        const doctorScript = opts.doctorScript ?? fileURLToPath(new URL("../ds-doctor.mjs", import.meta.url));
        const entryToken = randomBytes(32).toString("hex");
        const sessionToken = randomBytes(32).toString("hex");
        const csrfToken = randomBytes(32).toString("hex");
        const routeContext = {
            targetConfig, home, xdgConfigHome, skillDir, env, saveEnv, probe, doctorScript,
            counters: { activeProbes: 0, activeDoctors: 0 },
        };
        const routes = new Map([
            ["/api/probe", handleProbeRoute],
            ["/api/save", handleSaveRoute],
            ["/api/connect", handleConnectRoute],
            ["/api/doctor", handleDoctorRoute],
            ["/api/shutdown", (_context, res) => {
                    const triggerShutdown = () => {
                        if (this.shuttingDown)
                            return;
                        this.shuttingDown = true;
                        setTimeout(() => {
                            server.close();
                            server.closeAllConnections?.();
                        }, 20).unref();
                    };
                    res.once("finish", triggerShutdown);
                    res.once("close", triggerShutdown);
                    res.setHeader("Connection", "close");
                    sendJson(res, 200, { ok: true });
                }],
        ]);
        const server = createServer(async (req, res) => {
            try {
                const expectedHost = `127.0.0.1:${this.boundPort}`;
                if (req.headers.host !== expectedHost) {
                    sendText(res, 403, "Forbidden: invalid Host header");
                    return;
                }
                const rawUrl = req.url ?? "/";
                if (!rawUrl.startsWith("/")
                    || rawUrl.startsWith("//")
                    || rawUrl.startsWith("/\\")
                    || /[\x00-\x1f\x7f]/.test(rawUrl)) {
                    sendJson(res, 400, { error: "Bad Request: invalid request target" });
                    return;
                }
                let reqUrl;
                try {
                    reqUrl = new URL(rawUrl, `http://${expectedHost}`);
                }
                catch {
                    sendJson(res, 400, { error: "Bad Request: malformed URL" });
                    return;
                }
                if (reqUrl.host !== expectedHost) {
                    sendJson(res, 400, { error: "Bad Request: invalid request target" });
                    return;
                }
                const cookies = parseCookies(req.headers.cookie);
                const hasValidCookie = safeEqual(cookies[SESSION_COOKIE] ?? "", sessionToken);
                if (req.method === "GET" && reqUrl.pathname === "/") {
                    const tokenParam = reqUrl.searchParams.get("token");
                    if (tokenParam !== null) {
                        if (this.entryTokenUsed || !safeEqual(tokenParam, entryToken)) {
                            sendText(res, 403, "Forbidden: invalid or already-used token");
                            return;
                        }
                        this.entryTokenUsed = true;
                        setSecurityHeaders(res);
                        res.statusCode = 302;
                        res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`);
                        res.setHeader("Location", "/");
                        res.end();
                        return;
                    }
                    if (!hasValidCookie) {
                        sendText(res, 403, "Forbidden: open the tokenized URL printed by ds-worker ui");
                        return;
                    }
                    sendText(res, 200, renderHtml(csrfToken), "text/html; charset=utf-8");
                    return;
                }
                if (!reqUrl.pathname.startsWith("/api/")) {
                    sendText(res, 404, "Not found");
                    return;
                }
                const headerToken = typeof req.headers["x-ds-token"] === "string" ? req.headers["x-ds-token"] : "";
                if (!hasValidCookie || !safeEqual(headerToken, csrfToken)) {
                    sendJson(res, 403, { error: "Forbidden: missing or invalid session token" });
                    return;
                }
                if (req.method === "POST") {
                    const origin = req.headers.origin;
                    if (origin !== undefined && origin !== `http://${expectedHost}`) {
                        sendJson(res, 403, { error: "Forbidden: cross-origin request rejected" });
                        return;
                    }
                }
                if (req.method === "GET" && reqUrl.pathname === "/api/state") {
                    sendJson(res, 200, buildState(targetConfig, home, xdgConfigHome, skillDir, env));
                    return;
                }
                if (req.method !== "POST") {
                    sendJson(res, 405, { error: "Method not allowed" });
                    return;
                }
                const parsed = await readJsonBody(req);
                if (!parsed.ok) {
                    sendJson(res, parsed.status, { error: parsed.error });
                    return;
                }
                const body = parsed.data;
                const route = routes.get(reqUrl.pathname);
                if (route) {
                    await route(routeContext, res, body);
                    return;
                }
                sendJson(res, 404, { error: "Not found" });
            }
            catch (error) {
                if (error instanceof SetupError) {
                    const status = error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS" ? 403 : 400;
                    sendJson(res, status, { error: error.message });
                    return;
                }
                if (error instanceof HttpClientError) {
                    sendJson(res, 400, { error: error.message });
                    return;
                }
                sendJson(res, 500, { error: "Internal server error" });
            }
        });
        await new Promise((resolvePromise, rejectPromise) => {
            server.once("error", rejectPromise);
            server.listen(portRequested, "127.0.0.1", () => {
                server.off("error", rejectPromise);
                resolvePromise();
            });
        });
        const addr = server.address();
        if (!addr || typeof addr === "string") {
            server.close();
            throw new Error("failed to bind UI server on 127.0.0.1");
        }
        this.boundPort = addr.port;
        const baseUrl = `http://127.0.0.1:${this.boundPort}`;
        const entryUrl = `${baseUrl}/?token=${entryToken}`;
        const close = () => new Promise((resolvePromise) => {
            server.close(() => resolvePromise());
            server.closeAllConnections?.();
        });
        return { server, port: this.boundPort, baseUrl, entryUrl, sessionToken: entryToken, close };
    }
}
export async function runUi(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    let port = opts.port ?? 0;
    let noOpen = opts.noOpen ?? false;
    let cfgPath = opts.configPath;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "-h" || arg === "--help") {
            stdout.write(`${UI_USAGE}\n`);
            return 0;
        }
        if (arg === "--no-open") {
            noOpen = true;
            continue;
        }
        if (arg === "--port") {
            const raw = argv[i + 1] ?? "";
            i += 1;
            const n = Number(raw);
            if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 65535) {
                stderr.write("ds-worker ui: --port must be an integer between 0 and 65535\n");
                return 2;
            }
            port = n;
            continue;
        }
        if (arg === "--config") {
            const raw = argv[i + 1] ?? "";
            i += 1;
            if (raw === "" || raw.startsWith("--") || raw === "-h") {
                stderr.write("ds-worker ui: missing value for --config\n");
                return 2;
            }
            cfgPath = raw;
            continue;
        }
        const safe = arg.includes("=") ? `${arg.slice(0, arg.indexOf("="))}=...` : arg;
        stderr.write(`ds-worker ui: unknown option '${safe}'\n`);
        return 2;
    }
    let running;
    try {
        running = await startUiServer({ ...opts, port, configPath: cfgPath, noOpen });
    }
    catch (error) {
        stderr.write(`ds-worker ui: ${error instanceof Error ? error.message : String(error)}\n`);
        return error instanceof SetupError ? error.exitCode : 1;
    }
    stdout.write(`ds-worker ui listening on ${running.baseUrl} (127.0.0.1 only)\n`);
    stdout.write(`Open in browser: ${running.entryUrl}\n`);
    stdout.write("Press Ctrl+C (or click Shutdown UI) to stop.\n");
    if (!noOpen)
        openBrowser(running.entryUrl);
    await new Promise((resolvePromise) => {
        const onStop = () => { void running.close().finally(resolvePromise); };
        process.once("SIGINT", onStop);
        process.once("SIGTERM", onStop);
        running.server.once("close", () => {
            process.off("SIGINT", onStop);
            process.off("SIGTERM", onStop);
            resolvePromise();
        });
    });
    return 0;
}
