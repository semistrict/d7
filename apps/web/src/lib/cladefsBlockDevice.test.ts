import { describe, expect, it } from "vite-plus/test";
import {
  CLADEFS_EXTENT_SIZE,
  CladefsBlockDevice,
  type CladefsCellSnapshot,
  type CladefsTransport,
} from "./cladefsBlockDevice";

const FIXED_LEASE_EXPIRES_AT = 1_800_000_090_000;

interface MockCellState {
  cell: CladefsCellSnapshot;
  leaseId: string | null;
}

function createInMemoryCladefsTransport(): {
  readonly transport: CladefsTransport;
  readonly extents: Map<string, Uint8Array>;
  readonly cells: Map<string, MockCellState>;
} {
  const extents = new Map<string, Uint8Array>();
  const cells = new Map<string, MockCellState>();
  let leaseSeq = 0;

  const transport: CladefsTransport = {
    async openCell(input) {
      const leaseId = `lse_${++leaseSeq}`;
      const existing = cells.get(input.cellId);
      if (existing) {
        const nextEpoch = existing.cell.epoch + 1;
        existing.cell = {
          ...existing.cell,
          epoch: nextEpoch,
          leaseExpiresAt: FIXED_LEASE_EXPIRES_AT,
        };
        existing.leaseId = leaseId;
        return {
          cell: { ...existing.cell, extents: { ...existing.cell.extents } },
          leaseId,
          epoch: nextEpoch,
          leaseExpiresAt: existing.cell.leaseExpiresAt,
        };
      }
      const parent = input.parentCellId ? cells.get(input.parentCellId)?.cell : null;
      const cell: CladefsCellSnapshot = {
        cellId: input.cellId,
        parentCellId: parent?.cellId ?? null,
        version: parent && Object.keys(parent.extents).length > 0 ? 1 : 0,
        epoch: 1,
        diskSize: parent?.diskSize ?? input.diskSize ?? CLADEFS_EXTENT_SIZE * 64,
        blockSize: parent?.blockSize ?? input.blockSize ?? 4096,
        extentSize: parent?.extentSize ?? input.extentSize ?? CLADEFS_EXTENT_SIZE,
        extents: parent ? { ...parent.extents } : {},
        leaseExpiresAt: FIXED_LEASE_EXPIRES_AT,
      };
      cells.set(input.cellId, { cell, leaseId });
      return {
        cell: { ...cell, extents: { ...cell.extents } },
        leaseId,
        epoch: 1,
        leaseExpiresAt: cell.leaseExpiresAt,
      };
    },

    async renewLease(cellId, leaseId) {
      const st = cells.get(cellId);
      if (!st || st.leaseId !== leaseId) return { ok: false };
      st.cell = { ...st.cell, leaseExpiresAt: FIXED_LEASE_EXPIRES_AT };
      return { ok: true, leaseExpiresAt: st.cell.leaseExpiresAt };
    },

    async commitCell(cellId, payload) {
      const st = cells.get(cellId);
      if (!st) return { ok: false, code: "not_found", error: "not found", cell: null };
      if (st.leaseId !== payload.leaseId || st.cell.epoch !== payload.expectedEpoch) {
        return { ok: false, code: "lease_fenced", error: "lease fenced", cell: st.cell };
      }
      if (st.cell.version !== payload.expectedVersion) {
        return { ok: false, code: "version_conflict", error: "version conflict", cell: st.cell };
      }
      const nextExtents = { ...st.cell.extents };
      for (const idx of payload.deletes) {
        delete nextExtents[String(idx)];
      }
      for (const [k, v] of Object.entries(payload.puts)) {
        nextExtents[k] = v;
      }
      st.cell = {
        ...st.cell,
        version: st.cell.version + 1,
        extents: nextExtents,
      };
      return { ok: true, cell: { ...st.cell, extents: { ...st.cell.extents } } };
    },

    async getExtent(hash) {
      const data = extents.get(hash);
      if (!data) throw new Error(`missing extent ${hash}`);
      return data.slice();
    },

    async putExtent(hash, gzipBytes) {
      extents.set(hash, gzipBytes.slice());
    },
  };

  return { transport, extents, cells };
}

