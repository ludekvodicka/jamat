import { expect, describe, it, vi } from "vitest";
import { AutoUpdateMain } from "./autoUpdateMain";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getVersion: () => "1.0.0",
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: () => undefined,
    removeHandler: () => undefined,
  },
  shell: {
    openExternal: () => Promise.resolve(),
  },
}));

vi.mock("electron-updater", () => ({
  default: {
    autoUpdater: null,
  },
}));

describe("electron/autoUpdate/main/AutoUpdateMain", () =>
{
  it("requires allowedHosts in AutoUpdateMainOptions at compile time", () =>
  {
    const createWithoutAllowedHosts = () =>
    {
      // @ts-expect-error allowedHosts is required on AutoUpdateMainOptions
      return new AutoUpdateMain({ releasePageUrl: null });
    };
    expect(typeof createWithoutAllowedHosts).toBe("function");
  });

  it("accepts null releasePageUrl with empty allowedHosts", () =>
  {
    const main = new AutoUpdateMain({ releasePageUrl: null, allowedHosts: [] });
    expect(main.getStatus().releasePage).toBe(false);
  });

  it("accepts an https releasePageUrl matching allowedHosts regardless of host casing and whitespace", () =>
  {
    const main = new AutoUpdateMain({
      releasePageUrl: version => version
        ? `https://releases.example.com/app/tag/v${version}`
        : "https://releases.example.com/app",
      allowedHosts: ["  Releases.Example.COM  "],
    });
    expect(main.getStatus().releasePage).toBe(true);
  });

  it("throws when releasePageUrl is configured with empty allowedHosts", () =>
  {
    expect(() => new AutoUpdateMain({
      releasePageUrl: () => "https://releases.example.com/app",
      allowedHosts: [],
    })).toThrow(/releases\.example\.com.*allowedHosts \[\]/);
  });

  it("throws when releasePageUrl host is not in allowedHosts", () =>
  {
    expect(() => new AutoUpdateMain({
      releasePageUrl: () => "https://releases.example.com/app",
      allowedHosts: ["other.example.com"],
    })).toThrow(/releases\.example\.com.*allowedHosts \[other\.example\.com\]/);
  });

  it("throws when releasePageUrl uses http or is malformed", () =>
  {
    expect(() => new AutoUpdateMain({
      releasePageUrl: () => "http://releases.example.com/app",
      allowedHosts: ["releases.example.com"],
    })).toThrow(/http:\/\/releases\.example\.com\/app/);

    expect(() => new AutoUpdateMain({
      releasePageUrl: () => "not a url",
      allowedHosts: ["releases.example.com"],
    })).toThrow(/not a url/);
  });
});
