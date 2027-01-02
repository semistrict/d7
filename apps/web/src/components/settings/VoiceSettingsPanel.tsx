import { ReadAloudSettingsSection } from "./ReadAloudSettingsSection";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_REALTIME_VOICE_MODEL,
  DEFAULT_REALTIME_VOICE_NAME,
  DEFAULT_REALTIME_VOICE_PROVIDER,
  DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS,
  DEFAULT_REALTIME_VOICE_SPEECH_RATE,
  DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  REALTIME_VOICE_MODEL_LABELS,
  REALTIME_VOICE_NAME_LABELS,
  REALTIME_VOICE_PROVIDERS,
  REALTIME_VOICE_PROVIDER_LABELS,
  REALTIME_VOICE_SPEECH_EAGERNESS_LABELS,
  REALTIME_VOICE_SPEECH_EAGERNESS_LEVELS,
  REALTIME_VOICE_SPEECH_RATE_PRESETS,
  REALTIME_VOICE_THINKING_LEVELS,
  REALTIME_VOICE_THINKING_LEVEL_LABELS,
  type RealtimeVoiceModel,
  type RealtimeVoiceName,
  type RealtimeVoiceProvider,
  type RealtimeVoiceSpeechEagerness,
  type RealtimeVoiceThinkingLevel,
  clampRealtimeVoiceSpeechRate,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
  realtimeVoiceModelsForProvider,
  realtimeVoiceNamesForProvider,
} from "@t3tools/contracts/realtimeVoice";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import type { VoiceShortcutMode } from "@t3tools/contracts/settings";
import {
  type CloudSpeechProvider,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCustomWords,
} from "@t3tools/contracts/speech";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import { cloudSpeechLanguages } from "@t3tools/shared/speech";
import { KeyRoundIcon, PlusIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { textDirection } from "~/textDirection";
import {
  listAudioInputs,
  updateMicrophoneOrder,
  type BrowserMicrophone,
} from "../../speech/browserMicrophones";
import {
  microphoneOrder,
  preferredMicrophoneId,
  rememberMicrophones,
} from "../../speech/microphoneOrder";
import { chooseTranscriptCleanup, useCleanupGrant } from "../../speech/voiceConsent";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { liveVoiceController } from "../../liveVoice/realtimeClient";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useTextGenerationTargets } from "../../textGenerators";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { MicrophoneOrderList } from "./MicrophoneOrderList";
import { MicrophoneTest } from "./MicrophoneTest";
import { CloudVoiceConfiguration } from "./CloudVoiceConfiguration";
import { GoogleRealtimeKeyDialog } from "./GoogleRealtimeKeyDialog";
import { SpeechLanguageSelect } from "./SpeechLanguageSelect";
import { AdvancedSettings } from "./AdvancedSettings";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsInertControl,
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { separateModelSeed, useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ORB_SUBAGENT_AUTO_DRIVER_ORDER: ReadonlyArray<string> = [
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
  "pi",
  "grok",
  "kiro",
  "muse",
];

function resolveAutoOrbSubagentSelection(
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const available = providers.filter(
    (p) => p.enabled && isProviderAvailable(p) && p.driver !== "replay",
  );
  if (available.length === 0) return null;
  const ordered = [...available].toSorted((a, b) => {
    const rankA = ORB_SUBAGENT_AUTO_DRIVER_ORDER.indexOf(a.driver);
    const rankB = ORB_SUBAGENT_AUTO_DRIVER_ORDER.indexOf(b.driver);
    return (rankA === -1 ? 999 : rankA) - (rankB === -1 ? 999 : rankB);
  });
  const chosen = ordered[0]!;
  const preferredModel =
    (chosen.driver === "claudeAgent"
      ? chosen.models.find((m) => /sonnet/i.test(m.slug))?.slug
      : undefined) ??
    DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make(chosen.driver)] ??
    chosen.models.find((m) => !/haiku|mini|nano|flash-lite/i.test(m.slug))?.slug ??
    chosen.models[0]?.slug ??
    "default";
  return { instanceId: chosen.instanceId, model: preferredModel };
}

