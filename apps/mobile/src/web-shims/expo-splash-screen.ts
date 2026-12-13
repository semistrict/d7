export async function preventAutoHideAsync(): Promise<boolean> {
  return true;
}

export async function hideAsync(): Promise<boolean> {
  return true;
}

export function hide(): void {}

export function setOptions(_options: unknown): void {}
