use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use crate::error::AudioError;

/// Phonemes mapped for a single tokenized word.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WordPhonemes {
    pub word: String,
    pub ipa: String,
    pub tokens: Vec<String>,
    pub token_ids: Vec<i64>,
    pub estimated_weight: u32,
}

/// Complete G2P phonemizer output ready for Kokoro-82M token input or procedural synthesis.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhonemeResult {
    pub locale: String,
    pub ipa: String,
    pub tokens: Vec<String>,
    pub token_ids: Vec<i64>,
    pub words: Vec<WordPhonemes>,
}

/// Official sparse Kokoro-82M v1.0 phoneme vocabulary pairs (`0..177`, 115 entries)
/// from `onnx-community/Kokoro-82M-v1.0-ONNX/tokenizer.json`.
pub const KOKORO_V1_VOCAB_PAIRS: &[(&str, i64)] = &[
    ("$", 0),
    (";", 1),
    (":", 2),
    (",", 3),
    (".", 4),
    ("!", 5),
    ("?", 6),
    ("—", 9),
    ("…", 10),
    ("\"", 11),
    ("(", 12),
    (")", 13),
    ("“", 14),
    ("”", 15),
    (" ", 16),
    ("\u{0303}", 17),
    ("ʣ", 18),
    ("ʥ", 19),
    ("ʦ", 20),
    ("ʨ", 21),
    ("ᵝ", 22),
    ("ꭧ", 23),
    ("A", 24),
    ("I", 25),
    ("O", 31),
    ("Q", 33),
    ("S", 35),
    ("T", 36),
    ("W", 39),
    ("Y", 41),
    ("ᵊ", 42),
    ("a", 43),
    ("b", 44),
    ("c", 45),
    ("d", 46),
    ("e", 47),
    ("f", 48),
    ("h", 50),
    ("i", 51),
    ("j", 52),
    ("k", 53),
    ("l", 54),
    ("m", 55),
    ("n", 56),
    ("o", 57),
    ("p", 58),
    ("q", 59),
    ("r", 60),
    ("s", 61),
    ("t", 62),
    ("u", 63),
    ("v", 64),
    ("w", 65),
    ("x", 66),
    ("y", 67),
    ("z", 68),
    ("ɑ", 69),
    ("ɐ", 70),
    ("ɒ", 71),
    ("æ", 72),
    ("β", 75),
    ("ɔ", 76),
    ("ɕ", 77),
    ("ç", 78),
    ("ɖ", 80),
    ("ð", 81),
    ("ʤ", 82),
    ("ə", 83),
    ("ɚ", 85),
    ("ɛ", 86),
    ("ɜ", 87),
    ("ɟ", 90),
    ("ɡ", 92),
    ("ɥ", 99),
    ("ɨ", 101),
    ("ɪ", 102),
    ("ʝ", 103),
    ("ɯ", 110),
    ("ɰ", 111),
    ("ŋ", 112),
    ("ɳ", 113),
    ("ɲ", 114),
    ("ɴ", 115),
    ("ø", 116),
    ("ɸ", 118),
    ("θ", 119),
    ("œ", 120),
    ("ɹ", 123),
    ("ɾ", 125),
    ("ɻ", 126),
    ("ʁ", 128),
    ("ɽ", 129),
    ("ʂ", 130),
    ("ʃ", 131),
    ("ʈ", 132),
    ("ʧ", 133),
    ("ʊ", 135),
    ("ʋ", 136),
    ("ʌ", 138),
    ("ɣ", 139),
    ("ɤ", 140),
    ("χ", 142),
    ("ʎ", 143),
    ("ʒ", 147),
    ("ʔ", 148),
    ("ˈ", 156),
    ("ˌ", 157),
    ("ː", 158),
    ("ʰ", 162),
    ("ʲ", 164),
    ("↓", 169),
    ("→", 171),
    ("↗", 172),
    ("↘", 173),
    ("ᵻ", 177),
];

/// Pure-Rust permissive lexicon and rule-based grapheme-to-phoneme (G2P) engine.
///
/// Uses Apache-2.0 Misaki gold lexicons (when loaded from model pack), built-in
/// English/Indian-English/SaaS lexicon, user `## Pronunciation` overrides, and rule-based G2P
/// mapped to Kokoro-82M's sparse `0..177` vocabulary with zero copyleft binaries.
#[derive(Debug, Clone)]
pub struct PermissivePhonemizer {
    vocab: HashMap<String, i64>,
    lexicon: HashMap<String, String>,
    us_lexicon: HashMap<String, String>,
    gb_lexicon: HashMap<String, String>,
    overrides: HashMap<String, String>,
}

impl Default for PermissivePhonemizer {
    fn default() -> Self {
        Self::new()
    }
}

impl PermissivePhonemizer {
    pub fn new() -> Self {
        Self {
            vocab: build_kokoro_phoneme_vocab(),
            lexicon: build_english_saas_lexicon(),
            us_lexicon: HashMap::new(),
            gb_lexicon: HashMap::new(),
            overrides: HashMap::new(),
        }
    }

    /// Loads `model.vocab` from `kokoro-82m-q8/tokenizer.json`, replacing the built-in table.
    pub fn load_tokenizer_json(&mut self, path: &Path) -> Result<usize, AudioError> {
        let raw = std::fs::read_to_string(path).map_err(|source| AudioError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| AudioError::InvalidInput(format!("Invalid Kokoro tokenizer.json: {e}")))?;
        let Some(vocab_obj) = parsed
            .get("model")
            .and_then(|m| m.get("vocab"))
            .and_then(|v| v.as_object())
        else {
            return Err(AudioError::InvalidInput(
                "Kokoro tokenizer.json missing model.vocab object".to_string(),
            ));
        };

        let mut loaded = HashMap::with_capacity(vocab_obj.len());
        for (sym, val) in vocab_obj {
            if let Some(id) = val.as_i64() {
                loaded.insert(sym.clone(), id);
            }
        }
        if loaded.is_empty() {
            return Err(AudioError::InvalidInput(
                "Kokoro tokenizer.json model.vocab is empty".to_string(),
            ));
        }
        let count = loaded.len();
        self.vocab = loaded;
        Ok(count)
    }

