import { describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));
const { parsePairingLink } = await import("./native");

describe("parsePairingLink", () => {
  it("reads the server and code from the pairing QR code", () => {
    expect(parsePairingLink("tcal://pair?server=https%3A%2F%2Fcal.example.com%2F&code=ABCDE-FGHJK")).toEqual({ server: "https://cal.example.com", code: "ABCDE-FGHJK" });
  });
  it("ignores other links", () => {
    expect(parsePairingLink("https://example.com/pair?server=x&code=y")).toBeNull();
    expect(parsePairingLink("tcal://pair?server=https%3A%2F%2Fcal.example.com")).toBeNull();
    expect(parsePairingLink("not a url")).toBeNull();
  });
});
