"use client";

import { useEffect } from "react";

export function HostLauncherPresence() {
  useEffect(() => {
    const connection = new EventSource("/api/host/presence");
    return () => connection.close();
  }, []);
  return null;
}