    /// Loads an Apache-2.0 Misaki lexicon JSON (`us_gold.json` or `gb_gold.json`).
    pub fn load_misaki_lexicon(&mut self, path: &Path, is_gb: bool) -> Result<usize, AudioError> {
        let raw = std::fs::read_to_string(path).map_err(|source| AudioError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| AudioError::InvalidInput(format!("Invalid Misaki lexicon JSON: {e}")))?;
        let Some(obj) = parsed.as_object() else {
            return Err(AudioError::InvalidInput(
                "Misaki lexicon JSON must be a top-level object".to_string(),
            ));
        };

        let target = if is_gb {
            &mut self.gb_lexicon
        } else {
            &mut self.us_lexicon
        };
        target.reserve(obj.len());

        let mut inserted = 0usize;
        for (word, entry) in obj {
            let ipa = match entry {
                Value::String(s) => Some(s.as_str()),
                Value::Object(pos_map) => pos_map
                    .get("DEFAULT")
                    .or_else(|| pos_map.values().next())
                    .and_then(|v| v.as_str()),
                _ => None,
            };
            if let Some(ipa_str) = ipa {
                if !ipa_str.is_empty() {
                    target.insert(word.to_ascii_lowercase(), ipa_str.to_string());
                    inserted += 1;
                }
            }
        }
        Ok(inserted)
    }

    /// Configures user pronunciation overrides (e.g. `GSTIN -> G S T I N` or `/ˈɪnvɔɪs/`).
    pub fn set_pronunciation_overrides(&mut self, overrides: HashMap<String, String>) {
        self.overrides.clear();
        for (k, v) in overrides {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if !key.is_empty() && !val.is_empty() {
                self.overrides.insert(key, val);
            }
        }
    }

    /// Converts `text` in `locale` into Kokoro-compatible IPA tokens and token IDs.
    pub fn phonemize(&self, text: &str, locale: &str) -> PhonemeResult {
        let normalized_locale = normalize_locale_lang(locale);
        let is_gb = locale.to_ascii_lowercase().contains("gb")
            || locale.to_ascii_lowercase().contains("uk");
        let expanded = if normalized_locale == "en" {
            self.preprocess_english_text(text)
        } else {
            normalize_unicode_punct(text)
        };

        let mut all_tokens: Vec<String> = Vec::new();
        let mut all_ids: Vec<i64> = Vec::new();
        let mut words_out: Vec<WordPhonemes> = Vec::new();
        let mut ipa_parts: Vec<String> = Vec::new();

        // Kokoro expects BOS/EOS pad token 0 surrounding phoneme token IDs.
        all_ids.push(0);

        for raw_chunk in expanded.split_whitespace() {
            let (leading_punct, core, trailing_punct) = split_punctuation(raw_chunk);

            for ch in leading_punct.chars() {
                if let Some(p) = map_punctuation(ch) {
                    let s = p.to_string();
                    if let Some(id) = self.vocab_id(&s) {
                        all_ids.push(id);
                        all_tokens.push(s.clone());
                        ipa_parts.push(s);
                    }
                }
            }

            if !core.is_empty() {
                let mut sub_parts: Vec<String> = Vec::new();
                if core.contains('-') || core.contains('—') {
                    for seg in core.split(['-', '—']) {
                        if !seg.is_empty() {
                            sub_parts.push(seg.to_string());
                        }
                    }
                } else {
                    sub_parts.push(core.to_string());
                }

                for seg in sub_parts {
                    let ipa = match normalized_locale {
                        "en" => self.phonemize_english_word(&seg, is_gb),
                        "de" => phonemize_german_word(&seg),
                        "es" | "pt" | "it" => phonemize_romance_word(&seg, normalized_locale),
                        "fr" => phonemize_french_word(&seg),
                        "hi" => {
                            if seg.is_ascii() {
                                self.phonemize_english_word(&seg, true)
                            } else {
                                phonemize_hindi_word(&seg)
                            }
                        }
                        "ja" | "ko" | "zh" => phonemize_cjk_romanized(&seg),
                        _ => self.phonemize_english_word(&seg, is_gb),
                    };

                    let tokens = self.split_ipa_tokens(&ipa);
                    let mut token_ids = Vec::with_capacity(tokens.len());
                    let mut kept_tokens = Vec::with_capacity(tokens.len());
                    for tok in &tokens {
                        if let Some(id) = self.vocab_id(tok) {
                            token_ids.push(id);
                            kept_tokens.push(tok.clone());
                            all_ids.push(id);
                            all_tokens.push(tok.clone());
                        }
                    }

                    let weight = estimate_phoneme_weight(&kept_tokens);
                    ipa_parts.push(ipa.clone());
                    words_out.push(WordPhonemes {
                        word: seg,
                        ipa,
                        tokens: kept_tokens,
                        token_ids,
                        estimated_weight: weight,
                    });
                }
            }

            for ch in trailing_punct.chars() {
                if let Some(p) = map_punctuation(ch) {
                    let s = p.to_string();
                    if let Some(id) = self.vocab_id(&s) {
                        all_ids.push(id);
                        all_tokens.push(s.clone());
                        ipa_parts.push(s);
                    }
                }
            }

            if let Some(space_id) = self.vocab_id(" ") {
                all_tokens.push(" ".to_string());
                all_ids.push(space_id);
            }
        }

        if all_tokens.last().is_some_and(|t| t == " ") {
            all_tokens.pop();
            all_ids.pop();
        }
        all_ids.push(0);

        PhonemeResult {
            locale: locale.to_string(),
            ipa: ipa_parts.join(" "),
            tokens: all_tokens,
            token_ids: all_ids,
            words: words_out,
        }
    }

    /// Looks up exact symbol ID in Kokoro's vocabulary without synthetic hash wrap-around.
    pub fn vocab_id(&self, token: &str) -> Option<i64> {
        if let Some(&id) = self.vocab.get(token) {
            return Some(id);
        }
        let normalized = match token {
            "g" => "ɡ",
            "r" => "ɹ",
            "–" => "—",
            "‘" | "’" | "'" => return None,
            _ => token,
        };
        self.vocab.get(normalized).copied()
    }

