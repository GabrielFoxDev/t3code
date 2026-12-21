import { useAtomValue } from "@effect/atom-react";
import { request } from "@t3tools/client-runtime/rpc";
import {
  atomCommandFailureMessage,
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_HARNESS_SANDBOX_POLICY,
  ProjectId,
  WS_METHODS,
  type EnvironmentId,
  type HarnessSandboxBackend,
  type HarnessSandboxEnforcement,
  type HarnessSandboxNetworkMode,
  type HarnessSandboxPolicy,
  type HarnessSandboxPreflightResult,
  type ProjectSettingsOverrides,
} from "@t3tools/contracts";
import { AlertTriangleIcon, ShieldCheckIcon, ShieldAlertIcon, RotateCcwIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { environmentProjects } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  buildHarnessSandboxSettingsPatch,
  draftFromHarnessSandboxPolicy,
  formatHarnessSandboxPreflightSummary,
  HARNESS_SANDBOX_BACKENDS,
  HARNESS_SANDBOX_ENFORCEMENTS,
  HARNESS_SANDBOX_NETWORK_MODES,
  validateHarnessSandboxDraft,
  type HarnessSandboxDraft,
} from "./HarnessSandboxSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const ENVIRONMENT_DEFAULT_VALUE = "__environment_default__";

const harnessSandboxPreflightCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "harness-sandbox:preflight",
  tag: WS_METHODS.harnessSandboxPreflight,
  execute: (input) => request(WS_METHODS.harnessSandboxPreflight, input),
});

export interface HarnessSandboxSettingsProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly projectId?: ProjectId | null;
  readonly isSearchTarget?: boolean;
}

function backendLabel(backend: HarnessSandboxBackend, gt: ReturnType<typeof useGT>): string {
  switch (backend) {
    case "auto":
      return gt`Auto (recommended)`;
    case "ai-jail":
      return "ai-jail";
    case "bwrap":
      return "bwrap (bubblewrap)";
    case "sandbox-exec":
      return "sandbox-exec (Seatbelt)";
  }
}

function enforcementLabel(
  enforcement: HarnessSandboxEnforcement,
  gt: ReturnType<typeof useGT>,
): string {
  switch (enforcement) {
    case "enforce":
      return gt`Enforce (fail-closed)`;
    case "warn-and-fallback":
      return gt`Warn and fallback`;
  }
}

function networkModeLabel(mode: HarnessSandboxNetworkMode, gt: ReturnType<typeof useGT>): string {
  switch (mode) {
    case "none":
      return gt`None (offline)`;
    case "filtered":
      return gt`Filtered (host allowlist)`;
    case "unrestricted":
      return gt`Unrestricted`;
  }
}

