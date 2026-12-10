import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import readline from "node:readline";
import { createAuthStore } from './auth-store.mjs';

const port = Number(process.env.PORT || 10000);
const bridgeKey = process.env.BRIDGE_KEY || "";
const codexHome = process.env.CODEX_HOME || "/data/codex";
const proxyPort = Number(process.env.CODEX_PROXY_PORT || 3466);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || ".chatgpt.site")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

if (bridgeKey.length < 24) {
  console.error("BRIDGE_KEY must be at least 24 characters.");
  process.exit(1);
}

await mkdir(codexHome, { recursive: true });
const authStore = createAuthStore({home:codexHome,key:bridgeKey,url:'https://sanctuary-pwa.xuan770728.workers.dev/api/codex/auth-state'});
await authStore.restore();
authStore.start();
void authStore.backup();

let proxyProcess = null;
let shuttingDown = false;
let restartTimer = null;

const loginState = {
  status: "idle",
  verificationUrl: null,
  userCode: null,
  loginId: null,
  planType: null,
  error: null,
  updatedAt: new Date().toISOString(),
};

let loginSession = null;
let rateLimitsCache = null;
let rateLimitsCacheAt = 0;
let rateLimitsPromise = null;

function setLoginState(update) {
  Object.assign(loginState, update, { updatedAt: new Date().toISOString() });
}

function startProxy() {
  if (shuttingDown || proxyProcess) return;

  proxyProcess = spawn(
    "node",
    ["/opt/codex-proxy/dist/server/standalone.js", String(proxyPort)],
    {
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        CODEX_PROXY_HOST: "127.0.0.1",
        CODEX_PROXY_PORT: String(proxyPort),
        // Keep model receipts in logs, without dumping messages or credentials.
        CODEX_PROXY_DEBUG: "0",
        CODEX_PROXY_TRACE: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  proxyProcess.stdout.on("data", (chunk) => {
    process.stdout.write(`[codex-proxy] ${chunk}`);
  });
  proxyProcess.stderr.on("data", (chunk) => {
    process.stderr.write(`[codex-proxy] ${chunk}`);
  });
  proxyProcess.on("exit", (code, signal) => {
    console.error(`[codex-proxy] exited code=${code} signal=${signal}`);
    proxyProcess = null;
    if (!shuttingDown) restartTimer = setTimeout(startProxy, 2000);
  });
}

function keyMatches(candidate) {
  if (!candidate) return false;
  const expected = createHash("sha256").update(bridgeKey).digest();
  const actual = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(expected, actual);
}

function requestKey(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const apiKey = req.headers["x-api-key"];
  return Array.isArray(apiKey) ? apiKey[0] : apiKey || "";
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return allowedOrigins.some((rule) => {
      if (rule.startsWith(".")) return url.hostname.endsWith(rule);
      return origin === rule;
    });
  } catch {
    return false;
  }
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization,Content-Type,X-API-Key,X-Codex-Proxy-Session-Key,X-Codex-Proxy-Session-Mode",
    );
  }
}

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        reject(new Error("request_too_large"));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function checkLoginStatus() {
  return new Promise((resolve) => {
    execFile(
      "codex",
      ["login", "status"],
      { env: { ...process.env, CODEX_HOME: codexHome }, timeout: 15000 },
      (error, stdout, stderr) => {
        const output = `${stdout || ""}\n${stderr || ""}`;
        resolve({
          authenticated: !error && /Logged in using ChatGPT/i.test(output),
        });
      },
    );
  });
}

class LoginSession {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn("codex", ["app-server", "--listen", "stdio://"], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) console.error(`[codex-login] ${text}`);
    });

    this.proc.on("exit", (code, signal) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`app_server_exited_${code ?? signal ?? "unknown"}`));
      }
      this.pending.clear();
      if (loginSession === this) loginSession = null;
      if (loginState.status === "starting" || loginState.status === "pending") {
        setLoginState({ status: "failed", error: "登录进程意外退出" });
      }
    });

    const lines = readline.createInterface({ input: this.proc.stdout });
    lines.on("line", (line) => this.onMessage(line));
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const payload = { method, id, params };
    return new Promise((resolve, reject) => {
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('login_request_timeout'));},20000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  onMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.id != null && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || "app_server_error"));
      else pending.resolve(message.result);
      return;
    }

    if (message.method === "account/login/completed") {
      const params = message.params || {};
      if (params.success) {
        setLoginState({ status: "authenticated", error: null });
        void authStore.backup();
      } else {
        setLoginState({ status: "failed", error: params.error || "登录未完成" });
      }
    }

    if (message.method === "account/updated") {
      const params = message.params || {};
      if (params.authMode === "chatgpt") {
        setLoginState({ status: "authenticated", planType: params.planType || null, error: null });
      }
    }
  }

  async begin() {
    await this.send("initialize", {
      clientInfo: {
        name: "ours_codex_bridge",
        title: "OURS Codex Bridge",
        version: "1.0.0",
      },
    });
    this.notify("initialized", {});
    const result = await this.send("account/login/start", { type: "chatgptDeviceCode" });
    setLoginState({
      status: "pending",
      verificationUrl: result.verificationUrl,
      userCode: result.userCode,
      loginId: result.loginId,
      error: null,
    });
    return loginState;
  }

  close() {
    if (!this.proc.killed) this.proc.kill("SIGTERM");
  }
}

