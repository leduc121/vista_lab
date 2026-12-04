/**
 * MODIFIED BY VISTA (2026-12-02) from Hugging Face LeLab v0.1.0 (commit 9b5afaee33baa1d773e499937564f3831d25de22),
 * Copyright 2025 The HuggingFace Inc. team, licensed under the Apache License, Version 2.0 (see LICENSE and NOTICE.md).
 * Changes: see ../VISTA_CHANGES.md.
 */
import React from "react";
import VistaTopBar from "@/components/vista/VistaTopBar";
import VistaFooter from "@/components/vista/VistaFooter";
import RobotConfigManager from "@/components/landing/RobotConfigManager";
import { useRobots } from "@/hooks/useRobots";
import { useVistaState } from "@/lib/vistaState";

const Landing = () => {
  const { selectedName, selectedRecord, availableNames, isLoading, selectRobot, createRobot, deleteRobot } = useRobots();
  const s = useVistaState();
  const row = (label: string, side: typeof s extends null ? never : NonNullable<typeof s>["leader"]) => (
    <div className="flex items-center justify-between border-b border-gray-800 py-2 text-sm">
      <span className="text-gray-400">{label}</span>
      <span className="font-mono text-gray-200">
        {side ? `USB ${side.serial} → ${side.device ?? "NOT CONNECTED"}` : "not configured"}
      </span>
    </div>
  );
  return (
    <div className="min-h-screen bg-black text-white flex flex-col">
      <VistaTopBar />
      <main className="flex-1 mx-auto w-full max-w-[1700px] px-4 py-5 grid gap-4 grid-cols-1 xl:grid-cols-[minmax(420px,1fr)_minmax(420px,1fr)] items-start">
        <RobotConfigManager
          selectedName={selectedName}
          selectedRecord={selectedRecord}
          availableNames={availableNames}
          isLoading={isLoading}
          selectRobot={selectRobot}
          createRobot={createRobot}
          deleteRobot={deleteRobot}
        />
        <section className="bg-gray-800 rounded-lg border border-gray-700 p-4">
          <h3 className="font-semibold text-lg mb-2">Hardware</h3>
          {row("Leader (teleoperator)", s?.leader ?? null)}
          {row("Follower (robot)", s?.follower ?? null)}
          <div className="flex items-center justify-between py-2 text-sm">
            <span className="text-gray-400">Robot owner</span>
            <span className="font-mono text-gray-200">{s?.hardware?.owner ?? "—"}</span>
          </div>
          {s?.lastRefusal && (
            <p className="mt-2 text-xs text-amber-400">Last refusal: {s.lastRefusal.gate} · {s.lastRefusal.reason}</p>
          )}
          <p className="mt-3 text-xs text-gray-400">
            Ports are matched by USB serial, so ttyACM0/ttyACM1 may swap safely. Opening a page or selecting a robot never opens the motor bus.
            Teleoperation and calibration start only after the operator grants one-time permission in the VISTA bar and presses Start.
          </p>
        </section>
      </main>
      <VistaFooter />
    </div>
  );
};

export default Landing;