    /// Tokenizes an IPA string strictly into single symbols present in Kokoro's vocabulary.
    fn split_ipa_tokens(&self, ipa: &str) -> Vec<String> {
        // First map standard multi-character IPA affricates/diphthongs into single Kokoro symbols.
        let mut normalized = String::with_capacity(ipa.len());
        let chars: Vec<char> = ipa.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let ch = chars[i];
            let next = chars.get(i + 1).copied();
            match (ch, next) {
                ('t', Some('ʃ')) if self.vocab.contains_key("ʧ") => {
                    normalized.push('ʧ');
                    i += 2;
                    continue;
                }
                ('d', Some('ʒ')) if self.vocab.contains_key("ʤ") => {
                    normalized.push('ʤ');
                    i += 2;
                    continue;
                }
                ('e', Some('ɪ')) if self.vocab.contains_key("A") => {
                    normalized.push('A');
                    i += 2;
                    continue;
                }
                ('a', Some('ɪ')) if self.vocab.contains_key("I") => {
                    normalized.push('I');
                    i += 2;
                    continue;
                }
                ('o', Some('ʊ')) | ('ə', Some('ʊ')) if self.vocab.contains_key("O") => {
                    normalized.push('O');
                    i += 2;
                    continue;
                }
                ('a', Some('ʊ')) if self.vocab.contains_key("W") => {
                    normalized.push('W');
                    i += 2;
                    continue;
                }
                ('ɔ', Some('ɪ')) if self.vocab.contains_key("Y") => {
                    normalized.push('Y');
                    i += 2;
                    continue;
                }
                ('g', _) if self.vocab.contains_key("ɡ") => {
                    normalized.push('ɡ');
                    i += 1;
                    continue;
                }
                _ => {
                    normalized.push(ch);
                    i += 1;
                }
            }
        }

        // Emit single codepoint per token, never inventing synthetic compound keys like "iː".
        normalized
            .chars()
            .filter_map(|c| {
                let s = c.to_string();
                if self.vocab.contains_key(&s) {
                    Some(s)
                } else {
                    None
                }
            })
            .collect()
    }

    fn preprocess_english_text(&self, raw: &str) -> String {
        let base = normalize_unicode_punct(raw);
        let mut out_tokens: Vec<String> = Vec::new();

        for chunk in base.split_whitespace() {
            let (lead, core, trail) = split_punctuation(chunk);
            let had_rupee = lead.contains('₹');
            let had_dollar = lead.contains('$');
            let clean_lead: String = lead.chars().filter(|&c| c != '₹' && c != '$').collect();

            if core.is_empty() {
                if !clean_lead.is_empty() || !trail.is_empty() {
                    out_tokens.push(format!("{clean_lead}{trail}"));
                }
                continue;
            }

            // Apply explicit user pronunciation override cleanly before splitting hyphens/numbers.
            let core_lower = core.to_ascii_lowercase();
            if let Some(ov) = self.overrides.get(&core_lower) {
                let spoken = ov.trim();
                out_tokens.push(format!("{clean_lead}{spoken}{trail}"));
                continue;
            }

            // Expand numeric tokens & currency values (e.g., ₹24,960 -> "twenty four thousand nine hundred sixty rupees").
            let stripped_commas: String = core.chars().filter(|&c| c != ',').collect();
            if is_numeric_token(&stripped_commas) {
                let mut words = number_token_to_words(&stripped_commas);
                if had_rupee {
                    words.push_str(" rupees");
                } else if had_dollar {
                    words.push_str(" dollars");
                }
                out_tokens.push(format!("{clean_lead}{words}{trail}"));
                continue;
            }

            out_tokens.push(format!("{clean_lead}{core}{trail}"));
        }

        out_tokens.join(" ")
    }

    fn phonemize_english_word(&self, raw: &str, is_gb: bool) -> String {
        let lower = raw.to_ascii_lowercase();

        if let Some(ov) = self.overrides.get(&lower) {
            let trimmed = ov.trim();
            if trimmed.starts_with('/') && trimmed.ends_with('/') && trimmed.len() > 2 {
                return trimmed[1..trimmed.len() - 1].to_string();
            }
            if contains_ipa_chars(trimmed) {
                return trimmed.to_string();
            }
            // Spoken respelling override (e.g. "kaccha" -> "kut cha"): phonemize parts.
            return trimmed
                .split_whitespace()
                .map(|part| self.phonemize_english_single(part, is_gb))
                .collect::<Vec<_>>()
                .join(" ");
        }

        self.phonemize_english_single(raw, is_gb)
    }

    fn phonemize_english_single(&self, raw: &str, is_gb: bool) -> String {
        let lower = raw.to_ascii_lowercase();

        // 1. Check built-in SaaS/UI lexicon first if overridden or exact match,
        // or Misaki gold lexicon when loaded.
        if is_gb {
            if let Some(ipa) = self.gb_lexicon.get(&lower) {
                return ipa.clone();
            }
        }
        if let Some(ipa) = self.us_lexicon.get(&lower) {
            // Preserve backward-compatible expected stress notation on built-in UI verbs like "click"
            // if Misaki omitted primary stress on monosyllables, while using Misaki for full coverage.
            if !self.lexicon.contains_key(&lower) {
                return ipa.clone();
            }
            if ipa.contains('ˈ') || ipa.len() >= 3 {
                return ipa.clone();
            }
        }
        if let Some(ipa) = self.lexicon.get(&lower) {
            return ipa.clone();
        }
        if let Some(ipa) = self.gb_lexicon.get(&lower) {
            return ipa.clone();
        }

        // 2. Pure digit runs read digit-by-digit cleanly.
        if raw.chars().all(|c| c.is_ascii_digit()) {
            return raw
                .chars()
                .map(digit_to_english_ipa)
                .collect::<Vec<_>>()
                .join(" ");
        }

        // 3. ALL-CAPS short acronyms read letter-by-letter (e.g. API, URL, SDK, UI, GSTIN, HSN, RTO).
        if raw.len() >= 2 && raw.len() <= 6 && raw.chars().all(|c| c.is_ascii_uppercase()) {
            return raw
                .chars()
                .map(letter_name_ipa)
                .collect::<Vec<_>>()
                .join(" ");
        }

        // 4. Rule-based English G2P fallback.
        apply_english_g2p_rules(&lower)
    }
}

