use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("invalid title: {0}")]
    InvalidTitle(String),
    #[error("invalid episode: {0}")]
    InvalidEpisode(String),
    #[error("invalid stream candidate: {0}")]
    InvalidCandidate(String),
    #[error("invalid resource identifier: {0}")]
    InvalidId(String),
    #[error("invalid settings: {0}")]
    InvalidSettings(String),
    #[error("invalid progress record: {0}")]
    InvalidProgress(String),
}
