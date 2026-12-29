import { LinuxVmDO } from "./linux-vm-do.ts";

export { LinuxVmDO };

export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok", service: "dockyard7-vm" });
    }
    return new Response("Not Found", { status: 404 });
  },
};
