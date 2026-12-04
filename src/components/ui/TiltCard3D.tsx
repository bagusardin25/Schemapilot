"use client";

import React, { useRef } from "react";
import {
  motion,
  useMotionTemplate,
  useMotionValue,
  useReducedMotion,
  useSpring,
} from "motion/react";
import { cn } from "@/lib/utils";

interface TiltCard3DProps {
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
  variant?: "default" | "amber" | "perk";
  maxTilt?: number;
}

/**
 * Pointer-tracked 3D tilt with a specular spotlight.
 * Decorative only: put a real <button> / <a> inside (use the `.stretched` class to make
 * the whole card its click target) instead of attaching a click handler to the card.
 */
export function TiltCard3D({
  children,
  className,
  innerClassName,
  variant = "default",
  maxTilt = 7,
}: TiltCard3DProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();

  const rotateXRaw = useMotionValue(0);
  const rotateYRaw = useMotionValue(0);
  const mouseX = useMotionValue(50);
  const mouseY = useMotionValue(50);

  const rotateX = useSpring(rotateXRaw, { stiffness: 260, damping: 24, mass: 0.5 });
  const rotateY = useSpring(rotateYRaw, { stiffness: 260, damping: 24, mass: 0.5 });

  const spotColor = variant === "amber" ? "var(--spot-amber)" : "var(--spot-violet)";
  const spotlightBg = useMotionTemplate`radial-gradient(280px circle at ${mouseX}% ${mouseY}%, ${spotColor}, transparent 75%)`;

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    // Touch "hover" would leave the card stuck at an angle after a tap.
    if (e.pointerType !== "mouse") return;
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;

    if (!reduceMotion) {
      rotateXRaw.set((0.5 - py) * maxTilt * 2);
      rotateYRaw.set((px - 0.5) * maxTilt * 2);
    }
    mouseX.set(px * 100);
    mouseY.set(py * 100);
  }

  function handlePointerLeave() {
    rotateXRaw.set(0);
    rotateYRaw.set(0);
    mouseX.set(50);
    mouseY.set(50);
  }

  const wrapperClass =
    variant === "amber"
      ? "cosmic-card-amber"
      : variant === "perk"
        ? "perk-card-surface rounded-2xl"
        : "cosmic-card";

  return (
    <div className="perspective-1000 h-full">
      <motion.div
        ref={cardRef}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        style={{
          rotateX,
          rotateY,
          transformStyle: "preserve-3d",
        }}
        className={cn(wrapperClass, "group h-full will-change-transform", className)}
      >
        <div
          className={cn(
            "relative h-full w-full overflow-hidden",
            variant === "perk" ? "rounded-2xl" : "cosmic-card-inner",
            variant === "amber" && "rounded-[calc(0.875rem-1px)]"
          )}
        >
          {/* Specular pointer glow */}
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
            style={{ background: spotlightBg }}
          />
          {/* Padding lives here so a `.stretched` control inside covers the whole card. */}
          <div className={cn("relative z-10 h-full", innerClassName)}>{children}</div>
        </div>
      </motion.div>
    </div>
  );
}
