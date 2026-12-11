import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main } from "../src/cli.js";

const IDENTITY_ORIGIN = "https://identity.warpmetal.com";
const ACCOUNT_ORIGIN = "https://warpmetal.com";
const EXPORT_PATH = "/internal/account/agent-box-session";

function capture() {
  let value = "";
  return {
    stream: {
      write(chunk) {
        value += String(chunk);
      },
    },
    value: () => value,
  };
}

function sessionKey(identityOrigin, accountOrigin) {
  return createHash("sha256")
    .update(`${identityOrigin}\n${accountOrigin}\n`, "utf8")
    .digest("hex");
}

// The platform accepts only 40-hex session filenames; the CLI derives one
// from the active auth origins with SHA-1.
function exportFilename(identityOrigin, accountOrigin) {
  return `${createHash("sha1")
    .update(`${identityOrigin}\n${accountOrigin}\n`, "utf8")
    .digest("hex")}.json`;
}

function sessionValue(overrides = {}) {
  return {
    version: 1,
    accessToken: "export-access-token",
    refreshToken: "wmclr_export-refresh-secret",
    accessExpiresAt: "2099-01-01T00:00:00.000Z",
    scopes: ["cli:read", "cli:write"],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function writeSession(
  directory,
  {
    identityOrigin = IDENTITY_ORIGIN,
    accountOrigin = ACCOUNT_ORIGIN,
    value = sessionValue(),
  } = {},
) {
  const sessionsDirectory = join(directory, "account-sessions");
  await mkdir(sessionsDirectory, { recursive: true, mode: 0o700 });
  const path = join(
    sessionsDirectory,
    `${sessionKey(identityOrigin, accountOrigin)}.json`,
  );
  await writeFile(
    path,
    `${JSON.stringify({ ...value, identityOrigin, accountOrigin }, null, 2)}\n`,
  );
  return path;
}

function scriptedBff(handler = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    const status = handler.status ?? 202;
    const body = handler.body ?? {
      accepted: true,
      serverId: "srv_test",
      sandboxId: "sbx_test",
      replaced: false,
    };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { requests, fetchImpl };
}

async function runExport(args, { directory, fetchImpl }) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await main([...args, "--state-dir", directory], {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    fetchImpl,
  });
  return { exitCode, stdout: stdout.value(), stderr: stderr.value() };
}

test("session-export uploads the active CLI session and prints exactly the acceptance envelope", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory);
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(bff.requests.length, 1);
  const request = bff.requests[0];
  assert.equal(new URL(request.url).pathname, EXPORT_PATH);
  assert.equal(new URL(request.url).origin, ACCOUNT_ORIGIN);
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers.Authorization, "Bearer export-access-token");
  const body = JSON.parse(request.init.body);
  assert.equal(body.serverId, "srv_test");
  assert.equal(body.sandboxId, "sbx_test");
  assert.equal(body.filename, exportFilename(IDENTITY_ORIGIN, ACCOUNT_ORIGIN));
  assert.match(body.filename, /^[0-9a-f]{40}\.json$/);
  assert.match(body.filename, /^[0-9a-f]{40}\.json$/);
  assert.equal(typeof body.content, "string");
  assert.ok(!/[\r\0]/.test(body.content));
  assert.ok(Buffer.byteLength(body.content, "utf8") <= 16 * 1024);
  const content = JSON.parse(body.content);
  assert.equal(content.version, 1);
  assert.equal(content.accessToken, "export-access-token");
  assert.equal(content.refreshToken, "wmclr_export-refresh-secret");
  assert.equal(content.identityOrigin, IDENTITY_ORIGIN);
  assert.equal(content.accountOrigin, ACCOUNT_ORIGIN);
  assert.deepEqual(content.scopes, ["cli:read", "cli:write"]);
  assert.deepEqual(JSON.parse(result.stdout), {
    accepted: true,
    serverId: "srv_test",
    sandboxId: "sbx_test",
    replaced: false,
  });
  const output = `${result.stdout}${result.stderr}`;
  assert.ok(!output.includes("export-access-token"));
  assert.ok(!output.includes("wmclr_"));
});

test("session-export reports replacement and never echoes session content or extra response fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory);
  const bff = scriptedBff({
    body: {
      accepted: true,
      serverId: "srv_test",
      sandboxId: "sbx_test",
      replaced: true,
      auditId: "private-extra-field",
    },
  });
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(
    result.stdout,
    `${JSON.stringify({
      accepted: true,
      serverId: "srv_test",
      sandboxId: "sbx_test",
      replaced: true,
    })}\n`,
  );
  const output = `${result.stdout}${result.stderr}`;
  assert.ok(!output.includes("export-access-token"));
  assert.ok(!output.includes("wmclr_"));
  assert.ok(!output.includes("private-extra-field"));
});

