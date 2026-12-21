import { useAtomValue } from "@effect/atom-react";
import { request } from "@t3tools/client-runtime/rpc";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_CENTRAL_HUB_CONFIG,
  DEFAULT_MICROSANDBOX_SETTINGS,
  WS_METHODS,
  type CentralHubConfig,
  type CentralHubMode,
  type EnvironmentId,
  type HubSearchHit,
  type HubThreadDetail,
  type MicrosandboxRecord,
  type MicrosandboxSettings,
} from "@t3tools/contracts";
import {
  CameraIcon,
  GitForkIcon,
  Link2Icon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import {
  buildCentralHubSettingsPatch,
  buildMicrosandboxSettingsPatch,
  buildMicrosandboxSpec,
  CENTRAL_HUB_MODES,
  defaultMicrosandboxCreateForm,
  describeHubTokenState,
  draftFromCentralHubConfig,
  draftFromMicrosandboxSettings,
  filterAndSortHubEnvironments,
  filterAndSortHubThreads,
  formatHubEnvironmentStatusBadge,
  formatMicrosandboxResources,
  formatMicrosandboxStatusBadge,
  MICROSANDBOX_DRIVERS,
  MICROSANDBOX_NETWORK_MODES,
  type CentralHubDraft,
  type HubEnvironmentFilter,
  type MicrosandboxCreateFormState,
  type MicrosandboxDefaultsDraft,
  type MicrosandboxDriver,
  type MicrosandboxNetworkMode,
} from "./MicrosandboxHubSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const hubQueries = {
  status: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:hub:status",
    tag: WS_METHODS.hubStatus,
    staleTimeMs: 5_000,
  }),
  listEnvironments: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:hub:environments",
    tag: WS_METHODS.hubListEnvironments,
    staleTimeMs: 5_000,
  }),
  listThreads: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:hub:threads",
    tag: WS_METHODS.hubListThreads,
    staleTimeMs: 5_000,
  }),
};

const hubCommands = {
  search: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "hub:search",
    tag: WS_METHODS.hubSearch,
    execute: (input) => request(WS_METHODS.hubSearch, input),
  }),
  getThread: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "hub:get-thread",
    tag: WS_METHODS.hubGetThread,
    execute: (input) => request(WS_METHODS.hubGetThread, input),
  }),
};

const microsandboxQueries = {
  list: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:microsandbox:list",
    tag: WS_METHODS.microsandboxList,
    staleTimeMs: 5_000,
  }),
};

const microsandboxCommands = {
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:create",
    tag: WS_METHODS.microsandboxCreate,
  }),
  start: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:start",
    tag: WS_METHODS.microsandboxStart,
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:stop",
    tag: WS_METHODS.microsandboxStop,
  }),
  pause: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:pause",
    tag: WS_METHODS.microsandboxPause,
  }),
  resume: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:resume",
    tag: WS_METHODS.microsandboxResume,
  }),
  destroy: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:destroy",
    tag: WS_METHODS.microsandboxDestroy,
  }),
  checkpoint: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:checkpoint",
    tag: WS_METHODS.microsandboxCheckpoint,
  }),
  fork: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "microsandbox:fork",
    tag: WS_METHODS.microsandboxFork,
  }),
};

export interface MicrosandboxHubSettingsProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly isSearchTarget?: boolean;
}

function hubModeLabel(mode: CentralHubMode, gt: ReturnType<typeof useGT>): string {
  switch (mode) {
    case "disabled":
      return gt`Disabled`;
    case "embedded":
      return gt`Embedded (this server hosts hub)`;
    case "remote":
      return gt`Remote hub`;
  }
}

function driverLabel(driver: MicrosandboxDriver, gt: ReturnType<typeof useGT>): string {
  switch (driver) {
    case "auto":
      return gt`Auto`;
    case "sdk":
      return gt`SDK`;
    case "cli":
      return gt`CLI`;
    case "memory":
      return gt`Memory (dev/test)`;
  }
}

