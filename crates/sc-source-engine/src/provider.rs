//! Provider contract (docs/plugins-architecture.md §5.3).
//!
//! Providers only return catalog items and raw candidates. URL policy,
//! dedupe, scoring and probing are the hub's job (sources-engine.md §14).

use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::models::{CatalogItem, ProviderDescriptor, SearchQuery, StreamCandidate};

/// Cooperative cancellation + deadline handed to every provider call.
#[derive(Clone, Debug)]
pub struct CallCtx {
    pub deadline: tokio::time::Instant,
    pub cancel: CancellationToken,
}

impl CallCtx {
    pub fn new(timeout: Duration, cancel: CancellationToken) -> Self {
        CallCtx {
            deadline: tokio::time::Instant::now() + timeout,
            cancel,
        }
    }

    pub fn cancel(&self) -> CancellationToken {
        self.cancel.clone()
    }

    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(tokio::time::Instant::now())
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled() || tokio::time::Instant::now() >= self.deadline
    }

    /// Runs `fut` under the ctx deadline and cancellation; returns
    /// `ProviderError::Timeout` on expiry and `Cancelled` on cancellation.
    pub async fn guard<F: std::future::Future>(&self, fut: F) -> Result<F::Output, ProviderError> {
        if self.cancel.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(ProviderError::Cancelled),
            r = tokio::time::timeout_at(self.deadline, fut) => r.map_err(|_| ProviderError::Timeout),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Health {
    #[default]
    Unknown,
    Ok,
    Degraded,
    Down,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    #[error("unauthorized")]
    Unauthorized,
    #[error("rate limited")]
    RateLimited { retry_after: Option<Duration> },
    #[error("upstream item not found")]
    NotFound,
    #[error("provider timed out")]
    Timeout,
    #[error("provider call cancelled")]
    Cancelled,
    #[error("upstream returned HTTP {status}")]
    BadStatus { status: u16 },
    #[error("provider response was invalid: {0}")]
    BadResponse(String),
    #[error("upstream request failed")]
    Upstream(String),
    #[error("policy violation: {0}")]
    PolicyViolation(String),
    #[error("plugin is not configured: {0}")]
    NotConfigured(String),
}

/// Timeout of a single provider HTTP call is the min(ctx timeout, this).
pub(crate) fn effective_timeout(ms: u32, remaining: Duration) -> Duration {
    Duration::from_millis(ms as u64).min(remaining)
}

#[async_trait]
pub trait SourceProvider: Send + Sync {
    /// id, name, kinds/capabilities, allowed hosts. Also used by the hub to
    /// build the URL policy for candidates returned by this provider.
    fn descriptor(&self) -> &ProviderDescriptor;

    async fn search(
        &self,
        q: &SearchQuery,
        cx: &CallCtx,
    ) -> Result<Vec<CatalogItem>, ProviderError>;

    async fn resolve(
        &self,
        item: &CatalogItem,
        cx: &CallCtx,
    ) -> Result<Vec<StreamCandidate>, ProviderError>;

    async fn health(&self, _cx: &CallCtx) -> Health {
        Health::Unknown
    }

    /// Resolve by `item_id` only (REST `/api/sources/resolve` passes just the
    /// id). Default builds a minimal `CatalogItem` and calls [`Self::resolve`].
    async fn resolve_id(
        &self,
        item_id: &str,
        cx: &CallCtx,
    ) -> Result<Vec<StreamCandidate>, ProviderError> {
        let item = CatalogItem {
            item_id: item_id.to_string(),
            title: String::new(),
            subtitle: None,
            year: None,
            poster: None,
            kind: None,
        };
        self.resolve(&item, cx).await
    }

}
