import { expect, test, type Page } from "@playwright/test";

const apiBase = process.env.PLAYWRIGHT_API_BASE_URL ?? "http://127.0.0.1:3100";

function snapshot(
  state: "preparing" | "armed" | "awaiting_late_start" | "running" | "ended",
  options: { now?: number; remainingSeconds?: number } = {},
) {
  const now = options.now ?? Date.now();
  const runningRemainingMs = (options.remainingSeconds ?? 25 * 60) * 1_000;
  const preparing = state === "preparing" || state === "armed";
  return {
    serverNow: new Date(now).toISOString(),
    serverNowEpochMs: now,
    session: {
      id: "00000000-0000-4000-8000-000000000101",
      taskId: "00000000-0000-4000-8000-000000000102",
      state,
      version: state === "ended" ? 4 : state === "running" ? 3 : state === "armed" || state === "awaiting_late_start" ? 2 : 1,
      plannedStartAt: preparing ? new Date(now + 45_000).toISOString() : new Date(now - 20 * 60_000).toISOString(),
      plannedEndAt: new Date(now + runningRemainingMs).toISOString(),
      pausedAt: null,
      endedAt: state === "ended" ? new Date(now).toISOString() : null,
      rawActiveSeconds: 1_200,
    },
    task: {
      id: "00000000-0000-4000-8000-000000000102",
      title: "完成专注窗口结构验收",
      timeZone: "Asia/Shanghai",
      startAt: preparing ? new Date(now + 45_000).toISOString() : new Date(now - 20 * 60_000).toISOString(),
      endAt: new Date(now + runningRemainingMs).toISOString(),
    },
    phase: state === "ended" ? "ended" : state === "preparing" ? "preparation" : state === "armed" ? "armed" : state === "awaiting_late_start" ? "awaiting_late_start" : "focus",
    phaseStartedAt: preparing ? new Date(now - 15_000).toISOString() : new Date(now - 20 * 60_000).toISOString(),
    phaseEndsAt: state === "ended" ? null : preparing ? new Date(now + 45_000).toISOString() : new Date(now + runningRemainingMs).toISOString(),
    phaseEndsAtEpochMs: state === "ended" ? null : preparing ? now + 45_000 : now + runningRemainingMs,
    sessionEndsAt: new Date(now + runningRemainingMs).toISOString(),
    sessionEndsAtEpochMs: now + runningRemainingMs,
    currentSegment: state === "ended" || preparing ? null : {
      position: 0,
      segmentType: "focus",
      durationMinutes: 45,
      startsAt: new Date(now - 20 * 60_000).toISOString(),
      endsAt: new Date(now + runningRemainingMs).toISOString(),
    },
    nextSegment: null,
    segments: [],
  };
}

async function routeProfile(page: Page, focusTheme: "ink" | "flip" | "nixie" | "vapor" | "cyber" = "ink") {
  await page.route(`${apiBase}/api/v1/user-profile`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      profile: {
        focusTheme,
        desktopFocusEnabled: true,
        focusPreparationWindowEnabled: true,
        focusTimerWindowEnabled: true,
        focusEvaluationEnabled: true,
      },
    }),
  }));
}

