use std::collections::HashMap;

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

/// Pure-Rust permissive lexicon and rule-based grapheme-to-phoneme (G2P) engine.
///
/// Uses CMUdict-style English pronunciation rules + built-in SaaS/UI lexicon and
/// permissive secondary-locale mappings with zero copyleft/GPL external phonemizer binaries.
#[derive(Debug, Clone)]
pub struct PermissivePhonemizer {
    vocab: HashMap<&'static str, i64>,
    lexicon: HashMap<&'static str, &'static str>,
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
        }
    }

    /// Converts `text` in `locale` (e.g. `"en-US"`, `"de-DE"`, `"es-ES"`, `"fr-FR"`, `"hi-IN"`)
    /// into deterministic IPA phoneme strings and Kokoro-compatible token IDs.
    pub fn phonemize(&self, text: &str, locale: &str) -> PhonemeResult {
        let normalized_locale = normalize_locale_lang(locale);
        let mut all_tokens: Vec<String> = Vec::new();
        let mut all_ids: Vec<i64> = Vec::new();
        let mut words_out: Vec<WordPhonemes> = Vec::new();
        let mut ipa_parts: Vec<String> = Vec::new();

        // Kokoro expects BOS/EOS pad token 0 surrounding phoneme token IDs.
        all_ids.push(0);

        for raw_chunk in text.split_whitespace() {
            let (leading_punct, core, trailing_punct) = split_punctuation(raw_chunk);

            for ch in leading_punct.chars() {
                if let Some(p) = map_punctuation(ch) {
                    let s = p.to_string();
                    all_ids.push(self.vocab_id(&s));
                    all_tokens.push(s.clone());
                    ipa_parts.push(s);
                }
            }

            if !core.is_empty() {
                let ipa = match normalized_locale {
                    "en" => self.phonemize_english_word(core),
                    "de" => phonemize_german_word(core),
                    "es" | "pt" | "it" => phonemize_romance_word(core, normalized_locale),
                    "fr" => phonemize_french_word(core),
                    "hi" => phonemize_hindi_word(core),
                    "ja" | "ko" | "zh" => phonemize_cjk_romanized(core),
                    _ => self.phonemize_english_word(core),
                };

                let tokens = split_ipa_tokens(&ipa);
                let mut token_ids = Vec::with_capacity(tokens.len());
                for tok in &tokens {
                    let id = self.vocab_id(tok);
                    token_ids.push(id);
                    all_ids.push(id);
                    all_tokens.push(tok.clone());
                }

                let weight = estimate_phoneme_weight(&tokens);
                ipa_parts.push(ipa.clone());
                words_out.push(WordPhonemes {
                    word: core.to_string(),
                    ipa,
                    tokens,
                    token_ids,
                    estimated_weight: weight,
                });
            }

            for ch in trailing_punct.chars() {
                if let Some(p) = map_punctuation(ch) {
                    let s = p.to_string();
                    all_ids.push(self.vocab_id(&s));
                    all_tokens.push(s.clone());
                    ipa_parts.push(s);
                }
            }

            all_tokens.push(" ".to_string());
            all_ids.push(self.vocab_id(" "));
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

    pub fn vocab_id(&self, token: &str) -> i64 {
        if let Some(&id) = self.vocab.get(token) {
            return id;
        }
        let first = token.chars().next().unwrap_or('ə');
        // Deterministic fallback mapping into printable IPA range [16..160].
        16 + (u32::from(first) % 144) as i64
    }

    fn phonemize_english_word(&self, raw: &str) -> String {
        let lower = raw.to_ascii_lowercase();
        if let Some(&ipa) = self.lexicon.get(lower.as_str()) {
            return ipa.to_string();
        }

        // Handle pure integers cleanly.
        if raw.chars().all(|c| c.is_ascii_digit()) {
            return raw
                .chars()
                .map(digit_to_english_ipa)
                .collect::<Vec<_>>()
                .join(" ");
        }

        // Handle ALL-CAPS short acronyms letter-by-letter (e.g. API, URL, SDK, UI, CSV).
        if raw.len() >= 2 && raw.len() <= 5 && raw.chars().all(|c| c.is_ascii_uppercase()) {
            return raw
                .chars()
                .map(letter_name_ipa)
                .collect::<Vec<_>>()
                .join("");
        }

        apply_english_g2p_rules(&lower)
    }
}

fn normalize_locale_lang(locale: &str) -> &str {
    locale
        .split(['-', '_'])
        .next()
        .unwrap_or("en")
        .trim()
        .to_ascii_lowercase()
        .leak_free_lang()
}

trait LeakFreeLang {
    fn leak_free_lang(&self) -> &'static str;
}

impl LeakFreeLang for str {
    fn leak_free_lang(&self) -> &'static str {
        match self {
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
}

fn split_punctuation(raw: &str) -> (&str, &str, &str) {
    let start = raw
        .find(|c: char| c.is_alphanumeric())
        .unwrap_or(raw.len());
    let end = raw
        .rfind(|c: char| c.is_alphanumeric())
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
        '.' | ',' | '!' | '?' | ';' | ':' | '—' | '-' => Some(ch),
        '।' => Some('.'),
        _ => None,
    }
}

fn digit_to_english_ipa(d: char) -> &'static str {
    match d {
        '0' => "zˈɪəɹoʊ",
        '1' => "wˈʌn",
        '2' => "tˈuː",
        '3' => "θɹˈiː",
        '4' => "fˈɔːɹ",
        '5' => "fˈaɪv",
        '6' => "sˈɪks",
        '7' => "sˈɛvən",
        '8' => "ˈeɪt",
        '9' => "nˈaɪn",
        _ => "",
    }
}

