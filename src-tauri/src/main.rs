#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri_plugin_sql::{Migration, MigrationKind};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::Deserialize;
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use rand_core::OsRng;

const OFFLINE_PUBLIC_KEY_HEX: &str =
    "97ae57bc890f4f18a5f75e81152fb132214210402dcc72192d4d8769629c3a2c";

#[derive(Deserialize)]
struct OfflineCredential {
    version: u32,
    sub: String,
    email: String,
    role: String,
    password_hash: String,
    iat: u64,
    exp: u64,
}

#[derive(Deserialize)]
struct SignedOfflineCredential {
    payload: String,
    signature: String,
}

fn verify_offline_credential(
    signed: SignedOfflineCredential,
) -> Result<OfflineCredential, String> {
    let key_bytes = hex::decode(OFFLINE_PUBLIC_KEY_HEX)
        .map_err(|_| "Invalid public key".to_string())?;

    let key_array: [u8; 32] = key_bytes
        .try_into()
        .map_err(|_| "Invalid public key length".to_string())?;

    let public_key = VerifyingKey::from_bytes(&key_array)
        .map_err(|_| "Invalid public key".to_string())?;

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(&signed.payload)
        .map_err(|_| "Invalid credential payload".to_string())?;

    let signature_bytes = URL_SAFE_NO_PAD
        .decode(&signed.signature)
        .map_err(|_| "Invalid credential signature".to_string())?;

    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| "Invalid signature length".to_string())?;

    public_key
        .verify(&payload_bytes, &signature)
        .map_err(|_| "Credential signature verification failed".to_string())?;

    let credential: OfflineCredential = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "Invalid credential data".to_string())?;

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "System clock error".to_string())?
        .as_secs();

    if credential.version != 1
        || credential.sub.is_empty()
        || credential.email.is_empty()
        || !matches!(credential.role.as_str(), "admin" | "staff")
        || !credential.password_hash.starts_with("$argon2id$")
        || credential.iat > now
        || (credential.exp != 0 && credential.exp <= now)
        || (credential.exp != 0 && credential.exp <= credential.iat)
    {
        return Err("Credential is invalid or expired".to_string());
    }

    Ok(credential)
}

#[derive(serde::Serialize)]
struct OfflineIdentity {
    user_id: String,
    email: String,
    role: String,
}

#[tauri::command]
fn create_password_hash(password: String) -> Result<String, String> {
    if password.len() < 8 || password.len() > 128 {
        return Err("Password must be between 8 and 128 bytes".into());
    }

    let salt = SaltString::generate(&mut OsRng);

    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|e| format!("Password hashing failed: {e}"))
}

#[tauri::command]
fn verify_offline_login(
    signed: SignedOfflineCredential,
    password: String,
) -> Result<OfflineIdentity, String> {
    let credential = verify_offline_credential(signed)?;

    let parsed_hash = PasswordHash::new(&credential.password_hash)
        .map_err(|_| "Invalid stored password hash".to_string())?;

    Argon2::default()
        .verify_password(password.as_bytes(), &parsed_hash)
        .map_err(|_| "Incorrect password".to_string())?;

    Ok(OfflineIdentity {
        user_id: credential.sub,
        email: credential.email,
        role: credential.role,
    })
}

fn main() {
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--disable-gpu");

    // Catch any panic so it never silently shows a blank window
    std::panic::set_hook(Box::new(|info| {
        eprintln!("App panic: {:?}", info);
    }));

    let migrations = vec![Migration {
        version: 1,
        description: "create local cache tables",
        sql: "
            CREATE TABLE IF NOT EXISTS stations (
                id TEXT PRIMARY KEY, name TEXT, category TEXT, level TEXT,
                description TEXT, status TEXT, dirty INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS pricing_tiers (
                id TEXT PRIMARY KEY, station_category TEXT, label TEXT,
                price REAL, duration_minutes INTEGER
            );
            CREATE TABLE IF NOT EXISTS bookings (
                id TEXT PRIMARY KEY, station_id TEXT, user_id TEXT, full_name TEXT,
                contact_method TEXT, contact_value TEXT, booking_date TEXT,
                start_time TEXT, end_time TEXT, mode TEXT, quantity INTEGER,
                total_due REAL, status TEXT, reservation_code TEXT,
                created_at TEXT, dirty INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS sync_meta (
                key TEXT PRIMARY KEY, value TEXT
            );
        ",
        kind: MigrationKind::Up,
    },
    Migration {
            version: 2,
            description: "create offline authentication accounts",
            sql: "
                CREATE TABLE IF NOT EXISTS offline_accounts (
                user_id TEXT PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
                password_hash TEXT NOT NULL,
                provisioned_at TEXT NOT NULL,
                last_verified_at TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1
                );
            ",
            kind: MigrationKind::Up,
        },
    Migration {
    version: 3,
    description: "store signed offline credentials",
    sql: "
        ALTER TABLE offline_accounts
        ADD COLUMN credential_payload TEXT;

        ALTER TABLE offline_accounts
        ADD COLUMN credential_signature TEXT;
    ",
    kind: MigrationKind::Up,
    },
    Migration {
        version: 4,
        description: "prepare offline admin data sync",
        sql: "
            ALTER TABLE stations ADD COLUMN pos_x REAL;
            ALTER TABLE stations ADD COLUMN pos_y REAL;

            ALTER TABLE pricing_tiers
            ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0;

            CREATE TABLE IF NOT EXISTS sync_queue (
                id TEXT PRIMARY KEY,
                entity TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                operation TEXT NOT NULL,
                payload TEXT,
                created_at TEXT NOT NULL
            );
        ",
        kind: MigrationKind::Up,
    },
    Migration {
        version: 5,
        description: "cache venue settings for offline use",
        sql: "
            CREATE TABLE IF NOT EXISTS venue_settings (
                id INTEGER PRIMARY KEY,
                name TEXT,
                address TEXT,
                hours TEXT,
                opening_time TEXT,
                closing_time TEXT,
                display_closing_string TEXT,
                current_rating REAL DEFAULT 0,
                alarm_sound_url TEXT,
                dirty INTEGER NOT NULL DEFAULT 0
            );
        ",
        kind: MigrationKind::Up,
    },
    Migration {
        version: 6,
        description: "add offline support chat storage",
        sql: "
            CREATE TABLE IF NOT EXISTS chat_rooms (
                id TEXT PRIMARY KEY,
                customer_name TEXT NOT NULL,
                last_message_at TEXT,
                last_message_preview TEXT,
                is_unread_by_admin INTEGER NOT NULL DEFAULT 0,
                dirty INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS support_messages (
                id TEXT PRIMARY KEY,
                chat_room_id TEXT NOT NULL,
                sender_role TEXT NOT NULL,
                message_text TEXT NOT NULL,
                message_type TEXT DEFAULT 'text',
                file_url TEXT,
                file_name TEXT,
                file_mime TEXT,
                created_at TEXT NOT NULL,
                dirty INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (chat_room_id) REFERENCES chat_rooms(id)
            );
        ",
        kind: MigrationKind::Up,
    },
    Migration {
        version: 7,
        description: "add pricing tier start and end times",
        sql: "
            ALTER TABLE pricing_tiers ADD COLUMN start_time TEXT;
            ALTER TABLE pricing_tiers ADD COLUMN end_time TEXT;
        ",
        kind: MigrationKind::Up,
    },
 ];

    tauri::Builder::default()
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:lounge-local.db", migrations)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
    verify_offline_login,
    create_password_hash
])
        .run(tauri::generate_context!())
        .expect("error while running the app — check the log above");
}
