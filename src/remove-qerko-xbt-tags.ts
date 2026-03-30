import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Command } from "commander";
import { parse as parseCsv } from "csv-parse/sync";
import {
  configure,
  getFeature,
  uploadChangeset,
  type OsmChange,
  type OsmNode,
  type Tags,
} from "osm-api";

type CliOptions = {
  idsFilePath: string;
  dryRun: boolean;
  apiBase: string;
  changesetComment: string;
  changesetCreatedBy: string;
  stopOnError: boolean;
};

type RemovalReason = "rule1" | "rule2" | "rule1+rule2";

type RuleEvaluation = {
  matchedRule1: boolean;
  matchedRule2: boolean;
  ruleMatched: boolean;
  hasCurrencyXbt: boolean;
  reason: RemovalReason | null;
};

type NodeInput = {
  nodeId: string;
  isCooperating: boolean;
};

const RULE_1_DESCRIPTION = "3rd party app Qerko required for bitcoin payment";
const RULE_2_COMPANION_URL = "https://www.qerko.com";
const TAGS_TO_REMOVE = [
  "payment:lightning:companion_app_url",
  "payment:lightning:requires_companion_app",
  "payment:lightning_contactless",
  "payment:lightning",
  "currency:XBT",
] as const;
const DEFAULT_OAUTH_SCOPE = "write_api";
const DEFAULT_OAUTH_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";

function normalizeApiBase(input: string): string {
  const normalized = input.trim().replace(/\/+$/, "");
  return normalized.replace(/\/api\/0\.6$/, "");
}

function getDefaultOAuthBaseUrl(apiBase: string): string {
  const apiOrigin = new URL(apiBase).origin;
  if (apiOrigin === "https://api.openstreetmap.org") {
    return "https://www.openstreetmap.org";
  }
  return apiOrigin;
}

function getAuthorizationCode(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "";
  }

  try {
    const parsed = new URL(trimmed);
    const code = parsed.searchParams.get("code");
    if (code) {
      return code;
    }
  } catch {
    // The user probably pasted a plain code, not a URL.
  }

  return trimmed;
}

async function ask(prompt: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

async function getAccessToken(apiBase: string): Promise<string> {
  const envToken = process.env.OSM_ACCESS_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }

  const clientId = process.env.OSM_OAUTH_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error(
      "Missing OSM_ACCESS_TOKEN. Set OSM_ACCESS_TOKEN or configure OAuth with OSM_OAUTH_CLIENT_ID.",
    );
  }

  const clientSecret = process.env.OSM_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = process.env.OSM_OAUTH_REDIRECT_URI?.trim() || DEFAULT_OAUTH_REDIRECT_URI;
  const scope = process.env.OSM_OAUTH_SCOPE?.trim() || DEFAULT_OAUTH_SCOPE;
  const oauthBaseUrl = process.env.OSM_OAUTH_BASE_URL?.trim() || getDefaultOAuthBaseUrl(apiBase);

  const authorizeUrl = new URL("/oauth2/authorize", oauthBaseUrl);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", scope);

  console.log("OSM_ACCESS_TOKEN is not set. Starting interactive OAuth2 flow.");
  console.log("");
  console.log("1) Open this URL in your browser and authorize the app:");
  console.log(authorizeUrl.toString());
  console.log("");
  console.log("2) Paste the authorization code (or full callback URL) below.");

  const codeInput = await ask("Authorization code: ");
  const code = getAuthorizationCode(codeInput);
  if (!code) {
    throw new Error("Authorization code is empty.");
  }

  const tokenUrl = new URL("/oauth2/token", oauthBaseUrl);
  const payload = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
  });
  if (clientSecret) {
    payload.set("client_secret", clientSecret);
  }

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: payload.toString(),
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(
      `OAuth token request failed (${response.status} ${response.statusText}): ${details}`,
    );
  }

  const tokenResponse = (await response.json()) as { access_token?: string };
  const accessToken = tokenResponse.access_token?.trim();
  if (!accessToken) {
    throw new Error("OAuth token response does not contain access_token.");
  }

  console.log("OAuth token acquired.");
  console.log("Tip: export OSM_ACCESS_TOKEN to skip OAuth login next time.");
  return accessToken;
}

