//! What JavaScript does with JSON, numbers and strings, for commands whose
//! output has to be the same bytes the TypeScript CLI prints.
//!
//! `serde_json::Value` sorts object keys here (the crate is built without
//! `preserve_order`, and turning that on would reorder the output of every
//! other command), so [`Js`] is an ordered value of its own. Strings are
//! measured and cut in UTF-16 units, as `length` and `slice` do.

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use std::collections::HashMap;
use std::fmt;

/// A JavaScript value that came from, or goes to, JSON.
#[derive(Debug, Clone, PartialEq)]
pub enum Js {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    /// A string that `slice` may have cut inside a surrogate pair.
    Units(Vec<u16>),
    Arr(Vec<Js>),
    Obj(JsObj),
}

/// An object with its keys in the order JavaScript would list them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct JsObj(Vec<(String, Js)>);

impl JsObj {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &str) -> Option<&Js> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(k, _)| k.as_str())
    }

    /// Assign a property: an existing key keeps its place.
    pub fn set(&mut self, key: &str, value: impl Into<Js>) {
        let value = value.into();
        match self.0.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value,
            None => self.0.push((key.to_string(), value)),
        }
    }

    /// `{ ...self, ...other }`
    pub fn spread(&mut self, other: JsObj) {
        for (k, v) in other.0 {
            self.set(&k, v);
        }
    }

    /// Chainable [`JsObj::set`], for writing an object literal.
    pub fn with(mut self, key: &str, value: impl Into<Js>) -> Self {
        self.set(key, value);
        self
    }

    /// Copy a property if it is there: `undefined` is left out of JSON.
    pub fn with_copied(mut self, key: &str, from: &JsObj, name: &str) -> Self {
        if let Some(v) = from.get(name) {
            self.set(key, v.clone());
        }
        self
    }

    /// JavaScript lists keys that are array indexes first, in number order.
    fn ordered(&self) -> Vec<&(String, Js)> {
        let index = |k: &str| {
            k.parse::<u32>()
                .ok()
                .filter(|n| *n != u32::MAX && n.to_string() == k)
        };
        let mut indexed: Vec<(u32, &(String, Js))> = self
            .0
            .iter()
            .filter_map(|e| index(&e.0).map(|n| (n, e)))
            .collect();
        indexed.sort_by_key(|(n, _)| *n);
        indexed
            .into_iter()
            .map(|(_, e)| e)
            .chain(self.0.iter().filter(|e| index(&e.0).is_none()))
            .collect()
    }
}

impl Js {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Js::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Js::Num(n) => Some(*n),
            _ => None,
        }
    }

    pub fn as_obj(&self) -> Option<&JsObj> {
        match self {
            Js::Obj(o) => Some(o),
            _ => None,
        }
    }

    /// `Boolean(value)`
    pub fn truthy(&self) -> bool {
        match self {
            Js::Null => false,
            Js::Bool(b) => *b,
            Js::Num(n) => *n != 0.0 && !n.is_nan(),
            Js::Str(s) => !s.is_empty(),
            Js::Units(u) => !u.is_empty(),
            Js::Arr(_) | Js::Obj(_) => true,
        }
    }

    /// `JSON.stringify(value)`
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, None, 0);
        out
    }

    /// `JSON.stringify(value, null, 2)`
    pub fn stringify_pretty(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, Some(2), 0);
        out
    }

    fn write(&self, out: &mut String, indent: Option<usize>, level: usize) {
        let newline = |out: &mut String, level: usize| {
            if let Some(n) = indent {
                out.push('\n');
                out.extend(std::iter::repeat_n(' ', n * level));
            }
        };
        match self {
            Js::Null => out.push_str("null"),
            Js::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Js::Num(n) if n.is_finite() => out.push_str(&number(*n)),
            Js::Num(_) => out.push_str("null"),
            Js::Str(s) => write_string(out, s),
            Js::Units(u) => write_units(out, u),
            Js::Arr(items) if items.is_empty() => out.push_str("[]"),
            Js::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    item.write(out, indent, level + 1);
                }
                newline(out, level);
                out.push(']');
            }
            Js::Obj(obj) if obj.0.is_empty() => out.push_str("{}"),
            Js::Obj(obj) => {
                out.push('{');
                for (i, (key, value)) in obj.ordered().into_iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    write_string(out, key);
                    out.push(':');
                    if indent.is_some() {
                        out.push(' ');
                    }
                    value.write(out, indent, level + 1);
                }
                newline(out, level);
                out.push('}');
            }
        }
    }
}

/// serde_json escapes the same characters, the same way, as `JSON.stringify`.
fn write_string(out: &mut String, s: &str) {
    out.push_str(&serde_json::Value::from(s).to_string());
}

