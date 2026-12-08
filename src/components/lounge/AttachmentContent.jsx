import React, { useEffect, useState } from "react";
import { Paperclip } from "lucide-react";
import { supabase } from "@/lib/supabaseClient";

export default function AttachmentContent({ message, url, roomId, guestToken }) {
  const [signedUrl, setSignedUrl] = useState("");

  useEffect(() => {
    let active = true;
    setSignedUrl("");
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
      if (error) {
        console.error("Unable to authorize chat attachment:", error);
        return;
      }
      setSignedUrl(data?.signed_url || "");
    });

    return () => { active = false; };
  }, [url, roomId, guestToken, message.message_type]);

  const type = message.message_type;
  if (type === "audio") {
    return signedUrl ? <audio controls src={signedUrl} className="h-8 w-44 sm:w-52" /> : <span className="text-xs italic opacity-60">🎤 Loading voice message…</span>;
  }
  if (type === "file") {
    if (!signedUrl) return <span className="text-xs italic opacity-60">📎 Loading attachment…</span>;
    if (message.file_mime?.startsWith("image/")) {
      return <img src={signedUrl} alt={message.file_name || "file"} className="max-h-40 max-w-full rounded-lg" />;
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