async function loadNodeInputs(path: string): Promise<NodeInput[]> {
  const content = await readFile(path, "utf8");
  const rows = parseCsv(content, {
    trim: true,
    skip_empty_lines: true,
    comment: "#",
  }) as string[][];
  const nodeInputs = new Map<string, NodeInput>();

  for (const [index, row] of rows.entries()) {
    const rowNumber = index + 1;
    if (!Array.isArray(row) || row.length !== 2) {
      throw new Error(
        `Invalid CSV row ${rowNumber} in file '${path}': expected 2 columns (node_id,cooperating).`,
      );
    }

    const [rawNodeId, rawCooperating] = row;
    if (!/^\d+$/.test(rawNodeId)) {
      throw new Error(`Invalid node ID on row ${rowNumber} in file '${path}': '${rawNodeId}'`);
    }

    if (rawCooperating !== "0" && rawCooperating !== "1") {
      throw new Error(
        `Invalid cooperation flag on row ${rowNumber} in file '${path}': '${rawCooperating}' (expected 0 or 1).`,
      );
    }

    nodeInputs.set(rawNodeId, {
      nodeId: rawNodeId,
      isCooperating: rawCooperating === "1",
    });
  }

  const list = [...nodeInputs.values()];
  if (list.length === 0) {
    throw new Error(`File '${path}' does not contain any node IDs.`);
  }

  return list;
}

function evaluateRules(tags: Record<string, string>): RuleEvaluation {
  const matchedRule1 = tags.description === RULE_1_DESCRIPTION;
  const matchedRule2 =
    tags["payment:lightning:companion_app_url"] === RULE_2_COMPANION_URL &&
    tags["payment:lightning:requires_companion_app"] === "yes";
  const ruleMatched = matchedRule1 || matchedRule2;
  const hasCurrencyXbt = tags["currency:XBT"] === "yes";
  const reason: RemovalReason | null =
    ruleMatched && hasCurrencyXbt
      ? matchedRule1 && matchedRule2
        ? "rule1+rule2"
        : matchedRule1
          ? "rule1"
          : "rule2"
      : null;

  return {
    matchedRule1,
    matchedRule2,
    ruleMatched,
    hasCurrencyXbt,
    reason,
  };
}

