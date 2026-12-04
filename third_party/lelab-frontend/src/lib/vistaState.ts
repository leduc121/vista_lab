/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import { useEffect, useState } from "react";
import { useApi } from "@/contexts/ApiContext";

export interface VistaSide {
  serial: string;
  device: string | null;
  present: boolean;
  acceptedConfigNames: string[];
}

/** Read-only facts served by the VISTA Desktop gateway at /__vista/state. The gateway, not this UI, is the safety authority. */
export interface VistaState {
  armed: boolean;
  armedUntil: number | null;
  mode: string;
  hardware: { owner: string; since: string | null };
  deleteAllowed: boolean;
  lastRefusal: { gate: string; reason: string } | null;
  leader: VistaSide | null;
  follower: VistaSide | null;
  pairError: string | null;
}

export const LEGACY_RECORDS = ["Teleop", "Arm_Left"];

export const useVistaState = (intervalMs = 1500) => {
  const { baseUrl, fetchWithHeaders } = useApi();
  const [state, setState] = useState<VistaState | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetchWithHeaders(`${baseUrl}/__vista/state`);
        if (!stop && res.ok) setState(await res.json());
      } catch {
        if (!stop) setState(null);
      }
    };
    tick();
    const id = setInterval(tick, intervalMs);
    return () => { stop = true; clearInterval(id); };
  }, [baseUrl, fetchWithHeaders, intervalMs]);
  return state;
};

/** A record is production-usable only if both of its calibration names are in the owner-written pair configuration. */
export const isProductionRecord = (
  state: VistaState | null,
  r: { name: string; leader_config: string; follower_config: string } | null
) => {
  if (!state || !r || LEGACY_RECORDS.includes(r.name)) return false;
  const norm = (n: string) => (n.endsWith(".json") ? n : `${n}.json`);
  return !!state.leader?.acceptedConfigNames.includes(norm(r.leader_config)) && !!state.follower?.acceptedConfigNames.includes(norm(r.follower_config));
};
