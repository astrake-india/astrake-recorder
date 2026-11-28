//! Policy gate stub for `recorder-core`.
//!
//! During `v0.0.0` internal builds (`commercial-gate` feature disabled), all
//! capabilities are unrestricted. When `commercial-gate` is enabled in a future
//! commercial release, offline Ed25519 license verification plugs in here.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderPolicy {
    pub tier: &'static str,
    pub max_workers: Option<usize>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub watermark: bool,
    pub all_features_enabled: bool,
}

impl Default for RenderPolicy {
    fn default() -> Self {
        evaluate_policy()
    }
}

#[cfg(not(feature = "commercial-gate"))]
pub fn evaluate_policy() -> RenderPolicy {
    RenderPolicy {
        tier: "internal",
        max_workers: None,
        max_width: None,
        max_height: None,
        watermark: false,
        all_features_enabled: true,
    }
}

#[cfg(feature = "commercial-gate")]
pub fn evaluate_policy() -> RenderPolicy {
    // Future commercial release stub: defaults to restricted evaluation mode
    // until Ed25519 verification is wired in a subsequent milestone.
    RenderPolicy {
        tier: "evaluation",
        max_workers: Some(2),
        max_width: Some(1280),
        max_height: Some(720),
        watermark: true,
        all_features_enabled: false,
    }
}
