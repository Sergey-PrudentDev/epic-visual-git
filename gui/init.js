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

  // --------------------------------------------------------------- state --
  // Plain closure state. `version` is the redraw signal: Fire() bumps its
  // Version, which is part of the panel memo's version, so any change
  // rebuilds the tree. Host connections disconnect on their own when this
  // half goes away; `disposed` still guards every async publish.
  const version = ctx.CreateSignal();
  const commitEditor = ctx.CreateEditor("");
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
    pullStrategy: "ff",
    stageAll: false,
  };
  let rootReady = Promise.resolve();
  let refreshing = false;
  let refreshQueued = false;
  let disposed = false;
  const last = { sessionId: "", directory: "" };

  function assign(fn) {
    fn();
  }
  function mutate(fn) {
    fn();
    version.Fire();
  }

  // ------------------------------------------------------------------ rpc --
  // The envelope: ok + json.output on success; failure bodies carry `type`
  // ("not_repo") and often `message` ("failed"). Same shape the TUI client
  // and the 2.5.x GUI saw over the contract.
  async function call(method, input) {
    const options = { server: "local", timeout: 60 };
    const directory = state.root || state.directory;
    if (directory) options.directory = directory;
    const response = await server.RpcAsync(RPC_ID, method, input || {}, options);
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
    try {
      const status = await call("status", {});
      if (!disposed) assign(() => { state.status = status; state.loadError = ""; });
    } catch (err) {
      if (!disposed) assign(() => { state.loadError = err.message || String(err); });
    } finally {
      refreshing = false;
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
      const text = okText ? okText(out) : outputText(out);
      if (!disposed) mutate(() => { state.lastOp = { ok, text }; });
      return out;
    } catch (err) {
      if (!disposed) {
        const message = err.message || String(err);
        mutate(() => { state.lastOp = { ok: false, text: message }; });
        toast.Error("Git", message);
      }
      return null;
    } finally {
      if (!disposed) {
        mutate(() => { state.busy = ""; });
        queueRefresh();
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

  // --------------------------------------------------------------- view --
  function header(st, busy) {
    const title = !st
      ? state.loadError
        ? "Git"
        : "…"
      : st.isRepo
        ? st.branch || "(detached)"
        : "Not a repository";
    const tags = [];
    if (st && st.isRepo) {
      if (st.ahead > 0) tags.push(`↑${st.ahead}`);
      if (st.behind > 0) tags.push(`↓${st.behind}`);
    }
    return ui.row({ gap: 6, align: "center" }, [
      ui.icon("branch", { size: 14, color: "icon-weak" }),
      ui.text(title, {
        weight: "semibold",
        size: 13,
        truncate: true,
        grow: 1,
        color: st && st.isRepo ? "text-strong" : "text-weak",
        help: state.root || state.directory,
      }),
      tags.length
        ? ui.text(tags.join(" "), { size: 11, mono: true, tabular: true, color: "text-weak" })
        : null,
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
    ]);
  }

  function mergeBanner(busy) {
    return ui.col({ gap: 6, fill: "status-warning-bg", radius: 6, pad: 8 }, [
      ui.row({ gap: 8, align: "center" }, [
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

  function syncRow(st, busy) {
    return ui.row({ gap: 6, align: "center", wrap: true }, [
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
      ui.button({
        text: "Push",
        size: "small",
        variant: "outline",
        disabled: busy,
        loading: state.busy === "push",
        onPress: () => void run("push", { setUpstream: !st.upstream }, null),
      }),
    ]);
  }

  function countsRow(st, busy) {
    const stageable = st.files.filter(canStage).map((f) => f.path);
    const unstagable = st.files.filter(canUnstage).map((f) => f.path);
    return ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.text(
        `Changes — ${st.staged} staged, ${st.unstaged} modified, ${st.untracked} untracked`,
        { size: 11, color: "text-weak", grow: 1 },
      ),
      stageable.length
        ? ui.button({
            text: "Stage all",
            size: "small",
            variant: "ghost",
            disabled: busy,
            onPress: () => void run("stage", { paths: stageable }, null),
          })
        : null,
      unstagable.length
        ? ui.button({
            text: "Unstage all",
            size: "small",
            variant: "ghost",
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

  function fileList(st, busy) {
    if (!st.files.length) {
      return ui.text("Working tree clean", { size: 12, color: "text-weaker", py: 6 });
    }
    return ui.col(
      { gap: 0, scrollY: true, grow: 1, border: "border-weak", radius: 6 },
      ui.each(
        st.files,
        (f) => f.path,
        (f) => `${f.index}${f.worktree}|${state.busy}|${state.diffPath === f.path ? "d" : ""}`,
        (f) => fileRow(f, busy),
      ),
    );
  }

  function commitRow(busy) {
    return ui.col({ gap: 6 }, [
      ui.field({
        editor: commitEditor,
        multiline: true,
        placeholder: "Commit message…",
        h: 72,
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
          text: "Commit",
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

  function opRow() {
    const op = state.lastOp;
    return ui.row({ gap: 6, align: "center" }, [
      ui.icon(op.ok ? "check" : "close", {
        size: 12,
        color: op.ok ? "status-success" : "status-danger",
      }),
      ui.text(op.text, {
        size: 11,
        color: op.ok ? "text-weak" : "status-danger",
        truncate: true,
        grow: 1,
        help: op.text,
        selectable: true,
      }),
    ]);
  }

  // The inline diff under the list: colored unified-diff text, the old
  // window's signature view. The host's ui.diffView wants structured hunks;
  // raw git output colored per line keeps parity today with no parsing risk.
  function diffSection() {
    let body;
    if (state.diffLoading) {
      body = ui.shimmer("Reading diff…", { color: "text-weak" });
    } else if (state.diffError) {
      body = ui.text(state.diffError, { size: 11, color: "status-danger", wrap: true });
    } else {
      body = ui.col(
        { gap: 0, scrollY: true, scrollX: true, maxH: 300, border: "border-weak", radius: 6, pad: 6 },
        diffLines(),
      );
    }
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

  function diffLines() {
    const lines = state.diffText.split(/\r?\n/).slice(0, 5000);
    const children = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let color = "text-weak";
      if (line.startsWith("+")) color = "status-success";
      else if (line.startsWith("-")) color = "status-danger";
      else if (line.startsWith("@@")) color = "text-weaker";
      else if (
        line.startsWith("diff ") ||
        line.startsWith("index ") ||
        line.startsWith("+++ ") ||
        line.startsWith("--- ") ||
        line.startsWith("new file ") ||
        line.startsWith("deleted file ")
      ) {
        color = "text-faint";
      }
      children.push(ui.text(line || " ", { mono: true, size: 11, color, noWrap: true }));
    }
    return children;
  }

  function build() {
    const st = state.status;
    const busy = state.busy !== "";
    const children = [header(st, busy), ui.divider()];
    if (st && st.merging) children.push(mergeBanner(busy));
    if (state.loadError && !st) children.push(loadErrorRow());
    if (!st && !state.loadError) {
      children.push(ui.shimmer("Reading repository…", { color: "text-weak" }));
    }
    if (st && !st.isRepo) children.push(initState(busy));
    if (st && st.isRepo) {
      children.push(syncRow(st, busy));
      children.push(countsRow(st, busy));
      children.push(fileList(st, busy));
      if (state.diffPath) children.push(diffSection());
      children.push(ui.divider());
      children.push(commitRow(busy));
    }
    if (state.lastOp) children.push(opRow());
    return ui.col({ pad: 10, gap: 8, h: "full" }, children);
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
      ensure(props.sessionId, props.directory, false);
      return view.Memo(
        "root",
        `${props.sessionId}|${version.Version()}`,
        () => build(),
      );
    },
    onFocus(props) {
      ensure(props.sessionId, props.directory, true);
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
      disposed = true;
      for (const connection of connections) connection.Disconnect();
    }),
  ];

  // The liveness beacon: the panel may not be open yet, but this half is
  // registered, which is exactly what doctor's GUI-surface ledger asks.
  ping();
});