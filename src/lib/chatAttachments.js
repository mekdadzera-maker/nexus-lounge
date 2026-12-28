import { supabase } from "@/lib/supabaseClient";

export async function hashChatToken(token) {
  if (!token || !globalThis.crypto?.subtle) {
    throw new Error("This browser cannot securely initialize chat access.");
  }

  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export function getChatAttachmentPath(value) {
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return value;

  try {
    const url = new URL(value);
    const marker = "/storage/v1/object/public/chat-attachments/";
    const signedMarker = "/storage/v1/object/sign/chat-attachments/";
    const index = url.pathname.indexOf(marker);
    const signedIndex = url.pathname.indexOf(signedMarker);
    const start = index >= 0 ? index + marker.length
      : signedIndex >= 0 ? signedIndex + signedMarker.length
      : -1;
    if (start < 0) return null;
    return decodeURIComponent(url.pathname.slice(start));
  } catch {
    return null;
  }
}

export async function signChatMessages(messages = []) {
  return Promise.all(messages.map(async (message) => {
    if (!message.file_url) return message;
    const path = getChatAttachmentPath(message.file_url);
    if (!path) return { ...message, file_url: null };

    const { data, error } = await supabase.storage
      .from("chat-attachments")
      .createSignedUrl(path, 3600);

    return { ...message, file_url: error ? null : data?.signedUrl || null };
  }));
}

export function safeChatFileExtension(fileName, fallback = "bin") {
  const extension = String(fileName || "").split(".").pop()?.toLowerCase() || fallback;
  return /^[a-z0-9]{1,10}$/.test(extension) ? extension : fallback;
}

[executed on device: DESKTOP-2IMVUMP (ec24f41d-66ad-44ca-9268-9d61aa137e35)]