describe("CladefsBlockDevice", () => {
  it("persists cross-extent writes, deduplicates extents, and reclaims discarded extents", async () => {
    const { transport, extents } = createInMemoryCladefsTransport();
    const disk1 = await CladefsBlockDevice.open({
      transport,
      cellId: "thread:t1",
      diskSize: CLADEFS_EXTENT_SIZE * 16,
      useOpfs: false,
    });

    // Write across extent boundary (extent 0 tail -> extent 1 head).
    const payload = new Uint8Array(8192);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    const offset = CLADEFS_EXTENT_SIZE - 2048;
    await disk1.write(offset, [payload.subarray(0, 3000), payload.subarray(3000)]);
    await disk1.flush();
    disk1.close();

    expect(extents.size).toBe(2);

    // Reopen on a fresh device (simulating browser reload / another machine).
    const disk2 = await CladefsBlockDevice.open({
      transport,
      cellId: "thread:t1",
      diskSize: CLADEFS_EXTENT_SIZE * 16,
      useOpfs: false,
    });
    const readBack = new Uint8Array(8192);
    await disk2.read(offset, [readBack]);
    expect(readBack).toEqual(payload);

    // Discard extent 1 completely and verify it reads back as zeros and drops from manifest.
    await disk2.discard(CLADEFS_EXTENT_SIZE, CLADEFS_EXTENT_SIZE);
    await disk2.flush();
    expect(disk2.getStats().extentCount).toBe(1);

    const zeroCheck = new Uint8Array(4096);
    zeroCheck.fill(0xff);
    await disk2.read(CLADEFS_EXTENT_SIZE, [zeroCheck]);
    expect(zeroCheck.every((b) => b === 0)).toBe(true);
    disk2.close();
  });

  it("supports O(1) COW forks without mutating parent cells and enforces lease fencing", async () => {
    const { transport } = createInMemoryCladefsTransport();
    const parent = await CladefsBlockDevice.open({
      transport,
      cellId: "thread:parent",
      diskSize: CLADEFS_EXTENT_SIZE * 8,
      useOpfs: false,
    });
    const hello = new TextEncoder().encode("hello cladefs");
    await parent.write(4096, [hello]);
    await parent.flush();

    // Open a second writer on the same parent cell: fences the first instance.
    const parentTab2 = await CladefsBlockDevice.open({
      transport,
      cellId: "thread:parent",
      diskSize: CLADEFS_EXTENT_SIZE * 8,
      useOpfs: false,
    });
    await parent.write(8192, [new Uint8Array([1, 2, 3, 4])]);
    await expect(parent.flush()).rejects.toThrow(/fenced/i);
    expect(parent.getStats().state).toBe("fenced");
    parent.close();

    // O(1) fork child cell from parent.
    const child = await CladefsBlockDevice.open({
      transport,
      cellId: "thread:child",
      parentCellId: "thread:parent",
      diskSize: CLADEFS_EXTENT_SIZE * 8,
      useOpfs: false,
    });
    const fromChild = new Uint8Array(hello.length);
    await child.read(4096, [fromChild]);
    expect(new TextDecoder().decode(fromChild)).toBe("hello cladefs");

    // Mutate child and confirm parent is completely unaffected.
    const mutated = new TextEncoder().encode("forked writer");
    await child.write(4096, [mutated]);
    await child.flush();

    const fromParent = new Uint8Array(hello.length);
    await parentTab2.read(4096, [fromParent]);
    expect(new TextDecoder().decode(fromParent)).toBe("hello cladefs");

    child.close();
    parentTab2.close();
  });
});
