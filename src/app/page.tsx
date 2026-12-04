import { HeroSection } from "@/components/landing/HeroSection";
import { HazardMatrixSection } from "@/components/landing/HazardMatrixSection";
import { ProofGatesBento } from "@/components/landing/ProofGatesBento";
import { ProofMarqueeSection } from "@/components/landing/ProofMarqueeSection";

export default function HomePage() {
  return (
    <div className="relative">
      <HeroSection />
      <HazardMatrixSection />
      <ProofGatesBento />
      <ProofMarqueeSection />
    </div>
  );
}
