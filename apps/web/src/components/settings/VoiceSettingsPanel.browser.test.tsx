import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { readBrowserClientSettings } from "../../clientPersistenceStorage";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  SettingsScopeProvider,
  useOptionalSettingsScope,
  useSettingsScope,
} from "./SettingsScopeContext";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";

vi.mock(import("../../speech/useEnvironmentSpeechInput"), { spy: true });
vi.mock(import("./SettingsScopeContext"), { spy: true });

it("shows Dockyard 7 cloud transcription status and lets the user refresh it", async () => {
  const refresh = vi.fn(async () => true);
  using _destination = vi.mocked(useVoiceTranscriptionDestination).mockImplementation(() => ({
    available: true,
    checking: false,
    status: "available",
    refresh,
    label: "Dockyard 7",
  }));

  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );

  await expect.element(screen.getByText("Cloud transcription")).toBeVisible();
  await expect.element(screen.getByText("Ready")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Refresh voice transcription status" }));
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("keeps punctuation in a saved dictionary term and its alias", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechCustomWords: [] });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" }),
    "O'Reilly{Enter}",
  );
  expect(getClientSettings().speechCustomWords[0]?.term).toBe("O'Reilly");
  await userEvent.click(screen.getByRole("button", { name: "Add an alias for O'Reilly" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Alias for O'Reilly" }),
    '"Oh Really"{Enter}',
  );
  expect(getClientSettings().speechCustomWords).toEqual([
    { term: "O'Reilly", aliases: ['"Oh Really"'] },
  ]);
});

it("records from the first connected microphone in the saved order", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, voiceMicrophone: "yeti", voiceMicrophones: [] });
  const input = (deviceId: string, label: string) =>
    ({ deviceId, label, groupId: deviceId, kind: "audioinput" }) as MediaDeviceInfo;
  const yeti = input("yeti", "Blue Yeti");
  const airpods = input("airpods", "AirPods Pro");
  using devices = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockResolvedValue([yeti, airpods]);
  const saved = () =>
    getClientSettings().voiceMicrophones.map((entry) =>
      entry.kind === "default" ? "System default" : entry.label,
    );
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  const list = screen.getByRole("list", { name: "Microphones, preferred first" });
  await expect.poll(saved).toEqual(["Blue Yeti", "System default", "AirPods Pro"]);
  const row = (index: number) => list.getByRole("listitem").nth(index);
  await expect.element(row(0)).toHaveTextContent("1Blue YetiIn use");
  expect(await chooseRecordingMicrophone()).toBe("yeti");

  devices.mockResolvedValue([airpods]);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  await expect.element(row(0)).toHaveTextContent("1Blue YetiNot connected");
  await expect.element(row(1)).toHaveTextContent("2System defaultIn use");
  expect(await chooseRecordingMicrophone()).toBe("");

  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  expect(saved()).toEqual(["AirPods Pro", "Blue Yeti", "System default"]);
  await expect.element(screen.getByRole("button", { name: "Move AirPods Pro up" })).toBeDisabled();
  expect(await chooseRecordingMicrophone()).toBe("airpods");

  await userEvent.click(screen.getByRole("button", { name: "Forget Blue Yeti" }));
  expect(saved()).toEqual(["AirPods Pro", "System default"]);
  await expect
    .element(screen.getByRole("button", { name: "Forget System default" }))
    .not.toBeInTheDocument();
});

it("toggles Mini-Orb with a checkbox and recommends High reasoning when disabled", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...previous,
    liveVoiceProvider: "google",
    liveVoiceModel: "gemini-4-live",
    liveVoiceThinkingLevel: "minimal",
    liveVoiceMiniOrbEnabled: true,
  });

  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );

  const miniOrbCheckbox = screen.getByRole("checkbox", { name: "Use Mini-Orb" });
  await expect.element(miniOrbCheckbox).toBeChecked();
  await expect.element(screen.getByText("Subagent harness & model")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Set High (Recommended)" }))
    .not.toBeInTheDocument();

  await userEvent.click(miniOrbCheckbox);
  await vi.waitFor(() => expect(readBrowserClientSettings()?.liveVoiceMiniOrbEnabled).toBe(false));
  await expect.element(miniOrbCheckbox).not.toBeChecked();
  await expect.element(screen.getByText("Subagent harness & model")).not.toBeInTheDocument();

  const setHighButton = screen.getByRole("button", { name: "Set High (Recommended)" });
  await expect.element(setHighButton).toBeVisible();

  await userEvent.click(setHighButton);
  await vi.waitFor(() => expect(readBrowserClientSettings()?.liveVoiceThinkingLevel).toBe("high"));
  await expect.element(setHighButton).not.toBeInTheDocument();
});

it("keeps device-only voice preferences read-only while a project is selected", async () => {
  using _scope = vi.mocked(useOptionalSettingsScope).mockImplementation(() => {
    const context = useSettingsScope();
    return { ...context, scope: { ...context.scope, kind: "project" } as typeof context.scope };
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  for (const locator of [
    screen.getByRole("switch", { name: "Clean up transcripts" }),
    screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" }),
    screen.getByRole("combobox", { name: "Read-aloud provider" }),
  ])
    expect(locator.element().closest("[inert]")).not.toBeNull();
});

it("keeps Refresh microphones live while a project is selected", async () => {
  using _scope = vi.mocked(useOptionalSettingsScope).mockImplementation(() => {
    const context = useSettingsScope();
    return { ...context, scope: { ...context.scope, kind: "project" } as typeof context.scope };
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  const refresh = screen.getByRole("button", { name: "Refresh microphones" });
  await expect.element(refresh).toBeInTheDocument();
  expect(refresh.element().closest("[inert]")).toBeNull();
});
