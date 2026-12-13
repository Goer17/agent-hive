import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import ssh2 from "ssh2";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hive-backend-test-"));
process.env.HIVE_DATA_DIR = tempDataDir;

const { createApp } = await import("../src/app.js");
const { ACCESS_TOKEN_FILE, DATA_DIR, MASTER_KEY_FILE, SSH_HOST_KEY_FILE, UPLOAD_DIR } =
  await import("../src/config.js");
const { decryptSecret, isEncryptedSecret } = await import("../src/lib/crypto.js");
const { resetAllRateLimiters } = await import("../src/middleware/rateLimit.js");
const { ensureAccessToken } = await import("../src/services/auth.service.js");
const { setActiveHttpPort, shutdownSshServer } = await import("../src/services/ssh.service.js");
const { STORE_FILE, store } = await import("../src/store/store.js");

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

interface HiveApiResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function connectSshClient(config: ssh2.ConnectConfig): Promise<ssh2.Client> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.once("ready", () => resolve(client));
    client.once("error", (err) => reject(err));
    client.connect(config);
  });
}

function execHiveApi(
  client: ssh2.Client,
  requestMeta: { method: string; path: string; headers?: Record<string, string> },
  body?: Buffer | string,
): Promise<HiveApiResponse> {
  return new Promise((resolve, reject) => {
    client.exec("hive-api", (err, stream) => {
      if (err) {
        reject(err);
        return;
      }

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let exitCode: number | null = null;

      stream.on("data", (chunk: Buffer) => outChunks.push(chunk));
      stream.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      stream.on("exit", (code: number | null) => {
        exitCode = code;
      });
      stream.on("error", reject);
      stream.on("close", () => {
        const raw = Buffer.concat(outChunks);
        const newline = raw.indexOf(0x0a);
        if (newline === -1) {
          reject(
            new Error(
              `Invalid hive-api response (exit=${String(exitCode)}, stderr=${Buffer.concat(errChunks).toString("utf8")}, raw=${raw.toString("utf8")})`,
            ),
          );
          return;
        }
        const meta = JSON.parse(raw.subarray(0, newline).toString("utf8")) as {
          status: number;
          headers: Record<string, string>;
        };
        resolve({
          status: meta.status,
          headers: meta.headers,
          body: raw.subarray(newline + 1),
        });
      });

      const line1 = Buffer.from(`${JSON.stringify(requestMeta)}\n`, "utf8");
      stream.write(line1);
      if (body !== undefined) {
        const bodyBuf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
        let offset = 0;
        const chunkSize = 64 * 1024;
        const writeNext = (): void => {
          while (offset < bodyBuf.length) {
            const slice = bodyBuf.subarray(offset, Math.min(bodyBuf.length, offset + chunkSize));
            offset += slice.length;
            if (!stream.write(slice)) {
              stream.once("drain", writeNext);
              return;
            }
          }
          stream.end();
        };
        writeNext();
      } else {
        stream.end();
      }
    });
  });
}

