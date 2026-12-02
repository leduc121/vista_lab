/**
 * MODIFIED BY VISTA (2026-12-02) from Hugging Face LeLab v0.1.0 (commit 9b5afaee33baa1d773e499937564f3831d25de22),
 * Copyright 2025 The HuggingFace Inc. team, licensed under the Apache License, Version 2.0 (see LICENSE and NOTICE.md).
 * Changes: see ../VISTA_CHANGES.md.
 */
import React from "react";
import { cn } from "@/lib/utils";

interface LogoProps extends React.HTMLAttributes<HTMLDivElement> {
  iconOnly?: boolean;
}

/** VISTA Robotics wordmark (same wordmark as the VISTA Desktop sidebar; replaces the LeLab logo). */
const Logo: React.FC<LogoProps> = ({ className, iconOnly = false }) => (
  <div className={cn("flex items-baseline gap-2", className)} aria-label="VISTA Robotics">
    <span className="font-bold tracking-wide text-white text-xl">VISTA</span>
    {!iconOnly && <span className="text-sm text-teal-300 tracking-wide">Robotics</span>}
  </div>
);

export default Logo;