class AppServerSession {
  constructor(label = "codex-rpc") {
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.proc = spawn("codex", ["app-server", "--listen", "stdio://"], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) console.error(`[${this.label}] ${text}`);
    });
    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new Error(`app_server_exited_${code ?? signal ?? "unknown"}`));
      }
      this.pending.clear();
    });

    const lines = readline.createInterface({ input: this.proc.stdout });
    lines.on("line", (line) => this.onMessage(line));
  }

  onMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id == null || !this.pending.has(message.id)) return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || "app_server_error"));
    else pending.resolve(message.result);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("app_server_closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    });
  }

  notify(method, params = {}) {
    if (!this.closed) this.proc.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  async initialize() {
    await this.send("initialize", {
      clientInfo: {
        name: "ours_codex_bridge",
        title: "OURS Codex Bridge",
        version: "1.1.0",
      },
    });
    this.notify("initialized", {});
  }

  close() {
    this.closed = true;
    if (!this.proc.killed) this.proc.kill("SIGTERM");
  }
}

async function readRateLimits({ force = false } = {}) {
  const now = Date.now();
  if (!force && rateLimitsCache && now - rateLimitsCacheAt < 45_000) return rateLimitsCache;
  if (rateLimitsPromise) return rateLimitsPromise;

  rateLimitsPromise = (async () => {
    const session = new AppServerSession("codex-usage");
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error("rate_limits_timeout")), 15_000).unref();
    });
    try {
      const payload = await Promise.race([
        (async () => {
          await session.initialize();
          return session.send("account/rateLimits/read", {});
        })(),
        timeout,
      ]);
      rateLimitsCache = payload || {};
      rateLimitsCacheAt = Date.now();
      return rateLimitsCache;
    } finally {
      session.close();
    }
  })();

  try {
    return await rateLimitsPromise;
  } finally {
    rateLimitsPromise = null;
  }
}

async function startLogin() {
  const current = await checkLoginStatus();
  if (current.authenticated) {
    setLoginState({ status: "authenticated", error: null });
    return loginState;
  }
  if (loginSession && ["starting", "pending"].includes(loginState.status) && Date.now()-Date.parse(loginState.updatedAt)<8*60000) return loginState;

  if (loginSession) loginSession.close();
  setLoginState({
    status: "starting",
    verificationUrl: null,
    userCode: null,
    loginId: null,
    planType: null,
    error: null,
  });
  loginSession = new LoginSession();
  try {
    return await loginSession.begin();
  } catch (error) {
    setLoginState({ status: "failed", error: error.message || "无法开始登录" });
    loginSession.close();
    throw error;
  }
}

