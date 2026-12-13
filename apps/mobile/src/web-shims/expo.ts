import { useMemo } from "react";
import { View, type ViewProps } from "react-native";

export function requireOptionalNativeModule<T = unknown>(_name: string): T | null {
  return null;
}

export function requireNativeModule<T = unknown>(name: string): T {
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "is24HourFormat") {
          return () => {
            try {
              const resolved = new Intl.DateTimeFormat(undefined, {
                hour: "numeric",
              }).resolvedOptions();
              return (
                resolved.hourCycle === "h23" ||
                resolved.hourCycle === "h24" ||
                resolved.hour12 === false
              );
            } catch {
              return false;
            }
          };
        }
        if (prop === "then") return undefined;
        return () => {
          console.debug?.(`[web-shim] ${name}.${String(prop)}() is not available on web`);
          return Promise.resolve(undefined);
        };
      },
    },
  );
  return proxy as T;
}

export function requireNativeView<P = ViewProps>(
  _moduleName: string,
  _viewName?: string,
): React.ComponentType<P> {
  return View as unknown as React.ComponentType<P>;
}

export function useEvent<T>(
  _emitter: unknown,
  _eventName: string,
  initialValue?: T,
): T | undefined {
  return useMemo(() => initialValue, [initialValue]);
}

export function useReleasingSharedObjectWithLifecycle<T>(factory: () => T): T {
  return useMemo(() => factory(), [factory]);
}
