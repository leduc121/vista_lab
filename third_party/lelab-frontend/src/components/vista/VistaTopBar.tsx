/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import React from "react";
import { Link } from "react-router-dom";
import Logo from "@/components/Logo";
import { useVistaState } from "@/lib/vistaState";

const dot = (ok: boolean) => (ok ? "bg-green-400" : "bg-gray-500");

const VistaTopBar: React.FC = () => {
  const s = useVistaState();
  return (
    <header className="sticky top-0 z-30 border-b border-gray-800 bg-black/95">
      <div className="mx-auto flex h-12 max-w-[1700px] items-center justify-between px-4">
        <Link to="/" className="flex items-center gap-3">
          <Logo />
          <span className="text-gray-400 text-sm hidden md:inline">Robot Control Station</span>
        </Link>
        <div className="flex items-center gap-4 text-xs text-gray-300">
          <span className="flex items-center gap-1.5"><i className={`h-2 w-2 rounded-full ${dot(!!s?.leader?.present)}`} />Leader {s?.leader ? `${s.leader.serial} · ${s.leader.device ?? "not connected"}` : "—"}</span>
          <span className="flex items-center gap-1.5"><i className={`h-2 w-2 rounded-full ${dot(!!s?.follower?.present)}`} />Follower {s?.follower ? `${s.follower.serial} · ${s.follower.device ?? "not connected"}` : "—"}</span>
          <span className="flex items-center gap-1.5"><i className={`h-2 w-2 rounded-full ${dot(!!s?.armed)}`} />{s?.armed ? "Motor permission: GRANTED (one-time)" : "Motor permission: not granted"}</span>
          <Link to="/licenses" className="text-gray-400 hover:text-white underline">About</Link>
        </div>
      </div>
    </header>
  );
};

export default VistaTopBar;
