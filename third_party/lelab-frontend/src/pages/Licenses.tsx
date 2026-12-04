/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import React from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import VistaTopBar from "@/components/vista/VistaTopBar";
import licenseText from "../../LICENSE?raw";
import changesText from "../../VISTA_CHANGES.md?raw";

const Licenses: React.FC = () => {
  const navigate = useNavigate();
  return (
    <div className="min-h-screen bg-black text-white">
      <VistaTopBar />
      <main className="mx-auto max-w-4xl px-4 py-6 space-y-6">
        <Button variant="ghost" onClick={() => navigate("/")} className="text-gray-300">← Back</Button>
        <h1 className="text-2xl font-semibold">About · Open-source licenses</h1>
        <section className="space-y-2 text-sm text-gray-300">
          <p>
            VISTA Robot Control Station embeds a modified copy of the <b>Hugging Face LeLab</b> web interface
            (<a className="underline" href="https://github.com/huggingface/leLab" target="_blank" rel="noreferrer">github.com/huggingface/leLab</a>),
            version 0.1.0, commit <code>9b5afaee33baa1d773e499937564f3831d25de22</code>, and drives hardware through the unmodified
            LeLab backend and <b>LeRobot</b> 0.6.0, both licensed under the Apache License 2.0.
          </p>
          <p>Copyright 2025 The HuggingFace Inc. team. All rights reserved. The names "Hugging Face", "LeLab" and "LeRobot" belong to their owners.
            The VISTA team did not write LeLab or LeRobot; VISTA adds branding, the safety gateway and the changes listed below.</p>
        </section>
        <section><h2 className="text-lg font-medium mb-2">Modifications by VISTA</h2>
          <pre className="whitespace-pre-wrap text-xs bg-gray-900 border border-gray-800 rounded p-3 text-gray-300">{changesText}</pre></section>
        <section><h2 className="text-lg font-medium mb-2">Apache License 2.0</h2>
          <pre className="whitespace-pre-wrap text-xs bg-gray-900 border border-gray-800 rounded p-3 text-gray-400 max-h-[60vh] overflow-auto">{licenseText}</pre></section>
        <p className="text-xs text-gray-500">Other bundled components (React, three.js, Radix UI, Tailwind CSS, urdf-loader and others) keep their own licenses; see their packages.</p>
      </main>
    </div>
  );
};

export default Licenses;
