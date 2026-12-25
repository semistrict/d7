# d7mini

[d7mini.semistrict.com](https://d7mini.semistrict.com) runs the Dockyard 7 server on Linux inside the browser tab. `apps/d7mini` holds the page's boot layer, the Worker that serves it and relays its network traffic, the Linux guest, and the build of the server's disk image. The interface is the normal `apps/web` client, which finds the runtime at `window.__rekernel`.

## Run it locally

```sh
cd apps/d7mini && pnpm run preview
```

The preview has its own image bucket, which gets the server you just built and the live site's Linux. It needs no Cloudflare sign-in. Restart it after every build, because it keeps the old file list.

Building an image needs `mke2fs` (`brew install e2fsprogs`).

## Change Linux

`apps/d7mini/guest` is the Linux that runs in the page: `init.c` sets up the disks, the network and the user `agent`, and starts the server; `sudo.c` is its `sudo`; and `flake.nix` lists the programs that agents and terminals find. [rekernel](https://github.com/semistrict/rekernel) turns them into a kernel and a tools disk. That needs Nix on Linux, and about 20 GB of memory the first time, for Codex:

```sh
nix build "path:$PWD/apps/d7mini/guest" --cores 12
```

Then upload the result, which also writes its names to `guest/images.json`, and commit that file with your change:

```sh
cd apps/d7mini && pnpm run upload:guest <copy of the build result>
```

Browsers download the tools disk again whenever it changes. Everyone's files are on another disk, mounted at `/home/agent`. Older ones were made for `/data` and root, so `init.c` still has to accept those.

## Deploy

Every push to `main` that changes the web client, the server, a shared package or `apps/d7mini` deploys through `deploy-d7mini.yml`. `pnpm run deploy` in `apps/d7mini` does the same by hand.

The server runs on the [unkernel fork's](../../apps/d7mini/deps/README.md) partial Node.js, not the real one, so a Node.js API or syntax that works everywhere else can stop it from starting. A deploy therefore first opens the build in Chromium and waits for a project to open. If that fails, the live site stays as it was, and the log ends with what Linux and the server printed. To run the same check on a build of your own:

```sh
cd apps/d7mini && pnpm run build && pnpm run test:boot
```

## Routes

d7mini needs its own route next to its custom domain. Dockyard 7's `*.d7.semistrict.com/*` route matches any address on the domain with that text in it, `d7mini.semistrict.com/proxy/d7.semistrict.com/` included, and only a more specific route goes before it.

## Network limits

A Worker cannot open a raw connection to an address that Cloudflare itself hosts, which includes `d7.semistrict.com`, OpenAI and npm. HTTPS requests from Linux therefore go through the Worker's `/proxy/` route, and everything else through its Wisp relay. A local preview does not have this limit, so test network changes on the deployed site.
