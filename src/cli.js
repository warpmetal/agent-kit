import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import {
  booleanOption,
  integerOption,
  parseArguments,
  rejectUnknownOptions,
  stringOption,
} from "./args.js";
import {
  AccountGatewayClient,
  accountSessionContext,
  authenticatedAccountClient,
} from "./account-gateway.js";
import { WarpMetalClient } from "./api.js";
import { managementClient, managementMutations, readManagementInput } from "./agent-management.js";
import { connectionProfile, writeConnectionProfile } from "./connection.js";
import { CliError, toErrorMessage } from "./errors.js";
import { establishHostTrust } from "./host-trust.js";
import { installSkill } from "./install-skill.js";
import { installRuntime } from "./installer.js";
import { openVerificationPage } from "./customer-auth.js";
import {
  filterModelCatalog,
  modelCatalogHuman,
  MODEL_AUTH_MODES,
} from "./models.js";
import {
  createPaymentRequestEnvelope,
  defaultPaymentPaths,
  paymentWorkflow,
  readPaymentArtifact,
  writePaymentRequestEnvelope,
} from "./payment.js";
import {
  readSandboxFile,
  requireTemporaryConfirmation,
  sandboxFromOptions,
  validateRuntimeCatalog,
} from "./runtime.js";
import {
  connectSandbox,
  generateSandboxKey,
  generateServerKey,
  readSshPublicKey,
  serverKeyName,
  signSshChallenge,
  sshFingerprint,
} from "./ssh.js";
import { installSshAlias, removeSshAlias } from "./ssh-alias.js";
import { resolveStateDirectory, StateStore } from "./state.js";
import { VERSION } from "./version.js";

const TASK_TERMINAL_STATES = new Set([
  "ready",
  "expired",
  "cancellation_pending",
  "cancelled",
  "failed",
  "manual_review",
]);
const OPERATION_TERMINAL_STATES = new Set([
  "succeeded",
  "failed",
  "manual_review",
]);
const RUNTIME_TERMINAL_STATES = new Set([
  "ready",
  "degraded",
  "offline",
  "needs_reinstall",
]);
const SANDBOX_TERMINAL_STATES = new Set([
  "running",
  "stopped",
  "deleted",
  "failed",
]);
const SANDBOX_UPDATE_DEFAULT_TIMEOUT_SECONDS = 240;
const IMMUTABLE_IMAGE_REFERENCE =
  /^[a-z0-9][a-z0-9._:\/-]*@sha256:[a-f0-9]{64}$/;
const SANDBOX_IMAGE_UPDATE_STATES = new Set([
  "unknown",
  "current",
  "updating",
  "available",
  "unsupported",
]);
const SANDBOX_IMAGE_UPDATE_KEYS = [
  "state",
  "currentImageDigest",
  "desiredImageDigest",
  "targetImageDigest",
  "refreshSupported",
  "action",
  "reason",
];
const SANDBOX_IMAGE_UPDATE_REASON_MAX_LENGTH = 64;
const SANDBOX_UPDATE_TERMINAL_OBSERVED_STATES = new Set([
  "stopped",
  "expiring",
  "deleting",
  "deleted",
  "expired",
  "failed",
]);
const SANDBOX_UPDATE_REMOVING_OBSERVED_STATES = new Set([
  "expiring",
  "deleting",
  "deleted",
  "expired",
]);
const GRANT_TERMINAL_STATES = new Set(["applied", "revoked", "failed"]);
const TOOL_SETUP_TERMINAL_STATES = new Set(["ready", "failed", "cancelled"]);
const COMMON_OPTIONS = ["base-url", "json", "state-dir", "help"];

const HELP = `WarpMetal CLI ${VERSION}

Usage:
  warpmetal login [--no-browser] [--read-only] [--json]
  warpmetal auth status [--json]
  warpmetal account orders [--task <taskId>] [--json]
  warpmetal account devices [--server <serverId>] [--json]
  warpmetal logout [--json]
  warpmetal health [--json]
  warpmetal catalog [--plan <planId>] [--json]
  warpmetal models [--provider <id>] [--auth-mode <api_key|chatgpt_subscription>] [--json]
  warpmetal order prepare --plan <planId> --hostname <name> --os <exact-name>
    (--generate-ssh-key [--ssh-key-name <name>] | --ssh-public-key-file <path>)
    [--runtime-file <path>] [--confirm TEMPORARY]
    [--email <address>] [--idempotency-key <key>]
    [--account [--without-agent-boxes | --without-team]]
  warpmetal order status --task <taskId> [--wait] [--timeout-seconds <n>]
  warpmetal checkout challenge --task <taskId> [--request-envelope-out <path>]
  warpmetal checkout submit --task <taskId>
    (--payment-artifact <path> | --payment-signature-file <path>)
    [--wait] [--timeout-seconds <n>]
  warpmetal renewal configure --server <serverId> --renew-before-days <n>
    --maximum-payment-atomic <amount> (--maximum-renewals <n> | --renew-through <UTC>)
    --allowed-network <CAIP-2> --allowed-asset <asset> --wallet <name>
    [--email <address> | --without-email-notifications]
  warpmetal renewal status|prepare|submit|run ...
  warpmetal renewal due (--server <serverId> | --all)
  warpmetal notifications add --server <serverId> --email <address>
    [--events <comma-separated-events>] [--idempotency-key <key>]
  warpmetal notifications list --server <serverId>
  warpmetal notifications remove --server <serverId> --recipient <recipientId>
    [--idempotency-key <key>]
  warpmetal notifications events --server <serverId> --events <comma-separated-events>
    [--idempotency-key <key>]
  warpmetal notifications disable --server <serverId> [--idempotency-key <key>]
  warpmetal identity generate --hostname <name> [--ssh-key-name <name>]
  warpmetal identity list
  warpmetal server identity --server <serverId>
  warpmetal server identity attach --server <serverId> --identity <private-key-path>
  warpmetal server login --server <serverId> [--identity <private-key-path>]
  warpmetal server get --server <serverId>
  warpmetal server power --server <serverId> --action <boot|reboot|shutdown>
    --confirm <same-action> [--wait] [--idempotency-key <key>]
  warpmetal server reload --server <serverId> --confirm ERASE --power-off-first
    [--acknowledge-agent-runtime-reset] [--hostname <name>] [--os <exact-name>]
    [--generate-ssh-key [--ssh-key-name <name>] | --ssh-public-key-file <path>]
    [--wait] [--idempotency-key <key>]
  warpmetal operation get --operation <operationId> [--server <serverId>] [--wait]
  warpmetal runtime enable|get --server <serverId> [--wait]
  warpmetal runtime install --server <serverId> [--identity <owner-key>] --ssh-user <user>
    --confirm INSTALL [--wait]
  warpmetal sandbox create --server <serverId> --name <name> --size <size>
    [--lifetime temporary] [--expires-in-seconds <n>] [--confirm TEMPORARY] [--wait]
  warpmetal sandbox create --server <serverId> --file <batch.json> [--confirm TEMPORARY]
  warpmetal sandbox action --server <serverId> --sandbox <sandboxId>
    --action <start|stop|restart|make_persistent|refresh_image|patch_image> --confirm <same-action>
    [--image-digest <image@sha256:digest> (patch_image only)] [--wait]
  warpmetal sandbox update --server <serverId> --sandbox <sandboxId>
    [--wait] [--timeout-seconds <n>]
  warpmetal sandbox list|get|action|update|delete ...
  warpmetal sandbox session-export --server <serverId> --sandbox <sandboxId>
  warpmetal sandbox access keygen --output <private-key-path> --confirm GENERATE
  warpmetal sandbox access grant|list|get|revoke ...
  warpmetal sandbox access refresh --server <serverId> --sandbox <sandboxId>
    --grant <grantId> --connection-file <path> --confirm REFRESH [--wait]
  warpmetal sandbox access install-ssh --connection-file <profile> --identity <sandbox-private-key-path>
    --alias <alias> [--confirm REFRESH]
  warpmetal sandbox access remove-ssh --alias <alias> --confirm REMOVE
  warpmetal sandbox connect --connection-file <path> --identity <sandbox-key> [-- <command>]
  warpmetal tools list --server <serverId>
  warpmetal tools install --server <serverId> --sandbox <sandboxId> --profile <profileId>
    [--idempotency-key <key>] [--wait] [--timeout-seconds <n>]
  warpmetal tools status --server <serverId> [--wait] [--timeout-seconds <n>]
  warpmetal work list|sources|policy SERVER BOX [--json]
  warpmetal work show|content|targets SERVER BOX WORK [--json]
  warpmetal work create SERVER BOX --file <request.json>
  warpmetal work update|enable|checkpoint|continue|restore|handoff SERVER BOX WORK --file <request.json>
  warpmetal work status SERVER BOX WORK --kind <checkpoint|continue|restore|handoff>
    (--request <requestId> | --operation <operationId>)
  warpmetal work open SERVER BOX WORK [--connection-file <profile> --identity <sandbox-key> | --json]
  warpmetal insights summary SERVER [--limit <n>] [--cursor <cursor>]
  warpmetal insights status|list SERVER BOX [--json]
  warpmetal insights enable|disable SERVER BOX --file <request.json>
  warpmetal insights show SERVER BOX FINDING [--json]
  warpmetal insights acknowledge|snooze|dismiss SERVER BOX FINDING --file <request.json>
  warpmetal insights open SERVER BOX FINDING [--takeover <operationId>]
    [--connection-file <profile> --identity <sandbox-key> | --json]
  warpmetal insights manager settings SERVER BOX [--file <request.json>]
  warpmetal insights manager activity SERVER BOX [--finding <findingId>]
  warpmetal insights manager run SERVER BOX RUN
  warpmetal insights manager target SERVER BOX FINDING
  warpmetal insights manager recheck SERVER BOX FINDING --file <request.json>
  warpmetal insights manager status SERVER BOX FINDING --request <requestId>
  warpmetal insights takeover list SERVER BOX FINDING
  warpmetal insights takeover SERVER BOX FINDING --file <request.json>
  warpmetal insights takeover status SERVER BOX FINDING --operation <operationId>
  warpmetal insights takeover resume SERVER BOX FINDING --operation <operationId> --file <request.json>
  warpmetal insights review SERVER BOX RUN [--connection-file <profile> --identity <sandbox-key> | --json]
  warpmetal state list
  warpmetal agent install --target <codex|claude|all> [--scope <user|project>] [--force]

Global options:
  --base-url <url>       Override https://api.warpmetal.com
  --identity-url <url>   Override https://identity.warpmetal.com for account auth
  --account-url <url>    Override https://warpmetal.com for account requests
  --state-dir <path>     Override the private state directory
  --json                 Emit structured, secret-redacted JSON
  --help                 Show help
  --version              Show the CLI version

SSH host trust (CLI 0.8.8+):
  runtime install authenticates with the exact owner key and trusts the first
  observed Ed25519 host key once for that server trust epoch. It pins the key
  before requesting a Runtime bootstrap, immediately reconnects strictly, and
  requires that same pin thereafter. A changed key is never accepted or
  overwritten. A successful recorded server reload may create one new trust
  epoch; failed or ambiguous reloads do not. First-use trust cannot detect an
  active attacker on the first connection. Provider-console pre-enrollment is
  the optional higher-assurance alternative.

Runtime-enabled reloads:
  Reload still requires --acknowledge-agent-runtime-reset because every
  sandbox workspace is erased. After a successful reload, Runtime setup is
  automatic: use warpmetal runtime get --server <serverId> --wait --json,
  then refresh every sandbox connection profile before reconnecting. The
  successful operation also records a new owner SSH trust epoch; verify the
  replacement host key before owner SSH.
  Agent-enabled first boot and reload also activate the signed Runtime's exact
  immutable-Bubblewrap host policy through verified cloud-init. There is no
  public nested-sandbox order field or runtime-install flag, and VPS-only
  cloud-init is unchanged. Existing enrolled hosts use reload/reprovision;
  no silent in-place policy repair is claimed.

Sandbox tool profiles:
  Codex is a released automatic tool profile when the public
  /agent-tool-profiles endpoint advertises it as available. WarpMetal installs
  the exact registered artifacts when selected at order time or with tools
  install. Claude Code uses the released claude-code automatic tool profile
  under the same public availability gate. Claude Managed Agents are separate: claude-managed-ant
  is an install-only CLI profile. Installing ant does not authenticate a worker
  and does not activate Managed Agents. Cursor CLI remains manual and unavailable
  as an automatic profile until separately qualified later. Gemini CLI remains manual. Successful
  non-wait installs and status inspections exit 0; exit 8 is reserved for an
  actual --wait deadline timeout.

  warpmetal agent install installs only the bundled WarpMetal skill; it does not
  install sandbox tools or change a sandbox tool profile.

Sandbox harness updates:
  warpmetal sandbox update patches a sandbox to the current immutable
  production image in place, keeping its incarnation generation, workspace,
  setup, and continuity records. The CLI validates the sandbox's own closed
  7-key imageUpdate projection and never accepts a caller-supplied digest; a
  malformed projection exits 3 with code invalid_response before any patch.
  An available projection may leave currentImageDigest or desiredImageDigest
  null (legacy or desired-unset boxes) but requires a digest-pinned
  targetImageDigest, refreshSupported true, and action patch_image; current
  and updating require a digest-pinned target. A converged current image is a
  truthful no-op; without --wait, an inconsistent current projection exits 3
  with code invalid_response, while with --wait it waits for observed
  convergence. An available update sends the existing patch_image action with
  exact confirmation. Updating without --wait exits 0 after reporting progress.
  With --wait, the CLI converges only when imageUpdate.state is current and
  both the reported current digest and the observed image equal the target;
  the output state is derived from the final projection. A rotated
  production target exits 5 with code sandbox_image_target_changed and re-run
  guidance; a poll reporting unsupported, unknown, or a terminal sandbox state
  (stopped, expiring, deleting, deleted, expired, failed) exits 5 with code
  sandbox_update_failed. An unsupported or unknown update state, or
  an older backend without imageUpdate, exits 5 with code
  sandbox_image_refresh_unsupported and reason-specific guidance (upgrade the
  Agent Runtime to >= 0.1.24 or create a new sandbox, sandbox being
  removed/expired, unconfigured target, unknown runtime version, or update
  backend/CLI); no update is claimed. A bounded --wait timeout (default 240
  seconds, including the initial read and patch, and checked before
  patch_image and the first poll) exits 8 with code sandbox_update_timeout.
  Starting or restarting a sandbox on a refresh-capable Runtime also schedules
  the same in-place image patch when the sandbox image is behind. sandbox list
  and sandbox get human output shows a harness update hint when an update is
  available; --json passes imageUpdate through unchanged.

Sandbox SSH aliases:
  Refresh the authenticated connection profile before refreshing an existing
  alias:
    warpmetal sandbox access refresh --server <serverId> --sandbox <sandboxId> --grant <grantId> --connection-file <profile> --confirm REFRESH
    warpmetal sandbox access install-ssh --connection-file <profile> --identity <sandbox-private-key-path> --alias <alias> --confirm REFRESH
  Remove only the managed alias and host pins explicitly:
    warpmetal sandbox access remove-ssh --alias <alias> --confirm REMOVE

  Use a separate keypair and grant for each sandbox. Tool and provider
  authentication stays inside the sandbox and uses sandbox-owned credentials.
  After installation, the concrete alias supports interactive and one-shot use:
    ssh <alias>
    ssh -t <alias> codex
    ssh <alias> codex exec "<prompt>"
    ssh -t <alias> claude
    ssh <alias> claude -p "<prompt>"
    ssh -t <alias> agent
    ssh <alias> agent -p "<prompt>"
    ssh -t <alias> gemini
    ssh <alias> gemini -p "<prompt>"

  Authenticate Codex or Claude Code inside the sandbox after the selected
  profile is ready. The public /agent-tool-profiles response is authoritative
  for availability and checkout selection. The Claude Code automatic profile
  ID is claude-code. Claude Managed Agents are separate:
  claude-managed-ant is an install-only CLI profile. Installing ant does not
  authenticate a worker and does not activate Managed Agents. Cursor CLI remains
  manual and unavailable as an automatic profile until separately qualified later.
  Install and authenticate Cursor CLI or Gemini CLI inside the sandbox.
  WarpMetal never receives provider credentials; authentication remains inside
  the sandbox.

  Codex Desktop discovers the concrete alias through ~/.ssh/config and opens
  the sandbox login shell, so Codex must be available on the login-shell PATH.
  Sandbox aliases never use or expose the VPS owner management key, cannot open
  a host shell, and do not relax isolation: ClearAllForwardings yes keeps all
  forwarding disabled.

  Gemini's optional Docker or Podman sandbox is normally unavailable inside
  the WarpMetal sandbox because no host container-engine socket is exposed;
  run Gemini directly inside the existing outer sandbox and choose its
  approvals yourself.

  Compatibility references:
    https://learn.chatgpt.com/docs/remote-connections
    https://cursor.com/docs/cli/overview
    https://cursor.com/docs/cli/headless
    https://geminicli.com/docs/get-started/installation/
    https://geminicli.com/docs/cli/headless/

Retained Work and Insights:
  Use an existing server owner/SSH login. Mutations take a closed request JSON
  file with its request ID and revision fences. Repeating the same saved intent
  performs GET-only reconciliation. Ordinary output contains metadata; work
  content deliberately returns private owner text. Pending operations exit 8,
  conflicts/terminal failures exit 5. Accepted continuation or handoff means
  task admission, not task completion.
  open/review --json returns a fresh exact descriptor. Interactive attachment
  requires a sandbox grant/profile and local OpenCode 2.0.14. It creates no
  session or initial prompt. Manager review is read-only. Recommend mode cannot
  automatically steer a worker; protected takeover and Resume are explicit.

Credential environment variables:
  WARPMETAL_OWNER_TOKEN  Recovery/bootstrap credential for one explicit command
  WARPMETAL_ACCESS_TOKEN Short-lived SSH-derived credential for one explicit command
  WARPMETAL_API_URL      Alternate API origin
  WARPMETAL_HOME         Alternate state directory

The CLI never accepts bearer tokens directly as command-line arguments.
`;

