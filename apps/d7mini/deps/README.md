`unkernel` is the browser half of [semistrict/unkernel](https://github.com/semistrict/unkernel) (the `unkernel` on npm is the upstream project and lacks the host-run Node and WASI programs). The tarball is that fork's build output with the kernel, CLI and Node entry left out; `gitHead` in its `package.json` is the source commit, and the file name ends with its first eight characters. The matching kernel and disk images live in the `d7mini-images` R2 bucket, so replace both together.

To replace it, in a clean checkout of the fork:

1. Run `pnpm build`.
2. Copy `dist/{web.mjs,web.d.mts,kw_tls.wasm,sqlite3.wasm}`, the `dist/_chunks` files those import, and the license files into an empty folder.
3. Bundle `js/core/ws.ts` to `dist/websocket.mjs` with `rolldown --format esm`, and emit its declarations as `dist/websocket.d.mts`. The fork's own bundle does not export that WebSocket client.
4. Copy this tarball's `package.json`, bump `version` to the next `-d7.N`, set `gitHead`, and run `npm pack`.
5. Update the path in `apps/d7mini/package.json` and run `vp i`.
