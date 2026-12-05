import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LETS_BEGIN_WINDOW_MS, letsBeginRecentlyPlayed, markLetsBeginPlayed, playLetsBeginInWindow } from "./ui/FocusTerminal";
import { FocusRoom } from "./ui/FocusRoom";
import { CalendarClock, Check, Lock, Minus, PencilLine, Pin, PinOff, Play, SkipForward, Unlock, X, XCircle } from "lucide-react";
import { formatFocusClock } from "@personal-ai/domain/focus";
import type { FocusTheme } from "@personal-ai/domain/user-profile";
import { CyberFocusEvaluation } from "./CyberFocusEvaluation";
import {
  FocusEvaluationForm,
  progressForOutcome,
  validFocusEvaluation,
  type FocusOutcome,
  type FocusSatisfaction,
} from "./FocusEvaluationForm";
import { FocusThemeClock } from "./FocusThemeClock";
import { FocusMotionBackdrop } from "./FocusMotionBackdrop";
import { focusQuote } from "./focus-quotes";
import {
  evaluateFocusSession,
  focusPhaseProgress,
  focusRemainingSeconds,
  invokeDesktop,
  loadFocusSnapshotBySessionId,
  loadFocusSnapshot,
  resolveFocusPreparationDecision,
  runFocusSessionAction,
  type FocusMiniSettings,
  type FocusSessionSnapshot,
} from "./focus-session-client";
import { loadUserProfile, type UserProfile } from "./user-profile-client";

const evaluationSurface = new URLSearchParams(window.location.search).get("focus-evaluation") === "1";
const preparationSurface = new URLSearchParams(window.location.search).get("focus-preparation") === "1";
const IDLE_EVALUATION_TIMEOUT_MS = 60_000;

function safeTimeZone(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return value;
  } catch {
    return "Asia/Shanghai";
  }
}

function surfaceCommand(base: "hide" | "minimize" | "start_drag") {
  if (evaluationSurface) return `focus_evaluation_${base}`;
  if (preparationSurface) return `focus_preparation_${base}`;
  return `focus_mini_${base}`;
}

/** One bar per segment, widths by duration; the running one fills as time passes. */
function MiniSegmentBar({ segments, nowMs }: { segments: FocusSessionSnapshot["segments"]; nowMs: number }) {
  const first = new Date(segments[0]!.startsAt).getTime();
  const last = new Date(segments.at(-1)!.endsAt).getTime();
  const overall = last > first ? Math.max(0, Math.min(1, (nowMs - first) / (last - first))) : 0;
  return <div className="mini-segments" aria-label={`全程已完成 ${Math.round(overall * 100)}%`}>
    <div className="mini-segments-track">
      {segments.map((segment) => {
        const start = new Date(segment.startsAt).getTime(), end = new Date(segment.endsAt).getTime();
        const fill = end > start ? Math.max(0, Math.min(1, (nowMs - start) / (end - start))) : 0;
        return <span key={segment.position} className={`mini-segment ${segment.segmentType}`} style={{ flexGrow: segment.durationMinutes }}><b style={{ width: `${fill * 100}%` }} /></span>;
      })}
    </div>
    <small>{Math.round(overall * 100)}%</small>
  </div>;
}

