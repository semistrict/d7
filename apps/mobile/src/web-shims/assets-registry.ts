const assets: unknown[] = [];

export function registerAsset(asset: unknown): number {
  return assets.push(asset);
}

export function getAssetByID(assetId: number): unknown {
  return assets[assetId - 1] ?? null;
}
