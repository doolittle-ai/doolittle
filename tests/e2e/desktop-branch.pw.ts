import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { writeBranchAgent } from "../support/branch-agent";
import { agentRequest, launchDesktop } from "../support/desktop-core";
import { sampleTree } from "../support/desktop-resources";

async function openNewChat(fresh: Page) {
  await fresh
    .getByRole("button", { name: "New conversation", exact: true })
    .first()
    .click();
  await fresh.getByLabel("Project for new chat").selectOption("unscoped");
  await fresh
    .getByRole("button", { name: "Start chat with Doolittle" })
    .click();
  const chat = fresh.getByRole("combobox", { name: "Message Doolittle" });
  await expect(
    fresh.getByRole("button", { name: "Start chat with Doolittle" }),
  ).toBeHidden();
  await expect(chat).toBeVisible();
  await expect(chat).toBeFocused();
  await expect(chat).toHaveValue("");
  return chat;
}

const liveHome = process.env.DOOLITTLE_HANDOFF_TEST_HOME;
test(
  liveHome
    ? "recall real Hermes and OpenClaw results in a new chat after restart"
    : "review an agent branch and return quoted text to the original draft",
  async () => {
    test.skip(process.platform === "win32", "Unix executable fixture");
    if (liveHome) test.setTimeout(360000);
    const d = await launchDesktop(undefined, {
      localModel: liveHome
        ? {
            baseUrl:
              "http://127.0.0.1:" +
              (process.env.DOOLITTLE_HANDOFF_OLLAMA_PORT ?? "11434"),
            model: process.env.DOOLITTLE_HANDOFF_MODEL ?? "qwen2.5:3b",
            embedding:
              process.env.DOOLITTLE_HANDOFF_EMBEDDING ??
              "nomic-embed-text:latest",
          }
        : undefined,
    });
    const { page, app } = d;
    page.setDefaultTimeout(4000);
    try {
      const home = await app.evaluate(() => process.env.HOME ?? "");
      expect(home).toBe(join(d.profile, "runtime"));
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      const launchers = ["hermes", "openclaw"];
      if (liveHome) {
        if (!/^\/[a-zA-Z0-9_./-]+$/.test(liveHome))
          throw new Error(
            "Use a dedicated absolute test home without shell characters",
          );
        for (const agent of ["hermes-text", "openclaw-text"])
          if (existsSync(join(liveHome, ".local/bin", agent)))
            launchers.push(agent);
        for (const agent of launchers) {
          writeFileSync(
            join(home, ".local/bin", agent),
            `#!/bin/sh\nexport HOME="${liveHome}"\nexport PATH="$HOME/.local/bin:$PATH"\n/usr/bin/touch "$0.used"\nexec "$HOME/.local/bin/${agent}" "$@"\n`,
            { mode: 0o700 },
          );
        }
      } else writeBranchAgent(join(home, ".local/bin/hermes"));
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async (
          ...args: (
            | import("electron").BaseWindow
            | import("electron").MessageBoxOptions
          )[]
        ) => {
          const opts = args.at(-1);
          return {
            response:
              opts &&
              "detail" in opts &&
              opts.title === "External agent" &&
              (opts.detail?.endsWith("reviewed task") ||
                opts.detail?.includes(
                  "Answer in one sentence using this fact:",
                ))
                ? 0
                : 1,
            checkboxChecked: false,
          };
        };
      });
      await agentRequest(page, "/sessions/import", "POST", {
        archive: {
          schema: "doolittle.session.archive",
          version: 1,
          manifest: {
            exportedAt: "2026-11-19T16:00:00.000Z",
            messageCount: 1,
            attachmentCount: 0,
            omissions: [],
          },
          source: { application: "Doolittle", sessionId: "test" },
          session: { title: "Agent test chat" },
          messages: [
            {
              id: "test-user",
              role: "user",
              text: "Original private message",
              createdAt: "2026-11-19T15:00:00.000Z",
            },
          ],
        },
      });
      await page.reload();
      const click = async (name: string) =>
        page.getByRole("button", { name, exact: true }).first().click();
      await click("Conversation options");
      await page
        .getByText("Conversation history", { exact: true })
        .filter({ visible: true })
        .first()
        .click();
      await page
        .locator("[data-sessions-page]")
        .getByText("Agent test chat", { exact: true })
        .first()
        .click();
      await click("Agent branches");
      await click("Use recent messages");
      const input = page.getByLabel("Text to share");
      await expect(input).toHaveValue("You: Original private message");
      if (liveHome) {
        if (process.env.DOOLITTLE_HANDOFF_TEST_PROFILE === "full")
          await page.getByLabel("Agent profile").selectOption("full");
        let saved = 0;
        for (const [agent, fact, codename] of [
          ["hermes", "The bakery sells rye bread.", "rye"],
          ["hermes", "The car mechanic works at Juniper Garage.", "Juniper"],
          ["openclaw", "The library opens every Tuesday.", "Tuesday"],
          ["openclaw", "The veterinary clinic for pets is Saffron.", "Saffron"],
        ]) {
          await page.getByLabel("External agent").selectOption(agent);
          await input.fill(
            `This is a simple chat. Do not use any tools or files. Repeat exactly. Answer in one sentence using this fact: ${fact}`,
          );
          const started = performance.now();
          await click("Review and send");
          await expect(page.getByText("ElizaOS memory · saved")).toHaveCount(
            ++saved,
            { timeout: 145000 },
          );
          const selected =
            process.env.DOOLITTLE_HANDOFF_TEST_PROFILE !== "full" &&
            launchers.includes(`${agent}-text`)
              ? `${agent}-text`
              : agent;
          expect(existsSync(join(home, ".local/bin", `${selected}.used`))).toBe(
            true,
          );
          console.log(
            "handoff",
            agent,
            Math.round(performance.now() - started),
            "ms",
          );
          await expect(page.locator("details[open] > p").first()).toContainText(
            codename,
          );
        }
        // Close directly in History while the last branch is expanded.
        await expect(page.locator("[data-sessions-page]")).toBeVisible();
        await d.close();
        for (const agent of launchers)
          unlinkSync(join(home, ".local/bin", agent));
        await d.restart();
        const fresh = d.page;
        const chat = await openNewChat(fresh);
        if (Number(process.env.DOOLITTLE_TEST_HIBERNATE_MS)) {
          await chat.fill("Unsent draft");
          await d.app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].hide(),
          );
          await expect
            .poll(() => existsSync(join(home, "pglite.desktop-wake.json")), {
              timeout: 15000,
            })
            .toBe(true);
          await expect
            .poll(() =>
              fresh.evaluate(
                async () => (await window.doolittle.getBackendState()).phase,
              ),
            )
            .toBe("ready");
          const status = await agentRequest<{
            startup: { phases: { runtime: { status: string } } };
          }>(fresh, "/runtime/status?view=workspace");
          expect(status.startup.phases.runtime.status).toBe("deferred");
          await d.app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].show(),
          );
          await expect(chat).toHaveValue("Unsent draft");
        }
        await chat.fill(
          "Where should I take my automobile for repairs and which animal hospital treats my dog?",
        );
        await fresh
          .getByRole("button", { name: "Send message", exact: true })
          .first()
          .click();
        await expect(
          fresh.getByLabel("Conversation detail").filter({ has: chat }),
        ).toContainText(/Juniper[\s\S]*Saffron|Saffron[\s\S]*Juniper/i, {
          timeout: 45000,
        });
        if (process.env.DOOLITTLE_MEASURE_HANDOFF === "1") {
          await new Promise((resolve) => setTimeout(resolve, 450));
          console.log(
            JSON.stringify(
              sampleTree(d.app.process().pid, process.platform === "darwin"),
            ),
          );
        }
        return;
      }
      await input.fill("reviewed task");
      await click("Review and send");
      await page
        .getByText("reviewed task ✓", { exact: true })
        .waitFor({ timeout: 45000 });
      await expect(page.getByText("ElizaOS memory · saved")).toBeVisible();
      await click("Remove branch and memory");
      await expect(page.getByText("ElizaOS memory · saved")).toHaveCount(0);
      await input.fill("reviewed task");
      await click("Review and send");
      await expect(page.getByText("ElizaOS memory · saved")).toBeVisible({
        timeout: 45000,
      });
      await click("Add reply to original draft");
      const composer = page.getByRole("combobox", {
        name: "Message Doolittle",
      });
      await expect(composer).toHaveValue(/> reviewed task ✓$/u);
      await click("Conversation options");
      await page
        .getByText("Conversation history", { exact: true })
        .filter({ visible: true })
        .first()
        .click();
      await expect(page.locator("[data-sessions-page]:visible")).toHaveCount(1);
      await d.restart();
      const next = await openNewChat(d.page);
      await d.page.keyboard.type("first keystrokes");
      await expect(next).toHaveValue("first keystrokes");
    } finally {
      await d.dispose();
    }
  },
);