function OrbSubagentHarnessRow({
  environmentId,
  value,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly value: ModelSelection | null;
}) {
  const gt = useGT();
  const scopedSettings = useScopedSettings();
  const providersByEnv = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environmentId ? providersByEnv.get(environmentId) : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const agentProviders = providers.filter((p) => p.driver !== "replay");
  const instanceEntries = deriveProviderInstanceEntries(agentProviders);
  const autoSelection = resolveAutoOrbSubagentSelection(agentProviders);
  const effectiveSelection = value ?? autoSelection;
  const activeEntry = effectiveSelection
    ? instanceEntries.find((e) => e.instanceId === effectiveSelection.instanceId)
    : undefined;
  const explicitSelectionUnavailable = value !== null && !activeEntry;
  const pickerSelection = activeEntry ? effectiveSelection : autoSelection;
  const pickerEntry = pickerSelection
    ? instanceEntries.find((e) => e.instanceId === pickerSelection.instanceId)
    : undefined;
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    scopedSettings,
    agentProviders,
    pickerSelection?.instanceId ?? null,
    pickerSelection?.model ?? null,
  );

  return (
    <SettingsRow
      title={gt`Subagent harness & model`}
      description={
        explicitSelectionUnavailable
          ? gt`Selected mini-orb harness (${{ instanceId: value.instanceId }}) is currently unavailable. Switch to Auto or choose another available harness.`
          : value === null
            ? gt`Auto (defaults to Claude if available, otherwise another available coding agent). Runs Orb's diagrams, drawings, synth, and extended thinking as mini-orbs in an internal Orb directory.`
            : gt`Coding agent harness and model used for Orb's internal mini-orb subagents (diagrams, drawings, synth, and deep thinking).`
      }
      control={
        pickerSelection && pickerEntry ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={pickerSelection.instanceId}
              model={pickerSelection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onInstanceModelChange={(instanceId, model) => {
                const next = pickModelSelection(pickerSelection, instanceId, model);
                liveVoiceController.setSubagentModelSelection(next);
                void updateClientSettings({ liveVoiceSubagentModelSelection: next });
              }}
            />
            {value !== null ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  liveVoiceController.setSubagentModelSelection(null);
                  void updateClientSettings({ liveVoiceSubagentModelSelection: null });
                }}
              >
                <T>Auto</T>
              </Button>
            ) : (
              <Badge variant="outline">
                <T>Auto</T>
              </Badge>
            )}
          </div>
        ) : value !== null ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            <span className="text-sm text-muted-foreground">
              <T>Unavailable</T>
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                liveVoiceController.setSubagentModelSelection(null);
                void updateClientSettings({ liveVoiceSubagentModelSelection: null });
              }}
            >
              <T>Auto</T>
            </Button>
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            <T>No coding agent harness available.</T>
          </span>
        )
      }
    />
  );
}