export function FocusMiniWindow() {
  const [snapshot, setSnapshot] = useState<FocusSessionSnapshot | null>(null);
  const [dialSpin, setDialSpin] = useState(0);
  const [settings, setSettings] = useState<FocusMiniSettings | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [connectionError, setConnectionError] = useState(false);
  const [evaluationError, setEvaluationError] = useState<string | null>(null);
  const [evaluationSaved, setEvaluationSaved] = useState(false);
  const [outcome, setOutcome] = useState<FocusOutcome>("complete");
  const [progress, setProgress] = useState("100");
  const [satisfaction, setSatisfaction] = useState<FocusSatisfaction>("satisfied");
  const [note, setNote] = useState("");
  const [evaluationDeadlineMs, setEvaluationDeadlineMs] = useState<number | null>(null);
  const evaluationTimerRef = useRef<number | null>(null);
  const evaluationTimerVersionRef = useRef(0);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const actionFeedbackTimer = useRef<number | null>(null);
  const visibleEvaluationSnapshotRef = useRef<FocusSessionSnapshot | null>(null);

  const refresh = useCallback(async () => {
    if (evaluationSurface && visibleEvaluationSnapshotRef.current?.session.state === "ended") return;
    try {
      const next = await loadFocusSnapshot(
        undefined,
        evaluationSurface ? "evaluation" : preparationSurface ? "preparation" : "execution",
      );
      const dismissed = next?.session.state === "ended"
        && window.localStorage.getItem(`personal-ai.focus-evaluation-dismissed.${next.session.id}`) === "1";
      const nextSnapshot = dismissed
        ? null
        : next ?? (evaluationSurface ? visibleEvaluationSnapshotRef.current : null);
      setSnapshot(nextSnapshot);
      visibleEvaluationSnapshotRef.current = nextSnapshot?.session.state === "ended" ? nextSnapshot : null;
      if (dismissed && evaluationSurface) {
        void invokeDesktop("focus_evaluation_hide").catch(() => undefined);
      }
      setConnectionError(false);
    } catch {
      setConnectionError(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    void Promise.all([
      invokeDesktop<FocusMiniSettings>("focus_mini_settings").catch(() => null),
      loadUserProfile().catch(() => null),
    ]).then(([desktopSettings, loadedProfile]) => {
      if (desktopSettings) setSettings(desktopSettings);
      if (loadedProfile) setProfile(loadedProfile);
    });
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
      void refresh();
    }, 1_000);
    const resync = () => { setNowMs(Date.now()); void refresh(); };
    window.addEventListener("focus", resync);
    document.addEventListener("visibilitychange", resync);
    return () => {
      window.clearInterval(timer);
      if (actionFeedbackTimer.current) window.clearTimeout(actionFeedbackTimer.current);
      window.removeEventListener("focus", resync);
      document.removeEventListener("visibilitychange", resync);
    };
  }, [refresh]);

  const endedSessionId = snapshot?.session.state === "ended" ? snapshot.session.id : null;

  function scheduleEvaluationTimeout(sessionId: string, deadlineMs: number) {
    evaluationTimerVersionRef.current += 1;
    const version = evaluationTimerVersionRef.current;
    if (evaluationTimerRef.current) window.clearTimeout(evaluationTimerRef.current);
    evaluationTimerRef.current = window.setTimeout(() => {
      if (evaluationTimerVersionRef.current !== version) return;
      window.localStorage.setItem(`personal-ai.focus-evaluation-dismissed.${sessionId}`, "1");
      visibleEvaluationSnapshotRef.current = null;
      setSnapshot(null);
      setEvaluationDeadlineMs(null);
      evaluationTimerRef.current = null;
      void invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
    }, Math.max(0, deadlineMs - Date.now()));
  }

  useEffect(() => {
    if (!endedSessionId) {
      if (evaluationTimerRef.current) window.clearTimeout(evaluationTimerRef.current);
      evaluationTimerRef.current = null;
      setEvaluationDeadlineMs(null);
      return;
    }
    setEvaluationSaved(false);
    setEvaluationError(null);
    setOutcome("complete");
    setProgress("100");
    setSatisfaction("satisfied");
    setNote("");
    const deadline = Date.now() + IDLE_EVALUATION_TIMEOUT_MS;
    setEvaluationDeadlineMs(deadline);
    scheduleEvaluationTimeout(endedSessionId, deadline);
    return () => {
      if (evaluationTimerRef.current) window.clearTimeout(evaluationTimerRef.current);
      evaluationTimerRef.current = null;
    };
  }, [endedSessionId, snapshot?.session.endedAt]);

  const remaining = snapshot ? focusRemainingSeconds(snapshot, nowMs) : 0;
  const phaseProgress = snapshot ? focusPhaseProgress(snapshot, nowMs) : 0;
  // Only the poster/terminal style is kept; older saved theme choices are ignored.
  const theme: FocusTheme = "ink";
  const resting = snapshot?.phase === "break";
  const startActionLabel = snapshot?.session.state === "awaiting_late_start" ? "现在开始计时" : "我会准时开始";
  const phaseLabel = snapshot?.phase === "break"
      ? "休息"
      : snapshot?.phase === "preparation"
        ? "准备"
        : snapshot?.phase === "armed"
          ? "已确认"
          : snapshot?.phase === "awaiting_late_start"
            ? "可用余时"
        : snapshot?.phase === "scheduled"
          ? "等待开始"
          : "专注";
  const phaseEnd = useMemo(() => {
    if (!snapshot?.phaseEndsAt) return null;
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: safeTimeZone(snapshot.task.timeZone),
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(snapshot.phaseEndsAt));
  }, [snapshot?.phaseEndsAt, snapshot?.task.timeZone]);

  async function act(action: "skip-preparation" | "skip-final-break" | "other-arrangement") {
    if (!snapshot || busy) return;
    setBusy(true);
    try {
      const next = await runFocusSessionAction(
        snapshot,
        action,
        evaluationSurface ? "evaluation" : preparationSurface ? "preparation" : "execution",
      );
      setSnapshot(next);
      // Only the separate preparation surface should close. A late-start click
      // happens inside the live companion and must keep the timer visible.
      if (action === "skip-preparation" && preparationSurface) {
        // let LET'S BEGIN finish in this window before it hands over to the timer window
        // show "已确认准时开始" for a moment before the window steps aside until the start time
        await new Promise((resolve) => window.setTimeout(resolve, 1400));
        await invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
      }
      if (action === "other-arrangement") {
        await invokeDesktop("focus_mini_open_main").catch(() => undefined);
        await invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
      }
      setEvaluationError(null);
    } catch (error: any) {
      if (error?.body?.error === "focus_session_version_conflict") {
        const latest = await loadFocusSnapshotBySessionId(snapshot.session.id).catch(() => null);
        setSnapshot(latest);
        setEvaluationError("会话刚在另一处更新，已刷新当前状态；请按最新状态操作。");
      } else if (error?.body?.error === "focus_session_already_active") {
        setEvaluationError("已有另一项专注正在进行，当前任务不能同时开始。");
      } else if (error?.body?.error === "invalid_focus_transition") {
        setEvaluationError("这项专注状态已经变化，已刷新当前状态。");
        setSnapshot(await loadFocusSnapshotBySessionId(snapshot.session.id).catch(() => null));
      } else if (error?.body?.error === "focus_task_not_scheduled") {
        setEvaluationError("任务已经没有有效的固定起止时间，无法开始专注。");
      } else {
        setEvaluationError("操作没有保存，请确认 API 和 Worker 正在运行后重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  async function decidePreparation(decision: "other-arrangement" | "cancel-task") {
    if (!snapshot || busy) return;
    setBusy(true);
    setEvaluationError(null);
    try {
      await resolveFocusPreparationDecision(snapshot, decision);
      setSnapshot(null);
      setActionFeedback(decision === "cancel-task" ? "任务已经取消并移入回收站" : "任务已经挪到未排期");
      if (actionFeedbackTimer.current) window.clearTimeout(actionFeedbackTimer.current);
      actionFeedbackTimer.current = window.setTimeout(() => {
        setActionFeedback(null);
        void invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
      }, 2_000);
    } catch {
      setEvaluationError("操作没有完整保存，请打开主界面查看任务当前状态。");
    } finally {
      setBusy(false);
    }
  }

  function markEvaluationInteraction() {
    const deadline = Date.now() + IDLE_EVALUATION_TIMEOUT_MS;
    setEvaluationDeadlineMs(deadline);
    if (endedSessionId) scheduleEvaluationTimeout(endedSessionId, deadline);
    setEvaluationError(null);
  }

  function dismissEvaluation() {
    if (snapshot?.session.state === "ended") {
      window.localStorage.setItem(`personal-ai.focus-evaluation-dismissed.${snapshot.session.id}`, "1");
    }
    visibleEvaluationSnapshotRef.current = null;
    if (evaluationTimerRef.current) window.clearTimeout(evaluationTimerRef.current);
    evaluationTimerRef.current = null;
    setSnapshot(null);
    setEvaluationDeadlineMs(null);
  }

  async function updateSetting(command: string, enabled: boolean) {
    try {
      setSettings(await invokeDesktop<FocusMiniSettings>(command, { enabled }));
    } catch {
      setConnectionError(true);
    }
  }

  function chooseOutcome(value: FocusOutcome) {
    setOutcome(value);
    setProgress(progressForOutcome(value));
    setEvaluationError(null);
  }

  async function saveEvaluation() {
    if (!snapshot || snapshot.session.state !== "ended" || busy) return;
    markEvaluationInteraction();
    if (!validFocusEvaluation(outcome, progress)) {
      setEvaluationError("请填写与完成情况一致的客观进度。");
      return;
    }
    setBusy(true);
    setEvaluationError(null);
    try {
      await evaluateFocusSession(snapshot, {
        outcome,
        progressPercent: Number(progress),
        satisfaction,
        note: note.trim() || null,
      });
      window.localStorage.removeItem(`personal-ai.focus-evaluation-dismissed.${snapshot.session.id}`);
      setEvaluationSaved(true);
      visibleEvaluationSnapshotRef.current = null;
      setSnapshot(null);
      await invokeDesktop("focus_mini_open_main").catch(() => undefined);
      await invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
    } catch (error: any) {
      const latest = await loadFocusSnapshotBySessionId(snapshot.session.id).catch(() => null);
      if (latest?.session.state === "evaluated") {
        setEvaluationSaved(true);
        setSnapshot(null);
        setEvaluationError(null);
        await invokeDesktop(surfaceCommand("hide")).catch(() => undefined);
      } else if (error?.body?.error === "focus_session_version_conflict") {
        setSnapshot(latest ?? snapshot);
        setEvaluationError("评价刚在另一处更新，请确认最新记录后再提交。");
      } else {
        setEvaluationError("结果尚未保存，请确认 API 正在运行后重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  function startDrag(event: React.PointerEvent<HTMLElement>) {
    if ((!evaluationSurface && settings?.locked) || (event.target as HTMLElement).closest("button")) return;
    void invokeDesktop(surfaceCommand("start_drag"));
  }

  const ended = snapshot?.session.state === "ended";
  const evaluationSecondsLeft = evaluationDeadlineMs
    ? Math.max(0, Math.ceil((evaluationDeadlineMs - nowMs) / 1_000))
    : 60;

  const finalBreak = snapshot?.phase === "break"
    && snapshot.currentSegment?.position === (snapshot.segments.at(-1)?.position ?? -1);
  const quote = snapshot && !ended ? focusQuote(snapshot.session.id, resting) : null;

  // Default theme: red while getting ready or resting, black while focusing.
  const inkFocus = theme === "ink" && snapshot?.phase === "focus";
  const ringPhase = snapshot?.phase === "focus" || snapshot?.phase === "break";
  const segmentCount = snapshot?.currentSegment && snapshot.segments.length > 1
    ? `${snapshot.currentSegment.position + 1}/${snapshot.segments.length}`
    : null;
  const inkMeta = !snapshot ? "" : snapshot.phase === "focus"
    ? `${phaseEnd ? `到 ${phaseEnd}` : "专注中"} · ${snapshot.nextSegment ? `然后${snapshot.nextSegment.segmentType === "break" ? "休息" : "专注"} ${snapshot.nextSegment.durationMinutes}′` : "然后记录结果"}`
    : snapshot.phase === "break"
      ? `${phaseEnd ? `${phaseEnd} 结束` : "休息中"}${finalBreak ? "，随后进入评价" : ""}`
      : phaseEnd ? `${snapshot.phase === "awaiting_late_start" ? "可开始至" : snapshot.phase === "armed" ? "开始于" : `${phaseLabel}至`} ${phaseEnd}` : phaseLabel;
  const blackRoom = snapshot?.phase === "focus";
  const readDigits = useCallback(() => document.querySelector(".focus-mini-digits")?.textContent?.trim() || "GO", []);
  // Starting from this window: play LET'S → BEGIN → digits in full first, then start. Starting
  // makes the desktop rebuild this window, which used to cut the opening off after "LET'S".
  const startingRef = useRef(false);
  const startFromWindow = useCallback((box: DOMRect) => {
    if (startingRef.current || busy) return;
    startingRef.current = true;
    const sessionId = snapshot?.session?.id;
    // "我会准时开始" before the start time only confirms; the opening plays again when the timer really starts.
    const plannedStart = snapshot?.session?.plannedStartAt ?? snapshot?.task?.startAt ?? null;
    const startsNow = !plannedStart || new Date(plannedStart).getTime() <= Date.now() + 2_000;
    if (sessionId && startsNow) markLetsBeginPlayed(sessionId);
    const played = playLetsBeginInWindow(box, readDigits);
    setDialSpin((value) => value + 1);
    window.setTimeout(() => {
      void act("skip-preparation").finally(() => { startingRef.current = false; });
    }, played ? LETS_BEGIN_WINDOW_MS : 0);
  }, [act, busy, readDigits, snapshot?.session?.id]);

  // An automatic start (confirmed earlier, timer reached the start time) plays the same opening.
  const previousPhaseRef = useRef<string | null>(null);
  useEffect(() => {
    const phase = snapshot?.phase ?? null;
    const previous = previousPhaseRef.current;
    previousPhaseRef.current = phase;
    if (theme !== "ink" || preparationSurface || phase !== "focus" || snapshot?.currentSegment?.position !== 0) return;
    // A newly built window can take several seconds to load and read the session, so "just started"
    // allows 15 s; markLetsBeginPlayed keeps it to one opening per session.
    const justStarted = snapshot.phaseStartedAt ? Date.now() - new Date(snapshot.phaseStartedAt).getTime() < 15_000 : false;
    if (snapshot?.session?.id && letsBeginRecentlyPlayed(snapshot.session.id)) return;
    if ((previous && previous !== "focus") || (!previous && justStarted)) {
      if (snapshot?.session?.id) markLetsBeginPlayed(snapshot.session.id);
      playLetsBeginInWindow(null, readDigits);
      setDialSpin((value) => value + 1);
    }
  }, [snapshot?.phase, snapshot?.currentSegment?.position, snapshot?.phaseStartedAt, theme, readDigits]);

  return <main className={`focus-mini focus-theme-${theme} focus-phase-${snapshot?.phase ?? "idle"} ${ended ? "focus-mini-evaluation" : ""} ${inkFocus ? "ink-dark" : ""}`}>
    {!ended && theme !== "ink" ? <FocusMotionBackdrop theme={theme} /> : null}
    <div className="focus-mini-grain" aria-hidden="true" />
    <header className="focus-mini-titlebar" onPointerDown={startDrag}>
      <span>{ended ? "专注回看" : preparationSurface ? "任务准备" : "专注伴随"}</span>
      <div className="focus-mini-window-controls">
        {!evaluationSurface && !preparationSurface ? <>
          <button
            type="button"
            className={settings?.alwaysOnTop ? "active" : ""}
            aria-label={settings?.alwaysOnTop ? "取消始终置顶" : "始终置顶"}
            title={settings?.alwaysOnTop ? "取消始终置顶" : "始终置顶"}
            onClick={() => void updateSetting("focus_mini_set_always_on_top", !settings?.alwaysOnTop)}
          >{settings?.alwaysOnTop ? <PinOff /> : <Pin />}</button>
          <button
            type="button"
            className={settings?.locked ? "active" : ""}
            aria-label={settings?.locked ? "解锁窗口位置" : "锁定窗口位置"}
            title={settings?.locked ? "解锁窗口位置" : "锁定窗口位置"}
            onClick={() => void updateSetting("focus_mini_set_locked", !settings?.locked)}
          >{settings?.locked ? <Lock /> : <Unlock />}</button>
        </> : null}
        <button type="button" aria-label={evaluationSurface ? "最小化评价窗口" : preparationSurface ? "最小化准备窗口" : "最小化专注窗口"} title="最小化" onClick={() => { if (ended) { dismissEvaluation(); void invokeDesktop(surfaceCommand("hide")); return; } void invokeDesktop(surfaceCommand("minimize")); }}><Minus /></button>
        <button type="button" aria-label={evaluationSurface ? "关闭评价窗口" : preparationSurface ? "关闭准备窗口" : "关闭专注窗口"} title={ended ? "关闭评价窗口，保留待评价" : "关闭窗口，计时状态不变"} onClick={() => { if (ended) dismissEvaluation(); void invokeDesktop(surfaceCommand("hide")); }}><X /></button>
      </div>
    </header>
    {actionFeedback ? <div className="focus-mini-action-feedback" role="status"><strong>{actionFeedback}</strong><small>窗口即将自动关闭</small></div> : ended && snapshot ? (
      <div className="focus-mini-evaluation-body" onFocusCapture={markEvaluationInteraction} onScrollCapture={markEvaluationInteraction}>
        <p className="focus-evaluation-timeout" role="status">无操作，{evaluationSecondsLeft} 秒后自动关闭并保留为待评价</p>
        <CyberFocusEvaluation
          variant="ink"
          taskTitle={snapshot.task.title}
          outcome={outcome}
          progress={progress}
          satisfaction={satisfaction}
          note={note}
          busy={busy}
          error={evaluationError}
          onOutcomeChange={(value) => { markEvaluationInteraction(); chooseOutcome(value); }}
          onProgressChange={(value) => { markEvaluationInteraction(); setProgress(value); }}
          onSatisfactionChange={(value) => { markEvaluationInteraction(); setSatisfaction(value); }}
          onNoteChange={(value) => { markEvaluationInteraction(); setNote(value); }}
          onSubmit={() => void saveEvaluation()}
        />
      </div>
    ): snapshot ? <div className={`focus-mini-body mini-stage ${blackRoom ? "room-black" : "room-red"} ${ringPhase ? "is-live" : "is-ready"}`}>
      <FocusRoom anchor=".mini-wall" tone={blackRoom ? "black" : "red"} speed={blackRoom ? 0.12 : resting ? 0.03 : 0.06} rushKey={dialSpin} />
      <div className="mini-top">
        <span className="mini-chip">{phaseLabel}{segmentCount ? <em>{segmentCount}</em> : null}</span>
        <span className="mini-until">{ringPhase ? <><i className="mini-live-dot" />{resting ? "休息中" : "进行中"}</> : phaseEnd ? `至 ${phaseEnd}` : ""}</span>
      </div>
      <div className="mini-wall">
        <header className="mini-title focus-mini-heading"><strong>{snapshot.task.title}</strong></header>
        <section className="focus-mini-clock mini-clock" aria-label={`${phaseLabel}剩余 ${formatFocusClock(remaining)}`}>
          <span className={`focus-mini-digits ${formatFocusClock(remaining).length > 5 ? "long" : ""}`}>{formatFocusClock(remaining).split("").map((character, index) => <span key={index} className={character === ":" ? "colon" : "digit"}>{character}</span>)}</span>
        </section>
      </div>
      <div className="mini-rail">
        {ringPhase && snapshot.segments.length > 0
          ? <MiniSegmentBar segments={snapshot.segments} nowMs={nowMs} />
          : <span className="mini-prep-rail"><i style={{ width: `${Math.max(0, Math.min(100, phaseProgress))}%` }}><b /></i></span>}
        <small>{ringPhase ? (snapshot.phase === "focus" ? `${phaseEnd ? `到 ${phaseEnd}` : ""} · ${snapshot.nextSegment ? `然后${snapshot.nextSegment.segmentType === "break" ? "休息" : "专注"} ${snapshot.nextSegment.durationMinutes}′` : "然后记录结果"}` : finalBreak ? "随后进入评价" : snapshot.nextSegment ? `然后专注 ${snapshot.nextSegment.durationMinutes}′` : "") : inkMeta}</small>
      </div>
      {quote ? <div className="focus-mini-quote" aria-label="专注提示名言"><q>{quote.text}</q><cite>{quote.source}</cite></div> : null}
      <div className="focus-mini-controls mini-keys" aria-label="专注悬浮窗操作">
        {snapshot.session.state === "awaiting_late_start" && !preparationSurface
          ? <button type="button" className="mini-key primary" disabled={busy} onClick={(event) => startFromWindow(event.currentTarget.getBoundingClientRect())}><Play />{startActionLabel}</button>
          : ["reminded", "scheduled", "preparing", "awaiting_late_start"].includes(snapshot.session.state)
            ? <button type="button" className="mini-key primary" disabled={busy} onClick={() => void act("skip-preparation")}><Play />{startActionLabel}</button>
            : snapshot.session.state === "armed"
              ? <span className="mini-key primary is-pressed focus-mini-confirmed-state"><Check />已确认 · 到点自动开始</span>
              : null}
        {["reminded", "scheduled", "preparing", "awaiting_late_start"].includes(snapshot.session.state)
          ? <span className="focus-mini-text-actions">
            <button type="button" className="mini-key" disabled={busy} title="停止本次准备并退回未排期" onClick={() => void decidePreparation("other-arrangement")}><PencilLine />另有安排</button>
            <button type="button" className="mini-key" disabled={busy} title="直接取消这项任务" onClick={() => void decidePreparation("cancel-task")}><XCircle />取消任务</button>
          </span>
          : null}
        {finalBreak ? <button type="button" className="mini-key focus-mini-text-action" disabled={busy} title="跳过最后休息并进入评价" onClick={() => void act("skip-final-break")}><SkipForward />跳过休息</button> : null}
        {!preparationSurface && ringPhase
          ? <button className={`mini-auto focus-mini-auto ${settings?.autoShow ? "active" : ""}`} type="button" aria-pressed={Boolean(settings?.autoShow)} title="开始时自动出现" onClick={() => void updateSetting("focus_mini_set_auto_show", !settings?.autoShow)}>开始时自动出现</button>
          : null}
      </div>
    </div> : <div className="focus-mini-empty"><strong>{evaluationSaved ? "记录已经保存" : connectionError ? "正在重新连接" : "现在没有专注"}</strong><button type="button" onClick={() => void invokeDesktop("focus_mini_open_main")}>回到主界面</button></div>}
  </main>;
}