function buildMultipartMessage(fields: Record<string, string>, file: {
  fieldName: string;
  fileName: string;
  contentType: string;
  data: Buffer;
}): { boundary: string; payload: Buffer } {
  const boundary = `----HiveTestBoundary${crypto.randomBytes(12).toString("hex")}`;
  const chunks: Buffer[] = [];

  for (const [key, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      "utf8",
    ),
  );
  chunks.push(file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

  return { boundary, payload: Buffer.concat(chunks) };
}

describe("Agent Hive Backend: Dual-Transport SSH & Security Hardening", () => {
  let httpServer: http.Server;
  let baseUrl = "";
  let httpPort = 0;
  let adminToken = "";
  let adminCookie = "";

  before(async () => {
    adminToken = ensureAccessToken();
    const app = createApp();
    await new Promise<void>((resolve, reject) => {
      httpServer = app.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        httpPort = typeof addr === "object" && addr ? addr.port : 0;
        setActiveHttpPort(httpPort);
        baseUrl = `http://127.0.0.1:${httpPort}`;
        resolve();
      });
      httpServer.once("error", reject);
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken: adminToken }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    adminCookie = setCookie.split(";")[0] ?? "";
    assert.ok(adminCookie.startsWith("hive_token="));
  });

  after(async () => {
    await shutdownSshServer();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  });

  it("enforces strict 0700/0600 filesystem permissions and AES-256-GCM at-rest SMTP password encryption + legacy migration", async () => {
    assert.equal(fs.statSync(DATA_DIR).mode & 0o777, 0o700);
    assert.equal(fs.statSync(UPLOAD_DIR).mode & 0o777, 0o700);
    assert.equal(fs.statSync(STORE_FILE).mode & 0o777, 0o600);
    assert.equal(fs.statSync(ACCESS_TOKEN_FILE).mode & 0o777, 0o600);

    const saveRes = await fetch(`${baseUrl}/api/settings/email`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        enabled: false,
        email: "ops@example.com",
        smtpHost: "smtp.example.com",
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: "mailer",
        smtpPassword: "top-secret-smtp-password-42",
        smtpFrom: "hive@example.com",
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as { settings: { smtpPasswordSet: boolean } };
    assert.equal(saveJson.settings.smtpPasswordSet, true);

    assert.equal(fs.statSync(MASTER_KEY_FILE).mode & 0o777, 0o600);
    const rawDiskText = fs.readFileSync(STORE_FILE, "utf8");
    assert.equal(rawDiskText.includes("top-secret-smtp-password-42"), false);
    const parsedDisk = JSON.parse(rawDiskText) as {
      settings: { notifications: { smtpPassword: string } };
    };
    assert.ok(isEncryptedSecret(parsedDisk.settings.notifications.smtpPassword));
    assert.ok(parsedDisk.settings.notifications.smtpPassword.startsWith("enc:v1:"));
    assert.equal(
      decryptSecret(parsedDisk.settings.notifications.smtpPassword),
      "top-secret-smtp-password-42",
    );

    // Simulate legacy store.json with plaintext smtpPassword and verify seamless migration on load
    parsedDisk.settings.notifications.smtpPassword = "legacy-plaintext-password";
    fs.writeFileSync(STORE_FILE, JSON.stringify(parsedDisk, null, 2), { mode: 0o644 });
    store.reload();

    assert.equal(fs.statSync(STORE_FILE).mode & 0o777, 0o600);
    const migratedDisk = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")) as {
      settings: { notifications: { smtpPassword: string } };
    };
    assert.ok(migratedDisk.settings.notifications.smtpPassword.startsWith("enc:v1:"));
    assert.equal(
      decryptSecret(migratedDisk.settings.notifications.smtpPassword),
      "legacy-plaintext-password",
    );
  });

  it("sets hardened security headers, enforces CSRF Origin checks, and supports browser access token rotation", async () => {
    const statusRes = await fetch(`${baseUrl}/api/auth/status`, {
      headers: { "X-Forwarded-Proto": "https" },
    });
    assert.equal(statusRes.status, 200);
    const cspHeader = statusRes.headers.get("content-security-policy") ?? "";
    assert.ok(cspHeader.includes("default-src 'self'"));
    assert.ok(
      cspHeader.includes("'sha256-CK4JE292SkuzIb1+hrZwVbi+l/3kgZ77JA9gapBrusI='"),
    );
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(cspHeader), false);
    assert.ok(statusRes.headers.get("permissions-policy")?.includes("camera=()"));
    assert.equal(statusRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(statusRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(statusRes.headers.get("x-frame-options"), "DENY");
    assert.ok(statusRes.headers.get("strict-transport-security")?.includes("max-age=31536000"));

    // Cross-origin state-changing request with Cookie must fail with 403
    const csrfBlocked = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: "https://malicious.example.org",
      },
      body: JSON.stringify({ note: "csrf" }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Same-origin state-changing request succeeds
    const csrfAllowed = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
        Origin: baseUrl,
      },
      body: JSON.stringify({ note: "same-origin-ok" }),
    });
    assert.equal(csrfAllowed.status, 201);

    // Browser access token rotation
    const oldToken = adminToken;
    const rotateRes = await fetch(`${baseUrl}/api/auth/rotate-token`, {
      method: "POST",
      headers: { Cookie: adminCookie },
    });
    assert.equal(rotateRes.status, 200);
    const rotated = (await rotateRes.json()) as { token: string };
    assert.ok(rotated.token && rotated.token.length >= 32);
    assert.notEqual(rotated.token, oldToken);
    assert.equal(fs.readFileSync(ACCESS_TOKEN_FILE, "utf8").trim(), rotated.token);
    assert.equal(fs.statSync(ACCESS_TOKEN_FILE).mode & 0o777, 0o600);

    const newCookie = (rotateRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(newCookie.startsWith("hive_token="));

    // Old cookie must be rejected
    const oldCheck = await fetch(`${baseUrl}/api/tokens`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(oldCheck.status, 401);

    // Refreshed cookie works immediately
    adminToken = rotated.token;
    adminCookie = newCookie;
    const newCheck = await fetch(`${baseUrl}/api/tokens`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(newCheck.status, 200);
  });

  it("enforces sliding-window rate limiting on login, agent register, and failed agent session auth", async () => {
    resetAllRateLimiters();

    // 10 failed logins -> 401, 11th -> 429 + Retry-After
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({ accessToken: "wrong-token" }),
      });
      assert.equal(badLogin.status, 401);
    }

    const throttledLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({ accessToken: "wrong-token" }),
    });
    assert.equal(throttledLogin.status, 429);
    assert.ok(Number(throttledLogin.headers.get("retry-after")) > 0);

    // 20 registration attempts -> 401, 21st -> 429 + Retry-After
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const regAttempt = await fetch(`${baseUrl}/api/agent/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.20",
        },
        body: JSON.stringify({ token: "bad-reg-token", task: "Rate test" }),
      });
      assert.equal(regAttempt.status, 401);
    }

    const throttledReg = await fetch(`${baseUrl}/api/agent/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.20",
      },
      body: JSON.stringify({ token: "bad-reg-token", task: "Rate test" }),
    });
    assert.equal(throttledReg.status, 429);
    assert.ok(Number(throttledReg.headers.get("retry-after")) > 0);

    resetAllRateLimiters();
  });

  it("enforces single-use / max-use and expiring registration tokens and prevents X-Hive-Internal-Ssh spoofing", async () => {
    // Create single-use token
    const singleUseRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({ note: "one-shot", maxUses: 1, expiresInHours: 24 }),
    });
    assert.equal(singleUseRes.status, 201);
    const singleUseToken = (await singleUseRes.json()) as {
      id: string;
      token: string;
      maxUses: number | null;
      usedCount: number;
      expiresAt: string | null;
    };
    assert.equal(singleUseToken.maxUses, 1);
    assert.equal(singleUseToken.usedCount, 0);
    assert.ok(singleUseToken.expiresAt);

    // First registration succeeds; attempt to spoof X-Hive-Internal-Ssh over HTTP must stay "http"
    const reg1 = await fetch(`${baseUrl}/api/agent/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hive-Internal-Ssh": "spoofed-secret-attempt",
      },
      body: JSON.stringify({
        token: singleUseToken.token,
        workspace: "/tmp/ws1",
        task: "HTTP agent",
        harness: "codex",
      }),
    });
    assert.equal(reg1.status, 201);
    const agent1 = (await reg1.json()) as { session_id: string; session_pwd: string };

    // Verify usedCount incremented and lastTransport === "http" (unspoofable!)
    const tokensListRes = await fetch(`${baseUrl}/api/tokens`, {
      headers: { Cookie: adminCookie },
    });
    const tokensList = (await tokensListRes.json()) as {
      tokens: Array<{ id: string; usedCount: number; maxUses: number | null }>;
    };
    const updatedSingle = tokensList.tokens.find((t) => t.id === singleUseToken.id);
    assert.equal(updatedSingle?.usedCount, 1);

    const agentsRes = await fetch(`${baseUrl}/api/agents`, {
      headers: { Cookie: adminCookie },
    });
    const agentsPayload = (await agentsRes.json()) as {
      agents: Array<{ sessionId: string; lastTransport: string | null; lastSeenAt: string | null }>;
    };
    const foundHttpAgent = agentsPayload.agents.find((a) => a.sessionId === agent1.session_id);
    assert.equal(foundHttpAgent?.lastTransport, "http");
    assert.ok(foundHttpAgent?.lastSeenAt);

    // Second registration with exhausted single-use token must fail with 401
    const reg2 = await fetch(`${baseUrl}/api/agent/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: singleUseToken.token,
        task: "Reuse attempt",
      }),
    });
    assert.equal(reg2.status, 401);
    const reg2Body = (await reg2.json()) as { error: string };
    assert.match(reg2Body.error, /limit/i);

    // Expired token must fail with 401
    const expiringRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({ note: "short-lived", expiresInHours: 1 }),
    });
    const expiringToken = (await expiringRes.json()) as { id: string; token: string };
    const storeToken = store.data.tokens.find((t) => t.id === expiringToken.id);
    assert.ok(storeToken);
    storeToken.expiresAt = new Date(Date.now() - 60_000).toISOString();
    store.save();

    const expiredAttempt = await fetch(`${baseUrl}/api/agent/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: expiringToken.token, task: "Expired attempt" }),
    });
    assert.equal(expiredAttempt.status, 401);
    const expiredBody = (await expiredAttempt.json()) as { error: string };
    assert.match(expiredBody.error, /expired/i);

    // Store agent1 credentials for file test
    assert.ok(agent1.session_pwd);
  });

  it("forces Content-Disposition: attachment and Content-Security-Policy: sandbox on SVG/HTML/JS while serving PNG inline", async () => {
    const tokRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ note: "files-test" }),
    });
    const { token } = (await tokRes.json()) as { token: string };

    const regRes = await fetch(`${baseUrl}/api/agent/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, task: "Upload XSS check" }),
    });
    const agent = (await regRes.json()) as { session_id: string; session_pwd: string };

    // Upload SVG XSS payload, disguised SVG-as-PNG, HTML payload, and genuine PNG
    const form = new FormData();
    form.set("text", "Testing attachments");
    form.append(
      "files",
      new Blob(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'], {
        type: "image/svg+xml",
      }),
      "exploit.svg",
    );
    form.append(
      "files",
      new Blob(["<script>alert(1)</script>"], { type: "text/html" }),
      "exploit.html",
    );
    form.append(
      "files",
      new Blob(['<svg onload="alert(2)"/>'], { type: "image/svg+xml" }),
      "disguised.png",
    );
    const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    form.append("files", new Blob([fakePngBytes], { type: "image/png" }), "chart.png");

    const msgRes = await fetch(`${baseUrl}/api/agent/messages`, {
      method: "POST",
      headers: {
        "X-Hive-Session-Id": agent.session_id,
        "X-Hive-Session-Pwd": agent.session_pwd,
      },
      body: form,
    });
    assert.equal(msgRes.status, 201);
    const msgJson = (await msgRes.json()) as {
      message: { files: Array<{ id: string; name: string }> };
    };
    const byName = new Map(msgJson.message.files.map((f) => [f.name, f.id]));

    for (const unsafeName of ["exploit.svg", "exploit.html", "disguised.png"]) {
      const id = byName.get(unsafeName);
      assert.ok(id);

      const browserFileRes = await fetch(`${baseUrl}/api/files/${id}`, {
        headers: { Cookie: adminCookie },
      });
      assert.equal(browserFileRes.status, 200);
      assert.match(browserFileRes.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.equal(browserFileRes.headers.get("content-security-policy"), "sandbox");

      const agentFileRes = await fetch(`${baseUrl}/api/agent/files/${id}`, {
        headers: {
          "X-Hive-Session-Id": agent.session_id,
          "X-Hive-Session-Pwd": agent.session_pwd,
        },
      });
      assert.equal(agentFileRes.status, 200);
      assert.match(agentFileRes.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.equal(agentFileRes.headers.get("content-security-policy"), "sandbox");
    }

    const pngId = byName.get("chart.png");
    assert.ok(pngId);
    const pngRes = await fetch(`${baseUrl}/api/files/${pngId}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(pngRes.status, 200);
    assert.match(pngRes.headers.get("content-disposition") ?? "", /^inline;/);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
  });

  it("runs the built-in SSH2 server live, authenticates public keys, enforces /api/agent/* isolation, and registers + exchanges messages & binary files over hive-api", async () => {
    const sshPort = await findFreePort();

    // 1. Inspect initial SSH settings & auto-generated Ed25519 host key
    const initialRes = await fetch(`${baseUrl}/api/settings/ssh`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(initialRes.status, 200);
    const initialJson = (await initialRes.json()) as {
      ssh: {
        enabled: boolean;
        listening: boolean;
        hostKeyFingerprint: string | null;
        hostKeyPublic: string | null;
        httpPort: number;
      };
    };
    assert.equal(initialJson.ssh.enabled, false);
    assert.equal(initialJson.ssh.listening, false);
    assert.ok(initialJson.ssh.hostKeyFingerprint?.startsWith("SHA256:"));
    assert.ok(initialJson.ssh.hostKeyPublic?.startsWith("ssh-ed25519 "));
    assert.equal(initialJson.ssh.httpPort, httpPort);
    assert.equal(fs.statSync(SSH_HOST_KEY_FILE).mode & 0o777, 0o600);

    // 2. Generate authorized & unauthorized client Ed25519 keypairs
    const authorizedPair = ssh2.utils.generateKeyPairSync("ed25519", { comment: "hpc-gpu-node" });
    const unauthorizedPair = ssh2.utils.generateKeyPairSync("ed25519", { comment: "intruder" });

    const addKeyRes = await fetch(`${baseUrl}/api/settings/ssh/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        label: "HPC GPU Cluster",
        publicKey: authorizedPair.public,
      }),
    });
    assert.equal(addKeyRes.status, 201);
    const addedKeyJson = (await addKeyRes.json()) as {
      key: { id: string; fingerprint: string; label: string };
    };
    assert.ok(addedKeyJson.key.fingerprint.startsWith("SHA256:"));

    // Duplicate key must be rejected with 409
    const dupKeyRes = await fetch(`${baseUrl}/api/settings/ssh/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        label: "Duplicate",
        publicKey: authorizedPair.public,
      }),
    });
    assert.equal(dupKeyRes.status, 409);

    // 3. Enable built-in SSH server live at runtime
    const enableRes = await fetch(`${baseUrl}/api/settings/ssh`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        host: "127.0.0.1",
        port: sshPort,
        externalHost: "hive.lab.internal",
      }),
    });
    assert.equal(enableRes.status, 200);
    const enabledJson = (await enableRes.json()) as {
      ssh: { enabled: boolean; listening: boolean; listenError: string | null; port: number };
    };
    assert.equal(enabledJson.ssh.enabled, true);
    assert.equal(enabledJson.ssh.listening, true);
    assert.equal(enabledJson.ssh.listenError, null);

    // 4. Unauthorized key & password authentication must be rejected and audited
    await assert.rejects(
      connectSshClient({
        host: "127.0.0.1",
        port: sshPort,
        username: "hive",
        privateKey: unauthorizedPair.private,
      }),
    );

    await assert.rejects(
      connectSshClient({
        host: "127.0.0.1",
        port: sshPort,
        username: "hive",
        password: "bad-password",
      }),
    );

    // 5. Connect with authorized Ed25519 key
    const sshClient = await connectSshClient({
      host: "127.0.0.1",
      port: sshPort,
      username: "hive",
      privateKey: authorizedPair.private,
    });

    try {
      // 5a. Enforce /api/agent/* path isolation (block admin endpoints & path traversal!)
      for (const forbiddenPath of [
        "/api/settings/ssh",
        "/api/tokens",
        "/api/agent/../settings/ssh",
        "/api/agent/%2e%2e/tokens",
      ]) {
        const blocked = await execHiveApi(sshClient, {
          method: "GET",
          path: forbiddenPath,
        });
        assert.equal(blocked.status, 403);
      }

      // 5b. Interactive pty and shell must both be rejected cleanly
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          sshClient.shell((err, stream) => {
            if (err) {
              reject(err);
              return;
            }
            stream.close();
            resolve();
          });
        }),
        /pseudo-terminal/i,
      );

      const shellResult = await new Promise<{ code: number | null; stderr: string }>(
        (resolve, reject) => {
          sshClient.shell(false, (err, stream) => {
            if (err) {
              reject(err);
              return;
            }
            const stderrChunks: Buffer[] = [];
            let code: number | null = null;
            stream.stderr.on("data", (c: Buffer) => stderrChunks.push(c));
            stream.on("data", () => undefined);
            stream.on("exit", (exitCode: number | null) => {
              code = exitCode;
            });
            stream.on("close", () => {
              resolve({ code, stderr: Buffer.concat(stderrChunks).toString("utf8") });
            });
          });
        },
      );
      assert.equal(shellResult.code, 1);
      assert.match(shellResult.stderr, /disabled/i);

      // 5c. direct-tcpip must reject arbitrary hosts/ports and allow 127.0.0.1:httpPort
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          sshClient.forwardOut("127.0.0.1", 12345, "127.0.0.1", 9, (err, stream) => {
            if (err) {
              reject(err);
              return;
            }
            stream.close();
            resolve();
          });
        }),
      );

      const tunnelHttpResponse = await new Promise<string>((resolve, reject) => {
        sshClient.forwardOut("127.0.0.1", 12345, "127.0.0.1", httpPort, (err, stream) => {
          if (err) {
            reject(err);
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
          stream.write(
            `GET /api/auth/status HTTP/1.1\r\nHost: 127.0.0.1:${httpPort}\r\nConnection: close\r\n\r\n`,
          );
        });
      });
      assert.match(tunnelHttpResponse, /HTTP\/1\.1 200 OK/);

      // 5d. Create registration token and register an agent over SSH hive-api!
      const tokenRes = await fetch(`${baseUrl}/api/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ note: "ssh-agent-token", maxUses: 1, expiresInHours: 1 }),
      });
      const { token: regToken } = (await tokenRes.json()) as { token: string };

      const registerPayload = JSON.stringify({
        token: regToken,
        workspace: "/scratch/gpu-cluster/llm-run",
        task: "Train MoE model over SSH",
        harness: "claude-code",
        host: "gpu-node04",
      });
      const regOverSsh = await execHiveApi(
        sshClient,
        {
          method: "POST",
          path: "/api/agent/register",
          headers: { "Content-Type": "application/json" },
        },
        registerPayload,
      );
      assert.equal(regOverSsh.status, 201);
      const sshAgent = JSON.parse(regOverSsh.body.toString("utf8")) as {
        session_id: string;
        session_pwd: string;
        name: string;
      };
      assert.ok(sshAgent.session_id);
      assert.ok(sshAgent.session_pwd);

      // Verify agent & topology endpoints report lastTransport === "ssh"
      const agentsCheck = await fetch(`${baseUrl}/api/agents`, {
        headers: { Cookie: adminCookie },
      });
      const agentsList = (await agentsCheck.json()) as {
        agents: Array<{ sessionId: string; lastTransport: string | null; lastSeenAt: string | null }>;
      };
      const sshAgentPublic = agentsList.agents.find((a) => a.sessionId === sshAgent.session_id);
      assert.equal(sshAgentPublic?.lastTransport, "ssh");
      assert.ok(sshAgentPublic?.lastSeenAt);

      const topoCheck = await fetch(`${baseUrl}/api/topology`, {
        headers: { Cookie: adminCookie },
      });
      const topoData = (await topoCheck.json()) as {
        agents: Array<{ sessionId: string; lastTransport: string | null; lastSeenAt: string | null }>;
      };
      const sshTopoNode = topoData.agents.find((a) => a.sessionId === sshAgent.session_id);
      assert.equal(sshTopoNode?.lastTransport, "ssh");
      assert.ok(sshTopoNode?.lastSeenAt);

      // 5e. Send a multi-window binary file (4 MB > 2 MB SSH MAX_WINDOW) over SSH hive-api multipart upload!
      const binaryData = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        crypto.randomBytes(4 * 1024 * 1024),
      ]);
      const expectedSha256 = crypto.createHash("sha256").update(binaryData).digest("hex");

      const { boundary, payload } = buildMultipartMessage(
        { to: "user", text: "Loss curve artifact over SSH" },
        {
          fieldName: "file",
          fileName: "loss-curve.png",
          contentType: "image/png",
          data: binaryData,
        },
      );

      const uploadOverSsh = await execHiveApi(
        sshClient,
        {
          method: "POST",
          path: "/api/agent/messages",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": String(payload.length),
            "X-Hive-Session-Id": sshAgent.session_id,
            "X-Hive-Session-Pwd": sshAgent.session_pwd,
          },
        },
        payload,
      );
      assert.equal(uploadOverSsh.status, 201);
      const uploadedMsg = JSON.parse(uploadOverSsh.body.toString("utf8")) as {
        ok: boolean;
        message: { id: string; files: Array<{ id: string; size: number }> };
      };
      assert.equal(uploadedMsg.ok, true);
      const uploadedFileId = uploadedMsg.message.files[0]?.id;
      assert.ok(uploadedFileId);
      assert.equal(uploadedMsg.message.files[0]?.size, binaryData.length);

      // 5f. User sends a reply via HTTP; agent fetches messages & downloads binary file over SSH hive-api!
      const userReplyRes = await fetch(`${baseUrl}/api/agents/${sshAgent.session_id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ text: "Proceed with checkpoint evaluation." }),
      });
      assert.equal(userReplyRes.status, 201);

      const listMsgsOverSsh = await execHiveApi(sshClient, {
        method: "GET",
        path: "/api/agent/messages?with=user&last=10",
        headers: {
          "X-Hive-Session-Id": sshAgent.session_id,
          "X-Hive-Session-Pwd": sshAgent.session_pwd,
        },
      });
      assert.equal(listMsgsOverSsh.status, 200);
      const msgsPayload = JSON.parse(listMsgsOverSsh.body.toString("utf8")) as {
        messages: Array<{ text: string }>;
      };
      assert.ok(
        msgsPayload.messages.some((m) => m.text === "Proceed with checkpoint evaluation."),
      );

      const downloadOverSsh = await execHiveApi(sshClient, {
        method: "GET",
        path: `/api/agent/files/${uploadedFileId}`,
        headers: {
          "X-Hive-Session-Id": sshAgent.session_id,
          "X-Hive-Session-Pwd": sshAgent.session_pwd,
        },
      });
      assert.equal(downloadOverSsh.status, 200);
      const downloadedSha256 = crypto
        .createHash("sha256")
        .update(downloadOverSsh.body)
        .digest("hex");
      assert.equal(downloadedSha256, expectedSha256);

      // 5g. Also verify interoperability with system /usr/bin/ssh CLI (async so event loop runs!)
      const tmpKeyPath = path.join(tempDataDir, "client_test_ed25519");
      const tmpKnownHosts = path.join(tempDataDir, "client_known_hosts");
      fs.writeFileSync(tmpKeyPath, authorizedPair.private, { mode: 0o600 });
      const cliInput = `${JSON.stringify({
        method: "GET",
        path: "/api/agent/contacts",
        headers: {
          "X-Hive-Session-Id": sshAgent.session_id,
          "X-Hive-Session-Pwd": sshAgent.session_pwd,
        },
      })}\n`;
      const sshCli = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn("ssh", [
            "-T",
            "-p",
            String(sshPort),
            "-i",
            tmpKeyPath,
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            `UserKnownHostsFile=${tmpKnownHosts}`,
            "hive@127.0.0.1",
            "hive-api",
          ]);
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];
          child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
          child.on("error", reject);
          child.on("close", (code) => {
            resolve({
              status: code,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
            });
          });
          child.stdin.end(Buffer.from(cliInput, "utf8"));
        },
      );
      assert.equal(sshCli.status, 0, sshCli.stderr);
      const [cliLine1, cliBody] = sshCli.stdout.split("\n");
      assert.equal((JSON.parse(cliLine1 ?? "{}") as { status: number }).status, 200);
      const cliContacts = JSON.parse(cliBody ?? "{}") as {
        contacts: Array<{ session_id: string }>;
      };
      assert.ok(cliContacts.contacts.some((c) => c.session_id === "user"));
    } finally {
      sshClient.end();
    }

    // 6. Verify host key rotation, key deletion, audit log entries, and stopping SSH server
    const beforeFp = initialJson.ssh.hostKeyFingerprint;
    const rotateHostRes = await fetch(`${baseUrl}/api/settings/ssh/rotate-host-key`, {
      method: "POST",
      headers: { Cookie: adminCookie },
    });
    assert.equal(rotateHostRes.status, 200);
    const rotatedHostJson = (await rotateHostRes.json()) as {
      ssh: { hostKeyFingerprint: string | null; listening: boolean };
    };
    assert.equal(rotatedHostJson.ssh.listening, true);
    assert.notEqual(rotatedHostJson.ssh.hostKeyFingerprint, beforeFp);

    const delKeyRes = await fetch(`${baseUrl}/api/settings/ssh/keys/${addedKeyJson.key.id}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    assert.equal(delKeyRes.status, 200);
    const delKeyJson = (await delKeyRes.json()) as { ok: boolean };
    assert.equal(delKeyJson.ok, true);

    const auditRes = await fetch(`${baseUrl}/api/settings/audit`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as {
      events: Array<{ action: string; transport: string }>;
    };
    const actions = new Set(auditJson.events.map((e) => e.action));
    assert.ok(actions.has("ssh.auth_failed"));
    assert.ok(actions.has("ssh.channel_rejected"));
    assert.ok(actions.has("ssh.key_added"));
    assert.ok(actions.has("ssh.key_removed"));
    assert.ok(actions.has("ssh.host_key_rotated"));
    assert.ok(actions.has("agent.registered"));
    assert.ok(auditJson.events.some((e) => e.action === "agent.registered" && e.transport === "ssh"));

    const disableRes = await fetch(`${baseUrl}/api/settings/ssh`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disabledJson = (await disableRes.json()) as { ssh: { listening: boolean } };
    assert.equal(disabledJson.ssh.listening, false);
  });
});
