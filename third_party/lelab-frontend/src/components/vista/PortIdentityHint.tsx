/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import React from "react";
import { Button } from "@/components/ui/button";
import { VistaState } from "@/lib/vistaState";

interface Props { deviceType: string; port: string; state: VistaState | null; onUse: (device: string) => void }

/** Cross-checks the chosen port against the USB serial configured for this role. Read-only: resolves /dev/serial/by-id, never opens the port. */
const PortIdentityHint: React.FC<Props> = ({ deviceType, port, state, onUse }) => {
  const side = deviceType === "robot" ? state?.follower : state?.leader;
  const role = deviceType === "robot" ? "Follower" : "Leader";
  if (!state || !side) return <p className="text-xs text-slate-400">{role} USB serial not configured in VISTA.</p>;
  if (!side.present) return <p className="text-xs text-amber-400">{role} (USB {side.serial}) is not connected.</p>;
  const match = side.device === port;
  return (
    <div className={`text-xs rounded border px-2 py-1.5 ${match ? "border-green-700 text-green-300" : "border-amber-700 text-amber-300"}`}>
      {match ? `✓ ${port} matches ${role} USB serial ${side.serial}.` : `✗ ${port || "(empty)"} is NOT the ${role}. USB ${side.serial} is currently ${side.device}.`}
      {!match && side.device && (
        <Button type="button" size="sm" variant="outline" className="ml-2 h-6 px-2 text-xs" onClick={() => onUse(side.device!)}>Use {side.device}</Button>
      )}
    </div>
  );
};

export default PortIdentityHint;
