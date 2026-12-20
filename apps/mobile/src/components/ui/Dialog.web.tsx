import { mSource, msg, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, TextInput, View, type Alert } from "react-native";

import { AppText } from "./AppText";
import type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";
import { OverlayPortal } from "./OverlayPortal";

export type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";

type AlertRequest = {
  readonly title: Parameters<typeof Alert.alert>[0];
  readonly message: Parameters<typeof Alert.alert>[1];
  readonly buttons: Parameters<typeof Alert.alert>[2];
  readonly options: Parameters<typeof Alert.alert>[3];
};

type DialogRequest =
  | { readonly kind: "alert"; readonly request: AlertRequest }
  | { readonly kind: "confirm"; readonly request: ConfirmDialogRequest }
  | { readonly kind: "text-input"; readonly request: TextInputDialogRequest };

type PresentedDialog = DialogRequest & { readonly id: number };

let presented: PresentedDialog | null = null;
let nextId = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function submit(dialog: DialogRequest) {
  presented = { ...dialog, id: ++nextId };
  emit();
}

function dismiss(id: number) {
  if (presented?.id !== id) return false;
  presented = null;
  emit();
  return true;
}

export function alert(...[title, message, buttons, options]: Parameters<typeof Alert.alert>): void {
  const actions = buttons?.length ? buttons : [{ text: mSource(msg("OK")) }];
  submit({ kind: "alert", request: { title, message, buttons: actions, options } });
}

export function confirm(request: ConfirmDialogRequest): void {
  submit({ kind: "confirm", request });
}

export function prompt(request: TextInputDialogRequest): void {
  submit({ kind: "text-input", request });
}

export function Host() {
  const m = useMessages();
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => presented,
    () => null,
  );
  const [draft, setDraft] = useState<{ readonly id: number; readonly value: string }>({
    id: 0,
    value: "",
  });

  if (!current) return null;

  const inputValue =
    current.kind === "text-input"
      ? draft.id === current.id
        ? draft.value
        : (current.request.initialValue ?? "")
      : "";

  const cancel = () => {
    if (!dismiss(current.id)) return;
    if (current.kind === "alert") current.request.options?.onDismiss?.();
    else current.request.onCancel?.();
  };

  return (
    <OverlayPortal>
      <View
        className="flex-1 items-center justify-center px-6"
        style={{ backgroundColor: "rgba(0,0,0,0.55)", zIndex: 1500 }}
      >
        <Pressable
          onPress={cancel}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
        <View className="w-full max-w-sm rounded-2xl border border-border bg-sheet p-5 gap-3">
          <AppText className="text-lg font-t3-semibold text-foreground">
            {current.request.title}
          </AppText>
          {current.request.message ? (
            <AppText className="text-sm text-foreground-muted">{current.request.message}</AppText>
          ) : null}
          {current.kind === "text-input" ? (
            <TextInput
              autoFocus
              value={inputValue}
              onChangeText={(value) => setDraft({ id: current.id, value })}
              placeholder={current.request.placeholder}
              className="rounded-xl border border-border bg-screen px-3 py-2.5 text-base text-foreground"
            />
          ) : null}
          <View className="flex-row justify-end gap-2 pt-2">
            {current.kind === "alert" ? (
              (current.request.buttons ?? []).map((button) => (
                <Pressable
                  key={`${button.style ?? "default"}-${button.text ?? "ok"}`}
                  onPress={() => {
                    if (dismiss(current.id)) button.onPress?.();
                  }}
                  className={
                    button.style === "destructive"
                      ? "rounded-full bg-danger px-4 py-2"
                      : button.style === "cancel"
                        ? "rounded-full bg-secondary px-4 py-2"
                        : "rounded-full bg-primary px-4 py-2"
                  }
                >
                  <AppText
                    className={
                      button.style === "destructive"
                        ? "text-sm font-t3-medium text-danger-foreground"
                        : button.style === "cancel"
                          ? "text-sm font-t3-medium text-secondary-foreground"
                          : "text-sm font-t3-medium text-primary-foreground"
                    }
                  >
                    {button.text ?? m(msg("OK"))}
                  </AppText>
                </Pressable>
              ))
            ) : current.kind === "confirm" ? (
              <>
                <Pressable onPress={cancel} className="rounded-full bg-secondary px-4 py-2">
                  <AppText className="text-sm font-t3-medium text-secondary-foreground">
                    {current.request.cancelText ?? m(msg("Cancel"))}
                  </AppText>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (dismiss(current.id)) current.request.onConfirm();
                  }}
                  className={
                    current.request.destructive
                      ? "rounded-full bg-danger px-4 py-2"
                      : "rounded-full bg-primary px-4 py-2"
                  }
                >
                  <AppText
                    className={
                      current.request.destructive
                        ? "text-sm font-t3-medium text-danger-foreground"
                        : "text-sm font-t3-medium text-primary-foreground"
                    }
                  >
                    {current.request.confirmText}
                  </AppText>
                </Pressable>
              </>
            ) : (
              <>
                <Pressable onPress={cancel} className="rounded-full bg-secondary px-4 py-2">
                  <AppText className="text-sm font-t3-medium text-secondary-foreground">
                    {current.request.cancelText ?? m(msg("Cancel"))}
                  </AppText>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (dismiss(current.id)) current.request.onConfirm(inputValue);
                  }}
                  className="rounded-full bg-primary px-4 py-2"
                >
                  <AppText className="text-sm font-t3-medium text-primary-foreground">
                    {current.request.confirmText}
                  </AppText>
                </Pressable>
              </>
            )}
          </View>
        </View>
      </View>
    </OverlayPortal>
  );
}
