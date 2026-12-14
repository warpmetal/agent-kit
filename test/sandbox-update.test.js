import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main } from "../src/cli.js";

const SERVER_ID = "srv_runtime12345";
const SANDBOX_ID = "sbx_review12345";
const OWNER_TOKEN = "owner-harness-update-secret";
const OLD_DIGEST = `ghcr.io/warpmetal/warpmetal-agent-sandbox@sha256:${"a".repeat(64)}`;
const TARGET_DIGEST = `ghcr.io/warpmetal/warpmetal-agent-sandbox@sha256:${"b".repeat(64)}`;
const WRONG_DIGEST = `ghcr.io/warpmetal/warpmetal-agent-sandbox@sha256:${"c".repeat(64)}`;
const SANDBOX_PATH = `/servers/${SERVER_ID}/sandboxes/${SANDBOX_ID}`;
const ACTIONS_PATH = `${SANDBOX_PATH}/actions`;
const UPDATE_HINT = `harness update available - run warpmetal sandbox update --server ${SERVER_ID} --sandbox ${SANDBOX_ID}`;
const RUNTIME_UPGRADE_TEXT = /Upgrade the Agent Runtime/i;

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

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function scriptedOwnerApi(responses) {
  const requests = [];
  let index = 0;
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const request = {
      url: String(url),
      origin: parsed.origin,
      path: parsed.pathname,
      method: init.method || "GET",
      headers: new Headers(init.headers ?? {}),
      body:
        typeof init.body === "string" && init.body.length > 0
          ? JSON.parse(init.body)
          : undefined,
    };
    requests.push(request);
    const selected =
      typeof responses === "function"
        ? await responses(request, index)
        : responses[index];
    index += 1;
    if (!selected) {
      return jsonResponse(404, { error: { message: "unexpected request" } });
    }
    return jsonResponse(
      selected.status ?? 200,
      selected.body,
      selected.headers,
    );
  };
  return { requests, fetchImpl };
}

function imageUpdate(state, overrides = {}) {
  const presets = {
    current: {
      currentImageDigest: TARGET_DIGEST,
      desiredImageDigest: TARGET_DIGEST,
      targetImageDigest: TARGET_DIGEST,
      refreshSupported: true,
      action: null,
      reason: "image_current",
    },
    available: {
      currentImageDigest: OLD_DIGEST,
      desiredImageDigest: OLD_DIGEST,
      targetImageDigest: TARGET_DIGEST,
      refreshSupported: true,
      action: "patch_image",
      reason: "image_update_available",
    },
    updating: {
      currentImageDigest: OLD_DIGEST,
      desiredImageDigest: TARGET_DIGEST,
      targetImageDigest: TARGET_DIGEST,
      refreshSupported: true,
      action: null,
      reason: "image_update_in_progress",
    },
    unsupported: {
      currentImageDigest: OLD_DIGEST,
      desiredImageDigest: OLD_DIGEST,
      targetImageDigest: TARGET_DIGEST,
      refreshSupported: false,
      action: null,
      reason: "runtime_not_refresh_capable",
    },
    unknown: {
      currentImageDigest: OLD_DIGEST,
      desiredImageDigest: OLD_DIGEST,
      targetImageDigest: null,
      refreshSupported: false,
      action: null,
      reason: "target_image_unavailable",
    },
  };
  return { state, ...presets[state], ...overrides };
}

function sandboxFor(state, overrides = {}) {
  const { imageUpdate: updateOverrides, ...rest } = overrides;
  const update = imageUpdate(state, updateOverrides);
  return {
    id: SANDBOX_ID,
    name: "review",
    size: "small",
    lifetime: "persistent",
    imageDigest: update.currentImageDigest,
    desiredImageDigest: update.desiredImageDigest,
    desiredState: "running",
    observedState: "running",
    generation: 7,
    observedGeneration: 7,
    ...rest,
    imageUpdate: update,
  };
}

function withoutImageUpdate(sandbox) {
  const { imageUpdate: _ignored, ...older } = sandbox;
  return older;
}

async function runCli(args, { directory, fetchImpl }) {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await main(
    [
      ...args,
      "--base-url",
      "http://localhost",
      "--state-dir",
      join(directory, "state"),
    ],
    {
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { WARPMETAL_OWNER_TOKEN: OWNER_TOKEN },
      fetchImpl,
    },
  );
  return { exitCode, stdout: stdout.value(), stderr: stderr.value() };
}

function updateArgs(extra = []) {
  return [
    "sandbox",
    "update",
    "--server",
    SERVER_ID,
    "--sandbox",
    SANDBOX_ID,
    ...extra,
  ];
}

function assertNoCredentialLeak(result) {
  for (const text of [result.stdout, result.stderr]) {
    assert.equal(text.includes(OWNER_TOKEN), false, "output leaked owner token");
  }
}

