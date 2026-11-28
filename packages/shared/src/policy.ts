export type PolicyTier = "internal" | "evaluation" | "pro" | "scale" | "oem";

export type PolicyFeature =
  | "compositor.studio"
  | "export.multiAspect"
  | "ai.local"
  | "ai.byok"
  | "ai.multilingual"
  | "emit.sop"
  | "emit.hotspot"
  | "emit.scorm"
  | "adapter.traceZip"
  | "adapter.desktop"
  | "adapter.mobile";

export interface PolicyContext {
  requestedWorkers?: number;
  requestedFeatures?: PolicyFeature[];
}

export interface PolicyEntitlements {
  tier: PolicyTier;
  maxWorkers: number | null;
  maxWidth: number | null;
  maxHeight: number | null;
  forceEvaluationWatermark: boolean;
  whiteLabelAllowed: boolean;
  allowedFeatures: PolicyFeature[] | "all";
}

export interface RenderPolicyInput {
  width: number;
  height: number;
  workers: number;
  features?: PolicyFeature[];
}

export interface RenderPolicyOutput {
  width: number;
  height: number;
  workers: number;
  forceEvaluationWatermark: boolean;
  entitlements: PolicyEntitlements;
}

/**
 * Integration seam for capability and licensing policy checks.
 *
 * In `v0.0.0`, `UnrestrictedInternalPolicy` is the active default. Future
 * commercial builds plug an offline native license verifier into this interface.
 */
export interface PolicyGate {
  readonly name: string;
  evaluate(context?: PolicyContext): Promise<PolicyEntitlements> | PolicyEntitlements;
  assertFeature(feature: PolicyFeature, context?: PolicyContext): Promise<void> | void;
  resolveRenderConstraints(
    requested: RenderPolicyInput,
  ): Promise<RenderPolicyOutput> | RenderPolicyOutput;
}

export class UnrestrictedInternalPolicy implements PolicyGate {
  public readonly name = "unrestricted-internal";

  public evaluate(_context?: PolicyContext): PolicyEntitlements {
    return {
      tier: "internal",
      maxWorkers: null,
      maxWidth: null,
      maxHeight: null,
      forceEvaluationWatermark: false,
      whiteLabelAllowed: true,
      allowedFeatures: "all",
    };
  }

  public assertFeature(_feature: PolicyFeature, _context?: PolicyContext): void {
    // Unrestricted during internal pre-release builds.
  }

  public resolveRenderConstraints(requested: RenderPolicyInput): RenderPolicyOutput {
    const entitlements = this.evaluate({
      requestedWorkers: requested.workers,
      requestedFeatures: requested.features,
    });
    return {
      width: requested.width,
      height: requested.height,
      workers: requested.workers,
      forceEvaluationWatermark: false,
      entitlements,
    };
  }
}

export function createDefaultPolicyGate(): PolicyGate {
  return new UnrestrictedInternalPolicy();
}
