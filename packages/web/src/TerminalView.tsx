import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Space, Tag, Typography, App as AntApp } from "antd";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { LockOutlined, ReloadOutlined, UnlockOutlined } from "@ant-design/icons";
import { errorText, sessionApi } from "./api";
import { computeObserveLayout } from "./terminal_layout";

interface TerminalViewProps {
  sessionId: string;
  height?: number;
  onControllerChange?: (controllerName: string | null) => void;
}

type ConnState = "idle" | "connecting" | "connected" | "closed" | "error";

interface ReadyMessage {
  type: "ready";
  terminal?: string;
  cols?: number;
  rows?: number;
  observe?: boolean;
  control?: boolean;
  controllerName?: string | null;
  leaseSeconds?: number;
}

function wsUrl(sessionId: string, cols: number, rows: number, control: boolean): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams({ cols: String(cols), rows: String(rows), control: control ? "1" : "0" });
  return `${protocol}//${window.location.host}/api/agent-sessions/${encodeURIComponent(sessionId)}/stream?${params.toString()}`;
}

export function TerminalView({ sessionId, height = 520, onControllerChange }: TerminalViewProps) {
  const { message } = AntApp.useApp();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const controlRef = useRef(false);
  const observeModeRef = useRef(true);
  const observeSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const observeLayoutReadyRef = useRef(false);
  const observeRafRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const disposedRef = useRef(false);
  const onControllerChangeRef = useRef(onControllerChange);
  onControllerChangeRef.current = onControllerChange;
  const messageRef = useRef(message);
  messageRef.current = message;

  const [connState, setConnState] = useState<ConnState>("idle");
  const [control, setControl] = useState(false);
  const [controllerName, setControllerName] = useState<string | null>(null);
  const [leaseExpiresAt, setLeaseExpiresAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closedReason, setClosedReason] = useState<string | null>(null);

  const setControlState = useCallback((next: boolean) => {
    controlRef.current = next;
    setControl(next);
  }, []);

  const writeLine = useCallback((text: string) => {
    const term = termRef.current;
    if (term) term.writeln(`\r\n\x1b[90m[platform] ${text}\x1b[0m`);
  }, []);

  const resetObserveLayout = useCallback(() => {
    observeSizeRef.current = null;
    observeLayoutReadyRef.current = false;
    if (observeRafRef.current !== null) {
      cancelAnimationFrame(observeRafRef.current);
      observeRafRef.current = null;
    }
    const box = boxRef.current;
    const stage = stageRef.current;
    const host = hostRef.current;
    if (box) box.style.overflow = "hidden";
    if (stage) {
      stage.style.width = "100%";
      stage.style.height = "100%";
    }
    if (host) {
      host.style.position = "";
      host.style.top = "";
      host.style.left = "";
      host.style.width = "100%";
      host.style.height = "100%";
      host.style.transform = "";
      host.style.transformOrigin = "";
    }
  }, []);

  const layoutObserve = useCallback(() => {
    if (!observeModeRef.current) return;
    const remote = observeSizeRef.current;
    const term = termRef.current;
    const box = boxRef.current;
    const stage = stageRef.current;
    const host = hostRef.current;
    if (!remote || !term || !box || !stage || !host) return;
    if (term.cols !== remote.cols || term.rows !== remote.rows) {
      try {
        term.resize(remote.cols, remote.rows);
      } catch {
        return;
      }
    }
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
    const screenWidth = screen?.offsetWidth ?? 0;
    const screenHeight = screen?.offsetHeight ?? 0;
    if (screenWidth <= 0 || screenHeight <= 0) return;
    // .terminal-host .xterm adds 4px padding on each side.
    const remoteWidth = screenWidth + 8;
    const remoteHeight = screenHeight + 8;
    const px = (value: string): number => {
      const parsed = parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const boxStyle = window.getComputedStyle(box);
    const containerWidth = Math.max(0, box.clientWidth - px(boxStyle.paddingLeft) - px(boxStyle.paddingRight));
    const containerHeight = Math.max(0, box.clientHeight - px(boxStyle.paddingTop) - px(boxStyle.paddingBottom));
    const { scale, stageWidth, stageHeight } = computeObserveLayout(
      remoteWidth,
      remoteHeight,
      containerWidth,
      containerHeight,
    );
    const wasAtBottom =
      !observeLayoutReadyRef.current ||
      box.scrollHeight - box.scrollTop - box.clientHeight <= 32;
    box.style.overflow = "auto";
    host.style.position = "absolute";
    host.style.top = "0";
    host.style.left = "0";
    host.style.width = `${remoteWidth}px`;
    host.style.height = `${remoteHeight}px`;
    host.style.transform = `scale(${scale})`;
    host.style.transformOrigin = "top left";
    stage.style.width = `${stageWidth}px`;
    stage.style.height = `${stageHeight}px`;
    observeLayoutReadyRef.current = true;
    if (wasAtBottom) box.scrollTop = box.scrollHeight;
  }, []);

  const applyObserveSize = useCallback(
    (cols: number, rows: number) => {
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
      observeModeRef.current = true;
      const next = { cols: Math.floor(cols), rows: Math.floor(rows) };
      observeSizeRef.current = next;
      const term = termRef.current;
      if (term && (term.cols !== next.cols || term.rows !== next.rows)) {
        try {
          term.resize(next.cols, next.rows);
        } catch {
          // ignore
        }
      }
      layoutObserve();
      if (observeRafRef.current !== null) cancelAnimationFrame(observeRafRef.current);
      observeRafRef.current = requestAnimationFrame(() => {
        observeRafRef.current = null;
        layoutObserve();
      });
    },
    [layoutObserve],
  );

  const connect = useCallback(
    (wantControl: boolean) => {
      const term = termRef.current;
      if (!term || disposedRef.current) return;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const old = wsRef.current;
      if (old) {
        old.onclose = null;
        old.onmessage = null;
        old.onerror = null;
        try {
          old.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      observeModeRef.current = !wantControl;
      resetObserveLayout();
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
      const cols = term.cols || 100;
      const rows = term.rows || 30;
      setConnState("connecting");
      setClosedReason(null);
      setFatalError(null);
      const ws = new WebSocket(wsUrl(sessionId, cols, rows, wantControl));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      controlRef.current = wantControl;
      setControl(wantControl);

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        setConnState("connected");
      };
      ws.onmessage = (event: MessageEvent) => {
        if (wsRef.current !== ws) return;
        if (typeof event.data !== "string") {
          const buffer = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : null;
          if (buffer) term.write(buffer);
          return;
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(payload.type ?? "");
        if (type === "ready") {
          const ready = payload as unknown as ReadyMessage;
          const controller = ready.controllerName ?? null;
          setControllerName(controller);
          onControllerChangeRef.current?.(controller);
          const isControlReady = ready.control === true || ready.observe === false;
          const readyCols = Number(payload.cols);
          const readyRows = Number(payload.rows);
          if (isControlReady) {
            observeModeRef.current = false;
            resetObserveLayout();
            if (Number.isFinite(readyCols) && Number.isFinite(readyRows) && readyCols > 0 && readyRows > 0) {
              try {
                term.resize(readyCols, readyRows);
              } catch {
                // ignore
              }
            }
          } else if (Number.isFinite(readyCols) && Number.isFinite(readyRows)) {
            applyObserveSize(readyCols, readyRows);
          }
          setNotice(
            ready.control
              ? `已接管终端（控制租约 ${ready.leaseSeconds ?? 30}s，自动续租）`
              : "只读观察模式：输入已禁用，点击「接管终端」后可交互输入",
          );
        } else if (type === "resize") {
          const colsNext = Number(payload.cols);
          const rowsNext = Number(payload.rows);
          if (Number.isFinite(colsNext) && Number.isFinite(rowsNext) && colsNext > 0 && rowsNext > 0) {
            if (controlRef.current) {
              try {
                term.resize(colsNext, rowsNext);
              } catch {
                // ignore
              }
            } else {
              applyObserveSize(colsNext, rowsNext);
            }
          }
        } else if (type === "lease") {
          if (typeof payload.expiresAt === "number") setLeaseExpiresAt(payload.expiresAt);
        } else if (type === "closed") {
          const reason = payload.reason;
          const text = typeof reason === "string" ? reason : reason ? JSON.stringify(reason) : "终端已结束";
          setClosedReason(text);
          setConnState("closed");
          writeLine(`终端已关闭：${text}`);
        } else if (type === "error") {
          const text = String(payload.message ?? "终端连接出错");
          if (payload.fatal === true) {
            setFatalError(text);
            setConnState("error");
          } else {
            messageRef.current.warning(text);
          }
        }
      };
      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        setConnState("error");
      };
      ws.onclose = (event: CloseEvent) => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        setLeaseExpiresAt(null);
        if (disposedRef.current) return;
        if (event.code === 4001) {
          setControlState(false);
          setNotice("控制租约已失效，已退回只读观察模式");
          setConnState("closed");
          reconnectTimerRef.current = window.setTimeout(() => connect(false), 1200);
          return;
        }
        if (event.code === 1000) {
          setControlState(false);
          setConnState((prev) => (prev === "closed" ? prev : "closed"));
          return;
        }
        setConnState("error");
        setFatalError(
          (prev) =>
            prev ??
            (event.code === 1006
              ? "无法连接终端：执行可能已结束且终端已被平台清理；请展开该执行查看“终端输出归档”"
              : `终端连接已断开（code=${event.code}${event.reason ? `，${event.reason}` : ""}）`),
        );
      };
    },
    [applyObserveSize, resetObserveLayout, sessionId, setControlState, writeLine],
  );

  // Initialize xterm once per session.
  useEffect(() => {
    disposedRef.current = false;
    const host = hostRef.current;
    const box = boxRef.current;
    if (!host || !box) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace',
      scrollback: 5000,
      convertEol: false,
      theme: {
        background: "#0b1020",
        foreground: "#e2e8f0",
        cursor: "#60a5fa",
        selectionBackground: "#334155",
        black: "#0b1020",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e2e8f0",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      // ignore
    }

    const dataDisposable = term.onData((data) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (!controlRef.current) {
        setNotice("只读观察模式：请先点击「接管终端」再输入");
        return;
      }
      ws.send(new TextEncoder().encode(data));
    });

    const observer = new ResizeObserver(() => {
      if (controlRef.current) {
        try {
          fit.fit();
        } catch {
          // ignore
        }
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } else if (observeModeRef.current) {
        // Observe mode keeps the remote terminal's size; only re-fit the
        // scaled preview inside the dialog instead of resizing the PTY.
        layoutObserve();
      }
    });
    observer.observe(box);

    connect(false);

    return () => {
      disposedRef.current = true;
      observer.disconnect();
      dataDisposable.dispose();
      if (observeRafRef.current !== null) cancelAnimationFrame(observeRafRef.current);
      if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        ws.onerror = null;
        try {
          ws.send(JSON.stringify({ type: "detach" }));
        } catch {
          // ignore
        }
        try {
          ws.close(1000, "viewer closed");
        } catch {
          // ignore
        }
      }
      controlRef.current = false;
      try {
        term.dispose();
      } catch {
        // ignore
      }
      termRef.current = null;
      fitRef.current = null;
    };
  }, [applyObserveSize, connect, layoutObserve, resetObserveLayout, sessionId]);

  const takeover = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await sessionApi.takeover(sessionId);
      connect(true);
      setLeaseExpiresAt(Date.now() + 30_000);
      message.success("已接管终端，现在可以输入");
    } catch (err) {
      const text = errorText(err);
      setFatalError(null);
      message.error(text);
      setNotice(`接管失败：${text}`);
    } finally {
      setBusy(false);
    }
  };

  const release = async () => {
    setBusy(true);
    try {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "detach" }));
        } catch {
          // ignore
        }
      }
      await sessionApi.detach(sessionId).catch(() => undefined);
      setControlState(false);
      setLeaseExpiresAt(null);
      setControllerName(null);
      onControllerChangeRef.current?.(null);
      connect(false);
      message.info("已释放控制权，回到只读观察模式");
    } finally {
      setBusy(false);
    }
  };

  const sendBytes = (text: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!controlRef.current) {
      message.warning("只读观察模式：请先接管终端");
      return;
    }
    ws.send(new TextEncoder().encode(text));
  };

  const reconnect = () => {
    connect(controlRef.current);
  };

  const leaseText = leaseExpiresAt
    ? `租约至 ${new Date(leaseExpiresAt).toLocaleTimeString()}`
    : control
      ? "租约生效中"
      : "只读";

  return (
    <div>
      <div className="terminal-toolbar">
        <Space size={8} wrap>
          {control ? (
            <Tag color="green">控制中</Tag>
          ) : (
            <Tag icon={<LockOutlined />} color="default">
              只读观察
            </Tag>
          )}
          <Tag color={connState === "connected" ? "blue" : connState === "connecting" ? "processing" : "default"}>
            {connState === "connected"
              ? "已连接"
              : connState === "connecting"
                ? "连接中"
                : connState === "closed"
                  ? "已关闭"
                  : connState === "error"
                    ? "连接异常"
                    : "未连接"}
          </Tag>
          {controllerName ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              当前控制者：{controllerName}
            </Typography.Text>
          ) : null}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {leaseText}
          </Typography.Text>
        </Space>
        <Space size={8} wrap style={{ marginLeft: "auto" }}>
          {control ? (
            <>
              <Button size="small" onClick={() => sendBytes("\u0003")}>
                Ctrl+C
              </Button>
              <Button size="small" onClick={() => sendBytes("\r")}>
                Enter
              </Button>
              <Button size="small" onClick={() => sendBytes("\u001b")}>
                Esc
              </Button>
              <Button size="small" danger icon={<LockOutlined />} loading={busy} onClick={() => void release()}>
                释放控制
              </Button>
            </>
          ) : (
            <Button size="small" type="primary" icon={<UnlockOutlined />} loading={busy} onClick={() => void takeover()}>
              接管终端
            </Button>
          )}
          <Button size="small" icon={<ReloadOutlined />} onClick={reconnect}>
            重连
          </Button>
        </Space>
      </div>

      {fatalError ? <Alert type="error" showIcon message={fatalError} style={{ marginBottom: 10 }} /> : null}
      {!fatalError && notice ? <Alert type="info" showIcon message={notice} style={{ marginBottom: 10 }} /> : null}
      {closedReason && connState === "closed" ? (
        <Alert
          type="warning"
          showIcon
          message={`终端会话已结束：${closedReason}。可点击「重连」查看最新输出或等待执行完成。`}
          style={{ marginBottom: 10 }}
        />
      ) : null}

      <div ref={boxRef} className="terminal-box" style={{ height }}>
        <div ref={stageRef} className="terminal-stage">
          <div ref={hostRef} className="terminal-host" />
        </div>
      </div>
    </div>
  );
}
