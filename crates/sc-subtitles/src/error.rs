use thiserror::Error;

#[derive(Debug, Error)]
pub enum SubtitleError {
    #[error("malformed subtitle: {0}")]
    Malformed(String),
    #[error("unsupported subtitle format: {0}")]
    UnsupportedFormat(String),
    #[error("subtitle I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("subtitle network error: {0}")]
    Network(String),
    #[error("subtitle provider rejected the request: {0}")]
    Provider(String),
    #[error("subtitle provider authentication failed")]
    Unauthorized,
    #[error("subtitle rate limit exceeded")]
    RateLimited,
    #[error("subtitle not found")]
    NotFound,
    #[error("subtitle URL rejected by policy: {0}")]
    Policy(String),
    #[error("subtitle store error: {0}")]
    Store(#[from] sc_store::StoreError),
    #[error("invalid subtitle configuration: {0}")]
    Config(String),
}
