import React, { useState, useEffect, useRef } from "react";
import { Send, Loader2, Mic, Square, Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import AttachmentContent from "@/components/lounge/AttachmentContent";
import { useLang } from "@/lib/i18n";

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export default function SupportHub() {
  const { t } = useLang();
  const [rooms, setRooms] = useState([]);
  const [selected, setSelected] = useState(null);
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState("");
  const [bookings, setBookings] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const scrollRef = useRef(null);
  const fileInputRef = useRef(null);
  const mediaRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const roomsRequestRef = useRef(0);

  const loadRooms = async () => {
    const requestId = ++roomsRequestRef.current;
    const { data, error } = await supabase.from("chat_rooms").select("*").order("last_message_at", { ascending: false }).limit(50);
    if (requestId !== roomsRequestRef.current) return;
    if (error) {
      console.error("Unable to load support rooms:", error);
      return;
    }
    setRooms(data || []);
  };

  useEffect(() => {
    loadRooms();
    const channel = supabase
      .channel("chat_rooms_changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "chat_rooms" }, loadRooms)
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, []);

  useEffect(() => {
    let active = true;
    setMessages([]);
    setBookings([]);
    if (!selected) return () => { active = false; };

    const loadThread = async () => {
      const { data: msgs, error: messagesError } = await supabase
        .from("support_messages")
        .select("*")
        .eq("chat_room_id", selected.id)
        .order("created_at", { ascending: true });
      if (!active) return;
      if (messagesError) {
        console.error("Unable to load support messages:", messagesError);
        setMessages([]);
        return;
      }
      // Merge rather than replace: a Realtime insert may arrive while this query is in flight.
      setMessages((prev) => {
        const merged = new Map((msgs || []).map((message) => [message.id, message]));
        prev.forEach((message) => merged.set(message.id, message));
        return [...merged.values()].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      });

      const { error: roomUpdateError } = await supabase
        .from("chat_rooms")
        .update({ is_unread_by_admin: false })
        .eq("id", selected.id);
      if (!active) return;
      if (roomUpdateError) console.error("Unable to mark support room as read:", roomUpdateError);

      const { data: bks, error: bookingsError } = await supabase
        .from("bookings")
        .select("*")
        .eq("full_name", selected.customer_name);
      if (!active) return;
      if (bookingsError) console.error("Unable to load customer bookings:", bookingsError);
      setBookings(bks || []);
      scrollBottom();
    };
    const channel = supabase
      .channel(`messages_${selected.id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "support_messages", filter: `chat_room_id=eq.${selected.id}` }, (payload) => {
        if (!active) return;
        setMessages((prev) => (prev.some((m) => m.id === payload.new.id) ? prev : [...prev, payload.new]));
        scrollBottom();
      })
      .subscribe((status) => {
        // Start the initial query only after Realtime is subscribed, closing the missed-event gap.
        if (status === "SUBSCRIBED" && active) loadThread();
      });

    return () => {
      active = false;
      void supabase.removeChannel(channel);
    };
  }, [selected]);

  useEffect(() => () => stopRecording(), []);

  const scrollBottom = () => setTimeout(() => scrollRef.current?.scrollTo({ top: 99999, behavior: "smooth" }), 60);

  const send = async () => {
    if (!text.trim() || !selected || sending || uploading) return;
    const content = text.trim();
    setSending(true);
    setNotice("");
    try {
      const { error: messageError } = await supabase.from("support_messages").insert({
        chat_room_id: selected.id,
        sender_role: "Staff",
        message_text: content,
      });
      if (messageError) throw messageError;
      setText("");
      const { error: roomError } = await supabase
        .from("chat_rooms")
        .update({
          last_message_at: new Date().toISOString(),
          last_message_preview: content.slice(0, 80),
        })
        .eq("id", selected.id);
      if (roomError) console.error("Unable to update support room preview:", roomError);
      scrollBottom();
    } catch (error) {
      console.error("Unable to send support reply:", error);
      setNotice(error?.message || "Unable to send reply. Please try again.");
    } finally {
      setSending(false);
    }
  };

  const uploadAndSend = async (file, kind) => {
    if (!file || !selected) return;
    setUploading(true);
    setNotice("");
    let uploadedPath = "";
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Attachment exceeds 10 MB.");
      const mimeType = (file.type || "").split(";")[0].trim().toLowerCase();
      const allowedTypes = ["image/jpeg", "image/png", "image/webp", "application/pdf", "audio/webm", "audio/mp4", "audio/m4a"];
      if (!allowedTypes.includes(mimeType)) throw new Error("This attachment type is not supported.");
      const { data: signed, error: signError } = await supabase.functions.invoke("chat-attachments", {
        body: {
          action: "create-upload",
          room_id: selected.id,
          filename: file.name,
          mime_type: mimeType,
          file_size: file.size,
        },
      });
      if (signError || !signed?.path || !signed?.token) throw signError || new Error("Unable to authorize upload.");
      const { error: upErr } = await supabase.storage.from("chat-attachments")
        .uploadToSignedUrl(signed.path, signed.token, file, { contentType: mimeType });
      if (upErr) throw upErr;
      uploadedPath = signed.path;
      const caption = kind === "audio" ? "🎤 Voice message" : `📎 ${file.name}`;
      const { error: messageError } = await supabase.from("support_messages").insert({
        chat_room_id: selected.id,
        sender_role: "Staff",
        message_text: caption,
        message_type: kind,
        file_url: signed.path,
        file_name: file.name,
        file_mime: mimeType,
      });
      if (messageError) throw messageError;
      await supabase.from("chat_rooms").update({ last_message_at: new Date().toISOString(), last_message_preview: caption.slice(0, 80) }).eq("id", selected.id);
      scrollBottom();
    } catch (error) {
      if (uploadedPath) {
        const { error: cleanupError } = await supabase.functions.invoke("chat-attachments", {
          body: { action: "cleanup-upload", room_id: selected.id, path: uploadedPath },
        });
        if (cleanupError) console.error("Unable to clean up orphaned support attachment:", cleanupError);
      }
      console.error("Unable to upload support attachment:", error);
      setNotice(error?.message || "Unable to upload attachment. Please try again.");
    } finally {
      setUploading(false);
    }
  };

  const onPickFile = (e) => {
    const f = e.target.files?.[0];
    if (f) uploadAndSend(f, "file");
    e.target.value = "";
  };

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream);
      chunksRef.current = [];
      mr.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || "audio/webm" });
        if (!blob.size) {
          setNotice("The recording is empty. Please record your voice again.");
          return;
        }
        const ext = (mr.mimeType || "audio/webm").includes("mp4") ? "m4a" : "webm";
        const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: blob.type });
        await uploadAndSend(file, "audio");
      };
      mr.start();
      mediaRef.current = mr;
      setRecording(true);
      setRecSeconds(0);
      timerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);
    } catch (error) {
      console.error("Unable to start support voice recording:", error);
      setNotice(error?.message || "Microphone access isn't available.");
      setRecording(false);
    }
  };

  const stopRecording = () => {
    if (mediaRef.current && mediaRef.current.state !== "inactive") mediaRef.current.stop();
    setRecording(false);
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  };

  return (
    <div className="grid grid-cols-1 grid-rows-[160px_60vh_200px] gap-4 md:h-[70vh] md:grid-cols-[260px_1fr_240px] md:grid-rows-1">
      <div className="scrollbar-thin overflow-y-auto rounded-2xl border border-white/10 bg-white/5 p-2">
        {rooms.length === 0 && <p className="p-4 text-sm text-white/40">{t("admin.noRooms")}</p>}
        {rooms.map((r) => (
          <button key={r.id} onClick={() => setSelected(r)} className={`mb-1 flex w-full flex-col rounded-xl px-3 py-2.5 text-start transition ${selected?.id === r.id ? "bg-blue-500/15" : "hover:bg-white/10"}`}>
            <span className="flex items-center justify-between">
              <span className="truncate text-sm font-medium text-white">{r.customer_name}</span>
              {r.is_unread_by_admin && <span className="ms-2 h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-400" />}
            </span>
            <span className="truncate text-xs text-white/40">{r.last_message_preview || "—"}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/5">
        <div className="border-b border-white/10 px-4 py-3">
          <p className="font-heading text-sm font-bold text-white">{selected?.customer_name || "—"}</p>
          {notice && <p role="alert" className="mt-2 text-xs text-red-300">{notice}</p>}
        </div>
        <div ref={scrollRef} className="scrollbar-thin flex-1 space-y-2 overflow-y-auto p-4">
          {!selected && <p className="text-center text-sm text-white/40">{t("adm.sh.select")}</p>}
          {messages.map((m) => (
            <div key={m.id} className={`flex ${m.sender_role === "Staff" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[75%] rounded-2xl px-3 py-2 text-sm ${m.sender_role === "Staff" ? "rounded-ee-sm bg-emerald-500 text-black" : "rounded-es-sm bg-white/10 text-white"}`}>
                <AttachmentContent message={m} url={m.file_url} roomId={selected?.id} guestToken={null} />
              </div>
            </div>
          ))}
        </div>
        {selected && (
          <div className="flex items-center gap-2 border-t border-white/10 p-3">
            <input type="file" ref={fileInputRef} onChange={onPickFile} accept="image/jpeg,image/png,image/webp,application/pdf,audio/webm,audio/mp4,audio/m4a" className="hidden" />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading || recording}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white/60 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
              aria-label="Attach file"
            >
              <Paperclip className="h-5 w-5" />
            </button>

            {recording ? (
              <div className="flex flex-1 items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2.5">
                <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
                <span className="text-sm font-medium text-red-200">REC {fmtTime(recSeconds)}</span>
                <button onClick={stopRecording} className="ms-auto flex h-8 w-8 items-center justify-center rounded-lg bg-red-500 text-white transition hover:bg-red-400" aria-label="Stop recording">
                  <Square className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && send()}
                  placeholder={t("admin.replyPh")}
                  className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white placeholder-white/30 outline-none focus:border-blue-500"
                />
                <button onClick={startRecording} disabled={uploading} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white/60 transition hover:bg-white/10 hover:text-white disabled:opacity-40" aria-label="Record voice message">
                  <Mic className="h-5 w-5" />
                </button>
              </>
            )}

            {!recording && (
              <button onClick={send} disabled={uploading || sending || !text.trim()} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-500 text-white transition hover:bg-blue-400 disabled:opacity-40">
                {uploading || sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="scrollbar-thin overflow-y-auto rounded-2xl border border-white/10 bg-white/5 p-4">
        <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-white/40">{t("admin.context")}</h4>
        {!selected && <p className="text-sm text-white/30">—</p>}
        {selected && bookings.length === 0 && <p className="text-sm text-white/40">{t("admin.noBookings")}</p>}
        {bookings.map((b) => (
          <div key={b.id} className="mb-2 rounded-xl border border-white/10 bg-black/30 p-3">
            <p className="text-sm font-medium text-white">{b.station_id}</p>
            <p className="text-xs text-white/50">{b.booking_date} · {b.start_time}</p>
            <p className="text-xs text-blue-300">{b.mode} × {b.quantity} — {b.total_due} DA</p>
          </div>
        ))}
      </div>
    </div>
  );
}
