import { ClosingCta } from "@/components/landing/ClosingCta";
import { FaqSection } from "@/components/landing/FaqSection";
import { HeroSection } from "@/components/landing/HeroSection";
import { MetricsBand } from "@/components/landing/MetricsBand";
import { MistakesSection } from "@/components/landing/MistakesSection";
import { StepsSection } from "@/components/landing/StepsSection";
import { WorkflowSection } from "@/components/landing/WorkflowSection";

export default function HomePage() {
  return (
    // The closing band meets the footer directly, so the footer's top margin is cancelled here.
    <div className="relative -mb-24">
      {/* Architectural vertical framing rails aligned to max-w-7xl (desktop only) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-1/2 z-10 hidden w-full max-w-7xl -translate-x-1/2 border-x border-line/70 lg:block"
      />
      <HeroSection />
      <MetricsBand />
      <MistakesSection />
      <StepsSection />
      <WorkflowSection />
      <FaqSection />
      <ClosingCta />
    </div>
  );
}
