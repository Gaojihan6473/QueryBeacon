use crate::models::ApiKeyStatus;
use keyring::Entry;
use thiserror::Error;

const SERVICE_NAME: &str = "QueryBeacon";
const ACCOUNT_NAME: &str = "llm_api_key";

#[derive(Debug, Error)]
pub enum CredentialError {
    #[error("Keyring error: {0}")]
    Keyring(#[from] keyring::Error),
}

pub fn save_api_key(api_key: &str) -> Result<ApiKeyStatus, CredentialError> {
    let trimmed = api_key.trim();
    let entry = Entry::new(SERVICE_NAME, ACCOUNT_NAME)?;
    entry.set_password(trimmed)?;
    Ok(status_from_secret(Some(trimmed)))
}

pub fn load_api_key() -> Result<Option<String>, CredentialError> {
    let entry = Entry::new(SERVICE_NAME, ACCOUNT_NAME)?;
    match entry.get_password() {
        Ok(secret) => {
            let trimmed = secret.trim().to_string();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed))
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(CredentialError::Keyring(err)),
    }
}

pub fn delete_api_key() -> Result<ApiKeyStatus, CredentialError> {
    let entry = Entry::new(SERVICE_NAME, ACCOUNT_NAME)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(ApiKeyStatus {
            configured: false,
            masked_tail: None,
        }),
        Err(err) => Err(CredentialError::Keyring(err)),
    }
}

pub fn get_api_key_status() -> Result<ApiKeyStatus, CredentialError> {
    let secret = load_api_key()?;
    Ok(status_from_secret(secret.as_deref()))
}

fn status_from_secret(secret: Option<&str>) -> ApiKeyStatus {
    match secret {
        Some(s) if !s.is_empty() => {
            let chars: Vec<char> = s.chars().collect();
            let tail: String = if chars.len() <= 4 {
                "****".to_string()
            } else {
                let last4: String = chars[chars.len() - 4..].iter().collect();
                format!("****{last4}")
            };
            ApiKeyStatus {
                configured: true,
                masked_tail: Some(tail),
            }
        }
        _ => ApiKeyStatus {
            configured: false,
            masked_tail: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::status_from_secret;

    #[test]
    fn masks_api_key_without_leaking_prefix() {
        let status = status_from_secret(Some("sk-secret-1234abcd"));
        assert!(status.configured);
        assert_eq!(status.masked_tail.as_deref(), Some("****abcd"));
    }
}
