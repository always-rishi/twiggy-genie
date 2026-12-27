"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch, fetchMe, formatError, getCsrfToken } from "@/lib/api";

type TraceEntry = { name: string; args: unknown; result?: unknown; isError?: boolean };
type ChatMsg = { id?: string; role: "user" | "assistant"; content: string; trace?: TraceEntry[]; menu?: StoreMenu };
type Constraints = { max_total?: number; exclude_allergens?: string[] };
type CartItem = { dish_id: string; name: string; qty: number; price: number; line_total: number };
type CartState = {
  items: CartItem[];
  total: number;
  over_budget: boolean;
  restaurant_id?: string | null;
  restaurant_name?: string | null;
};
type StoreDish = { dish_id: string; name: string; price: number; spice_level: number; veg_type: string; allergens: string[] };
type StoreMenu = { restaurant_id: string; name: string; open: boolean; dishes: StoreDish[]; hidden_for_safety: number };
type PreviewResult = {
  confirmation_id: string;
  items: CartItem[];
  total: number;
  over_budget: boolean;
  eta_minutes: number;
  needs_high_value_ack: boolean;
  expires_in_seconds: number;
  exclude_allergens?: string[];
};
type PendingPreview = {
  confirmation_id: string;
  total: number;
  needs_high_value_ack: boolean;
  high_value_acked_once: boolean;
  preview: PreviewResult;
};
type OrderState = { order_id: string; status: string; total: number };
type OrderHistoryItem = OrderState & {
  restaurant_id: string;
  restaurant_name: string;
  created_at: number;
  items: Array<{ dish_id: string; name: string; qty: number }>;
};
type UsualDish = { dish_id: string; dish_name: string; restaurant_id: string; restaurant_name: string; order_count: number };
type Conv = { id: string; created_at?: number; updated_at: number; constraints?: Constraints; pending_preview?: PendingPreview | null };

type DayTheme = { name: string; tagline: string };
type TimeSlot = "morning" | "afternoon" | "evening" | "night";

const DAY_THEMES: Record<string, Record<TimeSlot, DayTheme>> = {
  Sun: {
    morning: { name: "Brunch-day", tagline: "Waking up late calls for heavy plates." },
    afternoon: { name: "Biryani-day", tagline: "The unofficial national ritual of Indian Sundays." },
    evening: { name: "Sundae", tagline: "Sweet treats for a lazy afternoon." },
    night: { name: "Biryani-day Night", tagline: "The unofficial national ritual of Indian Sundays." },
  },
  Mon: {
    morning: { name: "Momo-nday", tagline: "Steaming hot relief for a slow start." },
    afternoon: { name: "Naan-day", tagline: "Because cooking is a naan-starter today." },
    evening: { name: "Munch-day", tagline: "Beat the blues with some crunch." },
    night: { name: "Naan-day Night", tagline: "Because cooking is a naan-starter today." },
  },
  Tue: {
    morning: { name: "Chews-day", tagline: "Choose what you chew!" },
    afternoon: { name: "Thali Tuesday", tagline: "A little bit of everything to get through the week." },
    evening: { name: "Taco Tuesday", tagline: "Classic, punchy, and always reliable." },
    night: { name: "Taco Tuesday Night", tagline: "Classic, punchy, and always reliable." },
  },
  Wed: {
    morning: { name: "Waffle-Wednesday", tagline: "Sweeten up your Hump Day." },
    afternoon: { name: "Wok-Wednesday", tagline: "Midweek noodles and fried rice cravings." },
    evening: { name: "Waffle-Wednesday", tagline: "Sweeten up your Hump Day." },
    night: { name: "Wing-Wednesday", tagline: "Fly past the midweek slump." },
  },
  Thu: {
    morning: { name: "Thirst-day", tagline: "Time for shakes, boba, or cold coffee." },
    afternoon: { name: "Thali-day", tagline: "Too tired to cook? Let a full meal come to you." },
    evening: { name: "Thirst-day", tagline: "Time for shakes, boba, or cold coffee." },
    night: { name: "Tandoori Thursday", tagline: "Turning up the heat before the weekend." },
  },
  Fri: {
    morning: { name: "Fry-day Morning", tagline: "Fries, pakoras, and crispy weekend vibes." },
    afternoon: { name: "Fry-day", tagline: "Fries, pakoras, and crispy weekend vibes." },
    evening: { name: "Fry-day Bites", tagline: "Fries, pakoras, and crispy weekend vibes." },
    night: { name: "Pizza Fri-yay", tagline: "Because Friday = Party, and Party = Pizza." },
  },
  Sat: {
    morning: { name: "Satur-yay", tagline: "Chai and samosa weather all day." },
    afternoon: { name: "Samosa-day", tagline: "Chai and samosa weather all day." },
    evening: { name: "Slurp-urday", tagline: "Ramen, noodles, and messy burgers." },
    night: { name: "Sizzler Saturday", tagline: "Make your Saturday night sizzle." },
  },
};