fn contains_ipa_chars(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c,
            'ˈ' | 'ˌ' | 'ː' | 'ə' | 'ɪ' | 'ʊ' | 'ɛ' | 'æ' | 'ʌ' | 'ɑ' | 'ɔ' | 'ʃ' | 'ʒ'
                | 'θ' | 'ð' | 'ŋ' | 'ɹ' | 'ʧ' | 'ʤ' | 'ɡ' | 'ᵊ' | 'ᵻ'
        )
    })
}

fn normalize_unicode_punct(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '’' | '‘' => out.push('\''),
            '–' => out.push('—'),
            _ => out.push(ch),
        }
    }
    out
}

fn is_numeric_token(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut seen_digit = false;
    let mut seen_dot = false;
    for ch in s.chars() {
        if ch.is_ascii_digit() {
            seen_digit = true;
        } else if ch == '.' && !seen_dot {
            seen_dot = true;
        } else {
            return false;
        }
    }
    seen_digit
}

fn number_token_to_words(s: &str) -> String {
    if let Some((int_part, frac_part)) = s.split_once('.') {
        let int_words = integer_str_to_words(int_part);
        let frac_words = frac_part
            .chars()
            .filter_map(digit_word)
            .collect::<Vec<_>>()
            .join(" ");
        if frac_words.is_empty() {
            int_words
        } else {
            format!("{int_words} point {frac_words}")
        }
    } else {
        integer_str_to_words(s)
    }
}

fn integer_str_to_words(s: &str) -> String {
    if s.len() > 9 {
        return s
            .chars()
            .filter_map(digit_word)
            .collect::<Vec<_>>()
            .join(" ");
    }
    let Ok(n) = s.parse::<u64>() else {
        return s.to_string();
    };
    u64_to_english_words(n)
}

fn digit_word(c: char) -> Option<&'static str> {
    Some(match c {
        '0' => "zero",
        '1' => "one",
        '2' => "two",
        '3' => "three",
        '4' => "four",
        '5' => "five",
        '6' => "six",
        '7' => "seven",
        '8' => "eight",
        '9' => "nine",
        _ => return None,
    })
}

fn u64_to_english_words(n: u64) -> String {
    if n == 0 {
        return "zero".to_string();
    }
    const ONES: [&str; 20] = [
        "", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
        "nineteen",
    ];
    const TENS: [&str; 10] = [
        "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
    ];

    fn below_1000(val: u64, parts: &mut Vec<&'static str>) {
        if val >= 100 {
            parts.push(ONES[(val / 100) as usize]);
            parts.push("hundred");
        }
        let rem = val % 100;
        if rem >= 20 {
            parts.push(TENS[(rem / 10) as usize]);
            if !rem.is_multiple_of(10) {
                parts.push(ONES[(rem % 10) as usize]);
            }
        } else if rem > 0 {
            parts.push(ONES[rem as usize]);
        }
    }

    let mut parts: Vec<&'static str> = Vec::new();
    let millions = n / 1_000_000;
    let thousands = (n / 1_000) % 1_000;
    let rest = n % 1_000;

    if millions > 0 {
        below_1000(millions, &mut parts);
        parts.push("million");
    }
    if thousands > 0 {
        below_1000(thousands, &mut parts);
        parts.push("thousand");
    }
    if rest > 0 {
        below_1000(rest, &mut parts);
    }
    parts.join(" ")
}

fn normalize_locale_lang(locale: &str) -> &'static str {
    let head = locale
        .split(['-', '_'])
        .next()
        .unwrap_or("en")
        .trim()
        .to_ascii_lowercase();
    match head.as_str() {
        "en" => "en",
        "de" => "de",
        "es" => "es",
        "fr" => "fr",
        "pt" => "pt",
        "it" => "it",
        "hi" => "hi",
        "ja" => "ja",
        "ko" => "ko",
        "zh" => "zh",
        _ => "en",
    }
}

fn split_punctuation(raw: &str) -> (&str, &str, &str) {
    let start = raw
        .find(|c: char| c.is_alphanumeric() || c == '/')
        .unwrap_or(raw.len());
    let end = raw
        .rfind(|c: char| c.is_alphanumeric() || c == '/')
        .map(|idx| idx + raw[idx..].chars().next().map_or(0, char::len_utf8))
        .unwrap_or(start);
    if start >= end {
        (raw, "", "")
    } else {
        (&raw[..start], &raw[start..end], &raw[end..])
    }
}

fn map_punctuation(ch: char) -> Option<char> {
    match ch {
        '.' | ',' | '!' | '?' | ';' | ':' | '—' | '…' | '"' | '(' | ')' | '“' | '”' => Some(ch),
        '-' => Some('—'),
        '।' => Some('.'),
        _ => None,
    }
}

fn digit_to_english_ipa(d: char) -> &'static str {
    match d {
        '0' => "zˈɪəɹO",
        '1' => "wˈʌn",
        '2' => "tˈuː",
        '3' => "θɹˈiː",
        '4' => "fˈɔːɹ",
        '5' => "fˈIv",
        '6' => "sˈɪks",
        '7' => "sˈɛvən",
        '8' => "ˈAt",
        '9' => "nˈIn",
        _ => "",
    }
}