function OrbSpeechRateSelect({ value }: { readonly value: number | undefined }) {
  const gt = useGT();
  const currentRate = clampRealtimeVoiceSpeechRate(value ?? DEFAULT_REALTIME_VOICE_SPEECH_RATE);
  const rateOptions = REALTIME_VOICE_SPEECH_RATE_PRESETS.some((preset) => preset === currentRate)
    ? [...REALTIME_VOICE_SPEECH_RATE_PRESETS]
    : [...REALTIME_VOICE_SPEECH_RATE_PRESETS, currentRate].toSorted((a, b) => a - b);
  const formatRateLabel = (rate: number) =>
    rate === 1 ? gt`${{ rate: String(rate) }}× (Normal)` : gt`${{ rate: String(rate) }}×`;
  return (
    <Select
      value={String(currentRate)}
      onValueChange={(nextValue) => {
        if (!nextValue) return;
        const parsed = Number(nextValue);
        if (!Number.isFinite(parsed)) return;
        const applied = liveVoiceController.setSpeechRate(parsed);
        void updateClientSettings({ liveVoiceSpeechRate: applied });
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Orb speaking speed`}>
        <SelectValue>{formatRateLabel(currentRate)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {rateOptions.map((rate) => (
          <SelectItem key={rate} value={String(rate)}>
            {formatRateLabel(rate)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

const SHORTCUT_MODES: Record<VoiceShortcutMode, { label: string | Msg; hint: string }> = {
  auto: {
    label: msg({ context: "dictation shortcut mode" })`Auto`,
    hint: msg("Tap to toggle, hold to talk"),
  },
  hold: {
    label: msg({ context: "dictation shortcut mode: record while the key is held" })`Hold`,
    hint: msg("Record while held"),
  },
  toggle: {
    label: msg({ context: "dictation shortcut mode: tap to start and stop" })`Toggle`,
    hint: msg("Tap to start, tap to stop"),
  },
};
const normalizeTerm = (value: string) => value.replace(/\s+/g, " ").trim().normalize("NFC");
const spellingsOf = (words: SpeechCustomWords) =>
  new Set(
    words.flatMap(({ term, aliases }) =>
      [term, ...aliases].map((spelling) => spelling.toLocaleLowerCase()),
    ),
  );

function DictionaryEditor(props: {
  readonly label: string;
  readonly words: SpeechCustomWords;
  readonly disabled?: boolean;
  readonly onChange: (words: SpeechCustomWords) => void;
}) {
  const gt = useGT();
  const { words, label, disabled = false, onChange } = props;
  const [termDraft, setTermDraft] = useState("");
  const termInputRef = useRef<HTMLTextAreaElement>(null);
  const [aliasDraft, setAliasDraft] = useState<{ term: string; value: string } | null>(null);
  const spellings = spellingsOf(words);
  const seen = new Set(spellings);
  const newTerms = termDraft
    .split(/[,\n]/)
    .map(normalizeTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const canAddTerm =
    !disabled &&
    newTerms.length > 0 &&
    newTerms.every((term) => term.length <= 50) &&
    words.length + newTerms.length <= 100;
  const addTerm = () => {
    if (!canAddTerm) return;
    onChange([...words, ...newTerms.map((term) => ({ term, aliases: [] }))]);
    setTermDraft("");
    termInputRef.current?.focus();
  };
  const addAlias = () => {
    if (!aliasDraft) return;
    const value = normalizeTerm(aliasDraft.value);
    if (!value || value.length > 50 || spellings.has(value.toLocaleLowerCase())) return;
    onChange(
      words.map((entry) =>
        entry.term === aliasDraft.term && entry.aliases.length < 8
          ? { term: entry.term, aliases: [...entry.aliases, value] }
          : entry,
      ),
    );
    setAliasDraft(null);
  };
  return (
    <>
      <div className="flex items-start gap-2">
        {/* One line while empty, so a wrapped placeholder never makes the field taller than Add. */}
        <div className="min-w-0 flex-1 [&_textarea]:placeholder-shown:whitespace-nowrap">
          <Textarea
            ref={termInputRef}
            value={termDraft}
            rows={1}
            maxLength={5_100}
            disabled={disabled}
            placeholder={gt`Add words, separated by commas`}
            aria-label={gt`Add a word or phrase to the ${{ label }}`}
            onChange={(event) => setTermDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              addTerm();
            }}
          />
        </div>
        <Button type="button" variant="outline" disabled={!canAddTerm} onClick={addTerm}>
          <PlusIcon />
          <T>Add</T>
        </Button>
      </div>
      {words.length > 0 ? (
        <ul
          aria-label={gt`${{ label }} entries`}
          className="mt-2.5 flex flex-col gap-1.5 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:flex-wrap"
        >
          {words.map(({ term, aliases }) => (
            <li
              key={term}
              className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 text-xs"
            >
              <bdi dir={textDirection(term)} className="font-medium">
                {term}
              </bdi>
              {aliases.length > 0 ? (
                <span className="text-muted-foreground">
                  ←{" "}
                  {aliases.map((alias, index) => (
                    <Fragment key={alias}>
                      {index > 0 ? ", " : null}
                      <bdi dir={textDirection(alias)}>{alias}</bdi>
                    </Fragment>
                  ))}
                </span>
              ) : null}
              {aliasDraft?.term === term ? (
                <Input
                  autoFocus
                  value={aliasDraft.value}
                  maxLength={50}
                  aria-label={gt`Alias for ${{ term }}`}
                  placeholder={gt`Misspelling`}
                  className="ms-auto w-32"
                  onChange={(event) => setAliasDraft({ term, value: event.target.value })}
                  onBlur={() => setAliasDraft(null)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      // Unmounting the focused input lets the dialog move focus to a control whose
                      // tooltip would swallow the next Esc; the surface keeps Esc closing Settings.
                      event.currentTarget.closest<HTMLElement>("[data-app-modal]")?.focus();
                      setAliasDraft(null);
                    }
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addAlias();
                  }}
                />
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  className="ms-auto"
                  disabled={disabled || aliases.length >= 8}
                  aria-label={gt`Add an alias for ${{ term }}`}
                  onClick={() => setAliasDraft({ term, value: "" })}
                >
                  <T>Alias</T>
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={gt`Remove ${{ term }}`}
                onClick={() => onChange(words.filter((entry) => entry.term !== term))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** Device-saved editor content, locked with the reason its row shows while a project is selected. */
function DeviceEditorLock({ children }: { children: ReactNode }) {
  const { reason } = useSettingsControlLock({ devicePreference: true });
  if (reason === undefined) return children;
  return (
    <SettingsInertControl reason={reason} className="block w-full">
      {children}
    </SettingsInertControl>
  );
}

/** Vocabulary stored on the environment with the project, read by everyone who dictates there. */
function ProjectDictionaryRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const scope = useOptionalSettingsScope();
  const words = useScopedSettings((settings) => settings.speechProjectCustomWords);
  const updateScopedSettings = useUpdateScopedSettings();
  if (scope === null) return null;
  const isProjectScope = scope.scope.kind === "project" || scope.scope.kind === "checkout";
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechProjectCustomWords"]}
      {...setting("speech-project-dictionary")}
      title={isProjectScope ? gt`Project dictionary` : gt`Shared dictionary`}
      description={
        isProjectScope
          ? gt`Used by everyone who dictates in ${{ label: scope.scope.label }}.`
          : gt`Used by everyone who dictates on this environment.`
      }
    >
      <div className="mt-3 pb-2">
        <DictionaryEditor
          label={isProjectScope ? gt`project dictionary` : gt`shared dictionary`}
          words={words}
          disabled={scope.connectedEnvironments.length === 0}
          onChange={(next) => updateScopedSettings({ speechProjectCustomWords: next })}
        />
      </div>
    </SettingsRow>
  );
}

/** Cleanup runs on the draft's environment, so its model is an environment setting there. */
function CleanupModelRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const {
    environment,
    connectedEnvironments,
    configPending,
    targets: scopeTargets,
    target,
  } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [
      settings.speechPostProcessingModelSelection,
      settings.textGenerationModelSelection,
    ],
  });
  const textGenerationProviders = targets.providers;
  const instanceEntries = targets.entries;
  const hasProvider = instanceEntries.some((entry) => entry.enabled && entry.isAvailable);
  const dedicated = settings.speechPostProcessingModelSelection !== null;
  const selection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveSpeechPostProcessingModelSelection(
        settings,
        textGenerationProviders,
      ),
    },
    textGenerationProviders,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationProviders,
    selection.instanceId,
    selection.model,
  );
  const instanceEntry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(
    "speechPostProcessingModelSelection",
    settings,
    instanceEntries,
  );
  const setModel = (next: ReturnType<typeof createModelSelection>) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Cleanup model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ speechPostProcessingModelSelection: next });
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechPostProcessingModelSelection"]}
      {...setting("speech-post-processing-model")}
      title={gt`Cleanup model`}
      description={gt`Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.`}
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            {configPending ? <T>Loading…</T> : <T>Connect an environment first.</T>}
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            {dedicated && (!hasProvider || !instanceEntry) ? (
              <span className="text-sm text-muted-foreground">
                <T>No text generation providers available.</T>
              </span>
            ) : null}
            {dedicated && hasProvider && instanceEntry ? (
              <>
                <ProviderModelPicker
                  environmentId={environment?.environmentId ?? null}
                  activeInstanceId={selection.instanceId}
                  model={selection.model}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  settingLabel={gt`Cleanup model`}
                  getModelDisabledReason={modelDisabledReason}
                  onInstanceModelChange={(instanceId, model) =>
                    setModel(pickModelSelection(selection, instanceId, model, instanceEntries))
                  }
                />
                <TraitsPicker
                  provider={instanceEntry.driverKind}
                  models={instanceEntry.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setModel(createModelSelection(selection.instanceId, selection.model, options))
                  }
                />
              </>
            ) : null}
            <Switch
              checked={dedicated}
              disabled={!dedicated && !hasProvider}
              onCheckedChange={(checked) =>
                updateSettings({
                  speechPostProcessingModelSelection: checked
                    ? separateModelSeed({
                        key: "speechPostProcessingModelSelection",
                        targets: scopeTargets,
                        source: target,
                        settings,
                        providers: textGenerationProviders,
                        entries: instanceEntries,
                        preferred: selection,
                      })
                    : null,
                })
              }
              aria-label={gt`Use a separate cleanup model`}
            />
          </div>
        )
      }
    />
  );
}

/** A titled run of rows inside Advanced; `id` keeps an older section anchor working. */
function AdvancedGroup(props: { title: string; id?: string; children: ReactNode }) {
  return (
    <SettingsSearchTarget id={props.id} role="group" aria-label={props.title}>
      <h3 className="px-3 pt-4 pb-1 text-xs font-semibold text-muted-foreground sm:px-4">
        {props.title}
      </h3>
      <div className="*:not-first:border-t *:not-first:border-border/50">{props.children}</div>
    </SettingsSearchTarget>
  );
}

export function VoiceSettingsPanel() {
  const subsection = useSettingsSubsection();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const cleanupEnabled = useCleanupGrant() !== null;
  const settings = useClientSettings();
  const settingsScope = useOptionalSettingsScope();
  const destination = useVoiceTranscriptionDestination();
  const [pendingCloud, setPendingCloud] = useState<{
    provider: CloudSpeechProvider;
    environmentId: EnvironmentId;
  } | null>(null);
  const [googleRealtimeKeyEnvId, setGoogleRealtimeKeyEnvId] = useState<EnvironmentId | null>(null);
  const { environments } = useEnvironments();
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([]);

  const microphoneRefreshId = useRef(0);
  const refreshMicrophones = useStableCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const requestId = ++microphoneRefreshId.current;
    const devices = await listAudioInputs().catch(() => null);
    if (requestId !== microphoneRefreshId.current) return;
    if (devices === null) {
      setMicrophones([]);
      return;
    }
    setMicrophones(devices);
    updateMicrophoneOrder((order) => rememberMicrophones(order, devices));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to microphone device changes while settings are open
  useEffect(() => {
    queueMicrotask(() => void refreshMicrophones());
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const onChange = () => void refreshMicrophones();
    mediaDevices.addEventListener("devicechange", onChange);
    return () => mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshMicrophones]);

  const order = microphoneOrder(settings);
  const selectedMicrophone = preferredMicrophoneId(order, microphones);
  const cloudEnvironment = environments.find(
    (env) => env.environmentId === pendingCloud?.environmentId,
  );
  const advancedTargetIds = [
    "voice-input",
    "voice-microphone",
    "microphone-test",
    "dictation-shortcut-mode",
    "voice-dictionary",
    "speech-project-dictionary",
    "speech-cleanup-instructions",
    "speech-post-processing-model",
    "speech-correction-word",
  ];

  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "speech-cleanup-instructions": cleanupEnabled ? undefined : "speech-post-processing",
        "speech-post-processing-model":
          cleanupEnabled && settingsScope ? undefined : "speech-post-processing",
        "speech-correction-word": cleanupEnabled ? undefined : "speech-post-processing",
      }}
    >
      <SettingsSection id="live-voice" title={gt`Orb`}>
        <SettingsRow
          title={gt`Show Orb`}
          description={gt`Show Orb for real-time voice sessions, spatial pointing, diagrams, and direct workspace actions.`}
          control={
            <Switch
              aria-label={gt`Show Orb`}
              checked={settings.liveVoiceOrbVisible}
              onCheckedChange={(checked) => {
                if (!checked) {
                  liveVoiceController.stop();
                }
                void updateClientSettings({ liveVoiceOrbVisible: checked });
              }}
            />
          }
        />
        {typeof window !== "undefined" && Boolean(window.desktopBridge?.liveVoiceOrb) ? (
          <SettingsRow
            title={gt`Float on desktop`}
            description={gt`Let Orb float freely outside the window across your desktop and apps.`}
            control={
              <Switch
                aria-label={gt`Float on desktop`}
                checked={settings.liveVoiceDesktopFloat}
                onCheckedChange={(checked) =>
                  void updateClientSettings({ liveVoiceDesktopFloat: checked })
                }
              />
            }
          />
        ) : null}
        {(() => {
          const effectiveOrbProvider: RealtimeVoiceProvider =
            settings.liveVoiceProvider ?? DEFAULT_REALTIME_VOICE_PROVIDER;
          const effectiveOrbModel = normalizeRealtimeVoiceModel(
            effectiveOrbProvider,
            settings.liveVoiceModel ?? DEFAULT_REALTIME_VOICE_MODEL,
          );
          const effectiveOrbVoice = normalizeRealtimeVoiceName(
            effectiveOrbProvider,
            settings.liveVoiceVoice ?? DEFAULT_REALTIME_VOICE_NAME,
          );
          const effectiveThinkingLevel =
            settings.liveVoiceThinkingLevel ?? DEFAULT_REALTIME_VOICE_THINKING_LEVEL;
          const effectiveSpeechEagerness =
            settings.liveVoiceSpeechEagerness ?? DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS;
          const miniOrbEnabled = settings.liveVoiceMiniOrbEnabled ?? true;
          const formatThinkingLevelLabel = (level: RealtimeVoiceThinkingLevel) =>
            !miniOrbEnabled && level === "high"
              ? gt`High (deep reasoning · recommended)`
              : REALTIME_VOICE_THINKING_LEVEL_LABELS[level];

          return (
            <>
              <SettingsRow
                title={gt`Provider`}
                description={gt`Choose between OpenAI GPT-Live (full-duplex audio & video) and Google Gemini Live.`}
                control={
                  <Select
                    value={effectiveOrbProvider}
                    onValueChange={(value) => {
                      if (!value) return;
                      const nextProvider = value as RealtimeVoiceProvider;
                      void updateClientSettings({
                        liveVoiceProvider: nextProvider,
                        liveVoiceModel: normalizeRealtimeVoiceModel(
                          nextProvider,
                          settings.liveVoiceModel,
                        ),
                        liveVoiceVoice: normalizeRealtimeVoiceName(
                          nextProvider,
                          settings.liveVoiceVoice,
                        ),
                      });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Orb provider`}>
                      <SelectValue>
                        {REALTIME_VOICE_PROVIDER_LABELS[effectiveOrbProvider]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {REALTIME_VOICE_PROVIDERS.map((providerId) => (
                        <SelectItem key={providerId} value={providerId}>
                          {REALTIME_VOICE_PROVIDER_LABELS[providerId]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
              <SettingsRow
                title={gt`Realtime model`}
                description={gt`Model used for Orb.`}
                control={
                  <Select
                    value={effectiveOrbModel}
                    onValueChange={(value) => {
                      if (value) {
                        void updateClientSettings({ liveVoiceModel: value as RealtimeVoiceModel });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Realtime model`}>
                      <SelectValue>{REALTIME_VOICE_MODEL_LABELS[effectiveOrbModel]}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {realtimeVoiceModelsForProvider(effectiveOrbProvider).map((modelId) => (
                        <SelectItem key={modelId} value={modelId}>
                          {REALTIME_VOICE_MODEL_LABELS[modelId]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
              {effectiveOrbProvider === "openai" ? (
                <SettingsRow
                  title={gt`Speech eagerness`}
                  description={gt`Controls how quickly GPT-Live jumps in during pauses in full-duplex conversation.`}
                  control={
                    <Select
                      value={effectiveSpeechEagerness}
                      onValueChange={(value) => {
                        if (!value) return;
                        const next = value as RealtimeVoiceSpeechEagerness;
                        liveVoiceController.setSpeechEagerness(next);
                        void updateClientSettings({ liveVoiceSpeechEagerness: next });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Orb speech eagerness`}>
                        <SelectValue>
                          {REALTIME_VOICE_SPEECH_EAGERNESS_LABELS[effectiveSpeechEagerness]}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {REALTIME_VOICE_SPEECH_EAGERNESS_LEVELS.map((level) => (
                          <SelectItem key={level} value={level}>
                            {REALTIME_VOICE_SPEECH_EAGERNESS_LABELS[level]}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  }
                />
              ) : null}
              {effectiveOrbModel === "gemini-4-live" ? (
                <SettingsRow
                  title={gt`Thinking level`}
                  description={
                    miniOrbEnabled
                      ? gt`Controls Gemini 4 Live background reasoning depth for multi-step tools and answers.`
                      : gt`Controls Gemini 4 Live reasoning depth. High is recommended while Mini-Orb is disabled so Orb can handle diagrams, code, and multi-step tools directly.`
                  }
                  control={
                    <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
                      {!miniOrbEnabled && effectiveThinkingLevel !== "high" ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            void updateClientSettings({ liveVoiceThinkingLevel: "high" });
                          }}
                        >
                          <T>Set High (Recommended)</T>
                        </Button>
                      ) : null}
                      <Select
                        value={effectiveThinkingLevel}
                        onValueChange={(value) => {
                          if (value) {
                            void updateClientSettings({
                              liveVoiceThinkingLevel: value as RealtimeVoiceThinkingLevel,
                            });
                          }
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={gt`Orb thinking level`}>
                          <SelectValue>
                            {formatThinkingLevelLabel(effectiveThinkingLevel)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="end" alignItemWithTrigger={false}>
                          {REALTIME_VOICE_THINKING_LEVELS.map((level) => (
                            <SelectItem key={level} value={level}>
                              {formatThinkingLevelLabel(level)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  }
                />
              ) : null}
              <SettingsRow
                title={gt`Voice`}
                description={gt`Spoken voice for Orb.`}
                control={
                  <Select
                    value={effectiveOrbVoice}
                    onValueChange={(value) => {
                      if (value) {
                        const nextVoice = value as RealtimeVoiceName;
                        void updateClientSettings({ liveVoiceVoice: nextVoice });
                        liveVoiceController.switchVoice(nextVoice);
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Orb voice`}>
                      <SelectValue>{REALTIME_VOICE_NAME_LABELS[effectiveOrbVoice]}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {realtimeVoiceNamesForProvider(effectiveOrbProvider).map((voiceName) => (
                        <SelectItem key={voiceName} value={voiceName}>
                          {REALTIME_VOICE_NAME_LABELS[voiceName]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
              <SettingsRow
                title={gt`Speaking speed`}
                description={gt`How fast Orb speaks. You can also ask Orb to speed up or slow down.`}
                control={<OrbSpeechRateSelect value={settings.liveVoiceSpeechRate} />}
              />
              <SettingsRow
                title={gt`Use Mini-Orb`}
                description={
                  miniOrbEnabled
                    ? gt`Delegate diagrams, drawings, synth, thread reading, and codebase tasks to a hidden coding-agent Mini-Orb.`
                    : gt`Disabled. Orb runs visual cards, drawings, synth, thread reading, and codebase tools directly. High reasoning is recommended.`
                }
                control={
                  <Checkbox
                    aria-label={gt`Use Mini-Orb`}
                    checked={miniOrbEnabled}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      liveVoiceController.setMiniOrbEnabled(next);
                      void updateClientSettings({ liveVoiceMiniOrbEnabled: next });
                    }}
                  />
                }
              />
              {miniOrbEnabled ? (
                <OrbSubagentHarnessRow
                  environmentId={environments[0]?.environmentId ?? null}
                  value={settings.liveVoiceSubagentModelSelection ?? null}
                />
              ) : null}
              {environments[0] ? (
                effectiveOrbProvider === "google" ? (
                  <SettingsRow
                    title={gt`Google AI API key`}
                    description={gt`Gemini API key from Google AI Studio (AIza…). Stored encrypted on your environment.`}
                    control={
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setGoogleRealtimeKeyEnvId(environments[0]!.environmentId)}
                      >
                        <KeyRoundIcon aria-hidden className="size-3.5" />
                        <span>
                          <T>Configure Google AI key</T>
                        </span>
                      </Button>
                    }
                  />
                ) : (
                  <SettingsRow
                    title={gt`OpenAI API key`}
                    description={gt`Orb works without a key on environments linked to Dockyard 7. Others use the OpenAI API key saved on the environment.`}
                    control={
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setPendingCloud({
                            provider: "openai",
                            environmentId: environments[0]!.environmentId,
                          })
                        }
                      >
                        <KeyRoundIcon aria-hidden className="size-3.5" />
                        <span>
                          <T>Configure OpenAI key</T>
                        </span>
                      </Button>
                    }
                  />
                )
              ) : null}
            </>
          );
        })()}
        {googleRealtimeKeyEnvId
          ? (() => {
              const targetEnv = environments.find(
                (env) => env.environmentId === googleRealtimeKeyEnvId,
              );
              return targetEnv ? (
                <GoogleRealtimeKeyDialog
                  environment={targetEnv}
                  close={() => setGoogleRealtimeKeyEnvId(null)}
                />
              ) : null;
            })()
          : null}
        {pendingCloud && cloudEnvironment ? (
          <CloudVoiceConfiguration
            key={JSON.stringify(pendingCloud)}
            provider={pendingCloud.provider}
            environment={cloudEnvironment}
            active={false}
            close={() => setPendingCloud(null)}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection {...subsection("voice-transcription")}>
        <SettingsRow
          {...setting("voice-transcription-destination")}
          title={gt`Cloud transcription`}
          description={
            destination.checking
              ? gt`Checking Dockyard 7 voice transcription…`
              : destination.available
                ? gt`Voice dictation runs on Dockyard 7 using OpenAI. On models that accept audio, use the composer audio button to attach a raw recording directly.`
                : gt`Sign in to Dockyard 7 to enable cloud voice dictation. Direct raw audio recording still works on models that accept audio.`
          }
          control={
            <div className="flex items-center gap-2">
              <Badge variant={destination.available ? "secondary" : "outline"}>
                {destination.checking
                  ? gt`Checking…`
                  : destination.available
                    ? gt`Ready`
                    : gt`Unavailable`}
              </Badge>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label={gt`Refresh voice transcription status`}
                    onClick={() => void destination.refresh()}
                  >
                    <RefreshCwIcon />
                  </Button>
                }
                label={gt`Refresh voice transcription status`}
              />
            </div>
          }
        />
        <SettingsRow
          {...setting("speech-language")}
          devicePreference
          title={gt`Language`}
          description={gt`OpenAI detects your language automatically unless you pick one here.`}
          control={<SpeechLanguageSelect model={cloudSpeechLanguages} />}
        />
        <SettingsRow
          {...setting("speech-dictionary")}
          title={gt`Your dictionary`}
          devicePreference
          description={gt`Names and terms to spell your way, saved on this device.`}
        >
          <div className="mt-3 pb-2">
            <DeviceEditorLock>
              <DictionaryEditor
                label={gt`dictionary`}
                words={settings.speechCustomWords}
                onChange={(words) => void updateClientSettings({ speechCustomWords: words })}
              />
            </DeviceEditorLock>
          </div>
        </SettingsRow>
        <SettingsRow
          {...setting("speech-post-processing")}
          title={gt`Clean up transcripts`}
          devicePreference
          description={gt`Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.`}
          control={
            <Switch
              aria-label={gt`Clean up transcripts`}
              checked={cleanupEnabled}
              onCheckedChange={chooseTranscriptCleanup}
            />
          }
        />
        <AdvancedSettings targetIds={advancedTargetIds} keepsState>
          <AdvancedGroup id="voice-input" title={gt`Microphone`}>
            <SettingsRow
              {...setting("voice-microphone")}
              title={gt`Microphone`}
              description={gt`Voice input uses the first connected microphone in this list.`}
              control={
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label={gt`Refresh microphones`}
                      onClick={() => void refreshMicrophones()}
                    >
                      <RefreshCwIcon />
                    </Button>
                  }
                  label={
                    <>
                      <T>Refresh microphones</T>
                    </>
                  }
                />
              }
            >
              <div className="mt-3 pb-2">
                <DeviceEditorLock>
                  <MicrophoneOrderList order={order} devices={microphones} />
                </DeviceEditorLock>
              </div>
            </SettingsRow>
            <MicrophoneTest
              key={selectedMicrophone}
              microphoneId={selectedMicrophone}
              onMicrophoneAccess={() => void refreshMicrophones()}
            />
            <SettingsRow
              {...setting("dictation-shortcut-mode")}
              title={gt`Dictation shortcut`}
              devicePreference
              description={`${messages(SHORTCUT_MODES[settings.voiceShortcutMode].hint)}.`}
              control={
                <Select
                  value={settings.voiceShortcutMode}
                  onValueChange={(value) => {
                    if (value)
                      void updateClientSettings({ voiceShortcutMode: value as VoiceShortcutMode });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Dictation shortcut mode`}>
                    <SelectValue>
                      {messages(SHORTCUT_MODES[settings.voiceShortcutMode].label)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {(Object.keys(SHORTCUT_MODES) as VoiceShortcutMode[]).map((mode) => (
                      <SelectItem key={mode} value={mode}>
                        <span className="flex flex-col">
                          {messages(SHORTCUT_MODES[mode].label)}
                          <span className="text-xs text-muted-foreground">
                            {messages(SHORTCUT_MODES[mode].hint)}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          </AdvancedGroup>
          {settingsScope !== null ? (
            <AdvancedGroup id="voice-dictionary" title={gt`Dictionary`}>
              <ProjectDictionaryRow />
            </AdvancedGroup>
          ) : null}
          {cleanupEnabled ? (
            <AdvancedGroup title={gt`Cleanup`}>
              <SettingsRow
                id={setting("speech-cleanup-instructions").id}
                title={gt`Instructions`}
                devicePreference
                description={
                  settings.speechPostProcessingPrompt.mode === "custom"
                    ? gt`Your own instructions for cleanup.`
                    : gt`Fix punctuation, numbers, lists, and spoken corrections.`
                }
                control={
                  <Select
                    value={settings.speechPostProcessingPrompt.mode}
                    onValueChange={(value) => {
                      if (value === "default" || value === "custom")
                        void updateClientSettings({
                          speechPostProcessingPrompt: {
                            mode: value,
                            customInstructions:
                              value === "custom" &&
                              !settings.speechPostProcessingPrompt.customInstructions.trim()
                                ? DEFAULT_SPEECH_POST_PROCESSING_PROMPT
                                : settings.speechPostProcessingPrompt.customInstructions,
                          },
                        });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Cleanup instructions`}>
                      <SelectValue>
                        {settings.speechPostProcessingPrompt.mode === "custom"
                          ? gt`Custom`
                          : gt`Built-in`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value="default">
                        <T>Built-in</T>
                      </SelectItem>
                      <SelectItem value="custom">
                        <T>Custom</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                }
              >
                {settings.speechPostProcessingPrompt.mode === "custom" ? (
                  <div className="mt-3 pb-2">
                    <DeviceEditorLock>
                      <Textarea
                        aria-label={gt`Custom cleanup instructions`}
                        maxLength={10_000}
                        value={settings.speechPostProcessingPrompt.customInstructions}
                        onChange={(event) =>
                          void updateClientSettings({
                            speechPostProcessingPrompt: {
                              mode: "custom",
                              customInstructions: event.target.value,
                            },
                          })
                        }
                      />
                    </DeviceEditorLock>
                  </div>
                ) : null}
              </SettingsRow>
              {settingsScope !== null ? <CleanupModelRow /> : null}
              <SettingsRow
                id={setting("speech-correction-word").id}
                title={gt`Correction cue`}
                devicePreference
                description={gt`The phrase you say to fix a mistake, like “scratch that”.`}
                control={
                  <Input
                    key={settings.speechCorrectionWord}
                    defaultValue={settings.speechCorrectionWord}
                    maxLength={50}
                    placeholder={gt({ context: "example voice correction cue" })`sorry`}
                    aria-label={gt`Correction cue`}
                    className="@min-[32rem]/settings-row:w-40"
                    onBlur={(event) => {
                      const next = event.target.value.trim();
                      if (next !== settings.speechCorrectionWord)
                        void updateClientSettings({ speechCorrectionWord: next });
                    }}
                  />
                }
              />
            </AdvancedGroup>
          ) : null}
        </AdvancedSettings>
      </SettingsSection>
      <ReadAloudSettingsSection />
    </SettingsPageContainer>
  );
}
