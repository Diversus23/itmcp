import { describe, it, expect } from "vitest";
import { createRedirectPolicy } from "../src/auth/redirect-policy.js";

describe("createRedirectPolicy — шаблоны MCP_OAUTH2_ALLOWED_REDIRECTS", () => {
  it("шаблон нормализуется: регистр, точка в конце, схема/путь/порт, IDN", () => {
    const policy = createRedirectPolicy([
      "Client.Example.ORG.",
      "https://app.example.net/oauth/cb",
      "port.example.com:8443",
      "*.корп.рф",
    ]);
    expect(policy.allows("https://client.example.org/cb")).toBe(true);
    expect(policy.allows("https://app.example.net/other")).toBe(true);
    expect(policy.allows("https://port.example.com:8443/cb")).toBe(true);
    expect(policy.allows("https://сервис.корп.рф/cb")).toBe(true);
    expect(policy.allows("https://evil.example/cb")).toBe(false);
    expect(policy.invalidPatterns).toEqual([]);
  });

  it("шаблон, который не может совпасть, попадает в invalidPatterns", () => {
    const policy = createRedirectPolicy(["exa mple.com", "*.", "client.example.org"]);
    expect(policy.invalidPatterns).toEqual(["exa mple.com", "*."]);
    expect(policy.allows("https://client.example.org/cb")).toBe(true);
  });
});
