import { describe, expect, it } from "vite-plus/test";

import {
  hotbedControllerForDockyardOrigin,
  isLikelyHotbedOrigin,
  normalizeHotbedControllerOrigin,
  parseHotbedTokenJson,
  shouldAttachHotbedAuthHeader,
} from "./hotbedAuth.ts";

describe("hotbedAuth", () => {
  it("parses hotbed token jq and envelope payloads and rejects invalid tokens or non-https remote origins", () => {
    expect(
      parseHotbedTokenJson(
        JSON.stringify({
          controller: "https://hotbed.semistrict.com/",
          token: "hbo_abc123",
        }),
      ),
    ).toEqual({
      origin: "https://hotbed.semistrict.com",
      token: "hbo_abc123",
    });

    expect(
      parseHotbedTokenJson(
        JSON.stringify({
          ok: true,
          data: { controller: "http://127.0.0.1:8787/extra", token: "hbo_local" },
        }),
      ),
    ).toEqual({
      origin: "http://127.0.0.1:8787",
      token: "hbo_local",
    });

    // Never allow plaintext http for non-loopback controllers or tokens with header-injection chars.
    expect(
      parseHotbedTokenJson(
        JSON.stringify({ controller: "http://hotbed.example.com", token: "hbo_abc" }),
      ),
    ).toBeNull();
    expect(
      parseHotbedTokenJson(
        JSON.stringify({ controller: "https://hotbed.semistrict.com", token: "hbo_a\r\nb" }),
      ),
    ).toBeNull();
    expect(parseHotbedTokenJson("not json")).toBeNull();
    expect(normalizeHotbedControllerOrigin("javascript:alert(1)")).toBeNull();
  });

  it("derives hotbed controller origins from Dockyard origins and detects likely Hotbed origins", () => {
    expect(hotbedControllerForDockyardOrigin("https://d7.semistrict.com")).toBe(
      "https://hotbed.semistrict.com",
    );
    expect(hotbedControllerForDockyardOrigin("https://acme.d7.example.org:8443")).toBe(
      "https://hotbed.example.org:8443",
    );
    expect(isLikelyHotbedOrigin("https://hotbed.semistrict.com/commands/abc")).toBe(true);
    expect(isLikelyHotbedOrigin("https://ci.internal/commands/abc", "https://ci.internal")).toBe(
      true,
    );
    expect(isLikelyHotbedOrigin("https://example.com/commands/abc")).toBe(false);
  });

  it("attaches auth strictly on matching origin and blocks cross-site subresources and POSTs", () => {
    const controllerOrigin = "https://hotbed.semistrict.com";

    // Top-level browser-initiated navigation to Hotbed Cockpit
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/commands/lsij7ydueh",
        controllerOrigin,
        method: "GET",
        isMainFrameNavigation: true,
        headers: { "Sec-Fetch-Site": "none" },
      }),
    ).toBe(true);

    // Same-origin ConnectRPC POST from Hotbed Cockpit SPA
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/hotbed.v1.WorkspaceService/GetCommand",
        controllerOrigin,
        method: "POST",
        isMainFrameNavigation: false,
        frameOrigin: controllerOrigin,
        headers: {
          Origin: controllerOrigin,
          Referer: "https://hotbed.semistrict.com/commands/lsij7ydueh",
          "Sec-Fetch-Site": "same-origin",
        },
      }),
    ).toBe(true);

    // Different origin or subdomain must never receive the bearer token
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://evil.semistrict.com/commands/lsij7ydueh",
        controllerOrigin,
        method: "GET",
        isMainFrameNavigation: true,
        headers: {},
      }),
    ).toBe(false);

    // Do not overwrite an explicit Authorization header
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/auth/me",
        controllerOrigin,
        method: "GET",
        isMainFrameNavigation: false,
        frameOrigin: controllerOrigin,
        headers: { Authorization: "Bearer custom" },
      }),
    ).toBe(false);

    // Cross-origin fetch/subresource from another page in the same browser profile
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/hotbed.v1.WorkspaceService/StopCommand",
        controllerOrigin,
        method: "POST",
        isMainFrameNavigation: false,
        frameOrigin: "https://evil.example",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
    ).toBe(false);

    // Playwright route (no Sec-Fetch-Site) cross-origin fetch blocked by frameOrigin
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/auth/me",
        controllerOrigin,
        method: "GET",
        isMainFrameNavigation: false,
        frameOrigin: "http://localhost:3000",
        headers: {},
      }),
    ).toBe(false);

    // Cross-site form POST main-frame navigation must be blocked
    expect(
      shouldAttachHotbedAuthHeader({
        requestUrl: "https://hotbed.semistrict.com/auth/logout",
        controllerOrigin,
        method: "POST",
        isMainFrameNavigation: true,
        frameOrigin: "https://evil.example",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
    ).toBe(false);
  });
});
