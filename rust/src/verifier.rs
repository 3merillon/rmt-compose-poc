//! Deterministic fuel-capped v2 DSL syntax verifier, canonical re-serializer,
//! variable-level cycle detector, and v2 bytecode verifier.
//!
//! Currently shipped inside the `rmt_core` WASM bundle for `.rmtb` export tooling
//! and offline parity experiments; live production validation runs in TypeScript
//! (`src/library/remote-client.ts` on the client and `worker/src/validator.ts` on
//! Cloudflare Workers).

use std::collections::{HashMap, VecDeque};
use wasm_bindgen::prelude::*;

const MAX_NOTE_ID: u32 = 0x00FF_FFFF;
const MAX_AST_DEPTH: usize = 64;
const MAX_NUMBER_DIGITS: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Num(String),
    Plus,
    Minus,
    Star,
    Slash,
    Caret,
    Tilde,
    LParen,
    RParen,
    Ref(u32, &'static str), // (0 = base, canonical short prop)
}

fn canonical_prop(raw: &str) -> Option<(&'static str, u8)> {
    match raw {
        "t" | "s" | "start" | "startTime" => Some(("t", 0)),
        "d" | "dur" | "duration" => Some(("d", 1)),
        "f" | "freq" | "frequency" => Some(("f", 2)),
        "a" | "amp" | "amplitude" => Some(("a", 3)),
        "attack" | "atk" => Some(("attack", 4)),
        "release" | "rel" => Some(("release", 5)),
        _ => None,
    }
}

fn tokenize_v2(src: &str, fuel: &mut u32) -> Result<(Vec<Tok>, Vec<u32>), String> {
    let bytes = src.as_bytes();
    let mut i = 0usize;
    let mut toks = Vec::new();
    let mut refs = Vec::new();

    let spend = |f: &mut u32| -> Result<(), String> {
        if *f == 0 {
            return Err("Expression verification fuel budget exhausted".into());
        }
        *f -= 1;
        Ok(())
    };

    while i < bytes.len() {
        spend(fuel)?;
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        match b {
            b'+' => { toks.push(Tok::Plus); i += 1; }
            b'-' => { toks.push(Tok::Minus); i += 1; }
            b'*' => { toks.push(Tok::Star); i += 1; }
            b'/' => { toks.push(Tok::Slash); i += 1; }
            b'^' => { toks.push(Tok::Caret); i += 1; }
            b'~' => { toks.push(Tok::Tilde); i += 1; }
            b'(' => { toks.push(Tok::LParen); i += 1; }
            b')' => { toks.push(Tok::RParen); i += 1; }
            b'0'..=b'9' | b'.' => {
                let start = i;
                let mut dots = 0u8;
                let mut digits = 0usize;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    if bytes[i] == b'.' {
                        dots += 1;
                        if dots > 1 {
                            return Err("Malformed numeric literal (multiple dots)".into());
                        }
                    } else {
                        digits += 1;
                        if digits > MAX_NUMBER_DIGITS {
                            return Err(format!("Numeric literal exceeds {} digits", MAX_NUMBER_DIGITS));
                        }
                    }
                    i += 1;
                }
                if digits == 0 {
                    return Err("Lone decimal point in expression".into());
                }
                toks.push(Tok::Num(src[start..i].to_string()));
            }
            b'[' => {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_whitespace() { i += 1; }
                let id_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; }
                if i == id_start {
                    return Err("Expected numeric note id after '['".into());
                }
                let id: u32 = src[id_start..i]
                    .parse()
                    .map_err(|_| "Invalid note id".to_string())?;
                if id > MAX_NOTE_ID {
                    return Err("Note id exceeds 16777215".into());
                }
                while i < bytes.len() && bytes[i].is_ascii_whitespace() { i += 1; }
                if i >= bytes.len() || bytes[i] != b']' {
                    return Err("Expected ']' closing note reference".into());
                }
                i += 1;
                if i >= bytes.len() || bytes[i] != b'.' {
                    return Err("Expected '.' property after note reference".into());
                }
                i += 1;
                let p_start = i;
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() { i += 1; }
                let (canon, v_idx) = canonical_prop(&src[p_start..i])
                    .ok_or_else(|| format!("Unknown note property '{}'", &src[p_start..i]))?;
                let packed = (id << 3) | (v_idx as u32);
                if !refs.contains(&packed) { refs.push(packed); }
                toks.push(Tok::Ref(id, canon));
            }
            b'b' if src[i..].starts_with("base.") => {
                i += 5;
                let p_start = i;
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() { i += 1; }
                let (canon, v_idx) = canonical_prop(&src[p_start..i])
                    .ok_or_else(|| format!("Unknown base property '{}'", &src[p_start..i]))?;
                let packed = v_idx as u32;
                if !refs.contains(&packed) { refs.push(packed); }
                toks.push(Tok::Ref(0, canon));
            }
            _ => {
                return Err(format!("Disallowed character '{}' at offset {}", b as char, i));
            }
        }
    }
    if toks.is_empty() {
        return Err("Empty expression".into());
    }
    Ok((toks, refs))
}