function writeLine(stream, value = "") {
  stream.write(`${value}\n`);
}

function shellCommand(argv) {
  return argv
    .map((value) =>
      /^[A-Za-z0-9_./:=+@-]+$/.test(value)
        ? value
        : `'${value.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ");
}

function walletWorkflowInstructions(workflow) {
  const create = workflow.walletWorkflow.createOptions
    .map(
      (option) =>
        `${option.network} ${option.asset}: ${shellCommand(option.argv)}`,
    )
    .join("\n");
  const balanceAndFunding = workflow.fundingWorkflow.options
    .map(
      (option) =>
        `${option.network} ${option.asset}:\n  Balance: ${shellCommand(option.balance.argv)}\n  Funding: ${shellCommand(option.funding.argv)}`,
    )
    .join("\n");
  return `Wallet setup: ${shellCommand(workflow.walletWorkflow.setup.argv)}\nWallet list: ${shellCommand(workflow.walletWorkflow.list.argv)}\nCreate a compatible wallet only if needed:\n${create}\nCheck the selected wallet address: ${shellCommand(workflow.fundingWorkflow.address.argv)}\nCheck or fund the exact selected asset:\n${balanceAndFunding}`;
}

function emit(stream, value, json, human) {
  if (json) writeLine(stream, JSON.stringify(value, null, 2));
  else writeLine(stream, human);
}

function idempotencyKey(kind) {
  return `${kind}-${new Date()
    .toISOString()
    .replace(/[^0-9]/g, "")
    .slice(0, 14)}-${randomUUID()}`;
}

function delay(seconds) {
  return delayMilliseconds(seconds * 1_000);
}

function delayMilliseconds(milliseconds) {
  return new Promise((resolveDelay) =>
    setTimeout(resolveDelay, milliseconds),
  );
}

function timeoutDeadline(seconds) {
  return Date.now() + seconds * 1_000;
}

function ensureBeforeDeadline(deadline, label) {
  if (Date.now() >= deadline) {
    throw new CliError(
      `${label} did not reach a terminal state before the timeout.`,
      {
        exitCode: 8,
      },
    );
  }
}

function suggestedDelay(result, fallback = 2) {
  const retry = Number(result.headers?.["retry-after"]);
  const bodyDelay = Number(result.data?.pollAfterSeconds);
  const candidate = Number.isFinite(retry) && retry > 0 ? retry : bodyDelay;
  return Math.max(
    1,
    Math.min(
      30,
      Number.isFinite(candidate) && candidate > 0 ? candidate : fallback,
    ),
  );
}

function paymentLifecycle(result) {
  const confirmed = result.data?.confirmed;
  const finalized = result.data?.finalized;
  if (confirmed === undefined && finalized === undefined) {
    return { confirmed: undefined, finalized: undefined };
  }
  if (
    typeof confirmed !== "boolean" ||
    typeof finalized !== "boolean" ||
    (finalized && !confirmed)
  ) {
    throw new CliError("WarpMetal returned contradictory payment lifecycle evidence.", {
      exitCode: 3,
    });
  }
  if (confirmed && !result.data?.paymentId) {
    throw new CliError("WarpMetal confirmed payment without a payment ID.", {
      exitCode: 3,
    });
  }
  if (["provisioning", "renewed"].includes(result.data?.status) && !confirmed) {
    throw new CliError("WarpMetal returned a terminal payment status without confirmation.", {
      exitCode: 3,
    });
  }
  return { confirmed, finalized };
}

function paymentSubmissionPending(result, lifecycle) {
  return (
    result.status === 202 &&
    lifecycle.confirmed !== true &&
    ["payment_pending", "payment_finalizing"].includes(result.data?.status)
  );
}

async function readHeaderValueFile(path, label) {
  const value = (await readFile(resolve(path), "utf8")).trim();
  if (!value || value.includes("\n") || value.includes("\r")) {
    throw new CliError(
      `${label} must contain one non-empty HTTP header value.`,
      { exitCode: 2 },
    );
  }
  if (Buffer.byteLength(value) > 64 * 1024) {
    throw new CliError(`${label} is too large.`, { exitCode: 2 });
  }
  return value;
}

async function credentialFromFile(options) {
  const tokenFile = stringOption(options, "token-file");
  return tokenFile
    ? readHeaderValueFile(tokenFile, "The token file")
    : undefined;
}

async function requireTaskToken(store, taskId, options, env) {
  const token =
    (await credentialFromFile(options)) || (await store.taskToken(taskId, env));
  if (!token) {
    throw new CliError(
      `No credential is available for ${taskId}. Restore the private state file, set WARPMETAL_OWNER_TOKEN, or use --token-file.`,
      { exitCode: 4 },
    );
  }
  return token;
}

async function requireServerToken(store, serverId, options, env) {
  const token =
    (await credentialFromFile(options)) ||
    (await store.serverToken(serverId, env));
  if (!token) {
    throw new CliError(
      `No credential is available for ${serverId}. Run warpmetal server login or provide a recovery token through the environment or --token-file.`,
      { exitCode: 4 },
    );
  }
  return token;
}

async function requireReloadToken(store, serverId, options, env) {
  const token =
    (await credentialFromFile(options)) ||
    (await store.serverOwnerToken(serverId, env));
  if (!token) {
    throw new CliError(
      `Reload requires the recovery owner credential for ${serverId} so the CLI can poll after SSH-derived tokens are revoked. Restore the private state file, set WARPMETAL_OWNER_TOKEN, or use --token-file.`,
      { exitCode: 4 },
    );
  }
  return token;
}

async function requireStoredOwnerToken(store, serverId) {
  const token = (await store.server(serverId))?.ownerToken;
  if (!token) {
    throw new CliError(
      `No stored owner credential is available for ${serverId}. Restore the private state file created for that server.`,
      { exitCode: 4 },
    );
  }
  return token;
}

function safePreparedOrder(data, stateFile) {
  return {
    task: data.task,
    warning: data.warning,
    credential: {
      stored: true,
      stateFile,
      printed: false,
    },
  };
}

function catalogHuman(data) {
  return data.products
    .map((product) => {
      const header = `${product.id}: $${product.priceUsd}/${product.termDays} days`;
      const systems = product.operatingSystems
        .map((system) => `  - ${system.name}`)
        .join("\n");
      return `${header}\n${systems}`;
    })
    .join("\n");
}

async function pollTask(client, taskId, token, timeoutSeconds) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getTask(taskId, token);
    if (TASK_TERMINAL_STATES.has(result.data?.task?.state)) return result;
    ensureBeforeDeadline(deadline, `Task ${taskId}`);
    await delay(suggestedDelay(result));
  }
}

async function pollOperation(client, operationId, token, timeoutSeconds) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getOperation(operationId, token);
    if (OPERATION_TERMINAL_STATES.has(result.data?.operation?.state))
      return result;
    ensureBeforeDeadline(deadline, `Operation ${operationId}`);
    await delay(suggestedDelay(result));
  }
}

async function pollRuntime(client, serverId, token, timeoutSeconds) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getRuntime(serverId, token);
    const runtime = result.data?.runtime;
    if (
      RUNTIME_TERMINAL_STATES.has(runtime?.state) &&
      (runtime.state !== "ready" ||
        runtime.desiredRevision === runtime.appliedRevision)
    ) {
      return result;
    }
    ensureBeforeDeadline(deadline, `Runtime ${serverId}`);
    await delay(suggestedDelay(result));
  }
}

function toolSetupOutcome(result) {
  const operations = result.data?.setupOperations || [];
  if (operations.some((operation) => ["failed", "cancelled"].includes(operation.state))) {
    return 5;
  }
  return 0;
}

function publicToolSetupOperation(operation) {
  if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
    return {};
  }
  return Object.fromEntries(
    [
      "id",
      "sandboxId",
      "sandboxGeneration",
      "profileId",
      "profileRevision",
      "profileDigest",
      "state",
      "receiptDigest",
      "errorCode",
    ]
      .filter((field) => Object.hasOwn(operation, field))
      .map((field) => [field, operation[field]]),
  );
}

function publicToolSetupData(data) {
  if (Array.isArray(data?.setupOperations)) {
    return {
      setupOperations: data.setupOperations.map(publicToolSetupOperation),
    };
  }
  return { setupOperation: publicToolSetupOperation(data?.setupOperation) };
}

function publicAgentToolProfiles(data) {
  return {
    profiles: Array.isArray(data?.profiles)
      ? data.profiles.map((profile) =>
          profile && typeof profile === "object" && !Array.isArray(profile)
            ? Object.fromEntries(
                [
                  "id",
                  "displayName",
                  "revision",
                  "digest",
                  "platform",
                  "mode",
                  "availability",
                  "checkoutSelectable",
                ]
                  .filter((field) => Object.hasOwn(profile, field))
                  .map((field) => [field, profile[field]]),
              )
            : {},
        )
      : [],
  };
}

async function pollToolSetup(client, serverId, token, timeoutSeconds, operationId) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getAgentSetup(serverId, token);
    const operations = result.data?.setupOperations || [];
    const selected = operationId
      ? operations.filter((operation) => operation.id === operationId)
      : operations;
    const terminal = selected.every((operation) =>
      TOOL_SETUP_TERMINAL_STATES.has(operation.state),
    );
    if ((operationId ? selected.length > 0 : true) && terminal) {
      return operationId
        ? { ...result, data: { setupOperation: selected[0] } }
        : result;
    }
    ensureBeforeDeadline(deadline, `Tool setup for ${serverId}`);
    const seconds = suggestedDelay(result);
    const remainingMs = deadline - Date.now();
    await new Promise((resolveDelay) =>
      setTimeout(resolveDelay, Math.min(seconds * 1_000, Math.max(0, remainingMs))),
    );
  }
}

async function pollSandbox(
  client,
  serverId,
  sandboxId,
  token,
  timeoutSeconds,
  predicate = undefined,
) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getSandbox(serverId, sandboxId, token);
    if (
      SANDBOX_TERMINAL_STATES.has(result.data?.sandbox?.observedState) &&
      (!predicate || predicate(result.data.sandbox))
    ) {
      return result;
    }
    ensureBeforeDeadline(deadline, `Sandbox ${sandboxId}`);
    await delay(suggestedDelay(result));
  }
}

function isPlainObjectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isImmutableImageReference(value) {
  return (
    typeof value === "string" &&
    IMMUTABLE_IMAGE_REFERENCE.exec(value)?.[0] === value
  );
}

function sandboxImageUpdateProjection(sandbox) {
  const value = sandbox?.imageUpdate;
  return isPlainObjectRecord(value) ? value : undefined;
}

function sandboxHarnessUpdateHint(serverId, sandbox) {
  if (sandboxImageUpdateProjection(sandbox)?.state !== "available") {
    return undefined;
  }
  return `harness update available - run warpmetal sandbox update --server ${serverId} --sandbox ${sandbox.id}`;
}

function validateSandboxImageUpdate(imageUpdate) {
  if (!isPlainObjectRecord(imageUpdate)) return false;
  const keys = Object.keys(imageUpdate);
  if (
    keys.length !== SANDBOX_IMAGE_UPDATE_KEYS.length ||
    SANDBOX_IMAGE_UPDATE_KEYS.some((key) => !Object.hasOwn(imageUpdate, key))
  ) {
    return false;
  }
  const { state, refreshSupported, action, reason } = imageUpdate;
  if (!SANDBOX_IMAGE_UPDATE_STATES.has(state)) return false;
  if (typeof refreshSupported !== "boolean") return false;
  if (state === "available") {
    if (refreshSupported !== true || action !== "patch_image") return false;
  } else if (action !== null) {
    return false;
  }
  for (const key of ["currentImageDigest", "desiredImageDigest"]) {
    const digest = imageUpdate[key];
    if (digest !== null && !isImmutableImageReference(digest)) return false;
  }
  const target = imageUpdate.targetImageDigest;
  if (state === "available") {
    // Legacy and desired-unset boxes can report null current/desired digests.
    if (!isImmutableImageReference(target)) return false;
  } else {
    if (target !== null && !isImmutableImageReference(target)) return false;
    if ((state === "current" || state === "updating") && target === null) {
      return false;
    }
  }
  if (
    reason !== null &&
    (typeof reason !== "string" ||
      reason.length === 0 ||
      reason.length > SANDBOX_IMAGE_UPDATE_REASON_MAX_LENGTH)
  ) {
    return false;
  }
  return true;
}

function sandboxImageUpdateGuidance(imageUpdate) {
  const reason = imageUpdate?.reason;
  if (imageUpdate?.state === "unsupported") {
    if (reason === "sandbox_not_active") {
      return {
        detail:
          "the sandbox is being removed or has expired (sandbox_not_active).",
        remediation: "Create a new sandbox after the removal completes.",
      };
    }
    if (reason === "runtime_not_refresh_capable") {
      return {
        detail:
          "the Agent Runtime does not support in-place image refresh (runtime_not_refresh_capable).",
        remediation:
          "Upgrade the Agent Runtime to >= 0.1.24 or create a new sandbox.",
      };
    }
    return {
      detail: `the Agent Runtime does not support in-place image refresh${reason ? ` (${reason})` : ""}.`,
      remediation:
        "Upgrade the Agent Runtime to >= 0.1.24 or create a new sandbox.",
    };
  }
  if (imageUpdate?.state === "unknown") {
    if (reason === "target_image_unavailable") {
      return {
        detail:
          "the production sandbox image target is not configured (target_image_unavailable).",
        remediation:
          "Retry after WarpMetal configures the production image target.",
      };
    }
    if (reason === "runtime_version_unknown") {
      return {
        detail:
          "the Agent Runtime version is not reported (runtime_version_unknown).",
        remediation:
          "Upgrade the Agent Runtime or retry once it reports a supported version.",
      };
    }
    return {
      detail: `WarpMetal could not determine the production image target or Agent Runtime refresh capability${reason ? ` (${reason})` : ""}.`,
      remediation:
        "Retry once WarpMetal reports them or upgrade the Agent Runtime.",
    };
  }
  return undefined;
}

const SANDBOX_IMAGE_MISSING_GUIDANCE = {
  detail: "WarpMetal did not report harness image update status (older backend).",
  remediation: "Update the WarpMetal backend/CLI or create a new sandbox.",
};

function invalidSandboxImageUpdateError(message) {
  return new CliError(message, { exitCode: 3, code: "invalid_response" });
}

function sandboxImageUnavailableError(sandboxId, guidance) {
  return new CliError(
    `Harness image update is unavailable for sandbox ${sandboxId}: ${guidance.detail} ${guidance.remediation} No update was attempted.`,
    { exitCode: 5, code: "sandbox_image_refresh_unsupported" },
  );
}

function sandboxUpdateFailedError(sandboxId, guidance) {
  return new CliError(
    `Sandbox ${sandboxId} harness image update failed: ${guidance.detail} ${guidance.remediation}`,
    { exitCode: 5, code: "sandbox_update_failed" },
  );
}

function sandboxImageTargetChangedError(
  serverId,
  sandboxId,
  expectedTargetImageDigest,
  targetImageDigest,
) {
  return new CliError(
    `Sandbox ${sandboxId} harness image update target changed during the update: expected ${expectedTargetImageDigest}, now ${targetImageDigest}. Re-run warpmetal sandbox update --server ${serverId} --sandbox ${sandboxId} --wait to update to the current production image.`,
    { exitCode: 5, code: "sandbox_image_target_changed" },
  );
}

function sandboxUpdateTimeoutError(serverId, sandboxId, lastState) {
  return new CliError(
    `Sandbox ${sandboxId} did not reach the current harness image before the timeout (last state: ${lastState ?? "unknown"}). Re-run with a larger --timeout-seconds or inspect warpmetal sandbox get --server ${serverId} --sandbox ${sandboxId}.`,
    { exitCode: 8, code: "sandbox_update_timeout" },
  );
}

function ensureSandboxUpdateBeforeDeadline(
  serverId,
  sandboxId,
  deadline,
  lastState,
) {
  if (Date.now() >= deadline) {
    throw sandboxUpdateTimeoutError(serverId, sandboxId, lastState);
  }
}

function sandboxUpdateTerminalGuidance(sandbox) {
  const observedState = sandbox?.observedState;
  if (
    sandbox?.desiredState === "deleted" ||
    SANDBOX_UPDATE_REMOVING_OBSERVED_STATES.has(observedState)
  ) {
    return {
      detail: `the sandbox is being removed or has expired (observed state: ${typeof observedState === "string" ? observedState : "deleted"}).`,
      remediation: "Create a new sandbox after the removal completes.",
    };
  }
  if (!SANDBOX_UPDATE_TERMINAL_OBSERVED_STATES.has(observedState)) {
    return undefined;
  }
  if (observedState === "stopped") {
    return {
      detail: "the sandbox is stopped (observed state: stopped).",
      remediation: "Start the sandbox and retry the update.",
    };
  }
  return {
    detail: "the sandbox entered a failed state (observed state: failed).",
    remediation: "Inspect the sandbox and retry, or create a new sandbox.",
  };
}

function sandboxImageConverged(sandbox, imageUpdate, targetImageDigest) {
  return (
    imageUpdate.state === "current" &&
    imageUpdate.currentImageDigest === targetImageDigest &&
    sandbox.imageDigest === targetImageDigest
  );
}

function recordSandboxImageState(transitions, value) {
  if (
    typeof value === "string" &&
    value.length > 0 &&
    transitions.at(-1) !== value
  ) {
    transitions.push(value);
  }
}

async function pollSandboxImageUpdate(
  client,
  serverId,
  sandboxId,
  token,
  deadline,
  targetImageDigest,
  transitions,
) {
  let lastState;
  while (true) {
    const result = await client.getSandbox(serverId, sandboxId, token);
    const sandbox = result.data?.sandbox;
    if (!isPlainObjectRecord(sandbox)) {
      throw new CliError("WarpMetal returned an invalid sandbox response.", {
        exitCode: 3,
        code: "invalid_response",
      });
    }
    const imageUpdate = sandbox.imageUpdate;
    if (!validateSandboxImageUpdate(imageUpdate)) {
      throw invalidSandboxImageUpdateError(
        "WarpMetal returned an invalid sandbox imageUpdate projection while waiting for the harness image update.",
      );
    }
    lastState = imageUpdate.state;
    recordSandboxImageState(transitions, imageUpdate.state);
    const terminal = sandboxUpdateTerminalGuidance(sandbox);
    if (terminal) throw sandboxUpdateFailedError(sandboxId, terminal);
    if (imageUpdate.state === "unsupported" || imageUpdate.state === "unknown") {
      throw sandboxUpdateFailedError(
        sandboxId,
        sandboxImageUpdateGuidance(imageUpdate),
      );
    }
    if (imageUpdate.targetImageDigest !== targetImageDigest) {
      throw sandboxImageTargetChangedError(
        serverId,
        sandboxId,
        targetImageDigest,
        imageUpdate.targetImageDigest,
      );
    }
    if (sandboxImageConverged(sandbox, imageUpdate, targetImageDigest)) {
      return { result, sandbox, imageUpdate };
    }
    const now = Date.now();
    if (now >= deadline) {
      throw sandboxUpdateTimeoutError(serverId, sandboxId, lastState);
    }
    const waitMs = Math.min(
      suggestedDelay(result) * 1_000,
      Math.max(0, deadline - now),
    );
    if (waitMs > 0) await delayMilliseconds(waitMs);
    if (Date.now() >= deadline) {
      throw sandboxUpdateTimeoutError(serverId, sandboxId, lastState);
    }
  }
}

async function pollGrant(
  client,
  serverId,
  sandboxId,
  grantId,
  token,
  timeoutSeconds,
  predicate = undefined,
) {
  const deadline = timeoutDeadline(timeoutSeconds);
  while (true) {
    const result = await client.getAccessGrant(
      serverId,
      sandboxId,
      grantId,
      token,
    );
    if (
      GRANT_TERMINAL_STATES.has(result.data?.accessGrant?.observedState) &&
      (!predicate || predicate(result.data.accessGrant))
    )
      return result;
    ensureBeforeDeadline(deadline, `Access grant ${grantId}`);
    await delay(suggestedDelay(result));
  }
}

function challengeResult(
  taskId,
  checkoutBody,
  response,
  {
    requireChallenge = true,
    allowHumanCheckout = false,
    humanCheckoutContext = undefined,
  } = {},
) {
  const status = response.data?.status;
  const rejected = response.status === 402 && status === "payment_rejected";
  const paymentRequired = response.headers["payment-required"];
  const challengeHandle = response.headers["x-x402api-challenge-handle"];
  const headerChallengeDigest =
    response.headers["x-x402api-challenge-digest"];
  const bodyChallengeDigest = response.data?.challengeDigest;
  if (
    headerChallengeDigest &&
    bodyChallengeDigest &&
    headerChallengeDigest !== bodyChallengeDigest
  ) {
    throw new CliError(
      "WarpMetal returned conflicting x402 challenge digests.",
    );
  }
  const challengeDigest = bodyChallengeDigest || headerChallengeDigest;
  if (requireChallenge && response.status === 402 && !paymentRequired) {
    throw new CliError("WarpMetal returned HTTP 402 without PAYMENT-REQUIRED.");
  }
  if (requireChallenge && response.status === 402 && !challengeHandle) {
    throw new CliError(
      "WarpMetal returned HTTP 402 without X-X402API-Challenge-Handle.",
    );
  }
  if (paymentRequired && !challengeDigest) {
    throw new CliError(
      "WarpMetal returned PAYMENT-REQUIRED without X-X402API-Challenge-Digest.",
    );
  }
  const humanCheckout = allowHumanCheckout
    ? humanCheckoutResult(
        response.data?.humanCheckout,
        taskId,
        humanCheckoutContext,
      )
    : undefined;
  return {
    status,
    taskId,
    paymentAttemptId:
      response.data?.paymentAttemptId ||
      response.headers["x-warpmetal-payment-attempt"],
    paymentRequired,
    challengeHandle,
    challengeDigest,
    checkoutBodySha256: createHash("sha256").update(checkoutBody).digest("hex"),
    ...(humanCheckout ? { humanCheckout } : {}),
    ...(rejected
      ? {
          errorCode: response.data?.errorCode,
          requestId: response.data?.requestId,
          replacementAllowed: response.data?.replacementAllowed,
        }
      : {}),
  };
}

function humanCheckoutResult(value, taskId, { baseUrl, stateDirectory } = {}) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("WarpMetal returned malformed hosted checkout details.");
  }
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "expiresAt,qrPayload,url") {
    throw new CliError("WarpMetal returned malformed hosted checkout details.");
  }
  if (
    typeof value.url !== "string" ||
    typeof value.qrPayload !== "string" ||
    value.url !== value.qrPayload ||
    typeof value.expiresAt !== "string"
  ) {
    throw new CliError("WarpMetal returned malformed hosted checkout details.");
  }
  let url;
  try {
    url = new URL(value.url);
  } catch {
    throw new CliError("WarpMetal returned an invalid hosted checkout URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== "https://pay.x402api.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/c\/chk_[A-Za-z0-9_-]{32}$/.test(url.pathname) ||
    url.toString() !== value.url
  ) {
    throw new CliError("WarpMetal returned an invalid hosted checkout URL.");
  }
  const rfc3339 =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
  const expiresAt = Date.parse(value.expiresAt);
  if (
    !rfc3339.test(value.expiresAt) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    throw new CliError(
      "WarpMetal returned an invalid or expired hosted checkout expiry.",
    );
  }
  return {
    url: value.url,
    qrPayload: value.qrPayload,
    expiresAt: value.expiresAt,
    afterPayment: {
      argv: [
        "warpmetal",
        "order",
        "status",
        "--task",
        taskId,
        "--wait",
        ...(baseUrl ? ["--base-url", baseUrl] : []),
        ...(stateDirectory ? ["--state-dir", stateDirectory] : []),
        "--json",
      ],
      notificationNextAction: "ask_human_for_notification_email",
    },
  };
}

async function attachPaymentWorkflow(
  client,
  store,
  taskId,
  order,
  safe,
  requestedEnvelopePath,
) {
  if (!safe.paymentRequired) return safe;
  const request = createPaymentRequestEnvelope({
    baseUrl: client.baseUrl,
    checkoutPath: order.checkoutPath,
    checkoutBody: order.checkoutBody,
    paymentRequired: safe.paymentRequired,
    challengeDigest: safe.challengeDigest,
    merchantReference: taskId,
  });
  const defaults = defaultPaymentPaths(
    store.directory,
    taskId,
    request.challengeDigest,
  );
  const requestEnvelopePath = await writePaymentRequestEnvelope(
    requestedEnvelopePath || defaults.requestEnvelopePath,
    request.envelope,
  );
  const workflow = paymentWorkflow({
    taskId,
    terms: request.terms,
    requestEnvelopePath,
    paymentArtifactPath: defaults.paymentArtifactPath,
  });
  Object.assign(safe, {
    paymentTerms: request.terms,
    paymentRequestDigest: request.requestDigest,
    paymentChallengeDigest: request.challengeDigest,
    paymentWorkflow: workflow,
  });
  const { humanCheckout: _ephemeralHostedCheckout, ...persisted } = safe;
  await store.savePaymentChallenge(taskId, persisted);
  return safe;
}

async function handleHealth(client, { json, stdout }) {
  const result = await client.health();
  emit(
    stdout,
    result.data,
    json,
    `Service: ${result.data?.status}\nPurchasing ready: ${Boolean(result.data?.purchasingReady)}`,
  );
  return result.data?.purchasingReady ? 0 : 3;
}

async function handleCatalog(client, options, { json, stdout }) {
  const result = await client.catalog();
  const plan = stringOption(options, "plan");
  const data = plan
    ? {
        ...result.data,
        products: result.data.products.filter((product) => product.id === plan),
      }
    : result.data;
  if (plan && data.products.length === 0) {
    throw new CliError(`Unknown WarpMetal plan: ${plan}`, { exitCode: 2 });
  }
  emit(stdout, data, json, catalogHuman(data));
  return 0;
}

async function handleModels(client, options, { json, stdout }) {
  const provider = stringOption(options, "provider");
  const authMode = stringOption(options, "auth-mode");
  if (authMode !== undefined && !MODEL_AUTH_MODES.has(authMode)) {
    throw new CliError(
      "--auth-mode must be api_key or chatgpt_subscription.",
      { exitCode: 2 },
    );
  }
  const result = await client.modelCatalog();
  const data = filterModelCatalog(result.data, { provider, authMode });
  emit(stdout, data, json, modelCatalogHuman(data));
  return 0;
}

function accountOptions(options, context, stateDirectory) {
  return {
    stateDirectory,
    identityOrigin: stringOption(options, "identity-url"),
    accountOrigin: stringOption(options, "account-url"),
    fetchImpl: context.fetchImpl,
  };
}

function publicAccountIdentity(value) {
  if (
    !value ||
    typeof value.principalId !== "string" ||
    typeof value.email !== "string" ||
    typeof value.emailVerified !== "boolean" ||
    !Array.isArray(value.scopes) ||
    value.scopes.some((scope) => !["cli:read", "cli:write"].includes(scope))
  ) {
    throw new CliError("The account gateway returned an invalid identity response.", {
      exitCode: 3,
      code: "invalid_response",
    });
  }
  return {
    authenticated: true,
    principalId: value.principalId,
    email: value.email,
    emailVerified: value.emailVerified,
    scopes: value.scopes,
    expiresAt:
      typeof value.expiresAt === "string" ? value.expiresAt : undefined,
  };
}

async function handleAccountLogin(options, context, stateDirectory) {
  const readOnlyValue = options["read-only"];
  if (readOnlyValue !== undefined && typeof readOnlyValue !== "boolean") {
    throw new CliError("--read-only does not take a value.", { exitCode: 2 });
  }
  if (readOnlyValue === false) {
    throw new CliError("Use --read-only to request a read-only session.", {
      exitCode: 2,
    });
  }
  if (options.browser === true) {
    throw new CliError("Browser launch is automatic; use --no-browser to disable it.", {
      exitCode: 2,
    });
  }
  const account = accountSessionContext(
    accountOptions(options, context, stateDirectory),
  );
  const scopes = readOnlyValue ? ["cli:read"] : ["cli:read", "cli:write"];
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const device = await account.auth.begin(scopes, {
      signal: controller.signal,
    });
    writeLine(context.stderr, `Open ${device.verificationUriComplete}`);
    writeLine(context.stderr, `Enter code: ${device.userCode}`);
    if (options.browser !== false) {
      openVerificationPage(device.verificationUriComplete, {
        spawnImpl: context.spawnImpl,
      });
    }
    const session = await account.auth.poll(device, {
      signal: controller.signal,
    });
    const identity = publicAccountIdentity(
      await new AccountGatewayClient({
        accountOrigin: account.accountOrigin,
        accessToken: session.accessToken,
        fetchImpl: context.fetchImpl,
      }).whoami(),
    );
    await account.store.withLock(async () => {
      await account.store.write({
        ...session,
        createdAt: new Date().toISOString(),
      });
    });
    emit(
      context.stdout,
      identity,
      context.json,
      `Authenticated as ${identity.email} (${identity.scopes.join(", ")}).`,
    );
    return 0;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

async function handleAccountStatus(options, context, stateDirectory) {
  const authenticated = await authenticatedAccountClient(
    accountOptions(options, context, stateDirectory),
  );
  if (!authenticated) {
    emit(
      context.stdout,
      { authenticated: false },
      context.json,
      "Not authenticated. Run warpmetal login.",
    );
    return 0;
  }
  const identity = publicAccountIdentity(await authenticated.client.whoami());
  emit(
    context.stdout,
    identity,
    context.json,
    `Authenticated as ${identity.email} (${identity.scopes.join(", ")}).`,
  );
  return 0;
}

async function requireAccount(options, context, stateDirectory) {
  const account = await authenticatedAccountClient(accountOptions(options, context, stateDirectory));
  if (!account) {
    throw new CliError("Sign in first with warpmetal login; no order details are needed to sign in.", { exitCode: 4 });
  }
  return account;
}

async function handleAccountInventory(kind, options, context, stateDirectory) {
  const account = await requireAccount(options, context, stateDirectory);
  const id = stringOption(options, kind === "orders" ? "task" : "server");
  const data = kind === "orders"
    ? await (id ? account.client.order(id) : account.client.orders())
    : await (id ? account.client.device(id) : account.client.devices());
  emit(context.stdout, data, context.json, JSON.stringify(data, null, 2));
  return 0;
}

async function handleAccountLogout(options, context, stateDirectory) {
  const account = accountSessionContext(
    accountOptions(options, context, stateDirectory),
  );
  const outcome = await account.store.withLock(async () => {
    const session = await account.store.read();
    if (!session) {
      return {
        authenticated: false,
        localSessionCleared: false,
        remoteRevoked: false,
        remoteStatus: "no_session",
      };
    }
    let remoteRevoked = false;
    let remoteError;
    try {
      await account.auth.revoke(session.refreshToken);
      remoteRevoked = true;
    } catch (error) {
      remoteError = error?.code || "unavailable";
    } finally {
      await account.store.clear();
    }
    return {
      authenticated: false,
      localSessionCleared: true,
      remoteRevoked,
      remoteStatus: remoteRevoked ? "revoked" : "failed",
      remoteError,
    };
  });
  emit(
    context.stdout,
    outcome,
    context.json,
    outcome.remoteRevoked
      ? "Logged out and revoked the remote session."
      : outcome.remoteStatus === "no_session"
        ? "No account session is stored for these origins."
        : "Local session cleared, but remote revocation could not be confirmed.",
  );
  return outcome.remoteStatus === "failed" ? 3 : 0;
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function identityId() {
  return `idn_${randomUUID()}`;
}

async function generatedIdentity(store, hostname, options, context) {
  const generated = await generateServerKey(
    join(store.directory, "ssh"),
    hostname,
    stringOption(options, "ssh-key-name"),
    { spawn: context.spawnSyncImpl },
  );
  const identity = {
    identityId: identityId(),
    ...generated,
    generated: true,
  };
  delete identity.sshPublicKey;
  await store.saveIdentity(identity);
  return { identity, sshPublicKey: generated.sshPublicKey };
}

async function existingIdentity(store, hostname, publicKeyFile, requestedName) {
  const publicKeyPath = resolve(publicKeyFile);
  const sshPublicKey = await readSshPublicKey(publicKeyPath);
  const candidatePrivatePath = publicKeyPath.endsWith(".pub")
    ? publicKeyPath.slice(0, -4)
    : undefined;
  const keyName = serverKeyName(
    hostname,
    requestedName || basename(candidatePrivatePath || publicKeyPath),
  ).keyName;
  const identity = {
    identityId: identityId(),
    keyName,
    hostnameAtCreation: hostname.toLowerCase(),
    privateKeyPath:
      candidatePrivatePath && (await pathExists(candidatePrivatePath))
        ? candidatePrivatePath
        : undefined,
    publicKeyPath,
    keyType: sshPublicKey.split(/\s+/)[0],
    sshFingerprint: sshFingerprint(sshPublicKey),
    generated: false,
  };
  await store.saveIdentity(identity);
  return { identity, sshPublicKey };
}

async function resolveServerIdentity(store, serverId, explicit) {
  if (explicit) return resolve(explicit);
  const identity = await store.identityForServer(serverId);
  if (!identity?.privateKeyPath) {
    throw new CliError(
      `No private SSH identity is mapped to ${serverId}. Use --identity once or run warpmetal server identity attach.`,
      { exitCode: 4, details: { code: "identity_required", serverId } },
    );
  }
  return identity.privateKeyPath;
}

async function handlePrepareOrder(client, store, options, context) {
  const accountMode = booleanOption(options, "account");
  const account = accountMode ? await requireAccount(options, context, store.directory) : null;
  const identity = account ? publicAccountIdentity(await account.client.whoami()) : null;
  if (account && !account.session.scopes.includes("cli:write")) {
    throw new CliError("This account session is read-only. Run warpmetal login to request order preparation.", { exitCode: 4 });
  }
  const withoutBoxes = booleanOption(options, "without-agent-boxes");
  const withoutTeam = booleanOption(options, "without-team");
  if (!account && (withoutBoxes || withoutTeam || options["identity-url"] || options["account-url"])) {
    throw new CliError("Account options require --account. Existing owner-token preparation is unchanged.", { exitCode: 2 });
  }
  if (withoutBoxes && withoutTeam) {
    throw new CliError("Use only one of --without-agent-boxes or --without-team.", { exitCode: 2 });
  }
  const planId = stringOption(options, "plan", { required: true });
  const hostname = stringOption(options, "hostname", { required: true });
  const osName = stringOption(options, "os", { required: true });
  const publicKeyFile = stringOption(options, "ssh-public-key-file");
  const generateSshKey = booleanOption(options, "generate-ssh-key");
  if (Boolean(publicKeyFile) === generateSshKey) {
    throw new CliError(
      "Use exactly one of --generate-ssh-key or --ssh-public-key-file.",
      { exitCode: 2 },
    );
  }
  const email = stringOption(options, "email");
  if (account && email) throw new CliError("Account contact comes from your signed-in account; omit --email.", { exitCode: 2 });
  const runtimeFile = stringOption(options, "runtime-file");
  if (runtimeFile && withoutBoxes) throw new CliError("--runtime-file conflicts with --without-agent-boxes.", { exitCode: 2 });
  if (account && !runtimeFile && !withoutBoxes && !withoutTeam) {
    throw new CliError("Agent Boxes and Agent team are enabled by default. Select your team in --runtime-file, or use --without-team / --without-agent-boxes.", { exitCode: 2 });
  }
  const runtimeIntent = runtimeFile
    ? await readSandboxFile(runtimeFile)
    : account && withoutTeam ? [{ name: "main", size: "small" }] : undefined;
  if (withoutTeam && runtimeIntent?.teams) throw new CliError("--without-team conflicts with teams in --runtime-file.", { exitCode: 2 });
  const sandboxes = Array.isArray(runtimeIntent)
    ? runtimeIntent
    : runtimeIntent?.sandboxes;
  if (sandboxes) {
    requireTemporaryConfirmation(sandboxes, stringOption(options, "confirm"));
  }

  const health = await client.health();
  if (!health.data?.purchasingReady) {
    throw new CliError(
      "WarpMetal purchasing is not ready. No order was created.",
      {
        exitCode: 3,
        details: health.data,
      },
    );
  }
  const catalog = (await client.catalog()).data;
  const product = catalog.products.find((candidate) => candidate.id === planId);
  if (!product) {
    throw new CliError(`Unknown live WarpMetal plan: ${planId}`, {
      exitCode: 2,
    });
  }
  if (!product?.operatingSystems?.some((system) => system.name === osName)) {
    throw new CliError(
      `--os must exactly match a live free operating-system name for the ${planId} plan.`,
      { exitCode: 2 },
    );
  }
  if (sandboxes) validateRuntimeCatalog(product, osName, sandboxes);

  const selected = generateSshKey
    ? await generatedIdentity(store, hostname, options, context)
    : await existingIdentity(
        store,
        hostname,
        publicKeyFile,
        stringOption(options, "ssh-key-name"),
      );
  const request = {
    planId,
    hostname,
    osName,
    sshPublicKey: selected.sshPublicKey,
    sshKeyLabel: selected.identity.keyName,
  };
  if (email) request.email = email;
  if (runtimeIntent) {
    request.agentRuntime = Array.isArray(runtimeIntent)
      ? { sandboxes: runtimeIntent }
      : runtimeIntent;
  }
  const key =
    stringOption(options, "idempotency-key") || idempotencyKey("order");
  const response = account
    ? { data: await account.client.prepareOrder(request, key) }
    : await client.prepareOrder(request, key);
  const checkoutBody = JSON.stringify({ taskId: response.data.task.id });
  await store.savePreparedOrder(
    response.data,
    checkoutBody,
    selected.identity.identityId,
    account ? { principalId: identity.principalId, accountOrigin: account.context.accountOrigin, identityOrigin: account.context.identityOrigin } : null,
  );
  const safe = safePreparedOrder(response.data, store.path);
  if (account) {
    safe.ownershipMode = "account";
    safe.credential = { kind: "account_session", stored: true, printed: false };
    safe.stateFile = store.path;
  }
  if (runtimeIntent) {
    safe.agentRuntimeIntent = {
      sandboxes: sandboxes.map((sandbox) => ({
        name: sandbox.name,
        size: sandbox.size,
        lifetime: sandbox.lifetime || "persistent",
        expiresInSeconds: sandbox.expiresInSeconds,
      })),
    };
    if (!Array.isArray(runtimeIntent)) {
      safe.agentRuntimeIntent.setup = runtimeIntent.setup;
      safe.agentRuntimeIntent.teams = runtimeIntent.teams;
    }
  }
  emit(
    context.stdout,
    safe,
    context.json,
    account
      ? `Prepared ${safe.task.id} for your account. Ownership recorded in ${store.path}. No owner token was issued. Use warpmetal account orders --task ${safe.task.id} to view it.`
      : `Prepared ${safe.task.id} for server ${safe.task.serverId}.\nRecovery credential saved to ${store.path} and not printed.`,
  );
  return 0;
}

async function handleTaskStatus(client, store, options, context) {
  const taskId = stringOption(options, "task", { required: true });
  const token = await requireTaskToken(store, taskId, options, context.env);
  const timeout = integerOption(options, "timeout-seconds", 900);
  const result = booleanOption(options, "wait")
    ? await pollTask(client, taskId, token, timeout)
    : await client.getTask(taskId, token);
  const output = { ...result.data };
  let notificationMessage = "";
  if (result.data.task.state === "ready" && result.data.task.serverId) {
    try {
      const notifications = (
        await client.getNotifications(result.data.task.serverId, token)
      ).data;
      output.notifications = notifications;
      if (notifications.setupRecommended) {
        output.nextAction = {
          action: "ask_human_for_notification_email",
          optional: true,
          reason:
            "A human can receive renewal, wallet refill, and server lifecycle notifications.",
          addCommand: `warpmetal notifications add --server ${result.data.task.serverId} --email <address> --json`,
          skipCommand: `warpmetal notifications disable --server ${result.data.task.serverId} --json`,
        };
        notificationMessage =
          `\nAsk the human whether they want renewal and lifecycle notifications. ` +
          `If yes, run: warpmetal notifications add --server ${result.data.task.serverId} --email <address>`;
      }
    } catch (error) {
      output.notificationSetup = {
        action: "check_notifications",
        unavailable: true,
        reason: toErrorMessage(error),
      };
    }
  }
  emit(
    context.stdout,
    output,
    context.json,
    `${result.data.task.id}: ${result.data.task.state}${result.data.task.publicIp ? ` (${result.data.task.publicIp})` : ""}${notificationMessage}`,
  );
  return result.data.task.state === "manual_review" ? 6 : 0;
}

async function handleCheckoutChallenge(client, store, options, context) {
  const taskId = stringOption(options, "task", { required: true });
  const order = await store.order(taskId);
  if (!order?.checkoutPath || !order?.checkoutBody) {
    throw new CliError(`No exact checkout state exists for ${taskId}.`, {
      exitCode: 2,
    });
  }
  const token = await requireTaskToken(store, taskId, options, context.env);
  const response = await client.checkout(order.checkoutPath, {
    bodyText: order.checkoutBody,
    token,
  });
  const safe = await attachPaymentWorkflow(
    client,
    store,
    taskId,
    order,
    challengeResult(taskId, order.checkoutBody, response, {
      // Initial checkout is the only interactive direct-payment surface.
      // Autonomous renewal continues to use the bounded agent-wallet policy.
      allowHumanCheckout: true,
      humanCheckoutContext: {
        baseUrl: client.baseUrl,
        stateDirectory: store.directory,
      },
    }),
    stringOption(options, "request-envelope-out"),
  );
  const directCheckoutInstructions = safe.humanCheckout
    ? `\nHosted human checkout (optional, expires ${safe.humanCheckout.expiresAt}): ${safe.humanCheckout.url}\nOpen this exact x402api link. If another-device acquisition is useful, encode only the returned QR URL; scanning opens the checkout and does not authorize payment. x402api owns wallet selection and explicit approval. After payment, continue with: ${shellCommand(safe.humanCheckout.afterPayment.argv)}. When provisioning is ready, ask the owner for the optional lifecycle-notification email before adding it.`
    : "";
  const paymentInstructions = safe.paymentWorkflow
    ? `\nWallet package: ${safe.paymentWorkflow.signerPackage.spec} (Node ${safe.paymentWorkflow.signerNodeRequirement})\nInstall: ${shellCommand(safe.paymentWorkflow.signerPackage.install.argv)}\nVerify: ${shellCommand(safe.paymentWorkflow.signerContract.probe.argv)}\n${walletWorkflowInstructions(safe.paymentWorkflow)}\nRequest envelope: ${safe.paymentWorkflow.requestEnvelopePath}\nAuthorize only after selecting/funding one wallet: ${shellCommand(safe.paymentWorkflow.authorize.argv)}\nSubmit with WarpMetal: ${shellCommand(safe.paymentWorkflow.submit.argv)}`
    : "";
  emit(
    context.stdout,
    safe,
    context.json,
    response.status === 402
      ? `Payment authorization required for ${taskId}.${directCheckoutInstructions}${paymentInstructions}`
      : `Checkout status for ${taskId}: ${safe.status}`,
  );
  return response.status === 409 ? 6 : response.status === 402 ? 7 : 0;
}

async function handleCheckoutSubmit(client, store, options, context) {
  const taskId = stringOption(options, "task", { required: true });
  const signatureFile = stringOption(options, "payment-signature-file");
  const artifactFile = stringOption(options, "payment-artifact");
  if (Boolean(signatureFile) === Boolean(artifactFile)) {
    throw new CliError(
      "Use exactly one of --payment-artifact or --payment-signature-file.",
      { exitCode: 2 },
    );
  }
  const order = await store.order(taskId);
  if (!order?.checkoutPath || !order?.checkoutBody) {
    throw new CliError(`No exact checkout state exists for ${taskId}.`, {
      exitCode: 2,
    });
  }
  let walletPayment;
  let paymentSignature;
  if (artifactFile) {
    if (!order.paymentRequired) {
      throw new CliError(
        `No saved PAYMENT-REQUIRED challenge exists for ${taskId}. Run warpmetal checkout challenge first.`,
        { exitCode: 2 },
      );
    }
    const expected = createPaymentRequestEnvelope({
      baseUrl: client.baseUrl,
      checkoutPath: order.checkoutPath,
      checkoutBody: order.checkoutBody,
      paymentRequired: order.paymentRequired,
      challengeDigest: order.paymentChallengeDigest,
      merchantReference: taskId,
    });
    walletPayment = await readPaymentArtifact(artifactFile, expected);
    paymentSignature = walletPayment.paymentSignature;
    await store.saveWalletPaymentAttempt(taskId, walletPayment);
  } else {
    paymentSignature = await readHeaderValueFile(
      signatureFile,
      "The payment signature file",
    );
  }
  const token = await requireTaskToken(store, taskId, options, context.env);
  const wait = booleanOption(options, "wait");
  const deadline = timeoutDeadline(
    integerOption(options, "timeout-seconds", 900),
  );

  while (true) {
    const response = await client.checkout(order.checkoutPath, {
      bodyText: order.checkoutBody,
      token,
      paymentSignature,
    });
    const lifecycle = paymentLifecycle(response);
    if (response.data?.paymentId) {
      await store.saveOrderPaymentId(taskId, response.data.paymentId);
      if (lifecycle.confirmed !== undefined) {
        await store.saveOrderPaymentOutcome(taskId, response.data.paymentId, lifecycle);
      }
    }
    const safe = await attachPaymentWorkflow(
      client,
      store,
      taskId,
      order,
      challengeResult(taskId, order.checkoutBody, response, {
        requireChallenge: false,
      }),
    );
    if (response.status === 402 && safe.status === "payment_rejected") {
      await store.saveOrderPaymentRejection(taskId, {
        paymentAttemptId: safe.paymentAttemptId,
        errorCode: safe.errorCode,
        requestId: safe.requestId,
        replacementAllowed: safe.replacementAllowed,
      });
    }
    const retryable = paymentSubmissionPending(response, lifecycle);
    if (wait && retryable) {
      ensureBeforeDeadline(deadline, `Checkout ${taskId}`);
      await delay(suggestedDelay(response));
      continue;
    }

    const output = {
      ...safe,
      task: response.data?.task,
      paymentId: response.data?.paymentId,
      confirmed: lifecycle.confirmed,
      finalized: lifecycle.finalized,
      message: response.data?.message,
      ...(walletPayment
        ? {
            walletPayment: {
              attemptId: walletPayment.attemptId,
              requestDigest: walletPayment.requestDigest,
              buyerPaymentIdentifier: walletPayment.buyerPaymentIdentifier,
              wallet: walletPayment.wallet,
              payerAddress: walletPayment.payerAddress,
              artifactPath: walletPayment.path,
              expiresAt: walletPayment.expiresAt,
            },
          }
        : {}),
    };
    emit(
      context.stdout,
      output,
      context.json,
      `Checkout status for ${taskId}: ${output.status}${output.message ? `\n${output.message}` : ""}`,
    );
    if (response.status === 409) return 6;
    if (response.status === 402) return 7;
    if (retryable) return 8;
    return 0;
  }
}

function atomicOption(options, name, { required = false } = {}) {
  const value = stringOption(options, name, { required });
  if (value === undefined) return undefined;
  if (!/^(?:0|[1-9][0-9]{0,77})$/.test(value) || value === "0") {
    throw new CliError(`--${name} must be a positive canonical atomic amount.`, {
      exitCode: 2,
    });
  }
  return value;
}

export function refillRenewBy(termEndsAt, currentTime = Date.now()) {
  const minimum = currentTime + 30 * 60 * 1000;
  const parsed = Date.parse(termEndsAt || "");
  return new Date(Number.isFinite(parsed) && parsed > minimum ? parsed : minimum).toISOString();
}

function activeNotificationSubscription(notifications) {
  const subscription = notifications?.subscription;
  return Boolean(
    notifications?.configured &&
      !subscription?.disabled &&
      Array.isArray(subscription?.recipients) &&
      subscription.recipients.length > 0,
  );
}

function refillNotificationState(notifications, policy) {
  const subscription = notifications?.subscription;
  if (!notifications?.configured || !subscription || subscription.disabled) {
    return {
      available: false,
      reason: "active_notification_recipient_required",
      subscription: subscription || null,
    };
  }
  if (!Array.isArray(subscription.recipients) || subscription.recipients.length === 0) {
    return {
      available: false,
      reason: "active_notification_recipient_required",
      subscription,
    };
  }
  if (
    policy?.notificationReference &&
    subscription.reference !== policy.notificationReference
  ) {
    return {
      available: false,
      reason: "notification_reference_mismatch",
      subscription,
    };
  }
  return { available: true, reason: null, subscription };
}

async function handleRenewalConfigure(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const wallet = stringOption(options, "wallet", { required: true });
  const maximumRenewals = integerOption(options, "maximum-renewals");
  const renewThrough = stringOption(options, "renew-through");
  if (Boolean(maximumRenewals) === Boolean(renewThrough)) {
    throw new CliError(
      "Use exactly one of --maximum-renewals or --renew-through.",
      { exitCode: 2 },
    );
  }
  const maximumPaymentAtomic = atomicOption(
    options,
    "maximum-payment-atomic",
    { required: true },
  );
  const maximumTotalSpendAtomic = atomicOption(
    options,
    "maximum-total-spend-atomic",
  );
  const refillTargetAtomic =
    atomicOption(options, "refill-target-atomic") || maximumPaymentAtomic;
  if (BigInt(refillTargetAtomic) > BigInt(maximumPaymentAtomic)) {
    throw new CliError(
      "--refill-target-atomic cannot exceed --maximum-payment-atomic.",
      { exitCode: 2 },
    );
  }
  const body = {
    enabled: !booleanOption(options, "disabled"),
    renewBeforeDays: integerOption(options, "renew-before-days", 3),
    maximumPaymentAtomic,
    maximumRenewals,
    renewThrough,
    maximumTotalSpendAtomic,
    allowedNetwork: stringOption(options, "allowed-network", {
      required: true,
    }),
    allowedAsset: stringOption(options, "allowed-asset", { required: true }),
  };
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) delete body[key];
  }
  const email = stringOption(options, "email");
  const withoutEmailNotifications = booleanOption(
    options,
    "without-email-notifications",
  );
  if (email && withoutEmailNotifications) {
    throw new CliError(
      "Use either --email or --without-email-notifications, not both.",
      { exitCode: 2 },
    );
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  let notifications = (await client.getNotifications(serverId, token)).data;
  if (
    body.enabled &&
    !email &&
    !withoutEmailNotifications &&
    !activeNotificationSubscription(notifications)
  ) {
    const output = {
      action: "email_required",
      serverId,
      reason: "A human email enables renewal and wallet-refill notifications.",
      notifications,
      next: {
        configureEmail: `warpmetal renewal configure ... --email <address>`,
        continueWithoutEmail:
          "warpmetal renewal configure ... --without-email-notifications",
      },
    };
    emit(
      context.stdout,
      output,
      context.json,
      `Ask the human for an email to receive renewal and lifecycle notifications for ${serverId}, then rerun with --email <address>. To opt out explicitly, rerun with --without-email-notifications.`,
    );
    return 6;
  }
  if (email) {
    notifications = (
      await client.addNotificationRecipient(
        serverId,
        { email },
        token,
        stringOption(options, "idempotency-key") || idempotencyKey("notification-add"),
      )
    ).data;
  } else if (withoutEmailNotifications) {
    notifications = (
      await client.deleteNotifications(
        serverId,
        token,
        stringOption(options, "idempotency-key") || idempotencyKey("notification-disable"),
      )
    ).data;
  }
  const result = await client.putRenewalPolicy(serverId, body, token);
  await store.saveRenewalPolicy(
    serverId,
    result.data.policy,
    wallet,
    refillTargetAtomic,
  );
  const notificationState = {
    optedOut: withoutEmailNotifications,
    refillAvailable: activeNotificationSubscription(notifications),
    status: withoutEmailNotifications
      ? "opted_out"
      : activeNotificationSubscription(notifications)
        ? "active"
        : "recipient_required",
  };
  const output = {
    ...result.data,
    wallet,
    refillTargetAtomic,
    notifications,
    notificationState,
  };
  emit(
    context.stdout,
    output,
    context.json,
    `Configured bounded renewal for ${serverId} with wallet ${wallet}.${email ? " The notification recipient is active and its security advisory was queued." : withoutEmailNotifications ? " Email and wallet-refill notifications were explicitly skipped." : ""}`,
  );
  return 0;
}

async function handleRenewalStatus(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.getRenewalPolicy(serverId, token);
  const local = await store.renewal(serverId);
  const output = { ...result.data, local: local ? { wallet: local.wallet, refillTargetAtomic: local.refillTargetAtomic } : null };
  emit(
    context.stdout,
    output,
    context.json,
    result.data.configured
      ? `${serverId}: ${result.data.policy.nextAction}${result.data.policy.reason ? ` (${result.data.policy.reason})` : ""}`
      : `${serverId}: no renewal policy configured`,
  );
  return result.data.policy?.nextAction === "approval_required" ? 6 : 0;
}

async function attachRenewalPaymentWorkflow(
  client,
  store,
  serverId,
  server,
  renewal,
  notifications,
  response,
  requestedEnvelopePath,
) {
  const bodyText = JSON.stringify({ serverId });
  const checkoutPath = `/checkout/${server.planId}/renew`;
  const safe = challengeResult(serverId, bodyText, response);
  if (!safe.paymentRequired) return safe;
  const request = createPaymentRequestEnvelope({
    baseUrl: client.baseUrl,
    checkoutPath,
    checkoutBody: bodyText,
    paymentRequired: safe.paymentRequired,
    challengeDigest: safe.challengeDigest,
    merchantReference: `renew:${serverId}:${server.termEndsAt || "unset"}`,
  });
  const matchingTerms = request.terms.filter(
    (term) =>
      term.agentWalletSupported &&
      term.network === renewal.policy.allowedNetwork &&
      (term.asset.startsWith("0x")
        ? term.asset.toLowerCase() === renewal.policy.allowedAsset.toLowerCase()
        : term.asset === renewal.policy.allowedAsset),
  );
  if (matchingTerms.length !== 1) {
    throw new CliError(
      "The renewal challenge does not contain exactly one payment rail allowed by policy.",
      { exitCode: 6 },
    );
  }
  const term = matchingTerms[0];
  if (BigInt(term.amountAtomic) > BigInt(renewal.policy.maximumPaymentAtomic)) {
    throw new CliError("The renewal price is above the autonomous policy ceiling.", {
      exitCode: 6,
      details: { code: "renewal_price_above_limit", term },
    });
  }
  if (
    renewal.policy.maximumTotalSpendAtomic &&
    BigInt(renewal.policy.totalSpendAtomic) + BigInt(term.amountAtomic) >
      BigInt(renewal.policy.maximumTotalSpendAtomic)
  ) {
    throw new CliError("The renewal would exceed the cumulative policy budget.", {
      exitCode: 6,
      details: { code: "renewal_budget_exhausted", term },
    });
  }
  const defaults = defaultPaymentPaths(
    store.directory,
    `renew-${serverId}`,
    request.challengeDigest,
  );
  const requestEnvelopePath = await writePaymentRequestEnvelope(
    requestedEnvelopePath || defaults.requestEnvelopePath,
    request.envelope,
  );
  const refillTarget =
    renewal.refillTargetAtomic &&
    BigInt(renewal.refillTargetAtomic) >= BigInt(term.amountAtomic)
      ? renewal.refillTargetAtomic
      : term.amountAtomic;
  const workflow = paymentWorkflow({
    taskId: server.id,
    serverId,
    kind: "renewal",
    wallet: renewal.wallet,
    terms: [term],
    fundingTargetAtomic: refillTarget,
    requestEnvelopePath,
    paymentArtifactPath: defaults.paymentArtifactPath,
  });
  const refillNotification = refillNotificationState(
    notifications,
    renewal.policy,
  );
  const refillWorkflow = refillNotification.available
    ? {
        environment: {
          X402API_NOTIFICATION_URL: `${client.baseUrl}/notifications/x402api/refill`,
        },
        argv: [
          "x402api",
          "wallet",
          "notify-refill",
          "--wallet",
          renewal.wallet,
          "--subscription-reference",
          refillNotification.subscription.reference,
          "--renew-by",
          refillRenewBy(server.termEndsAt),
          "--target-balance-atomic",
          refillTarget,
          "--reason",
          "renewal",
          "--json",
        ],
      }
    : undefined;
  Object.assign(safe, {
    serverId,
    paymentTerms: request.terms,
    selectedPolicyTerm: term,
    paymentRequestDigest: request.requestDigest,
    paymentChallengeDigest: request.challengeDigest,
    paymentWorkflow: workflow,
    refillNotification,
    refillWorkflow,
  });
  await store.saveRenewalChallenge(serverId, {
    checkoutPath,
    checkoutBody: bodyText,
    termEndsAt: server.termEndsAt,
    paymentRequired: safe.paymentRequired,
    paymentAttemptId: safe.paymentAttemptId,
    challengeHandle: safe.challengeHandle,
    paymentRequestDigest: safe.paymentRequestDigest,
    paymentChallengeDigest: safe.paymentChallengeDigest,
    paymentRequestEnvelopePath: requestEnvelopePath,
    paymentArtifactPath: defaults.paymentArtifactPath,
    selectedPolicyTerm: term,
  });
  return safe;
}

function renewalActionExitCode(action) {
  if (action === "sign_payment") return 7;
  if (action === "reconcile_pending") return 8;
  if (["policy_required", "approval_required", "manual_review"].includes(action)) {
    return 6;
  }
  return 0;
}

async function prepareRenewal(client, store, serverId, options, context) {
  const token = await requireServerToken(store, serverId, options, context.env);
  const [serverResult, policyResult, notificationsResult] = await Promise.all([
    client.getServer(serverId, token),
    client.getRenewalPolicy(serverId, token),
    client.getNotifications(serverId, token),
  ]);
  if (!policyResult.data.configured) {
    return {
      action: "policy_required",
      serverId,
      reason: "renewal_policy_required",
      task: serverResult.data.task,
    };
  }
  const policy = policyResult.data.policy;
  if (policy.nextAction !== "sign_payment") {
    return {
      action: policy.nextAction,
      serverId,
      reason: policy.reason,
      policy,
      task: serverResult.data.task,
    };
  }
  const local = await store.renewal(serverId);
  if (!local?.wallet) {
    return {
      action: "approval_required",
      serverId,
      reason: "wallet_binding_required",
      policy,
      task: serverResult.data.task,
    };
  }
  local.policy = policy;
  const bodyText = JSON.stringify({ serverId });
  const response = await client.renewalCheckout(serverResult.data.task.planId, {
    bodyText,
    token,
  });
  const safe = await attachRenewalPaymentWorkflow(
    client,
    store,
    serverId,
    serverResult.data.task,
    local,
    notificationsResult.data,
    response,
    stringOption(options, "request-envelope-out"),
  );
  safe.action =
    response.status === 402
      ? "sign_payment"
      : response.status === 409
        ? "manual_review"
        : response.status === 202
          ? "reconcile_pending"
          : safe.status === "renewed"
            ? "renewed"
            : "reconcile_pending";
  safe.policy = policy;
  safe.task = response.data?.task || serverResult.data.task;
  return safe;
}

async function handleRenewalPrepare(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const safe = await prepareRenewal(client, store, serverId, options, context);
  const fundingInstructions = safe.paymentWorkflow
    ? `\n${walletWorkflowInstructions(safe.paymentWorkflow)}. Show the returned payer address as both a QR code and copyable text, with the exact network, asset, and deficit.`
    : "";
  const refillInstructions = safe.refillWorkflow
    ? `\nFor human refill notification, set ${Object.entries(safe.refillWorkflow.environment).map(([key, value]) => `${key}=${value}`).join(" ")} and run: ${shellCommand(safe.refillWorkflow.argv)}`
    : safe.paymentWorkflow
      ? `\nEmail refill is unavailable (${safe.refillNotification.reason}). Add a notification recipient, or fund the displayed payer address directly.`
      : "";
  const instructions = safe.paymentWorkflow
    ? `\nAuthorize: ${shellCommand(safe.paymentWorkflow.authorize.argv)}${fundingInstructions}${refillInstructions}\nSubmit: ${shellCommand(safe.paymentWorkflow.submit.argv)}`
    : "";
  emit(
    context.stdout,
    safe,
    context.json,
    safe.action === "sign_payment"
      ? `Renewal payment authorization is required for ${serverId}.${instructions}`
      : `${serverId}: ${safe.action}${safe.reason ? ` (${safe.reason})` : ""}`,
  );
  return renewalActionExitCode(safe.action);
}

async function handleRenewalRun(client, store, options, context) {
  const explicit = stringOption(options, "server");
  const allDue = booleanOption(options, "all-due");
  if (Boolean(explicit) === allDue) {
    throw new CliError("Use exactly one of --server or --all-due.", { exitCode: 2 });
  }
  if (allDue && stringOption(options, "request-envelope-out")) {
    throw new CliError("--request-envelope-out cannot be shared by --all-due.", {
      exitCode: 2,
    });
  }
  if (explicit) return handleRenewalPrepare(client, store, options, context);

  const serverIds = (await store.summary()).renewals.map(
    (renewal) => renewal.serverId,
  );
  const results = [];
  for (const serverId of serverIds) {
    try {
      results.push(await prepareRenewal(client, store, serverId, options, context));
    } catch (error) {
      results.push({
        action: "approval_required",
        serverId,
        reason: "renewal_check_failed",
        error: toErrorMessage(error),
      });
    }
  }
  const output = { action: "batch", results };
  emit(
    context.stdout,
    output,
    context.json,
    results.length
      ? results.map((result) => `${result.serverId}: ${result.action}`).join("\n")
      : "No local renewal policies are configured.",
  );
  const codes = results.map((result) => renewalActionExitCode(result.action));
  return codes.includes(6) ? 6 : codes.includes(8) ? 8 : codes.includes(7) ? 7 : 0;
}

async function handleRenewalSubmit(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const artifactFile = stringOption(options, "payment-artifact", {
    required: true,
  });
  const renewal = await store.renewal(serverId);
  if (
    !renewal?.checkoutPath ||
    !renewal?.checkoutBody ||
    !renewal?.paymentRequired ||
    !renewal?.policy
  ) {
    throw new CliError(
      `No exact saved renewal challenge exists for ${serverId}. Run renewal prepare first.`,
      { exitCode: 2 },
    );
  }
  const expected = createPaymentRequestEnvelope({
    baseUrl: client.baseUrl,
    checkoutPath: renewal.checkoutPath,
    checkoutBody: renewal.checkoutBody,
    paymentRequired: renewal.paymentRequired,
    challengeDigest: renewal.paymentChallengeDigest,
    merchantReference: `renew:${serverId}:${renewal.termEndsAt || "unset"}`,
  });
  const walletPayment = await readPaymentArtifact(artifactFile, expected);
  const selected = expected.terms.find(
    (term) => term.requirementDigest === walletPayment.selectedRequirementDigest,
  );
  const policy = renewal.policy;
  const normalizedAsset = selected?.asset?.startsWith("0x")
    ? selected.asset.toLowerCase()
    : selected?.asset;
  if (
    !selected ||
    selected.network !== policy.allowedNetwork ||
    normalizedAsset !==
      (policy.allowedAsset.startsWith("0x")
        ? policy.allowedAsset.toLowerCase()
        : policy.allowedAsset) ||
    BigInt(selected.amountAtomic) > BigInt(policy.maximumPaymentAtomic)
  ) {
    throw new CliError(
      "The payment artifact selected a term outside the autonomous renewal policy.",
      { exitCode: 6 },
    );
  }
  await store.saveRenewalPaymentAttempt(serverId, walletPayment);
  const token = await requireServerToken(store, serverId, options, context.env);
  const deadline = timeoutDeadline(
    integerOption(options, "timeout-seconds", 900),
  );
  while (true) {
    const response = await client.renewalCheckout(
      (await client.getServer(serverId, token)).data.task.planId,
      {
        bodyText: renewal.checkoutBody,
        token,
        paymentSignature: walletPayment.paymentSignature,
      },
    );
    const lifecycle = paymentLifecycle(response);
    if (response.data?.paymentId) {
      await store.saveRenewalPaymentId(serverId, response.data.paymentId);
      if (lifecycle.confirmed !== undefined) {
        await store.saveRenewalPaymentOutcome(
          serverId,
          response.data.paymentId,
          lifecycle,
        );
      }
    }
    if (response.status === 402 && response.data?.status === "payment_rejected") {
      await store.saveRenewalPaymentRejection(serverId, {
        paymentAttemptId:
          response.data?.paymentAttemptId ||
          response.headers["x-warpmetal-payment-attempt"],
        errorCode: response.data?.errorCode,
        requestId: response.data?.requestId,
        replacementAllowed: response.data?.replacementAllowed,
      });
    }
    const retryable = paymentSubmissionPending(response, lifecycle);
    if (booleanOption(options, "wait") && retryable) {
      ensureBeforeDeadline(deadline, `Renewal ${serverId}`);
      await delay(suggestedDelay(response));
      continue;
    }
    const output = {
      status: response.data?.status,
      serverId,
      task: response.data?.task,
      paymentId: response.data?.paymentId,
      confirmed: lifecycle.confirmed,
      finalized: lifecycle.finalized,
      paymentAttemptId:
        response.data?.paymentAttemptId ||
        response.headers["x-warpmetal-payment-attempt"],
      errorCode: response.data?.errorCode,
      requestId: response.data?.requestId,
      replacementAllowed: response.data?.replacementAllowed,
      walletPayment: {
        attemptId: walletPayment.attemptId,
        wallet: walletPayment.wallet,
        payerAddress: walletPayment.payerAddress,
        artifactPath: walletPayment.path,
      },
    };
    emit(
      context.stdout,
      output,
      context.json,
      `Renewal status for ${serverId}: ${output.status}`,
    );
    if (response.status === 409) return 6;
    if (response.status === 402) return 7;
    if (retryable) return 8;
    return 0;
  }
}

async function handleRenewalDue(client, store, options, context) {
  const explicit = stringOption(options, "server");
  const all = booleanOption(options, "all");
  if (Boolean(explicit) === all) {
    throw new CliError("Use exactly one of --server or --all.", { exitCode: 2 });
  }
  const serverIds = explicit
    ? [explicit]
    : (await store.summary()).renewals.map((renewal) => renewal.serverId);
  const results = [];
  for (const serverId of serverIds) {
    try {
      const token = await requireServerToken(store, serverId, options, context.env);
      const result = await client.getRenewalPolicy(serverId, token);
      results.push({ serverId, ...result.data });
    } catch (error) {
      results.push({ serverId, error: toErrorMessage(error) });
    }
  }
  const due = results.filter(
    (result) =>
      result.policy?.nextAction && result.policy.nextAction !== "not_due",
  );
  emit(
    context.stdout,
    { due, checked: results },
    context.json,
    due.length
      ? due.map((result) => `${result.serverId}: ${result.policy.nextAction}`).join("\n")
      : "No locally configured server is due for renewal.",
  );
  return due.length ? 8 : 0;
}

function notificationEvents(options, { required = false } = {}) {
  const eventValue = stringOption(options, "events", { required });
  if (!eventValue) return undefined;
  const events = eventValue.split(",").map((value) => value.trim());
  if (events.some((value) => !value)) {
    throw new CliError("--events must contain comma-separated event names.", {
      exitCode: 2,
    });
  }
  return events;
}

async function handleNotificationsAdd(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const email = stringOption(options, "email", { required: true });
  const body = { email };
  const events = notificationEvents(options);
  if (events) body.events = events;
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.addNotificationRecipient(
    serverId,
    body,
    token,
    stringOption(options, "idempotency-key") || idempotencyKey("notification-add"),
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    result.data.created
      ? `${result.data.recipient.email} is active for ${serverId}; WarpMetal queued a security advisory to that address.`
      : `${result.data.recipient.email} was already active for ${serverId}.`,
  );
  return 0;
}

async function handleNotificationsList(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.getNotifications(serverId, token);
  const count = result.data.subscription?.recipients?.length || 0;
  emit(
    context.stdout,
    result.data,
    context.json,
    result.data.configured
      ? `${serverId}: ${count} active notification recipient${count === 1 ? "" : "s"}`
      : `${serverId}: notifications are not configured`,
  );
  return 0;
}

async function handleNotificationsRemove(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const recipientId = stringOption(options, "recipient", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.deleteNotificationRecipient(
    serverId,
    recipientId,
    token,
    stringOption(options, "idempotency-key") || idempotencyKey("notification-remove"),
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    `Removed ${recipientId} from ${serverId} notifications.`,
  );
  return 0;
}

async function handleNotificationsEvents(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const events = notificationEvents(options, { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.patchNotifications(
    serverId,
    { events },
    token,
    stringOption(options, "idempotency-key") || idempotencyKey("notification-events"),
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    `Updated notification events for ${serverId}.`,
  );
  return 0;
}

async function handleNotificationsDisable(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.deleteNotifications(
    serverId,
    token,
    stringOption(options, "idempotency-key") || idempotencyKey("notification-disable"),
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    `Disabled lifecycle notifications for ${serverId}.`,
  );
  return 0;
}

async function loginServer(client, store, serverId, identity) {
  const challenge = (await client.issueSshChallenge(serverId)).data;
  const signature = await signSshChallenge(challenge.payload, identity);
  const token = (
    await client.exchangeSshChallenge(
      serverId,
      challenge.challengeId,
      signature,
    )
  ).data;
  await store.saveAccessToken(serverId, token.accessToken, token.expiresAt);
  return { challenge, token };
}

async function handleIdentityGenerate(store, options, context) {
  const hostname = stringOption(options, "hostname", { required: true });
  const selected = await generatedIdentity(store, hostname, options, context);
  emit(
    context.stdout,
    selected.identity,
    context.json,
    `Generated ${selected.identity.keyName} at ${selected.identity.privateKeyPath}; fingerprint ${selected.identity.sshFingerprint}.`,
  );
  return 0;
}

async function handleIdentityList(store, context) {
  const identities = (await store.summary()).identities;
  emit(
    context.stdout,
    { identities },
    context.json,
    identities.length
      ? identities
          .map(
            (identity) =>
              `${identity.keyName}: ${identity.serverId || "unbound"} (${identity.sshFingerprint})`,
          )
          .join("\n")
      : "No WarpMetal SSH identities are stored.",
  );
  return 0;
}

async function handleServerIdentity(store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const identity = await store.identityForServer(serverId);
  if (!identity) {
    throw new CliError(`No SSH identity is mapped to ${serverId}.`, {
      exitCode: 4,
      details: { code: "identity_required", serverId },
    });
  }
  emit(
    context.stdout,
    { identity },
    context.json,
    `${serverId} uses ${identity.keyName} (${identity.sshFingerprint}) at ${identity.privateKeyPath || "private key unavailable"}.`,
  );
  return 0;
}

async function handleServerIdentityAttach(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const privateKeyPath = resolve(
    stringOption(options, "identity", { required: true }),
  );
  const publicKeyPath = `${privateKeyPath}.pub`;
  const publicKey = await readSshPublicKey(publicKeyPath);
  const fingerprint = sshFingerprint(publicKey);
  const token = await requireServerToken(store, serverId, options, context.env);
  const server = (await client.getServer(serverId, token)).data?.task;
  if (!server || server.sshFingerprint !== fingerprint) {
    throw new CliError(
      "The local public key fingerprint does not match the server owner key.",
      { exitCode: 4 },
    );
  }
  const keyName = serverKeyName(
    server.hostname,
    stringOption(options, "ssh-key-name") || basename(privateKeyPath),
  ).keyName;
  const identity = {
    identityId: identityId(),
    keyName,
    hostnameAtCreation: server.hostname,
    privateKeyPath,
    publicKeyPath,
    keyType: publicKey.split(/\s+/)[0],
    sshFingerprint: fingerprint,
    generated: false,
  };
  await store.saveIdentity(identity);
  await store.bindIdentity(identity.identityId, server.taskId || server.id, serverId);
  emit(
    context.stdout,
    { identity: await store.identity(identity.identityId) },
    context.json,
    `Mapped ${keyName} to ${serverId}.`,
  );
  return 0;
}

async function handleServerLogin(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const identity = await resolveServerIdentity(
    store,
    serverId,
    stringOption(options, "identity"),
  );
  const { challenge, token } = await loginServer(
    client,
    store,
    serverId,
    identity,
  );
  const safe = {
    serverId,
    sshFingerprint: challenge.sshFingerprint,
    accessTokenExpiresAt: token.expiresAt,
    credential: { stored: true, stateFile: store.path, printed: false },
  };
  emit(
    context.stdout,
    safe,
    context.json,
    `Authenticated ${serverId} until ${token.expiresAt}. The access token was saved and not printed.`,
  );
  return 0;
}

async function handleServerGet(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.getServer(serverId, token);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${serverId}: ${result.data.task.state}${result.data.task.publicIp ? ` (${result.data.task.publicIp})` : ""}`,
  );
  return 0;
}

