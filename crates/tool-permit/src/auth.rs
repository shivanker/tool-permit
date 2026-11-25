//! The owner's credential for the approval API.
//!
//! For now the owner signs in with a long random token, or with a one-time
//! sign-in code from a device that is signed in. The approval app exchanges
//! either for a session cookie. Passkeys come later.
//!
//! Agent API keys never reach tool-permit: agentgateway checks them. So an
//! agent key cannot open the approval API.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// The name of the session cookie.
pub const SESSION_COOKIE: &str = "tool_permit_session";

/// A token shorter than this is too easy to guess.
const MIN_TOKEN_LEN: usize = 16;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum TokenError {
    #[error("the owner token must have at least {MIN_TOKEN_LEN} characters")]
    TooShort,
}

/// Checks the owner token and the session cookie. Keeps only hashes of the
/// token in memory.
pub struct OwnerToken {
    token_hash: [u8; 32],
    session: String,
}

impl OwnerToken {
    pub fn new(token: &str) -> Result<Self, TokenError> {
        let token = token.trim();
        if token.len() < MIN_TOKEN_LEN {
            return Err(TokenError::TooShort);
        }
        // The session value comes from the token, so a new token signs out
        // all sessions.
        let session = hex::encode(Sha256::digest(format!("tool-permit session v1:{token}")));
        Ok(Self {
            token_hash: Sha256::digest(token).into(),
            session,
        })
    }

    /// Is `presented` the owner token? Compares hashes in constant time.
    pub fn matches_token(&self, presented: &str) -> bool {
        let presented: [u8; 32] = Sha256::digest(presented.trim()).into();
        presented.ct_eq(&self.token_hash).into()
    }

    /// Is `presented` the value of a valid session cookie?
    pub fn matches_session(&self, presented: &str) -> bool {
        presented.as_bytes().ct_eq(self.session.as_bytes()).into()
    }

    /// The value of the session cookie.
    pub fn session(&self) -> &str {
        &self.session
    }
}

/// How long a sign-in code works.
pub const CODE_LIFETIME: Duration = Duration::from_secs(600);

/// The characters of a sign-in code. There is no 0, O, 1, I, L or U, which
/// people mix up.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LEN: usize = 8;

/// One-time codes to sign in on another device, such as a phone, without
/// typing the owner token. A code works once, and only for a short time.
/// The API checks only a few wrong codes a second, from everyone together
/// (see `api::SIGN_IN_SLOTS`), so guessing a code is not practical.
pub struct SignInCodes {
    lifetime: Duration,
    /// Each code, without the dash, and when it expires.
    codes: Mutex<HashMap<String, Instant>>,
}

impl SignInCodes {
    pub fn new(lifetime: Duration) -> Self {
        Self {
            lifetime,
            codes: Mutex::default(),
        }
    }

    /// Creates a code such as `K7QD-4MZT`.
    pub fn create(&self) -> Result<String, getrandom::Error> {
        let mut code = String::with_capacity(CODE_LEN);
        let mut random = [0u8; 32];
        while code.len() < CODE_LEN {
            getrandom::fill(&mut random)?;
            // Use only bytes below a multiple of the alphabet size, so that
            // each character is equally likely.
            let limit = 256 - 256 % CODE_ALPHABET.len();
            for byte in random
                .iter()
                .map(|&b| usize::from(b))
                .filter(|&b| b < limit)
            {
                if code.len() < CODE_LEN {
                    code.push(char::from(CODE_ALPHABET[byte % CODE_ALPHABET.len()]));
                }
            }
        }
        let now = Instant::now();
        let mut codes = self.codes.lock().unwrap_or_else(PoisonError::into_inner);
        codes.retain(|_, expires| *expires > now);
        codes.insert(code.clone(), now + self.lifetime);
        Ok(format!("{}-{}", &code[..4], &code[4..]))
    }

    /// Uses up the code, if it works. Ignores case, spaces and dashes.
    pub fn redeem(&self, presented: &str) -> bool {
        let code: String = presented
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_uppercase())
            .collect();
        let mut codes = self.codes.lock().unwrap_or_else(PoisonError::into_inner);
        codes
            .remove(&code)
            .is_some_and(|expires| expires > Instant::now())
    }
}

/// Finds a cookie in the value of a `Cookie` header.
pub fn find_cookie<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    header.split(';').find_map(|pair| {
        let (key, value) = pair.trim().split_once('=')?;
        (key == name).then_some(value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123";

    #[test]
    fn a_short_token_is_refused() {
        assert!(matches!(
            OwnerToken::new("short"),
            Err(TokenError::TooShort)
        ));
        assert!(matches!(
            OwnerToken::new("   padded-short   "),
            Err(TokenError::TooShort)
        ));
    }

    #[test]
    fn only_the_owner_token_matches() {
        let owner = OwnerToken::new(TOKEN).unwrap();
        assert!(owner.matches_token(TOKEN));
        assert!(owner.matches_token(&format!(" {TOKEN}\n")));
        assert!(!owner.matches_token("0123456789abcdef0124"));
        assert!(!owner.matches_token(""));
    }

    #[test]
    fn the_session_depends_on_the_token() {
        let owner = OwnerToken::new(TOKEN).unwrap();
        let other = OwnerToken::new("another-token-0123456789").unwrap();
        assert!(owner.matches_session(owner.session()));
        assert!(!owner.matches_session(other.session()));
        assert!(!owner.matches_session(TOKEN), "the token is not a session");
        assert!(!owner.matches_session(""));
    }

    #[test]
    fn a_sign_in_code_works_once() {
        let codes = SignInCodes::new(CODE_LIFETIME);
        let code = codes.create().unwrap();
        // People type it in lower case, with spaces.
        let typed = code.to_lowercase().replace('-', " ");
        assert!(codes.redeem(&typed));
        assert!(!codes.redeem(&code), "a code works once");
    }

    #[test]
    fn sign_in_codes_are_readable_and_different() {
        let codes = SignInCodes::new(CODE_LIFETIME);
        let first = codes.create().unwrap();
        assert_eq!(first.len(), 9);
        assert_eq!(&first[4..5], "-");
        assert!(
            first
                .bytes()
                .filter(|&b| b != b'-')
                .all(|b| CODE_ALPHABET.contains(&b))
        );
        assert_ne!(first, codes.create().unwrap());
    }

    #[test]
    fn an_expired_or_unknown_code_does_not_work() {
        let codes = SignInCodes::new(Duration::ZERO);
        let code = codes.create().unwrap();
        assert!(!codes.redeem(&code), "the code expired at once");
        assert!(!SignInCodes::new(CODE_LIFETIME).redeem("ABCD-EFGH"));
        assert!(!SignInCodes::new(CODE_LIFETIME).redeem(""));
    }

    #[test]
    fn cookies_are_found_by_name() {
        let header = "theme=dark; tool_permit_session=abc123; other=1";
        assert_eq!(find_cookie(header, SESSION_COOKIE), Some("abc123"));
        assert_eq!(find_cookie(header, "missing"), None);
        assert_eq!(find_cookie("", SESSION_COOKIE), None);
    }
}