fn letter_name_ipa(c: char) -> &'static str {
    match c.to_ascii_uppercase() {
        'A' => "ˈeɪ",
        'B' => "bˈiː",
        'C' => "sˈiː",
        'D' => "dˈiː",
        'E' => "ˈiː",
        'F' => "ˈɛf",
        'G' => "dʒˈiː",
        'H' => "ˈeɪtʃ",
        'I' => "ˈaɪ",
        'J' => "dʒˈeɪ",
        'K' => "kˈeɪ",
        'L' => "ˈɛl",
        'M' => "ˈɛm",
        'N' => "ˈɛn",
        'O' => "ˈoʊ",
        'P' => "pˈiː",
        'Q' => "kjˈuː",
        'R' => "ˈɑːɹ",
        'S' => "ˈɛs",
        'T' => "tˈiː",
        'U' => "jˈuː",
        'V' => "vˈiː",
        'W' => "dˈʌbəljuː",
        'X' => "ˈɛks",
        'Y' => "wˈaɪ",
        'Z' => "zˈiː",
        _ => "",
    }
}

fn apply_english_g2p_rules(word: &str) -> String {
    let bytes = word.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len * 2);
    let mut i = 0;

    let has_silent_e = len >= 4
        && bytes[len - 1] == b'e'
        && !is_vowel(bytes[len - 2])
        && is_vowel(bytes[len - 3]);

    while i < len {
        let rest = &word[i..];

        // Multi-character suffix / digraph rules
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
            out.push_str("oʊ");
            i += 4;
            continue;
        }
        if rest.starts_with("igh") {
            out.push_str("aɪ");
            i += 3;
            continue;
        }
        if rest.starts_with("ch") {
            out.push_str("tʃ");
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
            out.push_str("eɪ");
            i += 2;
            continue;
        }
        if rest.starts_with("oa") || rest.starts_with("ow") {
            out.push_str("oʊ");
            i += 2;
            continue;
        }
        if rest.starts_with("ou") {
            out.push_str("aʊ");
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

        // Silent trailing 'e'
        if has_silent_e && i == len - 1 {
            break;
        }

        let ch = bytes[i];
        // Collapse consecutive identical consonants
        if i + 1 < len && bytes[i + 1] == ch && !is_vowel(ch) {
            i += 1;
        }

        let next = bytes.get(i + 1).copied();
        let is_long_vowel = has_silent_e && i == len - 3;

        let mapped = match ch {
            b'a' => {
                if is_long_vowel {
                    "eɪ"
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
                    "dʒ"
                } else {
                    "ɡ"
                }
            }
            b'h' => "h",
            b'i' => {
                if is_long_vowel {
                    "aɪ"
                } else {
                    "ɪ"
                }
            }
            b'j' => "dʒ",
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
                    "oʊ"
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
            out.push_str("aɪ");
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
    if out.is_empty() { "ə".to_string() } else { out }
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
            out.push_str(if lang == "it" { "k" } else { "tʃ" });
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
                    "tʃ"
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
    if out.is_empty() { "a".to_string() } else { out }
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
    if out.is_empty() { "ə".to_string() } else { out }
}

fn phonemize_hindi_word(word: &str) -> String {
    let mut out = String::new();
    for ch in word.chars() {
        let mapped = match ch {
            'अ' => "ə",
            'आ' | 'ा' => "aː",
            'इ' | 'ि' => "ɪ",
            'ई' | 'ी' => "iː",
            'उ' | 'ु' => "ʊ",
            'ऊ' | 'ू' => "uː",
            'ए' | 'े' => "eː",
            'ऐ' | 'ै' => "ɛː",
            'ओ' | 'ो' => "oː",
            'औ' | 'ौ' => "ɔː",
            'क' => "kə",
            'ख' => "kʰə",
            'ग' => "ɡə",
            'च' => "tʃə",
            'ज' => "dʒə",
            'ट' | 'त' => "tə",
            'ड' | 'द' => "də",
            'न' | 'ण' => "nə",
            'प' => "pə",
            'फ' => "pʰə",
            'ब' => "bə",
            'भ' => "bʰə",
            'म' => "mə",
            'य' => "jə",
            'र' => "ɾə",
            'ल' => "lə",
            'व' => "ʋə",
            'श' | 'ष' => "ʃə",
            'स' => "sə",
            'ह' => "ɦə",
            '्' => "",
            'ं' | 'ँ' => "̃",
            _ if ch.is_ascii_alphanumeric() => {
                out.push(ch.to_ascii_lowercase());
                continue;
            }
            _ => "ə",
        };
        out.push_str(mapped);
    }
    if out.is_empty() { "ə".to_string() } else { out }
}

fn phonemize_cjk_romanized(word: &str) -> String {
    let mut out = String::new();
    for ch in word.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else {
            // Deterministic CV syllable mapping for non-ASCII CJK characters.
            let code = u32::from(ch);
            const CONS: [&str; 8] = ["k", "s", "t", "n", "h", "m", "j", "ɾ"];
            const VOWS: [&str; 5] = ["a", "i", "u", "e", "o"];
            out.push_str(CONS[(code as usize) % CONS.len()]);
            out.push_str(VOWS[((code >> 3) as usize) % VOWS.len()]);
        }
    }
    if out.is_empty() { "a".to_string() } else { out }
}

