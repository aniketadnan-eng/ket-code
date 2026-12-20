import React, { useMemo } from "react";
import "./cat.js";
import "./cat.css";

export function KetCat({ pose = "idle", size = 68, small = false, className = "" }) {
  const html = useMemo(() => {
    if (typeof window !== "undefined" && typeof window.catSVG === "function") {
      const cls = [small ? "sm" : "", className].filter(Boolean).join(" ");
      return window.catSVG(pose, { w: size, cls });
    }
    return "";
  }, [pose, size, small, className]);

  return <span className="ket-cat-wrap" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function KetCatHead({ size = 30, className = "" }) {
  const html = useMemo(() => {
    if (typeof window !== "undefined" && typeof window.catHead === "function") {
      return window.catHead(size);
    }
    return "";
  }, [size]);

  return <span className={`ket-cat-head-wrap ${className}`.trim()} dangerouslySetInnerHTML={{ __html: html }} />;
}