async function handleServerPower(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const action = stringOption(options, "action", { required: true });
  const confirmation = stringOption(options, "confirm", { required: true });
  if (!["boot", "reboot", "shutdown"].includes(action)) {
    throw new CliError("--action must be boot, reboot, or shutdown.", {
      exitCode: 2,
    });
  }
  if (confirmation !== action) {
    throw new CliError(`Confirm this operation with --confirm ${action}.`, {
      exitCode: 2,
    });
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey(`power-${action}`);
  let result = await client.powerServer(serverId, action, token, key);
  const operationId = result.data?.operation?.id;
  if (!operationId)
    throw new CliError("WarpMetal did not return an operation ID.");
  await store.saveOperation(operationId, serverId, `power:${action}`);
  if (booleanOption(options, "wait")) {
    result = await pollOperation(
      client,
      operationId,
      token,
      integerOption(options, "timeout-seconds", 900),
    );
  }
  emit(
    context.stdout,
    result.data,
    context.json,
    `Power ${action} operation ${operationId}: ${result.data.operation.state}`,
  );
  return result.data.operation.state === "manual_review" ? 6 : 0;
}

async function applyReloadResult(
  store,
  serverId,
  operation,
  pendingIdentityId,
) {
  await store.applyReloadHostTrust(serverId, operation);
  if (operation?.state !== "succeeded") return;
  if (pendingIdentityId) {
    await store.bindIdentity(pendingIdentityId, undefined, serverId);
  }
  await store.invalidateServerAccess(serverId);
  if (operation.result?.reloadImpact?.agentRuntimeAffected) {
    await store.saveRuntime(serverId, {
      state: "pending_install",
      desiredRevision: undefined,
      appliedRevision: 0,
      lastSeenAt: null,
    });
  }
}

async function handleServerReload(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  if (stringOption(options, "confirm", { required: true }) !== "ERASE") {
    throw new CliError("Confirm disk erasure with --confirm ERASE.", {
      exitCode: 2,
    });
  }
  if (!booleanOption(options, "power-off-first")) {
    throw new CliError(
      "Authorize the guarded shutdown with --power-off-first.",
      { exitCode: 2 },
    );
  }
  const acknowledgeRuntimeReset = booleanOption(
    options,
    "acknowledge-agent-runtime-reset",
  );
  const token = await requireReloadToken(store, serverId, options, context.env);
  const server = (await client.getServer(serverId, token)).data?.task;
  if (server?.agentRuntime && !acknowledgeRuntimeReset) {
    throw new CliError(
      "Agent Runtime is enabled. Reload permanently erases sandbox workspaces, revokes supervisor identity, and requires connection-profile refresh. Confirm with --acknowledge-agent-runtime-reset.",
      { exitCode: 2 },
    );
  }

  const body = {
    confirm: "ERASE",
    powerOffFirst: true,
  };
  if (acknowledgeRuntimeReset) body.acknowledgeAgentRuntimeReset = true;
  const hostname = stringOption(options, "hostname");
  const osName = stringOption(options, "os");
  const publicKeyFile = stringOption(options, "ssh-public-key-file");
  const generateSshKey = booleanOption(options, "generate-ssh-key");
  if (publicKeyFile && generateSshKey) {
    throw new CliError(
      "Use at most one of --generate-ssh-key or --ssh-public-key-file during reload.",
      { exitCode: 2 },
    );
  }
  if (hostname) body.hostname = hostname;
  if (osName) body.osName = osName;
  let replacementIdentity;
  if (generateSshKey) {
    const selected = await generatedIdentity(
      store,
      hostname || server.hostname,
      options,
      context,
    );
    replacementIdentity = selected.identity;
    body.sshPublicKey = selected.sshPublicKey;
    body.sshKeyLabel = replacementIdentity.keyName;
  } else if (publicKeyFile) {
    const selected = await existingIdentity(
      store,
      hostname || server.hostname,
      publicKeyFile,
      stringOption(options, "ssh-key-name"),
    );
    replacementIdentity = selected.identity;
    body.sshPublicKey = selected.sshPublicKey;
    body.sshKeyLabel = replacementIdentity.keyName;
  }

  const key =
    stringOption(options, "idempotency-key") || idempotencyKey("reload");
  let result = await client.reloadServer(serverId, body, token, key);
  const operationId = result.data?.operation?.id;
  if (!operationId) {
    throw new CliError("WarpMetal did not return a reload operation ID.");
  }
  await store.saveOperation(operationId, serverId, "reload", {
    pendingIdentityId: replacementIdentity?.identityId,
  });
  if (booleanOption(options, "wait")) {
    result = await pollOperation(
      client,
      operationId,
      token,
      integerOption(options, "timeout-seconds", 900),
    );
  }

  const operation = result.data?.operation;
  await applyReloadResult(
    store,
    serverId,
    operation,
    replacementIdentity?.identityId,
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    `Reload operation ${operationId}: ${operation?.state}.` +
      (operation?.state === "succeeded" &&
      operation.result?.reloadImpact?.ownerKnownHostsNeedRefresh
        ? operation.result?.reloadImpact?.agentRuntimeAffected
          ? " Agent Runtime setup is automatic. Wait for Agent Runtime to become ready, then refresh every sandbox connection profile. Verify the replacement host key before owner SSH."
          : " Verify the replacement host key before owner SSH; the successful reload recorded a new operation-bound trust epoch."
        : operation?.state === "succeeded"
          ? " WarpMetal did not report a host-key refresh; the existing managed pin remains required."
          : ""),
  );
  if (operation?.state === "manual_review") return 6;
  if (operation?.state === "failed") return 5;
  return operation?.state === "succeeded" ? 0 : 8;
}

async function handleOperationGet(client, store, options, context) {
  const operationId = stringOption(options, "operation", { required: true });
  const saved = await store.operation(operationId);
  const serverId = stringOption(options, "server") || saved?.serverId;
  if (!serverId) {
    throw new CliError(
      "--server is required when the operation is not present in local state.",
      {
        exitCode: 2,
      },
    );
  }
  const token =
    saved?.kind === "reload"
      ? await requireReloadToken(store, serverId, options, context.env)
      : await requireServerToken(store, serverId, options, context.env);
  const result = booleanOption(options, "wait")
    ? await pollOperation(
        client,
        operationId,
        token,
        integerOption(options, "timeout-seconds", 900),
      )
    : await client.getOperation(operationId, token);
  if (saved?.kind === "reload") {
    await applyReloadResult(
      store,
      serverId,
      result.data?.operation,
      saved.pendingIdentityId,
    );
  }
  emit(
    context.stdout,
    result.data,
    context.json,
    `${operationId}: ${result.data.operation.state}`,
  );
  return result.data.operation.state === "manual_review" ? 6 : 0;
}

async function handleRuntimeEnable(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey("runtime-enable");
  const result = await client.enableRuntime(serverId, token, key);
  await store.saveRuntime(serverId, result.data.runtime);
  emit(
    context.stdout,
    result.data,
    context.json,
    `Runtime ${serverId}: ${result.data.runtime.state}. Next: ${result.data.runtime.nextAction || "reconcile"}.`,
  );
  return result.data.runtime.state === "ready" ? 0 : 8;
}

async function handleRuntimeGet(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = booleanOption(options, "wait")
    ? await pollRuntime(
        client,
        serverId,
        token,
        integerOption(options, "timeout-seconds", 900),
      )
    : await client.getRuntime(serverId, token);
  await store.saveRuntime(serverId, result.data.runtime);
  emit(
    context.stdout,
    result.data,
    context.json,
    `Runtime ${serverId}: ${result.data.runtime.state} (${result.data.runtime.appliedRevision}/${result.data.runtime.desiredRevision}).`,
  );
  return result.data.runtime.state === "degraded" ? 5 : 0;
}

async function handleRuntimeInstall(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const identity = await resolveServerIdentity(
    store,
    serverId,
    stringOption(options, "identity"),
  );
  const sshUser = stringOption(options, "ssh-user", { required: true });
  if (stringOption(options, "confirm", { required: true }) !== "INSTALL") {
    throw new CliError(
      "Confirm supervisor installation with --confirm INSTALL.",
      { exitCode: 2 },
    );
  }
  const { token: issued } = await loginServer(
    client,
    store,
    serverId,
    identity,
  );
  const server = (await client.getServer(serverId, issued.accessToken)).data
    ?.task;
  const trustEpoch = await store.hostTrustEpoch(serverId);
  const hostKeyTrust = await establishHostTrust({
    stateDirectory: store.directory,
    serverId,
    trustEpoch,
    server,
    identityPath: identity,
    sshUser,
    reinspectServer: async () =>
      (await client.getServer(serverId, issued.accessToken)).data?.task,
    spawnImpl: context.spawnImpl,
  });
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey("runtime-bootstrap");
  const bootstrap = await client.bootstrapRuntime(
    serverId,
    issued.accessToken,
    key,
  );
  const safe = await installRuntime({
    client,
    serverId,
    token: issued.accessToken,
    identity,
    sshUser,
    knownHostsFile: hostKeyTrust.knownHostsFile,
    trustedPublicIp: hostKeyTrust.publicIp,
    bootstrap: bootstrap.data,
    fetchImpl: context.fetchImpl,
    spawnImpl: context.spawnImpl,
  });
  safe.hostKeyTrust = {
    state: hostKeyTrust.state,
    algorithm: hostKeyTrust.algorithm,
    fingerprint: hostKeyTrust.fingerprint,
    trustEpoch: hostKeyTrust.trustEpoch,
  };
  let runtimeResult;
  if (booleanOption(options, "wait")) {
    runtimeResult = await pollRuntime(
      client,
      serverId,
      issued.accessToken,
      integerOption(options, "timeout-seconds", 900),
    );
    safe.runtime = runtimeResult.data.runtime;
    await store.saveRuntime(serverId, runtimeResult.data.runtime);
  }
  emit(
    context.stdout,
    safe,
    context.json,
    `Installed Agent Runtime ${safe.supervisorVersion} on ${serverId}${safe.runtime ? `: ${safe.runtime.state}` : "."} SSH host key ${safe.hostKeyTrust.state === "trusted_first_use" ? "trusted on first use" : "matched"} (${safe.hostKeyTrust.fingerprint}).`,
  );
  return safe.runtime?.state === "degraded" ? 5 : 0;
}

async function resolveCreateSandboxes(options) {
  const file = stringOption(options, "file");
  const hasSingle = options.name !== undefined || options.size !== undefined;
  if (file && hasSingle) {
    throw new CliError("Use either --file or --name/--size, not both.", {
      exitCode: 2,
    });
  }
  if (file) {
    const intent = await readSandboxFile(file);
    if (!Array.isArray(intent)) {
      throw new CliError("Team and setup intents are supported only during order preparation; sandbox create accepts sandboxes only.", { exitCode: 2 });
    }
    return intent;
  }
  return sandboxFromOptions({
    name: stringOption(options, "name", { required: true }),
    size: stringOption(options, "size", { required: true }),
    lifetime: stringOption(options, "lifetime"),
    expiresInSeconds: integerOption(options, "expires-in-seconds", undefined),
  });
}

async function handleSandboxCreate(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxes = await resolveCreateSandboxes(options);
  requireTemporaryConfirmation(sandboxes, stringOption(options, "confirm"));
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey("sandbox-create");
  let result = await client.createSandboxes(serverId, sandboxes, token, key);
  await store.saveRuntime(serverId, result.data.runtime);
  await store.saveSandboxes(serverId, result.data.sandboxes);
  if (booleanOption(options, "wait")) {
    const timeout = integerOption(options, "timeout-seconds", 900);
    const settled = [];
    for (const sandbox of result.data.sandboxes) {
      const polled = await pollSandbox(
        client,
        serverId,
        sandbox.id,
        token,
        timeout,
      );
      settled.push(polled.data.sandbox);
    }
    result = { ...result, data: { ...result.data, sandboxes: settled } };
    await store.saveSandboxes(serverId, settled);
  }
  const pending = result.data.sandboxes.some(
    (sandbox) => !SANDBOX_TERMINAL_STATES.has(sandbox.observedState),
  );
  const failed = result.data.sandboxes.some(
    (sandbox) => sandbox.observedState === "failed",
  );
  emit(
    context.stdout,
    result.data,
    context.json,
    `Sandboxes accepted on ${serverId}: ${result.data.sandboxes.map((item) => `${item.name}=${item.observedState}`).join(", ")}`,
  );
  return failed ? 5 : pending ? 8 : 0;
}

async function handleSandboxList(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.listSandboxes(serverId, token);
  await store.saveRuntime(serverId, result.data.runtime);
  await store.saveSandboxes(serverId, result.data.sandboxes);
  emit(
    context.stdout,
    result.data,
    context.json,
    result.data.sandboxes
      .map((item) => {
        const hint = sandboxHarnessUpdateHint(serverId, item);
        return `${item.id} ${item.name} ${item.observedState}${hint ? `\n${hint}` : ""}`;
      })
      .join("\n"),
  );
  return 0;
}

async function handleSandboxGet(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = booleanOption(options, "wait")
    ? await pollSandbox(
        client,
        serverId,
        sandboxId,
        token,
        integerOption(options, "timeout-seconds", 900),
      )
    : await client.getSandbox(serverId, sandboxId, token);
  await store.saveSandboxes(serverId, [result.data.sandbox]);
  const hint = sandboxHarnessUpdateHint(serverId, result.data.sandbox);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${sandboxId}: ${result.data.sandbox.observedState}${hint ? `\n${hint}` : ""}`,
  );
  return result.data.sandbox.observedState === "failed" ? 5 : 0;
}

function validateImmutableImageReference(reference) {
  // Keep the canonical backend runtime.IMAGE_DIGEST full-match semantics.
  const match = IMMUTABLE_IMAGE_REFERENCE.exec(reference);
  if (match?.[0] !== reference) {
    throw new CliError(
      "--image-digest requires an immutable digest-pinned image reference ending in @sha256:<64 lowercase hex characters>.",
      { exitCode: 2 },
    );
  }
  return reference;
}

function sandboxUpdateOutput({
  updated,
  state,
  serverId,
  sandboxId,
  imageDigest,
  targetImageDigest,
  action,
  imageUpdate,
  receipt,
  transitions,
}) {
  return {
    updated,
    state,
    serverId,
    sandboxId,
    imageDigest: typeof imageDigest === "string" ? imageDigest : null,
    targetImageDigest:
      typeof targetImageDigest === "string" ? targetImageDigest : null,
    ...(action ? { action } : {}),
    ...(imageUpdate ? { imageUpdate } : {}),
    ...(receipt ? { sandbox: receipt } : {}),
    transitions: [...transitions],
  };
}

function sandboxUpdateHuman(output) {
  const { updated, state, sandboxId, imageDigest, targetImageDigest, transitions } =
    output;
  const progression = transitions.join(" -> ");
  if (state === "current" && !updated) {
    if (transitions.length > 1) {
      return `Sandbox ${sandboxId}: harness update ${progression}; image ${imageDigest}.`;
    }
    return `Sandbox ${sandboxId} is already on the current harness image (${imageDigest}).`;
  }
  if (state === "current") {
    return `Sandbox ${sandboxId}: harness update ${progression}; image ${imageDigest}.`;
  }
  if (updated) {
    return `Sandbox ${sandboxId}: harness update started (patch_image; ${progression}); target ${targetImageDigest}. Run again with --wait to confirm the image becomes current.`;
  }
  return `Sandbox ${sandboxId}: harness update in progress (${progression}); target ${targetImageDigest}.`;
}

async function handleSandboxUpdate(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const wait = booleanOption(options, "wait");
  const timeoutSeconds = integerOption(
    options,
    "timeout-seconds",
    SANDBOX_UPDATE_DEFAULT_TIMEOUT_SECONDS,
  );
  // The wait deadline includes the initial read and any patch request.
  const deadline = timeoutDeadline(timeoutSeconds);
  const token = await requireServerToken(store, serverId, options, context.env);
  let result = await client.getSandbox(serverId, sandboxId, token);
  let sandbox = result.data?.sandbox;
  if (!isPlainObjectRecord(sandbox)) {
    throw new CliError("WarpMetal returned an invalid sandbox response.", {
      exitCode: 3,
      code: "invalid_response",
    });
  }
  const transitions = [];
  const rawImageUpdate = sandbox.imageUpdate;
  if (rawImageUpdate === undefined || rawImageUpdate === null) {
    throw sandboxImageUnavailableError(
      sandboxId,
      SANDBOX_IMAGE_MISSING_GUIDANCE,
    );
  }
  if (!validateSandboxImageUpdate(rawImageUpdate)) {
    throw invalidSandboxImageUpdateError(
      "WarpMetal returned an invalid sandbox imageUpdate projection; no update was attempted.",
    );
  }
  let imageUpdate = rawImageUpdate;
  recordSandboxImageState(transitions, imageUpdate.state);
  if (
    imageUpdate.state === "current" &&
    sandboxImageConverged(sandbox, imageUpdate, imageUpdate.targetImageDigest)
  ) {
    const output = sandboxUpdateOutput({
      updated: false,
      state: imageUpdate.state,
      serverId,
      sandboxId,
      imageDigest: sandbox.imageDigest ?? imageUpdate.currentImageDigest,
      targetImageDigest: imageUpdate.targetImageDigest,
      imageUpdate,
      transitions,
    });
    await store.saveSandboxes(serverId, [sandbox]);
    emit(context.stdout, output, context.json, sandboxUpdateHuman(output));
    return 0;
  }
  if (imageUpdate.state === "current" && !wait) {
    throw invalidSandboxImageUpdateError(
      "WarpMetal returned an invalid sandbox imageUpdate projection: state current is inconsistent with the observed image and current digest; no update was attempted.",
    );
  }
  if (imageUpdate.state === "unsupported" || imageUpdate.state === "unknown") {
    throw sandboxImageUnavailableError(
      sandboxId,
      sandboxImageUpdateGuidance(imageUpdate),
    );
  }
  let targetImageDigest = imageUpdate.targetImageDigest;
  let updated = false;
  if (imageUpdate.state === "available") {
    if (wait) {
      ensureSandboxUpdateBeforeDeadline(
        serverId,
        sandboxId,
        deadline,
        imageUpdate.state,
      );
    }
    const key =
      stringOption(options, "idempotency-key") ||
      idempotencyKey("sandbox-patch_image");
    result = await client.sandboxAction(
      serverId,
      sandboxId,
      "patch_image",
      token,
      key,
      targetImageDigest,
    );
    const accepted = result.data?.sandbox;
    if (!isPlainObjectRecord(accepted)) {
      throw new CliError(
        "WarpMetal returned an invalid sandbox action response.",
        { exitCode: 3, code: "invalid_response" },
      );
    }
    if (!validateSandboxImageUpdate(accepted.imageUpdate)) {
      throw invalidSandboxImageUpdateError(
        "WarpMetal returned an invalid sandbox imageUpdate projection in the sandbox action response.",
      );
    }
    sandbox = accepted;
    imageUpdate = accepted.imageUpdate;
    updated = true;
    recordSandboxImageState(transitions, imageUpdate.state);
    if (imageUpdate.state === "unsupported" || imageUpdate.state === "unknown") {
      throw sandboxUpdateFailedError(
        sandboxId,
        sandboxImageUpdateGuidance(imageUpdate),
      );
    }
    if (imageUpdate.targetImageDigest !== targetImageDigest) {
      throw sandboxImageTargetChangedError(
        serverId,
        sandboxId,
        targetImageDigest,
        imageUpdate.targetImageDigest,
      );
    }
    if (
      imageUpdate.state === "current" &&
      !sandboxImageConverged(sandbox, imageUpdate, targetImageDigest) &&
      !wait
    ) {
      throw invalidSandboxImageUpdateError(
        "WarpMetal returned an invalid sandbox imageUpdate projection in the sandbox action response: state current is inconsistent with the observed image and current digest.",
      );
    }
  }
  if (
    wait &&
    !sandboxImageConverged(sandbox, imageUpdate, targetImageDigest)
  ) {
    ensureSandboxUpdateBeforeDeadline(
      serverId,
      sandboxId,
      deadline,
      imageUpdate.state,
    );
    const polled = await pollSandboxImageUpdate(
      client,
      serverId,
      sandboxId,
      token,
      deadline,
      targetImageDigest,
      transitions,
    );
    sandbox = polled.sandbox;
    imageUpdate = polled.imageUpdate;
  }
  const output = sandboxUpdateOutput({
    updated,
    state: imageUpdate.state,
    serverId,
    sandboxId,
    imageDigest: sandbox.imageDigest ?? imageUpdate.currentImageDigest,
    targetImageDigest: imageUpdate.targetImageDigest ?? targetImageDigest,
    action: updated ? "patch_image" : undefined,
    imageUpdate,
    receipt: updated ? sandbox : undefined,
    transitions,
  });
  await store.saveSandboxes(serverId, [sandbox]);
  emit(context.stdout, output, context.json, sandboxUpdateHuman(output));
  return 0;
}

async function handleSandboxAction(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const action = stringOption(options, "action", { required: true });
  if (
    ![
      "start",
      "stop",
      "restart",
      "make_persistent",
      "refresh_image",
      "patch_image",
    ].includes(action)
  ) {
    throw new CliError(
      "--action must be start, stop, restart, make_persistent, refresh_image, or patch_image.",
      {
        exitCode: 2,
      },
    );
  }
  if (stringOption(options, "confirm", { required: true }) !== action) {
    throw new CliError(`Confirm this operation with --confirm ${action}.`, {
      exitCode: 2,
    });
  }
  if (action !== "patch_image" && options["image-digest"] !== undefined) {
    throw new CliError("--image-digest is only supported with --action patch_image.", {
      exitCode: 2,
    });
  }
  const imageDigest =
    action === "patch_image"
      ? validateImmutableImageReference(
          stringOption(options, "image-digest", { required: true }),
        )
      : undefined;
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey(`sandbox-${action}`);
  let result = await client.sandboxAction(
    serverId,
    sandboxId,
    action,
    token,
    key,
    imageDigest,
  );
  if (booleanOption(options, "wait")) {
    const accepted = result.data.sandbox;
    const imageAction = action === "refresh_image" || action === "patch_image";
    if (imageAction && !accepted.desiredImageDigest) {
      throw new CliError(
        `WarpMetal accepted image ${action === "patch_image" ? "patch" : "refresh"} without an immutable desired image digest.`,
      );
    }
    const expectedImageDigest =
      action === "patch_image" ? imageDigest : accepted.desiredImageDigest;
    const expectedState =
      accepted.desiredState === "stopped" ? "stopped" : "running";
    result = await pollSandbox(
      client,
      serverId,
      sandboxId,
      token,
      integerOption(options, "timeout-seconds", 900),
      (sandbox) =>
        sandbox.observedState === expectedState &&
        Number(sandbox.observedGeneration) >= Number(accepted.generation) &&
        (!imageAction || sandbox.imageDigest === expectedImageDigest),
    );
  }
  await store.saveSandboxes(serverId, [result.data.sandbox]);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${sandboxId}: ${action} -> ${result.data.sandbox.observedState}`,
  );
  return SANDBOX_TERMINAL_STATES.has(result.data.sandbox.observedState) ? 0 : 8;
}

