import { expect, test } from "@playwright/test";
import {
  desktopHashForView,
  type View,
} from "../../apps/desktop/src/renderer/desktop-navigation";
import { launchDesktop } from "../support/desktop-core";

const routes = [
  ["dashboard", "[data-dashboard-page]"],
  ["activity", "[data-activity-page]"],
  ["analytics", "[data-analytics-page]"],
  ["code", ".coding-workspace-page"],
  ["review", ".orchestration-page"],
  ["gateway", ".orchestration-page"],
  ["settings", ".page-settings"],
  ["connections", ".page-settings"],
] as const satisfies ReadonlyArray<readonly [View, string]>;

test("desktop pages fill their workbench while Chat keeps its gutter", async () => {
  const desktop = await launchDesktop();
  const { app, page } = desktop;
  try {
    for (const width of [1320, 520]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(width, 790);
      }, width);
      await expect
        .poll(() => page.evaluate(() => window.innerWidth))
        .toBe(width);

      for (const [view, selector] of routes) {
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, desktopHashForView(view));
        const frame = page.locator(`[data-view="${view}"]`);
        const surface = frame.locator(selector).first();
        await expect(surface).toBeVisible();
        await expect
          .poll(
            () =>
              surface.evaluate((element) => {
                const viewport = element.closest("[data-view]");
                if (!viewport) return null;
                const container = viewport.getBoundingClientRect();
                const content = element.getBoundingClientRect();
                return [
                  Math.round(content.x - container.x),
                  Math.round(content.y - container.y),
                  Math.round(content.width - viewport.clientWidth),
                ];
              }),
            { message: `${view} at ${width}px` },
          )
          .toEqual([0, 0, 0]);
        expect(
          await surface.evaluate(
            (element) => getComputedStyle(element).padding,
          ),
        ).toBe("0px");

        if (view === "settings" || view === "connections") {
          expect(
            await frame.evaluate(
              (element) => getComputedStyle(element).overflowY,
            ),
          ).toBe("hidden");
          const content = surface.locator(".dl-settings-content");
          await expect(content).toBeVisible();
          if (view === "settings" && width === 1320) {
            // A visible DOM node can still be a blank compositor tile on Retina.
            // Sample the full frame so a clipped capture cannot force a repaint.
            const labels = [
              content.getByText("Application updates", { exact: true }),
              content.getByText("Display preferences", { exact: true }),
              page
                .getByRole("navigation", { name: "Workspace navigation" })
                .getByRole("button", { name: "Settings", exact: true }),
            ];
            for (const label of labels) await expect(label).toBeInViewport();
            await expect
              .poll(
                async () => {
                  const boxes = await Promise.all(
                    labels.map((label) => label.boundingBox()),
                  );
                  return app.evaluate(async ({ BrowserWindow }, boxes) => {
                    const win = BrowserWindow.getAllWindows()[0];
                    if (!win) throw new Error("Missing workbench window");
                    const frame = await win.capturePage();
                    const scale =
                      frame.getSize().width / win.getContentSize()[0];
                    return boxes.map((box) => {
                      if (!box) return false;
                      const pixels = frame
                        .crop({
                          x: Math.floor(box.x * scale),
                          y: Math.floor(box.y * scale),
                          width: Math.floor(box.width * scale),
                          height: Math.floor(box.height * scale),
                        })
                        .toBitmap();
                      let min = 255,
                        max = 0;
                      // Green is the second byte in both BGRA and RGBA.
                      for (let i = 1; i < pixels.length; i += 4) {
                        const green = pixels.readUInt8(i);
                        min = Math.min(min, green);
                        max = Math.max(max, green);
                      }
                      return max - min > 40;
                    });
                  }, boxes);
                },
                { message: "Settings labels must paint in the native frame" },
              )
              .toEqual([true, true, true]);
            const rows = surface.locator(
              ".dl-settings-menu-group .dl-context-action-menu-row",
            );
            await expect(rows.first()).toBeVisible();
            expect(
              await rows.evaluateAll((items) =>
                items.every((row) => {
                  const label = row
                    .querySelector(".dl-settings-menu-label")
                    ?.getBoundingClientRect();
                  const action = row
                    .querySelector(".dl-context-action-trigger")
                    ?.getBoundingClientRect();
                  return (
                    label &&
                    action &&
                    label.width > 0 &&
                    label.right <= action.left
                  );
                }),
              ),
              "Settings actions must leave room for each section label",
            ).toBe(true);
          }
          expect(
            await content.evaluate(
              (element) => getComputedStyle(element).overflowY,
            ),
          ).toBe("auto");
        }
      }

      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, desktopHashForView("chat"));
      const chat = page.locator('[data-view="chat"]');
      const composer = chat.getByRole("combobox", { name: /^Message /u });
      await expect(composer).toBeVisible();
      await expect(
        chat.getByRole("button", { name: "Context unavailable" }),
      ).toHaveCount(0);
      if (width === 1320) {
        const starter = chat.getByRole("button", {
          name: "Research",
          exact: true,
        });
        await starter.click();
        await expect(composer).toBeFocused();
        await expect(composer).toHaveValue("Research a question");
        await expect(starter).toBeHidden();
        await composer.fill("/");
        await expect(
          chat.getByRole("listbox", { name: "Chat commands" }),
        ).toBeVisible();
        await composer.fill("");
      } else {
        await expect(
          chat.getByText("Starter prompts", { exact: true }),
        ).toBeVisible();
      }
      const container = await chat.boundingBox();
      const input = await composer.boundingBox();
      expect(
        container && input ? container.width - input.width : 0,
      ).toBeGreaterThan(12);
    }
  } finally {
    await desktop.dispose();
  }
});
