import React, { useState, useEffect, useRef } from "react";

let turnstileScriptPromise = null;
import { MessageCircle, X, Send, Loader2, Mic, Square, Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import AttachmentContent from "@/components/lounge/AttachmentContent";

const fmtTime = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export default function SupportChatWidget() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [started, setStarted] = useState(false);
  const [roomId, setRoomId] = useState(null);
  const [sessionToken, setSessionToken] = useState(null);
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [turnstileToken, setTurnstileToken] = useState("");
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const scrollRef = useRef(null);
  const fileInputRef = useRef(null);
  const mediaRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const loadRef = useRef(null);
  const pollInFlightRef = useRef(false);
  const sigRef = useRef("");
  const turnstileRef = useRef(null);
  const turnstileWidgetRef = useRef(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("nexus_chat_room");
      if (!saved) return;
      try {
        const parsed = JSON.parse(saved);
        if (parsed.id && parsed.token && parsed.name) {
          setRoomId(parsed.id);
          setSessionToken(parsed.token);
          setName(parsed.name);
          setStarted(true);
        } else {
          // Old room-only sessions are no longer authorized; start a fresh guest session.
          localStorage.removeItem("nexus_chat_room");
        }
      } catch {
        localStorage.removeItem("nexus_chat_room");
      }
    } catch (storageError) {
      console.warn("Unable to read guest chat session from browser storage:", storageError);
      setNotice("Browser storage is unavailable. You can still start a chat, but it may not be remembered after closing your browser.");
    }
  }, []);

  useEffect(() => {
    if (!open || started) return;
    const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY;
    if (!siteKey) {
      setNotice("Chat verification isn't configured yet. Please contact support.");
      return;
    }

    let cancelled = false;
    const renderWidget = () => {
      if (cancelled || !turnstileRef.current || !window.turnstile) return;
      if (turnstileWidgetRef.current !== null) {
        window.turnstile.remove(turnstileWidgetRef.current);
        turnstileWidgetRef.current = null;
      }
      turnstileWidgetRef.current = window.turnstile.render(turnstileRef.current, {
        sitekey: siteKey,
        action: "guest_chat_start",
        callback: (token) => {
          setTurnstileToken(token);
          setNotice("");
        },
        "expired-callback": () => setTurnstileToken(""),
        "error-callback": () => {
          setTurnstileToken("");
          setNotice("Verification failed to load. Please retry.");
        },
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      if (!turnstileScriptPromise) {
        turnstileScriptPromise = new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
          script.async = true;
          script.defer = true;
          script.onload = resolve;
          script.onerror = reject;
          document.head.appendChild(script);
        }).catch((error) => {
          turnstileScriptPromise = null;
          throw error;
        });
      }
      turnstileScriptPromise.then(renderWidget).catch(() => {
        if (!cancelled) setNotice("Couldn't load the verification challenge. Check your connection.");
      });
    }

    return () => {
      cancelled = true;
      if (turnstileWidgetRef.current !== null && window.turnstile) {
        window.turnstile.remove(turnstileWidgetRef.current);
        turnstileWidgetRef.current = null;
      }
      setTurnstileToken("");
    };
  }, [open, started]);

  useEffect(() => {
    if (!roomId || !sessionToken || !open) return;
    let cancelled = false;
    const loadMessages = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const { data, error } = await supabase.functions.invoke("chat-read", {
          body: { room_id: roomId, token: sessionToken },
        });
        if (cancelled) return;
        const loadedMessages = data?.messages;
        if (error || !Array.isArray(loadedMessages)) {
          const status = error?.context?.status;
          if (status === 401) {
            try {
              localStorage.removeItem("nexus_chat_room");
            } catch (storageError) {
              console.warn("Unable to clear expired guest chat session:", storageError);
            }
            setRoomId(null);
            setSessionToken(null);
            setStarted(false);
            setMessages([]);
            sigRef.current = "";
            setNotice("Your chat session has expired. Please start a new chat.");
            return;
          }
          console.error("Unable to load guest chat messages:", error || "Invalid response");
          if (status === 429) {
            setNotice("You're checking messages too quickly. Please wait a moment.");
          } else if (status === 503) {
            setNotice("Chat is temporarily unavailable. Please try again shortly.");
          } else {
            setNotice("Couldn't load messages. Check your connection and try again.");
          }
          return;
        }
        setNotice("");
        const sig = loadedMessages.length + ":" + (loadedMessages[loadedMessages.length - 1]?.id || "");
        if (sig !== sigRef.current) {
          sigRef.current = sig;
          setMessages(loadedMessages);
          scrollBottom();
        }
      } catch (error) {
        if (!cancelled) {
          console.error("Guest chat message polling failed:", error);
          setNotice("Couldn't load messages. Check your connection and try again.");
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };
    loadRef.current = loadMessages;
    loadMessages();
    const id = setInterval(loadMessages, 5000);
    return () => { cancelled = true; clearInterval(id); };
  }, [roomId, sessionToken, open]);

  useEffect(() => () => stopRecording(), []);

  const scrollBottom = () => setTimeout(() => scrollRef.current?.scrollTo({ top: 99999, behavior: "smooth" }), 60);

  const startChat = async () => {
    if (!name.trim() || !turnstileToken || starting) return;
    setStarting(true);
    setNotice("");
    try {
      const { data, error } = await supabase.functions.invoke("chat-start", {
        body: { name: name.trim(), turnstile_token: turnstileToken },
      });
      if (error) throw error;
      if (!data?.room_id || !data?.token) throw new Error("The server returned an invalid chat session.");
      setRoomId(data.room_id);
      setSessionToken(data.token);
      setMessages([]);
      sigRef.current = "";
      setStarted(true);
      try {
        localStorage.setItem("nexus_chat_room", JSON.stringify({
          id: data.room_id,
          token: data.token,
          name: name.trim(),
        }));
      } catch (storageError) {
        console.warn("Unable to persist guest chat session in this browser:", storageError);
        setNotice("Chat started, but this browser could not save the session. Keep this browser session open.");
      }
    } catch (error) {
      setTurnstileToken("");
      if (turnstileWidgetRef.current !== null && window.turnstile) {
        window.turnstile.reset(turnstileWidgetRef.current);
      }
      const status = error?.context?.status;
      if (status === 429) {
        setNotice("Too many chat attempts. Please wait a little before trying again.");
      } else if (status === 503) {
        setNotice("Guest chat is temporarily unavailable. Please try again shortly.");
      } else {
        setNotice(error?.message || "Couldn't start the chat. Please try again.");
      }
    } finally {
      setStarting(false);
    }
  };

  const send = async () => {
    if (!text.trim() || !roomId || !sessionToken || sending || uploading) return;
    const content = text.trim();
    setSending(true);
    setNotice("");
    try {
      const { error } = await supabase.functions.invoke("chat-message", {
        body: { room_id: roomId, token: sessionToken, text: content },
      });
      if (error) throw error;
      setText("");
      loadRef.current?.();
    } catch (error) {
      const status = error?.context?.status;
      if (status === 429) {
        setNotice("You're sending messages too quickly. Please wait a moment and try again.");
      } else if (status === 503) {
        setNotice("Messaging is temporarily unavailable. Please try again shortly.");
      } else {
        setNotice(error?.message || "Message wasn't sent. Please try again.");
      }
    } finally {
      setSending(false);
    }
  };

  const uploadAndSend = async (file, kind) => {
    if (!file || !roomId || !sessionToken) return;
    setUploading(true);
    setNotice("");
    let uploadedPath = "";
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Attachment exceeds 10 MB.");
      const mimeType = (file.type || "").split(";")[0].trim().toLowerCase();
      const { data: signed, error: signError } = await supabase.functions.invoke("chat-attachments", {
        body: {
          action: "create-upload",
          room_id: roomId,
          token: sessionToken,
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
      const { error: sendErr } = await supabase.functions.invoke("chat-message", {
        body: {
          room_id: roomId,
          token: sessionToken,
          text: caption,
          type: kind,
          file_url: signed.path,
          file_name: file.name,
          file_mime: mimeType,
        },
      });
      if (sendErr) throw sendErr;
      loadRef.current?.();
    } catch (error) {
      if (uploadedPath) {
        const { error: cleanupError } = await supabase.functions.invoke("chat-attachments", {
          body: { action: "cleanup-upload", room_id: roomId, token: sessionToken, path: uploadedPath },
        });
        if (cleanupError) console.error("Unable to clean up orphaned guest attachment:", cleanupError);
      }
      const status = error?.context?.status;
      if (status === 429) {
        setNotice("You're sending messages too quickly. Please wait a moment and try again.");
      } else if (status === 503) {
        setNotice("Messaging is temporarily unavailable. Please try again shortly.");
      } else {
        setNotice(error?.message || "Attachment couldn't be sent. Please try again.");
      }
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
    <div className="fixed bottom-4 right-4 z-50">
      {open ? (
        <div className="flex h-[460px] w-[340px] max-w-[calc(100vw-2.5rem)] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#101012] shadow-2xl">
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
            <p className="text-sm font-bold text-white">Chat with us</p>
            <button onClick={() => setOpen(false)} className="text-white/40 hover:text-white"><X className="h-4 w-4" /></button>
          </div>

          {!started ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
              <p className="text-center text-sm text-white/50">Enter your name to start chatting with the counter staff.</p>
              {notice && <p role="alert" className="w-full rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-200">{notice}</p>}
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && startChat()}
                placeholder="Your name"
                className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white placeholder-white/30 outline-none focus:border-blue-500"
              />
              <div ref={turnstileRef} className="min-h-[65px]" />
              <button onClick={startChat} disabled={!name.trim() || !turnstileToken || starting} className="w-full rounded-xl bg-white py-2.5 text-sm font-semibold text-[#08080a] disabled:opacity-50">
                {starting ? "Starting…" : "Start Chat"}
              </button>
            </div>
          ) : (
            <>
              {notice && <p role="alert" className="mx-3 mt-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-200">{notice}</p>}
              <div ref={scrollRef} className="scrollbar-thin flex-1 space-y-2 overflow-y-auto p-4">
                {messages.length === 0 && <p className="text-center text-xs text-white/30">Say hello to start the conversation.</p>}
                {messages.map((m) => (
                  <div key={m.id} className={`flex ${m.sender_role === "Customer" ? "justify-end" : "justify-start"}`}>
                    <div className={`max-w-[78%] rounded-2xl px-3 py-2 text-sm ${m.sender_role === "Customer" ? "rounded-br-sm bg-blue-500 text-white" : "rounded-bl-sm bg-white/10 text-white"}`}>
                      <AttachmentContent message={m} url={m.file_url} roomId={roomId} guestToken={sessionToken} />
                    </div>
                  </div>
                ))}
              </div>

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
                    <button onClick={stopRecording} className="ml-auto flex h-8 w-8 items-center justify-center rounded-lg bg-red-500 text-white transition hover:bg-red-400" aria-label="Stop recording">
                      <Square className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <>
                    <input
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && send()}
                      placeholder="Type a message..."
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
