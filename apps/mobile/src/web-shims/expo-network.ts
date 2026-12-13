export const NetworkStateType = {
  NONE: "NONE",
  UNKNOWN: "UNKNOWN",
  CELLULAR: "CELLULAR",
  WIFI: "WIFI",
  BLUETOOTH: "BLUETOOTH",
  ETHERNET: "ETHERNET",
  WIMAX: "WIMAX",
  VPN: "VPN",
  OTHER: "OTHER",
} as const;

export interface NetworkState {
  type?: string;
  isConnected?: boolean;
  isInternetReachable?: boolean;
}

function readNetworkState(): NetworkState {
  const online = typeof navigator === "undefined" ? true : navigator.onLine;
  return {
    type: online ? NetworkStateType.WIFI : NetworkStateType.NONE,
    isConnected: online,
    isInternetReachable: online,
  };
}

export async function getNetworkStateAsync(): Promise<NetworkState> {
  return readNetworkState();
}

export function addNetworkStateListener(listener: (state: NetworkState) => void): {
  remove: () => void;
} {
  if (typeof window === "undefined") return { remove: () => {} };
  const onChange = () => listener(readNetworkState());
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return {
    remove: () => {
      window.removeEventListener("online", onChange);
      window.removeEventListener("offline", onChange);
    },
  };
}
