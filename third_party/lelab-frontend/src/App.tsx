/**
 * MODIFIED BY VISTA (2026-12-02) from Hugging Face LeLab v0.1.0 (commit 9b5afaee33baa1d773e499937564f3831d25de22),
 * Copyright 2025 The HuggingFace Inc. team, licensed under the Apache License, Version 2.0 (see LICENSE and NOTICE.md).
 * Changes: see ../VISTA_CHANGES.md.
 */
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { UrdfProvider } from "@/contexts/UrdfContext";
import { DragAndDropProvider } from "@/contexts/DragAndDropContext";
import { Toaster } from "@/components/ui/toaster";
import Landing from "@/pages/Landing";
import Teleoperation from "@/pages/Teleoperation";
import Calibration from "@/pages/Calibration";
import Licenses from "@/pages/Licenses";
import NotFound from "@/pages/NotFound";
import TeleopStopNotice from "@/components/TeleopStopNotice";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import { ApiProvider } from "./contexts/ApiContext";

const queryClient = new QueryClient();

// VISTA: only the robot setup / calibration / teleoperation routes remain (no recording, training, datasets, cloud jobs or HF login).
function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ThemeProvider>
          <ApiProvider>
            <UrdfProvider>
              <DragAndDropProvider>
                <BrowserRouter>
                  <TeleopStopNotice />
                  <Routes>
                    <Route path="/" element={<Landing />} />
                    <Route path="/teleoperation" element={<Teleoperation />} />
                    <Route path="/calibration" element={<Calibration />} />
                    <Route path="/licenses" element={<Licenses />} />
                    <Route path="*" element={<NotFound />} />
                  </Routes>
                  <Toaster />
                </BrowserRouter>
              </DragAndDropProvider>
            </UrdfProvider>
          </ApiProvider>
        </ThemeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
