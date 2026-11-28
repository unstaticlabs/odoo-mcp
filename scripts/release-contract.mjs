#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fail = (message) => { throw new Error(`release contract: ${message}`); };
const sortedUnique = (value) => Array.isArray(value) && value.length > 0
  && value.every((item) => typeof item === "string" && item.length > 0)
  && JSON.stringify(value) === JSON.stringify([...new Set(value)].sort());

export function loadCompatibility(root = process.cwd()) {
  const path = resolve(root, "release/compatibility.json");
  const raw = readFileSync(path, "utf8");
  const value = JSON.parse(raw);
  const expected = ["oauth_vault", "required_actions", "required_agent_identity", "required_modules", "required_public_methods", "schema", "server_version", "supported_odoo_series"];
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expected)) fail("compatibility fields differ");
  if (value.schema !== "usl-odoo-mcp-compatibility/v2") fail("compatibility schema is invalid");
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  if (value.server_version !== pkg.version) fail("server version differs from package.json");
  const runtimeVersion = readFileSync(resolve(root, "src/version.ts"), "utf8");
  const oauthSchema = runtimeVersion.match(/OAUTH_VAULT_SCHEMA_VERSION\s*=\s*(\d+)/);
  if (!oauthSchema || Number(oauthSchema[1]) !== value.oauth_vault?.schema_version) {
    fail("runtime OAuth-vault schema differs from compatibility contract");
  }
  for (const key of ["supported_odoo_series", "required_modules", "required_public_methods", "required_actions"]) {
    if (!sortedUnique(value[key])) fail(`${key} must be sorted and unique`);
  }
  const identity = value.required_agent_identity;
  const identityKeys = ["fields", "method", "principal_kind", "schema_version"];
  if (!identity || JSON.stringify(Object.keys(identity).sort()) !== JSON.stringify(identityKeys)) fail("required_agent_identity fields differ");
  if (identity.method !== "usl.agent.current_identity" || identity.principal_kind !== "agent" || !Number.isInteger(identity.schema_version) || identity.schema_version < 1) fail("required_agent_identity is invalid");
  if (!sortedUnique(identity.fields) || !identity.fields.includes("owner") || !identity.fields.includes("effective_applications")) fail("required_agent_identity fields are invalid");
  const sourceActions = new Set();
  const sourceModules = new Set();
  // Literal calls may span lines and generic result types may contain
  // semicolons; neither changes the RPC dependency.
  for (const name of readdirSync(resolve(root, "src/capabilities"))) {
    if (!name.endsWith(".ts")) continue;
    const source = readFileSync(resolve(root, "src/capabilities", name), "utf8");
    const calls = /client\.call(?:<[\s\S]*?>)?\(\s*context\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g;
    for (const match of source.matchAll(calls)) sourceActions.add(`${match[1]}.${match[2]}`);
    // readCuratedFields performs that read and, when a field is absent, one fields_get on the same model.
    const curated = /readCuratedFields(?:<[\s\S]*?>)?\(\s*client\s*,\s*context\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g;
    for (const match of source.matchAll(curated)) {
      sourceActions.add(`${match[1]}.${match[2]}`);
      sourceActions.add(`${match[1]}.fields_get`);
    }
    for (const match of source.matchAll(/requiredModules:\s*\[([^\]]*)\]/g)) {
      for (const module of match[1].matchAll(/"([^"]+)"/g)) sourceModules.add(module[1]);
    }
  }
  const missingActions = [...sourceActions].filter((action) => !value.required_actions.includes(action)).sort();
  if (missingActions.length) fail(`literal capability actions are missing: ${missingActions.join(", ")}`);
  const missingModules = [...sourceModules].filter((module) => !value.required_modules.includes(module)).sort();
  if (missingModules.length) fail(`capability modules are missing: ${missingModules.join(", ")}`);
  if (value.oauth_vault?.schema_version !== 1 || value.oauth_vault?.migration !== "npm run oauth:migrate") fail("OAuth vault migration contract is invalid");
  return { value, raw, digest: sha256(raw) };
}

export function createRelease({ commit, image, input, evidence }, root = process.cwd()) {
  if (!/^[0-9a-f]{40}$/.test(commit)) fail("commit must be a full Git SHA");
  if (!/^ghcr\.io\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/.test(image)) fail("image must use an immutable digest");
  if (!/^[0-9a-f]{64}$/.test(input)) fail("component input digest is invalid");
  if (!/^[0-9a-f]{64}$/.test(evidence)) fail("qualification evidence digest is invalid");
  const compatibility = loadCompatibility(root);
  return {
    schema: "usl-odoo-mcp-oci-release/v2",
    source: { repository: "https://github.com/unstaticlabs/odoo-mcp.git", ref: "refs/heads/main", commit },
    image: {
      digest_reference: image,
      source_repository: "https://github.com/unstaticlabs/odoo-mcp.git",
      source_commit: commit,
      input_sha256: input,
    },
    compatibility: { ...compatibility.value, sha256: compatibility.digest },
    qualification: { evidence_sha256: evidence },
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--check") {
    process.stdout.write(`${loadCompatibility().digest}\n`);
    return;
  }
  const values = {};
  for (let index = 0; index < args.length; index += 2) values[args[index]?.replace(/^--/, "")] = args[index + 1];
  if (!values.commit || !values.image || !values.input || !values.evidence || !values.output) fail("commit, image, input, evidence and output are required");
  writeFileSync(values.output, `${JSON.stringify(createRelease(values), null, 2)}\n`, { mode: 0o644 });
}

if (process.argv[1]?.endsWith("release-contract.mjs")) main();
