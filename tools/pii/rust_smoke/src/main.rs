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

    if std::env::args().any(|a| a == "--generate") {
        let mut cases: Vec<String> = vec![
            "株式会社テストの山田太郎様へ送付".into(),
            "絵文字🚀サロゲートペアと株式会社ABC".into(),
            "ﾊﾝｶｸｶﾅとｶﾞｷﾞｸﾞｹﾞｺﾞの連絡先".into(),
            "CRLF\r\n改行と\tタブ\r\n佐藤花子".into(),
            "結合文字か\u{3099}き\u{3099}く\u{3099}け\u{3099}こ\u{3099}".into(),
            "ZWJ家族絵文字👨‍👩‍👧‍👦と田中".into(),
            "\u{feff}BOM付きテキスト090-1234-5678".into(),
            "   ".into(),
            "".into(),
            "\u{3000}全角スペース\u{3000}鈴木一郎部長\u{3000}".into(),
            "東京都千代田区丸の内1-2-3 テストビル5F".into(),
            "社員番号 EMP-2026-0042 / 口座 1234567".into(),
            "tanaka.taro@example.co.jp と 03-1234-5678".into(),
            "[[ORG_A]]と[[PER_A]]の契約書ドラフト".into(),
            "Acme Corp. / Jane Doe (VP of Engineering)".into(),
            "契約金額 1,250万円（税込13,750,000円）".into(),
            "製造条件: 炉温 850℃ ±5℃, N2流量 12.5 L/min".into(),
            "高橋健太さん・伊藤美咲殿・渡辺先生宛".into(),
            "URL https://example.com/path?q=株式会社&x=1".into(),
            "改行のみ\n\n\r\n\t\u{3000}".into(),
            format!("長文テスト: {}", "株式会社サンプルの佐藤太郎様が東京都港区芝公園4-2-8へ訪問し、顧客ID CUST-99881 を確認しました。".repeat(25)),
            "①②③㈱㈲〜－―／＼".into(),
        ];
        let mut out_lines = Vec::with_capacity(cases.len());
        for (idx, text) in cases.drain(..).enumerate() {
            let enc = tokenizer.encode(text.as_str(), false).expect("Tokenize failed");
            let b2u16 = build_byte_to_utf16_map(&text);
            let byte_offsets: Vec<[usize; 2]> = enc.get_offsets().iter().map(|&(s, e)| [s, e]).collect();
            let utf16_offsets: Vec<[usize; 2]> = byte_offsets
                .iter()
                .map(|&[s, e]| [b2u16[&s], b2u16[&e]])
                .collect();
            let row = serde_json::json!({
                "id": idx,
                "text": text,
                "input_ids": enc.get_ids(),
                "utf8_byte_offsets": byte_offsets,
                "utf16_offsets": utf16_offsets,
            });
            out_lines.push(serde_json::to_string(&row).unwrap());
        }
        fs::write(golden_path, out_lines.join("\n") + "\n").expect("write golden_tokenizer.jsonl");
        println!("rust_smoke: generated {} golden cases", out_lines.len());
        return;
    }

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
