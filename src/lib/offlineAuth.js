import Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import { argon2id, argon2Verify } from "hash-wasm";
import { supabase } from "@/lib/supabaseClient";

const DB_NAME = "nexus-offline-auth";
const STORE_NAME = "offline_accounts";
const ED25519_PUBLIC_KEY =
  "97ae57bc890f4f18a5f75e81152fb132214210402dcc72192d4d8769629c3a2c";

let dbPromise;
let browserDbPromise;

function isTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function decodePayloadBytes(payload) {
  return decodeBase64Url(payload);
}

function decodePayload(payload) {
  return JSON.parse(new TextDecoder().decode(decodePayloadBytes(payload)));
}

function validateClaims(claims) {
  const now = Math.floor(Date.now() / 1000);
  if (
    claims?.version !== 1 ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.email !== "string" ||
    !claims.email ||
    !["admin", "staff"].includes(claims.role) ||
    typeof claims.password_hash !== "string" ||
    !claims.password_hash.startsWith("$argon2id$") ||
    !Number.isFinite(claims.iat) ||
    claims.iat > now ||
    !Number.isFinite(claims.exp) ||
    (claims.exp !== 0 && (claims.exp <= now || claims.exp <= claims.iat))
  ) {
    throw new Error("Offline credential is invalid or has expired.");
  }
  return claims;
}

async function getDB() {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:lounge-local.db");
  }
  return dbPromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

async function getBrowserDB() {
  if (!globalThis.indexedDB) {
    throw new Error("This browser does not support secure offline account storage.");
  }
  if (!browserDbPromise) {
    browserDbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "email" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open offline account storage."));
      request.onblocked = () => reject(new Error("Offline account storage is blocked by another browser tab."));
    });
  }
  return browserDbPromise;
}

async function saveBrowserCredential(signed, claims) {
  const db = await getBrowserDB();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).put({
      email: claims.email.trim().toLowerCase(),
      user_id: claims.sub,
      role: claims.role,
      payload: signed.payload,
      signature: signed.signature,
      saved_at: new Date().toISOString(),
    });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not save offline account."));
    transaction.onabort = () => reject(transaction.error || new Error("Saving offline account was cancelled."));
  });
}

export async function saveOfflineCredential(signed) {
  if (!signed?.payload || !signed?.signature) {
    throw new Error("Invalid signed credential");
  }
  const claims = validateClaims(decodePayload(signed.payload));

  if (!isTauri()) {
    await saveBrowserCredential(signed, claims);
    return;
  }

  const db = await getDB();
  const now = new Date().toISOString();
  await db.execute(
    `INSERT OR REPLACE INTO offline_accounts
      (user_id, email, role, password_hash, provisioned_at,
       last_verified_at, enabled, credential_payload, credential_signature)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [claims.sub, claims.email, claims.role, claims.password_hash, now, now, signed.payload, signed.signature]
  );
}

export async function getOfflineCredential(email) {
  const normalizedEmail = email.trim().toLowerCase();
  if (!isTauri()) {
    const db = await getBrowserDB();
    const transaction = db.transaction(STORE_NAME, "readonly");
    const record = await requestResult(transaction.objectStore(STORE_NAME).get(normalizedEmail));
    return record ? { payload: record.payload, signature: record.signature } : null;
  }

  const db = await getDB();
  const rows = await db.select(
    `SELECT credential_payload, credential_signature
     FROM offline_accounts
     WHERE email = ? AND enabled = 1`,
    [normalizedEmail]
  );
  if (!rows.length) return null;
  return { payload: rows[0].credential_payload, signature: rows[0].credential_signature };
}

async function createBrowserPasswordHash(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  // Match argon2 0.5.3's Argon2::default() parameters exactly.
  return argon2id({
    password,
    salt,
    parallelism: 1,
    iterations: 2,
    memorySize: 19 * 1024,
    hashLength: 32,
    outputType: "encoded",
  });
}

async function verifyBrowserOfflineLogin(signed, password) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure browser cryptography is unavailable. Open NEXUS over HTTPS or a supported Tauri build.");
  }
  let claims;
  try {
    claims = validateClaims(decodePayload(signed.payload));
    const publicKeyBytes = Uint8Array.from(
      ED25519_PUBLIC_KEY.match(/.{2}/g),
      (byte) => parseInt(byte, 16)
    );
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const validSignature = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      decodeBase64Url(signed.signature),
      decodePayloadBytes(signed.payload)
    );
    if (!validSignature) throw new Error("The offline credential signature is invalid.");
  } catch (error) {
    if (error?.message?.includes("signature")) throw error;
    throw new Error("Could not validate the offline credential: " + (error?.message || "invalid credential"));
  }

  const passwordMatches = await argon2Verify({
    password,
    hash: claims.password_hash,
  });
  if (!passwordMatches) throw new Error("Incorrect email or password.");
  return { user_id: claims.sub, email: claims.email, role: claims.role };
}

export async function verifyOfflineLogin(signed, password) {
  if (!signed?.payload || !signed?.signature) {
    throw new Error("Invalid signed credential");
  }
  if (isTauri()) {
    return invoke("verify_offline_login", { signed, password });
  }
  return verifyBrowserOfflineLogin(signed, password);
}

export async function provisionCurrentAccountForOffline(password) {
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();

  if (sessionError) throw sessionError;
  if (!session) throw new Error("You must be online and logged in.");

  const passwordHash = isTauri()
    ? await invoke("create_password_hash", { password })
    : await createBrowserPasswordHash(password);

  const { data, error } = await supabase.functions.invoke("offline-provision", {
    body: { password_hash: passwordHash },
  });

  if (error) throw error;
  if (!data?.payload || !data?.signature) {
    throw new Error("Invalid credential returned by Supabase.");
  }

  await saveOfflineCredential(data);
  return true;
}
