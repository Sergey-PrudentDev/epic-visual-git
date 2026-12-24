// Epic Visual Git — Rune window half (OpenCode Desktop 2.6+, contract 1.21).
//
// Zero-build CommonJS, the same shape as the built-in terminal plugin: the
// host injects `@opencode/plugin` and `@opencode/ui`, so this file needs no
// node_modules and no bundler. Every git operation goes through the
// "git-control" RPC contract the server half (src/index.ts) provides; this
// half only renders and calls. Live updates arrive as `rpc.git-control.updated`
// events, and a `ping {surface:"gui"}` on registration keeps the server's
// liveness ledger (which `doctor` reads) honest.
//
// The 2.5.x Desktop reads the legacy Electron bundle at this package's
// "./gui-experimental" export and cannot load a manifest, so 0.6.x targets
// 2.6+ hosts only; 0.5.x stays the last line for 2.5.x (server + TUI only).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "git-control";

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server");
  const sessions = ctx.GetService("Sessions");
  const layout = ctx.GetService("Layout");
  const toast = ctx.GetService("Toast");
  const system = ctx.GetService("System");
  const popover = ctx.GetService("Popover");

  // --------------------------------------------------------------- state --
  // Plain closure state. `version` is the redraw signal: Fire() bumps its
  // Version, which is part of the panel memo's version, so any change
  // rebuilds the tree. Host connections disconnect on their own when this
  // half goes away; `disposed` still guards every async publish.
  const version = ctx.CreateSignal();
  const commitEditor = ctx.CreateEditor("");
  const branchCreateEditor = ctx.CreateEditor("");
  const remoteEditor = ctx.CreateEditor("");
  const branchFilterEditor = ctx.CreateEditor("");
  const state = {
    sessionId: "",
    directory: "", // the session's workspace folder
    root: "", // the repository the panel acts on (adopted from the server)
    status: null, // StatusOut once loaded
    loadError: "",
    busy: "", // RPC method in flight
    lastOp: null, // { ok, text } for the last operation's output line
    diffPath: "", // file whose diff the list shows inline
    diffVersion: 0, // bumps per diff load so line memos rebuild
    diffLoading: false,
    diffText: "",
    diffError: "",
    branches: null, // BranchesOut for the branch card
    log: null, // History commits (loaded with every status, like the old window)
    switchSel: "", // branch the Switch/Force buttons act on
    finderRoot: "", // folder being searched ("" follows the panel root)
    finderOut: null, // RepoSearchOut once loaded
    finderBusy: false,
    finderErr: "",
    finderPage: 0,
    closed: {}, // per-card collapse state (the old window's collapsedCards)
    armedDiscard: "", // file whose Discard button awaits its confirm click
    mergeTarget: "", // branch the Merge button joins into HEAD
    showHash: "", // commit whose file detail the history shows
    showOut: null, // ShowOut once loaded
    showLoading: false,
    showErr: "",
    pullStrategy: "ff",
    stageAll: true, // the old window's default: commit stages everything
  };
  let rootReady = Promise.resolve();
  let refreshing = false;
  let refreshQueued = false;
  let disposed = false;
  const last = { sessionId: "", directory: "" };

  function assign(fn) {
    fn();
  }
  // The redraw signal, coalesced to one per ~frame. Switching sessions fires
  // ensure+focus+routed-changed at once, and every operation mutates state
  // several times (busy on, result, busy off, status/branches/history landing
  // on separate ticks) — a full-tree rebuild per Fire is what trips the
  // Psychoscript VM's 250ms synchronous-execution budget (the Rust host kills
  // any script span that runs that long without awaiting, and halts the
  // script until Reload). A 16ms window collapses a whole burst into ONE
  // redraw; bindQuiet collapses the bind->refresh settle into ONE as well.
  let fireTimer = null;
  let bindQuiet = false;
  // Renders since this generation started; folded into build diag lines so
  // the host's redraw pressure stays visible without spending an RPC per
  // render (see the render() note).
  let renderCount = 0;
  function fire() {
    if (fireTimer !== null || disposed || bindQuiet) return;
    fireTimer = setTimeout(() => {
      fireTimer = null;
      if (!disposed) {
        phase("fire");
        version.Fire();
      }
    }, 16);
  }
  function mutate(fn) {
    fn();
    fire();
  }

  // ------------------------------------------------------------------ rpc --
  // The envelope: ok + json.output on success; failure bodies carry `type`
  // ("not_repo") and often `message` ("failed"). Same shape the TUI client
  // and the 2.5.x GUI saw over the contract.
  async function call(method, input) {
    const options = { server: "local", timeout: 60 };
    const directory = state.root || state.directory;
    if (directory) options.directory = directory;
    const t0 = perfNow();
    const response = await server.RpcAsync(RPC_ID, method, input || {}, options);
    const rpcMs = perfNow() - t0;
    if (rpcMs >= DIAG_RPC_MS) diag("rpc", rpcMs, method);
    const body = response.json;
    if (!response.ok) {
      if (body && typeof body === "object" && typeof body.type === "string") {
        const error = new Error(body.message || body.type);
        error.type = body.type;
        throw error;
      }
      throw new Error(response.error || `${RPC_ID} ${method} failed (${response.status})`);
    }
    if (!body || typeof body !== "object" || !("output" in body)) {
      throw new Error(`${RPC_ID} ${method}: malformed response`);
    }
    return body.output;
  }

  function ping() {
    call("ping", { surface: "gui" }).catch(() => {});
  }

  // Flight recorder: the Psychoscript VM host kills any synchronous script
  // span that passes 250ms ("The program ran longer than 250ms without
  // awaiting") and halts the script until Reload - a killed span never gets
  // to report itself, so the recorder writes PRE-span lines (span:*-start)
  // that survive the kill: a start with no end names the killed span in the
  // server's diag file. Slow RPC round-trips are recorded here too.
  //
  // Wave 3 - batching: lines queue and flush as ONE diagBatch RPC every
  // ~150ms. A session-switch burst used to fire one RPC per line (the
  // host's own perf monitor measured ~285ms of plugin:external poll work
  // and ~950k small allocations in the switch frame - consistent with the
  // ~190 boundary crossings a burst produced), and those crossings were
  // part of the load the 250ms watchdog charged the script for. Evidence
  // lines (bind, perf-breach, stall, console verdicts, hb-gui) still go
  // out individually - flushing whatever is queued first, to keep order -
  // so they survive a kill landing mid-burst.
  const DIAG_RPC_MS = 200;
  const DIAG_IMMEDIATE = {
    bind: 1,
    // A Push click's trace goes out un-batched: it is the one line that has
    // to survive a kill landing right after the click (2026-12-24 dead-button
    // report - queued lines die with a frozen VM and tell us nothing).
    "push-click": 1,
    "hb-gui": 1,
    stall: 1,
    "perf-breach": 1,
    "perf-null": 1,
    "console-bad": 1,
    "console-blind": 1,
  };
  const diagQueue = [];
  let diagFlushTimer = null;
  const perfNow =
    typeof performance !== "undefined" && performance.now ? () => performance.now() : () => Date.now();
  function diagFlush() {
    diagFlushTimer = null;
    if (!diagQueue.length || disposed) return;
    const lines = diagQueue.splice(0, diagQueue.length);
    try {
      void call("diagBatch", { lines }).catch(() => {});
    } catch (_) {
      // a diagnostic must never break the thing it diagnoses
    }
  }
  function diag(event, ms, detail) {
    try {
      const line = { event, ms: Math.round(ms), detail: detail || "" };
      if (DIAG_IMMEDIATE[event]) {
        if (diagQueue.length) diagFlush(); // order first: queued lines go out before this one
        void call("diag", line).catch(() => {});
        return;
      }
      if (diagQueue.length >= 500) diagQueue.splice(0, 100); // overflow: drop the oldest
      diagQueue.push(line);
      if (diagFlushTimer === null && typeof setTimeout === "function") {
        diagFlushTimer = setTimeout(diagFlush, 150);
        if (diagFlushTimer && diagFlushTimer.unref) diagFlushTimer.unref();
      }
    } catch (_) {
      // a diagnostic must never break the thing it diagnoses
    }
  }

  // Host-side truth sampler. The built-in performance monitor
  // (crates/rune-perf-monitor) publishes per-frame stage attribution and
  // budget-breach crossings as HOST state: PerfWindow.recentBreaches (the
  // last 16 threshold crossings with per-stage exclusiveMs) and
  // dominantBreachStage. It is the only record of a 250ms kill that outlives
  // the script: the VM halts this plugin, but the monitor's snapshot lives in
  // the host, and the bundled monitor's "Export JSON performance trace"
  // command writes it (rune.perf.v1) to disk even while this panel is dead.
  // Collection is gated on the monitor being docked/visible, so a perf-null
  // line is itself the evidence that the gate was closed. Sampled at 2Hz plus
  // on every bind, the diag file carries the host's own numbers up to the
  // silence, and breach crossings get mirrored to the plugin console.
  let diagSvc;
  let diagSvcMissing = false;
  let consoleSvc;
  let perfSampleAt = 0;
  let perfNullNoted = false;
  let perfLastBreachN = -1;
  let perfLastSig = "";
  let hostConsoleWrites = 0;
  function hostConsole(msg) {
    try {
      if (consoleSvc === undefined) consoleSvc = ctx.GetService("Console");
      if (consoleSvc) {
        consoleSvc.Log(msg);
        hostConsoleWrites++;
      }
    } catch (_) {
      // the mirror must never break the thing it mirrors
    }
  }
  function perfSample(reason) {
    try {
      if (diagSvc === undefined && !diagSvcMissing) {
        try {
          diagSvc = ctx.GetService("Diagnostics");
        } catch (_) {
          diagSvcMissing = true;
        }
      }
      if (diagSvcMissing || !diagSvc) return;
      const now = perfNow();
      if (reason !== "bind" && now - perfSampleAt < 500) return;
      perfSampleAt = now;
      const snap = diagSvc.Perf();
      const w = snap && snap.window;
      if (!w) {
        if (!perfNullNoted) {
          perfNullNoted = true;
          diag("perf-null", 0, reason || "tick");
          hostConsole("git: perf monitor not observed - dock it (Toggle Performance) to arm collection");
        }
        return;
      }
      perfNullNoted = false;
      const lat = w.latency || {};
      const br = Array.isArray(w.recentBreaches) ? w.recentBreaches : [];
      const maxMs = typeof lat.maxMs === "number" ? lat.maxMs : 0;
      // Wave 3: a steady-state tick is noise - the host's numbers only say
      // something new when a signature flips. Emit on bind, or when the
      // signature (observed/capture/activity/hot-max/dominant stage) or the
      // breach count moves; otherwise keep sampling silently so the 2Hz
      // sampler costs no boundary crossings while idle.
      const actKind = (w.activity && w.activity.kind) || "-";
      const sig =
        (w.observed ? 1 : 0) + "|" + w.capture + "|" + actKind + "|" +
        (maxMs >= 100 ? "hot" : "calm") + "|" + (w.dominantBreachStage || "-") + "|" + br.length;
      if (reason === "bind" || sig !== perfLastSig || br.length !== perfLastBreachN) {
        perfLastSig = sig;
        diag(
          "perf",
          maxMs,
          (reason || "tick") +
            " obs=" + (w.observed ? 1 : 0) +
            " cap=" + w.capture +
            " act=" + actKind +
            " max=" + (typeof lat.maxMs === "number" ? lat.maxMs : -1) +
            " mean=" + (typeof lat.meanMs === "number" ? lat.meanMs : -1) +
            " breachN=" + br.length +
            " dom=" + (w.dominantBreachStage || "-"),
        );
      }
      if (br.length !== perfLastBreachN) {
        perfLastBreachN = br.length;
        for (const b of br.slice(-4)) {
          const st = b.stages || {};
          const ex = st.exclusiveMs || {};
          const keys = Object.keys(ex).sort((a, c) => ex[c] - ex[a]).slice(0, 3);
          let top = "";
          for (const k of keys) top += (top ? " " : "") + k + ":" + ex[k];
          diag(
            "perf-breach",
            typeof b.workMs === "number" ? b.workMs : 0,
            (reason || "tick") +
              " seq=" + b.seq +
              " at=" + b.atMs +
              " work=" + (typeof b.workMs === "number" ? b.workMs : -1) +
              " i2f=" + (typeof b.inputToFrameMs === "number" ? b.inputToFrameMs : -1) +
              " largest=" + (st.largestWorkStage || "-") +
              " dom=" + (w.dominantBreachStage || "-") +
              " stages=[" + top + "]",
          );
          hostConsole(
            "git: perf breach seq=" + b.seq +
              " work=" + (typeof b.workMs === "number" ? b.workMs : -1) +
              "ms largest=" + (st.largestWorkStage || "-"),
          );
        }
      }
    } catch (_) {
      // diagnostics must never break the thing they diagnose
    }
  }

  // Console evidence dump. The debug export (opencode.export.plugins.v1)
  // counts error/warn lines per plugin but carries NO text: tonight's zip
  // attributes 35 errors to epic-visual-git, yet this plugin has not one
  // console.error/warn call in either half - which points at the HOST
  // writing its own records (kills, boundary rejections) into the plugin
  // console. Lines() carries the text and the repeat count, so on init,
  // every bind, and every 30s we mirror the error/warn tail into the diag
  // file: if the kills are logged there, their exact wording, file:line
  // and count land in the record while the panel is still alive. The
  // "mine" tally doubles as proof the hostConsole mirror works at all.
  let consoleErrSig = "";
  let consoleBlindNoted = false;
  function consoleDump(reason) {
    try {
      if (consoleSvc === undefined) consoleSvc = ctx.GetService("Console");
      if (!consoleSvc) return;
      const lines = consoleSvc.Lines();
      if (!Array.isArray(lines)) return;
      let mine = 0;
      const bad = [];
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln) continue;
        const msg = String(ln.message === null || ln.message === undefined ? "" : ln.message);
        if (ln.plugin === "epic-visual-git" && msg.indexOf("git:") === 0) mine++;
        if (ln.level === "error" || ln.level === "warn") {
          bad.push(
            ln.level + " x" + (typeof ln.count === "number" ? ln.count : 1) +
            " [" + (ln.plugin || "?") + "]" +
            (ln.file ? " @" + ln.file + (typeof ln.line === "number" ? ":" + ln.line : "") : "") +
            " " + msg.slice(0, 220).replace(/\s+/g, " "),
          );
        }
      }
      diag("console", bad.length, (reason || "?") + " total=" + lines.length + " mine=" + mine + " writes=" + hostConsoleWrites);
      // writes>0 with an empty buffer means Lines() cannot see this window's
      // Log calls (a prod-build gate or buffer scoping), not that nothing
      // was written; note it once per generation so the diag stays readable
      if (hostConsoleWrites > 0 && lines.length === 0 && !consoleBlindNoted) {
        consoleBlindNoted = true;
        diag(
          "console-blind",
          0,
          (reason || "?") + " writes=" + hostConsoleWrites +
            " but Lines() empty - prod gate or buffer scoping",
        );
      }
      const sig = bad.join("|");
      if (sig !== consoleErrSig) {
        consoleErrSig = sig;
        const tail = bad.slice(-14);
        for (let i = 0; i < tail.length; i++) {
          diag("console-bad", 0, (reason || "?") + " " + tail[i]);
        }
      }
    } catch (_) {
      // diagnostics must never break the thing they diagnose
    }
  }

  // Heartbeat: a gap in this 50ms tick names a block in this runtime that
  // COMPLETED before the tick resumed. A VM kill suspends the script outright,
  // so that case shows as silence here plus an orphaned span:*-start line, not
  // as a gap; the hb-gui line at init proves the timer exists at all.
  let lastPhase = "start";
  let lastTick = perfNow();
  let tickCount = 0;
  function phase(name) {
    lastPhase = name;
  }
  const heartbeat =
    typeof setInterval === "function"
      ? setInterval(() => {
          const now = perfNow();
          const gap = now - lastTick;
          lastTick = now;
          if (gap >= 250 && !disposed) diag("stall", gap, lastPhase);
          // every 10th tick = 2Hz: the host's own perf numbers ride along with
          // the stall detector, at a quarter of the RPC rate of a render span
          if (++tickCount % 10 === 0 && !disposed) perfSample();
          // every 600th tick = 30s: the plugin console's error/warn tail, so
          // host-written records (kill banners, boundary rejections) reach the
          // diag file even without a session switch to trigger a bind dump
          if (tickCount % 600 === 0 && !disposed) consoleDump("tick");
        }, 50)
      : null;
  // unref: a test or tooling process importing this module must still be able
  // to exit (an open timer handle is exactly what hung the suite); the desktop
  // app stays alive on its own, so the tick keeps firing there either way.
  if (heartbeat && heartbeat.unref) heartbeat.unref();
  // Self-check line: proves whether this runtime even has a timer, so a
  // silent stall record can never be mistaken for "no stall" when the
  // heartbeat itself never started.
  diag("hb-gui", 0, heartbeat ? "timer" : "no-timer");
  consoleDump("init");

  // The server is the single source of truth for the panel's rooted
  // repository (the subfolder choice repoSelect writes as a session
  // instruction entry), so adopt it here; the session folder is the fallback.
  async function adoptRoot(sessionId) {
    state.root = state.directory;
    try {
      const out = await call("repoSelected", { sessionID: sessionId });
      if (!disposed && out && out.ok && out.path && out.path !== state.root) {
        state.root = out.path;
      }
    } catch (_) {
      // The session is not known to the server (yet): the folder root is fine.
    }
  }

  async function refresh() {
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    phase("status-rpc");
    try {
      const status = await call("status", {});
      phase("status-done");
      if (!disposed) {
        // The overridden repository ITSELF answered not-a-repo — it truly
        // vanished: fall back to the workspace and drop the server-side
        // selection so it cannot resurrect (the old window's rule).
        if (status && !status.isRepo && state.root && state.root !== state.directory) {
          assign(() => { state.root = state.directory; });
          void call("repoClear", { sessionID: state.sessionId }).catch(() => {});
          queueRefresh();
          return;
        }
        assign(() => { state.status = status; state.loadError = ""; });
      }
    } catch (err) {
      if (!disposed) assign(() => { state.loadError = err.message || String(err); });
    } finally {
      refreshing = false;
      // The settle is over. The queued loop's version.Fire() right after
      // this point is the ONE redraw showing bind + status (branches and log
      // arrive ~120ms later by design - wave 3 keeps them off the switch
      // frame - and fold into this redraw if the status is still slow);
      // fire() was suppressed (bindQuiet) until now.
      bindQuiet = false;
    }
  }

  async function refreshBranches() {
    try {
      const b = await call("branches", {});
      if (!disposed) {
        mutate(() => {
          state.branches = b && b.local ? b : { current: null, local: [], remote: [] };
        });
      }
    } catch (_) {
      // not_repo or a transient failure: the header select keeps its placeholder
    }
  }

  // The old window loaded history together with status; no toggle gates it.
  async function refreshLog() {
    if (disposed) return;
    try {
      const l = await call("log", { limit: 15 });
      if (!disposed) mutate(() => { state.log = l && l.commits ? l.commits : []; });
    } catch (_) {
      if (!disposed) mutate(() => { state.log = []; });
    }
  }

  function queueRefresh() {
    const loop = async () => {
      do {
        refreshQueued = false;
        await rootReady;
        await refresh();
        if (disposed) return;
        version.Fire();
      } while (refreshQueued && !disposed);
    };
    void loop();
  }

  function sync() {
    ping();
    queueRefresh();
    // Wave 3: branches and log fill secondary UI - they do not need to share
    // the bind frame with the host's rebind burst (the frame where the 250ms
    // watchdog kill lands, and where the host's own monitor measured ~285ms
    // of plugin:external poll work). The ~120ms delay moves their RPC
    // round-trips off that frame; fire()'s 50ms coalescer folds both
    // arrivals into one small redraw, and if the status is still settling,
    // bindQuiet folds them into the settle's redraw instead.
    const t =
      typeof setTimeout === "function"
        ? setTimeout(() => {
            if (disposed) return;
            void refreshBranches();
            void refreshLog();
          }, 120)
        : null;
    if (t && t.unref) t.unref();
    if (!t) {
      void refreshBranches();
      void refreshLog();
    }
  }

  // Session (re)binding. Render calls this with the routed props (no force);
  // focus, route changes and server reconnection force it. A changed session
  // resets the state and re-adopts the root before the next status read.
  function ensure(sessionId, directory, force) {
    if (!sessionId || disposed) return;
    last.sessionId = sessionId;
    last.directory = directory || "";
    const changed =
      state.sessionId !== sessionId || state.directory !== (directory || "");
    if (!changed && !force) return;
    if (changed) {
      diag("bind", 0, `${sessionId}|${directory || ""}`);
      // the bind is the moment the host starts the switch draw cycle that the
      // kill lands in: sample the host's perf state right as it begins
      perfSample("bind");
      consoleDump("bind");
      hostConsole("git: bind " + sessionId);
      // Nothing redraws until the settle below fires once: bind + status +
      // branches + log landing back-to-back was three or four full-tree
      // rebuilds in one host frame, each a synchronous span in the VM.
      // Wave 3 additionally keeps branches/log RPCs off the switch frame
      // entirely (sync() defers them ~120ms) - the host's own perf monitor
      // measured ~285ms of plugin:external poll work in that frame.
      bindQuiet = true;
      assign(() => {
        state.sessionId = sessionId;
        state.directory = directory || "";
        state.root = directory || "";
        state.status = null;
        state.loadError = "";
        state.lastOp = null;
        state.busy = "";
        state.diffPath = "";
        state.diffText = "";
        state.diffError = "";
        state.diffLoading = false;
        state.branches = null;
        state.log = null;
        state.switchSel = "";
        state.finderRoot = "";
        state.finderOut = null;
        state.finderBusy = false;
        state.finderErr = "";
        state.finderPage = 0;
        state.mergeTarget = "";
        if (popover.IsOpen(COMBO_POPOVER_ID)) popover.Close();
        state.armedDiscard = "";
        branchFilterEditor.SetText("");
        state.showHash = "";
        state.showOut = null;
        state.showLoading = false;
        state.showErr = "";
      });
      rootReady = adoptRoot(sessionId);
    }
    sync();
  }

  // ---------------------------------------------------------- operations --
  function outputText(out) {
    if (!out || typeof out !== "object") return "Done";
    const parts = [];
    if (out.hash) parts.push(String(out.hash).slice(0, 7));
    const raw = typeof out.output === "string" ? out.output.trim() : "";
    if (raw) {
      const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      parts.push(lines.slice(-2).join(" · "));
    }
    let text = parts.join(" — ");
    if (text.length > 240) text = "…" + text.slice(-240);
    return text || "Done";
  }

  async function run(method, input, okText) {
    if (state.busy || disposed) return null;
    mutate(() => { state.busy = method; });
    let out = null;
    try {
      out = await call(method, input || {});
      const ok = !out || out.ok !== false;
      // A refused operation (ok:false) always speaks with the server's own
      // output, never the success phrasing.
      const text = ok && okText ? okText(out) : outputText(out);
      if (!disposed) mutate(() => { state.lastOp = { ok, text }; });
      return out;
    } catch (err) {
      if (!disposed) {
        const message = err.message || String(err);
        mutate(() => { state.lastOp = { ok: false, text: message }; });
        if (toast && toast.Error) toast.Error("Git", message);
      }
      return null;
    } finally {
      if (!disposed) {
        mutate(() => {
          state.busy = "";
          state.armedDiscard = "";
        });
        queueRefresh();
        // A checkout moves the picker; a commit or revert moves the history.
        void refreshBranches();
        void refreshLog();
      }
    }
  }

  async function doCommit() {
    const message = commitEditor.Text().trim();
    if (!message) {
      mutate(() => { state.lastOp = { ok: false, text: "Write a commit message first" }; });
      return;
    }
    const out = await run("commit", { message, stageAll: state.stageAll }, (o) => {
      const hash = o && o.hash ? String(o.hash).slice(0, 7) : "";
      return hash ? `Committed ${hash}` : outputText(o);
    });
    if (out && out.ok !== false && !disposed) commitEditor.SetText("");
  }
  commitEditor.Submitted.Connect(() => { void doCommit(); });
  branchCreateEditor.Submitted.Connect(() => { void doCreateBranch(); });
  remoteEditor.Submitted.Connect(() => { void doSetRemote(); });

  // Clicking a file row toggles its diff inline under the list — the old
  // window's signature move. The server resolves untracked files with
  // `git diff --no-index`, so they arrive all-added.
  async function selectFile(path) {
    if (state.diffPath === path) {
      mutate(() => { state.diffPath = ""; });
      return;
    }
    mutate(() => {
      state.diffPath = path;
      state.diffLoading = true;
      state.diffText = "";
      state.diffError = "";
    });
    try {
      const out = await call("diff", { path });
      if (disposed) return;
      mutate(() => {
        state.diffLoading = false;
        state.diffVersion++;
        if (out && out.ok === false) {
          state.diffText = "";
          state.diffError = out.output || "diff failed";
        } else {
          state.diffText = out && typeof out.output === "string" ? out.output : "";
          state.diffError = "";
        }
      });
    } catch (err) {
      if (disposed) return;
      mutate(() => {
        state.diffLoading = false;
        state.diffError = err.message || String(err);
      });
    }
  }

  function firstLine(text) {
    const raw = typeof text === "string" ? text.trim() : "";
    return raw ? raw.split(/\r?\n/)[0].trim() : "";
  }

  // The old window's PR move: copy the title (so a host page without URL
  // prefill still receives it), open the host's PR page, say what happened.
  async function doPrLink() {
    if (state.busy || disposed) return;
    mutate(() => { state.busy = "prLink"; });
    try {
      const out = await call("prLink", {});
      if (disposed) return;
      // Same rule as the old window: only a real ok+url opens a browser; the
      // server's output line already explains every refusal ("no remote
      // repository configured — …", "you are on a detached HEAD — …").
      if (out && out.ok && out.url) {
        if (out.title) system.CopyText(out.title);
        system.OpenExternal(out.url);
        mutate(() => {
          state.lastOp = { ok: true, text: firstLine(out.output) || "Pull request page opened" };
        });
      } else {
        mutate(() => {
          state.lastOp = {
            ok: false,
            text: firstLine(out && out.output) || "No pull-request URL",
          };
        });
      }
    } catch (err) {
      if (!disposed) {
        const message = err.message || String(err);
        mutate(() => { state.lastOp = { ok: false, text: message }; });
        if (toast && toast.Error) toast.Error("Git", message);
      }
    } finally {
      if (!disposed) mutate(() => { state.busy = ""; });
    }
  }

  async function doCreateBranch() {
    const name = branchCreateEditor.Text().trim();
    if (!name) {
      mutate(() => { state.lastOp = { ok: false, text: "Name the new branch first" }; });
      return;
    }
    const out = await run("checkout", { name, create: true, force: false }, () => `Created ${name}`);
    if (out && out.ok !== false && !disposed) branchCreateEditor.SetText("");
  }

  // The server's PR refusal says "paste a clone URL in the panel to add one" —
  // this row is that panel: git remote add origin (or set-url if origin
  // exists), then the normal refresh picks the remote up.
  async function doSetRemote() {
    const url = remoteEditor.Text().trim();
    if (!url) {
      mutate(() => { state.lastOp = { ok: false, text: "Paste a clone URL first" }; });
      return;
    }
    const out = await run("setRemote", { url }, () => `Origin set to ${url}`);
    if (out && out.ok !== false && !disposed) remoteEditor.SetText("");
  }

  // Merges the picked branch into HEAD with --no-edit; conflicts stay open in
  // the panel (the merge banner takes over) exactly like the old window.
  async function doMerge() {
    const branch = state.mergeTarget;
    if (!branch) {
      mutate(() => { state.lastOp = { ok: false, text: "Choose a branch to merge first" }; });
      return;
    }
    const out = await run("merge", { branch }, () => `Merged ${branch}`);
    if (out && out.ok !== false && !disposed) mutate(() => { state.mergeTarget = ""; });
  }

  // Clicking a history commit opens its file detail (the old window's
  // per-commit show); a file's Checkout button restores it from that commit.
  async function openShow(hash) {
    if (state.showHash === hash) {
      mutate(() => { state.showHash = ""; });
      return;
    }
    mutate(() => {
      state.showHash = hash;
      state.showLoading = true;
      state.showOut = null;
      state.showErr = "";
    });
    try {
      const out = await call("show", { hash });
      if (disposed) return;
      mutate(() => {
        state.showLoading = false;
        state.showOut = out;
      });
    } catch (err) {
      if (disposed) return;
      mutate(() => {
        state.showLoading = false;
        state.showErr = err.message || String(err);
      });
    }
  }

  // ------------------------------------------------- subfolder repository --
  // The old window's "Search subfolders…" card: the server walks breadth-first
  // under a ~1s budget and keeps a short-lived session per root, so "Search
  // deeper" resumes the saved frontier and reopening the card within the TTL
  // is served from cache. Picking a hit re-roots the panel AND writes the
  // session instruction the server replays on every later adopt.
  const FINDER_PAGE = 10;

  function pathParent(p) {
    const norm = String(p || "").replace(/[\\/]+$/, "");
    if (!norm) return null;
    if (/^[A-Za-z]:$/.test(norm)) return null; // a drive root has no parent
    const idx = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
    if (idx < 0) return null;
    const parent = norm.slice(0, idx);
    if (!parent) return null;
    return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
  }

  function samePath(a, b) {
    const norm = (s) => String(s || "").replace(/[\\/]+$/, "").toLowerCase();
    return norm(a) === norm(b);
  }

  async function runFinder(resume) {
    if (state.finderBusy || disposed) return;
    mutate(() => { state.finderBusy = true; state.finderErr = ""; });
    try {
      const root = state.finderRoot || state.root || state.directory;
      const out = await call("repoSearch", { root, resume: !!resume });
      if (disposed) return;
      mutate(() => {
        state.finderOut = out;
        state.finderPage = 0;
        state.finderBusy = false;
      });
    } catch (err) {
      if (disposed) return;
      mutate(() => {
        state.finderBusy = false;
        state.finderErr = err.message || String(err);
      });
    }
  }

  // The finder card's head doubles as its toggle: opening it (re)searches with
  // resume, so a fresh open inside the server TTL is served from cache.
  function openFinderCard() {
    mutate(() => {
      state.finderRoot = "";
      state.finderOut = null;
      state.finderErr = "";
      state.finderPage = 0;
    });
    void runFinder(true);
  }

  async function pickFinder(path) {
    if (state.finderBusy || disposed) return;
    mutate(() => { state.finderBusy = true; state.finderErr = ""; });
    try {
      const out = await call("repoSelect", { path, sessionID: state.sessionId });
      if (disposed) return;
      if (out && out.ok) {
        mutate(() => {
          state.root = (out && out.path) || path;
          state.finderRoot = "";
          state.finderBusy = false;
        });
        sync(); // re-read status and branches at the new root
      } else {
        mutate(() => {
          state.finderBusy = false;
          state.finderErr = (out && out.message) || "select failed";
        });
      }
    } catch (err) {
      if (disposed) return;
      mutate(() => {
        state.finderBusy = false;
        state.finderErr = err.message || String(err);
      });
    }
  }

  // "Back to workspace": drop the override locally AND the server-side session
  // entry, then re-read at the workspace folder.
  async function clearRootOverride() {
    try {
      await call("repoClear", { sessionID: state.sessionId });
    } catch (_) {
      // best effort; the local override still clears
    }
    if (disposed) return;
    mutate(() => { state.root = state.directory; });
    sync();
  }

  // ---------------------------------------------------------- porcelain --
  // Mirrors src/git.ts and the 2.5.x GUI: blank means "", untracked is "?",
  // conflicts are U / AA / DD; a conflict cannot be unstaged (git refuses).
  function isConflict(file) {
    return (
      file.index === "U" ||
      file.worktree === "U" ||
      (file.index === "A" && file.worktree === "A") ||
      (file.index === "D" && file.worktree === "D")
    );
  }
  function isUntracked(file) {
    return file.index === "?" || file.worktree === "?";
  }
  function canStage(file) {
    return file.worktree !== "";
  }
  function canUnstage(file) {
    return !isConflict(file) && file.index !== "" && file.index !== "?";
  }
  function fileColor(file) {
    if (isConflict(file)) return "status-danger";
    if (isUntracked(file)) return "text-weaker";
    if (file.index !== "") return "status-success";
    return "status-warning";
  }

  // The old window's GitHub-dark identity as literal colors: the 2.5.x Solid
  // CSS forced this palette regardless of the host theme, and the Psychoscript
  // contract accepts #RRGGBB literals where a semantic token would drift.
  const PALETTE = {
    accent: "#58a6ff",
    green: "#3fb950",
    red: "#f85149",
    warn: "#d29922",
    purple: "#bc8cff",
    border: "#30363d",
    hover: "#21262d",
    label: "#8b949e",
  };
  const CREDIT = "Epic Visual Git — PrudentDev — https://PrudentDev.com";

  // A pill: a small bordered surface-2 capsule carrying one colored datum.
  // The panel's atomic unit since the design pass - sync tags, change counts,
  // commit hashes and the clean-tree mark all compose from it, so every
  // accent reads the same way wherever it appears.
  function chip(text, color, o) {
    const opt = o || {};
    return ui.row(
      {
        gap: 4,
        align: "center",
        fill: opt.fill || "surface-2",
        border: opt.border || PALETTE.border,
        radius: 6,
        px: 6,
        py: 2,
      },
      [
        ui.text(text, {
          size: opt.size || 10,
          weight: opt.weight || "semibold",
          color,
          mono: !!opt.mono,
          tabular: !!opt.tabular,
          truncate: !!opt.truncate,
        }),
      ],
    );
  }

  function cardLabel(text, hue) {
    return ui.row({ gap: 6, align: "center" }, [
      ui.col({ w: 3, h: 11, fill: hue || PALETTE.accent, radius: 2 }),
      ui.text(text.toUpperCase(), { size: 10, weight: "bold", color: PALETTE.label }),
    ]);
  }

  // One old-window card: chevron head (collapsible like the Solid cards),
  // uppercase gradient-bar label, optional right-slot controls, bordered body.
  // `label` is a string (rendered through cardLabel) or a ready node, so the
  // Changes card can carry its counts inside the label like the old window.
  // Only the chevron+label region is pressable: head-slot buttons live
  // OUTSIDE it, so a click on them never doubles as a collapse toggle.
  function card(key, label, headRight, children, onToggle, hue) {
    const closed = !!state.closed[key];
    const labelNode = typeof label === "string" ? cardLabel(label, hue) : label;
    return ui.col({ gap: 8, border: PALETTE.border, radius: 12, pad: 11 }, [
      ui.row(
        { gap: 7, align: "center" },
        [
          ui.row(
            {
              gap: 7,
              align: "center",
              radius: 4,
              hover: "surface-hover",
              onPress: () => {
                const next = !state.closed[key];
                mutate(() => { state.closed[key] = next; });
                if (onToggle) onToggle(!next);
              },
            },
            [
              ui.text(closed ? "▸" : "▾", { size: 10, color: PALETTE.label }),
              labelNode,
            ],
          ),
          ui.col({ grow: 1 }),
          ...(headRight || []),
        ],
      ),
      ...(closed ? [] : children),
    ]);
  }

  // --------------------------------------------------------------- view --
  // The in-flight RPC's friendly name for the header's busy chip. run()
  // sets state.busy to the method; anything unmapped still reads honestly.
  const BUSY_VERBS = {
    abort: "Aborting…",
    applyCommit: "Applying…",
    checkout: "Switching…",
    checkoutFile: "Restoring…",
    commit: "Committing…",
    discard: "Discarding…",
    fetch: "Fetching…",
    init: "Initializing…",
    merge: "Merging…",
    openFolder: "Opening…",
    openTerminal: "Opening…",
    pull: "Pulling…",
    push: "Pushing…",
    prLink: "Linking PR…",
    revertCommit: "Reverting…",
    setRemote: "Setting remote…",
    stage: "Staging…",
    unstage: "Unstaging…",
  };

  // The repo's display name: the last segment of the path, folder-style.
  function baseName(p) {
    if (!p) return "";
    const t = p.replace(/[\\/]+$/, "");
    const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
    return i >= 0 ? t.slice(i + 1) : t;
  }

  // The one-line known-issue strip at the very top of the panel. Tone is a
  // friendly heads-up, not an alarm (Serge, 2026-12-24): we know about the
  // bug, the OpenCode team is on it, a fix is coming - but it must READ as a
  // notice, so the row carries the warn hue and an amber border on a surface
  // plate (his second pass: "warning color again, even a border"). The full
  // story - the 250ms slice budget, Reload to recover, the upstream issue -
  // lives in the tooltips and the README, off the work surface.
  function crashNote() {
    return ui.row(
      { gap: 6, align: "center", fill: "surface-2", border: PALETTE.warn, radius: 6, px: 8, py: 4 },
      [
        ui.text("ℹ", { size: 10, color: PALETTE.warn }),
        ui.text("We know there's a bug and a fix is coming soon", {
          size: 10,
          color: "#c9d1d9",
          truncate: true,
          grow: 1,
          help: "A host bug (SliceExceeded) can stop this panel during a session switch or a big-repo refresh - Reload the tab to recover. An issue is filed with the OpenCode team: https://github.com/anomalyco/rune/issues/11944",
        }),
        ui.text("OpenCode is on it", {
          size: 10,
          weight: "semibold",
          color: PALETTE.warn,
          help: "https://github.com/anomalyco/rune/issues/11944",
        }),
      ],
    );
  }

  function header(st, busy) {
    const tags = [];
    if (st && st.isRepo) {
      if (st.ahead > 0) tags.push(chip(`↑${st.ahead}`, PALETTE.green, { mono: true, tabular: true }));
      if (st.behind > 0) tags.push(chip(`↓${st.behind}`, PALETTE.red, { mono: true, tabular: true }));
    }
    const current = state.branches && state.branches.current ? state.branches.current : "";
    const branchName = current || (st && st.isRepo ? st.branch || "detached HEAD" : st ? "Not a repository" : "…");
    const dir = state.root || state.directory;
    return ui.col({ gap: 4 }, [
      // Identity line: the repo's name carries the panel's title role; the
      // branch (the old window's headline) demotes to a colored tag beside
      // it, where the sync counts already live. The Branch card below owns
      // switching, forcing, creating and merging.
      ui.row({ gap: 7, align: "center" }, [
        ui.icon("branch", { size: 15, color: PALETTE.accent }),
        ui.text(baseName(dir), {
          size: 15,
          weight: "bold",
          color: PALETTE.label,
          truncate: true,
          grow: 1,
          selectable: true,
          help: dir,
        }),
        ui.text(branchName, {
          size: 11,
          weight: "semibold",
          color: current || (st && st.isRepo) ? PALETTE.accent : "text-weak",
          truncate: true,
          selectable: true,
        }),
        state.busy ? chip(BUSY_VERBS[state.busy] || "Working…", PALETTE.accent, { size: 10 }) : null,
        ...tags,
      ]),
      // The band's second line splits the panel's 380pt content width at the
      // golden section: the path owns the 62% (236pt), the control rail the
      // 38% (144pt) - 236/380 = 0.621. The spacer pins the rail right.
      ui.row({ gap: 6, align: "center" }, [
        ui.col({ w: 236 }, [
          ui.text(dir, { size: 10, color: "text-weaker", truncate: true, help: dir, selectable: true }),
        ]),
        ui.col({ grow: 1 }),
        ui.iconButton({
          icon: "refresh",
          label: "Refresh",
          help: "Refresh status",
          variant: "ghost",
          size: "small",
          disabled: busy,
          onPress: () => sync(),
        }),
        ui.iconButton({
          icon: "folder",
          label: "Open folder",
          help: "Open this folder in the file manager",
          variant: "ghost",
          size: "small",
          disabled: busy || !st || !st.isRepo,
          onPress: () => void run("openFolder", {}, () => "Opened folder"),
        }),
        ui.iconButton({
          icon: "terminal",
          label: "Open terminal",
          help: "Open a terminal at this folder",
          variant: "ghost",
          size: "small",
          disabled: busy || !st || !st.isRepo,
          onPress: () => void run("openTerminal", {}, () => "Terminal opened"),
        }),
      ]),
    ]);
  }

  // Branch card actions: switch (refuses when uncommitted changes would be
  // overwritten) and force (the old window's danger button, discards them).
  async function doSwitch(force) {
    const name = state.switchSel;
    if (!name) {
      mutate(() => { state.lastOp = { ok: false, text: "Choose a branch to switch to first" }; });
      return;
    }
    const out = await run(
      "checkout",
      { name, create: false, force: !!force },
      () => (force ? `Force-switched to ${name}` : `Switched to ${name}`),
    );
    if (out && out.ok !== false && !disposed) mutate(() => { state.switchSel = ""; });
  }

  // The old window's BranchCombo, now on the host's Popover service: the
  // host places the floating list beside its trigger, owns focus, Escape and
  // outside-click dismissal, and returns focus to the trigger - zero layout
  // shift when a list opens. (The earlier `pin` overlay mis-rendered on the
  // live host; the in-flow plate that replaced it worked but pushed the
  // cards below down.) Reactivity is the panel's own: every version.Fire()
  // advances this half's epoch, which invalidates every surface of the half -
  // the open popover included - and the filter's Text() read is recorded as
  // an editor dep, so keystrokes re-run the body. One editor serves both
  // combos; opening one clears it, so a list never opens pre-narrowed.
  const COMBO_W = 230;
  const COMBO_POPOVER_ID = "git-branch-combo";
  function comboTrigger(kind, placeholder, selected) {
    const anchorKey = `git-combo-${kind}-trigger`;
    return ui.button({
      key: anchorKey,
      text: `${selected || placeholder} ▾`,
      size: "small",
      variant: "outline",
      w: COMBO_W,
      disabled: state.busy !== "",
      onPress: () => {
        branchFilterEditor.SetText("");
        popover.Toggle({
          id: COMBO_POPOVER_ID,
          anchorKey,
          triggerKey: anchorKey,
          side: "bottom",
          align: "start",
          gap: 4,
          data: { kind },
        });
      },
    });
  }
  // The popover body for one combo. The host draws the floating frame; this
  // is its content: a filter row over a ten-row-then-scroll list, with
  // ahead/behind counts beside each branch, a current marker, the selected
  // branch highlighted, and a cancel that abandons the pick entirely. Before
  // the branch list lands (~120ms after bind) the body says so instead of
  // showing a false "no branches".
  const COMBO_ROWS = 10;
  const COMBO_ROW_H = 24;
  function comboPopover(kind) {
    if (kind !== "switch" && kind !== "merge") return null;
    const st = state.status;
    const current = (st && st.branch) || "";
    const selected = kind === "merge" ? state.mergeTarget : state.switchSel;
    const names = ((state.branches && state.branches.local) || []).map((b) => b.name);
    const candidates = kind === "merge" ? names.filter((n) => n !== current) : names;
    const emptyText = kind === "merge" ? "No other local branches to merge" : "No local branches yet";
    const filter = branchFilterEditor.Text().trim().toLowerCase();
    const shown = filter ? candidates.filter((n) => n.toLowerCase().includes(filter)) : candidates;
    const byName = {};
    for (const b of (state.branches && state.branches.local) || []) byName[b.name] = b;
    for (const b of (state.branches && state.branches.remote) || []) {
      if (!byName[b.name]) byName[b.name] = b;
    }
    // Explicit numeric width, never "full": the anchored overlay shrink-wraps
    // its content, so a percentage width resolves against nothing and the
    // whole popover collapses to a sliver (2026-12-24 screenshots). The
    // spec's width field evidently does not reach plugin popovers, so the
    // content carries the 230pt the trigger carries.
    if (!state.branches) {
      return ui.col({ pad: 6, w: COMBO_W }, [
        ui.shimmer("Loading branches…", { color: "text-weak" }),
      ]);
    }
    return ui.col(
      { gap: 4, w: COMBO_W, fill: "surface-2", border: PALETTE.border, radius: 8, pad: 4 },
      [
        ui.row({ gap: 6, align: "center" }, [
          ui.field({
            editor: branchFilterEditor,
            placeholder: "Filter branches…",
            size: "small",
            grow: 1,
          }),
          ui.iconButton({
            icon: "close",
            label: "Cancel branch pick",
            help: "Cancel — close without picking",
            variant: "ghost",
            size: "small",
            onPress: () => {
              popover.Close();
              branchFilterEditor.SetText("");
              if (kind === "merge") mutate(() => { state.mergeTarget = ""; });
              else mutate(() => { state.switchSel = ""; });
            },
          }),
        ]),
        ui.col(
          { gap: 0, scrollY: true, maxH: COMBO_ROWS * COMBO_ROW_H },
          shown.length
            ? shown.map((name) => {
                const b = byName[name];
                return ui.row(
                  {
                    gap: 6,
                    align: "center",
                    px: 6,
                    py: 3,
                    hover: "surface-hover",
                    fill: name === selected ? "surface-selected" : undefined,
                    onPress: () => {
                      popover.Close();
                      branchFilterEditor.SetText("");
                      if (kind === "merge") mutate(() => { state.mergeTarget = name; });
                      else mutate(() => { state.switchSel = name; });
                    },
                  },
                  [
                    ui.text(name, { mono: true, size: 12, truncate: true, grow: 1 }),
                    b && b.ahead > 0
                      ? ui.text(`+${b.ahead}`, { size: 10, tabular: true, color: PALETTE.green })
                      : null,
                    b && b.behind > 0
                      ? ui.text(`-${b.behind}`, { size: 10, tabular: true, color: PALETTE.red })
                      : null,
                    name === current
                      ? ui.text("current", { size: 10, color: PALETTE.accent })
                      : null,
                  ],
                );
              })
            : [
                ui.text(filter ? "No branches match" : emptyText, {
                  size: 11,
                  color: "text-weaker",
                  px: 6,
                  py: 4,
                }),
              ],
        ),
      ],
    );
  }

  // One step below cardLabel: a compact uppercase section head with a thin
  // spine, plus an optional weak note ("from \"main\""). The three operations
  // in the Branch card each get one, so the card reads as three labeled
  // sections instead of a run of gray sentences and buttons.
  function branchSubLabel(text, note) {
    return ui.row({ gap: 6, align: "center" }, [
      ui.col({ w: 2, h: 9, fill: PALETTE.purple, radius: 1 }),
      ui.text(text.toUpperCase(), { size: 10, weight: "bold", color: PALETTE.label }),
      note ? ui.text(note, { size: 10, color: "text-weaker", truncate: true }) : null,
    ]);
  }

  // The old window's Branch card in structure, re-labeled for readability:
  // SWITCH / CREATE / MERGE sections, each a head over its controls, divided
  // apart. The branch lists live in the Popover (comboPopover) - the cards
  // stay compact and never reflow when a list opens. Each section's
  // affirmative button lights up (primary) the moment its precondition is
  // met - a picked branch, a typed name, a merge target - so the card glows
  // exactly where you can act; Force stays the danger it is. The create
  // field caps at 420pt: a branch name is short, and an uncapped input is
  // an ocean the eye cannot find the button against.
  function branchCard(st, busy) {
    const target = st.branch || "HEAD";
    return card("branch", "Branch", null, [
      branchSubLabel("Switch", null),
      ui.row({ gap: 6, align: "center" }, [
        comboTrigger("switch", "Choose a branch", state.switchSel),
        ui.button({
          text: "Switch",
          size: "small",
          variant: state.switchSel ? "primary" : "outline",
          disabled: busy || !state.switchSel,
          loading: state.busy === "checkout",
          help: "git switch - refuses if your uncommitted changes would be overwritten",
          onPress: () => void doSwitch(false),
        }),
        ui.button({
          text: "Force",
          size: "small",
          variant: "danger",
          disabled: busy || !state.switchSel,
          help: "git switch --discard-changes - destroys uncommitted changes",
          onPress: () => void doSwitch(true),
        }),
      ]),
      ui.divider(),
      branchSubLabel("Create", `from "${target}"`),
      ui.row({ gap: 6, align: "center" }, [
        ui.field({
          editor: branchCreateEditor,
          placeholder: "New branch name.",
          size: "small",
          grow: 1,
          maxW: 420,
        }),
        ui.button({
          text: "Create & switch",
          size: "small",
          variant: branchCreateEditor.Text().trim() !== "" ? "primary" : "outline",
          disabled: busy,
          loading: state.busy === "checkout",
          help: "git switch -c - creates the branch and checks it out",
          onPress: () => void doCreateBranch(),
        }),
      ]),
      ui.divider(),
      branchSubLabel("Merge", `into "${target}"`),
      ui.row({ gap: 6, align: "center" }, [
        comboTrigger("merge", "Choose a branch to merge", state.mergeTarget),
        ui.button({
          text: "Merge",
          size: "small",
          variant: state.mergeTarget ? "primary" : "outline",
          disabled: busy || !state.mergeTarget,
          loading: state.busy === "merge",
          help: "git merge --no-edit - if files conflict, the merge stays open in this panel for you to resolve",
          onPress: () => void doMerge(),
        }),
      ]),
    ], null, PALETTE.purple);
  }

  function remoteRow(busy) {
    return ui.col({ gap: 6, border: PALETTE.border, radius: 12, pad: 11 }, [
      ui.text(
        "No remote yet. Paste the clone URL from your git hosting page — the server runs `git remote add origin` (or set-url when origin exists), and the Pull Request button needs one.",
        { size: 11, color: "text-weak", wrap: true },
      ),
      ui.row({ gap: 6, align: "center" }, [
        ui.field({
          editor: remoteEditor,
          placeholder: "https://github.com/you/repo.git",
          size: "small",
          grow: 1,
        }),
        ui.button({
          text: "Set as origin",
          size: "small",
          variant: "primary",
          disabled: busy,
          loading: state.busy === "setRemote",
          onPress: () => void doSetRemote(),
        }),
      ]),
    ]);
  }

  function mergeBanner(busy) {
    return ui.col({ gap: 6, fill: "status-warning-bg", radius: 6, pad: 8 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.col({ w: 3, h: 12, fill: PALETTE.warn, radius: 2 }),
        ui.text(
          "Merge in progress. Resolve the conflicts and commit, or abort to restore HEAD.",
          { size: 12, color: "status-warning", grow: 1, wrap: true },
        ),
        ui.button({
          text: "Abort merge",
          variant: "danger",
          size: "small",
          disabled: busy,
          loading: state.busy === "abort",
          onPress: () => void run("abort", {}, () => "Merge aborted"),
        }),
      ]),
    ]);
  }

  function loadErrorRow() {
    return ui.col({ gap: 6 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.icon("close", { size: 12, color: "status-danger" }),
        ui.text(state.loadError, { size: 12, color: "status-danger", grow: 1, wrap: true }),
      ]),
      ui.button({ text: "Retry", size: "small", variant: "outline", onPress: () => sync() }),
    ]);
  }

  function initState(busy) {
    return ui.col({ gap: 8 }, [
      ui.text("This folder is not a git repository yet.", {
        size: 12,
        color: "text-weak",
        wrap: true,
      }),
      ui.button({
        text: "Initialize repository",
        icon: "plus",
        variant: "primary",
        size: "small",
        disabled: busy,
        loading: state.busy === "init",
        onPress: () => void run("init", {}, () => "Repository initialized"),
      }),
    ]);
  }

  // Two zones, the old window's placement: pull-side controls on the left,
  // the push-side action rail on the right (grow:1 on the left group parks
  // the rail at the edge). The Push key lights up 3D-green the moment the
  // branch carries commits, count and all - the old window's right-rail
  // Push with its badge, upgraded (Serge, 2026-12-24).
  function syncRow(st, busy) {
    return ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.row({ gap: 6, align: "center", wrap: true, grow: 1 }, [
        ui.button({
          text: "Fetch",
          size: "small",
          variant: "outline",
          disabled: busy,
          loading: state.busy === "fetch",
          onPress: () => void run("fetch", {}, null),
        }),
        ui.button({
          text: "Pull",
          size: "small",
          variant: "outline",
          disabled: busy,
          loading: state.busy === "pull",
          onPress: () => void run("pull", { strategy: state.pullStrategy }, null),
        }),
        ui.select({
          value: state.pullStrategy,
          options: [
            { value: "ff", label: "Fast-forward" },
            { value: "rebase", label: "Rebase" },
            { value: "merge", label: "Merge" },
          ],
          disabled: busy,
          onChange: (event) => mutate(() => { state.pullStrategy = event.value || "ff"; }),
        }),
      ]),
      ui.row({ gap: 6, align: "center", wrap: true }, [
        pushKey(st, busy),
        ui.button({
          text: "Pull Request",
          icon: "github",
          size: "small",
          variant: "outline",
          disabled: busy || !st.remotes.length,
          loading: state.busy === "prLink",
          help: st.remotes.length
            ? "Open your host's pull-request page for this branch"
            : "Add a remote first",
          onPress: () => void doPrLink(),
        }),
      ]),
    ]);
  }

  // Every Push click leaves a flight-recorder line before the RPC starts:
  // when a click produces nothing at all, the trace says whether the handler
  // fired and what state.busy / root were at that instant (2026-12-24, after
  // a dead-button report that left no trace in git-control-diag.jsonl).
  function doPush(st) {
    diag("push-click", 0, `busy=${state.busy} root=${state.root || state.directory}`);
    void run("push", { setUpstream: !st.upstream }, null);
  }

  // The host button kit has no green variant, so the lit state composes from
  // the same primitives as the chips: one flat green plate that reads "go" at
  // a glance. The first pass stacked a light top bevel and a dark bottom edge
  // into a 3D key, but they read as stray rules on the panel (Serge,
  // 2026-12-24: "remove the top and bottom line"), so the lit state is flat.
  // The ahead count rides inline as "Push (N)"; pushing swaps the label, the
  // lit body stays.
  function pushKey(st, busy) {
    const ahead = st.ahead > 0 ? st.ahead : 0;
    const pushing = state.busy === "push";
    const lit = ahead > 0 || pushing;
    // `busy` arrives as a boolean: build() computes state.busy !== "" and the
    // disabled props below expect a boolean. The old string compare
    // (`busy !== ""`) was true for BOTH booleans, so the lit green key could
    // never render outside an in-flight push - Serge's "Push is not
    // highlighted nor has a count" (2026-12-24). Truthiness is the contract.
    if (!lit || (busy && !pushing)) {
      return ui.button({
        text: "Push",
        size: "small",
        variant: "outline",
        disabled: busy,
        help:
          ahead > 0
            ? `Push ${ahead} commit${ahead === 1 ? "" : "s"} to the upstream`
            : "Nothing to push - the branch is level with its upstream",
        onPress: () => doPush(st),
      });
    }
    return ui.col(
      {
        hover: "surface-hover",
        onPress: () => {
          if (!busy) doPush(st);
        },
      },
      [
        // The body is a col, not a row: the host kit renders literal hex
        // fills on col surfaces (the card spines prove it) but a row with a
        // hex fill came back unfilled on the live host, which left the lit
        // key looking neutral.
        ui.col({ fill: pushing ? "#238636" : "#2ea043", radius: 6, px: 10, py: 4 }, [
          ui.text(pushing ? "Pushing…" : `Push (${ahead})`, {
            size: 12,
            weight: "semibold",
            color: "#ffffff",
          }),
        ]),
      ],
    );
  }

  // The old window's Changes card carried its counts inside the uppercase
  // card label, conflicts appended in red. card() takes that node directly.
  function changesLabel(st) {
    const conflicts = st.files.filter(isConflict).length;
    // Counts left the uppercase run and became color-coded chips: the same
    // facts, scannable at a glance, and a quiet tree stays a short label.
    return ui.row({ gap: 6, align: "center" }, [
      ui.col({ w: 3, h: 11, fill: PALETTE.green, radius: 2 }),
      ui.text("Changes", { size: 10, weight: "bold", color: PALETTE.label }),
      st.staged > 0 ? chip(`${st.staged} staged`, PALETTE.green, { tabular: true }) : null,
      st.unstaged > 0 ? chip(`${st.unstaged} modified`, PALETTE.warn, { tabular: true }) : null,
      st.untracked > 0 ? chip(`${st.untracked} untracked`, "text-weak", { tabular: true }) : null,
      conflicts > 0 ? chip(`${conflicts} conflicted`, PALETTE.red, { tabular: true }) : null,
    ]);
  }

  // The old window's first Changes-card body row: bulk staging buttons.
  function stageRow(st, busy) {
    const stageable = st.files.filter(canStage).map((f) => f.path);
    const unstagable = st.files.filter(canUnstage).map((f) => f.path);
    if (!stageable.length && !unstagable.length) return null;
    return ui.row({ gap: 6, align: "center" }, [
      stageable.length
        ? ui.button({
            text: "Stage all",
            size: "small",
            variant: "outline",
            disabled: busy,
            onPress: () => void run("stage", { paths: stageable }, null),
          })
        : null,
      unstagable.length
        ? ui.button({
            text: "Unstage all",
            size: "small",
            variant: "outline",
            disabled: busy,
            onPress: () => void run("unstage", { paths: unstagable }, null),
          })
        : null,
    ]);
  }

  function fileRow(f, busy) {
    const selected = state.diffPath === f.path;
    return ui.row(
      {
        gap: 6,
        align: "center",
        px: 6,
        py: 3,
        hover: "surface-hover",
        fill: selected ? "surface-selected" : undefined,
        onPress: () => void selectFile(f.path),
      },
      [
        selected ? ui.col({ w: 3, h: 12, fill: PALETTE.accent, radius: 2 }) : null,
        ui.text(`${f.index || " "}${f.worktree || " "}`, {
          mono: true,
          tabular: true,
          size: 11,
          color: fileColor(f),
          w: 16,
        }),
        ui.text(f.path, {
          mono: true,
          size: 12,
          truncate: true,
          grow: 1,
          help: f.path,
          selectable: true,
        }),
        canStage(f)
          ? ui.iconButton({
              icon: "plus",
              label: `Stage ${f.path}`,
              help: "Stage this file",
              variant: "ghost",
              size: "small",
              disabled: busy,
              onPress: () => void run("stage", { paths: [f.path] }, null),
            })
          : null,
        canUnstage(f)
          ? ui.iconButton({
              icon: "minus",
              label: `Unstage ${f.path}`,
              help: "Unstage this file",
              variant: "ghost",
              size: "small",
              disabled: busy,
              onPress: () => void run("unstage", { paths: [f.path] }, null),
            })
          : null,
      ],
    );
  }

  // Same insurance as the diff pane, sized for the Psychoscript VM: the host
  // builds the whole tree synchronously inside its 250ms execution budget,
  // and 300 rows x ~6 nodes was a ~2000-node span per rebuild. 80 rows keep
  // the worst case far under budget; the overflow row tells the truth about
  // the rest, and bulk staging passes every path to the server regardless.
  const FILE_ROW_CAP = 80;
  function fileList(st, busy) {
    if (!st.files.length) {
      // The old window's centered green pill, now an actual chip.
      return ui.row({ gap: 6, align: "center", justify: "center", py: 6 }, [
        chip("✓ working tree clean", PALETTE.green, { size: 11 }),
      ]);
    }
    const capped = st.files.length > FILE_ROW_CAP;
    const shown = capped ? st.files.slice(0, FILE_ROW_CAP) : st.files;
    const total = typeof st.filesTotal === "number" ? st.filesTotal : st.files.length;
    return ui.col({ gap: 4 }, [
      ui.text("Click a file to see its diff — + / − stage or unstage just that file", {
        size: 10,
        color: "text-weaker",
        wrap: true,
      }),
      // Golden split while the diff is open: the diff is the focal pane and
      // takes the 62% (320px), the list its 38% (198px) - 320/518 = 0.618.
      ui.col(
        { gap: 0, scrollY: true, maxH: state.diffPath ? 198 : 320, border: PALETTE.border, radius: 8 },
        ui.each(
          shown,
          (f) => f.path,
          (f) => `${f.index}${f.worktree}|${state.busy}|${state.diffPath === f.path ? "d" : ""}`,
          (f) => fileRow(f, busy),
        ),
        capped || st.filesTruncated
          ? ui.text(
              `… ${total - shown.length} more files not shown` +
                (st.filesTruncated ? ` (server list capped at ${st.files.length} of ${total})` : "") +
                ` — "Stage all" still acts on every one`,
              { size: 11, color: "text-weaker", px: 6, py: 3, wrap: true },
            )
          : null,
      ),
    ]);
  }

  function commitRow(busy, st) {
    return ui.col({ gap: 6 }, [
      ui.field({
        editor: commitEditor,
        multiline: true,
        placeholder: "Commit message…",
        h: 72,
        w: "full",
      }),
      ui.row({ gap: 8, align: "center" }, [
        ui.checkbox({
          text: "Stage all",
          checked: state.stageAll,
          disabled: busy,
          onChange: (event) => mutate(() => { state.stageAll = !!event.checked; }),
        }),
        ui.spacer(),
        ui.button({
          text: st && st.merging ? "Commit merge" : "Commit",
          icon: "check",
          variant: "submit",
          size: "small",
          disabled: busy,
          loading: state.busy === "commit",
          onPress: () => void doCommit(),
        }),
      ]),
    ]);
  }

  // The last operation's verdict as a banner: the spine and icon carry the
  // result's color, the surface-2 plate lifts it off the card stack.
  function opRow() {
    const op = state.lastOp;
    const tint = op.ok ? PALETTE.green : PALETTE.red;
    return ui.row(
      { gap: 6, align: "center", fill: "surface-2", border: PALETTE.border, radius: 8, px: 8, py: 6 },
      [
        ui.col({ w: 3, h: 12, fill: tint, radius: 2 }),
        ui.icon(op.ok ? "check" : "close", { size: 12, color: tint }),
        ui.text(op.text, {
          size: 11,
          color: op.ok ? "text-weak" : "status-danger",
          truncate: true,
          grow: 1,
          help: op.text,
          selectable: true,
        }),
      ],
    );
  }

  // The inline diff under the list: colored unified-diff text, the old
  // window's signature view. The host's ui.diffView wants structured hunks;
  // raw git output colored per line keeps parity today with no parsing risk.
  // The header carries the per-file undo: Discard restores the file from
  // HEAD (armed first, because it destroys uncommitted work).
  function diffSection(st, busy) {
    // Lines first: diffLines() refreshes the cache the +/- chips read, and a
    // cache hit costs nothing on redraw.
    const built = state.diffLoading || state.diffError ? null : diffLines();
    let body;
    if (state.diffLoading) {
      body = ui.shimmer("Reading diff…", { color: "text-weak" });
    } else if (state.diffError) {
      body = ui.text(state.diffError, { size: 11, color: "status-danger", wrap: true });
    } else {
      body = ui.col(
        { gap: 0, scrollY: true, scrollX: true, maxH: 320, border: PALETTE.border, radius: 8, pad: 6 },
        built,
      );
    }
    const file = st && st.files.find((f) => f.path === state.diffPath);
    const differsFromHead =
      file && !isUntracked(file) && (file.index !== "" || file.worktree !== "");
    const armed = state.armedDiscard === state.diffPath;
    return ui.col({ gap: 6 }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(state.diffPath, {
          mono: true,
          size: 11,
          color: "text-weak",
          truncate: true,
          grow: 1,
          help: state.diffPath,
        }),
        file ? chip(`${file.index || " "}${file.worktree || " "}`, fileColor(file), { mono: true, size: 11 }) : null,
        // The file's size at a glance: content-line counts from the cached
        // walk (file headers excluded, so +/- never double-counts plumbing).
        ...(built && (diffCache.adds > 0 || diffCache.dels > 0)
          ? [
              diffCache.adds > 0
                ? chip(`+${diffCache.adds}`, PALETTE.green, { mono: true, tabular: true, size: 10 })
                : null,
              diffCache.dels > 0
                ? chip(`-${diffCache.dels}`, PALETTE.red, { mono: true, tabular: true, size: 10 })
                : null,
            ]
          : []),
        differsFromHead
          ? ui.button({
              text: armed ? "Confirm discard?" : "Discard",
              size: "small",
              variant: armed ? "danger" : "outline",
              disabled: busy,
              help: "Restore this file from HEAD, discarding its uncommitted changes — the per-file undo for checkouts",
              onPress: () => {
                if (!armed) {
                  mutate(() => { state.armedDiscard = state.diffPath; });
                  return;
                }
                void run(
                  "discard",
                  { path: state.diffPath },
                  () => `Discarded changes to ${state.diffPath}`,
                );
              },
            })
          : null,
        ui.iconButton({
          icon: "close",
          label: "Close diff",
          help: "Close the diff",
          variant: "ghost",
          size: "small",
          onPress: () => mutate(() => { state.diffPath = ""; }),
        }),
      ]),
      body,
    ]);
  }

  // The host's draw watchdog stops the panel after 250ms without an await, so
  // a giant diff must never be rebuilt per redraw: the server already caps a
  // diff at 400 KB, the row cap keeps the node count sane, and the built nodes
  // are cached until the next diff actually loads (diffVersion bumps), so a
  // refresh event never re-walks thousands of lines.
  const DIFF_LINE_CAP = 1500;
  let diffCache = { version: -1, nodes: null, adds: 0, dels: 0 };

  function diffLines() {
    if (diffCache.version === state.diffVersion && diffCache.nodes) return diffCache.nodes;
    const all = state.diffText.split(/\r?\n/);
    const lines = all.slice(0, DIFF_LINE_CAP);
    const children = [];
    let adds = 0;
    let dels = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let color = "text-weak";
      // File headers first: "+++ b/x" and "--- a/x" start with +/- but are
      // metadata, not content. They used to paint green/red because the
      // content checks came first; headers now read faint like the rest of
      // the diff plumbing, and the +/- chips below count content only.
      if (
        line.startsWith("diff ") ||
        line.startsWith("index ") ||
        line.startsWith("+++ ") ||
        line.startsWith("--- ") ||
        line.startsWith("new file ") ||
        line.startsWith("deleted file ")
      ) {
        color = "text-faint";
      } else if (line.startsWith("+")) {
        color = "status-success";
        adds++;
      } else if (line.startsWith("-")) {
        color = "status-danger";
        dels++;
      } else if (line.startsWith("@@")) {
        color = PALETTE.accent;
      }
      children.push(ui.text(line || " ", { mono: true, size: 11, color, noWrap: true }));
    }
    if (all.length > DIFF_LINE_CAP) {
      children.push(
        ui.text(`… ${all.length - DIFF_LINE_CAP} more lines not shown`, {
          mono: true,
          size: 11,
          color: "text-weaker",
        }),
      );
    }
    diffCache = { version: state.diffVersion, nodes: children, adds, dels };
    return children;
  }

  function historyRow(c, busy, isHead) {
    return ui.col({ gap: 1, px: 6, py: 3 }, [
      ui.row({ gap: 6, align: "center" }, [
        // Clicking the commit opens its file detail (the old window's
        // per-commit show); the undo/apply buttons sit outside that hit area.
        // The hash rides a right rail on the subject line - the same rail
        // language as the Sync card's action rail - and the meta line keeps
        // the HEAD marker and the author. Clicking the commit opens its file
        // detail (the old window's per-commit show); the undo/apply buttons
        // sit outside that hit area.
        ui.col(
          { gap: 2, grow: 1, hover: "surface-hover", onPress: () => void openShow(c.hash) },
          [
            ui.row({ gap: 6, align: "center" }, [
              ui.text(c.subject, { size: 12, truncate: true, grow: 1, help: c.subject }),
              chip(c.hash.slice(0, 7), PALETTE.accent, { mono: true, size: 10 }),
            ]),
            ui.row({ gap: 6, align: "center" }, [
              isHead ? chip("HEAD", PALETTE.green, { size: 10 }) : null,
              ui.text([c.author, c.when].filter(Boolean).join(" · "), {
                size: 10,
                color: "text-weaker",
                truncate: true,
              }),
            ]),
          ],
        ),
        ui.iconButton({
          icon: "outline-undo",
          label: `Undo commit ${c.hash}`,
          help: "Undo commit (revert)",
          variant: "ghost",
          size: "small",
          disabled: busy,
          onPress: () => void run("revertCommit", { hash: c.hash }, () => `Reverted ${c.hash.slice(0, 7)}`),
        }),
        ui.iconButton({
          icon: "outline-rotate-clockwise",
          label: `Apply ${c.hash}`,
          help: "Apply to branch",
          variant: "ghost",
          size: "small",
          disabled: busy,
          onPress: () => void run("applyCommit", { hash: c.hash }, () => `Applied ${c.hash.slice(0, 7)}`),
        }),
      ]),
    ]);
  }

  // The file detail under an opened history row: every file the commit
  // touched, with a per-file Checkout that restores it from that commit.
  // Capped like the diff pane: a sweeping commit (a rename across the whole
  // tree) must never build thousands of rows in one draw — that is what the
  // host's 250ms watchdog stops.
  const SHOW_FILE_CAP = 200;
  function historyDetail() {
    let body;
    if (state.showLoading) {
      body = ui.shimmer("Reading commit…", { color: "text-weak" });
    } else if (state.showErr) {
      body = ui.text(state.showErr, { size: 11, color: "status-danger", wrap: true });
    } else if (state.showOut) {
      const all = state.showOut.files || [];
      const capped = all.length > SHOW_FILE_CAP;
      const files = capped ? all.slice(0, SHOW_FILE_CAP) : all;
      body = files.length
        ? ui.col(
            { gap: 0, scrollY: true, maxH: 160, border: PALETTE.border, radius: 6 },
            files.map((f) =>
              ui.row({ gap: 6, align: "center", px: 6, py: 2 }, [
                ui.text(f.status, { mono: true, size: 11, color: "text-weaker", w: 14 }),
                ui.text(f.path, { mono: true, size: 11, truncate: true, grow: 1, help: f.path }),
                ui.text(`+${f.additions}`, { size: 10, color: f.additions > 0 ? PALETTE.green : "text-weaker", tabular: true }),
                ui.text(`-${f.deletions}`, { size: 10, color: f.deletions > 0 ? PALETTE.red : "text-weaker", tabular: true }),
                ui.button({
                  text: "Checkout",
                  size: "small",
                  variant: "ghost",
                  disabled: state.busy !== "",
                  help: `Restore this file from ${state.showHash.slice(0, 7)} — refuses if the file has uncommitted changes`,
                  onPress: () =>
                    void run(
                      "checkoutFile",
                      { hash: state.showHash, path: f.path },
                      () => `Restored ${f.path}`,
                    ),
                }),
              ]),
            ),
            capped
              ? ui.text(
                  `… ${all.length - SHOW_FILE_CAP} more files not shown`,
                  { size: 11, color: "text-weaker", px: 6, py: 3, wrap: true },
                )
              : null,
          )
        : ui.text("No files in this commit", { size: 11, color: "text-weaker" });
    } else {
      body = null;
    }
    return ui.col({ gap: 4, px: 6, pb: 6 }, [
      ui.text(`${state.showHash.slice(0, 7)} files`, { size: 10, color: "text-weaker" }),
      body,
    ]);
  }

  // The History card's body: the commit list itself. The card head owns the
  // label and the reload button; the log loads with every status refresh.
  function historySection(busy) {
    const rows = [];
    if (!state.log) {
      rows.push(ui.shimmer("Reading history…", { color: "text-weak" }));
    } else if (!state.log.length) {
      rows.push(ui.text("No commits yet", { size: 12, color: "text-weaker", py: 4 }));
    } else {
      for (let i = 0; i < state.log.length; i++) {
        // log is in git-log order: row 0 is HEAD and carries the marker.
        rows.push(historyRow(state.log[i], busy, i === 0));
        if (state.showHash === state.log[i].hash) rows.push(historyDetail());
      }
    }
    return ui.col({ gap: 0, scrollY: true, maxH: 280, border: PALETTE.border, radius: 8 }, rows);
  }

  // A rooted override (picked from the finder or adopted from the server) is
  // visible and reversible: this row names it and offers the way back.
  function rootOverrideRow() {
    return ui.row({ gap: 6, align: "center" }, [
      ui.text("Rooted at", { size: 11, color: "text-weaker" }),
      ui.text(state.root, { mono: true, size: 11, color: "text-weak", truncate: true, grow: 1, help: state.root }),
      ui.button({
        text: "Back to workspace",
        size: "small",
        variant: "ghost",
        disabled: state.busy !== "",
        onPress: () => void clearRootOverride(),
      }),
    ]);
  }

  function finderCard(busy) {
    const root = state.finderRoot || state.root || state.directory;
    const out = state.finderOut;
    const head = [
      ui.button({
        text: "↑",
        size: "small",
        variant: "ghost",
        disabled: busy || state.finderBusy || samePath(root, state.directory) || !pathParent(root),
        help: "Search one folder up, toward the workspace",
        onPress: () => {
          const parent = pathParent(root);
          if (!parent) return;
          mutate(() => { state.finderRoot = parent; state.finderOut = null; });
          void runFinder(true);
        },
      }),
      !samePath(root, state.directory)
        ? ui.button({
            text: "workspace",
            size: "small",
            variant: "ghost",
            disabled: busy || state.finderBusy,
            help: "Search the workspace folder itself",
            onPress: () => {
              mutate(() => { state.finderRoot = ""; state.finderOut = null; });
              void runFinder(true);
            },
          })
        : null,
    ];
    const body = [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(root, { mono: true, size: 11, color: PALETTE.label, truncate: true, grow: 1, help: root }),
      ]),
    ];
    if (state.finderErr) {
      body.push(ui.text(state.finderErr, { size: 11, color: "status-danger", wrap: true }));
    }
    if (!out) {
      body.push(
        state.finderBusy
          ? ui.shimmer("Searching…", { color: "text-weak" })
          : ui.col({ gap: 4 }, [
              ui.text(
                "Looks for .git folders under this root. A pass searches as deep as it can in ~1 second; \"Search deeper\" continues where the budget stopped. Results stay cached for a minute.",
                { size: 11, color: "text-weaker", wrap: true },
              ),
              ui.button({
                text: "Scan now",
                size: "small",
                variant: "outline",
                disabled: busy,
                help: "Walk this folder for .git repositories",
                onPress: () => void runFinder(true),
              }),
            ]),
      );
    } else {
      const repos = out.repos || [];
      const hint =
        `${repos.length} repositor${repos.length === 1 ? "y" : "ies"} · ${out.elapsedMs}ms · depth ${out.depthReached}` +
        (out.cached ? ` · cached ${Math.max(0, Math.round((out.ageMs || 0) / 1000))}s ago` : "") +
        (out.capped ? " · capped at 500" : "");
      body.push(ui.text(hint, { size: 11, color: "text-weak", wrap: true }));
      if (!repos.length) {
        body.push(ui.text("None found", { size: 12, color: "text-weaker" }));
      } else {
        const pages = Math.max(1, Math.ceil(repos.length / FINDER_PAGE));
        const page = Math.min(state.finderPage, pages - 1);
        const slice = repos.slice(page * FINDER_PAGE, page * FINDER_PAGE + FINDER_PAGE);
        body.push(
          ui.col(
            { gap: 0, border: PALETTE.border, radius: 8 },
            slice.map((hit) =>
              ui.row({ gap: 6, align: "center", px: 6, py: 3, hover: "surface-hover" }, [
                ui.text(hit.rel, { mono: true, size: 12, truncate: true, grow: 1, help: hit.path }),
                ui.text(String(hit.depth), { size: 10, color: "text-weaker", w: 14 }),
                samePath(hit.path, state.root)
                  ? ui.text("✓ root", { size: 10, color: PALETTE.accent })
                  : ui.button({
                      text: "Select",
                      size: "small",
                      variant: "primary",
                      disabled: busy || state.finderBusy,
                      help: `Make this repository the panel root: ${hit.path}`,
                      onPress: () => void pickFinder(hit.path),
                    }),
              ]),
            ),
          ),
        );
        if (pages > 1) {
          body.push(
            ui.row({ gap: 6, align: "center" }, [
              ui.button({
                text: "‹",
                size: "small",
                variant: "ghost",
                disabled: busy || page === 0,
                onPress: () => mutate(() => { state.finderPage = Math.max(0, page - 1); }),
              }),
              ui.text(`${page + 1} / ${pages}`, { size: 11, color: "text-weak" }),
              ui.button({
                text: "›",
                size: "small",
                variant: "ghost",
                disabled: busy || page >= pages - 1,
                onPress: () => mutate(() => { state.finderPage = Math.min(pages - 1, page + 1); }),
              }),
            ]),
          );
        }
      }
      body.push(
        ui.row({ gap: 6, align: "center" }, [
          !out.done
            ? ui.button({
                text: "Search deeper",
                size: "small",
                variant: "outline",
                disabled: busy || state.finderBusy,
                loading: state.finderBusy,
                help: "Continue the walk from where the last ~1s pass stopped",
                onPress: () => void runFinder(true),
              })
            : ui.button({
                text: "Rescan",
                size: "small",
                variant: "outline",
                disabled: busy || state.finderBusy,
                loading: state.finderBusy,
                help: "Discard the cached session and walk again from scratch",
                onPress: () => void runFinder(false),
              }),
        ]),
      );
    }
    return card(
      "finder",
      "Subfolders",
      head,
      body,
      (open) => {
        if (open) openFinderCard();
      },
      PALETTE.label,
    );
  }

  function build() {
    phase("build");
    const st = state.status;
    const busy = state.busy !== "";
    const children = [crashNote(), header(st, busy)];
    if (st && st.isRepo && state.root && !samePath(state.root, state.directory)) {
      children.push(rootOverrideRow());
    }
    if (st && st.merging) children.push(mergeBanner(busy));
    if (state.loadError && !st) children.push(loadErrorRow());
    if (!st && !state.loadError) {
      children.push(ui.shimmer("Reading repository…", { color: "text-weak" }));
    }
    if (st && !st.isRepo) children.push(card("init", "Repository", null, [initState(busy)]));
    if (st && st.isRepo) {
      // The old window's card order: Sync, Changes (counts in the label,
      // bulk staging, file list + diff, commit at the bottom), Branch,
      // History — every card open by default, chevron-collapsible.
      children.push(
        card(
          "sync",
          "Sync",
          st.upstream ? [chip(st.upstream, "text-weak", { mono: true, size: 10 })] : null,
          [syncRow(st, busy), st.remotes.length ? null : remoteRow(busy)],
        ),
      );
      children.push(
        card("changes", changesLabel(st), null, [
          stageRow(st, busy),
          fileList(st, busy),
          state.diffPath ? diffSection(st, busy) : null,
          ui.divider(),
          commitRow(busy, st),
        ]),
      );
      children.push(branchCard(st, busy));
      children.push(
        card(
          "history",
          "History",
          [
            ui.iconButton({
              icon: "refresh",
              label: "Reload history",
              help: "Reload history",
              variant: "ghost",
              size: "small",
              disabled: busy,
              onPress: () => void refreshLog(),
            }),
          ],
          [historySection(busy)],
          null,
          PALETTE.warn,
        ),
      );
    }
    children.push(finderCard(busy));
    if (state.lastOp) children.push(opRow());
    children.push(ui.divider());
    // The path lives where it is actionable (the root-override row above
    // names it when the panel is rooted away from the workspace); repeating
    // it down here was noise. The credit stays the footer's only content.
    children.push(ui.row({ justify: "center" }, [ui.text(CREDIT, { size: 10, color: PALETTE.label })]));
    phase("built");
    return ui.col({ pad: 10, gap: 10, scrollY: true, grow: 1 }, children);
  }

  // ------------------------------------------------------- registration --
  // The slash name mirrors GIT_SLASH_NAME in src/names.ts: the TS halves import
  // it, and this zero-build CJS file cannot, so keep the two in sync. Desktop
  // runs only this half and the TUI its own, so /git never has two claimants
  // in one host.
  ctx.AddCommand({
    id: "open",
    title: "Git: Open panel",
    description: "Open the Epic Visual Git panel for this session",
    keywords: "git vcs source control panel",
    group: "Git",
    slash: { name: "git" },
    requiresSession: true,
    run() {
      // mode "open" places the tab again after it was closed: a stored-closed
      // tab can resolve to "select", which is a no-op on a tab that no longer
      // exists. pane keeps a reopened tab in the side region like PanelSpec.
      layout.OpenPanel("git", { mode: "open", pane: "side" });
    },
  });

  ctx.AddPanel({
    id: "git",
    title: "Git",
    description: "Branches, fetch, pull, stage, commit, push",
    icon: "branch",
    width: 400,
    render(view, props) {
      phase("render");
      // Build spans only. The render-span pair cost 2 diag RPCs per render,
      // and the host re-renders in bursts (~30 calls in 138ms across one
      // session switch, measured) - ~60 fire-and-forget RPC tasks queued
      // inside the interpreted VM per switch, in the very burst being
      // measured. 3772 paired render samples and 0-2ms builds say renders
      // and builds are milliseconds; the instrumentation was the largest
      // task source in the kill window, not the fix for it. A kill now shows
      // as an orphaned span:build-start (or plain silence) in the diag file.
      renderCount++;
      ensure(props.sessionId, props.directory, false);
      // The filter editor is NOT in this key anymore: the branch lists live
      // in the Popover now, so a keystroke there must not rebuild the panel
      // tree - the popover's own surface re-runs on the editor dep instead.
      const key = `${props.sessionId}|${version.Version()}|${commitEditor.Version()}|${branchCreateEditor.Version()}|${remoteEditor.Version()}`;
      return view.Memo(
        "root",
        key,
        () => {
          const t0 = perfNow();
          diag("span:build-start", 0, state.sessionId);
          const tree = build();
          const ms = perfNow() - t0;
          diag("span:build-end", ms, `${state.sessionId} r${renderCount}`);
          return tree;
        },
      );
    },
    onFocus(props) {
      ensure(props.sessionId, props.directory, true);
    },
  });

  // The branch combos' floating list: one popover serves both triggers, the
  // open data's `kind` says which combo it belongs to. The host owns
  // placement (flip/clamp at the window edges), focus, Escape and
  // outside-click dismissal; the body re-runs on every version.Fire() (a
  // fire advances this half's epoch, invalidating every surface) and on
  // every filter keystroke (the Text() read is a recorded editor dep).
  ctx.AddPopover({
    id: COMBO_POPOVER_ID,
    width: COMBO_W,
    render(_view, props) {
      return comboPopover(props && props.data && props.data.kind);
    },
  });

  const updated = server.OnEvent(`rpc.${RPC_ID}.updated`, { server: "local" });
  const connections = [
    updated.Connect((event) => {
      if (disposed) return;
      if (event && event.serverId && event.serverId !== "local" && event.server !== "local") return;
      if (
        event &&
        event.directory &&
        event.directory !== state.root &&
        event.directory !== state.directory
      ) {
        return;
      }
      queueRefresh();
    }),
    sessions.RoutedChanged.Connect((session) => {
      if (session) ensure(session.id, session.directory, true);
    }),
    server.Connected.Connect((online) => {
      if (online && !disposed && server.IsLocal() && last.sessionId) {
        ensure(last.sessionId, last.directory, true);
      }
    }),
    ctx.Disposing.Connect(() => {
      // best effort: push queued diag lines out before the half goes away
      if (diagQueue.length) diagFlush();
      disposed = true;
      if (heartbeat) clearInterval(heartbeat);
      for (const connection of connections) connection.Disconnect();
    }),
  ];

  // The liveness beacon: the panel may not be open yet, but this half is
  // registered, which is exactly what doctor's GUI-surface ledger asks.
  ping();
});