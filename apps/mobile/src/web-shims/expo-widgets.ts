export type WidgetEnvironment = Record<string, unknown>;
export type LiveActivityLayout = unknown;
export type LiveActivityComponent = unknown;
export interface LiveActivity<T = unknown> {
  id: string;
  update(props: T): Promise<void>;
  end(props?: T): Promise<void>;
}

export function createWidget(_name: string, _component: unknown) {
  return {
    updateSnapshot: () => {},
    updateTimeline: () => {},
    reload: () => {},
  };
}

export function createLiveActivity(_name: string, _component: unknown) {
  return {
    start: () => null,
    getInstances: () => [],
  };
}
