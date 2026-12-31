//! winit key events to terminal bytes, using Ghostty's encoder.

use ghostty_vt::{
    key::{Action, Encoder, Event, Key, Mods},
    Terminal,
};
use winit::{
    event::{ElementState, KeyEvent},
    keyboard::{Key as Logical, KeyCode, ModifiersState, PhysicalKey},
    platform::modifier_supplement::KeyEventExtModifierSupplement,
};

pub struct Keys {
    encoder: Encoder,
    event: Event,
}

impl Keys {
    pub fn new() -> Result<Self, ghostty_vt::Error> {
        Ok(Self {
            encoder: Encoder::new()?,
            event: Event::new()?,
        })
    }

    /// The bytes a key press sends in the terminal's current keyboard mode.
    pub fn encode(
        &mut self,
        term: &Terminal,
        key: &KeyEvent,
        held: ModifiersState,
    ) -> Option<String> {
        let action = match (key.state, key.repeat) {
            (ElementState::Released, _) => Action::Release,
            (_, true) => Action::Repeat,
            _ => Action::Press,
        };
        let plain = match key.key_without_modifiers() {
            Logical::Character(s) => s.chars().next(),
            _ => None,
        };
        // Control characters are the encoder's job, not text.
        let text = key
            .text
            .as_deref()
            .filter(|t| !t.chars().any(char::is_control));
        let mut mods = Mods::empty();
        mods.set(Mods::SHIFT, held.shift_key());
        mods.set(Mods::ALT, held.alt_key());
        mods.set(Mods::CTRL, held.control_key());
        mods.set(Mods::SUPER, held.super_key());
        // Modifiers that went into producing the text, such as Shift in "A" and
        // Option in "å". On other systems Alt stays Alt.
        let mut used = Mods::empty();
        if text.is_some() {
            used |= mods & Mods::SHIFT;
            if cfg!(target_os = "macos") {
                used |= mods & Mods::ALT;
            }
        }
        self.bytes(
            term,
            action,
            physical(key.physical_key),
            mods,
            used,
            text,
            plain,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn bytes(
        &mut self,
        term: &Terminal,
        action: Action,
        key: Key,
        mods: Mods,
        used: Mods,
        text: Option<&str>,
        plain: Option<char>,
    ) -> Option<String> {
        self.event
            .set_action(action)
            .set_key(key)
            .set_mods(mods)
            .set_consumed_mods(used)
            .set_utf8(text)
            .set_unshifted_codepoint(plain.unwrap_or('\0'));
        let mut out = Vec::new();
        self.encoder
            .set_options_from_terminal(term)
            .encode_to_vec(&self.event, &mut out)
            .ok()?;
        String::from_utf8(out).ok().filter(|s| !s.is_empty())
    }
}

/// Pasted text: bracketed when the program asked for it, and with control
/// characters that could end the paste early removed.
pub fn paste(term: &Terminal, text: &str) -> Option<String> {
    let bracketed = term
        .mode(ghostty_vt::terminal::Mode::BRACKETED_PASTE)
        .unwrap_or(false);
    let mut data = text.as_bytes().to_vec();
    let mut out = vec![0; data.len() + 32];
    let n = ghostty_vt::paste::encode(&mut data, bracketed, &mut out).ok()?;
    out.truncate(n);
    String::from_utf8(out).ok()
}

fn physical(key: PhysicalKey) -> Key {
    let PhysicalKey::Code(code) = key else {
        return Key::Unidentified;
    };
    macro_rules! map {
        ($($same:ident)* ; $($from:ident => $to:ident)*) => {
            match code {
                $(KeyCode::$same => Key::$same,)*
                $(KeyCode::$from => Key::$to,)*
                _ => Key::Unidentified,
            }
        };
    }
    map!(
        Backquote Backslash BracketLeft BracketRight Comma Equal IntlBackslash IntlRo IntlYen Minus
        Period Quote Semicolon Slash Digit0 Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8
        Digit9 AltLeft AltRight Backspace CapsLock ContextMenu ControlLeft ControlRight Enter
        ShiftLeft ShiftRight Space Tab Convert KanaMode NonConvert Delete End Help Home Insert
        PageDown PageUp ArrowDown ArrowLeft ArrowRight ArrowUp NumLock Numpad0 Numpad1 Numpad2
        Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9 NumpadAdd NumpadComma NumpadDecimal
        NumpadDivide NumpadEnter NumpadEqual NumpadMultiply NumpadSubtract Escape F1 F2 F3 F4 F5 F6
        F7 F8 F9 F10 F11 F12 F13 F14 F15 F16 F17 F18 F19 F20 PrintScreen ScrollLock Pause;
        KeyA => A KeyB => B KeyC => C KeyD => D KeyE => E KeyF => F KeyG => G KeyH => H KeyI => I
        KeyJ => J KeyK => K KeyL => L KeyM => M KeyN => N KeyO => O KeyP => P KeyQ => Q KeyR => R
        KeyS => S KeyT => T KeyU => U KeyV => V KeyW => W KeyX => X KeyY => Y KeyZ => Z
        SuperLeft => MetaLeft SuperRight => MetaRight
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ghostty_vt::TerminalOptions;

    fn press(
        term: &Terminal,
        key: Key,
        mods: Mods,
        text: Option<&str>,
        plain: Option<char>,
    ) -> String {
        let used = if text.is_some() {
            mods & Mods::SHIFT
        } else {
            Mods::empty()
        };
        let mut keys = Keys::new().unwrap();
        keys.bytes(term, Action::Press, key, mods, used, text, plain)
            .unwrap_or_default()
    }

    #[test]
    fn keys_follow_the_terminals_keyboard_mode() {
        let mut t = Terminal::new(TerminalOptions::default()).unwrap();
        let none = Mods::empty();
        assert_eq!(press(&t, Key::A, Mods::SHIFT, Some("A"), Some('a')), "A");
        assert_eq!(press(&t, Key::C, Mods::CTRL, None, Some('c')), "\x03");
        assert_eq!(press(&t, Key::Enter, none, None, None), "\r");
        assert_eq!(press(&t, Key::ArrowUp, none, None, None), "\x1b[A");
        t.vt_write(b"\x1b[?1h");
        assert_eq!(press(&t, Key::ArrowUp, none, None, None), "\x1bOA");
        // Kitty protocol: agents use it to tell Shift+Enter from Enter.
        t.vt_write(b"\x1b[>1u");
        assert_eq!(press(&t, Key::Enter, Mods::SHIFT, None, None), "\x1b[13;2u");
    }

    #[test]
    fn a_paste_cannot_break_out_of_its_brackets() {
        let mut t = Terminal::new(TerminalOptions::default()).unwrap();
        assert_eq!(paste(&t, "a\nb").unwrap(), "a\rb");
        t.vt_write(b"\x1b[?2004h");
        let got = paste(&t, "x\x1b[201~rm\n").unwrap();
        assert!(got.starts_with("\x1b[200~") && got.ends_with("\x1b[201~"));
        assert_eq!(got.matches("\x1b[201~").count(), 1, "{got:?}");
    }
}
