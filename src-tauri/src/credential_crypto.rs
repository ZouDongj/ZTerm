//! Windows DPAPI and legacy Electron OSCrypt credential decryption/encoding helpers.

use serde_json::Value;

pub(crate) fn base64_decode_raw(s: &str) -> Vec<u8> {
    let mut result = Vec::new();
    let bytes = s.as_bytes();
    let mut buffer = 0u32;
    let mut bits = 0;
    for &b in bytes {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        } as u32;
        buffer = (buffer << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    result
}

pub(crate) fn base64_encode_bytes(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        result.push(CHARS[((n >> 18) & 63) as usize] as char);
        result.push(CHARS[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            result.push(CHARS[((n >> 6) & 63) as usize] as char);
        } else {
            result.push('=');
        }
        if chunk.len() > 2 {
            result.push(CHARS[(n & 63) as usize] as char);
        } else {
            result.push('=');
        }
    }
    result
}

// ── DPAPI password encryption (parity with Electron safeStorage) ──

pub(crate) fn dpapi_encrypt(plaintext: &str) -> Result<Vec<u8>, String> {
    unsafe {
        use winapi::um::dpapi::{CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN};
        use winapi::um::wincrypt::DATA_BLOB;
        let bytes = plaintext.as_bytes();
        let mut in_blob = DATA_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut out_blob = DATA_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptProtectData(
            &mut in_blob,
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        ) == 0
        {
            return Err(format!(
                "CryptProtectData failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let out = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        winapi::um::winbase::LocalFree(out_blob.pbData as *mut _);
        Ok(out)
    }
}

pub(crate) fn dpapi_decrypt(data: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        use winapi::um::dpapi::{CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN};
        use winapi::um::wincrypt::DATA_BLOB;
        let mut in_blob = DATA_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out_blob = DATA_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptUnprotectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        ) == 0
        {
            return Err(format!(
                "CryptUnprotectData failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let out = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        winapi::um::winbase::LocalFree(out_blob.pbData as *mut _);
        Ok(out)
    }
}

// ── Electron safeStorage (OSCrypt) compatibility ──
// Electron's safeStorage uses Chromium OSCrypt on Windows:
// output = "v10"/"v11" 3-byte version header + nonce(12) + AES-256-GCM ciphertext;
// the AES key is DPAPI-encrypted and stored in Electron userData's Local State
// (os_crypt.encrypted_key = base64("DPAPI" + DPAPI ciphertext)).

// AES-256-GCM decrypt a payload (12-byte nonce + ciphertext, empty AAD)
fn aes_gcm_decrypt_payload(key: &[u8], payload: &[u8]) -> Option<Vec<u8>> {
    use aes_gcm::aead::{Aead, KeyInit};
    if key.len() != 32 || payload.len() < 12 + 16 {
        return None;
    }
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).ok()?;
    cipher
        .decrypt(aes_gcm::Nonce::from_slice(&payload[..12]), &payload[12..])
        .ok()
}

// Read the OSCrypt AES key from Electron's Local State (DPAPI-decrypt it)
fn load_oscrypt_key() -> Option<Vec<u8>> {
    let appdata = std::env::var("APPDATA").ok()?;
    let path = std::path::Path::new(&appdata)
        .join("ZTerm")
        .join("Local State");
    let content = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&content).ok()?;
    let enc = v.get("os_crypt")?.get("encrypted_key")?.as_str()?;
    let all = base64_decode_raw(enc);
    // The first 5 bytes are the "DPAPI" marker; the rest is the DPAPI-encrypted AES key
    if all.len() < 6 || &all[..5] != b"DPAPI" {
        return None;
    }
    dpapi_decrypt(&all[5..]).ok()
}

// Decrypt an Electron OSCrypt blob (v10/v11 header + nonce + AES-GCM)
fn electron_oscrypt_decrypt(blob: &[u8]) -> Option<String> {
    let key = load_oscrypt_key()?;
    let plain = aes_gcm_decrypt_payload(&key, &blob[3..])?;
    Some(String::from_utf8_lossy(&plain).to_string())
}

// Decrypt a stored password value, accepting three formats:
// 1) "dpapi:<b64>" — current Tauri format (DPAPI-encrypted)
// 2) Electron safeStorage (Windows = OSCrypt): "v10"/"v11" header + nonce + AES-GCM
//    — passwords saved in config by former Electron installs (plain base64, no prefix)
// 3) Early Tauri plaintext base64 ("tauri:" prefix or no prefix)
pub(crate) fn decrypt_password_value(value: &str) -> Option<String> {
    if let Some(rest) = value.strip_prefix("dpapi:") {
        return dpapi_decrypt(&base64_decode_raw(rest))
            .ok()
            .map(|plain| String::from_utf8_lossy(&plain).to_string());
    }
    let rest = value.strip_prefix("tauri:").unwrap_or(value);
    let bytes = base64_decode_raw(rest);
    // Electron OSCrypt format probe: 3-byte version header "v10"/"v11"
    if bytes.len() >= 3 && (&bytes[0..3] == b"v10" || &bytes[0..3] == b"v11") {
        // Try AES-GCM first (Local State key); fall back to header-stripped DPAPI (some implementations/early variants).
        // If both fail, do NOT degrade to plaintext — a version header means ciphertext; degrading would treat garbage as the password
        if let Some(plain) = electron_oscrypt_decrypt(&bytes) {
            return Some(plain);
        }
        return dpapi_decrypt(&bytes[3..])
            .ok()
            .map(|plain| String::from_utf8_lossy(&plain).to_string());
    }
    // No version header: try plain DPAPI first (early Electron safeStorage used DPAPI
    // directly); on failure fall back to plaintext (early Tauri plaintext base64)
    if let Ok(plain) = dpapi_decrypt(&bytes) {
        return Some(String::from_utf8_lossy(&plain).to_string());
    }
    Some(String::from_utf8_lossy(&bytes).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Test helper: build an Electron OSCrypt blob (version header + nonce(12) + AES-GCM ciphertext)
    fn build_oscrypt_blob(version: &[u8], key: &[u8], plaintext: &str) -> Vec<u8> {
        use aes_gcm::aead::{Aead, KeyInit};
        let nonce = [3u8; 12];
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).unwrap();
        let ct = cipher
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), plaintext.as_bytes())
            .unwrap();
        let mut blob = version.to_vec();
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ct);
        blob
    }

    #[test]
    fn base64_roundtrip() {
        let long = "a".repeat(1000);
        let cases: Vec<String> = vec!["", "hello", "密码🔑", &long]
            .into_iter()
            .map(String::from)
            .collect();
        for c in cases {
            let enc = base64_encode_bytes(c.as_bytes());
            let dec = base64_decode_raw(&enc);
            assert_eq!(dec, c.as_bytes(), "base64 roundtrip failed");
        }
    }

    #[test]
    fn base64_padding() {
        // Padding correctness for 1-byte and 2-byte inputs
        assert_eq!(base64_encode_bytes(b"a"), "YQ==");
        assert_eq!(base64_encode_bytes(b"ab"), "YWI=");
        assert_eq!(base64_encode_bytes(b"abc"), "YWJj");
    }

    #[test]
    fn decrypt_password_legacy_tauri_format() {
        // Legacy tauri:<base64> format compatibility
        let plain = "secret123";
        let enc = format!("tauri:{}", base64_encode_bytes(plain.as_bytes()));
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_plain_base64_no_prefix() {
        // Early Tauri plaintext base64 with no prefix
        let plain = "pw-明文-🔑";
        let enc = base64_encode_bytes(plain.as_bytes());
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_v10_format() {
        // Electron OSCrypt: "v10" header + nonce(12) + AES-GCM ciphertext (AES key from Local State)
        // Verifies the full chain when an Electron Local State exists on this machine; skipped otherwise
        let Some(key) = load_oscrypt_key() else {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        };
        let plain = "electron-secret-密码";
        let blob = build_oscrypt_blob(b"v10", &key, plain);
        let enc = base64_encode_bytes(&blob);
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_v11_format() {
        let Some(key) = load_oscrypt_key() else {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        };
        let plain = "electron-v11-secret";
        let blob = build_oscrypt_blob(b"v11", &key, plain);
        let enc = base64_encode_bytes(&blob);
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_format_corrupt_not_fallback() {
        // v10 header with corrupt ciphertext: must not degrade to plaintext (garbage must not become the password)
        let enc = base64_encode_bytes(b"v10garbage-not-valid-cipher");
        assert_eq!(decrypt_password_value(&enc), None);
    }

    #[test]
    fn aes_gcm_payload_roundtrip() {
        // Pure-function check: AES-256-GCM encrypt → decrypt roundtrip
        use aes_gcm::aead::{Aead, KeyInit};
        let key = [7u8; 32];
        let plain = b"roundtrip payload";
        let nonce = [1u8; 12];
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).unwrap();
        let ct = cipher
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), plain.as_slice())
            .expect("encrypt");
        let mut payload = nonce.to_vec();
        payload.extend_from_slice(&ct);
        let dec = aes_gcm_decrypt_payload(&key, &payload).expect("decrypt");
        assert_eq!(dec, plain);
        // A wrong key fails decryption
        let bad_key = [8u8; 32];
        assert!(aes_gcm_decrypt_payload(&bad_key, &payload).is_none());
        // Invalid inputs
        assert!(aes_gcm_decrypt_payload(&key, &[]).is_none());
        assert!(aes_gcm_decrypt_payload(&[1u8; 16], &payload).is_none());
    }

    #[test]
    fn oscrypt_key_from_local_state() {
        // When an Electron Local State exists on this machine: the DPAPI-decrypted AES key must be 32 bytes
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        let ls = std::path::Path::new(&appdata)
            .join("ZTerm")
            .join("Local State");
        if !ls.exists() {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        }
        let key = load_oscrypt_key().expect("load oscrypt key");
        assert_eq!(key.len(), 32);
    }

    #[test]
    fn base64_decode_invalid_input_no_panic() {
        // Invalid characters are skipped and '=' truncates; must not panic
        assert!(base64_decode_raw("!!!").is_empty());
        assert!(base64_decode_raw("").is_empty());
        assert_eq!(base64_decode_raw("YWJj"), b"abc");
        assert_eq!(base64_decode_raw("YWJj=="), b"abc");
    }

    #[test]
    fn dpapi_encrypt_decrypt_roundtrip() {
        // DPAPI is bound to the local user session; encrypt/decrypt run in the same context, so the roundtrip is side-effect free
        let plain = "secret-密码-🔑";
        let enc = dpapi_encrypt(plain).expect("dpapi encrypt");
        let dec = dpapi_decrypt(&enc).expect("dpapi decrypt");
        assert_eq!(String::from_utf8(dec).unwrap(), plain);
    }
}