fn letter_name_ipa(c: char) -> &'static str {
    match c.to_ascii_uppercase() {
        'A' => "ˈA",
        'B' => "bˈiː",
        'C' => "sˈiː",
        'D' => "dˈiː",
        'E' => "ˈiː",
        'F' => "ˈɛf",
        'G' => "ʤˈiː",
        'H' => "ˈAʧ",
        'I' => "ˈI",
        'J' => "ʤˈA",
        'K' => "kˈA",
        'L' => "ˈɛl",
        'M' => "ˈɛm",
        'N' => "ˈɛn",
        'O' => "ˈO",
        'P' => "pˈiː",
        'Q' => "kjˈuː",
        'R' => "ˈɑːɹ",
        'S' => "ˈɛs",
        'T' => "tˈiː",
        'U' => "jˈuː",
        'V' => "vˈiː",
        'W' => "dˈʌbəljuː",
        'X' => "ˈɛks",
        'Y' => "wˈI",
        'Z' => "zˈiː",
        _ => "",
    }
}

fn apply_english_g2p_rules(word: &str) -> String {
    let clean: String = word
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let bytes = clean.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return "ə".to_string();
    }
    let mut out = String::with_capacity(len * 2);
    let mut i = 0;

    let has_silent_e = len >= 4
        && bytes[len - 1] == b'e'
        && !is_vowel(bytes[len - 2])
        && is_vowel(bytes[len - 3]);

    while i < len {
        let rest = &clean[i..];

        if rest == "tion" {
            out.push_str("ʃən");
            break;
        }
        if rest == "sion" {
            out.push_str("ʒən");
            break;
        }
        if rest == "ing" && i > 1 {
            out.push_str("ɪŋ");
            break;
        }
        if rest == "ed" && i > 1 {
            let prev = bytes[i - 1];
            if prev == b't' || prev == b'd' {
                out.push_str("ɪd");
            } else if matches!(prev, b'p' | b'k' | b'f' | b's') {
                out.push('t');
            } else {
                out.push('d');
            }
            break;
        }
        if rest.starts_with("ough") {
            out.push('O');
            i += 4;
            continue;
        }
        if rest.starts_with("igh") {
            out.push('I');
            i += 3;
            continue;
        }
        if rest.starts_with("ch") {
            out.push('ʧ');
            i += 2;
            continue;
        }
        if rest.starts_with("sh") {
            out.push('ʃ');
            i += 2;
            continue;
        }
        if rest.starts_with("th") {
            out.push(if i == 0 { 'θ' } else { 'ð' });
            i += 2;
            continue;
        }
        if rest.starts_with("ph") {
            out.push('f');
            i += 2;
            continue;
        }
        if rest.starts_with("wh") {
            out.push('w');
            i += 2;
            continue;
        }
        if rest.starts_with("qu") {
            out.push_str("kw");
            i += 2;
            continue;
        }
        if rest.starts_with("ck") {
            out.push('k');
            i += 2;
            continue;
        }
        if rest.starts_with("ng") {
            out.push('ŋ');
            i += 2;
            continue;
        }
        if rest.starts_with("ee") || rest.starts_with("ea") {
            out.push_str("iː");
            i += 2;
            continue;
        }
        if rest.starts_with("oo") {
            out.push_str("uː");
            i += 2;
            continue;
        }
        if rest.starts_with("ai") || rest.starts_with("ay") {
            out.push('A');
            i += 2;
            continue;
        }
        if rest.starts_with("oa") || rest.starts_with("ow") {
            out.push('O');
            i += 2;
            continue;
        }
        if rest.starts_with("ou") {
            out.push('W');
            i += 2;
            continue;
        }
        if rest.starts_with("er") || rest.starts_with("ir") || rest.starts_with("ur") {
            out.push_str("ɜːɹ");
            i += 2;
            continue;
        }
        if rest.starts_with("ar") {
            out.push_str("ɑːɹ");
            i += 2;
            continue;
        }
        if rest.starts_with("or") {
            out.push_str("ɔːɹ");
            i += 2;
            continue;
        }

        if has_silent_e && i == len - 1 {
            break;
        }

        let ch = bytes[i];
        if i + 1 < len && bytes[i + 1] == ch && !is_vowel(ch) {
            i += 1;
        }

        let next = bytes.get(i + 1).copied();
        let is_long_vowel = has_silent_e && i == len - 3;

        let mapped = match ch {
            b'a' => {
                if is_long_vowel {
                    "A"
                } else {
                    "æ"
                }
            }
            b'b' => "b",
            b'c' => {
                if matches!(next, Some(b'e' | b'i' | b'y')) {
                    "s"
                } else {
                    "k"
                }
            }
            b'd' => "d",
            b'e' => {
                if is_long_vowel {
                    "iː"
                } else if i == len - 1 {
                    "i"
                } else {
                    "ɛ"
                }
            }
            b'f' => "f",
            b'g' => {
                if matches!(next, Some(b'e' | b'i' | b'y')) {
                    "ʤ"
                } else {
                    "ɡ"
                }
            }
            b'h' => "h",
            b'i' => {
                if is_long_vowel {
                    "I"
                } else {
                    "ɪ"
                }
            }
            b'j' => "ʤ",
            b'k' => {
                if i == 0 && next == Some(b'n') {
                    ""
                } else {
                    "k"
                }
            }
            b'l' => "l",
            b'm' => "m",
            b'n' => "n",
            b'o' => {
                if is_long_vowel {
                    "O"
                } else {
                    "ɑ"
                }
            }
            b'p' => "p",
            b'q' => "k",
            b'r' => "ɹ",
            b's' => {
                if i == len - 1 && i > 0 && is_voiced_ending(bytes[i - 1]) {
                    "z"
                } else {
                    "s"
                }
            }
            b't' => "t",
            b'u' => {
                if is_long_vowel {
                    "juː"
                } else {
                    "ʌ"
                }
            }
            b'v' => "v",
            b'w' => "w",
            b'x' => "ks",
            b'y' => {
                if i == 0 {
                    "j"
                } else if i == len - 1 {
                    "i"
                } else {
                    "ɪ"
                }
            }
            b'z' => "z",
            b'0'..=b'9' => digit_to_english_ipa(ch as char),
            _ => "",
        };
        out.push_str(mapped);
        i += 1;
    }

    if out.is_empty() {
        "ə".to_string()
    } else {
        out
    }
}

