//! Шифрование медиафайлов Echo (Shield Media).
//!
//! v1 (legacy):
//!   Ключ = HKDF(E2EE seed, "echo/media"), AES-256-GCM, конверт { nonce, data }.
//!   Оставлен без изменений для чтения/миграции старых файлов.
//!
//! v2 (Shield Media v2):
//!   • Заголовок файла: magic `ECH2`, u16 длина JSON-заголовка, JSON-заголовок
//!     { magic, format, algorithm, keyId, mediaId, version, nonce, scope,
//!       targetId, mime }, затем ciphertext AES-256-GCM.
//!   • DEK — случайные 32 байта на версию файла (не зависит от E2EE-сида).
//!   • AAD = канонический JSON полей заголовка + path из метаданных БД.
//!   • DEK заворачивается под ключ сервиса (X25519 + XSalsa20-Poly1305,
//!     отдельная версия формата обёртки v=1) с `wrap_key_id`.
//!   • Для запроса ключа клиент создаёт одноразовую X25519-пару внутри Rust;
//!     Edge Function возвращает DEK, запечатанный под неё. Расшифровка файла
//!     также выполняется внутри Rust после сверки заголовка с метаданными БД.

use aes_gcm::aead::{Aead as AesAead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce as AesNonce};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use crypto_box::{PublicKey as BoxPublicKey, SalsaBox, SecretKey as BoxSecretKey};
#[cfg(test)]
use crypto_box::aead::{AeadCore as _, OsRng};
use hkdf::Hkdf;
use rand::{rngs::OsRng as SaltOsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;
use x25519_dalek::{PublicKey as XPublic, StaticSecret};
use zeroize::Zeroizing;

use crate::crypto::{KeyStore, KEY_SIZE};

/// Domain-separation info для HKDF v1: media-ключ отделён от db-cipher и сообщений.
const MEDIA_KEY_INFO: &[u8] = b"echo/media";
/// Размер nonce для AES-256-GCM.
const NONCE_SIZE: usize = 12;

// DTO v1
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaEnvelope {
    /// base64 nonce (12 байт).
    pub nonce: String,
    /// base64 ciphertext (+ 16-байтный GCM-тег).
    pub data: String,
}

/// Медиа-ключ v1 из загруженного E2EE-сида. Детерминированный (HKDF).
fn media_key(store: &KeyStore) -> Result<[u8; KEY_SIZE], String> {
    let mut seed = store.private_scalar()?;
    let hk = Hkdf::<Sha256>::new(None, &seed[..]);
    let mut okm = [0u8; KEY_SIZE];
    hk.expand(MEDIA_KEY_INFO, &mut okm)
        .map_err(|e| format!("[Media] HKDF expand: {e}"))?;
    seed.fill(0);
    Ok(okm)
}

/// v1: зашифровать байты медиа. `plaintext_b64` — base64 исходных байт.
#[tauri::command]
pub async fn media_encrypt(
    app: tauri::AppHandle,
    plaintext_b64: String,
) -> Result<MediaEnvelope, String> {
    let store = app.state::<KeyStore>();
    let key = media_key(&store)?;

    let plaintext = BASE64
        .decode(&plaintext_b64)
        .map_err(|e| format!("[Media] decode plaintext: {e}"))?;

    let mut nonce_bytes = [0u8; NONCE_SIZE];
    SaltOsRng.fill_bytes(&mut nonce_bytes);

    let cipher =
        Aes256Gcm::new_from_slice(&key[..]).map_err(|e| format!("[Media] AES init: {e}"))?;

    let ct = cipher
        .encrypt(AesNonce::from_slice(&nonce_bytes), &plaintext[..])
        .map_err(|e| format!("[Media] encrypt failed: {e}"))?;

    Ok(MediaEnvelope {
        nonce: BASE64.encode(nonce_bytes),
        data: BASE64.encode(&ct),
    })
}

/// v1: расшифровать байты медиа. `nonce`/`data` — из конверта `media_encrypt`.
#[tauri::command]
pub async fn media_decrypt(
    app: tauri::AppHandle,
    nonce: String,
    data: String,
) -> Result<String, String> {
    let store = app.state::<KeyStore>();
    let key = media_key(&store)?;

    let nonce_bytes = BASE64
        .decode(&nonce)
        .map_err(|e| format!("[Media] nonce decode: {e}"))?;
    if nonce_bytes.len() != NONCE_SIZE {
        return Err(format!(
            "[Media] nonce must be {} bytes, got {}",
            NONCE_SIZE,
            nonce_bytes.len(),
        ));
    }

    let ct = BASE64
        .decode(&data)
        .map_err(|e| format!("[Media] data decode: {e}"))?;

    let cipher =
        Aes256Gcm::new_from_slice(&key[..]).map_err(|e| format!("[Media] AES init: {e}"))?;

    let pt = cipher
        .decrypt(AesNonce::from_slice(&nonce_bytes), ct.as_ref())
        .map_err(|e| format!("[Media] decrypt failed (wrong key or tampered): {e}"))?;
    Ok(BASE64.encode(&pt))
}

/// Доступен ли медиа-ключ v1 (E2EE-сид загружен в KeyStore)?
#[tauri::command]
pub async fn media_key_status(app: tauri::AppHandle) -> Result<bool, String> {
    let store = app.state::<KeyStore>();
    Ok(store.has_key())
}

// ═══════════════════════════════════════════════════════════════════
// Shield Media v2
// ═══════════════════════════════════════════════════════════════════

/// Магические байты файла v2 в начале контейнера.
pub const MEDIA_FILE_MAGIC: &[u8; 4] = b"ECH2";
/// Magic внутри JSON-заголовка.
pub const MEDIA_HEADER_MAGIC: &str = "ECHO-MEDIA";
/// Текущая версия формата заголовка/файла.
pub const MEDIA_FORMAT_VERSION: u8 = 2;
/// Алгоритм шифрования файла.
pub const MEDIA_ALGORITHM: &str = "AES-256-GCM";
/// Версия формата обёртки DEK (X25519 + XSalsa20-Poly1305).
pub const DEK_WRAP_FORMAT_VERSION: u8 = 1;
/// Nonce SalsaBox (24 байта).
const BOX_NONCE_SIZE: usize = 24;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MediaHeaderV2 {
    pub magic: String,
    pub format: u8,
    pub algorithm: String,
    pub key_id: String,
    pub media_id: String,
    pub version: i64,
    /// base64 (12 байт) — также nonce AES-GCM.
    pub nonce: String,
    pub scope: String,
    pub target_id: String,
    pub mime: String,
}

/// Ожидаемые метаданные из БД (для сверки заголовка и AAD).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MediaMetaV2 {
    pub scope: String,
    pub target_id: String,
    pub media_id: String,
    pub key_id: String,
    pub version: i64,
    pub path: String,
    pub nonce: String,
    pub mime: String,
}