fn is_vowel(b: u8) -> bool {
    matches!(b, b'a' | b'e' | b'i' | b'o' | b'u' | b'y')
}

fn is_voiced_ending(b: u8) -> bool {
    is_vowel(b) || matches!(b, b'b' | b'd' | b'g' | b'l' | b'm' | b'n' | b'r' | b'v')
}

fn split_ipa_tokens(ipa: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = ipa.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(&next) = chars.get(i + 1) {
            // Keep tie/length/rhotic modifiers attached cleanly as single tokens when in vocab.
            if matches!(next, 'ː' | 'ʰ' | '̃') {
                let mut combined = String::new();
                combined.push(ch);
                combined.push(next);
                tokens.push(combined);
                i += 2;
                continue;
            }
        }
        tokens.push(ch.to_string());
        i += 1;
    }
    tokens
}

fn estimate_phoneme_weight(tokens: &[String]) -> u32 {
    let mut w = 0_u32;
    for t in tokens {
        if t == "ˈ" || t == "ˌ" {
            continue;
        }
        w += if t.contains('ː') { 2 } else { 1 };
    }
    w.max(1)
}

fn build_kokoro_phoneme_vocab() -> HashMap<&'static str, i64> {
    // Standard Kokoro-82M IPA symbol table subset covering English + multilingual IPA + punctuation.
    let symbols = [
        "$", ";", ":", ",", ".", "!", "?", "—", "…", "\"", "(", ")", "“", "”", " ",
        "A", "I", "O", "Q", "S", "T", "W", "Y", "ᵊ", "a", "b", "c", "d", "e", "f", "h", "i",
        "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
        "ɑ", "ɐ", "ɒ", "æ", "β", "ɔ", "ɕ", "ç", "ɖ", "ð", "ʤ", "ə", "ɚ", "ɛ", "ɜ", "ɟ", "ɡ",
        "ɥ", "ɨ", "ɪ", "ʝ", "ɯ", "ɰ", "ŋ", "ɳ", "ɲ", "ɴ", "ø", "ɸ", "θ", "œ", "ɹ", "ɾ", "ɻ",
        "ʁ", "ɽ", "ʂ", "ʃ", "ʈ", "ʧ", "ʊ", "ʋ", "ʌ", "ɣ", "ɤ", "χ", "ʎ", "ʒ", "ʔ", "ˈ", "ˌ",
        "ː", "ʰ", "ʲ", "↓", "→", "↗", "↘", "ᵻ", "aː", "iː", "uː", "eː", "oː", "ɔː", "ɜː", "ɑː",
    ];
    let mut map = HashMap::with_capacity(symbols.len());
    for (idx, sym) in symbols.iter().enumerate() {
        map.insert(*sym, idx as i64);
    }
    map
}

