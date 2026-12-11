import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFile = promisify(execFileCallback);
const root = new URL("..", import.meta.url).pathname;

test("session-export uploads the stored CLI session through the account gateway and never prints it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-cli-session-export-"));
  const exports = [];
  let replaced = false;
  const account = {
    principalId: "11111111-1111-4111-8111-111111111111",
    email: "verified@example.test",
    emailVerified: true,
    scopes: ["cli:read", "cli:write"],
    expiresAt: "2099-01-01T00:00:00Z",
  };
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body =
      raw && request.headers["content-type"]?.includes("application/json")
        ? JSON.parse(raw)
        : null;
    let status = 200;
    let result;
    if (request.url === "/oauth/device_authorization") {
      result = {
        device_code: "device-fixture",
        user_code: "ABCD-EFGH",
        verification_uri: `${base}/account/cli`,
        verification_uri_complete: `${base}/account/cli?user_code=ABCD-EFGH`,
        expires_in: 60,
        interval: 1,
      };
    } else if (request.url === "/oauth/token") {
      result = {
        access_token: "cli-session-export-secret",
        refresh_token: "wmclr_session-export-refresh",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "cli:read cli:write",
      };
    } else if (request.url === "/account/cli/whoami") {
      result = account;
    } else if (request.url === "/internal/account/agent-box-session" && request.method === "POST") {
      exports.push({ body, authorization: request.headers.authorization });
      status = 202;
      result = { accepted: true, serverId: "srv_export", sandboxId: "sbx_export", replaced };
      replaced = true;
    } else {
      status = 404;
      result = { type: "about:blank", status: 404, code: "not_found" };
    }
    response.writeHead(status, {
      "content-type": status >= 400 ? "application/problem+json" : "application/json",
    });
    response.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = join(directory, "state");
  async function run(args) {
    try {
      return {
        code: 0,
        ...(await execFile(
          process.execPath,
          [
            "bin/warpmetal.js",
            ...args,
            "--identity-url",
            base,
            "--account-url",
            base,
            "--state-dir",
            state,
            "--json",
          ],
          { cwd: root, timeout: 20_000 },
        )),
      };
    } catch (error) {
      return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    }
  }
  try {
    let result = await run(["login", "--no-browser"]);
    assert.equal(result.code, 0, result.stderr);

    result = await run(["sandbox", "session-export"]);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /--server/);

    result = await run(["sandbox", "session-export", "--server", "srv_export", "--sandbox", "sbx_export"]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      accepted: true,
      serverId: "srv_export",
      sandboxId: "sbx_export",
      replaced: false,
    });
    assert.ok(!`${result.stdout}${result.stderr}`.includes("cli-session-export-secret"));
    assert.ok(!`${result.stdout}${result.stderr}`.includes("wmclr_session-export-refresh"));

    result = await run(["sandbox", "session-export", "--server", "srv_export", "--sandbox", "sbx_export"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).replaced, true);

    assert.equal(exports.length, 2);
    const first = exports[0];
    assert.equal(first.authorization, "Bearer cli-session-export-secret");
    assert.equal(first.body.serverId, "srv_export");
    assert.equal(first.body.sandboxId, "sbx_export");
    assert.equal(
      first.body.filename,
      `${createHash("sha256").update(`${base}\n${base}\n`, "utf8").digest("hex")}.json`,
    );
    assert.match(first.body.filename, /^[0-9a-f]{64}\.json$/);
    const sessionFiles = (await readdir(join(state, "account-sessions"))).filter(
      (name) => name.endsWith(".json"),
    );
    assert.equal(sessionFiles.length, 1);
    assert.equal(first.body.filename, sessionFiles[0]);
    assert.ok(!/[\r\0]/.test(first.body.content));
    assert.ok(Buffer.byteLength(first.body.content, "utf8") <= 16 * 1024);
    const content = JSON.parse(first.body.content);
    assert.equal(content.accessToken, "cli-session-export-secret");
    assert.equal(content.refreshToken, "wmclr_session-export-refresh");
    assert.deepEqual(content.scopes, ["cli:read", "cli:write"]);
    assert.equal(content.identityOrigin, base);
    assert.equal(content.accountOrigin, base);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("session-export refuses with login_required before any network when signed out", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-cli-session-export-"));
  const state = join(directory, "state");
  let result;
  try {
    await execFile(
      process.execPath,
      [
        "bin/warpmetal.js",
        "sandbox",
        "session-export",
        "--server",
        "srv_export",
        "--sandbox",
        "sbx_export",
        "--state-dir",
        state,
        "--json",
      ],
      { cwd: root, timeout: 20_000 },
    );
    assert.fail("expected a non-zero exit");
  } catch (error) {
    result = { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
  assert.equal(result.code, 4);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).error.code, "login_required");
});