async function handleSandboxDelete(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  if (stringOption(options, "confirm", { required: true }) !== "DELETE") {
    throw new CliError(
      "Sandbox deletion permanently removes the workspace. Use --confirm DELETE.",
      {
        exitCode: 2,
      },
    );
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") ||
    idempotencyKey("sandbox-delete");
  let result = await client.deleteSandbox(serverId, sandboxId, token, key);
  if (booleanOption(options, "wait")) {
    result = await pollSandbox(
      client,
      serverId,
      sandboxId,
      token,
      integerOption(options, "timeout-seconds", 900),
      (sandbox) => sandbox.observedState === "deleted",
    );
  }
  await store.saveSandboxes(serverId, [result.data.sandbox]);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${sandboxId}: deletion ${result.data.sandbox.observedState}`,
  );
  return result.data.sandbox.observedState === "deleted" ? 0 : 8;
}

const SESSION_EXPORT_MAX_BYTES = 16 * 1024;
const SESSION_FILENAME_PATTERN = /^[0-9a-f]{64}\.json$/;

function publicSessionExportResult(value) {
  if (
    !value ||
    value.accepted !== true ||
    typeof value.serverId !== "string" ||
    typeof value.sandboxId !== "string" ||
    typeof value.replaced !== "boolean"
  ) {
    throw new CliError(
      "The account gateway returned an invalid session export response.",
      { exitCode: 3, code: "invalid_response" },
    );
  }
  return {
    accepted: value.accepted,
    serverId: value.serverId,
    sandboxId: value.sandboxId,
    replaced: value.replaced,
  };
}

async function handleSandboxSessionExport(options, context, stateDirectory) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const account = accountSessionContext(
    accountOptions(options, context, stateDirectory),
  );
  const session = await account.store.read();
  if (!session) {
    throw new CliError(
      "Not signed in. Run warpmetal login, then export the sandbox session again.",
      { exitCode: 4, code: "login_required" },
    );
  }
  const filename = basename(account.store.path);
  if (!SESSION_FILENAME_PATTERN.test(filename)) {
    throw new CliError(
      "The saved WarpMetal account session could not be exported.",
      { exitCode: 3, code: "invalid_session" },
    );
  }
  const content = JSON.stringify(session);
  if (Buffer.byteLength(content, "utf8") > SESSION_EXPORT_MAX_BYTES) {
    throw new CliError(
      "The saved WarpMetal account session is too large to export (max 16 KiB). Run warpmetal logout, then login again.",
      { exitCode: 3, code: "invalid_session" },
    );
  }
  if (/[\r\0]/.test(content)) {
    throw new CliError(
      "The saved WarpMetal account session could not be exported.",
      { exitCode: 3, code: "invalid_session" },
    );
  }
  const result = await new AccountGatewayClient({
    accountOrigin: account.accountOrigin,
    accessToken: session.accessToken,
    scopes: session.scopes,
    fetchImpl: context.fetchImpl,
  }).exportAgentBoxSession({ serverId, sandboxId, filename, content });
  const output = publicSessionExportResult(result);
  emit(context.stdout, output, context.json, JSON.stringify(output));
  return 0;
}

async function handleAccessKeygen(options, context) {
  if (stringOption(options, "confirm", { required: true }) !== "GENERATE") {
    throw new CliError("Confirm SSH key generation with --confirm GENERATE.", {
      exitCode: 2,
    });
  }
  const result = await generateSandboxKey(
    stringOption(options, "output", { required: true }),
    {
      spawn: context.spawnSyncImpl,
    },
  );
  emit(
    context.stdout,
    result,
    context.json,
    `Generated ${result.keyType} sandbox key at ${result.privateKeyPath}; fingerprint ${result.sshFingerprint}.`,
  );
  return 0;
}

async function handleAccessGrant(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const name = stringOption(options, "name", { required: true });
  const publicKey = await readSshPublicKey(
    stringOption(options, "ssh-public-key-file", { required: true }),
  );
  const connectionFile = stringOption(options, "connection-file");
  const wait = booleanOption(options, "wait");
  if (connectionFile && !wait) {
    throw new CliError(
      "--connection-file requires --wait for applied keys and pinned host keys.",
      {
        exitCode: 2,
      },
    );
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") || idempotencyKey("access-grant");
  let result = await client.createAccessGrant(
    serverId,
    sandboxId,
    { name, sshPublicKey: publicKey },
    token,
    key,
  );
  const grantId = result.data?.accessGrant?.id;
  if (wait) {
    result = await pollGrant(
      client,
      serverId,
      sandboxId,
      grantId,
      token,
      integerOption(options, "timeout-seconds", 900),
      (accessGrant) => accessGrant.observedState === "applied",
    );
  }
  let writtenConnectionFile;
  if (connectionFile) {
    if (result.data.accessGrant.observedState !== "applied") {
      throw new CliError("The access grant did not become applied.", {
        exitCode: 8,
      });
    }
    const profile = connectionProfile(
      serverId,
      sandboxId,
      grantId,
      result.data.connection,
    );
    writtenConnectionFile = await writeConnectionProfile(
      connectionFile,
      profile,
    );
  }
  await store.saveAccessGrant(
    serverId,
    result.data.accessGrant,
    writtenConnectionFile,
  );
  const safe = {
    accessGrant: result.data.accessGrant,
    connection: writtenConnectionFile
      ? { available: true, profileWritten: true, printed: false }
      : result.data.connection,
    connectionFile: writtenConnectionFile,
  };
  emit(
    context.stdout,
    safe,
    context.json,
    `Access grant ${grantId}: ${result.data.accessGrant.observedState}${writtenConnectionFile ? `; profile saved to ${writtenConnectionFile}` : ""}.`,
  );
  return result.data.accessGrant.observedState === "applied" ? 0 : 8;
}

async function handleAccessList(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = await client.listAccessGrants(serverId, sandboxId, token);
  for (const item of result.data.accessGrants) {
    await store.saveAccessGrant(serverId, item.accessGrant);
  }
  emit(
    context.stdout,
    result.data,
    context.json,
    result.data.accessGrants
      .map(
        (item) =>
          `${item.accessGrant.id} ${item.accessGrant.name} ${item.accessGrant.observedState}`,
      )
      .join("\n"),
  );
  return 0;
}

async function handleAccessGet(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const grantId = stringOption(options, "grant", { required: true });
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = booleanOption(options, "wait")
    ? await pollGrant(
        client,
        serverId,
        sandboxId,
        grantId,
        token,
        integerOption(options, "timeout-seconds", 900),
      )
    : await client.getAccessGrant(serverId, sandboxId, grantId, token);
  await store.saveAccessGrant(serverId, result.data.accessGrant);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${grantId}: ${result.data.accessGrant.observedState}`,
  );
  return result.data.accessGrant.observedState === "failed" ? 5 : 0;
}