struct Parser<'a> {
    toks: &'a [Tok],
    pos: usize,
    fuel: &'a mut u32,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Tok> { self.toks.get(self.pos) }
    fn bump(&mut self) -> Result<(), String> {
        if *self.fuel == 0 {
            return Err("Expression AST fuel budget exhausted".into());
        }
        *self.fuel -= 1;
        self.pos += 1;
        Ok(())
    }
    fn parse_add(&mut self, depth: usize) -> Result<String, String> {
        if depth > MAX_AST_DEPTH { return Err("Expression nesting exceeds limit".into()); }
        let mut left = self.parse_mul(depth + 1)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Tok::Plus => " + ",
                Tok::Minus => " - ",
                _ => break,
            };
            self.bump()?;
            let right = self.parse_mul(depth + 1)?;
            left = format!("{}{}{}", left, op, right);
        }
        Ok(left)
    }
    fn parse_mul(&mut self, depth: usize) -> Result<String, String> {
        if depth > MAX_AST_DEPTH { return Err("Expression nesting exceeds limit".into()); }
        let mut left = self.parse_pow(depth + 1)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Tok::Star => " * ",
                Tok::Slash => "/",
                _ => break,
            };
            self.bump()?;
            let right = self.parse_pow(depth + 1)?;
            left = format!("{}{}{}", left, op, right);
        }
        Ok(left)
    }
    fn parse_pow(&mut self, depth: usize) -> Result<String, String> {
        if depth > MAX_AST_DEPTH { return Err("Expression nesting exceeds limit".into()); }
        let base = self.parse_unary(depth + 1)?;
        if matches!(self.peek(), Some(Tok::Caret)) {
            self.bump()?;
            let exp = self.parse_pow(depth + 1)?;
            return Ok(format!("{}^{}", base, exp));
        }
        Ok(base)
    }
    fn parse_unary(&mut self, depth: usize) -> Result<String, String> {
        if depth > MAX_AST_DEPTH { return Err("Expression nesting exceeds limit".into()); }
        match self.peek() {
            Some(Tok::Minus) => {
                self.bump()?;
                let inner = self.parse_unary(depth + 1)?;
                Ok(format!("-{}", inner))
            }
            Some(Tok::Plus) => {
                self.bump()?;
                self.parse_unary(depth + 1)
            }
            Some(Tok::Tilde) => {
                self.bump()?;
                let inner = self.parse_primary(depth + 1)?;
                Ok(format!("~{}", inner))
            }
            _ => self.parse_primary(depth + 1),
        }
    }
    fn parse_primary(&mut self, depth: usize) -> Result<String, String> {
        if depth > MAX_AST_DEPTH { return Err("Expression nesting exceeds limit".into()); }
        match self.peek().cloned() {
            Some(Tok::Num(s)) => { self.bump()?; Ok(s) }
            Some(Tok::Ref(0, p)) => { self.bump()?; Ok(format!("base.{}", p)) }
            Some(Tok::Ref(id, p)) => { self.bump()?; Ok(format!("[{}].{}", id, p)) }
            Some(Tok::LParen) => {
                self.bump()?;
                let inner = self.parse_add(depth + 1)?;
                if !matches!(self.peek(), Some(Tok::RParen)) {
                    return Err("Missing closing ')'".into());
                }
                self.bump()?;
                Ok(format!("({})", inner))
            }
            _ => Err("Unexpected token in expression".into()),
        }
    }
}

/// Strictly parse and canonically re-serialize a v2 DSL expression with a deterministic fuel cap.
pub fn verify_and_canonicalize_v2(src: &str, max_fuel: u32) -> Result<(String, Vec<u32>), String> {
    if src.len() > 2_000 {
        return Err("Expression exceeds 2000-byte hub limit".into());
    }
    let mut fuel = max_fuel;
    let (toks, refs) = tokenize_v2(src, &mut fuel)?;
    let mut p = Parser { toks: &toks, pos: 0, fuel: &mut fuel };
    let canon = p.parse_add(0)?;
    if p.pos != toks.len() {
        return Err("Unexpected trailing tokens in expression".into());
    }
    Ok((canon, refs))
}