/// Канонические поля AAD: заголовок + path из БД.
#[derive(Debug, Serialize)]
struct MediaAadV2<'a> {
    magic: &'a str,
    format: u8,
    algorithm: &'a str,
    key_id: &'a str,
    media_id: &'a str,
    version: i64,
    nonce: &'a str,
    scope: &'a str,
    target_id: &'a str,
    mime: &'a str,
    path: &'a str,
}

/// Обёртка DEK под ключ сервиса (или ответ сервера клиенту).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WrappedDekV2 {
    /// Версия формата обёртки (независима от версии формата файла).
    pub v: u8,
    pub wrap_key_id: String,
    pub eph_pub: String,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaEncryptV2Result {
    /// Полный файл: ECH2 + u16 len + JSON header + ciphertext (base64).
    pub file_b64: String,
    pub header: MediaHeaderV2,
    pub wrapped_dek: String,
    pub wrap_key_id: String,
    pub nonce: String,
    pub algorithm: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaDecryptV2Result {
    pub plaintext_b64: String,
    pub mime: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaKeyRequest {
    pub request_id: String,
    pub public_key: String,
}

/// Одноразовые X25519-пары для запроса ключа. Живут только в памяти Rust.
struct PendingKeyRequest {
    secret: Zeroizing<[u8; KEY_SIZE]>,
    created: Instant,
}

const KEY_REQUEST_TTL: Duration = Duration::from_secs(120);
const KEY_REQUEST_MAX: usize = 32;

fn key_requests() -> &'static Mutex<HashMap<String, PendingKeyRequest>> {
    static REQUESTS: OnceLock<Mutex<HashMap<String, PendingKeyRequest>>> = OnceLock::new();
    REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn b64_32(value: &str, what: &str) -> Result<[u8; 32], String> {
    let bytes = BASE64
        .decode(value)
        .map_err(|e| format!("[MediaV2] {what} base64 decode: {e}"))?;
    if bytes.len() != 32 {
        return Err(format!(
            "[MediaV2] {what} must be 32 bytes, got {}",
            bytes.len()
        ));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn b64_nonce12(value: &str) -> Result<[u8; NONCE_SIZE], String> {
    let bytes = BASE64
        .decode(value)
        .map_err(|e| format!("[MediaV2] nonce base64 decode: {e}"))?;
    if bytes.len() != NONCE_SIZE {
        return Err(format!(
            "[MediaV2] nonce must be {NONCE_SIZE} bytes, got {}",
            bytes.len()
        ));
    }
    let mut out = [0u8; NONCE_SIZE];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn b64_nonce24(value: &str) -> Result<[u8; BOX_NONCE_SIZE], String> {
    let bytes = BASE64
        .decode(value)
        .map_err(|e| format!("[MediaV2] box nonce base64 decode: {e}"))?;
    if bytes.len() != BOX_NONCE_SIZE {
        return Err(format!(
            "[MediaV2] box nonce must be {BOX_NONCE_SIZE} bytes, got {}",
            bytes.len()
        ));
    }
    let mut out = [0u8; BOX_NONCE_SIZE];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn aad_bytes(header: &MediaHeaderV2, path: &str) -> Vec<u8> {
    let aad = MediaAadV2 {
        magic: &header.magic,
        format: header.format,
        algorithm: &header.algorithm,
        key_id: &header.key_id,
        media_id: &header.media_id,
        version: header.version,
        nonce: &header.nonce,
        scope: &header.scope,
        target_id: &header.target_id,
        mime: &header.mime,
        path,
    };
    let json = serde_json::to_vec(&aad).expect("canonical AAD serialization");
    let mut out = Vec::with_capacity(json.len() + 16);
    out.extend_from_slice(b"echo-media-v2\n");
    out.extend_from_slice(&json);
    out
}

/// Завернуть DEK под публичный ключ получателя (X25519 + XSalsa20-Poly1305).
pub fn wrap_dek_v2(
    dek: &[u8; KEY_SIZE],
    recipient_pub: &[u8; 32],
    wrap_key_id: &str,
) -> Result<String, String> {
    let mut rng = SaltOsRng;
    let eph_sk = BoxSecretKey::generate(&mut rng);
    let eph_bytes = eph_sk.to_bytes();
    let eph_x = StaticSecret::from(<[u8; 32]>::try_from(&eph_bytes[..]).unwrap());
    let eph_pub = XPublic::from(&eph_x);
    let salsa = SalsaBox::new(&BoxPublicKey::from(*recipient_pub), &eph_sk);
    let mut nonce_bytes = [0u8; BOX_NONCE_SIZE];
    rng.fill_bytes(&mut nonce_bytes);
    let nonce = crypto_box::aead::Nonce::<SalsaBox>::from_slice(&nonce_bytes);
    let ct = salsa
        .encrypt(nonce, &dek[..])
        .map_err(|e| format!("[MediaV2] wrap DEK encrypt: {e}"))?;
    let boxed = WrappedDekV2 {
        v: DEK_WRAP_FORMAT_VERSION,
        wrap_key_id: wrap_key_id.to_string(),
        eph_pub: BASE64.encode(eph_pub.as_bytes()),
        nonce: BASE64.encode(nonce_bytes),
        ciphertext: BASE64.encode(ct),
    };
    serde_json::to_string(&boxed).map_err(|e| format!("[MediaV2] wrap DEK serialize: {e}"))
}

fn open_wrapped_dek(
    wrapped: &WrappedDekV2,
    recipient_sk: &[u8; 32],
) -> Result<Zeroizing<[u8; KEY_SIZE]>, String> {
    if wrapped.v != DEK_WRAP_FORMAT_VERSION {
        return Err(format!(
            "[MediaV2] unsupported DEK wrap format version: {}",
            wrapped.v
        ));
    }
    let eph_pub = b64_32(&wrapped.eph_pub, "eph_pub")?;
    let nonce_bytes = b64_nonce24(&wrapped.nonce)?;
    let ct = BASE64
        .decode(&wrapped.ciphertext)
        .map_err(|e| format!("[MediaV2] wrapped ciphertext decode: {e}"))?;
    let opener = SalsaBox::new(
        &BoxPublicKey::from(eph_pub),
        &BoxSecretKey::from(*recipient_sk),
    );
    let nonce = crypto_box::aead::Nonce::<SalsaBox>::from_slice(&nonce_bytes);
    let pt = opener
        .decrypt(nonce, ct.as_slice())
        .map_err(|_| "[MediaV2] unwrap DEK failed (wrong key or tampered)".to_string())?;
    if pt.len() != KEY_SIZE {
        return Err(format!(
            "[MediaV2] unwrapped DEK must be {KEY_SIZE} bytes, got {}",
            pt.len()
        ));
    }
    let mut dek = Zeroizing::new([0u8; KEY_SIZE]);
    dek.copy_from_slice(&pt);
    Ok(dek)
}

/// Развернуть обёрнутый DEK сервисным приватным ключом (для ротации/тестов).
#[allow(dead_code)] // Admin key-rotation helper; exercised by the module tests.
pub fn unwrap_dek_v2(
    wrapped_json: &str,
    service_sk_b64: &str,
) -> Result<(Zeroizing<[u8; KEY_SIZE]>, WrappedDekV2), String> {
    let parsed: WrappedDekV2 = serde_json::from_str(wrapped_json)
        .map_err(|e| format!("[MediaV2] wrapped DEK parse: {e}"))?;
    let sk = b64_32(service_sk_b64, "service secret key")?;
    let dek = open_wrapped_dek(&parsed, &sk)?;
    Ok((dek, parsed))
}

/// Переупаковать DEK под новый ключ обёртки без перешифрования файла.
#[allow(dead_code)] // Admin key-rotation helper; exercised by the module tests.
pub fn rewrap_dek_v2(
    wrapped_json: &str,
    old_service_sk_b64: &str,
    new_wrap_pub_b64: &str,
    new_wrap_key_id: &str,
) -> Result<String, String> {
    let (dek, _old) = unwrap_dek_v2(wrapped_json, old_service_sk_b64)?;
    let new_pub = b64_32(new_wrap_pub_b64, "new wrap public key")?;
    wrap_dek_v2(&dek, &new_pub, new_wrap_key_id)
}

fn validate_header_shape(header: &MediaHeaderV2) -> Result<(), String> {
    if header.magic != MEDIA_HEADER_MAGIC {
        return Err(format!(
            "[MediaV2] header_mismatch: bad magic '{}'",
            header.magic
        ));
    }
    if header.format != MEDIA_FORMAT_VERSION {
        return Err(format!(
            "[MediaV2] header_mismatch: unsupported format {}",
            header.format
        ));
    }
    if header.algorithm != MEDIA_ALGORITHM {
        return Err(format!(
            "[MediaV2] header_mismatch: unsupported algorithm '{}'",
            header.algorithm
        ));
    }
    if header.key_id.trim().is_empty()
        || header.media_id.trim().is_empty()
        || header.target_id.trim().is_empty()
        || header.scope.trim().is_empty()
    {
        return Err("[MediaV2] header_mismatch: empty required header field".to_string());
    }
    b64_nonce12(&header.nonce)?;
    Ok(())
}

/// Сверить заголовок файла с ожидаемыми метаданными БД ДО расшифровки.
pub fn verify_header_matches(header: &MediaHeaderV2, expected: &MediaMetaV2) -> Result<(), String> {
    validate_header_shape(header)?;
    let mismatch = |field: &str| -> ErrString {
        Err(format!(
            "[MediaV2] header_mismatch: {field} differs from DB metadata"
        ))
    };
    type ErrString = Result<(), String>;
    if header.scope != expected.scope {
        return mismatch("scope");
    }
    if header.target_id != expected.target_id {
        return mismatch("target_id");
    }
    if header.media_id != expected.media_id {
        return mismatch("media_id");
    }
    if header.key_id != expected.key_id {
        return mismatch("key_id");
    }
    if header.version != expected.version {
        return mismatch("version");
    }
    if header.nonce != expected.nonce {
        return mismatch("nonce");
    }
    if header.mime != expected.mime {
        return mismatch("mime");
    }
    if expected.path.trim().is_empty() {
        return mismatch("path");
    }
    Ok(())
}

fn encode_file(header: &MediaHeaderV2, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    let header_json = serde_json::to_vec(header)
        .map_err(|e| format!("[MediaV2] header serialize: {e}"))?;
    if header_json.len() > u16::MAX as usize {
        return Err("[MediaV2] header too large".to_string());
    }
    let mut file = Vec::with_capacity(6 + header_json.len() + ciphertext.len());
    file.extend_from_slice(MEDIA_FILE_MAGIC);
    file.extend_from_slice(&(header_json.len() as u16).to_be_bytes());
    file.extend_from_slice(&header_json);
    file.extend_from_slice(ciphertext);
    Ok(file)
}

fn decode_file(file: &[u8]) -> Result<(MediaHeaderV2, Vec<u8>), String> {
    if file.len() < 6 {
        return Err("[MediaV2] corrupted: file too short for v2 header".to_string());
    }
    if &file[..4] != MEDIA_FILE_MAGIC {
        return Err("[MediaV2] corrupted: bad file magic (not Shield Media v2)".to_string());
    }
    let header_len = u16::from_be_bytes([file[4], file[5]]) as usize;
    if header_len == 0 || file.len() < 6 + header_len {
        return Err("[MediaV2] corrupted: invalid header length".to_string());
    }
    let header: MediaHeaderV2 = serde_json::from_slice(&file[6..6 + header_len])
        .map_err(|e| format!("[MediaV2] corrupted: header JSON parse failed: {e}"))?;
    validate_header_shape(&header)?;
    let ct = file[6 + header_len..].to_vec();
    if ct.is_empty() {
        return Err("[MediaV2] corrupted: empty ciphertext".to_string());
    }
    Ok((header, ct))
}

fn encrypt_v2_inner(
    plaintext: &[u8],
    scope: &str,
    target_id: &str,
    media_id: &str,
    key_id: &str,
    version: i64,
    path: &str,
    mime: &str,
    wrap_pub: &[u8; 32],
    wrap_key_id: &str,
) -> Result<(Vec<u8>, MediaHeaderV2, String, String), String> {
    if path.trim().is_empty() {
        return Err("[MediaV2] path must not be empty".to_string());
    }
    let mut dek = Zeroizing::new([0u8; KEY_SIZE]);
    let mut nonce_bytes = [0u8; NONCE_SIZE];
    let mut rng = SaltOsRng;
    rng.fill_bytes(&mut dek[..]);
    rng.fill_bytes(&mut nonce_bytes);
    let nonce_b64 = BASE64.encode(nonce_bytes);

    let header = MediaHeaderV2 {
        magic: MEDIA_HEADER_MAGIC.to_string(),
        format: MEDIA_FORMAT_VERSION,
        algorithm: MEDIA_ALGORITHM.to_string(),
        key_id: key_id.to_string(),
        media_id: media_id.to_string(),
        version,
        nonce: nonce_b64.clone(),
        scope: scope.to_string(),
        target_id: target_id.to_string(),
        mime: mime.to_string(),
    };
    validate_header_shape(&header)?;
    let cipher = Aes256Gcm::new_from_slice(&dek[..])
        .map_err(|e| format!("[MediaV2] AES init: {e}"))?;
    let aad = aad_bytes(&header, path);
    let ct = cipher
        .encrypt(
            AesNonce::from_slice(&nonce_bytes),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|e| format!("[MediaV2] encrypt failed: {e}"))?;
    let file = encode_file(&header, &ct)?;
    let wrapped = wrap_dek_v2(&dek, wrap_pub, wrap_key_id)?;
    Ok((file, header, wrapped, nonce_b64))
}

fn decrypt_v2_inner(
    file: &[u8],
    dek: &[u8; KEY_SIZE],
    expected: &MediaMetaV2,
) -> Result<Vec<u8>, String> {
    // Сначала разбираем и сверяем заголовок — до любой попытки расшифровки.
    let (header, ct) = decode_file(file)?;
    verify_header_matches(&header, expected)?;
    let nonce_bytes = b64_nonce12(&header.nonce)?;
    let aad = aad_bytes(&header, &expected.path);
    let cipher = Aes256Gcm::new_from_slice(&dek[..])
        .map_err(|e| format!("[MediaV2] AES init: {e}"))?;
    let pt = cipher
        .decrypt(
            AesNonce::from_slice(&nonce_bytes),
            Payload {
                msg: ct.as_slice(),
                aad: &aad,
            },
        )
        .map_err(|_| {
            "[MediaV2] decrypt_failed: wrong key, wrong metadata/path or tampered ciphertext"
                .to_string()
        })?;
    Ok(pt)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(digest)
}

/// Зашифровать медиа в формате v2. DEK случайный, под ключ сервиса.
#[tauri::command]
pub async fn media_encrypt_v2(
    plaintext_b64: String,
    scope: String,
    target_id: String,
    media_id: String,
    key_id: String,
    version: i64,
    path: String,
    mime: String,
    wrap_pub_b64: String,
    wrap_key_id: String,
) -> Result<MediaEncryptV2Result, String> {
    let plaintext = BASE64
        .decode(&plaintext_b64)
        .map_err(|e| format!("[MediaV2] decode plaintext: {e}"))?;
    let wrap_pub = b64_32(&wrap_pub_b64, "wrap public key")?;

    let (file, header, wrapped_dek, nonce) = encrypt_v2_inner(
        &plaintext,
        &scope,
        &target_id,
        &media_id,
        &key_id,
        version,
        &path,
        &mime,
        &wrap_pub,
        &wrap_key_id,
    )?;

    Ok(MediaEncryptV2Result {
        file_b64: BASE64.encode(&file),
        header,
        wrapped_dek,
        wrap_key_id,
        nonce,
        algorithm: MEDIA_ALGORITHM.to_string(),
    })
}

/// Создать одноразовую X25519-пару для запроса DEK. Секрет остаётся в Rust.
#[tauri::command]
pub async fn media_key_request_create() -> Result<MediaKeyRequest, String> {
    let mut rng = SaltOsRng;
    let sk = BoxSecretKey::generate(&mut rng);
    let sk_bytes = sk.to_bytes();
    let mut secret = Zeroizing::new([0u8; KEY_SIZE]);
    secret.copy_from_slice(&sk_bytes);
    let public = XPublic::from(&StaticSecret::from(*secret));

    let request_id = {
        let mut id_bytes = [0u8; 16];
        rng.fill_bytes(&mut id_bytes);
        hex::encode(id_bytes)
    };

    let mut map = key_requests()
        .lock()
        .map_err(|e| format!("[MediaV2] key request lock: {e}"))?;
    map.retain(|_, req| req.created.elapsed() < KEY_REQUEST_TTL);
    while map.len() >= KEY_REQUEST_MAX {
        if let Some(oldest) = map.iter().min_by_key(|(_, r)| r.created).map(|(k, _)| k.clone()) {
            map.remove(&oldest);
        } else {
            break;
        }
    }
    map.insert(
        request_id.clone(),
        PendingKeyRequest {
            secret,
            created: Instant::now(),
        },
    );

    Ok(MediaKeyRequest {
        request_id,
        public_key: BASE64.encode(public.as_bytes()),
    })
}

/// Отменить одноразовый запрос ключа (например, при отмене загрузки).
#[tauri::command]
pub async fn media_key_request_cancel(request_id: String) -> Result<(), String> {
    let mut map = key_requests()
        .lock()
        .map_err(|e| format!("[MediaV2] key request lock: {e}"))?;
    map.remove(&request_id);
    Ok(())
}

/// Расшифровать v2-файл: потребить одноразовую пару, распаковать DEK из
/// ответа Edge Function, сверить заголовок с метаданными БД и расшифровать.
#[tauri::command]
pub async fn media_decrypt_v2(
    request_id: String,
    sealed_eph_pub: String,
    sealed_nonce: String,
    sealed_ciphertext: String,
    file_b64: String,
    scope: String,
    target_id: String,
    media_id: String,
    key_id: String,
    version: i64,
    path: String,
    nonce: String,
    mime: String,
) -> Result<MediaDecryptV2Result, String> {
    // Одноразовость: запрос удаляется независимо от успеха расшифровки.
    let pending = {
        let mut map = key_requests()
            .lock()
            .map_err(|e| format!("[MediaV2] key request lock: {e}"))?;
        map.remove(&request_id)
    }
    .ok_or_else(|| "[MediaV2] key_request_unknown: request id not found or already used".to_string())?;
    if pending.created.elapsed() >= KEY_REQUEST_TTL {
        return Err("[MediaV2] key_request_expired".to_string());
    }

    let wrapped = WrappedDekV2 {
        v: DEK_WRAP_FORMAT_VERSION,
        wrap_key_id: String::new(),
        eph_pub: sealed_eph_pub,
        nonce: sealed_nonce,
        ciphertext: sealed_ciphertext,
    };
    let dek = open_wrapped_dek(&wrapped, &pending.secret)?;

    let file = BASE64
        .decode(&file_b64)
        .map_err(|e| format!("[MediaV2] corrupted: file base64 decode: {e}"))?;
    let expected = MediaMetaV2 {
        scope,
        target_id,
        media_id,
        key_id,
        version,
        path,
        nonce,
        mime: mime.clone(),
    };
    let pt = decrypt_v2_inner(&file, &dek, &expected)?;
    let digest = sha256_hex(&pt);
    Ok(MediaDecryptV2Result {
        plaintext_b64: BASE64.encode(&pt),
        mime,
        sha256: digest,
    })
}

/// Упаковать готовый DEK под одноразовый публичный ключ клиента (edge/test helper).
#[allow(dead_code)] // Edge/test helper; exercised by the module tests.
pub fn seal_dek_for_client(
    dek: &[u8; KEY_SIZE],
    client_pub: &[u8; 32],
) -> Result<WrappedDekV2, String> {
    let mut rng = SaltOsRng;
    let eph_sk = BoxSecretKey::generate(&mut rng);
    let eph_bytes = eph_sk.to_bytes();
    let eph_pub = XPublic::from(&StaticSecret::from(
        <[u8; 32]>::try_from(&eph_bytes[..]).unwrap(),
    ));
    let boxed = SalsaBox::new(&BoxPublicKey::from(*client_pub), &eph_sk);
    let mut nonce_bytes = [0u8; BOX_NONCE_SIZE];
    rng.fill_bytes(&mut nonce_bytes);
    let nonce = crypto_box::aead::Nonce::<SalsaBox>::from_slice(&nonce_bytes);
    let ct = boxed
        .encrypt(nonce, &dek[..])
        .map_err(|e| format!("[MediaV2] seal DEK encrypt: {e}"))?;
    Ok(WrappedDekV2 {
        v: DEK_WRAP_FORMAT_VERSION,
        wrap_key_id: String::new(),
        eph_pub: BASE64.encode(eph_pub.as_bytes()),
        nonce: BASE64.encode(nonce_bytes),
        ciphertext: BASE64.encode(ct),
    })
}

/// ═══ Тесты (cargo test --lib media::tests) ═══

#[cfg(test)]
mod tests {
    use super::*;

    fn make_store(seed_byte: u8) -> KeyStore {
        let ks = KeyStore::new();
        let mut seed = [0u8; KEY_SIZE];
        seed.fill(seed_byte);
        ks.load_private_key(seed).unwrap();
        ks
    }

    fn keypair() -> ([u8; 32], [u8; 32]) {
        let sk = BoxSecretKey::generate(&mut SaltOsRng);
        let sk_bytes = sk.to_bytes();
        let pk = XPublic::from(&StaticSecret::from(<[u8; 32]>::try_from(&sk_bytes[..]).unwrap()));
        (sk_bytes, *pk.as_bytes())
    }

    fn b64(bytes: &[u8]) -> String {
        BASE64.encode(bytes)
    }

    fn sample_meta() -> MediaMetaV2 {
        MediaMetaV2 {
            scope: "profile".into(),
            target_id: "11111111-1111-1111-1111-111111111111".into(),
            media_id: "22222222-2222-2222-2222-222222222222".into(),
            key_id: "33333333-3333-3333-3333-333333333333".into(),
            version: 7,
            path: "u/avatar-v7.enc".into(),
            nonce: "AAAAAAAAAAAAAAAA".into(),
            mime: "image/webp".into(),
        }
    }

    fn encrypt_sample(plaintext: &[u8], service_pk: &[u8; 32]) -> (Vec<u8>, MediaHeaderV2, String, [u8; 32]) {
        let dek = {
            let mut d = [0u8; 32];
            SaltOsRng.fill_bytes(&mut d);
            d
        };
        let mut nonce = [0u8; 12];
        SaltOsRng.fill_bytes(&mut nonce);
        let header = MediaHeaderV2 {
            magic: MEDIA_HEADER_MAGIC.into(),
            format: MEDIA_FORMAT_VERSION,
            algorithm: MEDIA_ALGORITHM.into(),
            key_id: "33333333-3333-3333-3333-333333333333".into(),
            media_id: "22222222-2222-2222-2222-222222222222".into(),
            version: 7,
            nonce: BASE64.encode(nonce),
            scope: "profile".into(),
            target_id: "11111111-1111-1111-1111-111111111111".into(),
            mime: "image/webp".into(),
        };
        let cipher = Aes256Gcm::new_from_slice(&dek).unwrap();
        let aad = aad_bytes(&header, "u/avatar-v7.enc");
        let ct = cipher
            .encrypt(
                AesNonce::from_slice(&nonce),
                Payload { msg: plaintext, aad: &aad },
            )
            .unwrap();
        let file = encode_file(&header, &ct).unwrap();
        let wrapped = wrap_dek_v2(&dek, service_pk, "wrap-key-1").unwrap();
        (file, header, wrapped, dek)
    }

    #[test]
    fn media_key_v1_is_deterministic_and_distinct() {
        let a = media_key(&make_store(0x11)).unwrap();
        let b = media_key(&make_store(0x11)).unwrap();
        let c = media_key(&make_store(0x22)).unwrap();
        assert_eq!(a.as_slice(), b.as_slice());
        assert_ne!(a.as_slice(), c.as_slice());
    }

    #[test]
    fn v1_encrypt_decrypt_roundtrip_and_wrong_key_fails() {
        let mut nonce_bytes = [0u8; NONCE_SIZE];
        SaltOsRng.fill_bytes(&mut nonce_bytes);
        let key_a = media_key(&make_store(0x11)).unwrap();
        let key_b = media_key(&make_store(0x22)).unwrap();
        let plaintext = "hello echo media".as_bytes();
        let cipher_a = Aes256Gcm::new_from_slice(&key_a[..]).unwrap();
        let ct = cipher_a
            .encrypt(AesNonce::from_slice(&nonce_bytes), plaintext)
            .unwrap();
        let cipher_a2 = Aes256Gcm::new_from_slice(&key_a[..]).unwrap();
        let pt = cipher_a2
            .decrypt(AesNonce::from_slice(&nonce_bytes), ct.as_ref())
            .unwrap();
        assert_eq!(&pt[..], plaintext);
        let cipher_b = Aes256Gcm::new_from_slice(&key_b[..]).unwrap();
        assert!(cipher_b
            .decrypt(AesNonce::from_slice(&nonce_bytes), ct.as_ref())
            .is_err());
    }

    #[test]
    fn v2_roundtrip_and_wrapped_dek_roundtrip() {
        let (service_sk, service_pk) = keypair();
        let plaintext = b"shield media v2 payload";
        let (file, _header, wrapped, _dek) = encrypt_sample(plaintext, &service_pk);
        let wrapped_parsed: WrappedDekV2 = serde_json::from_str(&wrapped).unwrap();
        assert_eq!(wrapped_parsed.v, DEK_WRAP_FORMAT_VERSION);
        assert_eq!(wrapped_parsed.wrap_key_id, "wrap-key-1");
        let (dek, parsed) = unwrap_dek_v2(&wrapped, &b64(&service_sk)).unwrap();
        assert_eq!(parsed.wrap_key_id, "wrap-key-1");
        let meta = MediaMetaV2 {
            nonce: serde_json::from_slice::<MediaHeaderV2>(
                &file[6..6 + u16::from_be_bytes([file[4], file[5]]) as usize],
            )
            .unwrap()
            .nonce,
            ..sample_meta()
        };
        let pt = decrypt_v2_inner(&file, &dek, &meta).unwrap();
        assert_eq!(pt, plaintext);
    }

    #[test]
    fn v2_encrypt_via_inner_matches_verify() {
        let (service_sk, service_pk) = keypair();
        let plaintext = b"image-bytes";
        let (file, header, wrapped, nonce) = encrypt_v2_inner(
            plaintext,
            "profile",
            "11111111-1111-1111-1111-111111111111",
            "22222222-2222-2222-2222-222222222222",
            "33333333-3333-3333-3333-333333333333",
            7,
            "u/avatar-v7.enc",
            "image/webp",
            &service_pk,
            "wrap-key-1",
        )
        .unwrap();
        assert_eq!(header.magic, MEDIA_HEADER_MAGIC);
        assert_eq!(header.format, 2);
        assert_eq!(header.algorithm, "AES-256-GCM");
        assert_eq!(nonce.len(), 16); // 12 bytes base64
        let (dek, _) = unwrap_dek_v2(&wrapped, &b64(&service_sk)).unwrap();
        let expected = MediaMetaV2 {
            scope: "profile".into(),
            target_id: "11111111-1111-1111-1111-111111111111".into(),
            media_id: "22222222-2222-2222-2222-222222222222".into(),
            key_id: "33333333-3333-3333-3333-333333333333".into(),
            version: 7,
            path: "u/avatar-v7.enc".into(),
            nonce: nonce.clone(),
            mime: "image/webp".into(),
        };
        assert_eq!(decrypt_v2_inner(&file, &dek, &expected).unwrap(), plaintext);
    }

    #[test]
    fn v2_wrong_key_fails() {
        let (_sk, pk) = keypair();
        let (file, _h, _wrapped, _dek) = encrypt_sample(b"secret", &pk);
        let (_sk2, _pk2) = keypair();
        let wrong = [0x42u8; 32];
        let (wrapped2, pk2) = {
            let (s, p) = keypair();
            let w = wrap_dek_v2(&[0x55u8; 32], &p, "wrap-key-1").unwrap();
            let _ = s;
            (w, p)
        };
        let _ = pk2;
        let meta = MediaMetaV2 {
            nonce: serde_json::from_slice::<MediaHeaderV2>(
                &file[6..6 + u16::from_be_bytes([file[4], file[5]]) as usize],
            )
            .unwrap()
            .nonce,
            ..sample_meta()
        };
        assert!(decrypt_v2_inner(&file, &wrong, &meta).is_err());
        assert!(wrapped2.contains("wrap-key-1"));
    }

    #[test]
    fn v2_wrong_wrap_key_fails() {
        let (_sk, pk) = keypair();
        let (_sk2, pk2) = keypair();
        let dek = [0x11u8; 32];
        let wrapped = wrap_dek_v2(&dek, &pk, "wrap-key-1").unwrap();
        let (wrong_sk, _) = keypair();
        assert!(unwrap_dek_v2(&wrapped, &b64(&wrong_sk)).is_err());
        let (wrong_sk, _) = keypair();
        assert!(unwrap_dek_v2(&wrapped, &b64(&wrong_sk)).is_err());
        let (right_sk, right_pk) = keypair();
        let wrapped2 = wrap_dek_v2(&dek, &right_pk, "wrap-key-1").unwrap();
        assert!(unwrap_dek_v2(&wrapped2, &b64(&right_sk)).is_ok());
    }

    #[test]
    fn v2_metadata_mismatch_rejected_before_decrypt() {
        let (_sk, pk) = keypair();
        let (file, _h, _wrapped, dek) = encrypt_sample(b"data", &pk);
        let base = MediaMetaV2 {
            nonce: serde_json::from_slice::<MediaHeaderV2>(
                &file[6..6 + u16::from_be_bytes([file[4], file[5]]) as usize],
            )
            .unwrap()
            .nonce,
            ..sample_meta()
        };
        // wrong path
        let mut m = base.clone();
        m.path = "u/other.enc".into();
        let err = decrypt_v2_inner(&file, &dek, &m).unwrap_err();
        assert!(err.contains("decrypt_failed"), "{err}");
        // wrong keyId -> header mismatch
        let mut m = base.clone();
        m.key_id = "other-key".into();
        let err = decrypt_v2_inner(&file, &dek, &m).unwrap_err();
        assert!(err.contains("header_mismatch"), "{err}");
        // wrong version
        let mut m = base.clone();
        m.version = 8;
        assert!(decrypt_v2_inner(&file, &dek, &m).unwrap_err().contains("header_mismatch"));
        // wrong media id
        let mut m = base.clone();
        m.media_id = "other-media".into();
        assert!(decrypt_v2_inner(&file, &dek, &m).unwrap_err().contains("header_mismatch"));
        // wrong target/scope
        let mut m = base.clone();
        m.target_id = "other-target".into();
        assert!(decrypt_v2_inner(&file, &dek, &m).unwrap_err().contains("header_mismatch"));
    }

    #[test]
    fn v2_header_tamper_rejected() {
        let (_sk, pk) = keypair();
        let (file, _h, _wrapped, dek) = encrypt_sample(b"payload", &pk);
        let nonce = serde_json::from_slice::<MediaHeaderV2>(
            &file[6..6 + u16::from_be_bytes([file[4], file[5]]) as usize],
        )
        .unwrap()
        .nonce;
        let meta = MediaMetaV2 { nonce, ..sample_meta() };
        // flip ciphertext byte
        let mut tampered = file.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        assert!(decrypt_v2_inner(&tampered, &dek, &meta).is_err());
        // bad magic
        let mut bad_magic = file.clone();
        bad_magic[0] = b'X';
        assert!(decrypt_v2_inner(&bad_magic, &dek, &meta).is_err());
        // bad format inside header
        let hlen = u16::from_be_bytes([file[4], file[5]]) as usize;
        let mut header: MediaHeaderV2 = serde_json::from_slice(&file[6..6 + hlen]).unwrap();
        header.format = 1;
        let ct = &file[6 + hlen..];
        let bad_file = encode_file(&header, ct).unwrap();
        let err = decrypt_v2_inner(&bad_file, &dek, &meta).unwrap_err();
        assert!(err.contains("header_mismatch"), "{err}");
        // empty required field / bad nonce
        let mut header2: MediaHeaderV2 = serde_json::from_slice(&file[6..6 + hlen]).unwrap();
        header2.nonce = "AAAA".into();
        let bad_nonce = encode_file(&header2, ct).unwrap();
        assert!(decrypt_v2_inner(&bad_nonce, &dek, &meta).is_err());
    }

    #[test]
    fn v2_nonce_is_random_12_bytes() {
        let (_sk, pk) = keypair();
        let (_, h1, _, _) = encrypt_v2_inner(b"a", "profile", "t", "m", "k", 1, "p", "image/webp", &pk, "w").unwrap();
        let (_, h2, _, _) = encrypt_v2_inner(b"a", "profile", "t", "m", "k", 1, "p", "image/webp", &pk, "w").unwrap();
        assert_ne!(h1.nonce, h2.nonce);
        assert_eq!(b64_nonce12(&h1.nonce).unwrap().len(), 12);
    }

    #[test]
    fn v2_rewrap_preserves_dek_without_reencrypting_file() {
        let (old_sk, old_pk) = keypair();
        let (new_sk, new_pk) = keypair();
        let dek = [0x77u8; 32];
        let wrapped_old = wrap_dek_v2(&dek, &old_pk, "wrap-old").unwrap();
        let wrapped_new = rewrap_dek_v2(&wrapped_old, &b64(&old_sk), &b64(&new_pk), "wrap-new").unwrap();
        let (dek2, parsed) = unwrap_dek_v2(&wrapped_new, &b64(&new_sk)).unwrap();
        assert_eq!(&dek2[..], &dek[..]);
        assert_eq!(parsed.wrap_key_id, "wrap-new");
        assert!(unwrap_dek_v2(&wrapped_new, &b64(&old_sk)).is_err());
    }

    #[test]
    fn v2_client_release_seal_roundtrip() {
        let (client_sk, client_pk) = keypair();
        let dek = [0x33u8; 32];
        let sealed = seal_dek_for_client(&dek, &client_pk).unwrap();
        let opened = open_wrapped_dek(&sealed, &client_sk).unwrap();
        assert_eq!(&opened[..], &dek[..]);
        let (_other_sk, _) = keypair();
        let wrong = keypair().0;
        assert!(open_wrapped_dek(&sealed, &wrong).is_err());
    }

    #[test]
    fn v2_unsupported_wrap_version_rejected() {
        let (sk, pk) = keypair();
        let wrapped = wrap_dek_v2(&[1u8; 32], &pk, "w").unwrap();
        let mut parsed: WrappedDekV2 = serde_json::from_str(&wrapped).unwrap();
        parsed.v = 2;
        let json = serde_json::to_string(&parsed).unwrap();
        assert!(unwrap_dek_v2(&json, &b64(&sk)).is_err());
    }
}
