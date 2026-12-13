export interface Action {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  params?: Record<string, unknown>;
}

export const initial: Action | undefined = undefined;
export async function setItems(_items: Action[]): Promise<void> {}
export function addListener(_cb: (action: Action) => void) {
  return { remove: () => {} };
}
export function isSupported(): Promise<boolean> {
  return Promise.resolve(false);
}