test.describe("独立专注窗口", () => {
  test("置顶与锁定固定在标题栏，底部只保留明确的计时动作", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: snapshot("running").session, snapshot: snapshot("running") }),
    }));

    await page.goto("/?focus-mini=1");

    const titlebar = page.locator(".focus-mini-titlebar");
    await expect(titlebar.getByRole("button", { name: "始终置顶" })).toBeVisible();
    await expect(titlebar.getByRole("button", { name: "锁定窗口位置" })).toBeVisible();
    await expect(titlebar.getByRole("button", { name: "最小化专注窗口" })).toBeVisible();
    await expect(titlebar.getByRole("button", { name: "关闭专注窗口" })).toBeVisible();
    await expect(page.getByTitle("打开主界面")).toHaveCount(0);

    const actions = page.locator(".focus-mini-controls");
    // while running the only control left at the bottom is the auto-show setting
    await expect(actions.getByRole("button")).toHaveCount(1);
    await expect(actions.getByRole("button", { name: "开始时自动出现" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test("T-1 在桌面显示开始确认，并在任一端确认后共享已确认状态", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    let confirmed = false;
    let confirmCount = 0;
    await page.route(`${apiBase}/api/v1/focus-sessions/overlapping-preparation`, (route) => {
      const value = snapshot(confirmed ? "armed" : "preparing");
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: value.session, snapshot: value }),
      });
    });
    await page.route(`${apiBase}/api/v1/focus-sessions/*/skip-preparation`, async (route) => {
      confirmCount += 1;
      confirmed = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: snapshot("armed").session }),
      });
    });

    await page.goto("/?focus-mini=1&focus-preparation=1");
    await expect(page.getByRole("button", { name: "我会准时开始" })).toBeVisible();
    await expect(page.getByRole("button", { name: "另有安排" })).toBeVisible();
    await expect(page.getByRole("button", { name: "取消任务" })).toBeVisible();
    await expect(page.getByLabel("专注提示名言")).toBeVisible();
    await expect(page.locator(".focus-mini-quote")).toHaveCount(1);
    await page.getByRole("button", { name: "我会准时开始" }).click();
    await expect(page.getByText("已确认", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "我会准时开始" })).toHaveCount(0);
    expect(confirmCount).toBe(1);
  });

  test("迟到开始撞上版本刷新时自动用最新会话重试一次", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    await page.addInitScript(() => {
      const commands: string[] = [];
      Object.assign(window, {
        __focusTestCommands: commands,
        __TAURI_INTERNALS__: {
          invoke: async (command: string) => {
            commands.push(command);
            if (command === "focus_mini_settings") {
              return { x: null, y: null, positionMode: "bottom_right", alwaysOnTop: true, locked: false, autoShow: true, notifyStart: true, notifyPhaseChange: true, notifyComplete: true };
            }
            return null;
          },
        },
      });
    });
    let actionCount = 0;
    const initial = snapshot("awaiting_late_start");
    let current = { ...initial, session: { ...initial.session, version: 1 } };
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: current.session, snapshot: current }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/snapshot`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: current.session, snapshot: current }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/skip-preparation`, async (route) => {
      actionCount += 1;
      if (actionCount === 1) {
        current = snapshot("awaiting_late_start");
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: "focus_session_version_conflict", session: current.session }),
        });
        return;
      }
      current = snapshot("running");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: current.session }),
      });
    });

    await page.goto("/?focus-mini=1");
    await page.getByRole("button", { name: "现在开始计时" }).click();
    await expect(page.getByText("专注", { exact: true })).toBeVisible();
    expect(actionCount).toBe(2);
    expect(await page.evaluate(() => (window as Window & { __focusTestCommands?: string[] }).__focusTestCommands ?? [])).not.toContain("focus_mini_hide");
  });

  test("动作响应丢失时使用同一命令 ID 安全重试", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    let current = snapshot("awaiting_late_start");
    const commandIds: string[] = [];
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ session: current.session, snapshot: current }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/snapshot`, (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ session: current.session, snapshot: current }),
    }));
    let actionCount = 0;
    await page.route(`${apiBase}/api/v1/focus-sessions/*/skip-preparation`, async (route) => {
      actionCount += 1;
      commandIds.push(String((route.request().postDataJSON() as Record<string, unknown>).commandId));
      if (actionCount === 1) {
        await route.abort("failed");
        return;
      }
      current = snapshot("running");
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ session: current.session }) });
    });

    await page.goto("/?focus-mini=1");
    await page.getByRole("button", { name: "现在开始计时" }).click();
    await expect(page.getByText("专注", { exact: true })).toBeVisible();
    expect(commandIds).toHaveLength(2);
    expect(commandIds[1]).toBe(commandIds[0]);
  });

  test("评价框无互动 60 秒后自动隐藏，并在互动后重新计时", async ({ page }) => {
    const fixedNow = new Date("2026-08-19T10:00:00.000Z");
    await page.clock.install();
    await page.clock.setFixedTime(fixedNow);
    await page.setViewportSize({ width: 540, height: 620 });
    await routeProfile(page);
    await page.route(`${apiBase}/api/v1/focus-sessions/pending-evaluation`, (route) => {
      const value = snapshot("ended", { now: fixedNow.getTime() });
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: value.session, snapshot: value }),
      });
    });

    await page.goto("/?focus-mini=1&focus-evaluation=1");
    await expect(page.getByText(/无操作，60 秒后自动关闭并保留为待评价/)).toBeVisible();
    await page.clock.fastForward(59_000);
    await page.getByLabel("专注过程与原因").fill("补充一条过程记录");
    await page.clock.fastForward(59_000);
    await expect(page.locator(".cyber-evaluation")).toBeVisible();
    await page.clock.fastForward(1_000);
    await expect(page.locator(".cyber-evaluation")).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("personal-ai.focus-evaluation-dismissed.00000000-0000-4000-8000-000000000101"))).toBe("1");
  });

  test("评价窗用鼠标点选也能分别保存客观结果与主观感受", async ({ page }) => {
    await page.setViewportSize({ width: 540, height: 620 });
    await routeProfile(page);
    let evaluated = false;
    let payload: Record<string, unknown> | null = null;
    await page.route(`${apiBase}/api/v1/focus-sessions/pending-evaluation`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(evaluated
        ? { session: null, snapshot: null }
        : { session: snapshot("ended").session, snapshot: snapshot("ended") }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/evaluate`, async (route) => {
      payload = route.request().postDataJSON() as Record<string, unknown>;
      evaluated = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: { ...snapshot("ended").session, state: "evaluated", version: 5 } }),
      });
    });

    await page.goto("/?focus-mini=1&focus-evaluation=1");
    await expect(page.getByRole("heading", { name: "完成专注窗口结构验收" })).toBeVisible();
    await page.getByRole("option", { name: /部分完成/ }).click();
    await page.getByLabel("实际完成进度").fill("63");
    await page.getByRole("option", { name: /一般/ }).click();
    await page.getByLabel("专注过程与原因").fill("中途处理了一次临时事项。\n剩余部分明天继续。");
    await page.getByRole("button", { name: /SAVE_RESULT/ }).click();

    await expect(page.getByText("记录已经保存")).toBeVisible();
    expect(payload).toMatchObject({
      outcome: "partial",
      progressPercent: 63,
      satisfaction: "neutral",
      note: "中途处理了一次临时事项。\n剩余部分明天继续。",
    });
    expect(payload).toHaveProperty("commandId");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test("评价已在另一窗口保存时识别为成功而不是继续报错", async ({ page }) => {
    await page.setViewportSize({ width: 540, height: 620 });
    await routeProfile(page);
    const ended = snapshot("ended");
    const evaluated = { ...ended, session: { ...ended.session, state: "evaluated", version: 5 } };
    await page.route(`${apiBase}/api/v1/focus-sessions/pending-evaluation`, (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ session: ended.session, snapshot: ended }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/evaluate`, (route) => route.fulfill({
      status: 409, contentType: "application/json", body: JSON.stringify({ error: "focus_session_version_conflict", session: evaluated.session }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/snapshot`, (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ session: evaluated.session, snapshot: evaluated }),
    }));

    await page.goto("/?focus-mini=1&focus-evaluation=1");
    await page.getByRole("button", { name: /SAVE_RESULT/ }).click();
    await expect(page.getByText("记录已经保存")).toBeVisible();
    await expect(page.getByText(/结果尚未保存|评价刚在另一处更新/)).toHaveCount(0);
  });

  test("默认主题：专注时黑底红字，数字为粗体大字并带分段进度，多个时间都完整显示", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    const fixedNow = new Date("2026-08-17T12:00:00.000Z");
    await page.clock.install();
    await page.clock.setFixedTime(fixedNow);
    await routeProfile(page, "ink");
    let remainingSeconds = 42;
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => {
      const value = snapshot("running", { now: fixedNow.getTime(), remainingSeconds });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ session: value.session, snapshot: value }) });
    });
    for (const [index, item] of [{ seconds: 42, label: "00:42" }, { seconds: 23 * 60 + 54, label: "23:54" }, { seconds: 4 * 60 + 32, label: "04:32" }].entries()) {
      remainingSeconds = item.seconds;
      if (index === 0) await page.goto("/?focus-mini=1");
      else await page.reload();
      const digits = page.locator(".focus-mini-digits");
      await expect(digits).toHaveText(item.label);
      expect(await digits.evaluate((node) => getComputedStyle(node).fontFamily)).toContain("Anton");
      await expect(page.locator(".focus-mini")).toHaveClass(/ink-dark/);
      await expect(page.locator(".focus-mini")).toHaveCSS("background-color", "rgb(18, 3, 6)");
      await expect(page.locator(".mini-stage.room-black")).toHaveCount(1);
      await expect(page.locator(".focus-motion-backdrop")).toHaveCount(0);
      const quote = page.locator(".focus-mini-quote");
      await expect(quote).toBeVisible();
      await expect(quote.locator("cite")).toContainText("《");
      const box = await digits.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 360).toBe(true);
    }
  });

  test("默认主题评价使用黑底红字终端问答，键盘可完成全部操作", async ({ page }) => {
    await page.setViewportSize({ width: 540, height: 620 });
    await routeProfile(page);
    let payload: Record<string, unknown> | null = null;
    await page.route(`${apiBase}/api/v1/focus-sessions/pending-evaluation`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ session: snapshot("ended").session, snapshot: snapshot("ended") }),
    }));
    await page.route(`${apiBase}/api/v1/focus-sessions/*/evaluate`, async (route) => {
      payload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ session: { ...snapshot("ended").session, state: "evaluated", version: 5 } }),
      });
    });

    await page.goto("/?focus-mini=1&focus-evaluation=1");
    await expect(page.locator(".focus-mini")).toHaveClass(/focus-theme-ink/);
    await expect(page.locator(".cyber-evaluation")).toHaveClass(/terminal-ink/);
    await expect(page.getByText("> evaluate --latest")).toBeVisible();
    expect(await page.locator(".cyber-evaluation").evaluate((node) => getComputedStyle(node).backgroundColor)).toBe("rgb(18, 3, 6)");
    const objective = page.getByRole("listbox", { name: "客观完成情况" });
    await expect(objective).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: /部分完成/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    const progress = page.getByLabel("实际完成进度");
    await expect(progress).toBeFocused();
    await progress.fill("63");
    await page.keyboard.press("Enter");

    const feeling = page.getByRole("listbox", { name: "主观感受" });
    await expect(feeling).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: /一般/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");

    const note = page.getByLabel("专注过程与原因");
    await expect(note).toBeFocused();
    await note.fill("终端键盘交互已完成。");
    await page.keyboard.press("Control+Enter");
    await expect(page.getByText("记录已经保存")).toBeVisible();
    expect(payload).toMatchObject({
      outcome: "partial",
      progressPercent: 63,
      satisfaction: "neutral",
      note: "终端键盘交互已完成。",
    });
  });

  test("在专注窗点“现在开始计时”：LET'S → BEGIN 完整播完后才开始，重建后的窗口不再重播", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    let startedAt = 0;
    let started = false;
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => {
      if (started) {
        const value = snapshot("running");
        value.phaseStartedAt = new Date(Date.now() - 2_000).toISOString();
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ session: value.session, snapshot: value }) });
      }
      return route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ session: snapshot("awaiting_late_start").session, snapshot: snapshot("awaiting_late_start") }),
    });
    });
    await page.route(`${apiBase}/api/v1/focus-sessions/*/skip-preparation`, async (route) => {
      startedAt = Date.now();
      started = true;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ session: snapshot("running").session }) });
    });
    await page.goto("/?focus-mini=1");
    const start = page.getByRole("button", { name: "现在开始计时" });
    await expect(start).toBeVisible();
    const clickedAt = Date.now();
    await start.click();
    const words = new Set<string>();
    while (Date.now() - clickedAt < 2_200) {
      const word = await page.locator(".lets-begin-fill-word").first().textContent({ timeout: 200 }).catch(() => null);
      if (word) words.add(word.replace(/\s+/g, ""));
      await page.waitForTimeout(60);
    }
    expect([...words]).toEqual(expect.arrayContaining(["LET'S", "BEGIN"]));
    expect(startedAt - clickedAt).toBeGreaterThanOrEqual(1_500);

    // The desktop now rebuilds the window for the running session: no second opening.
    await page.goto("/?focus-mini=1");
    await expect(page.locator(".focus-mini-digits")).toBeVisible();
    await page.waitForTimeout(1_000);
    await expect(page.locator(".lets-begin-fill")).toHaveCount(0);
  });

  test("计时开始后新建的专注窗即使加载慢了几秒也会播放开场", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 360 });
    await routeProfile(page);
    await page.route(`${apiBase}/api/v1/focus-sessions/current-execution`, (route) => {
      const value = snapshot("running");
      value.phaseStartedAt = new Date(Date.now() - 6_000).toISOString();
      value.session.id = "00000000-0000-4000-8000-000000000199";
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ session: value.session, snapshot: value }) });
    });
    await page.goto("/?focus-mini=1");
    await expect(page.locator(".lets-begin-fill-word")).toBeVisible();
  });
});