fn build_english_saas_lexicon() -> HashMap<&'static str, &'static str> {
    HashMap::from([
        ("a", "ə"),
        ("account", "əkˈaʊnt"),
        ("action", "ˈækʃən"),
        ("add", "ˈæd"),
        ("all", "ˈɔːl"),
        ("an", "æn"),
        ("and", "ænd"),
        ("app", "ˈæp"),
        ("are", "ˈɑːɹ"),
        ("as", "æz"),
        ("at", "æt"),
        ("audio", "ˈɔːdioʊ"),
        ("back", "bˈæk"),
        ("be", "bˈiː"),
        ("button", "bˈʌtən"),
        ("by", "bˈaɪ"),
        ("can", "kˈæn"),
        ("cancel", "kˈænsəl"),
        ("caption", "kˈæpʃən"),
        ("captions", "kˈæpʃənz"),
        ("change", "tʃˈeɪndʒ"),
        ("check", "tʃˈɛk"),
        ("choose", "tʃˈuːz"),
        ("click", "klˈɪk"),
        ("close", "klˈoʊz"),
        ("code", "kˈoʊd"),
        ("confirm", "kənfˈɜːɹm"),
        ("continue", "kəntˈɪnjuː"),
        ("copy", "kˈɑpi"),
        ("create", "kɹiˈeɪt"),
        ("dashboard", "dˈæʃbɔːɹd"),
        ("data", "dˈeɪtə"),
        ("default", "dɪfˈɔːlt"),
        ("delete", "dɪlˈiːt"),
        ("demo", "dˈɛmoʊ"),
        ("download", "dˈaʊnloʊd"),
        ("edit", "ˈɛdɪt"),
        ("email", "ˈiːmeɪl"),
        ("enable", "ɪnˈeɪbəl"),
        ("enter", "ˈɛntəɹ"),
        ("export", "ˈɛkspɔːɹt"),
        ("file", "fˈaɪl"),
        ("filter", "fˈɪltəɹ"),
        ("for", "fˈɔːɹ"),
        ("form", "fˈɔːɹm"),
        ("from", "fɹˈʌm"),
        ("get", "ɡˈɛt"),
        ("go", "ɡˈoʊ"),
        ("hello", "həlˈoʊ"),
        ("help", "hˈɛlp"),
        ("here", "hˈɪəɹ"),
        ("home", "hˈoʊm"),
        ("in", "ˈɪn"),
        ("input", "ˈɪnpʊt"),
        ("install", "ɪnstˈɔːl"),
        ("into", "ˈɪntuː"),
        ("is", "ˈɪz"),
        ("it", "ˈɪt"),
        ("key", "kˈiː"),
        ("list", "lˈɪst"),
        ("load", "lˈoʊd"),
        ("local", "lˈoʊkəl"),
        ("login", "lˈɔɡɪn"),
        ("menu", "mˈɛnjuː"),
        ("modal", "mˈoʊdəl"),
        ("model", "mˈɑdəl"),
        ("more", "mˈɔːɹ"),
        ("name", "nˈeɪm"),
        ("new", "njˈuː"),
        ("next", "nˈɛkst"),
        ("no", "nˈoʊ"),
        ("not", "nˈɑt"),
        ("now", "nˈaʊ"),
        ("of", "ˈʌv"),
        ("on", "ˈɑn"),
        ("open", "ˈoʊpən"),
        ("or", "ˈɔːɹ"),
        ("output", "ˈaʊtpʊt"),
        ("page", "pˈeɪdʒ"),
        ("panel", "pˈænəl"),
        ("password", "pˈæswɜːɹd"),
        ("paste", "pˈeɪst"),
        ("play", "plˈeɪ"),
        ("preview", "pɹˈiːvjuː"),
        ("profile", "pɹˈoʊfaɪl"),
        ("project", "pɹˈɑdʒɛkt"),
        ("record", "ɹɪkˈɔːɹd"),
        ("recorder", "ɹɪkˈɔːɹdəɹ"),
        ("render", "ɹˈɛndəɹ"),
        ("run", "ɹˈʌn"),
        ("save", "sˈeɪv"),
        ("scene", "sˈiːn"),
        ("screen", "skɹˈiːn"),
        ("search", "sˈɜːɹtʃ"),
        ("select", "səlˈɛkt"),
        ("session", "sˈɛʃən"),
        ("settings", "sˈɛtɪŋz"),
        ("share", "ʃˈɛəɹ"),
        ("show", "ʃˈoʊ"),
        ("sign", "sˈaɪn"),
        ("start", "stˈɑːɹt"),
        ("step", "stˈɛp"),
        ("stop", "stˈɑp"),
        ("studio", "stjˈuːdioʊ"),
        ("submit", "səbmˈɪt"),
        ("tab", "tˈæb"),
        ("team", "tˈiːm"),
        ("test", "tˈɛst"),
        ("text", "tˈɛkst"),
        ("the", "ðə"),
        ("then", "ðˈɛn"),
        ("this", "ðˈɪs"),
        ("time", "tˈaɪm"),
        ("to", "tˈuː"),
        ("toggle", "tˈɑɡəl"),
        ("token", "tˈoʊkən"),
        ("track", "tɹˈæk"),
        ("type", "tˈaɪp"),
        ("update", "ˈʌpdeɪt"),
        ("upload", "ˈʌploʊd"),
        ("user", "jˈuːzəɹ"),
        ("video", "vˈɪdioʊ"),
        ("view", "vjˈuː"),
        ("voice", "vˈɔɪs"),
        ("welcome", "wˈɛlkəm"),
        ("window", "wˈɪndoʊ"),
        ("with", "wˈɪð"),
        ("workflow", "wˈɜːɹkfloʊ"),
        ("workspace", "wˈɜːɹkspeɪs"),
        ("world", "wˈɜːɹld"),
        ("you", "jˈuː"),
        ("your", "jˈɔːɹ"),
        ("zoom", "zˈuːm"),
    ])
}