async function handleAccessRefresh(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const grantId = stringOption(options, "grant", { required: true });
  const profilePath = stringOption(options, "connection-file", {
    required: true,
  });
  if (stringOption(options, "confirm", { required: true }) !== "REFRESH") {
    throw new CliError(
      "Confirm replacement of the pinned connection profile with --confirm REFRESH.",
      { exitCode: 2 },
    );
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  const result = booleanOption(options, "wait")
    ? await pollGrant(
        client,
        serverId,
        sandboxId,
        grantId,
        token,
        integerOption(options, "timeout-seconds", 900),
        (accessGrant) => accessGrant.observedState === "applied",
      )
    : await client.getAccessGrant(serverId, sandboxId, grantId, token);
  if (result.data?.accessGrant?.observedState !== "applied") {
    emit(
      context.stdout,
      { accessGrant: result.data?.accessGrant, connectionFile: null },
      context.json,
      `Access grant ${grantId} is not applied; no profile was changed.`,
    );
    return result.data?.accessGrant?.observedState === "failed" ? 5 : 8;
  }
  const profile = connectionProfile(
    serverId,
    sandboxId,
    grantId,
    result.data.connection,
  );
  const writtenConnectionFile = await writeConnectionProfile(
    profilePath,
    profile,
  );
  await store.saveAccessGrant(
    serverId,
    result.data.accessGrant,
    writtenConnectionFile,
  );
  const safe = {
    accessGrant: result.data.accessGrant,
    connection: { available: true, profileWritten: true, printed: false },
    connectionFile: writtenConnectionFile,
  };
  emit(
    context.stdout,
    safe,
    context.json,
    `Refreshed pinned connection profile for ${grantId} at ${writtenConnectionFile}.`,
  );
  return 0;
}

async function handleAccessRevoke(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const grantId = stringOption(options, "grant", { required: true });
  if (stringOption(options, "confirm", { required: true }) !== "REVOKE") {
    throw new CliError("Confirm access revocation with --confirm REVOKE.", {
      exitCode: 2,
    });
  }
  const token = await requireServerToken(store, serverId, options, context.env);
  const key =
    stringOption(options, "idempotency-key") || idempotencyKey("access-revoke");
  let result = await client.revokeAccessGrant(
    serverId,
    sandboxId,
    grantId,
    token,
    key,
  );
  if (booleanOption(options, "wait")) {
    result = await pollGrant(
      client,
      serverId,
      sandboxId,
      grantId,
      token,
      integerOption(options, "timeout-seconds", 900),
      (accessGrant) => accessGrant.observedState === "revoked",
    );
  }
  await store.saveAccessGrant(serverId, result.data.accessGrant);
  emit(
    context.stdout,
    result.data,
    context.json,
    `${grantId}: revocation ${result.data.accessGrant.observedState}`,
  );
  return result.data.accessGrant.observedState === "revoked" ? 0 : 8;
}

async function handleSandboxConnect(options, passthrough, context) {
  if (context.json) {
    throw new CliError(
      "sandbox connect is a direct SSH transport and does not use --json.",
      {
        exitCode: 2,
      },
    );
  }
  return connectSandbox(
    stringOption(options, "connection-file", { required: true }),
    stringOption(options, "identity", { required: true }),
    passthrough,
    { spawn: context.spawnSyncImpl },
  );
}

async function handleAccessInstallSsh(options, context) {
  const result = await installSshAlias({
    alias: stringOption(options, "alias", { required: true }),
    connectionFile: stringOption(options, "connection-file", { required: true }),
    identity: stringOption(options, "identity", { required: true }),
    homeDirectory: context.env.HOME || context.env.USERPROFILE || homedir(),
    confirm: stringOption(options, "confirm"),
  });
  emit(
    context.stdout,
    result,
    context.json,
    `SSH alias ${result.alias}: ${result.operation}.`,
  );
  return 0;
}

async function handleAccessRemoveSsh(options, context) {
  const result = await removeSshAlias({
    alias: stringOption(options, "alias", { required: true }),
    homeDirectory: context.env.HOME || context.env.USERPROFILE || homedir(),
    confirm: stringOption(options, "confirm", { required: true }),
  });
  emit(
    context.stdout,
    result,
    context.json,
    `SSH alias ${result.alias}: ${result.operation}.`,
  );
  return 0;
}

async function handleToolsList(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireStoredOwnerToken(store, serverId);
  const result = await client.listAgentToolProfiles(token);
  const output = publicAgentToolProfiles(result.data);
  emit(
    context.stdout,
    output,
    context.json,
    output.profiles
      .map((profile) => `${profile.id} revision ${profile.revision}`)
      .join("\n"),
  );
  return 0;
}

async function handleToolsInstall(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const sandboxId = stringOption(options, "sandbox", { required: true });
  const profileId = stringOption(options, "profile", { required: true });
  const token = await requireStoredOwnerToken(store, serverId);
  const key =
    stringOption(options, "idempotency-key") || idempotencyKey("tools-install");
  let result = await client.installAgentToolProfile(
    serverId,
    sandboxId,
    profileId,
    token,
    key,
  );
  const wait = booleanOption(options, "wait");
  if (wait) {
    result = await pollToolSetup(
      client,
      serverId,
      token,
      integerOption(options, "timeout-seconds", 900),
      result.data?.setupOperation?.id,
    );
  }
  const output = publicToolSetupData(result.data);
  const operation = output.setupOperation;
  emit(
    context.stdout,
    output,
    context.json,
    `Tool setup ${operation?.id || "requested"}: ${operation?.state || "pending"}.`,
  );
  if (["failed", "cancelled"].includes(operation?.state)) return 5;
  if (!wait) return 0;
  return operation?.state === "ready" ? 0 : 5;
}

async function handleToolsStatus(client, store, options, context) {
  const serverId = stringOption(options, "server", { required: true });
  const token = await requireStoredOwnerToken(store, serverId);
  const result = booleanOption(options, "wait")
    ? await pollToolSetup(
        client,
        serverId,
        token,
        integerOption(options, "timeout-seconds", 900),
      )
    : await client.getAgentSetup(serverId, token);
  const output = publicToolSetupData(result.data);
  emit(
    context.stdout,
    output,
    context.json,
    output.setupOperations
      .map((operation) => `${operation.id}: ${operation.state}`)
      .join("\n"),
  );
  return toolSetupOutcome({ ...result, data: output });
}

async function dispatch(positionals, options, passthrough, context) {
  const command = positionals.join(" ");
  if (passthrough.length > 0 && command !== "sandbox connect") {
    throw new CliError(
      "Tokens after -- are supported only by sandbox connect.",
      { exitCode: 2 },
    );
  }
  if (!command || command === "help" || booleanOption(options, "help")) {
    writeLine(context.stdout, HELP.trimEnd());
    return 0;
  }
  if (command === "version") {
    rejectUnknownOptions(options, ["json"]);
    if (context.json) emit(context.stdout, { version: VERSION }, true, VERSION);
    else writeLine(context.stdout, VERSION);
    return 0;
  }
  if (command === "agent install") {
    rejectUnknownOptions(options, [
      ...COMMON_OPTIONS,
      "target",
      "scope",
      "force",
    ]);
    const target = stringOption(options, "target", { required: true });
    const scope = stringOption(options, "scope") || "user";
    const installed = await installSkill(target, {
      scope,
      force: booleanOption(options, "force"),
      cwd: context.cwd,
      env: context.env,
    });
    emit(
      context.stdout,
      { installed },
      context.json,
      installed
        .map(
          (entry) =>
            `Installed WarpMetal skill for ${entry.target}: ${entry.path}`,
        )
        .join("\n"),
    );
    return 0;
  }
  if (command === "sandbox access install-ssh") {
    rejectUnknownOptions(options, [
      "json",
      "help",
      "connection-file",
      "identity",
      "alias",
      "confirm",
    ]);
    return handleAccessInstallSsh(options, context);
  }
  if (command === "sandbox access remove-ssh") {
    rejectUnknownOptions(options, ["json", "help", "alias", "confirm"]);
    return handleAccessRemoveSsh(options, context);
  }

  const stateDir =
    stringOption(options, "state-dir") ||
    resolveStateDirectory({ env: context.env });
  if (command === "login") {
    rejectUnknownOptions(options, [
      "base-url",
      "json",
      "help",
      "state-dir",
      "identity-url",
      "account-url",
      "browser",
      "read-only",
    ]);
    return handleAccountLogin(options, context, stateDir);
  }
  if (command === "auth status") {
    rejectUnknownOptions(options, [
      "base-url",
      "json",
      "help",
      "state-dir",
      "identity-url",
      "account-url",
    ]);
    return handleAccountStatus(options, context, stateDir);
  }
  if (command === "logout") {
    rejectUnknownOptions(options, [
      "base-url",
      "json",
      "help",
      "state-dir",
      "identity-url",
      "account-url",
    ]);
    return handleAccountLogout(options, context, stateDir);
  }

  const baseUrl = stringOption(options, "base-url");
  const client = new WarpMetalClient({
    baseUrl: baseUrl || context.env.WARPMETAL_API_URL,
    fetchImpl: context.fetchImpl,
  });
  const store = new StateStore(stateDir);

  if (positionals[0] === "work" || positionals[0] === "insights") {
    const scopedClient = managementClient({
      baseUrl: baseUrl || context.env.WARPMETAL_API_URL,
      fetchImpl: context.fetchImpl,
    });
    const services = {
      client: scopedClient, store, context, requireServerToken, emit,
      readInput: readManagementInput,
      runMutation: managementMutations(stateDir, scopedClient.baseUrl),
      openSessionHandoff: async (...args) => (await import("./session-handoff.js")).openSessionHandoff(...args),
    };
    if (positionals[0] === "work") {
      return (await import("./agent-work.js")).handleWork(positionals, options, services);
    }
    return (await import("./agent-insights.js")).handleInsights(positionals, options, services);
  }

  switch (command) {
    case "health":
      rejectUnknownOptions(options, COMMON_OPTIONS);
      return handleHealth(client, context);
    case "catalog":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "plan"]);
      return handleCatalog(client, options, context);
    case "account orders":
    case "account devices":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "identity-url", "account-url", command === "account orders" ? "task" : "server"]);
      return handleAccountInventory(command === "account orders" ? "orders" : "devices", options, context, stateDir);
    case "models":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "provider", "auth-mode"]);
      return handleModels(client, options, context);
    case "order prepare":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "account",
        "identity-url",
        "account-url",
        "without-agent-boxes",
        "without-team",
        "plan",
        "hostname",
        "os",
        "ssh-public-key-file",
        "generate-ssh-key",
        "ssh-key-name",
        "email",
        "runtime-file",
        "confirm",
        "idempotency-key",
      ]);
      return handlePrepareOrder(client, store, options, context);
    case "order status":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "task",
        "token-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleTaskStatus(client, store, options, context);
    case "checkout challenge":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "task",
        "token-file",
        "request-envelope-out",
      ]);
      return handleCheckoutChallenge(client, store, options, context);
    case "checkout submit":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "task",
        "token-file",
        "payment-artifact",
        "payment-signature-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleCheckoutSubmit(client, store, options, context);
    case "identity generate":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "hostname",
        "ssh-key-name",
      ]);
      return handleIdentityGenerate(store, options, context);
    case "identity list":
      rejectUnknownOptions(options, COMMON_OPTIONS);
      return handleIdentityList(store, context);
    case "server identity":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "server"]);
      return handleServerIdentity(store, options, context);
    case "server identity attach":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "identity",
        "ssh-key-name",
        "token-file",
      ]);
      return handleServerIdentityAttach(client, store, options, context);
    case "renewal configure":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "wallet",
        "renew-before-days",
        "maximum-payment-atomic",
        "maximum-renewals",
        "renew-through",
        "maximum-total-spend-atomic",
        "allowed-network",
        "allowed-asset",
        "refill-target-atomic",
        "email",
        "without-email-notifications",
        "disabled",
        "idempotency-key",
      ]);
      return handleRenewalConfigure(client, store, options, context);
    case "renewal status":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
      ]);
      return handleRenewalStatus(client, store, options, context);
    case "renewal due":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "all",
        "token-file",
      ]);
      return handleRenewalDue(client, store, options, context);
    case "renewal prepare":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "request-envelope-out",
      ]);
      return handleRenewalPrepare(client, store, options, context);
    case "renewal submit":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "payment-artifact",
        "wait",
        "timeout-seconds",
      ]);
      return handleRenewalSubmit(client, store, options, context);
    case "renewal run":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "all-due",
        "token-file",
        "request-envelope-out",
      ]);
      return handleRenewalRun(client, store, options, context);
    case "notifications add":
    case "notifications configure":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "email",
        "events",
        "idempotency-key",
      ]);
      return handleNotificationsAdd(client, store, options, context);
    case "notifications list":
    case "notifications status":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
      ]);
      return handleNotificationsList(client, store, options, context);
    case "notifications remove":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "recipient",
        "idempotency-key",
      ]);
      return handleNotificationsRemove(client, store, options, context);
    case "notifications events":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "events",
        "idempotency-key",
      ]);
      return handleNotificationsEvents(client, store, options, context);
    case "notifications disable":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "idempotency-key",
      ]);
      return handleNotificationsDisable(client, store, options, context);
    case "server login":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "server", "identity"]);
      return handleServerLogin(client, store, options, context);
    case "server get":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
      ]);
      return handleServerGet(client, store, options, context);
    case "server power":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "action",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleServerPower(client, store, options, context);
    case "server reload":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "confirm",
        "power-off-first",
        "acknowledge-agent-runtime-reset",
        "hostname",
        "os",
        "ssh-public-key-file",
        "generate-ssh-key",
        "ssh-key-name",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleServerReload(client, store, options, context);
    case "operation get":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "operation",
        "server",
        "token-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleOperationGet(client, store, options, context);
    case "runtime enable":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "idempotency-key",
      ]);
      return handleRuntimeEnable(client, store, options, context);
    case "runtime get":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleRuntimeGet(client, store, options, context);
    case "runtime install":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "identity",
        "ssh-user",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleRuntimeInstall(client, store, options, context);
    case "sandbox create":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
        "name",
        "size",
        "lifetime",
        "expires-in-seconds",
        "file",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleSandboxCreate(client, store, options, context);
    case "sandbox list":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "token-file",
      ]);
      return handleSandboxList(client, store, options, context);
    case "sandbox get":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleSandboxGet(client, store, options, context);
    case "sandbox action":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
        "action",
        "image-digest",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleSandboxAction(client, store, options, context);
    case "sandbox update":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleSandboxUpdate(client, store, options, context);
    case "sandbox delete":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleSandboxDelete(client, store, options, context);
    case "sandbox session-export":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "identity-url",
        "account-url",
        "server",
        "sandbox",
      ]);
      return handleSandboxSessionExport(options, context, stateDir);
    case "sandbox access keygen":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "output", "confirm"]);
      return handleAccessKeygen(options, context);
    case "sandbox access grant":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
        "name",
        "ssh-public-key-file",
        "connection-file",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleAccessGrant(client, store, options, context);
    case "sandbox access list":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "token-file",
      ]);
      return handleAccessList(client, store, options, context);
    case "sandbox access get":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "grant",
        "token-file",
        "wait",
        "timeout-seconds",
      ]);
      return handleAccessGet(client, store, options, context);
    case "sandbox access refresh":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "grant",
        "token-file",
        "connection-file",
        "confirm",
        "wait",
        "timeout-seconds",
      ]);
      return handleAccessRefresh(client, store, options, context);
    case "sandbox access revoke":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "grant",
        "token-file",
        "confirm",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleAccessRevoke(client, store, options, context);
    case "sandbox connect":
      rejectUnknownOptions(options, ["connection-file", "identity", "help"]);
      return handleSandboxConnect(options, passthrough, context);
    case "tools list":
      rejectUnknownOptions(options, [...COMMON_OPTIONS, "server"]);
      return handleToolsList(client, store, options, context);
    case "tools install":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "sandbox",
        "profile",
        "idempotency-key",
        "wait",
        "timeout-seconds",
      ]);
      return handleToolsInstall(client, store, options, context);
    case "tools status":
      rejectUnknownOptions(options, [
        ...COMMON_OPTIONS,
        "server",
        "wait",
        "timeout-seconds",
      ]);
      return handleToolsStatus(client, store, options, context);
    case "state list": {
      rejectUnknownOptions(options, COMMON_OPTIONS);
      const summary = await store.summary();
      emit(
        context.stdout,
        summary,
        context.json,
        `State: ${summary.stateFile}\nOrders: ${summary.orders.length}\nServers: ${summary.servers.length}\nSSH identities: ${summary.identities.length}\nRenewal policies: ${summary.renewals.length}\nOperations: ${summary.operations.length}\nRuntimes: ${summary.runtimes.length}\nSandboxes: ${summary.sandboxes.length}\nAccess grants: ${summary.accessGrants.length}`,
      );
      return 0;
    }
    default:
      throw new CliError(`Unknown command: ${command}`, { exitCode: 2 });
  }
}

export async function main(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    cwd = process.cwd(),
    fetchImpl = globalThis.fetch,
    spawnImpl = undefined,
    spawnSyncImpl = undefined,
  } = {},
) {
  if (argv.length === 1 && argv[0] === "--version") {
    writeLine(stdout, VERSION);
    return 0;
  }
  const separator = argv.indexOf("--");
  const controlArguments = separator === -1 ? argv : argv.slice(0, separator);
  const json = controlArguments.includes("--json");
  try {
    const { positionals, options, passthrough } = parseArguments(argv);
    return await dispatch(positionals, options, passthrough, {
      stdout,
      stderr,
      env,
      cwd,
      fetchImpl,
      spawnImpl,
      spawnSyncImpl,
      json,
    });
  } catch (error) {
    const message = toErrorMessage(error);
    if (json) {
      writeLine(
        stderr,
        JSON.stringify({
          error: {
            type: error?.name || "Error",
            code: error?.code,
            message,
            retryAfterSeconds: error?.retryAfter
              ? Number(error.retryAfter)
              : undefined,
          },
        }),
      );
    } else {
      writeLine(stderr, `Error: ${message}`);
    }
    return error instanceof CliError ? error.exitCode : 1;
  }
}

export { HELP, VERSION };