async function main(): Promise<void> {
  const program = new Command()
    .name("qerko-osm-migration")
    .description("Remove currency:XBT from OSM nodes based on Qerko rules")
    .requiredOption("--ids <file>", "Path to CSV file with columns: node_id,cooperating(0|1)")
    .option("--dry-run", "Print changes only, do not send updates to OSM API", false)
    .option(
      "--api-base <url>",
      "OSM API base URL (for example https://api.openstreetmap.org or .../api/0.6/)",
      "https://api.openstreetmap.org",
    )
    .option(
      "--changeset-comment <text>",
      "Changeset comment",
      "Remove currency:XBT for Qerko-based lightning payment tags",
    )
    .option(
      "--changeset-created-by <text>",
      "Value for changeset created_by tag",
      "qerko-osm-migration-script",
    )
    .option("--stop-on-error", "Stop immediately on the first error", false)
    .addHelpText(
      "after",
      `

Env:
  OSM_ACCESS_TOKEN            OAuth2 access token with write scope for OSM API (optional)
  OSM_USER_AGENT              User-Agent header (recommended)
  OSM_OAUTH_CLIENT_ID         OAuth2 client ID (used when OSM_ACCESS_TOKEN is missing)
  OSM_OAUTH_CLIENT_SECRET     OAuth2 client secret (optional for public/PKCE apps)
  OSM_OAUTH_REDIRECT_URI      OAuth2 redirect URI (default: urn:ietf:wg:oauth:2.0:oob)
  OSM_OAUTH_SCOPE             OAuth2 scope (default: write_api)
  OSM_OAUTH_BASE_URL          OAuth base URL (default derived from --api-base)
`,
    );

  program.parse(process.argv.slice(2), { from: "user" });

  const parsed = program.opts() as {
    ids: string;
    dryRun: boolean;
    apiBase: string;
    changesetComment: string;
    changesetCreatedBy: string;
    stopOnError: boolean;
  };

  const options: CliOptions = {
    idsFilePath: parsed.ids,
    dryRun: parsed.dryRun,
    apiBase: normalizeApiBase(parsed.apiBase),
    changesetComment: parsed.changesetComment,
    changesetCreatedBy: parsed.changesetCreatedBy,
    stopOnError: parsed.stopOnError,
  };

  const accessToken = await getAccessToken(options.apiBase);
  const userAgent = process.env.OSM_USER_AGENT?.trim() || "qerko-osm-migration/1.0";

  configure({
    apiUrl: options.apiBase,
    authHeader: `Bearer ${accessToken}`,
    userAgent,
  });

  const nodeInputs = await loadNodeInputs(options.idsFilePath);
  const queuedUpdates: OsmNode[] = [];

  let modified = 0;
  let skipped = 0;
  let failed = 0;

  for (const { nodeId, isCooperating } of nodeInputs) {
    try {
      const [node] = await getFeature("node", Number(nodeId));
      if (!node) {
        throw new Error(`Node ${nodeId} was not found.`);
      }

      const currentTags = Object.fromEntries(
        Object.entries(node.tags ?? {}).filter(([, value]) => typeof value === "string"),
      ) as Record<string, string>;
      const evalResult = evaluateRules(currentTags);

      if (!evalResult.reason) {
        skipped += 1;
        console.log(
          `[${nodeId}] skip (ruleMatched=${evalResult.ruleMatched}, currency:XBT=${evalResult.hasCurrencyXbt})`,
        );
        continue;
      }

      if (options.dryRun) {
        modified += 1;
        const action = isCooperating
          ? "remove currency:XBT + set payment:qerko=yes"
          : "remove currency:XBT";
        console.log(`[${nodeId}] dry-run ${action} (${evalResult.reason})`);
        continue;
      }

      const nextTags = { ...currentTags };
      if (evalResult.matchedRule1) {
        delete nextTags.description;
      }
      for (const tag of TAGS_TO_REMOVE) {
        delete nextTags[tag];
      }
      if (isCooperating) {
        nextTags["payment:qerko"] = "yes";
      }
      queuedUpdates.push({
        ...node,
        tags: Object.keys(nextTags).length > 0 ? nextTags : undefined,
      });
      const action = isCooperating
        ? "remove currency:XBT + set payment:qerko=yes"
        : "remove currency:XBT";
      console.log(`[${nodeId}] queued ${action} (${evalResult.reason})`);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${nodeId}] error: ${message}`);
      if (options.stopOnError) {
        throw error;
      }
    }
  }

  if (!options.dryRun && queuedUpdates.length > 0) {
    const diff: OsmChange = {
      create: [],
      modify: queuedUpdates,
      delete: [],
    };
    const changesetTags: Tags = {
      comment: options.changesetComment,
      created_by: options.changesetCreatedBy,
      bot: "yes",
    };

    try {
      const result = await uploadChangeset(changesetTags, diff);
      const changesetIds = Object.keys(result);
      modified += queuedUpdates.length;
      console.log(
        `Uploaded ${queuedUpdates.length} node update(s) in changeset(s): ${changesetIds.join(", ")}`,
      );
    } catch (error) {
      failed += queuedUpdates.length;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to upload ${queuedUpdates.length} queued update(s): ${message}`);
      if (options.stopOnError) {
        throw error;
      }
    }
  }

  console.log("");
  console.log("Summary:");
  console.log(`  Processed: ${nodeInputs.length}`);
  console.log(`  Modified:  ${modified}`);
  console.log(`  Skipped:   ${skipped}`);
  console.log(`  Failed:    ${failed}`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Fatal error: ${message}`);
  process.exit(1);
});
