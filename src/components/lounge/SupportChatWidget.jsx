import React, { useState, useEffect, useRef } from "react";
import { MessageCircle, X, Send, Loader2, Mic, Square, Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import AttachmentContent from "@/components/lounge/AttachmentContent";
import { hashChatToken, safeChatFileExtension, signChatMessages } from "@/lib/chatAttachments";

const STORAGE_KEY = "nexus_chat_room";
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export default function SupportChatWidget() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [started, setStarted] = useState(false);
  const [roomId, setRoomId] = useState(null);
  const [accessToken, setAccessToken] = useState(null);
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const scrollRef = useRef(null);
  const fileInputRef = useRef(null);
  const mediaRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const loadRef = useRef(null);
  const sigRef = useRef("");

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved?.id && saved?.name && saved?.token) {
        setRoomId(saved.id);
        setName(saved.name);
        setAccessToken(saved.token);
        setStarted(true);
      } else if (saved) {
        // Old room IDs alone are not proof of ownership.
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      localStorage.removeItem(STORAGE_KEY);
    }
  }, []);

  useEffect(() => {
    if (!roomId || !accessToken || !open) return;
    let cancelled = false;

    const loadMessages = async () => {
      const { data, error } = await supabase.rpc("chat_get_messages", {
        p_room: roomId,
        p_token: accessToken,
      });
      if (cancelled) return;
      if (error) {
        console.error("Could not load support messages:", error.message);
        return;
      }

      const sig = data?.length + ":" + (data?.[data.length - 1]?.id || "");
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        const signed = await signChatMessages(data || []);
        if (!cancelled) {
          setMessages(signed);
          scrollBottom();
        }
      }
    };

    loadRef.current = loadMessages;
    loadMessages();
    const interval = setInterval(loadMessages, 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [roomId, accessToken, open]);

  useEffect(() => () => stopRecording(), []);

  const scrollBottom = () => setTimeout(
    () => scrollRef.current?.scrollTo({ top: 99999, behavior: "smooth" }),
    60
  );

  const startChat = async () => {
    if (!name.trim()) return;
    const { data, error } = await supabase.rpc("chat_start", {
      p_name: name.trim(),
    });
    if (error || !data?.room_id || !data?.access_token) {
      console.error("Could not start support chat:", error?.message || "Invalid response");
      return;
    }

    const saved = { id: data.room_id, name: name.trim(), token: data.access_token };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    setRoomId(saved.id);
    setAccessToken(saved.token);
    setStarted(true);
  };

  const send = async () => {
    if (!text.trim() || !roomId || !accessToken) return;
    const content = text.trim();
    setText("");
    const { error } = await supabase.rpc("chat_send", {
      p_room: roomId,
      p_token: accessToken,
      p_text: content,
      p_type: "text",
      p_file_path: null,
      p_file_name: null,
      p_file_mime: null,
    });
    if (error) {
      console.error("Could not send support message:", error.message);
      setText(content);
      return;
    }
    sigRef.current = "";
    loadRef.current?.();
  };

  const uploadAndSend = async (file, kind) => {
    if (!file || !roomId || !accessToken) return;
    if (file.size > 10 * 1024 * 1024) {
      console.error("Chat attachments must be 10 MB or smaller.");
      return;
    }

    setUploading(true);
    try {
      const tokenHash = await hashChatToken(accessToken);
      const ext = safeChatFileExtension(file.name, kind === "audio" ? "webm" : "bin");
      const path = `${roomId}/${tokenHash}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from("chat-attachments")
        .upload(path, file, { contentType: file.type || "application/octet-stream" });
      if (upErr) throw upErr;

      const caption = kind === "audio" ? "🎤 Voice message" : `📎 ${file.name}`;
      const { error: sendErr } = await supabase.rpc("chat_send", {
        p_room: roomId,
        p_token: accessToken,
        p_text: caption,
        p_type: kind,
        p_file_path: path,
        p_file_name: file.name,
        p_file_mime: file.type || "application/octet-stream",
      });
      if (sendErr) throw sendErr;
      sigRef.current = "";
      loadRef.current?.();
    } catch (error) {
      console.error("Could not upload support attachment:", error?.message || error);
    } finally {
      setUploading(false);
    }
  };

  const onPickFile = (e) => {
    const file = e.target.files?.[0];
    if (file) uploadAndSend(file, "file");
    e.target.value = "";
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
    <div className="fixed bottom-4 right-4 z-50">
      {open ? (
        <div className="flex h-[460px] w-[340px] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#101012] shadow-2xl">
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
            <p className="text-sm font-bold text-white">Chat with us</p>
            <button onClick={() => setOpen(false)} className="text-white/40 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>

          {!started ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
              <p className="text-center text-sm text-white/50">Enter your name to start chatting with the counter staff.</p>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && startChat()}
                placeholder="Your name"
                className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white placeholder-white/30 outline-none focus:border-blue-500"
              />
              <button onClick={startChat} disabled={!name.trim()} className="w-full rounded-xl bg-white py-2.5 text-sm font-semibold text-[#08080a] disabled:opacity-50">
                Start Chat
              </button>
            </div>
          ) : (
            <>
              <div ref={scrollRef} className="scrollbar-thin flex-1 space-y-2 overflow-y-auto p-4">
                {messages.length === 0 && <p className="text-center text-xs text-white/30">Say hello to start the conversation.</p>}
                {messages.map((message) => (
                  <div key={message.id} className={`flex ${message.sender_role === "Customer" ? "justify-end" : "justify-start"}`}>
                    <div className={`max-w-[78%] rounded-2xl px-3 py-2 text-sm ${message.sender_role === "Customer" ? "rounded-br-sm bg-blue-500 text-white" : "rounded-bl-sm bg-white/10 text-white"}`}>
                      <AttachmentContent message={message} url={message.file_url} />
                    </div>
                  </div>
                ))}
              </div>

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
                    <button onClick={stopRecording} className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg bg-red-500 text-white transition hover:bg-red-400" aria-label="Stop recording">
                      <Square className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <>
                    <input
                      value={text}
                      onChange={(event) => setText(event.target.value)}
                      onKeyDown={(event) => event.key === "Enter" && send()}
                      placeholder="Type a message..."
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
            </>
          )}
        </div>
      ) : (
        <button onClick={() => setOpen(true)} className="flex h-14 w-14 items-center justify-center rounded-full bg-blue-500 text-white shadow-2xl transition hover:bg-blue-400 hover:scale-105">
          <MessageCircle className="h-6 w-6" />
        </button>
      )}
    </div>
  );
}

[executed on device: DESKTOP-2IMVUMP (ec24f41d-66ad-44ca-9268-9d61aa137e35)]