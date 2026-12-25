# d7mini

[d7mini.semistrict.com](https://d7mini.semistrict.com) runs the Dockyard 7 server on Linux inside the browser tab. `apps/d7mini` holds the page's boot layer, the Worker that serves it and relays its network traffic, and the build of the server's disk image. The interface is the normal `apps/web` client, which finds the runtime at `window.__rekernel`.

## Run it locally

```sh
cd apps/d7mini && pnpm run preview
```

The preview reads disk images from the live `d7mini-images` bucket, so you need to be signed in to `cf`, and a new server image has to be there first: `pnpm exec node scripts/server-image.ts --upload`. Each image has its own name, so an upload never changes what the live site uses. Restart the preview after every build, because it keeps the old file list.

Building an image needs `mke2fs` (`brew install e2fsprogs`).

## Deploy

Pushes to `main` that change `apps/d7mini` deploy through `deploy-d7mini.yml`. To ship a newer web client or server, run that workflow by hand, or `pnpm run deploy` in `apps/d7mini`.

Before shipping a newer server, open it in a local preview and check that a project opens. It runs on the [unkernel fork's](../../apps/d7mini/deps/README.md) partial Node.js, not the real one, so a Node.js API or syntax that works everywhere else can stop it from starting.

## Network limits

A Worker cannot open a raw connection to an address that Cloudflare itself hosts, which includes `d7.semistrict.com`, OpenAI and npm. HTTPS requests from Linux therefore go through the Worker's `/proxy/` route, and everything else through its Wisp relay. A local preview does not have this limit, so test network changes on the deployed site.
