import { expect, test } from "bun:test";
import { CONSENT_REQUIRED, START_FAILED } from "@linklog/browser-protocol";
import { BridgeTimeout } from "../src/browser/bridge";
import { connectionAfterError, forgetsTabs } from "../src/browser/connection";

test("Browser view maps each way a request can fail to one state", () => {
  expect(connectionAfterError(new BridgeTimeout("slow"), "checking")).toBe("reconnecting");
  expect(connectionAfterError(new Error(CONSENT_REQUIRED), "checking")).toBe("consent");
  expect(connectionAfterError(new Error("The Linklog extension was reloaded. Reload this page."), "connected")).toBe("reload");
  expect(connectionAfterError(new Error(START_FAILED), "checking")).toBe("reload");
  expect(connectionAfterError(new Error("other"), "connected")).toBe("reconnecting");
  expect(connectionAfterError(new Error("other"), "checking")).toBe("missing");
});

test("only a consent withdrawal makes Browser view forget its tabs, so Connect shows without a reload (FAC-361)", () => {
  expect(forgetsTabs(new Error(CONSENT_REQUIRED))).toBe(true);
  for (const message of [START_FAILED, "other", "The Linklog extension was reloaded. Reload this page."])
    expect(forgetsTabs(new Error(message))).toBe(false);
  expect(forgetsTabs(new BridgeTimeout("slow"))).toBe(false);
});
