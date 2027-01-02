import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useDockyardVoiceStatus } from "../voice-input/VoiceInputProvider.web";
import { ReadAloudSection } from "./ReadAloudSection";
import { VoiceStatusRow } from "./VoiceModelSection";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

type MicrophonePermission = "checking" | "granted" | "ask" | "denied";

function toMicrophonePermission(response: {
  readonly granted: boolean;
  readonly canAskAgain: boolean;
}): MicrophonePermission {
  return response.granted ? "granted" : response.canAskAgain ? "ask" : "denied";
}

const readMicrophonePermission = () =>
  getRecordingPermissionsAsync().then(toMicrophonePermission, (): MicrophonePermission => "ask");

const microphonePermissionAtom = makePermissionStatusAtom<MicrophonePermission>({
  label: "mobile-web:microphone-permission",
  initial: "checking",
  read: readMicrophonePermission,
});

function useMicrophonePermission() {
  const permission = useAtomValue(microphonePermissionAtom);
  const setPermission = useAtomSet(microphonePermissionAtom);
  const request = () =>
    void requestRecordingPermissionsAsync()
      .then(toMicrophonePermission, readMicrophonePermission)
      .then(setPermission);
  return { permission, request };
}

export function SettingsVoiceRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const dockyard = useDockyardVoiceStatus();
  const { permission, request: requestPermission } = useMicrophonePermission();

  return (
    <SettingsScreen title={gt`Voice`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsSwitchRow
            label={gt`Enable dictation`}
            value={
              !AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled !== false
            }
            disabled={!AsyncResult.isSuccess(preferences) || preferences.waiting}
            onValueChange={(dictationEnabled) => void savePreferences({ dictationEnabled })}
          />
        </SettingsSection>
        <SettingsSection
          title={gt`Cloud transcription`}
          footer={gt`Voice dictation runs on Dockyard 7 using OpenAI. On models that support audio, use the waveform button in the composer to attach a raw recording directly.`}
        >
          <VoiceStatusRow
            label={gt`Dockyard 7`}
            description={
              dockyard.checking ? gt`Checking…` : dockyard.available ? gt`Ready` : gt`Unavailable`
            }
          />
        </SettingsSection>
        {permission === "ask" || permission === "denied" ? (
          <SettingsSection
            title={gt`Microphone access`}
            footer={
              permission === "ask"
                ? gt`Allow microphone access in your browser to dictate or record audio.`
                : gt`Microphone access is blocked in your browser site settings.`
            }
          >
            {permission === "ask" ? (
              <SettingsActionRow
                icon="mic"
                label={gt`Allow microphone access`}
                onPress={requestPermission}
              />
            ) : null}
          </SettingsSection>
        ) : null}
        <ReadAloudSection />
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsVoiceAdvancedRouteScreen() {
  return <SettingsVoiceRouteScreen />;
}
