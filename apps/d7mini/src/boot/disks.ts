import type { DiskSpec } from "unkernel/web";
import { dataDiskInfo, encodeKwsparse } from "unkernel/web";

import guestImages from "../../guest/images.json" with { type: "json" };
import { showProgress } from "./progress.ts";

/** The build sets this to the server image it was built with. */
declare const __SERVER_IMAGE__: string;

/** A browser starts a disk over when its version changes, so the data disk's must not. */
const DATA_DISK = { name: "t3code-w64-data", version: "v3-32g" } as const;
const TOOLS_DISK = { name: "rekernel-tools-w64", version: guestImages.tools };

const imageUrl = (name: string) => new URL(`/images/${name}`, location.origin);

export const KERNEL_URL = imageUrl(guestImages.kernel);

async function download(url: URL, onProgress?: (loaded: number, total: number) => void) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${url.pathname} (HTTP ${response.status}).`);
  }
  const total = Number(response.headers.get("content-length"));
  let loaded = 0;
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        if (total) onProgress?.(loaded, total);
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(counted).bytes();
}

/** A formatted disk only needs its size; the image it was made from is not read again. */
async function template(
  disk: { readonly name: string; readonly version: string },
  fetchImage: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const info = await dataDiskInfo({ backend: "opfs", ...disk });
  return info.complete && info.size
    ? encodeKwsparse({ size: info.size, blockSize: 4096, blocks: [] })
    : fetchImage();
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(0);

/** The order is the guest's: data on the first disk, the server on the second, tools on the third. */
export async function prepareDisks(): Promise<DiskSpec[]> {
  const [data, tools] = await Promise.all([
    template(DATA_DISK, () => download(imageUrl("data-template-32g.kwsparse.gz"))),
    template(TOOLS_DISK, () =>
      download(imageUrl(guestImages.tools), (loaded, total) =>
        showProgress(
          "Downloading Linux tools",
          `${megabytes(loaded)} of ${megabytes(total)} MB`,
          15 + 35 * (loaded / total),
        ),
      ),
    ),
  ]);
  return [
    { kind: "data", backend: "opfs", ...DATA_DISK, template: data },
    {
      kind: "http",
      url: imageUrl(__SERVER_IMAGE__).href,
      readOnly: true,
      ignoreValidator: true,
    },
    { kind: "data", backend: "opfs", ...TOOLS_DISK, template: tools },
  ];
}