fn phonemize_german_word(word: &str) -> String {
    let lower = word.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let cur = chars[i];
        let next = chars.get(i + 1).copied();
        let next2 = chars.get(i + 2).copied();
        if cur == 's' && next == Some('c') && next2 == Some('h') {
            out.push('ʃ');
            i += 3;
            continue;
        }
        if cur == 'c' && next == Some('h') {
            out.push('x');
            i += 2;
            continue;
        }
        if cur == 'e' && next == Some('i') {
            out.push('I');
            i += 2;
            continue;
        }
        if cur == 'i' && next == Some('e') {
            out.push_str("iː");
            i += 2;
            continue;
        }
        if (cur == 'e' && next == Some('u')) || (cur == 'ä' && next == Some('u')) {
            out.push_str("ɔʏ");
            i += 2;
            continue;
        }
        let s = match cur {
            'ä' => "ɛ",
            'ö' => "ø",
            'ü' => "y",
            'ß' => "s",
            'w' => "v",
            'v' => "f",
            'z' => "ts",
            'j' => "j",
            'r' => "ʁ",
            'a' => "a",
            'e' => "ɛ",
            'i' => "ɪ",
            'o' => "ɔ",
            'u' => "ʊ",
            _ if cur.is_ascii_alphabetic() => {
                out.push(cur);
                i += 1;
                continue;
            }
            _ => "",
        };
        out.push_str(s);
        i += 1;
    }
    if out.is_empty() {
        "ə".to_string()
    } else {
        out
    }
}

fn phonemize_romance_word(word: &str, lang: &str) -> String {
    let lower = word.to_lowercase();
    let mut out = String::new();
    let chars: Vec<char> = lower.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if c == 'c' && next == Some('h') {
            out.push_str(if lang == "it" { "k" } else { "ʧ" });
            i += 2;
            continue;
        }
        if c == 'l' && next == Some('l') && lang == "es" {
            out.push('ʝ');
            i += 2;
            continue;
        }
        if c == 'ñ' {
            out.push('ɲ');
            i += 1;
            continue;
        }
        let mapped = match c {
            'a' | 'á' | 'à' | 'ã' => "a",
            'e' | 'é' | 'ê' => "e",
            'i' | 'í' => "i",
            'o' | 'ó' | 'õ' => "o",
            'u' | 'ú' | 'ü' => "u",
            'j' => {
                if lang == "es" {
                    "x"
                } else {
                    "ʒ"
                }
            }
            'h' => "",
            'r' => "ɾ",
            'v' => {
                if lang == "es" {
                    "β"
                } else {
                    "v"
                }
            }
            'c' if matches!(next, Some('e' | 'i' | 'é' | 'í')) => {
                if lang == "it" {
                    "ʧ"
                } else {
                    "s"
                }
            }
            'c' => "k",
            _ if c.is_ascii_alphabetic() => {
                out.push(c);
                i += 1;
                continue;
            }
            _ => "",
        };
        out.push_str(mapped);
        i += 1;
    }
    if out.is_empty() {
        "a".to_string()
    } else {
        out
    }
}

fn phonemize_french_word(word: &str) -> String {
    let lower = word.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if c == 'o' && next == Some('u') {
            out.push('u');
            i += 2;
            continue;
        }
        if c == 'c' && next == Some('h') {
            out.push('ʃ');
            i += 2;
            continue;
        }
        if c == 'e' && next == Some('a') && chars.get(i + 2).copied() == Some('u') {
            out.push('o');
            i += 3;
            continue;
        }
        let mapped = match c {
            'é' | 'è' | 'ê' => "e",
            'à' | 'â' | 'a' => "a",
            'î' | 'ï' | 'i' => "i",
            'ô' | 'o' => "o",
            'û' | 'u' => "y",
            'ç' => "s",
            'r' => "ʁ",
            'j' => "ʒ",
            'h' => "",
            _ if c.is_ascii_alphabetic() => {
                out.push(c);
                i += 1;
                continue;
            }
            _ => "",
        };
        out.push_str(mapped);
        i += 1;
    }
    if out.is_empty() {
        "ə".to_string()
    } else {
        out
    }
}

fn devanagari_consonant_ipa(ch: char, with_nukta: bool) -> Option<&'static str> {
    if with_nukta {
        match ch {
            'क' => return Some("q"),
            'ख' => return Some("x"),
            'ग' => return Some("ɣ"),
            'ज' => return Some("z"),
            'ड' => return Some("ɽ"),
            'ढ' => return Some("ɽʰ"),
            'फ' => return Some("f"),
            'य' => return Some("j"),
            _ => {}
        }
    }
    match ch {
        'क' => Some("k"),
        'ख' => Some("kʰ"),
        'ग' => Some("ɡ"),
        'घ' => Some("ɡʰ"),
        'ङ' => Some("ŋ"),
        'च' => Some("ʧ"),
        'छ' => Some("ʧʰ"),
        'ज' => Some("ʤ"),
        'झ' => Some("ʤʰ"),
        'ञ' => Some("ɲ"),
        'ट' => Some("ʈ"),
        'ठ' => Some("ʈʰ"),
        'ड' => Some("ɖ"),
        'ढ' => Some("ɖʰ"),
        'ण' => Some("ɳ"),
        'त' => Some("t"),
        'थ' => Some("tʰ"),
        'द' => Some("d"),
        'ध' => Some("dʰ"),
        'न' | 'ऩ' => Some("n"),
        'प' => Some("p"),
        'फ' => Some("pʰ"),
        'ब' => Some("b"),
        'भ' => Some("bʰ"),
        'म' => Some("m"),
        'य' | 'य़' => Some("j"),
        'र' | 'ऱ' => Some("ɾ"),
        'ल' | 'ळ' | 'ऴ' => Some("l"),
        'व' => Some("ʋ"),
        'श' => Some("ʃ"),
        'ष' => Some("ʂ"),
        'स' => Some("s"),
        'ह' => Some("h"),
        '\u{0958}' => Some("q"), // क़ precomposed NFC
        '\u{0959}' => Some("x"), // ख़
        '\u{095A}' => Some("ɣ"), // ग़
        '\u{095B}' => Some("z"), // ज़
        '\u{095C}' => Some("ɽ"), // ड़
        '\u{095D}' => Some("ɽʰ"), // ढ़
        '\u{095E}' => Some("f"), // फ़
        _ => None,
    }
}

