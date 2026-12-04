/**
 * MODIFIED BY VISTA (2026-12-02) from Hugging Face LeLab v0.1.0 (commit 9b5afaee33baa1d773e499937564f3831d25de22),
 * Copyright 2025 The HuggingFace Inc. team, licensed under the Apache License, Version 2.0. Change: removed the lovable-tagger dev plugin.
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

export default defineConfig(({ mode }) => ({
  server: { host: "::", port: 8080 },
  plugins: [react()],
  esbuild: { pure: mode === "production" ? ["console.log", "console.debug", "console.info"] : [] },
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
}));