function networkLabel(mode: MicrosandboxNetworkMode, gt: ReturnType<typeof useGT>): string {
  switch (mode) {
    case "disabled":
      return gt`Disabled`;
    case "filtered":
      return gt`Filtered`;
    case "unrestricted":
      return gt`Unrestricted`;
  }
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function MicrosandboxHubSettings({
  environmentId,
  environmentLabel = null,
  isSearchTarget = false,
}: MicrosandboxHubSettingsProps) {
  const settings = useEnvironmentSettings(environmentId);
  const centralHub: CentralHubConfig = settings.centralHub ?? DEFAULT_CENTRAL_HUB_CONFIG;
  const microsandbox: MicrosandboxSettings = settings.microsandbox ?? DEFAULT_MICROSANDBOX_SETTINGS;

  return (
    <>
      <CentralHubSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        isSearchTarget={isSearchTarget}
        centralHub={centralHub}
      />
      <MicrosandboxesSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        defaults={microsandbox}
      />
      <MicrosandboxDefaultsSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        defaults={microsandbox}
      />
    </>
  );
}

function CentralHubSection({
  environmentId,
  environmentLabel,
  isSearchTarget,
  centralHub,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
  readonly centralHub: CentralHubConfig;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const search = searchableSetting("microsandbox-hub");

  const statusQuery = useEnvironmentQuery(hubQueries.status({ environmentId, input: {} }), m);
  const environmentsQuery = useEnvironmentQuery(
    hubQueries.listEnvironments({ environmentId, input: {} }),
    m,
  );
  const threadsQuery = useEnvironmentQuery(
    hubQueries.listThreads({ environmentId, input: { limit: 50 } }),
    m,
  );
  const runSearch = useAtomCommand(hubCommands.search, {
    label: "hub search",
    reportFailure: false,
  });
  const getThread = useAtomCommand(hubCommands.getThread, {
    label: "hub get thread",
    reportFailure: false,
  });

  const [envFilter, setEnvFilter] = useState<HubEnvironmentFilter>("all");
  const [threadEnvFilter, setThreadEnvFilter] = useState<string>("all");
  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState<string | null>(null);
  const [searchPending, setSearchPending] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchHits, setSearchHits] = useState<ReadonlyArray<HubSearchHit> | null>(null);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewDetail, setPreviewDetail] = useState<HubThreadDetail | null>(null);

  const refreshAll = () => {
    statusQuery.refresh();
    environmentsQuery.refresh();
    threadsQuery.refresh();
  };

  const handleSearch = async () => {
    const trimmed = searchInput.trim();
    if (trimmed.length === 0) {
      setActiveQuery(null);
      setSearchHits(null);
      setSearchError(null);
      return;
    }
    setSearchPending(true);
    setSearchError(null);
    const result = await runSearch({
      environmentId,
      input: {
        query: trimmed,
        ...(threadEnvFilter !== "all" ? { environmentId: threadEnvFilter } : {}),
        limit: 30,
      },
    });
    setSearchPending(false);
    if (result._tag === "Success") {
      setActiveQuery(trimmed);
      setSearchHits(result.value.hits);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setSearchError(
        atomCommandFailureMessage(result, m) ??
          (failure instanceof Error ? failure.message : gt`Hub search failed.`),
      );
    }
  };

  const clearSearch = () => {
    setSearchInput("");
    setActiveQuery(null);
    setSearchHits(null);
    setSearchError(null);
  };

  const openThreadPreview = async (targetEnvironmentId: string, threadId: string) => {
    setPreviewOpen(true);
    setPreviewPending(true);
    setPreviewError(null);
    setPreviewDetail(null);
    const result = await getThread({
      environmentId,
      input: { environmentId: targetEnvironmentId, threadId },
    });
    setPreviewPending(false);
    if (result._tag === "Success") {
      setPreviewDetail(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setPreviewError(
        atomCommandFailureMessage(result, m) ??
          (failure instanceof Error ? failure.message : gt`Could not load thread details.`),
      );
    }
  };

  const hubStatus = statusQuery.data;
  const hubEnvironments = environmentsQuery.data ?? [];
  const visibleEnvironments = filterAndSortHubEnvironments(hubEnvironments, envFilter);
  const visibleThreads = filterAndSortHubThreads(threadsQuery.data?.threads ?? [], {
    environmentId: threadEnvFilter === "all" ? null : threadEnvFilter,
  });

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

  return (
    <>
      <SettingsSection
        {...(isSearchTarget ? { id: search.id } : {})}
        title={sectionTitle}
        headerAction={
          <Button size="xs" variant="outline" onClick={refreshAll}>
            <RefreshCwIcon className="size-3.5" />
            <T>Refresh</T>
          </Button>
        }
      >
        <div className="space-y-4 px-3 py-3 sm:px-4">
          {statusQuery.error ? (
            <Alert variant="warning" size="compact">
              <AlertTitle>{gt`Central hub status unavailable`}</AlertTitle>
              <AlertDescription>{statusQuery.error}</AlertDescription>
            </Alert>
          ) : hubStatus ? (
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  <T>Role</T>
                </p>
                <p className="mt-0.5 text-sm font-medium capitalize text-foreground">
                  {hubStatus.role}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  <T>Mode</T>
                </p>
                <p className="mt-0.5 text-sm font-medium capitalize text-foreground">
                  {hubStatus.mode}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  <T>Environments</T>
                </p>
                <p className="mt-0.5 font-mono text-sm font-medium text-foreground">
                  {hubStatus.onlineCount} / {hubStatus.environmentCount}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  <T>Indexed threads</T>
                </p>
                <p className="mt-0.5 font-mono text-sm font-medium text-foreground">
                  {hubStatus.threadCount}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground" role="status">
              <T>Loading hub status…</T>
            </p>
          )}
        </div>

        <CentralHubConfigForm
          key={`${environmentId}:${centralHub.mode}:${centralHub.hubUrl}:${centralHub.syncEnabled}:${centralHub.heartbeatIntervalSec}`}
          environmentId={environmentId}
          centralHub={centralHub}
        />

        <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">
              <T>Connected & offline sandboxes</T>
            </h3>
            <Select
              value={envFilter}
              onValueChange={(value) => {
                if (value !== null) setEnvFilter(value as HubEnvironmentFilter);
              }}
            >
              <SelectTrigger size="xs" className="w-36" aria-label={gt`Filter hub environments`}>
                <SelectValue>
                  {envFilter === "all"
                    ? gt`All`
                    : envFilter === "online"
                      ? gt`Online`
                      : gt`Offline & stopped`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="all">
                  {gt`All`}
                </SelectItem>
                <SelectItem hideIndicator value="online">
                  {gt`Online`}
                </SelectItem>
                <SelectItem hideIndicator value="inactive">
                  {gt`Offline & stopped`}
                </SelectItem>
              </SelectPopup>
            </Select>
          </div>

          {environmentsQuery.error ? (
            <p className="text-xs text-destructive">{environmentsQuery.error}</p>
          ) : environmentsQuery.isPending && !environmentsQuery.data ? (
            <p className="text-xs text-muted-foreground" role="status">
              <T>Loading hub environments…</T>
            </p>
          ) : visibleEnvironments.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No hub environments match this filter.</T>
            </p>
          ) : (
            <div className="divide-y divide-border/50 rounded-xl border border-border/70">
              {visibleEnvironments.map((environment) => {
                const badge = formatHubEnvironmentStatusBadge(environment.status, m);
                return (
                  <div key={environment.environmentId} className={ITEM_ROW_CLASSNAME}>
                    <div className={ITEM_ROW_INNER_CLASSNAME}>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className="text-sm font-medium text-foreground"
                            dir={textDirection(environment.label)}
                          >
                            {environment.label}
                          </span>
                          <Badge size="sm" variant={badge.variant}>
                            {badge.label}
                          </Badge>
                          <Badge size="sm" variant="outline">
                            {environment.role}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {environment.sandboxName
                            ? `${gt`Sandbox:`} ${environment.sandboxName} · `
                            : ""}
                          {gt`Seq`} {environment.lastSyncedSequence} · {gt`Last seen`}{" "}
                          {formatTimestamp(environment.lastSeenAt)}
                        </p>
                        {environment.endpointUrl ? (
                          <p className="truncate font-mono text-xs text-muted-foreground/80">
                            {environment.endpointUrl}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">
              <T>Cross-sandbox thread browser</T>
            </h3>
            <Select
              value={threadEnvFilter}
              onValueChange={(value) => {
                if (typeof value === "string") setThreadEnvFilter(value);
              }}
            >
              <SelectTrigger
                size="xs"
                className="w-44"
                aria-label={gt`Filter threads by environment`}
              >
                <SelectValue>
                  {threadEnvFilter === "all"
                    ? gt`All environments`
                    : (hubEnvironments.find((e) => e.environmentId === threadEnvFilter)?.label ??
                      threadEnvFilter)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="all">
                  {gt`All environments`}
                </SelectItem>
                {hubEnvironments.map((environment) => (
                  <SelectItem
                    hideIndicator
                    key={environment.environmentId}
                    value={environment.environmentId}
                  >
                    <span dir={textDirection(environment.label)}>{environment.label}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSearch();
            }}
          >
            <Input
              size="sm"
              type="search"
              placeholder={gt`Full-text search threads and messages…`}
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
            <Button size="sm" type="submit" disabled={searchPending}>
              {searchPending ? <Spinner size="sm" /> : <SearchIcon className="size-3.5" />}
              <T>Search</T>
            </Button>
            {activeQuery !== null ? (
              <Button size="sm" variant="ghost" type="button" onClick={clearSearch}>
                <XIcon className="size-3.5" />
                <T>Clear</T>
              </Button>
            ) : null}
          </form>

          {searchError ? <p className="text-xs text-destructive">{searchError}</p> : null}

          {activeQuery !== null && searchHits !== null ? (
            searchHits.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt`No search results for "${activeQuery}".`}
              </p>
            ) : (
              <div className="divide-y divide-border/50 rounded-xl border border-border/70">
                {searchHits.map((hit) => {
                  const badge = formatHubEnvironmentStatusBadge(hit.environmentStatus);
                  return (
                    <button
                      key={`${hit.environmentId}:${hit.threadId}:${hit.messageId ?? "title"}`}
                      type="button"
                      className="flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-accent/40 sm:px-4"
                      onClick={() => void openThreadPreview(hit.environmentId, hit.threadId)}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {hit.threadTitle || hit.threadId}
                        </span>
                        <Badge size="sm" variant={badge.variant}>
                          {hit.environmentLabel}
                        </Badge>
                      </div>
                      <p className="line-clamp-2 text-xs text-muted-foreground">{hit.snippet}</p>
                    </button>
                  );
                })}
              </div>
            )
          ) : threadsQuery.error ? (
            <p className="text-xs text-destructive">{threadsQuery.error}</p>
          ) : threadsQuery.isPending && !threadsQuery.data ? (
            <p className="text-xs text-muted-foreground" role="status">
              <T>Loading synced threads…</T>
            </p>
          ) : visibleThreads.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No synced threads indexed yet.</T>
            </p>
          ) : (
            <div className="divide-y divide-border/50 rounded-xl border border-border/70">
              {visibleThreads.map((thread) => {
                const envBadge = formatHubEnvironmentStatusBadge(thread.environmentStatus);
                return (
                  <button
                    key={`${thread.environmentId}:${thread.threadId}`}
                    type="button"
                    className="flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-accent/40 sm:px-4"
                    onClick={() => void openThreadPreview(thread.environmentId, thread.threadId)}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {thread.title || thread.threadId}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge size="sm" variant="outline">
                          {thread.status}
                        </Badge>
                        <Badge size="sm" variant={envBadge.variant}>
                          {thread.environmentLabel}
                        </Badge>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {thread.messageCount} {gt`messages`}
                      {thread.branch ? ` · ${thread.branch}` : ""}
                      {thread.model ? ` · ${thread.model}` : ""} ·{" "}
                      {formatTimestamp(thread.updatedAt)}
                    </p>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </SettingsSection>

      <Sheet open={previewOpen} onOpenChange={setPreviewOpen}>
        <SheetPopup side="right" className="max-w-xl">
          <SheetHeader>
            <SheetTitle>{previewDetail?.thread.title || gt`Thread preview`}</SheetTitle>
            <SheetDescription>
              {previewDetail
                ? `${previewDetail.environment.label} · ${previewDetail.messages.length} ${gt`messages`} · ${previewDetail.runs.length} ${gt`runs`}`
                : gt`Read-only snapshot synced to the central session hub.`}
            </SheetDescription>
          </SheetHeader>
          <ScrollArea className="min-h-0 flex-1">
            <div className="px-6 pb-6">
              {previewPending ? (
                <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                  <Spinner size="sm" />
                  <T>Loading thread…</T>
                </div>
              ) : previewError ? (
                <Alert variant="error" size="compact">
                  <AlertDescription>{previewError}</AlertDescription>
                </Alert>
              ) : previewDetail ? (
                <div className="space-y-4">
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Badge size="sm" variant="outline">
                      {previewDetail.thread.status}
                    </Badge>
                    {previewDetail.thread.model ? (
                      <Badge size="sm" variant="secondary">
                        {previewDetail.thread.model}
                      </Badge>
                    ) : null}
                    {previewDetail.thread.branch ? (
                      <Badge size="sm" variant="outline">
                        {previewDetail.thread.branch}
                      </Badge>
                    ) : null}
                    <Badge size="sm" variant="secondary">
                      {previewDetail.providerSessions.length} {gt`sessions`}
                    </Badge>
                    <Badge size="sm" variant="secondary">
                      {previewDetail.turnItems.length} {gt`items`}
                    </Badge>
                  </div>

                  {previewDetail.messages.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>No messages synced for this thread.</T>
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {previewDetail.messages.map((message) => (
                        <div
                          key={message.messageId}
                          className="rounded-lg border border-border/70 bg-muted/20 p-3"
                        >
                          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                            <span className="font-medium uppercase">{message.role}</span>
                            <span>{formatTimestamp(message.createdAt)}</span>
                          </div>
                          <p className="whitespace-pre-wrap text-xs text-foreground">
                            {message.text}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </ScrollArea>
        </SheetPopup>
      </Sheet>
    </>
  );
}

function CentralHubConfigForm({
  environmentId,
  centralHub,
}: {
  readonly environmentId: EnvironmentId;
  readonly centralHub: CentralHubConfig;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<CentralHubDraft>(() => draftFromCentralHubConfig(centralHub));
  const [saving, setSaving] = useState(false);
  const tokenState = describeHubTokenState(centralHub);
  const validation = buildCentralHubSettingsPatch(draft, centralHub, m);

  const handleSave = () => {
    if (!validation.valid || !validation.patch) return;
    setSaving(true);
    updateSettings(validation.patch, {
      onSaved: () => {
        setSaving(false);
        toastManager.add({ type: "success", title: gt`Central hub settings saved` });
      },
      onFailed: () => setSaving(false),
    });
  };

  return (
    <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Hub mode</T>
          </span>
          <Select
            value={draft.mode}
            onValueChange={(value) => {
              if (value !== null) {
                setDraft((current) => ({ ...current, mode: value as CentralHubMode }));
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full" aria-label={gt`Hub mode`}>
              <SelectValue>{hubModeLabel(draft.mode, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {CENTRAL_HUB_MODES.map((mode) => (
                <SelectItem hideIndicator key={mode} value={mode}>
                  {hubModeLabel(mode, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Hub URL</T>
          </span>
          <Input
            size="sm"
            font="mono"
            placeholder="https://hub.internal:3773"
            value={draft.hubUrl}
            onChange={(event) =>
              setDraft((current) => ({ ...current, hubUrl: event.target.value }))
            }
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Heartbeat (sec)</T>
          </span>
          <Input
            size="sm"
            type="number"
            min={1}
            max={3600}
            value={draft.heartbeatIntervalSec}
            onChange={(event) =>
              setDraft((current) => ({ ...current, heartbeatIntervalSec: event.target.value }))
            }
          />
        </label>

        <div className="flex items-end justify-between gap-2 pb-1">
          <div className="space-y-1">
            <span className="block text-xs font-medium text-muted-foreground">
              <T>Sync enabled</T>
            </span>
            <Switch
              checked={draft.syncEnabled}
              onCheckedChange={(syncEnabled) =>
                setDraft((current) => ({ ...current, syncEnabled }))
              }
              aria-label={gt`Sync enabled`}
            />
          </div>
          <Badge size="sm" variant={tokenState === "none" ? "secondary" : "outline"}>
            {tokenState === "secret-ref"
              ? gt`Token: secret ref`
              : tokenState === "configured"
                ? gt`Token: configured`
                : gt`Token: not set`}
          </Badge>
        </div>
      </div>

      {validation.error ? <p className="text-xs text-destructive">{validation.error}</p> : null}

      <div className="flex justify-end">
        <Button size="sm" disabled={saving || !validation.valid} onClick={handleSave}>
          {saving ? gt`Saving…` : gt`Save hub settings`}
        </Button>
      </div>
    </div>
  );
}

function MicrosandboxesSection({
  environmentId,
  environmentLabel,
  defaults,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly defaults: MicrosandboxSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const listQuery = useEnvironmentQuery(microsandboxQueries.list({ environmentId, input: {} }), m);
  const canCreate = useAtomValue(microsandboxCommands.create.permissionAtom(environmentId));
  const createCmd = useAtomCommand(microsandboxCommands.create, { reportFailure: false });
  const startCmd = useAtomCommand(microsandboxCommands.start, { reportFailure: false });
  const stopCmd = useAtomCommand(microsandboxCommands.stop, { reportFailure: false });
  const pauseCmd = useAtomCommand(microsandboxCommands.pause, { reportFailure: false });
  const resumeCmd = useAtomCommand(microsandboxCommands.resume, { reportFailure: false });
  const destroyCmd = useAtomCommand(microsandboxCommands.destroy, { reportFailure: false });
  const checkpointCmd = useAtomCommand(microsandboxCommands.checkpoint, { reportFailure: false });
  const forkCmd = useAtomCommand(microsandboxCommands.fork, { reportFailure: false });

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState<MicrosandboxCreateFormState>(() =>
    defaultMicrosandboxCreateForm(defaults),
  );
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busySandboxId, setBusySandboxId] = useState<string | null>(null);

  const [checkpointTarget, setCheckpointTarget] = useState<MicrosandboxRecord | null>(null);
  const [checkpointName, setCheckpointName] = useState("");
  const [forkTarget, setForkTarget] = useState<MicrosandboxRecord | null>(null);
  const [forkName, setForkName] = useState("");

  const createValidation = buildMicrosandboxSpec(form);

  const runSandboxAction = async <A, E>(
    sandboxId: string,
    label: string,
    execute: () => Promise<AtomCommandResult<A, E>>,
  ) => {
    setBusySandboxId(sandboxId);
    setActionError(null);
    const result = await execute();
    setBusySandboxId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: label });
      listQuery.refresh();
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setActionError(
        atomCommandFailureMessage(result, m) ??
          (failure instanceof Error ? failure.message : gt`Sandbox operation failed.`),
      );
    }
    return false;
  };

  const handleCreate = async () => {
    if (!createValidation.valid || !createValidation.spec) return;
    setCreating(true);
    setActionError(null);
    const result = await createCmd({
      environmentId,
      input: createValidation.spec,
    });
    setCreating(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Created microsandbox ${result.value.name}`,
      });
      setForm(defaultMicrosandboxCreateForm(defaults));
      setCreateOpen(false);
      listQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setActionError(
        atomCommandFailureMessage(result, m) ??
          (failure instanceof Error ? failure.message : gt`Could not create microsandbox.`),
      );
    }
  };

  const handleDestroy = async (sandbox: MicrosandboxRecord) => {
    const confirmed = await requestConfirmDialog(
      gt`Permanently destroy microsandbox "${sandbox.name}"? Persistent volumes remain unless removed on the host.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await runSandboxAction(sandbox.id, gt`Destroyed ${sandbox.name}`, () =>
      destroyCmd({ environmentId, input: { id: sandbox.id } }),
    );
  };

  const handleCheckpointSubmit = async () => {
    const trimmed = checkpointName.trim();
    if (!checkpointTarget || trimmed.length === 0) return;
    const target = checkpointTarget;
    const ok = await runSandboxAction(target.id, gt`Checkpointed ${target.name}`, () =>
      checkpointCmd({ environmentId, input: { id: target.id, name: trimmed } }),
    );
    if (ok) {
      setCheckpointTarget(null);
      setCheckpointName("");
    }
  };

  const handleForkSubmit = async () => {
    const trimmed = forkName.trim();
    if (!forkTarget || trimmed.length === 0) return;
    const target = forkTarget;
    const ok = await runSandboxAction(target.id, gt`Forked ${trimmed}`, () =>
      forkCmd({ environmentId, input: { id: target.id, name: trimmed, autoStart: false } }),
    );
    if (ok) {
      setForkTarget(null);
      setForkName("");
    }
  };

  const sandboxes = listQuery.data ?? [];
  const sectionTitle =
    environmentLabel === null ? (
      gt`Persistent Microsandboxes`
    ) : (
      <>
        {gt`Persistent Microsandboxes`}
        {" · "}
        <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
      </>
    );

  return (
    <>
      <SettingsSection
        title={sectionTitle}
        headerAction={
          <div className="flex items-center gap-2">
            <Button size="xs" variant="outline" onClick={() => listQuery.refresh()}>
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh</T>
            </Button>
            {canCreate ? (
              <Button
                size="xs"
                variant={createOpen ? "outline" : "default"}
                onClick={() => setCreateOpen((open) => !open)}
              >
                <PlusIcon className="size-3.5" />
                {createOpen ? gt`Cancel` : gt`New microsandbox`}
              </Button>
            ) : null}
          </div>
        }
      >
        {actionError ? (
          <div className="px-3 pt-3 sm:px-4">
            <Alert variant="error" size="compact">
              <AlertDescription>{actionError}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {createOpen ? (
          <div className="space-y-3 border-b border-border/50 bg-muted/15 px-3 py-3 sm:px-4">
            <h3 className="text-sm font-medium text-foreground">
              <T>Create persistent microsandbox</T>
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Name</T>
                </span>
                <Input
                  size="sm"
                  placeholder="dev-sandbox-1"
                  value={form.name}
                  onChange={(event) => setForm((c) => ({ ...c, name: event.target.value }))}
                />
                {createValidation.fieldErrors.name ? (
                  <p className="text-xs text-destructive">{createValidation.fieldErrors.name}</p>
                ) : null}
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Image</T>
                </span>
                <Input
                  size="sm"
                  font="mono"
                  placeholder="microsandbox/node:22"
                  value={form.image}
                  onChange={(event) => setForm((c) => ({ ...c, image: event.target.value }))}
                />
                {createValidation.fieldErrors.image ? (
                  <p className="text-xs text-destructive">{createValidation.fieldErrors.image}</p>
                ) : null}
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Workdir</T>
                </span>
                <Input
                  size="sm"
                  font="mono"
                  placeholder="/workspace"
                  value={form.workdir}
                  onChange={(event) => setForm((c) => ({ ...c, workdir: event.target.value }))}
                />
                {createValidation.fieldErrors.workdir ? (
                  <p className="text-xs text-destructive">{createValidation.fieldErrors.workdir}</p>
                ) : null}
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>CPUs</T>
                </span>
                <Input
                  size="sm"
                  type="number"
                  min={1}
                  max={128}
                  value={form.cpus}
                  onChange={(event) => setForm((c) => ({ ...c, cpus: event.target.value }))}
                />
                {createValidation.fieldErrors.cpus ? (
                  <p className="text-xs text-destructive">{createValidation.fieldErrors.cpus}</p>
                ) : null}
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Memory (MiB)</T>
                </span>
                <Input
                  size="sm"
                  type="number"
                  min={128}
                  max={1048576}
                  value={form.memoryMiB}
                  onChange={(event) => setForm((c) => ({ ...c, memoryMiB: event.target.value }))}
                />
                {createValidation.fieldErrors.memoryMiB ? (
                  <p className="text-xs text-destructive">
                    {createValidation.fieldErrors.memoryMiB}
                  </p>
                ) : null}
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Network mode</T>
                </span>
                <Select
                  value={form.networkMode}
                  onValueChange={(value) => {
                    if (value !== null) {
                      setForm((c) => ({ ...c, networkMode: value as MicrosandboxNetworkMode }));
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-full" aria-label={gt`Sandbox network mode`}>
                    <SelectValue>{networkLabel(form.networkMode, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {MICROSANDBOX_NETWORK_MODES.map((mode) => (
                      <SelectItem hideIndicator key={mode} value={mode}>
                        {networkLabel(mode, gt)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Allow hosts (comma or newline separated)</T>
              </span>
              <Textarea
                rows={2}
                size="sm"
                placeholder={gt`registry.npmjs.org, github.com`}
                value={form.allowHostsText}
                onChange={(event) => setForm((c) => ({ ...c, allowHostsText: event.target.value }))}
              />
            </label>

            <div className="flex flex-wrap gap-6">
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Switch
                  size="sm"
                  checked={form.persistent}
                  onCheckedChange={(persistent) => setForm((c) => ({ ...c, persistent }))}
                />
                <T>Persistent</T>
              </label>
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Switch
                  size="sm"
                  checked={form.autoStartT3}
                  onCheckedChange={(autoStartT3) => setForm((c) => ({ ...c, autoStartT3 }))}
                />
                <T>Auto-start T3</T>
              </label>
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Switch
                  size="sm"
                  checked={form.autoPairPeerLink}
                  onCheckedChange={(autoPairPeerLink) =>
                    setForm((c) => ({ ...c, autoPairPeerLink }))
                  }
                />
                <T>Auto-pair peer link</T>
              </label>
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Switch
                  size="sm"
                  checked={form.syncToHub}
                  onCheckedChange={(syncToHub) => setForm((c) => ({ ...c, syncToHub }))}
                />
                <T>Sync to hub</T>
              </label>
            </div>

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => setCreateOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={creating || !createValidation.valid}
                onClick={() => void handleCreate()}
              >
                {creating ? <Spinner size="sm" /> : null}
                {creating ? gt`Creating…` : gt`Create microsandbox`}
              </Button>
            </div>
          </div>
        ) : null}

        {listQuery.error ? (
          <SettingsRow title={gt`Could not load microsandboxes`} description={listQuery.error} />
        ) : listQuery.isPending && !listQuery.data ? (
          <SettingsRow title={gt`Loading microsandboxes…`} role="status" />
        ) : sandboxes.length === 0 ? (
          <SettingsRow
            title={gt`No microsandboxes`}
            description={gt`Create a persistent microVM to run isolated T3 Code agent environments.`}
          />
        ) : (
          sandboxes.map((sandbox) => {
            const badge = formatMicrosandboxStatusBadge(sandbox.status, m);
            const busy = busySandboxId === sandbox.id;
            const canStart =
              sandbox.status === "created" ||
              sandbox.status === "stopped" ||
              sandbox.status === "crashed";
            const canStop = sandbox.status === "running" || sandbox.status === "starting";
            const canPause = sandbox.status === "running";
            const canResume = sandbox.status === "paused";

            return (
              <div key={sandbox.id} className={ITEM_ROW_CLASSNAME}>
                <div className={ITEM_ROW_INNER_CLASSNAME}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="text-sm font-medium text-foreground"
                        dir={textDirection(sandbox.name)}
                      >
                        {sandbox.name}
                      </span>
                      <Badge size="sm" variant={badge.variant}>
                        {badge.label}
                      </Badge>
                      <Badge size="sm" variant="outline">
                        {sandbox.driverKind}
                      </Badge>
                      {sandbox.peerLinked ? (
                        <Badge size="sm" variant="info">
                          <Link2Icon className="size-3" />
                          {gt`Peer linked`}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-mono">{sandbox.image}</span> ·{" "}
                      {formatMicrosandboxResources(sandbox)}
                      {sandbox.volumes.length > 0
                        ? ` · ${sandbox.volumes.length} ${gt`volumes`}`
                        : ""}
                    </p>
                    {sandbox.hostEndpoint ? (
                      <p className="truncate font-mono text-xs text-muted-foreground/80">
                        {sandbox.hostEndpoint}
                      </p>
                    ) : null}
                    {sandbox.lastError ? (
                      <p className="text-xs text-destructive">{sandbox.lastError}</p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canStart ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void runSandboxAction(sandbox.id, gt`Started ${sandbox.name}`, () =>
                            startCmd({ environmentId, input: { id: sandbox.id } }),
                          )
                        }
                      >
                        <PlayIcon className="size-3.5" />
                        <T>Start</T>
                      </Button>
                    ) : null}
                    {canStop ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void runSandboxAction(sandbox.id, gt`Stopped ${sandbox.name}`, () =>
                            stopCmd({ environmentId, input: { id: sandbox.id } }),
                          )
                        }
                      >
                        <SquareIcon className="size-3.5" />
                        <T>Stop</T>
                      </Button>
                    ) : null}
                    {canPause ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void runSandboxAction(sandbox.id, gt`Paused ${sandbox.name}`, () =>
                            pauseCmd({ environmentId, input: { id: sandbox.id } }),
                          )
                        }
                      >
                        <PauseIcon className="size-3.5" />
                        <T>Pause</T>
                      </Button>
                    ) : null}
                    {canResume ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void runSandboxAction(sandbox.id, gt`Resumed ${sandbox.name}`, () =>
                            resumeCmd({ environmentId, input: { id: sandbox.id } }),
                          )
                        }
                      >
                        <PlayIcon className="size-3.5" />
                        <T>Resume</T>
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setCheckpointTarget(sandbox);
                        setCheckpointName("");
                      }}
                    >
                      <CameraIcon className="size-3.5" />
                      <T>Checkpoint</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setForkTarget(sandbox);
                        setForkName(`${sandbox.name}-fork`);
                      }}
                    >
                      <GitForkIcon className="size-3.5" />
                      <T>Fork</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() => void handleDestroy(sandbox)}
                    >
                      <Trash2Icon className="size-3.5" />
                      <T>Destroy</T>
                    </Button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </SettingsSection>

      <Dialog
        open={checkpointTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCheckpointTarget(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{gt`Checkpoint microsandbox`}</DialogTitle>
            <DialogDescription>
              {gt`Save a named snapshot of "${checkpointTarget?.name ?? ""}".`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              size="sm"
              placeholder="before-refactor"
              value={checkpointName}
              onChange={(event) => setCheckpointName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              disabled={checkpointName.trim().length === 0 || busySandboxId !== null}
              onClick={() => void handleCheckpointSubmit()}
            >
              <T>Create checkpoint</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={forkTarget !== null}
        onOpenChange={(open) => {
          if (!open) setForkTarget(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{gt`Fork microsandbox`}</DialogTitle>
            <DialogDescription>
              {gt`Create a new sandbox forked from "${forkTarget?.name ?? ""}".`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              size="sm"
              placeholder="sandbox-fork"
              value={forkName}
              onChange={(event) => setForkName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              disabled={forkName.trim().length === 0 || busySandboxId !== null}
              onClick={() => void handleForkSubmit()}
            >
              <T>Fork sandbox</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function MicrosandboxDefaultsSection({
  environmentId,
  environmentLabel,
  defaults,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly defaults: MicrosandboxSettings;
}) {
  const gt = useGT();
  const title =
    environmentLabel === null ? (
      gt`Microsandbox Defaults`
    ) : (
      <>
        {gt`Microsandbox Defaults`}
        {" · "}
        <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
      </>
    );

  return (
    <SettingsSection title={title}>
      <MicrosandboxDefaultsForm
        key={`${environmentId}:${defaults.enabled}:${defaults.driver}:${defaults.defaultImage}:${defaults.defaultCpus}:${defaults.defaultMemoryMiB}:${defaults.defaultPersistent}:${defaults.autoPairPeerLinks}`}
        environmentId={environmentId}
        defaults={defaults}
      />
    </SettingsSection>
  );
}

function MicrosandboxDefaultsForm({
  environmentId,
  defaults,
}: {
  readonly environmentId: EnvironmentId;
  readonly defaults: MicrosandboxSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<MicrosandboxDefaultsDraft>(() =>
    draftFromMicrosandboxSettings(defaults),
  );
  const [saving, setSaving] = useState(false);

  const validation = buildMicrosandboxSettingsPatch(draft, defaults, m);

  const handleSave = () => {
    if (!validation.valid || !validation.patch) return;
    setSaving(true);
    updateSettings(validation.patch, {
      onSaved: () => {
        setSaving(false);
        toastManager.add({ type: "success", title: gt`Microsandbox defaults saved` });
      },
      onFailed: () => setSaving(false),
    });
  };

  return (
    <>
      <SettingsRow
        title={gt`Enable microsandboxes`}
        description={gt`Allow creating and managing persistent microsandbox VMs on this environment.`}
        control={
          <Switch
            checked={draft.enabled}
            onCheckedChange={(enabled) => setDraft((c) => ({ ...c, enabled }))}
            aria-label={gt`Enable microsandboxes`}
          />
        }
      />
      <SettingsRow
        title={gt`Driver`}
        description={gt`Runtime driver used to manage microsandboxes.`}
        control={
          <Select
            value={draft.driver}
            onValueChange={(value) => {
              if (value !== null) {
                setDraft((c) => ({ ...c, driver: value as MicrosandboxDriver }));
              }
            }}
          >
            <SelectTrigger size="sm" className="w-44" aria-label={gt`Microsandbox driver`}>
              <SelectValue>{driverLabel(draft.driver, gt)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {MICROSANDBOX_DRIVERS.map((driver) => (
                <SelectItem hideIndicator key={driver} value={driver}>
                  {driverLabel(driver, gt)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Default image`}
        description={gt`Default container or VM image pre-filled when creating a new sandbox.`}
        control={
          <Input
            size="sm"
            font="mono"
            className="w-60"
            value={draft.defaultImage}
            onChange={(event) => setDraft((c) => ({ ...c, defaultImage: event.target.value }))}
          />
        }
      />
      <SettingsRow
        title={gt`Default CPUs`}
        description={gt`Default vCPU allocation for new sandboxes (1–128).`}
        control={
          <Input
            size="sm"
            type="number"
            min={1}
            max={128}
            className="w-28"
            value={draft.defaultCpus}
            onChange={(event) => setDraft((c) => ({ ...c, defaultCpus: event.target.value }))}
          />
        }
      />
      <SettingsRow
        title={gt`Default memory (MiB)`}
        description={gt`Default RAM allocation for new sandboxes (128–1048576 MiB).`}
        control={
          <Input
            size="sm"
            type="number"
            min={128}
            max={1048576}
            className="w-32"
            value={draft.defaultMemoryMiB}
            onChange={(event) => setDraft((c) => ({ ...c, defaultMemoryMiB: event.target.value }))}
          />
        }
      />
      <SettingsRow
        title={gt`Default persistent storage`}
        description={gt`Keep sandbox root filesystem and volumes across restarts by default.`}
        control={
          <Switch
            checked={draft.defaultPersistent}
            onCheckedChange={(defaultPersistent) => setDraft((c) => ({ ...c, defaultPersistent }))}
            aria-label={gt`Default persistent storage`}
          />
        }
      />
      <SettingsRow
        title={gt`Auto-pair peer links`}
        description={gt`Automatically pair newly bootstrapped sandboxes with this environment via peer links.`}
        control={
          <Switch
            checked={draft.autoPairPeerLinks}
            onCheckedChange={(autoPairPeerLinks) => setDraft((c) => ({ ...c, autoPairPeerLinks }))}
            aria-label={gt`Auto-pair peer links`}
          />
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 sm:px-4">
        <p className="text-xs text-destructive">{validation.error ?? ""}</p>
        <Button size="sm" disabled={saving || !validation.valid} onClick={handleSave}>
          {saving ? gt`Saving…` : gt`Save defaults`}
        </Button>
      </div>
    </>
  );
}