/// Validate raw v2 bytecode buffer including `LOAD_REF_WIDE` (0x05) and `APPROX` (0x16).
pub fn verify_v2_bytecode(code: &[u8], max_ops: u32, max_big_bytes: usize) -> Result<u32, String> {
    let mut pc = 0usize;
    let mut ops = 0u32;
    let mut depth = 0i32;
    while pc < code.len() {
        ops += 1;
        if ops > max_ops {
            return Err("Bytecode exceeds operation cap".into());
        }
        let op = code[pc];
        pc += 1;
        match op {
            0x01 => { if pc + 8 > code.len() { return Err("Truncated LOAD_CONST".into()); } pc += 8; depth += 1; }
            0x02 => { if pc + 3 > code.len() { return Err("Truncated LOAD_REF".into()); } pc += 3; depth += 1; }
            0x03 => { if pc + 1 > code.len() { return Err("Truncated LOAD_BASE".into()); } pc += 1; depth += 1; }
            0x04 => {
                if pc + 3 > code.len() { return Err("Truncated LOAD_CONST_BIG".into()); }
                pc += 1;
                let nlen = u16::from_be_bytes([code[pc], code[pc + 1]]) as usize;
                pc += 2;
                if nlen > max_big_bytes || pc + nlen + 2 > code.len() { return Err("Invalid LOAD_CONST_BIG numerator".into()); }
                pc += nlen;
                let dlen = u16::from_be_bytes([code[pc], code[pc + 1]]) as usize;
                pc += 2;
                if dlen == 0 || dlen > max_big_bytes || pc + dlen > code.len() { return Err("Invalid LOAD_CONST_BIG denominator".into()); }
                pc += dlen;
                depth += 1;
            }
            0x05 => { if pc + 5 > code.len() { return Err("Truncated LOAD_REF_WIDE".into()); } pc += 5; depth += 1; }
            0x10..=0x13 | 0x15 => { depth -= 1; }
            0x14 | 0x16 | 0x22 => { if depth < 1 { return Err("Stack underflow".into()); } }
            0x30 => { if depth < 1 { return Err("Stack underflow on DUP".into()); } depth += 1; }
            0x31 => { if depth < 2 { return Err("Stack underflow on SWAP".into()); } }
            _ => return Err(format!("Forbidden bytecode opcode 0x{:02x}", op)),
        }
        if depth < 1 || depth > 128 {
            return Err("Invalid bytecode stack depth".into());
        }
    }
    if depth != 1 {
        return Err(format!("Bytecode ended with stack depth {} (expected 1)", depth));
    }
    Ok(ops)
}

/// Detect cycles across flat packed `(from_var, to_var)` edges via Kahn's algorithm.
/// Returns `true` if a cycle exists.
#[wasm_bindgen(js_name = hasDependencyCycleFlat)]
pub fn has_dependency_cycle_flat(edges: &[u32]) -> bool {
    if edges.len() % 2 != 0 { return true; }
    let mut adj: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut indeg: HashMap<u32, u32> = HashMap::new();
    for pair in edges.chunks_exact(2) {
        let u = pair[0];
        let v = pair[1];
        if u == v { return true; }
        adj.entry(v).or_default().push(u);
        indeg.entry(v).or_insert(0);
        *indeg.entry(u).or_insert(0) += 1;
    }
    let mut q: VecDeque<u32> = indeg
        .iter()
        .filter_map(|(&k, &d)| if d == 0 { Some(k) } else { None })
        .collect();
    let mut visited = 0usize;
    while let Some(node) = q.pop_front() {
        visited += 1;
        if let Some(nexts) = adj.get(&node) {
            for &nx in nexts {
                let entry = indeg.get_mut(&nx).unwrap();
                *entry -= 1;
                if *entry == 0 { q.push_back(nx); }
            }
        }
    }
    visited != indeg.len()
}

#[wasm_bindgen(js_name = canonicalizeV2Expression)]
pub fn canonicalize_v2_expression_js(src: &str, max_fuel: u32) -> Result<String, JsValue> {
    verify_and_canonicalize_v2(src, max_fuel)
        .map(|(canon, _)| canon)
        .map_err(|e| JsValue::from_str(&e))
}

#[wasm_bindgen(js_name = verifyV2Bytecode)]
pub fn verify_v2_bytecode_js(code: &[u8], max_ops: u32, max_big_bytes: usize) -> Result<u32, JsValue> {
    verify_v2_bytecode(code, max_ops, max_big_bytes).map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_valid_v2_expressions() {
        let (c, refs) = verify_and_canonicalize_v2("(3/2) * [12].frequency + ~0.5", 500).unwrap();
        assert_eq!(c, "(3/2) * [12].f + ~0.5");
        assert_eq!(refs, vec![(12 << 3) | 2]);
        let (c2, _) = verify_and_canonicalize_v2("base.f * 2^(7/12)", 500).unwrap();
        assert_eq!(c2, "base.f * 2^(7/12)");
    }

    #[test]
    fn rejects_js_injection_and_fuel_exhaustion() {
        assert!(verify_and_canonicalize_v2("eval('alert(1)')", 500).is_err());
        assert!(verify_and_canonicalize_v2("window.location", 500).is_err());
        assert!(verify_and_canonicalize_v2("1+1+1+1+1+1+1+1+1+1", 8).is_err());
    }

    #[test]
    fn cycle_detector_handles_cross_var_and_true_cycles() {
        // [1].f -> [2].f, [2].t -> [1].t (no cycle)
        assert!(!has_dependency_cycle_flat(&[(1 << 3) | 2, (2 << 3) | 2, (2 << 3) | 0, (1 << 3) | 0]));
        // [1].f -> [2].f -> [1].f (cycle)
        assert!(has_dependency_cycle_flat(&[(1 << 3) | 2, (2 << 3) | 2, (2 << 3) | 2, (1 << 3) | 2]));
    }
}
