import {
  DEFAULT_HARNESS_SANDBOX_POLICY,
  ProjectId,
  type HarnessSandboxPolicy,
  type HarnessSandboxPreflightResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHarnessSandboxSettingsPatch,
  draftFromHarnessSandboxPolicy,
  formatHarnessSandboxPreflightSummary,
  parsePortList,
  parseStringList,
  validateHarnessSandboxDraft,
  validateHarnessSandboxPolicy,
} from "./HarnessSandboxSettings.logic";

describe("parseStringList", () => {
  it("splits comma and newline separated entries, trims whitespace, drops blanks, and deduplicates", () => {
    expect(
      parseStringList(" api.openai.com,  github.com\r\n\n  api.openai.com ,\tnpmjs.org "),
    ).toEqual(["api.openai.com", "github.com", "npmjs.org"]);
  });
});

describe("parsePortList", () => {
  it("accepts unique unprivileged ports within 1024..65535", () => {
    expect(parsePortList("3000, 8080\n3000, 65535, 1024")).toEqual({
      ports: [3000, 8080, 65535, 1024],
      invalidTokens: [],
    });
  });

  it("reports privileged, out-of-range, decimal, and non-numeric tokens", () => {
    expect(parsePortList("80, 1023, 65536, 3000.5, abc, 5173")).toEqual({
      ports: [5173],
      invalidTokens: ["80", "1023", "65536", "3000.5", "abc"],
    });
  });
});

describe("validateHarnessSandboxDraft", () => {
  it("preserves non-form policy fields while normalizing edited fields", () => {
    const basePolicy: HarnessSandboxPolicy = {
      ...DEFAULT_HARNESS_SANDBOX_POLICY,
      roMaps: [{ source: "/opt/tools" }],
      envPass: ["TERM"],
      extraArgs: ["--foo"],
    };
    const draft = {
      ...draftFromHarnessSandboxPolicy(basePolicy),
      enabled: true,
      allowHostsText: "api.anthropic.com, api.openai.com\napi.anthropic.com",
      hideDotdirsText: ".ssh, .aws",
      forwardPortsText: "3000, 3001",
      publishPortsText: "8080",
    };

    const result = validateHarnessSandboxDraft(draft, basePolicy);
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.normalizedPolicy).toEqual({
      ...basePolicy,
      enabled: true,
      allowHosts: ["api.anthropic.com", "api.openai.com"],
      hideDotdirs: [".ssh", ".aws"],
      forwardPorts: [3000, 3001],
      publishPorts: [8080],
    });
  });

  it("rejects overlapping forwardPorts and publishPorts", () => {
    const result = validateHarnessSandboxPolicy({
      ...DEFAULT_HARNESS_SANDBOX_POLICY,
      forwardPorts: [3000, 4000],
      publishPorts: [4000, 5000],
    });
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.forwardPorts).toContain("4000");
    expect(result.fieldErrors.publishPorts).toContain("4000");
  });

  it("rejects forwardPorts when network is unrestricted", () => {
    const result = validateHarnessSandboxPolicy({
      ...DEFAULT_HARNESS_SANDBOX_POLICY,
      network: "unrestricted",
      forwardPorts: [3000],
    });
    expect(result.valid).toBe(false);
    expect(result.fieldErrors.forwardPorts).toContain("unrestricted");
  });

  it("allows publishPorts when network is unrestricted and no forwardPorts are set", () => {
    const result = validateHarnessSandboxPolicy({
      ...DEFAULT_HARNESS_SANDBOX_POLICY,
      network: "unrestricted",
      forwardPorts: [],
      publishPorts: [8080],
    });
    expect(result.valid).toBe(true);
  });
});

describe("buildHarnessSandboxSettingsPatch", () => {
  const projectId = ProjectId.make("project-1");

  it("builds an environment default patch when no projectId is given", () => {
    const next: HarnessSandboxPolicy = { ...DEFAULT_HARNESS_SANDBOX_POLICY, enabled: true };
    expect(buildHarnessSandboxSettingsPatch({ next })).toEqual({ harnessSandbox: next });
  });

  it("merges harnessSandbox into existing project overrides", () => {
    const next: HarnessSandboxPolicy = { ...DEFAULT_HARNESS_SANDBOX_POLICY, lockdown: true };
    expect(
      buildHarnessSandboxSettingsPatch({
        projectId,
        existingProjectOverrides: { defaultAutoPull: true },
        next,
      }),
    ).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          harnessSandbox: next,
        },
      },
    });
  });

  it("removes harnessSandbox and preserves other project overrides when resetting", () => {
    const current: HarnessSandboxPolicy = { ...DEFAULT_HARNESS_SANDBOX_POLICY, enabled: true };
    expect(
      buildHarnessSandboxSettingsPatch({
        projectId,
        existingProjectOverrides: { defaultAutoPull: false, harnessSandbox: current },
        next: null,
      }),
    ).toEqual({
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: false,
        },
      },
    });
  });

  it("clears the project override object entirely when harnessSandbox was the sole override", () => {
    const current: HarnessSandboxPolicy = { ...DEFAULT_HARNESS_SANDBOX_POLICY, enabled: true };
    expect(
      buildHarnessSandboxSettingsPatch({
        projectId,
        existingProjectOverrides: { harnessSandbox: current },
        next: null,
      }),
    ).toEqual({
      projectSettingsOverrides: {
        [projectId]: null,
      },
    });
  });
});

describe("formatHarnessSandboxPreflightSummary", () => {
  const base: HarnessSandboxPreflightResult = {
    enabled: true,
    enforcement: "enforce",
    selectedBackend: "bwrap",
    availableBackends: [
      { id: "ai-jail", available: false, path: null, version: null },
      { id: "bwrap", available: true, path: "/usr/bin/bwrap", version: "0.10.0" },
    ],
    ready: true,
    blockers: [],
    warnings: [],
    manifestPath: "/tmp/manifest.json",
    policyDigest: "abcdef0123456789fedcba",
  };

  it("formats disabled, ready, warning, fallback, and blocked states cleanly", () => {
    expect(formatHarnessSandboxPreflightSummary({ ...base, enabled: false })).toMatchObject({
      label: "Disabled",
      variant: "secondary",
      shortDigest: "abcdef012345",
      availableBackendIds: ["bwrap"],
    });
    expect(formatHarnessSandboxPreflightSummary(base)).toMatchObject({
      label: "Ready",
      variant: "success",
      selectedBackendLabel: "bwrap",
    });
    expect(
      formatHarnessSandboxPreflightSummary({ ...base, warnings: ["userns check skipped"] }),
    ).toMatchObject({
      label: "Ready with warnings",
      variant: "warning",
    });
    expect(
      formatHarnessSandboxPreflightSummary({
        ...base,
        ready: false,
        selectedBackend: null,
        enforcement: "warn-and-fallback",
        blockers: [{ code: "NO_BACKEND", message: "missing" }],
      }),
    ).toMatchObject({
      label: "Fallback",
      variant: "warning",
      selectedBackendLabel: "none",
    });
    expect(
      formatHarnessSandboxPreflightSummary({
        ...base,
        ready: false,
        selectedBackend: null,
        blockers: [{ code: "NO_BACKEND", message: "missing" }],
      }),
    ).toMatchObject({
      label: "Blocked",
      variant: "error",
    });
  });
});
