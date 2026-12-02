use crate::models::{ApiKeyStatus, VoiceCredentialStatus};
use keyring::Entry;
use thiserror::Error;

const SERVICE_NAME: &str = "QueryBeacon";
const ACCOUNT_NAME: &str = "llm_api_key";
const VOICE_API_KEY_ACCOUNT: &str = "voice_xfyun_api_key";
const VOICE_API_SECRET_ACCOUNT: &str = "voice_xfyun_api_secret";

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

fn load_named_secret(account: &str) -> Result<Option<String>, CredentialError> {
    let entry = Entry::new(SERVICE_NAME, account)?;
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

fn save_named_secret(account: &str, value: &str) -> Result<(), CredentialError> {
    let entry = Entry::new(SERVICE_NAME, account)?;
    entry.set_password(value.trim())?;
    Ok(())
}

fn delete_named_secret(account: &str) -> Result<(), CredentialError> {
    let entry = Entry::new(SERVICE_NAME, account)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(CredentialError::Keyring(err)),
    }
}

pub fn save_voice_credentials(
    app_id: &str,
    api_key: Option<&str>,
    api_secret: Option<&str>,
) -> Result<VoiceCredentialStatus, CredentialError> {
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        save_named_secret(VOICE_API_KEY_ACCOUNT, key)?;
    }
    if let Some(secret) = api_secret.map(str::trim).filter(|s| !s.is_empty()) {
        save_named_secret(VOICE_API_SECRET_ACCOUNT, secret)?;
    }
    get_voice_credential_status(app_id)
}

pub fn load_voice_credentials() -> Result<(Option<String>, Option<String>), CredentialError> {
    let key = load_named_secret(VOICE_API_KEY_ACCOUNT)?;
    let secret = load_named_secret(VOICE_API_SECRET_ACCOUNT)?;
    Ok((key, secret))
}

pub fn delete_voice_credentials() -> Result<VoiceCredentialStatus, CredentialError> {
    delete_named_secret(VOICE_API_KEY_ACCOUNT)?;
    delete_named_secret(VOICE_API_SECRET_ACCOUNT)?;
    Ok(VoiceCredentialStatus {
        configured: false,
        api_key_configured: false,
        api_key_masked_tail: None,
        api_secret_configured: false,
        api_secret_masked_tail: None,
    })
}

pub fn get_voice_credential_status(app_id: &str) -> Result<VoiceCredentialStatus, CredentialError> {
    let (key, secret) = load_voice_credentials()?;
    let key_status = status_from_secret(key.as_deref());
    let secret_status = status_from_secret(secret.as_deref());
    let configured = !app_id.trim().is_empty() && key_status.configured && secret_status.configured;
    Ok(VoiceCredentialStatus {
        configured,
        api_key_configured: key_status.configured,
        api_key_masked_tail: key_status.masked_tail,
        api_secret_configured: secret_status.configured,
        api_secret_masked_tail: secret_status.masked_tail,
    })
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
