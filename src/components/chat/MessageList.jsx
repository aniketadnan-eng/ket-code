// Chat message list — extracted from app.jsx (UI2 componentisation).
// Owns: windowed rendering (sliceVisibleMessages), Message rows, SubagentCard,
// MediaFileCard, ToolCard, formatResult. The scroll container stays in App
// because its refs and auto-scroll effects live there.
import React, { useEffect, useState } from "react";
import { renderMarkdown } from "../../markdown.js";
import { Activity } from "../Activity.jsx";
import { DiffCard } from "../DiffCard.jsx";
import { stepsFromTools, compactProgressLog } from "../../progress-steps.mjs";
import { sliceVisibleMessages } from "../../stream-batcher.mjs";

// V5.14.5: attachments — a tiny icon + a readable size for the chips (shared with the composer)
export const fileIcon = (mime, name = "") => /^image\//.test(String(mime)) ? "✦" : /pdf/i.test(String(mime)) || /\.pdf$/i.test(name) ? "▤" : "≡";
export const fmtKB = (size) => { const kb = Math.max(1, Math.round((size ?? 0) / 1024)); return kb < 1024 ? `${kb} KB` : `${(kb / 1024).toFixed(1)} MB`; };

/** What gets saved to disk: tool records become a small progress log + one summary line,
 *  never raw tool output. The in-memory copy keeps them until the chat is reloaded. */
export function persistable(thread) {
  if (!thread || !Array.isArray(thread.msgs)) return thread;
  const msgs = thread.msgs.map((m) => {
    if (!m || m.r !== "b" || !Array.isArray(m.tools) || !m.tools.length) return m;
    const { tools, ...rest } = m;
    return { ...rest, progress: compactProgressLog(tools) };
  });
  return { ...thread, msgs };
}

/** The message list for one session: window note + rows. */
export function MessageList({ msgs, stream, onRetry, approvals, onApprove, onRollback }) {
  const { visible, hiddenCount, startIndex } = sliceVisibleMessages(msgs, 60);
  const total = msgs.length;
  return (
    <>
      {hiddenCount > 0 && (
        <div className="msgs-window-note" style={{ textAlign: "center", opacity: 0.65, fontSize: 12, padding: "6px 0" }}>
          Showing last {visible.length} of {total} messages ({hiddenCount} earlier)
        </div>
      )}
      {visible.map((x, idx) => {
        const i = startIndex + idx;
        return (
          <Message key={i} msg={x} i={i} streaming={Boolean(stream) && i === total - 1} startedAt={stream?.t0} onRetry={onRetry} approvals={approvals} onApprove={onApprove} onRollback={onRollback} />
        );
      })}
    </>
  );
}

/** One row per parallel helper (spawn_subagents). */
function SubagentCard({ agents }) {
  const running = agents.filter((a) => a.state === "running").length;
  const failed = agents.filter((a) => a.state === "failed").length;
  const title = running ? `${running} of ${agents.length} helpers working` : `${agents.length} helpers finished${failed ? `, ${failed} failed` : ""}`;
  return (
    <div className="sacard">
      <div className="sa-title">{title}</div>
      {agents.map((a) => (
        <div key={a.id} className={`sa-row ${a.state}`} title={a.note || ""}>
          <span className="sa-dot"></span>
          <span className="sa-role">{a.role}</span>
          <span className="sa-task">{a.task}</span>
          <span className="sa-state">{a.state === "running" ? (a.steps ? `${a.steps} steps` : "starting") : a.state}</span>
        </div>
      ))}
    </div>
  );
}

/** One message row. Bot rows carry class "a" with a .body child (behaviors contract).
 *  Empty bot rows (interrupted turns) render nothing instead of a ghost bubble.
 *  V5.14.5: user rows show their attachment chips; bot rows show the media a web AI
 *  sent back (images inline, files as openable cards). */