fn devanagari_matra_ipa(ch: char) -> Option<&'static str> {
    match ch {
        'ा' => Some("ɑː"),
        'ि' => Some("ɪ"),
        'ी' => Some("iː"),
        'ु' => Some("ʊ"),
        'ू' => Some("uː"),
        'ृ' => Some("ɾɪ"),
        'े' => Some("eː"),
        'ै' | 'ॅ' => Some("ɛː"),
        'ो' => Some("oː"),
        'ौ' | 'ॉ' => Some("ɔː"),
        _ => None,
    }
}

fn devanagari_independent_vowel_ipa(ch: char) -> Option<&'static str> {
    match ch {
        'अ' => Some("ə"),
        'आ' => Some("ɑː"),
        'इ' => Some("ɪ"),
        'ई' => Some("iː"),
        'उ' => Some("ʊ"),
        'ऊ' => Some("uː"),
        'ऋ' => Some("ɾɪ"),
        'ए' => Some("eː"),
        'ऐ' | 'ऍ' => Some("ɛː"),
        'ओ' => Some("oː"),
        'औ' | 'ऑ' => Some("ɔː"),
        _ => None,
    }
}

fn phonemize_hindi_word(word: &str) -> String {
    let chars: Vec<char> = word.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(len * 3);
    let mut i = 0_usize;
    let mut consonant_count = 0_usize;

    while i < len {
        let ch = chars[i];
        if let Some(vow) = devanagari_independent_vowel_ipa(ch) {
            out.push_str(vow);
            i += 1;
            continue;
        }
        if ch == '्' {
            i += 1;
            continue;
        }
        if ch == 'ं' || ch == 'ँ' {
            out.push('\u{0303}');
            i += 1;
            continue;
        }
        if ch == 'ः' {
            out.push('h');
            i += 1;
            continue;
        }
        if let Some(matra) = devanagari_matra_ipa(ch) {
            out.push_str(matra);
            i += 1;
            continue;
        }

        let has_nukta = chars.get(i + 1) == Some(&'़');
        if let Some(cons) = devanagari_consonant_ipa(ch, has_nukta) {
            consonant_count += 1;
            out.push_str(cons);
            let mut next_idx = i + if has_nukta { 2 } else { 1 };

            if let Some(&next_ch) = chars.get(next_idx) {
                if next_ch == '्' {
                    next_idx += 1;
                    i = next_idx;
                    continue;
                }
                if let Some(matra) = devanagari_matra_ipa(next_ch) {
                    out.push_str(matra);
                    next_idx += 1;
                    i = next_idx;
                    continue;
                }
            }

            // Inherent schwa (a) with standard Hindi word-final schwa deletion on polysyllabic words
            let at_word_end = next_idx >= len
                || (next_idx + 1 == len && matches!(chars[next_idx], 'ं' | 'ँ'));
            let preceded_by_halant = i >= 1 && chars[i - 1] == '्';
            if !(at_word_end && consonant_count > 1 && !preceded_by_halant) {
                out.push('ə');
            }
            i = next_idx;
            continue;
        }

        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if ('०'..='९').contains(&ch) {
            let ascii_digit = char::from_u32(('0' as u32) + (ch as u32 - '०' as u32)).unwrap_or('0');
            out.push_str(digit_to_english_ipa(ascii_digit));
        }
        i += 1;
    }

    if out.is_empty() {
        "ə".to_string()
    } else {
        out
    }
}

fn phonemize_cjk_romanized(word: &str) -> String {
    let mut out = String::new();
    for ch in word.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else {
            let code = u32::from(ch);
            const CONS: [&str; 8] = ["k", "s", "t", "n", "h", "m", "j", "ɾ"];
            const VOWS: [&str; 5] = ["a", "i", "u", "e", "o"];
            out.push_str(CONS[(code as usize) % CONS.len()]);
            out.push_str(VOWS[((code >> 3) as usize) % VOWS.len()]);
        }
    }
    if out.is_empty() {
        "a".to_string()
    } else {
        out
    }
}

fn is_vowel(b: u8) -> bool {
    matches!(b, b'a' | b'e' | b'i' | b'o' | b'u' | b'y')
}

fn is_voiced_ending(b: u8) -> bool {
    is_vowel(b) || matches!(b, b'b' | b'd' | b'g' | b'l' | b'm' | b'n' | b'r' | b'v')
}

fn estimate_phoneme_weight(tokens: &[String]) -> u32 {
    let mut w = 0_u32;
    for t in tokens {
        if t == "ˈ" || t == "ˌ" {
            continue;
        }
        w += 1;
    }
    w.max(1)
}

fn build_kokoro_phoneme_vocab() -> HashMap<String, i64> {
    let mut map = HashMap::with_capacity(KOKORO_V1_VOCAB_PAIRS.len());
    for &(sym, id) in KOKORO_V1_VOCAB_PAIRS {
        map.insert(sym.to_string(), id);
    }
    map
}

