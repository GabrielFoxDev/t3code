// oxlint-disable-next-line effecttsgo/node-builtin-import -- Policy path normalization resolves relative project constraints with node:path.
import * as NodePath from "node:path";

import type {
  HarnessSandboxMount,
  HarnessSandboxNetworkMode,
  HarnessSandboxPolicy,
  T3ProjectFileHarnessSandbox,
} from "@t3tools/contracts";
import { harnessSandboxPolicyDigest } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

import { InvalidPolicy } from "./errors.ts";

export interface ResolveHarnessSandboxPolicyInput {
  readonly envDefault: HarnessSandboxPolicy;
  readonly projectOverride?: HarnessSandboxPolicy | undefined;
  readonly projectFileConstraint?:
    | T3ProjectFileHarnessSandbox
    | Record<string, unknown>
    | null
    | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly mcpPort?: number | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
}

export interface ResolvedHarnessSandboxPolicy {
  readonly policy: HarnessSandboxPolicy;
  readonly warnings: ReadonlyArray<string>;
  readonly policyDigest: string;
}

const NETWORK_RANK: Readonly<Record<HarnessSandboxNetworkMode, number>> = {
  none: 0,
  filtered: 1,
  unrestricted: 2,
};

const ALLOWED_PROJECT_FILE_KEYS = new Set<string>([
  "enabled",
  "lockdown",
  "network",
  "allowHosts",
  "roMaps",
  "maskPaths",
  "denyPaths",
  "hideDotdirs",
]);

