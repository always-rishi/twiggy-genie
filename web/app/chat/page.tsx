"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch, fetchMe, formatError, getCsrfToken } from "@/lib/api";

type TraceEntry = { name: string; args: unknown; result?: unknown; isError?: boolean };
type ChatMsg = { id?: string; role: "user" | "assistant"; content: string; trace?: TraceEntry[] };
type Conv = { id: string; updated_at: number };

export default function ChatPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  async function refreshConvs() {
    const res = await apiFetch<{ conversations: Conv[] }>("/api/conversations");
    setConvs(res.conversations);
    return res.conversations;
  }

  async function openConv(id: string) {
    const res = await apiFetch<{ conversation: Conv; messages: ChatMsg[] }>(`/api/conversations/${id}`);
    setConvId(res.conversation.id);
    setMessages(res.messages);
  }

  useEffect(() => {
    fetchMe().then(async (me) => {
      if (!me) { router.replace("/login"); return; }
      const list = await refreshConvs();
      if (list.length > 0) await openConv(list[0].id);
      setLoading(false);
    });
  }, [router]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, streaming]);

  async function onNewChat() {
    setError("");
    const res = await apiFetch<{ conversation: Conv }>("/api/conversations", { method: "POST", body: "{}" });
    setConvId(res.conversation.id);
    setMessages([]);
    await refreshConvs();
  }

  async function onSend(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || streaming) return;
    setInput(""); setError(""); setStreaming(true);

    const trace: TraceEntry[] = [];
    setMessages((prev) => [...prev, { role: "user", content: text }, { role: "assistant", content: "", trace: [] }]);

    const updateLast = (fn: (m: ChatMsg) => ChatMsg) =>
      setMessages((prev) => prev.map((m, i) => (i === prev.length - 1 ? fn(m) : m)));

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", "x-csrf-token": getCsrfToken() },
        body: JSON.stringify({ conversation_id: convId ?? undefined, message: text }),
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body?.error === "string" ? body.error : `Chat failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const chunk of parts) {
          const line = chunk.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.type === "conversation") {
            setConvId(ev.id);
          } else if (ev.type === "tool_call") {
            trace.push({ name: ev.name, args: ev.args });
            updateLast((m) => ({ ...m, trace: [...trace] }));
          } else if (ev.type === "tool_result") {
            const target = [...trace].reverse().find((t) => t.name === ev.name && t.result === undefined);
            if (target) { target.result = ev.result; target.isError = ev.isError; }
            else trace.push({ name: ev.name, args: {}, result: ev.result, isError: ev.isError });
            updateLast((m) => ({ ...m, trace: [...trace] }));
          } else if (ev.type === "text") {
            updateLast((m) => ({ ...m, content: m.content + ev.delta }));
          } else if (ev.type === "error") {
            setError(ev.message);
          }
        }
      }
      await refreshConvs();
    } catch (err) {
      setError(formatError(err));
      updateLast((m) => (m.content ? m : { ...m, content: "Unable to complete request." }));
    } finally {
      setStreaming(false);
    }
  }

  if (loading) return <main className="container"><p className="muted">Loading...</p></main>;

  return (
    <main className="container" style={{ maxWidth: 1120 }}>
      <div className="chat-layout">
        <aside className="sidebar">
          <button onClick={onNewChat} disabled={streaming}>New chat</button>
          {convs.map((c) => (
            <button key={c.id} className={`conv-btn${convId === c.id ? " active" : ""}`} onClick={() => openConv(c.id)} disabled={streaming}>
              Chat {c.id.slice(0, 8)}
              <div className="muted" style={{ fontSize: 11 }}>{new Date(c.updated_at).toLocaleTimeString()}</div>
            </button>
          ))}
        </aside>
        <section className="chat-main">
          <div className="messages">
            {messages.length === 0 && <p className="muted">Ask Twiggy Genie what you feel like eating (e.g. "spicy veg under ₹300, no peanuts").</p>}
            {messages.map((m, i) => (
              <div key={m.id ?? i} className={`msg ${m.role}`}>
                <div>{m.content || (streaming && i === messages.length - 1 ? "..." : "")}</div>
                {m.trace && m.trace.length > 0 && (
                  <details className="trace" open={streaming && i === messages.length - 1}>
                    <summary>Tools ({m.trace.length})</summary>
                    {m.trace.map((t, j) => (
                      <div key={j} className={`trace-item${t.isError ? " trace-err" : ""}`}>
                        <div><strong>{t.name}</strong> {JSON.stringify(t.args)}</div>
                        {t.result !== undefined && <div>→ {typeof t.result === "string" ? t.result : JSON.stringify(t.result)}</div>}
                      </div>
                    ))}
                  </details>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>
          {error && <div className="error" style={{ padding: "0 12px 6px" }}>{error}</div>}
          <form className="chat-input" onSubmit={onSend}>
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Type your order request..." disabled={streaming} />
            <button type="submit" disabled={streaming || !input.trim()}>{streaming ? "Sending..." : "Send"}</button>
          </form>
        </section>
      </div>
    </main>
  );
}
