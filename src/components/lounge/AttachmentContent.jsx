import React, { useEffect, useState } from "react";
import { Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";

export default function AttachmentContent({ message, url, roomId, guestToken }) {
  const [signedUrl, setSignedUrl] = useState("");
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let active = true;
    setSignedUrl("");
    setLoadError(false);
    if (!url || !roomId || !["file", "audio"].includes(message.message_type)) return () => { active = false; };

    supabase.functions.invoke("chat-attachments", {
      body: {
        action: "create-download",
        room_id: roomId,
        token: guestToken || undefined,
        path: url,
      },
    }).then(({ data, error }) => {
      if (!active) return;
      if (error || !data?.signed_url) {
        console.error("Unable to authorize chat attachment:", error || "Missing signed URL");
        setLoadError(true);
        return;
      }
      setSignedUrl(data.signed_url);
    }).catch((error) => {
      if (!active) return;
      console.error("Unable to load chat attachment:", error);
      setLoadError(true);
    });

    return () => { active = false; };
  }, [url, roomId, guestToken, message.message_type]);

  const type = message.message_type;
  if (type === "audio") {
    if (loadError) return <span role="alert" className="text-xs text-red-300">Voice message unavailable.</span>;
    return signedUrl ? <audio controls src={signedUrl} onError={() => setLoadError(true)} className="h-8 w-44 sm:w-52" /> : <span className="text-xs italic opacity-60">🎤 Loading voice message…</span>;
  }
  if (type === "file") {
    if (loadError) return <span role="alert" className="text-xs text-red-300">Attachment unavailable.</span>;
    if (!signedUrl) return <span className="text-xs italic opacity-60">📎 Loading attachment…</span>;
    if (message.file_mime?.startsWith("image/")) {
      return <img src={signedUrl} onError={() => setLoadError(true)} alt={message.file_name || "file"} className="max-h-40 max-w-full rounded-lg" />;
    }
    return (
      <a href={signedUrl} download={message.file_name || true} target="_blank" rel="noreferrer" className="flex items-center gap-2 text-sm underline">
        <Paperclip className="h-4 w-4 shrink-0" />
        <span className="max-w-[160px] truncate">{message.file_name || "File"}</span>
      </a>
    );
  }
  return <span>{message.message_text}</span>;
}