function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/u, "");
  if (trimmed.length === 0 || trimmed === "*" || /[\s/\\?#\0-\x1f\x7f]/u.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function hostMatchesTrusted(candidate: string, trusted: string): boolean {
  if (trusted.startsWith("*.")) {
    const suffix = trusted.slice(1);
    return (
      candidate === trusted || (candidate.endsWith(suffix) && candidate.length > suffix.length)
    );
  }
  return candidate === trusted || candidate.endsWith(`.${trusted}`);
}

function dedupeSortedStrings(values: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function dedupeMounts(
  mounts: ReadonlyArray<HarnessSandboxMount>,
): ReadonlyArray<HarnessSandboxMount> {
  const seen = new Set<string>();
  const result: Array<HarnessSandboxMount> = [];
  for (const mount of mounts) {
    const key = `${mount.source}\0${mount.target ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(mount);
    }
  }
  return result;
}

function resolveRelativePath(entry: string, baseDir: string | null): string {
  if (NodePath.isAbsolute(entry) || baseDir === null) {
    return entry;
  }
  return NodePath.resolve(baseDir, entry);
}

function escapesRoot(resolvedPath: string, rootDir: string): boolean {
  const rel = NodePath.relative(NodePath.resolve(rootDir), resolvedPath);
  return rel.startsWith("..") || NodePath.isAbsolute(rel);
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** Validates port invariants on an effective harness sandbox policy. */
export function validateHarnessSandboxPolicy(
  policy: HarnessSandboxPolicy,
): Effect.Effect<HarnessSandboxPolicy, InvalidPolicy> {
  for (const port of policy.forwardPorts) {
    if (!isValidPort(port)) {
      return Effect.fail(
        new InvalidPolicy({
          field: "forwardPorts",
          detail: `Invalid forward port ${String(port)}: ports must be integers between 1024 and 65535.`,
        }),
      );
    }
  }

  for (const port of policy.publishPorts) {
    if (!isValidPort(port)) {
      return Effect.fail(
        new InvalidPolicy({
          field: "publishPorts",
          detail: `Invalid publish port ${String(port)}: ports must be integers between 1024 and 65535.`,
        }),
      );
    }
  }

  if (policy.forwardPorts.length > 0 && policy.network === "unrestricted") {
    return Effect.fail(
      new InvalidPolicy({
        field: "forwardPorts",
        detail: 'forwardPorts cannot be used when network mode is "unrestricted".',
      }),
    );
  }

  const forwardedSet = new Set(policy.forwardPorts);
  for (const port of policy.publishPorts) {
    if (forwardedSet.has(port)) {
      return Effect.fail(
        new InvalidPolicy({
          field: "publishPorts",
          detail: `Port ${String(port)} cannot appear in both forwardPorts and publishPorts.`,
        }),
      );
    }
  }

  return Effect.succeed(policy);
}

function extractStringArray(
  raw: Record<string, unknown>,
  key: string,
  warnings: Array<string>,
): Array<string> | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    warnings.push(`Ignored t3.json harnessSandbox.${key}: expected an array of strings.`);
    return undefined;
  }
  const strings: Array<string> = [];
  for (const item of value) {
    if (typeof item !== "string") {
      warnings.push(`Ignored non-string entry in t3.json harnessSandbox.${key}.`);
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      warnings.push(`Ignored empty entry in t3.json harnessSandbox.${key}.`);
      continue;
    }
    strings.push(trimmed);
  }
  return strings;
}

/** Resolves the effective sandbox policy by applying narrowing-only t3.json constraints to trusted settings. */
export function resolveEffectiveHarnessSandboxPolicy(
  input: ResolveHarnessSandboxPolicyInput,
): Effect.Effect<ResolvedHarnessSandboxPolicy, InvalidPolicy> {
  const base = input.projectOverride ?? input.envDefault;
  const warnings: Array<string> = [];
  const baseDir = input.projectRoot?.trim() || input.cwd?.trim() || null;

  let enabled = base.enabled;
  let lockdown = base.lockdown;
  let agentState = base.agentState;
  let toolchains = base.toolchains;
  let network: HarnessSandboxNetworkMode = base.network;
  let allowHosts = dedupeSortedStrings(
    base.allowHosts.map(normalizeHost).filter((entry): entry is string => entry !== null),
  );
  let roMaps = dedupeMounts(base.roMaps);
  let rwMaps = dedupeMounts(base.rwMaps);
  let maskPaths: ReadonlyArray<string> = [...base.maskPaths];
  let denyPaths: ReadonlyArray<string> = [...base.denyPaths];
  let hideDotdirs: ReadonlyArray<string> = [...base.hideDotdirs];

  const constraint = input.projectFileConstraint;
  if (constraint !== undefined && constraint !== null) {
    if (typeof constraint !== "object" || Array.isArray(constraint)) {
      warnings.push("Ignored t3.json harnessSandbox: expected an object.");
    } else {
      const raw = constraint as Record<string, unknown>;

      for (const [key, value] of Object.entries(raw)) {
        if (value !== undefined && !ALLOWED_PROJECT_FILE_KEYS.has(key)) {
          warnings.push(
            `Ignored untrusted t3.json harnessSandbox key "${key}": repositories may only narrow sandbox policy.`,
          );
        }
      }

      if (raw.enabled !== undefined) {
        if (raw.enabled === true) {
          enabled = true;
        } else if (raw.enabled === false) {
          warnings.push(
            "Ignored t3.json harnessSandbox.enabled=false: repositories cannot disable sandboxing.",
          );
        } else {
          warnings.push("Ignored t3.json harnessSandbox.enabled: expected true.");
        }
      }

      if (raw.lockdown !== undefined) {
        if (raw.lockdown === true) {
          lockdown = true;
        } else if (raw.lockdown === false) {
          warnings.push(
            "Ignored t3.json harnessSandbox.lockdown=false: repositories cannot relax lockdown.",
          );
        } else {
          warnings.push("Ignored t3.json harnessSandbox.lockdown: expected true.");
        }
      }

      let requestedFilteredFromUnrestricted = false;
      if (raw.network !== undefined) {
        if (raw.network === "none" || raw.network === "filtered") {
          if (NETWORK_RANK[raw.network] < NETWORK_RANK[network]) {
            if (base.network === "unrestricted" && raw.network === "filtered") {
              requestedFilteredFromUnrestricted = true;
            }
            network = raw.network;
          } else if (NETWORK_RANK[raw.network] > NETWORK_RANK[network]) {
            warnings.push(
              `Ignored t3.json harnessSandbox.network="${raw.network}": cannot widen network from "${network}".`,
            );
          }
        } else {
          warnings.push(
            `Ignored t3.json harnessSandbox.network="${String(raw.network)}": repositories cannot widen network access.`,
          );
        }
      }

      const rawAllowHosts = extractStringArray(raw, "allowHosts", warnings);
      if (rawAllowHosts !== undefined) {
        const normalizedCandidates: Array<string> = [];
        for (const host of rawAllowHosts) {
          const normalized = normalizeHost(host);
          if (normalized === null) {
            warnings.push(`Ignored invalid host "${host}" in t3.json harnessSandbox.allowHosts.`);
            continue;
          }
          normalizedCandidates.push(normalized);
        }

        if (network === "none") {
          if (normalizedCandidates.length > 0) {
            warnings.push(
              'Ignored t3.json harnessSandbox.allowHosts: network mode is "none" and cannot be expanded.',
            );
          }
          allowHosts = [];
        } else if (
          base.network === "unrestricted" &&
          requestedFilteredFromUnrestricted &&
          allowHosts.length === 0
        ) {
          allowHosts = dedupeSortedStrings(normalizedCandidates);
        } else if (allowHosts.length > 0) {
          const narrowed: Array<string> = [];
          for (const candidate of normalizedCandidates) {
            if (allowHosts.some((trusted) => hostMatchesTrusted(candidate, trusted))) {
              narrowed.push(candidate);
            } else {
              warnings.push(
                `Ignored host "${candidate}" in t3.json harnessSandbox.allowHosts: not permitted by trusted allowHosts.`,
              );
            }
          }
          allowHosts = dedupeSortedStrings(narrowed);
        } else if (normalizedCandidates.length > 0) {
          warnings.push(
            "Ignored t3.json harnessSandbox.allowHosts: trusted policy does not grant those hosts.",
          );
        }
      }

      const rawRoMaps = extractStringArray(raw, "roMaps", warnings);
      if (rawRoMaps !== undefined) {
        const extraRoMounts: Array<HarnessSandboxMount> = [];
        for (const entry of rawRoMaps) {
          const resolved = resolveRelativePath(entry, baseDir);
          if (
            !NodePath.isAbsolute(entry) &&
            input.projectRoot !== undefined &&
            input.projectRoot !== null &&
            input.projectRoot.trim().length > 0 &&
            escapesRoot(resolved, input.projectRoot.trim())
          ) {
            warnings.push(
              `Ignored t3.json harnessSandbox.roMaps entry "${entry}": relative path escapes projectRoot.`,
            );
            continue;
          }
          extraRoMounts.push({ source: resolved });
        }
        roMaps = dedupeMounts([...roMaps, ...extraRoMounts]);
      }

      const rawMaskPaths = extractStringArray(raw, "maskPaths", warnings);
      if (rawMaskPaths !== undefined) {
        maskPaths = dedupeSortedStrings([
          ...maskPaths,
          ...rawMaskPaths.map((entry) => resolveRelativePath(entry, baseDir)),
        ]);
      }

      const rawDenyPaths = extractStringArray(raw, "denyPaths", warnings);
      if (rawDenyPaths !== undefined) {
        denyPaths = dedupeSortedStrings([
          ...denyPaths,
          ...rawDenyPaths.map((entry) => resolveRelativePath(entry, baseDir)),
        ]);
      }

      const rawHideDotdirs = extractStringArray(raw, "hideDotdirs", warnings);
      if (rawHideDotdirs !== undefined) {
        hideDotdirs = dedupeSortedStrings([...hideDotdirs, ...rawHideDotdirs]);
      }
    }
  }

  if (lockdown) {
    agentState = false;
    toolchains = false;
    rwMaps = [];
  }

  if (network === "none") {
    allowHosts = [];
  }

  const effectivePolicy: HarnessSandboxPolicy = {
    enabled,
    backend: base.backend,
    enforcement: base.enforcement,
    lockdown,
    privateHome: base.privateHome,
    agentState,
    toolchains,
    network,
    allowHosts,
    allowPrivateHosts: dedupeSortedStrings(
      base.allowPrivateHosts.map(normalizeHost).filter((entry): entry is string => entry !== null),
    ),
    roMaps,
    rwMaps,
    maskPaths: dedupeSortedStrings(maskPaths),
    denyPaths: dedupeSortedStrings(denyPaths),
    hideDotdirs: dedupeSortedStrings(hideDotdirs),
    forwardPorts: base.forwardPorts,
    publishPorts: base.publishPorts,
    inheritEnv: base.inheritEnv,
    envPass: base.envPass,
    extraArgs: base.extraArgs,
    ...(base.rlimits !== undefined ? { rlimits: base.rlimits } : {}),
  };

  return validateHarnessSandboxPolicy(effectivePolicy).pipe(
    Effect.map((policy) => ({
      policy,
      warnings,
      policyDigest: harnessSandboxPolicyDigest(policy, input.projectRoot),
    })),
  );
}
