`unkernel` is the browser half of [semistrict/unkernel](https://github.com/semistrict/unkernel) (the `unkernel` on npm is the upstream project and lacks the host-run Node and WASI programs). The tarball is that fork's build output with the kernel, CLI and Node entry left out; `gitHead` in its `package.json` is the source commit, and the file name ends with its first eight characters. The matching kernel and disk images live in the `d7mini-images` R2 bucket, so replace both together.

To replace it, run `pnpm build` in a clean checkout of the fork, then here:

```sh
node scripts/vendor-unkernel.ts <checkout>
vp i
```

If `js/core/ws.ts` changed its API, update `dist/websocket.d.mts` in the tarball too: the fork does not export that WebSocket client, so its types are kept by hand.