fn build_english_saas_lexicon() -> HashMap<String, String> {
    const ENTRIES: &[(&str, &str)] = &[
        ("a", "ə"),
        ("account", "əkˈWnt"),
        ("action", "ˈækʃən"),
        ("add", "ˈæd"),
        ("all", "ˈɔːl"),
        ("an", "æn"),
        ("and", "ænd"),
        ("app", "ˈæp"),
        ("approve", "əpɹˈuːv"),
        ("are", "ˈɑːɹ"),
        ("as", "æz"),
        ("at", "æt"),
        ("audio", "ˈɔːdiO"),
        ("audit", "ˈɔːdɪt"),
        ("back", "bˈæk"),
        ("bags", "bˈæɡz"),
        ("be", "bˈiː"),
        ("book", "bˈʊk"),
        ("button", "bˈʌtən"),
        ("by", "bˈI"),
        ("can", "kˈæn"),
        ("cancel", "kˈænsəl"),
        ("caption", "kˈæpʃən"),
        ("captions", "kˈæpʃənz"),
        ("cement", "səmˈɛnt"),
        ("change", "ʧˈAnʤ"),
        ("check", "ʧˈɛk"),
        ("choose", "ʧˈuːz"),
        ("click", "klˈɪk"),
        ("close", "klˈOz"),
        ("code", "kˈOd"),
        ("commit", "kəmˈɪt"),
        ("confirm", "kənfˈɜːɹm"),
        ("continue", "kəntˈɪnjuː"),
        ("copy", "kˈɑpi"),
        ("create", "kɹiˈAt"),
        ("crore", "kɹˈɔːɹ"),
        ("dashboard", "dˈæʃbɔːɹd"),
        ("data", "dˈAtə"),
        ("default", "dɪfˈɔːlt"),
        ("delete", "dɪlˈiːt"),
        ("demo", "dˈɛmO"),
        ("dollars", "dˈɑləɹz"),
        ("download", "dˈWnlOd"),
        ("edit", "ˈɛdɪt"),
        ("email", "ˈiːmAl"),
        ("enable", "ɪnˈAbəl"),
        ("enter", "ˈɛntəɹ"),
        ("export", "ˈɛkspɔːɹt"),
        ("file", "fˈIl"),
        ("filter", "fˈɪltəɹ"),
        ("for", "fˈɔːɹ"),
        ("form", "fˈɔːɹm"),
        ("from", "fɹˈʌm"),
        ("get", "ɡˈɛt"),
        ("go", "ɡˈO"),
        ("hash", "hˈæʃ"),
        ("hello", "həlˈO"),
        ("help", "hˈɛlp"),
        ("here", "hˈɪəɹ"),
        ("home", "hˈOm"),
        ("in", "ˈɪn"),
        ("input", "ˈɪnpʊt"),
        ("install", "ɪnstˈɔːl"),
        ("into", "ˈɪntuː"),
        ("invoice", "ˈɪnvYs"),
        ("is", "ˈɪz"),
        ("it", "ˈɪt"),
        ("kaccha", "kˈʌʧə"),
        ("key", "kˈiː"),
        ("kolkata", "kOlkˈɑtə"),
        ("lakh", "lˈæk"),
        ("list", "lˈɪst"),
        ("load", "lˈOd"),
        ("local", "lˈOkəl"),
        ("login", "lˈɔɡɪn"),
        ("menu", "mˈɛnjuː"),
        ("modal", "mˈOdəl"),
        ("model", "mˈɑdəl"),
        ("more", "mˈɔːɹ"),
        ("name", "nˈAm"),
        ("new", "njˈuː"),
        ("next", "nˈɛkst"),
        ("no", "nˈO"),
        ("not", "nˈɑt"),
        ("now", "nˈW"),
        ("of", "ˈʌv"),
        ("on", "ˈɑn"),
        ("one", "wˈʌn"),
        ("open", "ˈOpən"),
        ("operator", "ˈɑpəɹAtəɹ"),
        ("or", "ˈɔːɹ"),
        ("output", "ˈWtpʊt"),
        ("page", "pˈAʤ"),
        ("paise", "pˈIsA"),
        ("panel", "pˈænəl"),
        ("password", "pˈæswɜːɹd"),
        ("paste", "pˈAst"),
        ("play", "plˈA"),
        ("point", "pˈYnt"),
        ("preview", "pɹˈiːvjuː"),
        ("profile", "pɹˈOfIl"),
        ("project", "pɹˈɑʤɛkt"),
        ("ready", "ɹˈɛdi"),
        ("record", "ɹɪkˈɔːɹd"),
        ("recorder", "ɹɪkˈɔːɹdəɹ"),
        ("render", "ɹˈɛndəɹ"),
        ("riya", "ɹˈiːə"),
        ("run", "ɹˈʌn"),
        ("rupees", "ɹuːpˈiːz"),
        ("save", "sˈAv"),
        ("say", "sˈA"),
        ("scene", "sˈiːn"),
        ("screen", "skɹˈiːn"),
        ("search", "sˈɜːɹʧ"),
        ("select", "səlˈɛkt"),
        ("session", "sˈɛʃən"),
        ("settings", "sˈɛtɪŋz"),
        ("share", "ʃˈɛəɹ"),
        ("show", "ʃˈO"),
        ("sign", "sˈIn"),
        ("start", "stˈɑːɹt"),
        ("step", "stˈɛp"),
        ("stop", "stˈɑp"),
        ("studio", "stjˈuːdiO"),
        ("submit", "səbmˈɪt"),
        ("tab", "tˈæb"),
        ("team", "tˈiːm"),
        ("test", "tˈɛst"),
        ("text", "tˈɛkst"),
        ("the", "ðə"),
        ("then", "ðˈɛn"),
        ("this", "ðˈɪs"),
        ("time", "tˈIm"),
        ("to", "tˈuː"),
        ("toggle", "tˈɑɡəl"),
        ("token", "tˈOkən"),
        ("total", "tˈOtəl"),
        ("track", "tɹˈæk"),
        ("traders", "tɹˈAdəɹz"),
        ("truck", "tɹˈʌk"),
        ("type", "tˈIp"),
        ("update", "ˈʌpdAt"),
        ("upload", "ˈʌplOd"),
        ("user", "jˈuːzəɹ"),
        ("video", "vˈɪdiO"),
        ("view", "vjˈuː"),
        ("voice", "vˈYs"),
        ("watch", "wˈɑʧ"),
        ("welcome", "wˈɛlkəm"),
        ("window", "wˈɪndO"),
        ("with", "wˈɪð"),
        ("workflow", "wˈɜːɹkflO"),
        ("workspace", "wˈɜːɹkspAs"),
        ("world", "wˈɜːɹld"),
        ("you", "jˈuː"),
        ("your", "jˈɔːɹ"),
        ("zoom", "zˈuːm"),
    ];
    let mut map = HashMap::with_capacity(ENTRIES.len());
    for &(k, v) in ENTRIES {
        map.insert(k.to_string(), v.to_string());
    }
    map
}
