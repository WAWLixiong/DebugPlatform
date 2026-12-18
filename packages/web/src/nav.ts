import { useEffect, useState } from "react";

export function navigate(path: string): void {
  const next = `#${path}`;
  if (window.location.hash === next) {
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else {
    window.location.hash = path;
  }
}

function currentPath(): string {
  const raw = window.location.hash.replace(/^#/, "");
  if (!raw || raw === "/") return "/tasks";
  return raw.startsWith("/") ? raw : `/${raw}`;
}

export function useHashPath(): string {
  const [path, setPath] = useState<string>(() => currentPath());
  useEffect(() => {
    const handler = () => setPath(currentPath());
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);
  return path;
}
