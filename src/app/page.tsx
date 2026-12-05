import { HeroSection } from "@/components/landing/HeroSection";
import { MetricsBand } from "@/components/landing/MetricsBand";
import { HazardMatrixSection } from "@/components/landing/HazardMatrixSection";
import { ProofGatesBento } from "@/components/landing/ProofGatesBento";
import { WorkflowSection } from "@/components/landing/WorkflowSection";
import { ProofMarqueeSection } from "@/components/landing/ProofMarqueeSection";
import { FaqSection } from "@/components/landing/FaqSection";
import { ClosingCta } from "@/components/landing/ClosingCta";

export default function HomePage() {
  return (
    // The closing band meets the footer directly, so the footer's top margin is cancelled here.
    <div className="relative -mb-24">
      <HeroSection />
      <MetricsBand />
      <HazardMatrixSection />
      <ProofGatesBento />
      <WorkflowSection />
      <ProofMarqueeSection />
      <FaqSection />
      <ClosingCta />
    </div>
  );
}