function getKolkataParts(ts: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekday = get("weekday");
  const hour = Number(get("hour")) % 24;
  const dateKey = `${get("year")}-${get("month")}-${get("day")}`;
  const slot: TimeSlot =
    hour >= 5 && hour < 12 ? "morning" :
    hour >= 12 && hour < 16 ? "afternoon" :
    hour >= 16 && hour < 19 ? "evening" : "night";
  const label = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(ts));
  return { weekday, dateKey, slot, label };
}

function buildConvMeta(convs: Conv[]) {
  const sorted = [...convs].sort((a, b) => Number(a.created_at ?? a.updated_at) - Number(b.created_at ?? b.updated_at));
  const seen = new Map<string, number>();
  const meta = new Map<string, { title: string; tagline: string; timeLabel: string }>();
  for (const c of sorted) {
    const ts = Number(c.created_at ?? c.updated_at);
    const { weekday, dateKey, slot, label } = getKolkataParts(ts);
    const theme = DAY_THEMES[weekday]?.[slot] ?? { name: "Foodie chat", tagline: "Tasty picks ready to order." };
    const slotKey = `${dateKey}-${slot}`;
    const count = (seen.get(slotKey) ?? 0) + 1;
    seen.set(slotKey, count);
    meta.set(c.id, {
      title: count > 1 ? `${theme.name} #${count}` : theme.name,
      tagline: theme.tagline,
      timeLabel: label,
    });
  }
  return meta;
}

const TERMINAL_ORDER_STATUSES = new Set(["DELIVERED", "CANCELLED"]);
type TimeSuggestions = { label: string; prompts: [string, string, string] };

function getKolkataHour(): number {
  const part = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date()).find((p) => p.type === "hour");
  return Number(part?.value ?? 0) % 24;
}

function getTimeSuggestions(hour = getKolkataHour()): TimeSuggestions {
  if (hour >= 5 && hour < 11) {
    return {
      label: "Breakfast ideas",
      prompts: [
        "Quick veg breakfast under ₹250",
        "Light Jain breakfast, no nuts",
        "South Indian breakfast arriving in 30 minutes",
      ],
    };
  }
  if (hour >= 11 && hour < 16) {
    return {
      label: "Lunch ideas",
      prompts: [
        "Spicy veg lunch under ₹300, no peanuts",
        "Light Jain lunch",
        "Healthy lunch arriving in 30 minutes",
      ],
    };
  }
  if (hour >= 16 && hour < 19) {
    return {
      label: "Snack ideas",
      prompts: [
        "Street food snacks under ₹200",
        "Crispy veg snack, no peanuts",
        "Sweet dessert under ₹250",
      ],
    };
  }
  if (hour >= 19 && hour < 22) {
    return {
      label: "Dinner ideas",
      prompts: [
        "Spicy veg dinner under ₹350, no peanuts",
        "North Indian dinner under ₹400",
        "Light Jain dinner",
      ],
    };
  }
  return {
    label: "Late night ideas",
    prompts: [
      "Spicy biryani under ₹350",
      "Chinese food, no peanuts",
      "Something nice",
    ],
  };
}

// Safe inline markdown renderer (no raw HTML / dangerouslySetInnerHTML).
function renderInline(line: string, keyPrefix: string) {
  const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return parts.map((p, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (p.startsWith("**") && p.endsWith("**") && p.length > 4) return <strong key={key}>{p.slice(2, -2)}</strong>;
    if (p.startsWith("`") && p.endsWith("`") && p.length > 2) return <code key={key}>{p.slice(1, -1)}</code>;
    if (p.startsWith("*") && p.endsWith("*") && p.length > 2) return <em key={key}>{p.slice(1, -1)}</em>;
    return p;
  });
}

