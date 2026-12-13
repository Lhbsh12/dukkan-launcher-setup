use anyhow::{Result, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineFingerprint {
    pub machine_hash: String,
}

/// Computes the privacy-preserving 1-PC binding hash. Raw IDs are never serialized or transmitted.
pub fn compute_machine_hash(machine_guid: &str, smbios_uuid: &str) -> Result<String> {
    let guid = machine_guid.trim().to_ascii_lowercase();
    let uuid = smbios_uuid.trim().to_ascii_lowercase();
    ensure!(
        !guid.is_empty() && guid != "unavailable",
        "MachineGuid could not be read for 1-PC binding"
    );
    ensure!(!uuid.is_empty(), "SMBIOS UUID token must not be empty");
    let material = format!("dukkan-pc-v1:{guid}|{uuid}");
    let digest = Sha256::digest(material.as_bytes());
    Ok(hex::encode(digest))
}

/// Parses SMBIOS Type 1 (System Information) 16-byte UUID from raw Windows RSMB firmware table bytes.
pub fn parse_smbios_type1_uuid(raw: &[u8]) -> Option<String> {
    if raw.len() < 12 {
        return None;
    }
    let declared_len = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    let table_end = raw.len().min(8usize.saturating_add(declared_len));
    let mut pos = 8usize;

    while pos + 4 <= table_end {
        let stype = raw[pos];
        let slen = raw[pos + 1] as usize;
        if slen < 4 || pos + slen > table_end {
            break;
        }
        if stype == 1 && slen >= 24 {
            let u = &raw[pos + 8..pos + 24];
            if u.iter().any(|&b| b != 0x00) && u.iter().any(|&b| b != 0xff) {
                return Some(format!(
                    "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                    u[3], u[2], u[1], u[0],
                    u[5], u[4],
                    u[7], u[6],
                    u[8], u[9],
                    u[10], u[11], u[12], u[13], u[14], u[15]
                ));
            }
        }
        if stype == 127 {
            break;
        }
        let mut next = pos + slen;
        while next + 1 < table_end && !(raw[next] == 0 && raw[next + 1] == 0) {
            next += 1;
        }
        if next + 1 >= table_end {
            break;
        }
        pos = next + 2;
    }
    None
}

#[cfg(windows)]
fn read_machine_guid() -> Result<String> {
    use windows::{
        Win32::Foundation::ERROR_SUCCESS,
        Win32::System::Registry::{
            HKEY, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, REG_VALUE_TYPE, RegCloseKey,
            RegOpenKeyExW, RegQueryValueExW,
        },
        core::w,
    };

    unsafe {
        let mut hkey = HKEY::default();
        let status = RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Cryptography"),
            Some(0),
            KEY_READ | KEY_WOW64_64KEY,
            &mut hkey,
        );
        ensure!(status == ERROR_SUCCESS, "Failed opening Cryptography registry key: {:?}", status);

        let mut buf_bytes = vec![0u8; 512];
        let mut size = buf_bytes.len() as u32;
        let mut val_type = REG_VALUE_TYPE::default();
        let qstatus = RegQueryValueExW(
            hkey,
            w!("MachineGuid"),
            None,
            Some(&mut val_type),
            Some(buf_bytes.as_mut_ptr()),
            Some(&mut size),
        );
        let _ = RegCloseKey(hkey);
        ensure!(qstatus == ERROR_SUCCESS, "Failed reading MachineGuid registry value: {:?}", qstatus);

        let units: Vec<u16> = buf_bytes[..size as usize]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let text = String::from_utf16_lossy(&units)
            .trim_end_matches('\0')
            .trim()
            .to_owned();
        ensure!(!text.is_empty(), "Registry MachineGuid is empty");
        Ok(text)
    }
}

#[cfg(not(windows))]
fn read_machine_guid() -> Result<String> {
    anyhow::bail!("Windows MachineGuid is only available on Windows")
}

#[cfg(windows)]
fn read_smbios_uuid() -> Option<String> {
    use windows::Win32::System::SystemInformation::{FIRMWARE_TABLE_PROVIDER, GetSystemFirmwareTable};

    const RSMB: FIRMWARE_TABLE_PROVIDER = FIRMWARE_TABLE_PROVIDER(0x5253_4D42);
    unsafe {
        let needed = GetSystemFirmwareTable(RSMB, 0, None);
        if needed == 0 || needed > 1024 * 1024 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        let written = GetSystemFirmwareTable(RSMB, 0, Some(&mut buf));
        if written == 0 {
            return None;
        }
        buf.truncate(written as usize);
        parse_smbios_type1_uuid(&buf)
    }
}

#[cfg(not(windows))]
fn read_smbios_uuid() -> Option<String> {
    None
}

pub fn collect_fingerprint() -> Result<MachineFingerprint> {
    let guid = read_machine_guid()?;
    let uuid = read_smbios_uuid().unwrap_or_else(|| "no-smbios-uuid".to_owned());
    let machine_hash = compute_machine_hash(&guid, &uuid)?;
    Ok(MachineFingerprint { machine_hash })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_smbios_type1_uuid_mixed_endian_and_skips_empty() {
        // RSMB 8-byte header + Type 0 (4 bytes + "\0\0") + Type 1 (27 bytes + "Acme\0\0") + Type 127
        let mut raw = vec![0u8; 8];
        let mut table = Vec::new();
        // Type 0 BIOS info (len 4, no strings)
        table.extend_from_slice(&[0u8, 4, 0, 0, 0, 0]);
        // Type 1 System Info (len 27): offset 8..24 is UUID
        let mut type1 = vec![0u8; 27];
        type1[0] = 1;
        type1[1] = 27;
        type1[2] = 1;
        type1[3] = 0;
        // Mixed-endian bytes for 00112233-4455-6677-8899-aabbccddeeff
        let uuid_le = [
            0x33, 0x22, 0x11, 0x00, 0x55, 0x44, 0x77, 0x66, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        type1[8..24].copy_from_slice(&uuid_le);
        table.extend_from_slice(&type1);
        table.extend_from_slice(b"Acme\0\0");
        table.extend_from_slice(&[127u8, 4, 2, 0, 0, 0]);

        let len_le = (table.len() as u32).to_le_bytes();
        raw[4..8].copy_from_slice(&len_le);
        raw.extend_from_slice(&table);

        let parsed = parse_smbios_type1_uuid(&raw);
        assert_eq!(
            parsed.as_deref(),
            Some("00112233-4455-6677-8899-aabbccddeeff")
        );
    }

    #[test]
    fn rejects_all_ff_or_all_zero_smbios_uuid() {
        let mut raw = vec![0u8; 8];
        let mut type1 = vec![0xffu8; 27];
        type1[0] = 1;
        type1[1] = 27;
        let len_le = 29u32.to_le_bytes();
        raw[4..8].copy_from_slice(&len_le);
        raw.extend_from_slice(&type1);
        raw.extend_from_slice(&[0, 0]);
        assert_eq!(parse_smbios_type1_uuid(&raw), None);
    }

    #[test]
    fn computes_deterministic_lowercase_sha256_machine_hash() {
        let a = compute_machine_hash("ABCDEF-1234", "00112233-4455-6677-8899-AABBCCDDEEFF").unwrap();
        let b = compute_machine_hash("  abcdef-1234 ", "00112233-4455-6677-8899-aabbccddeeff").unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }
}
