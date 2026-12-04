use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use tokenizers::Tokenizer;

#[derive(Deserialize)]
struct GoldenCase {
    id: usize,
    text: String,
    input_ids: Vec<u32>,
    utf8_byte_offsets: Vec<[usize; 2]>,
    utf16_offsets: Vec<[usize; 2]>,
}

fn build_byte_to_utf16_map(text: &str) -> HashMap<usize, usize> {
    let mut map = HashMap::new();
    map.insert(0usize, 0usize);
    let mut byte_pos = 0usize;
    let mut u16_pos = 0usize;
    for ch in text.chars() {
        byte_pos += ch.len_utf8();
        u16_pos += ch.len_utf16();
        map.insert(byte_pos, u16_pos);
    }
    map
}

fn main() {
    let tok_path = Path::new("tools/pii/artifacts/smoke/tokenizer/tokenizer.json");
    let golden_path = Path::new("tools/pii/golden_tokenizer.jsonl");

    let tokenizer = Tokenizer::from_file(tok_path)
        .unwrap_or_else(|e| panic!("Failed to load {:?}: {}", tok_path, e));

    let content = fs::read_to_string(golden_path)
        .unwrap_or_else(|e| panic!("Failed to read {:?}: {}", golden_path, e));

    let mut checked = 0usize;
    for line in content.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let case: GoldenCase = serde_json::from_str(line).expect("Invalid golden JSONL line");
        let enc = tokenizer
            .encode(case.text.as_str(), false)
            .expect("Tokenize failed");

        assert_eq!(
            enc.get_ids(),
            case.input_ids.as_slice(),
            "Token IDs mismatch on case {}: {:?}",
            case.id,
            case.text
        );

        let b2u16 = build_byte_to_utf16_map(&case.text);
        let rust_offsets: Vec<[usize; 2]> = enc
            .get_offsets()
            .iter()
            .map(|&(s, e)| [s, e])
            .collect();
        assert_eq!(
            rust_offsets,
            case.utf8_byte_offsets,
            "UTF-8 byte offsets mismatch on case {}: {:?}",
            case.id,
            case.text
        );

        let rust_u16: Vec<[usize; 2]> = rust_offsets
            .iter()
            .map(|&[s, e]| {
                let u_s = *b2u16.get(&s).unwrap_or_else(|| panic!("Invalid UTF-8 start {}", s));
                let u_e = *b2u16.get(&e).unwrap_or_else(|| panic!("Invalid UTF-8 end {}", e));
                [u_s, u_e]
            })
            .collect();
        assert_eq!(
            rust_u16,
            case.utf16_offsets,
            "UTF-16 offsets mismatch on case {}: {:?}",
            case.id,
            case.text
        );

        checked += 1;
    }

    println!("rust_smoke: verified {} golden cases (IDs, UTF-8 bytes, UTF-16) PASS", checked);
}
