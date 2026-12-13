const PREFIX = "t3mobile:secure:";

export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;

export function getItem(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`${PREFIX}${key}`) ?? null;
  } catch {
    return null;
  }
}

export function setItem(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(`${PREFIX}${key}`, value);
  } catch {
    // Ignore quota/private-mode errors
  }
}

export function deleteItem(key: string): void {
  try {
    globalThis.localStorage?.removeItem(`${PREFIX}${key}`);
  } catch {
    // Ignore errors
  }
}

export async function getItemAsync(key: string): Promise<string | null> {
  return getItem(key);
}

export async function setItemAsync(key: string, value: string): Promise<void> {
  setItem(key, value);
}

export async function deleteItemAsync(key: string): Promise<void> {
  deleteItem(key);
}
