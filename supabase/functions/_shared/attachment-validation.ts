export function hasValidAttachmentSignature(bytes: Uint8Array, mime: string | null | undefined): boolean {
  if (typeof mime !== "string") return false;
  const normalizedMime = mime.split(";")[0].trim().toLowerCase();
  const startsWith = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);

  switch (normalizedMime) {
    case "image/jpeg":
      return startsWith(0xff, 0xd8, 0xff);
    case "image/png":
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/webp":
      return bytes.length >= 12 &&
        startsWith(0x52, 0x49, 0x46, 0x46) &&
        bytes[8] === 0x57 && bytes[9] === 0x45 &&
        bytes[10] === 0x42 && bytes[11] === 0x50;
    case "application/pdf":
      return startsWith(0x25, 0x50, 0x44, 0x46, 0x2d);
    case "audio/webm":
      return bytes.length >= 4 &&
        startsWith(0x1a, 0x45, 0xdf, 0xa3) &&
        new TextDecoder().decode(bytes.subarray(0, 64)).includes("webm");
    case "audio/mp4":
    case "audio/m4a":
      return bytes.length >= 12 &&
        bytes[4] === 0x66 && bytes[5] === 0x74 &&
        bytes[6] === 0x79 && bytes[7] === 0x70;
    default:
      return false;
  }
}