fn write_units(out: &mut String, units: &[u16]) {
    out.push('"');
    for part in char::decode_utf16(units.iter().copied()) {
        match part {
            Ok(c) => {
                let quoted = serde_json::Value::from(c.to_string()).to_string();
                out.push_str(&quoted[1..quoted.len() - 1]);
            }
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
}

impl From<bool> for Js {
    fn from(v: bool) -> Self {
        Js::Bool(v)
    }
}
impl From<f64> for Js {
    fn from(v: f64) -> Self {
        Js::Num(v)
    }
}
impl From<i64> for Js {
    fn from(v: i64) -> Self {
        Js::Num(v as f64)
    }
}
impl From<u32> for Js {
    fn from(v: u32) -> Self {
        Js::Num(f64::from(v))
    }
}
impl From<usize> for Js {
    fn from(v: usize) -> Self {
        Js::Num(v as f64)
    }
}
impl From<&str> for Js {
    fn from(v: &str) -> Self {
        Js::Str(v.to_string())
    }
}
impl From<String> for Js {
    fn from(v: String) -> Self {
        Js::Str(v)
    }
}
impl From<JsObj> for Js {
    fn from(v: JsObj) -> Self {
        Js::Obj(v)
    }
}
impl<T: Into<Js>> From<Vec<T>> for Js {
    fn from(v: Vec<T>) -> Self {
        Js::Arr(v.into_iter().map(Into::into).collect())
    }
}
impl<T: Into<Js>> From<Option<T>> for Js {
    fn from(v: Option<T>) -> Self {
        v.map_or(Js::Null, Into::into)
    }
}

impl<'de> Deserialize<'de> for Js {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Js;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON value")
            }
            fn visit_unit<E>(self) -> Result<Js, E> {
                Ok(Js::Null)
            }
            fn visit_bool<E>(self, v: bool) -> Result<Js, E> {
                Ok(Js::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Js, E> {
                Ok(Js::Num(v as f64))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Js, E> {
                Ok(Js::Num(v as f64))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Js, E> {
                Ok(Js::Num(v))
            }
            fn visit_str<E>(self, v: &str) -> Result<Js, E> {
                Ok(Js::Str(v.to_string()))
            }
            fn visit_string<E>(self, v: String) -> Result<Js, E> {
                Ok(Js::Str(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Js, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = a.next_element()? {
                    items.push(item);
                }
                Ok(Js::Arr(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Js, A::Error> {
                let mut obj = JsObj::new();
                // To look for each key among all others takes too long when they are many.
                let mut places: HashMap<String, usize> = HashMap::new();
                while let Some((k, v)) = a.next_entry::<String, Js>()? {
                    if obj.0.len() < 64 {
                        obj.set(&k, v);
                        continue;
                    }
                    if places.is_empty() {
                        places = (0..)
                            .zip(&obj.0)
                            .map(|(at, (k, _))| (k.clone(), at))
                            .collect();
                    }
                    match places.get(&k) {
                        Some(at) => obj.0[*at].1 = v,
                        None => {
                            places.insert(k.clone(), obj.0.len());
                            obj.0.push((k, v));
                        }
                    }
                }
                Ok(Js::Obj(obj))
            }
        }
        d.deserialize_any(V)
    }
}

/// What `JSON.parse` made of a text.
pub enum Parsed {
    Value(Js),
    /// `JSON.parse` throws on this too.
    Invalid,
    /// Valid for `JSON.parse`, not for serde_json (a lone surrogate escape, a
    /// number beyond a double, very deep nesting): only JavaScript can answer.
    OnlyJs,
}

/// `JSON.parse(text)`
pub fn parse(text: &str) -> Parsed {
    match serde_json::from_str(text) {
        Ok(v) => Parsed::Value(v),
        Err(e) => {
            let why = e.to_string();
            let only_js = ["surrogate", "hex escape", "out of range", "recursion"]
                .iter()
                .any(|w| why.contains(w));
            if only_js {
                Parsed::OnlyJs
            } else {
                Parsed::Invalid
            }
        }
    }
}

/// `String(n)` for a finite number.
pub fn number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    // Shortest digits that read back as `n`, as "d.ddde±x".
    let sci = format!("{:e}", n.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits = mantissa.replace('.', "");
    let k = digits.len() as i32;
    let point = exp.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        let (a, b) = digits.split_at(point as usize);
        format!("{a}.{b}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { '-' } else { '+' };
        let (a, b) = digits.split_at(1);
        let dot = if b.is_empty() { "" } else { "." };
        format!("{a}{dot}{b}e{sign}{}", e.abs())
    };
    if n < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// `n.toFixed(digits)`: a tie goes up, where Rust rounds it to even.
pub fn to_fixed(n: f64, digits: usize) -> String {
    let exact = format!("{:.60}", n.abs());
    let after = exact.find('.').map_or(exact.len(), |dot| dot + 1 + digits);
    let rest = exact.get(after..).unwrap_or("");
    let tie = rest.starts_with('5') && rest[1..].bytes().all(|b| b == b'0');
    let magnitude = if tie {
        f64::from_bits(n.abs().to_bits() + 1)
    } else {
        n.abs()
    };
    let body = format!("{magnitude:.digits$}");
    if n < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// `Number(text)`
pub fn to_number(text: &str) -> f64 {
    let s = trim(text);
    let radix = |digits: &str, base: u32| {
        let ok = !digits.is_empty() && digits.chars().all(|c| c.is_digit(base));
        if ok {
            u64::from_str_radix(digits, base).map_or(f64::NAN, |n| n as f64)
        } else {
            f64::NAN
        }
    };
    match s.get(..2).unwrap_or(s) {
        "" => 0.0,
        "0x" | "0X" => radix(&s[2..], 16),
        "0o" | "0O" => radix(&s[2..], 8),
        "0b" | "0B" => radix(&s[2..], 2),
        _ => match s {
            "Infinity" | "+Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            // Rust reads words such as "inf" and "nan" as well.
            _ if s.contains(|c: char| c.is_ascii_alphabetic() && c != 'e' && c != 'E') => f64::NAN,
            _ => s.parse().unwrap_or(f64::NAN),
        },
    }
}

/// `s.length`
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`
pub fn head(s: &str, n: usize) -> Vec<u16> {
    s.encode_utf16().take(n).collect()
}

/// A cut string as it reaches a stream: half a pair becomes U+FFFD.
pub fn printed(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `s.trim()`: Unicode white space and U+FEFF, but not U+0085.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.trimStart()`
pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_space)
}

/// `s.trimEnd()`
pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_space)
}

pub fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(text: &str) -> Js {
        match parse(text) {
            Parsed::Value(v) => v,
            _ => panic!("not parsed: {text}"),
        }
    }

    #[test]
    fn json_keeps_the_order_javascript_would() {
        let v = value(r#"{"z":1,"10":"a","a":{"y":[],"b":{}},"2":null,"z":2.50}"#);
        assert_eq!(
            v.stringify(),
            r#"{"2":null,"10":"a","z":2.5,"a":{"y":[],"b":{}}}"#
        );
        assert_eq!(
            value(r#"[{"b":[1,true],"a":"x"}]"#).stringify_pretty(),
            "[\n  {\n    \"b\": [\n      1,\n      true\n    ],\n    \"a\": \"x\"\n  }\n]"
        );
    }

    #[test]
    fn numbers_print_as_in_javascript() {
        for (n, want) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-1.5, "-1.5"),
            (1_798_153_228_605.737_5, "1798153228605.7375"),
            (1e21, "1e+21"),
            (123_456_789_012_345_680_000.0, "123456789012345680000"),
            (1.5e-7, "1.5e-7"),
            (0.000_001, "0.000001"),
            (0.1 + 0.2, "0.30000000000000004"),
        ] {
            assert_eq!(number(n), want);
        }
    }

    #[test]
    fn text_reads_as_a_number_as_in_javascript() {
        for (text, want) in [
            ("", 0.0),
            (" 12\n", 12.0),
            ("123.0", 123.0),
            (".5", 0.5),
            ("1e3", 1000.0),
            ("-1.", -1.0),
            ("0x10", 16.0),
            ("0b11", 3.0),
            ("Infinity", f64::INFINITY),
        ] {
            assert_eq!(to_number(text), want, "{text:?}");
        }
        for text in ["inf", "nan", "12px", "0x", "-0x10", "1_000", "1 2", "日本"] {
            assert!(to_number(text).is_nan(), "{text:?}");
        }
    }

    #[test]
    fn to_fixed_rounds_a_tie_up() {
        assert_eq!(to_fixed(0.03125, 4), "0.0313");
        assert_eq!(to_fixed(0.25, 1), "0.3");
        assert_eq!(to_fixed(1.005, 2), "1.00");
        assert_eq!(to_fixed(0.0, 1), "0.0");
        assert_eq!(to_fixed(12.0, 2), "12.00");
        assert_eq!(to_fixed(-0.25, 1), "-0.3");
    }

    #[test]
    fn strings_are_cut_in_utf16_units() {
        assert_eq!(len("a界😀"), 4);
        let cut = head("a😀b", 2);
        assert_eq!(Js::Units(cut.clone()).stringify(), "\"a\\ud83d\"");
        assert_eq!(printed(&cut), "a\u{fffd}");
        assert_eq!(Js::Units(head("a\"😀", 4)).stringify(), "\"a\\\"😀\"");
        assert_eq!(trim("\u{feff} x\u{a0}\u{85}"), "x\u{a0}\u{85}");
    }

    #[test]
    fn text_only_javascript_can_read_is_told_apart() {
        assert!(matches!(parse(r#"{"a":"\ud83d"}"#), Parsed::OnlyJs));
        assert!(matches!(parse("1e999"), Parsed::OnlyJs));
        assert!(matches!(parse(r#"{"a":"#), Parsed::Invalid));
    }
}