test("sandbox update is a truthful no-op when the harness image is current", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const current = sandboxFor("current");
  const bff = scriptedOwnerApi([{ status: 200, body: { sandbox: current } }]);
  try {
    const result = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: bff.fetchImpl,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(bff.requests.length, 1, "no action is sent for a current image");
    assert.equal(bff.requests[0].method, "GET");
    assert.equal(bff.requests[0].path, SANDBOX_PATH);
    assert.equal(
      bff.requests[0].headers.get("authorization"),
      `Bearer ${OWNER_TOKEN}`,
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.updated, false);
    assert.equal(output.state, "current");
    assert.equal(output.serverId, SERVER_ID);
    assert.equal(output.sandboxId, SANDBOX_ID);
    assert.equal(output.imageDigest, TARGET_DIGEST);
    assert.equal(output.targetImageDigest, TARGET_DIGEST);
    assert.deepEqual(output.imageUpdate, current.imageUpdate);
    assert.deepEqual(output.transitions, ["current"]);
    assert.equal(Object.hasOwn(output, "action"), false);
    assert.equal(Object.hasOwn(output, "sandbox"), false);
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update patches an available harness image through the owner action API", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  try {
    const denied = await runCli(
      updateArgs(["--image-digest", WRONG_DIGEST, "--json"]),
      { directory, fetchImpl: scriptedOwnerApi([]).fetchImpl },
    );
    assert.equal(denied.exitCode, 2, denied.stderr);
    assert.match(denied.stderr, /unknown option: --image-digest/i);
    assertNoCredentialLeak(denied);

    const available = sandboxFor("available");
    const accepted = sandboxFor("updating");
    const bff = scriptedOwnerApi([
      { status: 200, body: { sandbox: available } },
      { status: 202, body: { sandbox: accepted } },
    ]);
    const result = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: bff.fetchImpl,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(bff.requests.length, 2);
    const [probe, mutation] = bff.requests;
    assert.equal(probe.method, "GET");
    assert.equal(probe.path, SANDBOX_PATH);
    assert.equal(mutation.method, "POST");
    assert.equal(mutation.path, ACTIONS_PATH);
    assert.equal(
      mutation.headers.get("authorization"),
      `Bearer ${OWNER_TOKEN}`,
    );
    assert.match(
      mutation.headers.get("idempotency-key") ?? "",
      /^sandbox-patch_image-\d{14}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.deepEqual(mutation.body, {
      action: "patch_image",
      confirm: "patch_image",
      imageDigest: TARGET_DIGEST,
    });
    const output = JSON.parse(result.stdout);
    assert.equal(output.updated, true);
    assert.equal(output.state, "updating");
    assert.equal(output.serverId, SERVER_ID);
    assert.equal(output.sandboxId, SANDBOX_ID);
    assert.equal(output.imageDigest, OLD_DIGEST);
    assert.equal(output.targetImageDigest, TARGET_DIGEST);
    assert.equal(output.action, "patch_image");
    assert.deepEqual(output.imageUpdate, accepted.imageUpdate);
    assert.deepEqual(output.sandbox, accepted);
    assert.deepEqual(output.transitions, ["available", "updating"]);
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update accepts available projections with null current or desired digests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const accepted = sandboxFor("updating");
  const cases = [
    {
      label: "null currentImageDigest",
      sandbox: sandboxFor("available", {
        imageUpdate: {
          currentImageDigest: null,
          desiredImageDigest: OLD_DIGEST,
        },
      }),
    },
    {
      label: "null desiredImageDigest",
      sandbox: sandboxFor("available", {
        imageUpdate: {
          currentImageDigest: OLD_DIGEST,
          desiredImageDigest: null,
        },
      }),
    },
    {
      label: "null current and desired digests",
      sandbox: sandboxFor("available", {
        imageUpdate: {
          currentImageDigest: null,
          desiredImageDigest: null,
        },
      }),
    },
  ];
  try {
    for (const entry of cases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: entry.sandbox } },
        { status: 202, body: { sandbox: accepted } },
      ]);
      const result = await runCli(updateArgs(["--json"]), {
        directory,
        fetchImpl: bff.fetchImpl,
      });
      assert.equal(result.exitCode, 0, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stderr, "", entry.label);
      assert.deepEqual(
        bff.requests.map((request) => `${request.method} ${request.path}`),
        [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`],
        `${entry.label}: available projection must still POST patch_image`,
      );
      assert.deepEqual(bff.requests[1].body, {
        action: "patch_image",
        confirm: "patch_image",
        imageDigest: TARGET_DIGEST,
      });
      const output = JSON.parse(result.stdout);
      assert.equal(output.updated, true, entry.label);
      assert.equal(output.state, "updating", entry.label);
      assert.equal(output.action, "patch_image", entry.label);
      assert.equal(output.targetImageDigest, TARGET_DIGEST, entry.label);
      assert.deepEqual(output.imageUpdate, accepted.imageUpdate, entry.label);
      assertNoCredentialLeak(result);
    }

    const nullCurrent = sandboxFor("available", {
      imageUpdate: { currentImageDigest: null },
    });
    const current = sandboxFor("current");
    const waitBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: nullCurrent } },
      { status: 202, body: { sandbox: accepted } },
      { status: 200, body: { sandbox: current } },
    ]);
    const waited = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: waitBff.fetchImpl },
    );
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.equal(waited.stderr, "");
    assert.deepEqual(
      waitBff.requests.map((request) => `${request.method} ${request.path}`),
      [
        `GET ${SANDBOX_PATH}`,
        `POST ${ACTIONS_PATH}`,
        `GET ${SANDBOX_PATH}`,
      ],
    );
    const waitOutput = JSON.parse(waited.stdout);
    assert.equal(waitOutput.updated, true);
    assert.equal(waitOutput.state, "current");
    assert.equal(waitOutput.imageDigest, TARGET_DIGEST);
    assert.deepEqual(waitOutput.transitions, ["available", "updating", "current"]);
    assertNoCredentialLeak(waited);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait polls until the harness image is current", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const accepted = sandboxFor("updating");
  const current = sandboxFor("current");
  const bff = scriptedOwnerApi([
    { status: 200, body: { sandbox: available } },
    { status: 202, body: { sandbox: accepted } },
    {
      status: 200,
      body: { sandbox: sandboxFor("updating") },
      headers: { "retry-after": "1" },
    },
    { status: 200, body: { sandbox: current } },
  ]);
  try {
    const result = await runCli(
      updateArgs([
        "--wait",
        "--timeout-seconds",
        "10",
        "--idempotency-key",
        "harness-update-wait-fixture",
        "--json",
      ]),
      { directory, fetchImpl: bff.fetchImpl },
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(
      bff.requests.map((request) => `${request.method} ${request.path}`),
      [
        `GET ${SANDBOX_PATH}`,
        `POST ${ACTIONS_PATH}`,
        `GET ${SANDBOX_PATH}`,
        `GET ${SANDBOX_PATH}`,
      ],
    );
    const mutations = bff.requests.filter(
      (request) => request.method === "POST",
    );
    assert.equal(mutations.length, 1, "waiting never replays the action");
    assert.equal(
      mutations[0].headers.get("idempotency-key"),
      "harness-update-wait-fixture",
    );
    assert.deepEqual(mutations[0].body, {
      action: "patch_image",
      confirm: "patch_image",
      imageDigest: TARGET_DIGEST,
    });
    const output = JSON.parse(result.stdout);
    assert.equal(output.updated, true);
    assert.equal(output.state, "current");
    assert.equal(output.imageDigest, TARGET_DIGEST);
    assert.equal(output.targetImageDigest, TARGET_DIGEST);
    assert.equal(output.action, "patch_image");
    assert.deepEqual(output.imageUpdate, current.imageUpdate);
    assert.deepEqual(output.sandbox, current);
    assert.deepEqual(output.transitions, ["available", "updating", "current"]);
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait requires both current state and the observed target image", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const accepted = sandboxFor("updating");
  const current = sandboxFor("current");
  const updatingWithTargetDigest = sandboxFor("updating", {
    imageUpdate: { currentImageDigest: TARGET_DIGEST },
  });
  const staleCurrent = sandboxFor("current", {
    imageDigest: OLD_DIGEST,
    imageUpdate: { currentImageDigest: OLD_DIGEST },
  });
  const bff = scriptedOwnerApi([
    { status: 200, body: { sandbox: available } },
    { status: 202, body: { sandbox: accepted } },
    {
      status: 200,
      body: { sandbox: updatingWithTargetDigest },
      headers: { "retry-after": "1" },
    },
    {
      status: 200,
      body: { sandbox: staleCurrent },
      headers: { "retry-after": "1" },
    },
    { status: 200, body: { sandbox: current } },
  ]);
  try {
    const result = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "5", "--json"]),
      { directory, fetchImpl: bff.fetchImpl },
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(
      bff.requests.map((request) => `${request.method} ${request.path}`),
      [
        `GET ${SANDBOX_PATH}`,
        `POST ${ACTIONS_PATH}`,
        `GET ${SANDBOX_PATH}`,
        `GET ${SANDBOX_PATH}`,
        `GET ${SANDBOX_PATH}`,
      ],
      "a matching digest or current state alone never satisfies convergence",
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.updated, true);
    assert.equal(output.state, "current");
    assert.equal(output.imageDigest, TARGET_DIGEST);
    assert.deepEqual(output.sandbox, current);
    assert.deepEqual(output.transitions, ["available", "updating", "current"]);
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait pins each convergence digest guard to the target image", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const accepted = sandboxFor("updating");
  const current = sandboxFor("current");
  const cases = [
    {
      label: "current state with the target current digest but the old observed image",
      mixed: sandboxFor("current", { imageDigest: OLD_DIGEST }),
    },
    {
      label: "current state with the old current digest but the target observed image",
      mixed: sandboxFor("current", {
        imageDigest: TARGET_DIGEST,
        imageUpdate: {
          currentImageDigest: OLD_DIGEST,
          desiredImageDigest: OLD_DIGEST,
        },
      }),
    },
  ];
  try {
    for (const entry of cases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: available } },
        { status: 202, body: { sandbox: accepted } },
        {
          status: 200,
          body: { sandbox: entry.mixed },
          headers: { "retry-after": "1" },
        },
        { status: 200, body: { sandbox: current } },
      ]);
      const result = await runCli(
        updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
        { directory, fetchImpl: bff.fetchImpl },
      );
      assert.equal(result.exitCode, 0, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stderr, "", entry.label);
      assert.deepEqual(
        bff.requests.map((request) => `${request.method} ${request.path}`),
        [
          `GET ${SANDBOX_PATH}`,
          `POST ${ACTIONS_PATH}`,
          `GET ${SANDBOX_PATH}`,
          `GET ${SANDBOX_PATH}`,
        ],
        `${entry.label}: a partial current projection must not converge early`,
      );
      const output = JSON.parse(result.stdout);
      assert.equal(output.updated, true, entry.label);
      assert.equal(output.state, "current", entry.label);
      assert.equal(output.imageDigest, TARGET_DIGEST, entry.label);
      assert.equal(output.targetImageDigest, TARGET_DIGEST, entry.label);
      assert.deepEqual(output.imageUpdate, current.imageUpdate, entry.label);
      assert.deepEqual(output.sandbox, current, entry.label);
      assert.deepEqual(
        output.transitions,
        ["available", "updating", "current"],
        entry.label,
      );
      assertNoCredentialLeak(result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update rejects an initially stale current projection or waits for the target image", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const current = sandboxFor("current");
  const staleObserved = sandboxFor("current", { imageDigest: OLD_DIGEST });
  const staleDigest = sandboxFor("current", {
    imageDigest: TARGET_DIGEST,
    imageUpdate: {
      currentImageDigest: OLD_DIGEST,
      desiredImageDigest: OLD_DIGEST,
    },
  });
  const staleInitialCases = [
    {
      label: "old observed sandbox image",
      sandbox: staleObserved,
    },
    {
      label: "old currentImageDigest",
      sandbox: staleDigest,
    },
  ];
  try {
    for (const entry of staleInitialCases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: entry.sandbox } },
      ]);
      const result = await runCli(updateArgs(["--json"]), {
        directory,
        fetchImpl: bff.fetchImpl,
      });
      assert.equal(result.exitCode, 3, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.equal(
        bff.requests.length,
        1,
        `${entry.label}: an inconsistent initial current must not mutate`,
      );
      assert.equal(bff.requests[0].method, "GET");
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "invalid_response", entry.label);
      assert.match(
        error.message,
        /invalid sandbox imageUpdate projection/i,
        entry.label,
      );
      assert.match(error.message, /inconsistent/i, entry.label);
      assert.match(error.message, /no update was attempted/i, entry.label);
      assertNoCredentialLeak(result);
    }

    const waitStaleObservedBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: staleObserved } },
      {
        status: 200,
        body: { sandbox: staleObserved },
        headers: { "retry-after": "1" },
      },
      { status: 200, body: { sandbox: current } },
    ]);
    const waitedStaleObserved = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: waitStaleObservedBff.fetchImpl },
    );
    assert.equal(waitedStaleObserved.exitCode, 0, waitedStaleObserved.stderr);
    assert.equal(waitedStaleObserved.stderr, "");
    assert.deepEqual(
      waitStaleObservedBff.requests.map(
        (request) => `${request.method} ${request.path}`,
      ),
      [
        `GET ${SANDBOX_PATH}`,
        `GET ${SANDBOX_PATH}`,
        `GET ${SANDBOX_PATH}`,
      ],
      "an initially stale current waits without sending patch_image",
    );
    const waitedStaleObservedOutput = JSON.parse(waitedStaleObserved.stdout);
    assert.equal(waitedStaleObservedOutput.updated, false);
    assert.equal(waitedStaleObservedOutput.state, "current");
    assert.equal(waitedStaleObservedOutput.imageDigest, TARGET_DIGEST);
    assert.equal(Object.hasOwn(waitedStaleObservedOutput, "sandbox"), false);
    assert.deepEqual(waitedStaleObservedOutput.imageUpdate, current.imageUpdate);
    assert.deepEqual(waitedStaleObservedOutput.transitions, ["current"]);
    assert.equal(Object.hasOwn(waitedStaleObservedOutput, "action"), false);
    assertNoCredentialLeak(waitedStaleObserved);

    const waitStaleDigestBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: staleDigest } },
      { status: 200, body: { sandbox: current } },
    ]);
    const waitedStaleDigest = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: waitStaleDigestBff.fetchImpl },
    );
    assert.equal(waitedStaleDigest.exitCode, 0, waitedStaleDigest.stderr);
    assert.equal(waitedStaleDigest.stderr, "");
    assert.deepEqual(
      waitStaleDigestBff.requests.map(
        (request) => `${request.method} ${request.path}`,
      ),
      [`GET ${SANDBOX_PATH}`, `GET ${SANDBOX_PATH}`],
      "a stale currentImageDigest is not accepted before the observed image matches",
    );
    const waitedStaleDigestOutput = JSON.parse(waitedStaleDigest.stdout);
    assert.equal(waitedStaleDigestOutput.updated, false);
    assert.equal(waitedStaleDigestOutput.state, "current");
    assert.equal(waitedStaleDigestOutput.imageDigest, TARGET_DIGEST);
    assert.equal(Object.hasOwn(waitedStaleDigestOutput, "sandbox"), false);
    assert.deepEqual(waitedStaleDigestOutput.transitions, ["current"]);
    assertNoCredentialLeak(waitedStaleDigest);

    const timeoutBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: staleObserved } },
      {
        status: 200,
        body: { sandbox: staleObserved },
        headers: { "retry-after": "1" },
      },
      {
        status: 200,
        body: { sandbox: staleObserved },
        headers: { "retry-after": "1" },
      },
    ]);
    const timedOut = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "1", "--json"]),
      { directory, fetchImpl: timeoutBff.fetchImpl },
    );
    assert.equal(timedOut.exitCode, 8, timedOut.stderr);
    assert.equal(timedOut.stdout, "");
    const timeoutError = JSON.parse(timedOut.stderr).error;
    assert.equal(timeoutError.code, "sandbox_update_timeout");
    assert.match(timeoutError.message, /last state: current/i);
    assert.equal(
      timeoutBff.requests.some((request) => request.method === "POST"),
      false,
      "waiting on a stale current never patches",
    );
    assert.ok(
      timeoutBff.requests.length >= 2,
      "the initial read and at least one poll were required before timing out",
    );
    assert.ok(
      timeoutBff.requests.every((request) => request.method === "GET"),
      "a stale current wait only reads sandbox state",
    );
    assertNoCredentialLeak(timedOut);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update checks accepted current projections against the observed target image", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const current = sandboxFor("current");
  const staleAccepted = sandboxFor("current", { imageDigest: OLD_DIGEST });
  try {
    const noWaitBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: available } },
      { status: 202, body: { sandbox: staleAccepted } },
    ]);
    const noWait = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: noWaitBff.fetchImpl,
    });
    assert.equal(noWait.exitCode, 3, noWait.stderr);
    assert.equal(noWait.stdout, "");
    assert.deepEqual(
      noWaitBff.requests.map((request) => `${request.method} ${request.path}`),
      [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`],
      "an accepted stale current must not be reported as success",
    );
    const noWaitError = JSON.parse(noWait.stderr).error;
    assert.equal(noWaitError.code, "invalid_response");
    assert.match(noWaitError.message, /sandbox action response/i);
    assert.match(noWaitError.message, /inconsistent/i);
    assertNoCredentialLeak(noWait);

    const waitBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: available } },
      { status: 202, body: { sandbox: staleAccepted } },
      { status: 200, body: { sandbox: current } },
    ]);
    const waited = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: waitBff.fetchImpl },
    );
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.equal(waited.stderr, "");
    assert.deepEqual(
      waitBff.requests.map((request) => `${request.method} ${request.path}`),
      [
        `GET ${SANDBOX_PATH}`,
        `POST ${ACTIONS_PATH}`,
        `GET ${SANDBOX_PATH}`,
      ],
      "an accepted stale current waits for the observed target image",
    );
    const waitedOutput = JSON.parse(waited.stdout);
    assert.equal(waitedOutput.updated, true);
    assert.equal(waitedOutput.state, "current");
    assert.equal(waitedOutput.imageDigest, TARGET_DIGEST);
    assert.deepEqual(waitedOutput.transitions, ["available", "current"]);
    assert.deepEqual(waitedOutput.sandbox, current);
    assert.deepEqual(waitedOutput.imageUpdate, current.imageUpdate);
    assertNoCredentialLeak(waited);

    const convergedBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: available } },
      { status: 202, body: { sandbox: current } },
    ]);
    const converged = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: convergedBff.fetchImpl },
    );
    assert.equal(converged.exitCode, 0, converged.stderr);
    assert.equal(converged.stderr, "");
    assert.deepEqual(
      convergedBff.requests.map(
        (request) => `${request.method} ${request.path}`,
      ),
      [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`],
      "an accepted converged current needs no additional poll",
    );
    const convergedOutput = JSON.parse(converged.stdout);
    assert.equal(convergedOutput.updated, true);
    assert.equal(convergedOutput.state, "current");
    assert.equal(convergedOutput.imageDigest, TARGET_DIGEST);
    assert.deepEqual(convergedOutput.transitions, ["available", "current"]);
    assert.deepEqual(convergedOutput.sandbox, current);
    assertNoCredentialLeak(converged);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update reports an in-progress image update and waits only with --wait", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  try {
    const updating = sandboxFor("updating");
    const noWaitBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: updating } },
    ]);
    const noWait = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: noWaitBff.fetchImpl,
    });
    assert.equal(noWait.exitCode, 0, noWait.stderr);
    assert.equal(noWait.stderr, "");
    assert.equal(noWaitBff.requests.length, 1, "no action is sent while updating");
    const noWaitOutput = JSON.parse(noWait.stdout);
    assert.equal(noWaitOutput.updated, false);
    assert.equal(noWaitOutput.state, "updating");
    assert.equal(noWaitOutput.imageDigest, OLD_DIGEST);
    assert.equal(noWaitOutput.targetImageDigest, TARGET_DIGEST);
    assert.deepEqual(noWaitOutput.imageUpdate, updating.imageUpdate);
    assert.deepEqual(noWaitOutput.transitions, ["updating"]);
    assert.equal(Object.hasOwn(noWaitOutput, "action"), false);
    assert.equal(Object.hasOwn(noWaitOutput, "sandbox"), false);
    assertNoCredentialLeak(noWait);

    const current = sandboxFor("current");
    const waitBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: updating } },
      {
        status: 200,
        body: { sandbox: sandboxFor("updating") },
        headers: { "retry-after": "1" },
      },
      { status: 200, body: { sandbox: current } },
    ]);
    const waited = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: waitBff.fetchImpl },
    );
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.equal(waited.stderr, "");
    assert.equal(
      waitBff.requests.some((request) => request.method === "POST"),
      false,
      "waiting on an in-progress update never replays the action",
    );
    assert.equal(waitBff.requests.length, 3);
    const waitOutput = JSON.parse(waited.stdout);
    assert.equal(waitOutput.updated, false, "this invocation sent no action");
    assert.equal(waitOutput.state, "current");
    assert.equal(waitOutput.imageDigest, TARGET_DIGEST);
    assert.deepEqual(waitOutput.imageUpdate, current.imageUpdate);
    assert.equal(Object.hasOwn(waitOutput, "action"), false);
    assert.deepEqual(waitOutput.transitions, ["updating", "current"]);
    assertNoCredentialLeak(waited);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait times out with a stable code when the image stays in progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const updating = sandboxFor("updating");
  const bff = scriptedOwnerApi([
    { status: 200, body: { sandbox: sandboxFor("available") } },
    { status: 202, body: { sandbox: updating } },
    {
      status: 200,
      body: { sandbox: updating },
      headers: { "retry-after": "1" },
    },
    {
      status: 200,
      body: { sandbox: updating },
      headers: { "retry-after": "1" },
    },
    {
      status: 200,
      body: { sandbox: updating },
      headers: { "retry-after": "1" },
    },
  ]);
  try {
    const result = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "1", "--json"]),
      { directory, fetchImpl: bff.fetchImpl },
    );
    assert.equal(result.exitCode, 8, result.stderr);
    assert.equal(result.stdout, "");
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, "sandbox_update_timeout");
    assert.match(
      error.message,
      /did not reach the current harness image before the timeout/i,
    );
    assert.match(error.message, /last state: updating/i);
    const mutations = bff.requests.filter(
      (request) => request.method === "POST",
    );
    assert.equal(mutations.length, 1, "the action is sent once before timing out");
    assert.equal(bff.requests[0].method, "GET");
    assert.equal(bff.requests[1].method, "POST");
    assert.ok(
      bff.requests.slice(2).every((request) => request.method === "GET"),
      "the timeout only polls sandbox state",
    );
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait bounds the deadline from the initial requests and clamps retries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const timeoutSeconds = 1;
  const requests = [];
  let index = 0;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const pathname = new URL(url).pathname;
    requests.push(`${method} ${pathname}`);
    index += 1;
    if (index <= 2) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
    }
    if (method === "GET" && pathname === SANDBOX_PATH) {
      return jsonResponse(200, {
        sandbox: index === 1 ? sandboxFor("available") : sandboxFor("updating"),
      });
    }
    if (method === "POST" && pathname === ACTIONS_PATH) {
      return jsonResponse(202, { sandbox: sandboxFor("updating") });
    }
    return jsonResponse(404, { error: { message: "unexpected request" } });
  };
  try {
    const startedAt = Date.now();
    const result = await runCli(
      updateArgs([
        "--wait",
        "--timeout-seconds",
        String(timeoutSeconds),
        "--json",
      ]),
      { directory, fetchImpl },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.exitCode, 8, result.stderr);
    assert.equal(result.stdout, "");
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, "sandbox_update_timeout");
    assert.match(error.message, /last state: updating/i);
    assert.ok(
      elapsedMs >= 900,
      `elapsed ${elapsedMs}ms did not wait for the bounded timeout`,
    );
    assert.ok(
      elapsedMs <= 1500,
      `elapsed ${elapsedMs}ms exceeded the 1000ms wait bound and tolerance`,
    );
    assert.equal(
      requests.filter((request) => request.startsWith("POST ")).length,
      1,
      "the action is sent once before timing out",
    );
    assert.equal(requests[0], `GET ${SANDBOX_PATH}`);
    assert.equal(requests[1], `POST ${ACTIONS_PATH}`);
    assert.ok(
      requests.slice(2).every((request) => request.startsWith("GET ")),
      "the timeout only polls sandbox state",
    );
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait checks the deadline before patch_image and the first poll", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const timeoutSeconds = 1;
  const slowRequestMs = 1200;
  const scenarios = [
    {
      label: "long initial read",
      delayMethod: "GET",
      delayPath: SANDBOX_PATH,
      expectedRequests: [`GET ${SANDBOX_PATH}`],
      expectedLastState: "available",
    },
    {
      label: "long patch request",
      delayMethod: "POST",
      delayPath: ACTIONS_PATH,
      expectedRequests: [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`],
      expectedLastState: "updating",
    },
  ];
  try {
    for (const scenario of scenarios) {
      const requests = [];
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || "GET";
        const pathname = new URL(url).pathname;
        requests.push(`${method} ${pathname}`);
        if (
          method === scenario.delayMethod &&
          pathname === scenario.delayPath
        ) {
          await new Promise((resolveDelay) =>
            setTimeout(resolveDelay, slowRequestMs),
          );
        }
        if (method === "GET" && pathname === SANDBOX_PATH) {
          return jsonResponse(200, {
            sandbox:
              requests.length === 1
                ? sandboxFor("available")
                : sandboxFor("updating"),
          });
        }
        if (method === "POST" && pathname === ACTIONS_PATH) {
          return jsonResponse(202, { sandbox: sandboxFor("updating") });
        }
        return jsonResponse(404, { error: { message: "unexpected request" } });
      };
      const startedAt = Date.now();
      const result = await runCli(
        updateArgs([
          "--wait",
          "--timeout-seconds",
          String(timeoutSeconds),
          "--json",
        ]),
        { directory, fetchImpl },
      );
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.exitCode, 8, `${scenario.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${scenario.label}: unexpected stdout`);
      assert.deepEqual(
        requests,
        scenario.expectedRequests,
        `${scenario.label}: an expired wait must not issue later requests`,
      );
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "sandbox_update_timeout", scenario.label);
      assert.match(
        error.message,
        new RegExp(`last state: ${scenario.expectedLastState}`, "i"),
        scenario.label,
      );
      assert.ok(
        elapsedMs >= slowRequestMs - 50,
        `${scenario.label}: elapsed ${elapsedMs}ms did not include the slow request`,
      );
      assert.ok(
        elapsedMs <= slowRequestMs + 600,
        `${scenario.label}: elapsed ${elapsedMs}ms exceeded the anchored deadline tolerance`,
      );
      assertNoCredentialLeak(result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update refuses unsupported, unknown, and older-backend projections without mutating", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const cases = [
    {
      label: "unsupported runtime",
      sandbox: sandboxFor("unsupported"),
      guidance: [
        /runtime_not_refresh_capable/,
        /Agent Runtime to >= 0\.1\.24.*create a new sandbox/i,
      ],
    },
    {
      label: "unsupported sandbox being removed",
      sandbox: sandboxFor("unsupported", {
        imageUpdate: { reason: "sandbox_not_active" },
      }),
      guidance: [/sandbox_not_active/, /being removed or has expired/i],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i, /runtime_not_refresh_capable/],
    },
    {
      label: "unknown image update target",
      sandbox: sandboxFor("unknown"),
      guidance: [
        /target_image_unavailable/,
        /production sandbox image target is not configured/i,
        /retry|configure/i,
      ],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
    {
      label: "unknown runtime version",
      sandbox: sandboxFor("unknown", {
        imageUpdate: {
          targetImageDigest: TARGET_DIGEST,
          reason: "runtime_version_unknown",
        },
      }),
      guidance: [
        /runtime_version_unknown/,
        /version is not reported/i,
        /Upgrade the Agent Runtime/i,
      ],
    },
    {
      label: "older backend without imageUpdate",
      sandbox: withoutImageUpdate(sandboxFor("available")),
      guidance: [
        /older backend/i,
        /update the WarpMetal backend\/CLI/i,
        /create a new sandbox/i,
      ],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
  ];
  try {
    for (const entry of cases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: entry.sandbox } },
      ]);
      const result = await runCli(updateArgs(["--json"]), {
        directory,
        fetchImpl: bff.fetchImpl,
      });
      assert.equal(result.exitCode, 5, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.equal(bff.requests.length, 1, `${entry.label}: must only read`);
      assert.equal(bff.requests[0].method, "GET");
      const error = JSON.parse(result.stderr).error;
      assert.equal(
        error.code,
        "sandbox_image_refresh_unsupported",
        entry.label,
      );
      for (const pattern of entry.guidance) {
        assert.match(error.message, pattern, `${entry.label}: ${pattern}`);
      }
      for (const pattern of entry.forbidden ?? []) {
        assert.doesNotMatch(
          error.message,
          pattern,
          `${entry.label}: must not match ${pattern}`,
        );
      }
      assert.match(error.message, /no update was attempted/i, entry.label);
      assertNoCredentialLeak(result);
    }

    const humanBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("unsupported") } },
    ]);
    const human = await runCli(updateArgs(), {
      directory,
      fetchImpl: humanBff.fetchImpl,
    });
    assert.equal(human.exitCode, 5, human.stderr);
    assert.equal(human.stdout, "");
    assert.equal(humanBff.requests.length, 1);
    assert.match(
      human.stderr,
      /Error: .*Agent Runtime to >= 0\.1\.24.*create a new sandbox/i,
    );
    assertNoCredentialLeak(human);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update validates the closed imageUpdate projection before any mutation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const base = imageUpdate("available");
  const without = (key) => {
    const { [key]: _omitted, ...rest } = base;
    return rest;
  };
  const cases = [
    { label: "missing action", projection: without("action") },
    {
      label: "missing currentImageDigest",
      projection: without("currentImageDigest"),
    },
    {
      label: "missing desiredImageDigest",
      projection: without("desiredImageDigest"),
    },
    {
      label: "missing targetImageDigest",
      projection: without("targetImageDigest"),
    },
    { label: "missing reason", projection: without("reason") },
    {
      label: "missing refreshSupported",
      projection: without("refreshSupported"),
    },
    {
      label: "refreshSupported false",
      projection: { ...base, refreshSupported: false },
    },
    {
      label: "available with null action",
      projection: { ...base, action: null },
    },
    {
      label: "available with non-patch_image action",
      projection: { ...base, action: "refresh_image" },
    },
    {
      label: "non-boolean refreshSupported on available",
      projection: { ...base, refreshSupported: "true" },
    },
    {
      label: "non-boolean refreshSupported on current",
      projection: { ...imageUpdate("current"), refreshSupported: "true" },
    },
    {
      label: "non-boolean refreshSupported on updating",
      projection: { ...imageUpdate("updating"), refreshSupported: 1 },
    },
    {
      label: "non-boolean refreshSupported on unsupported",
      projection: { ...imageUpdate("unsupported"), refreshSupported: null },
    },
    {
      label: "non-boolean refreshSupported on unknown",
      projection: { ...imageUpdate("unknown"), refreshSupported: "yes" },
    },
    {
      label: "blank currentImageDigest",
      projection: { ...base, currentImageDigest: "" },
    },
    {
      label: "blank desiredImageDigest",
      projection: { ...base, desiredImageDigest: " " },
    },
    {
      label: "blank targetImageDigest",
      projection: { ...base, targetImageDigest: "" },
    },
    {
      label: "null targetImageDigest on available",
      projection: { ...base, targetImageDigest: null },
    },
    {
      label: "non-immutable targetImageDigest on available",
      projection: {
        ...base,
        targetImageDigest: "ghcr.io/warpmetal/warpmetal-agent-sandbox:latest",
      },
    },
    {
      label: "current with null target",
      projection: { ...imageUpdate("current"), targetImageDigest: null },
    },
    {
      label: "updating with null target",
      projection: { ...imageUpdate("updating"), targetImageDigest: null },
    },
    {
      label: "non-immutable updating target",
      projection: {
        ...imageUpdate("updating"),
        targetImageDigest: "ghcr.io/warpmetal/warpmetal-agent-sandbox:latest",
      },
    },
    {
      label: "non-immutable current target",
      projection: {
        ...imageUpdate("current"),
        targetImageDigest: "sha256:abc",
      },
    },
    {
      label: "non-immutable unsupported target",
      projection: {
        ...imageUpdate("unsupported"),
        targetImageDigest: "latest",
      },
    },
    {
      label: "wrong state updating",
      projection: { ...base, state: "updating" },
    },
    {
      label: "wrong state unsupported",
      projection: { ...base, state: "unsupported" },
    },
    {
      label: "wrong state unrecognized",
      projection: { ...base, state: "failed" },
    },
    {
      label: "extra projection key",
      projection: { ...base, unexpected: true },
    },
    {
      label: "oversized reason",
      projection: { ...base, reason: "x".repeat(65) },
    },
    { label: "non-string reason", projection: { ...base, reason: 7 } },
  ];
  try {
    for (const entry of cases) {
      const sandbox = sandboxFor("available");
      sandbox.imageUpdate = entry.projection;
      const bff = scriptedOwnerApi([{ status: 200, body: { sandbox } }]);
      const result = await runCli(updateArgs(["--json"]), {
        directory,
        fetchImpl: bff.fetchImpl,
      });
      assert.equal(result.exitCode, 3, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.equal(
        bff.requests.length,
        1,
        `${entry.label}: no mutation may be sent`,
      );
      assert.equal(bff.requests[0].method, "GET");
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "invalid_response", entry.label);
      assert.match(
        error.message,
        /invalid sandbox imageUpdate projection/i,
        entry.label,
      );
      assert.match(error.message, /no update was attempted/i, entry.label);
      assertNoCredentialLeak(result);
    }

    const nonObjectSandbox = sandboxFor("available");
    nonObjectSandbox.imageUpdate = "available";
    const nonObjectBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: nonObjectSandbox } },
    ]);
    const nonObject = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: nonObjectBff.fetchImpl,
    });
    assert.equal(nonObject.exitCode, 3, nonObject.stderr);
    assert.equal(nonObjectBff.requests.length, 1);
    assert.equal(
      JSON.parse(nonObject.stderr).error.code,
      "invalid_response",
    );
    assertNoCredentialLeak(nonObject);

    const nullReasonSandbox = sandboxFor("available", {
      imageUpdate: { reason: null },
    });
    const nullReasonBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: nullReasonSandbox } },
      { status: 202, body: { sandbox: sandboxFor("updating") } },
    ]);
    const nullReason = await runCli(updateArgs(["--json"]), {
      directory,
      fetchImpl: nullReasonBff.fetchImpl,
    });
    assert.equal(nullReason.exitCode, 0, nullReason.stderr);
    assert.equal(
      nullReasonBff.requests.length,
      2,
      "a null bounded reason is accepted",
    );
    assert.equal(nullReasonBff.requests[1].method, "POST");
    assertNoCredentialLeak(nullReason);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update rejects malformed accepted and poll imageUpdate projections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const accepted = sandboxFor("updating");
  const cases = [
    {
      label: "accepted non-object projection",
      acceptedImageUpdate: "updating",
      expectedRequests: 2,
      stagePattern: /sandbox action response/i,
    },
    {
      label: "accepted projection with null target",
      acceptedImageUpdate: { ...accepted.imageUpdate, targetImageDigest: null },
      expectedRequests: 2,
      stagePattern: /sandbox action response/i,
    },
    {
      label: "poll projection with non-boolean refreshSupported",
      pollImageUpdate: { ...accepted.imageUpdate, refreshSupported: "yes" },
      expectedRequests: 3,
      stagePattern: /while waiting/i,
    },
    {
      label: "poll projection with non-immutable target",
      pollImageUpdate: {
        ...accepted.imageUpdate,
        targetImageDigest: "ghcr.io/warpmetal/warpmetal-agent-sandbox:latest",
      },
      expectedRequests: 3,
      stagePattern: /while waiting/i,
    },
  ];
  try {
    for (const entry of cases) {
      const responses = [{ status: 200, body: { sandbox: available } }];
      if (entry.acceptedImageUpdate !== undefined) {
        responses.push({
          status: 202,
          body: {
            sandbox: { ...accepted, imageUpdate: entry.acceptedImageUpdate },
          },
        });
      } else {
        responses.push({ status: 202, body: { sandbox: accepted } });
        responses.push({
          status: 200,
          body: {
            sandbox: { ...accepted, imageUpdate: entry.pollImageUpdate },
          },
        });
      }
      const bff = scriptedOwnerApi(responses);
      const result = await runCli(
        updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
        { directory, fetchImpl: bff.fetchImpl },
      );
      assert.equal(result.exitCode, 3, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.deepEqual(
        bff.requests.map((request) => `${request.method} ${request.path}`),
        [
          `GET ${SANDBOX_PATH}`,
          `POST ${ACTIONS_PATH}`,
          ...(entry.expectedRequests === 3 ? [`GET ${SANDBOX_PATH}`] : []),
        ],
        `${entry.label}: malformed projection must not trigger further requests`,
      );
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "invalid_response", entry.label);
      assert.match(
        error.message,
        /invalid sandbox imageUpdate projection/i,
        entry.label,
      );
      assert.match(error.message, entry.stagePattern, entry.label);
      assertNoCredentialLeak(result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait fails fast when the production target rotates after the patch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const accepted = sandboxFor("updating");
  const rotated = sandboxFor("available", {
    imageUpdate: {
      currentImageDigest: TARGET_DIGEST,
      desiredImageDigest: TARGET_DIGEST,
      targetImageDigest: WRONG_DIGEST,
    },
  });
  const bff = scriptedOwnerApi([
    { status: 200, body: { sandbox: available } },
    { status: 202, body: { sandbox: accepted } },
    {
      status: 200,
      body: { sandbox: rotated },
      headers: { "retry-after": "1" },
    },
  ]);
  try {
    const result = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
      { directory, fetchImpl: bff.fetchImpl },
    );
    assert.equal(result.exitCode, 5, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(
      bff.requests.map((request) => `${request.method} ${request.path}`),
      [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`, `GET ${SANDBOX_PATH}`],
      "target rotation fails on the first poll without another request",
    );
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, "sandbox_image_target_changed");
    assert.match(error.message, /target changed/i);
    assert.match(error.message, /re-run/i);
    assert.equal(error.message.includes(TARGET_DIGEST), true);
    assert.equal(error.message.includes(WRONG_DIGEST), true);
    assertNoCredentialLeak(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update fails fast when the accepted patch reports a rotated target", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available");
  const rotatedAccepted = sandboxFor("updating", {
    imageUpdate: { targetImageDigest: WRONG_DIGEST },
  });
  const modeCases = [
    { label: "waiting", extraArgs: ["--wait", "--timeout-seconds", "10"] },
    { label: "without waiting", extraArgs: [] },
  ];
  try {
    for (const entry of modeCases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: available } },
        { status: 202, body: { sandbox: rotatedAccepted } },
      ]);
      const result = await runCli(updateArgs([...entry.extraArgs, "--json"]), {
        directory,
        fetchImpl: bff.fetchImpl,
      });
      assert.equal(result.exitCode, 5, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.deepEqual(
        bff.requests.map((request) => `${request.method} ${request.path}`),
        [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`],
        `${entry.label}: accepted target rotation fails before polling`,
      );
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "sandbox_image_target_changed", entry.label);
      assert.match(error.message, /target changed/i, entry.label);
      assert.match(error.message, /re-run/i, entry.label);
      assert.equal(error.message.includes(TARGET_DIGEST), true, entry.label);
      assert.equal(error.message.includes(WRONG_DIGEST), true, entry.label);
      assertNoCredentialLeak(result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait fails fast when a poll reports unsupported, unknown, or terminal state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const cases = [
    {
      label: "unsupported runtime",
      sandbox: sandboxFor("updating", {
        imageUpdate: {
          state: "unsupported",
          refreshSupported: false,
          action: null,
          reason: "runtime_not_refresh_capable",
        },
      }),
      guidance: [
        /runtime_not_refresh_capable/,
        /Agent Runtime to >= 0\.1\.24.*create a new sandbox/i,
      ],
    },
    {
      label: "unsupported sandbox being removed",
      sandbox: sandboxFor("updating", {
        imageUpdate: {
          state: "unsupported",
          refreshSupported: false,
          action: null,
          reason: "sandbox_not_active",
        },
      }),
      guidance: [/sandbox_not_active/, /being removed or has expired/i],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i, /runtime_not_refresh_capable/],
    },
    {
      label: "unknown target unavailable",
      sandbox: sandboxFor("updating", {
        imageUpdate: {
          state: "unknown",
          targetImageDigest: null,
          refreshSupported: false,
          action: null,
          reason: "target_image_unavailable",
        },
      }),
      guidance: [
        /target_image_unavailable/,
        /production sandbox image target is not configured/i,
        /retry/i,
      ],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
    {
      label: "unknown runtime version",
      sandbox: sandboxFor("updating", {
        imageUpdate: {
          state: "unknown",
          refreshSupported: false,
          action: null,
          reason: "runtime_version_unknown",
        },
      }),
      guidance: [
        /runtime_version_unknown/,
        /version is not reported/i,
        /Upgrade the Agent Runtime/i,
      ],
    },
    {
      label: "terminal failed sandbox",
      sandbox: sandboxFor("updating", { observedState: "failed" }),
      guidance: [/failed state/i, /retry|create a new sandbox/i],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
    {
      label: "terminal deleted sandbox",
      sandbox: sandboxFor("updating", { observedState: "deleted" }),
      guidance: [/being removed or has expired/i],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
    {
      label: "terminal stopped sandbox",
      sandbox: sandboxFor("updating", { observedState: "stopped" }),
      guidance: [/stopped/i, /start the sandbox/i],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
    {
      label: "terminal expired sandbox",
      sandbox: sandboxFor("updating", { observedState: "expired" }),
      guidance: [
        /being removed or has expired/i,
        /observed state: expired/i,
        /create a new sandbox/i,
      ],
      forbidden: [RUNTIME_UPGRADE_TEXT, /Agent Runtime/i],
    },
  ];
  try {
    for (const entry of cases) {
      const bff = scriptedOwnerApi([
        { status: 200, body: { sandbox: sandboxFor("available") } },
        { status: 202, body: { sandbox: sandboxFor("updating") } },
        {
          status: 200,
          body: { sandbox: entry.sandbox },
          headers: { "retry-after": "1" },
        },
      ]);
      const result = await runCli(
        updateArgs(["--wait", "--timeout-seconds", "10", "--json"]),
        { directory, fetchImpl: bff.fetchImpl },
      );
      assert.equal(result.exitCode, 5, `${entry.label}: ${result.stderr}`);
      assert.equal(result.stdout, "", `${entry.label}: unexpected stdout`);
      assert.equal(
        bff.requests.length,
        3,
        `${entry.label}: the first failing poll must fail fast`,
      );
      assert.deepEqual(
        bff.requests.map((request) => `${request.method} ${request.path}`),
        [`GET ${SANDBOX_PATH}`, `POST ${ACTIONS_PATH}`, `GET ${SANDBOX_PATH}`],
        entry.label,
      );
      const error = JSON.parse(result.stderr).error;
      assert.equal(error.code, "sandbox_update_failed", entry.label);
      for (const pattern of entry.guidance) {
        assert.match(error.message, pattern, `${entry.label}: ${pattern}`);
      }
      for (const pattern of entry.forbidden ?? []) {
        assert.doesNotMatch(
          error.message,
          pattern,
          `${entry.label}: must not match ${pattern}`,
        );
      }
      assertNoCredentialLeak(result);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update human output reports truthful progress without leaking credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  try {
    const currentBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("current") } },
    ]);
    const currentResult = await runCli(updateArgs(), {
      directory,
      fetchImpl: currentBff.fetchImpl,
    });
    assert.equal(currentResult.exitCode, 0, currentResult.stderr);
    assert.equal(currentResult.stderr, "");
    assert.equal(
      currentResult.stdout,
      `Sandbox ${SANDBOX_ID} is already on the current harness image (${TARGET_DIGEST}).\n`,
    );
    assert.equal(currentBff.requests.length, 1);
    assertNoCredentialLeak(currentResult);

    const startedBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("available") } },
      { status: 202, body: { sandbox: sandboxFor("updating") } },
    ]);
    const startedResult = await runCli(updateArgs(), {
      directory,
      fetchImpl: startedBff.fetchImpl,
    });
    assert.equal(startedResult.exitCode, 0, startedResult.stderr);
    assert.equal(startedResult.stderr, "");
    assert.equal(
      startedResult.stdout,
      `Sandbox ${SANDBOX_ID}: harness update started (patch_image; available -> updating); target ${TARGET_DIGEST}. Run again with --wait to confirm the image becomes current.\n`,
    );
    assertNoCredentialLeak(startedResult);

    const progressBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("updating") } },
    ]);
    const progressResult = await runCli(updateArgs(), {
      directory,
      fetchImpl: progressBff.fetchImpl,
    });
    assert.equal(progressResult.exitCode, 0, progressResult.stderr);
    assert.equal(progressResult.stderr, "");
    assert.equal(
      progressResult.stdout,
      `Sandbox ${SANDBOX_ID}: harness update in progress (updating); target ${TARGET_DIGEST}.\n`,
    );
    assert.equal(progressBff.requests.length, 1);
    assertNoCredentialLeak(progressResult);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox update --wait human output reports exact convergence transitions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  try {
    const availableBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("available") } },
      { status: 202, body: { sandbox: sandboxFor("updating") } },
      { status: 200, body: { sandbox: sandboxFor("current") } },
    ]);
    const availableResult = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10"]),
      { directory, fetchImpl: availableBff.fetchImpl },
    );
    assert.equal(availableResult.exitCode, 0, availableResult.stderr);
    assert.equal(availableResult.stderr, "");
    assert.equal(
      availableResult.stdout,
      `Sandbox ${SANDBOX_ID}: harness update available -> updating -> current; image ${TARGET_DIGEST}.\n`,
    );
    assert.equal(availableBff.requests.length, 3);
    assertNoCredentialLeak(availableResult);

    const updatingBff = scriptedOwnerApi([
      { status: 200, body: { sandbox: sandboxFor("updating") } },
      { status: 200, body: { sandbox: sandboxFor("current") } },
    ]);
    const updatingResult = await runCli(
      updateArgs(["--wait", "--timeout-seconds", "10"]),
      { directory, fetchImpl: updatingBff.fetchImpl },
    );
    assert.equal(updatingResult.exitCode, 0, updatingResult.stderr);
    assert.equal(updatingResult.stderr, "");
    assert.equal(
      updatingResult.stdout,
      `Sandbox ${SANDBOX_ID}: harness update updating -> current; image ${TARGET_DIGEST}.\n`,
    );
    assert.equal(updatingBff.requests.length, 2);
    assertNoCredentialLeak(updatingResult);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sandbox list and get pass imageUpdate through unchanged and surface the human update hint", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const available = sandboxFor("available", {
    id: "sbx_available",
    name: "review",
  });
  const current = sandboxFor("current", {
    id: "sbx_current",
    name: "steady",
  });
  const updating = sandboxFor("updating", {
    id: "sbx_updating",
    name: "rollout",
  });
  const boxes = new Map([
    [available.id, available],
    [current.id, current],
    [updating.id, updating],
  ]);
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (init.method === "GET" && pathname === `/servers/${SERVER_ID}/sandboxes`) {
      return jsonResponse(200, {
        runtime: { state: "ready", desiredRevision: 2, appliedRevision: 2 },
        sandboxes: [available, current, updating],
      });
    }
    if (init.method === "GET" && pathname.startsWith(`/servers/${SERVER_ID}/sandboxes/`)) {
      const sandbox = boxes.get(pathname.split("/").at(-1));
      if (sandbox) return jsonResponse(200, { sandbox });
    }
    return jsonResponse(404, { error: { message: "not found" } });
  };
  try {
    const listedJson = await runCli(
      ["sandbox", "list", "--server", SERVER_ID, "--json"],
      { directory, fetchImpl },
    );
    assert.equal(listedJson.exitCode, 0, listedJson.stderr);
    const listed = JSON.parse(listedJson.stdout);
    assert.deepEqual(
      listed.sandboxes.map((sandbox) => sandbox.imageUpdate),
      [available.imageUpdate, current.imageUpdate, updating.imageUpdate],
    );
    assertNoCredentialLeak(listedJson);

    const listedHuman = await runCli(["sandbox", "list", "--server", SERVER_ID], {
      directory,
      fetchImpl,
    });
    assert.equal(listedHuman.exitCode, 0, listedHuman.stderr);
    assert.equal(listedHuman.stderr, "");
    assert.equal(
      listedHuman.stdout,
      [
        `${available.id} ${available.name} ${available.observedState}`,
        UPDATE_HINT.replace(SANDBOX_ID, available.id),
        `${current.id} ${current.name} ${current.observedState}`,
        `${updating.id} ${updating.name} ${updating.observedState}`,
        "",
      ].join("\n"),
    );
    assertNoCredentialLeak(listedHuman);

    for (const sandbox of [available, current, updating]) {
      const fetchedJson = await runCli(
        [
          "sandbox",
          "get",
          "--server",
          SERVER_ID,
          "--sandbox",
          sandbox.id,
          "--json",
        ],
        { directory, fetchImpl },
      );
      assert.equal(fetchedJson.exitCode, 0, fetchedJson.stderr);
      assert.deepEqual(
        JSON.parse(fetchedJson.stdout).sandbox.imageUpdate,
        sandbox.imageUpdate,
      );
      assertNoCredentialLeak(fetchedJson);
    }

    const availableHuman = await runCli(
      [
        "sandbox",
        "get",
        "--server",
        SERVER_ID,
        "--sandbox",
        available.id,
      ],
      { directory, fetchImpl },
    );
    assert.equal(availableHuman.exitCode, 0, availableHuman.stderr);
    assert.equal(availableHuman.stderr, "");
    assert.equal(
      availableHuman.stdout,
      `${available.id}: ${available.observedState}\n${UPDATE_HINT.replace(SANDBOX_ID, available.id)}\n`,
    );
    assertNoCredentialLeak(availableHuman);

    for (const sandbox of [current, updating]) {
      const fetchedHuman = await runCli(
        ["sandbox", "get", "--server", SERVER_ID, "--sandbox", sandbox.id],
        { directory, fetchImpl },
      );
      assert.equal(fetchedHuman.exitCode, 0, fetchedHuman.stderr);
      assert.equal(
        fetchedHuman.stdout,
        `${sandbox.id}: ${sandbox.observedState}\n`,
      );
      assert.equal(
        fetchedHuman.stdout.includes("harness update available"),
        false,
      );
      assertNoCredentialLeak(fetchedHuman);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
