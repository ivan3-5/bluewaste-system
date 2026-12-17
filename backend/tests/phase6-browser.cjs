// Optional Chrome coverage for test:workflow. Only the isolated test build is served.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

exports.open = async function open(app, server, password) {
  const review = process.env.PHASE6D_REVIEW === "1";
  const phase7 = process.env.PHASE7_QA === "1";
  const stage = phase7 ? "phase7" : review ? "phase6d" : "phase6b";
  const dir = path.resolve(__dirname, "../../out", stage, "source/web");
  assert.ok(fs.existsSync(path.join(dir, ".next/BUILD_ID")), "Build the isolated web copy first");
  assert.ok(!fs.readdirSync(dir).some(name => /^\.env($|\.)/.test(name)));
  const { address, port } = server.address();
  assert.equal(address, "127.0.0.1");
  const origin = "http://127.0.0.1:" + port;
  const next = require("next")({ dev: false, dir, hostname: address, port });
  let browser;
  const close = async () => {
    await browser?.close();
    await next.close();
  };
  try {
    await next.prepare();
    const handle = next.getRequestHandler();
    app.use((req, res) => handle(req, res));
    browser = await chromium.launch({ channel: "chrome", headless: true });
    // A browser behind Manila time must still show the Panabo calendar day.
    const page = await browser.newPage({ locale: "en-US", timezoneId: "America/Los_Angeles" });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      if (response.status() >= 400) errors.push(response.status() + " " + new URL(response.url()).pathname);
    });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const button = name => page.getByRole("button", { name, exact: true });
    await page.goto(origin + "/dashboard/notifications");
    await page.waitForURL(origin + "/login**");
    await page.waitForLoadState("networkidle");
    await page.locator("#email").fill("admin@example.test");
    await page.locator("#password").fill(password);
    await button("Sign In").click();
    await page.waitForURL(origin + "/dashboard");
    if (phase7) {
      const bell = page.getByRole("button", { name: /^Notifications(,|$)/ }).first();
      let reads = 0;
      let offline = true;
      const inbox = /^\/api\/(?:v1\/)?notifications\/?$/;
      const intercept = async route => {
        reads++;
        if (offline) return route.abort("failed");
        return route.continue();
      };
      const matches = url => url.origin === origin && inbox.test(url.pathname);
      await page.route(matches, intercept);
      await Promise.all([
        page.waitForResponse(response => response.url().includes("/notifications/unread-count")),
        page.reload(),
      ]);
      await bell.waitFor();
      assert.equal(reads, 0, "Closed notification bell fetched the inbox");
      await bell.click();
      await page.getByText("Couldn't load notifications.", { exact: true }).waitFor();
      assert.ok(reads > 0);
      assert.equal(await page.getByText("No notifications yet").count(), 0);
      offline = false;
      await button("Try again").click();
      await page.getByText("No notifications yet", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.unroute(matches, intercept);
      console.log("PASS Chrome closed bell skips inbox reads and a failed load recovers on retry");
    }
    await Promise.all([
      page.waitForRequest(req => req.url().startsWith(origin + "/api/notifications/sync?since=")),
      page.goto(origin + "/dashboard/notifications"),
    ]);
    console.log("PASS Chrome signed-out redirect, admin sign-in and inbox connection");

    return {
      close,
      async checkInbox(report) {
        const alert = page.getByRole("heading", { name: review ? "Photo review needed" : "New Waste Report", exact: true });
        await alert.waitFor();
        assert.equal(await alert.count(), 1);
        for (const [action, label] of [["read", "Mark as read"], ["unread", "Mark as unread"]]) {
          const response = page.waitForResponse(res =>
            res.request().method() === "PUT" && res.url().endsWith("/" + action));
          await button(label).click();
          assert.equal((await response).status(), 200);
        }
        await page.reload();
        await button("Mark as read").waitFor();
        await page.getByRole("link", { name: "View Report" }).click();
        await page.waitForURL(origin + "/dashboard/reports/" + report.id);
        await page.getByText("Reported Date", { exact: true }).waitFor();
        await page.getByAltText("Citizen submission 1", { exact: true }).first().evaluate(image => image.decode());
        if (review) {
          await page.getByRole("heading", { name: "Photo review needed" }).waitFor();
          await page.goto(origin + "/dashboard/reports");
          await page.getByRole("link", { name: "Needs photo review" }).click();
          await page.waitForURL(origin + "/dashboard/reports?review=photos");
          await page.getByText("Photo review", { exact: true }).waitFor();
          assert.equal(await page.locator('a[href="/dashboard/reports/' + report.id + '"]').count(), 1);
          console.log("PASS Chrome pending photo review queue and report detail");
        }
        console.log("PASS Chrome live citizen alert, read/unread persistence and report link");
      },
      async checkReportDate(report) {
        await page.goto(origin + "/dashboard/reports/" + report.id);
        const date = label => page.getByText(label, { exact: true }).and(page.locator("dt"));
        await date("Reported Date").waitFor();
        assert.equal(await date("Reported Date").locator("+ dd").innerText(), "November 19, 2026");
        await button("Generate Report").click();
        await date("Report date").waitFor();
        assert.equal(await date("Report date").locator("+ dd").innerText(), "November 19, 2026");
        await page.reload();
        const data = page.waitForResponse(res => res.url().endsWith("/schedules/" + report.cleanupScheduleId + "/report"));
        await button("Combined Report").click();
        assert.equal((await data).status(), 200);
        const field = page.getByLabel(/^Report date/);
        await field.waitFor();
        assert.equal(await field.inputValue(), "2026-11-19");
        assert.deepEqual(errors, []);
        console.log("PASS Chrome Report Details, Generate Report and Combined Report use 11/19/2026");
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};
