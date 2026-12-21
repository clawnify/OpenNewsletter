import { describe, expect, it } from "vitest";
import { getEmailProvider } from "./index";

/** A workspace whose broker answers `getToken("resend")` with `token`. */
function withConnection(token: string | null) {
  return {
    CLAWNIFY_ORG_ID: "org_1",
    CREDENTIALS: {
      getToken: async (service: string) => (service === "resend" ? token : null),
      listConnected: async () => (token ? ["resend"] : []),
      executeTool: async () => ({ data: null, error: "unused", successful: false }),
      searchActions: async () => [],
    },
  };
}

/** The key a provider was built with (private, read for the test only). */
const keyOf = (p: unknown) => (p as { apiKey: string }).apiKey;

describe("getEmailProvider", () => {
  it("uses the workspace's Resend connection over a leftover RESEND_API_KEY", async () => {
    const env = { ...withConnection("re_connection"), RESEND_API_KEY: "re_leftover" };
    expect(keyOf(await getEmailProvider(env as never))).toBe("re_connection");
  });

  it("takes RESEND_API_KEY when there is no connection, as outside Clawnify", async () => {
    expect(keyOf(await getEmailProvider({ RESEND_API_KEY: "re_own" } as never))).toBe("re_own");
    const env = { ...withConnection(null), RESEND_API_KEY: "re_own" };
    expect(keyOf(await getEmailProvider(env as never))).toBe("re_own");
  });

  it("has no provider with neither", async () => {
    expect(await getEmailProvider(withConnection(null) as never)).toBeNull();
  });
});
