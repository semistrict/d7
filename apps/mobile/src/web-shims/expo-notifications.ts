export type Notification = unknown;
export type NotificationBehavior = {
  shouldShowBanner?: boolean;
  shouldShowList?: boolean;
  shouldPlaySound?: boolean;
  shouldSetBadge?: boolean;
};
export type NotificationResponse = {
  actionIdentifier: string;
  notification: {
    request: {
      identifier: string;
      content: { data?: Record<string, unknown> };
    };
  };
};

export const AndroidImportance = {
  DEFAULT: 3,
  HIGH: 4,
  LOW: 2,
  MAX: 5,
  MIN: 1,
  NONE: 0,
} as const;

export const DEFAULT_ACTION_IDENTIFIER = "expo.modules.notifications.actions.DEFAULT";

export function setNotificationHandler(_handler: unknown): void {}
export async function getPermissionsAsync() {
  return { status: "denied", granted: false, canAskAgain: false, ios: { status: 1 } };
}
export async function requestPermissionsAsync() {
  return { status: "denied", granted: false, canAskAgain: false, ios: { status: 1 } };
}
export async function getDevicePushTokenAsync() {
  throw new Error("Push tokens are not available on web");
}
export async function setNotificationChannelAsync() {
  return null;
}
export async function getNotificationChannelAsync(_id: string) {
  return null;
}
export function addPushTokenListener(_cb: (token: { data: string; type: string }) => void) {
  return { remove: () => {} };
}
export async function getLastNotificationResponseAsync(): Promise<NotificationResponse | null> {
  return null;
}
export function getLastNotificationResponse(): NotificationResponse | null {
  return null;
}
export async function clearLastNotificationResponseAsync(): Promise<void> {}
export function addNotificationResponseReceivedListener(_cb: (r: NotificationResponse) => void) {
  return { remove: () => {} };
}
export function addNotificationReceivedListener(_cb: (n: Notification) => void) {
  return { remove: () => {} };
}
export async function dismissAllNotificationsAsync(): Promise<void> {}
export async function setBadgeCountAsync(): Promise<boolean> {
  return false;
}
export async function scheduleNotificationAsync(): Promise<string> {
  return "";
}
