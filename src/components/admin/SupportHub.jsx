import React, { useState, useEffect, useRef } from "react";
import { Send, Loader2, Mic, Square, Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import AttachmentContent from "@/components/lounge/AttachmentContent";
import { signChatMessages, safeChatFileExtension } from "@/lib/chatAttachments";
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
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const scrollRef = useRef(null);
  const fileInputRef = useRef(null);
  const mediaRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);

  const loadRooms = async () => {
    const { data, error } = await supabase
      .from("chat_rooms")
      .select("id,customer_name,guest_token_hash,last_message_at,last_message_preview,is_unread_by_admin,created_at")
      .order("last_message_at", { ascending: false })
      .limit(50);
    if (error) {
      console.error("Could not load support rooms:", error.message);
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

  const loadThread = async (room) => {
    if (!room) return;
    const { data: rows, error: messageError } = await supabase
      .from("support_messages")
      .select("*")
      .eq("chat_room_id", room.id)
      .order("created_at", { ascending: true });
    if (messageError) {
      console.error("Could not load support messages:", messageError.message);
      return;
    }
    const signed = await signChatMessages(rows || []);
    setMessages(signed);

    const { error: readError } = await supabase
      .from("chat_rooms")
      .update({ is_unread_by_admin: false })
      .eq("id", room.id);
    if (readError) console.error("Could not mark support room read:", readError.message);

    const { data: bks, error: bookingError } = await supabase
      .from("bookings")
      .select("*")
      .eq("full_name", room.customer_name);
    if (bookingError) {
      console.error("Could not load booking context:", bookingError.message);
      setBookings([]);
    } else {
      setBookings(bks || []);
    }
    scrollBottom();
  };

  useEffect(() => {
    if (!selected) {
      setMessages([]);
      setBookings([]);
      return undefined;
    }

    let active = true;
    const refresh = async () => {
      if (!active) return;
      await loadThread(selected);
    };
    refresh();

    const channel = supabase
      .channel(`messages_${selected.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "support_messages", filter: `chat_room_id=eq.${selected.id}` },
        () => { refresh(); }
      )
      .subscribe();

    return () => {
      active = false;
      void supabase.removeChannel(channel);
    };
  }, [selected]);

  useEffect(() => () => stopRecording(), []);

  const scrollBottom = () => setTimeout(
    () => scrollRef.current?.scrollTo({ top: 99999, behavior: "smooth" }),
    60
  );

  const send = async () => {
    if (!text.trim() || !selected) return;
    const content = text.trim();
    setText("");
    const { error } = await supabase.from("support_messages").insert({
      chat_room_id: selected.id,
      sender_role: "Staff",
      message_text: content,
      message_type: "text",
    });
    if (error) {
      console.error("Could not send staff message:", error.message);
      setText(content);
      return;
    }
    const { error: roomError } = await supabase.from("chat_rooms")
      .update({
        last_message_at: new Date().toISOString(),
        last_message_preview: content.slice(0, 80),
      })
      .eq("id", selected.id);
    if (roomError) console.error("Could not update support room:", roomError.message);
    await loadThread(selected);
    scrollBottom();
  };

  const uploadAndSend = async (file, kind) => {
    if (!file || !selected) return;
    if (file.size > 10 * 1024 * 1024) {
      console.error("Chat attachments must be 10 MB or smaller.");
      return;
    }

    setUploading(true);
    try {
      const ext = safeChatFileExtension(file.name, kind === "audio" ? "webm" : "bin");
      const folder = selected.guest_token_hash || "staff";
      const path = `${selected.id}/${folder}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
      const { error: uploadError } = await supabase.storage
        .from("chat-attachments")
        .upload(path, file, { contentType: file.type || "application/octet-stream" });
      if (uploadError) throw uploadError;

      const caption = kind === "audio" ? "🎤 Voice message" : `📎 ${file.name}`;
      const { error: messageError } = await supabase.from("support_messages").insert({
        chat_room_id: selected.id,
        sender_role: "Staff",
        message_text: caption,
        message_type: kind,
        file_url: path,
        file_name: file.name,
        file_mime: file.type || "application/octet-stream",
      });
      if (messageError) throw messageError;

      const { error: roomError } = await supabase.from("chat_rooms")
        .update({
          last_message_at: new Date().toISOString(),
          last_message_preview: caption.slice(0, 80),
        })
        .eq("id", selected.id);
      if (roomError) throw roomError;
      await loadThread(selected);
      scrollBottom();
    } catch (error) {
      console.error("Could not send support attachment:", error?.message || error);
    } finally {
      setUploading(false);
    }
  };

  const onPickFile = (event) => {
    const file = event.target.files?.[0];
    if (file) uploadAndSend(file, "file");
    event.target.value = "";
  };

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        const ext = (recorder.mimeType || "audio/webm").includes("mp4") ? "m4a" : "webm";
        const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: blob.type });
        await uploadAndSend(file, "audio");
      };
      recorder.start();
      mediaRef.current = recorder;
      setRecording(true);
      setRecSeconds(0);
      timerRef.current = setInterval(() => setRecSeconds((seconds) => seconds + 1), 1000);
    } catch (error) {
      console.error("Could not start voice recording:", error?.message || error);
      setRecording(false);
    }
  };

  const stopRecording = () => {
    if (mediaRef.current && mediaRef.current.state !== "inactive") mediaRef.current.stop();
    setRecording(false);
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  return (
    <div className="grid grid-cols-1 grid-rows-[160px_60vh_200px] gap-4 md:h-[70vh] md:grid-cols-[260px_1fr_240px] md:grid-rows-1">
      <div className="scrollbar-thin overflow-y-auto rounded-2xl border border-white/10 bg-white/5 p-2">
        {rooms.length === 0 && <p className="p-4 text-sm text-white/40">{t("admin.noRooms")}</p>}
        {rooms.map((room) => (
          <button key={room.id} onClick={() => setSelected(room)} className={`mb-1 flex w-full flex-col rounded-xl px-3 py-2.5 text-start transition ${selected?.id === room.id ? "bg-blue-500/15" : "hover:bg-white/10"}`}>
            <span className="flex items-center justify-between">
              <span className="truncate text-sm font-medium text-white">{room.customer_name}</span>
              {room.is_unread_by_admin && <span className="ms-2 h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-400" />}
            </span>
            <span className="truncate text-xs text-white/40">{room.last_message_preview || "—"}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/5">
        <div className="border-b border-white/10 px-4 py-3">
          <p className="font-heading text-sm font-bold text-white">{selected?.customer_name || "—"}</p>
        </div>
        <div ref={scrollRef} className="scrollbar-thin flex-1 space-y-2 overflow-y-auto p-4">
          {!selected && <p className="text-center text-sm text-white/40">{t("adm.sh.select")}</p>}
          {messages.map((message) => (
            <div key={message.id} className={`flex ${message.sender_role === "Staff" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[75%] rounded-2xl px-3 py-2 text-sm ${message.sender_role === "Staff" ? "rounded-ee-sm bg-emerald-500 text-black" : "rounded-es-sm bg-white/10 text-white"}`}>
                <AttachmentContent message={message} url={message.file_url} />
              </div>
            </div>
          ))}
        </div>
        {selected && (
          <div className="flex items-center gap-2 border-t border-white/10 p-3">
            <input type="file" ref={fileInputRef} onChange={onPickFile} className="hidden" />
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
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => event.key === "Enter" && send()}
                  placeholder={t("admin.replyPh")}
                  className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white placeholder-white/30 outline-none focus:border-blue-500"
                />
                <button onClick={startRecording} disabled={uploading} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white/60 transition hover:bg-white/10 hover:text-white disabled:opacity-40" aria-label="Record voice message">
                  <Mic className="h-5 w-5" />
                </button>
              </>
            )}

            {!recording && (
              <button onClick={send} disabled={uploading} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-500 text-white transition hover:bg-blue-400 disabled:opacity-40">
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="scrollbar-thin overflow-y-auto rounded-2xl border border-white/10 bg-white/5 p-4">
        <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-white/40">{t("admin.context")}</h4>
        {!selected && <p className="text-sm text-white/30">—</p>}
        {selected && bookings.length === 0 && <p className="text-sm text-white/40">{t("admin.noBookings")}</p>}
        {bookings.map((booking) => (
          <div key={booking.id} className="mb-2 rounded-xl border border-white/10 bg-black/30 p-3">
            <p className="text-sm font-medium text-white">{booking.station_id}</p>
            <p className="text-xs text-white/50">{booking.booking_date} · {booking.start_time}</p>
            <p className="text-xs text-blue-300">{booking.mode} × {booking.quantity} — {booking.total_due} DA</p>
          </div>
        ))}
      </div>
    </div>
  );
}

[executed on device: DESKTOP-2IMVUMP (ec24f41d-66ad-44ca-9268-9d61aa137e35)]