function Message({ msg, i, streaming = false, startedAt = 0, onRetry, approvals, onApprove, onRollback }) {
  if (msg.r === "u") {
    if (!msg.text && !(msg.files ?? []).length) return null;
    return (
      <div className="me u">
        {(msg.files ?? []).length ? (
          <div className="attach-chips sent">
            {(msg.files ?? []).map((f, j) => (
              <span key={`${f.name}-${j}`} className="attach-chip" title="Sent into the web AI chat as a real file">
                <span className="chip-icon">{fileIcon(f.mime, f.name)}</span>
                <span className="chip-name">{f.name}</span>
                <span className="chip-size">{fmtKB(f.size)}</span>
              </span>
            ))}
          </div>
        ) : null}
        {msg.text ? <div className="u-text">{msg.text}</div> : null}
      </div>
    );
  }
  const tools = msg.tools ?? [];
  const askedTools = tools.filter((t) => t.state === "asked");
  const steps = Array.isArray(msg.progress) && msg.progress.length ? msg.progress : stepsFromTools(tools);
  const shownSteps = steps.filter((st) => st.state !== "asked");
  const hasContent = msg.text || msg.error || msg.stopped || msg.think || msg.diff || askedTools.length > 0 || shownSteps.length > 0 || streaming || (msg.agents ?? []).length > 0 || (msg.media ?? []).length > 0;
  if (!hasContent) return null;
  const askedApproval = Object.entries(approvals ?? {}).find(([, a]) => a.state === "asked");
  const approvalFor = (t) => (t.state === "asked" && askedApproval && askedApproval[1].name === t.name ? { id: askedApproval[0], ...askedApproval[1] } : null);
  const tierObj = msg.tier && typeof msg.tier === "object" ? msg.tier : null;
  const responseModel = String(msg.responseModel || tierObj?.responseModel || tierObj?.model || "").trim();
  const tierLabel = tierObj?.label ? String(tierObj.label) : typeof msg.tier === "string" ? msg.tier : "";
  const modelTooltip = responseModel || tierLabel || undefined;
  return (
    <div className="bot a" title={modelTooltip}>
      {(msg.media ?? []).length ? (
        <div className="media-row">
          {(msg.media ?? []).map((m, j) => (/^image\//.test(String(m.mime))
            ? <img key={`${m.name}-${j}`} className="media-img" src={`data:${m.mime};base64,${m.b64}`} alt={m.name} title={`${m.name} — from the web AI`} />
            : <MediaFileCard key={`${m.name}-${j}`} m={m} onRetry={onRetry} i={i} />))}
        </div>
      ) : null}
      {(msg.agents ?? []).length ? <SubagentCard agents={msg.agents} /> : null}
      {askedTools.map((t, j) => (
        <ToolCard key={t.id ?? j} tool={t} approval={approvalFor(t)} onApprove={onApprove} />
      ))}
      {msg.think ? (
        <details className="thinkblock">
          <summary>thought process</summary>
          <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.think) }} />
        </details>
      ) : null}
      {(msg.text || shownSteps.length || streaming) ? (
        <Activity
          text={msg.text ?? ""}
          steps={shownSteps}
          live={streaming}
          startedAt={startedAt}
          responseModel={responseModel}
          tierLabel={tierLabel}
          renderText={(t) => <div className="body md" dangerouslySetInnerHTML={{ __html: renderMarkdown(t) }} />}
        />
      ) : null}
      {msg.diff ? <DiffCard diff={msg.diff} onRollback={onRollback} /> : null}
      {msg.stopped && <div className="stopped">Stopped.</div>}
      {msg.error ? (
        <div className="err">
          <span>{msg.error}</span>
          <button onClick={() => onRetry(i)}>Retry</button>
        </div>
      ) : null}
      {msg.text && !msg.error ? (
        <div className="msg-actions">
          <button onClick={() => navigator.clipboard.writeText(msg.text).catch(() => {})}>Copy</button>
          <button onClick={() => onRetry(i)}>Retry</button>
        </div>
      ) : null}
    </div>
  );
}

