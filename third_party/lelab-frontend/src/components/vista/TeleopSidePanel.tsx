/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import React, { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import TeleopCameraPanel from "@/components/control/TeleopCameraPanel";
import { useApi } from "@/contexts/ApiContext";
import { useVistaState } from "@/lib/vistaState";

interface Props { onStop: () => void }

/** Right 30% of the teleoperation page: connection status, joint states, camera preview and an always-visible Stop. */
const TeleopSidePanel: React.FC<Props> = ({ onStop }) => {
  const { baseUrl, fetchWithHeaders } = useApi();
  const vista = useVistaState();
  const [active, setActive] = useState<boolean | null>(null);
  const [live, setLive] = useState(false);
  const [joints, setJoints] = useState<Record<string, number>>({});

  useEffect(() => {
    const h = (e: Event) => { const d = (e as CustomEvent).detail; setLive(!!d.live); setJoints(d.joints || {}); };
    window.addEventListener("vista:joints", h);
    return () => window.removeEventListener("vista:joints", h);
  }, []);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try { const r = await fetchWithHeaders(`${baseUrl}/teleoperation-status`); const d = await r.json(); if (!stop) setActive(!!d.teleoperation_active); }
      catch { if (!stop) setActive(null); }
    };
    tick(); const id = setInterval(tick, 1500);
    return () => { stop = true; clearInterval(id); };
  }, [baseUrl, fetchWithHeaders]);

  const badge = (ok: boolean | null, on: string, off: string) => (
    <span className={`px-2 py-0.5 rounded text-xs font-mono ${ok ? "bg-green-900/60 text-green-300" : ok === null ? "bg-gray-800 text-gray-400" : "bg-amber-900/60 text-amber-300"}`}>{ok ? on : off}</span>
  );
  return (
    <div className="flex flex-col gap-3 h-full min-h-0 overflow-auto">
      <div className="bg-gray-900 rounded-lg p-4 space-y-2 text-sm">
        <h3 className="font-semibold text-gray-200">Connection</h3>
        <div className="flex justify-between"><span className="text-gray-400">Teleoperation</span>{badge(active, "ACTIVE", active === null ? "unknown" : "NOT STARTED")}</div>
        <div className="flex justify-between"><span className="text-gray-400">Robot data</span>{badge(live, "LIVE", "no data")}</div>
        <div className="flex justify-between"><span className="text-gray-400">Leader {vista?.leader?.serial ?? ""}</span>{badge(!!vista?.leader?.present, vista?.leader?.device ?? "", "not connected")}</div>
        <div className="flex justify-between"><span className="text-gray-400">Follower {vista?.follower?.serial ?? ""}</span>{badge(!!vista?.follower?.present, vista?.follower?.device ?? "", "not connected")}</div>
        <div className="flex justify-between"><span className="text-gray-400">Owner</span><span className="font-mono text-gray-300">{vista?.hardware?.owner ?? "—"}</span></div>
        <Button onClick={onStop} variant="destructive" className="w-full mt-2"><Square className="w-4 h-4 mr-2" />Stop &amp; disconnect</Button>
      </div>
      <div className="bg-gray-900 rounded-lg p-4 text-sm">
        <h3 className="font-semibold text-gray-200 mb-2">Joint states {live ? "" : "(no live data)"}</h3>
        {Object.keys(joints).length === 0 ? <p className="text-gray-500 text-xs">No joint data. Start teleoperation to see live values.</p> : (
          <table className="w-full text-xs font-mono"><tbody>
            {Object.entries(joints).map(([k, v]) => (<tr key={k}><td className="text-gray-400">{k}</td><td className="text-right text-gray-200">{Number(v).toFixed(3)}</td></tr>))}
          </tbody></table>
        )}
      </div>
      <div className="bg-gray-900 rounded-lg p-1"><TeleopCameraPanel /></div>
    </div>
  );
};

export default TeleopSidePanel;