function renderSafeText(text: string) {
  const lines = text.replace(/^#{1,6}\s+/gm, "").split("\n");
  const blocks: React.ReactNode[] = [];
  let bullets: string[] = [];
  const flushBullets = (idx: number) => {
    if (!bullets.length) return;
    blocks.push(
      <ul key={`ul-${idx}`}>
        {bullets.map((b, bi) => <li key={bi}>{renderInline(b, `b-${idx}-${bi}`)}</li>)}
      </ul>
    );
    bullets = [];
  };
  lines.forEach((raw, idx) => {
    const m = raw.match(/^\s*[-*]\s+(.*)$/);
    if (m) {
      bullets.push(m[1]);
    } else {
      flushBullets(idx);
      if (raw.trim()) blocks.push(<div key={`p-${idx}`}>{renderInline(raw, `p-${idx}`)}</div>);
    }
  });
  flushBullets(lines.length);
  return blocks.length ? blocks : text;
}

export default function ChatPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [constraints, setConstraints] = useState<Constraints>({});
  const [cart, setCart] = useState<CartState>({ items: [], total: 0, over_budget: false });
  const [pending, setPending] = useState<PendingPreview | null>(null);
  const [order, setOrder] = useState<OrderState | null>(null);
  const [orders, setOrders] = useState<OrderHistoryItem[]>([]);
  const [reorderingId, setReorderingId] = useState<string | null>(null);
  const [loadingMenu, setLoadingMenu] = useState(false);
  const [usual, setUsual] = useState<UsualDish | null>(null);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [busyCart, setBusyCart] = useState(false);
  const [error, setError] = useState("");
  const [canMic, setCanMic] = useState(false);
  const [canSpeak, setCanSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const [timeSuggestions, setTimeSuggestions] = useState<TimeSuggestions>(() => getTimeSuggestions());
  const endRef = useRef<HTMLDivElement>(null);
  const orderStreamRef = useRef<EventSource | null>(null);
  const lastOrderStatusRef = useRef<{ id: string; status: string } | null>(null);
  const recognitionRef = useRef<any>(null);
  const speakRef = useRef(false);

  useEffect(() => {
    speakRef.current = speakReplies;
    if (!speakReplies && typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, [speakReplies]);

  useEffect(() => {
    const refresh = () => setTimeSuggestions(getTimeSuggestions());
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const w = window as any;
    setCanMic(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    setCanSpeak(typeof w.speechSynthesis !== "undefined" && typeof w.SpeechSynthesisUtterance !== "undefined");
    return () => {
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      if (typeof w.speechSynthesis !== "undefined") w.speechSynthesis.cancel();
    };
  }, []);

  function speakText(text: string) {
    if (!speakRef.current || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const clean = text.replace(/[`*_#]+/g, "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    try {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(clean);
      utt.lang = "en-IN";
      window.speechSynthesis.speak(utt);
    } catch {
      // Ignore browser speech errors.
    }
  }

  function toggleMic() {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const w = window as any;
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) return;
    setError("");
    const rec = new Ctor();
    rec.lang = "en-IN";
    rec.interimResults = true;
    rec.continuous = false;
    rec.onstart = () => setListening(true);
    rec.onresult = (ev: any) => {
      let transcript = "";
      for (let i = 0; i < ev.results.length; i++) {
        transcript += ev.results[i][0]?.transcript ?? "";
      }
      setInput(transcript.trim());
    };
    rec.onerror = (ev: any) => {
      if (ev.error !== "aborted" && ev.error !== "no-speech") {
        setError(`Voice input failed (${ev.error}).`);
      }
    };
    rec.onend = () => {
      setListening(false);
      if (recognitionRef.current === rec) recognitionRef.current = null;
    };
    recognitionRef.current = rec;
    if (typeof w.speechSynthesis !== "undefined") w.speechSynthesis.cancel();
    try {
      rec.start();
    } catch {
      setListening(false);
      recognitionRef.current = null;
      setError("Could not start voice input.");
    }
  }

  function closeOrderStream() {
    if (orderStreamRef.current) {
      orderStreamRef.current.close();
      orderStreamRef.current = null;
    }
  }

  function appendOrderStatus(next: OrderState) {
    if (lastOrderStatusRef.current?.id === next.order_id && lastOrderStatusRef.current.status === next.status) return;
    lastOrderStatusRef.current = { id: next.order_id, status: next.status };
    const line = `Order #${next.order_id.slice(0, 8)} status: ${next.status}.`;
    setMessages((prev) => [...prev, { role: "assistant", content: line }]);
    speakText(line);
  }

  function subscribeOrderEvents(placed: OrderState) {
    closeOrderStream();
    lastOrderStatusRef.current = { id: placed.order_id, status: placed.status };
    if (TERMINAL_ORDER_STATUSES.has(placed.status)) return;
    const es = new EventSource(`/api/orders/${encodeURIComponent(placed.order_id)}/events`, { withCredentials: true });
    orderStreamRef.current = es;
    es.onmessage = (event) => {
      try {
        const next = JSON.parse(event.data) as OrderState;
        setOrder(next);
        appendOrderStatus(next);
        if (TERMINAL_ORDER_STATUSES.has(next.status)) {
          es.close();
          if (orderStreamRef.current === es) orderStreamRef.current = null;
          void refreshOrders();
        } else {
          setOrders((prev) => prev.map((o) => (o.order_id === next.order_id ? { ...o, status: next.status } : o)));
        }
      } catch {
        // Ignore malformed chunks.
      }
    };
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED && orderStreamRef.current === es) {
        orderStreamRef.current = null;
      }
    };
  }

  async function refreshConvs() {
    const res = await apiFetch<{ conversations: Conv[] }>("/api/conversations");
    setConvs(res.conversations);
    return res.conversations;
  }

  async function refreshCart() {
    const c = await apiFetch<CartState>("/api/cart");
    setCart(c);
  }

  async function refreshUsual() {
    try {
      const res = await apiFetch<{ usual: UsualDish | null }>("/api/orders/usual");
      setUsual(res.usual);
    } catch {
      setUsual(null);
    }
  }

  async function refreshOrders() {
    try {
      const res = await apiFetch<{ orders: OrderHistoryItem[] }>("/api/orders");
      setOrders(res.orders);
    } catch {
      // Ignore transient errors on initial load.
    }
  }

  async function refreshLatestOrder() {
    try {
      const res = await apiFetch<{ order: OrderState | null }>("/api/orders/latest");
      if (!res.order) return;
      if (!TERMINAL_ORDER_STATUSES.has(res.order.status)) {
        setOrder(res.order);
        subscribeOrderEvents(res.order);
      } else {
        lastOrderStatusRef.current = { id: res.order.order_id, status: res.order.status };
      }
    } catch {
      // Ignore transient errors on initial load.
    }
  }

  async function openConv(id: string) {
    closeOrderStream();
    lastOrderStatusRef.current = null;
    const res = await apiFetch<{ conversation: Conv; messages: ChatMsg[] }>(`/api/conversations/${id}`);
    setConvId(res.conversation.id);
    setMessages(res.messages);
    setConstraints(res.conversation.constraints ?? {});
    setPending(res.conversation.pending_preview ?? null);
    setOrder(null);
    await refreshCart();
  }

  useEffect(() => () => closeOrderStream(), []);

  useEffect(() => {
    fetchMe().then(async (me) => {
      if (!me) { router.replace("/login"); return; }
      const [list] = await Promise.all([refreshConvs(), refreshCart(), refreshUsual(), refreshOrders()]);
      if (list.length > 0) await openConv(list[0].id);
      await refreshLatestOrder();
      setLoading(false);
    });
  }, [router]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, streaming]);

  async function ensureConv(): Promise<string> {
    if (convId) return convId;
    const res = await apiFetch<{ conversation: Conv }>("/api/conversations", { method: "POST", body: "{}" });
    setConvId(res.conversation.id);
    await refreshConvs();
    return res.conversation.id;
  }

  async function onNewChat() {
    setError("");
    closeOrderStream();
    lastOrderStatusRef.current = null;
    const res = await apiFetch<{ conversation: Conv }>("/api/conversations", { method: "POST", body: "{}" });
    setConvId(res.conversation.id);
    setMessages([]);
    setConstraints({});
    setPending(null);
    setOrder(null);
    await Promise.all([refreshConvs(), refreshCart()]);
  }

  async function onChangeQty(dishId: string, nextQty: number) {
    setError(""); setBusyCart(true);
    try {
      const c = await apiFetch<CartState>("/api/cart/items", {
        method: "POST",
        body: JSON.stringify({ dish_id: dishId, quantity: Math.max(0, nextQty), mode: "set" }),
      });
      setCart(c);
      setPending(null);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusyCart(false);
    }
  }

  async function onShowStoreMenuInChat() {
    if (!cart.restaurant_id) return;
    setError("");
    setLoadingMenu(true);
    try {
      const excl = constraints.exclude_allergens?.length
        ? `?exclude_allergens=${encodeURIComponent(constraints.exclude_allergens.join(","))}`
        : "";
      const menu = await apiFetch<StoreMenu>(`/api/restaurants/${encodeURIComponent(cart.restaurant_id)}/menu${excl}`);
      setMessages((prev) => [
        ...prev,
        { id: `menu-${Date.now()}-${Math.random().toString(36).slice(2)}`, role: "assistant", content: "", menu },
      ]);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoadingMenu(false);
    }
  }

  async function onAddFromStore(dishId: string) {
    setError(""); setBusyCart(true);
    try {
      const c = await apiFetch<CartState>("/api/cart/items", {
        method: "POST",
        body: JSON.stringify({
          dish_id: dishId,
          quantity: 1,
          mode: "add",
          ...(constraints.exclude_allergens?.length ? { exclude_allergens: constraints.exclude_allergens } : {}),
        }),
      });
      setCart(c);
      setPending(null);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusyCart(false);
    }
  }

  async function onPreviewClick() {
    setError(""); setBusyCart(true);
    try {
      const id = await ensureConv();
      const res = await apiFetch<{ pending_preview: PendingPreview }>("/api/chat/preview", {
        method: "POST",
        body: JSON.stringify({ conversation_id: id }),
      });
      setPending(res.pending_preview);
      await refreshCart();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusyCart(false);
    }
  }

  async function onConfirmClick() {
    if (!pending || !convId) return;
    setError(""); setBusyCart(true);
    try {
      const payload: Record<string, unknown> = {
        conversation_id: convId,
        confirmation_id: pending.confirmation_id,
      };
      if (pending.needs_high_value_ack && pending.high_value_acked_once) {
        payload.acknowledged_total = pending.total;
      }
      const res = await apiFetch<{
        order: OrderState | null;
        pendingPreview: PendingPreview | null;
        cart: CartState;
        text: string;
        toolCalls: TraceEntry[];
      }>("/api/chat/confirm", { method: "POST", body: JSON.stringify(payload) });
      setPending(res.pendingPreview);
      setCart(res.cart);
      setMessages((prev) => [...prev, { role: "assistant", content: res.text, trace: res.toolCalls }]);
      speakText(res.text);
      if (res.order) {
        setOrder(res.order);
        subscribeOrderEvents(res.order);
        void refreshUsual();
        void refreshOrders();
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusyCart(false);
    }
  }

  async function onTrackOrder() {
    if (!order) return;
    setError("");
    try {
      const next = await apiFetch<OrderState>(`/api/orders/${order.order_id}`);
      setOrder(next);
      appendOrderStatus(next);
      void refreshOrders();
      if (TERMINAL_ORDER_STATUSES.has(next.status)) closeOrderStream();
    } catch (err) {
      setError(formatError(err));
    }
  }

  async function onCancelOrder() {
    if (!order) return;
    setError("");
    try {
      const next = await apiFetch<OrderState>(`/api/orders/${order.order_id}/cancel`, { method: "POST", body: "{}" });
      setOrder(next);
      appendOrderStatus(next);
      void refreshOrders();
      closeOrderStream();
    } catch (err) {
      setError(formatError(err));
    }
  }

  async function onReorder(orderId: string) {
    setError("");
    setReorderingId(orderId);
    try {
      const nextCart = await apiFetch<CartState>(`/api/orders/${encodeURIComponent(orderId)}/reorder`, {
        method: "POST",
        body: "{}",
      });
      setCart(nextCart);
      setPending(null);
    } catch (err) {
      setError(formatError(err));
    } finally {
      setReorderingId(null);
    }
  }

  async function onSend(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || streaming) return;
    if (listening) recognitionRef.current?.abort();
    setInput(""); setError(""); setStreaming(true);

    const trace: TraceEntry[] = [];
    let replyText = "";
    const replyId = `reply-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setMessages((prev) => [...prev, { role: "user", content: text }, { id: replyId, role: "assistant", content: "", trace: [] }]);
    const updateReply = (fn: (m: ChatMsg) => ChatMsg) =>
      setMessages((prev) => prev.map((m) => (m.id === replyId ? fn(m) : m)));
    const dropEmptyReply = () =>
      setMessages((prev) =>
        prev.filter((m) => !(m.id === replyId && !m.content && (!m.trace || m.trace.length === 0)))
      );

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
          } else if (ev.type === "constraints") {
            setConstraints(ev.constraints ?? {});
          } else if (ev.type === "tool_call") {
            trace.push({ name: ev.name, args: ev.args });
            updateReply((m) => ({ ...m, trace: [...trace] }));
          } else if (ev.type === "tool_result") {
            const target = [...trace].reverse().find((t) => t.name === ev.name && t.result === undefined);
            if (target) { target.result = ev.result; target.isError = ev.isError; }
            else trace.push({ name: ev.name, args: {}, result: ev.result, isError: ev.isError });
            updateReply((m) => ({ ...m, trace: [...trace] }));
          } else if (ev.type === "text") {
            replyText += ev.delta;
            updateReply((m) => ({ ...m, content: m.content + ev.delta }));
          } else if (ev.type === "preview") {
            setPending(ev.preview ?? null);
          } else if (ev.type === "cart") {
            setCart(ev.cart);
            if (ev.cart?.items?.length && !ev.cart.restaurant_name) {
              void refreshCart();
            }
          } else if (ev.type === "order") {
            setOrder(ev.order);
            subscribeOrderEvents(ev.order);
            void refreshUsual();
            void refreshOrders();
          } else if (ev.type === "error") {
            setError(ev.message);
            dropEmptyReply();
          } else if (ev.type === "done") {
            dropEmptyReply();
          }
        }
      }
      if (replyText.trim()) speakText(replyText);
      await refreshConvs();
    } catch (err) {
      setError(formatError(err));
      dropEmptyReply();
    } finally {
      setStreaming(false);
    }
  }

  if (loading) return <main className="container"><p className="muted">Loading...</p></main>;

  const hasLimits = constraints.max_total != null || (constraints.exclude_allergens?.length ?? 0) > 0;
  const convMeta = buildConvMeta(convs);

  return (
    <main className="container" style={{ maxWidth: 1260, marginTop: 16 }}>
      <header className="chat-hero">
        <div className="chat-hero-meta">
          <span className="chat-hero-badge">AI Food Ordering · MCP</span>
          <span className="chat-hero-tag">v1.0 · Light Food-Tech</span>
        </div>
        <h1 className="chat-hero-title">Twiggy Genie</h1>
        <p className="chat-hero-desc">
          Order food naturally from any MCP assistant or right here in chat — with diet, allergen, budget, and confirmation rules enforced in code.
        </p>
      </header>
      <div className="chat-layout">
        <aside className="sidebar">
          <button onClick={onNewChat} disabled={streaming}>New chat</button>
          {convs.map((c) => {
            const m = convMeta.get(c.id);
            return (
              <button
                key={c.id}
                className={`conv-btn${convId === c.id ? " active" : ""}`}
                onClick={() => openConv(c.id)}
                disabled={streaming}
                title={m?.tagline}
              >
                <div style={{ fontWeight: 600 }}>{m?.title ?? `Chat ${c.id.slice(0, 8)}`}</div>
                {m?.tagline && (
                  <div className="muted" style={{ fontSize: 11, fontStyle: "italic", marginTop: 2 }}>{m.tagline}</div>
                )}
                <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                  {m?.timeLabel ?? new Date(c.updated_at).toLocaleTimeString()}
                </div>
              </button>
            );
          })}
        </aside>

        <section className="chat-main">
          {hasLimits && (
            <div className="constraints-bar">
              <span className="muted">Active limits:</span>
              {constraints.max_total != null && <span className="limit-pill">Max ₹{constraints.max_total}</span>}
              {(constraints.exclude_allergens ?? []).map((a) => <span key={a} className="excl-pill">No {a}</span>)}
            </div>
          )}
          <div className="messages">
            {messages.length === 0 && (
              <div>
                <p className="muted" style={{ marginTop: 0 }}>{timeSuggestions.label} (IST) — pick one or type your own:</p>
                <div className="chip-group">
                  {timeSuggestions.prompts.map((prompt) => (
                    <button key={prompt} type="button" className="chip-btn" onClick={() => setInput(prompt)}>
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={m.id ?? i} className={`msg ${m.role}${m.menu ? " msg-menu" : ""}`}>
                {m.menu ? (
                  <div className="chat-menu">
                    <div className="chat-menu-title">Menu from {m.menu.name}</div>
                    {!m.menu.open && (
                      <div className="error" style={{ margin: "4px 0" }}>This restaurant is currently closed.</div>
                    )}
                    {m.menu.dishes.length === 0 ? (
                      <div className="muted">No safe dishes available.</div>
                    ) : (
                      <div className="chat-menu-list">
                        {m.menu.dishes.map((d) => {
                          const inCartQty = cart.items.find((it) => it.dish_id === d.dish_id)?.qty ?? 0;
                          return (
                            <div key={d.dish_id} className="chat-menu-item">
                              <div>
                                <div className="chat-menu-dish">{d.name}</div>
                                <div className="muted" style={{ fontSize: 12 }}>
                                  ₹{d.price} · Spice {d.spice_level} · {d.veg_type}
                                  {inCartQty > 0 ? ` · In cart: ${inCartQty}` : ""}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="secondary add-dish-btn"
                                disabled={busyCart || streaming || !m.menu!.open}
                                onClick={() => onAddFromStore(d.dish_id)}
                              >
                                {inCartQty > 0 ? "+ Add" : "Add"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {m.menu.hidden_for_safety > 0 && (
                      <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
                        {m.menu.hidden_for_safety} dish(es) hidden for your diet/allergens.
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    {m.content
                      ? (m.role === "assistant" ? renderSafeText(m.content) : m.content)
                      : (streaming && i === messages.length - 1 ? <span className="muted">Thinking...</span> : "")}
                  </div>
                )}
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
          {usual && (
            <div style={{ padding: "6px 12px 0", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                className="chip-btn"
                disabled={streaming}
                onClick={() => setInput(`add ${usual.dish_name} from ${usual.restaurant_name}`)}
              >
                Your usual: {usual.dish_name} from {usual.restaurant_name}?
              </button>
            </div>
          )}
          <form className="chat-input" onSubmit={onSend}>
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Type your order request..." disabled={streaming} />
            {canMic && (
              <button
                type="button"
                className={`secondary icon-btn voice-btn${listening ? " voice-active" : ""}`}
                onClick={toggleMic}
                disabled={streaming}
                aria-label={listening ? "Stop listening" : "Speak order"}
                title={listening ? "Stop listening" : "Speak order (fills input, review before sending)"}
              >
                {listening ? (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="6" width="12" height="12" rx="2" />
                  </svg>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="9" y="2" width="6" height="12" rx="3" />
                    <path d="M5 10a7 7 0 0 0 14 0" />
                    <line x1="12" y1="17" x2="12" y2="22" />
                    <line x1="8" y1="22" x2="16" y2="22" />
                  </svg>
                )}
              </button>
            )}
            {canSpeak && (
              <button
                type="button"
                className={`secondary icon-btn voice-btn${speakReplies ? " voice-on" : ""}`}
                onClick={() => setSpeakReplies((v) => !v)}
                aria-pressed={speakReplies}
                aria-label={speakReplies ? "Mute replies" : "Read replies aloud"}
                title={speakReplies ? "Read replies aloud: on" : "Read replies aloud: off"}
              >
                {speakReplies ? (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                  </svg>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <line x1="22" y1="9" x2="16" y2="15" />
                    <line x1="16" y1="9" x2="22" y2="15" />
                  </svg>
                )}
              </button>
            )}
            <button
              type="submit"
              className="icon-btn"
              disabled={streaming || !input.trim()}
              aria-label={streaming ? "Sending" : "Send"}
              title={streaming ? "Sending..." : "Send"}
            >
              {streaming ? (
                <svg className="spin" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="22" y1="2" x2="11" y2="13" />
                  <polygon points="22 2 15 22 11 13 2 9 22 2" />
                </svg>
              )}
            </button>
          </form>
        </section>

        <aside className="cart-panel">
          <h2 style={{ margin: 0 }}>Cart</h2>
          {cart.items.length === 0 ? (
            <p className="muted">Your cart is empty.</p>
          ) : (
            <>
              <div>
                {cart.items.map((item) => (
                  <div key={item.dish_id} className="cart-item">
                    <div>
                      <div>{item.name}</div>
                      <div className="muted">₹{item.price} × {item.qty} = ₹{item.line_total}</div>
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button className="qty-btn" disabled={busyCart || streaming} onClick={() => onChangeQty(item.dish_id, item.qty - 1)}>−</button>
                      <button className="qty-btn" disabled={busyCart || streaming} onClick={() => onChangeQty(item.dish_id, item.qty + 1)}>+</button>
                    </div>
                  </div>
                ))}
              </div>
              <div className="row" style={{ justifyContent: "space-between", fontWeight: 600 }}>
                <span>Total</span>
                <span>₹{cart.total}</span>
              </div>
              {cart.over_budget && <div className="error" style={{ margin: 0 }}>Over your default profile budget.</div>}
              {cart.restaurant_id && cart.restaurant_name && (
                <button
                  type="button"
                  className="secondary store-menu-toggle"
                  disabled={busyCart || streaming || loadingMenu}
                  onClick={onShowStoreMenuInChat}
                >
                  {loadingMenu ? "Loading menu..." : `Add more from ${cart.restaurant_name}`}
                </button>
              )}
              <button className="secondary" disabled={busyCart || streaming} onClick={onPreviewClick}>Preview order</button>
            </>
          )}

          {pending && (
            <div className="preview-card">
              <strong>Order preview</strong>
              {pending.preview.items.map((it) => (
                <div key={it.dish_id} className="row" style={{ justifyContent: "space-between" }}>
                  <span>{it.qty}× {it.name}</span>
                  <span>₹{it.line_total}</span>
                </div>
              ))}
              <div className="row" style={{ justifyContent: "space-between", fontWeight: 600, borderTop: "1px solid #99f6e4", paddingTop: 4 }}>
                <span>Total</span>
                <span>₹{pending.preview.total}</span>
              </div>
              <div className="muted">ETA: ~{pending.preview.eta_minutes} min</div>
              {(pending.preview.exclude_allergens?.length ?? 0) > 0 && (
                <div className="muted">Excluded: {pending.preview.exclude_allergens!.join(", ")}</div>
              )}
              {pending.needs_high_value_ack && pending.high_value_acked_once && (
                <div className="error" style={{ margin: 0 }}>
                  Above ₹2,000. Confirm ₹{pending.total} again to place.
                </div>
              )}
              <button disabled={busyCart || streaming} onClick={onConfirmClick}>
                {pending.needs_high_value_ack && pending.high_value_acked_once
                  ? `Confirm ₹${pending.total} again`
                  : `Confirm ₹${pending.total}`}
              </button>
            </div>
          )}

          {order && (
            <div className="order-card">
              <strong>Order #{order.order_id.slice(0, 8)}</strong>
              <div>Status: <strong>{order.status}</strong></div>
              <div>Total: ₹{order.total}</div>
              <div className="row">
                <button className="secondary" onClick={onTrackOrder}>Refresh</button>
                {["PLACED", "ACCEPTED"].includes(order.status) && (
                  <button className="danger" onClick={onCancelOrder}>Cancel</button>
                )}
              </div>
            </div>
          )}

          {orders.length > 0 && (
            <details className="order-history">
              <summary>Order history ({orders.length})</summary>
              <div className="order-history-list">
                {orders.map((ho) => (
                  <div key={ho.order_id} className="history-item">
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <strong>#{ho.order_id.slice(0, 8)}</strong>
                      <span className="status-pill">{ho.status}</span>
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {ho.restaurant_name} · {new Date(ho.created_at).toLocaleString()}
                    </div>
                    <ul className="history-dishes">
                      {ho.items.map((it) => (
                        <li key={it.dish_id}>{it.qty}× {it.name}</li>
                      ))}
                    </ul>
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <span>₹{ho.total}</span>
                      <button
                        type="button"
                        className="secondary reorder-btn"
                        disabled={busyCart || streaming || reorderingId !== null}
                        onClick={() => onReorder(ho.order_id)}
                      >
                        {reorderingId === ho.order_id ? "Adding..." : "Reorder"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </aside>
      </div>
    </main>
  );
}
