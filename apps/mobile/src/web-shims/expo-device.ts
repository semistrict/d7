export const DeviceType = {
  UNKNOWN: 0,
  PHONE: 1,
  TABLET: 2,
  DESKTOP: 3,
  TV: 4,
} as const;

export const manufacturer = null;
export const brand = "Web";
export const modelName = "Browser";
export const osName = "Web";
export const osVersion = "1";
export const deviceName = "Web Browser";
export const isDevice = true;
export const deviceType =
  typeof window !== "undefined" && window.innerWidth >= 768 ? DeviceType.TABLET : DeviceType.PHONE;

export async function getDeviceTypeAsync(): Promise<number> {
  if (typeof window === "undefined") return DeviceType.PHONE;
  return window.innerWidth >= 768 ? DeviceType.TABLET : DeviceType.PHONE;
}