export function HarnessSandboxSettings({
  environmentId,
  environmentLabel = null,
  projectId = null,
  isSearchTarget = false,
}: HarnessSandboxSettingsProps) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const environmentProjectsList = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );
  const [selectedScopeValue, setSelectedScopeValue] = useState<string>(ENVIRONMENT_DEFAULT_VALUE);

  const effectiveProjectId =
    projectId ??
    (selectedScopeValue === ENVIRONMENT_DEFAULT_VALUE
      ? null
      : environmentProjectsList.some((project) => project.id === selectedScopeValue)
        ? ProjectId.make(selectedScopeValue)
        : null);

  const serverSettings = useEnvironmentSettings(environmentId);
  const envPolicy: HarnessSandboxPolicy =
    serverSettings.harnessSandbox ?? DEFAULT_HARNESS_SANDBOX_POLICY;
  const existingProjectOverrides =
    effectiveProjectId !== null
      ? serverSettings.projectSettingsOverrides[effectiveProjectId]
      : undefined;
  const projectOverridePolicy = existingProjectOverrides?.harnessSandbox;
  const isOverridden = effectiveProjectId !== null && projectOverridePolicy !== undefined;
  const basePolicy = projectOverridePolicy ?? envPolicy;

  const search = searchableSetting("harness-sandbox");
  const sectionTitle =
    environmentLabel === null ? (
      search.title
    ) : (
      <>
        {search.title}
        {" · "}
        <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
      </>
    );

  const scopeSelector =
    projectId === null ? (
      <Select
        value={effectiveProjectId ?? ENVIRONMENT_DEFAULT_VALUE}
        onValueChange={(next) => {
          if (typeof next === "string") setSelectedScopeValue(next);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-48 sm:w-56"
          aria-label={gt`Harness sandbox policy scope`}
        >
          <SelectValue>
            {effectiveProjectId === null
              ? gt`Environment default`
              : (environmentProjectsList.find((project) => project.id === effectiveProjectId)
                  ?.title ?? effectiveProjectId)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          <SelectItem hideIndicator value={ENVIRONMENT_DEFAULT_VALUE}>
            {gt`Environment default`}
          </SelectItem>
          {environmentProjectsList.map((project) => (
            <SelectItem hideIndicator key={project.id} value={project.id}>
              <span dir={textDirection(project.title)}>{project.title}</span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;

  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={sectionTitle}
      headerAction={scopeSelector}
    >
      <HarnessSandboxForm
        key={`${environmentId}:${effectiveProjectId ?? "env"}:${isOverridden ? "override" : "inherit"}`}
        environmentId={environmentId}
        projectId={effectiveProjectId}
        basePolicy={basePolicy}
        isOverridden={isOverridden}
        existingProjectOverrides={existingProjectOverrides}
      />
    </SettingsSection>
  );
}

function HarnessSandboxForm({
  environmentId,
  projectId,
  basePolicy,
  isOverridden,
  existingProjectOverrides,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly basePolicy: HarnessSandboxPolicy;
  readonly isOverridden: boolean;
  readonly existingProjectOverrides: ProjectSettingsOverrides | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const runPreflight = useAtomCommand(harnessSandboxPreflightCommand, {
    label: "harness sandbox preflight",
    reportFailure: false,
  });

  const [draft, setDraft] = useState<HarnessSandboxDraft>(() =>
    draftFromHarnessSandboxPolicy(basePolicy),
  );
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [preflightPending, setPreflightPending] = useState(false);
  const [preflightResult, setPreflightResult] = useState<HarnessSandboxPreflightResult | null>(
    null,
  );
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const validation = validateHarnessSandboxDraft(draft, basePolicy);
  const preflightSummary = preflightResult
    ? formatHarnessSandboxPreflightSummary(preflightResult, m)
    : null;

  const updateDraft = (patch: Partial<HarnessSandboxDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  };

  const handleSave = () => {
    if (!validation.valid) return;
    setSaving(true);
    const patch = buildHarnessSandboxSettingsPatch({
      projectId,
      existingProjectOverrides,
      next: validation.normalizedPolicy,
    });
    updateSettings(patch, {
      onSaved: () => {
        setSaving(false);
        setDirty(false);
        toastManager.add({
          type: "success",
          title: gt`Harness sandbox policy saved`,
        });
      },
      onFailed: () => {
        setSaving(false);
      },
    });
  };

  const handleResetToInherit = () => {
    if (projectId === null) return;
    setSaving(true);
    const patch = buildHarnessSandboxSettingsPatch({
      projectId,
      existingProjectOverrides,
      next: null,
    });
    updateSettings(patch, {
      onSaved: () => {
        setSaving(false);
        setDirty(false);
        toastManager.add({
          type: "success",
          title: gt`Reset to environment default`,
        });
      },
      onFailed: () => {
        setSaving(false);
      },
    });
  };

  const handleRunPreflight = async () => {
    setPreflightPending(true);
    setPreflightError(null);
    const result = await runPreflight({
      environmentId,
      input: projectId !== null ? { projectId } : {},
    });
    setPreflightPending(false);
    if (result._tag === "Success") {
      setPreflightResult(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      const message =
        atomCommandFailureMessage(result, m) ??
        (failure instanceof Error
          ? failure.message
          : gt`Preflight check failed or is unavailable on this server.`);
      setPreflightError(message);
    }
  };

  return (
    <>
      {projectId !== null ? (
        <SettingsRow
          title={isOverridden ? gt`Project override active` : gt`Inheriting environment default`}
          description={
            isOverridden
              ? gt`Changes saved here override the environment sandbox policy only for this project.`
              : gt`Editing and saving creates a project-specific override. Host-expanding grants live strictly in trusted settings, never in t3.json.`
          }
          control={
            <div className="flex items-center gap-2">
              <Badge variant={isOverridden ? "info" : "secondary"}>
                {isOverridden ? gt`Override` : gt`Inherited`}
              </Badge>
              {isOverridden ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving}
                  onClick={handleResetToInherit}
                >
                  <RotateCcwIcon className="size-3.5" />
                  <T>Reset to inherit</T>
                </Button>
              ) : null}
            </div>
          }
        />
      ) : null}

      <SettingsRow
        title={gt`Enable OS-level harness sandbox`}
        description={gt`Launch coding agent harnesses inside an OS sandbox (ai-jail, bubblewrap, or macOS sandbox-exec).`}
        control={
          <Switch
            checked={draft.enabled}
            onCheckedChange={(enabled) => updateDraft({ enabled })}
            aria-label={gt`Enable OS-level harness sandbox`}
          />
        }
      />

      <SettingsRow
        title={gt`Backend`}
        description={gt`Choose a specific OS isolation backend or let the server pick the best available one.`}
        control={
          <Select
            value={draft.backend}
            onValueChange={(value) => {
              if (value !== null) updateDraft({ backend: value as HarnessSandboxBackend });
            }}
          >
            <SelectTrigger size="sm" className="w-52" aria-label={gt`Sandbox backend`}>
              <SelectValue>{backendLabel(draft.backend, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {HARNESS_SANDBOX_BACKENDS.map((backend) => (
                <SelectItem hideIndicator key={backend} value={backend}>
                  {backendLabel(backend, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        title={gt`Enforcement`}
        description={gt`Fail-closed blocks agent launches if no backend satisfies the policy; warn-and-fallback runs unsandboxed with a warning.`}
        control={
          <Select
            value={draft.enforcement}
            onValueChange={(value) => {
              if (value !== null) {
                updateDraft({ enforcement: value as HarnessSandboxEnforcement });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-52" aria-label={gt`Sandbox enforcement`}>
              <SelectValue>{enforcementLabel(draft.enforcement, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {HARNESS_SANDBOX_ENFORCEMENTS.map((mode) => (
                <SelectItem hideIndicator key={mode} value={mode}>
                  {enforcementLabel(mode, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        title={gt`Lockdown mode`}
        description={gt`Mount workspace read-only and restrict agent state and toolchains for maximum isolation.`}
        control={
          <Switch
            checked={draft.lockdown}
            onCheckedChange={(lockdown) => updateDraft({ lockdown })}
            aria-label={gt`Lockdown mode`}
          />
        }
      />

      <SettingsRow
        title={gt`Private $HOME`}
        description={gt`Give each harness run an isolated home directory instead of exposing the host home folder.`}
        control={
          <Switch
            checked={draft.privateHome}
            onCheckedChange={(privateHome) => updateDraft({ privateHome })}
            aria-label={gt`Private HOME`}
          />
        }
      />

      <SettingsRow
        title={gt`Agent state access`}
        description={gt`Allow mounting the harness's own state/auth directory inside the sandbox.`}
        control={
          <Switch
            checked={draft.agentState}
            onCheckedChange={(agentState) => updateDraft({ agentState })}
            aria-label={gt`Agent state access`}
          />
        }
      />

      <SettingsRow
        title={gt`Toolchains access`}
        description={gt`Expose host language runtimes and SDK toolchains read-only inside the sandbox.`}
        control={
          <Switch
            checked={draft.toolchains}
            onCheckedChange={(toolchains) => updateDraft({ toolchains })}
            aria-label={gt`Toolchains access`}
          />
        }
      />

      <SettingsRow
        title={gt`Network mode`}
        description={gt`Control outbound egress from sandboxed harnesses.`}
        control={
          <Select
            value={draft.network}
            onValueChange={(value) => {
              if (value !== null) {
                updateDraft({ network: value as HarnessSandboxNetworkMode });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-52" aria-label={gt`Network mode`}>
              <SelectValue>{networkModeLabel(draft.network, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {HARNESS_SANDBOX_NETWORK_MODES.map((mode) => (
                <SelectItem hideIndicator key={mode} value={mode}>
                  {networkModeLabel(mode, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <div className="space-y-4 px-3 py-3 sm:px-4">
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              <T>Allow hosts</T>
            </span>
            <p className="text-xs text-muted-foreground">
              <T>Comma or newline separated domains allowed in filtered network mode.</T>
            </p>
            <Textarea
              rows={3}
              size="sm"
              placeholder="api.openai.com&#10;api.anthropic.com"
              value={draft.allowHostsText}
              onChange={(event) => updateDraft({ allowHostsText: event.target.value })}
            />
          </label>

          <label className="block space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                <T>Allow private hosts</T>
              </span>
              <Badge variant="warning" size="sm">
                <AlertTriangleIcon className="size-3" />
                {gt`OPEN / trusted only`}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Allows access to RFC1918, loopback, or internal hostnames. Only enable for trusted
                environments.
              </T>
            </p>
            <Textarea
              rows={3}
              size="sm"
              placeholder="localhost&#10;10.0.0.5"
              value={draft.allowPrivateHostsText}
              onChange={(event) => updateDraft({ allowPrivateHostsText: event.target.value })}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              <T>Mask paths</T>
            </span>
            <p className="text-xs text-muted-foreground">
              <T>Paths masked with /dev/null or an empty tmpfs inside the sandbox.</T>
            </p>
            <Textarea
              rows={2}
              size="sm"
              placeholder="./.env&#10;./secrets"
              value={draft.maskPathsText}
              onChange={(event) => updateDraft({ maskPathsText: event.target.value })}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              <T>Deny paths</T>
            </span>
            <p className="text-xs text-muted-foreground">
              <T>Paths completely hidden and denied inside the sandbox.</T>
            </p>
            <Textarea
              rows={2}
              size="sm"
              placeholder="/etc/shadow"
              value={draft.denyPathsText}
              onChange={(event) => updateDraft({ denyPathsText: event.target.value })}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">
              <T>Hide dotdirs</T>
            </span>
            <p className="text-xs text-muted-foreground">
              <T>Home dot-directories never mounted into the sandbox.</T>
            </p>
            <Textarea
              rows={2}
              size="sm"
              placeholder={gt`.ssh, .aws, .gnupg`}
              value={draft.hideDotdirsText}
              onChange={(event) => updateDraft({ hideDotdirsText: event.target.value })}
            />
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-foreground">
                <T>Forward ports</T>
              </span>
              <p className="text-xs text-muted-foreground">
                <T>1024–65535 (not allowed with unrestricted network).</T>
              </p>
              <Input
                size="sm"
                font="mono"
                placeholder="3000, 5173"
                aria-invalid={validation.fieldErrors.forwardPorts !== undefined}
                value={draft.forwardPortsText}
                onChange={(event) => updateDraft({ forwardPortsText: event.target.value })}
              />
              {validation.fieldErrors.forwardPorts ? (
                <p className="text-xs text-destructive">{validation.fieldErrors.forwardPorts}</p>
              ) : null}
            </label>

            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-foreground">
                <T>Publish ports</T>
              </span>
              <p className="text-xs text-muted-foreground">
                <T>1024–65535 (must not overlap forward ports).</T>
              </p>
              <Input
                size="sm"
                font="mono"
                placeholder="8080, 9090"
                aria-invalid={validation.fieldErrors.publishPorts !== undefined}
                value={draft.publishPortsText}
                onChange={(event) => updateDraft({ publishPortsText: event.target.value })}
              />
              {validation.fieldErrors.publishPorts ? (
                <p className="text-xs text-destructive">{validation.fieldErrors.publishPorts}</p>
              ) : null}
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
          <Button
            size="sm"
            variant="outline"
            disabled={preflightPending}
            onClick={() => void handleRunPreflight()}
          >
            {preflightPending ? <Spinner size="sm" /> : <ShieldCheckIcon className="size-3.5" />}
            {preflightPending ? gt`Running preflight…` : gt`Run Preflight Check`}
          </Button>

          <div className="flex items-center gap-2">
            {dirty && validation.valid ? (
              <span className="text-xs text-muted-foreground">
                <T>Unsaved changes</T>
              </span>
            ) : null}
            <Button size="sm" disabled={saving || !validation.valid} onClick={handleSave}>
              {saving ? gt`Saving…` : gt`Save policy`}
            </Button>
          </div>
        </div>

        {preflightError ? (
          <Alert variant="error" size="compact">
            <ShieldAlertIcon className="size-4" />
            <AlertTitle>{gt`Preflight check failed`}</AlertTitle>
            <AlertDescription>{preflightError}</AlertDescription>
          </Alert>
        ) : null}

        {preflightResult && preflightSummary ? (
          <div className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={preflightSummary.variant}>{preflightSummary.label}</Badge>
                <span className="text-sm font-medium text-foreground">
                  {preflightSummary.detail}
                </span>
              </div>
              <span className="font-mono text-xs text-muted-foreground">
                {gt`Digest:`} {preflightSummary.shortDigest}
              </span>
            </div>

            <div className="grid gap-2 text-xs sm:grid-cols-2">
              <div>
                <span className="text-muted-foreground">{gt`Selected backend:`} </span>
                <span className="font-mono text-foreground">
                  {preflightSummary.selectedBackendLabel}
                </span>
              </div>
              {preflightResult.manifestPath ? (
                <div className="truncate">
                  <span className="text-muted-foreground">{gt`Manifest:`} </span>
                  <span className="font-mono text-foreground">{preflightResult.manifestPath}</span>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {preflightResult.availableBackends.map((backend) => (
                <Badge
                  key={backend.id}
                  size="sm"
                  variant={backend.available ? "outline" : "secondary"}
                >
                  <span className="font-mono">{backend.id}</span>
                  <span className="text-muted-foreground">
                    {backend.available
                      ? backend.version
                        ? `v${backend.version}`
                        : gt`available`
                      : gt`unavailable`}
                  </span>
                </Badge>
              ))}
            </div>

            {preflightResult.blockers.length > 0 ? (
              <Alert variant="error" size="compact">
                <ShieldAlertIcon className="size-4" />
                <AlertTitle>{gt`Blockers`}</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-1 ps-4">
                    {preflightResult.blockers.map((blocker) => (
                      <li key={`${blocker.code}:${blocker.message}`}>
                        <span className="font-mono font-medium">{blocker.code}</span>:{" "}
                        {blocker.message}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            ) : null}

            {preflightResult.warnings.length > 0 ? (
              <Alert variant="warning" size="compact">
                <AlertTriangleIcon className="size-4" />
                <AlertTitle>{gt`Warnings`}</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-1 ps-4">
                    {preflightResult.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
