// data-use-notice-off (FAC-176): a server without the simulation, like any deployed one, says nothing of new uses of account
// data to anybody, whatever the address has. The notice itself: data-use-notice.ts.
//
//   bun $V up
import type { Page } from "playwright-core";
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async ({ page, pageAs, apiAs, ui, step, check, shot }) => {
  const asked = "/?PRIVACY_REVIEW_SIMULATION=2031-03-01T00:00:00Z@2031-02-20T00:00:00Z,demo-a@linklog.test=bounced&dataUse=1";
  const visits = [["Demo A", 0, page], ["Demo B", 1, await pageAs(1)]] as [string, number, Page][];
  for (const [name, account, on] of visits) {
    await step(`${name}, plain and with parameters`);
    for (const path of ["/", asked]) {
      const read = on.waitForResponse((r) => new URL(r.url()).pathname === "/api/library" && r.ok());
      await on.goto(`${ui}${path}`);
      await (await read).finished();
      await settle(on);
      await check(`Nothing on the page (${path === "/" ? "plain" : "with parameters"})`, async () => (await on.getByRole("button", { name: "Toggle sidebar" }).isVisible()) && (await on.getByText(/using account data/).count()) === 0);
    }
    await check("Nor in the answer", async () => !("dataUse" in (await apiAs(account).get("/library?links=0"))));
  }
  await shot("off-library");
}) satisfies Journey;