/** V5.14.5: a non-image file the web AI sent back — saved + opened from the chat. */
function MediaFileCard({ m }) {
  const [state, setState] = useState("");
  return (
    <div className="media-file">
      <span className="chip-icon">{fileIcon(m.mime, m.name)}</span>
      <span className="chip-name">{m.name}</span>
      <span className="chip-size">{m.mime || "file"}</span>
      <button onClick={async () => {
        setState("opening…");
        try {
          const saved = await window.ketcode.webdrop.save(m);
          if (!saved?.ok) { setState(saved?.error ?? "could not save"); return; }
          const r = await window.ketcode.webdrop.open(saved.file);
          setState(r?.ok ? "" : (r?.error || "could not open"));
          if (r?.ok) setTimeout(() => setState(""), 1500);
        } catch (e) { setState(String(e?.message ?? e)); }
      }}>{state || "Open"}</button>
      {state ? <span className="chip-size">{state}</span> : null}
    </div>
  );
}

function toolSummary(tool) {
  const a = tool.args ?? {};
  if (tool.name === "spawn_subagents") {
    let agents = a.agents;
    if (typeof agents === "string") { try { agents = JSON.parse(agents); } catch { agents = []; } }
    const n = Array.isArray(agents) ? agents.length : 0;
    return n ? `${n} helpers` : "helpers";
  }
  const v = a.path ?? a.file ?? a.command ?? a.url ?? a.question ?? a.query ?? a.prompt ?? Object.values(a).find((x) => typeof x === "string") ?? "";
  let s = String(v).replace(/\s+/g, " ").trim();
  if (s.length > 70) s = s.slice(0, 70) + "...";
  if (tool.result && tool.result.ok === false && tool.result.error) s += (s ? "  -  " : "") + String(tool.result.error).slice(0, 60);
  return s;
}

/** Collapsed by default: one line (name, short summary, state). Click for the details. */
function ToolCard({ tool, approval, onApprove }) {
  const [open, setOpen] = useState(false);
  const failed = tool.state === "done" && tool.result && tool.result.ok === false;
  const [imgUrl, setImgUrl] = useState(null); // V5.14.7: web_image returns only an imageId, fetch the picture by id
  const imgId = tool.result && tool.result.imageId;
  useEffect(() => { let live = true; if (imgId && window.ketcode && window.ketcode.webimage) { window.ketcode.webimage.get(imgId).then((r) => { if (live && r && r.dataUrl) setImgUrl(r.dataUrl); }).catch(() => {}); } return () => { live = false; }; }, [imgId]);
  const stateLabel = { asked: "waiting for approval", running: "running...", done: failed ? "failed" : "done", denied: "declined" }[tool.state] ?? tool.state;
  const show = open || Boolean(approval);
  return (
    <div className={`toolcard ${tool.state}${failed ? " failed" : ""}`}>
      <div className="t-head" onClick={() => setOpen((o) => !o)} title="Click for details">
        <span className="t-name">{tool.name}</span>
        <span className="t-sum">{toolSummary(tool)}</span>
        <span className="t-state">{stateLabel}</span>
      </div>
      {show && tool.args && Object.keys(tool.args).length ? <div className="t-args">{JSON.stringify(tool.args).slice(0, 160)}</div> : null}
      {approval ? (
        <div className="appr">
          <div className="t">Ket wants to run <span className="tool">{approval.name}</span> - approve?</div>
          <pre>{JSON.stringify(approval.args, null, 2).slice(0, 800)}</pre>
          <div className="btns">
            <button className="deny" onClick={() => onApprove(approval.id, false)}>Decline</button>
            <button className="allow" onClick={() => onApprove(approval.id, true)}>Allow</button>
          </div>
        </div>
      ) : null}
      {(tool.result?.dataUrl || imgUrl) ? <img src={tool.result?.dataUrl || imgUrl} alt="generated" style={{ maxWidth: "100%", borderRadius: 10, marginTop: 8, display: "block" }} /> : null}
      {show && tool.result ? <div className="t-result">{formatResult(tool.result).slice(0, 900)}</div> : null}
    </div>
  );
}

function formatResult(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (result.error) return `✗ ${result.error}`;
  if (result.text && result.ok) return String(result.text).slice(0, 600);
  if (result.firesAt) return `✓ will fire at ${result.firesAt}`;
  if (result.summary) return result.summary;
  return JSON.stringify(result, null, 1).slice(0, 600);
}