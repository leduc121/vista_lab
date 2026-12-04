/**
 * VISTA-authored file added to a fork of Hugging Face LeLab v0.1.0 (Apache-2.0). See NOTICE.md and VISTA_CHANGES.md.
 */
import React from "react";
import { Link } from "react-router-dom";

const VistaFooter: React.FC = () => (
  <footer className="border-t border-gray-800 py-3 text-center text-xs text-gray-500">
    VISTA Robotics · Robot Control Station · Built on Hugging Face LeLab &amp; LeRobot (Apache-2.0) ·{" "}
    <Link to="/licenses" className="underline hover:text-gray-300">Open-source licenses</Link>
  </footer>
);

export default VistaFooter;
