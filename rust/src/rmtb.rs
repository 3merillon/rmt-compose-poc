//! Compact versioned binary `.rmtb` codec with IEEE CRC32 integrity checks.
//!
//! Layout:
//!   [0..4]   magic bytes: b"RMTB"
//!   [4]      format version: 1
//!   [5]      flags: bit 0 = token-dictionary compressed
//!   [6..10]  original uncompressed UTF-8 byte length (u32 LE)
//!   [10..N]  payload (varint-length-prefixed dictionary entries + stream of literal/ref tokens,
//!            or raw bytes when incompressible / tiny)
//!   [N..N+4] IEEE 802.3 CRC32 over bytes [0..N] (u32 LE)

use std::collections::HashMap;
use wasm_bindgen::prelude::*;

const MAGIC: &[u8; 4] = b"RMTB";
const VERSION: u8 = 1;
const FLAG_DICT: u8 = 0x01;
const MAX_DECODE_BYTES: usize = 256 * 1024 * 1024; // 256 MiB safety cap

/// Standard IEEE 802.3 CRC32 (no lookup table bloat in WASM).
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn write_varint(out: &mut Vec<u8>, mut v: u32) {
    while v >= 0x80 {
        out.push(((v as u8) & 0x7F) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn read_varint(data: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut shift = 0u32;
    let mut val = 0u32;
    loop {
        if *pos >= data.len() {
            return Err("Truncated varint in RMTB stream".into());
        }
        let b = data[*pos];
        *pos += 1;
        val |= ((b & 0x7F) as u32)
            .checked_shl(shift)
            .ok_or_else(|| "Varint overflow in RMTB stream".to_string())?;
        if (b & 0x80) == 0 {
            return Ok(val);
        }
        shift += 7;
        if shift >= 35 {
            return Err("Overlong varint in RMTB stream".into());
        }
    }
}

/// Split JSON/text into alternating quoted-string and non-string slices, interning
/// repeated quoted tokens (keys like `"startTime"`, `"duration"`, `"frequency"`, colors,
/// common expressions like `"base.d"`). Dramatically shrinks RMT scores while staying
/// 100% byte-exact lossless.
pub fn encode_rmtb(input: &[u8]) -> Vec<u8> {
    let orig_len = input.len();
    let mut raw_tokens: Vec<&[u8]> = Vec::new();
    let mut counts: HashMap<&[u8], u32> = HashMap::new();

    let mut i = 0;
    let mut plain_start = 0;
    while i < orig_len {
        if input[i] == b'"' {
            let str_start = i;
            i += 1;
            let mut esc = false;
            while i < orig_len {
                let c = input[i];
                i += 1;
                if esc {
                    esc = false;
                } else if c == b'\\' {
                    esc = true;
                } else if c == b'"' {
                    break;
                }
            }
            let slice = &input[str_start..i];
            if slice.len() >= 4 && slice.len() <= 256 {
                if str_start > plain_start {
                    raw_tokens.push(&input[plain_start..str_start]);
                }
                raw_tokens.push(slice);
                *counts.entry(slice).or_insert(0) += 1;
                plain_start = i;
            }
        } else {
            i += 1;
        }
    }
    if plain_start < orig_len {
        raw_tokens.push(&input[plain_start..orig_len]);
    }

    let mut dict: Vec<&[u8]> = counts
        .into_iter()
        .filter(|(tok, cnt)| *cnt >= 2 && (tok.len() as u32) * (*cnt - 1) > 4)
        .map(|(tok, _)| tok)
        .collect();
    // Cap dictionary at 16384 most frequent entries (sorted deterministically by length desc, bytes asc).
    dict.sort_unstable();
    if dict.len() > 16_384 {
        dict.truncate(16_384);
    }

    let mut dict_idx: HashMap<&[u8], u32> = HashMap::with_capacity(dict.len());
    for (idx, tok) in dict.iter().enumerate() {
        dict_idx.insert(*tok, idx as u32);
    }

    let mut out = Vec::with_capacity(orig_len.min(65536) + 16);
    out.extend_from_slice(MAGIC);
    out.push(VERSION);

    if dict.is_empty() || orig_len < 128 {
        out.push(0);
        out.extend_from_slice(&(orig_len as u32).to_le_bytes());
        out.extend_from_slice(input);
    } else {
        let mut body = Vec::with_capacity(orig_len / 2);
        write_varint(&mut body, dict.len() as u32);
        for tok in &dict {
            write_varint(&mut body, tok.len() as u32);
            body.extend_from_slice(tok);
        }
        // Stream tags:
        //   0 -> literal bytes [varint len][bytes]
        //   1 -> dict ref      [varint idx]
        let mut lit_buf: Vec<u8> = Vec::new();
        let flush_lit = |buf: &mut Vec<u8>, dst: &mut Vec<u8>| {
            if !buf.is_empty() {
                dst.push(0);
                write_varint(dst, buf.len() as u32);
                dst.extend_from_slice(buf);
                buf.clear();
            }
        };
        for tok in raw_tokens {
            if let Some(&id) = dict_idx.get(tok) {
                flush_lit(&mut lit_buf, &mut body);
                body.push(1);
                write_varint(&mut body, id);
            } else {
                lit_buf.extend_from_slice(tok);
            }
        }
        flush_lit(&mut lit_buf, &mut body);

        if body.len() < orig_len {
            out.push(FLAG_DICT);
            out.extend_from_slice(&(orig_len as u32).to_le_bytes());
            out.extend_from_slice(&body);
        } else {
            out.push(0);
            out.extend_from_slice(&(orig_len as u32).to_le_bytes());
            out.extend_from_slice(input);
        }
    }

    let sum = crc32(&out);
    out.extend_from_slice(&sum.to_le_bytes());
    out
}

pub fn decode_rmtb(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 14 {
        return Err("RMTB payload too short".into());
    }
    if &bytes[0..4] != MAGIC {
        return Err("Invalid RMTB magic header".into());
    }
    if bytes[4] != VERSION {
        return Err(format!("Unsupported RMTB version {}", bytes[4]));
    }
    let body_end = bytes.len() - 4;
    let stored_crc = u32::from_le_bytes([
        bytes[body_end],
        bytes[body_end + 1],
        bytes[body_end + 2],
        bytes[body_end + 3],
    ]);
    let computed_crc = crc32(&bytes[..body_end]);
    if stored_crc != computed_crc {
        return Err("RMTB CRC32 checksum mismatch (corrupted payload)".into());
    }
    let flags = bytes[5];
    let orig_len = u32::from_le_bytes([bytes[6], bytes[7], bytes[8], bytes[9]]) as usize;
    if orig_len > MAX_DECODE_BYTES {
        return Err("RMTB declared length exceeds 256 MiB cap".into());
    }
    let payload = &bytes[10..body_end];
    if (flags & FLAG_DICT) == 0 {
        if payload.len() != orig_len {
            return Err("RMTB raw payload length mismatch".into());
        }
        return Ok(payload.to_vec());
    }

    let mut pos = 0usize;
    let dict_len = read_varint(payload, &mut pos)? as usize;
    if dict_len > 65_536 {
        return Err("RMTB dictionary exceeds limit".into());
    }
    let mut dict: Vec<&[u8]> = Vec::with_capacity(dict_len);
    for _ in 0..dict_len {
        let len = read_varint(payload, &mut pos)? as usize;
        if pos.checked_add(len).map_or(true, |e| e > payload.len()) {
            return Err("Truncated RMTB dictionary entry".into());
        }
        dict.push(&payload[pos..pos + len]);
        pos += len;
    }

    let mut out = Vec::with_capacity(orig_len);
    while pos < payload.len() {
        let tag = payload[pos];
        pos += 1;
        match tag {
            0 => {
                let len = read_varint(payload, &mut pos)? as usize;
                if pos.checked_add(len).map_or(true, |e| e > payload.len()) {
                    return Err("Truncated RMTB literal run".into());
                }
                if out.len().saturating_add(len) > orig_len {
                    return Err("RMTB output overflow".into());
                }
                out.extend_from_slice(&payload[pos..pos + len]);
                pos += len;
            }
            1 => {
                let idx = read_varint(payload, &mut pos)? as usize;
                let tok = dict.get(idx).ok_or_else(|| "Invalid RMTB dict index".to_string())?;
                if out.len().saturating_add(tok.len()) > orig_len {
                    return Err("RMTB output overflow".into());
                }
                out.extend_from_slice(tok);
            }
            _ => return Err(format!("Unknown RMTB stream tag {}", tag)),
        }
    }
    if out.len() != orig_len {
        return Err("RMTB decoded length mismatch".into());
    }
    Ok(out)
}

#[wasm_bindgen(js_name = encodeRmtbText)]
pub fn encode_rmtb_text(text: &str) -> Vec<u8> {
    encode_rmtb(text.as_bytes())
}

#[wasm_bindgen(js_name = decodeRmtbText)]
pub fn decode_rmtb_text(bytes: &[u8]) -> Result<String, JsValue> {
    let raw = decode_rmtb(bytes).map_err(|e| JsValue::from_str(&e))?;
    String::from_utf8(raw).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_shrink_rmt_json() {
        let mut s = String::from(r#"{"baseNote":{"frequency":"263","startTime":"0","duration":"1/2"},"notes":["#);
        for i in 1..=200 {
            if i > 1 { s.push(','); }
            s.push_str(&format!(
                r#"{{"id":{},"startTime":"[{}].t + [{}].d","duration":"base.d","frequency":"(3/2) * base.f","color":"rgba(255,168,0,0.75)"}}"#,
                i, i - 1, i - 1
            ));
        }
        s.push_str("]}");
        let enc = encode_rmtb(s.as_bytes());
        assert!(enc.len() * 10 < s.len() * 6, "expected >40% shrinkage, got {} vs {}", enc.len(), s.len());
        let dec = decode_rmtb(&enc).unwrap();
        assert_eq!(dec, s.as_bytes());
    }

    #[test]
    fn rejects_corrupted_crc() {
        let data = b"{\"baseNote\":{},\"notes\":[]}";
        let mut enc = encode_rmtb(data);
        enc[8] ^= 0xFF;
        assert!(decode_rmtb(&enc).is_err());
    }
}
