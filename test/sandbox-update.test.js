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

test("sandbox update refuses unsupported, unknown, and older-backend projections without mutating", async () => {
  const directory = await mkdtemp(join(tmpdir(), "warpmetal-sandbox-update-"));
  const cases = [
    {
      label: "unsupported runtime",
      sandbox: sandboxFor("unsupported"),
      reason: /runtime_not_refresh_capable/,
    },
    {
      label: "unknown image update state",
      sandbox: sandboxFor("unknown"),
      reason: /target_image_unavailable/,
    },
    {
      label: "older backend without imageUpdate",
      sandbox: withoutImageUpdate(sandboxFor("available")),
      reason: /older backend/i,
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
      assert.match(error.message, entry.reason, entry.label);
      assert.match(
        error.message,
        /upgrade the Agent Runtime to >= 0\.1\.24 or create a new sandbox/i,
        entry.label,
      );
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