test("session-export refuses with a clear error when signed out", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 4);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Not signed in/);
  assert.match(result.stderr, /warpmetal login/);
  assert.equal(bff.requests.length, 0, "signed-out refusal never reaches the gateway");

  const structured = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(structured.exitCode, 4);
  assert.equal(JSON.parse(structured.stderr).error.code, "login_required");
  assert.equal(bff.requests.length, 0);
});

test("session-export selects the session file matching the active auth status origins", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory);
  await writeSession(directory, {
    identityOrigin: "https://identity.alt.example",
    accountOrigin: "https://alt.example",
    value: sessionValue({ accessToken: "other-origin-token" }),
  });
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const body = JSON.parse(bff.requests[0].init.body);
  assert.equal(body.filename, exportFilename(IDENTITY_ORIGIN, ACCOUNT_ORIGIN));
  assert.equal(JSON.parse(body.content).accessToken, "export-access-token");
});

test("session-export honors identity-url and account-url origin overrides", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory);
  const customIdentity = "https://identity.custom.example";
  const customAccount = "https://custom.example";
  await writeSession(directory, {
    identityOrigin: customIdentity,
    accountOrigin: customAccount,
    value: sessionValue({ accessToken: "custom-origin-token" }),
  });
  const bff = scriptedBff();
  const result = await runExport(
    [
      "sandbox",
      "session-export",
      "--server",
      "srv_test",
      "--sandbox",
      "sbx_test",
      "--identity-url",
      customIdentity,
      "--account-url",
      customAccount,
      "--json",
    ],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const body = JSON.parse(bff.requests[0].init.body);
  assert.equal(body.filename, exportFilename(customIdentity, customAccount));
  assert.equal(JSON.parse(body.content).accessToken, "custom-origin-token");
});

test("session-export maps gateway errors to stable exit codes", async () => {
  const cases = [
    { status: 400, body: { error: { code: "invalid_session" } }, code: "invalid_session", exit: 3 },
    { status: 400, body: { error: { code: "unexpected" } }, code: "invalid_session", exit: 3 },
    { status: 401, body: { error: { code: "login_required" } }, code: "login_required", exit: 4 },
    { status: 401, body: {}, code: "login_required", exit: 4 },
    { status: 403, body: { error: { code: "insufficient_scope" } }, code: "insufficient_scope", exit: 4 },
    { status: 404, body: { error: { code: "sandbox_not_found" } }, code: "sandbox_not_found", exit: 3 },
    { status: 503, body: {}, code: "unavailable", exit: 3 },
  ];
  for (const entry of cases) {
    const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
    await writeSession(directory);
    const bff = scriptedBff({ status: entry.status, body: entry.body });
    const result = await runExport(
      ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
      { directory, fetchImpl: bff.fetchImpl },
    );
    assert.equal(result.exitCode, entry.exit, `HTTP ${entry.status} exit code`);
    assert.equal(JSON.parse(result.stderr).error.code, entry.code, `HTTP ${entry.status} error code`);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes("export-access-token"));
  }
});

test("session-export refuses a read-only session without contacting the gateway", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory, { value: sessionValue({ scopes: ["cli:read"] }) });
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 4);
  assert.equal(JSON.parse(result.stderr).error.code, "insufficient_scope");
  assert.equal(bff.requests.length, 0);
});

test("session-export refuses a corrupt session file with a clear error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  const sessionsDirectory = join(directory, "account-sessions");
  await mkdir(sessionsDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(sessionsDirectory, `${sessionKey(IDENTITY_ORIGIN, ACCOUNT_ORIGIN)}.json`),
    "{not-json",
  );
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /logout/);
  assert.match(result.stderr, /login again/);
  assert.equal(bff.requests.length, 0);
});

test("session-export refuses an oversized session without contacting the gateway", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory, {
    value: sessionValue({ accessToken: "x".repeat(20_000) }),
  });
  const bff = scriptedBff();
  const result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test", "--sandbox", "sbx_test", "--json"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 3);
  assert.equal(JSON.parse(result.stderr).error.code, "invalid_session");
  assert.equal(bff.requests.length, 0);
});

test("session-export requires server and sandbox arguments", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-session-export-"));
  await writeSession(directory);
  const bff = scriptedBff();
  let result = await runExport(
    ["sandbox", "session-export", "--sandbox", "sbx_test"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /--server/);
  result = await runExport(
    ["sandbox", "session-export", "--server", "srv_test"],
    { directory, fetchImpl: bff.fetchImpl },
  );
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /--sandbox/);
  assert.equal(bff.requests.length, 0);
});