function proxyRequest(req, res) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.authorization;
  delete headers.cookie;
  delete headers["x-api-key"];
  delete headers.origin;

  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: proxyPort,
      path: req.url,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const responseHeaders = { ...upstreamRes.headers };
      delete responseHeaders["access-control-allow-origin"];
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    if (!res.headersSent) json(res, 502, { error: { message: "Codex bridge is starting", detail: error.code } });
    else res.destroy(error);
  });
  upstream.setTimeout(180000, () => upstream.destroy(new Error('upstream_timeout')));
  res.once('close', () => { if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
}

const setupPage = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>OURS · Codex 登录</title><style>
:root{color-scheme:light;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}body{margin:0;min-height:100vh;background:linear-gradient(145deg,#eef3ff,#fff1f6);color:#25232a;display:grid;place-items:center}.card{width:min(88vw,430px);background:#ffffffc9;border:1px solid #fff;border-radius:28px;padding:26px;box-shadow:0 18px 55px #8c7ba82b;backdrop-filter:blur(20px)}h1{margin:0 0 8px;font-size:24px}.sub{color:#77717d;margin:0 0 22px;line-height:1.55}.row{display:flex;gap:10px}input{width:100%;box-sizing:border-box;border:1px solid #ddd5e4;border-radius:16px;padding:14px 15px;font-size:16px;background:#fff}button,.link{border:0;border-radius:16px;padding:13px 16px;font-size:16px;font-weight:650;background:#7b68ee;color:#fff;text-decoration:none;text-align:center;cursor:pointer}.secondary{background:#fff;color:#554a68;border:1px solid #ddd5e4}.box{margin-top:16px;padding:16px;border-radius:18px;background:#fff;border:1px solid #eee6f1}.code{font:700 28px ui-monospace,SFMono-Regular,monospace;letter-spacing:2px;margin:10px 0 14px}.hidden{display:none}.ok{color:#17864b}.bad{color:#b63a46}.tiny{font-size:13px;color:#807889;margin-top:14px;line-height:1.5}</style></head>
<body><main class="card"><h1>OURS · Codex 登录</h1><p class="sub">把 ChatGPT Pro 里的 Codex 额度接进我们的小窝。密码只留在这个标签页。</p>
<input id="key" type="password" autocomplete="off" placeholder="粘贴桥接密码">
<div class="row" style="margin-top:12px"><button id="start">开始连接</button><button class="secondary" id="check">检查状态</button></div>
<section id="pending" class="box hidden"><div>打开授权页并输入：</div><div id="code" class="code"></div><a id="verify" class="link" target="_blank" rel="noopener">打开 OpenAI 授权页</a><div class="tiny">授权完成后会自动回来显示成功。</div></section>
<section id="result" class="box hidden"></section></main>
<script>
const q=(s)=>document.querySelector(s), key=q('#key'), pending=q('#pending'), result=q('#result');
key.value=sessionStorage.getItem('ours_bridge_key')||'';
const headers=()=>({'Authorization':'Bearer '+key.value,'Content-Type':'application/json'});
function show(text,ok=false){result.classList.remove('hidden');result.className='box '+(ok?'ok':'bad');result.textContent=text}
async function call(path,method='GET'){sessionStorage.setItem('ours_bridge_key',key.value);const r=await fetch(path,{method,headers:headers()});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||j.message||('HTTP '+r.status));return j}
async function refresh(){try{const s=await call('/admin/login/status');if(s.status==='pending'){pending.classList.remove('hidden');q('#code').textContent=s.userCode;q('#verify').href=s.verificationUrl;show('等待你在 OpenAI 完成授权…',true);setTimeout(refresh,3000)}else if(s.status==='authenticated'){pending.classList.add('hidden');show('已经连上 ChatGPT '+(s.planType||'Pro')+' 的 Codex 额度。',true)}else if(s.status==='failed'){show(s.error||'登录失败')}else{show('还没有登录')}}catch(e){show(e.message)}}
q('#start').onclick=async()=>{try{const s=await call('/admin/login/start','POST');if(s.verificationUrl){pending.classList.remove('hidden');q('#code').textContent=s.userCode;q('#verify').href=s.verificationUrl}refresh()}catch(e){show(e.message)}};
q('#check').onclick=refresh;
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    if (!isOriginAllowed(req.headers.origin)) return json(res, 403, { error: "origin_not_allowed" });
    res.writeHead(204);
    return res.end();
  }

  if (req.url === "/" || req.url === "/setup") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
    });
    return res.end(setupPage);
  }

  if (req.url === "/health" || req.url === "/healthz") {
    return json(res, 200, { ok: true, proxyRunning: Boolean(proxyProcess), modelEvidenceVersion: 1 });
  }

  if (!keyMatches(requestKey(req))) return json(res, 401, { error: "invalid_bridge_key" });
  if (!isOriginAllowed(req.headers.origin)) return json(res, 403, { error: "origin_not_allowed" });

  if (req.url === "/admin/login/start" && req.method === "POST") {
    try {
      await readJson(req).catch(() => ({}));
      return json(res, 200, await startLogin());
    } catch (error) {
      return json(res, 500, { error: error.message || "login_start_failed" });
    }
  }

  if (req.url === "/admin/login/status" && req.method === "GET") {
    const current = await checkLoginStatus();
    if (current.authenticated && loginState.status !== "authenticated") {
      setLoginState({ status: "authenticated", error: null });
    }
    if (!current.authenticated && loginState.status === 'authenticated') {
      setLoginState({status:'idle',error:null});
    }
    return json(res, 200, loginState);
  }

  if (req.url === "/v1/usage" && req.method === "GET") {
    try {
      const current = await checkLoginStatus();
      if (!current.authenticated) return json(res, 401, { error: "codex_not_authenticated" });
      const result = await readRateLimits();
      return json(res, 200, {
        ok: true,
        fetchedAt: new Date().toISOString(),
        ...result,
      });
    } catch (error) {
      return json(res, 502, { error: error.message || "rate_limits_unavailable" });
    }
  }

  if (req.url?.startsWith("/v1/") || req.url === "/v1") return proxyRequest(req, res);
  return json(res, 404, { error: "not_found" });
});

startProxy();
server.listen(port, "0.0.0.0", () => {
  console.log(`OURS Codex bridge listening on 0.0.0.0:${port}`);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  authStore.stop();
  if (restartTimer) clearTimeout(restartTimer);
  if (loginSession) loginSession.close();
  if (proxyProcess && !proxyProcess.killed) proxyProcess.kill("SIGTERM");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
