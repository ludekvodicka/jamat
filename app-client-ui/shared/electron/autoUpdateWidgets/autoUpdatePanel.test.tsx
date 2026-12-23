import { expect, describe, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DtoAutoUpdateStatus } from "../autoUpdate/common/autoUpdate.dto";
import { AutoUpdateView } from "../autoUpdate/common/autoUpdateView";
import type { AutoUpdateController } from "../autoUpdate/renderer/useAutoUpdate";
import { AutoUpdatePanel } from "./autoUpdatePanel";

function controller(status: DtoAutoUpdateStatus): AutoUpdateController
{
  return { status, view: AutoUpdateView.describe(status), check: () => undefined, install: () => undefined, openReleasePage: () => undefined };
}

const release = { version: "2.0.0", name: "Version 2", date: "2026-10-01T10:00:00.000Z", notes: "Fixed <b>bold</b> text" };

describe("electron/autoUpdateWidgets/AutoUpdatePanel", () =>
{
  it("renders nothing while closed", () =>
  {
    const update = controller({ running: "1.0.0", mode: "automatic", releasePage: true, state: { kind: "ready", release } });
    expect(renderToStaticMarkup(<AutoUpdatePanel update={update} open={false} onClose={() => undefined} />)).toBe("");
  });

  it("shows the release, escaped notes and the ready actions", () =>
  {
    const update = controller({ running: "1.0.0", mode: "automatic", releasePage: true, state: { kind: "ready", release } });
    const html = renderToStaticMarkup(<AutoUpdatePanel update={update} open={true} onClose={() => undefined} />);
    expect(html).toContain("Version 2.0.0 ready");
    expect(html).toContain("Version 2 (2026-10-01)");
    expect(html).toContain("Fixed &lt;b&gt;bold&lt;/b&gt; text");
    expect(html).toContain("Restart and install");
    expect(html).toContain("View the release");
    expect(html).not.toContain("Check now");
  });

  it("allows overriding the release page button label", () =>
  {
    const update = controller({ running: "1.0.0", mode: "automatic", releasePage: true, state: { kind: "ready", release } });
    const html = renderToStaticMarkup(<AutoUpdatePanel update={update} open={true} onClose={() => undefined} releasePageLabel="Open release notes" />);
    expect(html).toContain("Open release notes");
    expect(html).not.toContain("View the release");
  });

  it("offers Check now without a release link when there is no release page", () =>
  {
    const update = controller({ running: "1.0.0", mode: "automatic", releasePage: false, state: { kind: "current", checkedAt: 1 } });
    const html = renderToStaticMarkup(<AutoUpdatePanel update={update} open={true} onClose={() => undefined} />);
    expect(html).toContain("Check now");
    expect(html).not.toContain("View the release");
    expect(html).not.toContain("auto-update-notes");
    expect(html).toContain("Close");
  });
});
