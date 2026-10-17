//! The owner's credential for the approval API.
//!
//! For now the owner signs in with a long random token. The approval app
//! exchanges the token for a session cookie. Passkeys come later.
//!
//! Agent API keys never reach tool-permit: agentgateway checks them. So an
//! agent key cannot open the approval API.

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
    fn cookies_are_found_by_name() {
        let header = "theme=dark; tool_permit_session=abc123; other=1";
        assert_eq!(find_cookie(header, SESSION_COOKIE), Some("abc123"));
        assert_eq!(find_cookie(header, "missing"), None);
        assert_eq!(find_cookie("", SESSION_COOKIE), None);
    }
}
