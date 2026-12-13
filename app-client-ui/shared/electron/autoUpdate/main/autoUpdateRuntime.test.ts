import { expect, describe, it } from "vitest";
import { AutoUpdateRuntime } from "./autoUpdateRuntime";

describe("electron/autoUpdate/main/AutoUpdateRuntime", () =>
{
  it("is off in a development run on every platform", () =>
  {
    expect(AutoUpdateRuntime.resolve({ packaged: false, platform: "win32", portable: false }).mode).toBe("off");
    expect(AutoUpdateRuntime.resolve({ packaged: false, platform: "linux", portable: false }).mode).toBe("off");
  });

  it("only notifies in a Windows portable build", () =>
  {
    expect(AutoUpdateRuntime.resolve({ packaged: true, platform: "win32", portable: true }).mode).toBe("notify");
  });

  it("updates an installed Windows build automatically", () =>
  {
    expect(AutoUpdateRuntime.resolve({ packaged: true, platform: "win32", portable: false }).mode).toBe("automatic");
  });

  it("only notifies on unsigned macOS", () =>
  {
    const resolution = AutoUpdateRuntime.resolve({ packaged: true, platform: "darwin", portable: false });
    expect(resolution.mode).toBe("notify");
    expect(resolution.reason).toContain("macOS");
  });

  it("updates a packaged Linux build automatically", () =>
  {
    expect(AutoUpdateRuntime.resolve({ packaged: true, platform: "linux", portable: false }).mode).toBe("automatic");
  });

  it("throws on an unsupported platform", () =>
  {
    expect(() => AutoUpdateRuntime.resolve({ packaged: true, platform: "aix", portable: false })).toThrow("Unsupported update platform");
  });
});
